from __future__ import annotations

from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from app.api.router import router as api_router
from app.bootstrap import AppContainer, build_container
from app.core.config import PROJECT_ROOT, Settings
from app.core.logging import configure_logging
from app.miniapp.router import router as miniapp_router


def create_app(settings: Settings | None = None, container: AppContainer | None = None) -> FastAPI:
    configure_logging()
    container = container or build_container(settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        await container.startup()
        try:
            yield
        finally:
            await container.shutdown()

    app = FastAPI(title=container.settings.app_name, version="0.1.0", lifespan=lifespan)
    app.state.container = container

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    app.include_router(api_router)
    app.include_router(miniapp_router)
    app.mount("/static", StaticFiles(directory=str(PROJECT_ROOT / "app" / "miniapp" / "static")), name="static")

    return app
