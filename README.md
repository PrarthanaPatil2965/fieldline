# Fieldline

Fieldline is an offline-first incident reporting and response desk prototype for the Low-Connectivity Field Reporting problem.

## Open it

Serve this folder over localhost or HTTPS so the service worker can cache the app shell. For example, from this folder run `python3 -m http.server 4173`, then open `http://localhost:4173`. The dashboard itself is dependency-free; there is no build step.

## Prototype features

- Field reports save to IndexedDB and remain queued while the demo network is interrupted.
- Restoring the link replays the outbox and checks each report's ECDSA P-256 signature before the simulated acknowledgment.
- Reports have UUID idempotency keys, urgency factors, location estimates, status tracking, map pins, and a possible-duplicate review flag.
- The service worker caches the application shell for repeat visits without connectivity.
- Speech input uses browser speech recognition where available; it requests microphone access only when the reporter taps Voice.
- The outage control, sample reports, network links, and acknowledgments are simulated. The prototype does not connect to an API, live SMS/USSD service, or radio hardware.

## Suggested hackathon stack

**Field client:** React + TypeScript PWA, Service Worker/Workbox, Dexie over IndexedDB. Keep the outbox local and sync with an idempotent `report_id` when a route is available.

**Transport adapters:** HTTPS/REST and WebSocket over normal connectivity; an SMS/USSD gateway for feature-phone access; an optional Meshtastic adapter paired through Web Bluetooth or USB Serial; MQTT at an internet-connected gateway for mesh uplink/downlink. The radio and gateway paths need compatible hardware and configuration. Meshtastic documents browser connections over Bluetooth and USB Serial, and its radios form LoRa mesh links. See [Meshtastic Web Client](https://meshtastic.org/docs/software/web-client/) and [Meshtastic Getting Started](https://meshtastic.org/docs/getting-started/).

**Response core:** Node.js + Fastify API, PostgreSQL/PostGIS for reports and geospatial queries, and Redis Streams for asynchronous dispatch and delivery receipts. Deduplicate by client-generated UUID; use a separate similarity/location check to flag probable duplicate incidents for human review.

**Trust and prioritization:** Sign each report envelope at capture, preserve its original timestamp and device ID, and verify the signature at ingestion. Rank by explainable factors such as severity, time waiting, clustered reports, and access risk; leave dispatch decisions with a coordinator.

The current site implements the field queue, local persistence, browser signature demonstration, and outage simulation. The radio, SMS/USSD, MQTT, and server pieces are shown as the proposed integration architecture, not working connectors.
