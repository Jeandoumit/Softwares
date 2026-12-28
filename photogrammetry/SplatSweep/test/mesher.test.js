// Mesh building tests. Run: node test/mesher.test.js [samples folder]
const fs = require('fs'); const path = require('path'); const os = require('os'); const { execFileSync } = require('child_process');
const F = require('../app/renderer/js/formats.js');
const { buildMesh } = require('../app/renderer/js/mesher.js');
const { SplatScene } = require('../app/renderer/js/scene.js');
let failures = 0;
const ok = (c, m) => { if (!c) { failures++; console.log('FAIL', m); } else console.log('ok  ', m); };
const dir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'ss-'));

// A sphere of radius 1 made of flat splats lying on its surface.
const n = 20000; const R = 1;
const s = { count: n, positions: new Float32Array(3 * n), scales: new Float32Array(3 * n), rotations: new Float32Array(4 * n), fdc: new Float32Array(3 * n), opacity: new Float32Array(n).fill(3) };
for (let i = 0; i < n; i++) {
  const y = 1 - 2 * (i + 0.5) / n, r = Math.sqrt(1 - y * y), a = i * 2.399963;
  const p = [Math.cos(a) * r, y, Math.sin(a) * r];
  s.positions.set(p.map((v) => v * R), 3 * i);
  // rotate z to the normal
  const d = p[2]; let q;
  if (d > 0.9999) q = [1, 0, 0, 0]; else if (d < -0.9999) q = [0, 1, 0, 0];
  else { const ax = [-p[1], p[0], 0]; const w = 1 + d; const l = Math.hypot(w, ax[0], ax[1]); q = [w / l, ax[0] / l, ax[1] / l, 0]; }
  s.rotations.set(q, 4 * i);
  s.scales.set([Math.log(0.03), Math.log(0.03), Math.log(0.003)], 3 * i);
  s.fdc.set([(0.8 - 0.5) / F.SH_C0, (0.4 - 0.5) / F.SH_C0, (0.2 - 0.5) / F.SH_C0], 3 * i);
}
const ids = Uint32Array.from({ length: n }, (_, i) => i);
let t0 = Date.now();
const mesh = buildMesh({ ...s, indices: ids, A: [1, 0, 0, 0, 1, 0, 0, 0, 1] }, { resolution: 96, iso: 0.5, smooth: 2, minPiece: 0.05 });
const nv = mesh.positions.length / 3, nt = mesh.indices.length / 3;
ok(nv > 1000 && nt > 2000, 'sphere mesh built: ' + nv + ' vertices, ' + nt + ' triangles in ' + (Date.now() - t0) + ' ms');
let maxErr = 0, out = 0, outer = 0;
for (let i = 0; i < nv; i++) {
  const x = mesh.positions[3 * i], y = mesh.positions[3 * i + 1], z = mesh.positions[3 * i + 2]; const r = Math.hypot(x, y, z);
  if (r > 0.9) { outer++; maxErr = Math.max(maxErr, Math.abs(r - R)); }
  if (mesh.normals[3 * i] * x + mesh.normals[3 * i + 1] * y + mesh.normals[3 * i + 2] * z > 0) out++;
}
ok(maxErr < 0.06, 'outer surface lies on the sphere (max error ' + maxErr.toFixed(3) + ')');
ok(outer / nv > 0.4, 'most vertices on the outer shell (' + (100 * outer / nv).toFixed(0) + '%)');
// Normals: the shell is two-sided (outside and inside faces); each side must face away from the solid.
let good = 0;
for (let i = 0; i < nv; i++) {
  const x = mesh.positions[3 * i], y = mesh.positions[3 * i + 1], z = mesh.positions[3 * i + 2]; const r = Math.hypot(x, y, z);
  const d = (mesh.normals[3 * i] * x + mesh.normals[3 * i + 1] * y + mesh.normals[3 * i + 2] * z) / r;
  if ((r >= R && d > 0.5) || (r < R && d < -0.5)) good++;
}
ok(good / nv > 0.9, 'normals face out of the shell (' + (100 * good / nv).toFixed(1) + '%)');
let cr = 0; for (let i = 0; i < nv; i++) cr += mesh.colors[3 * i]; cr /= nv;
ok(Math.abs(cr - 204) < 6 && Math.abs(mesh.colors[1] - 102) < 8, 'vertex colours taken from the splats');

// GLB structure
const glb = F.writeGlb(mesh); const bytes = Buffer.concat(glb.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
ok(bytes.readUInt32LE(0) === 0x46546c67 && bytes.readUInt32LE(8) === bytes.length, 'GLB header and length');
const jl = bytes.readUInt32LE(12); const json = JSON.parse(bytes.subarray(20, 20 + jl).toString());
ok(json.accessors[0].count === nv && json.accessors[json.accessors.length - 1].count === 3 * nt, 'GLB accessors match the mesh');
fs.writeFileSync(path.join(dir, 'sphere.glb'), bytes);
fs.writeFileSync(path.join(dir, 'sphere.obj'), Buffer.concat(F.writeObj(mesh).map((c) => Buffer.from(c))));
fs.writeFileSync(path.join(dir, 'sphere_mesh.ply'), Buffer.concat(F.writeMeshPly(mesh).map((c) => Buffer.from(c))));

// The chapel test scene
const plyPath = path.join(dir, 'chapel.ply');
if (!fs.existsSync(plyPath)) execFileSync('node', [path.join(__dirname, '..', 'tools', 'make-sample.js'), plyPath]);
const sc = new SplatScene(F.readPly(new Uint8Array(fs.readFileSync(plyPath))));
sc.select(sc.maskSmallClusters(sc.defaultCellSize() * 1.5, 0.05), 'set'); sc.deleteSelected();
t0 = Date.now();
const m2 = buildMesh({ ...sc.data, indices: sc.keptIndices(), A: sc.A }, { resolution: 200, iso: 0.5, smooth: 2, minPiece: 0.02 });
ok(m2.indices.length > 30000, 'chapel mesh: ' + m2.positions.length / 3 + ' vertices, ' + m2.indices.length / 3 + ' triangles in ' + (Date.now() - t0) + ' ms');
fs.writeFileSync(path.join(dir, 'chapel.glb'), Buffer.concat(F.writeGlb(m2).map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))));
console.log(failures ? failures + ' FAILED' : 'all mesh tests passed');
process.exit(failures ? 1 : 0);
