"""SQLite persistence (Python standard library, no server to install).

One database file holds field reports, device registrations, river sensor
readings and flood alerts. Pass ":memory:" for tests.
"""

from __future__ import annotations

import sqlite3
import threading
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS reports (
    id                TEXT PRIMARY KEY,           -- client UUID, the idempotency key
    ref               TEXT NOT NULL,
    device_id         TEXT,
    device_seq        INTEGER,
    category          TEXT NOT NULL,
    severity          TEXT NOT NULL,
    summary           TEXT NOT NULL,
    people_affected   INTEGER NOT NULL,
    location          TEXT,
    lat               REAL NOT NULL,
    lng               REAL NOT NULL,
    location_source   TEXT NOT NULL,
    reporter          TEXT,
    created_at        INTEGER NOT NULL,           -- capture time on the device (ms)
    client_created_at INTEGER NOT NULL,
    received_at       INTEGER NOT NULL,
    last_received_at  INTEGER NOT NULL,
    receive_count     INTEGER NOT NULL,
    arrival_index     INTEGER NOT NULL,
    out_of_order      INTEGER NOT NULL,
    clock_skew        INTEGER NOT NULL DEFAULT 0,
    signature_status  TEXT NOT NULL,
    signature         TEXT,
    status            TEXT NOT NULL,
    assignee          TEXT,
    updated_at        INTEGER NOT NULL,
    version           INTEGER NOT NULL,
    possible_duplicate_of TEXT                    -- JSON {id, ref, meters, minutes}
);
CREATE INDEX IF NOT EXISTS reports_status ON reports(status);

CREATE TABLE IF NOT EXISTS report_history (
    report_id TEXT NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
    seq       INTEGER NOT NULL,
    at        INTEGER NOT NULL,
    type      TEXT NOT NULL,                      -- received | update
    by        TEXT,
    changes   TEXT,                               -- JSON {field: [from, to]}
    note      TEXT,
    PRIMARY KEY (report_id, seq)
);

CREATE TABLE IF NOT EXISTS devices (
    device_id     TEXT PRIMARY KEY,
    public_key    TEXT,                           -- pinned JWK (trust on first use)
    seqs          TEXT NOT NULL,                  -- JSON list of received sequence numbers
    max_seq       INTEGER NOT NULL,
    first_seen_at INTEGER NOT NULL,
    last_seen_at  INTEGER
);

CREATE TABLE IF NOT EXISTS counters (
    name  TEXT PRIMARY KEY,
    value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sensors (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    river_km     REAL NOT NULL,                   -- distance downstream
    lat          REAL NOT NULL,
    lng          REAL NOT NULL,
    watch_m      REAL NOT NULL,
    warning_m    REAL NOT NULL,
    danger_m     REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS readings (
    sensor_id TEXT NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    ts        INTEGER NOT NULL,                   -- ms
    level_m   REAL,                               -- NULL = sensor sent no value
    rain_mmh  REAL,
    source    TEXT NOT NULL DEFAULT 'scenario',   -- scenario | manual
    PRIMARY KEY (sensor_id, ts)
);

CREATE TABLE IF NOT EXISTS flood_meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_acks (
    alert_key TEXT PRIMARY KEY,                   -- sensor|ts|kind, stable across recomputation
    by        TEXT NOT NULL,
    at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS residents (
    id             INTEGER PRIMARY KEY,
    name           TEXT NOT NULL,
    zone_sensor_id TEXT NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
    phone          TEXT NOT NULL,                  -- synthetic: +91 90000 000NN
    lang           TEXT NOT NULL CHECK (lang IN ('en', 'hi', 'mr'))
);
CREATE INDEX IF NOT EXISTS residents_zone ON residents(zone_sensor_id);

CREATE TABLE IF NOT EXISTS sms_messages (
    id              INTEGER PRIMARY KEY,
    alert_key       TEXT NOT NULL,                 -- sensor|ts|kind, stable across recomputation
    resident_id     INTEGER NOT NULL REFERENCES residents(id) ON DELETE CASCADE,
    lang            TEXT NOT NULL,
    text            TEXT NOT NULL,
    status          TEXT NOT NULL CHECK (status IN ('queued', 'sent', 'delivered', 'failed')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,   -- simulated gateway scheduling
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    UNIQUE (alert_key, resident_id)               -- a broadcast never duplicates a resident
);
CREATE INDEX IF NOT EXISTS sms_messages_alert ON sms_messages(alert_key);
"""


class Database:
    """A single SQLite connection shared by the stores, guarded by a lock.

    The app runs as one process; the lock serialises access from FastAPI's
    worker threads. Use PostgreSQL before running several server processes.
    """

    def __init__(self, path: str | Path = ":memory:"):
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self.conn = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON")
        if self.path != ":memory:":
            self.conn.execute("PRAGMA journal_mode = WAL")
        self.lock = threading.RLock()
        with self.lock:
            self.conn.executescript(SCHEMA)

    def transaction(self):
        return _Transaction(self)


class _Transaction:
    def __init__(self, db: Database):
        self.db = db

    def __enter__(self) -> sqlite3.Connection:
        self.db.lock.acquire()
        self.db.conn.execute("BEGIN IMMEDIATE")
        return self.db.conn

    def __exit__(self, exc_type, exc, tb) -> None:
        try:
            self.db.conn.execute("ROLLBACK" if exc_type else "COMMIT")
        finally:
            self.db.lock.release()
