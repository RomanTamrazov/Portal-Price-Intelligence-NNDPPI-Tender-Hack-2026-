from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import delete, func, select

from app.schemas import HistoryItem, NormalizedQuery, OfferCard, SearchResult, SourceSummary
from app.storage.db import Database
from app.storage.models import HttpCache, NormalizedQueryRecord, Offer, SearchJob, SourceRun


def _ensure_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


class SearchRepository:
    def __init__(self, database: Database) -> None:
        self.database = database

    async def create_job(self, original_query: str, telegram_user_id: int | None = None) -> UUID:
        search_id = uuid4()
        async with self.database.session() as session:
            job = SearchJob(
                id=str(search_id),
                original_query=original_query,
                status="running",
                telegram_user_id=telegram_user_id,
            )
            session.add(job)
            await session.commit()
        return search_id

    async def save_normalized_query(self, search_id: UUID, normalized: NormalizedQuery) -> None:
        async with self.database.session() as session:
            job = await session.get(SearchJob, str(search_id))
            if job is None:
                return
            job.corrected_query = normalized.corrected_query
            job.canonical_query = normalized.canonical_query

            existing = await session.scalar(
                select(NormalizedQueryRecord).where(NormalizedQueryRecord.search_job_id == str(search_id))
            )
            if existing is None:
                existing = NormalizedQueryRecord(search_job_id=str(search_id))
                session.add(existing)

            existing.corrected_query = normalized.corrected_query
            existing.canonical_query = normalized.canonical_query
            existing.tokens_json = normalized.tokens
            existing.lemmas_json = normalized.lemmas
            existing.synonyms_json = normalized.synonyms
            existing.negative_terms_json = normalized.negative_terms
            existing.expected_attributes_json = normalized.expected_attributes.model_dump()
            await session.commit()

    async def save_results(
        self,
        search_id: UUID,
        source_summaries: list[SourceSummary],
        offers: list[OfferCard],
        errors: list[str],
        timings: dict[str, float],
        status: str,
    ) -> None:
        async with self.database.session() as session:
            job = await session.get(SearchJob, str(search_id))
            if job is None:
                return

            job.status = status
            job.errors_json = errors
            job.timings_json = timings

            await session.execute(delete(Offer).where(Offer.search_job_id == str(search_id)))
            await session.execute(delete(SourceRun).where(SourceRun.search_job_id == str(search_id)))

            for offer in offers:
                session.add(
                    Offer(
                        search_job_id=str(search_id),
                        source=offer.source,
                        title=offer.title,
                        url=str(offer.url),
                        current_price=offer.current_price,
                        currency=offer.currency,
                        image_url=str(offer.image_url) if offer.image_url else None,
                        specs_json=offer.specs,
                        relevance_score=offer.relevance_score,
                        match_reasons_json=offer.match_reasons,
                        raw_payload_json={},
                    )
                )

            finished_at = datetime.now(UTC)
            for summary in source_summaries:
                session.add(
                    SourceRun(
                        search_job_id=str(search_id),
                        source=summary.source,
                        status="partial" if summary.errors else "completed",
                        offers_found=summary.offers_found,
                        min_price=summary.min_price,
                        max_price=summary.max_price,
                        avg_price=summary.avg_price,
                        best_price=summary.best_price,
                        errors_json=summary.errors,
                        top_titles_json=summary.top_titles,
                        finished_at=finished_at,
                    )
                )

            await session.commit()

    async def mark_failed(self, search_id: UUID, errors: list[str], timings: dict[str, float]) -> None:
        async with self.database.session() as session:
            job = await session.get(SearchJob, str(search_id))
            if job is None:
                return
            job.status = "failed"
            job.errors_json = errors
            job.timings_json = timings
            await session.commit()

    async def get_result(self, search_id: UUID) -> SearchResult | None:
        async with self.database.session() as session:
            job = await session.get(SearchJob, str(search_id))
            if job is None:
                return None

            normalized_record = await session.scalar(
                select(NormalizedQueryRecord).where(NormalizedQueryRecord.search_job_id == str(search_id))
            )
            offers = (
                await session.scalars(
                    select(Offer)
                    .where(Offer.search_job_id == str(search_id))
                    .order_by(Offer.relevance_score.desc(), Offer.id.asc())
                )
            ).all()
            source_runs = (
                await session.scalars(
                    select(SourceRun)
                    .where(SourceRun.search_job_id == str(search_id))
                    .order_by(SourceRun.source.asc())
                )
            ).all()

            normalized = NormalizedQuery(
                original_query=job.original_query,
                corrected_query=normalized_record.corrected_query if normalized_record else job.original_query,
                canonical_query=normalized_record.canonical_query if normalized_record else job.original_query,
                tokens=normalized_record.tokens_json if normalized_record else [],
                lemmas=normalized_record.lemmas_json if normalized_record else [],
                synonyms=normalized_record.synonyms_json if normalized_record else [],
                negative_terms=normalized_record.negative_terms_json if normalized_record else [],
                expected_attributes=(
                    normalized_record.expected_attributes_json if normalized_record else {}
                ),
            )

            result_offers = [
                OfferCard(
                    source=offer.source,
                    title=offer.title,
                    url=offer.url,
                    current_price=offer.current_price,
                    currency=offer.currency,
                    image_url=offer.image_url,
                    specs=offer.specs_json,
                    relevance_score=offer.relevance_score,
                    match_reasons=offer.match_reasons_json,
                )
                for offer in offers
            ]
            summaries = [
                SourceSummary(
                    source=run.source,
                    offers_found=run.offers_found,
                    min_price=run.min_price,
                    max_price=run.max_price,
                    avg_price=run.avg_price,
                    best_price=run.best_price,
                    errors=run.errors_json,
                    top_titles=run.top_titles_json,
                )
                for run in source_runs
            ]

            return SearchResult(
                search_id=UUID(job.id),
                status=job.status,
                original_query=job.original_query,
                normalized_query=normalized,
                source_summaries=summaries,
                offers=result_offers,
                errors=job.errors_json,
                timings=job.timings_json,
                created_at=_ensure_utc(job.created_at),
            )

    async def get_history(
        self,
        limit: int = 20,
        telegram_user_id: int | None = None,
    ) -> list[HistoryItem]:
        async with self.database.session() as session:
            stmt = (
                select(
                    SearchJob.id,
                    SearchJob.original_query,
                    SearchJob.canonical_query,
                    SearchJob.status,
                    SearchJob.created_at,
                    func.count(Offer.id).label("offers_count"),
                )
                .outerjoin(Offer, Offer.search_job_id == SearchJob.id)
                .group_by(SearchJob.id)
                .order_by(SearchJob.created_at.desc())
                .limit(limit)
            )
            if telegram_user_id is not None:
                stmt = stmt.where(SearchJob.telegram_user_id == telegram_user_id)

            rows = (await session.execute(stmt)).all()
            return [
                HistoryItem(
                    search_id=UUID(row.id),
                    query=row.original_query,
                    canonical_query=row.canonical_query,
                    status=row.status,
                    created_at=_ensure_utc(row.created_at),
                    offers_count=row.offers_count,
                )
                for row in rows
            ]


class CacheRepository:
    def __init__(self, database: Database) -> None:
        self.database = database

    async def get(self, url: str, max_age_seconds: int = 3600) -> HttpCache | None:
        threshold = datetime.now(UTC) - timedelta(seconds=max_age_seconds)
        async with self.database.session() as session:
            record = await session.scalar(select(HttpCache).where(HttpCache.url == url))
            fetched_at = _ensure_utc(record.fetched_at) if record else None
            if record and fetched_at and fetched_at >= threshold:
                return record
        return None

    async def upsert(self, url: str, body: str, status_code: int, headers: dict) -> None:
        async with self.database.session() as session:
            record = await session.scalar(select(HttpCache).where(HttpCache.url == url))
            if record is None:
                record = HttpCache(url=url, body=body, status_code=status_code, headers_json=headers)
                session.add(record)
            else:
                record.body = body
                record.status_code = status_code
                record.headers_json = headers
                record.fetched_at = datetime.now(UTC)
            await session.commit()
