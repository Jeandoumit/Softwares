const E = require('../app/renderer/js/engine.js');
const assert = require('assert');
// ~300 x 200 m rectangle near Beirut
const c = [33.8938, 35.5018];
const pr = E.makeProj(c);
const poly = [[-150,-100],[150,-100],[150,100],[-150,100]].map(([x,y])=>pr.inv({x,y}));
const m = E.newMission('area'); m.polygon = poly; m.altitude = 80; m.extend = 0;
const r = E.plan(m); const st = E.stats(m, r);
console.log('area', {lines: r.lines, spacing: r.lineSpacing.toFixed(1), ps: r.photoSpacing.toFixed(1), angle: r.angle.toFixed(1), wps: st.waypoints, photos: st.photos, area: (st.areaM2/1e4).toFixed(2)+'ha', gsd: st.gsd.toFixed(2), time: (st.timeS/60).toFixed(1)+'min', int: st.photoIntervalS.toFixed(1)});
assert(Math.abs(st.areaM2 - 60000) < 50);
assert(Math.abs(r.angle - 90) < 0.5, 'auto angle should run east-west along long side');
// coverage: lines * spacing + footprint >= 200
assert((r.lines-1)*r.lineSpacing + r.footprint.across >= 200);
// GSD Mini 4 Pro at 80 m ~ 2.83 cm
assert(Math.abs(E.gsdCm(E.cameraOf(m), 80) - 2.834) < 0.05);
assert(Math.abs(E.altForGsd(E.cameraOf(m), E.gsdCm(E.cameraOf(m), 80)) - 80) < 1e-9);
// manual angle 0 (north-south lines)
m.angleMode='manual'; m.angle=0; const r2 = E.plan(m); console.log('manual0 lines', r2.lines); assert(r2.lines > r.lines);
// distance mode
m.angleMode='auto'; m.captureMode='distance'; const r3=E.plan(m); console.log('distance wps', r3.waypoints.length, 'photos', r3.photos); assert.equal(r3.waypoints.length, r3.lines*2);
// concave L-shape
const L = [[0,0],[200,0],[200,50],[50,50],[50,200],[0,200]].map(([x,y])=>pr.inv({x,y}));
const mL = E.newMission('area'); mL.polygon=L; const rL=E.plan(mL); console.log('L lines', rL.lines, 'angle', rL.angle.toFixed(0));
// corridor
const mc = E.newMission('corridor'); mc.line=[[-200,0],[0,50],[200,0]].map(([x,y])=>pr.inv({x,y})); mc.corridorWidth=60;
const rc=E.plan(mc); console.log('corridor lines', rc.lines, 'wps', rc.waypoints.length, 'len', rc.lengthM.toFixed(0)); assert(rc.lines%2===0);
// orbit
const mo = E.newMission('orbit'); mo.center=c; mo.orbitRings=2; const ro=E.plan(mo); console.log('orbit wps', ro.waypoints.length, 'pitch', ro.waypoints[0].gimbal.toFixed(1), 'heading0', ro.waypoints[0].heading);
assert.equal(ro.waypoints.length, 48);
// terrain: slope rising 0.2 m per m eastwards
const elev = ll => { const p = pr.fwd(ll); return 100 + 0.2*p.x; };
m.captureMode='waypoint'; m.heightMode='terrain'; m.takeoff = pr.inv({x:-200,y:-120});
const rr = E.plan(m); const qp = E.terrainQueryPoints(m, rr); console.log('query pts', qp.length);
const rt = E.applyTerrain(m, rr, elev);
console.log('terrain', {minClear: rt.terrain.minClear.toFixed(1), sec: rt.securityHeight, rth: rt.terrain.rthHeight, wps: rt.waypoints.length, h0: rt.waypoints[0].exec.toFixed(1)});
assert(rt.terrain.minClear > 79);
m.heightMode='takeoff'; const rt2 = E.applyTerrain(m, E.plan(m), elev); console.log('takeoff-mode minClear', rt2.terrain.minClear.toFixed(1)); 
// hill: bump in the middle 30m high, takeoff mode alt 25 -> should warn
const hill = ll => { const p = pr.fwd(ll); return 100 + 60*Math.exp(-(p.x*p.x+p.y*p.y)/(2*60*60)); };
m.altitude=40; const rh = E.applyTerrain(m, E.plan(m), hill); const ws = E.warnings(m, rh, E.stats(m, rh)); console.log('hill', rh.terrain.minClear.toFixed(1), ws.map(w=>w.level));
assert(ws.some(w=>w.level==='block'));
m.heightMode='terrain'; const rh2 = E.applyTerrain(m, E.plan(m), hill); console.log('hill terrain minClear', rh2.terrain.minClear.toFixed(1), 'inserted', rh2.waypoints.filter(w=>w.inserted).length);
assert(rh2.terrain.minClear > 30);
console.log('OK');
