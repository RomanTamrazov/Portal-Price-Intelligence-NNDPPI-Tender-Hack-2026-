from __future__ import annotations

import re
import statistics
from collections import defaultdict

from rapidfuzz import fuzz

from app.core.config import Settings
from app.schemas import NormalizedQuery, OfferCard, RawOffer, SourceSummary


class OfferRanker:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    def rank(
        self,
        normalized_query: NormalizedQuery,
        offers: list[RawOffer],
        top_k: int,
    ) -> tuple[list[OfferCard], list[SourceSummary]]:
        if not offers:
            return [], []

        prices = [offer.current_price for offer in offers if offer.current_price]
        median_price = statistics.median(prices) if prices else None

        ranked: list[OfferCard] = []
        for offer in offers:
            score, reasons, deviation = self._score_offer(normalized_query, offer, median_price)
            ranked.append(
                OfferCard(
                    source=offer.source,
                    title=offer.title,
                    url=offer.url,
                    current_price=offer.current_price,
                    currency=offer.currency,
                    image_url=offer.image_url,
                    specs=offer.specs,
                    relevance_score=round(score, 4),
                    match_reasons=reasons,
                    price_deviation=deviation,
                )
            )

        deduped = self._dedupe(ranked)
        deduped.sort(key=lambda offer: offer.relevance_score, reverse=True)
        top_offers = deduped[:top_k]
        return top_offers, self._summaries(top_offers)

    def _score_offer(
        self,
        normalized_query: NormalizedQuery,
        offer: RawOffer,
        median_price: float | None,
    ) -> tuple[float, list[str], float | None]:
        title_lower = offer.title.lower()
        text_score = fuzz.token_set_ratio(normalized_query.canonical_query.lower(), title_lower) / 100
        lemma_score = fuzz.token_sort_ratio(" ".join(normalized_query.lemmas), title_lower) / 100

        expected_hits = 0
        reasons: list[str] = []
        for field, value in normalized_query.expected_attributes.model_dump().items():
            if not value or field == "numeric":
                continue
            values = value if isinstance(value, list) else [value]
            if any(str(candidate).lower() in title_lower or str(candidate).lower() in str(offer.specs).lower() for candidate in values):
                expected_hits += 1
                reasons.append(f"attribute:{field}")

        synonym_bonus = 0.0
        for synonym in normalized_query.synonyms:
            if synonym.lower() in title_lower:
                synonym_bonus += 0.03
                reasons.append(f"synonym:{synonym}")
                break

        price_penalty = 0.0
        deviation = None
        if median_price and offer.current_price:
            deviation = abs(offer.current_price - median_price) / median_price
            if deviation > 0.8:
                price_penalty = 0.12
                reasons.append("price_outlier")
            elif deviation < 0.15:
                reasons.append("price_cluster")

        completeness = 0.0
        if offer.current_price:
            completeness += 0.04
        if offer.image_url:
            completeness += 0.04
        if offer.specs:
            completeness += 0.05

        source_weight = self.settings.source_weights.get(offer.source, 0.8)
        score = (
            0.42 * text_score
            + 0.28 * lemma_score
            + 0.08 * min(expected_hits, 3)
            + synonym_bonus
            + completeness
            + 0.12 * source_weight
            - price_penalty
        )

        if text_score > 0.85:
            reasons.append("title_match")
        if lemma_score > 0.80:
            reasons.append("lemma_match")

        score = max(0.0, min(score, 1.5))
        return score, list(dict.fromkeys(reasons)), deviation

    def _dedupe(self, offers: list[OfferCard]) -> list[OfferCard]:
        unique: dict[str, OfferCard] = {}
        for offer in offers:
            title_tokens = re.findall(r"[a-zA-Zа-яА-Я0-9]+", offer.title.lower())
            fingerprint = " ".join(sorted(set(title_tokens[:10])))
            key = f"{offer.source}|{fingerprint}"
            current = unique.get(key)
            if current is None or offer.relevance_score > current.relevance_score:
                unique[key] = offer
        return list(unique.values())

    def _summaries(self, offers: list[OfferCard]) -> list[SourceSummary]:
        grouped: dict[str, list[OfferCard]] = defaultdict(list)
        for offer in offers:
            grouped[offer.source].append(offer)

        summaries: list[SourceSummary] = []
        for source, source_offers in grouped.items():
            prices = [offer.current_price for offer in source_offers if offer.current_price]
            summaries.append(
                SourceSummary(
                    source=source,
                    offers_found=len(source_offers),
                    min_price=min(prices) if prices else None,
                    max_price=max(prices) if prices else None,
                    avg_price=(sum(prices) / len(prices)) if prices else None,
                    best_price=min(prices) if prices else None,
                    top_titles=[offer.title for offer in source_offers[:3]],
                )
            )
        return sorted(summaries, key=lambda item: item.source)
