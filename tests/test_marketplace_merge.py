from app.connectors.marketplace import MarketplaceConnector
from app.core.config import Settings
from app.schemas import RawOffer
from app.services.extractors import StructuredDataExtractor


class DummyHttpClient:
    async def get_text(self, url, cache_ttl_seconds=1800):
        return ""


class DummyRenderer:
    async def render(self, url):
        return None


class DemoMarketplaceConnector(MarketplaceConnector):
    source_name = "yandex_market"
    search_url_template = "https://example.com/search?q={query}"
    base_url = "https://example.com"
    link_patterns = ("/card/",)


def test_marketplace_connector_merges_duplicate_url_offers() -> None:
    connector = DemoMarketplaceConnector(
        Settings(),
        DummyHttpClient(),
        StructuredDataExtractor(),
        DummyRenderer(),
    )

    merged = connector._merge_offers(
        [
            RawOffer(
                source="yandex_market",
                title="Спиннер — купить по низкой цене на Яндекс Маркете",
                url="https://example.com/card/1",
            ),
            RawOffer(
                source="yandex_market",
                title="Металлический спиннер антистресс",
                url="https://example.com/card/1",
                snippet="Металлический спиннер антистресс",
            ),
            RawOffer(
                source="yandex_market",
                title="Цена с картой Яндекс Пэй 421 ₽ вместо 421 ₽Пэй",
                url="https://example.com/card/1",
                current_price=421,
                snippet="Цена 421 ₽, материал металл",
            ),
        ]
    )

    assert len(merged) == 1
    assert merged[0].title == "Металлический спиннер антистресс"
    assert merged[0].current_price == 421
