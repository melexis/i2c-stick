// MLX90901 (Tactaxis force module) over Melexis IO SCPI. Protocol from the trophy-hand demo's Python driver
// (mlx90901-trophy-hand-demo-py/mlx90901_ftdi/mlx90901_i2c.py, FT4222): every command is framed as
// [cmd, body…, CRC-8] with the CRC over [SA, cmd, body…]; every reply as [status, data…, CRC-8] with the CRC over
// [SA, status, data…]. CRC-8: polynomial 0x2F, init 0, no reflection.
//
// The driver writes and reads with a repeated START, but the module also answers with a STOP in between (bench
// 2026-12-01, F446 2.2.0), so the existing SCPI commands do: SM with :I2C:EXCHange (3 bytes out, 2 back), RM and
// Tare with :I2C:MemReaD (the command byte + CRC as a 2-byte "address"). Bench numbers: the measurement takes
// < 2 ms (SM;RM in one line returns the old frame 2 times out of 3; a 2 ms pause gives a new frame every time).

export const SA = 0x5A;
const CRC8 = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x2F) & 0xFF : (c << 1) & 0xFF;
    t[i] = c;
  }
  return t;
})();
export function crc8(bytes) {
  let c = 0;
  for (const b of bytes) c = CRC8[c ^ b];
  return c;
}
const hx = (v) => '0x' + v.toString(16).toUpperCase().padStart(2, '0');

// SM flags (Python start_single_measurement): bit0 temperature, bit3 localization, bit4 force angle,
// bit5 normal force, bit6 force vector, bit7 contact. The demo asks for localization + force vector.
const SM_FLAGS = (1 << 3) | (1 << 6);
const frame = (...b) => [...b, crc8([SA, ...b])];
const SM = frame(0x10, SM_FLAGS);            // 10 48 E9
const RM = frame(0x20);                      // 20 BA
const TARE = frame(0xE4);                    // E4 03
const memAddr = ([cmd, crc]) => '0x' + ((cmd << 8) | crc).toString(16).toUpperCase();
export const CMD = {
  sm: `:I2C:EXCHange ${hx(SA)},2,${SM.map(hx).join(',')}`,
  rm: `:I2C:MemReaD ${hx(SA)},${memAddr(RM)},2,12`,    // status, Fx Fy Fz, Lx Ly (int16 LE), CRC
  tare: `:I2C:MemReaD ${hx(SA)},${memAddr(TARE)},2,2`,
};

// Scaling (driver): force X/Y ±25 N, Z ±100 N full scale on int16; localization 0.01 mm per LSB.
const F_XY = 25 / 32767, F_Z = 100 / 32767, L_MM = 327.67 / 32767;

export class LinkError extends Error {}

export class Sensor {
  constructor(link) { this.link = link; }

  async cmd(line, timeout) {
    const r = await this.link.scpi(line, { log: false, timeout });
    if (r.status !== 'OK') throw new LinkError(`${line} → (${r.status}) ${r.text}`.trim());
    return r.text;
  }
  async bytes(line) {
    return ((await this.cmd(line)).match(/[0-9a-fA-F]{2}/g) || []).map((x) => parseInt(x, 16));
  }
  // [status, crc] / [status, data…, crc] → status, or throws on a bad length or CRC
  static check(b, n, what) {
    if (b.length !== n) throw new LinkError(`${what}: ${b.length} bytes, expected ${n}`);
    if (crc8([SA, ...b.slice(0, -1)]) !== b[n - 1]) throw new LinkError(`${what}: CRC error`);
    return b[0];
  }

  /** I²C on at 400 kHz (the demo's speed), then one RM: the module answers or this throws. */
  async connect() {
    await this.cmd(':I2C:INIT');
    await this.cmd(':I2C:FREQuency 400k');
    // A full frame, not a bare RM: after a power-up the module answers an RM that has no SM before it with junk
    // (the SM reply padded with ff → CRC error; bench 2026-12-03, F446 and KB2040). The 5 ms also keep the first
    // SM of the loop the pacing distance (page.js PERIOD_MS) away from this one.
    try {
      await this.start();
      await new Promise((r) => setTimeout(r, 5));
      await this.read();
    } catch (e) {
      throw new LinkError(`No MLX90901 answers at ${hx(SA)} (${e.message}). Check the I²C cable and the module's supply.`);
    }
  }
  async start() { return Sensor.check(await this.bytes(CMD.sm), 2, 'start measurement'); }
  /** → {status, count, f: [fx, fy, fz] N, l: [lx, ly] mm} in the module's own axes (raw order and signs) */
  async read() {
    const b = await this.bytes(CMD.rm);
    const status = Sensor.check(b, 12, 'read measurement');
    const d = new DataView(new Uint8Array(b).buffer), v = (i) => d.getInt16(1 + 2 * i, true);
    return { status, count: status >> 3, f: [v(0) * F_XY, v(1) * F_XY, v(2) * F_Z], l: [v(3) * L_MM, v(4) * L_MM] };
  }
  async tare() { return Sensor.check(await this.bytes(CMD.tare), 2, 'tare'); }
}

// The demo's 1-D Kalman filter (process noise q, measurement noise r), per sample.
export class Kalman {
  constructor(q, r) { this.q = q; this.r = r; this.reset(0); }
  reset(x) { this.x = x; this.p = 1; }
  update(z) {
    this.p += this.q;
    const k = this.p / (this.p + this.r);
    this.x += k * (z - this.x);
    this.p *= 1 - k;
    return this.x;
  }
}
