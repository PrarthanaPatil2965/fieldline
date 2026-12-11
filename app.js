(function () {
  'use strict';

  const S = window.FieldlineShared;
  const API = './api';

  const categoryNames = { medical: 'Medical support', water: 'Safe water', rescue: 'Rescue / evacuation', shelter: 'Shelter / supplies', infrastructure: 'Road / infrastructure', other: 'Other urgent need' };
  const severityNames = { critical: 'Critical', urgent: 'Urgent', routine: 'Routine' };
  const statusNames = { open: 'Needs review', acknowledged: 'Acknowledged', assigned: 'In progress', resolved: 'Resolved' };
  const locationMap = {
    'Northbank Clinic': { lat: 19.0761, lng: 72.8774 },
    'East Canal Shelter': { lat: 19.0793, lng: 72.8841 },
    'Old Market Bridge': { lat: 19.0718, lng: 72.8791 },
    'Riverbend School': { lat: 19.0748, lng: 72.8825 },
    'South Ridge Ward': { lat: 19.0687, lng: 72.8867 }
  };
  // Linear projection of the illustrative Riverbend map (percent of the canvas).
  const MAP = { minLng: 72.87301, lngScale: 5699, maxLat: 19.08843, latScale: 3649 };
  const SIM_PRESETS = {
    good: { online: true, latency: 150, jitter: 100, loss: 0 },
    weak: { online: true, latency: 600, jitter: 1500, loss: 15 },
    storm: { online: true, latency: 1500, jitter: 3000, loss: 40 },
    down: { online: false }
  };
  const SYNC_CONCURRENCY = 3; // parallel sends + jitter = genuinely out-of-order arrivals
  const MAX_ATTEMPTS = 6;

  // ---------- state ----------
  let desk = null; // last GET /api/reports response from the response desk
  let deskReachable = null;
  let outbox = []; // reports captured on this device, with their delivery state
  let device = { id: null, seq: 0, keys: null };
  let gpsFix = null;
  let activeFilter = 'actionable';
  let categoryFilter = 'all';
  let searchTerm = '';
  let mapSelected = '';
  let staleMinutes = Number(readStorage('fieldline-stale')) || S.STALE_MINUTES_DEFAULT;
  let sim = Object.assign({ online: true, latency: 300, jitter: 200, loss: 0 }, parseJson(readStorage('fieldline-sim')));
  const simStats = { attempts: 0, delivered: 0, lostReq: 0, lostAck: 0 };
  let trace = [];
  let syncing = false;
  let syncAgain = false;
  let db = null;
  let storagePersistent = false;
  const memory = { outbox: new Map(), meta: new Map() };

  // ---------- small helpers ----------
  function readStorage(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
  function saveStorage(key, value) { try { localStorage.setItem(key, value); } catch (_) {} }
  function parseJson(text) { try { return text ? JSON.parse(text) : null; } catch (_) { return null; } }
  function $(id) { return document.getElementById(id); }
  function svg(name) { return '<svg aria-hidden="true"><use href="#i-' + name + '"></use></svg>'; }
  function escapeHTML(value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function sleep(ms) { return new Promise(function (resolve) { window.setTimeout(resolve, ms); }); }
  function uniqueId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    (window.crypto || { getRandomValues: function (b) { for (let i = 0; i < b.length; i += 1) b[i] = Math.floor(Math.random() * 256); return b; } }).getRandomValues(bytes);
    return 'fl-' + Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }
  function categoryLabel(key) { return categoryNames[key] || categoryNames.other; }
  function severityLabel(key) { return severityNames[key] || 'Routine'; }
  function relativeTime(ts) {
    const mins = Math.max(0, Math.floor((Date.now() - Number(ts || Date.now())) / 60000));
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + 'm ago';
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.floor(hours / 24) + 'd ago';
  }
  function clockTime(ts) { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  function reportTitle(report) { return String(report.summary || categoryLabel(report.category)).replace(/[.!?].*$/, '').slice(0, 42); }
  function bytesToBase64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]); return btoa(s); }
  function linkUp() { return sim.online; }
  function deskReports() { return desk ? desk.reports : []; }
  function findDeskReport(id) { return deskReports().find(function (r) { return r.id === id; }); }

  // ---------- device storage (IndexedDB with in-memory fallback) ----------
  function openDatabase() {
    return new Promise(function (resolve) {
      if (!window.indexedDB) { resolve(null); return; }
      const req = indexedDB.open('fieldline-device-v2', 1);
      req.onupgradeneeded = function () {
        const d = req.result;
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { resolve(null); };
    });
  }
  function idb(store, mode, fn) {
    return new Promise(function (resolve) {
      let transaction;
      let result;
      let settled = false;
      function finish(value) {
        if (settled) return;
        settled = true;
        resolve(value);
      }
      try {
        transaction = db.transaction(store, mode);
        const req = fn(transaction.objectStore(store));
        req.onsuccess = function () { result = req.result; };
        req.onerror = function () { finish(undefined); };
        transaction.oncomplete = function () { finish(result); };
        transaction.onerror = transaction.onabort = function () { finish(undefined); };
      } catch (_) { finish(undefined); }
    });
  }
  function storeGetAll(store) { return db ? idb(store, 'readonly', function (s) { return s.getAll(); }).then(function (r) { return r || []; }) : Promise.resolve(Array.from(memory[store].values())); }
  function storeGet(store, key) { return db ? idb(store, 'readonly', function (s) { return s.get(key); }) : Promise.resolve(memory[store].get(key)); }
  function storePut(store, value) {
    const isKey = function (v) { return typeof CryptoKey !== 'undefined' && v instanceof CryptoKey; };
    const copy = JSON.parse(JSON.stringify(value, function (k, v) { return isKey(v) ? undefined : v; }));
    if (store === 'meta' && value.privateKey) copy.privateKey = value.privateKey; // CryptoKey survives structured clone
    if (!db) { memory[store].set(value.key || value.id, copy); storagePersistent = false; return Promise.resolve(false); }
    return idb(store, 'readwrite', function (s) { return s.put(copy); }).then(function (key) {
      if (key !== undefined) return true;
      memory[store].set(value.key || value.id, copy);
      storagePersistent = false;
      return false;
    });
  }
  function storeClear(store) { if (!db) { memory[store].clear(); return Promise.resolve(); } return idb(store, 'readwrite', function (s) { return s.clear(); }); }

  // ---------- device identity + signing ----------
  async function loadDevice() {
    let meta = await storeGet('meta', 'device');
    if (!meta) {
      const rnd = new Uint8Array(2); (window.crypto || { getRandomValues: function (b) { b[0] = Date.now() & 255; b[1] = Math.random() * 255; return b; } }).getRandomValues(rnd);
      meta = { key: 'device', id: 'RVB-' + Array.from(rnd, function (b) { return b.toString(16).padStart(2, '0'); }).join('').toUpperCase(), seq: 0 };
      await storePut('meta', meta);
    }
    device.id = meta.id;
    device.seq = meta.seq;
    let keys = await storeGet('meta', 'keys');
    if (!keys && window.crypto && crypto.subtle) {
      try {
        // Private key is non-extractable: it can sign on this device but never leave it.
        const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
        keys = { key: 'keys', privateKey: pair.privateKey, publicJwk: await crypto.subtle.exportKey('jwk', pair.publicKey) };
        await storePut('meta', keys);
      } catch (_) { keys = null; }
    }
    device.keys = keys || null;
  }
  async function nextSeq() {
    device.seq += 1;
    await storePut('meta', { key: 'device', id: device.id, seq: device.seq });
    return device.seq;
  }
  async function signReport(report) {
    if (!device.keys || !crypto.subtle) return report;
    try {
      const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, device.keys.privateKey, new TextEncoder().encode(S.canonicalPayload(report)));
      report.signature = bytesToBase64(new Uint8Array(sig));
      report.publicKey = device.keys.publicJwk;
    } catch (_) { /* send unsigned; the server records it as unsigned */ }
    return report;
  }

  // ---------- simulated field link ----------
  function NetError(kind, message) { this.kind = kind; this.message = message; }
  function leg() { return Number(sim.latency) + Math.random() * Number(sim.jitter); }
  function lossRoll() { return Math.random() * 100 < Number(sim.loss); }

  /**
   * Send one report over the simulated link. Two independent loss points:
   * the request can vanish (server never sees it), or the acknowledgement can
   * vanish (server stored it, device does not know, so it will resend).
   */
  async function simSend(payload) {
    simStats.attempts += 1;
    if (!linkUp()) throw new NetError('offline', 'No link');
    await sleep(leg());
    if (!linkUp()) throw new NetError('offline', 'Link dropped while sending');
    if (lossRoll()) { simStats.lostReq += 1; throw new NetError('lost_request', 'Request lost in transit'); }
    let res;
    let body = {};
    try {
      res = await fetch(API + '/reports', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), cache: 'no-store' });
      body = await res.json().catch(function () { return {}; });
    } catch (_) {
      throw new NetError('unreachable', 'Response desk unreachable');
    }
    await sleep(leg());
    if (lossRoll()) { simStats.lostAck += 1; throw new NetError('lost_ack', 'Acknowledgement lost (server may have it)'); }
    return { status: res.status, body: body };
  }

  function addTrace(entry) {
    trace.unshift(Object.assign({ at: Date.now() }, entry));
    trace = trace.slice(0, 30);
  }

  // ---------- outbox sync engine ----------
  async function deliver(item) {
    const started = Date.now();
    item.state = 'sending';
    item.attempts += 1;
    renderOutbox();
    try {
      const out = await simSend(item.payload);
      if (out.status === 200 || out.status === 201) {
        item.state = 'sent';
        item.sentAt = Date.now();
        item.result = out.body.result;
        item.lastError = null;
        simStats.delivered += 1;
        const late = out.body.report && out.body.report.outOfOrder;
        addTrace({ title: item.payload.ref + ' · ' + reportTitle(item.payload), detail: (out.body.result === 'duplicate' ? 'Server already had it — duplicate discarded' : 'Stored by response desk') + ' · attempt ' + item.attempts + ' · ' + (Date.now() - started) + ' ms' + (late ? ' · arrived out of order' : ''), state: 'delivered' });
      } else if ([400, 401, 409, 413].indexOf(out.status) >= 0) {
        // The server understood and refused it. Retrying the same bytes will not help.
        item.state = 'failed';
        item.lastError = (out.body && out.body.message) || 'Rejected by server (' + out.status + ')';
        addTrace({ title: item.payload.ref + ' · rejected', detail: item.lastError, state: 'failed' });
      } else {
        throw new NetError('server', 'Server error ' + out.status);
      }
    } catch (err) {
      const message = err instanceof NetError ? err.message : String((err && err.message) || err);
      item.lastError = message;
      if (item.attempts >= MAX_ATTEMPTS) {
        item.state = 'failed';
        addTrace({ title: item.payload.ref + ' · gave up after ' + item.attempts + ' attempts', detail: message, state: 'failed' });
      } else {
        item.state = 'pending';
        const backoff = Math.min(30000, 1000 * Math.pow(2, item.attempts - 1));
        item.nextAttemptAt = Date.now() + backoff * (0.5 + Math.random());
        addTrace({ title: item.payload.ref + ' · attempt ' + item.attempts + ' failed', detail: message + ' · retry in ' + Math.ceil((item.nextAttemptAt - Date.now()) / 1000) + 's', state: 'waiting' });
      }
    }
    await storePut('outbox', item);
    renderOutbox();
  }

  /** Single-flight: concurrent callers set a flag instead of starting a second pass. */
  async function syncOutbox(force) {
    if (syncing) { syncAgain = true; return; }
    syncing = true;
    try {
      let forceDue = Boolean(force);
      do {
        syncAgain = false;
        if (!linkUp()) break;
        const now = Date.now();
        const due = outbox.filter(function (i) { return i.state === 'pending' && (forceDue || i.nextAttemptAt <= now); })
          .sort(function (a, b) { return a.payload.deviceSeq - b.payload.deviceSeq; });
        forceDue = false;
        if (!due.length) break;
        let cursor = 0;
        const worker = async function () { while (cursor < due.length) { const item = due[cursor]; cursor += 1; await deliver(item); } };
        const workers = [];
        for (let i = 0; i < Math.min(SYNC_CONCURRENCY, due.length); i += 1) workers.push(worker());
        await Promise.all(workers);
        await refreshDesk();
      } while (syncAgain);
    } finally {
      syncing = false;
      renderAll();
    }
  }

  function retryFailed() {
    const failed = outbox.filter(function (i) { return i.state === 'failed'; });
    if (!failed.length) { showToast('No failed reports to retry.'); return; }
    failed.forEach(function (i) { i.state = 'pending'; i.attempts = 0; i.nextAttemptAt = 0; storePut('outbox', i); });
    renderOutbox();
    if (!linkUp()) { showToast(failed.length + ' report(s) moved back to pending. They will send when the link is up.'); return; }
    syncOutbox(true);
  }

  // ---------- coordinator sign-in (role check happens on the server) ----------
  let session = parseJson(sessionStorageGet('fieldline-session'));
  function sessionStorageGet(key) { try { return sessionStorage.getItem(key); } catch (_) { return null; } }
  function setSession(value) {
    session = value;
    try { if (value) sessionStorage.setItem('fieldline-session', JSON.stringify(value)); else sessionStorage.removeItem('fieldline-session'); } catch (_) {}
    renderAuth();
    document.dispatchEvent(new CustomEvent('fieldline:auth'));
  }
  function authHeaders(extra) { return Object.assign({ 'Content-Type': 'application/json' }, session ? { Authorization: 'Bearer ' + session.token } : {}, extra || {}); }
  function renderAuth() {
    $('authName').textContent = session ? session.user : 'Field reporter';
    $('authRole').textContent = session ? 'Coordinator · signed in' : 'Not signed in';
    $('authAvatar').textContent = session ? session.user.slice(0, 2).toUpperCase() : '?';
    $('authButton').textContent = session ? 'Sign out' : 'Sign in';
  }
  let pendingSignIn = null;
  function signIn(reason) {
    if (pendingSignIn) return pendingSignIn;
    pendingSignIn = new Promise(function (resolve) {
      $('modalContent').innerHTML = '<div class="modal-title">Coordinator sign-in</div><p class="modal-description">' + escapeHTML(reason || 'Coordinator actions are checked by the server.') + ' Demo account: <b>coordinator</b> / <b>riverbend-demo</b>.</p>' +
        '<form id="loginForm" class="modal-edit"><label>Username<input id="loginUser" autocomplete="username" value="coordinator" required></label><label>Password<input id="loginPass" type="password" autocomplete="current-password" required></label><p class="login-error" id="loginError" role="alert"></p><button type="submit" class="button button-primary">Sign in</button></form>';
      $('reportModal').hidden = false;
      $('loginPass').focus();
      const finish = function (ok) { pendingSignIn = null; resolve(ok); };
      const closeWatch = new MutationObserver(function () { if ($('reportModal').hidden) { closeWatch.disconnect(); if (pendingSignIn) finish(Boolean(session)); } });
      closeWatch.observe($('reportModal'), { attributes: true, attributeFilter: ['hidden'] });
      $('loginForm').addEventListener('submit', async function (e) {
        e.preventDefault();
        try {
          const res = await fetch(API + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: $('loginUser').value, password: $('loginPass').value }) });
          const body = await res.json().catch(function () { return {}; });
          if (!res.ok) { $('loginError').textContent = body.message || 'Sign-in failed.'; return; }
          setSession({ token: body.token, user: body.user });
          closeWatch.disconnect();
          $('reportModal').hidden = true;
          showToast('Signed in as ' + body.user + '.');
          finish(true);
        } catch (_) { $('loginError').textContent = 'Server unreachable.'; }
      });
    });
    return pendingSignIn;
  }
  /** fetch for coordinator actions: adds the token, and on 401 asks to sign in and retries once. */
  async function coordinatorFetch(url, options, reason) {
    const send = function () { return fetch(url, Object.assign({}, options, { headers: authHeaders(options && options.headers) })); };
    let res = await send();
    if (res.status === 401) {
      if (session) setSession(null);
      if (await signIn(reason)) res = await send();
    }
    return res;
  }
  window.FieldlineAuth = { fetch: coordinatorFetch, signedIn: function () { return Boolean(session); }, toast: showToast, signIn: signIn };

  // ---------- response desk (coordinator side, assumed on a stable HQ link) ----------
  async function refreshDesk() {
    try {
      const res = await fetch(API + '/reports?staleMinutes=' + staleMinutes, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      desk = await res.json();
      deskReachable = true;
      $('lastUpdated').textContent = clockTime(Date.now());
    } catch (_) {
      deskReachable = false;
    }
    renderAll();
  }

  async function saveCoordinatorUpdate(report, changes) {
    let res;
    let body = {};
    try {
      res = await coordinatorFetch(API + '/reports/' + encodeURIComponent(report.id), {
        method: 'PATCH',
        body: JSON.stringify(Object.assign({ baseVersion: report.version }, changes))
      }, 'Assigning teams and changing status is a coordinator action.');
      body = await res.json().catch(function () { return {}; });
    } catch (_) {
      showToast('Response desk unreachable. Update not saved.', 'error');
      return;
    }
    if (res.status === 409 && body.report) {
      await refreshDesk();
      openReport(report.id);
      showToast('Someone else updated ' + report.ref + ' first. Review their change and try again.', 'error');
      return;
    }
    if (!res.ok) { showToast(body.message || 'Update failed (' + res.status + ').', 'error'); return; }
    await refreshDesk();
    if (body.result === 'unchanged') { showToast('Nothing to change.'); return; }
    openReport(report.id);
    showToast(report.ref + ' updated.');
  }

  // ---------- rendering ----------
  function statusTag(status) { return '<span class="status-tag ' + escapeHTML(status) + '">' + escapeHTML(statusNames[status] || 'Needs review') + '</span>'; }
  function priorityTag(report) {
    const p = report.priority || { band: 'P3', score: 0 };
    return '<span class="priority-tag ' + escapeHTML(report.severity) + '" title="' + escapeHTML(p.factors ? p.factors.map(function (f) { return f.label + ' ' + f.points; }).join(' · ') : '') + '">' + p.band + ' · ' + p.score + '</span>';
  }
  function assigneeCell(report) { return report.assignee ? escapeHTML(report.assignee) : '<span class="muted-cell">Unassigned</span>'; }
  function deliveryTags(report) {
    let out = '';
    if (report.outOfOrder) out += '<span class="sync-tag queued" title="Captured before a report from the same device that arrived earlier">LATE</span> ';
    if (report.receiveCount > 1) out += '<span class="sync-tag synced" title="Identical copies the server discarded">×' + report.receiveCount + ' DELIVERED</span> ';
    if (report.clockSkew) out += '<span class="sync-tag queued">CLOCK SKEW</span> ';
    return out || '<span class="sync-tag synced">ONCE</span>';
  }
  function matchesFilters(report) {
    const term = searchTerm.trim().toLowerCase();
    if (categoryFilter !== 'all' && report.category !== categoryFilter) return false;
    if (term && [report.summary, report.location, report.ref, report.reporter, report.assignee, categoryLabel(report.category)].join(' ').toLowerCase().indexOf(term) === -1) return false;
    return true;
  }

  function renderQueue() {
    const list = $('queueList');
    const open = deskReports().filter(function (r) { return r.status !== 'resolved'; });
    $('actionCount').textContent = pad2(open.length);
    $('queueCount').textContent = pad2(open.length);
    if (!desk) { list.innerHTML = '<div class="empty-state">' + (deskReachable === false ? 'Response desk unreachable.' : 'Loading…') + '</div>'; return; }
    const rows = deskReports().filter(function (r) { return (activeFilter === 'all' || r.status !== 'resolved') && matchesFilters(r); }).slice(0, 8);
    if (!rows.length) { list.innerHTML = '<div class="empty-state">No matching reports. Try another filter.</div>'; return; }
    list.innerHTML = rows.map(function (report) {
      const p = report.priority;
      const symbol = report.severity === 'critical' ? '!' : report.severity === 'urgent' ? '↗' : '·';
      const flags = (report.possibleDuplicateOf ? '<span class="duplicate-flag">POSSIBLE DUPLICATE OF ' + escapeHTML(report.possibleDuplicateOf.ref) + '</span> ' : '') + (report.outOfOrder ? '<span class="duplicate-flag late-flag">ARRIVED LATE</span>' : '');
      return '<div class="queue-item" role="button" tabindex="0" aria-label="Open ' + escapeHTML(report.ref) + ': ' + escapeHTML(reportTitle(report)) + '" data-report-id="' + escapeHTML(report.id) + '"><span class="priority-symbol ' + escapeHTML(report.severity) + '">' + symbol + '</span><div class="queue-info"><strong>' + escapeHTML(reportTitle(report)) + '</strong><p>' + escapeHTML(report.summary) + '</p>' + flags + '<div class="queue-meta">' + svg('pin') + '<span class="queue-location">' + escapeHTML(report.location) + '</span><span>·</span><span>' + escapeHTML(report.peopleAffected) + ' affected</span><span>·</span><span>' + escapeHTML(relativeTime(report.createdAt)) + '</span></div></div><span class="queue-score"><span class="score-pill ' + (p.band === 'P2' ? 'score-urgent' : p.band === 'P3' ? 'score-routine' : '') + '">' + p.band + ' ' + p.score + '</span><span class="sync-small ' + (report.assignee ? 'synced' : '') + '">' + escapeHTML(report.assignee ? report.assignee.toUpperCase() : 'UNASSIGNED') + '</span></span></div>';
    }).join('');
  }

  function hash(text) { let h = 0; for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) >>> 0; return h; }
  function mapXY(report) {
    const h = hash(report.id);
    const x = (report.lng - MAP.minLng) * MAP.lngScale + (h % 7) - 3;
    const y = (MAP.maxLat - report.lat) * MAP.latScale + ((h >> 3) % 7) - 3;
    return { x: Math.max(3, Math.min(97, x)), y: Math.max(5, Math.min(92, y)) };
  }
  let floodState = null;
  const GAUGE_LABEL = { normal: 'Normal', watch: 'Watch', warning: 'Warning', danger: 'Danger' };
  function geoXY(lat, lng) { return { x: (lng - MAP.minLng) * MAP.lngScale, y: (MAP.maxLat - lat) * MAP.latScale }; }
  function renderPins() {
    const box = $('mapCanvas').getBoundingClientRect(), w = box.width || 900, h = box.height || 300;
    const placed = [];
    let html = '';
    if (floodState) {
      floodState.sensors.forEach(function (sn) {
        const p = geoXY(sn.lat, sn.lng), lvl = sn.current.level;
        placed.push({ x: p.x * w / 100, y: p.y * h / 100 });
        html += '<button type="button" class="map-gauge level-' + escapeHTML(lvl) + (sn.current.health !== 'ok' ? ' unhealthy' : '') + '" data-gauge="' + escapeHTML(sn.id) + '" style="left:' + p.x.toFixed(1) + '%;top:' + p.y.toFixed(1) + '%" aria-label="' + escapeHTML(sn.name + ' gauge: ' + GAUGE_LABEL[lvl]) + '" title="' + escapeHTML(sn.name + ' · ' + GAUGE_LABEL[lvl] + (sn.current.smoothed != null ? ' · ' + Number(sn.current.smoothed).toFixed(2) + ' m' : '') + (sn.current.health !== 'ok' ? ' · sensor ' + sn.current.health : '')) + '"></button>';
      });
    }
    html += deskReports().filter(function (r) { return r.status !== 'resolved'; }).map(function (report) {
      const pos = mapXY(report);
      // Spread pins that would sit on top of each other (or on a gauge) along a small spiral.
      const ox = pos.x * w / 100, oy = pos.y * h / 100;
      let px = ox, py = oy;
      for (let k = 0; k < 16 && placed.some(function (q) { return Math.hypot(q.x - px, q.y - py) < 24; }); k += 1) {
        const a = k * 2.4, r = 16 + k * 3;
        px = ox + r * Math.cos(a); py = oy + r * Math.sin(a);
      }
      placed.push({ x: px, y: py });
      const x = Math.max(2, Math.min(98, px / w * 100)), y = Math.max(8, Math.min(94, py / h * 100));
      const cl = 'pin-' + report.severity + (!report.assignee ? ' pin-queued' : '') + (mapSelected === report.id ? ' selected' : '');
      return '<button type="button" class="map-pin ' + escapeHTML(cl) + '" data-report-id="' + escapeHTML(report.id) + '" style="left:' + x.toFixed(1) + '%;top:' + y.toFixed(1) + '%" aria-label="' + escapeHTML(reportTitle(report)) + '" title="' + escapeHTML(report.ref + ' · ' + reportTitle(report)) + '"></button>';
    }).join('');
    $('mapPins').innerHTML = html;
  }
  function onFloodState(state) {
    floodState = state;
    const sum = state.summary, pill = $('mapFloodPill');
    if (pill) {
      pill.className = 'map-flood-pill level-' + sum.worstLevel;
      $('mapFloodText').textContent = sum.worstLevel === 'normal' ? 'RIVER NORMAL' : ('FLOOD ' + GAUGE_LABEL[sum.worstLevel] + ' · ' + sum.worstSensor).toUpperCase();
    }
    renderPins();
  }
  window.addEventListener('fieldline:flood', function (e) { onFloodState(e.detail); });
  window.addEventListener('resize', function () { clearTimeout(renderPins.t); renderPins.t = setTimeout(renderPins, 150); });


  function titleCell(report) { return '<div class="report-title-cell"><i class="report-type-dot ' + escapeHTML(report.category) + '"></i><strong>' + escapeHTML(reportTitle(report)) + '</strong><small class="ref-cell">' + escapeHTML(report.ref) + '</small></div>'; }
  function renderTables() {
    const rows = deskReports().filter(matchesFilters);
    const recent = rows.slice().sort(function (a, b) { return b.receivedAt - a.receivedAt; }).slice(0, 5);
    $('reportRows').innerHTML = recent.length ? recent.map(function (r) {
      return '<tr data-report-id="' + escapeHTML(r.id) + '" tabindex="0" aria-label="Open ' + escapeHTML(r.ref) + ': ' + escapeHTML(reportTitle(r)) + '" class="table-report-row"><td>' + titleCell(r) + '</td><td>' + escapeHTML(r.location) + '</td><td>' + priorityTag(r) + '</td><td>' + escapeHTML(relativeTime(r.createdAt)) + '</td><td>' + assigneeCell(r) + '</td><td>' + statusTag(r.status) + '</td></tr>';
    }).join('') : '<tr><td colspan="6"><div class="empty-state">No reports match your search.</div></td></tr>';
    $('insightRows').innerHTML = rows.length ? rows.map(function (r) {
      return '<tr data-report-id="' + escapeHTML(r.id) + '" tabindex="0" aria-label="Open ' + escapeHTML(r.ref) + ': ' + escapeHTML(reportTitle(r)) + '" class="table-report-row"><td>' + titleCell(r) + '</td><td>' + escapeHTML(r.location) + '</td><td>' + priorityTag(r) + '</td><td>' + escapeHTML(relativeTime(r.createdAt)) + '</td><td>' + deliveryTags(r) + '</td><td>' + assigneeCell(r) + '</td><td>' + statusTag(r.status) + '</td></tr>';
    }).join('') : '<tr><td colspan="7"><div class="empty-state">No reports match your search.</div></td></tr>';
  }

  function renderAttention() {
    const rows = deskReports().filter(function (r) { return r.attention && r.attention.length && matchesFilters(r); });
    const total = deskReports().filter(function (r) { return r.attention && r.attention.length; }).length;
    $('attentionCount').textContent = pad2(total);
    $('navAttention').textContent = pad2(total);
    $('attentionRows').innerHTML = rows.length ? rows.map(function (r) {
      const why = r.attention.map(function (reason) {
        return reason === 'unassigned' ? '<span class="why-tag unassigned">Unassigned</span>' : '<span class="why-tag stale">No update for ' + Math.round((Date.now() - r.updatedAt) / 60000) + ' min</span>';
      }).join(' ');
      return '<tr data-report-id="' + escapeHTML(r.id) + '" tabindex="0" aria-label="Open ' + escapeHTML(r.ref) + ': ' + escapeHTML(reportTitle(r)) + '" class="table-report-row"><td>' + titleCell(r) + '</td><td>' + priorityTag(r) + '</td><td>' + assigneeCell(r) + '</td><td>' + escapeHTML(relativeTime(r.updatedAt)) + '</td><td>' + why + '</td><td>' + statusTag(r.status) + '</td></tr>';
    }).join('') : '<tr><td colspan="6"><div class="empty-state">' + (desk ? 'Every open report has an owner and a recent update.' : 'Waiting for the response desk…') + '</div></td></tr>';
  }

  function renderActivity() {
    const events = [];
    deskReports().forEach(function (r) {
      (r.history || []).forEach(function (h) {
        if (h.type === 'received') events.push({ at: h.at, type: 'incoming', text: '<strong>' + escapeHTML(r.ref) + ' received</strong> · ' + escapeHTML(categoryLabel(r.category)) + ' at ' + escapeHTML(r.location) });
        else {
          const parts = [];
          if (h.changes && h.changes.assignee) parts.push(h.changes.assignee[1] ? 'assigned to <strong>' + escapeHTML(h.changes.assignee[1]) + '</strong>' : '<strong>unassigned</strong>');
          if (h.changes && h.changes.status) parts.push('marked <strong>' + escapeHTML(statusNames[h.changes.status[1]]) + '</strong>');
          if (h.note) parts.push('note: “' + escapeHTML(h.note) + '”');
          events.push({ at: h.at, type: 'team', text: escapeHTML(r.ref) + ' ' + parts.join(', ') + ' <small class="by">by ' + escapeHTML(h.by || 'Coordinator') + '</small>' });
        }
      });
    });
    events.sort(function (a, b) { return b.at - a.at; });
    $('activityList').innerHTML = events.length ? events.slice(0, 5).map(function (e) {
      return '<div class="activity-item"><span class="activity-icon ' + e.type + '">' + svg(e.type === 'team' ? 'pin' : 'pulse') + '</span><div class="activity-text">' + e.text + '<small>' + escapeHTML(relativeTime(e.at)) + '</small></div></div>';
    }).join('') : '<div class="empty-state">No activity yet.</div>';
  }

  function renderTrace() {
    $('traceList').innerHTML = trace.length ? trace.slice(0, 6).map(function (e) {
      const cls = e.state === 'delivered' ? '' : e.state;
      const label = e.state === 'delivered' ? 'DELIVERED' : e.state === 'failed' ? 'FAILED' : 'RETRYING';
      return '<div class="trace-row"><span class="trace-glyph ' + cls + '">' + svg(e.state === 'delivered' ? 'check' : e.state === 'failed' ? 'close' : 'clock') + '</span><div class="trace-copy"><strong>' + escapeHTML(e.title) + '</strong><small>' + escapeHTML(clockTime(e.at) + ' · ' + e.detail) + '</small></div><span class="trace-result ' + cls + '">' + label + '</span></div>';
    }).join('') : '<div class="empty-state">No delivery attempts yet. Submit a field report to see each attempt here.</div>';
  }

  function outboxCounts() {
    const c = { pending: 0, sending: 0, sent: 0, failed: 0 };
    outbox.forEach(function (i) { c[i.state] = (c[i.state] || 0) + 1; });
    return c;
  }
  function renderOutbox() {
    const c = outboxCounts();
    const waiting = c.pending + c.sending;
    $('tallyPending').textContent = c.pending;
    $('tallySending').textContent = c.sending;
    $('tallySent').textContent = c.sent;
    $('tallyFailed').textContent = c.failed;
    $('outboxCount').textContent = pad2(waiting + c.failed);
    $('statQueued').textContent = pad2(waiting);
    $('queueDelta').textContent = c.failed ? c.failed + ' failed' : waiting ? 'On device' : 'All clear';
    $('syncFoot').textContent = !storagePersistent ? 'In memory only · may be lost when this tab closes' : waiting ? 'Safe in local outbox' : c.failed ? 'Needs a manual retry' : 'No reports waiting';
    $('outboxStatus').textContent = c.sending ? 'Sending…' : c.pending ? (linkUp() ? 'Retrying with backoff' : 'Waiting for a link') : c.failed ? 'Some reports failed' : 'Outbox is clear';
    $('outboxSubstatus').textContent = outbox.length ? c.sent + ' of ' + outbox.length + ' captured on this device acknowledged' : 'Nothing captured on this device yet';
    $('outboxProgress').style.width = outbox.length ? Math.round(c.sent / outbox.length * 100) + '%' : '100%';
    const now = Date.now();
    $('outboxList').innerHTML = outbox.length ? outbox.slice(0, 8).map(function (i) {
      let detail;
      if (i.state === 'sent') detail = i.result === 'duplicate' ? 'Acknowledged · server already had it' : 'Acknowledged ' + relativeTime(i.sentAt).toLowerCase();
      else if (i.state === 'sending') detail = 'Attempt ' + i.attempts + ' in flight…';
      else if (i.state === 'failed') detail = (i.lastError || 'Failed') + ' · ' + i.attempts + ' attempt' + (i.attempts === 1 ? '' : 's');
      else if (!linkUp()) detail = 'Held on device until the link returns';
      else if (i.attempts) detail = (i.lastError || 'Retrying') + ' · retry in ' + Math.max(0, Math.ceil((i.nextAttemptAt - now) / 1000)) + 's';
      else detail = 'Queued';
      return '<div class="outbox-row"><span class="outbox-state ' + i.state + '">' + i.state.toUpperCase() + '</span><div><strong>' + escapeHTML(i.payload.ref + ' · ' + reportTitle(i.payload)) + '</strong><small>' + escapeHTML(detail) + '</small></div></div>';
    }).join('') : '<div class="empty-state">Reports you save appear here with their delivery state.</div>';
    const disabled = !linkUp() || c.pending === 0;
    $('syncNow').disabled = disabled;
    $('syncNow').classList.toggle('button-disabled', disabled);
    $('retryFailed').disabled = c.failed === 0;
    $('retryFailed').classList.toggle('button-disabled', c.failed === 0);
  }

  function simSummary() { return sim.online ? sim.latency + ' ms ±' + sim.jitter + ' · ' + sim.loss + '% loss' : 'Link down'; }
  function updateNetworkUI() {
    const up = linkUp();
    $('networkToggle').classList.toggle('offline', !up);
    $('networkToggleLabel').textContent = up ? 'Field link up' : 'Field link down';
    $('linkSummary').textContent = simSummary();
    $('linkFoot').textContent = simSummary();
    $('networkMeta').innerHTML = 'Simulated link <b>' + escapeHTML(simSummary()) + '</b>';
    const rate = simStats.attempts ? Math.round(simStats.delivered / simStats.attempts * 100) : null;
    $('statReach').innerHTML = rate == null ? '—' : rate + '<span class="value-unit">%</span>';
    $('reachBar').style.width = (rate || 0) + '%';
    $('reachDelta').textContent = simStats.attempts ? simStats.delivered + ' of ' + simStats.attempts + ' attempts' : 'No attempts yet';
    $('internetState').className = 'transport-state ' + (up ? 'state-healthy' : 'state-down');
    $('internetState').innerHTML = '<i></i> ' + (up ? (sim.loss >= 25 ? 'DEGRADED' : 'UP') : 'DOWN');
    $('internetMeter').style.width = up ? Math.max(5, 100 - sim.loss) + '%' : '5%';
    $('networkHeadline').textContent = up ? 'Lossy links, one reliable picture.' : 'Link down. Field reports stay safe.';
    $('networkDescription').textContent = up ? 'Reports retry with exponential backoff. Every report carries a unique id, so the server can accept retries and lost acknowledgements without double counting.' : 'The simulated field link is down. Reports stay in the device outbox and send automatically when it comes back.';
    $('modePill').classList.toggle('mode-offline', !up || sim.loss >= 25);
    $('modePill').innerHTML = '<i></i> ' + (!up ? 'LINK DOWN' : sim.loss >= 25 ? 'DEGRADED LINK' : 'NORMAL OPERATION');
    $('networkScenario').innerHTML = svg(up ? 'radio' : 'cloud') + (up ? ' Take link down' : ' Restore link');
    $('offlineBanner').classList.toggle('banner-degraded', !up);
    document.querySelector('#offlineBanner strong').textContent = up ? 'Offline-first capture is on' : 'No link right now';
    document.querySelector('#offlineBanner small').textContent = up ? 'Your report is stored on this device before it is sent.' : 'New reports stay on this device and send when a link returns.';
    $('serverBanner').hidden = deskReachable !== false;

    // Simulator panel
    $('simOnline').checked = sim.online;
    $('simLatency').value = sim.latency; $('simLatencyOut').textContent = sim.latency + ' ms';
    $('simJitter').value = sim.jitter; $('simJitterOut').textContent = '+0–' + sim.jitter + ' ms';
    $('simLoss').value = sim.loss; $('simLossOut').textContent = sim.loss + '%';
    $('simAttempts').textContent = simStats.attempts;
    $('simDelivered').textContent = simStats.delivered;
    $('simLostReq').textContent = simStats.lostReq;
    $('simLostAck').textContent = simStats.lostAck;
    $('simDupes').textContent = desk ? desk.stats.duplicatesSuppressed : '—';
    $('simLate').textContent = desk ? desk.stats.outOfOrder : '—';
    const dev = desk && desk.devices.find(function (d) { return d.deviceId === device.id; });
    $('simDevice').textContent = 'This device: ' + (device.id || '—') + ' · ' + (device.keys ? 'signing key ready' : 'no signing key (insecure context)') +
      (dev ? ' · server has ' + dev.received + ' of #1–#' + dev.maxSeq + (dev.missingCount ? ', still missing #' + dev.missingSeqs.join(', #') : '') : '');
  }

  function updateStats() {
    const reports = deskReports();
    const open = reports.filter(function (r) { return r.status !== 'resolved'; });
    const attention = reports.filter(function (r) { return r.attention && r.attention.length; });
    const unassigned = open.filter(function (r) { return !r.assignee; }).length;
    $('statAttention').textContent = pad2(attention.length);
    $('attentionDelta').innerHTML = unassigned + ' <small>unassigned</small>';
    $('attentionFoot').textContent = 'Unassigned or no update in ' + staleMinutes + ' min';
    $('statAssigned').textContent = pad2(open.filter(function (r) { return r.assignee; }).length);
    $('assignedDelta').innerHTML = reports.filter(function (r) { return r.status === 'resolved'; }).length + ' <small>resolved</small>';
    if (desk) {
      $('insightReceived').textContent = desk.stats.reports;
      $('insightOpen').textContent = desk.stats.open + ' still open';
      $('medianTriage').innerHTML = desk.stats.medianTriageMinutes == null ? '—' : pad2(desk.stats.medianTriageMinutes) + '<span>m</span>';
      $('dupSuppressed').textContent = desk.stats.duplicatesSuppressed;
      $('lateStat').textContent = desk.stats.outOfOrder + ' arrived out of order';
      $('duplicateStat').textContent = pad2(desk.stats.possibleDuplicates);
    }
  }

  function renderTeamCounts() {
    // Counts come from the report assignees, not from hard-coded numbers.
    const counts = {};
    deskReports().forEach(function (r) { if (r.assignee) counts[r.assignee] = (counts[r.assignee] || 0) + 1; });
    document.querySelectorAll('#teamList [data-team-count]').forEach(function (node) {
      const name = node.getAttribute('data-team-count');
      node.textContent = counts[name] ? String(counts[name]).padStart(2, '0') : '00';
    });
    const known = Array.prototype.map.call(document.querySelectorAll('#teamList [data-team-count]'), function (n) { return n.getAttribute('data-team-count'); });
    Object.keys(counts).filter(function (name) { return known.indexOf(name) < 0; }).forEach(function (name) {
      const row = document.createElement('div');
      row.className = 'team-row';
      row.innerHTML = '<span class="team-status status-blue"></span><span>' + escapeHTML(name) + '</span><small data-team-count="' + escapeHTML(name) + '">' + String(counts[name]).padStart(2, '0') + '</small>';
      $('teamList').appendChild(row);
    });
  }

  async function renderAlertHourChart() {
    const svg = $('alertHourSvg');
    if (!svg) return;
    let flood = null;
    try {
      const res = await fetch(API + '/flood/state', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      flood = await res.json();
    } catch (_) {
      $('alertHourCallout').innerHTML = '<span class="chart-callout-dot"></span><strong>Flood service unreachable</strong><span>Start the backend to see the alert history.</span>';
      return;
    }
    const alerts = flood.alerts || [];
    const buckets = {};   // hour -> { watch, warning, danger }
    alerts.forEach(function (a) {
      if (a.kind !== 'level') return;              // level changes only
      const hour = new Date(a.ts).getHours();
      buckets[hour] = buckets[hour] || { watch: 0, warning: 0, danger: 0 };
      if (buckets[hour][a.level] != null) buckets[hour][a.level] += 1;
    });
    const hours = [];
    for (let h = 0; h < 24; h += 1) if (buckets[h]) hours.push(h);
    if (!hours.length) {
      svg.innerHTML = '';
      $('alertHourYLabels').innerHTML = '<span>0</span>';
      $('alertHourXLabels').innerHTML = '';
      $('alertHourCallout').innerHTML = '<span class="chart-callout-dot"></span><strong>No level alerts yet</strong><span>The river is still normal. Alerts appear here as the gauges escalate.</span>';
      return;
    }
    const max = Math.max(1, Math.max.apply(null, hours.map(function (h) { return buckets[h].watch + buckets[h].warning + buckets[h].danger; })));
    const baseY = 215, topY = 20, left = 0, width = 700;
    const slot = width / hours.length;
    let out = '<path class="chart-gridline" d="M0 20H700M0 85H700M0 150H700M0 215H700"/>';
    hours.forEach(function (h, index) {
      const b = buckets[h];
      const total = b.watch + b.warning + b.danger;
      let y = baseY;
      const x = left + index * slot + slot * 0.2;
      const w = slot * 0.6;
      [['danger', '#d85c50'], ['warning', '#e68b52'], ['watch', '#e3b04b']].forEach(function (pair) {
        const n = b[pair[0]];
        if (!n) return;
        const bh = n / max * (baseY - topY);
        y -= bh;
        out += '<rect x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + w.toFixed(1) + '" height="' + bh.toFixed(1) + '" fill="' + pair[1] + '" opacity=".85"><title>' + h + ':00 · ' + pair[0] + ' ' + n + '</title></rect>';
      });
      out += '<text x="' + (x + w / 2).toFixed(1) + '" y="' + Math.max(12, y - 6).toFixed(1) + '" text-anchor="middle" class="chart-bar-label">' + total + '</text>';
    });
    svg.innerHTML = out;
    $('alertHourYLabels').innerHTML = [max, Math.round(max * 0.66), Math.round(max * 0.33), 0].map(function (v) { return '<span>' + v + '</span>'; }).join('');
    $('alertHourXLabels').innerHTML = hours.map(function (h) { return '<span>' + String(h).padStart(2, '0') + ':00</span>'; }).join('');
    const peak = hours.reduce(function (a, b) { return (buckets[b].watch + buckets[b].warning + buckets[b].danger) > (buckets[a].watch + buckets[a].warning + buckets[a].danger) ? b : a; });
    const peakCount = buckets[peak].watch + buckets[peak].warning + buckets[peak].danger;
    $('alertHourCallout').innerHTML = '<span class="chart-callout-dot"></span><strong>Peak at ' + String(peak).padStart(2, '0') + ':00</strong><span>' + peakCount + ' level change(s) — ' + buckets[peak].danger + ' danger, ' + buckets[peak].warning + ' warning, ' + buckets[peak].watch + ' watch. Computed from the server alert log.</span>';
  }

  async function updateLanguageMenu() {
    try {
      const res = await fetch(API + '/i18n/languages', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data.configured) {
        const control = $('languageControl');
        if (control) control.hidden = true;
      }
    } catch (_) { /* keep the menu if the API cannot be reached */ }
  }

  function renderAll() {
    renderQueue(); renderPins(); renderTables(); renderAttention(); renderActivity(); renderTrace(); renderOutbox(); updateNetworkUI(); updateStats(); renderTeamCounts();
  }

  function showToast(message, kind) {
    const node = document.createElement('div');
    node.className = 'toast' + (kind === 'error' ? ' error' : '');
    node.innerHTML = svg(kind === 'error' ? 'close' : 'check') + '<span>' + escapeHTML(message) + '</span>';
    $('toastRegion').appendChild(node);
    window.setTimeout(function () { node.style.opacity = '0'; node.style.transform = 'translateY(6px)'; window.setTimeout(function () { node.remove(); }, 220); }, 3600);
  }

  function switchView(name) {
    const valid = ['flood', 'dashboard', 'report', 'network', 'insights'].indexOf(name) >= 0 ? name : 'flood';
    document.querySelectorAll('.view').forEach(function (view) { view.classList.toggle('active', view.id === 'view-' + valid); });
    document.querySelectorAll('.nav-item[data-view]').forEach(function (item) { item.classList.toggle('active', item.dataset.view === valid); });
    const view = $('view-' + valid);
    $('crumbCurrent').textContent = view ? view.dataset.title : 'FLOOD WARNING';
    $('sidebar').classList.remove('open');
    if (valid === 'insights') renderAlertHourChart();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function openReport(id) {
    const report = findDeskReport(id);
    if (!report) return;
    mapSelected = report.id; renderPins();
    const p = report.priority;
    const factors = p.factors.map(function (f) {
      return '<div class="factor-row"><span>' + escapeHTML(f.label) + ' <small>' + escapeHTML(f.detail) + '</small></span><i><b style="width:' + Math.round(f.points / f.weight * 100) + '%"></b></i><strong>' + f.points + ' / ' + f.weight + '</strong></div>';
    }).join('');
    const delayMin = Math.round((report.receivedAt - report.createdAt) / 60000);
    const history = (report.history || []).slice(-5).reverse().map(function (h) {
      if (h.type === 'received') return '<li>' + escapeHTML(clockTime(h.at)) + ' · received by the response desk</li>';
      const parts = [];
      if (h.changes && h.changes.assignee) parts.push('assignee → ' + (h.changes.assignee[1] || 'none'));
      if (h.changes && h.changes.status) parts.push('status → ' + statusNames[h.changes.status[1]]);
      if (h.note) parts.push('“' + h.note + '”');
      return '<li>' + escapeHTML(clockTime(h.at) + ' · ' + (h.by || 'Coordinator') + ': ' + parts.join(', ')) + '</li>';
    }).join('');
    const teamOptions = ['<option value="">Unassigned</option>'].concat(S.TEAMS.concat(report.assignee && S.TEAMS.indexOf(report.assignee) < 0 ? [report.assignee] : []).map(function (t) { return '<option value="' + escapeHTML(t) + '">' + escapeHTML(t) + '</option>'; })).join('');
    $('modalContent').innerHTML =
      '<div class="modal-title">' + escapeHTML(reportTitle(report)) + ' ' + priorityTag(report) + '</div>' +
      '<p class="modal-description">' + escapeHTML(report.summary) + '</p>' +
      '<div class="modal-detail-grid">' +
        '<div class="modal-detail"><small>REPORT ID</small><strong>' + escapeHTML(report.ref) + '</strong></div>' +
        '<div class="modal-detail"><small>NEED / URGENCY</small><strong>' + escapeHTML(categoryLabel(report.category)) + ' · ' + escapeHTML(severityLabel(report.severity)) + '</strong></div>' +
        '<div class="modal-detail"><small>PEOPLE AFFECTED</small><strong>' + escapeHTML(report.peopleAffected) + '</strong></div>' +
        '<div class="modal-detail"><small>LOCATION</small><strong>' + escapeHTML(report.location) + ' · ' + Number(report.lat).toFixed(4) + ', ' + Number(report.lng).toFixed(4) + ' (' + escapeHTML(report.locationSource === 'gps' ? 'GPS' : 'landmark') + ')</strong></div>' +
        '<div class="modal-detail"><small>CAPTURED → RECEIVED</small><strong>' + escapeHTML(clockTime(report.createdAt) + ' → ' + clockTime(report.receivedAt)) + (delayMin > 0 ? ' (' + delayMin + ' min in transit)' : '') + '</strong></div>' +
        '<div class="modal-detail"><small>DELIVERY</small><strong>' + deliveryTags(report) + ' ' + escapeHTML(report.signatureStatus === 'verified' ? 'Signature verified' : report.signatureStatus === 'seed' ? 'Seeded record' : 'Unsigned') + '</strong></div>' +
      '</div>' +
      '<div class="factor-list"><small class="factor-head">WHY THIS PRIORITY</small>' + factors + '</div>' +
      '<div class="modal-edit">' +
        '<label>Assigned to<select class="modal-status-select" id="modalAssignee">' + teamOptions + '</select></label>' +
        '<label>Status<select class="modal-status-select" id="modalStatus"><option value="open">Needs review</option><option value="acknowledged">Acknowledged</option><option value="assigned">In progress</option><option value="resolved">Resolved</option></select></label>' +
        '<label class="modal-note">Progress note<input id="modalNote" maxlength="280" placeholder="e.g. Crew on site, ETA 10 min"></label>' +
        '<button type="button" class="button button-primary" id="modalSave">Save update</button>' +
      '</div>' +
      '<div class="modal-action-row"><small>LAST UPDATE ' + escapeHTML(relativeTime(report.updatedAt).toUpperCase()) + ' · VERSION ' + report.version + '</small><small>' + (report.attention.length ? 'ON THE NEEDS-ATTENTION LIST' : '') + '</small></div>' +
      (history ? '<ul class="history-list">' + history + '</ul>' : '');
    if (report.possibleDuplicateOf) {
      const d = report.possibleDuplicateOf;
      const n = document.createElement('div');
      n.className = 'duplicate-notice';
      n.innerHTML = '<strong>Possible duplicate of ' + escapeHTML(d.ref) + '</strong><span>Same need (' + escapeHTML(categoryLabel(report.category)) + '), ' + d.meters + ' m apart, captured ' + d.minutes + ' min apart. <button type="button" class="link-button" data-open-report="' + escapeHTML(d.id) + '">Open ' + escapeHTML(d.ref) + '</button></span>';
      $('modalContent').appendChild(n);
    }
    $('modalStatus').value = report.status;
    $('modalAssignee').value = report.assignee || '';
    $('reportModal').hidden = false;
    $('modalSave').onclick = function () {
      const changes = { status: $('modalStatus').value, assignee: $('modalAssignee').value || null };
      const note = $('modalNote').value.trim();
      if (note) changes.note = note;
      saveCoordinatorUpdate(report, changes);
    };
  }

  // ---------- field form ----------
  async function submitReport(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const location = $('reportLocation').value;
    const pos = gpsFix || locationMap[location] || locationMap['Northbank Clinic'];
    const seq = await nextSeq();
    const report = {
      id: uniqueId(),
      ref: device.id.replace('-', '') + '-' + String(seq).padStart(4, '0'),
      deviceId: device.id,
      deviceSeq: seq,
      category: $('reportCategory').value,
      severity: form.querySelector('input[name="severity"]:checked').value,
      summary: $('reportSummary').value.trim(),
      peopleAffected: Math.max(0, Math.min(100000, parseInt($('peopleAffected').value, 10) || 0)),
      location: location,
      lat: Math.round(pos.lat * 1e6) / 1e6,
      lng: Math.round(pos.lng * 1e6) / 1e6,
      locationSource: gpsFix ? 'gps' : 'landmark',
      reporter: $('reporterName').value.trim() || 'Field volunteer',
      createdAt: Date.now()
    };
    await signReport(report);
    const item = { id: report.id, payload: report, state: 'pending', attempts: 0, nextAttemptAt: 0, lastError: null, sentAt: null, result: null };
    await storePut('outbox', item);
    outbox.unshift(item);
    showToast(report.ref + (storagePersistent ? (linkUp() ? ' saved on device. Sending…' : ' saved on device. It will send when the link returns.') : ' held in this tab only; browser storage is unavailable.'), storagePersistent ? undefined : 'error');
    form.reset();
    gpsFix = null;
    $('reporterName').value = 'Northbank crew';
    $('peopleAffected').value = '1';
    $('charCount').textContent = '0 / 280';
    document.querySelectorAll('.severity-choice').forEach(function (choice) { choice.classList.toggle('selected', choice.querySelector('input').checked); });
    $('reportLocation').value = 'Northbank Clinic';
    updateLocationLabel();
    renderOutbox();
    if (linkUp()) syncOutbox(true);
  }
  function updateLocationLabel() {
    const name = $('reportLocation').value;
    const pos = gpsFix || locationMap[name] || locationMap['Northbank Clinic'];
    $('locationName').textContent = name + ', Riverbend';
    $('coordinates').innerHTML = pos.lat.toFixed(4) + '° · ' + pos.lng.toFixed(4) + '° <b>· ' + (gpsFix ? 'GPS fix ±' + Math.round(gpsFix.accuracy || 0) + ' m' : 'landmark estimate') + '</b>';
  }
  function setUpVoice() {
    const button = $('voiceButton'), input = $('reportSummary');
    if (!window.FieldlineVoice) { button.addEventListener('click', function () { showToast('Voice input did not load. Restart the server and reload the page, or type the report.', 'error'); }); return; }
    let base = '';
    const label = { idle: 'Voice', listening: 'Listening… tap to stop', recording: 'Recording… tap to stop', working: 'Transcribing…' };
    window.FieldlineVoice.attach(button, {
      lang: function () { return localStorage.getItem('fieldline:language') || 'en-IN'; },
      state: function (st) {
        if (st === 'listening' || st === 'recording') base = input.value ? input.value.replace(/\s+$/, '') + ' ' : '';
        button.classList.toggle('listening', st !== 'idle');
        button.innerHTML = svg('mic') + '<span>' + label[st] + '</span>';
      },
      text: function (finalText, interim) {
        input.value = (base + finalText + (interim ? ' ' + interim : '')).slice(0, Number(input.maxLength) > 0 ? input.maxLength : 280);
        input.dispatchEvent(new Event('input'));
      },
      error: function (msg) { showToast(msg, 'error'); }
    });
  }


  // ---------- simulator controls ----------
  function setSim(patch, announce) {
    const wasUp = linkUp();
    sim = Object.assign({}, sim, patch);
    saveStorage('fieldline-sim', JSON.stringify(sim));
    renderAll();
    if (announce) showToast(linkUp() ? 'Field link: ' + simSummary() : 'Field link down. Reports will wait on the device.', linkUp() ? undefined : 'error');
    if (!wasUp && linkUp()) syncOutbox(true);
  }
  async function resetDemo() {
    if (!window.confirm('Reset the server to the demo scenario and clear this device\'s outbox?')) return;
    try {
      const res = await coordinatorFetch(API + '/demo/reset', { method: 'POST' }, 'Resetting demo data is a coordinator action.');
      if (!res.ok) { showToast('Reset was not allowed.', 'error'); return; }
    } catch (_) { showToast('Response desk unreachable.', 'error'); return; }
    outbox = []; trace = [];
    Object.keys(simStats).forEach(function (k) { simStats[k] = 0; });
    await storeClear('outbox');
    device.seq = 0;
    await storePut('meta', { key: 'device', id: device.id, seq: 0 });
    await refreshDesk();
    showToast('Demo data reset.');
  }

  function attachListeners() {
    document.querySelectorAll('[data-view]').forEach(function (b) { b.addEventListener('click', function () { switchView(b.dataset.view); }); });
    $('networkToggle').addEventListener('click', function () { setSim({ online: !sim.online }, true); });
    $('networkScenario').addEventListener('click', function () { setSim({ online: !sim.online }, true); });
    $('simOnline').addEventListener('change', function (e) { setSim({ online: e.target.checked }, true); });
    $('simLatency').addEventListener('input', function (e) { setSim({ latency: Number(e.target.value) }); });
    $('simJitter').addEventListener('input', function (e) { setSim({ jitter: Number(e.target.value) }); });
    $('simLoss').addEventListener('input', function (e) { setSim({ loss: Number(e.target.value) }); });
    $('simPresets').addEventListener('click', function (e) { const b = e.target.closest('[data-preset]'); if (b) setSim(SIM_PRESETS[b.dataset.preset], true); });
    $('resetDemo').addEventListener('click', resetDemo);
    $('reportForm').addEventListener('submit', submitReport);
    $('reportLocation').addEventListener('change', function () { gpsFix = null; updateLocationLabel(); });
    $('reportSummary').addEventListener('input', function (e) { $('charCount').textContent = e.target.value.length + ' / 280'; });
    document.querySelectorAll('.severity-choice input').forEach(function (input) { input.addEventListener('change', function () { document.querySelectorAll('.severity-choice').forEach(function (item) { item.classList.toggle('selected', item.querySelector('input').checked); }); }); });
    $('syncNow').addEventListener('click', function () { syncOutbox(true); });
    $('retryFailed').addEventListener('click', retryFailed);
    $('staleMinutes').value = String(staleMinutes);
    $('staleMinutes').addEventListener('change', function (e) { staleMinutes = Number(e.target.value); saveStorage('fieldline-stale', String(staleMinutes)); refreshDesk(); });
    document.querySelectorAll('.queue-tab').forEach(function (tab) { tab.addEventListener('click', function () { activeFilter = tab.dataset.filter; document.querySelectorAll('.queue-tab').forEach(function (item) { item.classList.toggle('active', item === tab); }); renderQueue(); }); });
    ['reportRows', 'insightRows', 'attentionRows', 'queueList', 'mapPins'].forEach(function (id) {
      $(id).addEventListener('click', function (e) { if (e.target.closest('[data-gauge]')) { switchView('flood'); return; } const row = e.target.closest('[data-report-id]'); if (row) openReport(row.dataset.reportId); });
    });
    ['reportRows', 'insightRows', 'attentionRows', 'queueList'].forEach(function (id) {
      $(id).addEventListener('keydown', function (e) {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('[data-report-id]');
        if (row) { e.preventDefault(); openReport(row.dataset.reportId); }
      });
    });
    $('modalContent').addEventListener('click', function (e) { const b = e.target.closest('[data-open-report]'); if (b) openReport(b.dataset.openReport); });
    $('globalSearch').addEventListener('input', function (e) { searchTerm = e.target.value; renderQueue(); renderTables(); renderAttention(); });
    $('insightSearch').addEventListener('input', function (e) { searchTerm = e.target.value; renderTables(); });
    $('reportFilter').addEventListener('click', function () {
      const cats = ['all'].concat(S.CATEGORIES);
      categoryFilter = cats[(cats.indexOf(categoryFilter) + 1) % cats.length];
      $('reportFilter').innerHTML = (categoryFilter === 'all' ? 'All categories' : categoryLabel(categoryFilter)) + ' <span>⌄</span>';
      renderTables(); renderQueue(); renderAttention();
    });
    $('modalClose').addEventListener('click', function () { $('reportModal').hidden = true; });
    $('reportModal').addEventListener('click', function (e) { if (e.target.id === 'reportModal') e.currentTarget.hidden = true; });
    document.addEventListener('keydown', function (e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('globalSearch').focus(); }
      if (e.key === 'Escape') $('reportModal').hidden = true;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && $('view-report').classList.contains('active')) $('reportForm').requestSubmit();
    });
    $('fitMap').addEventListener('click', function () { showToast('Map centered on all active response areas.'); });
    $('mapLayerButton').addEventListener('click', function (e) { const b = e.currentTarget; const flood = b.textContent.indexOf('Flood') >= 0; b.innerHTML = (flood ? 'Report density' : 'Flood impact') + ' <span>⌄</span>'; $('mapCanvas').classList.toggle('layer-density', flood); });
    $('gpsButton').addEventListener('click', function () {
      if (!navigator.geolocation) { showToast('GPS is unavailable here. Using the landmark estimate.', 'error'); return; }
      navigator.geolocation.getCurrentPosition(function (position) {
        gpsFix = { lat: position.coords.latitude, lng: position.coords.longitude, accuracy: position.coords.accuracy };
        updateLocationLabel();
        showToast('GPS fix attached to this report.');
      }, function () { showToast('Location permission unavailable. Landmark estimate kept.', 'error'); }, { timeout: 8000, maximumAge: 60000, enableHighAccuracy: true });
    });
    $('authButton').addEventListener('click', function () { if (session) { setSession(null); showToast('Signed out.'); } else signIn(); });
    $('mobileMenu').addEventListener('click', function () { $('sidebar').classList.toggle('open'); });
    document.querySelector('.alert-close').addEventListener('click', function (e) { e.currentTarget.closest('.alert-strip').remove(); });
    setUpVoice();
  }

  function setUpIntro() {
    const intro = $('intro');
    if (!intro) return;
    function hide(view) {
      try { sessionStorage.setItem('fieldline:entered', '1'); } catch (_) { /* private mode */ }
      intro.classList.add('leaving');
      setTimeout(function () { intro.hidden = true; intro.classList.remove('leaving'); document.body.style.overflow = ''; }, 320);
      switchView(view || 'flood');
    }
    function show() { intro.hidden = false; document.body.style.overflow = 'hidden'; loadLive(); }
    async function loadLive() {
      try {
        const res = await fetch('./api/flood/state');
        const st = await res.json(), sum = st.summary;
        const names = { normal: 'All gauges normal', watch: 'Flood watch', warning: 'Flood warning', danger: 'Danger' };
        const colors = { normal: '#5e9a7c', watch: '#d9ae3f', warning: '#e68b52', danger: '#d85c50' };
        $('introLive').style.setProperty('--g', colors[sum.worstLevel]);
        $('introLive').innerHTML = '<i></i> Live now: <b>' + escapeHTML(names[sum.worstLevel] + (sum.worstLevel === 'normal' ? '' : ' at ' + sum.worstSensor)) + '</b> · ' + st.sensors.length + ' gauges · ' + st.alerts.length + ' alerts logged';
      } catch (_) { $('introLive').textContent = 'Live gauges are unavailable offline. The dashboard still works.'; }
    }
    intro.addEventListener('click', function (e) { const b = e.target.closest('[data-intro-enter]'); if (b) hide(b.dataset.introEnter); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !intro.hidden) hide(); });
    const brand = document.querySelector('.brand');
    if (brand) brand.addEventListener('click', function (e) { e.preventDefault(); show(); });
    let entered = false;
    try { entered = sessionStorage.getItem('fieldline:entered') === '1'; } catch (_) { /* ignore */ }
    if (!location.hash && !entered) show();
  }

  async function init() {
    try { setUpIntro(); } catch (err) { console.error('Landing page failed to start', err); }
    db = await openDatabase();
    storagePersistent = !!db;
    await loadDevice();
    outbox = (await storeGetAll('outbox')).sort(function (a, b) { return b.payload.createdAt - a.payload.createdAt; });
    // A send interrupted by closing the page is simply retried.
    outbox.forEach(function (i) { if (i.state === 'sending') { i.state = 'pending'; i.nextAttemptAt = 0; } });
    $('currentDateLabel').textContent = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date()) + ' · Response window active';
    attachListeners();
    renderAuth();
    updateLocationLabel();
    renderAll();
    // Deep links from the resident app, e.g. ./#report
    if (/^#(report|dashboard|network|insights|flood)$/.test(location.hash)) switchView(location.hash.slice(1));
    await refreshDesk();
    if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) navigator.serviceWorker.register('./sw.js').catch(function () {});
    // Retry scheduler: wakes due reports and keeps the countdowns honest.
    window.setInterval(function () {
      if (linkUp() && outbox.some(function (i) { return i.state === 'pending' && i.nextAttemptAt <= Date.now(); })) syncOutbox();
      if ($('view-report').classList.contains('active')) renderOutbox();
    }, 1000);
    window.setInterval(refreshDesk, 5000);
    updateLanguageMenu();
    renderAlertHourChart();
    syncOutbox(true);
  }
  init();
}());
