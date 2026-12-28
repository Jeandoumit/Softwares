// SplatSweep - georeferencing with ground control points (GCPs).
// Fits a similarity transform (one scale, a rotation, a translation) from model coordinates to real-world
// coordinates (X east, Y north, Z height) by least squares (Horn's quaternion method), reports residuals,
// and reads control point lists from CSV/TXT. Plain JavaScript: also used by the Node tests.
(function (root) {
  'use strict';

  // Eigenvectors of a symmetric 4x4 matrix (Jacobi). Returns { values, vectors (columns) }.
  function jacobi4(A) {
    const a = A.map((r) => r.slice()); const v = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
    for (let sweep = 0; sweep < 100; sweep++) {
      let off = 0; for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) off += a[p][q] * a[p][q];
      if (off < 1e-30) break;
      for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) {
        if (Math.abs(a[p][q]) < 1e-300) continue;
        const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 4; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
        for (let k = 0; k < 4; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
        for (let k = 0; k < 4; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
      }
    }
    return { values: [a[0][0], a[1][1], a[2][2], a[3][3]], vectors: v };
  }

  function quatToMat(w, x, y, z) {
    return [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
      2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
      2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)];
  }

  // src, dst: arrays of [x,y,z] (same length >= 3). Returns { s, R (row-major 3x3), q (w,x,y,z), t } with dst ≈ s R src + t.
  function solveSimilarity(src, dst) {
    const n = src.length;
    if (n < 3) throw new Error('At least 3 control points are needed.');
    const cs = [0, 0, 0], cd = [0, 0, 0];
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { cs[k] += src[i][k] / n; cd[k] += dst[i][k] / n; }
    const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; let ss = 0;
    for (let i = 0; i < n; i++) {
      const a = [src[i][0] - cs[0], src[i][1] - cs[1], src[i][2] - cs[2]], b = [dst[i][0] - cd[0], dst[i][1] - cd[1], dst[i][2] - cd[2]];
      ss += a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r][c] += a[r] * b[c];
    }
    if (ss < 1e-24) throw new Error('The control points are all at the same model position.');
    // collinearity check: second singular direction of the source spread
    const cov = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < n; i++) { const a = [src[i][0] - cs[0], src[i][1] - cs[1], src[i][2] - cs[2]]; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) cov[r][c] += a[r] * a[c]; }
    const ev = jacobi4([[cov[0][0], cov[0][1], cov[0][2], 0], [cov[1][0], cov[1][1], cov[1][2], 0], [cov[2][0], cov[2][1], cov[2][2], 0], [0, 0, 0, 0]]).values.sort((x, y) => y - x);
    if (ev[1] < ev[0] * 1e-8) throw new Error('The control points lie on one line. Use at least 3 points that are not in a straight line.');
    const [Sxx, Sxy, Sxz] = S[0], [Syx, Syy, Syz] = S[1], [Szx, Szy, Szz] = S[2];
    const N = [
      [Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx],
      [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
      [Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy],
      [Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz]
    ];
    const { values, vectors } = jacobi4(N);
    let best = 0; for (let k = 1; k < 4; k++) if (values[k] > values[best]) best = k;
    let q = [vectors[0][best], vectors[1][best], vectors[2][best], vectors[3][best]];
    const ql = Math.hypot(...q); q = q.map((x) => x / ql); if (q[0] < 0) q = q.map((x) => -x);
    const R = quatToMat(q[0], q[1], q[2], q[3]);
    let num = 0;
    for (let i = 0; i < n; i++) {
      const a = [src[i][0] - cs[0], src[i][1] - cs[1], src[i][2] - cs[2]], b = [dst[i][0] - cd[0], dst[i][1] - cd[1], dst[i][2] - cd[2]];
      const ra = [R[0] * a[0] + R[1] * a[1] + R[2] * a[2], R[3] * a[0] + R[4] * a[1] + R[5] * a[2], R[6] * a[0] + R[7] * a[1] + R[8] * a[2]];
      num += ra[0] * b[0] + ra[1] * b[1] + ra[2] * b[2];
    }
    const s = num / ss;
    if (!(s > 0)) throw new Error('The control points do not fit a valid transform (check that the names match).');
    const t = [0, 1, 2].map((k) => cd[k] - s * (R[3 * k] * cs[0] + R[3 * k + 1] * cs[1] + R[3 * k + 2] * cs[2]));
    return { s, R, q, t };
  }

  function apply(T, p) {
    const R = T.R;
    return [T.s * (R[0] * p[0] + R[1] * p[1] + R[2] * p[2]) + T.t[0], T.s * (R[3] * p[0] + R[4] * p[1] + R[5] * p[2]) + T.t[1], T.s * (R[6] * p[0] + R[7] * p[1] + R[8] * p[2]) + T.t[2]];
  }

  // gcps: [{ name, model:[x,y,z]|null, real:[E,N,H]|null, use:bool }]. Solves from the used points; residuals for all.
  function solveGcps(gcps) {
    const used = gcps.filter((g) => g.use && g.model && g.real);
    const T = solveSimilarity(used.map((g) => g.model), used.map((g) => g.real));
    const res = gcps.map((g) => {
      if (!g.model || !g.real) return null;
      const p = apply(T, g.model); const d = [p[0] - g.real[0], p[1] - g.real[1], p[2] - g.real[2]];
      return { dx: d[0], dy: d[1], dz: d[2], xy: Math.hypot(d[0], d[1]), d3: Math.hypot(d[0], d[1], d[2]) };
    });
    const rms = (f) => { const v = gcps.map((g, i) => (g.use && res[i]) ? f(res[i]) : null).filter((x) => x !== null); return v.length ? Math.sqrt(v.reduce((a, x) => a + x * x, 0) / v.length) : 0; };
    const chk = gcps.map((g, i) => (!g.use && res[i]) ? res[i].d3 : null).filter((x) => x !== null);
    return {
      T, residuals: res, used: used.length,
      rmsXY: rms((r) => r.xy), rmsZ: rms((r) => r.dz), rms3D: rms((r) => r.d3),
      checkRms: chk.length ? Math.sqrt(chk.reduce((a, x) => a + x * x, 0) / chk.length) : null, checks: chk.length
    };
  }

  // Reads "name, X, Y, Z" lines (comma, semicolon, tab or spaces; header and # comments skipped).
  // Also accepts "X Y Z" without names (named GCP1, GCP2, ...).
  function parseControlPoints(text) {
    const out = []; let auto = 1;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim(); if (!line || line.startsWith('#') || line.startsWith('//')) continue;
      const parts = line.split(/[;,\t]|\s+/).map((x) => x.trim()).filter((x) => x !== '');
      const nums = parts.map((x) => Number(x.replace(/^"|"$/g, '')));
      if (parts.length >= 4 && nums.slice(1, 4).every(isFinite)) out.push({ name: parts[0].replace(/^"|"$/g, ''), real: nums.slice(1, 4) });
      else if (parts.length === 3 && nums.every(isFinite)) out.push({ name: 'GCP' + auto++, real: nums });
    }
    return out;
  }

  // Writes and reads SplatSweep's own GCP file (model and real coordinates).
  function writeGcpFile(gcps, epsg) {
    const L = ['# SplatSweep control points' + (epsg ? ' EPSG:' + epsg : ''), '# name, use, model_x, model_y, model_z, X_east, Y_north, Z_height'];
    for (const g of gcps) {
      const m = g.model ? g.model.map((v) => v.toPrecision(10)) : ['', '', ''];
      const r = g.real ? g.real.map((v) => v.toFixed(4)) : ['', '', ''];
      L.push([g.name, g.use ? 1 : 0, ...m, ...r].join(','));
    }
    return L.join('\n') + '\n';
  }
  function readGcpFile(text) {
    const m = /EPSG:(\d+)/.exec(text); const gcps = [];
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim(); if (!line || line.startsWith('#')) continue;
      const p = line.split(',');
      if (p.length < 8) return null; // not our format
      const num = (x) => (x === '' || x === undefined ? NaN : Number(x));
      const model = p.slice(2, 5).map(num), real = p.slice(5, 8).map(num);
      gcps.push({ name: p[0], use: p[1] !== '0', model: model.every(isFinite) ? model : null, real: real.every(isFinite) ? real : null });
    }
    return { gcps, epsg: m ? Number(m[1]) : 0 };
  }

  // Multiplies quaternions (w,x,y,z): a*b
  function quatMul(a, b) {
    return [a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3], a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
      a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1], a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0]];
  }

  const api = { solveSimilarity, solveGcps, apply, parseControlPoints, writeGcpFile, readGcpFile, quatMul, quatToMat };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SSGeoref = api;
})(typeof self !== 'undefined' ? self : this);
