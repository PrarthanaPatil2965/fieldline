'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { ReportStore } = require('../server/store');
const { createServer } = require('../server');
const shared = require('../shared');

const T0 = Date.UTC(2026, 11, 11, 9, 0, 0);
function clock(start = T0) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

let counter = 0;
function report(overrides = {}) {
  counter += 1;
  return Object.assign({
    id: 'test-' + String(counter).padStart(6, '0') + '-aaaa',
    deviceId: 'DEV-1',
    deviceSeq: counter,
    category: 'rescue',
    severity: 'urgent',
    summary: 'Family on a roof',
    peopleAffected: 4,
    location: 'Old Market Bridge',
    lat: 19.0718,
    lng: 72.8791,
    locationSource: 'landmark',
    reporter: 'Tester',
    createdAt: T0 - 60000
  }, overrides);
}

async function signed(r, keys) {
  const sig = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, Buffer.from(shared.canonicalPayload(r)));
  return Object.assign({}, r, { signature: Buffer.from(sig).toString('base64'), publicKey: await webcrypto.subtle.exportKey('jwk', keys.publicKey) });
}
const newKeys = () => webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

test('the same report delivered several times is stored once', async () => {
  const store = new ReportStore({ seed: false, now: clock() });
  const r = report();
  assert.equal((await store.ingest(r)).result, 'created');
  assert.equal((await store.ingest(r)).result, 'duplicate');
  const third = await store.ingest(r);
  assert.equal(third.result, 'duplicate');
  assert.equal(third.report.receiveCount, 3);
  const list = store.list();
  assert.equal(list.reports.length, 1);
  assert.equal(list.stats.duplicatesSuppressed, 2);
});

test('concurrent duplicate deliveries still produce one report', async () => {
  const store = new ReportStore({ seed: false, now: clock() });
  const keys = await newKeys();
  const r = await signed(report({ deviceId: 'DEV-C' }), keys);
  const results = await Promise.all([store.ingest(r), store.ingest(r), store.ingest(r)]);
  assert.deepEqual(results.map((x) => x.result).sort(), ['created', 'duplicate', 'duplicate']);
  assert.equal(store.list().reports.length, 1);
});

test('reusing an id for different content is rejected', async () => {
  const store = new ReportStore({ seed: false, now: clock() });
  const r = report();
  await store.ingest(r);
  await assert.rejects(store.ingest(Object.assign({}, r, { summary: 'changed' })), { status: 409, code: 'id_conflict' });
});

test('late arrivals are flagged, ranked by capture time, and gaps are reported', async () => {
  const now = clock();
  const store = new ReportStore({ seed: false, now });
  const first = report({ deviceId: 'DEV-2', deviceSeq: 1, createdAt: T0 - 50 * 60000 });
  const second = report({ deviceId: 'DEV-2', deviceSeq: 2, createdAt: T0 - 40 * 60000 });
  const third = report({ deviceId: 'DEV-2', deviceSeq: 3, createdAt: T0 - 30 * 60000 });

  await store.ingest(third); // arrives first
  let devices = store.list().devices;
  assert.deepEqual(devices[0].missingSeqs, [1, 2], 'server knows reports 1 and 2 are still out there');

  now.advance(1000);
  const late = await store.ingest(first);
  assert.equal(late.report.outOfOrder, true);
  assert.equal(late.report.createdAt, first.createdAt, 'capture time is kept, not arrival time');
  await store.ingest(second);

  const list = store.list();
  assert.equal(list.stats.outOfOrder, 2);
  assert.deepEqual(list.devices[0].missingSeqs, []);
  // Same severity/people, so the oldest capture must rank highest despite arriving last.
  assert.equal(list.reports[0].id, first.id);
});

test('a device clock in the future cannot make a report look fresh', async () => {
  const store = new ReportStore({ seed: false, now: clock() });
  const out = await store.ingest(report({ createdAt: T0 + 3 * 3600000 }));
  assert.equal(out.report.createdAt, T0);
  assert.equal(out.report.clockSkew, true);
});

test('invalid reports are rejected with 400', async () => {
  const store = new ReportStore({ seed: false, now: clock() });
  await assert.rejects(store.ingest(report({ severity: 'meh' })), { status: 400 });
  await assert.rejects(store.ingest(report({ peopleAffected: -1 })), { status: 400 });
  await assert.rejects(store.ingest(report({ summary: '   ' })), { status: 400 });
  await assert.rejects(store.ingest(report({ id: 'x' })), { status: 400 });
});

test('signatures are verified and the first key is pinned to the device', async () => {
  const store = new ReportStore({ seed: false, now: clock() });
  const keys = await newKeys();
  const ok = await store.ingest(await signed(report({ deviceId: 'DEV-S' }), keys));
  assert.equal(ok.report.signatureStatus, 'verified');

  const tampered = await signed(report({ deviceId: 'DEV-S' }), keys);
  tampered.summary = 'tampered';
  await assert.rejects(store.ingest(tampered), { status: 401, code: 'bad_signature' });

  const otherKeys = await newKeys();
  await assert.rejects(store.ingest(await signed(report({ deviceId: 'DEV-S' }), otherKeys)), { status: 401, code: 'device_key_mismatch' });
  await assert.rejects(store.ingest(report({ deviceId: 'DEV-S' })), { status: 401, code: 'signature_required' });
});

test('coordinator updates use optimistic concurrency', async () => {
  const now = clock();
  const store = new ReportStore({ seed: false, now });
  const { report: r } = await store.ingest(report());
  now.advance(60000);
  const a = store.update(r.id, { assignee: 'Boat rescue unit', baseVersion: 1, by: 'Coordinator A' });
  assert.equal(a.report.status, 'assigned', 'assigning an open report moves it to in progress');
  assert.equal(a.report.version, 2);
  assert.throws(() => store.update(r.id, { status: 'resolved', baseVersion: 1, by: 'Coordinator B' }), { status: 409, code: 'version_conflict' });
  assert.equal(store.list().reports[0].status, 'assigned');
});

test('priority combines urgency, people affected and age', () => {
  const p = (o) => shared.priority(Object.assign({ severity: 'urgent', peopleAffected: 1, createdAt: T0 }, o), T0).score;
  assert.ok(p({ severity: 'critical' }) > p({ severity: 'urgent' }));
  assert.ok(p({ peopleAffected: 50 }) > p({ peopleAffected: 1 }));
  assert.ok(p({ createdAt: T0 - 90 * 60000 }) > p({}));
  assert.equal(shared.priority({ severity: 'critical', peopleAffected: 100, createdAt: T0 - 3 * 3600000 }, T0).score, 100);
});

test('needs-attention list holds unassigned and stale open reports', async () => {
  const now = clock();
  const store = new ReportStore({ seed: false, now });
  const unassigned = (await store.ingest(report())).report;
  const handled = (await store.ingest(report())).report;
  store.update(handled.id, { assignee: 'Northbank crew', baseVersion: 1 });
  let list = store.list({ staleMinutes: 30 });
  assert.deepEqual(list.attention, [unassigned.id]);

  now.advance(31 * 60000);
  list = store.list({ staleMinutes: 30 });
  assert.equal(list.attention.length, 2);
  assert.deepEqual(list.reports.find((r) => r.id === handled.id).attention, ['stale']);

  store.update(handled.id, { note: 'Crew on site, pumping water', baseVersion: 2 });
  assert.deepEqual(store.list({ staleMinutes: 30 }).attention, [unassigned.id], 'a progress note clears the stale flag');
});

test('nearby similar reports are flagged as possible duplicates', async () => {
  const store = new ReportStore({ seed: false, now: clock() });
  const a = (await store.ingest(report({ category: 'water' }))).report;
  const b = (await store.ingest(report({ category: 'water', lat: 19.0719, createdAt: T0 - 5 * 60000 }))).report;
  const far = (await store.ingest(report({ category: 'water', lat: 19.09 }))).report;
  assert.equal(b.possibleDuplicateOf.id, a.id);
  assert.equal(far.possibleDuplicateOf, null);
});

test('HTTP API end to end', async () => {
  const server = createServer({ store: new ReportStore({ seed: false }) });
  await new Promise((resolve) => server.listen(0, resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const body = JSON.stringify(report({ createdAt: Date.now() - 60000 }));
    const post = () => fetch(base + '/api/reports', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal((await post()).status, 201);
    const again = await post();
    assert.equal(again.status, 200);
    assert.equal((await again.json()).result, 'duplicate');

    const list = await (await fetch(base + '/api/reports')).json();
    assert.equal(list.reports.length, 1);
    const id = list.reports[0].id;

    const patch = (b) => fetch(base + '/api/reports/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    assert.equal((await patch({ status: 'acknowledged', baseVersion: 1 })).status, 200);
    const conflict = await patch({ status: 'resolved', baseVersion: 1 });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).report.status, 'acknowledged');

    assert.equal((await fetch(base + '/api/reports', { method: 'POST', body: '{nope' })).status, 400);
    assert.equal((await fetch(base + '/server/store.js')).status, 404, 'server source is not served');
    assert.equal((await fetch(base + '/../package.json')).status, 404);
    assert.equal((await fetch(base + '/')).status, 200);
  } finally {
    server.close();
  }
});
