// SplatSweep - file formats.
// Readers: Gaussian splat .ply (standard 3DGS layout and plain point clouds), compressed .ply
// (chunk-quantised layout used by several web viewers), .splat (32 bytes per splat).
// Writers: splat .ply (keeps every original property), .splat, point clouds (.ply, .las, .xyz),
// meshes (.obj, .ply, .glb) and GeoTIFF.
// Works in the browser (window.SSFormats) and in Node (module.exports) for tests.
(function (root) {
  'use strict';

  const SH_C0 = 0.28209479177387814;
  const TYPE_SIZE = { char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2, int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
  const TYPE_NORM = { char: 'int8', int8: 'int8', uchar: 'uint8', uint8: 'uint8', short: 'int16', int16: 'int16', ushort: 'uint16', uint16: 'uint16', int: 'int32', int32: 'int32', uint: 'uint32', uint32: 'uint32', float: 'float32', float32: 'float32', double: 'float64', float64: 'float64' };

  const sigmoid = (x) => 1 / (1 + Math.exp(-x));
  const logit = (p) => { p = Math.min(Math.max(p, 1e-6), 1 - 1e-6); return Math.log(p / (1 - p)); };

  function getter(dv, type, le) {
    switch (TYPE_NORM[type]) {
      case 'int8': return (o) => dv.getInt8(o);
      case 'uint8': return (o) => dv.getUint8(o);
      case 'int16': return (o) => dv.getInt16(o, le);
      case 'uint16': return (o) => dv.getUint16(o, le);
      case 'int32': return (o) => dv.getInt32(o, le);
      case 'uint32': return (o) => dv.getUint32(o, le);
      case 'float32': return (o) => dv.getFloat32(o, le);
      case 'float64': return (o) => dv.getFloat64(o, le);
    }
    throw new Error('Unknown PLY type ' + type);
  }

  // ---------- PLY header ----------
  function parsePlyHeader(bytes) {
    const max = Math.min(bytes.length, 1 << 20);
    let end = -1;
    const pat = 'end_header';
    for (let i = 0; i < max - pat.length; i++) {
      if (bytes[i] === 101 && bytes[i + 1] === 110 && bytes[i + 2] === 100 && bytes[i + 3] === 95) {
        let ok = true;
        for (let k = 0; k < pat.length; k++) if (bytes[i + k] !== pat.charCodeAt(k)) { ok = false; break; }
        if (ok) { end = i + pat.length; break; }
      }
    }
    if (end < 0) throw new Error('Not a PLY file (no end_header).');
    while (end < bytes.length && bytes[end] !== 10) end++;
    end++; // past '\n'
    let text = '';
    for (let i = 0; i < end; i++) text += String.fromCharCode(bytes[i]);
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines[0] !== 'ply') throw new Error('Not a PLY file.');
    const header = { format: null, elements: [], comments: [], headerLength: end };
    let cur = null;
    for (const line of lines.slice(1)) {
      const t = line.split(/\s+/);
      if (t[0] === 'format') header.format = t[1];
      else if (t[0] === 'comment' || t[0] === 'obj_info') header.comments.push(line.slice(t[0].length + 1));
      else if (t[0] === 'element') { cur = { name: t[1], count: parseInt(t[2], 10), props: [] }; header.elements.push(cur); }
      else if (t[0] === 'property' && cur) {
        if (t[1] === 'list') cur.props.push({ name: t[4], isList: true, countType: t[2], type: t[3] });
        else {
          if (!TYPE_SIZE[t[1]]) throw new Error('Unknown PLY property type ' + t[1]);
          cur.props.push({ name: t[2], type: t[1], isList: false });
        }
      }
    }
    if (!['binary_little_endian', 'binary_big_endian', 'ascii'].includes(header.format)) throw new Error('Unsupported PLY format ' + header.format);
    for (const el of header.elements) {
      let off = 0, hasList = false;
      for (const p of el.props) { if (p.isList) hasList = true; else { p.offset = off; off += TYPE_SIZE[p.type]; } }
      el.stride = hasList ? -1 : off;
    }
    return header;
  }

  // Walks binary elements and returns the byte range of each (lists are scanned).
  function binaryElementRanges(bytes, header) {
    const le = header.format === 'binary_little_endian';
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = header.headerLength;
    const ranges = {};
    for (const el of header.elements) {
      const start = pos;
      if (el.stride >= 0) pos += el.stride * el.count;
      else {
        for (let i = 0; i < el.count; i++) {
          for (const p of el.props) {
            if (p.isList) {
              const n = getter(dv, p.countType, le)(pos); pos += TYPE_SIZE[p.countType];
              pos += n * TYPE_SIZE[p.type];
            } else pos += TYPE_SIZE[p.type];
          }
        }
      }
      ranges[el.name] = { start, end: pos };
    }
    if (pos > bytes.length) throw new Error('The PLY file is shorter than its header says (truncated download?).');
    return ranges;
  }

  // Converts an ASCII or big-endian element to a little-endian binary block with the same property types.
  function elementToLittleEndian(bytes, header, el, range) {
    const out = new Uint8Array(el.stride * el.count);
    const odv = new DataView(out.buffer);
    const setters = el.props.map((p) => {
      switch (TYPE_NORM[p.type]) {
        case 'int8': return (o, v) => odv.setInt8(o, v);
        case 'uint8': return (o, v) => odv.setUint8(o, v);
        case 'int16': return (o, v) => odv.setInt16(o, v, true);
        case 'uint16': return (o, v) => odv.setUint16(o, v, true);
        case 'int32': return (o, v) => odv.setInt32(o, v, true);
        case 'uint32': return (o, v) => odv.setUint32(o, v, true);
        case 'float32': return (o, v) => odv.setFloat32(o, v, true);
        case 'float64': return (o, v) => odv.setFloat64(o, v, true);
      }
    });
    if (header.format === 'binary_big_endian') {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const gets = el.props.map((p) => getter(dv, p.type, false));
      for (let i = 0; i < el.count; i++) {
        const b = range.start + i * el.stride, ob = i * el.stride;
        for (let k = 0; k < el.props.length; k++) setters[k](ob + el.props[k].offset, gets[k](b + el.props[k].offset));
      }
    }
    return { out, setters };
  }

  function parseAsciiPly(bytes, header) {
    let text = '';
    const CH = 1 << 16;
    for (let i = header.headerLength; i < bytes.length; i += CH) text += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + CH)));
    const tokens = text.split(/\s+/).filter(Boolean);
    let t = 0;
    const blocks = {};
    for (const el of header.elements) {
      if (el.stride < 0) { // skip list elements
        for (let i = 0; i < el.count; i++) for (const p of el.props) { if (p.isList) { const n = +tokens[t++]; t += n; } else t++; }
        continue;
      }
      const out = new Uint8Array(el.stride * el.count);
      const odv = new DataView(out.buffer);
      for (let i = 0; i < el.count; i++) {
        for (const p of el.props) {
          const v = Number(tokens[t++]); const o = i * el.stride + p.offset;
          switch (TYPE_NORM[p.type]) {
            case 'int8': odv.setInt8(o, v); break; case 'uint8': odv.setUint8(o, v); break;
            case 'int16': odv.setInt16(o, v, true); break; case 'uint16': odv.setUint16(o, v, true); break;
            case 'int32': odv.setInt32(o, v, true); break; case 'uint32': odv.setUint32(o, v, true); break;
            case 'float32': odv.setFloat32(o, v, true); break; case 'float64': odv.setFloat64(o, v, true); break;
          }
        }
      }
      blocks[el.name] = out;
    }
    return blocks;
  }

  // Returns little-endian binary blocks for every non-list element.
  function plyBlocks(bytes, header) {
    if (header.format === 'ascii') return parseAsciiPly(bytes, header);
    const ranges = binaryElementRanges(bytes, header);
    const blocks = {};
    for (const el of header.elements) {
      if (el.stride < 0) continue;
      const r = ranges[el.name];
      if (header.format === 'binary_little_endian') blocks[el.name] = bytes.subarray(r.start, r.end);
      else blocks[el.name] = elementToLittleEndian(bytes, header, el, r).out;
    }
    return blocks;
  }

  // Column reader for a little-endian block.
  function columnReader(block, el) {
    const dv = new DataView(block.buffer, block.byteOffset, block.byteLength);
    const map = {};
    for (const p of el.props) if (!p.isList) map[p.name] = p;
    return {
      has: (n) => !!map[n],
      read(name, out, scale, bias) {
        const p = map[name]; const g = getter(dv, p.type, true); const st = el.stride; const off = p.offset;
        const n = el.count; scale = scale || 1; bias = bias || 0;
        if (TYPE_NORM[p.type] === 'float32' && st % 4 === 0 && off % 4 === 0 && block.byteOffset % 4 === 0) {
          const f = new Float32Array(block.buffer, block.byteOffset, (st / 4) * n);
          const s4 = st / 4, o4 = off / 4;
          for (let i = 0; i < n; i++) out[i] = f[i * s4 + o4] * scale + bias;
        } else for (let i = 0; i < n; i++) out[i] = g(i * st + off) * scale + bias;
        return out;
      },
      readStrided(name, out, stride, offset, scale, bias) {
        const p = map[name]; const g = getter(dv, p.type, true); const st = el.stride; const off = p.offset;
        scale = scale || 1; bias = bias || 0;
        if (TYPE_NORM[p.type] === 'float32' && st % 4 === 0 && off % 4 === 0 && block.byteOffset % 4 === 0) {
          const f = new Float32Array(block.buffer, block.byteOffset, (st / 4) * el.count);
          const s4 = st / 4, o4 = off / 4;
          for (let i = 0; i < el.count; i++) out[i * stride + offset] = f[i * s4 + o4] * scale + bias;
        } else for (let i = 0; i < el.count; i++) out[i * stride + offset] = g(i * st + off) * scale + bias;
      }
    };
  }

  // ---------- Common in-memory layout ----------
  // positions Float32Array(3n), scales Float32Array(3n) (natural log), rotations Float32Array(4n) (w,x,y,z, normalised),
  // fdc Float32Array(3n) (SH band 0), opacity Float32Array(n) (logit), shRest Float32Array(n*shK) or null,
  // source: original vertex rows for lossless saving (PLY only).
  function emptySplats(n) {
    return {
      count: n,
      positions: new Float32Array(3 * n), scales: new Float32Array(3 * n), rotations: new Float32Array(4 * n),
      fdc: new Float32Array(3 * n), opacity: new Float32Array(n), shRest: null, shK: 0, source: null, kind: 'gaussian', comments: []
    };
  }

  function normaliseRotations(r, n) {
    for (let i = 0; i < n; i++) {
      const o = 4 * i; const l = Math.hypot(r[o], r[o + 1], r[o + 2], r[o + 3]);
      if (l > 0 && isFinite(l)) { r[o] /= l; r[o + 1] /= l; r[o + 2] /= l; r[o + 3] /= l; } else { r[o] = 1; r[o + 1] = r[o + 2] = r[o + 3] = 0; }
    }
  }

  function readPly(bytes) {
    const header = parsePlyHeader(bytes);
    const names = header.elements.map((e) => e.name);
    const blocks = plyBlocks(bytes, header);
    if (names.includes('chunk') && header.elements.find((e) => e.name === 'vertex').props.some((p) => p.name === 'packed_position')) {
      return readCompressedPly(header, blocks);
    }
    const el = header.elements.find((e) => e.name === 'vertex');
    if (!el) throw new Error('This PLY file has no vertex element.');
    if (el.stride < 0) throw new Error('This PLY file has list properties on its vertices, which are not supported.');
    const block = blocks.vertex;
    const n = el.count;
    const col = columnReader(block, el);
    for (const k of ['x', 'y', 'z']) if (!col.has(k)) throw new Error('The vertices have no ' + k + ' coordinate.');
    const s = emptySplats(n);
    s.comments = header.comments;
    col.readStrided('x', s.positions, 3, 0); col.readStrided('y', s.positions, 3, 1); col.readStrided('z', s.positions, 3, 2);
    const isGauss = col.has('scale_0') && col.has('rot_0') && col.has('opacity');
    if (isGauss) {
      for (let k = 0; k < 3; k++) col.readStrided('scale_' + k, s.scales, 3, k);
      for (let k = 0; k < 4; k++) col.readStrided('rot_' + k, s.rotations, 4, k);
      col.read('opacity', s.opacity);
      if (col.has('f_dc_0')) for (let k = 0; k < 3; k++) col.readStrided('f_dc_' + k, s.fdc, 3, k);
      else if (col.has('red')) readRgbAsDc(col, el, s);
      else s.fdc.fill(0);
      normaliseRotations(s.rotations, n);
    } else {
      // Plain point cloud: every point becomes a small round splat.
      s.kind = 'points';
      if (col.has('red')) readRgbAsDc(col, el, s); else s.fdc.fill(0);
      const sz = Math.log(estimateSpacing(s.positions, n) * 0.6);
      s.scales.fill(sz);
      for (let i = 0; i < n; i++) s.rotations[4 * i] = 1;
      s.opacity.fill(logit(0.98));
      if (col.has('alpha')) {
        const a = new Float32Array(n); col.read('alpha', a);
        const div = TYPE_NORM[el.props.find((p) => p.name === 'alpha').type] === 'uint8' ? 255 : 1;
        for (let i = 0; i < n; i++) s.opacity[i] = logit(a[i] / div);
      }
    }
    // Copy the original vertex rows (aligned) so saving keeps every property bit for bit.
    const raw = new Uint8Array(block.byteLength); raw.set(block);
    s.source = { kind: 'ply', bytes: raw, stride: el.stride, props: el.props.map((p) => ({ name: p.name, type: p.type, offset: p.offset })) };
    return s;
  }

  function readRgbAsDc(col, el, s) {
    const n = s.count; const tmp = new Float32Array(n);
    ['red', 'green', 'blue'].forEach((c, k) => {
      if (!col.has(c)) return;
      const t = TYPE_NORM[el.props.find((p) => p.name === c).type];
      const div = t === 'uint8' ? 255 : t === 'uint16' ? 65535 : 1;
      col.read(c, tmp);
      for (let i = 0; i < n; i++) s.fdc[3 * i + k] = (tmp[i] / div - 0.5) / SH_C0;
    });
  }

  // Rough mean spacing between neighbouring points, from the bounding box and the count.
  function estimateSpacing(p, n) {
    if (n < 2) return 0.01;
    const b = boundsOf(p, n);
    const d = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]].sort((a, c) => c - a);
    // Points usually lie on surfaces: use the two largest extents.
    const area = Math.max(d[0] * d[1], d[0] * d[0] * 1e-4, 1e-12);
    return Math.sqrt(area / n);
  }

  function boundsOf(p, n) {
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { const v = p[3 * i + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
    return { min, max };
  }

  // ---------- Compressed PLY (chunks of 256 splats, quantised) ----------
  function readCompressedPly(header, blocks) {
    const chunkEl = header.elements.find((e) => e.name === 'chunk');
    const vertEl = header.elements.find((e) => e.name === 'vertex');
    const shEl = header.elements.find((e) => e.name === 'sh');
    const n = vertEl.count;
    const s = emptySplats(n);
    s.comments = header.comments;
    const ccol = columnReader(blocks.chunk, chunkEl);
    const cn = chunkEl.count;
    const cprops = chunkEl.props.map((p) => p.name);
    const C = {};
    for (const name of cprops) { C[name] = new Float32Array(cn); ccol.read(name, C[name]); }
    const vcol = columnReader(blocks.vertex, vertEl);
    const pp = new Float64Array(n), pr = new Float64Array(n), ps = new Float64Array(n), pc = new Float64Array(n);
    vcol.read('packed_position', pp); vcol.read('packed_rotation', pr); vcol.read('packed_scale', ps); vcol.read('packed_color', pc);
    const un = (v, bits) => v / ((1 << bits) - 1);
    const hasColRange = C.min_r !== undefined;
    const norm = 1 / (Math.SQRT2 * 0.5);
    for (let i = 0; i < n; i++) {
      const c = Math.floor(i / 256);
      const P = pp[i] >>> 0, R = pr[i] >>> 0, S = ps[i] >>> 0, K = pc[i] >>> 0;
      const px = un(P >>> 21, 11), py = un((P >>> 11) & 0x3ff, 10), pz = un(P & 0x7ff, 11);
      s.positions[3 * i] = C.min_x[c] + px * (C.max_x[c] - C.min_x[c]);
      s.positions[3 * i + 1] = C.min_y[c] + py * (C.max_y[c] - C.min_y[c]);
      s.positions[3 * i + 2] = C.min_z[c] + pz * (C.max_z[c] - C.min_z[c]);
      const sx = un(S >>> 21, 11), sy = un((S >>> 11) & 0x3ff, 10), sz = un(S & 0x7ff, 11);
      s.scales[3 * i] = C.min_scale_x[c] + sx * (C.max_scale_x[c] - C.min_scale_x[c]);
      s.scales[3 * i + 1] = C.min_scale_y[c] + sy * (C.max_scale_y[c] - C.min_scale_y[c]);
      s.scales[3 * i + 2] = C.min_scale_z[c] + sz * (C.max_scale_z[c] - C.min_scale_z[c]);
      // Rotation: "smallest three" with the index of the largest component in the top 2 bits.
      const a = (un((R >>> 20) & 0x3ff, 10) - 0.5) * norm;
      const b = (un((R >>> 10) & 0x3ff, 10) - 0.5) * norm;
      const d = (un(R & 0x3ff, 10) - 0.5) * norm;
      const m = Math.sqrt(Math.max(0, 1 - (a * a + b * b + d * d)));
      // The index of the largest component refers to rot_0..rot_3 directly.
      const q = s.rotations, o4 = 4 * i;
      switch (R >>> 30) {
        case 0: q[o4] = m; q[o4 + 1] = a; q[o4 + 2] = b; q[o4 + 3] = d; break;
        case 1: q[o4] = a; q[o4 + 1] = m; q[o4 + 2] = b; q[o4 + 3] = d; break;
        case 2: q[o4] = a; q[o4 + 1] = b; q[o4 + 2] = m; q[o4 + 3] = d; break;
        default: q[o4] = a; q[o4 + 1] = b; q[o4 + 2] = d; q[o4 + 3] = m; break;
      }
      let cr = un((K >>> 24) & 0xff, 8), cg = un((K >>> 16) & 0xff, 8), cb = un((K >>> 8) & 0xff, 8);
      const ca = un(K & 0xff, 8);
      if (hasColRange) {
        cr = C.min_r[c] + cr * (C.max_r[c] - C.min_r[c]);
        cg = C.min_g[c] + cg * (C.max_g[c] - C.min_g[c]);
        cb = C.min_b[c] + cb * (C.max_b[c] - C.min_b[c]);
      }
      s.fdc[3 * i] = (cr - 0.5) / SH_C0; s.fdc[3 * i + 1] = (cg - 0.5) / SH_C0; s.fdc[3 * i + 2] = (cb - 0.5) / SH_C0;
      s.opacity[i] = logit(ca);
    }
    normaliseRotations(s.rotations, n);
    if (shEl && blocks.sh) {
      const k = shEl.props.length;
      const shcol = columnReader(blocks.sh, shEl);
      s.shRest = new Float32Array(n * k); s.shK = k;
      const tmp = new Float32Array(n);
      for (let j = 0; j < k; j++) {
        shcol.read(shEl.props[j].name, tmp);
        for (let i = 0; i < n; i++) {
          const v = tmp[i];
          const t = v === 0 ? 0 : v === 255 ? 1 : (v + 0.5) / 256;
          s.shRest[i * k + j] = (t - 0.5) * 8;
        }
      }
    }
    s.compressedInput = true;
    return s;
  }

  // ---------- .splat (32 bytes: pos f32x3, scale f32x3 linear, rgba u8x4, rot u8x4 as w,x,y,z) ----------
  function readSplat(bytes) {
    if (bytes.length % 32 !== 0) throw new Error('A .splat file must be a multiple of 32 bytes.');
    const n = bytes.length / 32;
    const s = emptySplats(n);
    const buf = new Uint8Array(bytes.length); buf.set(bytes);
    const f = new Float32Array(buf.buffer);
    for (let i = 0; i < n; i++) {
      const fo = i * 8, bo = i * 32;
      s.positions[3 * i] = f[fo]; s.positions[3 * i + 1] = f[fo + 1]; s.positions[3 * i + 2] = f[fo + 2];
      for (let k = 0; k < 3; k++) s.scales[3 * i + k] = Math.log(Math.max(f[fo + 3 + k], 1e-9));
      for (let k = 0; k < 3; k++) s.fdc[3 * i + k] = (buf[bo + 24 + k] / 255 - 0.5) / SH_C0;
      s.opacity[i] = logit(buf[bo + 27] / 255);
      for (let k = 0; k < 4; k++) s.rotations[4 * i + k] = (buf[bo + 28 + k] - 128) / 128;
    }
    normaliseRotations(s.rotations, n);
    return s;
  }

  function readAny(bytes, fileName) {
    const lower = (fileName || '').toLowerCase();
    if (lower.endsWith('.splat')) return readSplat(bytes);
    if (bytes[0] === 0x70 && bytes[1] === 0x6c && bytes[2] === 0x79) return readPly(bytes);
    if (lower.endsWith('.ply')) return readPly(bytes);
    throw new Error('Unsupported file. Open a .ply or .splat file.');
  }

  // ---------- Writers (return arrays of Uint8Array chunks) ----------
  const CHUNK = 1 << 24;

  function encodeText(str) {
    const out = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  }

  // Georeferencing transform for saving: new position = s * R * p + t, new rotation = q * rotation, sizes * s.
  function xfSplat(xf, s, id, out) {
    const P = s.positions, R = xf.R;
    const x = P[3 * id], y = P[3 * id + 1], z = P[3 * id + 2];
    out.p[0] = xf.s * (R[0] * x + R[1] * y + R[2] * z) + xf.t[0];
    out.p[1] = xf.s * (R[3] * x + R[4] * y + R[5] * z) + xf.t[1];
    out.p[2] = xf.s * (R[6] * x + R[7] * y + R[8] * z) + xf.t[2];
    const a = xf.q, Q = s.rotations, b0 = Q[4 * id], b1 = Q[4 * id + 1], b2 = Q[4 * id + 2], b3 = Q[4 * id + 3];
    out.q[0] = a[0] * b0 - a[1] * b1 - a[2] * b2 - a[3] * b3; out.q[1] = a[0] * b1 + a[1] * b0 + a[2] * b3 - a[3] * b2;
    out.q[2] = a[0] * b2 - a[1] * b3 + a[2] * b0 + a[3] * b1; out.q[3] = a[0] * b3 + a[1] * b2 - a[2] * b1 + a[3] * b0;
    const ls = Math.log(xf.s);
    out.s[0] = s.scales[3 * id] + ls; out.s[1] = s.scales[3 * id + 1] + ls; out.s[2] = s.scales[3 * id + 2] + ls;
    return out;
  }

  // keep: Uint32Array of indices to write, in order. xf (optional): georeferencing transform, see xfSplat.
  function writeSplatPly(s, keep, xf) {
    const n = keep.length;
    const chunks = [];
    const tmp = { p: [0, 0, 0], q: [0, 0, 0, 0], s: [0, 0, 0] };
    if (s.source && s.source.kind === 'ply') {
      const src = s.source;
      let h = 'ply\nformat binary_little_endian 1.0\ncomment Cleaned with SplatSweep\n';
      if (xf && xf.comment) h += 'comment ' + xf.comment + '\n';
      for (const c of s.comments || []) if (!/SplatSweep/.test(c)) h += 'comment ' + c + '\n';
      h += 'element vertex ' + n + '\n';
      for (const p of src.props) h += 'property ' + p.type + ' ' + p.name + '\n';
      h += 'end_header\n';
      chunks.push(encodeText(h));
      const per = Math.max(1, Math.floor(CHUNK / src.stride));
      // property setters for the values a georeferencing transform changes
      const setters = [];
      if (xf) {
        const want = { x: ['p', 0], y: ['p', 1], z: ['p', 2], rot_0: ['q', 0], rot_1: ['q', 1], rot_2: ['q', 2], rot_3: ['q', 3], scale_0: ['s', 0], scale_1: ['s', 1], scale_2: ['s', 2] };
        for (const p of src.props) if (want[p.name]) {
          const t = TYPE_NORM[p.type];
          if (t !== 'float32' && t !== 'float64') throw new Error('Cannot georeference a file whose ' + p.name + ' is stored as ' + p.type + '.');
          setters.push({ off: p.offset, f64: t === 'float64', key: want[p.name] });
        }
        if (s.kind === 'points') { // plain point clouds only move
          for (let k = setters.length - 1; k >= 0; k--) if (setters[k].key[0] !== 'p') setters.splice(k, 1);
        }
      }
      for (let i = 0; i < n; i += per) {
        const m = Math.min(per, n - i);
        const out = new Uint8Array(m * src.stride);
        const dv = xf ? new DataView(out.buffer) : null;
        for (let j = 0; j < m; j++) {
          const r = keep[i + j] * src.stride;
          out.set(src.bytes.subarray(r, r + src.stride), j * src.stride);
          if (xf) {
            xfSplat(xf, s, keep[i + j], tmp);
            for (const st of setters) { const v = tmp[st.key[0]][st.key[1]]; const o = j * src.stride + st.off; if (st.f64) dv.setFloat64(o, v, true); else dv.setFloat32(o, v, true); }
          }
        }
        chunks.push(out);
      }
      return chunks;
    }
    // Synthesised standard 3DGS layout.
    const names = ['x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2'];
    for (let k = 0; k < s.shK; k++) names.push('f_rest_' + k);
    names.push('opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3');
    let h = 'ply\nformat binary_little_endian 1.0\ncomment Written by SplatSweep\n' + (xf && xf.comment ? 'comment ' + xf.comment + '\n' : '') + 'element vertex ' + n + '\n';
    for (const nm of names) h += 'property float ' + nm + '\n';
    h += 'end_header\n';
    chunks.push(encodeText(h));
    const nf = names.length;
    const per = Math.max(1, Math.floor(CHUNK / (nf * 4)));
    for (let i = 0; i < n; i += per) {
      const m = Math.min(per, n - i);
      const f = new Float32Array(m * nf);
      for (let j = 0; j < m; j++) {
        const id = keep[i + j]; let o = j * nf;
        if (xf) {
          xfSplat(xf, s, id, tmp);
          f[o++] = tmp.p[0]; f[o++] = tmp.p[1]; f[o++] = tmp.p[2]; f[o++] = 0; f[o++] = 0; f[o++] = 0;
          f[o++] = s.fdc[3 * id]; f[o++] = s.fdc[3 * id + 1]; f[o++] = s.fdc[3 * id + 2];
          for (let k = 0; k < s.shK; k++) f[o++] = s.shRest[id * s.shK + k];
          f[o++] = s.opacity[id]; f[o++] = tmp.s[0]; f[o++] = tmp.s[1]; f[o++] = tmp.s[2];
          f[o++] = tmp.q[0]; f[o++] = tmp.q[1]; f[o++] = tmp.q[2]; f[o++] = tmp.q[3];
          continue;
        }
        f[o++] = s.positions[3 * id]; f[o++] = s.positions[3 * id + 1]; f[o++] = s.positions[3 * id + 2];
        f[o++] = 0; f[o++] = 0; f[o++] = 0;
        f[o++] = s.fdc[3 * id]; f[o++] = s.fdc[3 * id + 1]; f[o++] = s.fdc[3 * id + 2];
        for (let k = 0; k < s.shK; k++) f[o++] = s.shRest[id * s.shK + k];
        f[o++] = s.opacity[id];
        f[o++] = s.scales[3 * id]; f[o++] = s.scales[3 * id + 1]; f[o++] = s.scales[3 * id + 2];
        f[o++] = s.rotations[4 * id]; f[o++] = s.rotations[4 * id + 1]; f[o++] = s.rotations[4 * id + 2]; f[o++] = s.rotations[4 * id + 3];
      }
      chunks.push(new Uint8Array(f.buffer));
    }
    return chunks;
  }

  function writeSplatFile(s, keep, xf) {
    const tmp = { p: [0, 0, 0], q: [0, 0, 0, 0], s: [0, 0, 0] };
    // Larger, more opaque splats first, as most web viewers expect.
    const order = Array.from(keep);
    const imp = (i) => Math.exp(s.scales[3 * i] + s.scales[3 * i + 1] + s.scales[3 * i + 2]) * sigmoid(s.opacity[i]);
    if (order.length < 4e6) order.sort((a, b) => imp(b) - imp(a));
    const chunks = [];
    const per = CHUNK / 32;
    for (let i = 0; i < order.length; i += per) {
      const m = Math.min(per, order.length - i);
      const buf = new ArrayBuffer(m * 32); const f = new Float32Array(buf); const u = new Uint8Array(buf);
      for (let j = 0; j < m; j++) {
        const id = order[i + j];
        let P = [s.positions[3 * id], s.positions[3 * id + 1], s.positions[3 * id + 2]];
        let Sc = [s.scales[3 * id], s.scales[3 * id + 1], s.scales[3 * id + 2]];
        let Q = [s.rotations[4 * id], s.rotations[4 * id + 1], s.rotations[4 * id + 2], s.rotations[4 * id + 3]];
        if (xf) { xfSplat(xf, s, id, tmp); P = tmp.p; Sc = tmp.s; Q = tmp.q; }
        f[j * 8] = P[0]; f[j * 8 + 1] = P[1]; f[j * 8 + 2] = P[2];
        for (let k = 0; k < 3; k++) f[j * 8 + 3 + k] = Math.exp(Sc[k]);
        for (let k = 0; k < 3; k++) u[j * 32 + 24 + k] = clamp255((0.5 + SH_C0 * s.fdc[3 * id + k]) * 255);
        u[j * 32 + 27] = clamp255(sigmoid(s.opacity[id]) * 255);
        for (let k = 0; k < 4; k++) u[j * 32 + 28 + k] = clamp255(Q[k] * 128 + 128);
      }
      chunks.push(u);
    }
    return chunks;
  }

  const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

  // ---------- Point clouds ----------
  // pts: Float64Array(3m) export coordinates; rgb: Uint8Array(3m)
  function writePointsPly(pts, rgb, m) {
    const h = 'ply\nformat binary_little_endian 1.0\ncomment Exported by SplatSweep\nelement vertex ' + m +
      '\nproperty double x\nproperty double y\nproperty double z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n';
    const chunks = [encodeText(h)];
    const per = 1 << 19;
    for (let i = 0; i < m; i += per) {
      const k = Math.min(per, m - i);
      const buf = new ArrayBuffer(k * 27); const dv = new DataView(buf);
      for (let j = 0; j < k; j++) {
        const o = j * 27, id = i + j;
        dv.setFloat64(o, pts[3 * id], true); dv.setFloat64(o + 8, pts[3 * id + 1], true); dv.setFloat64(o + 16, pts[3 * id + 2], true);
        dv.setUint8(o + 24, rgb[3 * id]); dv.setUint8(o + 25, rgb[3 * id + 1]); dv.setUint8(o + 26, rgb[3 * id + 2]);
      }
      chunks.push(new Uint8Array(buf));
    }
    return chunks;
  }

  function writePointsXyz(pts, rgb, m, decimals) {
    const chunks = [];
    const d = decimals == null ? 4 : decimals;
    const per = 200000;
    for (let i = 0; i < m; i += per) {
      const k = Math.min(per, m - i); const lines = new Array(k);
      for (let j = 0; j < k; j++) {
        const id = i + j;
        lines[j] = pts[3 * id].toFixed(d) + ' ' + pts[3 * id + 1].toFixed(d) + ' ' + pts[3 * id + 2].toFixed(d) + ' ' + rgb[3 * id] + ' ' + rgb[3 * id + 1] + ' ' + rgb[3 * id + 2];
      }
      chunks.push(encodeText(lines.join('\n') + '\n'));
    }
    return chunks;
  }

  // LAS 1.2, point format 2 (XYZ, intensity, flags, classification, RGB), 1 mm resolution by default.
  function writeLas(pts, rgb, m, opts) {
    opts = opts || {};
    const scale = opts.resolution || 0.001;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < m; i++) for (let k = 0; k < 3; k++) { const v = pts[3 * i + k]; if (v < min[k]) min[k] = v; if (v > max[k]) max[k] = v; }
    if (m === 0) { min.fill(0); max.fill(0); }
    const offset = min.map((v) => Math.floor(v));
    for (let k = 0; k < 3; k++) if ((max[k] - offset[k]) / scale > 2147483647) throw new Error('The extent is too large for LAS at ' + scale + ' resolution.');
    // Optional coordinate system as a GeoTIFF key VLR (LASF_Projection 34735).
    const keys = opts.epsg ? [1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, opts.epsg] : null;
    const vlrLen = keys ? 54 + keys.length * 2 : 0;
    const hdr = new ArrayBuffer(227 + vlrLen); const dv = new DataView(hdr); const u8 = new Uint8Array(hdr);
    u8.set(encodeText('LASF'), 0);
    dv.setUint16(4, 0, true); dv.setUint16(6, 0, true); // file source id, global encoding
    u8[24] = 1; u8[25] = 2; // version 1.2
    u8.set(encodeText('OTHER'), 26); // system identifier (32 bytes)
    u8.set(encodeText('SplatSweep 1.1'), 58); // generating software (32 bytes)
    const now = new Date(); const start = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    dv.setUint16(90, Math.floor((now - start) / 86400000) + 1, true); dv.setUint16(92, now.getUTCFullYear(), true);
    dv.setUint16(94, 227, true); // header size
    dv.setUint32(96, 227 + vlrLen, true); // offset to point data
    dv.setUint32(100, keys ? 1 : 0, true); // number of VLRs
    if (keys) {
      u8.set(encodeText('LASF_Projection'), 227 + 2); dv.setUint16(227 + 18, 34735, true); dv.setUint16(227 + 20, keys.length * 2, true);
      u8.set(encodeText('GeoKeyDirectoryTag'), 227 + 22);
      keys.forEach((k, i) => dv.setUint16(227 + 54 + 2 * i, k, true));
    }
    u8[104] = 2; dv.setUint16(105, 26, true); // point format, record length
    dv.setUint32(107, m, true); // number of points
    dv.setUint32(111, m, true); // points by return (first return)
    dv.setFloat64(131, scale, true); dv.setFloat64(139, scale, true); dv.setFloat64(147, scale, true);
    dv.setFloat64(155, offset[0], true); dv.setFloat64(163, offset[1], true); dv.setFloat64(171, offset[2], true);
    dv.setFloat64(179, max[0], true); dv.setFloat64(187, min[0], true);
    dv.setFloat64(195, max[1], true); dv.setFloat64(203, min[1], true);
    dv.setFloat64(211, max[2], true); dv.setFloat64(219, min[2], true);
    const chunks = [u8];
    const per = 1 << 19;
    for (let i = 0; i < m; i += per) {
      const k = Math.min(per, m - i);
      const buf = new ArrayBuffer(k * 26); const p = new DataView(buf);
      for (let j = 0; j < k; j++) {
        const o = j * 26, id = i + j;
        p.setInt32(o, Math.round((pts[3 * id] - offset[0]) / scale), true);
        p.setInt32(o + 4, Math.round((pts[3 * id + 1] - offset[1]) / scale), true);
        p.setInt32(o + 8, Math.round((pts[3 * id + 2] - offset[2]) / scale), true);
        p.setUint16(o + 12, 0, true); // intensity
        p.setUint8(o + 14, 0x09); // return 1 of 1
        p.setUint8(o + 15, 1); // class 1 = unclassified
        p.setInt8(o + 16, 0); p.setUint8(o + 17, 0); p.setUint16(o + 18, 0, true);
        p.setUint16(o + 20, rgb[3 * id] * 257, true); p.setUint16(o + 22, rgb[3 * id + 1] * 257, true); p.setUint16(o + 24, rgb[3 * id + 2] * 257, true);
      }
      chunks.push(new Uint8Array(buf));
    }
    return chunks;
  }

  // ---------- Meshes ----------
  // mesh: { positions: Float64Array(3v) in export coordinates, colors: Uint8Array(3v), normals: Float32Array(3v)|null, indices: Uint32Array(3t) }
  function writeObj(mesh) {
    const v = mesh.positions.length / 3, t = mesh.indices.length / 3;
    const chunks = [encodeText('# Exported by SplatSweep\n# ' + v + ' vertices, ' + t + ' triangles. Vertex colours follow each vertex (x y z r g b).\n')];
    const per = 100000;
    for (let i = 0; i < v; i += per) {
      const k = Math.min(per, v - i); const L = new Array(k);
      for (let j = 0; j < k; j++) {
        const id = i + j;
        L[j] = 'v ' + mesh.positions[3 * id].toFixed(5) + ' ' + mesh.positions[3 * id + 1].toFixed(5) + ' ' + mesh.positions[3 * id + 2].toFixed(5) + ' ' +
          (mesh.colors[3 * id] / 255).toFixed(4) + ' ' + (mesh.colors[3 * id + 1] / 255).toFixed(4) + ' ' + (mesh.colors[3 * id + 2] / 255).toFixed(4);
      }
      chunks.push(encodeText(L.join('\n') + '\n'));
    }
    if (mesh.normals) {
      for (let i = 0; i < v; i += per) {
        const k = Math.min(per, v - i); const L = new Array(k);
        for (let j = 0; j < k; j++) { const id = i + j; L[j] = 'vn ' + mesh.normals[3 * id].toFixed(4) + ' ' + mesh.normals[3 * id + 1].toFixed(4) + ' ' + mesh.normals[3 * id + 2].toFixed(4); }
        chunks.push(encodeText(L.join('\n') + '\n'));
      }
    }
    for (let i = 0; i < t; i += per) {
      const k = Math.min(per, t - i); const L = new Array(k);
      for (let j = 0; j < k; j++) {
        const a = mesh.indices[3 * (i + j)] + 1, b = mesh.indices[3 * (i + j) + 1] + 1, c = mesh.indices[3 * (i + j) + 2] + 1;
        L[j] = mesh.normals ? 'f ' + a + '//' + a + ' ' + b + '//' + b + ' ' + c + '//' + c : 'f ' + a + ' ' + b + ' ' + c;
      }
      chunks.push(encodeText(L.join('\n') + '\n'));
    }
    return chunks;
  }

  function writeMeshPly(mesh) {
    const v = mesh.positions.length / 3, t = mesh.indices.length / 3;
    const h = 'ply\nformat binary_little_endian 1.0\ncomment Exported by SplatSweep\nelement vertex ' + v +
      '\nproperty double x\nproperty double y\nproperty double z\nproperty float nx\nproperty float ny\nproperty float nz\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face ' + t +
      '\nproperty list uchar int vertex_indices\nend_header\n';
    const chunks = [encodeText(h)];
    const vb = new ArrayBuffer(v * 39); const dv = new DataView(vb);
    for (let i = 0; i < v; i++) {
      const o = i * 39;
      dv.setFloat64(o, mesh.positions[3 * i], true); dv.setFloat64(o + 8, mesh.positions[3 * i + 1], true); dv.setFloat64(o + 16, mesh.positions[3 * i + 2], true);
      const nn = mesh.normals;
      dv.setFloat32(o + 24, nn ? nn[3 * i] : 0, true); dv.setFloat32(o + 28, nn ? nn[3 * i + 1] : 0, true); dv.setFloat32(o + 32, nn ? nn[3 * i + 2] : 0, true);
      dv.setUint8(o + 36, mesh.colors[3 * i]); dv.setUint8(o + 37, mesh.colors[3 * i + 1]); dv.setUint8(o + 38, mesh.colors[3 * i + 2]);
    }
    chunks.push(new Uint8Array(vb));
    const fb = new ArrayBuffer(t * 13); const fv = new DataView(fb);
    for (let i = 0; i < t; i++) {
      const o = i * 13; fv.setUint8(o, 3);
      fv.setInt32(o + 1, mesh.indices[3 * i], true); fv.setInt32(o + 5, mesh.indices[3 * i + 1], true); fv.setInt32(o + 9, mesh.indices[3 * i + 2], true);
    }
    chunks.push(new Uint8Array(fb));
    return chunks;
  }

  // Binary glTF 2.0 with positions, normals, vertex colours and indices. glTF is Y-up, metres.
  function writeGlb(mesh) {
    const v = mesh.positions.length / 3;
    // glTF stores float32: positions are made relative to their centre, which goes in the node translation.
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v; i++) for (let k = 0; k < 3; k++) { const x = mesh.positions[3 * i + k]; if (x < min[k]) min[k] = x; if (x > max[k]) max[k] = x; }
    if (!v) { min.fill(0); max.fill(0); }
    const centre = min.map((m, k) => (m + max[k]) / 2);
    const pos = new Float32Array(3 * v);
    for (let i = 0; i < v; i++) for (let k = 0; k < 3; k++) pos[3 * i + k] = mesh.positions[3 * i + k] - centre[k];
    const nor = mesh.normals ? new Float32Array(mesh.normals) : null;
    const col = new Uint8Array(4 * v);
    for (let i = 0; i < v; i++) { col[4 * i] = mesh.colors[3 * i]; col[4 * i + 1] = mesh.colors[3 * i + 1]; col[4 * i + 2] = mesh.colors[3 * i + 2]; col[4 * i + 3] = 255; }
    const idx = mesh.indices instanceof Uint32Array ? mesh.indices : new Uint32Array(mesh.indices);
    const parts = [pos, nor, col, idx].filter(Boolean);
    const offsets = []; let len = 0;
    for (const p of parts) { offsets.push(len); len += Math.ceil(p.byteLength / 4) * 4; }
    const bin = new Uint8Array(len);
    parts.forEach((p, i) => bin.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), offsets[i]));
    const lmin = [0, 1, 2].map((k) => min[k] - centre[k]), lmax = [0, 1, 2].map((k) => max[k] - centre[k]);
    const views = [], accessors = [], attributes = {};
    let pi = 0;
    views.push({ buffer: 0, byteOffset: offsets[pi], byteLength: pos.byteLength, target: 34962 });
    accessors.push({ bufferView: 0, componentType: 5126, count: v, type: 'VEC3', min: lmin, max: lmax }); attributes.POSITION = 0; pi++;
    if (nor) { views.push({ buffer: 0, byteOffset: offsets[pi], byteLength: nor.byteLength, target: 34962 }); accessors.push({ bufferView: views.length - 1, componentType: 5126, count: v, type: 'VEC3' }); attributes.NORMAL = accessors.length - 1; pi++; }
    views.push({ buffer: 0, byteOffset: offsets[pi], byteLength: col.byteLength, target: 34962 });
    accessors.push({ bufferView: views.length - 1, componentType: 5121, normalized: true, count: v, type: 'VEC4' }); attributes.COLOR_0 = accessors.length - 1; pi++;
    views.push({ buffer: 0, byteOffset: offsets[pi], byteLength: idx.byteLength, target: 34963 });
    accessors.push({ bufferView: views.length - 1, componentType: 5125, count: idx.length, type: 'SCALAR' });
    const gltf = {
      asset: { version: '2.0', generator: 'SplatSweep 1.1' },
      scene: 0, scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, name: 'splat_mesh', translation: centre }],
      meshes: [{ name: 'splat_mesh', primitives: [{ attributes, indices: accessors.length - 1, material: 0, mode: 4 }] }],
      materials: [{ name: 'vertex_colour', pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 }, doubleSided: true }],
      buffers: [{ byteLength: bin.byteLength }], bufferViews: views, accessors
    };
    let json = JSON.stringify(gltf);
    while (json.length % 4) json += ' ';
    const jb = encodeText(json);
    const total = 12 + 8 + jb.length + 8 + bin.length;
    const head = new ArrayBuffer(20); const hv = new DataView(head);
    hv.setUint32(0, 0x46546c67, true); hv.setUint32(4, 2, true); hv.setUint32(8, total, true);
    hv.setUint32(12, jb.length, true); hv.setUint32(16, 0x4e4f534a, true);
    const binHead = new ArrayBuffer(8); const bv = new DataView(binHead);
    bv.setUint32(0, bin.length, true); bv.setUint32(4, 0x004e4942, true);
    return [new Uint8Array(head), jb, new Uint8Array(binHead), bin];
  }

  // ---------- GeoTIFF (uncompressed RGBA, north up) ----------
  // geo: { pixelSize, originX, originY (top-left corner of the top-left pixel), epsg (optional) }
  function writeGeoTiff(width, height, rgba, geo) {
    const imgBytes = width * height * 4;
    if (imgBytes > 3.9e9) throw new Error('Image too large for a TIFF file.');
    const rowsPerStrip = Math.max(1, Math.floor((1 << 20) / (width * 4)));
    const strips = Math.ceil(height / rowsPerStrip);
    const tags = [];
    const T = (tag, type, count, value) => tags.push({ tag, type, count, value });
    // types: 3 SHORT, 4 LONG, 12 DOUBLE
    T(256, 4, 1, [width]); T(257, 4, 1, [height]); T(258, 3, 4, [8, 8, 8, 8]); T(259, 3, 1, [1]); T(262, 3, 1, [2]);
    T(273, 4, strips, null); // strip offsets, filled later
    T(277, 3, 1, [4]); T(278, 4, 1, [rowsPerStrip]); T(279, 4, strips, null); T(284, 3, 1, [1]);
    T(305, 2, 0, 'SplatSweep 1.1');
    T(338, 3, 1, [2]); T(339, 3, 4, [1, 1, 1, 1]);
    if (geo) {
      T(33550, 12, 3, [geo.pixelSize, geo.pixelSize, 0]);
      T(33922, 12, 6, [0, 0, 0, geo.originX, geo.originY, 0]);
      const keys = geo.epsg ? [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, geo.epsg] : [1, 1, 0, 2, 1024, 0, 1, 1, 1025, 0, 1, 1];
      T(34735, 3, keys.length, keys);
    }
    tags.sort((a, b) => a.tag - b.tag);
    for (const t of tags) if (t.type === 2) { t.str = encodeText(t.value + '\0'); t.count = t.str.length; }
    const size = { 2: 1, 3: 2, 4: 4, 12: 8 };
    const ifdSize = 2 + tags.length * 12 + 4;
    let extra = 0;
    const ifdOff = 8;
    let cursor = ifdOff + ifdSize;
    for (const t of tags) {
      const bytes = (t.type === 2 ? t.count : t.count * size[t.type]);
      if (bytes > 4) { t.dataOff = cursor; cursor += bytes + (bytes & 1); }
    }
    extra = cursor;
    const dataStart = Math.ceil(extra / 4) * 4;
    const stripOffsets = [], stripCounts = [];
    for (let s = 0; s < strips; s++) {
      const rows = Math.min(rowsPerStrip, height - s * rowsPerStrip);
      stripOffsets.push(dataStart + s * rowsPerStrip * width * 4); stripCounts.push(rows * width * 4);
    }
    tags.find((t) => t.tag === 273).value = stripOffsets;
    tags.find((t) => t.tag === 279).value = stripCounts;
    const head = new ArrayBuffer(dataStart); const dv = new DataView(head); const u8 = new Uint8Array(head);
    dv.setUint16(0, 0x4949, true); dv.setUint16(2, 42, true); dv.setUint32(4, ifdOff, true);
    dv.setUint16(ifdOff, tags.length, true);
    tags.forEach((t, i) => {
      const o = ifdOff + 2 + i * 12;
      dv.setUint16(o, t.tag, true); dv.setUint16(o + 2, t.type, true); dv.setUint32(o + 4, t.count, true);
      const writeVals = (base) => {
        if (t.type === 2) { u8.set(t.str, base); return; }
        t.value.forEach((v, k) => {
          if (t.type === 3) dv.setUint16(base + 2 * k, v, true);
          else if (t.type === 4) dv.setUint32(base + 4 * k, v, true);
          else dv.setFloat64(base + 8 * k, v, true);
        });
      };
      if (t.dataOff !== undefined) { dv.setUint32(o + 8, t.dataOff, true); writeVals(t.dataOff); } else writeVals(o + 8);
    });
    dv.setUint32(ifdOff + 2 + tags.length * 12, 0, true);
    const chunks = [u8];
    const per = 1 << 24;
    for (let i = 0; i < imgBytes; i += per) chunks.push(rgba.subarray(i, Math.min(imgBytes, i + per)));
    return chunks;
  }

  // World file (.tfw/.pgw/.jgw): pixel size, rotation terms, centre of the top-left pixel.
  function worldFile(pixelSize, originX, originY) {
    return [pixelSize, 0, 0, -pixelSize, originX + pixelSize / 2, originY - pixelSize / 2].map((v) => v.toFixed(10)).join('\n') + '\n';
  }

  const api = {
    SH_C0, sigmoid, logit, parsePlyHeader, readPly, readSplat, readAny, readCompressedPly, boundsOf, estimateSpacing,
    writeSplatPly, writeSplatFile, writePointsPly, writePointsXyz, writeLas, writeObj, writeMeshPly, writeGlb, writeGeoTiff, worldFile, encodeText
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SSFormats = api;
})(typeof self !== 'undefined' ? self : this);
