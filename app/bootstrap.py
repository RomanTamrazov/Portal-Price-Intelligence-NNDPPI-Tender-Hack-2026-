from __future__ import annotations

from dataclasses import dataclass

from app.connectors.ozon import OzonConnector
from app.connectors.runet import RunetDiscoveryConnector
from app.connectors.wildberries import WildberriesConnector
from app.connectors.yandex_market import YandexMarketConnector
from app.core.config import Settings
from app.ranking.scorer import OfferRanker
from app.services.browser import BrowserRenderer
from app.services.extractors import StructuredDataExtractor
from app.services.http_client import CachedHttpClient
from app.services.llm import QueryEnricher
from app.services.normalizer import QueryNormalizer
from app.services.search import SearchService
from app.storage.db import Database
from app.storage.repositories import CacheRepository, SearchRepository


@dataclass
class AppContainer:
    settings: Settings
    database: Database
    search_repository: SearchRepository
    cache_repository: CacheRepository
    http_client: CachedHttpClient
    renderer: BrowserRenderer
    extractor: StructuredDataExtractor
    normalizer: QueryNormalizer
    enricher: QueryEnricher
    ranker: OfferRanker
    search_service: SearchService
    connectors: dict
    _started: bool = False

    async def startup(self) -> None:
        if self._started:
            return
        await self.database.create_all()
        self._started = True

    async def shutdown(self) -> None:
        await self.http_client.close()
        await self.enricher.close()
        await self.database.dispose()
        self._started = False


def build_container(settings: Settings | None = None) -> AppContainer:
    settings = settings or Settings()
    database = Database(settings)
    cache_repository = CacheRepository(database)
    http_client = CachedHttpClient(settings, cache_repository)
    renderer = BrowserRenderer(settings)
    extractor = StructuredDataExtractor()
    normalizer = QueryNormalizer()
    enricher = QueryEnricher(settings)
    ranker = OfferRanker(settings)
    search_repository = SearchRepository(database)

    connectors = {
        "yandex_market": YandexMarketConnector(settings, http_client, extractor, renderer),
        "ozon": OzonConnector(settings, http_client, extractor, renderer),
        "wildberries": WildberriesConnector(settings, http_client, extractor, renderer),
        "runet": RunetDiscoveryConnector(settings, http_client, extractor, renderer),
    }

    search_service = SearchService(
        repository=search_repository,
        normalizer=normalizer,
        enricher=enricher,
        connectors=connectors,
        ranker=ranker,
    )

    return AppContainer(
        settings=settings,
        database=database,
        search_repository=search_repository,
        cache_repository=cache_repository,
        http_client=http_client,
        renderer=renderer,
        extractor=extractor,
        normalizer=normalizer,
        enricher=enricher,
        ranker=ranker,
        search_service=search_service,
        connectors=connectors,
    )
