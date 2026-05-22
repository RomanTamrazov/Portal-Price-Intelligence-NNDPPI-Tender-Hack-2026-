from __future__ import annotations

import logging

import aiohttp
import httpx

from app.core.config import Settings
from app.storage.repositories import CacheRepository

logger = logging.getLogger(__name__)


class CachedHttpClient:
    def __init__(self, settings: Settings, cache_repository: CacheRepository) -> None:
        self.settings = settings
        self.cache_repository = cache_repository
        self._headers = {
            "User-Agent": (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36"
            ),
            "Accept-Language": "ru-RU,ru;q=0.9,en;q=0.8",
        }
        self.client = httpx.AsyncClient(
            timeout=settings.request_timeout_seconds,
            follow_redirects=True,
            headers=self._headers,
        )

    async def get_text(
        self,
        url: str,
        *,
        use_cache: bool = True,
        cache_ttl_seconds: int = 1800,
    ) -> str:
        if use_cache:
            cached = await self.cache_repository.get(url, max_age_seconds=cache_ttl_seconds)
            if cached is not None:
                return cached.body

        response = await self._request(url)
        response.raise_for_status()
        body = response.text

        content_type = response.headers.get("content-type", "")
        if response.status_code == 200 and (
            "text" in content_type or "json" in content_type or "html" in content_type
        ):
            try:
                await self.cache_repository.upsert(
                    url=url,
                    body=body,
                    status_code=response.status_code,
                    headers=dict(response.headers),
                )
            except Exception:  # pragma: no cover - cache should not break retrieval
                logger.exception("Failed to cache HTTP response for %s", url)

        return body

    async def get_json(self, url: str, *, use_cache: bool = False) -> dict:
        text = await self.get_text(url, use_cache=use_cache)
        return httpx.Response(200, text=text).json()

    async def _request(self, url: str) -> httpx.Response:
        try:
            return await self.client.get(url)
        except httpx.RequestError as exc:
            logger.warning("HTTPX request failed for %s, retrying with aiohttp: %s", url, exc)
            return await self._request_with_aiohttp(url, exc)

    async def _request_with_aiohttp(
        self,
        url: str,
        original_error: httpx.RequestError,
    ) -> httpx.Response:
        timeout = aiohttp.ClientTimeout(total=self.settings.request_timeout_seconds)
        request = httpx.Request("GET", url)

        try:
            async with aiohttp.ClientSession(
                headers=self._headers,
                timeout=timeout,
            ) as session:
                async with session.get(url, allow_redirects=True) as response:
                    body = await response.text(errors="ignore")
                    headers = {
                        key: value
                        for key, value in response.headers.items()
                        if key.lower() not in {"content-encoding", "content-length", "transfer-encoding"}
                    }
                    return httpx.Response(
                        status_code=response.status,
                        headers=headers,
                        request=request,
                        text=body,
                    )
        except TimeoutError as exc:
            raise httpx.ConnectTimeout(
                f"aiohttp fallback timed out for {url}",
                request=request,
            ) from exc
        except aiohttp.ClientError as exc:
            logger.warning("Aiohttp fallback failed for %s: %s", url, exc)
            raise original_error from exc

    async def close(self) -> None:
        await self.client.aclose()
