from __future__ import annotations

from urllib.parse import quote_plus

from app.connectors.base import BaseConnector
from app.schemas import NormalizedQuery, RawOffer


class MarketplaceConnector(BaseConnector):
    search_url_template: str
    base_url: str
    link_patterns: tuple[str, ...]

    async def search(self, normalized_query: NormalizedQuery, top_k: int = 10) -> list[RawOffer]:
        url = self.search_url_template.format(query=quote_plus(normalized_query.canonical_query))
        offers: list[RawOffer] = []
        fetch_error: Exception | None = None
        fetched_any = False

        try:
            html = await self._fetch_text(url)
            fetched_any = True
            offers.extend(self._extract_from_html(html))
        except Exception as exc:
            fetch_error = exc

        if len(offers) < max(2, top_k // 4):
            rendered = await self.renderer.render(url)
            if rendered:
                fetched_any = True
                offers.extend(self._extract_from_html(rendered))

        merged = self._merge_offers(offers)
        if merged:
            return merged[: top_k * 2]
        if fetched_any:
            return []
        if fetch_error is not None:
            raise fetch_error
        return []

    def _extract_from_html(self, html: str) -> list[RawOffer]:
        offers = self.extractor.extract_product_offers(
            html,
            self.base_url,
            self.source_name,
        )
        offers.extend(
            self.extractor.extract_search_cards(
                html=html,
                base_url=self.base_url,
                source=self.source_name,
                link_patterns=self.link_patterns,
            )
        )
        return offers

    def _merge_offers(self, offers: list[RawOffer]) -> list[RawOffer]:
        merged: dict[tuple[str, str], RawOffer] = {}
        for offer in offers:
            key = (offer.source, str(offer.url))
            existing = merged.get(key)
            if existing is None:
                merged[key] = offer
                continue
            merged[key] = self._merge_offer(existing, offer)
        filtered = [offer for offer in merged.values() if not self._should_drop_offer(offer)]
        ranked = sorted(filtered or list(merged.values()), key=self._offer_quality, reverse=True)
        return ranked

    def _merge_offer(self, left: RawOffer, right: RawOffer) -> RawOffer:
        primary, secondary = (left, right)
        if self._offer_quality(right) > self._offer_quality(left):
            primary, secondary = right, left

        merged_specs = {**secondary.specs, **primary.specs}
        snippet = primary.snippet
        if not snippet or self._is_generic_text(snippet):
            snippet = secondary.snippet

        return primary.model_copy(
            update={
                "title": primary.title if not self._is_generic_text(primary.title) else secondary.title,
                "current_price": primary.current_price if primary.current_price is not None else secondary.current_price,
                "image_url": primary.image_url or secondary.image_url,
                "specs": merged_specs,
                "snippet": snippet,
                "raw_payload": primary.raw_payload or secondary.raw_payload,
            }
        )

    def _offer_quality(self, offer: RawOffer) -> float:
        score = 0.0
        title = offer.title.lower()
        snippet = (offer.snippet or "").lower()
        if offer.current_price is not None:
            score += 5
        if offer.image_url:
            score += 1
        score += min(len(offer.specs), 4)
        score += min(len(offer.title), 120) / 120
        if not self._is_generic_text(title):
            score += 2
        if snippet and not self._is_generic_text(snippet):
            score += 1
        return score

    def _is_generic_text(self, value: str) -> bool:
        lowered = value.lower()
        generic_markers = (
            "купить по низкой цене",
            "на яндекс маркете",
            "window.apiary",
            "apiarymarkerportal",
            "цена с картой",
        )
        if any(marker in lowered for marker in generic_markers):
            return True
        if lowered.startswith("цена "):
            return True
        return lowered.strip() in {"продукты", "товары", "каталог"}

    def _should_drop_offer(self, offer: RawOffer) -> bool:
        if offer.current_price is not None:
            return False
        if offer.specs or offer.image_url:
            return False
        return self._is_generic_text(offer.title)
