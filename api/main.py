"""FastAPI app: same-origin API routes and allow-listed static PWA assets."""

from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse
from starlette.responses import FileResponse

from .routes import router
from .db import Database
from .flood import FloodStore
from .sms import SmsGateway
from .store import HttpError, ReportStore

ROOT = Path(__file__).resolve().parents[1]
STATIC_FILES = {"index.html", "app.js", "flood.js", "i18n.js", "shared.js", "styles.css", "sw.js", "manifest.json", "fieldline.svg", "app.html", "mobile.js", "voice.js", "intro3d.js", "mobile.css"}
SMS_POLL_SECONDS = 1.0


def create_app(
    store: ReportStore | None = None,
    *,
    flood_store: FloodStore | None = None,
    sms_gateway: SmsGateway | None = None,
    allow_reset: bool | None = None,
) -> FastAPI:
    if store is None:
        store = ReportStore(db=Database(os.environ.get("FIELDLINE_DB", str(ROOT / "data" / "fieldline.db"))))
    # The flood store seeds the sensors, so it must exist before the SMS
    # gateway seeds the residents that reference them.
    flood = flood_store or FloodStore(store.db, now=store.now)
    gateway = sms_gateway or SmsGateway(
        store.db,
        now=store.now,
        failure_rate=float(os.environ.get("SMS_FAILURE_RATE", "0.2")),
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        # Background task: the simulated gateway works through its queue.
        task = asyncio.create_task(_sms_worker(gateway))
        try:
            yield
        finally:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    app = FastAPI(
        title="Fieldline Response API",
        version="1.0.0",
        description="Low-connectivity field reporting and coordinator response routes.",
        lifespan=lifespan,
    )
    app.add_middleware(GZipMiddleware, minimum_size=1000)
    app.state.report_store = store
    app.state.flood_store = flood
    app.state.sms_gateway = gateway
    app.state.allow_reset = (
        os.environ.get("FIELDLINE_ALLOW_RESET", "1") != "0" if allow_reset is None else allow_reset
    )
    app.include_router(router)

    @app.exception_handler(HttpError)
    async def handle_store_error(_: Request, exc: HttpError) -> JSONResponse:
        content = {"error": exc.code, "message": str(exc), **exc.extra}
        return JSONResponse(content, status_code=exc.status, headers={"Cache-Control": "no-store"})

    @app.exception_handler(RequestValidationError)
    async def handle_invalid_json(_: Request, __: RequestValidationError) -> JSONResponse:
        return JSONResponse(
            {"error": "bad_json", "message": "Body is not valid JSON"},
            status_code=400,
            headers={"Cache-Control": "no-store"},
        )

    def static_response(name: str) -> FileResponse:
        if name not in STATIC_FILES:
            raise HTTPException(status_code=404, detail="Not found")
        path = ROOT / name
        if not path.is_file():
            raise HTTPException(status_code=404, detail="Not found")
        cache = "no-cache" if name == "sw.js" else "public, max-age=0"
        return FileResponse(path, headers={"Cache-Control": cache})

    @app.get("/", include_in_schema=False)
    async def index() -> FileResponse:
        return static_response("index.html")

    @app.get("/app", include_in_schema=False)
    async def resident_app() -> FileResponse:
        return static_response("app.html")

    @app.get("/{asset_path:path}", include_in_schema=False)
    async def static_asset(asset_path: str) -> FileResponse:
        return static_response(asset_path)

    return app


async def _sms_worker(gateway: SmsGateway) -> None:
    """Run the simulated SMS queue about once a second."""
    while True:
        try:
            await asyncio.to_thread(gateway.process, gateway.now())
        except Exception:  # a bad row must not stop the gateway
            pass
        await asyncio.sleep(SMS_POLL_SECONDS)


app = create_app()
