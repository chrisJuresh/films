// HDR shown as ordinary video looks grey. This is the colour change from one to the
// other (BT.2020 PQ or HLG to BT.709), worked out in advance as a table: many times quicker
// for ffmpeg than calculating each pixel. The curve was picked by eye on a screen without
// HDR, against mpv's own conversion: it keeps detail in faces that mpv's flattens.
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SIZE = 33;                                          // steps per colour
const WHITE = 203, PEAK = 1000, KNEE = 0.6, TOP = PEAK / WHITE;                           // brightness of ordinary white, and of the film's highlights, in nits
const TO_709 = [[1.6605, -0.5876, -0.0728], [-0.1246, 1.1329, -0.0083], [-0.0182, -0.1006, 1.1187]];

const M1 = 0.1593017578125, M2 = 78.84375, C1 = 0.8359375, C2 = 18.8515625, C3 = 18.6875;
const nits = (pq) => { const p = pq ** (1 / M2); return 10000 * (Math.max(p - C1, 0) / (C2 - C3 * p)) ** (1 / M1); };

/** HLG, the broadcasters' HDR, as a 1000-nit screen shows it. */
function hlgNits(rgb) {
  const scene = rgb.map((v) => (v <= 0.5 ? (v * v) / 3 : (Math.exp((v - 0.55991073) / 0.17883277) + 0.28466892) / 12));
  const y = 0.2627 * scene[0] + 0.678 * scene[1] + 0.0593 * scene[2];
  return scene.map((v) => PEAK * y ** 0.2 * v);
}

/** Mobius: leaves the darker 60% alone and bends what is above it, so `TOP` comes out as 1. */
function squeeze(n) {
  if (n <= KNEE) return n;
  const a = (-KNEE * KNEE * (TOP - 1)) / (KNEE * KNEE - 2 * KNEE + TOP), b = (KNEE * KNEE - 2 * KNEE * TOP + TOP) / (TOP - 1);
  return ((b * b + 2 * b * KNEE + KNEE * KNEE) / (b - a)) * ((n + a) / (n + b));
}

export function hdrToSdr(rgb, kind = 'PQ') {
  const light = (kind === 'HLG' ? hlgNits(rgb) : rgb.map(nits)).map((n) => n / WHITE);
  const plain = TO_709.map((row) => row.reduce((sum, k, i) => sum + k * light[i], 0));
  const brightest = Math.max(...plain, 1e-6), scale = squeeze(brightest) / brightest;       // all three alike, so colours keep their hue
  return plain.map((v) => Math.min(1, Math.max(0, v * scale)) ** (1 / 2.4));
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
