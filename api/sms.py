"""Simulated SMS gateway for flood alerts.

The gateway is deliberately server side: the browser never decides whether a
message was sent, delivered or failed. Every attempt goes through a queue in
SQLite, so a restart keeps the delivery history.

Behaviour (all simulated, nothing leaves the machine):

* a broadcast queues one message per resident in the affected zone;
* each attempt waits a random delay and fails with a configurable rate
  (default 20 %);
* a failed attempt is retried with backoff, up to 3 attempts, then the
  message is marked ``failed``;
* the random number generator and the clock are injected, so tests are
  deterministic.
"""

from __future__ import annotations

import random
import time
from typing import Any, Callable, Iterable

from .db import Database

MAX_ATTEMPTS = 3
DEFAULT_FAILURE_RATE = 0.2
DEFAULT_DELAY_MS = (150, 900)      # random wait before an attempt
DEFAULT_CONFIRM_MS = (80, 400)     # random wait before the carrier confirms
DEFAULT_BACKOFF_MS = 1500          # multiplied by 2^(attempt-1)

STATUSES = ("queued", "sent", "delivered", "failed")

# 40 synthetic residents spread over the five sensor zones, mixed languages.
# Phone numbers are obviously fake: +91 90000 000NN.
RESIDENT_SEED: tuple[tuple[str, str, str], ...] = (
    ("Aditi Sharma", "S1", "hi"),
    ("Bhavesh Patil", "S1", "en"),
    ("Chitra Jadhav", "S1", "mr"),
    ("Dinesh Kulkarni", "S1", "hi"),
    ("Ekta Bansal", "S1", "en"),
    ("Farhan Qureshi", "S1", "mr"),
    ("Gauri Deshmukh", "S1", "hi"),
    ("Harsh Mehta", "S1", "en"),
    ("Indira Naik", "S2", "mr"),
    ("Jatin Shah", "S2", "en"),
    ("Kavita More", "S2", "hi"),
    ("Lalit Pawar", "S2", "mr"),
    ("Manasi Joshi", "S2", "hi"),
    ("Nikhil Rane", "S2", "en"),
    ("Ojaswi Sawant", "S2", "mr"),
    ("Prakash Gaikwad", "S2", "hi"),
    ("Rekha Vaidya", "S3", "mr"),
    ("Sanjay Bhosale", "S3", "en"),
    ("Tanvi Chourasia", "S3", "hi"),
    ("Uday Kale", "S3", "mr"),
    ("Vaishnavi Pawar", "S3", "hi"),
    ("Yashwant Thorat", "S3", "en"),
    ("Zoya Ansari", "S3", "en"),
    ("Aman Gupta", "S3", "hi"),
    ("Bhavana Shinde", "S4", "mr"),
    ("Chetan Sarpotdar", "S4", "en"),
    ("Deepa Raut", "S4", "hi"),
    ("Eshan Tambe", "S4", "mr"),
    ("Farah Sheikh", "S4", "en"),
    ("Girish Narkar", "S4", "hi"),
    ("Hema Salunkhe", "S4", "mr"),
    ("Imran Sayyed", "S4", "en"),
    ("Jaya Mhatre", "S5", "hi"),
    ("Kiran Shinde", "S5", "mr"),
    ("Lata Bhosle", "S5", "hi"),
    ("Manoj Yadav", "S5", "en"),
    ("Nisha Kadam", "S5", "mr"),
    ("Omkar Zende", "S5", "hi"),
    ("Pallavi Surve", "S5", "en"),
    ("Rakesh Waghmare", "S5", "mr"),
    ("Sunita Jadhav", "S5", "hi"),
)


def mask_phone(phone: str) -> str:
    """Mask all but the country code and the last two digits."""
    digits = "".join(ch for ch in phone if ch.isdigit())
    tail = digits[-2:] if len(digits) >= 2 else digits
    return f"+91 ••••• ••{tail}"


class SmsGateway:
    """Queue, attempt and track the simulated SMS messages."""

    def __init__(
        self,
        db: Database,
        *,
        now: Callable[[], int | float] | None = None,
        rng: random.Random | None = None,
        failure_rate: float = DEFAULT_FAILURE_RATE,
        max_attempts: int = MAX_ATTEMPTS,
        delay_ms: tuple[int, int] = DEFAULT_DELAY_MS,
        confirm_ms: tuple[int, int] = DEFAULT_CONFIRM_MS,
        backoff_ms: int = DEFAULT_BACKOFF_MS,
    ):
        self.db = db
        self.now = now or (lambda: int(time.time() * 1000))
        self.rng = rng or random.Random()
        self.failure_rate = max(0.0, min(1.0, float(failure_rate)))
        self.max_attempts = max(1, int(max_attempts))
        self.delay_ms = delay_ms
        self.confirm_ms = confirm_ms
        self.backoff_ms = backoff_ms
        self.seed_residents()

    # ---------- seeding ----------
    def seed_residents(self) -> None:
        """Insert the synthetic residents once; existing rows are updated."""
        with self.db.transaction() as conn:
            conn.executemany(
                "INSERT INTO residents (id, name, zone_sensor_id, phone, lang) VALUES (?, ?, ?, ?, ?) "
                "ON CONFLICT(id) DO UPDATE SET name = excluded.name, zone_sensor_id = excluded.zone_sensor_id, "
                "phone = excluded.phone, lang = excluded.lang",
                [
                    (index + 1, name, zone, f"+91 90000 {index + 1:05d}", lang)
                    for index, (name, zone, lang) in enumerate(RESIDENT_SEED)
                ],
            )

    def residents(self, zone_sensor_ids: Iterable[str]) -> list[dict[str, Any]]:
        zones = list(dict.fromkeys(zone_sensor_ids))
        if not zones:
            return []
        placeholders = ",".join("?" for _ in zones)
        with self.db.lock:
            rows = self.db.conn.execute(
                f"SELECT * FROM residents WHERE zone_sensor_id IN ({placeholders}) ORDER BY id", zones
            ).fetchall()
        return [dict(row) for row in rows]

    # ---------- queueing ----------
    def queue(self, alert: dict[str, Any], zone_sensor_ids: list[str], now: int | None = None) -> dict[str, Any]:
        """Queue one SMS per resident of the affected zones (idempotent)."""
        stamp = int(now if now is not None else self.now())
        messages = alert.get("messages") or {"en": alert.get("message", "")}
        residents = self.residents(zone_sensor_ids)
        queued = skipped = 0
        with self.db.transaction() as conn:
            for resident in residents:
                lang = resident["lang"] if resident["lang"] in messages else "en"
                text = messages.get(lang) or messages.get("en") or ""
                delay = self.rng.randint(*self.delay_ms)
                cursor = conn.execute(
                    "INSERT INTO sms_messages (alert_key, resident_id, lang, text, status, attempts, last_error, "
                    "next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', 0, NULL, ?, ?, ?) "
                    "ON CONFLICT(alert_key, resident_id) DO NOTHING",
                    (alert["key"], resident["id"], lang, text, stamp + delay, stamp, stamp),
                )
                if cursor.rowcount:
                    queued += 1
                else:
                    skipped += 1
        counts = self.counts(alert["key"])
        return {"key": alert["key"], "queued": queued, "skipped": skipped, "recipients": len(residents), "counts": counts}

    # ---------- the gateway loop ----------
    def process(self, now: int | float) -> dict[str, Any]:
        """Advance the queue up to `now`. Deterministic for a given RNG."""
        stamp = int(now)
        attempted = confirmed = failed = 0
        with self.db.transaction() as conn:
            rows = conn.execute(
                "SELECT * FROM sms_messages WHERE status IN ('queued', 'sent') AND next_attempt_at <= ? ORDER BY id",
                (stamp,),
            ).fetchall()
            for row in rows:
                if row["status"] == "sent":
                    # The carrier confirmed delivery.
                    conn.execute(
                        "UPDATE sms_messages SET status = 'delivered', updated_at = ? WHERE id = ?",
                        (stamp, row["id"]),
                    )
                    confirmed += 1
                    continue
                attempts = row["attempts"] + 1
                if self.rng.random() < self.failure_rate:
                    error = self.rng.choice(
                        ("gateway timeout", "no carrier signal", "network unreachable", "gateway rejected the message")
                    )
                    if attempts >= self.max_attempts:
                        conn.execute(
                            "UPDATE sms_messages SET status = 'failed', attempts = ?, last_error = ?, "
                            "next_attempt_at = 0, updated_at = ? WHERE id = ?",
                            (attempts, error, stamp, row["id"]),
                        )
                        failed += 1
                    else:
                        backoff = self.backoff_ms * (2 ** (attempts - 1))
                        conn.execute(
                            "UPDATE sms_messages SET status = 'queued', attempts = ?, last_error = ?, "
                            "next_attempt_at = ?, updated_at = ? WHERE id = ?",
                            (attempts, error, stamp + backoff, stamp, row["id"]),
                        )
                else:
                    confirm = self.rng.randint(*self.confirm_ms)
                    conn.execute(
                        "UPDATE sms_messages SET status = 'sent', attempts = ?, last_error = NULL, "
                        "next_attempt_at = ?, updated_at = ? WHERE id = ?",
                        (attempts, stamp + confirm, stamp, row["id"]),
                    )
                    attempted += 1
        return {"attempted": attempted, "confirmed": confirmed, "failed": failed, "now": stamp}

    # ---------- status ----------
    def counts(self, alert_key: str) -> dict[str, int]:
        counts = {"delivered": 0, "pending": 0, "failed": 0, "total": 0}
        with self.db.lock:
            rows = self.db.conn.execute(
                "SELECT status, COUNT(*) AS n FROM sms_messages WHERE alert_key = ? GROUP BY status",
                (alert_key,),
            ).fetchall()
        for row in rows:
            total = row["n"]
            counts["total"] += total
            if row["status"] == "delivered":
                counts["delivered"] = total
            elif row["status"] == "failed":
                counts["failed"] = total
            else:
                counts["pending"] += total
        return counts

    def messages(self, alert_key: str) -> list[dict[str, Any]]:
        with self.db.lock:
            rows = self.db.conn.execute(
                "SELECT m.*, r.name, r.phone, r.zone_sensor_id FROM sms_messages m "
                "JOIN residents r ON r.id = m.resident_id WHERE m.alert_key = ? ORDER BY m.id",
                (alert_key,),
            ).fetchall()
        out = []
        for row in rows:
            out.append({
                "id": row["id"],
                "alertKey": row["alert_key"],
                "residentId": row["resident_id"],
                "name": row["name"],
                "phoneMasked": mask_phone(row["phone"]),
                "zoneSensorId": row["zone_sensor_id"],
                "lang": row["lang"],
                "text": row["text"],
                "status": row["status"],
                "attempts": row["attempts"],
                "lastError": row["last_error"],
                "createdAt": row["created_at"],
                "updatedAt": row["updated_at"],
            })
        return out

    def broadcasts(self) -> list[dict[str, Any]]:
        with self.db.lock:
            keys = [row["alert_key"] for row in self.db.conn.execute(
                "SELECT DISTINCT alert_key FROM sms_messages ORDER BY alert_key"
            ).fetchall()]
        return [
            {"key": key, "counts": self.counts(key), "messages": self.messages(key)}
            for key in keys
        ]

    # ---------- retries ----------
    def retry(self, alert_key: str, now: int | None = None) -> dict[str, Any]:
        """Re-queue every failed message of an alert."""
        stamp = int(now if now is not None else self.now())
        requeued = 0
        with self.db.transaction() as conn:
            rows = conn.execute(
                "SELECT id FROM sms_messages WHERE alert_key = ? AND status = 'failed'", (alert_key,)
            ).fetchall()
            for row in rows:
                delay = self.rng.randint(*self.delay_ms)
                conn.execute(
                    "UPDATE sms_messages SET status = 'queued', attempts = 0, last_error = NULL, "
                    "next_attempt_at = ?, updated_at = ? WHERE id = ?",
                    (stamp + delay, stamp, row["id"]),
                )
                requeued += 1
        return {"key": alert_key, "requeued": requeued, "counts": self.counts(alert_key)}
