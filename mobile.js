(function () {
  'use strict';

  // Resident app: reads /api/flood/state (computed on the server) and draws it.
  const ORDER = ['normal', 'watch', 'warning', 'danger'];
  const COLOR = { normal: '#7fc3aa', watch: '#e8c35a', warning: '#f0925a', danger: '#ff6b5b' };
  const LABEL = { normal: 'Normal', watch: 'Watch', warning: 'Warning', danger: 'Danger' };
  const AREA = { S1: 'Northbank', S2: 'Northbank', S3: 'East Canal', S4: 'Old Market', S5: 'South Ridge' };
  let state = null;
  let selected = null;
  let lang = localStorage.getItem('fieldline:alert-lang') || 'en';

  const $ = function (id) { return document.getElementById(id); };
  const esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  const hhmm = function (ts) { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
  const etaShort = function (m) { return m == null ? '—' : m === 0 ? 'Now' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h ' + (m % 60) + 'm'; };

  // Project gauge coordinates onto the 390×844 map, keeping pins in the area above the sheet.
  function xy(s) { return { x: 150 + (s.lng - 72.8752) / 0.012 * 200, y: 110 + (19.0812 - s.lat) / 0.0118 * 330 }; }

  function smoothPath(pts) {
    let d = 'M' + pts[0].x + ' ' + pts[0].y;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
      d += ' C' + (p1.x + (p2.x - p0.x) / 6).toFixed(1) + ' ' + (p1.y + (p2.y - p0.y) / 6).toFixed(1) + ' ' + (p2.x - (p3.x - p1.x) / 6).toFixed(1) + ' ' + (p2.y - (p3.y - p1.y) / 6).toFixed(1) + ' ' + p2.x.toFixed(1) + ' ' + p2.y.toFixed(1);
    }
    return d;
  }

  function drawMap() {
    const sensors = state.sensors;
    const pts = sensors.map(xy);
    const river = smoothPath([{ x: 95, y: -20 }].concat(pts, [{ x: 420, y: 520 }]));
    let s = '<defs>' +
      '<radialGradient id="bgGlow" cx="60%" cy="25%" r="80%"><stop offset="0" stop-color="#1f2b25"/><stop offset=".6" stop-color="#101814"/><stop offset="1" stop-color="#070b09"/></radialGradient>' +
      '<filter id="blur"><feGaussianBlur stdDeviation="18"/></filter><filter id="glow"><feGaussianBlur stdDeviation="5"/></filter>' +
      ORDER.map(function (l) { return '<radialGradient id="zone-' + l + '"><stop offset="0" stop-color="' + COLOR[l] + '" stop-opacity=".45"/><stop offset="1" stop-color="' + COLOR[l] + '" stop-opacity="0"/></radialGradient>'; }).join('') +
      '</defs>' +
      '<rect width="390" height="844" fill="url(#bgGlow)"/>' +
      '<g filter="url(#blur)" opacity=".55"><ellipse cx="70" cy="300" rx="120" ry="90" fill="#24352a"/><ellipse cx="330" cy="90" rx="110" ry="70" fill="#1e2e27"/><ellipse cx="120" cy="520" rx="140" ry="80" fill="#1b2a22"/><ellipse cx="300" cy="360" rx="70" ry="60" fill="#2a3a2c"/></g>' +
      '<g stroke="#2a3631" stroke-width="1.2" opacity=".8"><path d="M0 160 390 300M0 420 390 250M60 0 20 844M260 0 330 844M0 600 390 520M180 0 120 844"/></g>' +
      '<path d="' + river + '" stroke="#16312f" stroke-width="34" fill="none" stroke-linecap="round"/>' +
      '<path d="' + river + '" stroke="#2c6a64" stroke-width="12" fill="none" stroke-linecap="round" filter="url(#glow)" opacity=".8"/>' +
      '<path d="' + river + '" stroke="#5fb3a6" stroke-width="3" fill="none" stroke-linecap="round" opacity=".7"/>' +
      '<g fill="#7d8d85" font-size="8.5" font-weight="600" letter-spacing="1.8" font-family="-apple-system,Segoe UI,sans-serif"><text x="40" y="128">NORTHBANK</text><text x="300" y="150">EAST CANAL</text><text x="150" y="380">OLD MARKET</text><text x="250" y="470">SOUTH RIDGE</text></g>';
    sensors.forEach(function (sn, i) {
      const p = pts[i], lvl = sn.current.level;
      if (lvl !== 'normal') s += '<circle cx="' + p.x + '" cy="' + p.y + '" r="' + (lvl === 'danger' ? 70 : lvl === 'warning' ? 52 : 36) + '" fill="url(#zone-' + lvl + ')"/>';
    });
    sensors.forEach(function (sn, i) {
      const p = pts[i], lvl = sn.current.level, c = COLOR[lvl], sel = selected === sn.id;
      s += '<g class="pin" tabindex="0" role="button" aria-label="' + esc(sn.name + ': ' + LABEL[lvl]) + '" data-id="' + sn.id + '" transform="translate(' + p.x.toFixed(1) + ' ' + p.y.toFixed(1) + ')">' +
        (ORDER.indexOf(lvl) >= 2 ? '<circle class="pulse" r="14" fill="' + c + '"/>' : '') +
        (sel ? '<circle r="19" fill="none" stroke="#d8f078" stroke-width="2"/>' : '') +
        '<circle r="14" fill="' + c + '" opacity=".25"/><circle r="10" fill="#0b1210" stroke="' + c + '" stroke-width="2.5"/>' +
        '<path d="M-5 1c1.7-1.6 3.3-1.6 5 0s3.3 1.6 5 0" stroke="' + c + '" stroke-width="1.6" fill="none"/>' +
        (sn.current.health !== 'ok' ? '<circle cx="8" cy="-8" r="4" fill="#c58cf0" stroke="#0b1210" stroke-width="1.5"/>' : '') +
        '</g>';
    });
    $('map').innerHTML = s;
  }

  function sensorById(id) { return state.sensors.find(function (s) { return s.id === id; }); }

  function drawCard() {
    const sn = sensorById(selected);
    const c = sn.current, t = sn.thresholds, lvl = c.level;
    let title;
    if (lvl === 'danger') title = 'At danger now';
    else if (c.etaMin != null && c.etaMin <= 180) title = 'Danger in ' + etaShort(c.etaMin);
    else if (lvl === 'normal') title = 'All clear';
    else title = LABEL[lvl] + ' level';
    $('liveCard').className = 'live glass level-' + lvl;
    $('liveTitle').textContent = title;
    const rate = c.rateCmH == null ? '' : ' · ' + (c.rateCmH >= 0 ? 'rising ' : 'falling ') + Math.abs(c.rateCmH).toFixed(0) + ' cm/h';
    $('liveSub').textContent = c.health !== 'ok'
      ? sn.name + ' · sensor ' + c.health + ', last ' + (c.smoothed == null ? '—' : c.smoothed.toFixed(2) + ' m')
      : sn.name + ' · ' + (c.smoothed == null ? '—' : c.smoothed.toFixed(2) + ' m') + rate;
    const lo = t.watch - 1.2;
    const pct = Math.max(0, Math.min(1, ((c.smoothed || lo) - lo) / (t.danger - lo))) * 100;
    $('meterFill').style.width = pct + '%';
    $('meterKnob').style.left = pct + '%';
    const idx = state.sensors.indexOf(sn);
    const next = state.sensors[idx + 1];
    $('liveNext').textContent = next ? 'Next downstream: ' + next.name + ' · ' + LABEL[next.current.level] : 'Last gauge before the outfall';
  }

  function drawList() {
    const q = $('search').value.trim().toLowerCase();
    const rows = state.sensors.slice()
      .filter(function (s) { return !q || (s.name + ' ' + AREA[s.id]).toLowerCase().indexOf(q) >= 0; })
      .sort(function (a, b) { return ORDER.indexOf(b.current.level) - ORDER.indexOf(a.current.level) || (a.current.etaMin == null ? 1e9 : a.current.etaMin) - (b.current.etaMin == null ? 1e9 : b.current.etaMin); });
    $('gaugeList').innerHTML = rows.length ? rows.map(function (s) {
      const c = s.current, lvl = c.level;
      const detail = c.health !== 'ok' ? 'Sensor ' + c.health + ' · check on site' : (c.smoothed == null ? '—' : c.smoothed.toFixed(2) + ' m') + (c.rateCmH == null ? '' : ' · ' + (c.rateCmH >= 0 ? '+' : '') + c.rateCmH.toFixed(0) + ' cm/h');
      return '<li class="row level-' + lvl + (selected === s.id ? ' selected' : '') + (c.health !== 'ok' ? ' unreliable' : '') + '" data-id="' + s.id + '" tabindex="0">' +
        '<span class="ico" style="color:' + COLOR[lvl] + '"><svg viewBox="0 0 24 24"><path d="M4 14c2.7-2.5 5.3-2.5 8 0s5.3 2.5 8 0M4 9c2.7-2.5 5.3-2.5 8 0s5.3 2.5 8 0"/></svg></span>' +
        '<div><b>' + esc(s.name) + '</b><span>' + esc(AREA[s.id] + ' · ' + detail) + '</span></div>' +
        '<div class="eta">' + (lvl === 'danger' ? 'Now' : etaShort(c.etaMin)) + '<small>' + LABEL[lvl].toUpperCase() + '</small></div></li>';
    }).join('') : '<li class="empty">No gauge matches “' + esc(q) + '”.</li>';
  }

  function drawAlerts() {
    const list = state.alerts.filter(function (a) { return a.kind !== 'spike'; }).slice(0, 6);
    $('alertMeta').textContent = state.alerts.length ? 'updated ' + hhmm(state.cursorTs) : '';
    $('alertList').innerHTML = list.length ? list.map(function (a) {
      const text = (a.messages && a.messages[lang]) || a.message;
      return '<li class="alert lv-' + a.level + ' kind-' + a.kind + '"><time>' + hhmm(a.ts) + ' · ' + esc(a.sensor) + '</time><p lang="' + (lang === 'en' ? 'en' : lang + '-IN') + '">' + esc(text) + '</p></li>';
    }).join('') : '<li class="empty">No alerts. All gauges are normal and steady.</li>';
  }

  function drawChrome() {
    const sum = state.summary;
    const checking = sum.unreliable.length;
    $('chipText').textContent = state.sensors.length + ' gauges' + (checking ? ' · ' + checking + ' need checking' : ' nearby');
    $('bellBadge').hidden = ORDER.indexOf(sum.worstLevel) < 2;
    document.querySelectorAll('.lang button').forEach(function (b) { b.classList.toggle('on', b.dataset.lang === lang); });
  }

  function render() {
    if (!state || !state.sensors.length) return;
    if (!selected || !sensorById(selected)) selected = state.summary.worstSensorId;
    drawMap(); drawCard(); drawList(); drawAlerts(); drawChrome();
  }

  async function load() {
    try {
      const res = await fetch('./api/flood/state', { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      state = await res.json();
      render();
    } catch (_) {
      $('liveTitle').textContent = 'Offline';
      $('liveSub').textContent = 'Cannot reach the warning server. Showing the last update if available.';
    }
  }

  function select(id) { selected = id; render(); }

  function attach() {
    $('map').addEventListener('click', function (e) { const g = e.target.closest('.pin'); if (g) select(g.dataset.id); });
    $('map').addEventListener('keydown', function (e) { const g = e.target.closest('.pin'); if (g && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(g.dataset.id); } });
    $('gaugeList').addEventListener('click', function (e) { const r = e.target.closest('.row'); if (r) select(r.dataset.id); });
    $('gaugeList').addEventListener('keydown', function (e) { const r = e.target.closest('.row'); if (r && e.key === 'Enter') select(r.dataset.id); });
    $('search').addEventListener('input', function () { if (state) drawList(); });
    let toastTimer = null;
    function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove('show'); }, 5000); }
    if (window.FieldlineVoice) {
      window.FieldlineVoice.attach($('micBtn'), {
        lang: function () { return ({ en: 'en-IN', hi: 'hi-IN', mr: 'mr-IN' })[lang] || 'en-IN'; },
        state: function (st) { $('micBtn').classList.toggle('on', st !== 'idle'); $('search').placeholder = st === 'idle' ? 'Search your area' : st === 'working' ? 'Transcribing…' : 'Listening… say an area or gauge'; },
        text: function (finalText, interim) { $('search').value = (finalText + ' ' + interim).trim().replace(/[.?!]$/, ''); if (state) drawList(); },
        error: toast
      });
    }
    $('sheetHandle').addEventListener('click', function () { $('sheet').classList.toggle('expanded'); });
    $('gaugeChip').addEventListener('click', function () { $('sheet').classList.add('expanded'); });
    $('bellBtn').addEventListener('click', function () { $('sheet').classList.add('expanded'); $('alertList').scrollIntoView({ behavior: 'smooth', block: 'start' }); });
    $('menuBtn').addEventListener('click', function () { location.href = './'; });
    $('openDesk').addEventListener('click', function () { location.href = './'; });
    document.querySelector('.lang').addEventListener('click', function (e) {
      const b = e.target.closest('[data-lang]');
      if (!b) return;
      lang = b.dataset.lang;
      localStorage.setItem('fieldline:alert-lang', lang);
      if (state) { drawAlerts(); drawChrome(); }
    });
    setInterval(load, 10000);
  }

  attach();
  load();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(function () {});
}());
