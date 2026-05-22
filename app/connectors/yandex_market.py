from __future__ import annotations

from app.connectors.marketplace import MarketplaceConnector


class YandexMarketConnector(MarketplaceConnector):
    source_name = "yandex_market"
    base_url = "https://market.yandex.ru"
    search_url_template = "https://market.yandex.ru/search?text={query}"
    link_patterns = ("/card/", "/product--", "/offer/")
