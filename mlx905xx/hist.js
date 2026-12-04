// Noise histogram over a sliding window of the last 5 or 10 s (docs/mlx905xx-webui-spec.md §6.2). Plain canvas.
//   at rest:  the unwrapped angle minus the window mean
//   turning:  the per-burst residual of a straight-line fit (angle.py:burst_residual)
// The window counts as "at rest" while the burst means stay within max(20 LSB, 10 σ of the residuals).

const MAX_BINS = 200;
const STEPS = [1, 2, 5];

export class NoiseWindow {
  constructor() { this.chunks = []; this.seconds = 10; }
  clear() { this.chunks = []; }
  /** One burst: t (ms), cum (unwrapped counts), res (residuals), excluded frames (safe state, sector fix). */
  push(t, cum, res) {
    let m = 0;
    for (const v of cum) m += v;
    this.chunks.push({ t, cum, res, mean: m / cum.length });
    const t0 = t - this.seconds * 1000;
    while (this.chunks.length && this.chunks[0].t < t0) this.chunks.shift();
  }

  /** {mode, values: Float64Array, n, mean, sigma, pp} or null when empty. */
  stats() {
    const ch = this.chunks;
    let n = 0;
    for (const c of ch) n += c.cum.length;
    if (n < 10) return null;
    // residual σ (always available)
    let s = 0, s2 = 0, nr = 0;
    for (const c of ch) for (const v of c.res) { s += v; s2 += v * v; nr++; }
    const sigRes = nr > 1 ? Math.sqrt(Math.max(0, s2 / nr - (s / nr) ** 2)) : 0;
    let lo = Infinity, hi = -Infinity;
    for (const c of ch) { lo = Math.min(lo, c.mean); hi = Math.max(hi, c.mean); }
    const rest = hi - lo < Math.max(20, 10 * sigRes);
    const values = new Float64Array(rest ? n : nr);
    let k = 0, mean = 0;
    if (rest) {
      for (const c of ch) for (const v of c.cum) mean += v;
      mean /= n;
      const ref = Math.round(mean);  // integer offset: the values stay on the LSB grid
      for (const c of ch) for (const v of c.cum) values[k++] = v - ref;
    } else {
      for (const c of ch) for (const v of c.res) values[k++] = v;
    }
    let m = 0, q = 0, mn = Infinity, mx = -Infinity;
    for (const v of values) { m += v; mn = Math.min(mn, v); mx = Math.max(mx, v); }
    m /= values.length;
    for (const v of values) q += (v - m) ** 2;
    return { mode: rest ? 'rest' : 'turning', values, n: values.length, mean, offset: m, sigma: Math.sqrt(q / values.length), min: mn, max: mx, pp: mx - mn };
  }
}

function binWidth(range) {
  for (let dec = 1; ; dec *= 10) for (const s of STEPS) if (range / (s * dec) <= MAX_BINS) return s * dec;
}

const css = (el, name, d) => getComputedStyle(el).getPropertyValue(name).trim() || d;

/** Draws st (from NoiseWindow.stats) on canvas. lsbArcsec = arcsec per LSB. */
export function drawHistogram(canvas, st, { log = false, lsbArcsec = 1 } = {}) {
  const dpr = Math.min(devicePixelRatio || 1, 2);
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W || !H) return;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  }
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const cText = css(canvas, '--mio-muted', '#3E4242'), cGrid = css(canvas, '--mio-border', '#B2C4CB');
  const cBar = css(canvas, '--mlx-viz-02', '#599DB2'), cFit = css(canvas, '--mio-bad', '#DB4140');
  const font = css(canvas, '--mlx-font-mono', 'monospace');
  g.font = `11px ${font}`;
  g.fillStyle = cText;
  if (!st) {
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('no data yet', W / 2, H / 2);
    return;
  }
  // bins on the LSB grid, centred on integer multiples of the bin width
  const lo0 = Math.min(st.min, st.offset - 4 * st.sigma), hi0 = Math.max(st.max, st.offset + 4 * st.sigma);
  const bw = binWidth(Math.max(1, hi0 - lo0));
  const i0 = Math.floor(lo0 / bw + 0.5) - 1, i1 = Math.floor(hi0 / bw + 0.5) + 1;
  const nb = i1 - i0 + 1, counts = new Uint32Array(nb);
  for (const v of st.values) counts[Math.floor(v / bw + 0.5) - i0]++;
  let cmax = 1;
  for (const c of counts) cmax = Math.max(cmax, c);

  const L = 44, R = 10, T = 22, B = 30, pw = W - L - R, ph = H - T - B;
  const x = (lsb) => L + ((lsb - (i0 - 0.5) * bw) / (nb * bw)) * pw;
  const ymax = log ? Math.log10(cmax * 1.5) : cmax * 1.08;
  const y = (c) => T + ph - (log ? (c > 0 ? Math.max(0, Math.log10(c)) / ymax : 0) : c / ymax) * ph;

  // grid + y labels
  g.strokeStyle = cGrid; g.lineWidth = 1; g.textAlign = 'right'; g.textBaseline = 'middle';
  const yt = log ? Array.from({ length: Math.floor(ymax) + 1 }, (_, i) => 10 ** i) : niceTicks(0, cmax, 4);
  for (const c of yt) {
    const yy = Math.round(y(c)) + 0.5;
    g.beginPath(); g.moveTo(L, yy); g.lineTo(L + pw, yy); g.stroke();
    g.fillText(c >= 1000 ? (c / 1000) + 'k' : String(c), L - 4, yy);
  }
  // bars
  g.fillStyle = cBar;
  for (let i = 0; i < nb; i++) {
    if (!counts[i]) continue;
    const c = (i0 + i) * bw, xa = x(c - bw / 2), xb = x(c + bw / 2);
    g.fillRect(xa + 0.5, y(counts[i]), Math.max(1, xb - xa - 1), T + ph - y(counts[i]));
  }
  // Gaussian with the same σ, scaled to counts per bin
  if (st.sigma > 0) {
    g.strokeStyle = cFit; g.lineWidth = 1.5; g.beginPath();
    const k = st.n * bw / (st.sigma * Math.sqrt(2 * Math.PI));
    let started = false;
    for (let px = 0; px <= pw; px += 2) {
      const lsb = (i0 - 0.5) * bw + (px / pw) * nb * bw;
      const c = k * Math.exp(-0.5 * ((lsb - st.offset) / st.sigma) ** 2);
      if (log && c < 0.5) { started = false; continue; }
      const yy = y(c);
      if (started) g.lineTo(L + px, yy); else { g.moveTo(L + px, yy); started = true; }
    }
    g.stroke();
  }
  // x axes: LSB below, arcsec above
  g.fillStyle = cText; g.strokeStyle = cText;
  g.beginPath(); g.moveTo(L, T + ph + 0.5); g.lineTo(L + pw, T + ph + 0.5); g.stroke();
  g.textAlign = 'center'; g.textBaseline = 'top';
  const xlo = (i0 - 0.5) * bw, xhi = (i1 + 0.5) * bw;
  for (const t of niceTicks(xlo, xhi, Math.max(3, Math.floor(pw / 70)))) {
    const xx = Math.round(x(t)) + 0.5;
    g.beginPath(); g.moveTo(xx, T + ph); g.lineTo(xx, T + ph + 4); g.stroke();
    g.fillText(fmtTick(t), xx, T + ph + 6);
  }
  g.textBaseline = 'bottom';
  for (const t of niceTicks(xlo * lsbArcsec, xhi * lsbArcsec, Math.max(3, Math.floor(pw / 70)))) {
    const xx = Math.round(x(t / lsbArcsec)) + 0.5;
    g.beginPath(); g.moveTo(xx, T); g.lineTo(xx, T - 4); g.stroke();
    g.fillText(fmtTick(t) + '″', xx, T - 6);
  }
  g.textAlign = 'right'; g.textBaseline = 'bottom';
  g.fillText(`LSB${bw > 1 ? ` (bin ${bw})` : ''}`, L + pw, H - 1);
}

function niceTicks(a, b, n) {
  const span = b - a;
  if (!(span > 0)) return [a];
  const raw = span / n, p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((s) => s * p).find((s) => s >= raw) || 10 * p;
  const out = [];
  for (let v = Math.ceil(a / step) * step; v <= b + 1e-9; v += step) out.push(+v.toPrecision(12));
  return out;
}
const fmtTick = (v) => (Math.abs(v) >= 1000 ? (v / 1000) + 'k' : String(+v.toPrecision(6)));
