from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query

from app.api.dependencies import get_search_service
from app.schemas import HistoryItem, SearchJobResponse, SearchRequest, SearchResult
from app.services.search import SearchService

router = APIRouter(prefix="/api/v1", tags=["search"])


@router.get("/health")
async def healthcheck() -> dict[str, str]:
    return {"status": "ok"}


@router.post("/search", response_model=SearchJobResponse)
async def create_search(
    payload: SearchRequest,
    search_service: SearchService = Depends(get_search_service),
) -> SearchJobResponse:
    result = await search_service.run_search(payload)
    return SearchJobResponse(search_id=result.search_id, status=result.status)


@router.get("/search/{search_id}", response_model=SearchResult)
async def get_search(
    search_id: UUID,
    search_service: SearchService = Depends(get_search_service),
) -> SearchResult:
    result = await search_service.get_result(search_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Search not found")
    return result


@router.get("/history", response_model=list[HistoryItem])
async def get_history(
    limit: int = Query(default=20, ge=1, le=100),
    telegram_user_id: int | None = Query(default=None),
    search_service: SearchService = Depends(get_search_service),
) -> list[HistoryItem]:
    return await search_service.get_history(limit=limit, telegram_user_id=telegram_user_id)
