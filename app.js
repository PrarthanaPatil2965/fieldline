(function () {
  'use strict';

  const categoryNames = { medical: 'Medical support', water: 'Safe water', rescue: 'Rescue / evacuation', shelter: 'Shelter / supplies', infrastructure: 'Road / infrastructure', other: 'Other urgent need' };
  const severityNames = { critical: 'Critical', urgent: 'Urgent', routine: 'Routine' };
  const statusNames = { open: 'Needs review', acknowledged: 'Acknowledged', assigned: 'In progress', resolved: 'Resolved' };
  const locationMap = {
    'Northbank Clinic': { x: 25, y: 45, lat: 19.0761, lng: 72.8774 },
    'East Canal Shelter': { x: 70, y: 37, lat: 19.0793, lng: 72.8841 },
    'Old Market Bridge': { x: 45, y: 66, lat: 19.0718, lng: 72.8791 },
    'Riverbend School': { x: 60, y: 52, lat: 19.0748, lng: 72.8825 },
    'South Ridge Ward': { x: 78, y: 72, lat: 19.0687, lng: 72.8867 }
  };
  const seedReports = [
    { ref: 'RF-2841', category: 'medical', summary: 'Insulin needed for a resident at the clinic', location: 'Northbank Clinic', severity: 'critical', status: 'acknowledged', minutesAgo: 8, reporter: 'Northbank crew', syncStatus: 'synced' },
    { ref: 'RF-2840', category: 'water', summary: 'Drinking water point showing contamination', location: 'East Canal Shelter', severity: 'critical', status: 'open', minutesAgo: 11, reporter: 'East shelter team', syncStatus: 'synced' },
    { ref: 'RF-2839', category: 'rescue', summary: 'Two residents waiting on a second floor', location: 'Old Market Bridge', severity: 'critical', status: 'open', minutesAgo: 16, reporter: 'Field volunteer 04', syncStatus: 'queued' },
    { ref: 'RF-2838', category: 'shelter', summary: 'Roof leak in the south classroom block', location: 'Riverbend School', severity: 'urgent', status: 'open', minutesAgo: 23, reporter: 'School response team', syncStatus: 'queued' },
    { ref: 'RF-2837', category: 'infrastructure', summary: 'Bridge access blocked by debris', location: 'Old Market Bridge', severity: 'urgent', status: 'assigned', minutesAgo: 31, reporter: 'Northbank crew', syncStatus: 'synced' },
    { ref: 'RF-2836', category: 'shelter', summary: 'Infant formula and dry blankets required', location: 'East Canal Shelter', severity: 'urgent', status: 'open', minutesAgo: 38, reporter: 'East shelter team', syncStatus: 'queued' },
    { ref: 'RF-2834', category: 'water', summary: 'Unusual taste reported at the shelter tap', location: 'East Canal Shelter', severity: 'urgent', status: 'open', minutesAgo: 14, reporter: 'East shelter team', syncStatus: 'synced', possibleDuplicateOf: 'seed-RF-2840' },
    { ref: 'RF-2835', category: 'medical', summary: 'First-aid supplies delivered to ward', location: 'South Ridge Ward', severity: 'routine', status: 'resolved', minutesAgo: 55, reporter: 'Rapid medical unit', syncStatus: 'synced' }
  ];
  let reports = [];
  let activeFilter = 'actionable';
  let categoryFilter = 'all';
  let searchTerm = '';
  let demoOffline = readStorage('fieldline-outage') !== null ? readStorage('fieldline-outage') === 'true' : true;
  let db = null;
  let memoryStore = [];
  let activityEvents = [];
  let traceEvents = [];
  let deviceKeysPromise = null;
  let toastTimer = null;
  let mapSelected = '';

  function readStorage(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
  function saveStorage(key, value) { try { localStorage.setItem(key, value); } catch (_) {} }
  function svg(name) { return '<svg aria-hidden="true"><use href="#i-' + name + '"></use></svg>'; }
  function escapeHTML(value) { return String(value == null ? '' : value).replace(/[&<>"']/g, function (char) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]; }); }
  function uniqueId() { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'fl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
  function reportRef(report) { return report.ref || ('RF-' + String(report.createdAt || Date.now()).slice(-4)); }
  function isConnected() { return navigator.onLine !== false && !demoOffline; }
  function minuteStamp(minutes) { return Date.now() - minutes * 60 * 1000; }
  function categoryLabel(key) { return categoryNames[key] || categoryNames.other; }
  function severityLabel(key) { return severityNames[key] || 'Routine'; }
  function areaFor(report) { return report.location || 'Riverbend'; }
  function relativeTime(timestamp) {
    const mins = Math.max(0, Math.floor((Date.now() - Number(timestamp || Date.now())) / 60000));
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + 'm ago';
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + 'h ago';
    return Math.floor(hours / 24) + 'd ago';
  }
  function priorityScore(report) {
    const base = report.severity === 'critical' ? 100 : report.severity === 'urgent' ? 68 : 34;
    const ageMinutes = Math.min(180, Math.max(0, (Date.now() - Number(report.createdAt || Date.now())) / 60000));
    const sameArea = reports.filter(function (other) { return other.id !== report.id && other.location === report.location && other.category === report.category && other.status !== 'resolved'; }).length;
    return Math.min(99, Math.round(base * 0.5 + ageMinutes / 180 * 25 + Math.min(3, sameArea) * 5 + (report.accessRisk ? 10 : 0)));
  }
  function priorityText(score) { return score >= 72 ? 'P1' : score >= 48 ? 'P2' : 'P3'; }
  function bytesToBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }
  function base64ToBytes(text) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function canonicalPayload(report) {
    return JSON.stringify({ id: report.id, ref: report.ref, category: report.category, summary: report.summary, location: report.location, severity: report.severity, createdAt: report.createdAt, reporter: report.reporter, lat: report.lat, lng: report.lng });
  }
  async function deviceKeys() {
    if (!window.crypto || !crypto.subtle) return null;
    if (!deviceKeysPromise) deviceKeysPromise = crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    return deviceKeysPromise;
  }
  async function signReport(report) {
    try {
      const keys = await deviceKeys();
      if (!keys) return report;
      const encoded = new TextEncoder().encode(canonicalPayload(report));
      const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encoded);
      report.publicKey = await crypto.subtle.exportKey('jwk', keys.publicKey);
      report.signature = bytesToBase64(new Uint8Array(signature));
      report.signatureType = 'ECDSA P-256';
    } catch (_) { report.signatureType = 'Device key unavailable'; }
    return report;
  }
  async function verifyReport(report) {
    if (!report.signature || !report.publicKey || !window.crypto || !crypto.subtle) return true;
    try {
      const pub = await crypto.subtle.importKey('jwk', report.publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, base64ToBytes(report.signature), new TextEncoder().encode(canonicalPayload(report)));
    } catch (_) { return false; }
  }
  function openDatabase() {
    return new Promise(function (resolve) {
      if (!window.indexedDB) { resolve(null); return; }
      const request = indexedDB.open('fieldline-local-v1', 1);
      request.onupgradeneeded = function () {
        const database = request.result;
        if (!database.objectStoreNames.contains('reports')) database.createObjectStore('reports', { keyPath: 'id' });
      };
      request.onsuccess = function () { resolve(request.result); };
      request.onerror = function () { resolve(null); };
    });
  }
  function storeAll() {
    if (!db) return Promise.resolve(memoryStore.slice());
    return new Promise(function (resolve) {
      const request = db.transaction('reports', 'readonly').objectStore('reports').getAll();
      request.onsuccess = function () { resolve(request.result || []); };
      request.onerror = function () { resolve(memoryStore.slice()); };
    });
  }
  function storePut(report) {
    if (!db) { const index = memoryStore.findIndex(function (item) { return item.id === report.id; }); if (index < 0) memoryStore.push(report); else memoryStore[index] = report; return Promise.resolve(); }
    return new Promise(function (resolve) {
      const request = db.transaction('reports', 'readwrite').objectStore('reports').put(report);
      request.onsuccess = function () { resolve(); };
      request.onerror = function () { const index = memoryStore.findIndex(function (item) { return item.id === report.id; }); if (index < 0) memoryStore.push(report); else memoryStore[index] = report; resolve(); };
    });
  }
  function storeBulk(items) {
    return Promise.all(items.map(function (item) { return storePut(item); }));
  }
  async function seedIfEmpty() {
    const existing = await storeAll();
    if (existing.length) { reports = existing; return; }
    const items = seedReports.map(function (item, index) {
      const pos = locationMap[item.location] || locationMap['Northbank Clinic'];
      return Object.assign({}, item, { id: 'seed-' + item.ref, createdAt: minuteStamp(item.minutesAgo), lat: pos.lat, lng: pos.lng, x: pos.x + (index % 2 ? 5 : -3), y: pos.y + (index % 2 ? -4 : 3), demo: true });
    });
    await storeBulk(items);
    reports = items;
    activityEvents = [
      { type: 'relay', text: 'East shelter team <strong>queued 2 field reports</strong>', time: '12 min ago' },
      { type: 'team', text: 'Rapid medical unit <strong>assigned to Northbank Clinic</strong>', time: '18 min ago' },
      { type: 'incoming', text: 'Flood watch <strong>raised near East Canal</strong>', time: '24 min ago' }
    ];
    traceEvents = [
      { title: 'RF-2840 · Water point contamination', detail: 'Internet uplink · 2.4 KB · 11m ago', state: 'delivered' },
      { title: 'RF-2839 · Rescue request held locally', detail: 'Device outbox · Awaiting route · 16m ago', state: 'waiting' },
      { title: 'RF-2838 · Shelter roof breach', detail: 'Mesh relay · 1 hop · 23m ago', state: 'delivered' }
    ];
  }
  function currentReports() { return reports.slice().sort(function (a, b) { return priorityScore(b) - priorityScore(a) || Number(a.createdAt) - Number(b.createdAt); }); }
  function filteredReports() {
    const term = searchTerm.trim().toLowerCase();
    return currentReports().filter(function (report) {
      if (categoryFilter !== 'all' && report.category !== categoryFilter) return false;
      if (term && [report.summary, report.location, report.ref, report.reporter, categoryLabel(report.category)].join(' ').toLowerCase().indexOf(term) === -1) return false;
      return true;
    });
  }
  function statusTag(status) { const label = statusNames[status] || 'Needs review'; return '<span class="status-tag ' + escapeHTML(status) + '">' + escapeHTML(label) + '</span>'; }
  function priorityTag(report) { return '<span class="priority-tag ' + escapeHTML(report.severity) + '">' + escapeHTML(severityLabel(report.severity)) + '</span>'; }
  function syncTag(report) { const queued = report.syncStatus === 'queued'; return '<span class="sync-tag ' + (queued ? 'queued' : 'synced') + '">' + (queued ? 'Queued' : 'Synced') + '</span>'; }
  function reportTitle(report) { return String(report.summary || categoryLabel(report.category)).replace(/[.!?].*$/, '').slice(0, 42); }
  function renderQueue() {
    const list = document.getElementById('queueList');
    const rows = currentReports().filter(function (report) { return activeFilter === 'all' || report.status !== 'resolved'; }).slice(0, 8);
    document.getElementById('actionCount').textContent = String(reports.filter(function (r) { return r.status !== 'resolved'; }).length).padStart(2, '0');
    document.getElementById('queueCount').textContent = String(reports.filter(function (r) { return r.status !== 'resolved'; }).length).padStart(2, '0');
    if (!rows.length) { list.innerHTML = '<div class="empty-state">No matching reports. Try another filter.</div>'; return; }
    list.innerHTML = rows.map(function (report) {
      const score = priorityScore(report);
      const symbol = report.severity === 'critical' ? '!' : report.severity === 'urgent' ? '↗' : '·';
      return '<div class="queue-item" data-report-id="' + escapeHTML(report.id) + '"><span class="priority-symbol ' + escapeHTML(report.severity) + '">' + symbol + '</span><div class="queue-info"><strong>' + escapeHTML(reportTitle(report)) + '</strong><p>' + escapeHTML(report.summary) + '</p>' + (report.possibleDuplicateOf ? '<span class="duplicate-flag">POSSIBLE DUPLICATE</span>' : '') + '<div class="queue-meta">' + svg('pin') + '<span class="queue-location">' + escapeHTML(areaFor(report)) + '</span><span>·</span><span>' + escapeHTML(relativeTime(report.createdAt)) + '</span></div></div><span class="queue-score"><span class="score-pill ' + (report.severity === 'urgent' ? 'score-urgent' : report.severity === 'routine' ? 'score-routine' : '') + '">' + priorityText(score) + ' ' + score + '</span><span class="sync-small ' + (report.syncStatus === 'synced' ? 'synced' : '') + '">' + (report.syncStatus === 'synced' ? 'SYNCED' : 'QUEUED') + '</span></span></div>';
    }).join('');
  }
  function renderPins() {
    const pins = document.getElementById('mapPins');
    pins.innerHTML = currentReports().map(function (report) {
      const cl = 'pin-' + report.severity + (report.syncStatus === 'queued' ? ' pin-queued' : '') + (mapSelected === report.id ? ' selected' : '');
      return '<button type="button" class="map-pin ' + cl + '" data-report-id="' + escapeHTML(report.id) + '" style="left:' + (report.x || 50) + '%;top:' + (report.y || 50) + '%" aria-label="' + escapeHTML(reportTitle(report)) + '" title="' + escapeHTML(reportTitle(report)) + '"></button>';
    }).join('');
  }
  function tableRows(rows, includeSync) {
    if (!rows.length) return '<tr><td colspan="6"><div class="empty-state">No reports match your search.</div></td></tr>';
    return rows.map(function (report) {
      const cat = escapeHTML(report.category);
      return '<tr data-report-id="' + escapeHTML(report.id) + '" class="table-report-row"><td><div class="report-title-cell"><i class="report-type-dot ' + cat + '"></i><strong>' + escapeHTML(reportTitle(report)) + '</strong></div></td><td>' + escapeHTML(areaFor(report)) + '</td><td>' + priorityTag(report) + '</td><td>' + escapeHTML(relativeTime(report.createdAt)) + '</td>' + (includeSync ? '<td>' + syncTag(report) + '</td>' : '') + '<td>' + statusTag(report.status) + '</td></tr>';
    }).join('');
  }
  function renderTables() {
    const rows = filteredReports();
    document.getElementById('reportRows').innerHTML = tableRows(rows.slice(0, 5), false);
    document.getElementById('insightRows').innerHTML = tableRows(rows, true);
    document.getElementById('insightReceived').textContent = String(121 + reports.length);
  }
  function renderActivity() {
    const defaults = activityEvents.length ? activityEvents : [
      { type: 'incoming', text: 'Field report <strong>arrived from Northbank Clinic</strong>', time: '8 min ago' },
      { type: 'relay', text: 'Mesh node 02 <strong>forwarded an update</strong>', time: '12 min ago' },
      { type: 'team', text: 'Rapid medical unit <strong>confirmed dispatch</strong>', time: '18 min ago' }
    ];
    document.getElementById('activityList').innerHTML = defaults.slice(0, 4).map(function (event) {
      return '<div class="activity-item"><span class="activity-icon ' + escapeHTML(event.type) + '">' + svg(event.type === 'relay' ? 'radio' : event.type === 'team' ? 'pin' : 'pulse') + '</span><div class="activity-text">' + event.text + '<small>' + escapeHTML(event.time) + '</small></div></div>';
    }).join('');
  }
  function renderTrace() {
    const queued = currentReports().filter(function (r) { return r.syncStatus === 'queued'; });
    const events = traceEvents.slice();
    queued.slice(0, 2).forEach(function (r) {
      if (!events.some(function (ev) { return ev.title.indexOf(reportRef(r)) === 0; })) events.unshift({ title: reportRef(r) + ' · ' + reportTitle(r), detail: 'Device outbox · Awaiting route · ' + relativeTime(r.createdAt), state: 'waiting' });
    });
    document.getElementById('traceList').innerHTML = events.slice(0, 4).map(function (event) {
      const waiting = event.state === 'waiting';
      return '<div class="trace-row"><span class="trace-glyph ' + (waiting ? 'waiting' : '') + '">' + svg(waiting ? 'clock' : 'check') + '</span><div class="trace-copy"><strong>' + escapeHTML(event.title) + '</strong><small>' + escapeHTML(event.detail) + '</small></div><span class="trace-result ' + (waiting ? 'waiting' : '') + '">' + (waiting ? 'QUEUED' : 'DELIVERED') + '</span></div>';
    }).join('');
  }
  function updateNetworkUI() {
    const connected = isConnected();
    const pill = document.getElementById('networkToggle');
    const queued = reports.filter(function (r) { return r.syncStatus === 'queued'; }).length;
    pill.classList.toggle('offline', !connected);
    document.getElementById('networkToggleLabel').textContent = connected ? 'Network stable' : 'Outage simulated';
    document.getElementById('statQueued').textContent = String(queued).padStart(2, '0');
    document.getElementById('queueDelta').textContent = queued ? 'On device' : 'All clear';
    document.getElementById('syncFoot').textContent = queued ? 'Safe in local outbox' : 'No reports waiting';
    document.getElementById('statReach').innerHTML = (connected ? '82' : '26') + '<span class="value-unit">%</span>';
    document.getElementById('reachBar').style.width = (connected ? '82%' : '26%');
    document.getElementById('reachDelta').textContent = connected ? 'Mesh standing by' : 'Backhaul interrupted';
    document.getElementById('internetState').className = 'transport-state ' + (connected ? 'state-healthy' : 'state-down');
    document.getElementById('internetState').innerHTML = '<i></i> ' + (connected ? 'HEALTHY' : 'INTERRUPTED');
    document.getElementById('internetMeter').style.width = connected ? '82%' : '9%';
    document.getElementById('loraState').className = 'transport-state ' + (connected ? 'state-ready' : 'state-healthy');
    document.getElementById('loraState').innerHTML = '<i></i> ' + (connected ? 'STANDBY' : 'FALLBACK');
    document.getElementById('networkHeadline').textContent = connected ? 'Three paths. One reliable picture.' : 'Backhaul down. Field reports stay safe.';
    document.getElementById('networkDescription').textContent = connected ? 'Field reports move over the strongest available route. If the uplink drops, nearby nodes hold and forward them until a gateway returns.' : 'The cellular uplink is interrupted in this demo. Reports remain in the local outbox while mesh and gateway paths wait to carry them.';
    document.getElementById('modePill').classList.toggle('mode-offline', !connected);
    document.getElementById('modePill').innerHTML = '<i></i> ' + (connected ? 'NORMAL OPERATION' : 'DEGRADED LINK');
    document.getElementById('networkScenario').innerHTML = svg(connected ? 'radio' : 'cloud') + (connected ? ' Run outage simulation' : ' Restore primary link');
    document.getElementById('outboxCount').textContent = String(queued).padStart(2, '0');
    document.getElementById('outboxStatus').textContent = queued ? (connected ? 'Route available' : 'Ready to relay') : 'Outbox is clear';
    document.getElementById('outboxSubstatus').textContent = queued ? queued + ' report' + (queued === 1 ? '' : 's') + (connected ? ' ready to send' : ' waiting for a path') : 'All captured reports acknowledged';
    document.getElementById('outboxProgress').style.width = queued ? Math.max(14, 100 - queued * 19) + '%' : '100%';
    document.getElementById('offlineBanner').classList.toggle('banner-degraded', !connected);
    document.querySelector('#offlineBanner strong').textContent = connected ? 'Offline-first capture is on' : 'No internet route right now';
    document.querySelector('#offlineBanner small').textContent = connected ? 'Your report is stored locally before it is sent.' : 'New reports stay on this device and can relay when a path opens.';
    document.getElementById('syncNow').disabled = !connected || queued === 0;
    document.getElementById('syncNow').classList.toggle('button-disabled', !connected || queued === 0);
  }
  function updateStats() {
    const urgent = reports.filter(function (r) { return r.severity === 'critical' || r.severity === 'urgent'; }).length;
    document.getElementById('statCritical').textContent = String(urgent).padStart(2, '0');
    document.getElementById('duplicateStat').textContent = String(reports.filter(function (r) { return r.possibleDuplicateOf; }).length).padStart(2, '0');
  }
  function renderAll() {
    renderQueue(); renderPins(); renderTables(); renderActivity(); renderTrace(); updateNetworkUI(); updateStats();
  }
  function showToast(message, kind) {
    const region = document.getElementById('toastRegion');
    const node = document.createElement('div');
    node.className = 'toast' + (kind === 'error' ? ' error' : '');
    node.innerHTML = svg(kind === 'error' ? 'close' : 'check') + '<span>' + escapeHTML(message) + '</span>';
    region.appendChild(node);
    window.setTimeout(function () { node.style.opacity = '0'; node.style.transform = 'translateY(6px)'; window.setTimeout(function () { node.remove(); }, 220); }, 3400);
  }
  function switchView(name) {
    const valid = ['dashboard', 'report', 'network', 'insights'].indexOf(name) >= 0 ? name : 'dashboard';
    document.querySelectorAll('.view').forEach(function (view) { view.classList.toggle('active', view.id === 'view-' + valid); });
    document.querySelectorAll('.nav-item[data-view]').forEach(function (item) { item.classList.toggle('active', item.dataset.view === valid); });
    const view = document.getElementById('view-' + valid);
    document.getElementById('crumbCurrent').textContent = view ? view.dataset.title : 'SITUATION BOARD';
    document.getElementById('sidebar').classList.remove('open');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function openReport(id) {
    const report = reports.find(function (item) { return item.id === id; });
    if (!report) return;
    mapSelected = report.id; renderPins();
    document.getElementById('modalContent').innerHTML = '<div class="modal-title">' + escapeHTML(reportTitle(report)) + '</div><p class="modal-description">' + escapeHTML(report.summary) + '</p><div class="modal-detail-grid"><div class="modal-detail"><small>REPORT ID</small><strong>' + escapeHTML(reportRef(report)) + '</strong></div><div class="modal-detail"><small>NEED / PRIORITY</small><strong>' + escapeHTML(categoryLabel(report.category)) + ' · ' + escapeHTML(severityLabel(report.severity)) + '</strong></div><div class="modal-detail"><small>LOCATION</small><strong>' + escapeHTML(areaFor(report)) + '</strong></div><div class="modal-detail"><small>RECEIVED / SYNC</small><strong>' + escapeHTML(relativeTime(report.createdAt)) + ' · ' + (report.syncStatus === 'queued' ? 'Queued on device' : 'Synced') + '</strong></div></div><div class="modal-action-row"><small>DEVICE SIGNATURE: ' + escapeHTML(report.signatureType || 'Seeded demo record') + '</small><select class="modal-status-select" id="modalStatus"><option value="open">Needs review</option><option value="acknowledged">Acknowledged</option><option value="assigned">In progress</option><option value="resolved">Resolved</option></select></div>';
    if (report.possibleDuplicateOf) {
      const duplicate = document.createElement('div'); duplicate.className = 'duplicate-notice'; duplicate.innerHTML = '<strong>Possible duplicate</strong><span>Another water report from this nearby location is awaiting review.</span>'; document.getElementById('modalContent').appendChild(duplicate);
    }
    document.getElementById('modalStatus').value = report.status;
    document.getElementById('reportModal').hidden = false;
    document.getElementById('modalStatus').onchange = async function (event) {
      report.status = event.target.value;
      await storePut(report); renderAll(); showToast('Report status updated to ' + statusNames[report.status] + '.');
    };
  }
  function possibleDuplicate(report) {
    return reports.find(function (other) {
      if (other.status === 'resolved' || other.category !== report.category) return false;
      const distance = Math.sqrt(Math.pow(Number(other.x || 50) - Number(report.x || 50), 2) + Math.pow(Number(other.y || 50) - Number(report.y || 50), 2));
      const age = Math.abs(Number(other.createdAt) - Number(report.createdAt));
      return distance <= 9 && age <= 45 * 60 * 1000;
    });
  }
  async function syncOutbox() {
    if (!isConnected()) { showToast('No uplink available. Reports remain safely on this device.', 'error'); return; }
    const pending = reports.filter(function (r) { return r.syncStatus === 'queued'; });
    if (!pending.length) { showToast('Your outbox is already clear.'); return; }
    const button = document.getElementById('syncNow');
    if (button) { button.disabled = true; button.innerHTML = svg('radio') + ' Relaying reports…'; }
    let sent = 0;
    for (const report of pending) {
      const valid = await verifyReport(report);
      if (!valid) { showToast(reportRef(report) + ' failed signature verification.', 'error'); continue; }
      await new Promise(function (resolve) { window.setTimeout(resolve, 380); });
      report.syncStatus = 'synced'; report.syncedAt = Date.now();
      await storePut(report); sent += 1;
      traceEvents.unshift({ title: reportRef(report) + ' · ' + reportTitle(report), detail: 'Mesh relay · Acknowledged · Just now', state: 'delivered' });
      reports = reports.map(function (item) { return item.id === report.id ? report : item; });
      renderAll();
    }
    if (button) { button.innerHTML = svg('radio') + ' Sync outbox now'; }
    if (sent) {
      activityEvents.unshift({ type: 'relay', text: '<strong>' + sent + ' queued report' + (sent === 1 ? '' : 's') + ' relayed</strong> to command', time: 'Just now' });
      renderAll(); showToast(sent + ' report' + (sent === 1 ? '' : 's') + ' received by the response desk.');
    }
  }
  async function setOutage(value) {
    demoOffline = Boolean(value);
    saveStorage('fieldline-outage', String(demoOffline));
    renderAll();
    if (demoOffline) showToast('Primary uplink interrupted. Local capture is still available.', 'error');
    else { showToast('Primary link restored. Checking the outbox…'); await syncOutbox(); }
  }
  function addActivity(text, type) {
    activityEvents.unshift({ type: type || 'incoming', text: text, time: 'Just now' });
    activityEvents = activityEvents.slice(0, 4);
  }
  async function submitReport(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const location = document.getElementById('reportLocation').value;
    const pos = locationMap[location] || locationMap['Northbank Clinic'];
    const report = {
      id: uniqueId(), ref: 'RF-' + String(2842 + reports.filter(function (r) { return !r.demo; }).length).padStart(4, '0'),
      category: document.getElementById('reportCategory').value,
      severity: form.querySelector('input[name="severity"]:checked').value,
      summary: document.getElementById('reportSummary').value.trim(), location: location,
      reporter: document.getElementById('reporterName').value.trim() || 'Field volunteer',
      lat: pos.lat, lng: pos.lng, x: pos.x + Math.random() * 5 - 2.5, y: pos.y + Math.random() * 5 - 2.5,
      createdAt: Date.now(), status: 'open', syncStatus: 'queued', accessRisk: false
    };
    report.possibleDuplicateOf = possibleDuplicate(report) ? possibleDuplicate(report).id : null;
    await signReport(report);
    await storePut(report);
    reports.unshift(report);
    addActivity('<strong>' + escapeHTML(reportRef(report)) + ' saved on device</strong> · ' + escapeHTML(categoryLabel(report.category)), 'incoming');
    traceEvents.unshift({ title: reportRef(report) + ' · ' + reportTitle(report), detail: (isConnected() ? 'Local outbox · Waiting for acknowledgment' : 'Device outbox · Link unavailable') + ' · Just now', state: 'waiting' });
    renderAll();
    const duplicateNote = report.possibleDuplicateOf ? ' Similar report flagged for review.' : '';
    if (isConnected()) {
      showToast(reportRef(report) + ' saved with a signed envelope.' + duplicateNote);
      window.setTimeout(function () { syncOutbox(); }, 500);
    } else showToast(reportRef(report) + ' saved locally. It will relay when a path opens.' + duplicateNote);
    form.reset();
    document.getElementById('reporterName').value = 'Northbank crew';
    document.getElementById('charCount').textContent = '0 / 280';
    document.querySelectorAll('.severity-choice').forEach(function (choice) { choice.classList.toggle('selected', choice.querySelector('input').checked); });
    document.getElementById('reportLocation').value = 'Northbank Clinic';
    updateLocationLabel();
  }
  function updateLocationLabel() {
    const name = document.getElementById('reportLocation').value;
    const pos = locationMap[name] || locationMap['Northbank Clinic'];
    document.getElementById('locationName').textContent = name + ', Riverbend';
    document.getElementById('coordinates').innerHTML = pos.lat.toFixed(4) + '° N · ' + pos.lng.toFixed(4) + '° E <b>· GPS estimate</b>';
  }
  function setUpVoice() {
    const button = document.getElementById('voiceButton');
    const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Speech) { button.addEventListener('click', function () { showToast('Speech input is not available in this browser. Type the report instead.', 'error'); }); return; }
    button.addEventListener('click', function () {
      const recognition = new Speech(); recognition.lang = 'en-IN'; recognition.interimResults = false; recognition.maxAlternatives = 1;
      button.classList.add('listening'); button.innerHTML = svg('mic') + '<span>Listening</span>';
      recognition.onresult = function (event) { const text = event.results[0][0].transcript; const input = document.getElementById('reportSummary'); input.value = (input.value ? input.value + ' ' : '') + text; input.dispatchEvent(new Event('input')); };
      recognition.onerror = function () { showToast('Voice capture ended. You can type or try again.', 'error'); };
      recognition.onend = function () { button.classList.remove('listening'); button.innerHTML = svg('mic') + '<span>Voice</span>'; };
      try { recognition.start(); } catch (_) { button.classList.remove('listening'); }
    });
  }
  function attachListeners() {
    document.querySelectorAll('[data-view]').forEach(function (button) { button.addEventListener('click', function () { switchView(button.dataset.view); }); });
    document.getElementById('networkToggle').addEventListener('click', function () { setOutage(!demoOffline); });
    document.getElementById('networkScenario').addEventListener('click', function () { setOutage(!demoOffline); });
    document.getElementById('reportForm').addEventListener('submit', submitReport);
    document.getElementById('reportLocation').addEventListener('change', updateLocationLabel);
    document.getElementById('reportSummary').addEventListener('input', function (event) { document.getElementById('charCount').textContent = event.target.value.length + ' / 280'; });
    document.querySelectorAll('.severity-choice input').forEach(function (input) { input.addEventListener('change', function () { document.querySelectorAll('.severity-choice').forEach(function (item) { item.classList.toggle('selected', item.querySelector('input').checked); }); }); });
    document.getElementById('syncNow').addEventListener('click', syncOutbox);
    document.querySelectorAll('.queue-tab').forEach(function (tab) { tab.addEventListener('click', function () { activeFilter = tab.dataset.filter; document.querySelectorAll('.queue-tab').forEach(function (item) { item.classList.toggle('active', item === tab); }); renderQueue(); }); });
    document.getElementById('reportRows').addEventListener('click', function (event) { const row = event.target.closest('[data-report-id]'); if (row) openReport(row.dataset.reportId); });
    document.getElementById('insightRows').addEventListener('click', function (event) { const row = event.target.closest('[data-report-id]'); if (row) openReport(row.dataset.reportId); });
    document.getElementById('queueList').addEventListener('click', function (event) { const row = event.target.closest('[data-report-id]'); if (row) openReport(row.dataset.reportId); });
    document.getElementById('mapPins').addEventListener('click', function (event) { const pin = event.target.closest('[data-report-id]'); if (pin) openReport(pin.dataset.reportId); });
    document.getElementById('globalSearch').addEventListener('input', function (event) { searchTerm = event.target.value; renderQueue(); renderTables(); });
    document.getElementById('insightSearch').addEventListener('input', function (event) { searchTerm = event.target.value; renderTables(); });
    document.getElementById('reportFilter').addEventListener('click', function () {
      const cats = ['all', 'medical', 'water', 'rescue', 'shelter', 'infrastructure'];
      categoryFilter = cats[(cats.indexOf(categoryFilter) + 1) % cats.length];
      document.getElementById('reportFilter').innerHTML = (categoryFilter === 'all' ? 'All categories' : categoryLabel(categoryFilter)) + ' <span>⌄</span>';
      renderTables();
    });
    document.getElementById('modalClose').addEventListener('click', function () { document.getElementById('reportModal').hidden = true; });
    document.getElementById('reportModal').addEventListener('click', function (event) { if (event.target.id === 'reportModal') event.currentTarget.hidden = true; });
    document.addEventListener('keydown', function (event) { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); document.getElementById('globalSearch').focus(); } if (event.key === 'Escape') document.getElementById('reportModal').hidden = true; if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && document.getElementById('view-report').classList.contains('active')) document.getElementById('reportForm').requestSubmit(); });
    document.getElementById('fitMap').addEventListener('click', function () { showToast('Map centered on all active response areas.'); });
    document.getElementById('mapLayerButton').addEventListener('click', function (event) { const button = event.currentTarget; const flood = button.textContent.indexOf('Flood') >= 0; button.innerHTML = (flood ? 'Report density' : 'Flood impact') + ' <span>⌄</span>'; document.querySelector('.map-label-flood').style.opacity = flood ? '.25' : '1'; showToast(flood ? 'Showing report density layer.' : 'Showing flood impact layer.'); });
    document.getElementById('gpsButton').addEventListener('click', function () {
      if (!navigator.geolocation) { showToast('GPS is unavailable here. Using the selected landmark estimate.', 'error'); return; }
      navigator.geolocation.getCurrentPosition(function (position) { document.getElementById('coordinates').innerHTML = position.coords.latitude.toFixed(4) + '° N · ' + position.coords.longitude.toFixed(4) + '° E <b>· GPS location</b>'; showToast('Location refreshed for this report.'); }, function () { showToast('Location permission unavailable. Landmark estimate retained.', 'error'); }, { timeout: 4500, maximumAge: 60000 });
    });
    document.getElementById('mobileMenu').addEventListener('click', function () { document.getElementById('sidebar').classList.toggle('open'); });
    window.addEventListener('online', function () { if (!demoOffline) syncOutbox(); updateNetworkUI(); });
    window.addEventListener('offline', updateNetworkUI);
    setUpVoice();
  }
  async function init() {
    db = await openDatabase();
    await seedIfEmpty();
    document.getElementById('currentDateLabel').textContent = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'short', day: 'numeric' }).format(new Date()) + ' · Response window active';
    document.getElementById('lastUpdated').textContent = 'just now';
    attachListeners();
    updateLocationLabel();
    renderAll();
    if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) navigator.serviceWorker.register('./sw.js').catch(function () {});
    if (isConnected() && reports.some(function (r) { return r.syncStatus === 'queued'; })) window.setTimeout(syncOutbox, 1400);
  }
  init();
}());
