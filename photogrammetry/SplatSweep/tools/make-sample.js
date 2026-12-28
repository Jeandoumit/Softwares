// Makes a synthetic Gaussian splat scene for testing: a paved ground, a small stone building with an arched
// doorway, a column, plus scattered floaters and a detached blob, written as a standard 3DGS .ply with SH degree 3.
// Uses COLMAP-style axes (y down), like most training tools.
// Usage: node tools/make-sample.js out.ply [scale]
const fs = require('fs');
const out = process.argv[2] || 'sample.ply';
const density = Number(process.argv[3] || 1);
const C0 = 0.28209479177387814;
let seed = 12345;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => { const u = Math.max(rnd(), 1e-9), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
const splats = [];
const logit = (p) => Math.log(p / (1 - p));
// q from normal: rotate local z to n
function quatFromTo(n) {
  const z = [0, 0, 1]; const d = n[2];
  if (d > 0.9999) return [1, 0, 0, 0];
  if (d < -0.9999) return [0, 1, 0, 0];
  const ax = [z[1] * n[2] - z[2] * n[1], z[2] * n[0] - z[0] * n[2], z[0] * n[1] - z[1] * n[0]];
  const w = 1 + d; const l = Math.hypot(w, ax[0], ax[1], ax[2]);
  return [w / l, ax[0] / l, ax[1] / l, ax[2] / l];
}
// Scene is built y-up, then stored y-down (x, -y, -z).
function add(p, n, size, col, op) {
  const q = quatFromTo([n[0], -n[1], -n[2]]);
  splats.push({ p: [p[0], -p[1], -p[2]], s: [Math.log(size), Math.log(size * (0.6 + 0.4 * rnd())), Math.log(size * 0.08)], q, c: col, o: op });
}
const stone = (a, b, c, v) => [a + v * (rnd() - 0.5), b + v * (rnd() - 0.5), c + v * (rnd() - 0.5)];
// Ground: paving slabs in a 10 x 10 m area
const gstep = 0.09 / Math.sqrt(density);
for (let x = -5; x < 5; x += gstep) for (let z = -5; z < 5; z += gstep) {
  const jx = x + gstep * (rnd() - 0.5), jz = z + gstep * (rnd() - 0.5);
  const joint = (Math.abs(((jx + 5) % 0.8) - 0.4) > 0.37) || (Math.abs(((jz + 5) % 0.6) - 0.3) > 0.28);
  const slab = Math.floor((jx + 5) / 0.8) * 7 + Math.floor((jz + 5) / 0.6) * 3;
  const tone = 0.05 * Math.sin(slab);
  const col = joint ? stone(0.32, 0.30, 0.27, 0.05) : stone(0.66 + tone, 0.62 + tone, 0.54 + tone, 0.06);
  add([jx, 0.002 * gauss(), jz], [0, 1, 0], gstep * 0.75, col, 0.95);
}
// Building walls: 4 x 3 x 2.6 m, with an arched door in the front wall (z = 1)
const wstep = 0.07 / Math.sqrt(density);
function wall(x0, x1, z0, z1, h, door) {
  const len = Math.hypot(x1 - x0, z1 - z0); const dx = (x1 - x0) / len, dz = (z1 - z0) / len; const n = [dz, 0, -dx];
  for (let t = 0; t < len; t += wstep) for (let y = 0; y < h; y += wstep) {
    const u = t - len / 2;
    if (door && Math.abs(u) < 0.6 && (y < 1.6 || Math.hypot(u, y - 1.6) < 0.6)) continue;
    const course = Math.floor(y / 0.3), block = Math.floor((t + (course % 2) * 0.25) / 0.5);
    const mortar = (y % 0.3) < 0.025 || ((t + (course % 2) * 0.25) % 0.5) < 0.025;
    const tone = 0.07 * Math.sin(course * 13.1 + block * 7.7);
    const col = mortar ? stone(0.78, 0.75, 0.68, 0.04) : stone(0.70 + tone, 0.55 + tone, 0.40 + tone * 0.5, 0.05);
    add([x0 + dx * t, y, z0 + dz * t], n, wstep * 0.8, col, 0.96);
  }
}
wall(-2, 2, 1, 1, 2.6, true); wall(2, 2, 1, -2, 2.6); wall(2, -2, -2, -2, 2.6); wall(-2, -2, -2, 1, 2.6);
// Roof slab
for (let x = -2.1; x < 2.1; x += wstep) for (let z = -2.1; z < 1.1; z += wstep) add([x, 2.62, z], [0, 1, 0], wstep * 0.8, stone(0.45, 0.30, 0.22, 0.05), 0.96);
// Column in front
for (let a = 0; a < Math.PI * 2; a += wstep / 0.25) for (let y = 0; y < 2.2; y += wstep) {
  const fl = 0.02 * Math.cos(a * 12);
  add([2.8 + (0.25 + fl) * Math.cos(a), y, 2.4 + (0.25 + fl) * Math.sin(a)], [Math.cos(a), 0, Math.sin(a)], wstep * 0.8, stone(0.85, 0.83, 0.78, 0.04), 0.97);
}
const clean = splats.length;
// Floaters: scattered fuzzy splats in the air (typical training noise)
for (let i = 0; i < 1500 * density; i++) {
  add([(rnd() - 0.5) * 14, 0.3 + rnd() * 5, (rnd() - 0.5) * 14], [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5].map((v, k, arr) => v / Math.hypot(...arr)), 0.05 + 0.25 * rnd(), stone(0.6, 0.65, 0.7, 0.4), 0.05 + 0.5 * rnd());
}
// Detached blob far away (a "cloud" of junk)
for (let i = 0; i < 600 * density; i++) add([-6 + 0.4 * gauss(), 3.5 + 0.4 * gauss(), -6 + 0.4 * gauss()], [0, 1, 0], 0.06, stone(0.8, 0.8, 0.85, 0.1), 0.6);
const n = splats.length;
const props = ['x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2'];
for (let k = 0; k < 45; k++) props.push('f_rest_' + k);
props.push('opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3');
let h = 'ply\nformat binary_little_endian 1.0\nelement vertex ' + n + '\n' + props.map((p) => 'property float ' + p).join('\n') + '\nend_header\n';
const buf = Buffer.alloc(h.length + n * props.length * 4);
buf.write(h, 0, 'latin1');
let o = h.length;
for (const s of splats) {
  const vals = [s.p[0], s.p[1], s.p[2], 0, 0, 0, (s.c[0] - 0.5) / C0, (s.c[1] - 0.5) / C0, (s.c[2] - 0.5) / C0];
  for (let k = 0; k < 45; k++) vals.push(0.02 * gauss());
  vals.push(logit(Math.min(0.99, Math.max(0.01, s.o))), s.s[0], s.s[1], s.s[2], s.q[0], s.q[1], s.q[2], s.q[3]);
  for (const v of vals) { buf.writeFloatLE(v, o); o += 4; }
}
fs.writeFileSync(out, buf);
console.log(JSON.stringify({ file: out, splats: n, clean, floaters: n - clean }));
