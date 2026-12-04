// mio.js: the shell of every /mio page (docs/mio-site-plan.md §4.2).
//   - fills <header data-mio-bar> with the Royal Blue navbar: wordmark, board, firmware, status dot, Connect;
//   - soft navigation: a click on a link to another /mio page fetches it and swaps in its <main data-mio-page>
//     (and <title>, new stylesheets), without reloading the document, so the serial port stays open;
//   - mounts the page: import(<data-mio-page>) and mount({root, link}), whose return value runs on leave;
//   - wires <button data-mio-ping> (Check communication) and registers <mio-scpi-console>.
// Any failure (fetch, no data-mio-page) falls back to a normal navigation; mio.link then reopens the board.
//
// Board bundle (plan §15): on the board page (melexisio.local) the whole site is one file (board/index.html, built by
// assemble_site.py), shown by the board loader from the board origin's IndexedDB. There window.__MIO_BUNDLE__ holds the
// pages ({path: {title, main}}), the page modules, images as data: URIs and boards.json; pages come from that table,
// not from fetch(). The bundle checks its own site for a newer version (uiBase) and stores it for the next start.
// iPhone / iPad (no transport on the https site): Connect opens the board page and hands it the bundle (window.open
// + postMessage only: the https site never sends a plain http or ws request).
import { link } from './mio-link.js';
import './mio-console.js';

const ROOT = new URL('../', import.meta.url);
const SECURE_SITE = location.protocol === 'https:' || location.hostname === 'localhost';
const B = (location.protocol === 'http:' && window.__MIO_BUNDLE__) || null;
const asset = (p) => (B && B.assets[p]) || new URL(p, ROOT).pathname;
// The board page (USB Ethernet). melexisio(-xxxx).local since 2.1.0; phone-poc / kb2040 for older firmware.
const BOARD_URL = 'http://melexisio.local/';
const BOARD_ORIGIN = /^http:\/\/((melexisio|phone-poc|kb2040)(-[0-9a-f]{4})?\.local|192\.168\.7\d?\.1)$/;
let shellNote = '';  // a hint of the shell itself (board page opened), shown when the link has no error
let renderBar = () => {};  // redraws the navbar (set by buildBar)

// Install as an app (offline). Chromium (desktop, Android) on the https site: its own install prompt
// (beforeinstallprompt). Safari has no prompt: the steps, on the board page only (iPhone: the offline app is the board
// page, docs/iphone-offline-ui.md §3.3; from an installed https app the board link opens in an overlay). Hidden in an
// installed app and where the browser can't install (Firefox).
const UA = navigator.userAgent;
const IS_IOS = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_MAC_SAFARI = !IS_IOS && /Macintosh/.test(UA) && /Safari\//.test(UA) && !/Chrome|Chromium|Edg|Firefox|OPR/.test(UA);
const STANDALONE = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
let installEvt = null;
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; renderBar(); });
addEventListener('appinstalled', () => { installEvt = null; renderBar(); });
const INSTALL_STEPS = {
  ios: 'Tap Share (the square with the arrow), then Add to Home Screen. Open the new icon once with the board plugged in and internet on; after that it also works in airplane mode.',
  mac: 'In Safari: File → Add to Dock. Open the new app once with the board plugged in and internet on; after that it also works without internet.',
};
function installMode() {
  if (STANDALONE) return null;
  if (installEvt) return 'prompt';
  if (!B) return null;  // Safari: on the board page only
  return IS_IOS ? 'ios' : IS_MAC_SAFARI ? 'mac' : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Navbar (outside <main>: survives soft navigation)
// ---------------------------------------------------------------------------------------------------------------
const WORDS = { idle: 'Not connected', connecting: 'Connecting…', ready: 'Connected', lost: 'Connection lost' };
function buildBar() {
  const bar = document.querySelector('header[data-mio-bar]');
  if (!bar) return null;
  bar.classList.add('mio-bar');
  bar.innerHTML = `
    <a class="mio-bar__home" href="${ROOT.pathname}"><img src="${asset('img/wordmark-white.svg')}" alt="Melexis IO: all products" width="112" height="32"></a>
    <div class="mio-bar__status" role="status">
      <span class="mio-bar__board"></span>
      <span class="mio-dot" aria-hidden="true"></span><span class="mio-bar__word"></span>
    </div>
    <button type="button" class="mio-btn mio-btn--small mio-bar__install" hidden title="Install as an app (works offline)">
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"
        stroke-linecap="round" stroke-linejoin="round"><path d="M8 2v8M4.5 6.5 8 10l3.5-3.5M2.5 11.5v2h11v-2"/></svg>
      <span>Install</span></button>
    <button type="button" class="mio-btn mio-btn--primary mio-bar__connect">Connect</button>`;
  const notice = document.createElement('div');
  notice.className = 'mio-notice';
  notice.setAttribute('role', 'alert');
  notice.hidden = true;
  notice.innerHTML = '<p class="mio-notice__text"></p><button type="button" class="mio-btn mio-btn--small">Dismiss</button>';
  notice.querySelector('button').onclick = () => { notice.hidden = true; };
  bar.after(notice);
  const tip = document.createElement('div');
  tip.className = 'mio-notice mio-notice--info';
  tip.setAttribute('role', 'status');
  tip.hidden = true;
  tip.innerHTML = '<p class="mio-notice__text"></p><button type="button" class="mio-btn mio-btn--small">Close</button>';
  tip.querySelector('button').onclick = () => { tip.hidden = true; };
  notice.after(tip);
  const inst = bar.querySelector('.mio-bar__install');
  inst.onclick = async () => {
    const m = installMode();
    if (m === 'prompt') {
      const e = installEvt;
      installEvt = null;
      try { await e.prompt(); await e.userChoice; } catch { /* dismissed or not allowed */ }
      render();
      return;
    }
    tip.querySelector('p').textContent = INSTALL_STEPS[m] || '';
    tip.hidden = !tip.hidden;
  };
  const btn = bar.querySelector('.mio-bar__connect');
  btn.onclick = () => {
    if (!link.transport && SECURE_SITE) { openBoard(); render(); return; }  // iPhone, iPad: the board page
    return link.state === 'ready' || link.state === 'connecting' ? link.close() : link.connect();
  };
  if (link.transport === 'ws') btn.hidden = true;  // board page: the WebSocket connects by itself
  const render = () => {
    const s = link.state, id = link.identity;
    bar.querySelector('.mio-dot').dataset.state = s;
    bar.querySelector('.mio-bar__word').textContent = WORDS[s] || s;
    bar.querySelector('.mio-bar__board').textContent = s === 'ready' && id
      ? [id.boardName || id.board || id.model, id.version].filter(Boolean).join(' · ') : '';
    btn.textContent = s === 'ready' || s === 'connecting' ? 'Disconnect' : 'Connect';
    btn.classList.toggle('mio-btn--primary', !(s === 'ready' || s === 'connecting'));
    inst.hidden = !installMode();
    if (inst.hidden) tip.hidden = true;
    notice.querySelector('p').textContent = link.error || shellNote;
    notice.hidden = !(link.error || shellNote);
  };
  link.on('state', render);
  renderBar = render;
  render();
  return bar;
}

// ---------------------------------------------------------------------------------------------------------------
// Check communication: *IDN? and :SYSTem:BOARD?, identity and round-trip time
// ---------------------------------------------------------------------------------------------------------------
function wirePing(root) {
  const offs = [];
  for (const btn of root.querySelectorAll('button[data-mio-ping]')) {
    let out = btn.nextElementSibling;
    if (!out || !out.matches('[data-mio-ping-out]')) {
      out = document.createElement('div');
      out.setAttribute('data-mio-ping-out', '');
      btn.after(out);
    }
    out.classList.add('mio-ping');
    out.setAttribute('aria-live', 'polite');
    const state = () => { btn.disabled = link.state !== 'ready'; };
    btn.onclick = async () => {
      btn.disabled = true;
      out.dataset.result = 'busy';
      out.textContent = 'Asking the board…';
      try {
        const a = await link.scpi('*IDN?');
        const b = await link.scpi(':SYSTem:BOARD?');
        const id = b.status === 'OK' ? b.text.trim().split(',')[0] : '';
        const ok = a.status === 'OK';
        out.dataset.result = ok ? 'ok' : 'err';
        out.replaceChildren(dl([
          ['Result', ok ? 'The board answers.' : `*IDN? answered (${a.status})`],
          ['Identity', a.text.trim() || '—'],
          ['Board', id ? `${id}${link.boardName(id) && link.boardName(id) !== id ? ' (' + link.boardName(id) + ')' : ''}` : `(${b.status}) ${b.text.trim()}`],
          ['Round trip', `*IDN? ${a.ms.toFixed(1)} ms · :SYSTem:BOARD? ${b.ms.toFixed(1)} ms`],
        ]));
      } catch (e) {
        out.dataset.result = 'err';
        out.textContent = e.message === 'not connected' ? 'Not connected: click Connect first.' : `No answer (${e.message}).`;
      } finally { state(); }
    };
    offs.push(link.on('state', state));
    state();
  }
  return () => offs.forEach((off) => off());
}
function dl(rows) {
  const d = document.createElement('dl');
  for (const [k, v] of rows) {
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    if (k === 'Identity' || k === 'Round trip') dd.className = 'mio-mono';
    d.append(dt, dd);
  }
  return d;
}

// ---------------------------------------------------------------------------------------------------------------
// Page mount and soft navigation
// ---------------------------------------------------------------------------------------------------------------
let current = null;  // cleanups of the mounted page
async function mountPage(main, url) {
  const cleanups = [wirePing(main)];
  current = cleanups;
  const src = main.getAttribute('data-mio-page');
  if (!src) return;
  try {
    const href = new URL(src, url);
    const mod = B ? B.modules[href.pathname.slice(ROOT.pathname.length)] : await import(href.href);  // loaded once, mounted on every visit
    if (!mod) throw new Error('not in the bundle');
    if (current !== cleanups) return;  // left already
    const off = typeof mod.mount === 'function' ? mod.mount({ root: main, link }) : null;
    if (typeof off === 'function') cleanups.push(off);
  } catch (e) { console.error('mio: mount of', src, 'failed', e); }
}
function unmountPage() {
  const c = current; current = null;
  if (c) for (const f of c) { try { f(); } catch (e) { console.error(e); } }
}

// A page as a document: fetched, or from the bundle's table ({title, main}).
const bundlePage = (pathname) => B && B.pages[pathname.slice(ROOT.pathname.length)];
function pageDoc(p) {
  const d = new DOMParser().parseFromString('<!doctype html><title></title>' + p.main, 'text/html');
  d.title = p.title;
  return d;
}
async function loadPage(url) {
  if (B) { const p = bundlePage(url.pathname); return p ? pageDoc(p) : null; }
  const r = await fetch(url.href);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return new DOMParser().parseFromString(await r.text(), 'text/html');
}

let navSeq = 0;
let shownPath = location.pathname;
async function navigate(url, push, y) {
  const seq = ++navSeq;
  let doc;
  try { doc = await loadPage(url); } catch { doc = null; }
  if (seq !== navSeq) return;
  const next = doc && doc.querySelector('main[data-mio-page]');
  const cur = document.querySelector('main[data-mio-page]');
  if (!next || !cur) { if (push) location.assign(url.href); else location.reload(); return; }
  if (push) {
    history.replaceState({ mio: 1, y: scrollY }, '');
    history.pushState({ mio: 1, y: 0 }, '', url.href);  // before the swap: relative URLs resolve against it
  }
  shownPath = url.pathname;
  unmountPage();
  for (const l of doc.querySelectorAll('head link[rel~="stylesheet"][href]')) {
    const href = new URL(l.getAttribute('href'), url).href;
    if (![...document.querySelectorAll('link[rel~="stylesheet"]')].some((x) => x.href === href)) {
      const n = document.createElement('link'); n.rel = 'stylesheet'; n.href = href; document.head.append(n);
    }
  }
  document.title = doc.title;
  const main = document.importNode(next, true);
  cur.replaceWith(main);
  scrollTo(0, y || 0);
  const h1 = main.querySelector('h1');
  if (h1) { h1.tabIndex = -1; h1.focus({ preventScroll: true }); }
  mountPage(main, url);
}

function softLink(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download') || a.hasAttribute('data-mio-full')) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith(ROOT.pathname) || !/(\/|\.html)$/.test(url.pathname)) return;
  if (url.pathname === location.pathname && url.search === location.search) { if (url.hash) return; e.preventDefault(); return; }
  e.preventDefault();
  navigate(url, true, 0);
}

// ---------------------------------------------------------------------------------------------------------------
// Start (module scripts run after parsing)
// ---------------------------------------------------------------------------------------------------------------
if (B) {
  // The loader shows the bundle for any page path: render the page of this path (a reload or a Home Screen start on
  // /mlx90901/), or the landing page for an unknown one (and say so in the URL, so relative links resolve).
  let p = bundlePage(location.pathname);
  if (!p) { p = B.pages['']; history.replaceState(null, '', ROOT.pathname); }
  const d = pageDoc(p);
  document.title = d.title;
  document.querySelector('main[data-mio-page]').replaceWith(document.importNode(d.querySelector('main'), true));
}
buildBar();
const first = document.querySelector('main[data-mio-page]');
if (first) {
  // The <head> stays while the URL changes: pin its relative hrefs (icons, stylesheets), or they would resolve
  // against the next page's URL after pushState.
  for (const l of document.head.querySelectorAll('link[href]')) l.setAttribute('href', l.href);
  history.scrollRestoration = 'manual';
  history.replaceState({ mio: 1, y: (history.state && history.state.y) || 0 }, '');
  document.addEventListener('click', softLink);
  addEventListener('popstate', (e) => {
    if (location.pathname === shownPath) return;  // a hash change on the same page
    navigate(new URL(location.href), false, e.state && e.state.y);
  });
  mountPage(first, new URL(location.href));
}
// ---------------------------------------------------------------------------------------------------------------
// iPhone, iPad (https site, no transport): open the board page, hand it the bundle (plan §15.3)
// ---------------------------------------------------------------------------------------------------------------
// The bundle is ~2 MB (3D models), so it is fetched as soon as the page shows on a browser without a transport (it is
// usually ready by the time Connect is tapped) and streamed, and the board tabs waiting for it get mio-progress
// messages. A loader of 2.3.0 or later (mio-ready v 2) waits as long as they come and shows the progress; older
// loaders ignore them and wait 3 s.
let bundleSrc = null;  // {version, html} of board/index.html on this site
const bundleProg = { loaded: 0, total: 0 };
const waiting = new Set();  // [window, origin] of board tabs that asked while the bundle was still on its way
const META_VERSION = /<meta name="mio-ui-version" content="([0-9a-f]{12})">/;
let progAt = 0;
function bundleProgress(loaded, total) {
  Object.assign(bundleProg, { loaded, total });
  if (performance.now() - progAt < 250) return;
  progAt = performance.now();
  for (const tab of waiting) { try { tab[0].postMessage({ type: 'mio-progress', loaded, total }, tab[1]); } catch { waiting.delete(tab); } }
}
let bundleMeta = null;  // board/ui.json: {version, size}; size since 2026-12-04 (the transfer is compressed: no Content-Length)
const bundleInfo = () => bundleMeta || (bundleMeta = fetch(new URL('board/ui.json', ROOT), { cache: 'no-cache' })
  .then((r) => r.json()).catch(() => { bundleMeta = null; return {}; }));
const bundleSource = () => bundleSrc || (bundleSrc = (async () => {
  const total = (await bundleInfo()).size || 0;
  const r = await fetch(new URL('board/index.html', ROOT), { cache: 'no-cache' });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  let html = '';
  if (r.body && window.TextDecoder) {
    const rd = r.body.getReader(), dec = new TextDecoder();
    let n = 0;
    for (;;) {
      const c = await rd.read();
      if (c.done) break;
      n += c.value.length;
      html += dec.decode(c.value, { stream: true });
      bundleProgress(n, total);
    }
    html += dec.decode();
  } else html = await r.text();
  const m = html.match(META_VERSION);
  if (!m) throw new Error('not a board bundle');
  return { version: m[1], html };
})().catch((e) => { bundleSrc = null; throw e; }));
function openBoard() {
  bundleSource().catch(() => {});
  const path = location.pathname.startsWith(ROOT.pathname) ? location.pathname.slice(ROOT.pathname.length) : '';
  const w = window.open(BOARD_URL + path, 'melexisio');  // in the tap handler, so it isn't blocked
  if (!w) { location.href = BOARD_URL + path; return; }  // blocked anyway: plain navigation (stored copy)
  try { w.focus(); } catch { /* the browser decides */ }  // a tab of that name from an earlier visit is reused, maybe in the background
  shellNote = 'Opening the board page (melexisio.local) in another tab…';
  // iPhone Safari does not always bring the tab to the front (2026-12-03, iPhone SE): this page still visible = it stayed
  setTimeout(() => {
    shellNote = document.visibilityState === 'visible'
      ? 'The board page opened in another tab, but this tab stayed in front: tap the tabs button (two squares) and select melexisio.local. '
        + 'If it does not load, plug the board into the USB-C port, wait about 5 s and tap Connect again.'
      : 'The board page (melexisio.local) is open in another tab. If it does not load, plug the board into the USB-C port, wait about 5 s and tap Connect again.';
    renderBar();
  }, 1500);
}
if (!B && SECURE_SITE) {
  // The board loader says "mio-ready" (with the version it has stored) to the page that opened it: answer with the
  // bundle, or mio-same if it has this version (v 2 loaders). Progress first, so it knows the bundle is coming.
  addEventListener('message', async (e) => {
    if (!BOARD_ORIGIN.test(e.origin) || !e.data || e.data.type !== 'mio-ready' || !e.source) return;
    const tab = [e.source, e.origin];
    waiting.add(tab);
    try {
      e.source.postMessage({ type: 'mio-progress', loaded: bundleProg.loaded, total: bundleProg.total }, e.origin);
      // It has this version: say so from ui.json, without waiting for the 2 MB
      const info = await bundleInfo();
      if (e.data.v >= 2 && e.data.have && e.data.have === info.version) {
        waiting.delete(tab);
        e.source.postMessage({ type: 'mio-same', version: info.version }, e.origin);
        console.info(`mio: ${e.origin} has board bundle ${info.version} already`);
        return;
      }
      const u = await bundleSource();
      waiting.delete(tab);
      if (e.data.v >= 2 && e.data.have === u.version) {
        e.source.postMessage({ type: 'mio-same', version: u.version }, e.origin);
        console.info(`mio: ${e.origin} has board bundle ${u.version} already`);
        return;
      }
      e.source.postMessage({ type: 'mio-ui', version: u.version, html: u.html }, e.origin);
      console.info(`mio: board bundle ${u.version} handed to ${e.origin}` + (e.data.have ? ` (it had ${e.data.have})` : ''));
    } catch (err) { waiting.delete(tab); console.error('mio: board bundle handover failed:', err.message); }
  });
  if (!link.transport) setTimeout(() => bundleSource().catch(() => {}), 1000);  // iPhone, iPad: get it ready for Connect
}

// ---------------------------------------------------------------------------------------------------------------
// Board bundle: a newer version on its site (CORS *) is stored for the next start (as the console's uiUpdateCheck)
// ---------------------------------------------------------------------------------------------------------------
function idbPut(rec) {
  return new Promise((r) => {
    try {
      const q = indexedDB.open('mio', 1);  // the board loader's database (firmware-f446/web/loader.html)
      q.onupgradeneeded = () => q.result.createObjectStore('ui');
      q.onerror = q.onblocked = () => r(false);
      q.onsuccess = () => {
        const t = q.result.transaction('ui', 'readwrite');
        t.objectStore('ui').put(rec, 'active');
        t.oncomplete = () => r(true);
        t.onerror = t.onabort = () => r(false);
      };
    } catch { r(false); }
  });
}
async function bundleUpdate() {
  const boot = window.__MIO_BOOT__;  // {source: handoff|stored|pages, version}, set by the loader
  if (!B.uiBase || !boot || boot.source === 'pages') return;  // just fetched, or a local build (no site to ask)
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 8000);
  try {
    const j = await (await fetch(B.uiBase + 'ui.json?t=' + Date.now(), { signal: ac.signal })).json();
    if (!j.version || j.version === B.version) return;
    const r = await fetch(B.uiBase + 'index.html?v=' + encodeURIComponent(j.version), { signal: ac.signal });
    if (!r.ok) return;
    const html = await r.text();
    if (!(await idbPut({ version: j.version, html, cachedAt: Date.now() }))) return;
    const n = document.createElement('div');
    n.className = 'mio-notice';
    n.setAttribute('role', 'status');
    n.innerHTML = '<p class="mio-notice__text"></p><button type="button" class="mio-btn mio-btn--small">Reload</button>';
    n.querySelector('p').textContent = `A new version of these pages (${j.version}) is stored. Reload to use it.`;
    n.querySelector('button').onclick = () => location.reload();
    (document.querySelector('.mio-notice') || document.querySelector('header')).after(n);
  } catch { /* offline: keep the stored one */ } finally { clearTimeout(t); }
}
if (B) bundleUpdate();

if (SECURE_SITE) {
  const m = document.createElement('link');
  m.rel = 'manifest'; m.href = new URL('manifest.webmanifest', ROOT).href;
  document.head.append(m);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register(new URL('sw.js', ROOT).href, { scope: ROOT.pathname })
      .catch((e) => console.warn('mio: service worker', e.message));
  }
}
