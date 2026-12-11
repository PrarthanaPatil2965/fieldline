"""Flood early-warning logic, SQLite persistence and coordinator role checks."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from api.db import Database
from api.flood import SMS_LIMIT, FloodStore, analyse_sensor, classify
from api.main import create_app
from api.store import ReportStore
from api.tests.test_api import T0, asgi_request, make_report

THRESHOLDS = {"watch": 2.5, "warning": 3.2, "danger": 3.9}
SENSOR = {"id": "SX", "name": "Test Gauge", "river_km": 0, "lat": 0, "lng": 0, "watch_m": 2.5, "warning_m": 3.2, "danger_m": 3.9}
STEP = 600_000


def rows(levels, rain=0.0):
    return [{"ts": T0 + i * STEP, "level_m": level, "rain_mmh": rain} for i, level in enumerate(levels)]


class FloodRules(unittest.TestCase):
    def test_classify_thresholds_and_reasons(self):
        self.assertEqual(classify(1.0, 0, None, 0, THRESHOLDS)[0], "normal")
        self.assertEqual(classify(2.6, 0, None, 0, THRESHOLDS)[0], "watch")
        self.assertEqual(classify(1.0, 15, None, 0, THRESHOLDS)[0], "watch")          # rising fast
        self.assertEqual(classify(1.0, 0, None, 30, THRESHOLDS)[0], "watch")          # heavy rain
        self.assertEqual(classify(2.0, 40, 45, 0, THRESHOLDS)[0], "warning")          # danger within 60 min
        level, reasons = classify(4.0, 0, 0, 0, THRESHOLDS)
        self.assertEqual(level, "danger")
        self.assertIn("4.00 m ≥ danger 3.90 m", reasons[0])

    def test_boundary_exactly_at_threshold_counts(self):
        self.assertEqual(classify(3.9, 0, None, 0, THRESHOLDS)[0], "danger")
        self.assertEqual(classify(3.8999, 0, None, 0, THRESHOLDS)[0], "warning")

    def test_steady_river_raises_no_alert(self):
        result = analyse_sensor(SENSOR, rows([1.5 + 0.01 * (i % 3) for i in range(30)]), T0 + 29 * STEP)
        self.assertEqual(result["current"]["level"], "normal")
        self.assertEqual(result["alerts"], [])
        self.assertIsNone(result["current"]["etaMin"])

    def test_rapid_rise_gives_rate_eta_and_escalating_alerts(self):
        levels = [1.5] * 6 + [1.5 + 0.08 * i for i in range(1, 36)]  # +48 cm/h, ends at 4.30 m
        result = analyse_sensor(SENSOR, rows(levels), T0 + 40 * STEP)
        cur = result["current"]
        self.assertEqual(cur["level"], "danger")
        self.assertAlmostEqual(cur["rateCmH"], 48, delta=1)
        kinds = [a["level"] for a in result["alerts"] if a["kind"] == "level"]
        self.assertEqual(kinds, ["watch", "warning", "danger"])
        for alert in result["alerts"]:
            self.assertLessEqual(len(alert["message"]), SMS_LIMIT)
            self.assertTrue(alert["reason"])

    def test_spike_is_ignored(self):
        levels = [1.5] * 10
        levels[6] = 4.5
        result = analyse_sensor(SENSOR, rows(levels), T0 + 9 * STEP)
        self.assertEqual(result["current"]["level"], "normal")
        self.assertTrue(result["series"][6]["rejected"])
        self.assertEqual([a["kind"] for a in result["alerts"]], ["spike"])

    def test_missing_sensor_goes_offline_and_uses_upstream(self):
        levels = [1.5] * 6 + [None] * 6
        result = analyse_sensor(SENSOR, rows(levels), T0 + 11 * STEP, upstream_level_at=lambda ts: "danger")
        self.assertEqual(result["current"]["health"], "offline")
        self.assertEqual(result["current"]["level"], "warning")  # one below upstream DANGER
        self.assertIn("offline", [a["kind"] for a in result["alerts"]])

    def test_stuck_sensor_is_flagged(self):
        result = analyse_sensor(SENSOR, rows([2.0] * 3 + [2.1] * 9), T0 + 11 * STEP)
        self.assertEqual(result["current"]["health"], "stuck")

    def test_hysteresis_prevents_flapping(self):
        levels = [2.3] * 6 + [2.6, 2.4] * 5  # smoothed level hovers around watch 2.5
        result = analyse_sensor(SENSOR, rows(levels), T0 + 15 * STEP)
        self.assertEqual([a["level"] for a in result["alerts"] if a["kind"] == "level"], ["watch"])


class FloodStoreScenarios(unittest.TestCase):
    def test_normal_day_vs_flood_with_faults(self):
        store = FloodStore(Database(), now=lambda: T0)
        store.load_scenario("normal")
        quiet = store.state()
        self.assertEqual(quiet["summary"]["worstLevel"], "normal")
        self.assertEqual(quiet["alerts"], [])

        store.load_scenario("flood", faults=True)
        flood = store.state()
        self.assertEqual(flood["summary"]["worstLevel"], "danger")
        kinds = {a["kind"] for a in flood["alerts"]}
        self.assertTrue({"level", "spike", "offline", "stuck"} <= kinds)
        early = store.state(step=0)
        self.assertEqual(early["summary"]["worstLevel"], "normal")

    def test_invalid_reading_is_rejected(self):
        store = FloodStore(Database(), now=lambda: T0)
        for bad in ({"sensorId": "S9", "levelM": 1}, {"sensorId": "S1", "levelM": -1}, {"sensorId": "S1", "levelM": "high"}):
            with self.assertRaises(Exception) as ctx:
                store.add_reading(bad)
            self.assertEqual(ctx.exception.status, 400)


class SqlitePersistence(unittest.TestCase):
    def test_reports_survive_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "fieldline.db"
            first_db = Database(path)
            again_db = None
            try:
                first = ReportStore(db=first_db, now=lambda: T0, seed=False)
                first.ingest(make_report())
                first.update("test-000001-aaaa", {"baseVersion": 1, "assignee": "Northbank crew", "by": "coordinator"})
                first_db.conn.close()
                first_db = None

                again_db = Database(path)
                again = ReportStore(db=again_db, now=lambda: T0, seed=False)
                report = again.list()["reports"][0]
                self.assertEqual(report["assignee"], "Northbank crew")
                self.assertEqual(report["version"], 2)
                self.assertEqual(len(report["history"]), 2)
                self.assertEqual(again.ingest(make_report())["result"], "duplicate", "idempotency survives restart")
            finally:
                if first_db is not None:
                    first_db.conn.close()
                if again_db is not None:
                    again_db.conn.close()


    def test_flood_readings_and_acks_survive_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "fieldline.db"
            first_db = Database(path)
            again_db = None
            try:
                first = FloodStore(first_db, now=lambda: T0)
                first.add_reading({"sensorId": "S2", "levelM": 2.0, "rainMmH": 1})
                key = first.state()["alerts"][0]["key"]
                first.acknowledge(key, "coordinator")
                count = len(first.state()["timeline"])
                first_db.conn.close()
                first_db = None

                again_db = Database(path)
                again = FloodStore(again_db, now=lambda: T0)
                state = again.state()
                self.assertEqual(len(state["timeline"]), count, "restart must not drop readings")
                self.assertEqual(next(a for a in state["alerts"] if a["key"] == key)["ack"]["by"], "coordinator")
            finally:
                if first_db is not None:
                    first_db.conn.close()
                if again_db is not None:
                    again_db.conn.close()


class CoordinatorRole(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.app = create_app(ReportStore(now=lambda: T0, seed=False), allow_reset=True)

    async def test_coordinator_actions_need_sign_in(self):
        status, created = await asgi_request(self.app, "POST", "/api/reports", make_report())
        self.assertEqual(status, 201, "field reporters need no account")
        rid = created["report"]["id"]
        for method, path, body in (
            ("PATCH", f"/api/reports/{rid}", {"baseVersion": 1, "status": "resolved"}),
            ("POST", "/api/demo/reset", {}),
            ("POST", "/api/flood/scenario", {"scenario": "normal"}),
            ("POST", "/api/flood/readings", {"sensorId": "S1", "levelM": 2}),
        ):
            status, body = await asgi_request(self.app, method, path, body, token="forged-token")
            self.assertEqual(status, 401, path)
            self.assertEqual(body["error"], "auth_required")

    async def test_wrong_password_then_valid_login(self):
        status, _ = await asgi_request(self.app, "POST", "/api/auth/login", {"username": "coordinator", "password": "nope"})
        self.assertEqual(status, 401)
        status, session = await asgi_request(self.app, "POST", "/api/auth/login", {"username": "coordinator", "password": "riverbend-demo"})
        self.assertEqual(status, 200)
        status, result = await asgi_request(self.app, "POST", "/api/flood/scenario", {"scenario": "normal"}, session["token"])
        self.assertEqual(status, 200)
        status, state = await asgi_request(self.app, "GET", "/api/flood/state")
        self.assertEqual(state["scenario"], "normal")


if __name__ == "__main__":
    unittest.main()
