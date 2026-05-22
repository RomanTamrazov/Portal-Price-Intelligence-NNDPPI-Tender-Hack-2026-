from app.connectors.ozon import OzonConnector
from app.core.config import Settings
from app.services.extractors import StructuredDataExtractor


class DummyHttpClient:
    async def get_text(self, url, cache_ttl_seconds=1800, use_cache=True):
        return ""


class DummyRenderer:
    async def render(self, url):
        return None


def test_ozon_connector_parses_duckduckgo_results() -> None:
    connector = OzonConnector(
        Settings(),
        DummyHttpClient(),
        StructuredDataExtractor(),
        DummyRenderer(),
    )

    offers = connector._offers_from_results(
        [
            {
                "title": "Спиннеры - Купить Спиннер На Ozon По Низкой Цене",
                "href": "https://www.ozon.ru/product/spinner-antistress-krasnyy-264299112/",
                "snippet": "Цена что надо 264 ₽ 299 ₽ −12% Классический спиннер - антистресс красный",
                "domain": "www.ozon.ru",
            },
            {
                "title": "Спиннер , антистресс для рук , спинер металлический",
                "href": "https://www.ozon.ru/product/spinner-antistress-dlya-ruk-spiner-metallicheskiy-2140074620/",
                "snippet": "Вращающийся спиннер позволит вам сосредоточиться на процессе.",
                "domain": "www.ozon.ru",
            },
        ]
    )

    assert len(offers) == 2
    assert offers[0].current_price == 264
    assert offers[0].title == "Цена что надо 264 ₽ 299 ₽ −12% Классический спиннер - антистресс красный"
    assert "/product/" in str(offers[1].url)


def test_ozon_connector_strips_generic_marketplace_suffixes() -> None:
    connector = OzonConnector(
        Settings(),
        DummyHttpClient(),
        StructuredDataExtractor(),
        DummyRenderer(),
    )

    offers = connector._offers_from_results(
        [
            {
                "title": "Набор кухонных ножей купить c доставкой на OZON по низкой цене (1829484451)",
                "href": "https://www.ozon.ru/product/wowzilla-nabor-kuhonnyh-nozhey-nozhi-kuhonnye-iz-6-predmetov-1829484451/",
                "snippet": "Набор ножей – это набор необходимых инструментов для кухни.",
                "domain": "www.ozon.ru",
            }
        ]
    )

    assert len(offers) == 1
    assert offers[0].title == "Набор кухонных ножей"
    assert offers[0].current_price is None
