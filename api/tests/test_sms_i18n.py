"""SMS broadcast (simulated gateway) and the pre-translated alert messages."""

from __future__ import annotations

import random
import tempfile
import unittest
from pathlib import Path

from api import alert_i18n
from api.db import Database
from api.flood import FloodStore
from api.main import create_app
from api.sms import RESIDENT_SEED, SmsGateway
from api.store import ReportStore
from api.tests.test_api import T0, asgi_request
from api.tests.test_flood_db_auth import THRESHOLDS, SENSOR, analyse_sensor, rows


class AlertTranslations(unittest.TestCase):
    def test_every_template_exists_in_all_three_languages(self):
        self.assertTrue(alert_i18n.TEMPLATES)
        for kind, versions in alert_i18n.TEMPLATES.items():
            for lang in ("en", "hi", "mr"):
                self.assertIn(lang, versions, f"{kind} is missing {lang}")
                self.assertTrue(versions[lang].strip(), f"{kind}/{lang} is empty")
                # only known placeholders may appear
                self.assertNotIn("{unknown", versions[lang], f"{kind}/{lang} has an unknown placeholder")

    def test_parameters_are_filled_in_and_english_is_sms_length(self):
        params = {
            "name": "Northbank Bridge", "level": "danger", "level_m": "3.42",
            "rate": "57", "eta": "73", "minutes": "30", "jump": "2.4", "danger_m": "4.2",
        }
        for kind in alert_i18n.TEMPLATES:
            messages = alert_i18n.render_all(kind, params)
            self.assertEqual(set(messages), {"en", "hi", "mr"})
            for lang, text in messages.items():
                self.assertIn("Northbank Bridge", text, f"{kind}/{lang} lost the sensor name")
                self.assertNotIn("{", text, f"{kind}/{lang} has an unfilled placeholder")
            self.assertLessEqual(len(messages["en"]), alert_i18n.GSM7_LIMIT, kind)
            if "{level_m}" in alert_i18n.TEMPLATES[kind]["en"]:
                self.assertIn("3.42", messages["en"], kind)
            if "{eta}" in alert_i18n.TEMPLATES[kind]["en"]:
                self.assertIn("73", messages["en"], kind)

    def test_alert_messages_come_from_the_server_in_all_languages(self):
        result = analyse_sensor(SENSOR, rows([1.5] * 6 + [1.5 + 0.08 * i for i in range(1, 36)]), T0 + 40 * 600_000)
        levels = [a for a in result["alerts"] if a["kind"] == "level"]
        self.assertTrue(levels)
        for alert in levels:
            self.assertIn("messages", alert)
            self.assertEqual(set(alert["messages"]), {"en", "hi", "mr"})
            self.assertEqual(alert["message"], alert["messages"]["en"])
            self.assertLessEqual(len(alert["message"]), alert_i18n.GSM7_LIMIT)
            self.assertEqual(alert["sms"]["en"]["limit"], 160)
            self.assertEqual(alert["sms"]["hi"]["limit"], 70)
            self.assertEqual(alert["sms"]["mr"]["limit"], 70)
            self.assertGreaterEqual(alert["sms"]["hi"]["segments"], 1)

    def test_devanagari_counts_ucs2_segments(self):
        self.assertEqual(alert_i18n.segments_for("a" * 70, "hi"), 1)
        self.assertEqual(alert_i18n.segments_for("a" * 71, "hi"), 2)
        self.assertEqual(alert_i18n.segments_for("a" * 160, "en"), 1)
        self.assertEqual(alert_i18n.segments_for("a" * 161, "en"), 2)


class BroadcastQueue(unittest.TestCase):
    def setUp(self):
        self.db = Database()
        self.store = FloodStore(self.db, now=lambda: T0)
        self.store.load_scenario("flood", faults=True)
        self.state = self.store.state()
        self.danger = next(a for a in self.state["alerts"] if a["level"] == "danger")
        self.warning = next(a for a in self.state["alerts"] if a["level"] == "warning")

    def test_broadcast_creates_the_right_recipients(self):
        gateway = SmsGateway(self.db, now=lambda: T0, rng=random.Random(7), failure_rate=0.0)
        zones = self.store.zones_for_alert(self.danger)
        self.assertEqual(zones[0], self.danger["sensorId"])
        self.assertEqual(len(zones), 2, "a danger alert also covers the next sensor downstream")
        result = gateway.queue(self.danger, zones)
        expected = len(gateway.residents(zones))
        self.assertEqual(result["queued"], expected)
        self.assertEqual(result["recipients"], expected)
        messages = gateway.messages(self.danger["key"])
        self.assertEqual(len(messages), expected)
        for message in messages:
            self.assertIn(message["lang"], ("en", "hi", "mr"))
            self.assertTrue(message["text"])
            self.assertEqual(message["status"], "queued")
            self.assertNotIn("90000 00", message["phoneMasked"], "phone must be masked")

    def test_rebroadcast_does_not_duplicate(self):
        gateway = SmsGateway(self.db, now=lambda: T0, rng=random.Random(7), failure_rate=0.0)
        zones = self.store.zones_for_alert(self.danger)
        gateway.queue(self.danger, zones)
        again = gateway.queue(self.danger, zones)
        self.assertEqual(again["queued"], 0)
        self.assertEqual(again["skipped"], again["recipients"])
        self.assertEqual(len(gateway.messages(self.danger["key"])), again["recipients"])

    def test_failures_retry_then_end_as_failed(self):
        gateway = SmsGateway(self.db, now=lambda: T0, rng=random.Random(3), failure_rate=1.0)
        gateway.queue(self.warning, [self.warning["sensorId"]])
        now = T0
        for _ in range(6):
            now += 60_000
            gateway.process(now)
        messages = gateway.messages(self.warning["key"])
        self.assertTrue(messages)
        for message in messages:
            self.assertEqual(message["status"], "failed")
            self.assertEqual(message["attempts"], 3)
            self.assertTrue(message["lastError"])

    def test_retry_requeues_failed_messages(self):
        gateway = SmsGateway(self.db, now=lambda: T0, rng=random.Random(3), failure_rate=1.0)
        gateway.queue(self.warning, [self.warning["sensorId"]])
        now = T0
        for _ in range(6):
            now += 60_000
            gateway.process(now)
        self.assertEqual(gateway.counts(self.warning["key"])["failed"], len(gateway.messages(self.warning["key"])))
        result = gateway.retry(self.warning["key"], now=now)
        self.assertEqual(result["requeued"], len(gateway.messages(self.warning["key"])))
        self.assertEqual(gateway.counts(self.warning["key"])["failed"], 0)
        self.assertEqual(gateway.counts(self.warning["key"])["pending"], len(gateway.messages(self.warning["key"])))
        # and the re-queued messages can be delivered on a later pass
        good = SmsGateway(self.db, now=lambda: now, rng=random.Random(9), failure_rate=0.0)
        good.process(now + 60_000)
        good.process(now + 120_000)
        self.assertGreater(good.counts(self.warning["key"])["delivered"], 0)

    def test_residents_are_seeded_with_mixed_languages(self):
        self.assertGreaterEqual(len(RESIDENT_SEED), 35)
        langs = {lang for _, _, lang in RESIDENT_SEED}
        self.assertEqual(langs, {"en", "hi", "mr"})
        zones = {zone for _, zone, _ in RESIDENT_SEED}
        self.assertEqual(zones, {"S1", "S2", "S3", "S4", "S5"})


class BroadcastPersistence(unittest.TestCase):
    def test_messages_survive_a_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "fieldline.db"
            first = FloodStore(Database(path), now=lambda: T0)
            first.load_scenario("flood", faults=True)
            danger = next(a for a in first.state()["alerts"] if a["level"] == "danger")
            gateway = SmsGateway(first.db, now=lambda: T0, rng=random.Random(5), failure_rate=0.0)
            gateway.queue(danger, first.zones_for_alert(danger))
            first.db.conn.close()

            again = FloodStore(Database(path), now=lambda: T0)
            gateway2 = SmsGateway(again.db, now=lambda: T0, rng=random.Random(5), failure_rate=0.0)
            broadcasts = gateway2.broadcasts()
            self.assertTrue(broadcasts)
            self.assertEqual(broadcasts[0]["key"], danger["key"])
            self.assertTrue(broadcasts[0]["messages"])
            self.assertTrue(again.db.conn.execute("SELECT COUNT(*) AS n FROM residents").fetchone()["n"] >= 35)


class BroadcastRoutes(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = Database()
        self.store = FloodStore(self.db, now=lambda: T0)
        self.store.load_scenario("flood", faults=True)
        self.gateway = SmsGateway(self.db, now=lambda: T0, rng=random.Random(11), failure_rate=0.0)
        self.app = create_app(ReportStore(db=self.db, now=lambda: T0, seed=False), flood_store=self.store,
                              sms_gateway=self.gateway, allow_reset=True)
        self.danger = next(a for a in self.store.state()["alerts"] if a["level"] == "danger")

    async def asyncSetUp(self):
        status, session = await asgi_request(self.app, "POST", "/api/auth/login",
                                             {"username": "coordinator", "password": "riverbend-demo"})
        self.assertEqual(status, 200)
        self.token = session["token"]

    async def test_broadcast_requires_a_coordinator_token(self):
        status, body = await asgi_request(self.app, "POST", "/api/flood/alerts/broadcast", {"key": self.danger["key"]})
        self.assertEqual(status, 401)
        self.assertEqual(body["error"], "auth_required")
        status, body = await asgi_request(self.app, "POST", "/api/flood/broadcasts/retry", {"key": self.danger["key"]})
        self.assertEqual(status, 401)

    async def test_unknown_key_is_rejected(self):
        status, body = await asgi_request(self.app, "POST", "/api/flood/alerts/broadcast",
                                          {"key": "S9|123|level"}, token=self.token)
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "invalid_broadcast")
        status, body = await asgi_request(self.app, "POST", "/api/flood/alerts/broadcast", {}, token=self.token)
        self.assertEqual(status, 400)
        status, body = await asgi_request(self.app, "POST", "/api/flood/broadcasts/retry",
                                          {"key": "nope"}, token=self.token)
        self.assertEqual(status, 400)

    async def test_broadcast_and_status_endpoints(self):
        status, body = await asgi_request(self.app, "POST", "/api/flood/alerts/broadcast",
                                          {"key": self.danger["key"]}, token=self.token)
        self.assertEqual(status, 200)
        self.assertGreater(body["queued"], 0)
        status, listing = await asgi_request(self.app, "GET", "/api/flood/broadcasts")
        self.assertEqual(status, 200)
        self.assertTrue(listing["broadcasts"])
        entry = listing["broadcasts"][0]
        self.assertEqual(entry["key"], self.danger["key"])
        self.assertIn("delivered", entry["counts"])
        self.assertIn("pending", entry["counts"])
        self.assertIn("failed", entry["counts"])
        self.assertTrue(entry["messages"])
        self.assertIn("phoneMasked", entry["messages"][0])

        # a second broadcast does not duplicate
        status, body2 = await asgi_request(self.app, "POST", "/api/flood/alerts/broadcast",
                                           {"key": self.danger["key"]}, token=self.token)
        self.assertEqual(status, 200)
        self.assertEqual(body2["queued"], 0)
        status, listing2 = await asgi_request(self.app, "GET", "/api/flood/broadcasts")
        self.assertEqual(len(listing2["broadcasts"][0]["messages"]), len(entry["messages"]))

        # the gateway delivers them
        self.gateway.process(T0 + 60_000)
        self.gateway.process(T0 + 120_000)
        status, listing3 = await asgi_request(self.app, "GET", "/api/flood/broadcasts")
        self.assertGreater(listing3["broadcasts"][0]["counts"]["delivered"], 0)


if __name__ == "__main__":
    unittest.main()


class SarvamCreditsMessage(unittest.TestCase):
    def test_no_credits_gives_clear_message(self):
        import io
        from unittest.mock import patch
        from urllib.error import HTTPError
        from api import translation

        def fake_urlopen(request, timeout):
            raise HTTPError(request.full_url, 402, "Payment Required", {}, io.BytesIO(b"{}"))

        with patch.object(translation, "urlopen", fake_urlopen):
            with self.assertRaises(translation.TranslationError) as err:
                translation._translate_group(["Hello"], "hi-IN", "k")
        self.assertEqual(err.exception.status_code, 503)
        self.assertIn("no credits", str(err.exception))
