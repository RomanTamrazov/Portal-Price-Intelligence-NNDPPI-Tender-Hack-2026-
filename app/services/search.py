from __future__ import annotations

import asyncio
import logging
from time import perf_counter
from uuid import UUID

import httpx

from app.connectors.base import BaseConnector
from app.ranking.scorer import OfferRanker
from app.schemas import HistoryItem, RawOffer, SearchRequest, SearchResult, SourceSummary
from app.services.llm import QueryEnricher
from app.services.normalizer import QueryNormalizer
from app.storage.repositories import SearchRepository

logger = logging.getLogger(__name__)


class SearchService:
    def __init__(
        self,
        repository: SearchRepository,
        normalizer: QueryNormalizer,
        enricher: QueryEnricher,
        connectors: dict[str, BaseConnector],
        ranker: OfferRanker,
    ) -> None:
        self.repository = repository
        self.normalizer = normalizer
        self.enricher = enricher
        self.connectors = connectors
        self.ranker = ranker

    async def run_search(self, request: SearchRequest) -> SearchResult:
        started_at = perf_counter()
        search_id = await self.repository.create_job(request.query, request.telegram_user_id)
        timings: dict[str, float] = {}

        try:
            t0 = perf_counter()
            normalized = self.normalizer.normalize(request.query)
            timings["normalize"] = perf_counter() - t0

            t0 = perf_counter()
            normalized = await self.enricher.enrich(normalized, use_llm=request.use_llm)
            timings["enrich"] = perf_counter() - t0
            await self.repository.save_normalized_query(search_id, normalized)

            source_names = request.sources or list(self.connectors.keys())
            tasks = [self._run_connector(name, normalized, request.top_k) for name in source_names if name in self.connectors]
            connector_results = await asyncio.gather(*tasks)

            all_offers: list[RawOffer] = []
            source_errors: dict[str, list[str]] = {}
            for source_name, offers, error, duration in connector_results:
                timings[f"source:{source_name}"] = duration
                if error:
                    source_errors[source_name] = [error]
                all_offers.extend(offers)

            t0 = perf_counter()
            ranked_offers, summaries = self.ranker.rank(normalized, all_offers, top_k=request.top_k)
            timings["rank"] = perf_counter() - t0
            summaries = self._merge_source_errors(source_names, summaries, source_errors)

            status = "completed"
            if source_errors and ranked_offers:
                status = "partial"
            elif source_errors and not ranked_offers:
                status = "failed"

            timings["total"] = perf_counter() - started_at
            errors = [message for messages in source_errors.values() for message in messages]

            await self.repository.save_results(
                search_id=search_id,
                source_summaries=summaries,
                offers=ranked_offers,
                errors=errors,
                timings=timings,
                status=status,
            )
            result = await self.repository.get_result(search_id)
            if result is None:
                raise RuntimeError("Search result was not persisted")
            return result
        except Exception as exc:
            logger.exception("Search orchestration failed")
            timings["total"] = perf_counter() - started_at
            await self.repository.mark_failed(search_id, [str(exc)], timings)
            result = await self.repository.get_result(search_id)
            if result is None:
                raise
            return result

    async def get_result(self, search_id: UUID) -> SearchResult | None:
        return await self.repository.get_result(search_id)

    async def get_history(self, limit: int = 20, telegram_user_id: int | None = None) -> list[HistoryItem]:
        return await self.repository.get_history(limit=limit, telegram_user_id=telegram_user_id)

    async def _run_connector(
        self,
        source_name: str,
        normalized_query,
        top_k: int,
    ) -> tuple[str, list[RawOffer], str | None, float]:
        started = perf_counter()
        connector = self.connectors[source_name]
        try:
            offers = await connector.search(normalized_query, top_k=max(top_k, 8))
            return source_name, offers, None, perf_counter() - started
        except Exception as exc:
            if self._is_expected_connector_error(exc):
                logger.warning("Connector failed: %s: %s", source_name, exc)
            else:
                logger.exception("Connector failed: %s", source_name)
            return (
                source_name,
                [],
                self._humanize_connector_error(source_name, exc),
                perf_counter() - started,
            )

    def _humanize_connector_error(self, source_name: str, exc: Exception) -> str:
        if isinstance(exc, httpx.HTTPStatusError):
            status_code = exc.response.status_code
            if status_code in {403, 451, 498}:
                return (
                    f"{source_name}: источник временно закрыл доступ "
                    "для автоматического запроса"
                )
            if status_code == 429:
                return f"{source_name}: источник ограничил частоту запросов"
            return f"{source_name}: HTTP {status_code}"

        if isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout)):
            return f"{source_name}: временная сетевая ошибка при обращении к источнику"

        error_text = str(exc).lower()
        if "ratelimit" in error_text:
            return f"{source_name}: поисковый провайдер временно ограничил запросы"
        if "err_connection_closed" in error_text:
            return f"{source_name}: источник оборвал соединение"
        return f"{source_name}: {exc.__class__.__name__}"

    def _is_expected_connector_error(self, exc: Exception) -> bool:
        if isinstance(exc, (httpx.HTTPStatusError, httpx.ConnectError, httpx.ConnectTimeout, httpx.ReadTimeout)):
            return True
        error_text = str(exc).lower()
        return "ratelimit" in error_text or "err_connection_closed" in error_text

    def _merge_source_errors(
        self,
        source_names: list[str],
        summaries: list[SourceSummary],
        source_errors: dict[str, list[str]],
    ) -> list[SourceSummary]:
        by_source = {summary.source: summary for summary in summaries}
        merged: list[SourceSummary] = []
        for source in source_names:
            summary = by_source.get(source)
            if summary is None:
                summary = SourceSummary(source=source, offers_found=0)
            summary.errors = source_errors.get(source, summary.errors)
            merged.append(summary)
        return merged
