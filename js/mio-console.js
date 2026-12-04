// <mio-scpi-console>: the PoC console panel (firmware-f446/web/index.html, "SCPI console") as a custom element.
// Lines come from mio.link, which keeps the last 200, so the log carries over between pages. The command history
// (↑/↓) is kept in localStorage mio.console.history.
//   <mio-scpi-console commands="*IDN?|:SYSTem:INFO"></mio-scpi-console>   quick buttons (default below)
import { link } from './mio-link.js';

const DEFAULT_COMMANDS = '*IDN?|:SYSTem:INFO|:SYSTem:HELP|:LED?|:VDD?';  // the PoC panel's, without the reboots
const HIST_KEY = 'mio.console.history';
const HIST_MAX = 50;
const MAX_NODES = 400;

const loadHist = () => { try { const h = JSON.parse(localStorage.getItem(HIST_KEY) || '[]'); return Array.isArray(h) ? h : []; } catch { return []; } };
const saveHist = (h) => { try { localStorage.setItem(HIST_KEY, JSON.stringify(h.slice(-HIST_MAX))); } catch { /* storage off */ } };
const ts = (t) => { const d = new Date(t); return d.toLocaleTimeString([], { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0'); };
const el = (tag, props, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

class MioScpiConsole extends HTMLElement {
  connectedCallback() {
    if (!this.built) this.build();
    this.offLine = link.on('line', (l) => this.addLine(l));
    this.offState = link.on('state', () => this.render());
    this.render();
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }
  disconnectedCallback() {
    if (this.offLine) this.offLine();
    if (this.offState) this.offState();
  }

  build() {
    this.built = true;
    this.hist = loadHist();
    this.histPos = this.hist.length;
    const id = 'mio-cmd-' + Math.random().toString(36).slice(2, 8);
    this.badge = el('span', { className: 'mio-badge' });
    const head = el('div', { className: 'mio-console__head' }, el('h2', { textContent: 'SCPI console' }), this.badge);
    this.quick = el('div', { className: 'mio-row' });
    for (const c of (this.getAttribute('commands') || DEFAULT_COMMANDS).split('|').map((s) => s.trim()).filter(Boolean)) {
      const b = el('button', { type: 'button', className: 'mio-btn mio-btn--small mio-mono', textContent: c });
      b.addEventListener('click', () => this.send(c));
      this.quick.append(b);
    }
    this.input = el('input', { type: 'text', id, className: 'mio-input mio-mono', spellcheck: false, autocomplete: 'off',
      placeholder: '*IDN?   (↑/↓ history)' });
    this.input.setAttribute('autocapitalize', 'off');
    this.input.addEventListener('keydown', (e) => this.onKey(e));
    this.sendBtn = el('button', { type: 'button', className: 'mio-btn', textContent: 'Send' });
    this.sendBtn.addEventListener('click', () => this.submit());
    const label = el('label', { className: 'mio-sr-only', htmlFor: id, textContent: 'SCPI command' });
    const form = el('div', { className: 'mio-row mio-console__input' }, label, this.input, this.sendBtn);
    this.logEl = el('div', { className: 'mio-console__log', role: 'log', tabIndex: 0 });
    this.logEl.setAttribute('aria-label', 'Console output');
    const clear = el('button', { type: 'button', className: 'mio-btn mio-btn--small', textContent: 'Clear' });
    clear.addEventListener('click', () => { this.logEl.textContent = ''; link.clearHistory(); });
    const logHead = el('div', { className: 'mio-row mio-row--between' }, el('span', { className: 'mio-label', textContent: 'Console' }), clear);
    this.classList.add('mio-card', 'mio-console');
    this.append(head, this.quick, form, logHead, this.logEl);
  }

  addLine(l) {
    const box = this.logEl;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
    box.append(el('div', { className: 'mio-l-' + l.cls, textContent: `${ts(l.t)} ${l.cls === 'rx' ? '◀' : l.cls === 'tx' ? '▶' : '•'} ${l.text}` }));
    while (box.childNodes.length > MAX_NODES) box.removeChild(box.firstChild);
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  render() {
    const live = link.state === 'ready';
    [...this.quick.children, this.sendBtn].forEach((b) => { b.disabled = !live; });
    this.input.disabled = !live;
    const words = { idle: 'Not connected', connecting: 'Connecting…', ready: 'Connected', lost: 'Connection lost' };
    this.badge.textContent = words[link.state] || link.state;
    this.badge.dataset.state = link.state;
  }

  async send(line) {
    try { await link.scpi(line, { timeout: 10000 }); } catch { /* the link logged it */ }
  }
  submit() {
    const v = this.input.value.trim();
    if (!v || link.state !== 'ready') return;
    if (this.hist[this.hist.length - 1] !== v) { this.hist.push(v); saveHist(this.hist); }
    this.histPos = this.hist.length;
    this.input.value = '';
    this.send(v);
  }
  onKey(e) {
    if (e.key === 'Enter') { e.preventDefault(); this.submit(); }
    else if (e.key === 'ArrowUp' && this.histPos > 0) { this.input.value = this.hist[--this.histPos]; e.preventDefault(); }
    else if (e.key === 'ArrowDown' && this.histPos < this.hist.length) { this.histPos++; this.input.value = this.hist[this.histPos] || ''; e.preventDefault(); }
  }
}

if (!customElements.get('mio-scpi-console')) customElements.define('mio-scpi-console', MioScpiConsole);
