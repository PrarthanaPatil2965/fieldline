"""Version-ready API routes for the Fieldline response desk."""

from __future__ import annotations

import math
import os
import time
from typing import Any

from fastapi import APIRouter, Body, HTTPException, Query, Request
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from .translation import LANGUAGES, TranslationError, translate_texts
from .store import HttpError, ReportStore

router = APIRouter(prefix="/api")


class TranslationRequest(BaseModel):
    targetLanguageCode: str
    texts: list[str]


@router.get("/i18n/languages", tags=["translation"])
async def list_translation_languages() -> dict[str, Any]:
    return {
        "languages": [{"code": code, "name": name} for code, name in LANGUAGES.items()],
        "configured": bool(os.environ.get("SARVAM_API_KEY")),
    }


@router.post("/i18n/translate", tags=["translation"])
async def translate_interface(payload: TranslationRequest) -> dict[str, Any]:
    if payload.targetLanguageCode not in LANGUAGES:
        raise HTTPException(status_code=400, detail="Unsupported target language")
    if len(payload.texts) > 60:
        raise HTTPException(status_code=413, detail="Translate at most 60 interface strings per request")
    if any(not isinstance(text, str) or not text.strip() or len(text) > 500 for text in payload.texts):
        raise HTTPException(status_code=400, detail="Each string must contain 1–500 characters")
    try:
        translated = await run_in_threadpool(translate_texts, payload.texts, payload.targetLanguageCode)
    except TranslationError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    return {"translations": translated}


@router.get("/health", tags=["system"])
async def health() -> dict[str, Any]:
    return {"ok": True, "now": int(time.time() * 1000)}


@router.get("/reports", tags=["reports"])
async def list_reports(
    request: Request,
    stale_minutes: str | None = Query(default=None, alias="staleMinutes"),
) -> JSONResponse:
    try:
        stale = float(stale_minutes) if stale_minutes is not None else 0
    except (TypeError, ValueError):
        stale = 0
    kwargs = {"stale_minutes": int(stale)} if math.isfinite(stale) and 0 < stale <= 24 * 60 else {}
    reports = await run_in_threadpool(request.app.state.report_store.list, **kwargs)
    return JSONResponse(reports, headers={"Cache-Control": "no-store"})


@router.post("/reports", tags=["reports"])
async def ingest_report(request: Request, payload: Any = Body(default_factory=dict)) -> JSONResponse:
    result = await run_in_threadpool(request.app.state.report_store.ingest, payload)
    status = 201 if result["result"] == "created" else 200
    return JSONResponse(result, status_code=status, headers={"Cache-Control": "no-store"})


@router.patch("/reports/{report_id}", tags=["reports"])
async def update_report(
    request: Request,
    report_id: str,
    payload: Any = Body(default_factory=dict),
) -> JSONResponse:
    if len(report_id) > 64 or not all(ch.isascii() and (ch.isalnum() or ch == "-") for ch in report_id):
        raise HttpError(404, "not_found", "No report with that id")
    result = await run_in_threadpool(request.app.state.report_store.update, report_id, payload)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.post("/demo/reset", tags=["demo"])
async def reset_demo(request: Request) -> JSONResponse:
    if not request.app.state.allow_reset:
        raise HttpError(404, "not_found", "Unknown endpoint")
    await run_in_threadpool(request.app.state.report_store.reset)
    return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})
