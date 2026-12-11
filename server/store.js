'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const shared = require('../shared');

const DUPLICATE_RADIUS_M = 300;
const DUPLICATE_WINDOW_MS = 45 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }
}

const LANDMARKS = {
  'Northbank Clinic': { lat: 19.0761, lng: 72.8774 },
  'East Canal Shelter': { lat: 19.0793, lng: 72.8841 },
  'Old Market Bridge': { lat: 19.0718, lng: 72.8791 },
  'Riverbend School': { lat: 19.0748, lng: 72.8825 },
  'South Ridge Ward': { lat: 19.0687, lng: 72.8867 }
};

// Demo scenario. Times are relative to server start so the board always looks "live".
const SEED = [
  { ref: 'RF-2837', category: 'infrastructure', summary: 'Bridge access blocked by debris', location: 'Old Market Bridge', severity: 'urgent', peopleAffected: 40, minutesAgo: 71, reporter: 'Northbank crew', status: 'assigned', assignee: 'Northbank crew', updatedMinutesAgo: 48 },
  { ref: 'RF-2835', category: 'medical', summary: 'First-aid supplies needed at the ward', location: 'South Ridge Ward', severity: 'routine', peopleAffected: 3, minutesAgo: 55, reporter: 'Rapid medical unit', status: 'resolved', assignee: 'Rapid medical unit', updatedMinutesAgo: 20 },
  { ref: 'RF-2836', category: 'shelter', summary: 'Infant formula and dry blankets required', location: 'East Canal Shelter', severity: 'urgent', peopleAffected: 12, minutesAgo: 38, reporter: 'East shelter team', status: 'open' },
  { ref: 'RF-2838', category: 'shelter', summary: 'Roof leak in the south classroom block', location: 'Riverbend School', severity: 'urgent', peopleAffected: 35, minutesAgo: 23, reporter: 'School response team', status: 'open' },
  { ref: 'RF-2839', category: 'rescue', summary: 'Two residents waiting on a second floor', location: 'Old Market Bridge', severity: 'critical', peopleAffected: 2, minutesAgo: 16, reporter: 'Field volunteer 04', status: 'open' },
  { ref: 'RF-2834', category: 'water', summary: 'Unusual taste reported at the shelter tap', location: 'East Canal Shelter', severity: 'urgent', peopleAffected: 20, minutesAgo: 14, reporter: 'East shelter team', status: 'open' },
  { ref: 'RF-2840', category: 'water', summary: 'Drinking water point showing contamination', location: 'East Canal Shelter', severity: 'critical', peopleAffected: 60, minutesAgo: 11, reporter: 'East shelter team', status: 'open' },
  { ref: 'RF-2841', category: 'medical', summary: 'Insulin needed for a resident at the clinic', location: 'Northbank Clinic', severity: 'critical', peopleAffected: 1, minutesAgo: 8, reporter: 'Northbank crew', status: 'acknowledged', assignee: 'Rapid medical unit', updatedMinutesAgo: 5 }
];

function emptyState() {
  return { reports: {}, devices: {}, counters: { arrivals: 0, duplicates: 0, outOfOrder: 0, rejected: 0 } };
}

function isFiniteNumber(n) { return typeof n === 'number' && Number.isFinite(n); }
function str(value, max, { required = false, field } = {}) {
  if (value == null || value === '') {
    if (required) throw new HttpError(400, 'invalid_report', field + ' is required');
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, 'invalid_report', field + ' must be a string');
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, 'invalid_report', field + ' is required');
  if (trimmed.length > max) throw new HttpError(400, 'invalid_report', field + ' is longer than ' + max + ' characters');
  return trimmed;
}

/** Validate and normalise an incoming field report. Throws HttpError(400) on bad input. */
function validateReport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'invalid_report', 'Body must be a JSON object');
  const id = str(input.id, 64, { required: true, field: 'id' });
  if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new HttpError(400, 'invalid_report', 'id must be 8–64 letters, digits or dashes');
  const deviceId = str(input.deviceId, 32, { required: true, field: 'deviceId' });
  if (!Number.isInteger(input.deviceSeq) || input.deviceSeq < 1) throw new HttpError(400, 'invalid_report', 'deviceSeq must be a positive integer');
  if (!shared.CATEGORIES.includes(input.category)) throw new HttpError(400, 'invalid_report', 'Unknown category');
  if (!shared.SEVERITIES.includes(input.severity)) throw new HttpError(400, 'invalid_report', 'Unknown severity');
  const summary = str(input.summary, 280, { required: true, field: 'summary' });
  if (!Number.isInteger(input.peopleAffected) || input.peopleAffected < 0 || input.peopleAffected > 100000) throw new HttpError(400, 'invalid_report', 'peopleAffected must be a whole number from 0 to 100000');
  if (!isFiniteNumber(input.lat) || input.lat < -90 || input.lat > 90) throw new HttpError(400, 'invalid_report', 'lat is out of range');
  if (!isFiniteNumber(input.lng) || input.lng < -180 || input.lng > 180) throw new HttpError(400, 'invalid_report', 'lng is out of range');
  if (!['gps', 'landmark'].includes(input.locationSource)) throw new HttpError(400, 'invalid_report', 'locationSource must be gps or landmark');
  if (!isFiniteNumber(input.createdAt) || input.createdAt <= 0) throw new HttpError(400, 'invalid_report', 'createdAt must be a millisecond timestamp');
  return {
    id,
    deviceId,
    deviceSeq: input.deviceSeq,
    category: input.category,
    severity: input.severity,
    summary,
    peopleAffected: input.peopleAffected,
    location: str(input.location, 80, { field: 'location' }),
    lat: input.lat,
    lng: input.lng,
    locationSource: input.locationSource,
    reporter: str(input.reporter, 40, { field: 'reporter' }) || 'Field volunteer',
    createdAt: input.createdAt,
    ref: str(input.ref, 24, { field: 'ref' }),
    signature: typeof input.signature === 'string' ? input.signature : null,
    publicKey: input.publicKey && typeof input.publicKey === 'object' ? input.publicKey : null
  };
}

async function verifySignature(report) {
  try {
    const key = await webcrypto.subtle.importKey('jwk', report.publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await webcrypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      Buffer.from(report.signature, 'base64'),
      Buffer.from(shared.canonicalPayload(report), 'utf8')
    );
  } catch (_) {
    return false;
  }
}

function sameKey(a, b) { return !!a && !!b && a.kty === b.kty && a.crv === b.crv && a.x === b.x && a.y === b.y; }

class ReportStore {
  /**
   * @param {object} opts
   * @param {string|null} opts.file  JSON file to persist to (null = memory only)
   * @param {() => number} opts.now  clock, injectable for tests
   * @param {boolean} opts.seed      load the demo scenario when starting empty
   */
  constructor({ file = null, now = Date.now, seed = true } = {}) {
    this.file = file;
    this.now = now;
    this.state = emptyState();
    if (file && fs.existsSync(file)) {
      this.state = Object.assign(emptyState(), JSON.parse(fs.readFileSync(file, 'utf8')));
    } else if (seed) {
      this.seedDemo();
    }
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state));
    fs.renameSync(tmp, this.file); // atomic replace: a crash never leaves half a file
  }

  reset({ seed = true } = {}) {
    this.state = emptyState();
    if (seed) this.seedDemo();
    this.save();
  }

  seedDemo() {
    const now = this.now();
    SEED.forEach((item) => {
      const pos = LANDMARKS[item.location];
      const createdAt = now - item.minutesAgo * 60000;
      const receivedAt = createdAt + 30000;
      const updatedAt = item.updatedMinutesAgo != null ? now - item.updatedMinutesAgo * 60000 : receivedAt;
      const report = {
        id: 'seed-' + item.ref, ref: item.ref, deviceId: null, deviceSeq: null,
        category: item.category, severity: item.severity, summary: item.summary, peopleAffected: item.peopleAffected,
        location: item.location, lat: pos.lat, lng: pos.lng, locationSource: 'landmark', reporter: item.reporter,
        createdAt, clientCreatedAt: createdAt, receivedAt, lastReceivedAt: receivedAt, receiveCount: 1,
        arrivalIndex: ++this.state.counters.arrivals, outOfOrder: false, signatureStatus: 'seed',
        status: item.status, assignee: item.assignee || null, updatedAt, version: 1,
        history: [{ at: receivedAt, type: 'received' }]
      };
      if (item.assignee) report.history.push({ at: updatedAt, type: 'update', by: 'A. Nair', changes: { assignee: [null, item.assignee], status: ['open', item.status] } });
      report.possibleDuplicateOf = this.findPossibleDuplicate(report);
      this.state.reports[report.id] = report;
    });
    this.save();
  }

  findPossibleDuplicate(report) {
    let best = null;
    Object.values(this.state.reports).forEach((other) => {
      if (other.id === report.id || other.status === 'resolved' || other.category !== report.category) return;
      const meters = shared.haversineMeters(report.lat, report.lng, other.lat, other.lng);
      const gap = Math.abs(other.createdAt - report.createdAt);
      if (meters > DUPLICATE_RADIUS_M || gap > DUPLICATE_WINDOW_MS) return;
      if (!best || gap < best.gap) best = { id: other.id, ref: other.ref, meters: Math.round(meters), minutes: Math.round(gap / 60000), gap };
    });
    if (!best) return null;
    delete best.gap;
    return best;
  }

  /**
   * Accept a field report. Safe to call any number of times with the same
   * payload (retries, lost acknowledgements, store-and-forward relays):
   *   - first arrival      → { result: 'created' }
   *   - identical resend   → { result: 'duplicate' } and nothing changes but counters
   *   - same id, new body  → 409, because a captured report is immutable
   */
  async ingest(input) {
    let report;
    try {
      report = validateReport(input);
    } catch (err) {
      this.state.counters.rejected += 1;
      throw err;
    }

    const device = this.state.devices[report.deviceId];
    let signatureStatus = 'unsigned';
    if (report.signature && report.publicKey) {
      // Trust on first use: the first key a device presents is pinned to that device id.
      if (device && device.publicKey && !sameKey(device.publicKey, report.publicKey)) {
        this.state.counters.rejected += 1;
        throw new HttpError(401, 'device_key_mismatch', 'Report is signed with a different key than this device registered');
      }
      if (!(await verifySignature(report))) {
        this.state.counters.rejected += 1;
        throw new HttpError(401, 'bad_signature', 'Signature does not match the report contents');
      }
      signatureStatus = 'verified';
    } else if (device && device.publicKey) {
      this.state.counters.rejected += 1;
      throw new HttpError(401, 'signature_required', 'This device registered a signing key, so unsigned reports are refused');
    }

    // Everything below is synchronous, so two concurrent deliveries of the same
    // report cannot both pass the "already stored?" check.
    const now = this.now();
    const existing = this.state.reports[report.id];
    if (existing) {
      const storedCanonical = shared.canonicalPayload(Object.assign({}, existing, { createdAt: existing.clientCreatedAt }));
      if (storedCanonical !== shared.canonicalPayload(report)) {
        this.state.counters.rejected += 1;
        throw new HttpError(409, 'id_conflict', 'A different report already uses this id');
      }
      existing.receiveCount += 1;
      existing.lastReceivedAt = now;
      this.state.counters.duplicates += 1;
      this.save();
      return { result: 'duplicate', report: this.present(existing, now) };
    }

    const dev = this.state.devices[report.deviceId] || (this.state.devices[report.deviceId] = { deviceId: report.deviceId, publicKey: null, seqs: [], maxSeq: 0, firstSeenAt: now });
    // Re-check the pinned key: another delivery may have registered this device while we awaited verification.
    if (dev.publicKey && (signatureStatus !== 'verified' || !sameKey(dev.publicKey, report.publicKey))) {
      this.state.counters.rejected += 1;
      throw new HttpError(401, 'device_key_mismatch', 'Report is signed with a different key than this device registered');
    }
    if (!dev.publicKey && signatureStatus === 'verified') dev.publicKey = report.publicKey;
    const outOfOrder = report.deviceSeq < dev.maxSeq;
    if (outOfOrder) this.state.counters.outOfOrder += 1;
    dev.maxSeq = Math.max(dev.maxSeq, report.deviceSeq);
    if (!dev.seqs.includes(report.deviceSeq)) dev.seqs.push(report.deviceSeq);
    dev.lastSeenAt = now;

    // Device clocks can be wrong after a power cut. Never let a report claim to
    // be from the future: that would give it a negative age.
    const clockSkew = report.createdAt > now + MAX_FUTURE_SKEW_MS;
    const stored = Object.assign({}, report, {
      ref: report.ref || 'RF-' + report.id.slice(0, 6).toUpperCase(),
      clientCreatedAt: report.createdAt,
      createdAt: Math.min(report.createdAt, now),
      clockSkew,
      receivedAt: now,
      lastReceivedAt: now,
      receiveCount: 1,
      arrivalIndex: ++this.state.counters.arrivals,
      outOfOrder,
      signatureStatus,
      status: 'open',
      assignee: null,
      updatedAt: now,
      version: 1,
      history: [{ at: now, type: 'received' }]
    });
    delete stored.publicKey;
    stored.possibleDuplicateOf = this.findPossibleDuplicate(stored);
    this.state.reports[stored.id] = stored;
    this.save();
    return { result: 'created', report: this.present(stored, now) };
  }

  /**
   * Coordinator update with optimistic concurrency. The caller sends the
   * version it last saw; if someone else changed the report since, we refuse
   * with 409 instead of silently overwriting their change.
   */
  update(id, input) {
    const report = this.state.reports[id];
    if (!report) throw new HttpError(404, 'not_found', 'No report with that id');
    if (!input || typeof input !== 'object') throw new HttpError(400, 'invalid_update', 'Body must be a JSON object');
    if (!Number.isInteger(input.baseVersion)) throw new HttpError(400, 'invalid_update', 'baseVersion is required');
    if (input.baseVersion !== report.version) {
      throw new HttpError(409, 'version_conflict', 'This report was changed by someone else', { report: this.present(report, this.now()) });
    }
    const changes = {};
    if (input.status !== undefined) {
      if (!shared.STATUSES.includes(input.status)) throw new HttpError(400, 'invalid_update', 'Unknown status');
      if (input.status !== report.status) changes.status = [report.status, input.status];
    }
    if (input.assignee !== undefined) {
      const assignee = input.assignee === null ? null : str(input.assignee, 60, { field: 'assignee' }) || null;
      if (assignee !== report.assignee) changes.assignee = [report.assignee, assignee];
    }
    const note = str(input.note, 280, { field: 'note' });
    // Assigning an open report moves it to "In progress" unless a status was given.
    if (changes.assignee && changes.assignee[1] && !changes.status && report.status === 'open') changes.status = [report.status, 'assigned'];
    if (!Object.keys(changes).length && !note) return { result: 'unchanged', report: this.present(report, this.now()) };

    const now = this.now();
    if (changes.status) report.status = changes.status[1];
    if (changes.assignee) report.assignee = changes.assignee[1];
    report.version += 1;
    report.updatedAt = now;
    report.history.push({ at: now, type: 'update', by: str(input.by, 40, { field: 'by' }) || 'Coordinator', changes, note: note || undefined });
    this.save();
    return { result: 'updated', report: this.present(report, now) };
  }

  present(report, now, staleMinutes) {
    const out = Object.assign({}, report);
    delete out.signature;
    out.priority = shared.priority(report, now);
    out.attention = shared.attentionReasons(report, now, staleMinutes);
    return out;
  }

  list({ staleMinutes = shared.STALE_MINUTES_DEFAULT } = {}) {
    const now = this.now();
    const reports = Object.values(this.state.reports)
      .map((r) => this.present(r, now, staleMinutes))
      .sort((a, b) => (b.priority.score - a.priority.score) || (a.createdAt - b.createdAt));

    const triage = reports
      .map((r) => r.history.find((h) => h.type === 'update'))
      .map((h, i) => (h ? (h.at - reports[i].receivedAt) / 60000 : null))
      .filter((m) => m != null && m >= 0)
      .sort((a, b) => a - b);
    const median = triage.length ? triage[Math.floor(triage.length / 2)] : null;

    const devices = Object.values(this.state.devices).map((d) => {
      const missing = [];
      for (let s = 1; s < d.maxSeq; s += 1) if (!d.seqs.includes(s)) missing.push(s);
      return { deviceId: d.deviceId, received: d.seqs.length, maxSeq: d.maxSeq, missingSeqs: missing.slice(0, 20), missingCount: missing.length, lastSeenAt: d.lastSeenAt, keyPinned: !!d.publicKey };
    });

    return {
      now,
      staleMinutes,
      reports,
      attention: reports.filter((r) => r.attention.length).map((r) => r.id),
      devices,
      stats: {
        reports: reports.length,
        open: reports.filter((r) => r.status !== 'resolved').length,
        arrivals: this.state.counters.arrivals,
        duplicatesSuppressed: this.state.counters.duplicates,
        outOfOrder: this.state.counters.outOfOrder,
        rejected: this.state.counters.rejected,
        possibleDuplicates: reports.filter((r) => r.possibleDuplicateOf && r.status !== 'resolved').length,
        medianTriageMinutes: median == null ? null : Math.round(median)
      }
    };
  }
}

module.exports = { ReportStore, HttpError, validateReport, LANDMARKS };
