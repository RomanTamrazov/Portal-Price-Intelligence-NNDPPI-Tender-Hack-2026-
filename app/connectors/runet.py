from __future__ import annotations

import asyncio
import logging
from typing import Any
from urllib.parse import quote_plus, urlparse

from duckduckgo_search import DDGS
from selectolax.parser import HTMLParser

from app.connectors.base import BaseConnector
from app.schemas import NormalizedQuery, RawOffer
from app.services.extractors import normalize_text, parse_rub_price

logger = logging.getLogger(__name__)


class RunetDiscoveryConnector(BaseConnector):
    source_name = "runet"

    async def search(self, normalized_query: NormalizedQuery, top_k: int = 10) -> list[RawOffer]:
        query = f"{normalized_query.canonical_query} купить цена"
        try:
            results = await self._discover_links(query)
        except Exception as exc:
            logger.warning("Runet discovery failed for %r: %s", query, exc)
            return []

        filtered = []
        for result in results:
            href = result.get("href") or result.get("url")
            if not href:
                continue
            domain = urlparse(href).netloc.lower()
            if any(market in domain for market in self.settings.marketplace_domains):
                continue
            if domain in {"search.yahoo.com", "r.search.yahoo.com"}:
                continue
            filtered.append(
                {
                    "href": href,
                    "title": result.get("title", ""),
                    "snippet": result.get("snippet", ""),
                    "domain": domain,
                }
            )

        pages = await asyncio.gather(
            *[
                self._extract_candidate(item["href"])
                for item in filtered[: self.settings.runet_search_results]
            ]
        )

        offers: list[RawOffer] = []
        for item, page_offers in zip(filtered[: self.settings.runet_search_results], pages, strict=False):
            if page_offers:
                offers.extend(page_offers)
                continue
            fallback = self._offer_from_search_result(item)
            if fallback is not None:
                offers.append(fallback)

        unique = {}
        for offer in offers:
            unique[(offer.title.lower(), str(offer.url))] = offer
        return list(unique.values())[: top_k * 2]

    def _ddg_search(self, query: str) -> list[dict[str, Any]]:
        with DDGS(
            headers={
                "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
                "User-Agent": (
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36"
                ),
            },
            timeout=max(int(self.settings.request_timeout_seconds), 10),
        ) as ddgs:
            return list(
                ddgs.text(
                    query,
                    region="ru-ru",
                    safesearch="off",
                    max_results=self.settings.runet_search_results,
                )
            )

    async def _discover_links(self, query: str) -> list[dict[str, str]]:
        errors: list[Exception] = []

        for yahoo_query in self._yahoo_query_candidates(query):
            try:
                results = await self._search_yahoo(yahoo_query)
                if results:
                    return results
            except Exception as exc:
                logger.warning("Yahoo discovery failed: %s", exc)
                errors.append(exc)

        for html_query in self._html_query_candidates(query):
            try:
                results = await self._search_duckduckgo_html(html_query)
                if results:
                    return results
            except Exception as exc:
                logger.warning("DuckDuckGo HTML discovery failed: %s", exc)
                errors.append(exc)

        try:
            results = await asyncio.to_thread(self._ddg_search, query)
            if results:
                return results
        except Exception as exc:
            logger.warning("DuckDuckGo discovery failed: %s", exc)
            errors.append(exc)

        for provider_name, search_url in (
            ("yandex", "https://yandex.ru/search/?text={query}"),
            ("bing", "https://www.bing.com/search?q={query}"),
        ):
            try:
                links = await self._search_engine_links(search_url, query)
                if links:
                    return [{"href": link} for link in links]
            except Exception as exc:
                logger.warning("%s discovery failed: %s", provider_name, exc)
                errors.append(exc)

        if errors:
            raise errors[-1]
        return []

    def _html_query_candidates(self, query: str) -> list[str]:
        candidates = [
            f"{query} интернет магазин",
            query.replace(" цена", "").strip(),
            query,
        ]
        return list(dict.fromkeys(item for item in candidates if item))

    def _yahoo_query_candidates(self, query: str) -> list[str]:
        base_query = query.replace(" купить цена", "").replace(" цена", "").strip()
        exclusions = " -site:ozon.ru -site:wildberries.ru -site:market.yandex.ru"
        candidates = [
            f"{base_query} купить цена{exclusions}",
            f"купить {base_query} интернет магазин{exclusions}",
            f"{base_query} цена интернет магазин{exclusions}",
        ]
        return list(dict.fromkeys(item for item in candidates if item.strip()))

    async def _search_engine_links(self, search_url: str, query: str) -> list[str]:
        url = search_url.format(query=quote_plus(query))
        html: str | None = None

        try:
            html = await self._fetch_text(url, cache_ttl_seconds=600)
        except Exception:
            logger.warning("HTTP search fetch failed for %s", url)

        if not html:
            html = await self.renderer.render(url)
        if not html:
            return []
        return self._extract_external_links(html)

    def _extract_external_links(self, html: str) -> list[str]:
        tree = HTMLParser(html)
        links: list[str] = []
        blocked_domains = {
            *self.settings.marketplace_domains,
            "yandex.ru",
            "www.yandex.ru",
            "bing.com",
            "www.bing.com",
            "duckduckgo.com",
            "links.duckduckgo.com",
        }

        for anchor in tree.css("a"):
            href = anchor.attributes.get("href", "")
            if not href.startswith(("http://", "https://")):
                continue

            domain = urlparse(href).netloc.lower()
            if any(blocked in domain for blocked in blocked_domains):
                continue
            if href not in links:
                links.append(href)
            if len(links) >= self.settings.runet_search_results:
                break
        return links

    def _offer_from_search_result(self, result: dict[str, str]) -> RawOffer | None:
        title = normalize_text(result.get("title"))
        href = result.get("href", "")
        if len(title) < 8 or not href.startswith(("http://", "https://")):
            return None

        snippet = normalize_text(result.get("snippet"))
        return RawOffer(
            source=self.source_name,
            title=title[:220],
            url=href,
            current_price=parse_rub_price(snippet) or parse_rub_price(title),
            source_domain=result.get("domain") or urlparse(href).netloc,
            snippet=snippet[:240] if snippet else None,
        )

    async def _extract_candidate(self, url: str) -> list[RawOffer]:
        try:
            html = await self._fetch_text(url, cache_ttl_seconds=3600)
        except Exception as exc:
            logger.warning("Runet page fetch failed: %s: %s", url, exc)
            return []

        offers = self.extractor.extract_product_offers(html, url, self.source_name)
        if offers:
            return offers

        fallback = self._fallback_offer(html, url)
        return [fallback] if fallback else []

    def _fallback_offer(self, html: str, url: str) -> RawOffer | None:
        tree = HTMLParser(html)
        title_node = tree.css_first("title")
        title = normalize_text(title_node.text(deep=True) if title_node else "")
        if len(title) < 8:
            return None
        body_text = normalize_text(tree.body.text(deep=True)[:2000] if tree.body else "")
        price = parse_rub_price(body_text)
        return RawOffer(
            source=self.source_name,
            title=title[:220],
            url=url,
            current_price=price,
            source_domain=urlparse(url).netloc,
            snippet=body_text[:240],
        )
