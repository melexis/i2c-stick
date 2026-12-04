// MLX90520 / MLX90514 over Melexis.IO SCPI: docs/mlx905xx-webui-spec.md (mio-90520 repo), ported from the public
// reference mlx90520/tools/mlx905xx-public.py. Source rule (spec, top): datasheets + own development only.
// This step is read-only: no WR to the chip at all (RAM writes come with the Calibrate wizard, spec §12).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export class LinkError extends Error {}

// ---- chip SPI protocol (spec §2)
const CMD_RD = 0xCC, CMD_FR = 0x00;
export const FRAME = 6;  // FS + FC1 + FC2 + CRC-8 (spec §5, §11.5)
const TSTUP_MS = 15;     // datasheet start-up time <= 11.5 ms
const VDD_OFF_MS = 300;  // power cycle: off long enough for the sensor's supply to drop below its reset level
const STARTED = new Set([0x08, 0x10, 0x40]);  // STATE past init (normal, SS2, SS3): the EEPROM has been copied to RAM

const CRC8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xFF : (c << 1) & 0xFF;
    t[i] = c;
  }
  return t;
})();
function crc8(b, off, n, init) {
  let c = init;
  for (let i = 0; i < n; i++) c = CRC8[c ^ b[off + i]];
  return c;
}
const s16 = (v) => (v & 0x8000 ? v - 65536 : v);
export const hex = (v, n) => '0x' + v.toString(16).toUpperCase().padStart(n, '0');

// ---- device type + configuration (spec §3, §4). (EEPROM, shadow, [[field, lsb, width]]) from datasheet Table 32;
// 0x202 bit layout per spec §4 (*).
export const DEV_INFO = 0x2EC;
export const PARTS = { 90520: 'MLX90520', 90514: 'MLX90514' };
const WORDS = [
  [0x202, 0x0FC, [['PROTOCOL', 4, 3], ['DSP_LFC_LO', 7, 3], ['DSP_LFC_HI', 10, 3], ['DSP_SROS', 13, 2], ['DSP_ACC_DIS', 15, 1]]],
  [0x204, 0x0FE, [['DC01A', 0, 16]]], [0x206, 0x100, [['DC12A', 0, 16]]], [0x208, 0x102, [['DC20A', 0, 16]]],
  [0x20A, 0x104, [['DC01B', 0, 16]]], [0x20C, 0x106, [['DC12B', 0, 16]]], [0x20E, 0x108, [['DC20B', 0, 16]]],
  [0x210, 0x10A, [['EH_MIN_SS_PERIOD', 0, 3], ['PCNT_EN', 6, 1], ['AGC_GAIN_MAX', 7, 3], ['AGC_GAIN_MIN', 10, 3], ['AC_SEL', 13, 3]]],
  [0x238, 0x132, [['PHASE_OFS_A', 0, 16]]], [0x23A, 0x134, [['PHASE_OFS_B', 0, 16]]],
  [0x240, 0x13A, [['VER_CFG', 0, 1], ['VER_VDP', 3, 6], ['VER_VDS', 9, 6], ['VER_CVDP', 15, 1]]],
  [0x242, 0x13C, [['VER_VM', 0, 6], ['DIAG_VER_THD', 6, 4]]],
  [0x244, 0x13E, [['DIAG_VRES_THD', 0, 8]]],
  [0x246, 0x140, [['SC1_X1', 0, 16]]], [0x248, 0x142, [['SC1_X2', 0, 16]]],
  [0x24A, 0x144, [['SC1_Y1', 0, 16]]], [0x24C, 0x146, [['SC1_Y2', 0, 16]]],
  [0x24E, 0x148, [['SC2_X1', 0, 16]]], [0x250, 0x14A, [['SC2_X2', 0, 16]]],
  [0x252, 0x14C, [['SC2_Y1', 0, 16]]], [0x254, 0x14E, [['SC2_Y2', 0, 16]]],
  [0x258, 0x152, [['SC1_YE', 0, 16]]],
  [0x25A, 0x154, [['PCNT_PERIOD', 0, 16]]],
  [0x26E, 0x162, [['FC1_CFG', 0, 3], ['FC2_CFG', 3, 3], ['FC2_CFG_RC1', 6, 3], ['FC2_CFG_RC2', 9, 3], ['FC2_CFG_RC3', 12, 3]]],
  [0x28E, 0x166, [['SPI_FADDR0', 0, 8], ['SPI_FADDR1', 8, 8]]],
  [0x290, 0x168, [['SPI_FADDR2', 0, 8], ['SPI_FADDR3', 8, 8]]],
  [0x292, 0x16A, [['SPI_FRFS', 0, 4], ['SPI_FRFSEN', 4, 1], ['SPI_FRCRCEN', 5, 1], ['SPI_FRINV', 6, 4], ['SPI_MODE', 10, 2], ['SPI_DMY', 12, 2]]],
  [0x2B0, 0x188, [['DE_TEMPC', 0, 1]]],
  [0x2B4, 0x18C, [['DE_NVM_SR', 0, 3]]],
];
export const FIELDS = {};
for (const [ee, sh, fl] of WORDS) for (const [name, lsb, width] of fl) FIELDS[name] = { ee, sh, lsb, width };
const SIGNED = new Set(['DC01A', 'DC12A', 'DC20A', 'DC01B', 'DC12B', 'DC20B']);

// ---- live registers (spec §8, §9): error bits from datasheet Table 33
const ERR = {
  50: ['ER_TEMPC', 'ER_DSP', 'ER_DRIFTC', 'ER_VRES', 'ER_VER', null, 'ER_FE_A', 'ER_FE_B', 'ER_TRIA_A', 'ER_TRIA_B',
    'ER_ADCA_LIN', 'ER_ADCB_LIN', 'ER_ADC_V8', 'ER_ADC_0', 'ER_ADC', 'ER_AGC_LO_A'],
  52: ['ER_AGC_LO_B', 'ER_AGC_HI_A', 'ER_AGC_HI_B', 'ER_LC_P_LO', 'ER_LC_P_HI', 'ER_SS_A0', 'ER_SS_A1', 'ER_SS_B0',
    'ER_SS_B1', 'ER_SL_A0', 'ER_SL_A1', 'ER_SL_A2', 'ER_SL_B0', 'ER_SL_B1', 'ER_SL_B2', 'ER_SPEED_A'],
  54: ['ER_SPEED_B', 'ER_ACC_A', 'ER_ACC_B', 'ER_SSIA_LO', 'ER_SSIB_LO', 'ER_SSIA_HI', 'ER_SSIB_HI', null, 'ER_LC_OC',
    'ER_TEMP_LO', 'ER_TEMP_HI', 'ER_LC_A', null, null, null, 'ER_BG'],
  56: ['OV_VAUX', 'OV_VDDA', 'UV_VDDA', 'OV_VDDD', null, 'ER_GC0', 'ER_GC1', 'ER_GC2', 'ER_GC3', null, 'UV_VS',
    'OV_VSINT', 'ER_NVM_DED', 'ER_NVM_CRC', 'ER_NVM_SR', 'ER_BIAS'],
  58: [null, 'ER_TEMP_MAX', 'ER_INTP', 'ER_SCXY'],
};
export const STATES = { 0x08: 'normal', 0x10: 'SS2', 0x40: 'SS3', 0x80: 'EEPROM CRC check', 0x01: 'init', 0x02: 'init', 0x04: 'init', 0x20: 'init' };

// =====================================================================================================================
export class Chip {
  constructor(link) {
    this.link = link;
    this.nRetry = 0;
    this.maxTransfer = 256;
  }

  async cmd(line, timeout) {
    const r = await this.link.scpi(line, { log: false, timeout });
    if (r.status !== 'OK') throw new LinkError(`${line} -> (${r.status}) ${r.text}`);
    return r.text;
  }
  async values(line, timeout) {
    return ((await this.cmd(line, timeout)).match(/[0-9a-fA-F]+/g) || []).map((x) => parseInt(x, 16));
  }

  /** Board checks + level shifters + 5 V (spec §1). Waits for normal operation if the sensor was off.
   *  Returns {wasOn, state}: state = the STATE reached after power-up (null: no read, or the sensor was on). */
  async connect() {
    const info = await this.cmd(':SPI:INFO?');
    const ds = /Data size:\s*(\S+)/i.exec(info);
    if (ds && ds[1].toLowerCase() !== '8bit') throw new LinkError(`SPI data size is ${ds[1]}; the chip protocol needs 8bit`);
    const mt = /Max transfer:\s*(\d+)/i.exec(info);
    this.maxTransfer = mt ? +mt[1] : 256;
    await this.cmd(':SPI:BUFfer 1,1,1,1,0');
    const wasOn = /^\s*5V/i.test(await this.cmd(':VDD?'));
    await this.cmd(':VDD:5V');
    let state = null;
    if (!wasOn) { await sleep(TSTUP_MS); state = await this.waitNormal(); }
    return { wasOn, state };
  }
  async powerOff() { await this.cmd(':VDD:OFF'); }
  /** VDD off, wait, 5 V again; returns the STATE reached. The level shifters stay as they are: with VDD off their
   *  X2 side is high-impedance (docs/melexis-io-scpi-io-task.md §5.8), so they do not feed the sensor. */
  async powerCycle() {
    await this.cmd(':VDD:OFF');
    await sleep(VDD_OFF_MS);
    await this.cmd(':VDD:5V');
    await sleep(TSTUP_MS);
    return this.waitNormal();
  }

  async xfer(tx) {
    await this.cmd(':SPI:CS0 0');
    try { return await this.values(':SPI:WriteReaD ' + tx.join(',')); } finally { await this.cmd(':SPI:CS0 1'); }
  }

  /** RD of n words from a byte address; repeated while the command/address echo is wrong (spec §1). */
  async rd(addr, n = 1, retries = 5) {
    const w = addr >> 1;
    const tx = [CMD_RD | ((w >> 8) & 1), w & 0xFF, ...new Array(2 * n + 1).fill(0)];
    let rx;
    for (let i = 0; i <= retries; i++) {
      rx = await this.xfer(tx);
      if (rx[1] === tx[0] && rx[2] === tx[1]) return Array.from({ length: n }, (_, k) => (rx[3 + 2 * k] << 8) | rx[4 + 2 * k]);
      this.nRetry++;
    }
    throw new LinkError(`RD echo wrong at ${hex(addr, 3)}: ${(rx || []).slice(0, 3).map((x) => hex(x, 2)).join(' ')}`);
  }
  async readRange(first, last) {
    const out = {};
    for (let a = first; a <= last;) {
      const n = Math.min(32, ((last - a) >> 1) + 1);
      (await this.rd(a, n)).forEach((v, i) => { out[a + 2 * i] = v; });
      a += 2 * n;
    }
    return out;
  }

  /** Polls STATE (byte 72) until 0x08. Returns the last STATE or null. */
  async waitNormal(timeoutMs = 500) {
    const t0 = performance.now();
    let last = null;
    while (performance.now() - t0 < timeoutMs) {
      try { last = (await this.rd(72, 1, 0))[0] & 0xFF; if (last === 0x08) return last; } catch { /* retry */ }
    }
    return last;
  }

  /** One CS transaction: FR command, then nbytes of frames. Returns {echo, data: Uint8Array}. */
  async frameBurst(nbytes) {
    const b = await this.values(`:SPI:0:EXC ${1 + nbytes},${CMD_FR}`);
    return { echo: b[0], data: Uint8Array.from(b.slice(1)) };
  }

  async liveRegs() {
    const r = {};
    (await this.rd(50, 33)).forEach((v, i) => { r[50 + 2 * i] = v; });
    return r;
  }
}

// =====================================================================================================================
export class Config {
  static async read(chip) {
    const c = new Config();
    const [lo, hi] = await chip.rd(DEV_INFO, 2);
    c.devInfo = (lo | (hi << 16)) >>> 0;
    c.part = c.devInfo >>> 8;
    if (!PARTS[c.part]) throw new Error(`DEV_INFO ${hex(c.devInfo, 8)}: not an MLX90520 / MLX90514`);
    c.name = PARTS[c.part];
    c.anaRev = c.devInfo & 0xFF;
    c.ram = await chip.readRange(0x0FC, 0x18E);
    c.ee = await chip.readRange(0x200, 0x2FE);
    return c;
  }
  get(name, src = 'ram') {
    const f = FIELDS[name];
    const word = src === 'ram' ? this.ram[f.sh] : this.ee[f.ee];
    const v = (word >>> f.lsb) & ((1 << f.width) - 1);
    return SIGNED.has(name) ? s16(v) : v;
  }
  /** Fields whose active (RAM) value differs from the EEPROM: [[name, ram, ee]] (DE_NVM_SR left out: test mode only) */
  diffs() {
    return Object.keys(FIELDS).filter((n) => n !== 'DE_NVM_SR' && this.get(n) !== this.get(n, 'ee'))
      .map((n) => [n, this.get(n), this.get(n, 'ee')]);
  }
  get vdp() { return this.get('VER_VDP'); }
  get vds() { return this.get('VER_VDS'); }
  get rev() { return this.vdp * 65536; }
  /** Resolution: 16 + log2(VDP) bit (spec §6.1); fractional when VDP is not a power of two. */
  get bits() { return this.vdp ? Math.log2(this.rev) : 0; }
  /** Electrical periods per turn seen by channel A and B (spec §7). */
  get periods() { return this.get('VER_CFG') === 0 ? [this.vdp, this.vds] : [this.vds, this.vdp]; }
  get fac() { return ({ 3: 10e6, 5: 5e6 })[this.get('AC_SEL')] || 20e6; }
  get mode() { return this.modeOf('ram'); }
  modeOf(src) {
    if (this.get('FC2_CFG', src) !== 5) return null;
    return this.part === 90520 && this.get('VER_CVDP', src) === 1 ? 'CVDP' : 'VA';
  }
  /** Right after a power-up the RAM must equal the EEPROM and STATE must be past init; otherwise the sensor did not
   *  load its EEPROM (a supply dip during start-up). Returns null when it did, else the reason. */
  loadProblem(state) {
    const parts = [];
    if (!STARTED.has(state)) parts.push(state === null ? 'STATE unreadable' : `STATE ${hex(state, 2)} ${STATES[state] || '?'}`);
    const n = this.diffs().length;
    if (n) parts.push(`${n} RAM field${n > 1 ? 's' : ''} ≠ EEPROM`);
    return parts.length ? parts.join(', ') : null;
  }
  get notConfigured() { return this.vdp === 2 && this.vds === 1 && this.get('VER_VM') === 1; }

  /** Plausibility (spec §7, §11.3–11.5): [[level, text]] */
  checks() {
    const out = [], g = (n) => this.get(n);
    const vdp = this.vdp, vds = this.vds, vm = g('VER_VM');
    if (this.notConfigured) out.push(['warn', 'Vernier 2/1/1 = factory default: track periods not configured']);
    else {
      if (!(vds >= 1 && vds < vdp && vdp <= 63)) out.push(['warn', `need 1 ≤ VDS < VDP ≤ 63 (VDP ${vdp}, VDS ${vds})`]);
      if (gcd(vdp, vds) !== 1) out.push(['warn', `VDP ${vdp} and VDS ${vds} are not coprime`]);
      if (((vdp - vds) * vm) % vdp !== 1 || vm >= Math.max(vdp, vds)) out.push(['warn', `VER_VM ${vm} does not satisfy mod((VDP−VDS)·VM, VDP) = 1; expected ${vmFor(vdp, vds)}`]);
    }
    if (g('FC1_CFG') !== g('VER_CFG')) out.push(['warn', `FC1_CFG ${g('FC1_CFG')} ≠ VER_CFG ${g('VER_CFG')}: frame word 0 is not the primary angle`]);
    if (g('FC2_CFG') !== 5) out.push(['warn', `FC2_CFG ${g('FC2_CFG')}: frame word 1 is not CVDP/VA (need 5)`]);
    if (g('FC2_CFG_RC1') || g('FC2_CFG_RC2') || g('FC2_CFG_RC3')) out.push(['warn', 'FC2 time multiplexing on (FC2_CFG_RC1..3): not supported']);
    if (g('PROTOCOL') !== 4) out.push(['warn', `PROTOCOL ${g('PROTOCOL')} (4 = SPI)`]);
    if (!(g('SPI_FRFSEN') && g('SPI_FRCRCEN'))) out.push(['warn', 'frames need FS + CRC (SPI_FRFSEN = SPI_FRCRCEN = 1) for the fail-safe and link checks']);
    if (g('SPI_FRFS') === 0x0 || g('SPI_FRFS') === 0xF) out.push(['warn', `SPI_FRFS 0x${g('SPI_FRFS').toString(16).toUpperCase()}: an undriven line can look like this pattern`]);
    if (g('SPI_FADDR0') !== 0 || g('SPI_FADDR1') !== 0x38 || g('SPI_FADDR2') || g('SPI_FADDR3')) out.push(['warn', 'frame layout is not FADDR0 = 0, FADDR1 = 0x38, FADDR2/3 = 0']);
    if (g('SPI_FRINV') || g('SPI_DMY')) out.push(['warn', 'SPI_FRINV / SPI_DMY set: not supported']);
    const sc = ['SC1_Y1', 'SC1_Y2', 'SC2_Y1', 'SC2_Y2'].filter((n) => g(n));
    if (sc.length) out.push(['warn', `signal conditioning on (${sc.join(', ')} ≠ 0): frame words are scaled`]);
    if (g('AGC_GAIN_MAX') < 4) out.push(['warn', `AGC_GAIN_MAX ${g('AGC_GAIN_MAX')} < 4 (datasheet default): a weak channel may starve`]);
    if (g('DSP_LFC_HI') === 0) out.push(['warn', 'DSP_LFC_HI 0: hand spins can trip ER_ACC / ER_SPEED (datasheet default 5)']);
    return out;
  }

  /** What blocks frame decoding (spec §5, §6), or [] when frames can be decoded. src 'ee': the EEPROM configuration. */
  frameBlockers(src = 'ram') {
    const g = (n) => this.get(n, src), bad = [];
    if (!(g('SPI_FRFSEN') && g('SPI_FRCRCEN'))) bad.push('FS + CRC (SPI_FRFSEN = SPI_FRCRCEN = 1)');
    if (g('SPI_FADDR0') !== 0 || g('SPI_FADDR1') !== 0x38 || g('SPI_FADDR2') || g('SPI_FADDR3')) bad.push('FADDR0 = 0, FADDR1 = 0x38, FADDR2/3 = 0');
    if (g('SPI_FRINV') || g('SPI_DMY')) bad.push('SPI_FRINV = SPI_DMY = 0');
    if (!this.modeOf(src)) bad.push('FC2_CFG = 5 (CVDP / VA)');
    if (g('FC1_CFG') !== g('VER_CFG')) bad.push('FC1_CFG = VER_CFG');
    if (!g('VER_VDP')) bad.push('VER_VDP > 0');
    return bad;
  }
}

function gcd(a, b) { while (b) [a, b] = [b, a % b]; return a; }
export function vmFor(vdp, vds) {
  for (let v = 1; v < Math.max(vdp, vds); v++) if (((vdp - vds) * v) % vdp === 1) return v;
  return null;
}

export function decodeLive(r, cfg) {
  const errors = [];
  for (const a of Object.keys(ERR)) ERR[a].forEach((n, b) => { if (n && ((r[a] >> b) & 1)) errors.push(n); });
  const d = {
    state: r[72] & 0xFF, errors,
    agc: [r[74] & 7, (r[74] >> 3) & 7],
    amp: [r[76] & 0xFF, r[76] >> 8],
    ssi: [r[108] & 0xFF, r[108] >> 8],
    vres: s16(r[114]),
    tempC: (r[78] & 0xFFF) / 8 + 200 - 273.15,  // SENT: 200 K + 0.125 K/LSB (spec §9; not yet checked against a reference)
  };
  // SPEED: 17-bit two's complement {SPEED_HI, SPEED_LO}; e-rpm = s / 2^23 · fAC · 60 / 26 (spec §9)
  d.erpm = [[94, 14], [96, 15]].map(([lo, bit]) => {
    let x = (((r[98] >> bit) & 1) << 16) | r[lo];
    if (x & 0x10000) x -= 0x20000;
    return x / 2 ** 23 * cfg.fac * 60 / 26;
  });
  d.rpm = d.erpm.map((e, i) => (cfg.periods[i] ? e / cfg.periods[i] : 0));
  return d;
}

// =====================================================================================================================
// Frames (spec §5) and angle decoding (spec §6)

/** Spec §2: the CRC-8 start value is the one that gives 0 over all received frames (0xFF on all our boards). */
export function detectCrcInit(data, cfg) {
  const pat = [cfg.get('SPI_FRFS'), ~cfg.get('SPI_FRFS') & 0xF];
  const frames = [];
  for (let i = 0; i + FRAME <= data.length; i += FRAME) if (pat.includes(data[i] >> 4)) frames.push(i);
  if (!frames.length) return 0xFF;
  const fits = [];
  for (let init = 0; init < 256; init++) if (frames.every((i) => crc8(data, i, FRAME, init) === 0)) fits.push(init);
  return fits.includes(0xFF) || !fits.length ? 0xFF : fits[0];
}

export class Frames {
  constructor(cfg, crcInit) {
    this.fsOk = cfg.get('SPI_FRFS');
    this.fsSafe = ~this.fsOk & 0xF;
    this.init = crcInit;
    this.rcPrev = null;
    this.nOk = this.nResync = this.nGap = this.nSafe = 0;
  }
  /** One burst (a new CS transaction) → [{safe, w0, w1}] */
  feed(b) {
    const out = [];
    let i = 0, bad = 0;
    while (i + FRAME <= b.length) {
      const fs = b[i] >> 4;
      if (crc8(b, i, FRAME, this.init) === 0 && (fs === this.fsOk || fs === this.fsSafe)) {
        const safe = fs === this.fsSafe, rc = b[i] & 0xF;
        if (this.rcPrev !== null && rc !== ((this.rcPrev + 1) & 0xF)) this.nGap++;
        this.rcPrev = rc;
        this.nOk++;
        if (safe) this.nSafe++;
        out.push({ safe, w0: (b[i + 1] << 8) | b[i + 2], w1: (b[i + 3] << 8) | b[i + 4] });
        i += FRAME; bad = 0;
      } else {
        if (bad === 0) this.nResync++;
        i++; bad++;
      }
    }
    return out;
  }
}

/** Frame words → counts per turn (spec §6), with the MLX90520 sector fix at 0° per burst. */
export class Decoder {
  constructor(cfg) {
    this.mode = cfg.mode;
    this.vdp = cfg.vdp;
    this.rev = cfg.rev;
    this.nFix = 0;
  }
  counts(frames) {
    const n = frames.length, vdp = this.vdp, out = new Array(n);
    if (this.mode === 'CVDP') {
      const cum = new Int32Array(n);
      for (let i = 1; i < n; i++) {
        const d = frames[i].w0 - frames[i - 1].w0;
        cum[i] = cum[i - 1] + (d < -32768 ? 1 : d > 32768 ? -1 : 0);
      }
      let base = null;
      if (n > 2) {  // majority of (sector − cumulative wraps) mod VDP
        const votes = new Map();
        for (let i = 0; i < n; i++) {
          const k = ((((frames[i].w1 % vdp) - cum[i]) % vdp) + vdp) % vdp;
          votes.set(k, (votes.get(k) || 0) + 1);
        }
        let best = -1;
        for (const [k, c] of votes) if (c > best) { best = c; base = k; }
      }
      for (let i = 0; i < n; i++) {
        let s = frames[i].w1 % vdp;
        if (base !== null) {
          const f = (((base + cum[i]) % vdp) + vdp) % vdp;
          if (f !== s) this.nFix++;
          s = f;
        }
        out[i] = s * 65536 + frames[i].w0;
      }
      return out;
    }
    for (let i = 0; i < n; i++) {  // MLX90514 (or VER_CVDP 0): PA + 16-bit Vernier angle VA
      const pa = frames[i].w0, va = frames[i].w1;
      const sector = ((Math.round((va * vdp - pa) / 65536) % vdp) + vdp) % vdp;
      out[i] = sector * 65536 + pa;
    }
    return out;
  }
}

/** Residuals of a straight-line fit over one burst (spec §6.2, angle.py:burst_residual). Returns {res, slope}. */
export function lineResiduals(y) {
  const n = y.length;
  if (n < 4) return { res: [], slope: 0 };
  const xm = (n - 1) / 2;
  let ym = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) ym += y[i];
  ym /= n;
  for (let i = 0; i < n; i++) { sxx += (i - xm) ** 2; sxy += (i - xm) * (y[i] - ym); }
  const slope = sxy / sxx, res = new Float64Array(n);
  for (let i = 0; i < n; i++) res[i] = y[i] - (ym + slope * (i - xm));
  return { res, slope };
}

