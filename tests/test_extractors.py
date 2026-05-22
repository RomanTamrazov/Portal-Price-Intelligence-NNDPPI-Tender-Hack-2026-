from pathlib import Path

from app.services.extractors import StructuredDataExtractor

FIXTURES = Path(__file__).parent / "fixtures"


def test_extract_json_ld_product_offer() -> None:
    html = (FIXTURES / "runet_product.html").read_text(encoding="utf-8")
    extractor = StructuredDataExtractor()

    offers = extractor.extract_product_offers(html, "https://printer.example/product/xp365b", "runet")

    assert len(offers) == 1
    assert offers[0].title == "Термопринтер этикеток XPrinter XP-365B"
    assert offers[0].current_price == 12990


def test_extract_search_cards_from_marketplace_fixture() -> None:
    html = (FIXTURES / "yandex_search.html").read_text(encoding="utf-8")
    extractor = StructuredDataExtractor()

    offers = extractor.extract_search_cards(
        html=html,
        base_url="https://market.yandex.ru",
        source="yandex_market",
        link_patterns=("/product--",),
    )

    assert len(offers) == 1
    assert offers[0].current_price == 59990
    assert "Lenovo" in offers[0].title
