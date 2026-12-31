// HDR shown as ordinary video looks grey. This is the colour change from one to the
// other (BT.2020 PQ or HLG to BT.709), worked out in advance as a table: many times quicker
// for ffmpeg than calculating each pixel. Like mpv, it leaves everything up to normal
// brightness alone and only squeezes what is brighter, along the BT.2390 curve.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SIZE = 33;                                          // steps per colour
const WHITE = 203, PEAK = 1000;                           // brightness of ordinary white, and of the film's highlights, in nits
const TO_709 = [[1.6605, -0.5876, -0.0728], [-0.1246, 1.1329, -0.0083], [-0.0182, -0.1006, 1.1187]];

const M1 = 0.1593017578125, M2 = 78.84375, C1 = 0.8359375, C2 = 18.8515625, C3 = 18.6875;
const nits = (pq) => { const p = pq ** (1 / M2); return 10000 * (Math.max(p - C1, 0) / (C2 - C3 * p)) ** (1 / M1); };
const pq = (n) => { const y = (n / 10000) ** M1; return ((C1 + C2 * y) / (1 + C3 * y)) ** M2; };

/** HLG, the broadcasters' HDR, as a 1000-nit screen shows it. */
function hlgNits(rgb) {
  const scene = rgb.map((v) => (v <= 0.5 ? (v * v) / 3 : (Math.exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12));
  const y = 0.2627 * scene[0] + 0.678 * scene[1] + 0.0593 * scene[2];
  return scene.map((v) => PEAK * y ** 0.2 * v);
}

function squeeze(n) {
  const top = pq(WHITE) / pq(PEAK), knee = 1.5 * top - 0.5;
  const x = Math.min(1, pq(n) / pq(PEAK));
  if (x < knee) return n;
  const t = (x - knee) / (1 - knee);
  return nits(pq(PEAK) * ((2 * t ** 3 - 3 * t ** 2 + 1) * knee + (t ** 3 - 2 * t ** 2 + t) * (1 - knee) + (3 * t ** 2 - 2 * t ** 3) * top));
}

export function hdrToSdr(rgb, kind = 'PQ') {
  const light = kind === 'HLG' ? hlgNits(rgb) : rgb.map(nits), brightest = Math.max(...light, 1e-6);
  const scale = squeeze(brightest) / brightest / WHITE;   // all three alike, so colours keep their hue
  return TO_709.map((row) => Math.min(1, Math.max(0, row.reduce((sum, k, i) => sum + k * light[i] * scale, 0))) ** (1 / 2.2));
}

const _tables = {};
/** ffmpeg filters that turn HDR into ordinary video. */
export function toSdr(kind, format = 'gbrp10') {
  const table = hdrTable(kind).replace(/\\/g, '/').replace(/:/g, '\\\\:');
  return `scale=in_color_matrix=bt2020:in_range=tv,format=${format},lut3d=file=${table}:interp=tetrahedral,scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709`;
}

/** The table as a file ffmpeg's lut3d can read. */
function hdrTable(kind) {
  if (_tables[kind]) return _tables[kind];
  const lines = [`LUT_3D_SIZE ${SIZE}`], at = (i) => i / (SIZE - 1);
  for (let b = 0; b < SIZE; b++) for (let g = 0; g < SIZE; g++) for (let r = 0; r < SIZE; r++) {
    lines.push(hdrToSdr([at(r), at(g), at(b)], kind).map((v) => v.toFixed(5)).join(' '));
  }
  const file = join(tmpdir(), `films-hdr-${kind}.cube`);
  writeFileSync(file, lines.join('\n') + '\n');
  return (_tables[kind] = file);
}
