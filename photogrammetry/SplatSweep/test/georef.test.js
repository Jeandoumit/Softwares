// Georeferencing tests. Run: node test/georef.test.js
const G = require('../app/renderer/js/georef.js');
const F = require('../app/renderer/js/formats.js');
let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('FAIL', m); } else console.log('ok  ', m); };

// Known transform: scale 2.5, rotation about a tilted axis, UTM-sized offset.
const ax = [0.3, -0.2, 0.93]; const al = Math.hypot(...ax); const ang = 1.1;
const q = [Math.cos(ang / 2), ...ax.map((v) => Math.sin(ang / 2) * v / al)];
const T0 = { s: 2.5, R: G.quatToMat(...q), t: [512345.678, 3712345.432, 812.5] };
let seed = 7; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const src = [], dst = [];
for (let i = 0; i < 6; i++) { const p = [rnd() * 10 - 5, rnd() * 4, rnd() * 10 - 5]; src.push(p); dst.push(G.apply(T0, p)); }
const T = G.solveSimilarity(src, dst);
ok(Math.abs(T.s - 2.5) < 1e-9, 'scale recovered (' + T.s.toFixed(12) + ')');
ok(T.R.every((v, k) => Math.abs(v - T0.R[k]) < 1e-9), 'rotation recovered');
ok(T.t.every((v, k) => Math.abs(v - T0.t[k]) < 1e-6), 'translation recovered at UTM size');

// With 1 cm noise, one blunder left out as a check point
const gcps = src.map((p, i) => ({ name: 'P' + i, model: p, real: dst[i].map((v) => v + (rnd() - 0.5) * 0.02), use: true }));
gcps[5].real = gcps[5].real.map((v, k) => v + (k === 0 ? 0.8 : 0)); // 80 cm blunder in X
let r = G.solveGcps(gcps);
ok(r.residuals[5].d3 > 0.3, 'blunder shows a large residual (' + r.residuals[5].d3.toFixed(3) + ' m)');
gcps[5].use = false; r = G.solveGcps(gcps);
ok(r.rms3D < 0.02 && r.used === 5, 'RMSE after leaving the bad point out: ' + r.rms3D.toFixed(4) + ' m');
ok(r.checks === 1 && r.checkRms > 0.7, 'left-out point reported as a check point (' + r.checkRms.toFixed(3) + ' m)');

let threw = false; try { G.solveSimilarity([[0, 0, 0], [1, 1, 1], [2, 2, 2]], [[0, 0, 0], [1, 1, 1], [2, 2, 2]]); } catch (e) { threw = /line/.test(e.message); }
ok(threw, 'points on one line are refused with a clear message');

// Control point text in several layouts
const txt = 'Name,X,Y,Z\nGCP1,512000.1,3712000.2,800.3\n# comment\nGCP2;512010;3712005;801\nGCP3\t512020\t3712010\t802.5\nGCP4 512030 3712015 803\n';
const cp = G.parseControlPoints(txt);
ok(cp.length === 4 && cp[2].name === 'GCP3' && cp[3].real[2] === 803, 'reads comma, semicolon, tab and space separated points');
const noname = G.parseControlPoints('1 2 3\n4 5 6\n');
ok(noname.length === 2 && noname[1].name === 'GCP2', 'reads points without names');
const f = G.writeGcpFile(gcps, 32636); const back = G.readGcpFile(f);
ok(back.epsg === 32636 && back.gcps.length === 6 && !back.gcps[5].use && Math.abs(back.gcps[2].real[0] - gcps[2].real[0]) < 1e-3, 'GCP file round trip');

// Splats written in georeferenced coordinates
const s = { count: 2, positions: new Float32Array([1, 2, 3, -1, 0.5, 2]), scales: new Float32Array([-3, -3.5, -4, -2, -2, -2]), rotations: new Float32Array([1, 0, 0, 0, 0.7071, 0.7071, 0, 0]), fdc: new Float32Array(6), opacity: new Float32Array(2), shK: 0, comments: [] };
const origin = [512000, 3712000, 800];
const out = F.writeSplatPly(s, Uint32Array.from([0, 1]), { s: T0.s, R: T0.R, q, t: T0.t.map((v, k) => v - origin[k]), comment: 'origin' });
const buf = new Uint8Array(out.reduce((a, c) => a + c.length, 0)); let o = 0; for (const c of out) { buf.set(c, o); o += c.length; }
const s2 = F.readPly(buf);
const e = G.apply(T0, [1, 2, 3]);
ok(Math.abs(s2.positions[0] + origin[0] - e[0]) < 0.01 && Math.abs(s2.positions[2] + origin[2] - e[2]) < 0.01, 'georeferenced splat position relative to the origin');
ok(Math.abs(s2.scales[0] - (-3 + Math.log(2.5))) < 1e-5, 'splat size scaled');
// covariance check: rotation applied
const Rw = G.quatToMat(s2.rotations[4], s2.rotations[5], s2.rotations[6], s2.rotations[7]);
const R1 = G.quatToMat(0.7071 / Math.hypot(0.7071, 0.7071), 0.7071 / Math.hypot(0.7071, 0.7071), 0, 0);
let maxd = 0; for (let r0 = 0; r0 < 3; r0++) for (let c = 0; c < 3; c++) { let v = 0; for (let k = 0; k < 3; k++) v += T0.R[3 * r0 + k] * R1[3 * k + c]; maxd = Math.max(maxd, Math.abs(v - Rw[3 * r0 + c])); }
ok(maxd < 1e-4, 'splat orientation rotated with the model');

console.log(failures ? failures + ' FAILED' : 'all georeferencing tests passed');
process.exit(failures ? 1 : 0);
