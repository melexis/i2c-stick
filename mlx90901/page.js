// MLX90901 page (docs/mio-site-plan.md §5.3): the trophy-hand demo in the browser. mount() runs on every visit (soft
// navigation loads this module once); it returns the cleanup. Check communication and the console are wired by mio.js
// and <mio-scpi-console>.
//
// As the Python demo (mlx90901-trophy-hand-demo.py): per frame Start Measurement, a short pause, Read Measurement;
// localization + force vector, the demo's axis mapping (x = L[1], y = L[0], Fx = −F[1], Fy = −F[0], Fz = F[2]),
// its Kalman filters, and the force shown from |F| ≥ 0.5 N. The 3D view (view3d.js) draws it on the trophy.

import { Sensor, Kalman, LinkError } from './sensor.js';

// Pacing (bench 2026-12-03, F446 + KB2040). The module makes a new frame at most every ~4 ms: a Start sooner than that
// after the previous one gives the old frame again. Reading too soon after a Start (≤ ~1 ms, or Starts < 4 ms apart)
// hung the module 4 times until a power cycle; SM, 3 ms, RM never failed (9.7 h overnight and every page run). So:
// RM WAIT_MS after its Start, and Starts never less than PERIOD_MS apart. ~170–190 new frames/s.
const PERIOD_MS = 4.3;
const WAIT_MS = 3;
const SHOW_N = 0.5;          // the demo's threshold: below it nothing touches the fingertip
const UI_PERIOD_MS = 50;
const MAX_BAD = 20;          // consecutive bad replies before the run stops
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get(k, d) { try { const v = localStorage.getItem('mio.x9.' + k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mio.x9.' + k, v); } catch { /* storage off */ } },
};

export function mount({ root, link }) {
  const $ = (k) => root.querySelector(`[data-x9="${k}"]`);
  const el = Object.fromEntries(['state', 'start', 'stop', 'tare', 'msg', 'mag', 'fx', 'fy', 'fz', 'x', 'y',
    'view', 'view-msg', 'view-reset', 'stage', 'full', 'full-exit', 'full-reset', 'full-tare', 'hud-state', 'hud-mag',
    'hud-vals', 'scale', 'scale-out', 'counters'].map((k) => [k, $(k)]));

  let alive = true;
  let run = null;        // the running acquisition, or null
  let view = null;       // the 3D view, once loaded
  const S = blank();
  const F = { x: new Kalman(0.05, 0.5), y: new Kalman(0.05, 0.5), fx: new Kalman(0.1, 0.5), fy: new Kalman(0.1, 0.5), fz: new Kalman(0.1, 0.5) };

  // ---- 3D view (lazy: three.js only loads on this page; the page works without WebGL). In the board bundle (board
  // page, e.g. iPhone; docs/mio-site-plan.md §15) it comes from the bundle's embedded files (assemble_site.py
  // BUNDLE_FILES), so it also works with no internet next to the board link.
  const B = location.protocol === 'http:' ? window.__MIO_BUNDLE__ : null;
  (async () => (B ? import(bundledUrl(B.files, 'mlx90901/view3d.js')) : import('./view3d.js')))()
    .then((m) => (alive ? m.create(el.view, B ? { model: async (f) => bundledBinary(B.files, 'mlx90901/model/' + f) } : {}) : null))
    .then((v) => {
      if (!v) return;
      if (!alive) { v.dispose(); return; }
      view = v;
      el['view-msg'].hidden = true;
      view.setScale(+el.scale.value);
    }).catch((e) => { el['view-msg'].textContent = '3D view not available: ' + e.message; console.error(e); });
  el['view-reset'].addEventListener('click', () => view && view.resetView());
  el['full-reset'].addEventListener('click', () => view && view.resetView());

  el.scale.value = store.get('scale', '3');
  const showScale = () => { el['scale-out'].textContent = `${(+el.scale.value).toFixed(1)} mm/N`; if (view) view.setScale(+el.scale.value); };
  showScale();
  el.scale.addEventListener('input', () => { store.set('scale', el.scale.value); showScale(); });

  // ---- full screen 3D view with the force on top (as the angle-sensor page: Fullscreen API where there is one, and the
  // stage pinned over the page with CSS everywhere, since iPhone Safari has the API for video only)
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  function enterFull() {
    el.stage.classList.add('x9-full');
    document.documentElement.classList.add('x9-noscroll');
    const req = el.stage.requestFullscreen || el.stage.webkitRequestFullscreen;
    if (req) { try { Promise.resolve(req.call(el.stage, { navigationUI: 'hide' })).catch(() => {}); } catch { /* CSS only */ } }
    el['full-exit'].focus({ preventScroll: true });
  }
  function exitFull() {
    if (!el.stage.classList.contains('x9-full')) return;
    el.stage.classList.remove('x9-full');
    document.documentElement.classList.remove('x9-noscroll');
    if (fsEl() === el.stage) (document.exitFullscreen || document.webkitExitFullscreen).call(document)?.catch?.(() => {});
    el.full.focus({ preventScroll: true });
  }
  const onFsChange = () => { if (!fsEl() && el.stage.classList.contains('x9-full')) exitFull(); };
  const onKey = (e) => { if (e.key === 'Escape') exitFull(); };
  el.full.addEventListener('click', enterFull);
  el['full-exit'].addEventListener('click', exitFull);
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  document.addEventListener('keydown', onKey);

  // ---- buttons
  const msg = (text, err) => { el.msg.textContent = text; el.msg.toggleAttribute('data-err', !!err); };
  function controls() {
    const ready = link.state === 'ready';
    el.start.disabled = !ready || !!run;
    el.stop.disabled = !run;
    el.tare.disabled = el['full-tare'].disabled = !run;
    if (!ready && !run) msg(link.state === 'connecting' ? 'Connecting…' : 'Connect the Melexis IO board, then press Start.');
    else if (ready && !run && el.msg.textContent.startsWith('Connect')) msg('Press Start to read the sensor.');
  }
  el.start.addEventListener('click', () => start());
  el.stop.addEventListener('click', () => stop());
  const tare = () => { if (run) run.tare = true; };
  el.tare.addEventListener('click', tare);
  el['full-tare'].addEventListener('click', tare);
  const offState = link.on('state', () => {
    if (link.state !== 'ready' && run) stop('Connection lost.');
    controls();
  });
  controls();

  // ---- acquisition
  async function start() {
    if (run) return;
    // Tare at Start (untared, the module's zero is off by ~0.7 N, above SHOW_N). Overnight bench 2026-12-01: after one
    // tare the zero drifted ≤ 0.06 N in 9.7 h; a firm press leaves up to ~0.2 N for a minute, so SHOW_N stays 0.5 N.
    const r = run = { stop: false, tare: 'start' };
    Object.assign(S, blank());
    controls();
    setState('idle', 'Starting…');
    const sensor = new Sensor(link);
    try {
      msg('Looking for the MLX90901…');
      await sensor.connect();
      if (r.stop) return;
      await loop(sensor, r);
    } catch (e) {
      console.error(e);
      if (!r.stop) { msg(e.message, true); setState('link', 'LINK ERROR'); }
    } finally {
      if (run === r) run = null;
      if (view) view.setForce(null);
      controls();
    }
  }
  function stop(why) {
    if (!run) return;
    run.stop = true;
    run = null;
    setState('idle', 'Stopped');
    if (why) msg(why, true); else msg('Stopped.');
    if (view) view.setForce(null);
    controls();
  }

  async function loop(sensor, r) {
    let last = -1, bad = 0, touching = false, nextStart = 0;
    const fpsWin = [];
    while (!r.stop && alive) {
      if (r.tare) {
        const atStart = r.tare === 'start';
        r.tare = false;
        try {
          await sensor.tare();
          for (const k of ['fx', 'fy', 'fz']) F[k].reset(0);
          S.tares++;
          msg(atStart ? 'Reading. Tared at Start; if something touched the fingertip then, press Tare.' : 'Tared.');
        } catch (e) { msg('Tare failed: ' + e.message, true); }
      }
      let m;
      try {
        // never sooner: setTimeout drops fractions of a ms (0.7 → 0), so round up and check again
        for (let early; (early = nextStart - performance.now()) > 0;) await sleep(Math.ceil(early));
        nextStart = performance.now() + PERIOD_MS;
        await sensor.start();
        await sleep(WAIT_MS);
        m = await sensor.read();
        bad = 0;
      } catch (e) {
        if (!(e instanceof LinkError) || r.stop) throw e;
        S.bad++;
        S.lastErr = e.message;
        if (++bad >= MAX_BAD) throw new LinkError(`${MAX_BAD} bad replies in a row; last: ${e.message}`);
        continue;
      }
      if (r.stop) break;
      S.status = m.status;
      if (m.count === last) { S.stale++; continue; }
      last = m.count;
      S.frames++;
      const now = performance.now();
      fpsWin.push(now);
      while (fpsWin[0] < now - 1000) fpsWin.shift();
      S.fps = fpsWin.length;
      // the demo's mapping and filters
      const raw = { x: m.l[1], y: m.l[0], fx: -m.f[1], fy: -m.f[0], fz: m.f[2] };
      const v = {};
      for (const k of ['fx', 'fy', 'fz']) v[k] = F[k].update(raw[k]);
      const mag = Math.hypot(v.fx, v.fy, v.fz);
      const on = mag >= SHOW_N;
      if (on && !touching) { F.x.reset(raw.x); F.y.reset(raw.y); }  // a new touch: no slide in from the last one
      touching = on;
      v.x = F.x.update(raw.x);
      v.y = F.y.update(raw.y);
      Object.assign(S, { v, mag, on });
      if (view) view.setForce({ on, ...v });
    }
  }

  // ---- rendering
  // Live text is selectable: it is only rewritten when it changes, and not at all while the user drag-selects (mouse
  // down outside the 3D view) or while a selection touches it (rewriting a text node drops the selection in it), so
  // selected values hold still until the selection is cleared.
  let selecting = false, selRange = null;
  const onDown = (e) => { if (e.button === 0 && !e.target.closest('canvas, button, input, select')) selecting = true; };
  const onUp = () => { selecting = false; };
  root.addEventListener('pointerdown', onDown);
  for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, onUp);
  window.addEventListener('blur', onUp);
  const held = (node) => selecting || (selRange !== null && selRange.intersectsNode(node));
  function put(node, text) { if (node.textContent !== text && !held(node)) node.textContent = text; }
  function setState(s, text, live = false) {  // live: from render(), held like the values; else a one-shot change
    el.state.dataset.s = s;
    if (live) put(el.state, text); else if (el.state.textContent !== text) el.state.textContent = text;
  }
  const fmt = (n, d = 2) => (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(d);
  function dl(target, rows) {  // <div><dt>key</dt><dd>value</dd></div> per row; rebuilt only when the keys change
    const keys = rows.map(([k]) => k).join('\n');
    if (target.dataset.keys !== keys) {
      if (held(target)) return;
      target.replaceChildren(...rows.map(([k]) => {
        const d = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
        dt.textContent = k; d.append(dt, dd); return d;
      }));
      target.dataset.keys = keys;
    }
    rows.forEach(([, val], i) => put(target.children[i].lastChild, val));
  }
  function render() {
    if (!alive) return;
    const sel = getSelection();
    selRange = sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    const v = S.v;
    if (run && S.frames) setState(S.on ? 'ok' : 'idle', S.on ? 'Touch' : 'Reading', true);
    if (v) {
      put(el.mag, S.mag.toFixed(2));
      put(el.fx, fmt(v.fx) + ' N'); put(el.fy, fmt(v.fy) + ' N'); put(el.fz, fmt(v.fz) + ' N');
      put(el.x, S.on ? fmt(v.x) + ' mm' : '–');
      put(el.y, S.on ? fmt(v.y) + ' mm' : '–');
      put(el['hud-mag'], S.mag.toFixed(2) + ' N');
      put(el['hud-vals'], `Fz ${fmt(v.fz)}  Fx ${fmt(v.fx)}  Fy ${fmt(v.fy)} N` + (S.on ? `\nx ${fmt(v.x, 1)}  y ${fmt(v.y, 1)} mm` : ''));
    }
    el['hud-state'].dataset.s = el.state.dataset.s;
    put(el['hud-state'], el.state.textContent);
    dl(el.counters, [
      ['frames/s', String(S.fps)], ['frames', String(S.frames)], ['same frame again', String(S.stale)],
      ['bad replies', String(S.bad)], ['tares', String(S.tares)],
      ['status', S.status === null ? '–' : '0x' + S.status.toString(16).padStart(2, '0')],
      ...(S.lastErr ? [['last error', S.lastErr]] : []),
    ]);
  }
  const tUi = setInterval(render, UI_PERIOD_MS);
  render();

  return () => {
    alive = false;
    if (run) run.stop = true;
    run = null;
    clearInterval(tUi);
    root.removeEventListener('pointerdown', onDown);
    for (const t of ['pointerup', 'pointercancel']) document.removeEventListener(t, onUp);
    window.removeEventListener('blur', onUp);
    exitFull();
    document.removeEventListener('fullscreenchange', onFsChange);
    document.removeEventListener('webkitfullscreenchange', onFsChange);
    document.removeEventListener('keydown', onKey);
    offState();
    if (view) view.dispose();
  };
}

function blank() {
  return { v: null, mag: 0, on: false, fps: 0, frames: 0, stale: 0, bad: 0, tares: 0, status: null, lastErr: '' };
}

// Board bundle: an embedded ES module as a blob: URL, its relative imports (from './x.js', import('../y.js')) rewritten
// to the blob: URLs of those embedded files, dependencies first. Same as the angle-sensor page; cached per document.
const blobUrls = new Map();
const relPath = (from, rel) => {
  const parts = from.split('/').slice(0, -1);
  for (const seg of rel.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); }
  return parts.join('/');
};
function bundledUrl(files, path) {
  if (blobUrls.has(path)) return blobUrls.get(path);
  const f = files && files[path];
  if (!f || typeof f.text !== 'string') throw new Error(`${path} is not in this copy of the pages`);
  const src = f.text.replace(/(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.\.?\/[^'"]+)\2/g,
    (m, pre, q, rel) => pre + q + bundledUrl(files, relPath(path, rel)) + q);
  const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
  blobUrls.set(path, url);
  return url;
}
function bundledBinary(files, path) {
  const f = files && files[path];
  if (!f || typeof f.b64 !== 'string') throw new Error(`${path} is not in this copy of the pages`);
  const s = atob(f.b64), a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i);
  return a.buffer;
}
