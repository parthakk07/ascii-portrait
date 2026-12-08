/* ASCII live portrait: landing, X handle lookup, upload, cut-out, controls, export. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const Q = new URLSearchParams(location.search);
  const num = (k, d) => (Q.has(k) && isFinite(parseFloat(Q.get(k))) ? parseFloat(Q.get(k)) : d);
  const CAPTURE = Q.get('capture') === '1';
  const CLEAN = Q.get('clean') === '1';
  if (CAPTURE) document.body.classList.add('cap');
  if (CLEAN) document.body.classList.add('clean');
  const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';

  // ---------- engine ----------
  const canvas = $('ascii');
  let asc;
  try {
    asc = AsciiPortrait.create(canvas, {
      density: num('density', 0.6), cols: Math.round(num('cols', 0)),
      reveal: num('reveal', 6), delay: num('delay', 0.6), tick: num('tick', 15), shimmer: num('shimmer', 0.14),
      contrast: num('contrast', 1.2), gamma: num('gamma', 1.1), edge: num('edge', 0.7), local: num('local', 0.4),
      dprCap: num('dpr', 2), invert: Q.get('invert') === '1',
    });
  } catch (e) {
    document.body.innerHTML = '<p style="padding:24px;font:14px monospace;color:#8d8d8d">WebGL2 is required for this page.</p>';
    return;
  }
  let vt = 0;                                            // virtual clock for recording
  const now = () => (CAPTURE ? vt : performance.now() / 1000);

  // ---------- state ----------
  let state = 'landing';
  let orig = null, cut = null, cutOn = false, srcLabel = '', cutPromise = null;
  let wantCut = Q.get('cut') === '1';
  const setState = s => { state = s; document.body.dataset.state = s; window.__state = s; };
  const wide = () => innerWidth >= 900 && innerWidth >= innerHeight * 1.1;
  function applyRegion() {
    if (state === 'result') asc.P.region = asc.P.aspect ? [0, 0, 1, 1] : [0, 0, 1, innerWidth < 640 ? 0.84 : 0.9];
    else asc.P.region = wide() ? [0.46, 0, 1, 1] : [0, 0, 1, 1];
    canvas.classList.toggle('framed', state === 'result' && !!asc.P.aspect);
    // tall stages: scale the picture up a little and let the sides run off, so a square avatar is not a small island
    asc.P.fit = state === 'result' && (asc.P.aspect || innerWidth / innerHeight) < 0.7 ? 0.3 : 'contain';
  }
  function relayout() { applyRegion(); asc.resize(); }

  let toastT;
  function toast(msg, ms = 4200) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), ms);
  }

  // ---------- loading panel ----------
  function loadUI(title, sub, frac) {
    $('load-title').textContent = title;
    $('load-sub').textContent = sub || '';
    const bar = $('load-bar').parentElement;
    if (frac == null) bar.classList.add('indet'); else { bar.classList.remove('indet'); $('load-bar').style.width = Math.round(frac * 100) + '%'; }
  }

  // ---------- X handle lookup ----------
  const MSG = {
    bad_handle: 'Handles are 1 to 15 letters, numbers or underscores.',
    not_found: h => `No X account found for @${h}.`,
    default_avatar: h => `@${h} still has the default avatar, so there is nothing to draw. Try another handle or upload a picture.`,
    rate_limited: 'The lookup service is rate limited right now. Wait a minute, or upload the picture instead.',
    unreachable: 'Could not reach the lookup service. Check your connection, or upload the picture instead.',
  };
  const lookupErr = code => Object.assign(new Error(code), { code });
  const bigUrl = u => u.replace(/_(normal|bigger|mini|200x200|reasonably_small)(\.\w+)$/, '_400x400$2');
  async function getBlob(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('http ' + r.status);
    return r.blob();
  }
  async function viaUnavatar(h) {
    const r = await fetch(`https://unavatar.io/x/${h}?json&fallback=false`);
    if (r.status === 404) throw lookupErr('not_found');
    if (r.status === 429) throw lookupErr('rate_limited');
    if (!r.ok) throw new Error('unavatar ' + r.status);
    const { url } = await r.json();
    if (!url) throw lookupErr('not_found');
    if (/default_profile/.test(url)) throw lookupErr('default_avatar');
    let blob;
    try { blob = await getBlob(bigUrl(url)); }                       // the _400x400 original
    catch (e) { blob = await getBlob(`https://unavatar.io/x/${h}?fallback=false`); }
    return createImageBitmap(blob);
  }
  async function viaProxy(h) {
    let r;
    try { r = await fetch('/api/avatar?handle=' + encodeURIComponent(h)); } catch (e) { throw lookupErr('unreachable'); }
    if (!r.ok) {
      let code = 'unreachable';
      try { code = (await r.json()).error || code; } catch (e) { /* not json: no /api on this host */ }
      throw lookupErr(MSG[code] ? code : 'unreachable');
    }
    return createImageBitmap(await r.blob());
  }
  async function lookup(raw) {
    const h = raw.trim().replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{1,15}$/.test(h)) throw lookupErr('bad_handle');
    try { return await viaUnavatar(h); } catch (e) { if (e.code) throw e; }   // CORS or network failure: use the proxy
    return viaProxy(h);
  }

  // ---------- background removal (lazy, in the browser) ----------
  function toBlob(img, maxSide) {
    const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
    const s = Math.min(1, maxSide / Math.max(w0, h0));
    const c = document.createElement('canvas'); c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return new Promise(res => c.toBlob(res, 'image/png'));
  }
  async function ensureCut(onProgress) {
    if (cut) return cut;
    if (!cutPromise) {
      cutPromise = (async () => {
        const mod = await import(BG_LIB);
        const seen = {};
        const blob = await mod.removeBackground(await toBlob(orig, 1100), {
          model: 'isnet_quint8', output: { format: 'image/png' },
          progress: (key, cur, tot) => {
            seen[key] = [cur, tot];
            let c = 0, t = 0;
            for (const k in seen) if (k.startsWith('fetch')) { c += seen[k][0]; t += seen[k][1]; }
            onProgress && onProgress(key, c, t);
          },
        });
        return createImageBitmap(blob);
      })();
    }
    try { cut = await cutPromise; } finally { if (!cut) cutPromise = null; }
    return cut;
  }
  const mb = n => (n / 1048576).toFixed(1);
  function cutProgress(key, c, t) {
    if (key.startsWith('fetch')) loadUI('Downloading cut-out model', `${mb(c)} / ${mb(t)} MB`, t ? c / t : null);
    else loadUI('Cutting out the subject', 'running on your device', null);
  }

  // ---------- generate ----------
  async function generate(bitmap, label) {
    orig = bitmap; cut = null; cutPromise = null; srcLabel = label; cutOn = false;
    if (wantCut) {
      setState('loading');
      loadUI('Loading cut-out model', 'first time only, then cached', null);
      try { await ensureCut(cutProgress); cutOn = true; }
      catch (e) { console.warn('background removal failed', e); toast('Background removal could not load. Showing the original.', 6000); wantCut = false; $('cutopt').checked = false; }
    }
    showResult();
  }
  function showResult() {
    setState('result');
    asc.P.aspect = 0; setFrame(0, true);
    applyRegion();
    asc.resize();
    asc.setSource(cutOn ? cut : orig, { masked: cutOn });
    asc.replay(now());
    $('b-cut').setAttribute('aria-pressed', String(cutOn));
    toast('R replay, space pause, arrows contrast and gamma', 5000);
  }

  // ---------- landing UI ----------
  const tabs = { handle: $('tab-handle'), upload: $('tab-upload') };
  function pickTab(k) {
    for (const t in tabs) tabs[t].setAttribute('aria-selected', String(t === k));
    $('pane-handle').hidden = k !== 'handle'; $('pane-upload').hidden = k !== 'upload';
    if (k === 'handle' && !matchMedia('(pointer: coarse)').matches) $('handle').focus();
  }
  tabs.handle.onclick = () => pickTab('handle');
  tabs.upload.onclick = () => pickTab('upload');
  $('cutopt').checked = wantCut;
  $('cutopt').onchange = e => { wantCut = e.target.checked; };
  $('handle').addEventListener('input', e => {
    e.target.value = e.target.value.replace(/^@+/, '').replace(/[^A-Za-z0-9_]/g, '');
    $('err').textContent = '';
  });
  async function submitHandle(raw) {
    const err = $('err'), btn = $('go');
    err.textContent = ''; btn.disabled = true; btn.textContent = 'Fetching...';
    const h = raw.trim().replace(/^@/, '');
    try {
      const bmp = await lookup(raw);
      btn.disabled = false; btn.textContent = 'Generate';
      await generate(bmp, '@' + h);
    } catch (e) {
      btn.disabled = false; btn.textContent = 'Generate';
      const m = MSG[e.code] || MSG.unreachable;
      err.textContent = typeof m === 'function' ? m(h) : m;
      if (!MSG[e.code]) console.warn(e);
    }
  }
  $('pane-handle').addEventListener('submit', e => { e.preventDefault(); submitHandle($('handle').value); });

  async function useFile(f) {
    if (!f || !f.type.startsWith('image/')) { toast('That file is not an image.'); return; }
    try { await generate(await createImageBitmap(f), f.name); }
    catch (e) { console.warn(e); toast('Could not read that image. Try a JPG or PNG.', 5000); if (state !== 'landing') setState('landing'); }
  }
  $('file').onchange = e => { useFile(e.target.files[0]); e.target.value = ''; };
  $('drop').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } });
  addEventListener('dragover', e => { e.preventDefault(); $('drop').classList.add('over'); });
  addEventListener('dragleave', e => { if (!e.relatedTarget) $('drop').classList.remove('over'); });
  addEventListener('drop', e => { e.preventDefault(); $('drop').classList.remove('over'); useFile(e.dataTransfer.files && e.dataTransfer.files[0]); });
  addEventListener('paste', e => {
    const it = [...(e.clipboardData ? e.clipboardData.items : [])].find(i => i.type.startsWith('image/'));
    if (it) useFile(it.getAsFile());
  });

  // ---------- result controls ----------
  let densityT;
  $('density').oninput = e => {
    asc.P.density = e.target.value / 100;
    clearTimeout(densityT); densityT = setTimeout(() => { asc.resize(); }, 90);
  };
  $('density').value = Math.round(asc.P.density * 100);
  $('b-replay').onclick = () => asc.replay(now());
  const invertBtn = $('b-invert');
  function setInvert(v) { asc.P.invert = v; invertBtn.setAttribute('aria-pressed', String(v)); asc.tone(); }
  invertBtn.onclick = () => setInvert(!asc.P.invert);
  invertBtn.setAttribute('aria-pressed', String(asc.P.invert));
  async function toggleCut() {
    if (state !== 'result' || !orig) return;
    const btn = $('b-cut');
    if (cutOn) { cutOn = false; btn.setAttribute('aria-pressed', 'false'); asc.setSource(orig, { masked: false }); asc.replay(now()); return; }
    if (!cut) {
      btn.disabled = true; btn.textContent = 'Loading...';
      setState('loading'); loadUI('Loading cut-out model', 'first time only, then cached', null);
      try { await ensureCut(cutProgress); } catch (e) {
        console.warn(e); setState('result'); btn.disabled = false; btn.textContent = 'Cut out';
        toast('Background removal could not load. Check your connection.', 6000); return;
      }
      btn.disabled = false; btn.textContent = 'Cut out';
      setState('result');
    }
    cutOn = true; btn.setAttribute('aria-pressed', 'true'); asc.setSource(cut, { masked: true }); asc.replay(now());
  }
  $('b-cut').onclick = toggleCut;
  function setFrame(a, silent) {
    asc.P.aspect = a;
    for (const b of $('frames').children) b.setAttribute('aria-pressed', String(parseFloat(b.dataset.a) === a));
    if (!silent) relayout();
  }
  $('frames').onclick = e => { const b = e.target.closest('button'); if (b) setFrame(parseFloat(b.dataset.a)); };
  function save(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  const fileBase = () => 'ascii-' + (srcLabel.replace(/^@/, '').replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '-').slice(0, 24) || 'portrait');
  $('b-png').onclick = () => {
    asc.drawFinal();
    canvas.toBlob(b => { save(b, fileBase() + '.png'); }, 'image/png');
  };
  const MIMES = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'];
  const mime = window.MediaRecorder ? MIMES.find(m => MediaRecorder.isTypeSupported(m)) : null;
  if (!mime) $('b-rec').hidden = true;
  let recording = false;
  $('b-rec').onclick = () => {
    if (recording || !mime) return;
    recording = true;
    const btn = $('b-rec'), dur = asc.P.delay + asc.P.reveal + 4;
    const rec = new MediaRecorder(canvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: 8e6 });
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      document.body.classList.remove('recording'); clearInterval(tick); recording = false; btn.textContent = 'Record clip';
      save(new Blob(chunks, { type: mime.split(';')[0] }), fileBase() + (mime.includes('mp4') ? '.mp4' : '.webm'));
      toast('Saved the clip', 3000);
    };
    document.body.classList.add('recording');
    asc.replay(now()); rec.start();
    const t0 = performance.now();
    const tick = setInterval(() => { btn.textContent = `Recording ${Math.min(dur, (performance.now() - t0) / 1000).toFixed(0)}/${Math.round(dur)}s`; }, 250);
    setTimeout(() => rec.stop(), dur * 1000);
  };
  $('b-new').onclick = () => {
    setState('landing'); asc.P.aspect = 0; document.body.classList.remove('recording');
    orig = cut = null; cutOn = false; relayout(); setDemo(); pickTab('handle');
    $('handle').select && $('handle').select();
  };

  addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'range') return;
    if (state !== 'result' && state !== 'landing') return;
    const k = e.key.toLowerCase();
    if (k === 'r') asc.replay(now());
    else if (k === ' ' && e.target.tagName !== 'BUTTON') { e.preventDefault(); asc.setPaused(!asc.isPaused()); toast(asc.isPaused() ? 'shimmer paused' : 'shimmer on', 1200); }
    else if (state !== 'result') return;
    else if (k === 'i') setInvert(!asc.P.invert);
    else if (k === 'b') toggleCut();
    else if (e.key === 'ArrowUp') { asc.P.contrast = +(asc.P.contrast + 0.05).toFixed(2); asc.tone(); toast('contrast ' + asc.P.contrast, 1200); e.preventDefault(); }
    else if (e.key === 'ArrowDown') { asc.P.contrast = +Math.max(0.3, asc.P.contrast - 0.05).toFixed(2); asc.tone(); toast('contrast ' + asc.P.contrast, 1200); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { asc.P.gamma = +(asc.P.gamma + 0.05).toFixed(2); asc.tone(); toast('gamma ' + asc.P.gamma, 1200); e.preventDefault(); }
    else if (e.key === 'ArrowLeft') { asc.P.gamma = +Math.max(0.3, asc.P.gamma - 0.05).toFixed(2); asc.tone(); toast('gamma ' + asc.P.gamma, 1200); e.preventDefault(); }
    else if (k === 'e') { asc.P.edge = asc.P.edge >= 1.6 ? 0 : +(asc.P.edge + 0.4).toFixed(1); asc.tone(); toast('edge ' + asc.P.edge, 1200); }
  });
  let rz;
  addEventListener('resize', () => { if (CAPTURE) return; clearTimeout(rz); rz = setTimeout(relayout, 140); });

  // ---------- demo behind the landing ----------
  let demo = null;
  async function setDemo() {
    if (!demo) {
      const img = new Image(); img.src = 'assets/portrait.png'; await img.decode(); demo = img;
    }
    asc.setSource(demo, { masked: true }); asc.replay(now());
  }

  // ---------- loop ----------
  function frame(t) {
    if (state !== 'result' && asc.elapsed() > asc.revealEnd() + 9) asc.replay(t);
    asc.render(t);
  }
  window.__step = t => { vt = t; frame(t); };

  (async function boot() {
    setState('landing');
    await asc.ready;
    applyRegion(); asc.resize();
    try { await setDemo(); } catch (e) { console.warn('demo image failed', e); }
    window.__ready = true;
    if (!CAPTURE) {
      const loop = ts => { frame(ts / 1000); requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
      const u = Q.get('u');
      if (u) { $('handle').value = u.replace(/^@/, ''); submitHandle(u); }
      else pickTab('handle');
    }
  })();
})();
