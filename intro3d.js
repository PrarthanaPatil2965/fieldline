// Landing-page 3D story: the same river valley, first without warning, then with Fieldline.
// Loaded as an ES module; Three.js comes from a CDN. If it cannot load, the landing page
// still works and shows the static text.
import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';

const canvas = document.getElementById('introScene');
const intro = document.getElementById('intro');
const stage = canvas && canvas.closest('.stage');
if (canvas && stage) {
  try { start(); } catch (err) { console.warn('3D intro unavailable:', err); }
}

function start() {
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;

  const scene = new THREE.Scene();
  const BG = new THREE.Color('#0e1c1b');
  scene.background = BG;
  scene.fog = new THREE.Fog(BG, 34, 62);
  const camera = new THREE.PerspectiveCamera(36, 2, 0.1, 200);

  const hemi = new THREE.HemisphereLight('#bcd8ff', '#1a2a20', 0.95);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight('#fff1dc', 1.7);
  sun.position.set(-14, 24, 12);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -28, right: 28, top: 22, bottom: -22, near: 1, far: 80 });
  scene.add(sun);

  // ---------- terrain: a river valley with high ground on both banks and a hill ----------
  const riverZ = (x) => 3 * Math.sin(x * 0.18 + 0.5);
  const height = (x, z) => {
    const d = Math.abs(z - riverZ(x));
    const h = 0.045 * Math.pow(d, 1.8) - 0.9 * Math.exp(-d * d / 1.5)
      + 3.2 * Math.exp(-((x - 11) ** 2 + (z + 8) ** 2) / 14)
      + 0.25 * Math.sin(x * 0.7) * Math.cos(z * 0.6);
    return Math.min(h, 4.6);
  };
  const tg = new THREE.PlaneGeometry(110, 80, 170, 120);
  tg.rotateX(-Math.PI / 2);
  const tp = tg.attributes.position, colors = [];
  const cMud = new THREE.Color('#6b5a43'), cLow = new THREE.Color('#3d6a45'), cMid = new THREE.Color('#5c8a4c'), cHigh = new THREE.Color('#a3bb72');
  for (let i = 0; i < tp.count; i += 1) {
    const x = tp.getX(i), z = tp.getZ(i), h = height(x, z);
    tp.setY(i, h);
    const c = h < -0.15 ? cMud.clone() : h < 1 ? cLow.clone().lerp(cMid, Math.max(0, h)) : cMid.clone().lerp(cHigh, Math.min(1, (h - 1) / 2.4));
    colors.push(c.r, c.g, c.b);
  }
  tg.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  tg.computeVertexNormals();
  const terrain = new THREE.Mesh(tg, new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.95 }));
  terrain.receiveShadow = true;
  scene.add(terrain);

  // ---------- water ----------
  const wg = new THREE.PlaneGeometry(110, 80, 80, 56);
  wg.rotateX(-Math.PI / 2);
  const waterMat = new THREE.MeshStandardMaterial({ color: '#2a9fc0', transparent: true, opacity: 0.84, roughness: 0.15, metalness: 0.15, flatShading: true });
  const water = new THREE.Mesh(wg, waterMat);
  water.receiveShadow = true;
  scene.add(water);
  const wp = wg.attributes.position;
  const TEAL = new THREE.Color('#2a9fc0'), MUD = new THREE.Color('#7a7255');

  // ---------- houses and people ----------
  const bodyGeo = new THREE.BoxGeometry(0.95, 0.72, 0.85);
  const roofGeo = new THREE.ConeGeometry(0.78, 0.55, 4);
  roofGeo.rotateY(Math.PI / 4);
  const personGeo = new THREE.CapsuleGeometry(0.11, 0.24, 4, 8);
  const ringGeo = new THREE.RingGeometry(0.85, 1.02, 40);
  const pingGeo = new THREE.OctahedronGeometry(0.2);
  const houses = [];
  let k = 0;
  for (let x = -18; x <= 16; x += 2.5) {
    for (const s of [1, -1]) {
      k += 1;
      if (k % 3 === 0) continue;
      const z = riverZ(x) + s * (3.4 + ((k * 7) % 5) * 0.38);
      if (x > 7 && z < -4) continue;
      const y = height(x, z);
      const g = new THREE.Group();
      const body = new THREE.Mesh(bodyGeo, new THREE.MeshStandardMaterial({ color: '#ece6d8', roughness: 0.8 }));
      body.position.y = 0.36; body.castShadow = body.receiveShadow = true;
      const roof = new THREE.Mesh(roofGeo, new THREE.MeshStandardMaterial({ color: k % 2 ? '#c4673f' : '#a9573a', roughness: 0.7, flatShading: true }));
      roof.position.y = 0.99; roof.castShadow = true;
      g.add(body, roof);
      g.position.set(x, y, z);
      g.rotation.y = (k % 5) * 0.3;
      scene.add(g);
      const ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: '#ff5a4a', transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
      ring.rotation.x = -Math.PI / 2;
      scene.add(ring);
      const ping = new THREE.Mesh(pingGeo, new THREE.MeshBasicMaterial({ color: '#d8f078' }));
      ping.visible = false;
      scene.add(ping);
      const people = [0, 1].map((j) => {
        const mesh = new THREE.Mesh(personGeo, new THREE.MeshStandardMaterial({ color: '#f4f1ea', roughness: 0.6 }));
        mesh.castShadow = true;
        scene.add(mesh);
        const sz = riverZ(x) + s * (9.5 + j * 0.7);
        return { mesh, j, home: new THREE.Vector3(x + (j ? 0.75 : -0.75), 0, z + s * 0.75), safe: new THREE.Vector3(x + (j ? 0.5 : -0.5), 0, sz) };
      });
      houses.push({ x, y, z, body, ring, ping, people });
    }
  }

  // ---------- river gauges ----------
  const gauges = [-12, -1, 8].map((x) => {
    const z = riverZ(x);
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 3.4, 8), new THREE.MeshStandardMaterial({ color: '#cfd8d4', metalness: 0.4, roughness: 0.4 }));
    pole.position.set(x, 0.85, z); pole.castShadow = true;
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.28, 18, 12), new THREE.MeshStandardMaterial({ color: '#4a5550', emissive: '#000000', emissiveIntensity: 1.8 }));
    cap.position.set(x, 2.65, z);
    const glow = new THREE.PointLight('#ffffff', 0, 7);
    glow.position.set(x, 2.8, z);
    const waves = [0, 1, 2].map(() => {
      const w = new THREE.Mesh(new THREE.RingGeometry(0.95, 1.05, 72), new THREE.MeshBasicMaterial({ color: '#d8f078', transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false }));
      w.rotation.x = -Math.PI / 2; w.position.set(x, 1.6, z);
      scene.add(w);
      return w;
    });
    scene.add(pole, cap, glow);
    return { x, z, cap, glow, waves };
  });

  // ---------- rain and clouds ----------
  const RN = 2000, rp = new Float32Array(RN * 6);
  for (let i = 0; i < RN; i += 1) {
    const x = Math.random() * 56 - 28, y = Math.random() * 18, z = Math.random() * 40 - 20;
    rp.set([x, y, z, x + 0.05, y + 0.5, z], i * 6);
  }
  const rainGeo = new THREE.BufferGeometry();
  rainGeo.setAttribute('position', new THREE.BufferAttribute(rp, 3));
  const rainMat = new THREE.LineBasicMaterial({ color: '#a9c6d6', transparent: true, opacity: 0 });
  scene.add(new THREE.LineSegments(rainGeo, rainMat));
  const cloudMat = new THREE.MeshStandardMaterial({ color: '#8b979a', flatShading: true, roughness: 1, transparent: true, opacity: 0.92 });
  const clouds = [];
  for (let i = 0; i < 9; i += 1) {
    const c = new THREE.Group();
    for (let j = 0; j < 4; j += 1) {
      const puff = new THREE.Mesh(new THREE.DodecahedronGeometry(1.2 + Math.random() * 0.9), cloudMat);
      puff.position.set(j * 1.4 - 2, Math.random() * 0.5, Math.random() * 1.2);
      puff.scale.y = 0.6;
      c.add(puff);
    }
    c.position.set(i * 7 - 30, 10 + Math.random() * 1.5, -14 - Math.random() * 5);
    clouds.push(c);
    scene.add(c);
  }

  // ---------- story ----------
  const T = 20, ALERT_T = 6.5, WAVE_SPEED = 9;
  const STORY = {
    without: [
      [0, 'Heavy rain upstream overnight.'],
      [3.5, 'The river starts rising fast. Gauge readings exist, but nobody is watching them.'],
      [8.5, 'Water reaches the first homes. The flood itself is the first warning.'],
      [13, 'Families climb onto roofs. Rescuers only learn where people are from phone calls.']
    ],
    with: [
      [0, 'Heavy rain upstream. Fieldline gauges report every 10 minutes.'],
      [4.5, 'Fieldline spots the rise: +57 cm/h at Northbank Bridge, danger in about 73 min.'],
      [6.5, 'Alert sent by SMS in English, हिंदी and मराठी, with retries on a weak network.'],
      [9, 'Residents move to high ground before the water arrives.'],
      [14, 'Coordinators see gauges and field reports on one board and send help where it is needed.']
    ]
  };
  const $ = (id) => document.getElementById(id);
  let mode = 'without', t0 = performance.now(), auto = true, lastCaption = '';
  function setMode(next, manual) {
    mode = next; t0 = performance.now();
    if (manual) auto = false;
    stage.dataset.mode = mode;
    stage.querySelectorAll('[data-stage-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.stageMode === mode)));
  }
  stage.querySelectorAll('[data-stage-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.stageMode, true)));
  const replay = $('stageReplay');
  if (replay) replay.addEventListener('click', () => setMode(mode, true));
  setMode('without');

  const smooth = (a, b, v) => { const u = Math.min(1, Math.max(0, (v - a) / (b - a))); return u * u * (3 - 2 * u); };
  const LEVEL = [['#5ad19a', -0.1], ['#f2c14e', 0.35], ['#f08a4b', 0.75], ['#ff5a4a', Infinity]];
  const gaugeColor = (w) => new THREE.Color(LEVEL.find((l) => w < l[1])[0]);
  const mid = gauges[1];
  houses.forEach((h) => { h.alertAt = ALERT_T + Math.hypot(h.x - mid.x, h.z - mid.z) / WAVE_SPEED; });

  let mx = 0, my = 0, flash = 0, last = performance.now();
  stage.addEventListener('pointermove', (e) => {
    const r = stage.getBoundingClientRect();
    mx = (e.clientX - r.left) / r.width - 0.5; my = (e.clientY - r.top) / r.height - 0.5;
  });

  function resize() {
    const w = stage.clientWidth, h = canvas.clientHeight || stage.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    if (w > 900) camera.setViewOffset(w, h, -w * 0.2, 0, w, h); else camera.clearViewOffset();
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(stage);
  resize();
  stage.classList.add('has-3d');

  function frame(now) {
    requestAnimationFrame(frame);
    if (intro && intro.hidden) { last = now; return; }
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    let t = Math.max(0, (now - t0) / 1000);
    if (t > T) { setMode(auto ? (mode === 'without' ? 'with' : 'without') : mode); t = 0; }
    const withFL = mode === 'with';
    const rainK = smooth(0, 2, t) * (1 - 0.6 * smooth(16, 20, t));
    const W = -0.45 + 2.15 * smooth(3.5, 15, t);
    const clock = now / 1000;

    // camera
    const ang = 0.32 + (reduceMotion ? 0 : 0.16 * Math.sin(clock * 0.07)) + mx * 0.18;
    camera.position.set(Math.sin(ang) * 30, 15.5 - my * 3, Math.cos(ang) * 30);
    camera.lookAt(0, 0.4, 0);

    // water surface
    water.position.y = W;
    for (let i = 0; i < wp.count; i += 1) {
      const x = wp.getX(i), z = wp.getZ(i);
      wp.setY(i, Math.sin(x * 0.6 + clock * 1.6) * 0.05 + Math.cos(z * 0.8 + clock * 1.2) * 0.05);
    }
    wp.needsUpdate = true;
    wg.computeVertexNormals();
    waterMat.color.lerpColors(TEAL, MUD, smooth(0.1, 1.2, W) * 0.75);

    // weather
    rainMat.opacity = 0.45 * rainK;
    for (let i = 0; i < RN; i += 1) {
      const o = i * 6;
      let y = rp[o + 1] - 24 * dt;
      if (y < -1) y += 18;
      rp[o + 1] = y; rp[o + 4] = y + 0.5;
    }
    rainGeo.attributes.position.needsUpdate = true;
    clouds.forEach((c, i) => { c.position.x += dt * (0.4 + i * 0.03); if (c.position.x > 34) c.position.x = -34; });
    cloudMat.color.setRGB(0.55 - rainK * 0.25, 0.6 - rainK * 0.25, 0.62 - rainK * 0.24);
    if (!withFL && rainK > 0.6 && !reduceMotion && Math.random() < 0.006) flash = 1;
    flash *= 0.86;
    hemi.intensity = 0.95 - rainK * 0.25 + flash * 2.4;
    sun.intensity = 1.7 - rainK * 0.85;

    // gauges and alert waves
    gauges.forEach((g) => {
      if (withFL) {
        const c = gaugeColor(t > ALERT_T - 2 ? Math.max(W, 0.36) : W);
        g.cap.material.color.copy(c); g.cap.material.emissive.copy(c); g.glow.color.copy(c);
        g.glow.intensity = 6 + Math.sin(clock * 5) * 2;
      } else {
        g.cap.material.color.set('#4a5550'); g.cap.material.emissive.set('#000000'); g.glow.intensity = 0;
      }
      g.waves.forEach((w, r) => {
        const ph = t - ALERT_T - r * 0.7;
        const on = withFL && ph > 0 && ph < 4.5;
        w.material.opacity = on ? 0.75 * (1 - ph / 4.5) : 0;
        w.scale.setScalar(on ? 1 + ph * WAVE_SPEED : 1);
      });
    });

    // homes and people
    let trapped = 0, safe = 0, total = 0;
    houses.forEach((h) => {
      const flooded = W > h.y + 0.08;
      const alerted = withFL && t >= h.alertAt;
      h.ring.position.set(h.x, Math.max(h.y, W) + 0.06, h.z);
      h.ring.material.color.set(withFL ? '#d8f078' : '#ff5a4a');
      h.ring.material.opacity = !withFL && flooded ? 0.45 + 0.4 * Math.sin(clock * 6) : alerted && t < h.alertAt + 2.5 ? 0.6 : 0;
      h.body.material.color.set(!withFL && flooded ? '#f2b8a8' : '#ece6d8');
      h.ping.visible = alerted && t < h.alertAt + 3.2;
      if (h.ping.visible) { h.ping.position.set(h.x, h.y + 1.8 + Math.sin(clock * 6) * 0.12, h.z); h.ping.rotation.y = clock * 3; }
      h.people.forEach((p) => {
        total += 1;
        const m = p.mesh;
        if (withFL) {
          const startAt = h.alertAt + 0.4 + p.j * 0.3;
          const u = smooth(0, 1, (t - startAt) / 2.6);
          const x = THREE.MathUtils.lerp(p.home.x, p.safe.x, u), z = THREE.MathUtils.lerp(p.home.z, p.safe.z, u);
          const walking = u > 0 && u < 1;
          m.position.set(x, height(x, z) + 0.24 + (walking ? Math.abs(Math.sin(clock * 14)) * 0.08 : 0), z);
          m.material.color.set(u >= 1 ? '#d8f078' : '#f4f1ea');
          if (u >= 1) safe += 1;
        } else if (flooded) {
          m.position.set(h.x + (p.j ? 0.22 : -0.22), h.y + 1.3, h.z);
          m.material.color.set('#ff7a6a');
          trapped += 1;
        } else {
          m.position.set(p.home.x, height(p.home.x, p.home.z) + 0.24, p.home.z);
          m.material.color.set('#f4f1ea');
        }
      });
    });

    // HUD
    const minutes = 6 * 60 + Math.round((t / T) * 180);
    $('stageClock').textContent = String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
    const cap = STORY[mode].filter((s) => t >= s[0]).pop()[1];
    if (cap !== lastCaption) { lastCaption = cap; const el = $('stageCaption'); el.classList.remove('in'); void el.offsetWidth; el.textContent = cap; el.classList.add('in'); }
    $('stageStat').textContent = withFL ? safe + '/' + total : String(trapped);
    $('stageStatLabel').textContent = withFL ? 'people reached high ground before the water' : 'people trapped by rising water';
    $('stageProgress').style.width = (t / T * 100).toFixed(1) + '%';
    $('stageLevel').textContent = withFL ? (W < -0.1 ? 'NORMAL' : W < 0.35 && t < ALERT_T - 2 ? 'WATCH' : W < 0.75 ? 'WARNING' : 'DANGER') : 'NO SYSTEM';
    $('stageLevel').dataset.level = withFL ? (W < -0.1 && t < ALERT_T - 2 ? 'normal' : W < 0.75 ? 'warning' : 'danger') : 'none';

    renderer.render(scene, camera);
  }
  requestAnimationFrame(frame);
}
