// SplatSweep - turns Gaussian splats into a coloured triangle mesh.
// Method: the splats are summed into an opacity density on a voxel grid (each splat as its own oriented
// Gaussian, widened to the voxel size), the surface where the density crosses a threshold is extracted
// with surface nets, small loose pieces are dropped, the mesh is smoothed (Taubin) and each vertex takes
// the colour of the splats around it. Runs in a worker in the app; plain JavaScript, so Node tests use it too.
(function (root) {
  'use strict';
  const sigmoid = (x) => 1 / (1 + Math.exp(-x));
  const SH_C0 = 0.28209479177387814;

  // input: { positions, scales, rotations, opacity, fdc, indices (Uint32Array of splats to use), A (3x3 data->display), t (translation) }
  // params: { resolution, iso, minOpacity, smooth, minPiece (fraction of largest), box: {min,max} | null, maxVoxels }
  function buildMesh(input, params, progress) {
    progress = progress || (() => {});
    const P = input.positions, S = input.scales, Q = input.rotations, O = input.opacity, C = input.fdc, A = input.A, T = input.t || [0, 0, 0];
    const ids = input.indices;
    const res = params.resolution || 256, iso = params.iso == null ? 0.5 : params.iso;
    const minOp = params.minOpacity == null ? 0.1 : params.minOpacity;
    const maxVox = params.maxVoxels || 60e6;

    // 1. display-space positions and covariances of the splats we use
    let m = 0;
    const use = new Uint32Array(ids.length);
    for (let k = 0; k < ids.length; k++) if (sigmoid(O[ids[k]]) >= minOp) use[m++] = ids[k];
    const pos = new Float32Array(3 * m), cov = new Float32Array(6 * m), alpha = new Float32Array(m);
    for (let k = 0; k < m; k++) {
      const i = use[k];
      const x = P[3 * i], y = P[3 * i + 1], z = P[3 * i + 2];
      pos[3 * k] = A[0] * x + A[1] * y + A[2] * z + T[0]; pos[3 * k + 1] = A[3] * x + A[4] * y + A[5] * z + T[1]; pos[3 * k + 2] = A[6] * x + A[7] * y + A[8] * z + T[2];
      const w = Q[4 * i], qx = Q[4 * i + 1], qy = Q[4 * i + 2], qz = Q[4 * i + 3];
      const R = [1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - w * qz), 2 * (qx * qz + w * qy), 2 * (qx * qy + w * qz), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - w * qx), 2 * (qx * qz - w * qy), 2 * (qy * qz + w * qx), 1 - 2 * (qx * qx + qy * qy)];
      const sx = Math.exp(S[3 * i]), sy = Math.exp(S[3 * i + 1]), sz = Math.exp(S[3 * i + 2]);
      // M = A * R * diag(s)
      const M = new Array(9);
      for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
        const ar = A[3 * r] * R[c] + A[3 * r + 1] * R[3 + c] + A[3 * r + 2] * R[6 + c];
        M[3 * r + c] = ar * (c === 0 ? sx : c === 1 ? sy : sz);
      }
      // cov = M M^T  (xx, xy, xz, yy, yz, zz)
      cov[6 * k] = M[0] * M[0] + M[1] * M[1] + M[2] * M[2];
      cov[6 * k + 1] = M[0] * M[3] + M[1] * M[4] + M[2] * M[5];
      cov[6 * k + 2] = M[0] * M[6] + M[1] * M[7] + M[2] * M[8];
      cov[6 * k + 3] = M[3] * M[3] + M[4] * M[4] + M[5] * M[5];
      cov[6 * k + 4] = M[3] * M[6] + M[4] * M[7] + M[5] * M[8];
      cov[6 * k + 5] = M[6] * M[6] + M[7] * M[7] + M[8] * M[8];
      alpha[k] = sigmoid(O[i]);
    }
    if (m === 0) throw new Error('No splats to build a mesh from (check the opacity limit and the box).');

    // 2. grid
    let min, max;
    if (params.box) { min = params.box.min.slice(); max = params.box.max.slice(); }
    else {
      const qs = (a) => { const st = Math.max(1, Math.floor(m / 200000)); const v = []; for (let k = 0; k < m; k += st) v.push(pos[3 * k + a]); v.sort((x, y) => x - y); return [v[Math.floor(0.002 * (v.length - 1))], v[Math.floor(0.998 * (v.length - 1))]]; };
      min = [0, 0, 0]; max = [0, 0, 0];
      for (let a = 0; a < 3; a++) { const [lo, hi] = qs(a); const pad = (hi - lo) * 0.02 + 1e-6; min[a] = lo - pad; max[a] = hi + pad; }
    }
    const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    let h = Math.max(ext[0], ext[1], ext[2]) / res;
    const PAD = 2;
    let dims;
    for (;;) {
      dims = ext.map((e) => Math.max(2, Math.ceil(e / h)) + 2 * PAD + 1);
      if (dims[0] * dims[1] * dims[2] <= maxVox) break;
      h *= 1.1;
    }
    const [nx, ny, nz] = dims;
    const ox = min[0] - PAD * h, oy = min[1] - PAD * h, oz = min[2] - PAD * h;
    const den = new Float32Array(nx * ny * nz);
    const blur = (0.6 * h) * (0.6 * h);
    const inv = new Float32Array(6 * m);
    const maxR = 48;

    // 3. density
    for (let k = 0; k < m; k++) {
      if ((k & 0xffff) === 0) progress(0.05 + 0.45 * k / m, 'Summing splats into the grid');
      const px = pos[3 * k], py = pos[3 * k + 1], pz = pos[3 * k + 2];
      if (px < ox || py < oy || pz < oz || px > ox + nx * h || py > oy + ny * h || pz > oz + nz * h) continue;
      const a = cov[6 * k] + blur, b = cov[6 * k + 1], c = cov[6 * k + 2], d = cov[6 * k + 3] + blur, e = cov[6 * k + 4], f = cov[6 * k + 5] + blur;
      // inverse of [[a b c][b d e][c e f]]
      const A0 = d * f - e * e, B0 = c * e - b * f, C0 = b * e - c * d;
      const det = a * A0 + b * B0 + c * C0;
      if (!(det > 0)) continue;
      const id = 1 / det;
      const i00 = A0 * id, i01 = B0 * id, i02 = C0 * id, i11 = (a * f - c * c) * id, i12 = (b * c - a * e) * id, i22 = (a * d - b * b) * id;
      inv[6 * k] = i00; inv[6 * k + 1] = i01; inv[6 * k + 2] = i02; inv[6 * k + 3] = i11; inv[6 * k + 4] = i12; inv[6 * k + 5] = i22;
      const rx = 3 * Math.sqrt(a) / h, ry = 3 * Math.sqrt(d) / h, rz = 3 * Math.sqrt(f) / h;
      if (rx > maxR || ry > maxR || rz > maxR) continue; // very large splats are mostly background haze
      const gx = (px - ox) / h, gy = (py - oy) / h, gz = (pz - oz) / h;
      const x0 = Math.max(0, Math.ceil(gx - rx)), x1 = Math.min(nx - 1, Math.floor(gx + rx));
      const y0 = Math.max(0, Math.ceil(gy - ry)), y1 = Math.min(ny - 1, Math.floor(gy + ry));
      const z0 = Math.max(0, Math.ceil(gz - rz)), z1 = Math.min(nz - 1, Math.floor(gz + rz));
      const al = alpha[k];
      for (let zi = z0; zi <= z1; zi++) {
        const dz = oz + zi * h - pz;
        for (let yi = y0; yi <= y1; yi++) {
          const dy = oy + yi * h - py;
          const base = (zi * ny + yi) * nx;
          const qyz = i11 * dy * dy + 2 * i12 * dy * dz + i22 * dz * dz;
          const lin = 2 * (i01 * dy + i02 * dz);
          for (let xi = x0; xi <= x1; xi++) {
            const dx = ox + xi * h - px;
            const q = i00 * dx * dx + lin * dx + qyz;
            if (q < 9) den[base + xi] += al * Math.exp(-0.5 * q);
          }
        }
      }
    }
    progress(0.5, 'Finding the surface');

    // 4. surface nets: one vertex per cell where the surface passes
    const cx = nx - 1, cy = ny - 1, cz = nz - 1;
    const cellVert = new Int32Array(cx * cy * cz).fill(-1);
    const vx = [];
    const corner = new Float32Array(8);
    const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    const OFF = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
    for (let k = 0; k < cz; k++) {
      if ((k & 15) === 0) progress(0.5 + 0.2 * k / cz, 'Finding the surface');
      for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
        let mask = 0;
        for (let c = 0; c < 8; c++) {
          const v = den[((k + OFF[c][2]) * ny + j + OFF[c][1]) * nx + i + OFF[c][0]];
          corner[c] = v; if (v > iso) mask |= 1 << c;
        }
        if (mask === 0 || mask === 255) continue;
        let sx = 0, sy = 0, sz = 0, cnt = 0;
        for (const [a, b] of EDGES) {
          const ia = (mask >> a) & 1, ib = (mask >> b) & 1;
          if (ia === ib) continue;
          const t = (iso - corner[a]) / (corner[b] - corner[a]);
          sx += OFF[a][0] + t * (OFF[b][0] - OFF[a][0]); sy += OFF[a][1] + t * (OFF[b][1] - OFF[a][1]); sz += OFF[a][2] + t * (OFF[b][2] - OFF[a][2]);
          cnt++;
        }
        cellVert[(k * cy + j) * cx + i] = vx.length / 3;
        vx.push(ox + (i + sx / cnt) * h, oy + (j + sy / cnt) * h, oz + (k + sz / cnt) * h);
      }
    }
    // 5. one quad for each grid edge the surface crosses
    const tris = [];
    const cellAt = (i, j, k) => (i < 0 || j < 0 || k < 0 || i >= cx || j >= cy || k >= cz) ? -1 : cellVert[(k * cy + j) * cx + i];
    const pushQuad = (a, b, c, d, flip) => {
      if (a < 0 || b < 0 || c < 0 || d < 0) return;
      if (flip) { const t = b; b = d; d = t; }
      // split along the shorter diagonal
      const dac = dist2(vx, a, c), dbd = dist2(vx, b, d);
      if (dac <= dbd) tris.push(a, b, c, a, c, d); else tris.push(a, b, d, b, c, d);
    };
    for (let k = 1; k < nz - 1; k++) {
      if ((k & 15) === 0) progress(0.7 + 0.1 * k / nz, 'Joining the surface');
      for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
        const v0 = den[(k * ny + j) * nx + i] > iso;
        if (i < nx - 1) {
          const v1 = den[(k * ny + j) * nx + i + 1] > iso;
          if (v0 !== v1) pushQuad(cellAt(i, j - 1, k - 1), cellAt(i, j, k - 1), cellAt(i, j, k), cellAt(i, j - 1, k), !v0);
        }
        if (j < ny - 1) {
          const v1 = den[(k * ny + j + 1) * nx + i] > iso;
          // axis y: around it go z then x
          if (v0 !== v1) pushQuad(cellAt(i - 1, j, k - 1), cellAt(i - 1, j, k), cellAt(i, j, k), cellAt(i, j, k - 1), !v0);
        }
        if (k < nz - 1) {
          const v1 = den[((k + 1) * ny + j) * nx + i] > iso;
          // axis z: around it go x then y
          if (v0 !== v1) pushQuad(cellAt(i - 1, j - 1, k), cellAt(i, j - 1, k), cellAt(i, j, k), cellAt(i - 1, j, k), !v0);
        }
      }
    }
    let vertices = new Float64Array(vx);
    let indices = new Uint32Array(tris);
    progress(0.8, 'Removing small pieces');

    // 6. drop small loose pieces, then compact
    ({ vertices, indices } = dropSmallPieces(vertices, indices, params.minPiece == null ? 0.02 : params.minPiece));
    // 7. smoothing
    if (params.smooth) { progress(0.85, 'Smoothing'); taubin(vertices, indices, params.smooth); }
    // 8. colours from the nearby splats
    progress(0.9, 'Colouring');
    const colors = colourVertices(vertices, pos, inv, alpha, use, C, h);
    const normals = vertexNormals(vertices, indices);
    progress(1, 'Done');
    return { positions: vertices, colors, normals, indices, voxel: h, dims };
  }

  function dist2(v, a, b) { const x = v[3 * a] - v[3 * b], y = v[3 * a + 1] - v[3 * b + 1], z = v[3 * a + 2] - v[3 * b + 2]; return x * x + y * y + z * z; }

  function dropSmallPieces(vertices, indices, frac) {
    const nv = vertices.length / 3;
    const parent = new Int32Array(nv); for (let i = 0; i < nv; i++) parent[i] = i;
    const fr = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    for (let t = 0; t < indices.length; t += 3) {
      const a = fr(indices[t]), b = fr(indices[t + 1]), c = fr(indices[t + 2]);
      if (a !== b) parent[a] = b; const bb = fr(b); if (fr(c) !== bb) parent[fr(c)] = bb;
    }
    const size = new Uint32Array(nv);
    for (let t = 0; t < indices.length; t += 3) size[fr(indices[t])]++;
    let big = 0; for (let i = 0; i < nv; i++) if (size[i] > big) big = size[i];
    const keepTri = (t) => size[fr(indices[t])] >= big * frac;
    const remap = new Int32Array(nv).fill(-1);
    let nvOut = 0, ntOut = 0;
    for (let t = 0; t < indices.length; t += 3) if (keepTri(t)) { ntOut++; for (let k = 0; k < 3; k++) if (remap[indices[t + k]] < 0) remap[indices[t + k]] = nvOut++; }
    const v2 = new Float64Array(3 * nvOut), i2 = new Uint32Array(3 * ntOut);
    for (let i = 0; i < nv; i++) if (remap[i] >= 0) { const r = remap[i]; v2[3 * r] = vertices[3 * i]; v2[3 * r + 1] = vertices[3 * i + 1]; v2[3 * r + 2] = vertices[3 * i + 2]; }
    let o = 0;
    for (let t = 0; t < indices.length; t += 3) if (keepTri(t)) { i2[o++] = remap[indices[t]]; i2[o++] = remap[indices[t + 1]]; i2[o++] = remap[indices[t + 2]]; }
    return { vertices: v2, indices: i2 };
  }

  function adjacency(nv, indices) {
    const deg = new Uint32Array(nv + 1);
    for (let t = 0; t < indices.length; t += 3) for (let k = 0; k < 3; k++) deg[indices[t + k]] += 2;
    const start = new Uint32Array(nv + 1); for (let i = 0; i < nv; i++) start[i + 1] = start[i] + deg[i];
    const fill = start.slice(0, nv); const nb = new Uint32Array(start[nv]);
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t], b = indices[t + 1], c = indices[t + 2];
      nb[fill[a]++] = b; nb[fill[a]++] = c; nb[fill[b]++] = a; nb[fill[b]++] = c; nb[fill[c]++] = a; nb[fill[c]++] = b;
    }
    return { start, nb };
  }

  function taubin(v, indices, iterations) {
    const nv = v.length / 3; const { start, nb } = adjacency(nv, indices); const tmp = new Float64Array(v.length);
    const step = (lambda) => {
      for (let i = 0; i < nv; i++) {
        const s = start[i], e = start[i + 1];
        if (e === s) { tmp[3 * i] = v[3 * i]; tmp[3 * i + 1] = v[3 * i + 1]; tmp[3 * i + 2] = v[3 * i + 2]; continue; }
        let x = 0, y = 0, z = 0;
        for (let k = s; k < e; k++) { const j = nb[k]; x += v[3 * j]; y += v[3 * j + 1]; z += v[3 * j + 2]; }
        const n = e - s;
        tmp[3 * i] = v[3 * i] + lambda * (x / n - v[3 * i]); tmp[3 * i + 1] = v[3 * i + 1] + lambda * (y / n - v[3 * i + 1]); tmp[3 * i + 2] = v[3 * i + 2] + lambda * (z / n - v[3 * i + 2]);
      }
      v.set(tmp);
    };
    for (let it = 0; it < iterations; it++) { step(0.5); step(-0.53); }
  }

  function vertexNormals(v, indices) {
    const n = new Float32Array(v.length);
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t], b = indices[t + 1], c = indices[t + 2];
      const ux = v[3 * b] - v[3 * a], uy = v[3 * b + 1] - v[3 * a + 1], uz = v[3 * b + 2] - v[3 * a + 2];
      const wx = v[3 * c] - v[3 * a], wy = v[3 * c + 1] - v[3 * a + 1], wz = v[3 * c + 2] - v[3 * a + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      for (const i of [a, b, c]) { n[3 * i] += nx; n[3 * i + 1] += ny; n[3 * i + 2] += nz; }
    }
    for (let i = 0; i < n.length; i += 3) { const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1; n[i] /= l; n[i + 1] /= l; n[i + 2] /= l; }
    return n;
  }

  // Colour = weighted mean of the colours of the splats around each vertex.
  function colourVertices(v, pos, inv, alpha, use, fdc, h) {
    const nv = v.length / 3, m = alpha.length;
    const cell = 2 * h;
    let minx = Infinity, miny = Infinity, minz = Infinity;
    for (let k = 0; k < m; k++) { if (pos[3 * k] < minx) minx = pos[3 * k]; if (pos[3 * k + 1] < miny) miny = pos[3 * k + 1]; if (pos[3 * k + 2] < minz) minz = pos[3 * k + 2]; }
    const K = 131072;
    const key = (x, y, z) => Math.min(K - 1, Math.max(0, Math.floor((x - minx) / cell))) + K * (Math.min(K - 1, Math.max(0, Math.floor((y - miny) / cell))) + K * Math.min(K - 1, Math.max(0, Math.floor((z - minz) / cell))));
    const keys = new Float64Array(m); for (let k = 0; k < m; k++) keys[k] = key(pos[3 * k], pos[3 * k + 1], pos[3 * k + 2]);
    const order = new Uint32Array(m); for (let k = 0; k < m; k++) order[k] = k;
    order.sort((a, b) => keys[a] - keys[b]);
    const sk = new Float64Array(m); for (let k = 0; k < m; k++) sk[k] = keys[order[k]];
    const lower = (x) => { let lo = 0, hi = m; while (lo < hi) { const mid = (lo + hi) >> 1; if (sk[mid] < x) lo = mid + 1; else hi = mid; } return lo; };
    const out = new Uint8Array(3 * nv);
    for (let i = 0; i < nv; i++) {
      const x = v[3 * i], y = v[3 * i + 1], z = v[3 * i + 2];
      const bx = Math.floor((x - minx) / cell), by = Math.floor((y - miny) / cell), bz = Math.floor((z - minz) / cell);
      let wr = 0, wg = 0, wb = 0, ws = 0, nearest = -1, nd = Infinity;
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = bx + dx, Y = by + dy, Z = bz + dz;
        if (X < 0 || Y < 0 || Z < 0) continue;
        const kk = X + K * (Y + K * Z);
        for (let p = lower(kk); p < m && sk[p] === kk; p++) {
          const s = order[p];
          const ex = x - pos[3 * s], ey = y - pos[3 * s + 1], ez = z - pos[3 * s + 2];
          const d2 = ex * ex + ey * ey + ez * ez;
          if (d2 < nd) { nd = d2; nearest = s; }
          const q = inv[6 * s] * ex * ex + inv[6 * s + 3] * ey * ey + inv[6 * s + 5] * ez * ez + 2 * (inv[6 * s + 1] * ex * ey + inv[6 * s + 2] * ex * ez + inv[6 * s + 4] * ey * ez);
          if (q > 16) continue;
          const w = alpha[s] * Math.exp(-0.5 * q);
          const id = use[s];
          wr += w * fdc[3 * id]; wg += w * fdc[3 * id + 1]; wb += w * fdc[3 * id + 2]; ws += w;
        }
      }
      let r, g, b;
      if (ws > 1e-6) { r = wr / ws; g = wg / ws; b = wb / ws; }
      else if (nearest >= 0) { const id = use[nearest]; r = fdc[3 * id]; g = fdc[3 * id + 1]; b = fdc[3 * id + 2]; }
      else { r = g = b = 0; }
      out[3 * i] = to255(r); out[3 * i + 1] = to255(g); out[3 * i + 2] = to255(b);
    }
    return out;
  }
  const to255 = (dc) => { const v = (0.5 + SH_C0 * dc) * 255; return v < 0 ? 0 : v > 255 ? 255 : Math.round(v); };

  const api = { buildMesh };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SSMesher = api;
})(typeof self !== 'undefined' ? self : this);
