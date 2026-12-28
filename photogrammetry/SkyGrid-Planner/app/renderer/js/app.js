/* SkyGrid Planner - user interface. */
(function () {
  'use strict';
  const E = window.Engine, F = window.Formats, D = window.desktop || null;
  const STORE = 'skygrid.missions.v1', PREFS = 'skygrid.prefs.v1';
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // ---------- State ----------
  let missions = [];
  let prefs = { basemap: 'esri', customUrl: '', view: [33.8938, 35.5018, 13], lastSettings: null };
  let currentId = null;
  let mode = 'idle'; // idle | draw-area | draw-line | place-orbit
  let drawPts = [];
  let locked = false;
  const history = {}; // id -> stack of geometry snapshots
  const elevCache = new Map();
  let terrainState = { status: 'none', msg: '' };
  let lastRoute = null;

  try { missions = JSON.parse(localStorage.getItem(STORE) || '[]'); } catch (e) { missions = []; }
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREFS) || '{}')); } catch (e) { /* keep defaults */ }

  const cur = () => missions.find((m) => m.id === currentId) || null;
  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      localStorage.setItem(STORE, JSON.stringify(missions));
      localStorage.setItem(PREFS, JSON.stringify(prefs));
    }, 250);
  }

  function toast(msg, ms) {
    const t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(t._t); t._t = setTimeout(() => { t.hidden = true; }, ms || 3500);
  }
  async function ask(message, detail, buttons) {
    if (D) return D.confirm(message, detail, buttons);
    return window.confirm(message + (detail ? '\n\n' + detail : '')) ? 0 : 1;
  }

  // ---------- Map ----------
  const map = L.map('map', { zoomControl: true, doubleClickZoom: false, attributionControl: true }).setView([prefs.view[0], prefs.view[1]], prefs.view[2]);
  map.zoomControl.setPosition('topleft');
  const BASEMAPS = {
    esri: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', attr: 'Imagery © Esri, Maxar, Earthstar Geographics', max: 20 },
    topo: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', attr: '© Esri and contributors', max: 19 },
    streets: { url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', attr: '© Esri and contributors', max: 19 },
    otm: { url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', attr: '© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)', max: 17 }
  };
  const LABELS = 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}';
  let baseLayers = [];
  function setBasemap(key) {
    baseLayers.forEach((l) => map.removeLayer(l)); baseLayers = [];
    if (key === 'custom') {
      if (!prefs.customUrl) { key = 'esri'; }
      else baseLayers.push(L.tileLayer(prefs.customUrl, { maxZoom: 22, maxNativeZoom: 20, attribution: 'Custom tiles' }));
    }
    if (key !== 'custom') {
      const b = BASEMAPS[key === 'esri-labels' ? 'esri' : key] || BASEMAPS.esri;
      baseLayers.push(L.tileLayer(b.url, { maxZoom: 22, maxNativeZoom: b.max, attribution: b.attr }));
      if (key === 'esri-labels') baseLayers.push(L.tileLayer(LABELS, { maxZoom: 22, maxNativeZoom: 19 }));
    }
    baseLayers.forEach((l) => l.addTo(map).bringToBack());
    prefs.basemap = key; $('#basemap').value = key; persist();
  }
  $('#basemap').addEventListener('change', async (e) => {
    if (e.target.value === 'custom') {
      const url = await promptText('Custom XYZ tile URL', 'Example: https://example.com/tiles/{z}/{x}/{y}.png', prefs.customUrl);
      if (url && /^https:\/\/.+\{z\}.+\{x\}.+\{y\}|^https:\/\/.+\{z\}.+\{y\}.+\{x\}/.test(url)) { prefs.customUrl = url; setBasemap('custom'); }
      else { if (url) toast('That URL needs https:// and {z}, {x} and {y}.'); setBasemap(prefs.basemap === 'custom' ? 'esri' : prefs.basemap); }
    } else setBasemap(e.target.value);
  });
  setBasemap(prefs.basemap);

  const shapeLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const handleLayer = L.layerGroup().addTo(map);
  const drawLayer = L.layerGroup().addTo(map);

  map.on('moveend', () => { const c = map.getCenter(); prefs.view = [c.lat, c.lng, map.getZoom()]; persist(); });
  map.on('mousemove', (e) => { $('#coords').textContent = `${e.latlng.lat.toFixed(6)}, ${e.latlng.lng.toFixed(6)}`; });

  function divIcon(cls, text, size) {
    size = size || 22;
    return L.divIcon({ className: '', html: `<div class="pin ${cls}" style="width:${size}px;height:${size}px">${text || ''}</div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
  }
  const vtxIcon = L.divIcon({ className: 'vtx', iconSize: [12, 12] });
  const midIcon = L.divIcon({ className: 'mid', iconSize: [9, 9] });

  // ---------- Geometry editing ----------
  function geomSnapshot(m) { return JSON.stringify({ polygon: m.polygon, line: m.line, center: m.center, orbitRadius: m.orbitRadius, takeoff: m.takeoff }); }
  function pushHistory(m) {
    const st = history[m.id] || (history[m.id] = []);
    st.push(geomSnapshot(m)); if (st.length > 100) st.shift();
  }
  function undo() {
    if (mode !== 'idle' && drawPts.length) { drawPts.pop(); renderDraw(); return; }
    const m = cur(); if (!m) return;
    const st = history[m.id];
    if (!st || !st.length) { toast('Nothing to undo.'); return; }
    Object.assign(m, JSON.parse(st.pop()));
    changed(true);
  }

  function setHint(text) { const h = $('#hint'); if (text) { h.textContent = text; h.hidden = false; } else h.hidden = true; }

  function startDraw(m) {
    if (!m) return;
    if (locked) { toast('Editing is locked. Unlock it with the padlock.'); return; }
    drawPts = [];
    mode = m.type === 'corridor' ? 'draw-line' : m.type === 'orbit' ? 'place-orbit' : 'draw-area';
    $('#map').classList.add('drawing');
    $('#tDraw').classList.add('on');
    setHint(mode === 'draw-area' ? 'Click to add corners of the survey area. Double-click or press Enter to finish. Esc cancels.'
      : mode === 'draw-line' ? 'Click along the road, river or trail. Double-click or press Enter to finish. Esc cancels.'
        : 'Click on the subject to circle.');
    renderDraw();
  }
  function stopDraw() {
    mode = 'idle'; drawPts = []; drawLayer.clearLayers();
    $('#map').classList.remove('drawing'); $('#tDraw').classList.remove('on'); setHint(null);
  }
  function finishDraw() {
    const m = cur(); if (!m) return stopDraw();
    if (mode === 'draw-area') {
      if (drawPts.length < 3) { toast('An area needs at least 3 corners.'); return; }
      pushHistory(m); m.polygon = drawPts.slice();
    } else if (mode === 'draw-line') {
      if (drawPts.length < 2) { toast('A corridor needs at least 2 points.'); return; }
      pushHistory(m); m.line = drawPts.slice();
    }
    stopDraw(); changed(true); zoomToMission();
  }
  function renderDraw() {
    drawLayer.clearLayers();
    if (!drawPts.length) return;
    if (mode === 'draw-area' && drawPts.length >= 3) L.polygon(drawPts, { color: '#14b8a6', weight: 2, dashArray: '5 5', fillOpacity: 0.1 }).addTo(drawLayer);
    else L.polyline(drawPts, { color: '#14b8a6', weight: 2, dashArray: '5 5' }).addTo(drawLayer);
    drawPts.forEach((p, i) => {
      const mk = L.marker(p, { icon: vtxIcon }).addTo(drawLayer);
      if (i === 0 && mode === 'draw-area') mk.on('click', (e) => { L.DomEvent.stop(e); finishDraw(); });
    });
  }
  let clickTimer = null;
  map.on('click', (e) => {
    if (mode === 'idle') return;
    const p = [e.latlng.lat, e.latlng.lng];
    if (mode === 'place-orbit') {
      const m = cur(); pushHistory(m); m.center = p; stopDraw(); changed(true); return;
    }
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => { drawPts.push(p); renderDraw(); }, 180);
  });
  map.on('dblclick', (e) => {
    if (mode === 'draw-area' || mode === 'draw-line') {
      clearTimeout(clickTimer);
      const p = [e.latlng.lat, e.latlng.lng];
      const last = drawPts[drawPts.length - 1];
      if (!last || E.haversine(last, p) > 0.5) drawPts.push(p);
      finishDraw();
    }
  });

  function addVertexHandles(m, key, closed) {
    const pts = m[key];
    if (!pts || locked) return;
    pts.forEach((p, i) => {
      const mk = L.marker(p, { icon: vtxIcon, draggable: true, keyboard: false }).addTo(handleLayer);
      mk.on('dragstart', () => pushHistory(m));
      mk.on('drag', (e) => { pts[i] = [e.latlng.lat, e.latlng.lng]; liveUpdate(); });
      mk.on('dragend', () => changed(true));
      mk.on('contextmenu', (e) => {
        L.DomEvent.stop(e);
        const min = closed ? 3 : 2;
        if (pts.length <= min) { toast(`Keep at least ${min} points.`); return; }
        pushHistory(m); pts.splice(i, 1); changed(true);
      });
    });
    const n = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const mk = L.marker(mid, { icon: midIcon, draggable: true, keyboard: false }).addTo(handleLayer);
      let inserted = false;
      mk.on('dragstart', () => { pushHistory(m); pts.splice(i + 1, 0, mid); inserted = true; });
      mk.on('drag', (e) => { if (inserted) { pts[i + 1] = [e.latlng.lat, e.latlng.lng]; liveUpdate(); } });
      mk.on('dragend', () => changed(true));
    }
  }

  function drawShape(m) {
    shapeLayer.clearLayers(); handleLayer.clearLayers();
    if (!m) return;
    if (m.type === 'area' && m.polygon) {
      L.polygon(m.polygon, { color: '#f59e0b', weight: 2, fillColor: '#f59e0b', fillOpacity: 0.12, interactive: false }).addTo(shapeLayer);
      addVertexHandles(m, 'polygon', true);
    } else if (m.type === 'corridor' && m.line) {
      L.polyline(m.line, { color: '#f59e0b', weight: 3, dashArray: '8 6', interactive: false }).addTo(shapeLayer);
      const half = (Number(m.corridorWidth) || 60) / 2;
      const pr = E.makeProj(E.centroidLL(m.line));
      const P = m.line.map(pr.fwd);
      [-half, half].forEach((d) => {
        const off = P.map((p, i) => {
          const a = P[Math.max(0, i - 1)], b = P[Math.min(P.length - 1, i + 1)];
          const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
          return pr.inv({ x: p.x - dy / len * d, y: p.y + dx / len * d });
        });
        L.polyline(off, { color: '#f59e0b', weight: 1, opacity: 0.7, interactive: false }).addTo(shapeLayer);
      });
      addVertexHandles(m, 'line', false);
    } else if (m.type === 'orbit' && m.center) {
      L.circle(m.center, { radius: Number(m.orbitRadius) || 40, color: '#f59e0b', weight: 1, fillOpacity: 0.06, interactive: false }).addTo(shapeLayer);
      if (!locked) {
        const c = L.marker(m.center, { icon: divIcon('center', '◎', 22), draggable: true }).addTo(handleLayer);
        c.on('dragstart', () => pushHistory(m));
        c.on('drag', (e) => { m.center = [e.latlng.lat, e.latlng.lng]; liveUpdate(); });
        c.on('dragend', () => changed(true));
        const pr = E.makeProj(m.center);
        const rh = L.marker(pr.inv({ x: Number(m.orbitRadius) || 40, y: 0 }), { icon: vtxIcon, draggable: true, title: 'Drag to change the radius' }).addTo(handleLayer);
        rh.on('dragstart', () => pushHistory(m));
        rh.on('drag', (e) => { m.orbitRadius = Math.max(3, Math.round(E.haversine(m.center, [e.latlng.lat, e.latlng.lng]))); liveUpdate(); });
        rh.on('dragend', () => changed(true));
      }
    }
  }

  function routeColor(i, n) { return i === 0 ? '#0f766e' : '#ffffff'; }

  function drawRoute(m, route) {
    routeLayer.clearLayers();
    if (!m || !route || !route.waypoints.length) return;
    const W = route.waypoints;
    const to = E.takeoffOf(m, route);
    L.polyline(W.map((w) => w.ll), { color: '#0f172a', weight: 5, opacity: 0.35, interactive: false }).addTo(routeLayer);
    L.polyline(W.map((w) => w.ll), { color: '#ffffff', weight: 2.2, opacity: 0.95, interactive: false }).addTo(routeLayer);
    L.polyline([to, W[0].ll], { color: '#16a34a', weight: 2, dashArray: '4 6', interactive: false }).addTo(routeLayer);
    if (m.finishAction === 'goHome') L.polyline([W[W.length - 1].ll, to], { color: '#64748b', weight: 2, dashArray: '4 6', interactive: false }).addTo(routeLayer);
    if (W.length <= 3000) {
      W.forEach((w, i) => {
        if (!w.photo && !w.inserted) return;
        L.circleMarker(w.ll, { radius: w.inserted ? 3 : 2.5, color: w.inserted ? '#7c3aed' : '#0f766e', weight: 1, fillColor: w.inserted ? '#a78bfa' : '#5eead4', fillOpacity: 1, interactive: false }).addTo(routeLayer);
      });
    }
    if (route.terrain && route.terrain.low && route.terrain.low.length) {
      route.terrain.low.forEach((p) => L.circleMarker(p.ll, { radius: 4, color: p.clear < 5 ? '#dc2626' : '#f59e0b', weight: 2, fillOpacity: 0.6, interactive: false }).addTo(routeLayer));
    }
    L.marker(W[0].ll, { icon: divIcon('start', 'S', 20), interactive: false }).addTo(routeLayer);
    L.marker(W[W.length - 1].ll, { icon: divIcon('end', 'E', 20), interactive: false }).addTo(routeLayer);
    const home = L.marker(to, { icon: divIcon('home', 'H', 24), draggable: !locked, title: 'Take-off point: drag to where you will launch', zIndexOffset: 1000 }).addTo(routeLayer);
    home.on('dragstart', () => pushHistory(m));
    home.on('dragend', (e) => { m.takeoff = [e.target.getLatLng().lat, e.target.getLatLng().lng]; changed(true); });
  }

  // ---------- Planning ----------
  function computeRoute(m) {
    let route = E.plan(m);
    if (!route) return null;
    const needTerrain = m.heightMode === 'terrain' || m._checkTerrain;
    if (needTerrain) {
      const pts = E.terrainQueryPoints(m, route);
      const missing = pts.filter((p) => !elevCache.has(E.elevKey(p)));
      if (!missing.length) {
        route = E.applyTerrain(m, route, (ll) => elevCache.get(E.elevKey(ll)));
        terrainState = { status: 'ok', msg: '' };
      } else {
        scheduleTerrain(m, missing);
      }
    }
    return route;
  }

  let terrainTimer = null, terrainBusy = false;
  function scheduleTerrain(m, missing) {
    if (terrainState.status === 'error') return; // wait for the user to retry
    terrainState = { status: 'loading', msg: `Getting ground heights for ${missing.length} points…` };
    clearTimeout(terrainTimer);
    terrainTimer = setTimeout(async () => {
      if (terrainBusy) return;
      if (!D) { terrainState = { status: 'error', msg: 'Ground heights need the desktop app.' }; renderSettings(); return; }
      terrainBusy = true; terrainState = { status: 'loading', msg: `Getting ground heights for ${missing.length} points…` }; updateTerrainStatus();
      try {
        const res = await D.elevation(missing);
        if (res.ok) {
          missing.forEach((p, i) => elevCache.set(E.elevKey(p), Number(res.elevations[i]) || 0));
          terrainState = { status: 'ok', msg: '' };
        } else terrainState = { status: 'error', msg: 'Could not reach the elevation service (' + res.error + '). Check the internet connection.' };
      } catch (err) { terrainState = { status: 'error', msg: 'Could not get ground heights: ' + err.message }; }
      terrainBusy = false;
      if (cur() && cur().id === m.id) changed(false);
    }, 700);
  }

  let liveFrame = null;
  function liveUpdate() {
    if (liveFrame) return;
    liveFrame = requestAnimationFrame(() => {
      liveFrame = null;
      const m = cur(); if (!m) return;
      const route = E.plan(m);
      lastRoute = route;
      // Redraw outline without rebuilding handles (they are being dragged).
      shapeLayer.clearLayers();
      if (m.type === 'area' && m.polygon) L.polygon(m.polygon, { color: '#f59e0b', weight: 2, fillOpacity: 0.12, interactive: false }).addTo(shapeLayer);
      if (m.type === 'corridor' && m.line) L.polyline(m.line, { color: '#f59e0b', weight: 3, dashArray: '8 6', interactive: false }).addTo(shapeLayer);
      if (m.type === 'orbit' && m.center) L.circle(m.center, { radius: Number(m.orbitRadius) || 40, color: '#f59e0b', weight: 1, fillOpacity: 0.06, interactive: false }).addTo(shapeLayer);
      drawRoute(m, route);
      renderSummary(m, route);
    });
  }

  function changed(geometry) {
    const m = cur();
    if (m) { m.updated = Date.now(); }
    persist();
    const route = m ? computeRoute(m) : null;
    lastRoute = route;
    drawShape(m); drawRoute(m, route);
    renderList();
    if (geometry === 'settings') renderSummary(m, route); else renderSettings();
  }

  // ---------- Missions list ----------
  function typeLabel(t) { return t === 'corridor' ? 'Corridor' : t === 'orbit' ? 'Orbit' : 'Area'; }
  function fmtTime(s) { if (!Number.isFinite(s)) return '–'; const mm = Math.floor(s / 60), ss = Math.round(s % 60); return `${mm}:${String(ss).padStart(2, '0')}`; }
  function fmtArea(m2) { return m2 >= 10000 ? (m2 / 10000).toFixed(2) + ' ha' : Math.round(m2) + ' m²'; }

  function renderList() {
    const ul = $('#missionList');
    ul.innerHTML = '';
    $('#listEmpty').hidden = missions.length > 0;
    missions.forEach((m) => {
      const li = document.createElement('li');
      if (m.id === currentId) li.className = 'active';
      let sub = typeLabel(m.type);
      try {
        const r = E.plan(m);
        if (r) { const st = E.stats(m, r); sub += ` · ${st.photos} photos · ${fmtTime(st.timeS)}`; }
        else sub += ' · not drawn yet';
      } catch (e) { /* ignore */ }
      li.innerHTML = `<div class="mname">${esc(m.name)}</div><div class="msub">${esc(sub)}</div>`;
      li.addEventListener('click', () => select(m.id, true));
      ul.appendChild(li);
    });
    $('#btnDuplicate').disabled = $('#btnDelete').disabled = !cur();
  }

  function select(id, zoom) {
    if (mode !== 'idle') stopDraw();
    currentId = id;
    terrainState = { status: 'none', msg: '' };
    changed(false);
    if (zoom) zoomToMission();
  }

  function settingsBase() {
    const m = cur();
    if (m) {
      const keep = {};
      ['drone', 'camera', 'battery', 'altitude', 'speed', 'frontOverlap', 'sideOverlap', 'gimbalPitch', 'extend', 'captureMode', 'stopAtPhotos', 'heightMode', 'terrainThreshold', 'finishAction', 'rcLost', 'djiDroneCode', 'djiDroneSub'].forEach((k) => { keep[k] = m[k]; });
      return JSON.parse(JSON.stringify(keep));
    }
    return prefs.lastSettings ? JSON.parse(JSON.stringify(prefs.lastSettings)) : null;
  }

  function nextName(type) {
    const base = typeLabel(type) + ' mission';
    let n = 1;
    while (missions.some((m) => m.name === `${base} ${n}`)) n++;
    return `${base} ${n}`;
  }

  function newMission(kind) {
    hideMenus();
    const type = kind === 'quick' ? 'area' : kind;
    const base = settingsBase();
    if (base && cur() && cur().type === 'orbit' && type !== 'orbit') { base.altitude = 80; base.gimbalPitch = -90; }
    const m = E.newMission(type, base);
    if (type === 'orbit' && base && cur() && cur().type !== 'orbit') { m.altitude = 40; m.gimbalPitch = -30; }
    m.name = nextName(type);
    if (kind === 'quick') {
      const b = map.getBounds();
      const side = Math.max(60, Math.min(400, E.haversine([b.getSouth(), b.getWest()], [b.getSouth(), b.getEast()]) * 0.3));
      const c = map.getCenter();
      m.polygon = E.boxAround([c.lat, c.lng], Math.round(side / 10) * 10, 0);
    }
    missions.unshift(m);
    select(m.id, false);
    if (kind !== 'quick') startDraw(m); else zoomToMission();
  }

  async function duplicate() {
    const m = cur(); if (!m) return;
    const c = JSON.parse(JSON.stringify(m));
    c.id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    c.name = m.name + ' (copy)'; c.created = c.updated = Date.now();
    c.polygon = null; c.line = null; c.center = null; c.takeoff = null;
    const idx = missions.indexOf(m);
    missions.splice(idx, 0, c);
    select(c.id, false);
    startDraw(c);
  }

  async function del() {
    const m = cur(); if (!m) return;
    const r = await ask(`Delete "${m.name}"?`, 'This cannot be undone. Save a workspace file first if you may need it.', ['Delete', 'Cancel']);
    if (r !== 0) return;
    const idx = missions.indexOf(m);
    missions.splice(idx, 1);
    currentId = missions.length ? missions[Math.min(idx, missions.length - 1)].id : null;
    changed(false);
  }

  function zoomToMission() {
    const m = cur(); if (!m) return;
    let pts = [];
    if (m.polygon) pts = pts.concat(m.polygon);
    if (m.line) pts = pts.concat(m.line);
    if (m.center) { const pr = E.makeProj(m.center); const r = Number(m.orbitRadius) || 40; pts.push(pr.inv({ x: -r, y: -r }), pr.inv({ x: r, y: r })); }
    if (m.takeoff) pts.push(m.takeoff);
    if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 19 });
  }

  // ---------- Settings panel ----------
  function num(id, label, val, unit, attrs) {
    return `<div class="field"><label for="f_${id}">${label}</label><div class="unit"><input type="number" id="f_${id}" data-k="${id}" value="${val}" ${attrs || ''}><span>${unit || ''}</span></div></div>`;
  }
  function sel(id, label, val, opts) {
    return `<div class="field"><label for="f_${id}">${label}</label><select id="f_${id}" data-k="${id}">${opts.map(([v, t]) => `<option value="${v}"${String(v) === String(val) ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select></div>`;
  }
  function range(id, label, val, min, max) {
    return `<div class="range-row"><label for="f_${id}">${label}</label><input type="range" id="f_${id}" data-k="${id}" min="${min}" max="${max}" value="${val}"><output id="o_${id}">${val}%</output></div>`;
  }

  function renderSettings() {
    const m = cur();
    const body = $('#settingsBody');
    if (!m) {
      body.innerHTML = '<div class="placeholder"><p><b>No mission selected.</b></p><p>Choose <b>New mission</b> to draw a survey area, a corridor or an orbit, or import a KML/KMZ outline.</p></div>';
      return;
    }
    const cam = E.cameraOf(m);
    const gsd = E.gsdCm(cam, Number(m.altitude) || 80);
    const droneOpts = Object.keys(E.DRONES).map((k) => [k, E.DRONES[k].label]);
    let h = `<div class="mtitle"><input id="f_name" data-k="name" value="${esc(m.name)}" spellcheck="false"><span class="tag">${typeLabel(m.type)}</span></div>`;
    h += '<div class="card"><h3>Drone and camera</h3>' + sel('drone', 'Drone', m.drone, droneOpts);
    if (m.drone === 'custom') {
      h += num('cam.sensorW', 'Sensor width', cam.sensorW, 'mm', 'step="0.01"') + num('cam.sensorH', 'Sensor height', cam.sensorH, 'mm', 'step="0.01"') +
        num('cam.focal', 'Real focal length', cam.focal, 'mm', 'step="0.01"') + num('cam.imgW', 'Image width', cam.imgW, 'px') + num('cam.imgH', 'Image height', cam.imgH, 'px') +
        num('battery', 'Battery (rated)', m.battery || 30, 'min');
    } else {
      h += `<div class="sub">${cam.sensorW}×${cam.sensorH} mm sensor, ${cam.focal} mm lens, ${cam.imgW}×${cam.imgH} px</div>`;
    }
    h += '</div>';

    h += '<div class="card"><h3>Height and image detail</h3>';
    h += num('altitude', m.type === 'orbit' ? 'Height (first ring)' : 'Height above take-off', round(m.altitude, 1), 'm', 'step="1" min="2"');
    if (m.type !== 'orbit') h += num('gsd', 'Ground resolution (GSD)', gsd.toFixed(2), 'cm/px', 'step="0.05" min="0.1"');
    h += `<div class="seg" role="group"><button data-hm="takeoff" class="${m.heightMode !== 'terrain' ? 'on' : ''}">Fixed above take-off</button><button data-hm="terrain" class="${m.heightMode === 'terrain' ? 'on' : ''}">Follow terrain</button></div>`;
    if (m.heightMode === 'terrain') {
      h += `<div class="sub">The height is kept above the ground under the drone. Extra waypoints are added where the ground changes more than the threshold.</div>`;
      h += num('terrainThreshold', 'Terrain threshold', m.terrainThreshold, 'm', 'step="1" min="1"');
    } else {
      h += `<button class="btn wide" id="btnCheckTerrain">${m._checkTerrain ? 'Refresh terrain check' : 'Check terrain clearance'}</button>`;
    }
    h += `<div class="terrain-status" id="terrainStatus"></div></div>`;

    h += '<div class="card"><h3>Flight</h3>';
    h += num('speed', 'Speed', round(m.speed, 1), 'm/s', 'step="0.5" min="1" max="15"');
    h += `<div class="sub" id="speedNote"></div>`;
    if (m.type !== 'orbit') {
      h += range('frontOverlap', 'Front overlap', m.frontOverlap, 30, 90) + range('sideOverlap', 'Side overlap', m.sideOverlap, 20, 90);
      h += num('gimbalPitch', 'Camera angle', m.gimbalPitch, '°', 'step="1" min="-90" max="0"');
      h += `<div class="sub">-90° points straight down. Use -60° to -70° for façades and 3D models.</div>`;
    }
    if (m.type === 'area') {
      h += sel('angleMode', 'Line direction', m.angleMode, [['auto', 'Automatic (fewest lines)'], ['manual', 'Manual']]);
      if (m.angleMode === 'manual') h += num('angle', 'Line bearing', m.angle, '°', 'step="1" min="0" max="179"');
    }
    if (m.type === 'area' || m.type === 'corridor') h += num('extend', 'Extend lines past the edge', m.extend, 'm', 'step="1" min="0"');
    if (m.type === 'corridor') h += num('corridorWidth', 'Corridor width', m.corridorWidth, 'm', 'step="1" min="5"');
    if (m.type === 'orbit') {
      h += num('orbitRadius', 'Radius', m.orbitRadius, 'm', 'step="1" min="3"') + num('orbitPoints', 'Photos per circle', m.orbitPoints, '', 'step="1" min="3" max="360"') +
        num('orbitRings', 'Number of circles', m.orbitRings, '', 'step="1" min="1" max="20"') + num('ringStep', 'Height between circles', m.ringStep, 'm', 'step="1"') +
        num('subjectHeight', 'Subject height', m.subjectHeight, 'm', 'step="1"') +
        `<div class="field check"><input type="checkbox" id="f_autoPitch" data-k="autoPitch" ${m.autoPitch ? 'checked' : ''}><label for="f_autoPitch">Aim the camera at the subject automatically</label></div>`;
      if (!m.autoPitch) h += num('gimbalPitch', 'Camera angle', m.gimbalPitch, '°', 'step="1" min="-90" max="30"');
    }
    if (m.type !== 'orbit') {
      h += sel('captureMode', 'Photos', m.captureMode, [['waypoint', 'Photo at each waypoint'], ['distance', 'Interval shooting (Pilot 2)']]);
      if (m.captureMode === 'waypoint') h += `<div class="field check"><input type="checkbox" id="f_stopAtPhotos" data-k="stopAtPhotos" ${m.stopAtPhotos ? 'checked' : ''}><label for="f_stopAtPhotos">Stop at each photo (sharper, slower)</label></div>`;
    }
    h += sel('finishAction', 'When finished', m.finishAction, [['goHome', 'Return home'], ['autoLand', 'Land at last waypoint'], ['gotoFirstWaypoint', 'Go to first waypoint'], ['noAction', 'Hover (no action)']]);
    h += sel('rcLost', 'If the signal is lost', m.rcLost, [['goBack', 'Return home'], ['continue', 'Continue the mission']]);
    h += '</div>';

    h += '<div class="card"><h3>Summary</h3><div id="summary"></div></div>';
    h += '<div id="warnings"></div>';
    h += '<div class="card"><h3>Export</h3><div class="export-row">' +
      '<button class="btn primary" id="btnExportDji">Export DJI KMZ (WPML)</button>' +
      '<button class="btn" id="btnExportLitchi">Litchi CSV</button><button class="btn" id="btnExportKml">KML</button><button class="btn" id="btnHelp2">How to load</button></div>';
    const dj = m.drone !== 'custom' && E.DRONES[m.drone] ? E.DRONES[m.drone].dji : null;
    h += `<details style="margin-top:8px"><summary class="sub" style="cursor:pointer;margin:0">DJI drone code (advanced)</summary>` +
      num('djiDroneCode', 'Drone code', m.djiDroneCode != null ? m.djiDroneCode : (dj ? dj.drone : ''), '', 'step="1" placeholder="none"') +
      num('djiDroneSub', 'Sub-code', m.djiDroneSub != null ? m.djiDroneSub : (dj ? dj.sub : 0), '', 'step="1"') +
      `<div class="sub">Written into the KMZ so DJI apps know which aircraft it is for. Leave as is unless DJI's app rejects the file.</div></details></div>`;
    body.innerHTML = h;
    bindSettings(m);
    renderSummary(m, lastRoute);
  }

  function round(v, d) { const k = Math.pow(10, d || 0); return Math.round((Number(v) || 0) * k) / k; }

  function bindSettings(m) {
    const body = $('#settingsBody');
    body.querySelectorAll('[data-k]').forEach((el) => {
      const k = el.dataset.k;
      const ev = el.type === 'range' || el.type === 'number' || el.id === 'f_name' ? 'input' : 'change';
      el.addEventListener(ev, () => {
        let v = el.type === 'checkbox' ? el.checked : el.value;
        if (el.type === 'number' || el.type === 'range') { if (v === '' && k.startsWith('dji')) v = null; else { v = Number(v); if (!Number.isFinite(v)) return; } }
        if (k === 'name') { m.name = v; m.updated = Date.now(); persist(); renderList(); return; }
        if (k === 'gsd') {
          if (v <= 0) return;
          m.altitude = round(E.altForGsd(E.cameraOf(m), v), 1);
          const a = $('#f_altitude'); if (a) a.value = m.altitude;
        } else if (k.startsWith('cam.')) {
          m.camera = Object.assign({}, m.camera); m.camera[k.slice(4)] = v;
        } else {
          m[k] = v;
        }
        if (k === 'altitude') { const g = $('#f_gsd'); if (g) g.value = E.gsdCm(E.cameraOf(m), v).toFixed(2); }
        if (el.type === 'range') { const o = $('#o_' + k); if (o) o.textContent = v + '%'; }
        prefs.lastSettings = settingsBase();
        const structural = ['drone', 'angleMode', 'captureMode', 'autoPitch', 'heightMode'].includes(k) || k.startsWith('dji') && false;
        if (k === 'orbitRadius') drawShape(m);
        changed(structural ? false : 'settings');
      });
    });
    body.querySelectorAll('[data-hm]').forEach((b) => b.addEventListener('click', () => { m.heightMode = b.dataset.hm; changed(false); }));
    const ct = $('#btnCheckTerrain');
    if (ct) ct.addEventListener('click', () => { m._checkTerrain = true; terrainState = { status: 'none', msg: '' }; changed(false); });
    $('#btnExportDji').addEventListener('click', () => exportMission('dji'));
    $('#btnExportLitchi').addEventListener('click', () => exportMission('litchi'));
    $('#btnExportKml').addEventListener('click', () => exportMission('kml'));
    $('#btnHelp2').addEventListener('click', () => $('#helpDlg').showModal());
  }

  function updateTerrainStatus() {
    const el = $('#terrainStatus'); if (!el) return;
    const m = cur();
    const r = lastRoute;
    if (terrainState.status === 'loading') el.textContent = terrainState.msg;
    else if (terrainState.status === 'error') {
      el.innerHTML = `<span style="color:#b91c1c">${esc(terrainState.msg)}</span> <a href="#" id="terrainRetry">Try again</a>`;
      $('#terrainRetry').addEventListener('click', (e) => { e.preventDefault(); terrainState = { status: 'none', msg: '' }; changed(false); });
    }
    else if (r && r.terrain) el.textContent = `Ground at take-off: ${Math.round(r.terrain.g0)} m above sea level. Lowest clearance: ${Math.round(r.terrain.minClear)} m. Elevation model ≈90 m grid; trees and buildings not included.`;
    else el.textContent = m && m.heightMode === 'terrain' ? 'Waiting for ground heights…' : 'Heights are above the take-off point. Ground is not checked yet.';
  }

  function renderSummary(m, route) {
    const box = $('#summary'); if (!box) return;
    if (!route) {
      box.innerHTML = `<div class="sub" style="margin:0">${m.type === 'orbit' ? 'Click on the map to place the subject.' : m.type === 'corridor' ? 'Trace the centre line on the map.' : 'Draw the survey area on the map.'}</div>`;
      $('#warnings').innerHTML = ''; updateTerrainStatus(); return;
    }
    const st = E.stats(m, route);
    const cells = [
      ['GSD', st.gsd.toFixed(2) + ' cm/px'], ['Flight time', fmtTime(st.timeS)],
      ['Photos', st.photos], ['Waypoints', st.waypoints],
      ['Distance', (st.distanceM / 1000).toFixed(2) + ' km'], [m.type === 'orbit' ? 'Circle area' : 'Area', fmtArea(st.areaM2)]
    ];
    if (st.lineSpacing) cells.push(['Line spacing', st.lineSpacing.toFixed(1) + ' m'], ['Photo spacing', st.photoSpacing.toFixed(1) + ' m']);
    if (m.type === 'area') cells.push(['Lines', st.lines], ['Line bearing', Math.round(st.angle) + '°']);
    if (m.type === 'corridor') cells.push(['Lines', st.lines], ['Corridor length', Math.round(route.lengthM) + ' m']);
    cells.push(['Batteries', st.batteries.toFixed(1)]);
    let h = '<div class="summary">' + cells.map(([a, b]) => `<div><span>${a}</span><b>${b}</b></div>`).join('') + '</div>';
    const notes = [];
    const to = E.takeoffOf(m, route);
    notes.push(`Out-leg ${Math.round(E.haversine(to, route.waypoints[0].ll))} m from take-off to the first waypoint, after climbing to ${Math.round(route.securityHeight || Math.max(30, E.execHeights(route)[0]))} m.`);
    if (route.terrain) notes.push(`Set the return-to-home altitude in the DJI app to at least ${route.terrain.rthHeight} m.`);
    else notes.push(`Set the return-to-home altitude to at least ${Math.max(30, Math.ceil(Math.max.apply(null, E.execHeights(route)) / 5) * 5)} m, and more if the ground rises.`);
    if (m.type === 'orbit') notes.push(`Camera ${route.waypoints[0].gimbal.toFixed(0)}° at ${route.orbit.slant.toFixed(0)} m from the subject.`);
    h += '<ul class="notes">' + notes.map((n) => `<li>${esc(n)}</li>`).join('') + '</ul>';
    box.innerHTML = h;
    const sn = $('#speedNote');
    if (sn) sn.textContent = st.photoIntervalS ? `A photo every ${st.photoIntervalS.toFixed(1)} s (${st.photoSpacing.toFixed(1)} m).` : '';
    const ws = E.warnings(m, route, st);
    if (m.heightMode === 'terrain' && !route.terrain) ws.unshift({ level: 'warn', text: 'Terrain follow is on, but ground heights are not loaded yet. Export waits for them.' });
    $('#warnings').innerHTML = ws.map((w) => `<div class="warn ${w.level}">${esc(w.text)}</div>`).join('');
    updateTerrainStatus();
  }

  // ---------- Export ----------
  function safeName(s) { return String(s || 'mission').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'mission'; }

  async function ensureTerrainReady(m) {
    if (m.heightMode !== 'terrain') return true;
    for (let i = 0; i < 60; i++) {
      const r = computeRoute(m);
      if (r && r.terrain) return true;
      if (terrainState.status === 'error') return false;
      await new Promise((res) => setTimeout(res, 500));
    }
    return false;
  }

  async function exportMission(kind) {
    const m = cur(); if (!m) return;
    if (!(await ensureTerrainReady(m))) { toast('Ground heights are not available, so a terrain-follow mission cannot be exported. Check the internet connection or switch to "Fixed above take-off".', 6000); return; }
    const route = computeRoute(m);
    if (!route || !route.waypoints.length) { toast('Draw the mission on the map first.'); return; }
    const st = E.stats(m, route);
    const ws = E.warnings(m, route, st);
    const block = ws.find((w) => w.level === 'block');
    if (block) {
      const r = await ask('This flight passes too close to the ground.', block.text + '\n\nExport anyway?', ['Cancel', 'Export anyway']);
      if (r !== 1) return;
    }
    if (kind === 'litchi' && route.waypoints.length > 99) {
      toast(`Litchi takes at most 99 waypoints and this plan has ${route.waypoints.length}. Use interval shooting or a smaller area.`, 6000); return;
    }
    let data, filters, name;
    if (kind === 'dji') { data = await F.buildDjiKmz(m, route); filters = [{ name: 'DJI waypoint KMZ', extensions: ['kmz'] }]; name = safeName(m.name) + '.kmz'; }
    else if (kind === 'litchi') { data = F.buildLitchiCsv(m, route); filters = [{ name: 'Litchi CSV', extensions: ['csv'] }]; name = safeName(m.name) + '_litchi.csv'; }
    else { data = F.buildKml(m, route); filters = [{ name: 'KML', extensions: ['kml'] }]; name = safeName(m.name) + '.kml'; }
    const res = await saveFile(name, filters, data);
    if (res && !res.canceled) toast('Saved ' + (res.path || name) + '. Check the mission on site before flying.', 5000);
  }

  async function saveFile(name, filters, data) {
    if (D) return D.saveFile(name, filters, data instanceof Uint8Array ? data : data);
    const blob = new Blob([data]); const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name; a.click();
    return { canceled: false, path: name };
  }

  async function saveWorkspace() {
    hideMenus();
    const clean = missions.map((m) => { const c = Object.assign({}, m); delete c._checkTerrain; return c; });
    const data = JSON.stringify({ app: 'SkyGrid Planner', version: 1, saved: new Date().toISOString(), missions: clean, prefs: { basemap: prefs.basemap, customUrl: prefs.customUrl } }, null, 1);
    const d = new Date();
    const res = await saveFile(`skygrid-workspace-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.json`, [{ name: 'SkyGrid workspace', extensions: ['json'] }], data);
    if (res && !res.canceled) toast('Workspace saved.');
  }

  async function exportAllKml() {
    hideMenus();
    const parts = [];
    for (const m of missions) {
      const r = E.plan(m); if (!r) continue;
      const k = F.buildKml(m, r);
      parts.push(`  <Folder><name>${esc(m.name)}</name>\n` + k.slice(k.indexOf('<Style id="area">') - 4, k.lastIndexOf('</Document>')) + '  </Folder>\n');
    }
    if (!parts.length) { toast('No drawn missions to export.'); return; }
    const data = '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n<Document><name>SkyGrid missions</name>\n' + parts.join('') + '</Document>\n</kml>\n';
    const res = await saveFile('skygrid-missions.kml', [{ name: 'KML', extensions: ['kml'] }], data);
    if (res && !res.canceled) toast('Saved ' + parts.length + ' missions.');
  }

  // ---------- Import ----------
  async function importFiles(files) {
    let made = 0;
    for (const file of files) {
      if (file.size > 25 * 1024 * 1024) { toast(file.name + ' is larger than 25 MB.'); continue; }
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const res = await F.readImportFile(file.name, bytes);
        if (res.workspace) {
          const list = (res.workspace && res.workspace.missions) || [];
          if (!Array.isArray(list)) throw new Error('This is not a SkyGrid workspace file.');
          const r = await ask(`Open workspace with ${list.length} missions`, 'Add them to your current missions, or replace your current missions?', ['Add', 'Replace', 'Cancel']);
          if (r === 2) continue;
          if (r === 1) missions = [];
          list.forEach((m) => { if (missions.some((x) => x.id === m.id)) m.id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); missions.push(Object.assign({}, E.DEFAULTS, m)); made++; });
          if (list[0]) currentId = list[0].id;
        } else {
          const base = settingsBase();
          const group = file.name.replace(/\.(kml|kmz)$/i, '');
          res.shapes.forEach((s) => {
            const type = s.kind === 'polygon' ? 'area' : s.kind === 'line' ? 'corridor' : 'orbit';
            const m = E.newMission(type, base);
            if (type === 'orbit') { m.altitude = 40; m.gimbalPitch = -30; }
            m.name = res.shapes.length > 1 ? `${group}: ${s.name}` : s.name;
            if (type === 'area') m.polygon = s.coords; else if (type === 'corridor') m.line = s.coords; else m.center = s.coords;
            missions.unshift(m); made++; currentId = m.id;
          });
          if (!res.shapes.length) toast('No areas, lines or points found in ' + file.name + '.');
        }
      } catch (err) { toast('Could not read ' + file.name + ': ' + err.message, 6000); }
    }
    if (made) { changed(false); zoomToMission(); toast(`Imported ${made} mission${made > 1 ? 's' : ''}.`); }
  }
  $('#fileInput').addEventListener('change', (e) => { importFiles(Array.from(e.target.files)); e.target.value = ''; });
  const openImport = () => { hideMenus(); $('#fileInput').click(); };
  document.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer && e.dataTransfer.files.length) importFiles(Array.from(e.dataTransfer.files)); });

  // ---------- Small dialogs ----------
  function promptText(title, hint, value) {
    return new Promise((resolve) => {
      const d = document.createElement('dialog');
      d.innerHTML = `<form method="dialog"><h2 style="font-size:16px">${esc(title)}</h2><p class="sub">${esc(hint)}</p><input style="width:460px;padding:6px" value="${esc(value || '')}"><div class="dlg-actions" style="margin-top:12px"><button class="btn" value="cancel">Cancel</button> <button class="btn primary" value="ok">OK</button></div></form>`;
      document.body.appendChild(d);
      d.addEventListener('close', () => { resolve(d.returnValue === 'ok' ? d.querySelector('input').value.trim() : null); d.remove(); });
      d.showModal();
    });
  }

  // ---------- Toolbar, menus, keys ----------
  function hideMenus() { document.querySelectorAll('.menu').forEach((m) => { m.hidden = true; }); }
  $('#btnNew').addEventListener('click', (e) => { e.stopPropagation(); const mm = $('#menuNew'); const was = mm.hidden; hideMenus(); mm.hidden = !was; });
  $('#btnWorkspace').addEventListener('click', (e) => { e.stopPropagation(); const mm = $('#menuWorkspace'); const was = mm.hidden; hideMenus(); mm.hidden = !was; });
  document.addEventListener('click', hideMenus);
  document.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => newMission(b.dataset.new)));
  document.querySelectorAll('#menuWorkspace [data-cmd]').forEach((b) => b.addEventListener('click', () => command(b.dataset.cmd)));
  $('#btnImport').addEventListener('click', openImport);
  $('#btnDuplicate').addEventListener('click', duplicate);
  $('#btnDelete').addEventListener('click', del);
  $('#btnHelp').addEventListener('click', () => $('#helpDlg').showModal());
  $('#tDraw').addEventListener('click', () => { const m = cur(); if (!m) { toast('Create or select a mission first.'); return; } if (mode !== 'idle') stopDraw(); else startDraw(m); });
  $('#tUndo').addEventListener('click', undo);
  $('#tClear').addEventListener('click', () => { const m = cur(); if (!m || locked) return; pushHistory(m); m.polygon = null; m.line = null; m.center = null; changed(true); startDraw(m); });
  $('#tZoom').addEventListener('click', zoomToMission);
  $('#tLock').addEventListener('click', () => { locked = !locked; $('#tLock').textContent = locked ? '🔒' : '🔓'; $('#tLock').classList.toggle('on', locked); $('#tLock').title = locked ? 'Unlock editing' : 'Lock editing'; changed(true); });
  $('#gotoForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const mt = $('#gotoInput').value.trim().match(/^(-?\d+(?:\.\d+)?)\s*[,; ]\s*(-?\d+(?:\.\d+)?)$/);
    if (!mt) { toast('Type a position like 33.8938, 35.5018'); return; }
    const lat = Number(mt[1]), lon = Number(mt[2]);
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) { toast('That position is out of range.'); return; }
    map.setView([lat, lon], Math.max(map.getZoom(), 16));
  });

  function command(cmd) {
    if (cmd === 'new-area') newMission('area');
    else if (cmd === 'import') openImport();
    else if (cmd === 'save-workspace') saveWorkspace();
    else if (cmd === 'export-dji') exportMission('dji');
    else if (cmd === 'export-all-kml') exportAllKml();
    else if (cmd === 'undo') undo();
    else if (cmd === 'help') $('#helpDlg').showModal();
  }
  if (D) D.onMenu(command);

  document.addEventListener('keydown', (e) => {
    const inField = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement && document.activeElement.tagName);
    if (e.key === 'Escape' && mode !== 'idle') { stopDraw(); changed(true); }
    else if (e.key === 'Enter' && (mode === 'draw-area' || mode === 'draw-line') && !inField) finishDraw();
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !inField) { e.preventDefault(); undo(); }
  });

  // ---------- Start ----------
  if (missions.length) { currentId = missions[0].id; changed(false); zoomToMission(); }
  else { renderList(); renderSettings(); }
  window.__skygrid = { newMission, select, get missions() { return missions; }, cur, map, changed, elevCache, startDraw, finishDraw, setDraw: (pts) => { drawPts = pts; } };
})();
