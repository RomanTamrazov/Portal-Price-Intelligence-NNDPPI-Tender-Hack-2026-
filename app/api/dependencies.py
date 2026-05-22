from __future__ import annotations

from fastapi import Request

from app.bootstrap import AppContainer
from app.services.search import SearchService


def get_container(request: Request) -> AppContainer:
    return request.app.state.container


def get_search_service(request: Request) -> SearchService:
    return get_container(request).search_service
