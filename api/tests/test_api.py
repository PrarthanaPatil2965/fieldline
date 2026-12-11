from __future__ import annotations

import base64
import json
import os
import unittest
from io import BytesIO
from unittest.mock import patch

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils

from api.main import create_app
from api.shared import canonical_payload
from api.store import ReportStore
from api import translation

T0 = 1_797_000_000_000


async def asgi_request(app, method: str, path: str, payload=None, token: str | None = None):
    body = b"" if payload is None else json.dumps(payload, separators=(",", ":")).encode()
    sent = False
    messages = []

    async def receive():
        nonlocal sent
        if not sent:
            sent = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)

    scope = {
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1", "method": method, "scheme": "http",
        "path": path, "raw_path": path.encode(), "query_string": b"",
        "root_path": "", "headers": [(b"host", b"testserver"), (b"content-type", b"application/json")]
        + ([(b"authorization", f"Bearer {token}".encode())] if token else []),
        "client": ("testclient", 1234), "server": ("testserver", 80), "state": {},
    }
    await app(scope, receive, send)
    start = next(message for message in messages if message["type"] == "http.response.start")
    content = b"".join(message.get("body", b"") for message in messages if message["type"] == "http.response.body")
    return start["status"], json.loads(content) if content else None


def make_report(report_id="test-000001-aaaa", seq=1):
    return {
        "id": report_id, "deviceId": "DEV-1", "deviceSeq": seq,
        "category": "rescue", "severity": "urgent", "summary": "Family on a roof",
        "peopleAffected": 4, "location": "Old Market Bridge", "lat": 19.0718,
        "lng": 72.8791, "locationSource": "landmark", "reporter": "Tester",
        "createdAt": T0 - 60_000,
    }


def b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def signed_report(report):
    private = ec.generate_private_key(ec.SECP256R1())
    public = private.public_key().public_numbers()
    report = dict(report)
    report["publicKey"] = {
        "kty": "EC", "crv": "P-256",
        "x": b64url(public.x.to_bytes(32, "big")),
        "y": b64url(public.y.to_bytes(32, "big")),
    }
    der = private.sign(canonical_payload(report).encode(), ec.ECDSA(hashes.SHA256()))
    r, s = utils.decode_dss_signature(der)
    report["signature"] = base64.b64encode(r.to_bytes(32, "big") + s.to_bytes(32, "big")).decode()
    return report


class FastAPIReportRoutes(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.clock = lambda: T0
        self.store = ReportStore(now=self.clock, seed=False)
        self.app = create_app(self.store, allow_reset=True)

    async def test_health_and_reports(self):
        status, health = await asgi_request(self.app, "GET", "/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(health["ok"])
        status, listing = await asgi_request(self.app, "GET", "/api/reports")
        self.assertEqual(status, 200)
        self.assertEqual(listing["reports"], [])
        self.assertEqual(listing["stats"]["reports"], 0)

    async def test_sarvam_language_list_and_missing_key_message(self):
        status, languages = await asgi_request(self.app, "GET", "/api/i18n/languages")
        self.assertEqual(status, 200)
        self.assertTrue(any(language["code"] == "hi-IN" for language in languages["languages"]))
        with patch.dict(os.environ, {"SARVAM_API_KEY": ""}):
            status, result = await asgi_request(
                self.app, "POST", "/api/i18n/translate",
                {"targetLanguageCode": "hi-IN", "texts": ["Situation board"]},
            )
        self.assertEqual(status, 503)
        self.assertIn("SARVAM_API_KEY", result["detail"])

    def test_sarvam_batch_request_preserves_phrase_order(self):
        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

            def read(self):
                return json.dumps({
                    "translated_text": "[[FL_0000]] स्थिति बोर्ड\n[[FL_0001]] फील्ड रिपोर्ट",
                }).encode()

        translation._CACHE.clear()
        with patch.dict(os.environ, {"SARVAM_API_KEY": "test-key"}), \
             patch("api.translation.urlopen", return_value=FakeResponse()) as provider:
            result = translation.translate_texts(["Situation board", "Field report"], "hi-IN")
        self.assertEqual(result, ["स्थिति बोर्ड", "फील्ड रिपोर्ट"])
        request = provider.call_args.args[0]
        self.assertEqual(request.full_url, "https://api.sarvam.ai/translate")
        self.assertEqual(request.get_header("Api-subscription-key"), "test-key")

    async def test_ingest_is_idempotent_and_conflicts_are_rejected(self):
        report = make_report()
        status, created = await asgi_request(self.app, "POST", "/api/reports", report)
        self.assertEqual(status, 201)
        self.assertEqual(created["result"], "created")
        status, duplicate = await asgi_request(self.app, "POST", "/api/reports", report)
        self.assertEqual(status, 200)
        self.assertEqual(duplicate["result"], "duplicate")
        self.assertEqual(duplicate["report"]["receiveCount"], 2)
        changed = dict(report, summary="Different incident")
        status, conflict = await asgi_request(self.app, "POST", "/api/reports", changed)
        self.assertEqual(status, 409)
        self.assertEqual(conflict["error"], "id_conflict")

    async def test_signature_is_checked_and_device_key_is_pinned(self):
        report = signed_report(make_report())
        status, created = await asgi_request(self.app, "POST", "/api/reports", report)
        self.assertEqual(status, 201)
        self.assertEqual(created["report"]["signatureStatus"], "verified")
        tampered = dict(report, id="test-000002-aaaa", deviceSeq=2, summary="Tampered")
        status, response = await asgi_request(self.app, "POST", "/api/reports", tampered)
        self.assertEqual(status, 401)
        self.assertEqual(response["error"], "bad_signature")

    async def test_patch_uses_optimistic_versioning(self):
        status, created = await asgi_request(self.app, "POST", "/api/reports", make_report())
        self.assertEqual(status, 201)
        report_id = created["report"]["id"]
        _, session = await asgi_request(self.app, "POST", "/api/auth/login", {"username": "coordinator", "password": "riverbend-demo"})
        token = session["token"]
        status, updated = await asgi_request(
            self.app, "PATCH", f"/api/reports/{report_id}",
            {"baseVersion": 1, "assignee": "Northbank crew", "note": "Crew dispatched"}, token,
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["report"]["status"], "assigned")
        status, conflict = await asgi_request(
            self.app, "PATCH", f"/api/reports/{report_id}",
            {"baseVersion": 1, "status": "resolved"}, token,
        )
        self.assertEqual(status, 409)
        self.assertEqual(conflict["error"], "version_conflict")

    async def test_invalid_report_returns_400(self):
        status, response = await asgi_request(self.app, "POST", "/api/reports", {"id": "bad"})
        self.assertEqual(status, 400)
        self.assertEqual(response["error"], "invalid_report")


if __name__ == "__main__":
    unittest.main()
