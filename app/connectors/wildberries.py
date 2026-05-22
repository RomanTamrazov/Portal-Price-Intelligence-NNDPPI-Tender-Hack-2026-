from __future__ import annotations

import json
from urllib.parse import quote_plus

from app.connectors.marketplace import MarketplaceConnector
from app.schemas import NormalizedQuery, RawOffer


class WildberriesConnector(MarketplaceConnector):
    source_name = "wildberries"
    base_url = "https://www.wildberries.ru"
    search_url_template = "https://www.wildberries.ru/catalog/0/search.aspx?search={query}"
    link_patterns = ("/catalog/", "/detail.aspx")

    async def search(self, normalized_query: NormalizedQuery, top_k: int = 10) -> list[RawOffer]:
        api_error: Exception | None = None

        try:
            api_offers = await self._search_api(normalized_query, top_k=top_k)
            if api_offers:
                return api_offers
        except Exception as exc:
            api_error = exc

        try:
            html_offers = await super().search(normalized_query, top_k=top_k)
            if html_offers:
                return html_offers
        except Exception as exc:
            if api_error is not None:
                raise api_error from exc
            raise

        if api_error is not None:
            raise api_error
        return []

    async def _search_api(self, normalized_query: NormalizedQuery, *, top_k: int) -> list[RawOffer]:
        for version in ("v5", "v4"):
            url = f"https://search.wb.ru/exactmatch/ru/common/{version}/search"
            payload = await self._fetch_text(
                f"{url}?ab_testing=false&appType=1&curr=rub&dest=-1257786&hide_dtype=13&lang=ru"
                f"&page=1&query={quote_plus(normalized_query.canonical_query)}&resultset=catalog&sort=popular"
                "&spp=30&suppressSpellcheck=false",
                cache_ttl_seconds=900,
            )
            data = json.loads(payload)
            offers = self._offers_from_api_payload(data)
            if offers:
                merged = self._merge_offers(offers)
                return merged[: top_k * 2]
        return []

    def _offers_from_api_payload(self, data: dict) -> list[RawOffer]:
        products = data.get("products") or data.get("data", {}).get("products") or []
        offers: list[RawOffer] = []

        for product in products:
            product_id = product.get("id")
            if not product_id:
                continue

            price = None
            sizes = product.get("sizes") or []
            if sizes:
                price_block = sizes[0].get("price") or {}
                raw_price = price_block.get("product") or price_block.get("basic")
                if isinstance(raw_price, (int, float)):
                    price = float(raw_price) / 100

            specs = {}
            if product.get("brand"):
                specs["brand"] = str(product["brand"])
            if product.get("supplier"):
                specs["supplier"] = str(product["supplier"])
            if product.get("reviewRating") is not None:
                specs["rating"] = str(product["reviewRating"])
            if product.get("feedbacks") is not None:
                specs["feedbacks"] = str(product["feedbacks"])

            offers.append(
                RawOffer(
                    source=self.source_name,
                    title=str(product.get("name") or f"Wildberries #{product_id}"),
                    url=f"https://www.wildberries.ru/catalog/{product_id}/detail.aspx",
                    current_price=price,
                    source_domain="www.wildberries.ru",
                    specs=specs,
                    snippet=str(product.get("entity") or ""),
                    raw_payload=product,
                )
            )

        return offers
