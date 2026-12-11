"""Thread-safe Fieldline report store with atomic JSON persistence.

The JSON file keeps the existing demo easy to run. It is intentionally a
single-process store; use PostgreSQL before deploying multiple workers.
"""

from __future__ import annotations

import base64
import copy
import json
import math
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, Callable

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

from . import shared

DUPLICATE_RADIUS_M = 300
DUPLICATE_WINDOW_MS = 45 * 60 * 1000
MAX_FUTURE_SKEW_MS = 5 * 60 * 1000

LANDMARKS = {
    "Northbank Clinic": {"lat": 19.0761, "lng": 72.8774},
    "East Canal Shelter": {"lat": 19.0793, "lng": 72.8841},
    "Old Market Bridge": {"lat": 19.0718, "lng": 72.8791},
    "Riverbend School": {"lat": 19.0748, "lng": 72.8825},
    "South Ridge Ward": {"lat": 19.0687, "lng": 72.8867},
}

SEED = (
    {"ref": "RF-2837", "category": "infrastructure", "summary": "Bridge access blocked by debris", "location": "Old Market Bridge", "severity": "urgent", "peopleAffected": 40, "minutesAgo": 71, "reporter": "Northbank crew", "status": "assigned", "assignee": "Northbank crew", "updatedMinutesAgo": 48},
    {"ref": "RF-2835", "category": "medical", "summary": "First-aid supplies needed at the ward", "location": "South Ridge Ward", "severity": "routine", "peopleAffected": 3, "minutesAgo": 55, "reporter": "Rapid medical unit", "status": "resolved", "assignee": "Rapid medical unit", "updatedMinutesAgo": 20},
    {"ref": "RF-2836", "category": "shelter", "summary": "Infant formula and dry blankets required", "location": "East Canal Shelter", "severity": "urgent", "peopleAffected": 12, "minutesAgo": 38, "reporter": "East shelter team", "status": "open"},
    {"ref": "RF-2838", "category": "shelter", "summary": "Roof leak in the south classroom block", "location": "Riverbend School", "severity": "urgent", "peopleAffected": 35, "minutesAgo": 23, "reporter": "School response team", "status": "open"},
    {"ref": "RF-2839", "category": "rescue", "summary": "Two residents waiting on a second floor", "location": "Old Market Bridge", "severity": "critical", "peopleAffected": 2, "minutesAgo": 16, "reporter": "Field volunteer 04", "status": "open"},
    {"ref": "RF-2834", "category": "water", "summary": "Unusual taste reported at the shelter tap", "location": "East Canal Shelter", "severity": "urgent", "peopleAffected": 20, "minutesAgo": 14, "reporter": "East shelter team", "status": "open"},
    {"ref": "RF-2840", "category": "water", "summary": "Drinking water point showing contamination", "location": "East Canal Shelter", "severity": "critical", "peopleAffected": 60, "minutesAgo": 11, "reporter": "East shelter team", "status": "open"},
    {"ref": "RF-2841", "category": "medical", "summary": "Insulin needed for a resident at the clinic", "location": "Northbank Clinic", "severity": "critical", "peopleAffected": 1, "minutesAgo": 8, "reporter": "Northbank crew", "status": "acknowledged", "assignee": "Rapid medical unit", "updatedMinutesAgo": 5},
)


class HttpError(Exception):
    def __init__(self, status: int, code: str, message: str, extra: dict[str, Any] | None = None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.extra = extra or {}


def _empty_state() -> dict[str, Any]:
    return {
        "reports": {},
        "devices": {},
        "counters": {"arrivals": 0, "duplicates": 0, "outOfOrder": 0, "rejected": 0},
    }


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _str(value: Any, maximum: int, *, required: bool = False, field: str = "value") -> str:
    if value is None or value == "":
        if required:
            raise HttpError(400, "invalid_report", f"{field} is required")
        return ""
    if not isinstance(value, str):
        raise HttpError(400, "invalid_report", f"{field} must be a string")
    trimmed = value.strip()
    if required and not trimmed:
        raise HttpError(400, "invalid_report", f"{field} is required")
    if len(trimmed) > maximum:
        raise HttpError(400, "invalid_report", f"{field} is longer than {maximum} characters")
    return trimmed


def validate_report(input_data: Any) -> dict[str, Any]:
    if not isinstance(input_data, dict):
        raise HttpError(400, "invalid_report", "Body must be a JSON object")
    report_id = _str(input_data.get("id"), 64, required=True, field="id")
    if not re.fullmatch(r"[A-Za-z0-9-]{8,64}", report_id):
        raise HttpError(400, "invalid_report", "id must be 8–64 letters, digits or dashes")
    device_id = _str(input_data.get("deviceId"), 32, required=True, field="deviceId")
    seq = input_data.get("deviceSeq")
    if type(seq) is not int or seq < 1:
        raise HttpError(400, "invalid_report", "deviceSeq must be a positive integer")
    if input_data.get("category") not in shared.CATEGORIES:
        raise HttpError(400, "invalid_report", "Unknown category")
    if input_data.get("severity") not in shared.SEVERITIES:
        raise HttpError(400, "invalid_report", "Unknown severity")
    summary = _str(input_data.get("summary"), 280, required=True, field="summary")
    people = input_data.get("peopleAffected")
    if type(people) is not int or people < 0 or people > 100000:
        raise HttpError(400, "invalid_report", "peopleAffected must be a whole number from 0 to 100000")
    lat, lng, created_at = input_data.get("lat"), input_data.get("lng"), input_data.get("createdAt")
    if not _is_number(lat) or not -90 <= lat <= 90:
        raise HttpError(400, "invalid_report", "lat is out of range")
    if not _is_number(lng) or not -180 <= lng <= 180:
        raise HttpError(400, "invalid_report", "lng is out of range")
    if input_data.get("locationSource") not in ("gps", "landmark"):
        raise HttpError(400, "invalid_report", "locationSource must be gps or landmark")
    if not _is_number(created_at) or created_at <= 0:
        raise HttpError(400, "invalid_report", "createdAt must be a millisecond timestamp")
    public_key = input_data.get("publicKey")
    return {
        "id": report_id,
        "deviceId": device_id,
        "deviceSeq": seq,
        "category": input_data["category"],
        "severity": input_data["severity"],
        "summary": summary,
        "peopleAffected": people,
        "location": _str(input_data.get("location"), 80, field="location"),
        "lat": lat,
        "lng": lng,
        "locationSource": input_data["locationSource"],
        "reporter": _str(input_data.get("reporter"), 40, field="reporter") or "Field volunteer",
        "createdAt": created_at,
        "ref": _str(input_data.get("ref"), 24, field="ref"),
        "signature": input_data.get("signature") if isinstance(input_data.get("signature"), str) else None,
        "publicKey": public_key if isinstance(public_key, dict) else None,
    }


def _b64url(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def verify_signature(report: dict[str, Any]) -> bool:
    try:
        jwk = report["publicKey"]
        if jwk.get("kty") != "EC" or jwk.get("crv") != "P-256":
            return False
        x = int.from_bytes(_b64url(jwk["x"]), "big")
        y = int.from_bytes(_b64url(jwk["y"]), "big")
        key = ec.EllipticCurvePublicNumbers(x, y, ec.SECP256R1()).public_key()
        raw = base64.b64decode(report["signature"], validate=True)
        if len(raw) != 64:
            return False
        der = utils.encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
        key.verify(der, shared.canonical_payload(report).encode("utf-8"), ec.ECDSA(hashes.SHA256()))
        return True
    except (InvalidSignature, KeyError, TypeError, ValueError, OverflowError):
        return False
    except Exception:
        return False


def _same_key(a: dict[str, Any] | None, b: dict[str, Any] | None) -> bool:
    return bool(a and b) and all(a.get(key) == b.get(key) for key in ("kty", "crv", "x", "y"))


class ReportStore:
    def __init__(
        self,
        file: str | Path | None = None,
        now: Callable[[], int | float] | None = None,
        seed: bool = True,
    ):
        self.file = Path(file) if file is not None else None
        self.now = now or (lambda: int(time.time() * 1000))
        self._lock = threading.RLock()
        self.state = _empty_state()
        if self.file and self.file.exists():
            loaded = json.loads(self.file.read_text(encoding="utf-8"))
            if not isinstance(loaded, dict):
                raise ValueError("Report store must contain a JSON object")
            base = _empty_state()
            base.update(loaded)
            base["reports"] = loaded.get("reports") or {}
            base["devices"] = loaded.get("devices") or {}
            counters = _empty_state()["counters"]
            counters.update(loaded.get("counters") or {})
            base["counters"] = counters
            self.state = base
        elif seed:
            self._seed_demo()

    def _save(self) -> None:
        if self.file is None:
            return
        self.file.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.file.with_suffix(self.file.suffix + ".tmp")
        temporary.write_text(json.dumps(self.state, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(temporary, self.file)

    def reset(self, *, seed: bool = True) -> None:
        with self._lock:
            self.state = _empty_state()
            if seed:
                self._seed_demo()
            self._save()

    def _seed_demo(self) -> None:
        now = self.now()
        for item in SEED:
            pos = LANDMARKS[item["location"]]
            created_at = now - item["minutesAgo"] * 60000
            received_at = created_at + 30000
            updated_at = now - item.get("updatedMinutesAgo", 0) * 60000 if "updatedMinutesAgo" in item else received_at
            report = {
                "id": "seed-" + item["ref"], "ref": item["ref"], "deviceId": None, "deviceSeq": None,
                "category": item["category"], "severity": item["severity"], "summary": item["summary"],
                "peopleAffected": item["peopleAffected"], "location": item["location"],
                "lat": pos["lat"], "lng": pos["lng"], "locationSource": "landmark",
                "reporter": item["reporter"], "createdAt": created_at, "clientCreatedAt": created_at,
                "receivedAt": received_at, "lastReceivedAt": received_at, "receiveCount": 1,
                "arrivalIndex": self.state["counters"]["arrivals"] + 1, "outOfOrder": False,
                "signatureStatus": "seed", "status": item["status"], "assignee": item.get("assignee"),
                "updatedAt": updated_at, "version": 1, "history": [{"at": received_at, "type": "received"}],
            }
            self.state["counters"]["arrivals"] = report["arrivalIndex"]
            if item.get("assignee"):
                report["history"].append({
                    "at": updated_at, "type": "update", "by": "A. Nair",
                    "changes": {"assignee": [None, item["assignee"]], "status": ["open", item["status"]]},
                })
            report["possibleDuplicateOf"] = self._find_possible_duplicate(report)
            self.state["reports"][report["id"]] = report
        self._save()

    def _find_possible_duplicate(self, report: dict[str, Any]) -> dict[str, Any] | None:
        best = None
        for other in self.state["reports"].values():
            if other["id"] == report["id"] or other["status"] == "resolved" or other["category"] != report["category"]:
                continue
            meters = shared.haversine_meters(report["lat"], report["lng"], other["lat"], other["lng"])
            gap = abs(other["createdAt"] - report["createdAt"])
            if meters > DUPLICATE_RADIUS_M or gap > DUPLICATE_WINDOW_MS:
                continue
            if best is None or gap < best["gap"]:
                best = {"id": other["id"], "ref": other["ref"], "meters": math.floor(meters + 0.5), "minutes": math.floor(gap / 60000 + 0.5), "gap": gap}
        if best is None:
            return None
        best.pop("gap")
        return best

    def ingest(self, input_data: Any) -> dict[str, Any]:
        with self._lock:
            try:
                report = validate_report(input_data)
            except HttpError:
                self.state["counters"]["rejected"] += 1
                raise

            device = self.state["devices"].get(report["deviceId"])
            signature_status = "unsigned"
            if report["signature"] and report["publicKey"]:
                if device and device.get("publicKey") and not _same_key(device["publicKey"], report["publicKey"]):
                    self.state["counters"]["rejected"] += 1
                    raise HttpError(401, "device_key_mismatch", "Report is signed with a different key than this device registered")
                if not verify_signature(report):
                    self.state["counters"]["rejected"] += 1
                    raise HttpError(401, "bad_signature", "Signature does not match the report contents")
                signature_status = "verified"
            elif device and device.get("publicKey"):
                self.state["counters"]["rejected"] += 1
                raise HttpError(401, "signature_required", "This device registered a signing key, so unsigned reports are refused")

            now = self.now()
            existing = self.state["reports"].get(report["id"])
            if existing:
                canonical_existing = copy.deepcopy(existing)
                canonical_existing["createdAt"] = existing.get("clientCreatedAt")
                if shared.canonical_payload(canonical_existing) != shared.canonical_payload(report):
                    self.state["counters"]["rejected"] += 1
                    raise HttpError(409, "id_conflict", "A different report already uses this id")
                existing["receiveCount"] += 1
                existing["lastReceivedAt"] = now
                self.state["counters"]["duplicates"] += 1
                self._save()
                return {"result": "duplicate", "report": self.present(existing, now)}

            device = self.state["devices"].setdefault(report["deviceId"], {
                "deviceId": report["deviceId"], "publicKey": None, "seqs": [], "maxSeq": 0, "firstSeenAt": now,
            })
            if device.get("publicKey") and (signature_status != "verified" or not _same_key(device["publicKey"], report["publicKey"])):
                self.state["counters"]["rejected"] += 1
                raise HttpError(401, "device_key_mismatch", "Report is signed with a different key than this device registered")
            if not device.get("publicKey") and signature_status == "verified":
                device["publicKey"] = report["publicKey"]

            out_of_order = report["deviceSeq"] < device["maxSeq"]
            if out_of_order:
                self.state["counters"]["outOfOrder"] += 1
            device["maxSeq"] = max(device["maxSeq"], report["deviceSeq"])
            if report["deviceSeq"] not in device["seqs"]:
                device["seqs"].append(report["deviceSeq"])
            device["lastSeenAt"] = now
            clock_skew = report["createdAt"] > now + MAX_FUTURE_SKEW_MS
            stored = {
                **report,
                "ref": report["ref"] or "RF-" + report["id"][:6].upper(),
                "clientCreatedAt": report["createdAt"],
                "createdAt": min(report["createdAt"], now),
                "clockSkew": clock_skew,
                "receivedAt": now,
                "lastReceivedAt": now,
                "receiveCount": 1,
                "arrivalIndex": self.state["counters"]["arrivals"] + 1,
                "outOfOrder": out_of_order,
                "signatureStatus": signature_status,
                "status": "open",
                "assignee": None,
                "updatedAt": now,
                "version": 1,
                "history": [{"at": now, "type": "received"}],
            }
            stored.pop("publicKey", None)
            self.state["counters"]["arrivals"] = stored["arrivalIndex"]
            stored["possibleDuplicateOf"] = self._find_possible_duplicate(stored)
            self.state["reports"][stored["id"]] = stored
            self._save()
            return {"result": "created", "report": self.present(stored, now)}

    def update(self, report_id: str, input_data: Any) -> dict[str, Any]:
        with self._lock:
            report = self.state["reports"].get(report_id)
            if report is None:
                raise HttpError(404, "not_found", "No report with that id")
            if not isinstance(input_data, dict):
                raise HttpError(400, "invalid_update", "Body must be a JSON object")
            base_version = input_data.get("baseVersion")
            if type(base_version) is not int:
                raise HttpError(400, "invalid_update", "baseVersion is required")
            if base_version != report["version"]:
                raise HttpError(409, "version_conflict", "This report was changed by someone else", {"report": self.present(report, self.now())})

            changes: dict[str, list[Any]] = {}
            if "status" in input_data:
                status = input_data["status"]
                if status not in shared.STATUSES:
                    raise HttpError(400, "invalid_update", "Unknown status")
                if status != report["status"]:
                    changes["status"] = [report["status"], status]
            if "assignee" in input_data:
                assignee = None if input_data["assignee"] is None else (_str(input_data["assignee"], 60, field="assignee") or None)
                if assignee != report.get("assignee"):
                    changes["assignee"] = [report.get("assignee"), assignee]
            note = _str(input_data.get("note"), 280, field="note")
            if changes.get("assignee") and changes["assignee"][1] and "status" not in changes and report["status"] == "open":
                changes["status"] = [report["status"], "assigned"]
            if not changes and not note:
                return {"result": "unchanged", "report": self.present(report, self.now())}

            now = self.now()
            if "status" in changes:
                report["status"] = changes["status"][1]
            if "assignee" in changes:
                report["assignee"] = changes["assignee"][1]
            report["version"] += 1
            report["updatedAt"] = now
            report["history"].append({
                "at": now, "type": "update",
                "by": _str(input_data.get("by"), 40, field="by") or "Coordinator",
                "changes": changes,
                **({"note": note} if note else {}),
            })
            self._save()
            return {"result": "updated", "report": self.present(report, now)}

    def present(self, report: dict[str, Any], now: int | float, stale_minutes: int = shared.STALE_MINUTES_DEFAULT) -> dict[str, Any]:
        result = copy.deepcopy(report)
        result.pop("signature", None)
        result["priority"] = shared.priority(report, now)
        result["attention"] = shared.attention_reasons(report, now, stale_minutes)
        return result

    def list(self, *, stale_minutes: int = shared.STALE_MINUTES_DEFAULT) -> dict[str, Any]:
        with self._lock:
            now = self.now()
            reports = [self.present(report, now, stale_minutes) for report in self.state["reports"].values()]
            reports.sort(key=lambda item: (-item["priority"]["score"], item["createdAt"]))
            triage = []
            for report in reports:
                first_update = next((h for h in report["history"] if h["type"] == "update"), None)
                if first_update:
                    minutes = (first_update["at"] - report["receivedAt"]) / 60000
                    if minutes >= 0:
                        triage.append(minutes)
            triage.sort()
            median = math.floor(triage[len(triage) // 2] + 0.5) if triage else None
            devices = []
            for device in self.state["devices"].values():
                missing = [seq for seq in range(1, device["maxSeq"]) if seq not in device["seqs"]]
                devices.append({
                    "deviceId": device["deviceId"], "received": len(device["seqs"]),
                    "maxSeq": device["maxSeq"], "missingSeqs": missing[:20],
                    "missingCount": len(missing), "lastSeenAt": device.get("lastSeenAt"),
                    "keyPinned": bool(device.get("publicKey")),
                })
            counters = self.state["counters"]
            open_reports = [report for report in reports if report["status"] != "resolved"]
            return {
                "now": now, "staleMinutes": stale_minutes, "reports": reports,
                "attention": [report["id"] for report in reports if report["attention"]],
                "devices": devices,
                "stats": {
                    "reports": len(reports), "open": len(open_reports),
                    "arrivals": counters["arrivals"], "duplicatesSuppressed": counters["duplicates"],
                    "outOfOrder": counters["outOfOrder"], "rejected": counters["rejected"],
                    "possibleDuplicates": sum(bool(r.get("possibleDuplicateOf")) for r in open_reports),
                    "medianTriageMinutes": median,
                },
            }
