// Angle units (docs/mlx905xx-webui-spec.md §6.1): everything from counts 0..REV−1, REV = VDP · 65536.

const group = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');  // narrow no-break space

/** Resolution text: "21 bit" for a power of two, else "18.32 bit". */
export function bitsText(rev) {
  const b = Math.log2(rev);
  return (Number.isInteger(b) ? String(b) : b.toFixed(2)) + ' bit';
}

export function angleUnits(counts, rev) {
  const deg = (counts * 360) / rev;
  const hs = Math.round(deg * 360000) % (360 * 360000);  // hundredths of an arcsecond, rounded once
  const d = Math.floor(hs / 360000), m = Math.floor((hs % 360000) / 6000), s = (hs % 6000) / 100;
  const rad = (counts * 2 * Math.PI) / rev;
  return {
    deg: deg.toFixed(4) + '°',
    dms: `${d}° ${String(m).padStart(2, '0')}′ ${s.toFixed(2).padStart(5, '0')}″`,
    lsb: `${group(counts)} / ${group(rev)} (${bitsText(rev)})`,
    rad: rad.toFixed(6) + ' rad',
    mrad: (rad * 1000).toFixed(3) + ' mrad',
  };
}

/** arcsec and µrad per LSB */
export const lsbArcsec = (rev) => 1296000 / rev;
export const lsbMicrorad = (rev) => (2e6 * Math.PI) / rev;
