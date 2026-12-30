// Where a film can be cut without re-encoding: the times of its keyframes, read from
// the index ("Cues") at the end of an .mkv. That takes a few milliseconds, where
// finding them by reading the film would take minutes.
import { open } from 'node:fs/promises';

const SEGMENT = 0x18538067, SEEK_HEAD = 0x114d9b74, SEEK = 0x4dbb, SEEK_ID = 0x53ab, SEEK_POSITION = 0x53ac;
const INFO = 0x1549a966, TIMESTAMP_SCALE = 0x2ad7b1, TRACKS = 0x1654ae6b, TRACK = 0xae, TRACK_NUMBER = 0xd7, TRACK_TYPE = 0x83;
const CUES = 0x1c53bb6b, CUE_POINT = 0xbb, CUE_TIME = 0xb3, CUE_POSITIONS = 0xb7, CUE_TRACK = 0xf7, CUE_CLUSTER = 0xf1, CLUSTER = 0x1f43b675;
const MAX_ELEMENT = 64e6;                                 // far more than any real index

/** An element's id, and where its content starts and ends. Null if cut short. */
function element(buf, at) {
  const number = (keepMarker) => {
    const first = buf[at];
    const length = first ? Math.clz32(first) - 23 : 9;
    if (length > 8 || at + length > buf.length) return null;
    let value = keepMarker ? first : first & (0xff >> length), unknown = value === 0xff >> length;
    for (let i = 1; i < length; i++) { value = value * 256 + buf[at + i]; unknown &&= buf[at + i] === 0xff; }
    at += length;
    return { value, unknown };
  };
  if (at >= buf.length) return null;
  const id = number(true), size = id && number(false);
  return size && { id: id.value, start: at, end: size.unknown ? Infinity : at + size.value };
}
/** The elements inside another, up to the first that is damaged. */
function* children(buf, start = 0, end = buf.length) {
  for (let e; start < end && (e = element(buf, start)) && e.end <= end; start = e.end) yield e;
}
const uint = (buf, e) => { if (e.end - e.start > 8) return NaN; let v = 0; for (let i = e.start; i < e.end; i++) v = v * 256 + buf[i]; return v; };

/** The video's keyframes, or null if the file has no usable index: their `times` in seconds, and how
 *  many `bytes` into the file each is. */
export async function matroskaKeyframes(path) {
  const file = await open(path);
  try {
    const read = async (at, length) => {
      const buf = Buffer.alloc(length);
      return buf.subarray(0, (await file.read(buf, 0, length, at)).bytesRead);
    };
    const load = async (at) => {                           // one whole element, by its place in the file
      const e = element(await read(at, 16), 0);
      return e && e.end <= MAX_ELEMENT ? { id: e.id, body: await read(at + e.start, e.end - e.start), next: at + e.end } : null;
    };

    const head = await read(0, 64 * 1024);
    let segment = element(head, 0);
    while (segment && segment.id !== SEGMENT) segment = element(head, segment.end);
    if (!segment) return null;

    const found = new Map();                               // id -> content
    let at = segment.start, looked = 0;
    while (looked++ < 1000 && !(found.has(CUES) && found.has(INFO) && found.has(TRACKS))) {
      const e = element(await read(at, 16), 0);
      if (!e || e.id === CLUSTER || !Number.isFinite(e.end)) break;       // the film itself starts here
      if ([SEEK_HEAD, INFO, TRACKS, CUES].includes(e.id)) {
        const { body } = (await load(at)) || {};
        if (body) found.set(e.id, body);
      }
      at += e.end;
    }
    const seekHead = found.get(SEEK_HEAD);
    if (seekHead) for (const seek of children(seekHead)) {
      if (seek.id !== SEEK) continue;
      const parts = [...children(seekHead, seek.start, seek.end)];
      const id = parts.find((e) => e.id === SEEK_ID), position = parts.find((e) => e.id === SEEK_POSITION);
      const wanted = id && uint(seekHead, id);
      if (!position || found.has(wanted) || ![INFO, TRACKS, CUES].includes(wanted)) continue;
      const e = await load(segment.start + uint(seekHead, position));
      if (e?.id === wanted) found.set(wanted, e.body);
    }
    const info = found.get(INFO), tracks = found.get(TRACKS), cues = found.get(CUES);
    if (!info || !tracks || !cues) return null;

    const scale = [...children(info)].find((e) => e.id === TIMESTAMP_SCALE);
    const seconds = (scale ? uint(info, scale) : 1e6) / 1e9;
    let video = null;
    for (const track of children(tracks)) {
      if (track.id !== TRACK) continue;
      const parts = [...children(tracks, track.start, track.end)];
      const type = parts.find((e) => e.id === TRACK_TYPE), number = parts.find((e) => e.id === TRACK_NUMBER);
      if (type && number && uint(tracks, type) === 1) { video = uint(tracks, number); break; }
    }
    const places = new Map();                              // time -> place
    for (const point of children(cues)) {
      if (point.id !== CUE_POINT) continue;
      let time = null, place = null;
      for (const e of children(cues, point.start, point.end)) {
        if (e.id === CUE_TIME) time = uint(cues, e);
        else if (e.id === CUE_POSITIONS) {
          const parts = [...children(cues, e.start, e.end)], cluster = parts.find((p) => p.id === CUE_CLUSTER);
          if (parts.some((p) => p.id === CUE_TRACK && uint(cues, p) === video)) place ??= segment.start + (cluster ? uint(cues, cluster) : NaN);
        }
      }
      if (place !== null && time >= 0 && time !== null && !places.has(time)) places.set(time, place);
    }
    const all = [...places].sort(([a], [b]) => a - b);
    return all.length ? { times: all.map(([time]) => time * seconds), bytes: all.map(([, place]) => place) } : null;
  } finally { await file.close(); }
}
