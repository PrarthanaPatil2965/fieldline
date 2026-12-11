# Fieldline: Flood Early Warning & Response Desk

**IEEE ComSoc Software Challenge: Challenge 07, Flood Early-Warning Alert System**
**SDG track:** SDG 11 Sustainable Cities and Communities (target 11.5: reduce deaths and losses from disasters), with SDG 13.1 (resilience to climate-related hazards)

Communities near rivers often get little warning because water-level readings are scattered, noisy or checked too late. Fieldline turns river-sensor readings into timely warnings in plain language, and is built for areas with poor connectivity:

- **Early warning.** Five simulated river gauges report water level and rainfall every 10 minutes. The server cleans and smooths the readings and calculates the rate of rise. It then sets each gauge to **normal, watch, warning or danger**, estimates the **time until the danger level**, and writes an **alert log**. Each alert has an SMS-length message and the rule that fired. It also detects **faulty or missing sensors**.
- **Response.** Field volunteers report what they see (people affected, needs, location). The form works offline and syncs when a link returns. Coordinators see sensor alerts and ground reports on one board, assign teams, and track what is still unassigned or stale.

---

## Quick start

Prerequisites: **Python 3.10+** and Git. Node.js is not needed.

```sh
git clone https://github.com/PrarthanaPatil2965/fieldline.git
cd fieldline
python3 -m venv .venv                                  # Windows: py -3.11 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt    # Windows: .venv\Scripts\python.exe -m pip install -r requirements.txt
cp .env.example .env                                   # optional; defaults work without it
python3 run_fastapi.py                                 # or: npm start
```

Open **http://127.0.0.1:4173**. The interactive API docs are at **/docs**.

**Demo coordinator login:** `coordinator` / `riverbend-demo`. This is set in `.env`; change it for any shared deployment.

| Command | What it does |
|---|---|
| `python3 run_fastapi.py` | Start the server. It uses `.venv` automatically and loads `.env` |
| `python3 run_tests.py` | Run all 21 backend tests |
| `PORT=5000 python3 run_fastapi.py` | Start on another port |

### Environment variables (`.env.example`)

| Variable | Default | Purpose |
|---|---|---|
| `COORDINATOR_USER` / `COORDINATOR_PASSWORD` | `coordinator` / `riverbend-demo` | Coordinator sign-in |
| `FIELDLINE_DB` | `data/fieldline.db` | SQLite database file |
| `HOST` / `PORT` | `127.0.0.1` / `4173` | Server address |
| `SARVAM_API_KEY` | empty | Optional. Translates the interface and alerts into 22 Indian languages |
| `FIELDLINE_ALLOW_RESET` | `1` | Set to `0` to disable "Reset demo data" |

### Database and seed data

The SQLite database is created automatically on first start, with no separate setup. On first start the server seeds:

- the five river sensors
- 12 hours of readings for the *rapid-rise flood with faulty sensors* scenario
- eight sample field reports

To restore the seed data, sign in as coordinator and either:

- press **Reset demo data** in Network relay, or
- delete `data/fieldline.db` and restart.

### Languages (Sarvam, optional)

The **Language** menu translates the interface, including alert messages, into Indian languages through Sarvam Translate (`/api/i18n/translate`).

- **Key handling.** The key is read only by the server, from `.env`, and never reaches the browser.
- **What is sent.** Field-report text, names and coordinator notes are never sent for translation.
- **Without a key.** The app runs in English and the menu explains how to enable translation.
- **Offline use.** Translated phrases are cached in the browser, so they stay available offline on that device.

---


### Voice input
The field-report form (🎙 **Voice**) and the resident app's search box both take voice input:
1. **Browser speech engine** (Chrome, Edge, Safari). Text appears as you speak, in the selected language; tap again to stop. It needs `localhost` or `https`, because browsers block the microphone on plain-IP `http` pages.
2. **Server fallback through Sarvam speech-to-text** (`POST /api/speech/transcribe`, raw 16 kHz WAV). Used when the browser has no speech engine or can't reach its speech service. The clip is recorded and converted to WAV in the browser; the API key stays on the server. Force this path with `?voice=server`.

Errors are specific: a blocked microphone, no speech heard, or no credits on the speech account.

## Demo path (about 3 minutes)

0. **Landing page.** The first visit opens an animated 3D river valley (Three.js, loaded from a CDN). It plays the same flood twice: **without warning**, people are trapped on roofs; **with Fieldline**, gauges spot the rise, an SMS alert goes out and residents reach high ground in time. Below it: how Fieldline works, the problem, why it matters and who uses it, with a live status line. Without internet the animation is skipped and the rest of the page still works. Click **Enter dashboard**. Clicking the Fieldline logo opens it again.
1. **Flood warning** (the landing page). Five gauge cards each show a trend chart, smoothed level, rate of rise, time to danger, and *why* the gauge is at its level.
2. Press **▶ Replay** to watch the morning unfold:
   - WATCH on rising rain
   - WARNING ("danger level in about 73 min")
   - DANGER at Northbank Bridge
3. Faults during the replay:
   - the Old Market Ghat gauge goes **offline**
   - the Upper Weir gauge gets **stuck**
   - South Ridge sends a **2.4 m glitch**, which is ignored
4. Click **Normal day** to see that a quiet river raises **no alerts**. Signing in as coordinator is required, and the role is checked by the server.
5. **Manual reading:** add a level for a gauge and watch it recalculate. Then enter 9 m to see the glitch filter reject it.
6. **Situation board.** The flood banner sits above the field reports. Open a report in *Unassigned or not updated* and assign a team; it leaves the list.
7. **Field report.** Switch the *Field link* off, submit a report, and see it held as *Pending*. Switch the link on and it syncs.
8. Refresh the page or restart the server: everything is still there, because it is stored in SQLite.
9. **Resident app.** Click **📱 Resident app** in the flood view, or open `/app` on a phone, to see the public warning screen:
   - a live river map with gauges coloured by level
   - a glass card for the most urgent gauge, with time to danger
   - a list of gauges sorted by severity
   - the latest alerts in English, हिंदी or मराठी

   It refreshes every 10 s and can be installed as a PWA. On a laptop it is shown inside a phone frame.

---

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser (PWA)"]
    FW[Flood warning view<br/>flood.js]
    FR[Field report form<br/>+ IndexedDB outbox]
    CB[Situation board<br/>app.js]
  end
  subgraph Server["FastAPI server (api/)"]
    R[routes.py<br/>REST + role checks]
    FL[flood.py<br/>clean → smooth → rate → ETA → level → alerts]
    ST[store.py<br/>idempotent ingest, priority]
    AU[auth.py<br/>coordinator token]
    TR[translation.py<br/>Sarvam, optional]
  end
  DB[(SQLite<br/>data/fieldline.db)]
  FW -- GET /api/flood/state --> R
  FR -- POST /api/reports<br/>simulated lossy link --> R
  CB -- PATCH /api/reports/:id --> R
  R --> FL & ST & AU & TR
  FL & ST --> DB
```

The server computes every level, alert, score and list. The browser only displays them.

### Data model (SQLite, `api/db.py`)

| Table | Key columns | Purpose |
|---|---|---|
| `sensors` | id, name, river_km, lat, lng, watch_m, warning_m, danger_m | River gauges and their thresholds |
| `readings` | sensor_id, ts, level_m (NULL = no data), rain_mmh, source | Raw time series (scenario or manual) |
| `alert_acks` | alert_key, by, at | Which alerts a coordinator has acknowledged |
| `flood_meta` | key, value | Active scenario |
| `reports` | id (client UUID), category, severity, people_affected, lat, lng, created_at, received_at, status, assignee, version… | Field reports |
| `report_history` | report_id, seq, at, type, by, changes, note | Audit trail of every coordinator change |
| `devices` | device_id, public_key, seqs, max_seq | Field devices: pinned signing key, received sequence numbers |
| `counters` | name, value | Duplicates discarded, out-of-order arrivals, rejected reports |

Alerts are **recomputed from readings** on every request, so they always agree with the data and the rules. Acknowledgements are stored under a stable key (`sensor|time|kind`).

---

## Early-warning logic (`api/flood.py`)

**Inputs** per reading: water level (m), rainfall (mm/h), time; plus each sensor's watch, warning and danger levels.
**Outputs** per sensor: smoothed level, rate of rise (cm/h), time to danger (min), warning level, reasons, and sensor health; plus the alert log.

| Step | Rule |
|---|---|
| 1. Clean | Ignore a reading more than **0.6 m** from the median of the previous 3 accepted readings (a glitch) |
| 2. Smooth | Moving average of the last **3** accepted readings (30 min) |
| 3. Rate of rise | Least-squares slope of the smoothed level over the last **60 min**, in cm/h |
| 4. Time to danger | (danger − level) ÷ rate. Shown only while rising ≥ 1 cm/h and within 24 h |
| 5. **DANGER** | level ≥ danger mark |
| 6. **WARNING** | level ≥ warning mark, **or** danger expected within **60 min** |
| 7. **WATCH** | level ≥ watch mark, **or** rising ≥ **10 cm/h**, **or** danger within **180 min**, **or** rain ≥ **25 mm/h** |
| 8. No flapping | Escalate at once; step down only after **3 lower readings in a row** |
| 9. Faulty sensor | No data for **30 min** means *offline*; identical readings for **60 min** means *stuck*. The sensor keeps its last level, raised to one level below the sensor upstream of it if that is higher (the flood wave travels downstream) |

Every change of level or sensor health is an alert. Each alert has a plain message of 160 characters or fewer (SMS-ready) and the rule that fired.

**Worked example** (flood scenario, Northbank Bridge at 10:10). Thresholds are watch 2.8 m, warning 3.5 m, danger 4.2 m.

| Quantity | Value |
|---|---|
| Last three accepted readings | 3.39, 3.51, 3.61 m |
| Smoothed level | 3.50 m |
| Rate of rise (last 60 min) | 56.9 cm/h (shown as 57) |
| Time to danger | (4.20 − 3.50) × 100 ÷ 56.9 × 60 ≈ **73 min** |
| Rule that fires | level 3.50 ≥ warning 3.50, so **WARNING** |

The resulting alert reads: *"WARNING: River at Northbank Bridge rising 57 cm/h. Danger level in about 73 min. Prepare to evacuate."*

**Assumptions and limits:**
- The thresholds and the scenario data are simulated.
- The time to danger assumes the current rate of rise continues.
- The upstream rule assumes the gauges are ordered along one river.
- Rainfall only raises a WATCH; it does not forecast the level.

### Field-report priority (`api/shared.py`, `shared.js`)

**Score** = 55 × urgency + 25 × people affected + 20 × time since capture. The score runs from 0 to 100.

| Factor | How it's scaled |
|---|---|
| Urgency | critical 1, urgent 0.6, routine 0.25 |
| People affected | log scale; 100 or more people earns the full 25 |
| Time since capture | 2 hours or more earns the full 20 |

Bands: **P1** is 60 or more, **P2** is 35 or more, and **P3** is below 35. The report detail view shows each factor's contribution.

**Delivery guarantees:**
- **Duplicates.** Each report's client UUID is an idempotency key, so a resend is stored once.
- **Out of order.** Late arrivals are flagged using per-device sequence numbers.
- **Integrity.** Each device signs its reports with ECDSA P-256, and the server verifies the signature.
- **Concurrent edits.** Coordinator updates use version checks, so one coordinator cannot silently overwrite another's change.

---

## API

Read-only endpoints are open. Coordinator actions need `Authorization: Bearer <token>` from `/api/auth/login`, and the server checks it.

| Method & path | Role | Purpose |
|---|---|---|
| `POST /api/auth/login` | none | Get a coordinator token |
| `GET /api/flood/state?step=N` | none | Sensors, levels, ETAs and alerts at replay step N (default: latest) |
| `POST /api/flood/scenario` | coordinator | Load `normal` or `flood`, optionally with `faults` |
| `POST /api/flood/readings` | coordinator | Add a manual gauge reading |
| `POST /api/flood/alerts/ack` | coordinator | Acknowledge an alert |
| `GET /api/reports?staleMinutes=30` | none | Field reports with priority, attention list and stats |
| `POST /api/reports` | field device (signed) | Submit a report (idempotent) |
| `PATCH /api/reports/{id}` | coordinator | Assign a team, change status, add a note (`baseVersion` required) |
| `POST /api/demo/reset` | coordinator | Restore the seed data |
| `POST /api/i18n/translate` | none | Translate interface text (optional, needs Sarvam key) |
| `GET /api/health` | none | Liveness check |

**Sample request and response:**

```http
POST /api/auth/login
{"username": "coordinator", "password": "riverbend-demo"}
→ 200 {"token": "…", "user": "coordinator", "role": "coordinator", "expiresInHours": 12}

POST /api/flood/readings          Authorization: Bearer …
{"sensorId": "S5", "levelM": 3.95, "rainMmH": 12}
→ 201 {"ok": true, "sensorId": "S5", "ts": 1797005400000}

POST /api/flood/readings          (no token)
→ 401 {"error": "auth_required", "message": "Coordinator sign-in required"}

POST /api/flood/readings          Authorization: Bearer …
{"sensorId": "S1", "levelM": -1}
→ 400 {"error": "invalid_reading", "message": "levelM must be a number from 0 to 20"}

GET /api/flood/state
→ 200 {"scenario": "flood", "cursorTs": …, "summary": {"worstLevel": "danger", "worstSensor": "Northbank Bridge", …},
       "sensors": [{"id": "S2", "current": {"level": "danger", "smoothed": 4.53, "rateCmH": 3.9, "etaMin": 0,
                    "health": "ok", "reasons": ["level 4.53 m ≥ danger 4.20 m"]}, "series": [...]}, ...],
       "alerts": [{"ts": …, "sensor": "Northbank Bridge", "kind": "level", "level": "danger",
                   "message": "DANGER: River at Northbank Bridge is 4.21 m, above the danger mark (4.2 m). Move to higher ground now.",
                   "reason": "level 4.21 m ≥ danger 4.20 m"}, ...]}
```

---

## Testing evidence

`python3 run_tests.py` runs **39 tests, all passing**. The tests are in `api/tests/`:

| Area | Cases |
|---|---|
| Warning rules | each level fires on its rule; **boundary**: exactly 3.90 m is danger and 3.8999 m is warning |
| Normal vs flood | a steady river raises no alerts; a rapid rise gives the correct rate (48 cm/h) and alerts in order watch → warning → danger; every message is 160 characters or fewer |
| Faulty sensors | a 3 m glitch is ignored; a missing sensor goes offline and inherits one level below upstream; a frozen sensor is flagged stuck; hysteresis stops flapping around a threshold |
| Scenarios | normal day: worst level normal, no alerts; flood with faults: reaches danger and produces level, spike, offline and stuck alerts |
| **Invalid input** | unknown sensor, negative level, text level → 400; malformed report → 400; wrong password → 401 |
| Role checks | PATCH, reset, scenario and readings return **401 with a forged token**; a valid login succeeds |
| Persistence | a report and its assignment survive closing and reopening the SQLite database; duplicate detection still works after restart; flood readings and alert acknowledgements survive a restart |
| Field reports | idempotent ingest, id conflict → 409, signature check and key pinning, optimistic locking → 409 |
| Translation | Sarvam batching keeps phrase order; a missing key gives a clear 503 |
| Voice input | non-WAV → 400, oversize → 413, missing key → 503; multipart WAV and language sent with the key server-side; no credits → a clear message; unknown language → auto-detect |

The app was also checked end to end in headless Chrome with Playwright:
- the landing view, replay, and sign-in (wrong password, then a correct one)
- the normal and flood scenarios, manual readings and the glitch filter, and acknowledgement
- assignment and offline queuing followed by sync
- persistence after a reload
- **no console errors**

---

## What is simulated and what is live

| Simulated | Live (computed by the server from data in SQLite) |
|---|---|
| River sensor readings (deterministic scenarios) | Smoothing, rate, ETA, warning levels, sensor-health checks, alert log |
| The field device's network link (latency, loss, outages) | Report ingest, duplicate and out-of-order handling, signature checks |
| Map artwork; the hourly chart in Mission insights (labelled *Illustrative*) | Priority scores, assignment, unassigned/stale list, coordinator role checks |
| LoRa / SMS / MQTT transports (shown as architecture only) | Persistence across refresh and restart |

## Deploying (Railway)

The repo includes a `Dockerfile` and `railway.json`, so Railway builds a Python 3.11 image and runs `python run_fastapi.py` on `0.0.0.0:$PORT`, with a health check on `/api/health`.

1. In Railway: **New project → Deploy from GitHub repo**, then pick this repository.
2. Optional variables: `SARVAM_API_KEY`, `COORDINATOR_USER` and `COORDINATOR_PASSWORD`. **Change the password** on a public deployment.
3. Open **Settings → Networking → Generate domain** to get a public `https://` URL. Because it is https, voice input works on phones too.

SQLite lives in the container at `data/fieldline.db`. Without a Railway volume mounted at `/app/data`, data resets on each redeploy; the demo seed reloads automatically.

## Troubleshooting

| Problem | Fix |
|---|---|
| `Fieldline needs Python 3.10 or newer` | macOS ships Python 3.9. Install 3.11 (`brew install python@3.11`) and recreate `.venv` with `python3.11 -m venv .venv` |
| `Dependencies are missing` | Run the `pip install -r requirements.txt` line from Quick start |
| Port already in use | Run `PORT=5000 python3 run_fastapi.py` |
| Language menu shows an error | Translation needs `SARVAM_API_KEY` in `.env` and internet access. English always works |
| Want a clean demo | Sign in as coordinator and press **Reset demo data**, or delete `data/fieldline.db` |
| Old page after an update | Hard refresh (Ctrl/Cmd + Shift + R). The service worker caches the app shell for offline use |

## AI-use disclosure

As the rulebook requires, the team used AI coding assistants during development:

- **Claude Code (Anthropic)** generated and refactored large parts of:
  - the backend (FastAPI routes, SQLite store, flood early-warning engine, coordinator auth)
  - the frontend (flood warning view, outbox and network simulator)
  - the tests and this README

The team reviewed, ran and tested all of it, and can explain the architecture and the rules above.

*Team: add any other AI tools you used (for example, for the FastAPI port or the Sarvam integration) before submitting.*

No template or boilerplate project was used. The open-source libraries used are FastAPI, Uvicorn and cryptography (see `requirements.txt`). Sarvam Translate is an optional external API.
