from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

import pytest

from app.schemas import (
    HistoryItem,
    NormalizedQuery,
    OfferCard,
    SearchResult,
    SourceSummary,
)


@pytest.fixture()
def sample_result() -> SearchResult:
    search_id = uuid4()
    return SearchResult(
        search_id=search_id,
        status="completed",
        original_query="ноутбук lenovo 16gb",
        normalized_query=NormalizedQuery(
            original_query="ноутбук lenovo 16gb",
            corrected_query="ноутбук lenovo 16gb",
            canonical_query="ноутбук lenovo 16gb",
            tokens=["ноутбук", "lenovo", "16gb"],
            lemmas=["ноутбук", "lenovo", "16gb"],
        ),
        source_summaries=[
            SourceSummary(source="yandex_market", offers_found=2, min_price=55990, max_price=64990, avg_price=60490, best_price=55990),
            SourceSummary(source="ozon", offers_found=1, min_price=57990, max_price=57990, avg_price=57990, best_price=57990),
        ],
        offers=[
            OfferCard(
                source="yandex_market",
                title="Ноутбук Lenovo IdeaPad 16GB SSD",
                url="https://market.yandex.ru/product/123",
                current_price=55990,
                relevance_score=1.12,
                match_reasons=["title_match"],
            )
        ],
        created_at=datetime.now(UTC),
    )


@pytest.fixture()
def sample_history(sample_result: SearchResult) -> list[HistoryItem]:
    return [
        HistoryItem(
            search_id=sample_result.search_id,
            query=sample_result.original_query,
            canonical_query=sample_result.normalized_query.canonical_query,
            status=sample_result.status,
            created_at=sample_result.created_at,
            offers_count=len(sample_result.offers),
        )
    ]
