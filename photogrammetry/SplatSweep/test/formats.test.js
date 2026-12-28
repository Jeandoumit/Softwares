// Round-trip tests for the file formats. Run: node test/formats.test.js [samples folder]
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const F = require('../app/renderer/js/formats.js');

let failures = 0;
const ok = (cond, msg) => { if (!cond) { failures++; console.log('FAIL', msg); } else console.log('ok  ', msg); };
const cat = (chunks) => { const n = chunks.reduce((a, c) => a + c.length, 0); const o = new Uint8Array(n); let p = 0; for (const c of chunks) { o.set(c, p); p += c.length; } return o; };

const dir = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'ss-'));
const plyPath = path.join(dir, 'chapel.ply');
if (!fs.existsSync(plyPath)) execFileSync('node', [path.join(__dirname, '..', 'tools', 'make-sample.js'), plyPath]);
const bytes = new Uint8Array(fs.readFileSync(plyPath));
const s = F.readPly(bytes);
ok(s.count > 20000 && s.kind === 'gaussian', 'reads standard ply (' + s.count + ' splats)');
ok(s.source.props.length === 62, 'keeps all 62 properties');

// Save every other splat, read back, compare rows bit for bit.
const keep = new Uint32Array(Math.floor(s.count / 2)); for (let i = 0; i < keep.length; i++) keep[i] = i * 2;
const out = cat(F.writeSplatPly(s, keep));
const s2 = F.readPly(out);
ok(s2.count === keep.length, 'saved count matches');
let same = true;
for (let i = 0; i < keep.length && same; i += 97) {
  const a = s.source.bytes.subarray(keep[i] * s.source.stride, (keep[i] + 1) * s.source.stride);
  const b = s2.source.bytes.subarray(i * s2.source.stride, (i + 1) * s2.source.stride);
  for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) { same = false; break; }
}
ok(same, 'saved rows are identical to the original rows');

function covOf(d, i) {
  const [w, x, y, z] = [d.rotations[4 * i], d.rotations[4 * i + 1], d.rotations[4 * i + 2], d.rotations[4 * i + 3]];
  const R = [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y), 2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x), 2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
  const S = [0, 1, 2].map((k) => Math.exp(2 * d.scales[3 * i + k]));
  const c = [];
  for (let r = 0; r < 3; r++) for (let q = 0; q < 3; q++) { let v = 0; for (let k = 0; k < 3; k++) v += R[3 * r + k] * S[k] * R[3 * q + k]; c.push(v); }
  return c;
}
function compareTo(other, label, tolPos, tolCol) {
  // Match by nearest position (the converter reorders splats).
  const key = (x, y, z) => Math.round(x * 20) + ',' + Math.round(y * 20) + ',' + Math.round(z * 20);
  const grid = new Map();
  for (let i = 0; i < s.count; i++) { const k = key(s.positions[3 * i], s.positions[3 * i + 1], s.positions[3 * i + 2]); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i); }
  let maxPos = 0, maxCol = 0, maxCov = 0, maxOp = 0, checked = 0;
  for (let j = 0; j < other.count; j += 7) {
    const px = other.positions[3 * j], py = other.positions[3 * j + 1], pz = other.positions[3 * j + 2];
    let best = -1, bd = Infinity;
    const bx = Math.round(px * 20), by = Math.round(py * 20), bz = Math.round(pz * 20);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) for (let c = -1; c <= 1; c++) {
      for (const i of grid.get((bx + a) + ',' + (by + b) + ',' + (bz + c)) || []) {
        const d = Math.hypot(s.positions[3 * i] - px, s.positions[3 * i + 1] - py, s.positions[3 * i + 2] - pz);
        if (d < bd) { bd = d; best = i; }
      }
    }
    if (best < 0) continue;
    checked++;
    maxPos = Math.max(maxPos, bd);
    for (let k = 0; k < 3; k++) maxCol = Math.max(maxCol, Math.abs((0.5 + F.SH_C0 * s.fdc[3 * best + k]) - (0.5 + F.SH_C0 * other.fdc[3 * j + k])));
    maxOp = Math.max(maxOp, Math.abs(F.sigmoid(s.opacity[best]) - F.sigmoid(other.opacity[j])));
    const c1 = covOf(s, best), c2 = covOf(other, j); const sc = Math.max(...c1.map(Math.abs));
    for (let k = 0; k < 9; k++) maxCov = Math.max(maxCov, Math.abs(c1[k] - c2[k]) / sc);
  }
  ok(checked > other.count / 8, label + ': matched ' + checked + ' splats');
  ok(maxPos < tolPos, label + ': positions within ' + tolPos + ' (max ' + maxPos.toExponential(2) + ')');
  ok(maxCol < tolCol, label + ': colours within ' + tolCol + ' (max ' + maxCol.toFixed(4) + ')');
  ok(maxOp < tolCol, label + ': opacity within ' + tolCol + ' (max ' + maxOp.toFixed(4) + ')');
  ok(maxCov < 0.12, label + ': shape (covariance) matches (max rel. diff ' + maxCov.toFixed(4) + ')');
}

const compPath = path.join(dir, 'chapel.compressed.ply');
if (fs.existsSync(compPath)) {
  const c = F.readAny(new Uint8Array(fs.readFileSync(compPath)), compPath);
  ok(c.count === s.count && c.compressedInput, 'reads compressed ply (' + c.count + ')');
  ok(c.shK === 45, 'compressed ply keeps 45 SH coefficients');
  compareTo(c, 'compressed', 0.02, 0.02);
  const back = F.readPly(cat(F.writeSplatPly(c, Uint32Array.from({ length: c.count }, (_, i) => i))));
  ok(back.count === c.count && back.source.props.length === 62, 'compressed input saves as standard ply with 62 properties');
} else console.log('skip compressed test (no ' + compPath + ')');

const splatPath = path.join(dir, 'chapel.splat');
if (fs.existsSync(splatPath)) {
  const sp = F.readAny(new Uint8Array(fs.readFileSync(splatPath)), splatPath);
  ok(sp.count === s.count, 'reads .splat (' + sp.count + ')');
  compareTo(sp, '.splat', 1e-5, 0.01);
}
// Our own .splat writer round trip
const ours = F.readSplat(cat(F.writeSplatFile(s, Uint32Array.from({ length: s.count }, (_, i) => i))));
ok(ours.count === s.count, 'own .splat writer round trip');
compareTo(ours, 'own .splat', 1e-5, 0.01);

// Point cloud ply (no gaussian properties) becomes small splats.
const m = 1000; const pts = new Float64Array(3 * m), rgb = new Uint8Array(3 * m);
for (let i = 0; i < m; i++) { pts[3 * i] = i % 10; pts[3 * i + 1] = Math.floor(i / 10) % 10; pts[3 * i + 2] = Math.floor(i / 100); rgb[3 * i] = 200; rgb[3 * i + 1] = 100; rgb[3 * i + 2] = 50; }
const pc = F.readPly(cat(F.writePointsPly(pts, rgb, m)));
ok(pc.kind === 'points' && pc.count === m, 'reads a plain point cloud ply');
ok(Math.abs((0.5 + F.SH_C0 * pc.fdc[0]) * 255 - 200) < 1, 'point colours read from red/green/blue');

// LAS header sanity
const las = cat(F.writeLas(pts, rgb, m));
const dv = new DataView(las.buffer);
ok(String.fromCharCode(...las.subarray(0, 4)) === 'LASF' && las.length === 227 + 26 * m, 'LAS size and signature');
ok(dv.getUint32(107, true) === m && dv.getFloat64(179, true) === 9 && dv.getFloat64(219, true) === 0, 'LAS point count and bounds');
fs.writeFileSync(path.join(dir, 'test.las'), las);

// GeoTIFF: written for an external check
const W = 64, H = 32; const img = new Uint8Array(W * H * 4); for (let i = 0; i < W * H; i++) { img[4 * i] = i % 256; img[4 * i + 1] = 128; img[4 * i + 2] = 0; img[4 * i + 3] = 255; }
fs.writeFileSync(path.join(dir, 'test.tif'), cat(F.writeGeoTiff(W, H, img, { pixelSize: 0.01, originX: 1000, originY: 2000, epsg: 32636 })));
ok(F.worldFile(0.5, 10, 20).split('\n')[4] === '10.2500000000', 'world file gives the centre of the top-left pixel');

// ASCII ply
const asc = 'ply\nformat ascii 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n0 0 0 255 0 0\n1 2 3 0 255 0\n';
const a = F.readPly(F.encodeText(asc));
ok(a.count === 2 && a.positions[5] === 3, 'reads ASCII ply');

console.log(failures ? failures + ' FAILED' : 'all format tests passed');
process.exit(failures ? 1 : 0);
