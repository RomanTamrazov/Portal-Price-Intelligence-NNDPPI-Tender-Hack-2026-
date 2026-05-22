from app.core.config import Settings
from app.ranking.scorer import OfferRanker
from app.schemas import NormalizedQuery, RawOffer


def test_ranker_prioritizes_relevant_offer() -> None:
    ranker = OfferRanker(Settings())
    normalized = NormalizedQuery(
        original_query="ноутбук lenovo 16gb",
        corrected_query="ноутбук lenovo 16gb",
        canonical_query="ноутбук lenovo 16gb",
        tokens=["ноутбук", "lenovo", "16gb"],
        lemmas=["ноутбук", "lenovo", "16gb"],
    )
    offers = [
        RawOffer(
            source="yandex_market",
            title="Ноутбук Lenovo IdeaPad 16GB SSD",
            url="https://market.yandex.ru/product/1",
            current_price=55990,
            specs={"brand": "Lenovo"},
        ),
        RawOffer(
            source="ozon",
            title="Сумка для ноутбука 15 дюймов",
            url="https://ozon.ru/product/2",
            current_price=2490,
        ),
        RawOffer(
            source="wildberries",
            title="Ноутбук Lenovo 8GB",
            url="https://wildberries.ru/catalog/3/detail.aspx",
            current_price=42990,
        ),
    ]

    ranked, summaries = ranker.rank(normalized, offers, top_k=3)

    assert ranked[0].source == "yandex_market"
    assert ranked[0].title.startswith("Ноутбук Lenovo")
    assert len(summaries) == 3
