from __future__ import annotations

import json
import re
from collections.abc import Iterable
from typing import Any
from urllib.parse import urljoin, urlparse

from selectolax.parser import HTMLParser, Node

from app.schemas import RawOffer, SourceName

PRICE_RE = re.compile(
    r"(\d[\d\s]{0,12}(?:[.,]\d{1,2})?)\s*(?:₽|руб(?:\.|лей)?|rub)?(?=$|[^0-9A-Za-zА-Яа-яЁё])",
    re.IGNORECASE,
)
RUB_PRICE_RE = re.compile(
    r"(\d[\d\s]{0,12}(?:[.,]\d{1,2})?)\s*(?:₽|руб(?:\.|ля|лей)?)",
    re.IGNORECASE,
)
CURRENCY_HINT_RE = re.compile(r"(?:₽|руб(?:\.|лей)?|цена)", re.IGNORECASE)
LOW_SIGNAL_MARKERS = ("window.apiary", "apiarymarkerportal", "apiarysleepingqueue")


def normalize_text(value: str | None) -> str:
    if not value:
        return ""
    return re.sub(r"\s+", " ", value).strip()


def parse_price(value: str | None) -> float | None:
    if not value:
        return None
    normalized = value.replace("\xa0", " ")
    matches = list(PRICE_RE.finditer(normalized))
    if not matches:
        return None
    match = max(matches, key=lambda item: len(item.group(1).replace(" ", "")))
    numeric = match.group(1).replace(" ", "").replace(",", ".")
    try:
        return float(numeric)
    except ValueError:
        return None


def parse_rub_price(value: str | None) -> float | None:
    if not value:
        return None
    normalized = value.replace("\xa0", " ")
    matches = list(RUB_PRICE_RE.finditer(normalized))
    if not matches:
        return None
    match = max(matches, key=lambda item: len(item.group(1).replace(" ", "")))
    numeric = match.group(1).replace(" ", "").replace(",", ".")
    try:
        return float(numeric)
    except ValueError:
        return None


class StructuredDataExtractor:
    def extract_product_offers(self, html: str, base_url: str, source: SourceName) -> list[RawOffer]:
        tree = HTMLParser(html)
        offers = [
            *self._extract_json_ld(tree, base_url, source),
            *self._extract_microdata(tree, base_url, source),
        ]
        return self._dedupe(offers)

    def extract_search_cards(
        self,
        html: str,
        base_url: str,
        source: SourceName,
        link_patterns: Iterable[str],
    ) -> list[RawOffer]:
        tree = HTMLParser(html)
        offers: list[RawOffer] = []
        patterns = tuple(link_patterns)

        for anchor in tree.css("a"):
            href = anchor.attributes.get("href", "")
            if not href or not any(pattern in href for pattern in patterns):
                continue

            title = normalize_text(anchor.text(deep=True))
            if self._is_low_signal_text(title):
                continue
            if len(title) < 8:
                title = normalize_text(anchor.attributes.get("title", ""))
            if self._is_low_signal_text(title):
                continue
            if len(title) < 8:
                continue

            container = anchor
            context_text = title
            current_price = None
            for _ in range(5):
                candidate_text = normalize_text(container.text(deep=True))
                if self._is_low_signal_text(candidate_text):
                    break
                context_text = candidate_text or context_text
                if CURRENCY_HINT_RE.search(candidate_text):
                    current_price = parse_price(candidate_text)
                if current_price is not None:
                    break
                if container.parent is None:
                    break
                container = container.parent

            image_url = None
            image_node = anchor.css_first("img")
            if image_node is not None:
                image_url = image_node.attributes.get("src") or image_node.attributes.get("data-src")

            offers.append(
                RawOffer(
                    source=source,
                    title=title,
                    url=urljoin(base_url, href),
                    current_price=current_price,
                    image_url=urljoin(base_url, image_url) if image_url else None,
                    source_domain=urlparse(base_url).netloc,
                    snippet=context_text[:240],
                )
            )

        return self._dedupe(offers)

    def _extract_json_ld(self, tree: HTMLParser, base_url: str, source: SourceName) -> list[RawOffer]:
        offers: list[RawOffer] = []
        for node in tree.css("script[type='application/ld+json']"):
            raw = node.text(strip=True)
            if not raw:
                continue
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                continue
            for item in self._walk(data):
                offer = self._offer_from_json_ld(item, base_url, source)
                if offer is not None:
                    offers.append(offer)
        return offers

    def _extract_microdata(self, tree: HTMLParser, base_url: str, source: SourceName) -> list[RawOffer]:
        offers: list[RawOffer] = []
        for node in tree.css("[itemtype*='Product']"):
            title = self._itemprop_text(node, "name")
            if len(title) < 4:
                continue
            price_text = self._itemprop_text(node, "price")
            url = self._itemprop_attr(node, "url", "href") or base_url
            image_url = self._itemprop_attr(node, "image", "src")

            specs = {}
            for spec_node in node.css("[itemprop='brand'], [itemprop='model'], [itemprop='description']"):
                itemprop = spec_node.attributes.get("itemprop", "spec")
                specs[itemprop] = normalize_text(spec_node.text(deep=True))

            offers.append(
                RawOffer(
                    source=source,
                    title=title,
                    url=urljoin(base_url, url),
                    current_price=parse_price(price_text),
                    image_url=urljoin(base_url, image_url) if image_url else None,
                    specs={key: value for key, value in specs.items() if value},
                    source_domain=urlparse(base_url).netloc,
                )
            )
        return offers

    def _walk(self, item: Any) -> Iterable[dict[str, Any]]:
        if isinstance(item, list):
            for value in item:
                yield from self._walk(value)
            return
        if not isinstance(item, dict):
            return
        yield item
        for key in ("@graph", "itemListElement", "offers"):
            if key in item:
                yield from self._walk(item[key])

    def _offer_from_json_ld(
        self,
        item: dict[str, Any],
        base_url: str,
        source: SourceName,
    ) -> RawOffer | None:
        item_type = str(item.get("@type", "")).lower()
        if "product" in item_type:
            title = normalize_text(item.get("name"))
            offer_block = item.get("offers") if isinstance(item.get("offers"), dict) else {}
            url = item.get("url") or offer_block.get("url") or base_url
            image = item.get("image")
            if isinstance(image, list):
                image = image[0]
            specs = {}
            for key in ("brand", "sku", "mpn", "description"):
                value = item.get(key)
                if isinstance(value, dict):
                    value = value.get("name")
                if value:
                    specs[key] = normalize_text(str(value))
            return RawOffer(
                source=source,
                title=title or normalize_text(item.get("description"))[:120] or "Найденное предложение",
                url=urljoin(base_url, str(url)),
                current_price=parse_price(str(offer_block.get("price"))),
                image_url=urljoin(base_url, str(image)) if image else None,
                specs=specs,
                source_domain=urlparse(base_url).netloc,
                raw_payload=item,
            )

        if "offer" in item_type:
            title = normalize_text(item.get("name")) or normalize_text(item.get("description"))
            url = item.get("url") or base_url
            price = parse_price(str(item.get("price")))
            if title:
                return RawOffer(
                    source=source,
                    title=title or "Найденное предложение",
                    url=urljoin(base_url, str(url)),
                    current_price=price,
                    source_domain=urlparse(base_url).netloc,
                    raw_payload=item,
                )
        return None

    def _itemprop_text(self, node: Node, itemprop: str) -> str:
        child = node.css_first(f"[itemprop='{itemprop}']")
        if child is None:
            return ""
        content = child.attributes.get("content")
        if content:
            return normalize_text(content)
        return normalize_text(child.text(deep=True))

    def _itemprop_attr(self, node: Node, itemprop: str, attr: str) -> str:
        child = node.css_first(f"[itemprop='{itemprop}']")
        if child is None:
            return ""
        return normalize_text(child.attributes.get(attr, ""))

    def _dedupe(self, offers: list[RawOffer]) -> list[RawOffer]:
        unique = {}
        for offer in offers:
            key = (offer.source, str(offer.url), offer.title.lower())
            if key not in unique:
                unique[key] = offer
        return list(unique.values())

    def _is_low_signal_text(self, value: str) -> bool:
        lowered = value.lower()
        return any(marker in lowered for marker in LOW_SIGNAL_MARKERS)
