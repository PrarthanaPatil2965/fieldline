"""Coordinator sign-in. Field reporters need no account (their devices sign
reports); coordinator actions require a bearer token checked on the server.

Demo credentials come from the environment (see .env.example):
    COORDINATOR_USER      default "coordinator"
    COORDINATOR_PASSWORD  default "riverbend-demo"
"""

from __future__ import annotations

import hmac
import os
import secrets
import threading
import time

from fastapi import Header

from .store import HttpError

SESSION_HOURS = 12
_sessions: dict[str, dict] = {}
_lock = threading.Lock()


def _credentials() -> tuple[str, str]:
    return os.environ.get("COORDINATOR_USER", "coordinator"), os.environ.get("COORDINATOR_PASSWORD", "riverbend-demo")


def login(username: object, password: object) -> dict:
    user, secret = _credentials()
    ok_user = isinstance(username, str) and hmac.compare_digest(username.encode(), user.encode())
    ok_pass = isinstance(password, str) and hmac.compare_digest(password.encode(), secret.encode())
    if not (ok_user and ok_pass):
        raise HttpError(401, "bad_credentials", "Wrong username or password")
    token = secrets.token_urlsafe(32)
    with _lock:
        now = time.time()
        for key in [k for k, v in _sessions.items() if v["expires"] < now]:
            del _sessions[key]
        _sessions[token] = {"user": user, "role": "coordinator", "expires": now + SESSION_HOURS * 3600}
    return {"token": token, "user": user, "role": "coordinator", "expiresInHours": SESSION_HOURS}


def require_coordinator(authorization: str | None = Header(default=None)) -> dict:
    """FastAPI dependency: 401 unless a valid coordinator token is sent."""
    token = authorization[7:] if authorization and authorization.startswith("Bearer ") else None
    with _lock:
        session = _sessions.get(token) if token else None
        if session and session["expires"] < time.time():
            _sessions.pop(token, None)
            session = None
    if not session:
        raise HttpError(401, "auth_required", "Coordinator sign-in required")
    return session
