import httpx
import pytest

from app.core.config import Settings
from app.services.http_client import CachedHttpClient


class DummyCacheRepository:
    def __init__(self) -> None:
        self.saved: list[dict] = []

    async def get(self, url: str, max_age_seconds: int = 3600):
        return None

    async def upsert(self, url: str, body: str, status_code: int, headers: dict) -> None:
        self.saved.append(
            {
                "url": url,
                "body": body,
                "status_code": status_code,
                "headers": headers,
            }
        )


class DummyAiohttpResponse:
    status = 200
    headers = {"content-type": "text/html; charset=utf-8"}
    url = "https://example.com/search"

    async def text(self, errors: str = "strict") -> str:
        return "<html>fallback ok</html>"


class DummyAiohttpRequestContext:
    def __init__(self, response: DummyAiohttpResponse) -> None:
        self.response = response

    async def __aenter__(self) -> DummyAiohttpResponse:
        return self.response

    async def __aexit__(self, exc_type, exc, tb) -> bool:
        return False


class DummyAiohttpSession:
    def __init__(self, *args, **kwargs) -> None:
        pass

    async def __aenter__(self) -> "DummyAiohttpSession":
        return self

    async def __aexit__(self, exc_type, exc, tb) -> bool:
        return False

    def get(self, url: str, allow_redirects: bool = True) -> DummyAiohttpRequestContext:
        return DummyAiohttpRequestContext(DummyAiohttpResponse())


@pytest.mark.asyncio
async def test_http_client_falls_back_to_aiohttp(monkeypatch) -> None:
    cache_repository = DummyCacheRepository()
    client = CachedHttpClient(Settings(), cache_repository)

    async def failing_get(url: str):
        raise httpx.ConnectError("boom", request=httpx.Request("GET", url))

    monkeypatch.setattr(client.client, "get", failing_get)
    monkeypatch.setattr("app.services.http_client.aiohttp.ClientSession", DummyAiohttpSession)

    try:
        body = await client.get_text("https://example.com/search")
    finally:
        await client.close()

    assert body == "<html>fallback ok</html>"
    assert cache_repository.saved[0]["status_code"] == 200
    assert cache_repository.saved[0]["url"] == "https://example.com/search"
