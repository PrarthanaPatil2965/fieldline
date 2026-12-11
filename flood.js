(function () {
  'use strict';

  // Flood early-warning view. All levels, rates, ETAs and alerts come from the
  // server (/api/flood/state); this file only draws them.
  const API = './api/flood';
  const LEVEL_LABEL = { normal: 'Normal', watch: 'Watch', warning: 'Warning', danger: 'Danger' };
  const HEALTH_LABEL = { ok: 'Reporting', offline: 'Offline', stuck: 'Stuck reading' };
  let state = null;
  let following = true; // track the newest reading unless the user is replaying
  let playTimer = null;
  let fetchSeq = 0;

  function $(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function hhmm(ts) { return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
  function auth() { return window.FieldlineAuth; }
  function toast(msg, kind) { if (auth()) auth().toast(msg, kind); }
  function etaText(eta) { return eta == null ? 'Not rising' : eta === 0 ? 'At danger now' : eta < 60 ? eta + ' min' : Math.floor(eta / 60) + ' h ' + (eta % 60) + ' min'; }

  async function load(step) {
    const seq = ++fetchSeq;
    try {
      const res = await fetch(API + '/state' + (step == null ? '' : '?step=' + step), { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (seq !== fetchSeq) return; // a newer request already answered
      state = data;
      render();
    } catch (_) {
      $('sensorGrid').innerHTML = '<div class="empty-state">Flood service unreachable. Start the server with <code>npm start</code>.</div>';
    }
  }

  function chart(sensor) {
    const W = 300, H = 112, P = 4;
    const tl = state.timeline;
    const t0 = tl[0], t1 = tl[tl.length - 1];
    const th = sensor.thresholds;
    const vals = sensor.series.map(function (p) { return p.raw; }).filter(function (v) { return v != null; });
    const lo = Math.min.apply(null, vals.concat([th.watch - 1.2]));
    const hi = Math.max.apply(null, vals.concat([th.danger + 0.4]));
    const x = function (ts) { return P + (ts - t0) / Math.max(1, t1 - t0) * (W - 2 * P); };
    const y = function (v) { return H - P - (v - lo) / (hi - lo) * (H - 2 * P); };
    let out = '<svg class="sensor-chart" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none" role="img" aria-label="Water level trend for ' + esc(sensor.name) + '">';
    [['watch', '#e3b04b'], ['warning', '#e68b52'], ['danger', '#d85c50']].forEach(function (pair) {
      out += '<line x1="0" x2="' + W + '" y1="' + y(th[pair[0]]).toFixed(1) + '" y2="' + y(th[pair[0]]).toFixed(1) + '" stroke="' + pair[1] + '" stroke-dasharray="4 3" stroke-width="1"/>';
    });
    sensor.series.forEach(function (p) {
      if (p.raw == null) return;
      if (p.rejected) out += '<path d="M' + (x(p.ts) - 3) + ' ' + (y(p.raw) - 3) + 'l6 6m0 -6l-6 6" stroke="#d85c50" stroke-width="1.5"/>';
      else out += '<circle cx="' + x(p.ts).toFixed(1) + '" cy="' + y(p.raw).toFixed(1) + '" r="1.3" fill="#a9b6ae"/>';
    });
    const pts = sensor.series.filter(function (p) { return p.smoothed != null; }).map(function (p) { return x(p.ts).toFixed(1) + ',' + y(p.smoothed).toFixed(1); });
    if (pts.length) out += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="#1d715d" stroke-width="2" stroke-linejoin="round"/>';
    out += '<line x1="' + x(state.cursorTs).toFixed(1) + '" x2="' + x(state.cursorTs).toFixed(1) + '" y1="0" y2="' + H + '" stroke="#13252b" stroke-width="1" opacity=".35"/>';
    return out + '</svg>';
  }

  function render() {
    if (!state || !state.sensors.length) return;
    const sum = state.summary;
    $('replaySlider').max = String(state.timeline.length - 1);
    $('replaySlider').value = String(state.step);
    $('replayTime').textContent = hhmm(state.cursorTs) + (state.step === state.timeline.length - 1 ? ' · latest' : ' · replay');
    $('floodClock').textContent = 'Showing ' + hhmm(state.cursorTs) + ' · scenario: ' + (state.scenario === 'flood' ? 'rapid-rise flood' : 'normal day') + (state.faults ? ' with faulty sensors' : '');
    $('floodBanner').className = 'level-banner level-' + sum.worstLevel;
    $('floodBanner').textContent = 'Highest level: ' + LEVEL_LABEL[sum.worstLevel].toUpperCase() + ' · ' + sum.worstSensor;
    document.querySelectorAll('#scenarioButtons [data-scenario]').forEach(function (b) {
      b.classList.toggle('active', b.dataset.scenario === state.scenario && (b.dataset.faults === '1') === Boolean(state.faults));
    });

    $('sensorGrid').innerHTML = state.sensors.map(function (s) {
      const c = s.current;
      const rate = c.rateCmH == null ? '—' : (c.rateCmH > 0 ? '+' : '') + c.rateCmH.toFixed(0) + ' cm/h';
      return '<article class="panel sensor-card level-' + c.level + '">' +
        '<div class="sensor-head"><div><div class="panel-kicker">' + esc(s.id) + ' · KM ' + s.riverKm + '</div><h3>' + esc(s.name) + '</h3></div><span class="level-chip level-' + c.level + '">' + LEVEL_LABEL[c.level].toUpperCase() + '</span></div>' +
        chart(s) +
        '<div class="sensor-stats"><div><small>LEVEL (SMOOTHED)</small><strong>' + (c.smoothed == null ? '—' : c.smoothed.toFixed(2) + ' m') + '</strong></div><div><small>RATE OF RISE</small><strong>' + rate + '</strong></div><div><small>TIME TO DANGER</small><strong>' + etaText(c.etaMin) + '</strong></div><div><small>RAIN</small><strong>' + (c.rain == null ? '—' : c.rain.toFixed(0) + ' mm/h') + '</strong></div></div>' +
        '<div class="sensor-thresholds">Watch ' + s.thresholds.watch.toFixed(1) + ' m · Warning ' + s.thresholds.warning.toFixed(1) + ' m · Danger ' + s.thresholds.danger.toFixed(1) + ' m</div>' +
        '<div class="sensor-why ' + (c.health === 'ok' ? '' : 'unreliable') + '"><b>' + (c.health === 'ok' ? 'Why: ' : HEALTH_LABEL[c.health] + ': ') + '</b>' + esc(c.reasons.join('; ')) + '</div>' +
        '</article>';
    }).join('');

    const hideInfo = $('hideInfo').checked;
    const alerts = state.alerts.filter(function (a) { return !(hideInfo && a.kind === 'spike'); });
    $('alertCount').textContent = String(sum.unacknowledged).padStart(2, '0');
    $('alertRows').innerHTML = alerts.length ? alerts.map(function (a) {
      const ack = a.ack ? '<span class="ack-done" title="' + esc('by ' + a.ack.by) + '">✓ Acknowledged</span>' : (a.kind === 'spike' || a.level === 'normal' ? '' : '<button type="button" class="link-button" data-ack="' + esc(a.key) + '">Acknowledge</button>');
      return '<tr class="alert-row kind-' + a.kind + '"><td>' + hhmm(a.ts) + '</td><td>' + esc(a.sensor) + '</td><td><span class="level-chip level-' + a.level + '">' + (a.kind === 'level' ? LEVEL_LABEL[a.level].toUpperCase() : a.kind.toUpperCase()) + '</span></td><td class="alert-msg">' + esc(a.message) + '<small>' + a.message.length + '/160</small></td><td class="alert-reason">' + esc(a.reason) + '</td><td>' + ack + '</td></tr>';
    }).join('') : '<tr><td colspan="6"><div class="empty-state">No alerts yet. All gauges are normal and steady.</div></td></tr>';

    const r = state.rules;
    $('rulesList').innerHTML = [
      '<b>Clean:</b> ignore a reading more than ' + r.spikeM + ' m from the median of the previous 3 (sensor glitch).',
      '<b>Smooth:</b> average the last ' + r.smoothReadings + ' readings (30 min).',
      '<b>Rate:</b> slope of the smoothed level over ' + r.rateWindowMin + ' min, in cm/h.',
      '<b>Time to danger:</b> (danger level − level) ÷ rate.',
      '<b class="t-danger">Danger:</b> level ≥ danger mark.',
      '<b class="t-warning">Warning:</b> level ≥ warning mark, or danger expected within ' + r.etaWarningMin + ' min.',
      '<b class="t-watch">Watch:</b> level ≥ watch mark, rising ≥ ' + r.rateWatchCmH + ' cm/h, danger within ' + r.etaWatchMin + ' min, or rain ≥ ' + r.rainWatchMmH + ' mm/h.',
      '<b>No flapping:</b> a level drops only after ' + r.clearReadings + ' lower readings in a row.',
      '<b>Faulty sensor:</b> no data for ' + r.offlineMin + ' min = offline; identical readings for ' + r.stuckMin + ' min = stuck. It keeps its last level, or one below the sensor upstream if that is higher.'
    ].map(function (t) { return '<li>' + t + '</li>'; }).join('');

    const sel = $('readingSensor');
    if (!sel.options.length) sel.innerHTML = state.sensors.map(function (s) { return '<option value="' + esc(s.id) + '">' + esc(s.id + ' · ' + s.name) + '</option>'; }).join('');

    // Situation board strip + nav badge
    const strip = $('floodStrip');
    if (strip) {
      strip.className = 'alert-strip flood-strip level-' + sum.worstLevel;
      const top = state.alerts.find(function (a) { return a.kind === 'level' && a.sensorId === sum.worstSensorId; });
      $('floodStripTitle').textContent = sum.worstLevel === 'normal' ? 'All river gauges normal' : LEVEL_LABEL[sum.worstLevel] + ' at ' + sum.worstSensor;
      $('floodStripDetail').textContent = (top ? top.message : 'No active flood alerts.') + (sum.unreliable.length ? ' · Check sensors: ' + sum.unreliable.join(', ') : '');
    }
    $('navFlood').textContent = LEVEL_LABEL[sum.worstLevel].toUpperCase();
    $('navFlood').className = 'nav-count level-' + sum.worstLevel;
  }

  async function coordinator(path, body, reason) {
    const res = await auth().fetch(API + path, { method: 'POST', body: JSON.stringify(body) }, reason);
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok) throw new Error(data.message || data.detail || 'Request failed (' + res.status + ')');
    return data;
  }

  function stopReplay() { if (playTimer) { clearInterval(playTimer); playTimer = null; $('replayPlay').textContent = '▶ Replay'; } }

  function attach() {
    $('scenarioButtons').addEventListener('click', async function (e) {
      const b = e.target.closest('[data-scenario]');
      if (!b) return;
      stopReplay();
      try {
        await coordinator('/scenario', { scenario: b.dataset.scenario, faults: b.dataset.faults === '1' }, 'Switching the simulated scenario is a coordinator action.');
        following = true;
        await load();
        toast('Loaded scenario: ' + b.textContent + '.');
      } catch (err) { toast(err.message, 'error'); }
    });
    $('replaySlider').addEventListener('input', function (e) {
      stopReplay();
      const step = Number(e.target.value);
      following = step === state.timeline.length - 1;
      load(step);
    });
    $('replayLive').addEventListener('click', function () { stopReplay(); following = true; load(); });
    $('replayPlay').addEventListener('click', function () {
      if (playTimer) { stopReplay(); return; }
      following = false;
      let step = state && state.step < state.timeline.length - 1 ? state.step : 0;
      $('replayPlay').textContent = '❚❚ Pause';
      playTimer = setInterval(function () {
        if (!state || step >= state.timeline.length - 1) { stopReplay(); following = true; load(); return; }
        step += 1;
        load(step);
      }, 450);
    });
    $('hideInfo').addEventListener('change', render);
    $('alertRows').addEventListener('click', async function (e) {
      const b = e.target.closest('[data-ack]');
      if (!b) return;
      try { await coordinator('/alerts/ack', { key: b.dataset.ack }, 'Acknowledging alerts is a coordinator action.'); await load(following ? null : state.step); }
      catch (err) { toast(err.message, 'error'); }
    });
    $('readingForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      try {
        await coordinator('/readings', { sensorId: $('readingSensor').value, levelM: Number($('readingLevel').value), rainMmH: Number($('readingRain').value || 0) }, 'Adding gauge readings is a coordinator action.');
        following = true;
        await load();
        toast('Reading added. Levels recalculated.');
      } catch (err) { toast(err.message, 'error'); }
    });
    document.addEventListener('fieldline:auth', function () {
      $('scenarioNote').textContent = auth().signedIn() ? 'Signed in: you can switch scenarios, add readings and acknowledge alerts.' : 'Changing the scenario needs coordinator sign-in.';
    });
    setInterval(function () { if (following && !playTimer) load(); }, 15000);
  }

  function init() { attach(); load(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
}());
