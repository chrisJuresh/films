// Where an .mp4 can be cut without re-encoding: its keyframes' times, from the index
// ("moov"). Only the index is read, never the film.
import { open } from 'node:fs/promises';
import { boxes, inside } from './fragments.js';

const MAX_INDEX = 256e6;

async function readIndex(file) {
  const head = Buffer.alloc(16);
  for (let at = 0, n = 0; n < 1000; n++) {
    if ((await file.read(head, 0, 16, at)).bytesRead < 8) return null;
    const short = head.readUInt32BE(0), size = short === 1 ? Number(head.readBigUInt64BE(8)) : short;
    if (size < 8) return null;                             // 0 means "to the end of the file", which the index never is
    if (head.toString('latin1', 4, 8) === 'moov') {
      if (size > MAX_INDEX) return null;
      const buf = Buffer.alloc(size);
      return (await file.read(buf, 0, size, at)).bytesRead === size ? buf : null;
    }
    at += size;
  }
  return null;
}

/** A table's rows of 32-bit numbers. */
function rows(buf, box, width) {
  const count = buf.readUInt32BE(box.start + 4), at = box.start + 8;
  if (at + count * width * 4 > box.end) throw new Error('The index is damaged.');
  return { count, get: (row, column = 0) => buf.readUInt32BE(at + (row * width + column) * 4) };
}

/** The video's keyframe `times` in seconds, or null if the file has no usable index. */
export async function mp4Keyframes(path) {
  const file = await open(path);
  let buf;
  try { buf = await readIndex(file); } finally { await file.close(); }
  if (!buf) return null;
  const one = (box, ...path) => path.reduce((b, type) => b && inside(buf, b, type)[0], box);
  const [moov] = boxes(buf);
  for (const trak of inside(buf, moov, 'trak')) {
    const hdlr = one(trak, 'mdia', 'hdlr'), mdhd = one(trak, 'mdia', 'mdhd'), stbl = one(trak, 'mdia', 'minf', 'stbl');
    if (!hdlr || !mdhd || !stbl || buf.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue;
    const [stss, stts, ctts] = ['stss', 'stts', 'ctts'].map((t) => one(stbl, t));
    if (!stss || !stts) return null;
    const scale = buf.readUInt32BE(mdhd.start + (buf[mdhd.start] ? 20 : 12));

    // An edit list says how much of the track to leave out at the start.
    let skipped = 0;
    const elst = one(trak, 'edts', 'elst');
    if (elst) {
      const long = buf[elst.start] === 1, count = buf.readUInt32BE(elst.start + 4), size = long ? 20 : 12;
      if (count !== 1) return null;                        // anything cleverer isn't worth following
      if (elst.start + 8 + size > elst.end) return null;
      skipped = long ? Number(buf.readBigInt64BE(elst.start + 16)) : buf.readInt32BE(elst.start + 12);
      if (skipped < 0) return null;
    }

    const keys = rows(buf, stss, 1), durations = rows(buf, stts, 2), delays = ctts && rows(buf, ctts, 2);
    const times = [];
    let run = 0, runStart = 0, decoded = 0, delayRun = 0, delayStart = 0;
    for (let k = 0; k < keys.count; k++) {
      const sample = keys.get(k) - 1;                      // they are in order, so each table is walked once
      while (run < durations.count && sample >= runStart + durations.get(run)) { decoded += durations.get(run) * durations.get(run, 1); runStart += durations.get(run++); }
      if (run >= durations.count) break;
      let delay = 0;
      if (delays) {
        while (delayRun < delays.count && sample >= delayStart + delays.get(delayRun)) delayStart += delays.get(delayRun++);
        if (delayRun < delays.count) delay = delays.get(delayRun, 1) | 0;
      }
      times.push((decoded + (sample - runStart) * durations.get(run, 1) + delay - skipped) / scale);
    }
    return times.length ? { times: times.sort((a, b) => a - b) } : null;
  }
  return null;
}
