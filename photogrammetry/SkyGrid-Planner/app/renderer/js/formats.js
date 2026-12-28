/* SkyGrid Planner - file formats: DJI WPML KMZ, Litchi CSV, KML export, and KML/KMZ import. */
(function (root) {
  'use strict';
  const E = (typeof module !== 'undefined' && module.exports) ? require('./engine.js') : root.Engine;

  const WPML_NS = 'http://www.dji.com/wpmz/1.0.6';
  const f = (v, d) => Number(v).toFixed(d);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function droneInfoXml(m) {
    const d = m.drone !== 'custom' && E.DRONES[m.drone] ? E.DRONES[m.drone].dji : null;
    const code = m.djiDroneCode != null && m.djiDroneCode !== '' ? { drone: Number(m.djiDroneCode), sub: Number(m.djiDroneSub || 0) } : d;
    let x = '';
    if (code) x += `      <wpml:droneInfo>\n        <wpml:droneEnumValue>${code.drone}</wpml:droneEnumValue>\n        <wpml:droneSubEnumValue>${code.sub || 0}</wpml:droneSubEnumValue>\n      </wpml:droneInfo>\n`;
    if (d && d.payload) x += `      <wpml:payloadInfo>\n        <wpml:payloadEnumValue>${d.payload}</wpml:payloadEnumValue>\n        <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>\n      </wpml:payloadInfo>\n`;
    return x;
  }

  function missionConfigXml(m, route) {
    const speed = Math.min(15, Math.max(1, Number(m.speed) || 6));
    const lost = m.rcLost === 'continue'
      ? '      <wpml:exitOnRCLost>goContinue</wpml:exitOnRCLost>\n'
      : '      <wpml:exitOnRCLost>executeLostAction</wpml:exitOnRCLost>\n      <wpml:executeRCLostAction>goBack</wpml:executeRCLostAction>\n';
    const sec = route.securityHeight || Math.max(30, Math.ceil(E.execHeights(route)[0]));
    return '    <wpml:missionConfig>\n' +
      '      <wpml:flyToWaylineMode>safely</wpml:flyToWaylineMode>\n' +
      `      <wpml:finishAction>${m.finishAction || 'goHome'}</wpml:finishAction>\n` +
      lost +
      `      <wpml:takeOffSecurityHeight>${f(Math.min(1500, Math.max(2, sec)), 1)}</wpml:takeOffSecurityHeight>\n` +
      `      <wpml:globalTransitionalSpeed>${f(Math.max(speed, 8), 1)}</wpml:globalTransitionalSpeed>\n` +
      droneInfoXml(m) +
      '    </wpml:missionConfig>\n';
  }

  function headingXml(w, route, ind) {
    const poi = w.poi && route.poi;
    const mode = poi ? 'towardPOI' : 'followWayline';
    const p = poi ? `${f(route.poi[0], 8)},${f(route.poi[1], 8)},${f(route.poi[2], 2)}` : '0.000000,0.000000,0.000000';
    return `${ind}<wpml:waypointHeadingParam>\n` +
      `${ind}  <wpml:waypointHeadingMode>${mode}</wpml:waypointHeadingMode>\n` +
      `${ind}  <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>\n` +
      `${ind}  <wpml:waypointPoiPoint>${p}</wpml:waypointPoiPoint>\n` +
      `${ind}  <wpml:waypointHeadingAngleEnable>0</wpml:waypointHeadingAngleEnable>\n` +
      `${ind}  <wpml:waypointHeadingPathMode>followBadArc</wpml:waypointHeadingPathMode>\n` +
      `${ind}</wpml:waypointHeadingParam>\n`;
  }

  function turnXml(w, ind) {
    const mode = w.stop ? 'toPointAndStopWithDiscontinuityCurvature' : 'toPointAndPassWithContinuityCurvature';
    const damp = w.stop ? 0 : 0.2;
    return `${ind}<wpml:waypointTurnParam>\n${ind}  <wpml:waypointTurnMode>${mode}</wpml:waypointTurnMode>\n${ind}  <wpml:waypointTurnDampingDist>${damp}</wpml:waypointTurnDampingDist>\n${ind}</wpml:waypointTurnParam>\n`;
  }

  function gimbalAction(id, pitch, ind) {
    return `${ind}<wpml:action>\n` +
      `${ind}  <wpml:actionId>${id}</wpml:actionId>\n` +
      `${ind}  <wpml:actionActuatorFunc>gimbalRotate</wpml:actionActuatorFunc>\n` +
      `${ind}  <wpml:actionActuatorFuncParam>\n` +
      `${ind}    <wpml:gimbalHeadingYawBase>aircraft</wpml:gimbalHeadingYawBase>\n` +
      `${ind}    <wpml:gimbalRotateMode>absoluteAngle</wpml:gimbalRotateMode>\n` +
      `${ind}    <wpml:gimbalPitchRotateEnable>1</wpml:gimbalPitchRotateEnable>\n` +
      `${ind}    <wpml:gimbalPitchRotateAngle>${f(pitch, 1)}</wpml:gimbalPitchRotateAngle>\n` +
      `${ind}    <wpml:gimbalRollRotateEnable>0</wpml:gimbalRollRotateEnable>\n` +
      `${ind}    <wpml:gimbalRollRotateAngle>0</wpml:gimbalRollRotateAngle>\n` +
      `${ind}    <wpml:gimbalYawRotateEnable>0</wpml:gimbalYawRotateEnable>\n` +
      `${ind}    <wpml:gimbalYawRotateAngle>0</wpml:gimbalYawRotateAngle>\n` +
      `${ind}    <wpml:gimbalRotateTimeEnable>0</wpml:gimbalRotateTimeEnable>\n` +
      `${ind}    <wpml:gimbalRotateTime>0</wpml:gimbalRotateTime>\n` +
      `${ind}    <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>\n` +
      `${ind}  </wpml:actionActuatorFuncParam>\n${ind}</wpml:action>\n`;
  }

  function photoAction(id, ind) {
    return `${ind}<wpml:action>\n${ind}  <wpml:actionId>${id}</wpml:actionId>\n${ind}  <wpml:actionActuatorFunc>takePhoto</wpml:actionActuatorFunc>\n` +
      `${ind}  <wpml:actionActuatorFuncParam>\n${ind}    <wpml:payloadPositionIndex>0</wpml:payloadPositionIndex>\n${ind}    <wpml:useGlobalPayloadLensIndex>0</wpml:useGlobalPayloadLensIndex>\n${ind}  </wpml:actionActuatorFuncParam>\n${ind}</wpml:action>\n`;
  }

  // Action groups for one waypoint.
  function actionsXml(m, route, i, gid, ind) {
    const w = route.waypoints[i];
    const prev = i > 0 ? route.waypoints[i - 1] : null;
    let out = '';
    let aid = 0;
    const acts = [];
    if (!prev || Math.abs(prev.gimbal - w.gimbal) > 0.05) acts.push(gimbalAction(aid++, w.gimbal, ind + '  '));
    if (m.captureMode === 'waypoint' && w.photo) acts.push(photoAction(aid++, ind + '  '));
    if (acts.length) {
      out += `${ind}<wpml:actionGroup>\n${ind}  <wpml:actionGroupId>${gid.n++}</wpml:actionGroupId>\n` +
        `${ind}  <wpml:actionGroupStartIndex>${i}</wpml:actionGroupStartIndex>\n${ind}  <wpml:actionGroupEndIndex>${i}</wpml:actionGroupEndIndex>\n` +
        `${ind}  <wpml:actionGroupMode>sequence</wpml:actionGroupMode>\n` +
        `${ind}  <wpml:actionTrigger>\n${ind}    <wpml:actionTriggerType>reachPoint</wpml:actionTriggerType>\n${ind}  </wpml:actionTrigger>\n` +
        acts.join('') + `${ind}</wpml:actionGroup>\n`;
    }
    if (m.captureMode === 'distance' && route.photoSpacing) {
      const pass = route.passes.find((p) => p.start === i);
      if (pass && pass.end > pass.start) {
        out += `${ind}<wpml:actionGroup>\n${ind}  <wpml:actionGroupId>${gid.n++}</wpml:actionGroupId>\n` +
          `${ind}  <wpml:actionGroupStartIndex>${pass.start}</wpml:actionGroupStartIndex>\n${ind}  <wpml:actionGroupEndIndex>${pass.end}</wpml:actionGroupEndIndex>\n` +
          `${ind}  <wpml:actionGroupMode>sequence</wpml:actionGroupMode>\n` +
          `${ind}  <wpml:actionTrigger>\n${ind}    <wpml:actionTriggerType>multipleDistance</wpml:actionTriggerType>\n${ind}    <wpml:actionTriggerParam>${f(route.photoSpacing, 2)}</wpml:actionTriggerParam>\n${ind}  </wpml:actionTrigger>\n` +
          photoAction(0, ind + '  ') + `${ind}</wpml:actionGroup>\n`;
      }
    }
    return out;
  }

  function placemarksXml(m, route, template) {
    const H = E.execHeights(route);
    const speed = Math.min(15, Math.max(1, Number(m.speed) || 6));
    const gid = { n: 0 };
    const ind = '        ';
    return route.waypoints.map((w, i) => {
      const h = f(H[i], 2);
      let x = '      <Placemark>\n' +
        `        <Point>\n          <coordinates>${f(w.ll[1], 8)},${f(w.ll[0], 8)}</coordinates>\n        </Point>\n` +
        `        <wpml:index>${i}</wpml:index>\n`;
      if (template) {
        x += `        <wpml:ellipsoidHeight>${h}</wpml:ellipsoidHeight>\n        <wpml:height>${h}</wpml:height>\n` +
          '        <wpml:useGlobalHeight>0</wpml:useGlobalHeight>\n        <wpml:useGlobalSpeed>0</wpml:useGlobalSpeed>\n' +
          '        <wpml:useGlobalHeadingParam>0</wpml:useGlobalHeadingParam>\n        <wpml:useGlobalTurnParam>0</wpml:useGlobalTurnParam>\n' +
          `        <wpml:gimbalPitchAngle>${f(w.gimbal, 1)}</wpml:gimbalPitchAngle>\n`;
      } else {
        x += `        <wpml:executeHeight>${h}</wpml:executeHeight>\n`;
      }
      x += `        <wpml:waypointSpeed>${f(speed, 1)}</wpml:waypointSpeed>\n` +
        headingXml(w, route, ind) + turnXml(w, ind) +
        '        <wpml:useStraightLine>1</wpml:useStraightLine>\n' +
        actionsXml(m, route, i, gid, ind) +
        '      </Placemark>\n';
      return x;
    }).join('');
  }

  function routeLength(route) {
    const H = E.execHeights(route), W = route.waypoints;
    let d = 0;
    for (let i = 0; i < W.length - 1; i++) d += Math.hypot(E.haversine(W[i].ll, W[i + 1].ll), H[i + 1] - H[i]);
    return d;
  }

  function buildTemplateKml(m, route) {
    const now = Date.now();
    const speed = Math.min(15, Math.max(1, Number(m.speed) || 6));
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${WPML_NS}">\n  <Document>\n` +
      '    <wpml:author>SkyGrid Planner</wpml:author>\n' +
      `    <wpml:createTime>${m.created || now}</wpml:createTime>\n    <wpml:updateTime>${now}</wpml:updateTime>\n` +
      missionConfigXml(m, route) +
      '    <Folder>\n      <wpml:templateType>waypoint</wpml:templateType>\n      <wpml:templateId>0</wpml:templateId>\n' +
      '      <wpml:waylineCoordinateSysParam>\n        <wpml:coordinateMode>WGS84</wpml:coordinateMode>\n        <wpml:heightMode>relativeToStartPoint</wpml:heightMode>\n      </wpml:waylineCoordinateSysParam>\n' +
      `      <wpml:autoFlightSpeed>${f(speed, 1)}</wpml:autoFlightSpeed>\n` +
      `      <wpml:globalHeight>${f(Number(m.altitude) || 80, 1)}</wpml:globalHeight>\n` +
      '      <wpml:caliFlightEnable>0</wpml:caliFlightEnable>\n      <wpml:gimbalPitchMode>usePointSetting</wpml:gimbalPitchMode>\n' +
      '      <wpml:globalWaypointHeadingParam>\n        <wpml:waypointHeadingMode>followWayline</wpml:waypointHeadingMode>\n        <wpml:waypointHeadingAngle>0</wpml:waypointHeadingAngle>\n        <wpml:waypointPoiPoint>0.000000,0.000000,0.000000</wpml:waypointPoiPoint>\n        <wpml:waypointHeadingPoiIndex>0</wpml:waypointHeadingPoiIndex>\n      </wpml:globalWaypointHeadingParam>\n' +
      '      <wpml:globalWaypointTurnMode>toPointAndStopWithDiscontinuityCurvature</wpml:globalWaypointTurnMode>\n      <wpml:globalUseStraightLine>1</wpml:globalUseStraightLine>\n' +
      placemarksXml(m, route, true) +
      '    </Folder>\n  </Document>\n</kml>\n';
  }

  function buildWaylinesWpml(m, route) {
    const speed = Math.min(15, Math.max(1, Number(m.speed) || 6));
    const dist = routeLength(route);
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
      `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:wpml="${WPML_NS}">\n  <Document>\n` +
      missionConfigXml(m, route) +
      '    <Folder>\n      <wpml:templateId>0</wpml:templateId>\n' +
      '      <wpml:executeHeightMode>relativeToStartPoint</wpml:executeHeightMode>\n      <wpml:waylineId>0</wpml:waylineId>\n' +
      `      <wpml:distance>${f(dist, 1)}</wpml:distance>\n      <wpml:duration>${f(dist / speed, 1)}</wpml:duration>\n` +
      `      <wpml:autoFlightSpeed>${f(speed, 1)}</wpml:autoFlightSpeed>\n` +
      placemarksXml(m, route, false) +
      '    </Folder>\n  </Document>\n</kml>\n';
  }

  async function buildDjiKmz(m, route, JSZipCtor) {
    const Z = JSZipCtor || root.JSZip;
    const zip = new Z();
    zip.file('wpmz/template.kml', buildTemplateKml(m, route));
    zip.file('wpmz/waylines.wpml', buildWaylinesWpml(m, route));
    return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
  }

  // Litchi Mission Hub CSV (import in Litchi Hub, then fly with the Litchi app).
  function buildLitchiCsv(m, route) {
    const H = E.execHeights(route);
    const head = ['latitude', 'longitude', 'altitude(m)', 'heading(deg)', 'curvesize(m)', 'rotationdir', 'gimbalmode', 'gimbalpitchangle'];
    for (let i = 1; i <= 15; i++) head.push('actiontype' + i, 'actionparam' + i);
    head.push('altitudemode', 'speed(m/s)', 'poi_latitude', 'poi_longitude', 'poi_altitude(m)', 'poi_altitudemode', 'photo_timeinterval', 'photo_distinterval');
    const rows = [head.join(',')];
    const W = route.waypoints;
    const speed = Math.min(15, Math.max(1, Number(m.speed) || 6));
    W.forEach((w, i) => {
      let hd = w.heading;
      if (hd == null) {
        const a = W[Math.min(i + 1, W.length - 1)], b = i + 1 < W.length ? w : W[i - 1];
        hd = i + 1 < W.length ? E.bearing(w.ll, a.ll) : E.bearing(b.ll, w.ll);
      }
      const acts = [];
      if (m.captureMode === 'waypoint' && w.photo) acts.push([1, 0]); // 1 = take photo
      while (acts.length < 15) acts.push([-1, 0]);
      const r = [f(w.ll[0], 8), f(w.ll[1], 8), f(H[i], 1), f(hd, 1), 0, 0, 2, f(w.gimbal, 1)];
      acts.forEach((a) => r.push(a[0], a[1]));
      const poi = w.poi && route.poi;
      r.push(0, f(speed, 1), poi ? f(route.poi[0], 8) : 0, poi ? f(route.poi[1], 8) : 0, poi ? f(route.poi[2], 1) : 0, poi ? 0 : 0, -1,
        m.captureMode === 'distance' ? f(route.photoSpacing, 1) : -1);
      rows.push(r.join(','));
    });
    return rows.join('\n') + '\n';
  }

  // Plain KML for Google Earth / GIS: outline, flight path and photo points.
  function buildKml(m, route) {
    const H = E.execHeights(route);
    const pm = (name, geom, style) => `    <Placemark>\n      <name>${esc(name)}</name>\n      <styleUrl>#${style}</styleUrl>\n${geom}    </Placemark>\n`;
    let body = '';
    if (m.type === 'area' && m.polygon) {
      const ring = m.polygon.concat([m.polygon[0]]).map((p) => `${f(p[1], 8)},${f(p[0], 8)},0`).join(' ');
      body += pm('Survey area', `      <Polygon><tessellate>1</tessellate><outerBoundaryIs><LinearRing><coordinates>${ring}</coordinates></LinearRing></outerBoundaryIs></Polygon>\n`, 'area');
    }
    if (m.type === 'corridor' && m.line) {
      body += pm('Corridor centre line', `      <LineString><tessellate>1</tessellate><coordinates>${m.line.map((p) => `${f(p[1], 8)},${f(p[0], 8)},0`).join(' ')}</coordinates></LineString>\n`, 'area');
    }
    if (m.type === 'orbit' && m.center) {
      body += pm('Orbit subject', `      <Point><coordinates>${f(m.center[1], 8)},${f(m.center[0], 8)},0</coordinates></Point>\n`, 'area');
    }
    const relGround = m.heightMode === 'terrain' || (route.terrain && route.terrain.g0 != null);
    const coords = route.waypoints.map((w, i) => {
      const h = route.terrain ? route.terrain.g0 + H[i] : H[i];
      return `${f(w.ll[1], 8)},${f(w.ll[0], 8)},${f(h, 1)}`;
    }).join(' ');
    body += pm('Flight path', `      <LineString><altitudeMode>${relGround ? 'absolute' : 'relativeToGround'}</altitudeMode><coordinates>${coords}</coordinates></LineString>\n`, 'path');
    return '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n  <Document>\n' +
      `    <name>${esc(m.name || 'Mission')}</name>\n` +
      '    <Style id="area"><LineStyle><color>ff1e8cf5</color><width>2</width></LineStyle><PolyStyle><color>401e8cf5</color></PolyStyle></Style>\n' +
      '    <Style id="path"><LineStyle><color>ffffffff</color><width>2</width></LineStyle></Style>\n' +
      body + '  </Document>\n</kml>\n';
  }

  // ---------- Import ----------
  function parseCoords(text) {
    return String(text || '').trim().split(/\s+/).map((t) => t.split(',').map(Number)).filter((a) => a.length >= 2 && Number.isFinite(a[0]) && Number.isFinite(a[1])).map((a) => [a[1], a[0]]);
  }

  function byLocalName(el, name) {
    const out = [];
    const all = el.getElementsByTagName('*');
    for (let i = 0; i < all.length; i++) if ((all[i].localName || all[i].nodeName.split(':').pop()) === name) out.push(all[i]);
    return out;
  }

  // Returns [{kind:'polygon'|'line'|'point', name, coords}]
  function parseKml(text, DOMParserCtor) {
    const P = DOMParserCtor || root.DOMParser;
    const doc = new P().parseFromString(text, 'application/xml');
    const shapes = [];
    const placemarks = byLocalName(doc, 'Placemark');
    placemarks.forEach((pmEl, idx) => {
      const nameEl = byLocalName(pmEl, 'name')[0];
      const base = (nameEl && nameEl.textContent.trim()) || 'Shape ' + (idx + 1);
      const polys = byLocalName(pmEl, 'Polygon');
      polys.forEach((pg, k) => {
        const outer = byLocalName(pg, 'outerBoundaryIs')[0] || pg;
        const c = byLocalName(outer, 'coordinates')[0];
        let pts = parseCoords(c && c.textContent);
        if (pts.length > 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]) pts.pop();
        if (pts.length >= 3) shapes.push({ kind: 'polygon', name: polys.length > 1 ? `${base} ${k + 1}` : base, coords: pts });
      });
      byLocalName(pmEl, 'LineString').forEach((ls) => {
        const c = byLocalName(ls, 'coordinates')[0];
        const pts = parseCoords(c && c.textContent);
        if (pts.length >= 2) shapes.push({ kind: 'line', name: base, coords: pts });
      });
      if (!polys.length) {
        byLocalName(pmEl, 'Point').forEach((pt) => {
          const c = byLocalName(pt, 'coordinates')[0];
          const pts = parseCoords(c && c.textContent);
          if (pts.length) shapes.push({ kind: 'point', name: base, coords: pts[0] });
        });
      }
    });
    return shapes;
  }

  // Reduce very detailed outlines (imported field boundaries) to at most maxPts vertices.
  function simplifyOutline(pts, maxPts) {
    maxPts = maxPts || 60;
    if (pts.length <= maxPts) return pts;
    const pr = E.makeProj(E.centroidLL(pts));
    const P = pts.map(pr.fwd);
    let tol = 0.5, keep;
    const rdp = (lo, hi, tolv, acc) => {
      let worst = -1, wi = -1;
      const a = P[lo], b = P[hi], L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      for (let k = lo + 1; k < hi; k++) {
        const d = Math.abs((b.x - a.x) * (a.y - P[k].y) - (a.x - P[k].x) * (b.y - a.y)) / L;
        if (d > worst) { worst = d; wi = k; }
      }
      if (worst > tolv) { rdp(lo, wi, tolv, acc); acc.push(wi); rdp(wi, hi, tolv, acc); }
    };
    for (let it = 0; it < 40; it++) {
      keep = [0]; rdp(0, P.length - 1, tol, keep); keep.push(P.length - 1);
      if (keep.length <= maxPts) break;
      tol *= 1.6;
    }
    return keep.map((i) => pts[i]);
  }

  function hullLL(pts, pr) {
    const P = pts.map((p) => Object.assign(pr.fwd(p), { ll: p })).sort((a, b) => a.x - b.x || a.y - b.y);
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lo = [], up = [];
    for (const p of P) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    for (let i = P.length - 1; i >= 0; i--) { const p = P[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
    up.pop(); lo.pop();
    return lo.concat(up).map((p) => p.ll);
  }

  async function readImportFile(name, bytes, JSZipCtor, DOMParserCtor) {
    const lower = name.toLowerCase();
    if (lower.endsWith('.json') || lower.endsWith('.skygrid')) {
      const text = new TextDecoder().decode(bytes);
      return { workspace: JSON.parse(text) };
    }
    let text;
    if (lower.endsWith('.kmz')) {
      const Z = JSZipCtor || root.JSZip;
      const zip = await Z.loadAsync(bytes);
      const names = Object.keys(zip.files);
      const pick = names.find((n) => /(^|\/)doc\.kml$/i.test(n)) || names.find((n) => /\.kml$/i.test(n) && !/template\.kml$/i.test(n)) || names.find((n) => /\.(kml|wpml)$/i.test(n));
      if (!pick) throw new Error('No KML found inside this KMZ.');
      text = await zip.file(pick).async('string');
    } else {
      text = new TextDecoder().decode(bytes);
    }
    const shapes = parseKml(text, DOMParserCtor);
    const points = shapes.filter((s) => s.kind === 'point');
    if (points.length > 10 && !shapes.some((s) => s.kind !== 'point')) {
      // A waypoint route or a set of survey points: use the outline around them as one area.
      const pr = E.makeProj(E.centroidLL(points.map((p) => p.coords)));
      const hull = hullLL(points.map((p) => p.coords), pr);
      return { shapes: [{ kind: 'polygon', name: `Area around ${points.length} points`, coords: hull }] };
    }
    shapes.forEach((s) => { if (s.kind === 'polygon') s.coords = simplifyOutline(s.coords, 60); if (s.kind === 'line') s.coords = simplifyOutline(s.coords, 80); });
    return { shapes };
  }

  const Formats = { buildDjiKmz, buildTemplateKml, buildWaylinesWpml, buildLitchiCsv, buildKml, parseKml, readImportFile, simplifyOutline };
  if (typeof module !== 'undefined' && module.exports) module.exports = Formats;
  else root.Formats = Formats;
})(typeof self !== 'undefined' ? self : this);
