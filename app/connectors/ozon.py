from __future__ import annotations

import re
from urllib.parse import urlparse

from app.connectors.marketplace import MarketplaceConnector
from app.schemas import NormalizedQuery, RawOffer
from app.services.extractors import normalize_text, parse_rub_price


class OzonConnector(MarketplaceConnector):
    source_name = "ozon"
    base_url = "https://www.ozon.ru"
    search_url_template = "https://www.ozon.ru/search/?text={query}"
    link_patterns = ("/product/", "/context/detail/")

    async def search(self, normalized_query: NormalizedQuery, top_k: int = 10) -> list[RawOffer]:
        direct_error: Exception | None = None

        try:
            direct_offers = await super().search(normalized_query, top_k=top_k)
            if direct_offers:
                return direct_offers
        except Exception as exc:
            direct_error = exc

        yahoo_offers = await self._search_yahoo_offers(normalized_query, top_k=top_k)
        if yahoo_offers:
            return yahoo_offers

        serp_offers = await self._search_duckduckgo_offers(normalized_query, top_k=top_k)
        if serp_offers:
            return serp_offers

        if direct_error is not None:
            raise direct_error
        return []

    async def _search_duckduckgo_offers(
        self,
        normalized_query: NormalizedQuery,
        *,
        top_k: int,
    ) -> list[RawOffer]:
        queries = [
            f"site:ozon.ru/product {normalized_query.canonical_query}",
            f"site:ozon.ru {normalized_query.canonical_query}",
        ]

        offers: list[RawOffer] = []
        for query in queries:
            results = await self._search_duckduckgo_html(query)
            offers.extend(self._offers_from_results(results))
            if len(offers) >= top_k * 2:
                break

        merged = self._merge_offers(offers)
        return merged[: top_k * 2]

    async def _search_yahoo_offers(
        self,
        normalized_query: NormalizedQuery,
        *,
        top_k: int,
    ) -> list[RawOffer]:
        queries = list(
            dict.fromkeys(
                item
                for item in (
                    f"site:ozon.ru/product {normalized_query.canonical_query}",
                    f"site:ozon.ru/product {normalized_query.corrected_query}",
                    f"site:ozon.ru/product {normalized_query.canonical_query} цена",
                )
                if item.strip()
            )
        )

        offers: list[RawOffer] = []
        for query in queries:
            results = await self._search_yahoo(query)
            offers.extend(self._offers_from_results(results))
            if len(offers) >= top_k * 2:
                break

        merged = self._merge_offers(offers)
        return merged[: top_k * 2]

    def _offers_from_results(self, results: list[dict[str, str]]) -> list[RawOffer]:
        offers: list[RawOffer] = []
        for item in results:
            href = item["href"]
            domain = urlparse(href).netloc.lower()
            if "ozon.ru" not in domain:
                continue
            if "/product/" not in urlparse(href).path:
                continue

            title = self._normalize_serp_title(item["title"], item["snippet"])
            if len(title) < 6:
                continue

            offers.append(
                RawOffer(
                    source=self.source_name,
                    title=title,
                    url=href,
                    current_price=parse_rub_price(item["snippet"]) or parse_rub_price(item["title"]),
                    source_domain=domain,
                    snippet=item["snippet"][:240] if item["snippet"] else None,
                )
            )

        return offers

    def _normalize_serp_title(self, title: str, snippet: str) -> str:
        cleaned = normalize_text(title.replace(" - OZON", "").replace(" - Ozon", ""))
        cleaned = re.sub(
            r"\s+купить(?:\s+c\s+доставкой)?\s+на\s+ozon(?:\s+по\s+низкой\s+цене)?",
            "",
            cleaned,
            flags=re.IGNORECASE,
        )
        cleaned = re.sub(r"\s*\(\d{6,}\)\s*$", "", cleaned)
        cleaned = normalize_text(cleaned)
        cleaned = cleaned.rstrip(" -–—:")
        lowered = cleaned.lower()
        if ("на ozon" in lowered or "по низкой цене" in lowered) and parse_rub_price(snippet) is not None:
            first_sentence = normalize_text(snippet.split(".")[0] if snippet else "")
            if 8 <= len(first_sentence) <= 140:
                return first_sentence
        if len(cleaned) >= 8 and cleaned.lower() not in {"спиннеры", "товары", "каталог"}:
            return cleaned

        first_sentence = normalize_text(snippet.split(".")[0] if snippet else "")
        if 8 <= len(first_sentence) <= 140:
            return first_sentence
        return cleaned
