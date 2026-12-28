// SplatSweep - WebGL2 Gaussian splat renderer.
// Each splat is drawn as a screen-space ellipse from its projected 3D covariance, sorted back to front in a
// worker and blended with premultiplied alpha. Colour uses the base (view-independent) spherical harmonic only.
(function (root) {
  'use strict';
  const M = root.SSMath;
  const SH_C0 = 0.28209479177387814;

  const SPLAT_VS = `#version 300 es
precision highp float; precision highp int; precision highp usampler2D;
uniform usampler2D uData; uniform usampler2D uState;
uniform mat4 uView; uniform mat4 uProj; uniform vec2 uViewport; uniform vec2 uFocal;
uniform bool uOrtho; uniform float uScale2; uniform int uW; uniform vec3 uSelColor; uniform bool uShowSel;
layout(location=0) in vec2 aCorner;
layout(location=1) in uint aIndex;
out vec4 vColor; out vec2 vPos;
void main() {
  int idx = int(aIndex); int t = idx * 2;
  uvec4 a = texelFetch(uData, ivec2(t % uW, t / uW), 0);
  uvec4 b = texelFetch(uData, ivec2((t + 1) % uW, (t + 1) / uW), 0);
  vec3 p = uintBitsToFloat(a.xyz);
  vec4 cam = uView * vec4(p, 1.0);
  vec4 clip = uProj * cam;
  gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
  if (!uOrtho && cam.z > -1e-5) return;
  float bnd = 1.25 * clip.w;
  if (clip.x < -bnd || clip.x > bnd || clip.y < -bnd || clip.y > bnd) return;
  float sc = uintBitsToFloat(b.w);
  vec2 h0 = unpackHalf2x16(b.x) * sc, h1 = unpackHalf2x16(b.y) * sc, h2 = unpackHalf2x16(b.z) * sc;
  mat3 V = mat3(h0.x, h0.y, h1.x, h0.y, h1.y, h2.x, h1.x, h2.x, h2.y);
  mat3 W = mat3(uView);
  mat3 J;
  if (uOrtho) J = mat3(uFocal.x, 0.0, 0.0, 0.0, uFocal.y, 0.0, 0.0, 0.0, 0.0);
  else { float z = cam.z; J = mat3(uFocal.x / -z, 0.0, 0.0, 0.0, uFocal.y / -z, 0.0, uFocal.x * cam.x / (z * z), uFocal.y * cam.y / (z * z), 0.0); }
  mat3 T = J * W;
  mat3 c = T * V * transpose(T);
  float A = c[0][0] * uScale2 + 0.3, B = c[0][1] * uScale2, C = c[1][1] * uScale2 + 0.3;
  float mid = 0.5 * (A + C), rad = length(vec2(0.5 * (A - C), B));
  float l1 = mid + rad, l2 = mid - rad;
  if (l2 <= 0.0) return;
  vec2 d = vec2(B, l1 - A);
  d = dot(d, d) < 1e-12 ? vec2(1.0, 0.0) : normalize(d);
  vec2 major = min(3.0 * sqrt(l1), 4096.0) * d;
  vec2 minor = min(3.0 * sqrt(l2), 4096.0) * vec2(d.y, -d.x);
  uint col = a.w;
  vec4 rgba = vec4(float(col & 255u), float((col >> 8) & 255u), float((col >> 16) & 255u), float(col >> 24)) / 255.0;
  uint st = texelFetch(uState, ivec2(idx % uW, idx / uW), 0).r;
  if ((st & 6u) != 0u) return; // hidden or deleted since the last sort
  if (uShowSel && (st & 1u) != 0u) { rgba.rgb = mix(rgba.rgb, uSelColor, 0.65); rgba.a = max(rgba.a, 0.35); }
  vColor = rgba; vPos = aCorner;
  vec2 ndc = clip.xy / clip.w;
  gl_Position = vec4(ndc + (aCorner.x * major + aCorner.y * minor) * 2.0 / uViewport, clamp(clip.z / clip.w, -1.0, 1.0), 1.0);
}`;
  const SPLAT_FS = `#version 300 es
precision highp float;
in vec4 vColor; in vec2 vPos; out vec4 o;
void main() {
  float r2 = dot(vPos, vPos);
  if (r2 > 1.0) discard;
  float a = vColor.a * exp(-4.5 * r2);
  if (a < 1.0 / 255.0) discard;
  o = vec4(vColor.rgb * a, a);
}`;
  const POINT_VS = `#version 300 es
precision highp float; precision highp int; precision highp usampler2D;
uniform usampler2D uData; uniform usampler2D uState; uniform mat4 uView; uniform mat4 uProj; uniform int uW; uniform float uSize; uniform vec3 uSelColor;
layout(location=1) in uint aIndex;
out vec4 vColor;
void main() {
  int idx = int(aIndex); int t = idx * 2;
  uvec4 a = texelFetch(uData, ivec2(t % uW, t / uW), 0);
  gl_Position = uProj * uView * vec4(uintBitsToFloat(a.xyz), 1.0);
  uint st = texelFetch(uState, ivec2(idx % uW, idx / uW), 0).r;
  if ((st & 6u) != 0u) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); gl_PointSize = 0.0; vColor = vec4(0.0); return; }
  bool sel = (st & 1u) != 0u;
  vColor = sel ? vec4(uSelColor, 1.0) : vec4(0.45, 0.75, 1.0, 0.55);
  gl_PointSize = sel ? uSize + 1.0 : uSize;
}`;
  const POINT_FS = `#version 300 es
precision highp float; in vec4 vColor; out vec4 o; void main() { o = vec4(vColor.rgb * vColor.a, vColor.a); }`;
  const LINE_VS = `#version 300 es
precision highp float; uniform mat4 uMVP; layout(location=0) in vec3 aPos; layout(location=1) in vec4 aCol; out vec4 vCol;
void main() { gl_Position = uMVP * vec4(aPos, 1.0); vCol = aCol; }`;
  const LINE_FS = `#version 300 es
precision highp float; in vec4 vCol; out vec4 o; void main() { o = vec4(vCol.rgb * vCol.a, vCol.a); }`;

  // Depth sort worker (back to front, 16-bit counting sort), created from this function's source.
  function sortWorkerMain() {
    let pos = null, state = null, n = 0, keys = null, ids = null;
    self.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'init') { pos = d.pos; n = d.n; state = new Uint8Array(n); keys = new Uint16Array(n); ids = new Uint32Array(n); return; }
      if (d.type === 'state') { state = d.state; return; }
      if (d.type !== 'sort' || !pos) return;
      const m = d.view; const m2 = m[2], m6 = m[6], m10 = m[10], m14 = m[14];
      let k = 0, lo = Infinity, hi = -Infinity;
      const depth = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        if (state[i] & 6) continue;
        const z = m2 * pos[3 * i] + m6 * pos[3 * i + 1] + m10 * pos[3 * i + 2] + m14;
        if (!d.ortho && z > -d.near) continue;
        ids[k] = i; depth[k] = z; k++;
        if (z < lo) lo = z; if (z > hi) hi = z;
      }
      const counts = new Uint32Array(65536);
      const sc = hi > lo ? 65535 / (hi - lo) : 0;
      for (let j = 0; j < k; j++) { const key = ((depth[j] - lo) * sc) | 0; keys[j] = key; counts[key]++; }
      for (let j = 1; j < 65536; j++) counts[j] += counts[j - 1];
      const out = new Uint32Array(k);
      for (let j = k - 1; j >= 0; j--) out[--counts[keys[j]]] = ids[j];
      self.postMessage({ type: 'sorted', id: d.id, order: out, count: k }, [out.buffer]);
    };
  }

  function floatToHalf(v) {
    const f = floatToHalf.f || (floatToHalf.f = new Float32Array(1)); const u = floatToHalf.u || (floatToHalf.u = new Uint32Array(f.buffer));
    f[0] = v; const x = u[0];
    const sign = (x >>> 16) & 0x8000; let e = ((x >>> 23) & 0xff) - 127 + 15; let mant = x & 0x7fffff;
    if (e <= 0) { if (e < -10) return sign; mant = (mant | 0x800000) >> (1 - e); return sign | ((mant + 0x1000) >> 13); }
    if (e >= 31) return sign | 0x7c00;
    const h = sign | (e << 10) | ((mant + 0x1000) >> 13);
    return h;
  }

  class SplatRenderer {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
      if (!gl) throw new Error('This computer\'s graphics driver does not offer WebGL 2, which SplatSweep needs. Updating the graphics driver usually fixes this.');
      this.gl = gl;
      this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      this.progSplat = this._program(SPLAT_VS, SPLAT_FS);
      this.progPoint = this._program(POINT_VS, POINT_FS);
      this.progLine = this._program(LINE_VS, LINE_FS);
      this.quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      this.orderBuf = gl.createBuffer();
      this.vaoSplat = gl.createVertexArray();
      gl.bindVertexArray(this.vaoSplat);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.orderBuf); gl.enableVertexAttribArray(1); gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0); gl.vertexAttribDivisor(1, 1);
      this.vaoPoint = gl.createVertexArray();
      gl.bindVertexArray(this.vaoPoint);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.orderBuf); gl.enableVertexAttribArray(1); gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0);
      this.lineBuf = gl.createBuffer();
      this.vaoLine = gl.createVertexArray();
      gl.bindVertexArray(this.vaoLine);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
      gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 28, 0);
      gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 28, 12);
      gl.bindVertexArray(null);
      this.count = 0; this.drawCount = 0; this.sortBusy = false; this.sortId = 0; this.waiters = new Map();
      this.lastSortView = null; this.lastSortVersion = -1; this.lastSortMs = 0;
      const src = '(' + sortWorkerMain.toString() + ')()';
      this.worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      this.worker.onmessage = (e) => this._onSorted(e.data);
      this.settings = { splatScale: 1, background: [0.09, 0.1, 0.12], showCentres: false, pointSize: 2, showSelection: true, selColor: [1, 0.78, 0.1] };
    }

    _program(vs, fs) {
      const gl = this.gl;
      const mk = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader error: ' + gl.getShaderInfoLog(s)); return s; };
      const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Shader link error: ' + gl.getProgramInfoLog(p));
      const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
      return { p, u };
    }

    // scene: SSScene.SplatScene
    setScene(scene) {
      const gl = this.gl; const d = scene.data; const n = d.count;
      this.scene = scene; this.count = n; this.drawCount = 0;
      const W = Math.min(this.maxTex, 4096);
      const H = Math.ceil((2 * n) / W);
      if (H > this.maxTex) throw new Error('This file has more splats than this graphics card can hold (' + n.toLocaleString() + ').');
      this.texW = W;
      const buf = new ArrayBuffer(W * H * 16); const u = new Uint32Array(buf); const f = new Float32Array(buf);
      const P = d.positions, S = d.scales, Q = d.rotations, C = d.fdc, O = d.opacity;
      for (let i = 0; i < n; i++) {
        const o = i * 8;
        f[o] = P[3 * i]; f[o + 1] = P[3 * i + 1]; f[o + 2] = P[3 * i + 2];
        const r = clamp255((0.5 + SH_C0 * C[3 * i]) * 255), g = clamp255((0.5 + SH_C0 * C[3 * i + 1]) * 255), b = clamp255((0.5 + SH_C0 * C[3 * i + 2]) * 255);
        const a = clamp255(255 / (1 + Math.exp(-O[i])));
        u[o + 3] = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
        const w = Q[4 * i], x = Q[4 * i + 1], y = Q[4 * i + 2], z = Q[4 * i + 3];
        const sx = Math.exp(S[3 * i]), sy = Math.exp(S[3 * i + 1]), sz = Math.exp(S[3 * i + 2]);
        const m00 = (1 - 2 * (y * y + z * z)) * sx, m01 = 2 * (x * y - w * z) * sy, m02 = 2 * (x * z + w * y) * sz;
        const m10 = 2 * (x * y + w * z) * sx, m11 = (1 - 2 * (x * x + z * z)) * sy, m12 = 2 * (y * z - w * x) * sz;
        const m20 = 2 * (x * z - w * y) * sx, m21 = 2 * (y * z + w * x) * sy, m22 = (1 - 2 * (x * x + y * y)) * sz;
        const xx = m00 * m00 + m01 * m01 + m02 * m02, xy = m00 * m10 + m01 * m11 + m02 * m12, xz = m00 * m20 + m01 * m21 + m02 * m22;
        const yy = m10 * m10 + m11 * m11 + m12 * m12, yz = m10 * m20 + m11 * m21 + m12 * m22, zz = m20 * m20 + m21 * m21 + m22 * m22;
        let sc = Math.max(xx, yy, zz); if (!(sc > 0) || !isFinite(sc)) sc = 1e-12;
        const k = 1 / sc;
        u[o + 4] = (floatToHalf(xx * k) | (floatToHalf(xy * k) << 16)) >>> 0;
        u[o + 5] = (floatToHalf(xz * k) | (floatToHalf(yy * k) << 16)) >>> 0;
        u[o + 6] = (floatToHalf(yz * k) | (floatToHalf(zz * k) << 16)) >>> 0;
        f[o + 7] = sc;
      }
      if (this.dataTex) gl.deleteTexture(this.dataTex);
      this.dataTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.dataTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, W, H, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, u);
      const HS = Math.ceil(n / W);
      this.stateRows = HS;
      this.stateBuf = new Uint8Array(W * HS);
      if (this.stateTex) gl.deleteTexture(this.stateTex);
      this.stateTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.stateTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, W, HS, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.stateBuf);
      this.worker.postMessage({ type: 'init', pos: new Float32Array(P), n });
      this.stateVersion = -1;
      this.lastSortView = null;
      this.updateState();
    }

    updateState() {
      if (!this.scene) return;
      const gl = this.gl;
      this.stateBuf.set(this.scene.state);
      gl.bindTexture(gl.TEXTURE_2D, this.stateTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.texW, this.stateRows, gl.RED_INTEGER, gl.UNSIGNED_BYTE, this.stateBuf);
      this.worker.postMessage({ type: 'state', state: new Uint8Array(this.scene.state) });
      this.stateVersion = this.scene.version;
      this.needSort = true;
    }

    _onSorted(d) {
      const w = this.waiters.get(d.id);
      if (w) { this.waiters.delete(d.id); w(d); return; }
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.orderBuf);
      gl.bufferData(gl.ARRAY_BUFFER, d.order, gl.DYNAMIC_DRAW);
      this.drawCount = d.count;
      this.sortBusy = false;
      this.lastSortMs = performance.now() - this.sortStart;
      if (this.onFrameNeeded) this.onFrameNeeded();
    }

    requestSort(viewModel, near) {
      if (this.sortBusy || !this.scene) return;
      const v = this.lastSortView;
      if (v && !this.needSort) {
        let diff = 0; for (const k of [2, 6, 10]) diff = Math.max(diff, Math.abs(v[k] - viewModel[k]));
        const dz = Math.abs(v[14] - viewModel[14]);
        if (diff < 0.002 && dz < 0.002 * (1 + Math.abs(viewModel[14]))) return;
      }
      this.sortBusy = true; this.needSort = false; this.sortStart = performance.now();
      this.lastSortView = Array.from(viewModel);
      this.worker.postMessage({ type: 'sort', view: Float64Array.from(viewModel), near, ortho: false, id: 0 });
    }

    // One-off sort that returns its own result (used by the orthoimage export).
    sortOnce(viewModel, ortho) {
      return new Promise((resolve) => {
        const id = ++this.sortId;
        this.waiters.set(id, resolve);
        this.worker.postMessage({ type: 'sort', view: Float64Array.from(viewModel), near: 0, ortho, id });
      });
    }

    resize() {
      const c = this.canvas; const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.floor(c.clientWidth * dpr)), h = Math.max(1, Math.floor(c.clientHeight * dpr));
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      return [w, h];
    }

    // view: display-space view matrix; model: data->display (mat4); proj: projection
    render(view, model, proj, overlays) {
      const gl = this.gl; const [w, h] = this.resize();
      const vm = M.mul(view, model);
      if (this.scene && this.stateVersion !== this.scene.version) this.updateState();
      this.requestSort(vm, 0.0001);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, w, h);
      const bg = this.settings.background;
      gl.clearColor(bg[0], bg[1], bg[2], 1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      // grid under the splats
      if (overlays && overlays.under && overlays.under.length) this._lines(M.mul(proj, view), overlays.under);
      if (this.scene && this.drawCount) {
        this._drawSplats(vm, proj, w, h, false, this.settings.splatScale, this.settings.showSelection);
        if (this.settings.showCentres) this._drawPoints(vm, proj);
      }
      if (overlays && overlays.over && overlays.over.length) this._lines(M.mul(proj, view), overlays.over);
    }

    _drawSplats(vm, proj, w, h, ortho, scale, showSel) {
      const gl = this.gl; const pr = this.progSplat;
      gl.useProgram(pr.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.dataTex); gl.uniform1i(pr.u.uData, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.stateTex); gl.uniform1i(pr.u.uState, 1);
      gl.uniformMatrix4fv(pr.u.uView, false, new Float32Array(vm));
      gl.uniformMatrix4fv(pr.u.uProj, false, new Float32Array(proj));
      gl.uniform2f(pr.u.uViewport, w, h);
      gl.uniform2f(pr.u.uFocal, proj[0] * w / 2, proj[5] * h / 2);
      gl.uniform1i(pr.u.uOrtho, ortho ? 1 : 0);
      gl.uniform1f(pr.u.uScale2, scale * scale);
      gl.uniform1i(pr.u.uW, this.texW);
      gl.uniform3fv(pr.u.uSelColor, this.settings.selColor);
      gl.uniform1i(pr.u.uShowSel, showSel ? 1 : 0);
      gl.bindVertexArray(this.vaoSplat);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.drawCount);
      gl.bindVertexArray(null);
    }

    _drawPoints(vm, proj) {
      const gl = this.gl; const pr = this.progPoint;
      gl.useProgram(pr.p);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.dataTex); gl.uniform1i(pr.u.uData, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.stateTex); gl.uniform1i(pr.u.uState, 1);
      gl.uniformMatrix4fv(pr.u.uView, false, new Float32Array(vm));
      gl.uniformMatrix4fv(pr.u.uProj, false, new Float32Array(proj));
      gl.uniform1i(pr.u.uW, this.texW); gl.uniform1f(pr.u.uSize, this.settings.pointSize * (window.devicePixelRatio || 1));
      gl.uniform3fv(pr.u.uSelColor, this.settings.selColor);
      gl.bindVertexArray(this.vaoPoint);
      gl.drawArrays(gl.POINTS, 0, this.drawCount);
      gl.bindVertexArray(null);
    }

    // segs: array of [x1,y1,z1, x2,y2,z2, r,g,b,a]
    _lines(mvp, segs) {
      const gl = this.gl; const pr = this.progLine;
      const data = new Float32Array(segs.length * 14);
      segs.forEach((s, i) => { data.set([s[0], s[1], s[2], s[6], s[7], s[8], s[9], s[3], s[4], s[5], s[6], s[7], s[8], s[9]], i * 14); });
      gl.useProgram(pr.p);
      gl.uniformMatrix4fv(pr.u.uMVP, false, new Float32Array(mvp));
      gl.bindVertexArray(this.vaoLine);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuf);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.LINES, 0, segs.length * 2);
      gl.bindVertexArray(null);
    }

    // Top-down orthographic image of the visible splats.
    // area: display-space { x0, x1, z0, z1, yTop, yBottom }, pixelSize in display units; returns { width, height, rgba }
    async renderOrtho(model, area, pixelSize, opts, progress) {
      const gl = this.gl; opts = opts || {};
      const width = Math.max(1, Math.round((area.x1 - area.x0) / pixelSize));
      const height = Math.max(1, Math.round((area.z1 - area.z0) / pixelSize));
      const cx = (area.x0 + area.x1) / 2, cz = (area.z0 + area.z1) / 2;
      const view = M.lookAt([cx, area.yTop + 1, cz], [cx, area.yTop, cz], [0, 0, -1]);
      const vm = M.mul(view, model);
      const sorted = await this.sortOnce(vm, true);
      const tmpBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, tmpBuf); gl.bufferData(gl.ARRAY_BUFFER, sorted.order, gl.STATIC_DRAW);
      const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quad); gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, tmpBuf); gl.enableVertexAttribArray(1); gl.vertexAttribIPointer(1, 1, gl.UNSIGNED_INT, 0, 0); gl.vertexAttribDivisor(1, 1);
      gl.bindVertexArray(null);
      const T = Math.min(2048, gl.getParameter(gl.MAX_RENDERBUFFER_SIZE));
      const fb = gl.createFramebuffer(); const rb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb); gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, T, T);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
      const rgba = new Uint8Array(width * height * 4);
      const tile = new Uint8Array(T * T * 4);
      const depth = area.yTop - area.yBottom + 2;
      const tilesX = Math.ceil(width / T), tilesY = Math.ceil(height / T);
      const halfW = (area.x1 - area.x0) / 2, halfH = (area.z1 - area.z0) / 2;
      const savedVao = this.vaoSplat, savedCount = this.drawCount;
      this.vaoSplat = vao; this.drawCount = sorted.count;
      try {
        for (let ty = 0; ty < tilesY; ty++) for (let tx = 0; tx < tilesX; tx++) {
          const px0 = tx * T, py0 = ty * T; const tw = Math.min(T, width - px0), th = Math.min(T, height - py0);
          // view space: x right, y up (north). Top image row = largest y.
          const l = -halfW + px0 * pixelSize, r = l + T * pixelSize;
          const t = halfH - py0 * pixelSize, b = t - T * pixelSize;
          const proj = M.ortho(l, r, b, t, 0.5, depth + 1);
          gl.viewport(0, 0, T, T);
          gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
          gl.enable(gl.BLEND); gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          this._drawSplats(vm, proj, T, T, true, 1, false);
          gl.readPixels(0, 0, T, T, gl.RGBA, gl.UNSIGNED_BYTE, tile);
          // tile rows come bottom-up: row (T-1-y) of the tile is image row py0+y
          for (let y = 0; y < th; y++) {
            const src = (T - 1 - y) * T * 4, dst = ((py0 + y) * width + px0) * 4;
            rgba.set(tile.subarray(src, src + tw * 4), dst);
          }
          if (progress) progress((ty * tilesX + tx + 1) / (tilesX * tilesY));
          await new Promise((res) => setTimeout(res, 0));
        }
      } finally {
        this.vaoSplat = savedVao; this.drawCount = savedCount;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.deleteFramebuffer(fb); gl.deleteRenderbuffer(rb); gl.deleteBuffer(tmpBuf); gl.deleteVertexArray(vao);
      }
      // un-premultiply, optional background
      const bg = opts.background; // null = transparent, else [r,g,b] 0..255
      for (let i = 0; i < rgba.length; i += 4) {
        const a = rgba[i + 3];
        if (bg) {
          const k = 1 - a / 255;
          rgba[i] = Math.min(255, rgba[i] + bg[0] * k); rgba[i + 1] = Math.min(255, rgba[i + 1] + bg[1] * k); rgba[i + 2] = Math.min(255, rgba[i + 2] + bg[2] * k); rgba[i + 3] = 255;
        } else if (a > 0 && a < 255) {
          rgba[i] = Math.min(255, Math.round(rgba[i] * 255 / a)); rgba[i + 1] = Math.min(255, Math.round(rgba[i + 1] * 255 / a)); rgba[i + 2] = Math.min(255, Math.round(rgba[i + 2] * 255 / a));
        }
      }
      return { width, height, rgba };
    }
  }
  const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

  root.SSRenderer = { SplatRenderer };
})(typeof self !== 'undefined' ? self : this);
