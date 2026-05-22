from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import HTMLResponse
from fastapi.templating import Jinja2Templates

from app.core.config import PROJECT_ROOT

templates = Jinja2Templates(directory=str(PROJECT_ROOT / "app" / "templates"))
router = APIRouter(tags=["miniapp"])


@router.get("/miniapp", response_class=HTMLResponse)
async def miniapp_home(request: Request) -> HTMLResponse:
    return templates.TemplateResponse(
        request=request,
        name="miniapp/index.html",
        context={"title": "Portal Price Intelligence Mini App"},
    )
