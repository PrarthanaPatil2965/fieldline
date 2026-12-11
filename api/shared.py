"""Small pieces of Fieldline business logic shared by API routes and storage."""

from __future__ import annotations

import json
import math
from typing import Any

CATEGORIES = ("medical", "water", "rescue", "shelter", "infrastructure", "other")
SEVERITIES = ("critical", "urgent", "routine")
STATUSES = ("open", "acknowledged", "assigned", "resolved")
TEAMS = (
    "Northbank crew",
    "East shelter team",
    "Rapid medical unit",
    "Boat rescue unit",
    "Water & sanitation team",
)
SIGNED_FIELDS = (
    "id", "deviceId", "deviceSeq", "category", "severity", "summary",
    "peopleAffected", "location", "lat", "lng", "locationSource", "reporter",
    "createdAt",
)
WEIGHTS = {"urgency": 55, "people": 25, "age": 20}
STALE_MINUTES_DEFAULT = 30
_URGENCY_FACTOR = {"critical": 1.0, "urgent": 0.6, "routine": 0.25}


def _js_round(number: float) -> int:
    """Match JavaScript Math.round for the non-negative values used here."""
    return math.floor(number + 0.5)


def priority(report: dict[str, Any], now: int | float) -> dict[str, Any]:
    severity = report.get("severity") or "routine"
    urgency_factor = _URGENCY_FACTOR.get(severity, _URGENCY_FACTOR["routine"])
    people = max(0, int(report.get("peopleAffected") or 0))
    people_factor = min(1.0, math.log10(1 + people) / math.log10(101))
    created_at = float(report.get("createdAt") or now)
    end = float(report.get("updatedAt") or now) if report.get("status") == "resolved" else float(now)
    age_minutes = max(0.0, (end - created_at) / 60000)
    age_factor = min(1.0, age_minutes / 120)
    factors = [
        {
            "key": "urgency", "label": "Urgency", "weight": 55,
            "points": urgency_factor * 55, "detail": severity,
        },
        {
            "key": "people", "label": "People affected", "weight": 25,
            "points": people_factor * 25,
            "detail": f"{people} {'person' if people == 1 else 'people'}",
        },
        {
            "key": "age", "label": "Time waiting", "weight": 20,
            "points": age_factor * 20, "detail": f"{_js_round(age_minutes)} min since capture",
        },
    ]
    score = _js_round(sum(factor["points"] for factor in factors))
    for factor in factors:
        factor["points"] = _js_round(factor["points"] * 10) / 10
    band = "P1" if score >= 60 else "P2" if score >= 35 else "P3"
    return {"score": score, "band": band, "factors": factors}


def attention_reasons(
    report: dict[str, Any], now: int | float, stale_minutes: int = STALE_MINUTES_DEFAULT
) -> list[str]:
    if report.get("status") == "resolved":
        return []
    stale_ms = (stale_minutes or STALE_MINUTES_DEFAULT) * 60000
    last = float(
        report.get("updatedAt")
        or report.get("receivedAt")
        or report.get("createdAt")
        or now
    )
    reasons = []
    if not report.get("assignee"):
        reasons.append("unassigned")
    if float(now) - last > stale_ms:
        reasons.append("stale")
    return reasons


def canonical_payload(report: dict[str, Any]) -> str:
    # The browser uses JSON.stringify over this ordered field list.
    fields = [report.get(key) for key in SIGNED_FIELDS]
    return json.dumps(fields, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def haversine_meters(a_lat: float, a_lng: float, b_lat: float, b_lng: float) -> float:
    to_rad = math.pi / 180
    d_lat = (b_lat - a_lat) * to_rad
    d_lng = (b_lng - a_lng) * to_rad
    h = (
        math.sin(d_lat / 2) ** 2
        + math.cos(a_lat * to_rad) * math.cos(b_lat * to_rad) * math.sin(d_lng / 2) ** 2
    )
    return 2 * 6371000 * math.asin(math.sqrt(h))
