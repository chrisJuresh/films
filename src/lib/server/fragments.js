// Reads the fragmented MP4 that ffmpeg writes to a pipe: the header, then one
// fragment for every keyframe, each with the time its picture starts and ends.

const HEADER = 8;
export function* boxes(buf, start = 0, end = buf.length) {
  while (start + HEADER <= end) {
    const size = buf.readUInt32BE(start);
    if (size < HEADER || start + size > end) return;
    yield { type: buf.toString('latin1', start + 4, start + 8), start: start + HEADER, end: start + size };
    start += size;
  }
}
export const inside = (buf, box, type) => [...boxes(buf, box.start, box.end)].filter((b) => b.type === type);

function videoTrack(header) {
  const moov = [...boxes(header)].find((b) => b.type === 'moov');
  for (const trak of moov ? inside(header, moov, 'trak') : []) {
    const [mdia] = inside(header, trak, 'mdia'), [tkhd] = inside(header, trak, 'tkhd');
    const [hdlr] = inside(header, mdia, 'hdlr'), [mdhd] = inside(header, mdia, 'mdhd');
    if (header.toString('latin1', hdlr.start + 8, hdlr.start + 12) !== 'vide') continue;
    return { id: header.readUInt32BE(tkhd.start + (header[tkhd.start] ? 20 : 12)), timescale: header.readUInt32BE(mdhd.start + (header[mdhd.start] ? 20 : 12)) };
  }
  return null;
}

/** When a fragment's picture starts and ends, in seconds. Null if it is only sound. */
function pictureTimes(moof, track) {
  const [outer] = boxes(moof);
  for (const traf of inside(moof, outer, 'traf')) {
    const [tfhd] = inside(moof, traf, 'tfhd'), [tfdt] = inside(moof, traf, 'tfdt');
    if (moof.readUInt32BE(tfhd.start + 4) !== track.id) continue;
    const flags = moof.readUIntBE(tfhd.start + 1, 3);
    const defaultDuration = flags & 0x8 ? moof.readUInt32BE(tfhd.start + 8 + (flags & 0x1 ? 8 : 0) + (flags & 0x2 ? 4 : 0)) : 0;
    const decodeStart = moof[tfdt.start] ? Number(moof.readBigUInt64BE(tfdt.start + 4)) : moof.readUInt32BE(tfdt.start + 4);
    let duration = 0, delay = null;
    for (const trun of inside(moof, traf, 'trun')) {
      const has = moof.readUIntBE(trun.start + 1, 3), count = moof.readUInt32BE(trun.start + 4);
      let at = trun.start + 8 + (has & 0x1 ? 4 : 0) + (has & 0x4 ? 4 : 0);
      for (let i = 0; i < count; i++) {
        duration += has & 0x100 ? moof.readUInt32BE(at) : defaultDuration;
        at += (has & 0x100 ? 4 : 0) + (has & 0x200 ? 4 : 0) + (has & 0x400 ? 4 : 0);
        if (has & 0x800) { delay ??= moof.readInt32BE(at); at += 4; }
      }
    }
    const start = decodeStart + (delay || 0);
    return { start: start / track.timescale, end: (start + duration) / track.timescale };
  }
  return null;
}

/** Feed it chunks. Calls onheader(bytes) once, then onfragment({ start, end, parts }). */
export function fragmentReader({ onheader, onfragment }) {
  let pending = [], size = 0, need = HEADER;
  let header = [], track = null, moof = null;
  const box = (buf) => {
    const type = buf.toString('latin1', 4, 8);
    if (type === 'moof') {
      if (header) { const all = Buffer.concat(header); header = null; track = videoTrack(all); onheader(all); }
      moof = buf;
    } else if (type === 'mdat' && moof) {
      onfragment({ ...(track && pictureTimes(moof, track)), parts: [moof, buf] });
      moof = null;
    } else header?.push(buf);                              // ftyp and moov; the index at the very end isn't needed
  };
  return (chunk) => {
    pending.push(chunk); size += chunk.length;
    while (size >= need) {
      const buf = pending.length === 1 ? pending[0] : Buffer.concat(pending, size);
      let at = 0;
      need = HEADER;
      while (buf.length - at >= HEADER) {
        const length = buf.readUInt32BE(at);
        if (length < HEADER) throw new Error('ffmpeg’s output could not be read.');
        if (buf.length - at < length) { need = length; break; }
        box(buf.subarray(at, at + length));
        at += length;
      }
      pending = at < buf.length ? [buf.subarray(at)] : []; size = buf.length - at;
    }
  };
}
