from __future__ import annotations

import asyncio
import re
from abc import ABC, abstractmethod
from urllib.parse import parse_qs, quote_plus, unquote, urlparse
from urllib.request import Request, urlopen

from selectolax.parser import HTMLParser

from app.core.config import Settings
from app.schemas import NormalizedQuery, RawOffer, SourceName
from app.services.browser import BrowserRenderer
from app.services.extractors import StructuredDataExtractor, normalize_text
from app.services.http_client import CachedHttpClient


class BaseConnector(ABC):
    source_name: SourceName

    def __init__(
        self,
        settings: Settings,
        http_client: CachedHttpClient,
        extractor: StructuredDataExtractor,
        renderer: BrowserRenderer,
    ) -> None:
        self.settings = settings
        self.http_client = http_client
        self.extractor = extractor
        self.renderer = renderer
        self.semaphore = asyncio.Semaphore(settings.rate_limit_per_source)

    @abstractmethod
    async def search(self, normalized_query: NormalizedQuery, top_k: int = 10) -> list[RawOffer]:
        raise NotImplementedError

    async def _fetch_text(
        self,
        url: str,
        *,
        cache_ttl_seconds: int = 1800,
        use_cache: bool = True,
    ) -> str:
        async with self.semaphore:
            return await self.http_client.get_text(
                url,
                cache_ttl_seconds=cache_ttl_seconds,
                use_cache=use_cache,
            )

    async def _search_duckduckgo_html(
        self,
        query: str,
        *,
        cache_ttl_seconds: int = 900,
    ) -> list[dict[str, str]]:
        url = f"https://html.duckduckgo.com/html/?q={quote_plus(query)}&kl=ru-ru"
        html = await self._fetch_text(
            url,
            cache_ttl_seconds=cache_ttl_seconds,
            use_cache=False,
        )
        return self._extract_duckduckgo_results(html)

    async def _search_yahoo(
        self,
        query: str,
        *,
        cache_ttl_seconds: int = 900,
    ) -> list[dict[str, str]]:
        del cache_ttl_seconds
        url = f"https://search.yahoo.com/search?p={quote_plus(query)}&ei=UTF-8"
        html = await asyncio.to_thread(self._fetch_search_page, url)
        return self._extract_yahoo_results(html)

    def _fetch_search_page(self, url: str) -> str:
        request = Request(
            url,
            headers={
                "User-Agent": (
                    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36"
                ),
                "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
            },
        )
        with urlopen(request, timeout=max(int(self.settings.request_timeout_seconds), 10)) as response:
            return response.read().decode("utf-8", "ignore")

    def _extract_duckduckgo_results(self, html: str) -> list[dict[str, str]]:
        tree = HTMLParser(html)
        results: list[dict[str, str]] = []

        for node in tree.css(".result"):
            link = node.css_first(".result__a")
            if link is None:
                continue

            href = self._unwrap_search_redirect(link.attributes.get("href", ""))
            if not href.startswith(("http://", "https://")):
                continue

            snippet_node = node.css_first(".result__snippet")
            title = normalize_text(link.text(deep=True))
            snippet = normalize_text(snippet_node.text(deep=True) if snippet_node else "")
            if not title:
                continue

            results.append(
                {
                    "title": title,
                    "href": href,
                    "snippet": snippet,
                    "domain": urlparse(href).netloc.lower(),
                }
            )

        return results

    def _extract_yahoo_results(self, html: str) -> list[dict[str, str]]:
        tree = HTMLParser(html)
        results: list[dict[str, str]] = []

        for node in tree.css("div#web li"):
            link = node.css_first(".compTitle a") or node.css_first("a")
            if link is None:
                continue

            href = self._unwrap_yahoo_redirect(link.attributes.get("href", ""))
            if not href.startswith(("http://", "https://")):
                continue

            title_node = node.css_first("h3 .title") or node.css_first("h3")
            snippet_node = node.css_first(".compText p")
            title = normalize_text(title_node.text(deep=True) if title_node else "")
            snippet = normalize_text(snippet_node.text(deep=True) if snippet_node else "")
            if not title:
                continue

            results.append(
                {
                    "title": title,
                    "href": href,
                    "snippet": snippet,
                    "domain": urlparse(href).netloc.lower(),
                }
            )

        return results

    def _unwrap_search_redirect(self, href: str) -> str:
        if href.startswith("//"):
            href = f"https:{href}"

        parsed = urlparse(href)
        if "duckduckgo.com" not in parsed.netloc:
            return href

        target = parse_qs(parsed.query).get("uddg", [""])[0]
        return unquote(target) if target else href

    def _unwrap_yahoo_redirect(self, href: str) -> str:
        if href.startswith("//"):
            href = f"https:{href}"

        parsed = urlparse(href)
        if "search.yahoo.com" not in parsed.netloc and "r.search.yahoo.com" not in parsed.netloc:
            return href

        match = re.search(r"/RU=([^/]+)/RK=", parsed.path)
        if match:
            return unquote(match.group(1))

        match = re.search(r"/RU=([^/]+)", parsed.path)
        if match:
            return unquote(match.group(1))

        return href
