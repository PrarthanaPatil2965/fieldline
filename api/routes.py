"""Version-ready API routes for the Fieldline response desk."""

from __future__ import annotations

import math
import os
import time
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse

from .translation import LANGUAGES, TranslationError, translate_texts
from . import speech
from .store import HttpError, ReportStore
from .auth import login, require_coordinator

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


@router.get("/speech/status", tags=["speech"])
async def speech_status() -> dict[str, Any]:
    return {"configured": speech.configured()}


@router.post("/speech/transcribe", tags=["speech"])
async def transcribe_speech(request: Request, lang: str = Query("unknown", max_length=10)) -> dict[str, Any]:
    """Body: raw 16 kHz mono WAV bytes (Content-Type: audio/wav). Returns {transcript, languageCode}."""
    audio = await request.body()
    try:
        return await run_in_threadpool(speech.transcribe, audio, lang)
    except speech.SpeechError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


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


@router.post("/auth/login", tags=["auth"])
async def coordinator_login(payload: Any = Body(default_factory=dict)) -> JSONResponse:
    if not isinstance(payload, dict):
        raise HttpError(400, "bad_json", "Body must be a JSON object")
    return JSONResponse(login(payload.get("username"), payload.get("password")), headers={"Cache-Control": "no-store"})


@router.get("/auth/me", tags=["auth"])
async def coordinator_me(session: dict = Depends(require_coordinator)) -> dict[str, Any]:
    return {"user": session["user"], "role": session["role"]}


@router.patch("/reports/{report_id}", tags=["reports"])
async def update_report(
    request: Request,
    report_id: str,
    payload: Any = Body(default_factory=dict),
    session: dict = Depends(require_coordinator),
) -> JSONResponse:
    if len(report_id) > 64 or not all(ch.isascii() and (ch.isalnum() or ch == "-") for ch in report_id):
        raise HttpError(404, "not_found", "No report with that id")
    if isinstance(payload, dict):
        payload = {**payload, "by": session["user"]}  # the server, not the browser, says who made the change
    result = await run_in_threadpool(request.app.state.report_store.update, report_id, payload)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.post("/demo/reset", tags=["demo"])
async def reset_demo(request: Request, _: dict = Depends(require_coordinator)) -> JSONResponse:
    if not request.app.state.allow_reset:
        raise HttpError(404, "not_found", "Unknown endpoint")
    await run_in_threadpool(request.app.state.report_store.reset)
    await run_in_threadpool(request.app.state.flood_store.load_scenario, "flood", True)
    return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})


# ---------- flood early warning ----------
@router.get("/flood/state", tags=["flood"])
async def flood_state(request: Request, step: str | None = Query(default=None)) -> JSONResponse:
    index = int(step) if step is not None and step.lstrip("-").isdigit() else None
    result = await run_in_threadpool(request.app.state.flood_store.state, index)
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.post("/flood/scenario", tags=["flood"])
async def flood_scenario(request: Request, payload: Any = Body(default_factory=dict), _: dict = Depends(require_coordinator)) -> JSONResponse:
    if not isinstance(payload, dict):
        raise HttpError(400, "bad_json", "Body must be a JSON object")
    result = await run_in_threadpool(request.app.state.flood_store.load_scenario, payload.get("scenario"), bool(payload.get("faults")))
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


@router.post("/flood/readings", tags=["flood"])
async def flood_reading(request: Request, payload: Any = Body(default_factory=dict), _: dict = Depends(require_coordinator)) -> JSONResponse:
    result = await run_in_threadpool(request.app.state.flood_store.add_reading, payload)
    return JSONResponse(result, status_code=201, headers={"Cache-Control": "no-store"})


@router.post("/flood/alerts/ack", tags=["flood"])
async def flood_ack(request: Request, payload: Any = Body(default_factory=dict), session: dict = Depends(require_coordinator)) -> JSONResponse:
    key = payload.get("key") if isinstance(payload, dict) else None
    result = await run_in_threadpool(request.app.state.flood_store.acknowledge, key, session["user"])
    return JSONResponse(result, headers={"Cache-Control": "no-store"})


# ---------- SMS broadcast (simulated gateway) ----------
def _alert_key(payload: Any) -> str:
    key = payload.get("key") if isinstance(payload, dict) else None
    if not isinstance(key, str) or not 3 <= len(key) <= 120:
        raise HttpError(400, "invalid_broadcast", "key is required")
    return key


@router.post("/flood/alerts/broadcast", tags=["flood"])
async def flood_broadcast(
    request: Request,
    payload: Any = Body(default_factory=dict),
    _: dict = Depends(require_coordinator),
) -> JSONResponse:
    if not isinstance(payload, dict):
        raise HttpError(400, "invalid_broadcast", "Body must be a JSON object")
    key = _alert_key(payload)
    alert = await run_in_threadpool(request.app.state.flood_store.find_alert, key)
    if not alert:
        raise HttpError(400, "invalid_broadcast", "No alert with that key")
    zones = request.app.state.flood_store.zones_for_alert(alert)
    result = await run_in_threadpool(request.app.state.sms_gateway.queue, alert, zones)
    return JSONResponse({"ok": True, **result}, headers={"Cache-Control": "no-store"})


@router.get("/flood/broadcasts", tags=["flood"])
async def flood_broadcasts(request: Request) -> JSONResponse:
    result = await run_in_threadpool(request.app.state.sms_gateway.broadcasts)
    return JSONResponse({"broadcasts": result}, headers={"Cache-Control": "no-store"})


@router.post("/flood/broadcasts/retry", tags=["flood"])
async def flood_broadcast_retry(
    request: Request,
    payload: Any = Body(default_factory=dict),
    _: dict = Depends(require_coordinator),
) -> JSONResponse:
    if not isinstance(payload, dict):
        raise HttpError(400, "invalid_broadcast", "Body must be a JSON object")
    key = _alert_key(payload)
    alert = await run_in_threadpool(request.app.state.flood_store.find_alert, key)
    if not alert:
        raise HttpError(400, "invalid_broadcast", "No alert with that key")
    result = await run_in_threadpool(request.app.state.sms_gateway.retry, key)
    return JSONResponse({"ok": True, **result}, headers={"Cache-Control": "no-store"})
