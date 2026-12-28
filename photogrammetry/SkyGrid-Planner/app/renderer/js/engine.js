/* SkyGrid Planner - flight planning engine.
 * Pure geometry and planning: no DOM, no map. Works in the app and in Node (tests).
 * Coordinates are [lat, lon] in WGS84 degrees. Heights are metres.
 */
(function (root) {
  'use strict';

  const R = 6378137;
  const D2R = Math.PI / 180;

  // Camera specs: sensor width/height (mm), real focal length (mm), image size (px).
  // battery: rated flight time in minutes. dji: WPML drone/payload codes where known.
  const DRONES = {
    mini4pro: { label: 'DJI Mini 4 Pro', camera: { sensorW: 9.6, sensorH: 7.2, focal: 6.72, imgW: 4032, imgH: 3024 }, battery: 34, dji: { drone: 68, sub: 0 } },
    mini3pro: { label: 'DJI Mini 3 / Mini 3 Pro', camera: { sensorW: 9.6, sensorH: 7.2, focal: 6.72, imgW: 4032, imgH: 3024 }, battery: 34, dji: null },
    air3: { label: 'DJI Air 3 (wide camera)', camera: { sensorW: 9.6, sensorH: 7.2, focal: 6.72, imgW: 4032, imgH: 3024 }, battery: 46, dji: null },
    mavic3: { label: 'DJI Mavic 3 / 3 Classic / 3 Pro (main camera)', camera: { sensorW: 17.3, sensorH: 13.0, focal: 12.29, imgW: 5280, imgH: 3956 }, battery: 43, dji: null },
    m3e: { label: 'DJI Mavic 3 Enterprise (M3E)', camera: { sensorW: 17.3, sensorH: 13.0, focal: 12.29, imgW: 5280, imgH: 3956 }, battery: 45, dji: { drone: 77, sub: 0, payload: 66 } },
    m3m: { label: 'DJI Mavic 3 Multispectral (RGB)', camera: { sensorW: 17.3, sensorH: 13.0, focal: 12.29, imgW: 5280, imgH: 3956 }, battery: 43, dji: { drone: 77, sub: 2, payload: 68 } },
    p4p: { label: 'DJI Phantom 4 Pro / Pro V2 / RTK', camera: { sensorW: 13.2, sensorH: 8.8, focal: 8.8, imgW: 5472, imgH: 3648 }, battery: 28, dji: null },
    mini2: { label: 'DJI Mini 2 / Mini SE', camera: { sensorW: 6.17, sensorH: 4.55, focal: 4.49, imgW: 4000, imgH: 3000 }, battery: 31, dji: null },
    custom: { label: 'Custom camera', camera: { sensorW: 13.2, sensorH: 8.8, focal: 8.8, imgW: 5472, imgH: 3648 }, battery: 30, dji: null }
  };

  const DEFAULTS = {
    type: 'area',
    drone: 'mini4pro',
    camera: Object.assign({}, DRONES.custom.camera),
    battery: 30,
    altitude: 80,
    speed: 6,
    frontOverlap: 75,
    sideOverlap: 70,
    gimbalPitch: -90,
    angleMode: 'auto',
    angle: 0,
    extend: 10,
    captureMode: 'waypoint', // 'waypoint' = a waypoint with a photo at every photo position; 'distance' = interval shooting
    stopAtPhotos: true,
    heightMode: 'takeoff', // 'takeoff' | 'terrain'
    terrainThreshold: 5,
    finishAction: 'goHome',
    rcLost: 'goBack', // 'goBack' (return home) | 'continue'
    corridorWidth: 60,
    orbitRadius: 40,
    orbitPoints: 24,
    orbitRings: 1,
    ringStep: 10,
    subjectHeight: 0,
    autoPitch: true,
    polygon: null,
    line: null,
    center: null,
    takeoff: null
  };

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

  function makeProj(origin) {
    const lat0 = origin[0], lon0 = origin[1];
    const k = Math.cos(lat0 * D2R);
    return {
      fwd: (p) => ({ x: (p[1] - lon0) * D2R * R * k, y: (p[0] - lat0) * D2R * R }),
      inv: (q) => [lat0 + q.y / (R * D2R), lon0 + q.x / (R * D2R * k)]
    };
  }

  function centroidLL(pts) {
    let a = 0, b = 0;
    for (const p of pts) { a += p[0]; b += p[1]; }
    return [a / pts.length, b / pts.length];
  }

  function haversine(a, b) {
    const dLat = (b[0] - a[0]) * D2R, dLon = (b[1] - a[1]) * D2R;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * D2R) * Math.cos(b[0] * D2R) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function bearing(a, b) {
    const f1 = a[0] * D2R, f2 = b[0] * D2R, dl = (b[1] - a[1]) * D2R;
    const y = Math.sin(dl) * Math.cos(f2);
    const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
    return (Math.atan2(y, x) / D2R + 360) % 360;
  }

  function cameraOf(m) {
    if (m.drone === 'custom' || !DRONES[m.drone]) return m.camera || DRONES.custom.camera;
    return DRONES[m.drone].camera;
  }
  function batteryOf(m) {
    if (m.drone === 'custom' || !DRONES[m.drone]) return num(m.battery, 30);
    return DRONES[m.drone].battery;
  }

  function gsdCm(cam, dist) { return (cam.sensorW * dist * 100) / (cam.focal * cam.imgW); }
  function altForGsd(cam, gsd) { return (gsd * cam.focal * cam.imgW) / (cam.sensorW * 100); }
  function footprint(cam, dist) {
    // Image width (long side) across the flight line, as DJI drones hold the camera.
    return { across: (cam.sensorW * dist) / cam.focal, along: (cam.sensorH * dist) / cam.focal };
  }

  function rot(p, a) {
    const c = Math.cos(a), s = Math.sin(a);
    return { x: p.x * c - p.y * s, y: p.x * s + p.y * c };
  }

  function polyAreaLocal(P) {
    let s = 0;
    for (let i = 0; i < P.length; i++) {
      const a = P[i], b = P[(i + 1) % P.length];
      s += a.x * b.y - b.x * a.y;
    }
    return Math.abs(s) / 2;
  }

  function polygonAreaM2(poly) {
    if (!poly || poly.length < 3) return 0;
    const pr = makeProj(centroidLL(poly));
    return polyAreaLocal(poly.map(pr.fwd));
  }

  function convexHull(P) {
    const pts = P.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    if (pts.length < 3) return pts;
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower = [], upper = [];
    for (const p of pts) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
    for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
    upper.pop(); lower.pop();
    return lower.concat(upper);
  }

  // Line direction (radians from east, CCW) that needs the fewest lines: parallel to a hull edge.
  function autoTheta(P) {
    const H = convexHull(P);
    let best = 0, bestW = Infinity;
    for (let i = 0; i < H.length; i++) {
      const a = H[i], b = H[(i + 1) % H.length];
      const th = Math.atan2(b.y - a.y, b.x - a.x);
      let lo = Infinity, hi = -Infinity;
      for (const p of H) { const y = rot(p, -th).y; lo = Math.min(lo, y); hi = Math.max(hi, y); }
      if (hi - lo < bestW - 1e-9) { bestW = hi - lo; best = th; }
    }
    return best;
  }
  // Bearing in degrees (0 = north, clockwise), folded to 0..180, for a line direction.
  function thetaToBearing(th) { return (((90 - th / D2R) % 180) + 180) % 180; }
  function bearingToTheta(b) { return (90 - b) * D2R; }

  function lenLocal(a, b) { return Math.hypot(b.x - a.x, b.y - a.y); }

  // Points from a to b (excluding a, including b) spaced <= step.
  function subdivide(a, b, step) {
    const L = lenLocal(a, b);
    const n = Math.max(1, Math.ceil(L / step - 1e-9));
    const out = [];
    for (let i = 1; i <= n; i++) out.push({ x: a.x + (b.x - a.x) * i / n, y: a.y + (b.y - a.y) * i / n });
    return out;
  }

  function offsetPolyline(pts, d) {
    const n = pts.length, out = [];
    const normals = [];
    for (let i = 0; i < n - 1; i++) {
      const dx = pts[i + 1].x - pts[i].x, dy = pts[i + 1].y - pts[i].y, L = Math.hypot(dx, dy) || 1;
      normals.push({ x: -dy / L, y: dx / L });
    }
    for (let i = 0; i < n; i++) {
      let nx, ny, scale = 1;
      if (i === 0) { nx = normals[0].x; ny = normals[0].y; }
      else if (i === n - 1) { nx = normals[n - 2].x; ny = normals[n - 2].y; }
      else {
        const a = normals[i - 1], b = normals[i];
        nx = a.x + b.x; ny = a.y + b.y;
        const L = Math.hypot(nx, ny);
        if (L < 1e-6) { nx = a.x; ny = a.y; } else { nx /= L; ny /= L; }
        const cosHalf = nx * a.x + ny * a.y;
        scale = clamp(1 / Math.max(cosHalf, 1e-3), 1, 3);
      }
      out.push({ x: pts[i].x + nx * d * scale, y: pts[i].y + ny * d * scale });
    }
    return out;
  }

  function extendEnds(pts, e) {
    if (!e || pts.length < 2) return pts;
    const a = pts[0], b = pts[1], y = pts[pts.length - 2], z = pts[pts.length - 1];
    const L1 = lenLocal(a, b) || 1, L2 = lenLocal(y, z) || 1;
    const out = pts.slice();
    out[0] = { x: a.x - (b.x - a.x) / L1 * e, y: a.y - (b.y - a.y) / L1 * e };
    out[out.length - 1] = { x: z.x + (z.x - y.x) / L2 * e, y: z.y + (z.y - y.y) / L2 * e };
    return out;
  }

  // Build waypoints for a list of passes (each a local polyline flown in order).
  function passesToWaypoints(m, passes, pr, photoSpacing, extra) {
    const wps = [];
    const passInfo = [];
    const alt = num(m.altitude, 80);
    const pitch = num(m.gimbalPitch, -90);
    let photos = 0;
    passes.forEach((pts, pi) => {
      const startIdx = wps.length;
      const push = (q, isVertex, isEnd) => {
        const photo = m.captureMode === 'waypoint';
        if (photo) photos++;
        wps.push({
          ll: pr.inv(q), alt, photo, stop: isEnd || (photo ? !!m.stopAtPhotos : true) || false,
          heading: null, gimbal: pitch, pass: pi, vertex: isVertex
        });
      };
      push(pts[0], true, true);
      for (let i = 0; i < pts.length - 1; i++) {
        const isLast = i === pts.length - 2;
        if (m.captureMode === 'waypoint') {
          const sub = subdivide(pts[i], pts[i + 1], photoSpacing);
          sub.forEach((q, k) => push(q, k === sub.length - 1, isLast && k === sub.length - 1));
        } else {
          push(pts[i + 1], true, isLast);
        }
      }
      if (m.captureMode !== 'waypoint') {
        let L = 0;
        for (let i = 0; i < pts.length - 1; i++) L += lenLocal(pts[i], pts[i + 1]);
        photos += Math.floor(L / photoSpacing) + 1;
      }
      passInfo.push({ start: startIdx, end: wps.length - 1 });
    });
    return Object.assign({ waypoints: wps, passes: passInfo, photos }, extra || {});
  }

  function planArea(m) {
    const poly = m.polygon;
    if (!poly || poly.length < 3) return null;
    const pr = makeProj(centroidLL(poly));
    const P = poly.map(pr.fwd);
    const cam = cameraOf(m);
    const alt = Math.max(1, num(m.altitude, 80));
    const fp = footprint(cam, alt);
    const s = Math.max(0.5, fp.across * (1 - clamp(num(m.sideOverlap, 70), 0, 95) / 100));
    const ps = Math.max(0.5, fp.along * (1 - clamp(num(m.frontOverlap, 75), 0, 95) / 100));
    const th = m.angleMode === 'manual' ? bearingToTheta(num(m.angle, 0)) : autoTheta(P);
    const Q = P.map((p) => rot(p, -th));
    let minY = Infinity, maxY = -Infinity;
    for (const q of Q) { minY = Math.min(minY, q.y); maxY = Math.max(maxY, q.y); }
    const extent = maxY - minY;
    const n = Math.max(1, Math.ceil(extent / s - 1e-9));
    const y0 = minY + (extent - (n - 1) * s) / 2;
    const ext = Math.max(0, num(m.extend, 0));
    const passes = [];
    for (let i = 0; i < n; i++) {
      const y = y0 + i * s + 1e-7;
      const xs = [];
      for (let k = 0; k < Q.length; k++) {
        const a = Q[k], b = Q[(k + 1) % Q.length];
        if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) xs.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y));
      }
      if (xs.length < 2) continue;
      let x0 = Math.min.apply(null, xs) - ext, x1 = Math.max.apply(null, xs) + ext;
      let seg = [{ x: x0, y }, { x: x1, y }];
      if (passes.length % 2 === 1) seg.reverse();
      passes.push(seg.map((q) => rot(q, th)));
    }
    if (!passes.length) return null;
    return passesToWaypoints(m, passes, pr, ps, {
      lineSpacing: s, photoSpacing: ps, lines: passes.length, angle: thetaToBearing(th),
      areaM2: polyAreaLocal(P), gsd: gsdCm(cam, alt), footprint: fp
    });
  }

  function planCorridor(m) {
    const line = m.line;
    if (!line || line.length < 2) return null;
    const pr = makeProj(centroidLL(line));
    const P = line.map(pr.fwd);
    const cam = cameraOf(m);
    const alt = Math.max(1, num(m.altitude, 80));
    const fp = footprint(cam, alt);
    const s = Math.max(0.5, fp.across * (1 - clamp(num(m.sideOverlap, 70), 0, 95) / 100));
    const ps = Math.max(0.5, fp.along * (1 - clamp(num(m.frontOverlap, 75), 0, 95) / 100));
    const width = Math.max(1, num(m.corridorWidth, 60));
    let n = Math.max(2, Math.ceil(Math.max(0, width - fp.across) / s - 1e-9) + 1);
    if (n % 2) n++;
    const ext = Math.max(0, num(m.extend, 0));
    const passes = [];
    for (let j = 0; j < n; j++) {
      const d = (j - (n - 1) / 2) * s;
      let pts = extendEnds(offsetPolyline(P, d), ext);
      if (j % 2 === 1) pts = pts.slice().reverse();
      passes.push(pts);
    }
    let L = 0;
    for (let i = 0; i < P.length - 1; i++) L += lenLocal(P[i], P[i + 1]);
    return passesToWaypoints(m, passes, pr, ps, {
      lineSpacing: s, photoSpacing: ps, lines: n, areaM2: L * width, gsd: gsdCm(cam, alt), footprint: fp, lengthM: L
    });
  }

  function planOrbit(m) {
    if (!m.center) return null;
    const pr = makeProj(m.center);
    const cam = cameraOf(m);
    const radius = Math.max(2, num(m.orbitRadius, 40));
    const N = clamp(Math.round(num(m.orbitPoints, 24)), 3, 360);
    const rings = clamp(Math.round(num(m.orbitRings, 1)), 1, 20);
    const step = num(m.ringStep, 10);
    const sh = num(m.subjectHeight, 0);
    const base = num(m.altitude, 40);
    const wps = [], passes = [];
    for (let r = 0; r < rings; r++) {
      const h = base + r * step;
      const pitch = m.autoPitch ? -Math.atan2(h - sh, radius) / D2R : num(m.gimbalPitch, -45);
      const start = wps.length;
      for (let k = 0; k < N; k++) {
        const b = (360 * k) / N;
        const q = { x: radius * Math.sin(b * D2R), y: radius * Math.cos(b * D2R) };
        wps.push({ ll: pr.inv(q), alt: h, photo: true, stop: true, heading: (b + 180) % 360, poi: true, gimbal: clamp(pitch, -90, 30), pass: r, vertex: true });
      }
      passes.push({ start, end: wps.length - 1 });
    }
    const slant = Math.hypot(radius, base - sh);
    return {
      waypoints: wps, passes, photos: wps.length, gsd: gsdCm(cam, slant), lines: rings,
      areaM2: Math.PI * radius * radius, orbit: { radius, N, rings, slant }, poi: [m.center[0], m.center[1], sh]
    };
  }

  function plan(m) {
    if (m.type === 'corridor') return planCorridor(m);
    if (m.type === 'orbit') return planOrbit(m);
    return planArea(m);
  }

  // Heights for each waypoint, relative to the take-off point.
  function execHeights(route) { return route.waypoints.map((w) => (w.exec != null ? w.exec : w.alt)); }

  function takeoffOf(m, route) {
    if (m.takeoff) return m.takeoff;
    if (route && route.waypoints.length) return route.waypoints[0].ll;
    return null;
  }

  function stats(m, route) {
    if (!route || !route.waypoints.length) return null;
    const wps = route.waypoints;
    const speed = Math.max(0.5, num(m.speed, 6));
    const H = execHeights(route);
    const to = takeoffOf(m, route);
    let missionDist = 0, stops = 0;
    for (let i = 0; i < wps.length - 1; i++) missionDist += Math.hypot(haversine(wps[i].ll, wps[i + 1].ll), H[i + 1] - H[i]);
    for (const w of wps) if (w.stop) stops++;
    const outLeg = haversine(to, wps[0].ll), backLeg = haversine(wps[wps.length - 1].ll, to);
    const transit = Math.max(speed, 10);
    const climb = (route.securityHeight || Math.max(H[0], 30));
    let time = missionDist / speed + stops * 2 + (outLeg + backLeg) / transit + climb / 4 + climb / 3 + 20;
    if (m.finishAction !== 'goHome') time -= backLeg / transit;
    const batt = batteryOf(m) * 60 * 0.7;
    const out = {
      waypoints: wps.length, photos: route.photos, distanceM: missionDist + outLeg + (m.finishAction === 'goHome' ? backLeg : 0),
      timeS: time, batteries: time / batt, gsd: route.gsd, areaM2: route.areaM2,
      lineSpacing: route.lineSpacing, photoSpacing: route.photoSpacing, lines: route.lines,
      photoIntervalS: route.photoSpacing ? route.photoSpacing / speed : null, angle: route.angle
    };
    return out;
  }

  function warnings(m, route, st) {
    const w = [];
    if (!route || !st) return w;
    const maxH = Math.max.apply(null, execHeights(route));
    if (st.photoIntervalS != null && st.photoIntervalS < 2) {
      const v = route.photoSpacing / 2;
      w.push({ level: 'warn', text: `The camera would have to fire every ${st.photoIntervalS.toFixed(1)} s. Most drones need at least 2 s: fly at ${v.toFixed(1)} m/s or less, or lower the front overlap.` });
    }
    if (maxH > 120) w.push({ level: 'warn', text: `The plan reaches ${Math.round(maxH)} m above take-off. 120 m above ground is the legal ceiling in many countries.` });
    if (num(m.altitude, 80) < 15 && m.type !== 'orbit') w.push({ level: 'warn', text: 'Flying below 15 m: check for trees, wires and buildings.' });
    if (st.waypoints > 200 && m.captureMode === 'waypoint') w.push({ level: 'info', text: `${st.waypoints} waypoints. DJI Fly may refuse very long missions; split the area or use interval shooting with DJI Pilot 2.` });
    if (st.batteries > 1) w.push({ level: 'info', text: `About ${st.batteries.toFixed(1)} batteries (at 70% of rated flight time). Consider splitting the mission.` });
    if (route.terrain && route.terrain.minClear != null) {
      const t = route.terrain;
      if (t.minClear < 0) w.push({ level: 'block', text: `Part of the flight would be ${Math.abs(t.minClear).toFixed(0)} m below the ground (red dots). Raise the altitude or use terrain follow before exporting.` });
      else if (t.minClear < 5) w.push({ level: 'block', text: `Part of the flight passes only ${t.minClear.toFixed(0)} m above ground (red dots). Raise the altitude or use terrain follow before exporting.` });
      else if (t.minClear < 20) w.push({ level: 'warn', text: `Lowest clearance above ground is ${t.minClear.toFixed(0)} m. Check that stretch on site.` });
    }
    return w;
  }

  // ---------- Terrain ----------
  function elevKey(ll) { return ll[0].toFixed(5) + ',' + ll[1].toFixed(5); }

  function legSamples(a, b, step) {
    const L = haversine(a, b);
    const n = Math.max(1, Math.ceil(L / step));
    const out = [];
    for (let i = 0; i <= n; i++) out.push({ ll: [a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n], d: L * i / n });
    return out;
  }

  // Every point whose ground height the terrain step will need.
  function terrainQueryPoints(m, route, step) {
    step = step || 30;
    const to = takeoffOf(m, route);
    const pts = new Map();
    const add = (ll) => pts.set(elevKey(ll), ll);
    add(to);
    const W = route.waypoints;
    legSamples(to, W[0].ll, step).forEach((s) => add(s.ll));
    for (let i = 0; i < W.length - 1; i++) legSamples(W[i].ll, W[i + 1].ll, step).forEach((s) => add(s.ll));
    legSamples(W[W.length - 1].ll, to, step).forEach((s) => add(s.ll));
    return Array.from(pts.values());
  }

  function simplifyProfile(samples, tol) {
    // Keep indices so that a straight climb/descent between kept samples stays within tol of the target.
    const keep = new Set([0, samples.length - 1]);
    const stack = [[0, samples.length - 1]];
    while (stack.length) {
      const [i, j] = stack.pop();
      if (j - i < 2) continue;
      const a = samples[i], b = samples[j];
      let worst = -1, wi = -1;
      for (let k = i + 1; k < j; k++) {
        const t = a.t + (b.t - a.t) * (samples[k].d - a.d) / ((b.d - a.d) || 1);
        const dev = Math.abs(samples[k].t - t);
        if (dev > worst) { worst = dev; wi = k; }
      }
      if (worst > tol) { keep.add(wi); stack.push([i, wi], [wi, j]); }
    }
    return Array.from(keep).sort((x, y) => x - y);
  }

  // elev(ll) returns ground height (m) for a point from terrainQueryPoints. Mutates nothing; returns a new route.
  function applyTerrain(m, route, elev, step) {
    step = step || 30;
    const to = takeoffOf(m, route);
    const g0 = elev(to);
    const src = route.waypoints;
    let wps;
    if (m.heightMode === 'terrain') {
      const tol = Math.max(1, num(m.terrainThreshold, 5));
      wps = [];
      for (let i = 0; i < src.length; i++) {
        const w = Object.assign({}, src[i]);
        w.ground = elev(w.ll);
        w.exec = w.ground + w.alt - g0;
        wps.push(w);
        if (i < src.length - 1) {
          const nx = src[i + 1];
          const S = legSamples(w.ll, nx.ll, step).map((s) => { const g = elev(s.ll); return { ll: s.ll, d: s.d, g, t: g + w.alt + (nx.alt - w.alt) * s.d / (haversine(w.ll, nx.ll) || 1) }; });
          const keep = simplifyProfile(S, tol);
          for (const k of keep) {
            if (k === 0 || k === S.length - 1) continue;
            wps.push({ ll: S[k].ll, alt: S[k].t - S[k].g, ground: S[k].g, exec: S[k].t - g0, photo: false, stop: false, heading: w.heading, poi: w.poi, gimbal: w.gimbal, pass: w.pass, inserted: true });
          }
        }
      }
      // Re-index passes after insertions.
      const passes = [];
      wps.forEach((w, i) => {
        if (!passes[w.pass]) passes[w.pass] = { start: i, end: i };
        passes[w.pass].end = i;
      });
      route = Object.assign({}, route, { waypoints: wps, passes: passes.filter(Boolean) });
    } else {
      wps = src.map((w) => Object.assign({}, w, { ground: elev(w.ll), exec: w.alt }));
      route = Object.assign({}, route, { waypoints: wps });
    }
    // Clearance check along the whole flight, including the legs from and to take-off.
    let minClear = Infinity, minAt = null, maxGround = g0;
    const low = [];
    const checkLeg = (a, b, ha, hb) => {
      const S = legSamples(a, b, step);
      const L = S[S.length - 1].d || 1;
      for (const s of S) {
        const g = elev(s.ll);
        maxGround = Math.max(maxGround, g);
        const h = g0 + ha + (hb - ha) * s.d / L;
        const c = h - g;
        if (c < minClear) { minClear = c; minAt = s.ll; }
        if (c < 20) low.push({ ll: s.ll, clear: c });
      }
    };
    for (let i = 0; i < wps.length - 1; i++) checkLeg(wps[i].ll, wps[i + 1].ll, wps[i].exec, wps[i + 1].exec);
    // Out leg: the drone climbs to the security height first, then flies across.
    let maxOut = g0;
    legSamples(to, wps[0].ll, step).forEach((s) => { maxOut = Math.max(maxOut, elev(s.ll)); });
    const security = clamp(Math.ceil(Math.max(30, maxOut - g0 + 30, wps[0].exec)), 2, 1500);
    const rth = Math.ceil((Math.max(maxGround - g0 + 30, Math.max.apply(null, wps.map((w) => w.exec)), 30)) / 5) * 5;
    route.securityHeight = security;
    route.terrain = { g0, minClear: Number.isFinite(minClear) ? minClear : null, minAt, low, rthHeight: rth, maxGround };
    return route;
  }

  function newMission(type, base) {
    const m = Object.assign({}, DEFAULTS, base || {});
    m.type = type;
    m.camera = Object.assign({}, (base && base.camera) || DEFAULTS.camera);
    m.polygon = null; m.line = null; m.center = null; m.takeoff = null;
    if (type === 'orbit' && !(base && base.type === 'orbit')) { m.altitude = 40; m.gimbalPitch = -30; }
    m.id = 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    m.created = m.updated = Date.now();
    return m;
  }

  // Square box of side `side` metres centred on c, rotated by rotDeg.
  function boxAround(c, side, rotDeg) {
    const pr = makeProj(c);
    const h = side / 2, a = (rotDeg || 0) * D2R;
    return [[-h, -h], [h, -h], [h, h], [-h, h]].map(([x, y]) => pr.inv(rot({ x, y }, a)));
  }

  const Engine = {
    DRONES, DEFAULTS, plan, stats, warnings, gsdCm, altForGsd, footprint, cameraOf, batteryOf,
    haversine, bearing, polygonAreaM2, terrainQueryPoints, applyTerrain, elevKey, newMission, boxAround,
    takeoffOf, execHeights, makeProj, centroidLL
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
  else root.Engine = Engine;
})(typeof self !== 'undefined' ? self : this);
