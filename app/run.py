from __future__ import annotations

import argparse
import asyncio

import uvicorn

from app.bootstrap import build_container
from app.bot.main import run_bot
from app.core.config import Settings
from app.main import create_app


async def _run_all(settings: Settings) -> None:
    container = build_container(settings)
    app = create_app(settings=settings, container=container)
    await container.startup()

    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host=settings.host,
            port=settings.port,
            log_level="info",
        )
    )
    api_task = asyncio.create_task(server.serve())
    bot_task = asyncio.create_task(run_bot(container))
    pending: set[asyncio.Task] = set()

    try:
        done, pending = await asyncio.wait(
            {api_task, bot_task},
            return_when=asyncio.FIRST_EXCEPTION,
        )
        for task in done:
            exc = task.exception()
            if exc is not None:
                raise exc
    finally:
        for task in pending:
            task.cancel()
        await container.shutdown()


def main() -> None:
    parser = argparse.ArgumentParser(description="Portal Price Intelligence runner")
    parser.add_argument("mode", choices=["api", "bot", "all"], nargs="?", default="api")
    args = parser.parse_args()
    settings = Settings()

    if args.mode == "api":
        uvicorn.run(create_app(settings=settings), host=settings.host, port=settings.port, log_level="info")
        return
    if args.mode == "bot":
        asyncio.run(run_bot(build_container(settings)))
        return
    asyncio.run(_run_all(settings))
