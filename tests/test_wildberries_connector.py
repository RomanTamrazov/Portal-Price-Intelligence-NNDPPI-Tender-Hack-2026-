from app.connectors.wildberries import WildberriesConnector
from app.core.config import Settings
from app.services.extractors import StructuredDataExtractor


class DummyHttpClient:
    async def get_text(self, url, cache_ttl_seconds=1800):
        return ""


class DummyRenderer:
    async def render(self, url):
        return None


def test_wildberries_connector_parses_api_payload() -> None:
    connector = WildberriesConnector(
        Settings(),
        DummyHttpClient(),
        StructuredDataExtractor(),
        DummyRenderer(),
    )

    offers = connector._offers_from_api_payload(
        {
            "products": [
                {
                    "id": 215142823,
                    "name": "Спиннер Симпл-димпл цвета МИКС",
                    "brand": "Funny Toys",
                    "supplier": "Сима-Ленд Игрушка I",
                    "reviewRating": 4.7,
                    "feedbacks": 249,
                    "entity": "фиджет спиннеры",
                    "sizes": [
                        {
                            "price": {
                                "basic": 39200,
                                "product": 9700,
                            }
                        }
                    ],
                }
            ]
        }
    )

    assert len(offers) == 1
    assert offers[0].current_price == 97
    assert offers[0].specs["brand"] == "Funny Toys"
    assert str(offers[0].url).endswith("/215142823/detail.aspx")
