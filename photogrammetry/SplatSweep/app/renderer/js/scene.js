// SplatSweep - scene state: per-splat flags, selection tools, clean-up filters and undo/redo.
// No DOM or WebGL here, so it runs in Node tests too.
(function (root) {
  'use strict';
  const SEL = 1, HIDE = 2, DEL = 4;
  const sigmoid = (x) => 1 / (1 + Math.exp(-x));

  // Data-to-display rotations for the "up" setting.
  const UP_AXES = {
    'y-down': [1, 0, 0, 0, -1, 0, 0, 0, -1], // COLMAP / most trainers: flip y and z
    'y-up': [1, 0, 0, 0, 1, 0, 0, 0, 1],
    'z-up': [1, 0, 0, 0, 0, 1, 0, -1, 0], // (x, z, -y)
    'z-down': [1, 0, 0, 0, 0, -1, 0, 1, 0]
  };

  class SplatScene {
    constructor(data) {
      this.data = data;
      this.n = data.count;
      this.state = new Uint8Array(this.n);
      this._prev = new Uint8Array(this.n);
      this.undoStack = []; this.redoStack = [];
      this.undoBytes = 0; this.maxUndoBytes = 512 * 1024 * 1024;
      this.version = 0;
      // Display = A * data + t (A: rotation, times a scale when georeferenced). Display axes: X east, Y up, -Z north.
      this.A = UP_AXES['y-down'].slice(); this.t = [0, 0, 0]; this.dispScale = 1; this.georef = null;
    }

    setUpAxis(name) { this.A = (UP_AXES[name] || UP_AXES['y-down']).slice(); this.t = [0, 0, 0]; this.dispScale = 1; this.georef = null; }

    // T: similarity data -> real (X east, Y north, Z height) {s, R, t}; origin: real coordinates shown at the display origin.
    setGeoref(T, origin) {
      const R = T.R, s = T.s;
      // real -> display: (E, N, H) -> (E, H, -N)
      this.A = [s * R[0], s * R[1], s * R[2], s * R[6], s * R[7], s * R[8], -s * R[3], -s * R[4], -s * R[5]];
      const d = [T.t[0] - origin[0], T.t[1] - origin[1], T.t[2] - origin[2]];
      this.t = [d[0], d[2], -d[1]];
      this.dispScale = s; this.georef = { T, origin };
    }

    // Display position of a data-space point.
    toDisplay(p) {
      const A = this.A, t = this.t;
      return [A[0] * p[0] + A[1] * p[1] + A[2] * p[2] + t[0], A[3] * p[0] + A[4] * p[1] + A[5] * p[2] + t[1], A[6] * p[0] + A[7] * p[1] + A[8] * p[2] + t[2]];
    }

    // Display position of splat i into out[0..2].
    disp(i, out) {
      const p = this.data.positions, A = this.A, t = this.t, x = p[3 * i], y = p[3 * i + 1], z = p[3 * i + 2];
      out[0] = A[0] * x + A[1] * y + A[2] * z + t[0]; out[1] = A[3] * x + A[4] * y + A[5] * z + t[1]; out[2] = A[6] * x + A[7] * y + A[8] * z + t[2];
      return out;
    }

    counts() {
      let sel = 0, hid = 0, del = 0;
      const s = this.state;
      for (let i = 0; i < this.n; i++) { const v = s[i]; if (v & DEL) del++; else if (v & HIDE) hid++; else if (v & SEL) sel++; }
      return { total: this.n, visible: this.n - hid - del, selected: sel, hidden: hid, deleted: del };
    }

    // ---- undoable changes ----
    commit(label, fn, coalesceKey) {
      const top = this.undoStack[this.undoStack.length - 1];
      if (coalesceKey && top && top.key === coalesceKey && this.redoStack.length === 0) {
        this._applyDiff(top, true); this.undoStack.pop(); this.undoBytes -= top.bytes;
      }
      this._prev.set(this.state);
      fn(this.state);
      const s = this.state, p = this._prev;
      let changed = 0;
      for (let i = 0; i < this.n; i++) if (s[i] !== p[i]) changed++;
      if (!changed) return 0;
      const idx = new Uint32Array(changed), before = new Uint8Array(changed), after = new Uint8Array(changed);
      for (let i = 0, k = 0; i < this.n; i++) if (s[i] !== p[i]) { idx[k] = i; before[k] = p[i]; after[k] = s[i]; k++; }
      const op = { label, key: coalesceKey || null, idx, before, after, bytes: changed * 6 };
      this.undoStack.push(op); this.undoBytes += op.bytes;
      this.redoStack = [];
      while (this.undoBytes > this.maxUndoBytes && this.undoStack.length > 1) this.undoBytes -= this.undoStack.shift().bytes;
      this.version++;
      return changed;
    }
    _applyDiff(op, backwards) {
      const v = backwards ? op.before : op.after;
      for (let k = 0; k < op.idx.length; k++) this.state[op.idx[k]] = v[k];
      this.version++;
    }
    undo() { const op = this.undoStack.pop(); if (!op) return null; this._applyDiff(op, true); this.undoBytes -= op.bytes; this.redoStack.push(op); return op.label; }
    redo() { const op = this.redoStack.pop(); if (!op) return null; this._applyDiff(op, false); this.undoStack.push(op); this.undoBytes += op.bytes; return op.label; }
    breakCoalesce() { const top = this.undoStack[this.undoStack.length - 1]; if (top) top.key = null; }

    // ---- selection ----
    // test: Uint8Array mask over all splats (1 = matches) or function(i) -> bool. Only visible splats are touched.
    select(test, mode, label, key) {
      const isFn = typeof test === 'function';
      return this.commit(label || 'Select', (s) => {
        for (let i = 0; i < this.n; i++) {
          const v = s[i]; if (v & (HIDE | DEL)) continue;
          const hit = isFn ? test(i) : test[i] === 1;
          if (mode === 'add') { if (hit) s[i] = v | SEL; }
          else if (mode === 'remove') { if (hit) s[i] = v & ~SEL; }
          else s[i] = hit ? v | SEL : v & ~SEL;
        }
      }, key);
    }
    selectAll() { return this.commit('Select all', (s) => { for (let i = 0; i < this.n; i++) if (!(s[i] & (HIDE | DEL))) s[i] |= SEL; }); }
    selectNone() { return this.commit('Select none', (s) => { for (let i = 0; i < this.n; i++) s[i] &= ~SEL; }); }
    invert() { return this.commit('Invert selection', (s) => { for (let i = 0; i < this.n; i++) if (!(s[i] & (HIDE | DEL))) s[i] ^= SEL; }); }
    deleteSelected() { return this.commit('Delete', (s) => { for (let i = 0; i < this.n; i++) if ((s[i] & SEL) && !(s[i] & (HIDE | DEL))) s[i] = (s[i] | DEL) & ~SEL; }); }
    hideSelected() { return this.commit('Hide', (s) => { for (let i = 0; i < this.n; i++) if ((s[i] & SEL) && !(s[i] & (HIDE | DEL))) s[i] = (s[i] | HIDE) & ~SEL; }); }
    unhideAll() { return this.commit('Show hidden', (s) => { for (let i = 0; i < this.n; i++) s[i] &= ~HIDE; }); }
    restoreDeleted() { return this.commit('Restore deleted', (s) => { for (let i = 0; i < this.n; i++) s[i] &= ~DEL; }); }
    // Delete everything visible that does not match (crop).
    deleteWhereNot(mask, label) {
      return this.commit(label || 'Crop', (s) => { for (let i = 0; i < this.n; i++) if (!(s[i] & (HIDE | DEL)) && mask[i] !== 1) s[i] = (s[i] | DEL) & ~SEL; });
    }

    // Indices kept when saving: not deleted (and not hidden unless includeHidden).
    keptIndices(includeHidden) {
      const s = this.state; let m = 0;
      const skip = includeHidden ? DEL : DEL | HIDE;
      for (let i = 0; i < this.n; i++) if (!(s[i] & skip)) m++;
      const out = new Uint32Array(m);
      for (let i = 0, k = 0; i < this.n; i++) if (!(s[i] & skip)) out[k++] = i;
      return out;
    }
    selectedIndices() {
      const s = this.state; let m = 0;
      for (let i = 0; i < this.n; i++) if ((s[i] & SEL) && !(s[i] & (DEL | HIDE))) m++;
      const out = new Uint32Array(m);
      for (let i = 0, k = 0; i < this.n; i++) if ((s[i] & SEL) && !(s[i] & (DEL | HIDE))) out[k++] = i;
      return out;
    }

    // ---- measurements ----
    maxScale(i) { const s = this.data.scales; return Math.exp(Math.max(s[3 * i], s[3 * i + 1], s[3 * i + 2])) * this.dispScale; }
    // Percentiles of a per-splat value over visible splats (sampled).
    percentiles(valueFn, ps) {
      const s = this.state; const idx = [];
      const step = Math.max(1, Math.floor(this.n / 200000));
      for (let i = 0; i < this.n; i += step) if (!(s[i] & (HIDE | DEL))) idx.push(valueFn(i));
      if (!idx.length) return ps.map(() => 0);
      const a = Float64Array.from(idx).sort();
      return ps.map((p) => a[Math.min(a.length - 1, Math.max(0, Math.floor(p / 100 * (a.length - 1))))]);
    }
    // Bounds in display space of visible (or selected) splats; robust trims the outer percent.
    bounds(which, robust) {
      const s = this.state; const t = [0, 0, 0];
      const want = (i) => !(s[i] & (HIDE | DEL)) && (which !== 'selected' || (s[i] & SEL));
      if (robust) {
        const step = Math.max(1, Math.floor(this.n / 300000));
        const xs = [], ys = [], zs = [];
        for (let i = 0; i < this.n; i += step) if (want(i)) { this.disp(i, t); xs.push(t[0]); ys.push(t[1]); zs.push(t[2]); }
        if (!xs.length) return null;
        const q = (arr, p) => { const a = Float64Array.from(arr).sort(); return a[Math.floor(p * (a.length - 1))]; };
        return { min: [q(xs, robust), q(ys, robust), q(zs, robust)], max: [q(xs, 1 - robust), q(ys, 1 - robust), q(zs, 1 - robust)] };
      }
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]; let any = false;
      for (let i = 0; i < this.n; i++) if (want(i)) {
        any = true; this.disp(i, t);
        for (let k = 0; k < 3; k++) { if (t[k] < min[k]) min[k] = t[k]; if (t[k] > max[k]) max[k] = t[k]; }
      }
      return any ? { min, max } : null;
    }
    defaultCellSize() {
      const b = this.bounds('visible', 0.01); if (!b) return 0.1;
      const d = Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
      return Math.max(d / 120, 1e-6);
    }

    // ---- filters: each returns a Uint8Array mask over all splats ----
    maskOpacityBelow(t) {
      const m = new Uint8Array(this.n); const o = this.data.opacity;
      for (let i = 0; i < this.n; i++) if (sigmoid(o[i]) < t) m[i] = 1;
      return m;
    }
    maskSizeAbove(t) {
      const m = new Uint8Array(this.n);
      for (let i = 0; i < this.n; i++) if (this.maxScale(i) > t) m[i] = 1;
      return m;
    }
    maskBox(centre, half) {
      const m = new Uint8Array(this.n); const t = [0, 0, 0];
      for (let i = 0; i < this.n; i++) {
        this.disp(i, t);
        if (Math.abs(t[0] - centre[0]) <= half[0] && Math.abs(t[1] - centre[1]) <= half[1] && Math.abs(t[2] - centre[2]) <= half[2]) m[i] = 1;
      }
      return m;
    }
    maskSphere(centre, r) {
      const m = new Uint8Array(this.n); const t = [0, 0, 0]; const r2 = r * r;
      for (let i = 0; i < this.n; i++) { this.disp(i, t); const dx = t[0] - centre[0], dy = t[1] - centre[1], dz = t[2] - centre[2]; if (dx * dx + dy * dy + dz * dz <= r2) m[i] = 1; }
      return m;
    }
    // Splats outside the radius that holds keepPercent of the visible splats around their median centre.
    maskFarFromCentre(keepPercent) {
      const c = this.medianCentre(); const t = [0, 0, 0];
      const d = (i) => { this.disp(i, t); return Math.hypot(t[0] - c[0], t[1] - c[1], t[2] - c[2]); };
      const [r] = this.percentiles(d, [keepPercent]);
      const m = new Uint8Array(this.n);
      for (let i = 0; i < this.n; i++) if (d(i) > r) m[i] = 1;
      return m;
    }
    medianCentre() {
      const step = Math.max(1, Math.floor(this.n / 200000)); const xs = [], ys = [], zs = []; const t = [0, 0, 0];
      for (let i = 0; i < this.n; i += step) if (!(this.state[i] & (HIDE | DEL))) { this.disp(i, t); xs.push(t[0]); ys.push(t[1]); zs.push(t[2]); }
      const med = (a) => { if (!a.length) return 0; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; };
      return [med(xs), med(ys), med(zs)];
    }

    // Voxel cells of visible splats: returns { list (visible ids), cellOf (per list entry -> unique cell), keys (sorted unique), counts }
    _cells(cell) {
      const s = this.state;
      let m = 0; for (let i = 0; i < this.n; i++) if (!(s[i] & (HIDE | DEL))) m++;
      const list = new Uint32Array(m);
      for (let i = 0, k = 0; i < this.n; i++) if (!(s[i] & (HIDE | DEL))) list[k++] = i;
      // work in display units, so cell sizes match what the panel shows
      const p = new Float32Array(3 * m); const tt = [0, 0, 0];
      for (let k = 0; k < m; k++) { this.disp(list[k], tt); p[3 * k] = tt[0]; p[3 * k + 1] = tt[1]; p[3 * k + 2] = tt[2]; }
      const min = [Infinity, Infinity, Infinity];
      for (let k = 0; k < m; k++) for (let a = 0; a < 3; a++) { const v = p[3 * k + a]; if (v < min[a]) min[a] = v; }
      const K = 131072;
      const keyOf = new Float64Array(m);
      for (let k = 0; k < m; k++) {
        const i = k;
        const ix = Math.min(K - 1, Math.floor((p[3 * i] - min[0]) / cell)), iy = Math.min(K - 1, Math.floor((p[3 * i + 1] - min[1]) / cell)), iz = Math.min(K - 1, Math.floor((p[3 * i + 2] - min[2]) / cell));
        keyOf[k] = ix + K * (iy + K * iz);
      }
      const sorted = Float64Array.from(keyOf).sort();
      let u = 0; for (let k = 0; k < m; k++) if (k === 0 || sorted[k] !== sorted[k - 1]) sorted[u++] = sorted[k];
      const keys = sorted.subarray(0, u);
      const find = (key) => { let lo = 0, hi = u - 1; while (lo <= hi) { const mid = (lo + hi) >> 1; const v = keys[mid]; if (v === key) return mid; if (v < key) lo = mid + 1; else hi = mid - 1; } return -1; };
      const cellOf = new Uint32Array(m), counts = new Uint32Array(u);
      for (let k = 0; k < m; k++) { const c = find(keyOf[k]); cellOf[k] = c; counts[c]++; }
      return { list, cellOf, keys, counts, find, K };
    }
    _neighbourKeys(key, K) {
      const ix = key % K, iy = Math.floor(key / K) % K, iz = Math.floor(key / (K * K));
      const out = [];
      for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy && !dz) continue;
        const x = ix + dx, y = iy + dy, z = iz + dz;
        if (x < 0 || y < 0 || z < 0 || x >= K || y >= K || z >= K) continue;
        out.push(x + K * (y + K * z));
      }
      return out;
    }
    // Isolated splats: fewer than minNeighbours other splats in the surrounding 3x3x3 cells.
    maskSparse(cell, minNeighbours) {
      const c = this._cells(cell); const u = c.keys.length;
      const neigh = new Uint32Array(u);
      for (let j = 0; j < u; j++) {
        let sum = c.counts[j];
        for (const nk of this._neighbourKeys(c.keys[j], c.K)) { const f = c.find(nk); if (f >= 0) sum += c.counts[f]; }
        neigh[j] = sum;
      }
      const m = new Uint8Array(this.n);
      for (let k = 0; k < c.list.length; k++) if (neigh[c.cellOf[k]] - 1 < minNeighbours) m[c.list[k]] = 1;
      return m;
    }
    // Detached clusters: groups of touching cells holding less than fraction of the largest group.
    maskSmallClusters(cell, fraction) {
      const c = this._cells(cell); const u = c.keys.length;
      const parent = new Int32Array(u); for (let j = 0; j < u; j++) parent[j] = j;
      const findRoot = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
      for (let j = 0; j < u; j++) for (const nk of this._neighbourKeys(c.keys[j], c.K)) {
        const f = c.find(nk); if (f < 0) continue;
        const a = findRoot(j), b = findRoot(f); if (a !== b) parent[a] = b;
      }
      const size = new Float64Array(u);
      for (let j = 0; j < u; j++) size[findRoot(j)] += c.counts[j];
      let biggest = 0; for (let j = 0; j < u; j++) if (size[j] > biggest) biggest = size[j];
      const m = new Uint8Array(this.n);
      const limit = biggest * fraction;
      for (let k = 0; k < c.list.length; k++) if (size[findRoot(c.cellOf[k])] < limit) m[c.list[k]] = 1;
      return m;
    }
  }

  const api = { SplatScene, SEL, HIDE, DEL, UP_AXES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SSScene = api;
})(typeof self !== 'undefined' ? self : this);
