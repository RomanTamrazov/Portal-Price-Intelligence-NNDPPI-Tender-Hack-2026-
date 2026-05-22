from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, Field, HttpUrl, field_validator

SourceName = Literal["yandex_market", "ozon", "wildberries", "runet"]


class ExpectedAttributes(BaseModel):
    brand: str | None = None
    model: str | None = None
    color: str | None = None
    material: str | None = None
    size: str | None = None
    quantity: str | None = None
    keywords: list[str] = Field(default_factory=list)
    numeric: dict[str, str] = Field(default_factory=dict)


class SearchRequest(BaseModel):
    query: str = Field(min_length=2, max_length=300)
    top_k: int = Field(default=12, ge=1, le=50)
    sources: list[SourceName] | None = None
    use_llm: bool = True
    force_refresh: bool = False
    telegram_user_id: int | None = None

    @field_validator("query")
    @classmethod
    def validate_query(cls, value: str) -> str:
        cleaned = " ".join(value.split())
        if len(cleaned) < 2:
            raise ValueError("query is too short")
        return cleaned


class NormalizedQuery(BaseModel):
    original_query: str
    corrected_query: str
    canonical_query: str
    tokens: list[str] = Field(default_factory=list)
    lemmas: list[str] = Field(default_factory=list)
    synonyms: list[str] = Field(default_factory=list)
    negative_terms: list[str] = Field(default_factory=list)
    expected_attributes: ExpectedAttributes = Field(default_factory=ExpectedAttributes)


class RawOffer(BaseModel):
    source: SourceName
    title: str
    url: HttpUrl | str
    current_price: float | None = None
    currency: str = "RUB"
    image_url: HttpUrl | str | None = None
    specs: dict[str, str] = Field(default_factory=dict)
    source_domain: str | None = None
    availability: str | None = None
    snippet: str | None = None
    raw_payload: dict[str, Any] = Field(default_factory=dict)


class OfferCard(BaseModel):
    source: SourceName
    title: str
    url: HttpUrl | str
    current_price: float | None = None
    currency: str = "RUB"
    image_url: HttpUrl | str | None = None
    specs: dict[str, str] = Field(default_factory=dict)
    relevance_score: float
    match_reasons: list[str] = Field(default_factory=list)
    price_deviation: float | None = None


class SourceSummary(BaseModel):
    source: SourceName
    offers_found: int
    min_price: float | None = None
    max_price: float | None = None
    avg_price: float | None = None
    best_price: float | None = None
    errors: list[str] = Field(default_factory=list)
    top_titles: list[str] = Field(default_factory=list)


class SearchJobResponse(BaseModel):
    search_id: UUID
    status: str


class SearchResult(BaseModel):
    search_id: UUID
    status: str
    original_query: str
    normalized_query: NormalizedQuery
    source_summaries: list[SourceSummary]
    offers: list[OfferCard]
    errors: list[str] = Field(default_factory=list)
    timings: dict[str, float] = Field(default_factory=dict)
    created_at: datetime | None = None


class HistoryItem(BaseModel):
    search_id: UUID
    query: str
    canonical_query: str | None = None
    status: str
    created_at: datetime
    offers_count: int = 0

