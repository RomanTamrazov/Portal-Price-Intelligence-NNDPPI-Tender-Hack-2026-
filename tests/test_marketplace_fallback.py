from pathlib import Path

import pytest

from app.connectors.yandex_market import YandexMarketConnector
from app.core.config import Settings
from app.schemas import NormalizedQuery
from app.services.extractors import StructuredDataExtractor

FIXTURES = Path(__file__).parent / "fixtures"


class FailingHttpClient:
    async def get_text(self, url, cache_ttl_seconds=1800):
        raise RuntimeError("blocked")


class StaticRenderer:
    async def render(self, url):
        return (FIXTURES / "yandex_search.html").read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_marketplace_connector_falls_back_to_renderer() -> None:
    connector = YandexMarketConnector(
        Settings(),
        FailingHttpClient(),
        StructuredDataExtractor(),
        StaticRenderer(),
    )

    result = await connector.search(
        NormalizedQuery(
            original_query="ноутбук lenovo",
            corrected_query="ноутбук lenovo",
            canonical_query="ноутбук lenovo",
        ),
        top_k=5,
    )

    assert result
    assert result[0].current_price == 59990
