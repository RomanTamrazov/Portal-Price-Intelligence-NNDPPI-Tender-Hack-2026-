from __future__ import annotations

from datetime import datetime
from uuid import uuid4

from sqlalchemy import JSON, DateTime, Float, ForeignKey, Integer, String, Text, func
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    pass


class SearchJob(Base):
    __tablename__ = "search_jobs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=lambda: str(uuid4()))
    original_query: Mapped[str] = mapped_column(String(300), index=True)
    corrected_query: Mapped[str | None] = mapped_column(String(300), nullable=True)
    canonical_query: Mapped[str | None] = mapped_column(String(300), nullable=True, index=True)
    status: Mapped[str] = mapped_column(String(32), default="pending", index=True)
    telegram_user_id: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    errors_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    timings_json: Mapped[dict[str, float]] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
    )

    normalized_query: Mapped[NormalizedQueryRecord | None] = relationship(
        back_populates="search_job",
        cascade="all, delete-orphan",
        uselist=False,
    )
    offers: Mapped[list[Offer]] = relationship(
        back_populates="search_job",
        cascade="all, delete-orphan",
    )
    source_runs: Mapped[list[SourceRun]] = relationship(
        back_populates="search_job",
        cascade="all, delete-orphan",
    )


class NormalizedQueryRecord(Base):
    __tablename__ = "normalized_queries"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    search_job_id: Mapped[str] = mapped_column(ForeignKey("search_jobs.id"), unique=True, index=True)
    corrected_query: Mapped[str] = mapped_column(String(300))
    canonical_query: Mapped[str] = mapped_column(String(300), index=True)
    tokens_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    lemmas_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    synonyms_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    negative_terms_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    expected_attributes_json: Mapped[dict] = mapped_column(JSON, default=dict)

    search_job: Mapped[SearchJob] = relationship(back_populates="normalized_query")


class Offer(Base):
    __tablename__ = "offers"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    search_job_id: Mapped[str] = mapped_column(ForeignKey("search_jobs.id"), index=True)
    source: Mapped[str] = mapped_column(String(64), index=True)
    title: Mapped[str] = mapped_column(String(500))
    url: Mapped[str] = mapped_column(Text)
    current_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    currency: Mapped[str] = mapped_column(String(8), default="RUB")
    image_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    specs_json: Mapped[dict[str, str]] = mapped_column(JSON, default=dict)
    relevance_score: Mapped[float] = mapped_column(Float, default=0.0, index=True)
    match_reasons_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    raw_payload_json: Mapped[dict] = mapped_column(JSON, default=dict)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    search_job: Mapped[SearchJob] = relationship(back_populates="offers")


class SourceRun(Base):
    __tablename__ = "source_runs"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    search_job_id: Mapped[str] = mapped_column(ForeignKey("search_jobs.id"), index=True)
    source: Mapped[str] = mapped_column(String(64), index=True)
    status: Mapped[str] = mapped_column(String(32), default="completed")
    offers_found: Mapped[int] = mapped_column(Integer, default=0)
    min_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    max_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    avg_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    best_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    errors_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    top_titles_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    search_job: Mapped[SearchJob] = relationship(back_populates="source_runs")


class HttpCache(Base):
    __tablename__ = "http_cache"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    url: Mapped[str] = mapped_column(Text, unique=True, index=True)
    body: Mapped[str] = mapped_column(Text)
    status_code: Mapped[int] = mapped_column(Integer)
    headers_json: Mapped[dict] = mapped_column(JSON, default=dict)
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
