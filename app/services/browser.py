from __future__ import annotations

import asyncio
import logging

from app.core.config import Settings

logger = logging.getLogger(__name__)


class BrowserRenderer:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings

    async def render(self, url: str) -> str | None:
        try:
            from playwright.async_api import async_playwright
        except Exception:  # pragma: no cover - import may fail if dependency missing
            logger.warning("Playwright import is unavailable")
            return None

        try:
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(headless=True)
                context = await browser.new_context(
                    locale="ru-RU",
                    ignore_https_errors=True,
                    user_agent=(
                        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
                        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0 Safari/537.36"
                    ),
                )
                page = await context.new_page()
                await page.goto(
                    url,
                    wait_until="domcontentloaded",
                    timeout=self.settings.playwright_timeout_ms,
                )
                await asyncio.sleep(1.2)
                content = await page.content()
                await context.close()
                await browser.close()
                return content
        except Exception as exc:
            if self._is_expected_browser_error(exc):
                logger.warning("Playwright rendering skipped for %s: %s", url, exc)
            else:
                logger.exception("Playwright rendering failed for %s", url)
            return None

    def _is_expected_browser_error(self, exc: Exception) -> bool:
        error_text = str(exc).lower()
        return "err_connection_closed" in error_text or "net::" in error_text
