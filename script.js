/* ASCII live portrait engine.
 * One WebGL2 draw call. A glyph atlas sorted by ink density and grouped into density
 * buckets. Per-cell textures hold tone, mask, reveal time and a random variant. Every
 * tick some cells re-roll their variant, so the glyph changes inside its own density
 * bucket and the picture stays readable while it shimmers.
 *
 *   const a = AsciiPortrait.create(canvas, { density: 0.6 });
 *   await a.ready;
 *   a.setSource(canvasOrBitmap, { masked: true });
 *   a.start();               // requestAnimationFrame loop
 *   a.render(t)              // or drive it yourself (recording)
 */
(() => {
  'use strict';
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  function rng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function boxBlur(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h), k = 2 * r + 1;
    for (let y = 0; y < h; y++) {
      let s = 0;
      for (let x = -r; x <= r; x++) s += src[y * w + clamp(x, 0, w - 1)];
      for (let x = 0; x < w; x++) {
        tmp[y * w + x] = s / k;
        s += src[y * w + clamp(x + r + 1, 0, w - 1)] - src[y * w + clamp(x - r, 0, w - 1)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -r; y <= r; y++) s += tmp[clamp(y, 0, h - 1) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / k;
        s += tmp[clamp(y + r + 1, 0, h - 1) * w + x] - tmp[clamp(y - r, 0, h - 1) * w + x];
      }
    }
    return out;
  }
  const blur2 = (a, w, h, r) => boxBlur(boxBlur(a, w, h, r), w, h, r);

  const VS = `#version 300 es
  in vec2 a; void main(){ gl_Position = vec4(a, 0., 1.); }`;
  const FS = `#version 300 es
  precision highp float; precision highp int;
  uniform sampler2D uTone, uVar, uAtlas;
  uniform vec2 uCanvas, uGrid, uCell, uAtlasGrid, uGlyph;
  uniform float uTime, uDelay, uReveal, uFade, uJit, uBg, uNB, uGain;
  uniform int uStart[16]; uniform int uCount[16];
  out vec4 o;
  float cover(vec2 uv, int g){
    float gc = float(g % 16), gr = float(g / 16);
    vec2 e = 0.5 / uGlyph;
    uv = clamp(uv, e, 1. - e);
    return texture(uAtlas, (vec2(gc, gr) + uv) / uAtlasGrid).r;
  }
  void main(){
    vec2 p = vec2(gl_FragCoord.x, uCanvas.y - gl_FragCoord.y);
    vec2 cell = floor(p / uCell);
    if (cell.x >= uGrid.x || cell.y >= uGrid.y) { o = vec4(vec3(uBg), 1.); return; }
    vec4 tn = texelFetch(uTone, ivec2(cell), 0);
    if (tn.g < 0.01) { o = vec4(vec3(uBg), 1.); return; }
    float rt = uDelay + tn.b * (uReveal - uFade);
    float a = clamp((uTime - rt) / uFade, 0., 1.);
    if (a <= 0.) { o = vec4(vec3(uBg), 1.); return; }
    a = a * a * (3. - 2. * a);
    vec2 rv = texelFetch(uVar, ivec2(cell), 0).rg * (255. / 256.);
    int bi = int(clamp(floor(tn.r * uNB), 0., uNB - 1.));
    int g = uStart[bi] + int(floor(rv.r * float(uCount[bi])));
    vec2 uv = fract(p / uCell);
    vec2 d = 0.25 / uCell;
    float c = 0.25 * (cover(uv + vec2(-d.x, -d.y), g) + cover(uv + vec2(d.x, -d.y), g)
                    + cover(uv + vec2(-d.x,  d.y), g) + cover(uv + vec2(d.x,  d.y), g));
    float grey = mix(0.30, 0.97, tn.r) * (1. + (rv.g - 0.5) * uJit);
    float v = uBg + (min(grey, 1.) - uBg) * min(c * uGain, 1.) * a * tn.g;
    o = vec4(vec3(v), 1.);
  }`;

  const NB = 12, ACW = 24, ACH = 48, S = 4;
  const FONT_STACK = '"Geist Mono","DejaVu Sans Mono","Liberation Mono",Menlo,Consolas,monospace';

  function create(canvas, opts = {}) {
    const P = Object.assign({
      cols: 0,              // 0 = derive from density
      density: 0.6,         // 0..1 -> cell size
      aspect: 0,            // 0 = fill the parent, else width / height
      reveal: 6, delay: 0.6, tick: 15, shimmer: 0.14,
      contrast: 1.2, gamma: 1.1, edge: 0.7, local: 0.4,
      fit: 'contain', valign: 0.5, pad: 0.04, region: [0, 0, 1, 1],
      ca: 2, weight: '600', seed: 7, jit: 0.16, stretch: 1.35, gain: 1.6,
      invert: false, dprCap: 2, cellScale: 1,
    }, opts);
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true, alpha: false });
    if (!gl) throw new Error('WebGL2 is not available in this browser.');
    const api = { P, canvas };

    // ---- GL setup ----
    const sh = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const U = {};
    for (const n of ['uTone', 'uVar', 'uAtlas', 'uCanvas', 'uGrid', 'uCell', 'uAtlasGrid', 'uGlyph', 'uTime', 'uDelay',
      'uReveal', 'uFade', 'uJit', 'uGain', 'uBg', 'uNB', 'uStart', 'uCount']) U[n] = gl.getUniformLocation(prog, n);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const mkTex = (unit, filter) => {
      const t = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    const toneTex = mkTex(0, gl.NEAREST), varTex = mkTex(1, gl.NEAREST), atlasTex = mkTex(2, gl.LINEAR);
    gl.uniform1i(U.uTone, 0); gl.uniform1i(U.uVar, 1); gl.uniform1i(U.uAtlas, 2);

    // ---- glyph atlas ----
    async function buildAtlas() {
      try { await document.fonts.load(`${P.weight} 40px "Geist Mono"`); } catch (e) { /* system stack */ }
      let chars = [];
      for (let c = 33; c < 127; c++) chars.push(String.fromCharCode(c));
      const cv = document.createElement('canvas'); cv.width = ACW; cv.height = ACH;
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.font = `${P.weight} 100px ${FONT_STACK}`;
      const fs = ACW / (cx.measureText('M').width / 100);
      cx.font = `${P.weight} ${fs}px ${FONT_STACK}`;
      cx.textBaseline = 'middle'; cx.textAlign = 'center';
      const put = (ctx, ch, x, y) => {
        ctx.save(); ctx.translate(x, y); ctx.scale(1, P.stretch); ctx.fillText(ch, 0, fs * 0.04); ctx.restore();
      };
      const dens = chars.map(ch => {
        cx.clearRect(0, 0, ACW, ACH); cx.fillStyle = '#fff';
        put(cx, ch, ACW / 2, ACH / 2);
        const d = cx.getImageData(0, 0, ACW, ACH).data;
        let s = 0;
        for (let i = 3; i < d.length; i += 4) s += d[i];
        return s / (255 * ACW * ACH);
      });
      const order = chars.map((_, i) => i).sort((a, b) => dens[a] - dens[b]);
      chars = order.map(i => chars[i]);
      const ds = order.map(i => dens[i]), dmax = ds[ds.length - 1];
      const edges = [];
      for (let i = 1; i < NB; i++) edges.push(0.5 * (dmax * i / NB) + 0.5 * ds[Math.floor(ds.length * i / NB)]);
      const bucketOf = d => { let b = 0; while (b < edges.length && d >= edges[b]) b++; return b; };
      const bk = ds.map(bucketOf);
      const start = new Int32Array(16), count = new Int32Array(16);
      for (let b = 0; b < NB; b++) {
        const idx = []; bk.forEach((x, i) => { if (x === b) idx.push(i); });
        if (!idx.length) { start[b] = b ? start[b - 1] : 0; count[b] = 1; continue; }
        start[b] = idx[0]; count[b] = idx.length;
      }
      const rows = Math.ceil(chars.length / 16);
      const at = document.createElement('canvas'); at.width = 16 * ACW; at.height = rows * ACH;
      const ax = at.getContext('2d');
      ax.fillStyle = '#000'; ax.fillRect(0, 0, at.width, at.height);
      ax.font = cx.font; ax.textBaseline = 'middle'; ax.textAlign = 'center'; ax.fillStyle = '#fff';
      chars.forEach((ch, i) => put(ax, ch, (i % 16) * ACW + ACW / 2, Math.floor(i / 16) * ACH + ACH / 2));
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, atlasTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, at);
      gl.uniform2f(U.uAtlasGrid, 16, rows);
      gl.uniform2f(U.uGlyph, ACW, ACH);
      gl.uniform1iv(U.uStart, start);
      gl.uniform1iv(U.uCount, count);
      gl.uniform1f(U.uNB, NB);
      api.glyphInfo = { chars: chars.join(''), buckets: Array.from(count).slice(0, NB) };
    }

    // ---- layout ----
    let cols = 1, rows = 1, cw = 1, ch = 1, N = 1, cssW = 1, cssH = 1;
    function layout() {
      const par = canvas.parentElement || document.body;
      const pw = par === document.body ? innerWidth : par.clientWidth;
      const ph = par === document.body ? innerHeight : par.clientHeight;
      let bw = pw, bh = ph;
      if (P.aspect) { bw = pw; bh = pw / P.aspect; if (bh > ph) { bh = ph; bw = ph * P.aspect; } }
      cssW = Math.max(2, Math.round(bw)); cssH = Math.max(2, Math.round(bh));
      const dpr = Math.min(window.devicePixelRatio || 1, P.dprCap);
      canvas.style.width = cssW + 'px'; canvas.style.height = cssH + 'px';
      canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
      if (P.cols) cols = P.cols;
      else {
        const cellH = lerp(15, 5.5, P.density) * P.cellScale * clamp(cssW / 820, 0.5, 1);
        cols = clamp(Math.round(cssW / (cellH / P.ca)), 90, 520);
      }
      cw = canvas.width / cols; ch = cw * P.ca;
      rows = Math.floor(canvas.height / ch);
      N = cols * rows;
      api.grid = { cols, rows, cw, ch, cssW, cssH };
    }

    // ---- source / analysis ----
    let SRC = null, masked = false, cellL = null, cellM = null, toneBytes, varBytes;
    api.setSource = (img, o = {}) => { masked = !!o.masked; SRC = prepSource(img, masked); analyse(); };
    function prepSource(img, mk) {
      const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
      const s = Math.min(1, 1800 / Math.max(iw, ih));
      const w = Math.max(1, Math.round(iw * s)), h = Math.max(1, Math.round(ih * s));
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const x = c.getContext('2d', { willReadFrequently: true });
      if (!mk) { x.fillStyle = '#000'; x.fillRect(0, 0, w, h); }
      x.drawImage(img, 0, 0, w, h);
      if (!mk) return c;
      // crop a cutout to the subject with a margin; keep edges the subject touches
      const d = x.getImageData(0, 0, w, h).data;
      let x0 = w, x1 = 0, y0 = h, y1 = 0;
      for (let yy = 0; yy < h; yy += 2) for (let xx = 0; xx < w; xx += 2) {
        if (d[4 * (yy * w + xx) + 3] > 128) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy; }
      }
      if (x1 <= x0 || y1 <= y0) return c;
      const mx = (x1 - x0) * 0.03, my = (y1 - y0) * 0.03;
      const X0 = x0 < 4 ? 0 : Math.max(0, x0 - mx), X1 = x1 > w - 5 ? w : Math.min(w, x1 + mx);
      const Y0 = y0 < 4 ? 0 : Math.max(0, y0 - my), Y1 = y1 > h - 5 ? h : Math.min(h, y1 + my);
      const out = document.createElement('canvas');
      out.width = Math.round(X1 - X0); out.height = Math.round(Y1 - Y0);
      out.getContext('2d').drawImage(c, X0, Y0, X1 - X0, Y1 - Y0, 0, 0, out.width, out.height);
      return out;
    }
    function analyse() {
      if (!SRC) return;
      const AW = cols * S, AH = rows * S;
      const ac = document.createElement('canvas'); ac.width = AW; ac.height = AH;
      const ax = ac.getContext('2d', { willReadFrequently: true });
      ax.imageSmoothingQuality = 'high';
      const gPW = cols, gPH = rows * P.ca;               // grid in units of one cell width
      const [r0, r1, r2, r3] = P.region;
      const rw = (r2 - r0) * gPW * (1 - 2 * P.pad), rh = (r3 - r1) * gPH * (1 - 2 * P.pad);
      const rx = r0 * gPW + (r2 - r0) * gPW * P.pad, ry = r1 * gPH + (r3 - r1) * gPH * P.pad;
      const sw = SRC.width, sh_ = SRC.height;
      const contain = Math.min(rw / sw, rh / sh_), cover = Math.max(rw / sw, rh / sh_);
      const f = P.fit === 'contain' ? 0 : P.fit === 'cover' ? 1 : clamp(parseFloat(P.fit) || 0, 0, 1);
      const sc = lerp(contain, cover, f);
      const dw = sw * sc, dh = sh_ * sc;
      const dx = rx + (rw - dw) / 2;
      const dy = ry + (dh <= rh ? (rh - dh) * P.valign : (rh - dh) * 0.15);
      ax.setTransform(AW / gPW, 0, 0, AH / gPH, 0, 0);
      ax.beginPath(); ax.rect(rx, ry, rw, rh); ax.clip();
      ax.drawImage(SRC, dx, dy, dw, dh);
      const d = ax.getImageData(0, 0, AW, AH).data;
      cellL = new Float32Array(N); cellM = new Float32Array(N);
      const inv = 1 / (S * S);
      for (let cy = 0; cy < rows; cy++) for (let cx = 0; cx < cols; cx++) {
        let sl = 0, sa = 0;
        for (let yy = 0; yy < S; yy++) {
          let o = 4 * ((cy * S + yy) * AW + cx * S);
          for (let xx = 0; xx < S; xx++, o += 4) {
            const a = d[o + 3] / 255;
            sl += a * (0.2126 * d[o] + 0.7152 * d[o + 1] + 0.0722 * d[o + 2]) / 255;
            sa += a;
          }
        }
        const i = cy * cols + cx;
        cellM[i] = sa * inv; cellL[i] = sa > 0 ? sl / sa : 0;
      }
      api.tone();
    }

    api.tone = () => {
      if (!cellL) return;
      const hist = new Uint32Array(1024); let n = 0;
      for (let i = 0; i < N; i++) if (cellM[i] > 0.5) { hist[Math.min(1023, (cellL[i] * 1024) | 0)]++; n++; }
      const pct = p => { let s = 0; for (let b = 0; b < 1024; b++) { s += hist[b]; if (s >= p * n) return b / 1024; } return 1; };
      const lo = pct(0.01), hi = Math.max(lo + 0.05, pct(0.995));
      const t = new Float32Array(N), tm = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        let v = clamp((cellL[i] - lo) / (hi - lo), 0, 1);
        if (P.invert) v = 1 - v;
        t[i] = v; tm[i] = v * cellM[i];
      }
      const bm = r => {
        const a = blur2(tm, cols, rows, r), b = blur2(cellM, cols, rows, r), o = new Float32Array(N);
        for (let i = 0; i < N; i++) o[i] = b[i] > 0.02 ? a[i] / b[i] : t[i];
        return o;
      };
      const big = bm(Math.max(3, Math.round(cols / 36))), small = bm(1);
      const out = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        let v = t[i];
        v += P.local * (v - big[i]);
        v += P.edge * (v - small[i]);
        v = clamp((v - 0.5) * P.contrast + 0.5, 0, 1);
        out[i] = Math.pow(v, P.gamma);
      }
      // without a cutout, dark cells simply stay black; with one, the whole subject is drawn
      const maskOf = i => (masked ? smooth(0.25, 0.75, cellM[i]) : smooth(0.05, 0.18, out[i]) * smooth(0.25, 0.75, cellM[i]));
      const rh = new Uint32Array(256);
      for (let i = 0; i < N; i++) if (maskOf(i) > 0.3) rh[(out[i] * 255) | 0]++;
      const above = new Float64Array(257);
      for (let b = 255; b >= 0; b--) above[b] = above[b + 1] + rh[b];
      const total = Math.max(1, above[0]), rnd = rng(P.seed * 977);
      toneBytes = new Uint8Array(N * 4);
      for (let i = 0; i < N; i++) {
        const b = (out[i] * 255) | 0;
        const rank = (above[b + 1] + rh[b] * 0.5) / total;           // 0 brightest .. 1 darkest
        toneBytes[4 * i] = Math.round(out[i] * 255);
        toneBytes[4 * i + 1] = Math.round(maskOf(i) * 255);
        toneBytes[4 * i + 2] = Math.round(clamp(rank + (rnd() - 0.5) * 0.05, 0, 1) * 255);
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, toneTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, toneBytes);
    };

    // ---- shimmer ----
    let R = rng(P.seed), tickAcc = 0, paused = false;
    function resetVariants() {
      R = rng(P.seed); tickAcc = 0;
      varBytes = new Uint8Array(N * 2);
      for (let i = 0; i < N * 2; i++) varBytes[i] = (R() * 256) | 0;
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, varTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, cols, rows, 0, gl.RG, gl.UNSIGNED_BYTE, varBytes);
    }
    function doTick() {
      const p = P.shimmer;
      for (let i = 0; i < N; i++) if (R() < p) { varBytes[2 * i] = (R() * 256) | 0; varBytes[2 * i + 1] = (R() * 256) | 0; }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, varTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RG, gl.UNSIGNED_BYTE, varBytes);
    }

    // ---- clock + draw ----
    // render(now): now is any monotonically increasing seconds clock. Reveal time is now - t0.
    let t0 = 0, lastNow = null, started = false;
    api.fade = () => Math.min(1.5, P.reveal * 0.3);
    api.replay = (now) => { t0 = now === undefined ? (lastNow ?? performance.now() / 1000) : now; };
    api.elapsed = () => (lastNow ?? t0) - t0;
    api.revealEnd = () => P.delay + P.reveal;
    api.setPaused = v => { paused = v; };
    api.isPaused = () => paused;
    api.render = (now) => {
      if (!started) { started = true; t0 = now; }
      const dt = lastNow === null ? 0 : Math.max(0, now - lastNow);
      lastNow = now;
      if (!paused) {
        tickAcc += dt;
        const step = 1 / P.tick;
        let k = 0;
        while (tickAcc >= step - 1e-9 && k++ < 4) { tickAcc -= step; doTick(); }
        if (tickAcc > step) tickAcc = 0;
      }
      drawAt(now - t0);
    };
    function drawAt(time) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(U.uCanvas, canvas.width, canvas.height);
      gl.uniform2f(U.uGrid, cols, rows);
      gl.uniform2f(U.uCell, cw, ch);
      gl.uniform1f(U.uTime, time);
      gl.uniform1f(U.uDelay, P.delay);
      gl.uniform1f(U.uReveal, P.reveal);
      gl.uniform1f(U.uFade, api.fade());
      gl.uniform1f(U.uJit, P.jit);
      gl.uniform1f(U.uGain, P.gain);
      gl.uniform1f(U.uBg, 10 / 255);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
    // draw the finished picture (reveal complete) without touching the clock
    api.drawFinal = () => { drawAt(P.delay + P.reveal + 10); };
    let raf = 0;
    api.start = () => {
      if (raf) return;
      const loop = ts => { api.render(ts / 1000); raf = requestAnimationFrame(loop); };
      raf = requestAnimationFrame(loop);
    };
    api.stop = () => { cancelAnimationFrame(raf); raf = 0; };

    api.resize = () => { layout(); resetVariants(); analyse(); };
    api.ready = (async () => { layout(); await buildAtlas(); resetVariants(); })();
    return api;
  }
  window.AsciiPortrait = { create };
})();
