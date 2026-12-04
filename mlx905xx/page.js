// MLX90514 / MLX90520 page (docs/mio-site-plan.md §5.3; device: docs/mlx905xx-webui-spec.md in the mio-90520 repo).
// mount() runs on every visit (soft navigation loads this module once); it returns the cleanup. Check communication
// and the console are wired by mio.js and <mio-scpi-console>.
//
// Step 1 (read-only): device type + configuration, frame stream with the decoded angle in all units (spec §6.1),
// fail-safe state (§8), link counters (§5), live registers (§9), noise histogram (§6.2), 3D rotor (§7).

import { Chip, Config, Frames, Decoder, FRAME, STATES, decodeLive, detectCrcInit, lineResiduals, hex } from './chip.js';
import { NoiseWindow, drawHistogram } from './hist.js';
import { angleUnits, bitsText, lsbArcsec, lsbMicrorad } from './units.js';

const REG_PERIOD_MS = 250;  // live registers between bursts (spec §9: 5–10 Hz is cheap)
const UI_PERIOD_MS = 100;
const HIST_PERIOD_MS = 250;
const RATE_TAU_MS = 100;  // speed estimate for the 3D view (smoothing time constant)
const HOLD_MS = 500;        // keep a non-OK state visible ≥ 0.5 s (spec §8)
const store = {
  get(k, d) { try { const v = localStorage.getItem('mio.x5.' + k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mio.x5.' + k, v); } catch { /* storage off */ } },
};

export function mount({ root, link }) {
  const $ = (k) => root.querySelector(`[data-x5="${k}"]`);
  const el = Object.fromEntries(['state', 'start', 'stop', 'off', 'msg', 'device', 'errors', 'checks', 'deg', 'dms', 'lsb',
    'rad', 'mrad', 'sector', 'live', 'view', 'view-msg', 'view-reset', 'carrier', 'reverse', 'tracks', 'log', 'hist-mode',
    'hist', 'stats', 'counters', 'stage', 'full', 'full-exit', 'full-reset', 'hud-state', 'hud-deg', 'hud-units'].map((k) => [k, $(k)]));
  const noise = new NoiseWindow();
  noise.seconds = +store.get('win', '10') === 5 ? 5 : 10;
  el.log.checked = store.get('log', '0') === '1';
  el.reverse.checked = store.get('reverse', '0') === '1';

  let alive = true;
  let run = null;        // the running acquisition, or null
  let view = null;       // the 3D view, once loaded
  let cfg = null;
  const S = blankStats();

  // ---- 3D view (lazy: three.js only loads on this page; the page works without WebGL)
  // In the board bundle (board page, e.g. iPhone; docs/mio-site-plan.md §15) it comes from the bundle's embedded files
  // (assemble_site.py BUNDLE_FILES), so it also works with no internet next to the board link.
  const B = location.protocol === 'http:' ? window.__MIO_BUNDLE__ : null;
  (async () => (B ? import(bundledUrl(B.files, 'mlx905xx/view3d.js')) : import('./view3d.js')))()
    .then((m) => (alive ? m.create(el.view, B ? { model: async (f) => bundledBinary(B.files, 'mlx905xx/model/' + f) } : {}) : null))
    .then((v) => {
    if (!v) return;
    if (!alive) { v.dispose(); return; }
    view = v;
    el['view-msg'].hidden = true;
    view.setCarrier(el.carrier.checked);
    if (cfg) applyModel(cfg);
  }).catch((e) => { el['view-msg'].textContent = '3D view not available: ' + e.message; console.error(e); });
  el['view-reset'].addEventListener('click', () => view && view.resetView());
  el['full-reset'].addEventListener('click', () => view && view.resetView());

  // ---- full screen 3D view, with the angle on top. The Fullscreen API where the browser has it for any element;
  // iPhone Safari only has it for video, so the stage is also pinned over the page with CSS (.x5-full) everywhere.
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  function enterFull() {
    el.stage.classList.add('x5-full');
    document.documentElement.classList.add('x5-noscroll');
    const req = el.stage.requestFullscreen || el.stage.webkitRequestFullscreen;
    if (req) { try { Promise.resolve(req.call(el.stage, { navigationUI: 'hide' })).catch(() => {}); } catch { /* CSS only */ } }
    el['full-exit'].focus({ preventScroll: true });
  }
  function exitFull() {
    if (!el.stage.classList.contains('x5-full')) return;
    el.stage.classList.remove('x5-full');
    document.documentElement.classList.remove('x5-noscroll');
    if (fsEl() === el.stage) (document.exitFullscreen || document.webkitExitFullscreen).call(document)?.catch?.(() => {});
    el.full.focus({ preventScroll: true });
  }
  const onFsChange = () => { if (!fsEl() && el.stage.classList.contains('x5-full')) exitFull(); };  // Esc / back in real full screen
  const onKey = (e) => { if (e.key === 'Escape') exitFull(); };
  el.full.addEventListener('click', enterFull);
  el['full-exit'].addEventListener('click', exitFull);
  document.addEventListener('fullscreenchange', onFsChange);
  document.addEventListener('webkitfullscreenchange', onFsChange);
  document.addEventListener('keydown', onKey);
  el.carrier.addEventListener('change', () => view && view.setCarrier(el.carrier.checked));
  el.reverse.addEventListener('change', () => store.set('reverse', el.reverse.checked ? '1' : '0'));
  function applyModel(c) {
    if (!view) return;
    view.setPartNumber(c.name);
    if (!c.notConfigured && c.vdp && c.vds) view.setTracks(c.vdp, c.vds);  // outer = master, inner = nonius (spec §7)
    el.tracks.textContent = c.notConfigured ? 'tracks: not configured (2/1/1)' : `tracks ${c.vdp} / ${c.vds}`;
  }

  // ---- histogram controls
  const winBtns = root.querySelectorAll('[data-x5-win]');
  const showWin = () => winBtns.forEach((b) => b.setAttribute('aria-pressed', String(+b.dataset.x5Win === noise.seconds)));
  showWin();
  winBtns.forEach((b) => b.addEventListener('click', () => { noise.seconds = +b.dataset.x5Win; store.set('win', b.dataset.x5Win); showWin(); drawHist(); }));
  el.log.addEventListener('change', () => { store.set('log', el.log.checked ? '1' : '0'); drawHist(); });

  // ---- buttons
  const msg = (text, err) => { el.msg.textContent = text; el.msg.toggleAttribute('data-err', !!err); };
  function controls() {
    const ready = link.state === 'ready';
    el.start.disabled = !ready || !!run;
    el.stop.disabled = !run;
    el.off.disabled = !ready || !!run;
    if (!ready && !run) msg(link.state === 'connecting' ? 'Connecting…' : 'Connect the Melexis IO board, then press Start.');
    else if (ready && !run && el.msg.textContent.startsWith('Connect')) msg('Press Start to read the sensor.');
  }
  el.start.addEventListener('click', () => start());
  el.stop.addEventListener('click', () => stop());
  el.off.addEventListener('click', async () => {
    if (cfg && cfg.diffs().length && !confirmOff()) return;
    try { await new Chip(link).powerOff(); msg('Sensor power off (:VDD:OFF). RAM changes are gone; Start powers it again.'); setState('idle', 'Off'); } catch (e) { msg(e.message, true); }
  });
  // RAM ≠ EEPROM: a power-off loses those changes (spec §13.6). A plain in-page notice, not a browser dialog.
  let offArmed = 0;
  function confirmOff() {
    if (Date.now() - offArmed < 5000) return true;
    offArmed = Date.now();
    msg('RAM changes are not saved in the EEPROM and are lost at power-off. Press "Sensor power off" again to confirm.', true);
    return false;
  }

  const offState = link.on('state', () => {
    if (link.state !== 'ready' && run) stop('Connection lost.');
    controls();
  });
  controls();

  // ---- acquisition
  async function start() {
    if (run) return;
    const r = run = { stop: false };
    Object.assign(S, blankStats());
    noise.clear();
    controls();
    setState('idle', 'Starting…');
    const chip = new Chip(link);
    try {
      msg('Powering the sensor and reading its configuration…');
      const { wasOn, state } = await chip.connect();
      cfg = await Config.read(chip);
      if (r.stop) return;
      // Just powered by us: the sensor must have copied its EEPROM to RAM. If not (a supply dip during start-up, seen
      // on an iPhone 2026-12-03: RAM VDP 1 / VDS 0 against EEPROM 32 / 5), power-cycle it once and read again.
      const notes = [];
      let failed = null;
      const first = wasOn ? null : cfg.loadProblem(state);
      if (first) {
        msg(`The sensor did not start cleanly (${first}); power-cycling it once…`, true);
        const state2 = await chip.powerCycle();
        cfg = await Config.read(chip);
        if (r.stop) return;
        failed = cfg.loadProblem(state2);
        if (!failed) notes.push(['info', `The first power-up did not load the EEPROM (${first}); the page power-cycled the sensor once.`]);
      }
      showConfig(cfg, notes);
      applyModel(cfg);
      if (failed) {
        msg(`The sensor did not load its EEPROM after power-up, also not after a power cycle (${failed}). `
          + 'Check its supply: the board passes the 5 V of the USB port (phone or computer) to the sensor. Live registers only.', true);
        await loop(chip, r, false);
        return;
      }
      const block = cfg.frameBlockers();
      if (block.length) {
        // The sensor was already on and its RAM differs: if the EEPROM configuration would decode, a power cycle reloads it.
        const reload = wasOn && cfg.diffs().length && !cfg.frameBlockers('ee').length
          ? ' The EEPROM configuration can be decoded: press "Sensor power off", then Start, to reload it.' : '';
        msg('This configuration cannot be decoded from frames; it needs ' + block.join('; ') + '. Live registers only.' + reload, true);
        await loop(chip, r, false);
        return;
      }
      msg(`Reading frames (${Math.floor((chip.maxTransfer - 1) / FRAME)} per read).`);
      await loop(chip, r, true);
    } catch (e) {
      console.error(e);
      if (!r.stop) { msg(e.message, true); setState('link', 'LINK ERROR'); }
    } finally {
      if (run === r) run = null;
      controls();
    }
  }
  function stop(why) {
    if (!run) return;
    run.stop = true;
    run = null;
    setState('idle', 'Stopped');
    if (why) msg(why, true); else msg('Stopped. The sensor stays powered.');
    controls();
  }

  async function loop(chip, r, withFrames) {
    const nbytes = Math.floor((chip.maxTransfer - 1) / FRAME) * FRAME;
    let fr = null, dec = null;
    if (withFrames) {
      const first = await chip.frameBurst(nbytes);
      fr = new Frames(cfg, detectCrcInit(first.data, cfg));
      dec = new Decoder(cfg);
      S.rev = cfg.rev;
    }
    let tReg = 0, last = null, cum = 0, shown = 'OK', shownUntil = 0;
    let prevT = null, prevCum = 0, rate = 0;  // counts/s, for the 3D view
    const fpsWin = [];
    while (!r.stop && alive) {
      const now = performance.now();
      if (withFrames) {
        const { echo, data } = await chip.frameBurst(nbytes);
        if (r.stop) break;
        S.reads++;
        if (echo !== 0x00) S.misread++;
        const got = fr.feed(data);
        let status = 'OK';
        if (got.length) {
          const fix0 = dec.nFix;
          const c = dec.counts(got);
          const unwrapped = new Float64Array(c.length);
          for (let i = 0; i < c.length; i++) {
            if (last === null) cum = c[i];
            else cum += ((c[i] - last + 1.5 * S.rev) % S.rev) - S.rev / 2;
            last = c[i];
            unwrapped[i] = cum;
          }
          const anySafe = got.some((f) => f.safe);
          S.secfix += dec.nFix - fix0;
          if (anySafe) {  // fail-safe frames carry no angle: no readout, no histogram, no 3D motion; start over after it
            status = 'SS3'; S.excluded += got.length;
            last = null; prevT = null; rate = 0;
          } else {
            noise.push(now, unwrapped, lineResiduals(unwrapped).res);
            S.counts = last;
            // 3D view: every burst, unwrapped, with the speed, so it turns smoothly at the display rate
            const t = performance.now();
            if (prevT !== null && t > prevT) rate += ((cum - prevCum) / ((t - prevT) / 1000) - rate) * Math.min(1, (t - prevT) / RATE_TAU_MS);
            prevT = t; prevCum = cum;
            if (view) { const k = (360 / S.rev) * (el.reverse.checked ? -1 : 1); view.setMotion(cum * k, rate * k, t); }
          }
          fpsWin.push([now, got.length]);
        } else {  // no valid frame: SS2 or link (spec §8 step 2)
          S.empty++;
          try {
            const st = (await chip.rd(72, 1, 0))[0] & 0xFF;
            status = st === 0x10 ? 'SS2' : 'LINK';
          } catch { status = 'LINK'; }
        }
        Object.assign(S, { ok: fr.nOk, resync: fr.nResync, gap: fr.nGap, safe: fr.nSafe });
        while (fpsWin.length && fpsWin[0][0] < now - 1000) fpsWin.shift();
        S.fps = fpsWin.reduce((a, [, n]) => a + n, 0);
        if (status !== 'OK') { shown = status; shownUntil = now + HOLD_MS; } else if (now >= shownUntil) shown = 'OK';
        S.status = shown;
      }
      if (now - tReg >= REG_PERIOD_MS || !withFrames) {
        tReg = now;
        try { S.liveRegs = decodeLive(await chip.liveRegs(), cfg); } catch (e) { S.liveErr = e.message; }
        if (!withFrames) { S.status = 'LIVE'; await new Promise((res) => setTimeout(res, REG_PERIOD_MS)); }
      }
    }
  }

  // ---- rendering
  function setState(s, text) { el.state.dataset.s = s; el.state.textContent = text; }
  function showConfig(c, notes = []) {
    const [pa, pb] = c.periods;
    el.device.hidden = false;
    el.device.textContent = `${c.name} (DEV_INFO ${hex(c.devInfo, 8)}, analog rev ${hex(c.anaRev, 2)}) · `
      + `master ${c.vdp} / nonius ${c.vds} periods (A ${pa}, B ${pb}, primary ${c.get('VER_CFG') ? 'B' : 'A'}) · `
      + `${c.mode || 'no CVDP/VA'} · ${bitsText(c.rev)} · fAC ${c.fac / 1e6} MHz`;
    const ch = c.checks();
    const diffs = c.diffs();
    if (diffs.length) ch.unshift(['info', 'RAM changes not saved in the EEPROM: ' + diffs.map(([n, v, e]) => `${n} ${e} → ${v}`).join(', ')]);
    ch.unshift(...notes);
    el.checks.hidden = !ch.length;
    el.checks.replaceChildren(...ch.map(([lvl, t]) => { const li = document.createElement('li'); li.dataset.level = lvl; li.textContent = t; return li; }));
  }
  // <dl>: dt/dd pairs; in a .x5-stats list each pair sits in a <div> (allowed in <dl>) so the pairs wrap as units.
  function dl(target, rows) {
    const wrap = target.classList.contains('x5-stats');
    target.replaceChildren(...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = k; dd.textContent = v;
      if (!wrap) return [dt, dd];
      const d = document.createElement('div'); d.append(dt, dd); return [d];
    }));
  }
  function render() {
    if (!alive) return;
    if (run || S.reads) {
      const st = { OK: ['ok', 'OK'], SS3: ['safe', 'FAIL SAFE (SS3)'], SS2: ['safe', 'FAIL SAFE (SS2)'], LINK: ['link', 'LINK ERROR'], LIVE: ['ok', 'Live registers'] }[S.status];
      if (run && st) setState(...st);
      if (view) view.setFailSafe(run && (S.status === 'SS2' || S.status === 'SS3'));
    }
    const d = S.liveRegs;
    el.errors.hidden = !(d && d.errors.length);
    if (d) el.errors.textContent = d.errors.join(', ');
    // The angle only while the sensor is OK (fail-safe or link error: no valid angle, so none is shown)
    const noAngle = { SS3: 'No angle: the sensor is in fail-safe (SS3).', SS2: 'No angle: the sensor is in fail-safe (SS2).',
      LINK: 'No angle: link error.' }[S.status];
    if (S.counts !== null && S.rev && !noAngle) {
      const u = angleUnits(S.counts, S.rev);
      el.deg.textContent = u.deg; el.dms.textContent = u.dms; el.lsb.textContent = u.lsb; el.rad.textContent = u.rad; el.mrad.textContent = u.mrad;
      el.sector.textContent = `sector ${Math.floor(S.counts / 65536)} · PA ${S.counts % 65536}`;
      el['hud-deg'].textContent = u.deg;
      el['hud-units'].textContent = [u.dms, u.lsb, u.rad, u.mrad].join('\n');
    } else if (noAngle) {
      for (const k of ['deg', 'dms', 'lsb', 'rad', 'mrad', 'hud-deg']) el[k].textContent = '–';
      el.sector.textContent = noAngle;
      el['hud-units'].textContent = noAngle;
    }
    el['hud-state'].dataset.s = el.state.dataset.s;
    el['hud-state'].textContent = el.state.textContent;
    if (d) {
      const [pa, pb] = cfg ? cfg.periods : [0, 0];
      dl(el.live, [
        ['STATE', `${hex(d.state, 2)} ${STATES[d.state] || '?'}`],
        ['speed', `A ${d.rpm[0].toFixed(1)} rpm · B ${d.rpm[1].toFixed(1)} rpm`],
        ['AGC', `A ${d.agc[0]} · B ${d.agc[1]}`],
        ['AMP', `A ${d.amp[0]} · B ${d.amp[1]}`],
        ['SSI', `A ${d.ssi[0]} · B ${d.ssi[1]}`],
        ['VRES', (d.vres > 0 ? '+' : '') + d.vres],
        ['TEMP', d.tempC.toFixed(1) + ' °C'],
        ['periods', `A ${pa} · B ${pb}`],
      ]);
    }
    dl(el.counters, [
      ['frames/s', String(S.fps)], ['valid frames', String(S.ok)], ['reads', String(S.reads)],
      ['resync', String(S.resync)], ['RC gaps', String(S.gap)], ['safe frames', String(S.safe)],
      ['no valid frame', String(S.empty)], ['cmd echo ≠ 00', String(S.misread)], ['sector fixes', String(S.secfix)],
    ]);
  }
  function drawHist() {
    if (!alive) return;
    const st = noise.stats();
    const rev = S.rev || 2097152;
    drawHistogram(el.hist, st, { log: el.log.checked, lsbArcsec: lsbArcsec(rev) });
    if (!st) { el['hist-mode'].textContent = run ? 'Collecting…' : 'Start the sensor to see the noise.'; el.stats.replaceChildren(); return; }
    const secs = noise.chunks.length ? ((noise.chunks.at(-1).t - noise.chunks[0].t) / 1000).toFixed(1) : '0';
    el['hist-mode'].textContent = st.mode === 'rest'
      ? `At rest: angle minus its mean, last ${secs} s (window ${noise.seconds} s).`
      : `Turning, detrended: residual of a straight-line fit per read, last ${secs} s (window ${noise.seconds} s).`;
    const sig = st.sigma;
    const rows = [
      ['n', String(st.n)],
      ['σ', `${sig.toFixed(2)} LSB · ${(sig * lsbArcsec(rev)).toFixed(2)}″ · ${(sig * lsbMicrorad(rev)).toFixed(1)} µrad`],
      ['peak-to-peak', `${st.pp.toFixed(0)} LSB · ${(st.pp * lsbArcsec(rev)).toFixed(1)}″`],
      ['effective bits', sig > 0 ? Math.log2(rev / sig).toFixed(1) : '–'],
    ];
    if (st.mode === 'rest') rows.splice(1, 0, ['mean', angleUnits(((Math.round(st.mean) % rev) + rev) % rev, rev).deg]);
    if (S.excluded) rows.push(['left out (safe state)', String(S.excluded)]);
    dl(el.stats, rows);
  }
  const tUi = setInterval(render, UI_PERIOD_MS);
  const tHist = setInterval(drawHist, HIST_PERIOD_MS);
  render(); drawHist();

  return () => {
    alive = false;
    if (run) run.stop = true;
    run = null;
    clearInterval(tUi); clearInterval(tHist);
    exitFull();
    document.removeEventListener('fullscreenchange', onFsChange);
    document.removeEventListener('webkitfullscreenchange', onFsChange);
    document.removeEventListener('keydown', onKey);
    offState();
    if (view) view.dispose();
  };
}

// Board bundle: an embedded ES module as a blob: URL, its relative imports (from './x.js', import('../y.js')) rewritten
// to the blob: URLs of those embedded files, dependencies first. Cached for the document (soft navigation reuses them).
const blobUrls = new Map();
const relPath = (from, rel) => {  // 'mlx905xx/view3d.js' + '../vendor/three/x.js' → 'vendor/three/x.js'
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

function blankStats() {
  return { status: 'OK', counts: null, rev: 0, fps: 0, ok: 0, reads: 0, resync: 0, gap: 0, safe: 0, empty: 0, misread: 0, secfix: 0, excluded: 0, liveRegs: null, liveErr: '' };
}
