// SplatSweep - user interface: navigation, selection tools, filters, saving and exports.
(function () {
  'use strict';
  const M = window.SSMath, F = window.SSFormats, S = window.SSScene, G = window.SSGeoref;
  const $ = (id) => document.getElementById(id);
  const api = window.ss || null;

  const canvas = $('gl'), overlay = $('overlay'), octx = overlay.getContext('2d'), labels = $('labels'), lctx = labels.getContext('2d');
  let R;
  try { R = new window.SSRenderer.SplatRenderer(canvas); } catch (e) { setTimeout(() => alertBox('Graphics problem', e.message), 100); }

  const st = {
    scene: null, file: null, savePath: null, savedVersion: 0,
    tool: 'nav', mode: 'set', camMode: 'orbit',
    cam: { target: [0, 0, 0], dist: 5, yaw: 0.6, pitch: 0.45, fov: 50 * Math.PI / 180 },
    size: 1, gridY: 0, keys: new Set(),
    vol: { shape: 'box', c: [0, 0, 0], half: [1, 1, 1], r: 1, show: true },
    meas: { a: null, b: null }, scale: 1, gcps: [], gcpActive: -1, geo: null,
    lastFilter: null, dirtyFrame: true, frames: 0, fps: 0, lastFpsT: performance.now()
  };
  const prefs = JSON.parse(localStorage.getItem('ss-prefs') || '{}');
  const savePrefs = () => localStorage.setItem('ss-prefs', JSON.stringify(prefs));
  window.__ss = st; // for automated checks

  // ---------------- helpers ----------------
  const fmt = (n) => Number(n).toLocaleString('en-US');
  const fmtM = (v) => (Math.abs(v) < 100 ? v.toFixed(3) : v.toFixed(1)) + ' m';
  const fmtLen = (v) => { const a = Math.abs(v); return a >= 100 ? v.toFixed(1) : a >= 1 ? v.toFixed(3) : a >= 0.01 ? v.toFixed(4) : v.toExponential(2); };
  function toast(msg, ms) { const t = $('toast'); t.textContent = msg; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), ms || 3500); }
  function busy(text, frac) {
    const b = $('busy');
    if (text === false) { b.classList.add('hidden'); $('busyCancel').classList.add('hidden'); return; }
    b.classList.remove('hidden'); $('busyText').textContent = text; $('busyBar').style.width = Math.round((frac || 0) * 100) + '%';
  }
  const frame = () => new Promise((r) => setTimeout(r, 16));
  function hint(text) { $('stHint').textContent = text; }
  function requestRender() { st.dirtyFrame = true; }
  if (R) R.onFrameNeeded = requestRender;

  function alertBox(title, html) {
    showDialog(`<h3>${title}</h3><div class="note" style="font-size:13px;color:var(--text)">${html}</div><div class="actions"><button data-close class="primary">OK</button></div>`);
  }
  function showDialog(html, onReady) {
    $('dialog').innerHTML = html; $('modal').classList.remove('hidden');
    $('dialog').querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeDialog));
    if (onReady) onReady($('dialog'));
  }
  function closeDialog() { $('modal').classList.add('hidden'); $('dialog').innerHTML = ''; }

  // ---------------- camera ----------------
  function eyePos() {
    const c = st.cam;
    return [c.target[0] + c.dist * Math.cos(c.pitch) * Math.sin(c.yaw), c.target[1] + c.dist * Math.sin(c.pitch), c.target[2] + c.dist * Math.cos(c.pitch) * Math.cos(c.yaw)];
  }
  function viewMatrix() { return M.lookAt(eyePos(), st.cam.target, [0, 1, 0]); }
  function modelMatrix() { return st.scene ? M.fromRot3(st.scene.A, st.scene.t) : M.ident(); }
  function projMatrix() {
    const w = canvas.clientWidth || 1, h = canvas.clientHeight || 1;
    const near = Math.max(st.cam.dist * 0.002, st.size * 1e-5), far = st.cam.dist + st.size * 20;
    return M.perspective(st.cam.fov, w / h, near, far);
  }
  function camAxes() {
    const e = eyePos(), t = st.cam.target;
    const f = [t[0] - e[0], t[1] - e[1], t[2] - e[2]]; const lf = Math.hypot(...f); f[0] /= lf; f[1] /= lf; f[2] /= lf;
    let r = [f[1] * 0 - f[2] * 1, f[2] * 0 - f[0] * 0, f[0] * 1 - f[1] * 0]; // f x up(0,1,0)
    r = [-f[2], 0, f[0]]; const lr = Math.hypot(...r) || 1; r = r.map((v) => v / lr);
    const u = [r[1] * f[2] - r[2] * f[1], r[2] * f[0] - r[0] * f[2], r[0] * f[1] - r[1] * f[0]];
    return { f, r, u };
  }
  function frameBounds(b) {
    if (!b) return;
    const c = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
    const rad = Math.max(1e-4, Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2);
    st.cam.target = c; st.cam.dist = rad / Math.sin(st.cam.fov / 2) * 0.9;
    requestRender();
  }
  function resetView() {
    if (!st.scene) return;
    const b = st.scene.bounds('visible', 0.01);
    st.cam.yaw = 0.6; st.cam.pitch = 0.42;
    frameBounds(b);
  }
  function topView() { st.cam.pitch = Math.PI / 2 - 0.0001; st.cam.yaw = 0; requestRender(); }
  // orbit about the eye (fly look) keeps the eye fixed
  function lookAround(dyaw, dpitch) {
    const e = eyePos();
    st.cam.yaw += dyaw; st.cam.pitch = Math.max(-1.55, Math.min(1.55, st.cam.pitch + dpitch));
    const c = st.cam;
    const d = [Math.cos(c.pitch) * Math.sin(c.yaw), Math.sin(c.pitch), Math.cos(c.pitch) * Math.cos(c.yaw)];
    c.target = [e[0] - d[0] * c.dist, e[1] - d[1] * c.dist, e[2] - d[2] * c.dist];
  }

  // ---------------- projection of splat centres ----------------
  // Returns { sx: Float32Array, sy: Float32Array, depth: Float32Array } in CSS pixels for all splats; depth < 0 behind.
  function projectAll() {
    const sc = st.scene; const n = sc.n; const P = sc.data.positions;
    const mvp = M.mul(projMatrix(), M.mul(viewMatrix(), modelMatrix()));
    const w = canvas.clientWidth, h = canvas.clientHeight;
    const sx = new Float32Array(n), sy = new Float32Array(n), dp = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = P[3 * i], y = P[3 * i + 1], z = P[3 * i + 2];
      const cw = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
      if (cw <= 1e-9) { dp[i] = -1; continue; }
      sx[i] = ((mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12]) / cw * 0.5 + 0.5) * w;
      sy[i] = (0.5 - (mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13]) / cw * 0.5) * h;
      dp[i] = cw;
    }
    return { sx, sy, dp, w, h };
  }

  // Applies a screen mask (Uint8ClampedArray alpha of w*h) to the selection.
  function selectByScreenMask(maskAlpha, label) {
    const sc = st.scene; if (!sc) return;
    const pr = projectAll(); const { sx, sy, dp, w, h } = pr; const n = sc.n;
    const hit = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (dp[i] <= 0) continue;
      const x = sx[i] | 0, y = sy[i] | 0;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (maskAlpha[(y * w + x) * 4 + 3] > 127) hit[i] = 1;
    }
    if ($('frontOnly').checked) frontSurface(hit, pr);
    const mode = currentMode();
    const changed = sc.select(hit, mode, label);
    afterChange(changed ? null : 'Nothing there to select.');
  }
  // Keeps only the hits near the nearest opaque splat in each small screen cell.
  function frontSurface(hit, pr) {
    const sc = st.scene; const n = sc.n; const cs = 6; const gw = Math.ceil(pr.w / cs), gh = Math.ceil(pr.h / cs);
    const zbuf = new Float32Array(gw * gh).fill(Infinity); const O = sc.data.opacity; const s = sc.state;
    for (let i = 0; i < n; i++) {
      if (!hit[i] || (s[i] & 6) || O[i] < 0) continue; // opacity > 50%
      const k = ((pr.sy[i] / cs) | 0) * gw + ((pr.sx[i] / cs) | 0);
      if (pr.dp[i] < zbuf[k]) zbuf[k] = pr.dp[i];
    }
    const tol = 0.02 + 3 * st.size / Math.max(st.cam.dist, 1e-9) * 0.002;
    for (let i = 0; i < n; i++) {
      if (!hit[i]) continue;
      const k = ((pr.sy[i] / cs) | 0) * gw + ((pr.sx[i] / cs) | 0);
      if (!(pr.dp[i] <= zbuf[k] * (1 + tol))) hit[i] = 0;
    }
  }
  // Front-most visible splat near a screen point.
  function pickSplat(x, y, radius) {
    const sc = st.scene; if (!sc) return -1;
    const pr = projectAll(); const s = sc.state; const O = sc.data.opacity;
    let best = -1, bd = Infinity; const r2 = radius * radius;
    for (const minOp of [0.3, -Infinity]) {
      for (let i = 0; i < sc.n; i++) {
        if (pr.dp[i] <= 0 || (s[i] & 6)) continue;
        if (minOp > -Infinity && 1 / (1 + Math.exp(-O[i])) < minOp) continue;
        const dx = pr.sx[i] - x, dy = pr.sy[i] - y; if (dx * dx + dy * dy > r2) continue;
        if (pr.dp[i] < bd) { bd = pr.dp[i]; best = i; }
      }
      if (best >= 0) break;
    }
    return best;
  }
  const currentMode = () => (st.modKey === 'add' ? 'add' : st.modKey === 'remove' ? 'remove' : st.mode);

  // ---------------- overlays ----------------
  function overlays() {
    const under = [], over = [];
    if (st.scene && $('showGrid').checked) {
      const b = st.gridBounds; if (b) {
        const ext = Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]) * 0.75;
        const step = Math.pow(10, Math.floor(Math.log10(Math.max(ext, 1e-9) / 5)));
        const cx = Math.round(((b.min[0] + b.max[0]) / 2) / step) * step, cz = Math.round(((b.min[2] + b.max[2]) / 2) / step) * step;
        const nlines = Math.ceil(ext / step);
        for (let k = -nlines; k <= nlines; k++) {
          const a = k % 5 === 0 ? 0.28 : 0.12;
          under.push([cx + k * step, st.gridY, cz - nlines * step, cx + k * step, st.gridY, cz + nlines * step, 0.6, 0.65, 0.7, a]);
          under.push([cx - nlines * step, st.gridY, cz + k * step, cx + nlines * step, st.gridY, cz + k * step, 0.6, 0.65, 0.7, a]);
        }
      }
    }
    if (st.scene && st.vol.show) {
      const v = st.vol; const col = [1, 0.62, 0.2, 0.9];
      if (v.shape === 'box') {
        const c = v.c, h = v.half; const P = [];
        for (let i = 0; i < 8; i++) P.push([c[0] + (i & 1 ? h[0] : -h[0]), c[1] + (i & 2 ? h[1] : -h[1]), c[2] + (i & 4 ? h[2] : -h[2])]);
        for (const [a, b] of [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]]) over.push([...P[a], ...P[b], ...col]);
      } else {
        const c = v.c, r = v.r, N = 64;
        for (let ax = 0; ax < 3; ax++) for (let k = 0; k < N; k++) {
          const a0 = k / N * 2 * Math.PI, a1 = (k + 1) / N * 2 * Math.PI;
          const pt = (a) => { const p = [0, 0, 0]; p[(ax + 1) % 3] = Math.cos(a) * r; p[(ax + 2) % 3] = Math.sin(a) * r; return [c[0] + p[0], c[1] + p[1], c[2] + p[2]]; };
          over.push([...pt(a0), ...pt(a1), ...col]);
        }
      }
    }
    if (st.scene) st.gcps.forEach((g, i) => {
      if (!g.model) return;
      const p = st.scene.toDisplay(g.model); const d = st.size * 0.012;
      const col = i === st.gcpActive ? [1, 0.78, 0.1, 1] : [1, 0.35, 0.85, 1];
      for (let k = 0; k < 3; k++) { const q1 = p.slice(), q2 = p.slice(); q1[k] -= d; q2[k] += d; over.push([...q1, ...q2, ...col]); }
    });
    if (st.meas.a) {
      const a = st.meas.a, b = st.meas.b || st.meas.a; const d = st.size * 0.01;
      over.push([...a, ...b, 0.3, 1, 0.85, 1]);
      for (const p of [a, b]) for (let k = 0; k < 3; k++) { const q1 = p.slice(), q2 = p.slice(); q1[k] -= d; q2[k] += d; over.push([...q1, ...q2, 0.3, 1, 0.85, 1]); }
    }
    return { under, over };
  }

  // ---------------- render loop ----------------
  let lastT = performance.now();
  function loop(t) {
    const dt = Math.min(0.1, (t - lastT) / 1000); lastT = t;
    if (st.scene && st.keys.size && !document.activeElement.matches('input, select, textarea')) flyStep(dt);
    if (R && (st.dirtyFrame || R.sortBusy || R.needSort)) {
      st.dirtyFrame = false;
      R.render(viewMatrix(), modelMatrix(), projMatrix(), overlays());
      drawLabels();
      st.frames++;
    }
    if (t - st.lastFpsT > 1000) {
      st.fps = st.frames * 1000 / (t - st.lastFpsT); st.frames = 0; st.lastFpsT = t;
      if (R && st.scene) $('stPerf').textContent = `${fmt(R.drawCount)} drawn · sort ${R.lastSortMs.toFixed(0)} ms`;
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  window.addEventListener('resize', () => { sizeOverlay(); requestRender(); });
  function sizeOverlay() { overlay.width = overlay.clientWidth; overlay.height = overlay.clientHeight; labels.width = labels.clientWidth; labels.height = labels.clientHeight; }
  sizeOverlay();

  function flyStep(dt) {
    const { f, r } = camAxes(); const speed = st.size * (Number($('flySpeed').value) / 100) * (st.keys.has('shift') ? 3 : 1) * dt;
    const mv = [0, 0, 0];
    const add = (v, s) => { mv[0] += v[0] * s; mv[1] += v[1] * s; mv[2] += v[2] * s; };
    if (st.keys.has('w') || st.keys.has('arrowup')) add(f, speed);
    if (st.keys.has('s') || st.keys.has('arrowdown')) add(f, -speed);
    if (st.keys.has('d') || st.keys.has('arrowright')) add(r, speed);
    if (st.keys.has('a') || st.keys.has('arrowleft')) add(r, -speed);
    if (st.keys.has('e')) mv[1] += speed; if (st.keys.has('q')) mv[1] -= speed;
    if (mv[0] || mv[1] || mv[2]) { st.cam.target = st.cam.target.map((v, k) => v + mv[k]); requestRender(); }
  }

  // ---------------- mouse ----------------
  let drag = null;
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    st.modKey = e.shiftKey ? 'add' : e.ctrlKey ? 'remove' : null;
    const x = e.offsetX, y = e.offsetY;
    const toolGesture = e.button === 0 && !e.altKey && st.scene && ['rect', 'lasso', 'brush', 'volume'].includes(st.tool);
    if (toolGesture) {
      drag = { kind: st.tool, x0: x, y0: y, x, y, pts: [[x, y]] };
      if (st.tool === 'brush') { drag.mask = makeMaskCanvas(); paintBrush(drag, x, y); }
      if (st.tool === 'volume') drag.c0 = st.vol.c.slice();
      drawGesture();
      return;
    }
    if (e.button === 0 && !e.altKey && st.scene && (st.tool === 'pick' || st.tool === 'measure' || st.tool === 'gcp')) { drag = { kind: 'click', x0: x, y0: y, x, y }; return; }
    const kind = e.button === 1 || (e.button === 0 && e.ctrlKey && st.tool === 'nav') ? 'pan' : (st.camMode === 'fly' ? 'look' : 'orbit');
    drag = { kind, x0: x, y0: y, x, y };
  });
  canvas.addEventListener('pointermove', (e) => {
    const x = e.offsetX, y = e.offsetY;
    if (!drag) { if (st.tool === 'brush' && st.scene) { drawBrushCursor(x, y); } return; }
    const dx = x - drag.x, dy = y - drag.y; drag.x = x; drag.y = y;
    if (drag.kind === 'orbit') { st.cam.yaw -= dx * 0.006; st.cam.pitch = Math.max(-1.55, Math.min(1.55, st.cam.pitch + dy * 0.006)); requestRender(); }
    else if (drag.kind === 'look') { lookAround(-dx * 0.004, dy * 0.004); requestRender(); }
    else if (drag.kind === 'pan') {
      const { r, u } = camAxes(); const k = 2 * st.cam.dist * Math.tan(st.cam.fov / 2) / canvas.clientHeight;
      st.cam.target = st.cam.target.map((v, i) => v - r[i] * dx * k + u[i] * dy * k); requestRender();
    } else if (drag.kind === 'lasso') { drag.pts.push([x, y]); drawGesture(); }
    else if (drag.kind === 'rect') drawGesture();
    else if (drag.kind === 'brush') { paintBrush(drag, x, y); drawGesture(); }
    else if (drag.kind === 'volume') {
      const { r, u } = camAxes(); const k = 2 * st.cam.dist * Math.tan(st.cam.fov / 2) / canvas.clientHeight;
      const ddx = x - drag.x0, ddy = y - drag.y0;
      st.vol.c = drag.c0.map((v, i) => v + r[i] * ddx * k - u[i] * ddy * k); syncVolumeInputs(); requestRender();
    }
  });
  canvas.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const d = drag; drag = null;
    const moved = Math.hypot(d.x - d.x0, d.y - d.y0) > 3;
    clearOverlay();
    if (d.kind === 'rect' && moved) {
      const m = makeMaskCanvas(); const c = m.getContext('2d'); c.fillStyle = '#fff';
      c.fillRect(Math.min(d.x0, d.x), Math.min(d.y0, d.y), Math.abs(d.x - d.x0), Math.abs(d.y - d.y0));
      selectByScreenMask(c.getImageData(0, 0, m.width, m.height).data, 'Box select');
    } else if (d.kind === 'lasso' && d.pts.length > 2) {
      const m = makeMaskCanvas(); const c = m.getContext('2d'); c.fillStyle = '#fff'; c.beginPath();
      d.pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); c.closePath(); c.fill();
      selectByScreenMask(c.getImageData(0, 0, m.width, m.height).data, 'Lasso select');
    } else if (d.kind === 'brush') {
      const c = d.mask.getContext('2d'); selectByScreenMask(c.getImageData(0, 0, d.mask.width, d.mask.height).data, 'Brush select');
    } else if ((d.kind === 'rect' || d.kind === 'lasso') && !moved && currentMode() === 'set') { st.scene.selectNone(); afterChange(); }
    else if (d.kind === 'click' && !moved) clickTool(d.x0, d.y0);
    else if (d.kind === 'volume') st.scene && st.scene.breakCoalesce();
    st.modKey = null;
    if (st.tool === 'brush') drawBrushCursor(d.x, d.y);
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (st.camMode === 'fly') {
      const { f } = camAxes(); const step = st.size * 0.02 * (e.deltaY > 0 ? -1 : 1) * (e.shiftKey ? 4 : 1);
      st.cam.target = st.cam.target.map((v, i) => v + f[i] * step);
    } else {
      st.cam.dist = Math.max(st.size * 1e-4, Math.min(st.size * 50, st.cam.dist * Math.exp(e.deltaY * 0.0012)));
    }
    requestRender();
  }, { passive: false });
  canvas.addEventListener('dblclick', (e) => {
    if (!st.scene) return;
    const i = pickSplat(e.offsetX, e.offsetY, 12); if (i < 0) return;
    const p = st.scene.disp(i, [0, 0, 0]); const eye = eyePos();
    const d = [eye[0] - p[0], eye[1] - p[1], eye[2] - p[2]]; const dist = Math.hypot(...d);
    st.cam.target = p; st.cam.dist = dist; st.cam.pitch = Math.asin(Math.max(-1, Math.min(1, d[1] / dist))); st.cam.yaw = Math.atan2(d[0], d[2]);
    requestRender(); toast('Orbiting around the point you double-clicked.', 1800);
  });

  function clickTool(x, y) {
    const i = pickSplat(x, y, 10);
    if (st.tool === 'pick') {
      if (i < 0) { if (currentMode() === 'set') { st.scene.selectNone(); afterChange(); } return; }
      const mode = currentMode();
      st.scene.select((k) => k === i, mode === 'set' ? 'set' : mode, 'Pick'); afterChange();
    } else if (st.tool === 'gcp') {
      if (i < 0) { toast('No splat under the cursor. Zoom in on the target and click its centre.'); return; }
      gcpPick(i);
    } else if (st.tool === 'measure') {
      if (i < 0) { toast('No splat under the cursor.'); return; }
      const p = st.scene.disp(i, [0, 0, 0]);
      if (!st.meas.a || st.meas.b) { st.meas.a = p; st.meas.b = null; } else st.meas.b = p;
      updateMeasure(); requestRender();
    }
  }
  // CPU-backed canvas: reading pixels back from a GPU canvas can be very slow on some drivers.
  function makeMaskCanvas() { const c = document.createElement('canvas'); c.width = canvas.clientWidth; c.height = canvas.clientHeight; c.getContext('2d', { willReadFrequently: true }); return c; }
  function paintBrush(d, x, y) { const c = d.mask.getContext('2d'); c.fillStyle = '#fff'; c.beginPath(); c.arc(x, y, brushSize() / 2, 0, Math.PI * 2); c.fill(); }
  const brushSize = () => Number($('brushSize').value);
  function clearOverlay() { octx.clearRect(0, 0, overlay.width, overlay.height); }
  function drawGesture() {
    clearOverlay(); const d = drag; if (!d) return;
    const mode = currentMode();
    const col = mode === 'remove' ? '#ff7a6b' : '#ffc61a';
    octx.strokeStyle = col; octx.fillStyle = col + '22'; octx.lineWidth = 1.5; octx.setLineDash([5, 4]);
    if (d.kind === 'rect') { octx.fillRect(Math.min(d.x0, d.x), Math.min(d.y0, d.y), Math.abs(d.x - d.x0), Math.abs(d.y - d.y0)); octx.strokeRect(Math.min(d.x0, d.x) + 0.5, Math.min(d.y0, d.y) + 0.5, Math.abs(d.x - d.x0), Math.abs(d.y - d.y0)); }
    else if (d.kind === 'lasso') { octx.beginPath(); d.pts.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y))); octx.closePath(); octx.fill(); octx.stroke(); }
    else if (d.kind === 'brush') { octx.globalAlpha = 0.35; octx.drawImage(d.mask, 0, 0); octx.globalAlpha = 1; drawBrushCursor(d.x, d.y, true); }
    octx.setLineDash([]);
  }
  function drawBrushCursor(x, y, keep) {
    if (!keep) clearOverlay();
    octx.strokeStyle = '#ffc61a'; octx.lineWidth = 1.2; octx.setLineDash([]);
    octx.beginPath(); octx.arc(x, y, brushSize() / 2, 0, Math.PI * 2); octx.stroke();
  }

  // ---------------- keys ----------------
  window.addEventListener('keydown', (e) => {
    const typing = document.activeElement && document.activeElement.matches('input[type=number], input[type=text], textarea, select');
    if (!$('modal').classList.contains('hidden')) { if (e.key === 'Escape') closeDialog(); return; }
    if (typing) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) return; // menu accelerators handle these
    if (['w', 'a', 's', 'd', 'q', 'e', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) { st.keys.add(k); e.preventDefault(); }
    if (e.shiftKey) st.keys.add('shift');
    const toolKeys = { v: 'nav', p: 'pick', r: 'rect', l: 'lasso', b: 'brush', x: 'volume', m: 'measure', g: 'gcp' };
    if (toolKeys[k] && !e.shiftKey) setTool(toolKeys[k]);
    else if (k === 'delete' || k === 'backspace') command('delete');
    else if (k === 'h') command(e.shiftKey ? 'unhide' : 'hide');
    else if (k === 'f') command('frame');
    else if (k === 't') command('top-view');
    else if (k === 'c') command('toggle-centres');
    else if (k === 'home') command('reset-view');
    else if (k === 'escape') { if (st.meas.a) { st.meas = { a: null, b: null }; updateMeasure(); requestRender(); } }
    else if (k === '[' || k === ']') { const b = $('brushSize'); b.value = Math.max(4, Math.min(200, Number(b.value) * (k === ']' ? 1.2 : 1 / 1.2))); $('brushOut').textContent = Math.round(b.value) + ' px'; }
  });
  window.addEventListener('keyup', (e) => { st.keys.delete(e.key.toLowerCase()); if (!e.shiftKey) st.keys.delete('shift'); });
  window.addEventListener('blur', () => st.keys.clear());

  // ---------------- tools & modes ----------------
  function setTool(t) {
    st.tool = t;
    document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
    $('viewport').classList.toggle('cross', t !== 'nav');
    clearOverlay();
    const hints = {
      nav: 'Left drag: orbit · Right drag: orbit · Middle drag or Ctrl+drag: pan · Wheel: zoom · Double-click: orbit around a point · W A S D Q E: move',
      pick: 'Click a splat to select it. Shift adds, Ctrl removes.',
      rect: 'Drag a box around splats. Shift adds, Ctrl removes. Right drag still orbits.',
      lasso: 'Draw around splats. Shift adds, Ctrl removes.',
      brush: 'Paint over splats. [ and ] change the brush size. Shift adds, Ctrl removes.',
      volume: 'Drag to move the box or sphere in the view plane. Set its size in the panel.',
      measure: 'Click two points to measure. Esc clears.',
      gcp: 'Click the model at the highlighted control point. Zoom in close for accuracy; double-click to orbit around a spot.'
    };
    hint(hints[t]);
    if (t === 'volume') { st.vol.show = true; $('vShow').checked = true; requestRender(); }
  }
  document.querySelectorAll('.tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool)));
  document.querySelectorAll('.mode').forEach((b) => b.addEventListener('click', () => { st.mode = b.dataset.mode; document.querySelectorAll('.mode').forEach((x) => x.classList.toggle('active', x === b)); }));

  // ---------------- after any change ----------------
  function afterChange(msg) {
    updateStats(); requestRender();
    if (msg) toast(msg);
  }
  function updateStats() {
    const sc = st.scene;
    const c = sc ? sc.counts() : { total: 0, visible: 0, selected: 0, hidden: 0, deleted: 0 };
    $('stTotal').textContent = fmt(c.total); $('stVisible').textContent = fmt(c.visible); $('stSelected').textContent = fmt(c.selected);
    $('stHidden').textContent = fmt(c.hidden); $('stDeleted').textContent = fmt(c.deleted);
    $('bUndo').disabled = !sc || !sc.undoStack.length; $('bRedo').disabled = !sc || !sc.redoStack.length;
    const dirty = isDirty();
    if (api && st.file) api.setTitle((dirty ? '• ' : '') + st.file.name + ' - SplatSweep');
    $('fileName').textContent = st.file ? (st.file.name + (dirty ? '  (changed)' : '')) : 'No file open';
  }
  const isDirty = () => !!(st.scene && st.scene.version !== st.savedVersion);
  window.__ssDirty = isDirty;

  // ---------------- commands ----------------
  function command(cmd, arg) {
    const sc = st.scene;
    const needScene = !['open', 'help', 'about', 'open-path'].includes(cmd);
    if (needScene && !sc) { if (cmd !== 'toggle-centres') toast('Open a file first.'); return; }
    switch (cmd) {
      case 'open': openFile(); break;
      case 'open-path': loadPath(arg); break;
      case 'save': save(false); break;
      case 'save-as': save(true); break;
      case 'undo': { const l = sc.undo(); afterChange(l ? 'Undid: ' + l : 'Nothing to undo.'); break; }
      case 'redo': { const l = sc.redo(); afterChange(l ? 'Redid: ' + l : 'Nothing to redo.'); break; }
      case 'select-all': sc.selectAll(); afterChange(); break;
      case 'select-none': sc.selectNone(); afterChange(); break;
      case 'invert': sc.invert(); afterChange(); break;
      case 'delete': { const n = sc.counts().selected; if (!n) { toast('Nothing selected.'); break; } sc.deleteSelected(); afterChange('Deleted ' + fmt(n) + ' splats. Ctrl+Z brings them back.'); break; }
      case 'hide': { const n = sc.counts().selected; if (!n) { toast('Nothing selected.'); break; } sc.hideSelected(); afterChange('Hid ' + fmt(n) + ' splats.'); break; }
      case 'unhide': sc.unhideAll(); afterChange(); break;
      case 'restore': sc.restoreDeleted(); afterChange('Restored all deleted splats.'); break;
      case 'reset-view': resetView(); break;
      case 'frame': { const b = sc.counts().selected ? sc.bounds('selected') : sc.bounds('visible', 0.01); frameBounds(b); break; }
      case 'top-view': topView(); break;
      case 'toggle-centres': $('showCentres').checked = !$('showCentres').checked; R.settings.showCentres = $('showCentres').checked; requestRender(); break;
      case 'export-points': exportPointsDialog(); break;
      case 'export-ortho': exportOrthoDialog(); break;
      case 'export-mesh': exportMeshDialog(); break;
      case 'screenshot': screenshot(); break;
      case 'gcp-import': gcpImport(); break;
      case 'gcp-save': gcpSaveFile(); break;
      case 'help': helpDialog(); break;
      case 'about': alertBox('About SplatSweep', 'SplatSweep 1.1: a desktop editor for cleaning and georeferencing Gaussian splats and exporting point clouds, orthoimages and meshes.<br><br>Built with Electron. Your files stay on this computer.'); break;
    }
  }
  if (api) api.onMenu(command);

  // ---------------- open ----------------
  async function openFile() {
    if (!api) return;
    if (isDirty() && (await api.confirm({ message: 'Open another file without saving?', detail: 'Your cleaning changes have not been saved.', buttons: ['Open', 'Cancel'] })) !== 0) return;
    const f = await api.openDialog(); if (f) loadPath(f);
  }
  async function loadPath(f) {
    try {
      busy('Reading ' + f.name + '…', 0); await frame();
      const res = await fetch('app://bundle/__file?p=' + encodeURIComponent(f.path));
      if (!res.ok) throw new Error('The file could not be read.');
      const total = Number(res.headers.get('content-length')) || f.size;
      const bytes = new Uint8Array(total); let got = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        if (got + value.length > bytes.length) throw new Error('The file changed while it was being read.');
        bytes.set(value, got); got += value.length;
        busy('Reading ' + f.name + '…', got / total * 0.6);
      }
      await loadBytes(got === total ? bytes : bytes.subarray(0, got), f);
    } catch (e) { busy(false); alertBox('Could not open the file', escapeHtml(e.message)); }
  }
  async function loadBytes(bytes, f) {
    busy('Decoding splats…', 0.65); await frame();
    const data = F.readAny(bytes, f.name);
    busy('Preparing ' + fmt(data.count) + ' splats for the graphics card…', 0.8); await frame();
    const sc = new S.SplatScene(data);
    const up = data.kind === 'points' ? 'z-up' : (prefs.upAxis || 'y-down');
    $('upAxis').value = up; sc.setUpAxis(up);
    st.scene = sc; st.file = f; st.savePath = null; st.savedVersion = sc.version; st.meas = { a: null, b: null };
    st.geo = null; st.gcps = []; st.gcpActive = -1; gcpRestore();
    R.setScene(sc);
    sceneMetrics(); resetView(); initVolume(); initFilters(); updateStats(); updateMeasure(); gcpRender(); geoUi();
    $('welcome').classList.add('hidden');
    busy(false);
    const kind = data.kind === 'points' ? 'point cloud (shown as round splats)' : data.compressedInput ? 'compressed splats' : 'splats';
    toast('Opened ' + fmt(data.count) + ' ' + kind + '.');
  }
  function sceneMetrics() {
    const b = st.scene.bounds('visible', 0.01);
    st.size = b ? Math.max(1e-6, Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2])) : 1;
    st.gridBounds = b; st.gridY = b ? b.min[1] : 0;
  }
  const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // drag and drop
  const vp = $('viewport');
  ['dragenter', 'dragover'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); $('drop').classList.remove('hidden'); }));
  ['dragleave', 'drop'].forEach((ev) => window.addEventListener(ev, (e) => { e.preventDefault(); if (ev === 'drop' || e.target === document.documentElement || !e.relatedTarget) $('drop').classList.add('hidden'); }));
  window.addEventListener('drop', async (e) => {
    const file = e.dataTransfer.files[0]; if (!file || !api) return;
    if (isDirty() && (await api.confirm({ message: 'Open the dropped file without saving?', detail: 'Your cleaning changes have not been saved.', buttons: ['Open', 'Cancel'] })) !== 0) return;
    const p = api.pathForFile(file);
    if (p) { const f = await api.allowPath(p); if (f) return loadPath(f); }
    try { busy('Reading ' + file.name + '…', 0.2); await loadBytes(new Uint8Array(await file.arrayBuffer()), { name: file.name, path: null, size: file.size }); } catch (er) { busy(false); alertBox('Could not open the file', escapeHtml(er.message)); }
  });

  // In automated checks a fixed path stands in for the save dialog.
  const pickSave = (opts) => (window.__ssTestSavePath ? Promise.resolve(window.__ssTestSavePath) : api.saveDialog(opts));

  // ---------------- save ----------------
  async function writeChunks(path, chunks, label) {
    const id = await api.writeBegin(path);
    try {
      const total = chunks.reduce((a, c) => a + c.length, 0); let done = 0;
      for (const c of chunks) {
        for (let o = 0; o < c.length; o += 32 << 20) { const part = c.subarray(o, Math.min(c.length, o + (32 << 20))); await api.writeChunk(id, part); done += part.length; busy(label, done / total); }
      }
      await api.writeEnd(id, false);
    } catch (e) { await api.writeEnd(id, true); throw e; }
  }
  function baseName() { return st.file ? st.file.name.replace(/\.(ply|splat)$/i, '') : 'splats'; }
  function dirOf(p) { if (!p) return ''; const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')); return i >= 0 ? p.slice(0, i + 1) : ''; }
  function suggest(suffix, ext) { return dirOf(st.file && st.file.path) + baseName() + suffix + '.' + ext; }
  async function save(asNew) {
    if (!api || !st.scene) return;
    let p = st.savePath;
    if (asNew || !p) {
      p = await pickSave({ defaultPath: suggest('_clean', 'ply'), filters: [{ name: 'Gaussian splat PLY', extensions: ['ply'] }, { name: 'Splat file (.splat)', extensions: ['splat'] }] });
      if (!p) return;
    }
    try {
      busy('Saving…', 0); await frame();
      const keep = st.scene.keptIndices($('saveHidden').checked);
      const xf = (st.geo && $('gSaveGeo').checked) ? geoSaveTransform() : null;
      const chunks = /\.splat$/i.test(p) ? F.writeSplatFile(st.scene.data, keep, xf) : F.writeSplatPly(st.scene.data, keep, xf);
      await writeChunks(p, chunks, 'Saving ' + fmt(keep.length) + ' splats…');
      if (xf) await api.writeText(p.replace(/\.[^.\\/]+$/, '') + '_origin.txt', geoOriginText());
      st.savePath = p; st.savedVersion = st.scene.version; busy(false); updateStats();
      toast('Saved ' + fmt(keep.length) + ' splats to ' + p.split(/[\\/]/).pop() + (xf ? ' in real-world coordinates, Z up, relative to the origin in the _origin.txt file next to it.' : '.'), 7000);
    } catch (e) { busy(false); alertBox('Saving failed', escapeHtml(e.message)); }
  }
  async function screenshot() {
    const p = await pickSave({ defaultPath: suggest('_view', 'png'), filters: [{ name: 'PNG image', extensions: ['png'] }] });
    if (!p) return;
    R.render(viewMatrix(), modelMatrix(), projMatrix(), overlays());
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    await writeChunks(p, [new Uint8Array(await blob.arrayBuffer())], 'Saving screenshot…'); busy(false); toast('Screenshot saved.');
  }

  // ---------------- filters ----------------
  // Sliders on a log scale around the automatic neighbourhood size.
  const cellFromSlider = (v) => st.autoCell * Math.pow(2, (Number(v) - 50) / 25);
  function initFilters() {
    const sc = st.scene;
    st.autoCell = sc.defaultCellSize();
    const [p50, p999] = sc.percentiles((i) => sc.maxScale(i), [50, 99.9]);
    st.sizeRange = [Math.max(p50, 1e-9), Math.max(p999 * 4, p50 * 10)];
    updateFilterLabels();
  }
  const sizeFromSlider = (v) => st.sizeRange[0] * Math.pow(st.sizeRange[1] / st.sizeRange[0], Number(v) / 1000);
  function updateFilterLabels() {
    if (!st.scene) return;
    $('fSparseCellOut').textContent = fmtLen(cellFromSlider($('fSparseCell').value) * st.scale);
    $('fSparseMinOut').textContent = $('fSparseMin').value + ' neighbours';
    $('fClusterCellOut').textContent = fmtLen(cellFromSlider($('fClusterCell').value) * 1.5 * st.scale);
    $('fClusterFracOut').textContent = $('fClusterFrac').value + '% of main';
    $('fOpacityOut').textContent = $('fOpacity').value + '%';
    $('fSizeOut').textContent = fmtLen(sizeFromSlider($('fSize').value) * st.scale);
    $('fFarOut').textContent = (Number($('fFar').value) / 10).toFixed(1) + '%';
  }
  async function runFilter(name, live) {
    const sc = st.scene; if (!sc) return;
    if (!live) sc.breakCoalesce();
    updateFilterLabels();
    const big = sc.n > 1.5e6 && (name === 'sparse' || name === 'cluster');
    if (big) { busy('Looking for ' + (name === 'sparse' ? 'floaters' : 'detached clusters') + '…', 0.5); await frame(); }
    let mask, label;
    if (name === 'sparse') { mask = sc.maskSparse(cellFromSlider($('fSparseCell').value), Number($('fSparseMin').value)); label = 'Select floaters'; }
    else if (name === 'cluster') { mask = sc.maskSmallClusters(cellFromSlider($('fClusterCell').value) * 1.5, Number($('fClusterFrac').value) / 100); label = 'Select detached clusters'; }
    else if (name === 'opacity') { mask = sc.maskOpacityBelow(Number($('fOpacity').value) / 100); label = 'Select faint splats'; }
    else if (name === 'size') { mask = sc.maskSizeAbove(sizeFromSlider($('fSize').value)); label = 'Select oversized splats'; }
    else if (name === 'far') { mask = sc.maskFarFromCentre(Number($('fFar').value) / 10); label = 'Select far splats'; }
    sc.select(mask, st.mode === 'set' ? 'set' : st.mode, label, 'filter-' + name + '-' + st.filterRun);
    if (big) busy(false);
    st.lastFilter = name;
    afterChange(); toast(label.replace('Select', 'Selected') + ': ' + fmt(sc.counts().selected) + ' splats. Press Delete to remove them.', 2500);
  }
  st.filterRun = 0;
  const filterButtons = { fSparse: 'sparse', fCluster: 'cluster', fOpacityBtn: 'opacity', fSizeBtn: 'size', fFarBtn: 'far' };
  for (const [id, name] of Object.entries(filterButtons)) $(id).addEventListener('click', () => { st.filterRun++; runFilter(name, false); });
  const sliders = { fSparseCell: 'sparse', fSparseMin: 'sparse', fClusterCell: 'cluster', fClusterFrac: 'cluster', fOpacity: 'opacity', fSize: 'size', fFar: 'far' };
  for (const [id, name] of Object.entries(sliders)) {
    $(id).addEventListener('input', () => { updateFilterLabels(); if (st.lastFilter === name && st.scene && st.scene.n < 1.5e6) runFilter(name, true); });
    $(id).addEventListener('change', () => { if (st.lastFilter === name && st.scene && st.scene.n >= 1.5e6) runFilter(name, true); });
  }

  // ---------------- volume ----------------
  function initVolume() { fitVolume('visible'); st.vol.show = false; $('vShow').checked = false; }
  function fitVolume(which) {
    const b = which === 'selected' ? st.scene.bounds('selected') : st.scene.bounds('visible', 0.005);
    if (!b) { toast(which === 'selected' ? 'Nothing selected.' : 'Nothing visible.'); return; }
    st.vol.c = [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2);
    st.vol.half = [0, 1, 2].map((k) => Math.max((b.max[k] - b.min[k]) / 2 * 1.02, st.size * 1e-3));
    st.vol.r = Math.max(...st.vol.half);
    syncVolumeInputs(); requestRender();
  }
  function syncVolumeInputs() {
    const v = st.vol; const r4 = (x) => Number(x.toPrecision(5));
    $('vCx').value = r4(v.c[0]); $('vCy').value = r4(v.c[1]); $('vCz').value = r4(v.c[2]);
    $('vSx').value = r4(2 * v.half[0]); $('vSy').value = r4(2 * v.half[1]); $('vSz').value = r4(2 * v.half[2]); $('vR').value = r4(v.r);
  }
  function readVolumeInputs() {
    const n = (id, d) => { const x = Number($(id).value); return isFinite(x) ? x : d; };
    const v = st.vol;
    v.c = [n('vCx', v.c[0]), n('vCy', v.c[1]), n('vCz', v.c[2])];
    v.half = [Math.max(0, n('vSx', 2 * v.half[0]) / 2), Math.max(0, n('vSy', 2 * v.half[1]) / 2), Math.max(0, n('vSz', 2 * v.half[2]) / 2)];
    v.r = Math.max(0, n('vR', v.r));
    requestRender();
  }
  ['vCx', 'vCy', 'vCz', 'vSx', 'vSy', 'vSz', 'vR'].forEach((id) => $(id).addEventListener('input', readVolumeInputs));
  $('vBox').addEventListener('click', () => { st.vol.shape = 'box'; $('vBox').classList.add('active'); $('vSphere').classList.remove('active'); $('vSizeRow').classList.remove('hidden'); $('vRadRow').classList.add('hidden'); st.vol.show = true; $('vShow').checked = true; requestRender(); });
  $('vSphere').addEventListener('click', () => { st.vol.shape = 'sphere'; $('vSphere').classList.add('active'); $('vBox').classList.remove('active'); $('vSizeRow').classList.add('hidden'); $('vRadRow').classList.remove('hidden'); st.vol.show = true; $('vShow').checked = true; requestRender(); });
  $('vShow').addEventListener('change', () => { st.vol.show = $('vShow').checked; requestRender(); });
  $('vFitAll').addEventListener('click', () => st.scene && (fitVolume('visible'), st.vol.show = true, $('vShow').checked = true));
  $('vFitSel').addEventListener('click', () => st.scene && (fitVolume('selected'), st.vol.show = true, $('vShow').checked = true));
  $('vToView').addEventListener('click', () => { if (!st.scene) return; st.vol.c = st.cam.target.slice(); syncVolumeInputs(); st.vol.show = true; $('vShow').checked = true; requestRender(); });
  const volumeMask = () => (st.vol.shape === 'box' ? st.scene.maskBox(st.vol.c, st.vol.half) : st.scene.maskSphere(st.vol.c, st.vol.r));
  $('vSelIn').addEventListener('click', () => { if (!st.scene) return; st.scene.select(volumeMask(), st.mode, 'Select inside volume'); afterChange(); });
  $('vSelOut').addEventListener('click', () => { if (!st.scene) return; const m = volumeMask(); for (let i = 0; i < m.length; i++) m[i] ^= 1; st.scene.select(m, st.mode, 'Select outside volume'); afterChange(); });
  $('vCrop').addEventListener('click', () => {
    if (!st.scene) return;
    const before = st.scene.counts().deleted; st.scene.deleteWhereNot(volumeMask(), 'Crop to volume');
    afterChange('Cropped: removed ' + fmt(st.scene.counts().deleted - before) + ' splats outside the ' + st.vol.shape + '. Ctrl+Z undoes it.');
  });

  // ---------------- measure ----------------
  function updateMeasure() {
    const m = st.meas;
    if (!m.a) { $('mOut').textContent = 'Pick two points with the Measure tool.'; return; }
    if (!m.b) { $('mOut').textContent = 'First point set. Click the second point.'; return; }
    const d = Math.hypot(m.b[0] - m.a[0], m.b[1] - m.a[1], m.b[2] - m.a[2]);
    const dh = Math.hypot(m.b[0] - m.a[0], m.b[2] - m.a[2]), dv = m.b[1] - m.a[1];
    $('mOut').innerHTML = `Distance <b>${fmtLen(d * st.scale)}</b>${unitName() === 'm' ? ' m' : ' units'} · horizontal ${fmtLen(dh * st.scale)} · height ${fmtLen(dv * st.scale)}`;
    st.meas.d = d;
  }
  $('mApply').addEventListener('click', () => {
    const real = Number($('mReal').value);
    if (!st.meas.d || !(real > 0)) { toast('Measure a known distance first, then type its real length.'); return; }
    st.scale = real / st.meas.d; $('mScale').value = Number(st.scale.toPrecision(6)); updateMeasure(); updateFilterLabels();
    toast('Scale set: 1 unit = ' + fmtLen(st.scale) + ' m. Exports use it.');
  });
  $('mScale').addEventListener('input', () => { const v = Number($('mScale').value); if (v > 0 && !st.geo) { st.scale = v; updateMeasure(); updateFilterLabels(); } });
  const unitName = () => (st.geo || st.scale !== 1 ? 'm' : 'scene units');

  // ---------------- view settings ----------------
  $('upAxis').addEventListener('change', () => {
    if (!st.scene) return;
    if ($('upAxis').value === 'georef') { if (st.geoSolved) applyGeoref(st.geoSolved); return; }
    prefs.upAxis = $('upAxis').value; savePrefs();
    const wasGeo = !!st.geo; st.geo = null;
    st.scene.setUpAxis($('upAxis').value); displayChanged(); geoUi();
    if (wasGeo) toast('Georeferencing is off. Choose "Georeferenced" here or press Solve to use it again.');
  });
  $('camOrbit').addEventListener('click', () => { st.camMode = 'orbit'; $('camOrbit').classList.add('active'); $('camFly').classList.remove('active'); });
  $('camFly').addEventListener('click', () => { st.camMode = 'fly'; $('camFly').classList.add('active'); $('camOrbit').classList.remove('active'); toast('Fly: W A S D move, Q and E go down and up, drag to look around, Shift is faster.'); });
  $('bTop').addEventListener('click', () => command('top-view'));
  $('bReset').addEventListener('click', () => command('reset-view'));
  $('splatScale').addEventListener('input', () => { R.settings.splatScale = Number($('splatScale').value) / 100; $('splatScaleOut').textContent = $('splatScale').value + '%'; requestRender(); });
  $('showCentres').addEventListener('change', () => { R.settings.showCentres = $('showCentres').checked; requestRender(); });
  $('showGrid').addEventListener('change', requestRender);
  $('bgColor').addEventListener('input', () => { const h = $('bgColor').value; R.settings.background = [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16) / 255); requestRender(); });
  $('brushSize').addEventListener('input', () => { $('brushOut').textContent = $('brushSize').value + ' px'; });
  $('sAll').addEventListener('click', () => command('select-all'));
  $('sNone').addEventListener('click', () => command('select-none'));
  $('sInvert').addEventListener('click', () => command('invert'));
  $('sDelete').addEventListener('click', () => command('delete'));
  $('sHide').addEventListener('click', () => command('hide'));
  $('sUnhide').addEventListener('click', () => command('unhide'));
  $('bOpen').addEventListener('click', () => command('open')); $('bOpen2').addEventListener('click', () => command('open'));
  $('bSave').addEventListener('click', () => command('save')); $('bSaveAs').addEventListener('click', () => command('save-as'));
  $('bUndo').addEventListener('click', () => command('undo')); $('bRedo').addEventListener('click', () => command('redo'));
  $('bExpPts').addEventListener('click', () => command('export-points'));
  $('bExpOrtho').addEventListener('click', () => command('export-ortho'));
  $('bExpMesh').addEventListener('click', () => command('export-mesh'));

  // ---------------- exports ----------------
  // Export coordinates: Z-up survey axes (X east, Y north, Z up) from the display axes, times the scale, plus an offset.
  const ex = Object.assign({ axes: 'z-up', offset: [0, 0, 0], source: 'visible', inVolume: false, minOpacity: 10 }, prefs.export || {});
  function toExport(p, axes) { // p display coords -> export coords
    const s = st.geo ? 1 : st.scale, o = st.geo ? st.geo.origin : ex.offset;
    // the offset is given as east, north, height in both cases
    if (axes === 'y-up') return [p[0] * s + o[0], p[1] * s + o[2], p[2] * s - o[1]];
    return [p[0] * s + o[0], -p[2] * s + o[1], p[1] * s + o[2]];
  }
  function commonFields(opts) {
    opts = opts || {};
    return `
      <fieldset><legend>Which splats</legend>
        <div class="row"><span>Use</span><select id="exSource"><option value="visible">Visible splats</option><option value="selected">Selected splats only</option></select></div>
        <label class="check"><input type="checkbox" id="exVol"> Only inside the volume (${st.vol.shape})</label>
        ${opts.noOpacity ? '' : `<div class="row"><span>Leave out splats fainter than</span><input type="number" id="exMinOp" min="0" max="99" step="1" style="width:70px"> %</div>`}
      </fieldset>
      <fieldset><legend>Coordinates</legend>
        ${opts.fixedAxes ? `<div class="note">${opts.fixedAxes}</div>` : `<div class="row"><span>Axes</span><select id="exAxes"><option value="z-up">Z up: X, Y level, Z height (GIS, CloudCompare)</option><option value="y-up">Y up (3D software)</option></select></div>`}
        ${st.geo ? `<div class="note" style="color:var(--accent)">Georeferenced from ${st.geo.result.used} control points (3D RMSE ${fmtM(st.geo.result.rms3D)})${st.geo.epsg ? ', EPSG:' + st.geo.epsg : ''}. Coordinates are written in that system.</div>` : ''}
        <div class="row ${st.geo ? 'hidden' : ''}"><span>Scale</span><b>${fmtLen(st.scale)}</b><span class="note">${st.scale === 1 ? 'scene units (set a real scale under Measure)' : 'm per scene unit'}</span></div>
        <div class="row ${st.geo ? 'hidden' : ''}"><span>Add offset X, Y, Z</span><input type="number" id="exOx" step="any" style="width:95px"><input type="number" id="exOy" step="any" style="width:95px"><input type="number" id="exOz" step="any" style="width:80px"></div>
        <div class="note ${st.geo ? 'hidden' : ''}">The offset is added after scaling. Splats from training tools have no real-world position, scale or north: use Georeferencing (control points) in the panel for real coordinates.</div>
      </fieldset>`;
  }
  function readCommon(d) {
    ex.source = d.querySelector('#exSource').value; ex.inVolume = d.querySelector('#exVol').checked;
    if (d.querySelector('#exMinOp')) ex.minOpacity = Number(d.querySelector('#exMinOp').value) || 0;
    if (d.querySelector('#exAxes')) ex.axes = d.querySelector('#exAxes').value;
    ex.offset = ['#exOx', '#exOy', '#exOz'].map((k) => Number(d.querySelector(k).value) || 0);
    prefs.export = ex; savePrefs();
  }
  function fillCommon(d) {
    d.querySelector('#exSource').value = ex.source; d.querySelector('#exVol').checked = ex.inVolume;
    if (d.querySelector('#exMinOp')) d.querySelector('#exMinOp').value = ex.minOpacity;
    if (d.querySelector('#exAxes')) d.querySelector('#exAxes').value = ex.axes;
    d.querySelector('#exOx').value = ex.offset[0]; d.querySelector('#exOy').value = ex.offset[1]; d.querySelector('#exOz').value = ex.offset[2];
  }
  // indices of the splats the export uses
  function exportIndices(minOpacity) {
    const sc = st.scene; const s = sc.state; const O = sc.data.opacity;
    const vm = ex.inVolume ? volumeMask() : null;
    const lo = minOpacity > 0 ? Math.log(minOpacity / (1 - minOpacity)) : -Infinity;
    const out = [];
    for (let i = 0; i < sc.n; i++) {
      if (s[i] & 6) continue;
      if (ex.source === 'selected' && !(s[i] & 1)) continue;
      if (vm && !vm[i]) continue;
      if (O[i] < lo) continue;
      out.push(i);
    }
    return Uint32Array.from(out);
  }

  // The extension typed in the save dialog wins over the format picked in the export dialog.
  function extFormat(p, known, fallback) { const e = p.split('.').pop().toLowerCase().replace('tiff', 'tif').replace('jpeg', 'jpg'); return known.includes(e) ? e : fallback; }

  function exportPointsDialog() {
    showDialog(`<h3>Export point cloud</h3>
      <div class="note">Writes one point per splat centre, with its colour.</div>
      <div class="row"><span>Format</span><select id="pFmt"><option value="las">LAS 1.2 (.las)</option><option value="ply">PLY with colour (.ply)</option><option value="xyz">Text X Y Z R G B (.xyz)</option></select></div>
      ${commonFields()}
      <div class="actions"><button data-close>Cancel</button><button id="pGo" class="primary">Export</button></div>`, (d) => {
      fillCommon(d); d.querySelector('#pFmt').value = prefs.pointFormat || 'las';
      d.querySelector('#pGo').addEventListener('click', async () => {
        readCommon(d); let fmtv = d.querySelector('#pFmt').value; prefs.pointFormat = fmtv; savePrefs(); closeDialog();
        const p = await pickSave({ defaultPath: suggest('_points', fmtv), filters: [{ name: fmtv.toUpperCase(), extensions: [fmtv] }] }); if (!p) return;
        fmtv = extFormat(p, ['las', 'ply', 'xyz'], fmtv);
        try {
          busy('Collecting points…', 0.1); await frame();
          const ids = exportIndices(ex.minOpacity / 100);
          if (!ids.length) throw new Error('No splats match these settings.');
          const sc = st.scene; const m = ids.length; const pts = new Float64Array(3 * m), rgb = new Uint8Array(3 * m); const t = [0, 0, 0]; const C = sc.data.fdc;
          for (let k = 0; k < m; k++) {
            const i = ids[k]; const e = toExport(sc.disp(i, t), ex.axes);
            pts[3 * k] = e[0]; pts[3 * k + 1] = e[1]; pts[3 * k + 2] = e[2];
            for (let c = 0; c < 3; c++) rgb[3 * k + c] = Math.max(0, Math.min(255, Math.round((0.5 + F.SH_C0 * C[3 * i + c]) * 255)));
          }
          const chunks = fmtv === 'las' ? F.writeLas(pts, rgb, m, { resolution: st.geo ? 0.001 : st.scale === 1 ? 0.0001 : 0.001, epsg: st.geo && ex.axes === 'z-up' ? st.geo.epsg : 0 }) : fmtv === 'ply' ? F.writePointsPly(pts, rgb, m) : F.writePointsXyz(pts, rgb, m, 5);
          await writeChunks(p, chunks, 'Writing ' + fmt(m) + ' points…'); busy(false);
          toast('Exported ' + fmt(m) + ' points to ' + p.split(/[\\/]/).pop() + '.', 5000);
        } catch (e) { busy(false); alertBox('Export failed', escapeHtml(e.message)); }
      });
    });
  }

  function orthoArea() {
    const sc = st.scene;
    let b;
    if (ex.inVolume) {
      const v = st.vol;
      b = v.shape === 'box' ? { min: v.c.map((c, k) => c - v.half[k]), max: v.c.map((c, k) => c + v.half[k]) } : { min: v.c.map((c) => c - v.r), max: v.c.map((c) => c + v.r) };
    } else b = sc.bounds(ex.source === 'selected' ? 'selected' : 'visible', ex.source === 'selected' ? 0 : 0.002);
    if (!b) return null;
    return { x0: b.min[0], x1: b.max[0], z0: b.min[2], z1: b.max[2], yTop: b.max[1], yBottom: b.min[1] };
  }
  function exportOrthoDialog() {
    showDialog(`<h3>Export orthoimage</h3>
      <div class="note">A straight-down (orthographic) image of the splats, north up along the scene's −Z axis. Use the Up direction setting so the ground is level first.</div>
      <div class="row"><span>Format</span><select id="oFmt"><option value="tif">GeoTIFF (.tif)</option><option value="png">PNG + world file (.png, .pgw)</option><option value="jpg">JPEG + world file (.jpg, .jgw)</option></select></div>
      <div class="row"><span>Pixel size</span><input type="number" id="oPix" step="any" min="0"><span class="note">${unitName()}</span></div>
      <div class="row"><span>Image size</span><b id="oDims">-</b></div>
      <div class="row"><span>Background</span><select id="oBg"><option value="none">Transparent (PNG, TIFF)</option><option value="white">White</option><option value="black">Black</option></select></div>
      <div class="row"><span>EPSG code (GeoTIFF)</span><input type="number" id="oEpsg" placeholder="optional, e.g. 32636"></div>
      ${commonFields({ noOpacity: true, fixedAxes: 'Image X = scene X (east), image up = scene −Z (north). The world file and GeoTIFF use the scale and offset below.' })}
      <div class="actions"><button data-close>Cancel</button><button id="oGo" class="primary">Export</button></div>`, (d) => {
      fillCommon(d);
      const area0 = orthoArea();
      const ext = area0 ? Math.max(area0.x1 - area0.x0, area0.z1 - area0.z0) * st.scale : 1;
      d.querySelector('#oPix').value = prefs.orthoPix && prefs.orthoScale === (st.geo ? 'geo' : st.scale) ? prefs.orthoPix : Number((ext / 4000).toPrecision(2));
      d.querySelector('#oFmt').value = prefs.orthoFmt || 'tif';
      if (st.geo && st.geo.epsg) d.querySelector('#oEpsg').value = st.geo.epsg;
      const dims = () => {
        readCommon(d); const a = orthoArea(); const px = Number(d.querySelector('#oPix').value) / st.scale;
        if (!a || !(px > 0)) { d.querySelector('#oDims').textContent = '-'; return null; }
        const w = Math.round((a.x1 - a.x0) / px), h = Math.round((a.z1 - a.z0) / px);
        d.querySelector('#oDims').textContent = fmt(w) + ' × ' + fmt(h) + ' pixels' + (w * h > 150e6 ? ' (too large: use a bigger pixel size, at most 150 megapixels)' : '');
        return { a, px, w, h };
      };
      d.querySelectorAll('input, select').forEach((el) => el.addEventListener('input', dims)); dims();
      d.querySelector('#oGo').addEventListener('click', async () => {
        const g = dims(); if (!g) return;
        if (g.w * g.h > 150e6) { toast('The image would be too large. Use a bigger pixel size.'); return; }
        let fmtv = d.querySelector('#oFmt').value; const bgv = d.querySelector('#oBg').value, epsg = Number(d.querySelector('#oEpsg').value) || 0;
        prefs.orthoPix = Number(d.querySelector('#oPix').value); prefs.orthoScale = st.geo ? 'geo' : st.scale; prefs.orthoFmt = fmtv; savePrefs();
        closeDialog();
        const p = await pickSave({ defaultPath: suggest('_ortho', fmtv), filters: [{ name: fmtv.toUpperCase(), extensions: [fmtv] }] }); if (!p) return;
        fmtv = extFormat(p, ['tif', 'png', 'jpg'], fmtv);
        try {
          busy('Rendering the orthoimage…', 0); await frame();
          // Hide splats the export leaves out, render, then restore.
          const ids = exportIndices(0); const keepMask = new Uint8Array(st.scene.n); for (const i of ids) keepMask[i] = 1;
          const saved = st.scene.state.slice();
          for (let i = 0; i < st.scene.n; i++) if (!keepMask[i]) st.scene.state[i] |= 2;
          R.updateState();
          const bg = bgv === 'white' ? [255, 255, 255] : bgv === 'black' ? [0, 0, 0] : (fmtv === 'jpg' ? [255, 255, 255] : null);
          let img;
          try { img = await R.renderOrtho(modelMatrix(), g.a, g.px, { background: bg }, (f) => busy('Rendering the orthoimage…', f * 0.8)); }
          finally { st.scene.state.set(saved); R.updateState(); requestRender(); }
          const pixE = g.px * (st.geo ? 1 : st.scale);
          const tl = toExport([g.a.x0, 0, g.a.z0], 'z-up');
          busy('Writing the image…', 0.85); await frame();
          if (fmtv === 'tif') {
            await writeChunks(p, F.writeGeoTiff(img.width, img.height, img.rgba, { pixelSize: pixE, originX: tl[0], originY: tl[1], epsg: epsg || undefined }), 'Writing the GeoTIFF…');
            await api.writeText(p.replace(/\.[^.\\/]+$/, '') + '.tfw', F.worldFile(pixE, tl[0], tl[1]));
          } else {
            if (img.width > 32767 || img.height > 32767) throw new Error('PNG and JPEG are limited to 32,767 pixels a side here. Use GeoTIFF or a bigger pixel size.');
            const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height;
            cv.getContext('2d', { willReadFrequently: true }).putImageData(new ImageData(new Uint8ClampedArray(img.rgba.buffer), img.width, img.height), 0, 0);
            const blob = await new Promise((r) => cv.toBlob(r, fmtv === 'png' ? 'image/png' : 'image/jpeg', 0.92));
            if (!blob) throw new Error('The image could not be encoded (too large for this computer?).');
            await writeChunks(p, [new Uint8Array(await blob.arrayBuffer())], 'Writing the image…');
            await api.writeText(p.replace(/\.[^.\\/]+$/, '') + (fmtv === 'png' ? '.pgw' : '.jgw'), F.worldFile(pixE, tl[0], tl[1]));
          }
          busy(false);
          toast('Exported a ' + fmt(img.width) + ' × ' + fmt(img.height) + ' orthoimage (' + fmtLen(pixE) + ' per pixel).', 6000);
        } catch (e) { busy(false); alertBox('Export failed', escapeHtml(e.message)); }
      });
    });
  }

  function exportMeshDialog() {
    showDialog(`<h3>Export 3D mesh</h3>
      <div class="note">Builds a coloured triangle mesh from the splats: their opacity is gathered on a 3D grid and the surface is traced where it becomes solid. Thin surfaces such as walls come out as closed thin shells. Colours are stored per vertex.</div>
      <div class="row"><span>Format</span><select id="mFmt"><option value="glb">glTF binary (.glb)</option><option value="obj">OBJ with vertex colours (.obj)</option><option value="ply">PLY mesh (.ply)</option></select></div>
      <div class="row"><span>Detail (grid cells on the longest side)</span><input type="range" id="mRes" min="64" max="640" step="16"><output id="mResOut"></output></div>
      <div class="row"><span>Surface threshold</span><input type="range" id="mIso" min="5" max="150" step="5"><output id="mIsoOut"></output></div>
      <div class="row"><span>Smoothing</span><input type="range" id="mSmooth" min="0" max="10" step="1"><output id="mSmoothOut"></output></div>
      <div class="row"><span>Drop loose pieces under</span><input type="range" id="mPiece" min="0" max="20" step="1"><output id="mPieceOut"></output></div>
      ${commonFields({ fixedAxes: null })}
      <div class="note">GLB files are always Y up, as the glTF standard requires.</div>
      <div class="actions"><button data-close>Cancel</button><button id="mGo" class="primary">Build and export</button></div>`, (d) => {
      fillCommon(d);
      const mp = Object.assign({ fmt: 'glb', res: 320, iso: 50, smooth: 3, piece: 2 }, prefs.mesh || {});
      d.querySelector('#mFmt').value = mp.fmt; d.querySelector('#mRes').value = mp.res; d.querySelector('#mIso').value = mp.iso; d.querySelector('#mSmooth').value = mp.smooth; d.querySelector('#mPiece').value = mp.piece;
      const lab = () => {
        d.querySelector('#mResOut').textContent = d.querySelector('#mRes').value;
        d.querySelector('#mIsoOut').textContent = (Number(d.querySelector('#mIso').value) / 100).toFixed(2);
        d.querySelector('#mSmoothOut').textContent = d.querySelector('#mSmooth').value + ' passes';
        d.querySelector('#mPieceOut').textContent = d.querySelector('#mPiece').value + '% of the main piece';
      };
      d.querySelectorAll('input[type=range]').forEach((el) => el.addEventListener('input', lab)); lab();
      d.querySelector('#mGo').addEventListener('click', async () => {
        readCommon(d);
        const o = { fmt: d.querySelector('#mFmt').value, res: Number(d.querySelector('#mRes').value), iso: Number(d.querySelector('#mIso').value), smooth: Number(d.querySelector('#mSmooth').value), piece: Number(d.querySelector('#mPiece').value) };
        prefs.mesh = o; savePrefs(); closeDialog();
        const p = await pickSave({ defaultPath: suggest('_mesh', o.fmt), filters: [{ name: o.fmt.toUpperCase(), extensions: [o.fmt] }] }); if (!p) return;
        o.fmt = extFormat(p, ['glb', 'obj', 'ply'], o.fmt);
        try {
          const ids = exportIndices(ex.minOpacity / 100);
          if (!ids.length) throw new Error('No splats match these settings.');
          const v = st.vol;
          const box = ex.inVolume ? (v.shape === 'box' ? { min: v.c.map((c, k) => c - v.half[k]), max: v.c.map((c, k) => c + v.half[k]) } : { min: v.c.map((c) => c - v.r), max: v.c.map((c) => c + v.r) }) : null;
          const d0 = st.scene.data;
          busy('Building the mesh…', 0); $('busyCancel').classList.remove('hidden');
          const mesh = await new Promise((resolve, reject) => {
            const w = new Worker('js/mesh-worker.js');
            $('busyCancel').onclick = () => { w.terminate(); reject(new Error('cancelled')); };
            w.onmessage = (e) => {
              if (e.data.type === 'progress') busy(e.data.msg + '…', e.data.p * 0.9);
              else if (e.data.type === 'done') { w.terminate(); resolve(e.data.mesh); }
              else { w.terminate(); reject(new Error(e.data.message)); }
            };
            w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'The mesh builder stopped.')); };
            w.postMessage({ input: { positions: d0.positions, scales: d0.scales, rotations: d0.rotations, opacity: d0.opacity, fdc: d0.fdc, indices: ids, A: st.scene.A, t: st.scene.t }, params: { resolution: o.res, iso: o.iso / 100, minOpacity: 0, smooth: o.smooth, minPiece: o.piece / 100, box } });
          });
          $('busyCancel').classList.add('hidden');
          const axes = o.fmt === 'glb' ? 'y-up' : ex.axes;
          const nv = mesh.positions.length / 3;
          if (!mesh.indices.length) throw new Error('No surface was found. Try a lower surface threshold or more detail.');
          for (let i = 0; i < nv; i++) {
            const e = toExport([mesh.positions[3 * i], mesh.positions[3 * i + 1], mesh.positions[3 * i + 2]], axes);
            mesh.positions[3 * i] = e[0]; mesh.positions[3 * i + 1] = e[1]; mesh.positions[3 * i + 2] = e[2];
            if (axes === 'z-up') { const ny = mesh.normals[3 * i + 1], nz = mesh.normals[3 * i + 2]; mesh.normals[3 * i + 1] = -nz; mesh.normals[3 * i + 2] = ny; }
          }
          const chunks = o.fmt === 'glb' ? F.writeGlb(mesh) : o.fmt === 'obj' ? F.writeObj(mesh) : F.writeMeshPly(mesh);
          await writeChunks(p, chunks, 'Writing the mesh…'); busy(false);
          toast('Exported a mesh with ' + fmt(mesh.indices.length / 3) + ' triangles (grid cell ' + fmtLen(mesh.voxel * st.scale) + ').', 6000);
        } catch (e) { busy(false); $('busyCancel').classList.add('hidden'); if (e.message !== 'cancelled') alertBox('Export failed', escapeHtml(e.message)); }
      });
    });
  }

  function helpDialog() {
    showDialog(`<h3>Keys and mouse</h3><div class="keys">
      <b>Left drag</b><span>Orbit (Move tool) or use the current tool</span>
      <b>Right drag</b><span>Orbit (look around in Fly mode)</span>
      <b>Middle drag, Ctrl+drag</b><span>Pan</span>
      <b>Wheel</b><span>Zoom (move forward in Fly mode)</span>
      <b>Double-click</b><span>Orbit around that point</span>
      <b>W A S D, Q E</b><span>Move forward, left, back, right, down, up (Shift: faster)</span>
      <b>V P R L B X G M</b><span>Move, Pick, Box, Lasso, Brush, Volume, GCP, Measure tools</span>
      <b>Shift / Ctrl + select</b><span>Add to / remove from the selection</span>
      <b>[ and ]</b><span>Brush size</span>
      <b>Delete</b><span>Delete the selected splats</span>
      <b>H, Shift+H</b><span>Hide selected, show hidden</span>
      <b>Ctrl+A, Ctrl+Shift+A, Ctrl+I</b><span>Select all, none, invert</span>
      <b>Ctrl+Z, Ctrl+Y</b><span>Undo, redo</span>
      <b>F, T, Home, C</b><span>Frame selection, top view, reset view, show centres</span>
      <b>Ctrl+S</b><span>Save the cleaned splats</span></div>
      <p class="note">Typical clean-up: set the Up direction, select detached clusters and floaters, press Delete, crop with the volume box, then save. Deleted splats stay recoverable with Undo until you close the file.</p>
      <div class="actions"><button data-close class="primary">Close</button></div>`);
  }


  // ---------------- georeferencing with control points ----------------
  const geoDisplay = () => st.gcps;
  function gcpKey() { return st.file ? 'gcp:' + st.file.name + ':' + st.scene.n : null; }
  function gcpStore() {
    const k = gcpKey(); if (!k) return;
    try { localStorage.setItem(k, G.writeGcpFile(st.gcps, Number($('gEpsg').value) || 0)); } catch (e) { /* storage full: not critical */ }
  }
  function gcpRestore() {
    const k = gcpKey(); const txt = k && localStorage.getItem(k);
    $('gEpsg').value = '';
    if (!txt) return;
    const r = G.readGcpFile(txt); if (!r) return;
    st.gcps = r.gcps; if (r.epsg) $('gEpsg').value = r.epsg;
    st.gcpActive = st.gcps.findIndex((g) => !g.model);
    if (st.gcps.length) setTimeout(() => toast('Restored ' + st.gcps.length + ' control points saved with this file. Press Solve to georeference.'), 1500);
  }
  function gcpChanged() { gcpStore(); gcpRender(); requestRender(); }
  function nextName() { let k = st.gcps.length + 1; const names = new Set(st.gcps.map((g) => g.name)); while (names.has('GCP' + k)) k++; return 'GCP' + k; }

  function gcpRender() {
    const list = $('gList'); list.innerHTML = '';
    const res = st.geoSolved && st.geoSolved.result;
    const lim = res ? Math.max(3 * res.rms3D, 0.01) : 0;
    st.gcps.forEach((g, i) => {
      const r = res && res.residuals[i];
      const row = document.createElement('div'); row.className = 'gcp' + (i === st.gcpActive ? ' active' : '');
      row.innerHTML = `<div class="l1"><input type="checkbox" class="guse" title="Use this point in the solution (untick to keep it as a check point)" ${g.use ? 'checked' : ''}>
        <input type="text" class="gname" value="${escapeHtml(g.name)}">
        <span class="gstat ${g.model ? 'ok' : ''}">${g.model ? 'on model' : 'pick on model'}${g.real ? '' : ', no coordinates'}</span>
        <span class="gres ${r && r.d3 > lim ? 'bad' : ''}" title="${r ? 'dX ' + r.dx.toFixed(3) + ', dY ' + r.dy.toFixed(3) + ', dZ ' + r.dz.toFixed(3) : ''}">${r ? (g.use ? '' : 'check ') + fmtM(r.d3) : ''}</span>
        <button class="gdel" title="Remove this point">×</button></div>
        <div class="l2"><input type="number" step="any" class="gx" placeholder="X east" value="${g.real ? Number(g.real[0].toFixed(3)) : ''}"><input type="number" step="any" class="gy" placeholder="Y north" value="${g.real ? Number(g.real[1].toFixed(3)) : ''}"><input type="number" step="any" class="gz" placeholder="Z height" value="${g.real ? Number(g.real[2].toFixed(3)) : ''}"></div>`;
      row.addEventListener('mousedown', () => { if (st.gcpActive !== i) { st.gcpActive = i; list.querySelectorAll('.gcp').forEach((el, k) => el.classList.toggle('active', k === i)); requestRender(); } });
      row.querySelector('.guse').addEventListener('change', (e) => { g.use = e.target.checked; gcpStore(); if (st.geoSolved) solveGeoref(true); });
      row.querySelector('.gname').addEventListener('change', (e) => { g.name = e.target.value.trim() || g.name; gcpStore(); requestRender(); });
      const setReal = () => {
        const v = ['.gx', '.gy', '.gz'].map((c) => row.querySelector(c).value);
        g.real = v.every((x) => x !== '' && isFinite(Number(x))) ? v.map(Number) : null; gcpStore();
      };
      row.querySelectorAll('.l2 input').forEach((el) => el.addEventListener('change', setReal));
      row.querySelector('.gdel').addEventListener('click', (e) => { e.stopPropagation(); st.gcps.splice(i, 1); if (st.gcpActive >= st.gcps.length) st.gcpActive = st.gcps.length - 1; gcpChanged(); });
      list.appendChild(row);
    });
    if (!st.gcps.length) list.innerHTML = '<div class="hint">No control points yet.</div>';
  }

  function gcpPick(i) {
    const P = st.scene.data.positions; const model = [P[3 * i], P[3 * i + 1], P[3 * i + 2]];
    if (st.gcpActive < 0 || st.gcpActive >= st.gcps.length) { st.gcps.push({ name: nextName(), model: null, real: null, use: true }); st.gcpActive = st.gcps.length - 1; }
    const g = st.gcps[st.gcpActive]; g.model = model;
    toast(g.name + ' placed on the model.' + (g.real ? '' : ' Type its X, Y, Z in the panel.'), 2500);
    const next = st.gcps.findIndex((x) => !x.model);
    st.gcpActive = next >= 0 ? next : st.gcpActive;
    gcpChanged();
  }

  async function gcpImport() {
    if (!api) return;
    let f;
    try { f = await api.openText({ title: 'Import control points (name, X, Y, Z)' }); } catch (e) { alertBox('Could not read the file', escapeHtml(e.message)); return; }
    if (!f) return;
    const own = G.readGcpFile(f.text);
    if (own && own.gcps.length && /SplatSweep control points/.test(f.text)) {
      st.gcps = own.gcps; if (own.epsg) $('gEpsg').value = own.epsg;
      st.gcpActive = st.gcps.findIndex((g) => !g.model);
      gcpChanged(); toast('Loaded ' + st.gcps.length + ' control points with their model positions.'); return;
    }
    const pts = G.parseControlPoints(f.text);
    if (!pts.length) { alertBox('No points found', 'Each line should hold a name and X, Y, Z (east, north, height), separated by commas, semicolons, tabs or spaces.'); return; }
    let added = 0, updated = 0;
    for (const p of pts) {
      const g = st.gcps.find((x) => x.name === p.name);
      if (g) { g.real = p.real; updated++; } else { st.gcps.push({ name: p.name, model: null, real: p.real, use: true }); added++; }
    }
    const m = /EPSG[:\s]*(\d{4,5})/i.exec(f.text); if (m && !$('gEpsg').value) $('gEpsg').value = m[1];
    st.gcpActive = st.gcps.findIndex((g) => !g.model);
    gcpChanged(); setTool('gcp');
    toast('Imported ' + added + ' new and ' + updated + ' updated control points. Now click each one on the model.', 6000);
  }
  async function gcpSaveFile() {
    if (!api || !st.gcps.length) { toast('No control points to save.'); return; }
    const p = await pickSave({ defaultPath: suggest('_gcp', 'csv'), filters: [{ name: 'CSV', extensions: ['csv'] }] }); if (!p) return;
    await api.writeText(p, G.writeGcpFile(st.gcps, Number($('gEpsg').value) || 0));
    toast('Saved ' + st.gcps.length + ' control points with their model positions.');
  }

  // Display origin: rounded centre of the control points, so display numbers stay small.
  function solveGeoref(quiet) {
    let result;
    try { result = G.solveGcps(st.gcps); } catch (e) { if (!quiet) alertBox('Cannot georeference yet', escapeHtml(e.message)); return null; }
    const real = st.gcps.filter((g) => g.real).map((g) => g.real);
    const origin = [0, 1, 2].map((k) => Math.round(real.reduce((a, r) => a + r[k], 0) / real.length / 100) * 100);
    const solved = { T: result.T, origin, epsg: Number($('gEpsg').value) || 0, result };
    st.geoSolved = solved;
    applyGeoref(solved);
    return solved;
  }
  function applyGeoref(solved) {
    if (!st.geo) st.manualScale = st.scale;
    solved.epsg = Number($('gEpsg').value) || 0;
    st.geo = solved; st.scale = 1;
    st.scene.setGeoref(solved.T, solved.origin);
    const opt = $('upAxis').querySelector('option[value=georef]'); opt.disabled = false; $('upAxis').value = 'georef';
    displayChanged(); geoUi(); gcpRender();
  }
  function clearGeoref() {
    if (!st.geo) { toast('Not georeferenced.'); return; }
    st.geo = null; st.scale = st.manualScale || 1;
    const up = prefs.upAxis || 'y-down'; $('upAxis').value = up; st.scene.setUpAxis(up);
    displayChanged(); geoUi(); gcpRender();
  }
  function displayChanged() {
    R.lastSortView = null; R.needSort = true;
    sceneMetrics(); resetView(); fitVolume('visible'); initFilters();
    st.meas = { a: null, b: null }; updateMeasure(); requestRender();
  }
  function geoUi() {
    const g = st.geo;
    $('mScale').disabled = !!g; $('mApply').disabled = !!g; $('mScale').value = Number(st.scale.toPrecision(6));
    const opt = $('upAxis').querySelector('option[value=georef]'); opt.disabled = !st.geoSolved;
    if (!g) { $('gResult').innerHTML = st.geoSolved ? 'Solved but turned off. Choose "Georeferenced" under Up direction, or press Solve.' : 'Not georeferenced.'; return; }
    const r = g.result;
    $('gResult').innerHTML = `<b style="color:var(--accent)">Georeferenced</b> from ${r.used} points${g.epsg ? ' · EPSG:' + g.epsg : ''}<br>
      RMSE: horizontal ${fmtM(r.rmsXY)} · height ${fmtM(r.rmsZ)} · 3D ${fmtM(r.rms3D)}${r.checks ? '<br>Check points (' + r.checks + '): ' + fmtM(r.checkRms) : ''}<br>
      Scale ${r.T.s.toPrecision(6)} m per model unit · view origin ${g.origin.map((v) => v.toFixed(0)).join(', ')}`;
  }
  function geoSaveTransform() {
    const g = st.geo; const T = g.T;
    return { s: T.s, R: T.R, q: T.q, t: T.t.map((v, k) => v - g.origin[k]),
      comment: 'SplatSweep georeferenced: X east, Y north, Z up, relative to origin ' + g.origin.join(' ') + (g.epsg ? ' EPSG:' + g.epsg : '') };
  }
  function geoOriginText() {
    const g = st.geo; const r = g.result;
    return ['SplatSweep georeferenced splats', 'Coordinates in the splat file are X east, Y north, Z up, relative to this origin.', 'Add the origin to get real coordinates.',
      'origin_x ' + g.origin[0], 'origin_y ' + g.origin[1], 'origin_z ' + g.origin[2], 'epsg ' + (g.epsg || 'not set'),
      'control_points_used ' + r.used, 'rmse_3d_m ' + r.rms3D.toFixed(4), 'scale_m_per_model_unit ' + r.T.s.toPrecision(8), ''].join('\n');
  }
  function drawLabels() {
    lctx.clearRect(0, 0, labels.width, labels.height);
    if (!st.scene || !st.gcps.length) return;
    const mvp = M.mul(projMatrix(), viewMatrix());
    const w = labels.width, h = labels.height;
    lctx.font = '12px Segoe UI, system-ui, sans-serif'; lctx.textBaseline = 'bottom';
    const res = st.geoSolved && st.geoSolved.result;
    st.gcps.forEach((g, i) => {
      if (!g.model) return;
      const p = st.scene.toDisplay(g.model);
      const cw = mvp[3] * p[0] + mvp[7] * p[1] + mvp[11] * p[2] + mvp[15]; if (cw <= 0) return;
      const x = ((mvp[0] * p[0] + mvp[4] * p[1] + mvp[8] * p[2] + mvp[12]) / cw * 0.5 + 0.5) * w;
      const y = (0.5 - (mvp[1] * p[0] + mvp[5] * p[1] + mvp[9] * p[2] + mvp[13]) / cw * 0.5) * h;
      const r = res && res.residuals[i];
      const text = g.name + (r && st.geo ? '  ' + fmtM(r.d3) : '');
      const tw = lctx.measureText(text).width;
      lctx.fillStyle = 'rgba(15,18,22,0.75)'; lctx.fillRect(x + 7, y - 20, tw + 8, 17);
      lctx.fillStyle = i === st.gcpActive ? '#ffc61a' : '#ff7ad9'; lctx.fillText(text, x + 11, y - 5);
      lctx.beginPath(); lctx.arc(x, y, 5, 0, Math.PI * 2); lctx.strokeStyle = lctx.fillStyle; lctx.lineWidth = 1.5; lctx.stroke();
    });
  }
  $('gImport').addEventListener('click', () => command('gcp-import'));
  $('gSaveFile').addEventListener('click', () => command('gcp-save'));
  $('gAdd').addEventListener('click', () => { if (!st.scene) return toast('Open a file first.'); st.gcps.push({ name: nextName(), model: null, real: null, use: true }); st.gcpActive = st.gcps.length - 1; gcpChanged(); setTool('gcp'); });
  $('gSolve').addEventListener('click', () => { if (!st.scene) return toast('Open a file first.'); const r = solveGeoref(false); if (r) toast('Georeferenced: 3D RMSE ' + fmtM(r.result.rms3D) + ' from ' + r.result.used + ' points. Exports now use real-world coordinates.', 6000); });
  $('gClear').addEventListener('click', () => st.scene && clearGeoref());
  $('gFrame').addEventListener('click', () => {
    if (!st.scene) return; const pts = st.gcps.filter((g) => g.model).map((g) => st.scene.toDisplay(g.model));
    if (!pts.length) return toast('No control points placed on the model yet.');
    const b = { min: [0, 1, 2].map((k) => Math.min(...pts.map((p) => p[k]))), max: [0, 1, 2].map((k) => Math.max(...pts.map((p) => p[k]))) };
    const pad = st.size * 0.05; b.min = b.min.map((v) => v - pad); b.max = b.max.map((v) => v + pad); frameBounds(b);
  });
  $('gEpsg').addEventListener('change', () => { gcpStore(); if (st.geo) { st.geo.epsg = Number($('gEpsg').value) || 0; geoUi(); } });
  window.__ssGeo = { solve: () => solveGeoref(false), gcps: geoDisplay };

  setTool('nav');
  updateStats();
  // Test hook
  window.__ssCommand = command;
  window.__ssLoadBytes = loadBytes;
})();
