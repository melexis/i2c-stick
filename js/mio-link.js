// mio.link: the one way a /mio page talks to a board (docs/mio-site-plan.md §5.4).
// Extracted from the PoC console's transport and SCPI client (firmware-f446/web/index.html), rules as in
// docs/melexis-io-implementation-spec.md §6.3. Product pages get it through mount({root, link}); nothing else
// calls navigator.serial / navigator.usb / WebSocket.
//
// Transport, chosen once at start:
//   board origin (http, not a secure context): WebSocket /ws on the page's own host (never from an https page)
//   Android, secure context, WebUSB:            CDC-ACM over WebUSB (Google's web-serial-polyfill)
//   Web Serial (Chrome, Edge desktop):          navigator.serial
//
// The module lives as long as the document. Soft navigation (mio.js) keeps the document, so the port stays open
// across /mio pages. A reload or deep link reopens a granted board without the picker (getPorts), but only one
// whose VID:PID is in fw/boards.json (other Melexis pages on this origin grant other boards, plan §3), and only if
// the last action here was Connect, not Disconnect (localStorage mio.link.auto).
//
// Tabs share melexis.io's BroadcastChannel "melexisio.port-claim" ({type: who-holds|holding|released, index};
// index = place in getPorts()): a tab that reopens by itself stands down when another tab holds the board.

const ROOT = new URL('../', import.meta.url);
const UA = navigator.userAgent;
const USE_WS = location.protocol === 'http:' && !window.isSecureContext;
const USB_SERIAL = !USE_WS && /Android/.test(UA) && window.isSecureContext && 'usb' in navigator;
const WEB_SERIAL = !USE_WS && !USB_SERIAL && 'serial' in navigator;
const KIND = USE_WS ? 'ws' : USB_SERIAL ? 'usb' : WEB_SERIAL ? 'serial' : null;

const HISTORY_MAX = 200;
const PROMPT = /(?:^|\n)\(([\w:]+)\)>\s*$/;
const store = {
  get(k, d) { try { const v = localStorage.getItem('mio.' + k); return v === null ? d : v; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mio.' + k, v); } catch { /* storage off */ } },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex4 = (n) => (n || 0).toString(16).toUpperCase().padStart(4, '0');

// ---------------------------------------------------------------------------------------------------------------
// Board registry (fw/boards.json, docs/multi-board-update.md §4): picker filters, auto-reopen list, board names
// ---------------------------------------------------------------------------------------------------------------
let BOARDS = {};
let USB_IDS = [];  // [[vid, pid], ...] of the registered, non-reserved boards
// The board bundle (plan §15) carries boards.json (board names for the navbar); the board origin has no fw/.
const boardsReady = (USE_WS ? Promise.resolve((window.__MIO_BUNDLE__ && window.__MIO_BUNDLE__.boards) || {})
  : fetch(new URL('fw/boards.json', ROOT), { cache: 'no-cache' })
    .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }))
  .then((j) => {
    BOARDS = j.boards || {};
    USB_IDS = [].concat(...Object.values(BOARDS).filter((b) => !b.reserved).map((b) => b.usb || []))
      .map((s) => s.split(':').map((x) => parseInt(x, 16)));
  })
  .catch((e) => { emit('line', addLine('err', 'board list (fw/boards.json) not loaded: ' + e.message)); });
const isBoardId = (vid, pid) => USB_IDS.some(([v, p]) => v === vid && p === pid);
const boardName = (id) => (BOARDS[id] && BOARDS[id].name) || id || '';
const isUsbAcm = (d) => isBoardId(d.vendorId, d.productId) && ((d.configurations && d.configurations[0]) || { interfaces: [] })
  .interfaces.some((i) => i.alternates[0] && i.alternates[0].interfaceClass === 2 && i.alternates[0].interfaceSubclass === 2);

// Android: Google's web-serial-polyfill, next to the site, then the CDN (impl spec §6.3). Loaded at start, so
// requestDevice() still runs inside the tap's user activation.
const POLYFILL_URLS = [new URL('vendor/web-serial-polyfill.js', ROOT).href,
  'https://cdn.jsdelivr.net/npm/web-serial-polyfill@1.0.15/dist/serial.js'];
let polyfillPromise = null;
const loadPolyfill = () => (polyfillPromise ||= POLYFILL_URLS.reduce((p, u) => p.catch(() => import(u)), Promise.reject())
  .catch((e) => { polyfillPromise = null; throw new Error('could not load web-serial-polyfill (' + e.message + ')'); }));

// ---------------------------------------------------------------------------------------------------------------
// Events and the console history (kept here, so it carries over between pages)
// ---------------------------------------------------------------------------------------------------------------
const subs = { state: new Set(), line: new Set() };
const history = [];
function emit(ev, arg) { for (const fn of [...subs[ev]]) { try { fn(arg); } catch (e) { console.error(e); } } }
function addLine(cls, text) {
  const l = { cls, text, t: Date.now() };
  history.push(l);
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);
  return l;
}
const log = (cls, text) => emit('line', addLine(cls, text));

const L = { state: 'idle', identity: null, error: '' };
function setState(state, error) {
  if (error !== undefined) L.error = error;
  if (L.state === state && error === undefined) return;
  L.state = state;
  emit('state', link);
}

// ---------------------------------------------------------------------------------------------------------------
// Tab coordination: melexis.io's "melexisio.port-claim" protocol (www.melexis.io/js/serial-port.js)
// ---------------------------------------------------------------------------------------------------------------
const claim = (() => {
  const REPLY_WAIT_MS = 150;
  if (typeof BroadcastChannel !== 'function') return { announce() {}, release() {}, heldElsewhere: async () => false };
  const ch = new BroadcastChannel('melexisio.port-claim');
  let holding = null;  // index held here, or null
  const conflicts = (a, b) => a === -1 || b === -1 || a === b;
  ch.addEventListener('message', (e) => {
    const d = e.data;
    if (d && d.type === 'who-holds' && holding !== null && conflicts(d.index, holding)) ch.postMessage({ type: 'holding', index: holding });
  });
  addEventListener('pagehide', () => { if (holding !== null) { holding = null; ch.postMessage({ type: 'released' }); } });
  return {
    announce(index) { holding = Number.isInteger(index) ? index : -1; ch.postMessage({ type: 'holding', index: holding }); },
    release() { if (holding === null) return; holding = null; ch.postMessage({ type: 'released' }); },
    heldElsewhere(index) {
      const wanted = Number.isInteger(index) ? index : -1;
      return new Promise((resolve) => {
        const onReply = (e) => {
          const d = e.data;
          if (!d || d.type !== 'holding' || !conflicts(wanted, d.index)) return;
          ch.removeEventListener('message', onReply); clearTimeout(t); resolve(true);
        };
        const t = setTimeout(() => { ch.removeEventListener('message', onReply); resolve(false); }, REPLY_WAIT_MS);
        ch.addEventListener('message', onReply);
        ch.postMessage({ type: 'who-holds', index: wanted });
      });
    },
  };
})();
// The port's place in getPorts() (Web Serial) or getDevices() (WebUSB): the "index" of the claim protocol.
async function portIndex(port) {
  try {
    if (port.device_) return (await navigator.usb.getDevices()).indexOf(port.device_);
    return (await navigator.serial.getPorts()).indexOf(port);
  } catch { return -1; }
}

const MSG = {
  otherTab: 'This board is open in another tab. Close that tab (or Disconnect there), then click Connect here.',
  busy: 'The board is in use by another tab or program (for example the I2C Stick page, the console or a terminal). Close it, then click Connect.',
  lostHandle: 'The browser lost its handle to this board. Unplug it and plug it back in; the board itself is fine.',
  noTransport: 'This browser has no USB serial. Use Chrome or Edge on a computer or on Android. On iPhone and iPad, Connect opens the board page (USB Ethernet).',
};
// An open() refused or a port lost, in words the user can act on (as melexis.io's claim.reason()).
async function reason(e, index) {
  const m = (e && e.message) || String(e);
  if (/device has been lost/i.test(m)) return MSG.lostHandle;
  if ((e && e.name === 'NetworkError') || /failed to open|open serial port|access denied|busy|in use/i.test(m))
    return (await claim.heldElsewhere(index)) ? MSG.otherTab : MSG.busy;
  return 'Connecting failed: ' + m;
}

// ---------------------------------------------------------------------------------------------------------------
// SCPI client (impl spec §6.3): one line in flight, reply = everything up to "(STATUS)>"
// ---------------------------------------------------------------------------------------------------------------
const S = { conn: null, queue: [], cur: null, rx: '', discard: false, quietTimer: null, timeouts: 0 };
const now = () => performance.now();

function scpi(line, opts = {}) {
  return new Promise((resolve, reject) => {
    if (!S.conn) return reject(new Error('not connected'));
    S.queue.push({ line, resolve, reject, log: opts.log !== false, timeout: opts.timeout || 3000 });
    pump();
  });
}
function pump() {
  if (S.cur || S.discard || !S.conn || !S.queue.length) return;
  const c = S.cur = S.queue.shift();
  S.rx = '';
  c.t0 = now();
  c.timer = setTimeout(() => onTimeout(c), c.timeout);
  if (c.log) log('tx', c.line);
  Promise.resolve(S.conn.write(c.line + '\n')).catch((e) => connLost('write failed: ' + e.message));
}
function onRx(text) {
  if (monPart || text.indexOf('\x01') >= 0) text = monSplit(text);
  if (!text) return;
  if (S.discard) { quietThen(); return; }
  if (!S.cur) { log('sys', 'unexpected: ' + JSON.stringify(text)); return; }
  S.rx += text;
  const m = S.rx.match(PROMPT);
  if (!m) { if (S.rx.length > 65536) S.rx = S.rx.slice(-1024); return; }
  const c = S.cur; S.cur = null;
  clearTimeout(c.timer);
  S.timeouts = 0;
  const body = S.rx.slice(0, m.index).replace(/\r/g, '').replace(/\n$/, '');
  const r = { status: m[1], text: body, lines: body ? body.split('\n') : [], ms: now() - c.t0 };
  if (c.log || r.status !== 'OK') log(r.status === 'OK' ? 'rx' : 'err', (body ? body + '\n' : '') + `(${r.status})>  ${r.ms.toFixed(0)} ms`);
  c.resolve(r);
  pump();
}
// No prompt in time: drop the line and whatever trails it (400 ms of quiet). Two in a row: the connection is dead
// (a board unplugged without a TCP close leaves a dead WebSocket), close it.
function onTimeout(c) {
  if (S.cur !== c) return;
  S.cur = null;
  log('err', `${c.line}: no prompt after ${c.timeout} ms`);
  c.reject(new Error('timeout'));
  quietThen();
  if (++S.timeouts >= 2 && S.conn) { S.timeouts = 0; log('err', 'no answers: closing the connection'); S.conn.close('the board stopped answering'); }
}
function quietThen() {
  S.discard = true;
  clearTimeout(S.quietTimer);
  S.quietTimer = setTimeout(() => { S.discard = false; pump(); }, 400);
}
// :SYSTem:MONitor events ("\x01...\n") are never asked for here; cut any out before the prompt parser.
let monPart = '';
function monSplit(text) {
  let s = monPart + text, out = '';
  monPart = '';
  for (;;) {
    const i = s.indexOf('\x01');
    if (i < 0) { out += s; break; }
    out += s.slice(0, i);
    const j = s.indexOf('\n', i);
    if (j < 0) { monPart = s.slice(i); break; }
    s = s.slice(j + 1);
  }
  return out;
}

async function attach(conn) {
  S.conn = conn; S.rx = ''; S.discard = false; S.timeouts = 0; monPart = '';
  log('sys', conn.label + ' connected');
  await identify(conn.usbId);
  if (S.conn === conn) setState('ready', '');
}
// docs/multi-board-update.md §6.1: :SYSTem:BOARD?, else PHONE-POC = MIO1, else the registered USB ID.
async function identify(usbId) {
  const id = { idn: null, model: '', serial: '', version: '', board: null, boardName: '' };
  L.identity = null;
  try {
    await scpi('', { log: false });  // syncs a serial line that was left half typed
    const r = await scpi('*IDN?');
    if (r.status === 'OK') {
      id.idn = r.text.trim();
      const f = id.idn.split(',');
      id.model = f[1] || ''; id.serial = f[2] || ''; id.version = f[3] || '';
    }
    const b = await scpi(':SYSTem:BOARD?');
    if (b.status === 'OK' && /^[A-Z0-9]{4},/.test(b.text.trim())) id.board = b.text.trim().slice(0, 4);
  } catch { /* timeouts are logged; the identity stays partial */ }
  if (!id.board && id.model === 'PHONE-POC') id.board = 'MIO1';
  if (!id.board && usbId) {
    const vp = usbId.map(hex4).join(':');
    const ids = Object.keys(BOARDS).filter((k) => (BOARDS[k].usb || []).includes(vp));
    if (ids.length === 1) id.board = ids[0];
  }
  id.boardName = id.board ? boardName(id.board) : '';
  L.identity = id;
  if (!id.idn) log('err', 'the board did not answer *IDN?');
}
function connLost(why, userClosed) {
  if (!S.conn) return;
  const label = S.conn.label;
  S.conn = null;
  const pending = (S.cur ? [S.cur] : []).concat(S.queue);
  S.cur = null; S.queue = [];
  pending.forEach((c) => { clearTimeout(c.timer); c.reject(new Error('disconnected')); });
  log('sys', `${label} closed${why ? ' (' + why + ')' : ''}`);
  L.identity = null;
  claim.release();
  setState(userClosed ? 'idle' : 'lost', userClosed ? '' : (why ? `Connection lost (${why}). Plug the board back in; it reconnects by itself.` : 'Connection lost.'));
}

// ---------------------------------------------------------------------------------------------------------------
// Web Serial / WebUSB serial (secure context)
// ---------------------------------------------------------------------------------------------------------------
const P = { port: null, reader: null, writer: null, closing: false };
let opening = null;  // one open at a time: page start, replug and Connect can race

async function serialOpen(port) {
  const index = await portIndex(port);
  setState('connecting', '');
  try {
    await port.open({ baudRate: 115200 });
  } catch (e) {
    setState('idle', await reason(e, index));
    log('err', L.error);
    return false;
  }
  P.port = port; P.closing = false;
  P.writer = port.writable.getWriter();
  const enc = new TextEncoder();
  if (port.addEventListener) port.addEventListener('disconnect', () => serialClose('unplugged'), { once: true });
  serialRead(port);
  claim.announce(index);
  store.set('link.auto', '1');
  const usbId = port.device_ ? [port.device_.vendorId, port.device_.productId] : [port.getInfo().usbVendorId, port.getInfo().usbProductId];
  await attach({ label: KIND === 'usb' ? 'USB serial' : 'Web Serial', usbId,
    write: (t) => P.writer.write(enc.encode(t)), close: (why) => serialClose(why) });
  return true;
}
function openOnce(getPort) {
  return opening ||= (async () => {
    try { if (!P.port) { const port = await getPort(); if (port) return await serialOpen(port); } return false; }
    finally { opening = null; }
  })();
}
async function serialRead(port) {
  const dec = new TextDecoder();
  while (port.readable && !P.closing && P.port === port) {
    P.reader = port.readable.getReader();
    try {
      for (;;) {
        const { value, done } = await P.reader.read();
        if (done) break;
        onRx(dec.decode(value, { stream: true }));
      }
    } catch (e) {
      // Unplug: the polyfill's read rejects without a message (Android), Web Serial's with "The device has been
      // lost." (macOS), both before the 'disconnect' event.
      const m = (e && e.message) || '';
      if (!P.closing) serialClose(!m || /device has been lost/i.test(m) ? 'unplugged' : 'read error: ' + m.replace(/\.$/, ''));
    } finally { try { P.reader.releaseLock(); } catch { /* gone */ } P.reader = null; }
  }
}
// melexis.io's lowerSignals(): RTS, then DTR, before close (the board turns its LED red on the DTR drop).
async function lowerSignals(port) {
  if (!port || typeof port.setSignals !== 'function') return;
  try { await port.setSignals({ requestToSend: false }); await port.setSignals({ dataTerminalReady: false }); } catch { /* gone */ }
}
async function serialClose(why, userClosed) {
  if (!P.port) return;
  const port = P.port;
  P.closing = true;
  if (userClosed) await lowerSignals(port);
  P.port = null;
  connLost(why, userClosed);
  try { if (P.reader) await P.reader.cancel(); } catch { /* gone */ }
  try { if (P.writer) P.writer.releaseLock(); } catch { /* gone */ }
  P.writer = null;
  try { await port.close(); } catch { /* gone */ }
}

// Granted boards, without the picker: registered VID:PID only.
async function grantedPorts() {
  await boardsReady;
  if (KIND === 'usb') {
    const poly = await loadPolyfill();
    return (await navigator.usb.getDevices()).filter(isUsbAcm).map((d) => new poly.SerialPort(d));
  }
  return (await navigator.serial.getPorts()).filter((p) => isBoardId(p.getInfo().usbVendorId, p.getInfo().usbProductId));
}
// Page start (reload, deep link) and replug: reopen without the picker, unless another tab holds the board.
async function reopen(why) {
  if (P.port || opening || store.get('link.auto', '0') !== '1') return;
  let ports;
  try { ports = await grantedPorts(); } catch (e) { log('err', e.message); return; }
  for (const port of ports) {
    if (await claim.heldElsewhere(await portIndex(port))) { setState('idle', MSG.otherTab); log('sys', 'board open in another tab: not reopened'); return; }
    log('sys', `reopening the board (${why})`);
    if (await openOnce(async () => port)) return;
  }
}
// Replug (also after a board reboot): retry while it enumerates (impl spec §6.3: 4 tries, 500 ms apart).
async function replugged(why) {
  if (P.port || store.get('link.auto', '0') !== '1') return;
  for (let i = 0; i < 4 && !P.port && L.state !== 'connecting'; i++) {
    if (i) await sleep(500);
    await reopen(why);
    if (L.error === MSG.otherTab) return;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// WebSocket /ws (board origin only; impl spec §6.3). Not used on https: an https page never opens a plain WebSocket.
// ---------------------------------------------------------------------------------------------------------------
let wsFails = 0;
async function wsConnect() {
  try {  // the network updater has no /ws: poll /status.json while it runs
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 1500);
    const st = await (await fetch('/status.json', { cache: 'no-store', signal: ac.signal })).json();
    clearTimeout(t);
    if (st.mode === 'updater') { setState('connecting', 'The board runs its network updater (no SCPI). Open the Console to flash firmware.'); return setTimeout(wsConnect, 1000); }
  } catch { /* no status: try /ws anyway */ }
  let ws, opened = false;
  try { ws = new WebSocket(`ws://${location.host}/ws`); } catch { return wsRetry(); }
  setState('connecting');
  const connectTimer = setTimeout(() => { if (!opened) try { ws.close(); } catch { /* gone */ } }, 5000);
  ws.onopen = () => {
    clearTimeout(connectTimer);
    opened = true; wsFails = 0;
    attach({ label: 'WebSocket', write: (t) => ws.send(t), close: () => ws.close() });
  };
  ws.onmessage = (e) => onRx(typeof e.data === 'string' ? e.data : '');
  ws.onclose = () => {
    if (opened) connLost(); else { wsFails++; setState('lost', 'Waiting for the board (a second page holding /ws gets refused).'); }
    wsRetry();
  };
}
function wsRetry() { setTimeout(wsConnect, Math.min(5000, 1000 * (1 + wsFails))); }

// ---------------------------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------------------------
export const link = {
  /** 'idle' | 'connecting' | 'ready' | 'lost' */
  get state() { return L.state; },
  /** {idn, model, serial, version, board, boardName} once ready, else null */
  get identity() { return L.identity; },
  /** The last problem, in words for the user ('' when none). */
  get error() { return L.error; },
  /** 'serial' | 'usb' | 'ws' | null (no transport in this browser) */
  get transport() { return KIND; },
  /** Console lines kept for the next page: [{cls: 'tx'|'rx'|'err'|'sys', text, t}] */
  get history() { return history.slice(); },

  /** Opens the port picker; call it from a click. */
  async connect() {
    if (KIND === 'ws') return;
    if (!KIND) { setState('idle', MSG.noTransport); return; }
    if (P.port || opening) return;
    let port;
    try {
      if (KIND === 'usb') {
        const poly = await loadPolyfill();
        await boardsReady;
        port = new poly.SerialPort(await navigator.usb.requestDevice({
          filters: USB_IDS.map(([v, p]) => ({ vendorId: v, productId: p, classCode: 2, subclassCode: 2 })) }));
      } else {
        await boardsReady;
        port = await navigator.serial.requestPort({ filters: USB_IDS.map(([v, p]) => ({ usbVendorId: v, usbProductId: p })) });
      }
    } catch (e) {
      if (e.name === 'NotFoundError') return;  // picker closed without a pick
      setState(L.state, 'Connecting failed: ' + e.message);
      log('err', L.error);
      return;
    }
    await openOnce(async () => port);
  },
  /** lowerSignals(), then close. Stops the auto-reopen until the next Connect. */
  async close() {
    store.set('link.auto', '0');
    if (KIND === 'ws') return;
    await serialClose('', true);
    setState('idle', '');
  },
  /** One SCPI line → {status, lines, text, ms}. Queued, one in flight. opts: {timeout (ms, default 3000), log (default true)} */
  scpi,
  /** on('state', fn(link)) | on('line', fn(line)); 'line' first replays the history. Returns off(). */
  on(ev, fn) {
    if (!subs[ev]) throw new Error('unknown event ' + ev);
    subs[ev].add(fn);
    if (ev === 'line') history.forEach((l) => fn(l));
    return () => subs[ev].delete(fn);
  },
  clearHistory() { history.length = 0; },
  boardName,
};

// ---------------------------------------------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------------------------------------------
if (KIND === 'ws') {
  wsConnect();
} else if (KIND === 'usb') {
  loadPolyfill().catch((e) => log('err', e.message));
  navigator.usb.addEventListener('disconnect', (e) => { if (P.port && e.device === P.port.device_) serialClose('unplugged'); });
  navigator.usb.addEventListener('connect', (e) => { if (!P.port && isUsbAcm(e.device)) replugged('plugged in'); });
  reopen('page start');
} else if (KIND === 'serial') {
  navigator.serial.addEventListener('connect', (e) => {
    const i = e.target && e.target.getInfo ? e.target.getInfo() : {};
    if (!P.port && isBoardId(i.usbVendorId, i.usbProductId)) replugged('plugged in');
  });
  reopen('page start');
}
