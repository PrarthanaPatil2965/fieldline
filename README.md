# Fieldline

Fieldline is an offline-first field reporting and response desk for the Low-Connectivity Field Reporting challenge. Field volunteers capture reports on a phone that may have no signal. Coordinators get one reliable, prioritised picture, even when reports arrive late, more than once, or out of order.

## Run it

The default server is FastAPI and requires Python 3.10 or newer.

    python -m venv .venv
    .venv/Scripts/python.exe -m pip install -r requirements.txt
    npm start

Open http://127.0.0.1:4173/; the interactive API reference is at /docs. The launch and test scripts automatically use the repository virtual environment. npm run start:node keeps the original Node server available for comparison.

The server stores data in data/reports.json (gitignored) and seeds a demo flood scenario on first start. The **Reset demo data** button on the Network relay view restores the scenario. Set FIELDLINE_ALLOW_RESET=0 to disable the reset endpoint.

## Languages and Sarvam

Use the **Language** menu in the top bar to translate the visible interface into any language supported by Sarvam Translate. Field report text, team member names and coordinator notes are deliberately excluded from translation requests; they remain in the language in which they were entered.

To enable translations, add your Sarvam subscription key to the ignored `.env` file in the repository root:

    SARVAM_API_KEY=your_key_here

Restart the server with `npm start`. The key is read only by FastAPI and is never sent to the browser. Without a key, the app still runs in English and the language menu explains how to configure translations. The browser caches completed UI phrases locally for repeat use and previously translated phrases remain available offline on that device.

Sarvam Translate is called through `/api/i18n/translate`; the provider's formal `sarvam-translate:v1` model is used for all supported languages. The UI sends only static interface labels and accessibility text to Sarvam, not submitted reports or field-entered content.

## How it maps to the brief

| Brief | Where |
|---|---|
| Field form saves locally when offline and syncs when a connection returns | `app.js`: reports go to an IndexedDB outbox first, and a sync engine sends them when the simulated link is up |
| Queue showing pending, sent and failed | Field report → **Device queue**: Pending / Sending / Sent / Failed, each with its attempt count, last error and retry countdown |
| Simulated connectivity with delay and packet loss | Network relay → **Connectivity simulator**: link up/down, latency, jitter and packet-loss sliders, plus presets |
| Backend handles duplicate submissions | `api/store.py` ReportStore.ingest(): the client-generated UUID is an idempotency key. An identical resend returns duplicate and changes nothing. The same id with different content returns 409 |
| Backend handles out-of-order submissions | Each report carries `deviceSeq`. The server flags late arrivals (`outOfOrder`), lists sequence gaps per device, and ranks by capture time rather than arrival time |
| Store each report with its timestamp and location | `createdAt` (capture), `receivedAt`, `lat`/`lng`, `locationSource` (GPS fix or landmark) |
| Priority from urgency, people affected and report age | api/shared.py and shared.js use the same score and show its factors in each report's detail view |
| Coordinator dashboard with assignment status | The report detail view sets the assignee, status and a progress note. Edits use optimistic concurrency (`baseVersion`, `409` on conflict) |
| List of requests that are unassigned or have not been updated | Situation board → **Unassigned or not updated**, with a configurable threshold (15/30/60 min) |

## Design notes

**Delivery semantics.** The simulated link can lose a report at two points:

- **On the way to the server.** The request is lost and the server never sees the report. The device retries.
- **On the way back.** The server stores the report but the acknowledgement is lost, so the device retries a report the server already has. The server recognises the id and discards the copy.

Retries use exponential backoff with jitter (1 s → 30 s cap) for up to 6 attempts. After that a report is marked **failed** and can be retried by hand. A `4xx` response is never retried automatically, because sending the same bytes again won't change the server's answer.

**Ordering.** Up to 3 reports are in flight at once, and with jitter they really do arrive out of order. The server keeps the device's capture time, so a report that sat in an outbox for an hour does not show up looking new. A device clock set in the future is clamped to the server's time, and the report is flagged `clockSkew`.

**Priority.** `score = 55 × urgency + 25 × people + 20 × age`, giving a score from 0 to 100. P1 is 60 or more, P2 is 35 or more, and P3 is below 35.

| Factor | How it's scaled |
|---|---|
| Urgency | critical 1, urgent 0.6, routine 0.25 |
| People affected | log scale; 100 or more people earns the full 25 |
| Age | time since capture; 2 hours or more earns the full 20 |

**Trust.** Each device creates a non-extractable ECDSA P-256 key in IndexedDB and signs every report. The server verifies the signature and pins the first key it sees for a device id (trust on first use). After that it rejects reports from that device that are signed with a different key, unsigned, or altered.

**Duplicate incidents.** Several people may report the same incident, each with a different id. Reports with the same category within 300 m and 45 min of each other are flagged as possible duplicates for a coordinator to review. They are never merged automatically.

**Coordinator link.** The dashboard polls the API directly every 5 s and is assumed to sit on a stable link at headquarters. Only the field device's link is simulated.

## API

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/health` | |
| `GET` | `/api/reports?staleMinutes=30` | All reports with `priority` and `attention`, plus device sequence gaps and stats |
| `POST` | `/api/reports` | Idempotent ingest. Returns `201` created, `200` duplicate, `400` invalid, `401` signature problem, or `409` id conflict |
| `PATCH` | `/api/reports/:id` | `{ baseVersion, status?, assignee?, note?, by? }`. Returns `409` if `baseVersion` is stale |
| `POST` | `/api/demo/reset` | Restore the seed scenario |

## What is still simulated

The network conditions, the seeded scenario, the response map art and the hourly volume chart (labelled *Illustrative*) are simulated. The LoRa/Meshtastic, SMS/USSD and MQTT transports in the Network relay view are proposed architecture, not working connectors.

A production build should move the single-process JSON store to PostgreSQL/PostGIS, add coordinator authentication, and put static assets behind a CDN. The JSON store uses a process-local lock and atomic file replacement, but is not safe for multiple Uvicorn workers or multiple server instances.

## FastAPI routing and latency

The browser calls /api on the same origin; FastAPI serves the PWA and its API without an extra proxy hop. API path operations use APIRouter, run file and signature work in a worker thread instead of blocking the event loop, and gzip JSON responses over 1 KB. This improves concurrency and reduces response bytes; it does not guarantee lower single-request latency than the Node baseline. Measure with a production database and realistic traffic before increasing the worker count.

The FastAPI server can run locally without credentials. `SARVAM_API_KEY` is required only to translate the interface; the key stays server-side in `.env`. Other integrations, such as a production database, real map tiles, or an SMS gateway, need their own credentials when you choose to add them.
