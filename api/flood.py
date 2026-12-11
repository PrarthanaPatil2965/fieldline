"""Flood early warning: river sensors -> smoothed levels -> warning levels -> alerts.

Pipeline for each sensor, evaluated reading by reading up to the replay cursor:

1. Spike rejection   a reading more than SPIKE_M away from the median of the
                     previous 3 accepted readings is ignored (sensor glitch).
2. Smoothing         moving average of the last SMOOTH_N accepted readings (30 min).
3. Rate of rise      least-squares slope of the smoothed level over the last
                     RATE_WINDOW_MIN minutes, in cm/hour.
4. Time to danger    (danger level - smoothed level) / rate of rise.
5. Warning level     highest rule that fires (see classify()).
6. Hysteresis        escalate at once; step down only after CLEAR_READINGS
                     consecutive readings that qualify for a lower level.
7. Sensor health     no data for OFFLINE_MIN -> offline; identical readings for
                     STUCK_MIN -> stuck. An unreliable sensor keeps its last level,
                     raised to one level below the sensor upstream of it if that
                     is higher (the flood wave travels downstream).
Every change of level or health becomes an alert with a plain-language,
SMS-length message and the rule that fired.
"""

from __future__ import annotations

import math
import random
import time
from statistics import median
from typing import Any, Callable

from . import alert_i18n
from .db import Database
from .store import HttpError

LEVELS = ("normal", "watch", "warning", "danger")
STEP_MS = 10 * 60 * 1000
HOURS = 12
SPIKE_M = 0.6
SMOOTH_N = 3
RATE_WINDOW_MIN = 60
RATE_WATCH_CMH = 10
ETA_WARNING_MIN = 60
ETA_WATCH_MIN = 180
RAIN_WATCH_MMH = 25
CLEAR_READINGS = 3
OFFLINE_MIN = 30
STUCK_MIN = 60
ETA_HORIZON_H = 24
SMS_LIMIT = 160

SENSORS = (
    # id, name, river km, lat, lng, watch, warning, danger (metres above gauge zero)
    ("S1", "Upper Weir", 0.0, 19.0812, 72.8752, 3.0, 3.8, 4.5),
    ("S2", "Northbank Bridge", 3.0, 19.0779, 72.8790, 2.8, 3.5, 4.2),
    ("S3", "East Canal Floodgate 03", 6.0, 19.0786, 72.8846, 2.6, 3.3, 4.0),
    ("S4", "Old Market Ghat", 9.0, 19.0731, 72.8812, 2.5, 3.2, 3.9),
    ("S5", "South Ridge Outfall", 12.0, 19.0694, 72.8872, 2.7, 3.4, 4.1),
)
SCENARIOS = ("normal", "flood")


def _sigmoid(x: float) -> float:
    return 1 / (1 + math.exp(-x))


def generate_scenario(scenario: str, faults: bool, start_ts: int) -> list[tuple[str, int, float | None, float]]:
    """Deterministic simulated readings: (sensor_id, ts, level_m or None, rain_mm_per_h)."""
    rows = []
    points = HOURS * 60 * 60 * 1000 // STEP_MS + 1
    for index, (sid, _name, km, _lat, _lng, watch, _warning, danger) in enumerate(SENSORS):
        rng = random.Random(f"{scenario}-{sid}")
        base = watch - 0.9 + 0.05 * index
        stuck_value = None
        for i in range(points):
            hours = i * STEP_MS / 3_600_000
            ts = start_ts + i * STEP_MS
            if scenario == "flood":
                # Storm builds from hour 3, peaks near hour 6; the flood wave reaches
                # downstream sensors later (0.4 h per 3 km).
                rain = max(0.0, 48 * math.exp(-((hours - 6) ** 2) / 4.5) + rng.uniform(-1.5, 1.5))
                amplitude = (danger - base) + (0.35 if 1 <= index <= 3 else -0.25)
                rise = amplitude * _sigmoid((hours - 6.5 - 0.4 * km / 3) / 1.1)
            else:
                rain = max(0.0, 2 + 1.5 * math.sin(hours / 2) + rng.uniform(-1, 1))
                rise = 0.08 * math.sin(hours / 3)
            level: float | None = round(base + rise + rng.uniform(-0.03, 0.03), 3)
            if faults:
                if sid == "S4" and hours >= 7.5:
                    level = None  # gauge stops reporting during the flood
                elif sid == "S5" and i == 30:
                    level = round(level + 2.4, 3)  # one-off glitch
                elif sid == "S1" and hours >= 8:
                    stuck_value = stuck_value if stuck_value is not None else level
                    level = stuck_value  # frozen float switch
            rows.append((sid, ts, level, round(rain, 1)))
    return rows


def _slope_cm_per_hour(points: list[tuple[int, float]]) -> float | None:
    if len(points) < 3:
        return None
    xs = [(ts - points[0][0]) / 3_600_000 for ts, _ in points]
    ys = [level * 100 for _, level in points]
    mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
    den = sum((x - mx) ** 2 for x in xs)
    if den == 0:
        return None
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den


def classify(level: float, rate: float | None, eta: float | None, rain: float | None, t: dict[str, float]) -> tuple[str, list[str]]:
    """Highest warning level whose rule fires, with the reasons."""
    if level >= t["danger"]:
        return "danger", [f"level {level:.2f} m ≥ danger {t['danger']:.2f} m"]
    reasons = []
    if level >= t["warning"]:
        reasons.append(f"level {level:.2f} m ≥ warning {t['warning']:.2f} m")
    if eta is not None and eta <= ETA_WARNING_MIN:
        reasons.append(f"danger level in ~{eta:.0f} min (≤ {ETA_WARNING_MIN} min)")
    if reasons:
        return "warning", reasons
    if level >= t["watch"]:
        reasons.append(f"level {level:.2f} m ≥ watch {t['watch']:.2f} m")
    if rate is not None and rate >= RATE_WATCH_CMH:
        reasons.append(f"rising {rate:.0f} cm/h (≥ {RATE_WATCH_CMH} cm/h)")
    if eta is not None and eta <= ETA_WATCH_MIN:
        reasons.append(f"danger level in ~{eta:.0f} min (≤ {ETA_WATCH_MIN} min)")
    if rain is not None and rain >= RAIN_WATCH_MMH:
        reasons.append(f"rainfall {rain:.0f} mm/h (≥ {RAIN_WATCH_MMH} mm/h)")
    if reasons:
        return "watch", reasons
    return "normal", [f"level {level:.2f} m below watch {t['watch']:.2f} m and steady"]


def _message_params(kind: str, level: str, name: str, cur: dict[str, Any], t: dict[str, float], extra: str = "") -> tuple[str, dict[str, Any]]:
    """Pick the template and fill its parameters (sensor, level, rate, ETA...)."""
    lvl = cur.get("smoothed")
    rate = cur.get("rateCmH")
    eta = cur.get("etaMin")
    params: dict[str, Any] = {
        "name": name,
        "level_m": f"{lvl:.2f}" if lvl is not None else "--",
        "level": level,
        "rate": f"{max(rate or 0, 0):.0f}",
        "eta": f"{eta:.0f}" if eta else "",
        "minutes": extra or "0",
        "jump": extra or "0.0",
        "danger_m": f"{t['danger']:.1f}",
    }
    if kind == "offline":
        template = "offline"
    elif kind == "stuck":
        template = "stuck"
        params["minutes"] = str(STUCK_MIN)
    elif kind == "recovered":
        template = "recovered"
    elif kind == "spike":
        template = "spike"
    elif level == "danger":
        template = "danger"
    elif level == "warning":
        template = "warning" if eta else "warning_level"
    elif level == "watch":
        template = "watch"
    else:
        template = "allclear"
    return template, params


def _message(kind: str, level: str, name: str, cur: dict[str, Any], t: dict[str, float], extra: str = "") -> dict[str, str]:
    """Every language version of one alert, built from templates + parameters."""
    template, params = _message_params(kind, level, name, cur, t, extra)
    return alert_i18n.render_all(template, params)


def _sms_info(messages: dict[str, str]) -> dict[str, dict[str, int]]:
    """Character count and SMS segments per language (GSM-7 vs UCS-2)."""
    info: dict[str, dict[str, int]] = {}
    for lang, text in messages.items():
        limit = alert_i18n.segment_limit(lang)
        info[lang] = {
            "chars": len(text),
            "segments": alert_i18n.segments_for(text, lang),
            "limit": limit,
        }
    return info


def analyse_sensor(sensor: dict[str, Any], rows: list[dict[str, Any]], cursor_ts: int, upstream_level_at: Callable[[int], str] | None = None) -> dict[str, Any]:
    """Run the pipeline over one sensor's readings up to cursor_ts."""
    t = {"watch": sensor["watch_m"], "warning": sensor["warning_m"], "danger": sensor["danger_m"]}
    accepted: list[tuple[int, float]] = []
    smoothed_pts: list[tuple[int, float]] = []
    series: list[dict[str, Any]] = []
    alerts: list[dict[str, Any]] = []
    level = "normal"
    pending_lower = 0
    health = "ok"
    cur: dict[str, Any] = {"smoothed": None, "rateCmH": None, "etaMin": None, "rain": None, "raw": None}
    reasons: list[str] = []
    last_data_ts = None

    def emit(ts: int, kind: str, new_level: str, why: list[str], extra: str = "") -> None:
        messages = _message(kind, new_level, sensor["name"], cur, t, extra)
        alerts.append({
            "key": f"{sensor['id']}|{ts}|{kind}", "ts": ts, "sensorId": sensor["id"], "sensor": sensor["name"],
            "kind": kind, "level": new_level, "message": messages["en"], "messages": messages,
            "sms": _sms_info(messages),
            "reason": "; ".join(why), "etaMin": cur.get("etaMin"), "rateCmH": cur.get("rateCmH"),
        })

    for row in rows:
        ts = row["ts"]
        if ts > cursor_ts:
            break
        raw = row["level_m"]
        cur["rain"] = row["rain_mmh"]
        point = {"ts": ts, "raw": raw, "rain": row["rain_mmh"], "smoothed": None, "rejected": False}
        series.append(point)

        if raw is None:
            # Missing value: health is checked below against the time of the last data.
            pass
        else:
            recent = [v for _, v in accepted[-3:]]
            if len(recent) >= 3 and abs(raw - median(recent)) > SPIKE_M:
                point["rejected"] = True
                emit(ts, "spike", level, [f"jump {raw - median(recent):+.2f} m in 10 min (> {SPIKE_M} m)"], f"{abs(raw - median(recent)):.1f}")
            else:
                accepted.append((ts, raw))
                last_data_ts = ts
                window = [v for _, v in accepted[-SMOOTH_N:]]
                smoothed = sum(window) / len(window)
                point["smoothed"] = round(smoothed, 3)
                smoothed_pts.append((ts, smoothed))
                cur["raw"] = raw
                cur["smoothed"] = smoothed
                recent_pts = [p for p in smoothed_pts if p[0] >= ts - RATE_WINDOW_MIN * 60_000]
                rate = _slope_cm_per_hour(recent_pts)
                cur["rateCmH"] = None if rate is None else round(rate, 1)
                if smoothed >= t["danger"]:
                    cur["etaMin"] = 0
                elif rate is not None and rate >= 1 and (t["danger"] - smoothed) * 100 / rate <= ETA_HORIZON_H:
                    cur["etaMin"] = round((t["danger"] - smoothed) * 100 / rate * 60)
                else:
                    cur["etaMin"] = None  # not rising, or danger is more than a day away

        if cur["smoothed"] is None:
            continue

        # Sensor health
        minutes_silent = (ts - last_data_ts) / 60_000 if last_data_ts is not None else 0
        stuck_span = [v for ts_, v in accepted if ts_ >= ts - STUCK_MIN * 60_000]
        if minutes_silent >= OFFLINE_MIN:
            new_health = "offline"
        elif len(stuck_span) >= STUCK_MIN // 10 + 1 and max(stuck_span) - min(stuck_span) < 0.001:
            new_health = "stuck"
        else:
            new_health = "ok"

        if new_health == "ok":
            candidate, why = classify(cur["smoothed"], cur["rateCmH"], cur["etaMin"], cur["rain"], t)
        else:
            candidate, why = level, [f"sensor {new_health}; holding last level {level.upper()}"]
            # The flood wave travels downstream, so an unreliable gauge is assumed to be
            # at most one level below the sensor upstream of it.
            upstream = upstream_level_at(ts) if upstream_level_at else "normal"
            floor = LEVELS[max(0, LEVELS.index(upstream) - 1)]
            if LEVELS.index(floor) > LEVELS.index(candidate):
                candidate, why = floor, [f"sensor {new_health}; upstream sensor at {upstream.upper()}, so assume at least {floor.upper()}"]

        if new_health != health:
            if new_health == "ok":
                emit(ts, "recovered", candidate, ["readings resumed and vary normally"])
            else:
                detail = f"no data for {minutes_silent:.0f} min (≥ {OFFLINE_MIN})" if new_health == "offline" else f"identical readings for ≥ {STUCK_MIN} min"
                emit(ts, new_health, candidate, [detail] + why, f"{minutes_silent:.0f}")
            health = new_health

        # Hysteresis: escalate immediately, de-escalate after CLEAR_READINGS lower readings.
        if LEVELS.index(candidate) > LEVELS.index(level):
            level, pending_lower, reasons = candidate, 0, why
            emit(ts, "level", level, why)
        elif LEVELS.index(candidate) < LEVELS.index(level):
            pending_lower += 1
            if pending_lower >= CLEAR_READINGS:
                level, pending_lower, reasons = candidate, 0, why
                emit(ts, "level", level, why + [f"{CLEAR_READINGS} consecutive lower readings"])
        else:
            pending_lower, reasons = 0, why
        point["level"] = level

    if last_data_ts is not None and health == "ok" and (cursor_ts - last_data_ts) / 60_000 >= OFFLINE_MIN:
        health = "offline"  # no row at all for this sensor near the cursor
    return {
        "id": sensor["id"], "name": sensor["name"], "riverKm": sensor["river_km"],
        "lat": sensor["lat"], "lng": sensor["lng"], "thresholds": t,
        "series": series,
        "current": {
            "level": level, "reasons": reasons, "health": health,
            "smoothed": None if cur["smoothed"] is None else round(cur["smoothed"], 2),
            "raw": cur["raw"], "rain": cur["rain"], "rateCmH": cur["rateCmH"], "etaMin": cur["etaMin"],
            "lastDataTs": last_data_ts,
        },
        "alerts": alerts,
    }


class FloodStore:
    def __init__(self, db: Database, now: Callable[[], int | float] | None = None, seed: bool = True):
        self.db = db
        self.now = now or (lambda: int(time.time() * 1000))
        with db.transaction() as conn:
            # Upsert, not INSERT OR REPLACE: REPLACE deletes the row first, which would
            # cascade-delete every stored reading on each restart.
            conn.executemany(
                "INSERT INTO sensors (id, name, river_km, lat, lng, watch_m, warning_m, danger_m) VALUES (?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET name = excluded.name, river_km = excluded.river_km, lat = excluded.lat, "
                "lng = excluded.lng, watch_m = excluded.watch_m, warning_m = excluded.warning_m, danger_m = excluded.danger_m",
                SENSORS,
            )
        if seed and self._meta("scenario") is None:
            self.load_scenario("flood", faults=True)

    def _meta(self, key: str) -> str | None:
        with self.db.lock:
            row = self.db.conn.execute("SELECT value FROM flood_meta WHERE key = ?", (key,)).fetchone()
        return row["value"] if row else None

    def load_scenario(self, scenario: str, faults: bool = False) -> dict[str, Any]:
        if scenario not in SCENARIOS:
            raise HttpError(400, "invalid_scenario", "scenario must be normal or flood")
        start = int(self.now()) // STEP_MS * STEP_MS - HOURS * 3_600_000
        rows = generate_scenario(scenario, bool(faults), start)
        with self.db.transaction() as conn:
            conn.execute("DELETE FROM readings")
            conn.execute("DELETE FROM alert_acks")
            conn.executemany("INSERT INTO readings (sensor_id, ts, level_m, rain_mmh, source) VALUES (?, ?, ?, ?, 'scenario')", rows)
            conn.executemany("INSERT OR REPLACE INTO flood_meta (key, value) VALUES (?, ?)",
                             [("scenario", scenario), ("faults", "1" if faults else "0")])
        return {"ok": True, "scenario": scenario, "faults": bool(faults), "readings": len(rows)}

    def add_reading(self, data: Any) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise HttpError(400, "invalid_reading", "Body must be a JSON object")
        sensor_id = data.get("sensorId")
        if sensor_id not in {s[0] for s in SENSORS}:
            raise HttpError(400, "invalid_reading", "Unknown sensorId")
        level = data.get("levelM")
        rain = data.get("rainMmH", 0)
        for name, value, low, high in (("levelM", level, 0, 20), ("rainMmH", rain, 0, 500)):
            if value is None and name == "levelM":
                continue
            if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or not low <= value <= high:
                raise HttpError(400, "invalid_reading", f"{name} must be a number from {low} to {high}")
        with self.db.transaction() as conn:
            last = conn.execute("SELECT MAX(ts) AS ts FROM readings").fetchone()["ts"] or (int(self.now()) // STEP_MS * STEP_MS)
            own_last = conn.execute("SELECT MAX(ts) AS ts FROM readings WHERE sensor_id = ?", (sensor_id,)).fetchone()["ts"]
            ts = (own_last or last) + STEP_MS
            # Keep other sensors on the same clock: repeat their last value with no new data (NULL level).
            conn.execute("INSERT OR REPLACE INTO readings (sensor_id, ts, level_m, rain_mmh, source) VALUES (?, ?, ?, ?, 'manual')",
                         (sensor_id, ts, None if level is None else float(level), float(rain)))
        return {"ok": True, "sensorId": sensor_id, "ts": ts}

    def acknowledge(self, key: Any, by: str) -> dict[str, Any]:
        if not isinstance(key, str) or not 3 <= len(key) <= 80:
            raise HttpError(400, "invalid_ack", "key is required")
        with self.db.transaction() as conn:
            conn.execute("INSERT OR REPLACE INTO alert_acks (alert_key, by, at) VALUES (?, ?, ?)", (key, by, int(self.now())))
        return {"ok": True}

    def find_alert(self, key: str) -> dict[str, Any] | None:
        """Look up one alert by its stable key (sensor|ts|kind)."""
        state = self.state()
        for alert in state["alerts"]:
            if alert["key"] == key:
                return alert
        return None

    def zones_for_alert(self, alert: dict[str, Any]) -> list[str]:
        """Sensor zones to warn: the alert's own zone, plus the next one
        downstream when the alert is DANGER (the flood wave travels down)."""
        with self.db.lock:
            rows = self.db.conn.execute("SELECT id FROM sensors ORDER BY river_km").fetchall()
        order = [row["id"] for row in rows]
        zones = [alert["sensorId"]]
        if alert.get("level") == "danger" and alert["sensorId"] in order:
            index = order.index(alert["sensorId"])
            if index + 1 < len(order):
                zones.append(order[index + 1])
        return zones

    def state(self, step: int | None = None) -> dict[str, Any]:
        with self.db.lock:
            conn = self.db.conn
            sensors = [dict(r) for r in conn.execute("SELECT * FROM sensors ORDER BY river_km")]
            rows = [dict(r) for r in conn.execute("SELECT sensor_id, ts, level_m, rain_mmh FROM readings ORDER BY ts")]
            acks = {r["alert_key"]: {"by": r["by"], "at": r["at"]} for r in conn.execute("SELECT * FROM alert_acks")}
        timeline = sorted({r["ts"] for r in rows})
        if not timeline:
            return {"scenario": self._meta("scenario"), "timeline": [], "sensors": [], "alerts": [], "cursorTs": None}
        index = len(timeline) - 1 if step is None else max(0, min(len(timeline) - 1, step))
        cursor_ts = timeline[index]
        by_sensor: dict[str, list[dict[str, Any]]] = {}
        for r in rows:
            by_sensor.setdefault(r["sensor_id"], []).append({"ts": r["ts"], "level_m": r["level_m"], "rain_mmh": r["rain_mmh"]})

        results: list[dict[str, Any]] = []
        for sensor in sensors:
            upstream = results[-1] if results else None

            def upstream_level_at(ts: int, up=upstream) -> str:
                if not up:
                    return "normal"
                levels = [p.get("level", "normal") for p in up["series"] if p["ts"] <= ts and "level" in p]
                return levels[-1] if levels else "normal"

            results.append(analyse_sensor(sensor, by_sensor.get(sensor["id"], []), cursor_ts, upstream_level_at))

        alerts = sorted((a for r in results for a in r.pop("alerts")), key=lambda a: (a["ts"], a["sensorId"]), reverse=True)
        for alert in alerts:
            alert["ack"] = acks.get(alert["key"])
        worst = max(results, key=lambda r: (LEVELS.index(r["current"]["level"]), -(r["current"]["etaMin"] or 10**6)))
        return {
            "scenario": self._meta("scenario"), "faults": self._meta("faults") == "1",
            "timeline": timeline, "step": index, "cursorTs": cursor_ts, "stepMs": STEP_MS,
            "rules": {
                "spikeM": SPIKE_M, "smoothReadings": SMOOTH_N, "rateWindowMin": RATE_WINDOW_MIN,
                "rateWatchCmH": RATE_WATCH_CMH, "etaWarningMin": ETA_WARNING_MIN, "etaWatchMin": ETA_WATCH_MIN,
                "rainWatchMmH": RAIN_WATCH_MMH, "clearReadings": CLEAR_READINGS, "offlineMin": OFFLINE_MIN, "stuckMin": STUCK_MIN,
            },
            "sensors": results,
            "alerts": alerts,
            "summary": {
                "worstLevel": worst["current"]["level"], "worstSensor": worst["name"], "worstSensorId": worst["id"],
                "counts": {lvl: sum(r["current"]["level"] == lvl for r in results) for lvl in LEVELS},
                "unreliable": [r["name"] for r in results if r["current"]["health"] != "ok"],
                "unacknowledged": sum(1 for a in alerts if not a["ack"] and a["kind"] != "spike" and a["level"] != "normal"),
            },
        }
