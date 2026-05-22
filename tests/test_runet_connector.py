from app.connectors.runet import RunetDiscoveryConnector
from app.core.config import Settings
from app.services.extractors import StructuredDataExtractor


class DummyHttpClient:
    async def get_text(self, url, cache_ttl_seconds=1800, use_cache=True):
        raise RuntimeError("not used")


class DummyRenderer:
    async def render(self, url):
        return None


class FakeDDGS:
    init_kwargs = None

    def __init__(self, **kwargs):
        FakeDDGS.init_kwargs = kwargs

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def text(self, query, region, safesearch, max_results):
        return [
            {
                "href": "https://example.com/item",
                "query": query,
                "region": region,
                "safesearch": safesearch,
                "max_results": max_results,
            }
        ]


def test_ddg_search_uses_supported_constructor_kwargs(monkeypatch) -> None:
    monkeypatch.setattr("app.connectors.runet.DDGS", FakeDDGS)
    connector = RunetDiscoveryConnector(
        Settings(),
        DummyHttpClient(),
        StructuredDataExtractor(),
        DummyRenderer(),
    )

    results = connector._ddg_search("спиннер купить цена")

    assert results[0]["href"] == "https://example.com/item"
    assert "impersonate" not in FakeDDGS.init_kwargs
    assert FakeDDGS.init_kwargs["timeout"] >= 10


def test_runet_search_result_fallback_preserves_link_and_snippet() -> None:
    connector = RunetDiscoveryConnector(
        Settings(),
        DummyHttpClient(),
        StructuredDataExtractor(),
        DummyRenderer(),
    )

    offer = connector._offer_from_search_result(
        {
            "title": "Купить лучшие кухонные ножи в сети ножевых магазинов",
            "href": "https://messermeister.ru/catalogue/kuhonnye_nozhi/",
            "snippet": "Огромный выбор качественных ножей для кухни в самой большой сети ножевых магазинов.",
            "domain": "messermeister.ru",
        }
    )

    assert offer is not None
    assert offer.source == "runet"
    assert str(offer.url) == "https://messermeister.ru/catalogue/kuhonnye_nozhi/"
    assert offer.current_price is None
    assert "ножей для кухни" in (offer.snippet or "")
