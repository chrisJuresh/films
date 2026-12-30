// Watching in the browser, for films a browser can't open as they are.
//
// The film is offered as HLS: a playlist of short segments, so the player can skip
// anywhere and only the part being watched is prepared. Two ways to make them:
//   * "original": the picture is copied untouched and only the sound is converted.
//     Costs the server next to nothing. Cut at the film's own keyframes.
//   * "1080" and "720": the picture is converted too, on the graphics chip, for
//     browsers that can't show the original and connections that can't carry it.
//
// One ffmpeg runs for each player, straight through from wherever it last skipped to.
// It writes to a pipe that is only read a few segments ahead, so it waits for the
// viewer, and nothing is ever written to disk.
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { matroskaKeyframes } from './matroska.js';
import { fragmentReader } from './fragments.js';
import { VAAPI_DEVICE } from './media.js';
import { hdrTable } from './hdr.js';

const SEGMENT_SECONDS = 4;
const MAX_GAP = 20;                                       // keyframes further apart than this make skipping slow
const AHEAD = 3, AHEAD_BYTES = 96e6;                      // how far to work ahead of the viewer
const MAX_SESSIONS = 6, IDLE_MS = 60_000;
const SHIFT = 10;                                         // keeps every time positive; players only look at differences

/* ---------- what is in the file ---------- */

function run(command, args, timeout) {
  return new Promise((resolve, reject) => {
    const p = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} could not read the film.`))));
  });
}

/** The name browsers know a video format by, to ask whether they can play it. */
export function codecName(v) {
  const hex = (n) => n.toString(16).padStart(2, '0');
  const tenBit = /10/.test(v.pix_fmt || '');
  if (v.codec_name === 'h264') {
    const profile = { 'Constrained Baseline': '42e0', Baseline: '4200', Main: '4d00', High: '6400' }[v.profile];
    return profile && v.level > 0 ? `avc1.${profile}${hex(v.level)}` : null;
  }
  if (v.codec_name === 'hevc') return /^Main( 10)?$/.test(v.profile) && v.level > 0 ? `hvc1.${tenBit ? '2.4' : '1.6'}.L${v.level}.B0` : null;
  if (v.codec_name === 'av1') return v.profile === 'Main' && v.level >= 0 ? `av01.0.${String(v.level).padStart(2, '0')}M.${tenBit ? '10' : '08'}` : null;
  return null;
}

/** Cut points at least SEGMENT_SECONDS apart, or null if these keyframes won't do. */
export function cutAt(keyframes, duration) {
  if (!keyframes?.length || keyframes[0] > 1) return null;
  const starts = [keyframes[0]];
  for (const [i, time] of keyframes.entries()) {
    if (i && time - keyframes[i - 1] > MAX_GAP) return null;
    if (time - starts.at(-1) >= SEGMENT_SECONDS && duration - time > 1.5) starts.push(time);
  }
  return duration - keyframes.at(-1) > MAX_GAP ? null : starts;
}
const cutEvenly = (duration) => Array.from({ length: Math.max(1, Math.ceil((duration - 1.5) / SEGMENT_SECONDS)) }, (_, i) => i * SEGMENT_SECONDS);

async function keyframesOf(path) {
  if (/\.(mkv|webm)$/i.test(path)) return matroskaKeyframes(path);
  if (!/\.(mp4|m4v|mov)$/i.test(path)) return null;
  // ffmpeg reads these from the index too, when told to skip everything else.
  const list = await run('ffmpeg', ['-v', 'error', '-discard:v', 'nokey', '-copyts', '-i', path, '-map', '0:v:0', '-c', 'copy', '-f', 'framecrc', '-'], 15_000);
  const [, num, den] = /^#tb 0: (\d+)\/(\d+)/m.exec(list) || [];
  return num ? list.split('\n').filter((l) => /^0,/.test(l)).map((l) => Number(l.split(',')[2]) * num / den) : null;
}

async function inspect(path, size) {
  const { format = {}, streams = [] } = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path], 30_000));
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(format.duration);
  if (!v || !(duration > 0)) throw new Error('There is no picture in this file.');
  // Dolby Vision profile 5 has no ordinary picture inside: untouched, it plays green and purple.
  const dolbyOnly = v.side_data_list?.some((d) => d.dv_profile === 5);
  const codec = dolbyOnly ? null : codecName(v);
  const cuts = codec ? cutAt(await keyframesOf(path).catch(() => null), duration) : null;
  const [n, d] = String(v.avg_frame_rate || '').split('/').map(Number);
  return {
    path, duration, height: v.height, width: v.width, codec, audio: a?.codec_name || null, video: v.index, sound: a?.index ?? null,
    hdr: { smpte2084: 'PQ', 'arib-std-b67': 'HLG' }[v.color_transfer] || null, hevc: v.codec_name === 'hevc',
    copyAudio: a?.codec_name === 'aac' && a.profile === 'LC' && a.channels <= 2,
    container: /\.webm$/i.test(path) ? 'video/webm' : /\.(mp4|m4v|mov)$/i.test(path) ? 'video/mp4' : null, vcodec: v.codec_name,
    fps: n > 0 && d > 0 ? n / d : 24, bitrate: Math.round((size * 8) / duration), cuts
  };
}

const _films = new Map();                                 // path -> { key, film }
/** What's in a film file and where it can be cut. Remembered until the file changes. */
export async function filmFile(path) {
  const { size, mtimeMs } = await stat(path);
  const key = `${size}:${mtimeMs}`, hit = _films.get(path);
  if (hit?.key === key) return hit.film;
  const film = inspect(path, size);
  _films.delete(path);
  _films.set(path, { key, film });
  if (_films.size > 50) _films.delete(_films.keys().next().value);
  film.catch(() => { if (_films.get(path)?.film === film) _films.delete(path); });
  return film;
}

/** What to ask a browser about, to know if it can open the file as it is. Null if none can. */
export function directType(film) {
  const picture = film.codec || { vp8: 'vp8', vp9: 'vp09.00.40.08' }[film.vcodec];
  const sound = { aac: 'mp4a.40.2', mp3: 'mp4a.6B', opus: 'opus', vorbis: 'vorbis', flac: 'flac' }[film.audio];
  if (!film.container || !picture || (film.audio && !sound)) return null;
  return `${film.container}; codecs="${[picture, sound].filter(Boolean).join(', ')}"`;
}

/* ---------- playlists ---------- */

const CONVERTED = { 1080: { bandwidth: 12e6, codec: 'avc1.640028' }, 720: { bandwidth: 5e6, codec: 'avc1.64001f' } };
const cutsFor = (film, quality) => (quality === 'original' ? film.cuts : cutEvenly(film.duration));

/** The versions on offer, best first. The player moves down if the connection can't keep up. */
export function qualities(film, { original = true } = {}) {
  const list = original && film.cuts ? [{ name: 'original', height: film.height, width: film.width, bandwidth: Math.round(film.bitrate * 1.3), codec: film.codec }] : [];
  for (const height of [1080, 720]) {
    const { bandwidth, codec } = CONVERTED[height];
    if (list.length ? bandwidth > film.bitrate * 0.8 : height === 720 && film.height <= 576) continue;   // no smaller than what's there
    const h = Math.min(height, film.height);
    list.push({ name: String(height), height: h, width: Math.round((film.width * h) / film.height / 2) * 2, bandwidth, codec });
  }
  return list;
}

export function masterPlaylist(film, options, query = '') {
  const sound = film.sound === null ? '' : ',mp4a.40.2';
  return ['#EXTM3U', '#EXT-X-VERSION:7', ...qualities(film, options).flatMap((q) =>
    [`#EXT-X-STREAM-INF:BANDWIDTH=${q.bandwidth},RESOLUTION=${q.width}x${q.height},CODECS="${q.codec}${sound}",VIDEO-RANGE=${(q.name === 'original' && film.hdr) || 'SDR'}`, `${q.name}.m3u8${query}`])].join('\n') + '\n';
}

export function playlist(film, quality, query = '') {
  const cuts = cutsFor(film, quality);
  const lengths = cuts.map((t, i) => (cuts[i + 1] ?? film.duration) - t);
  return ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-PLAYLIST-TYPE:VOD', `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...lengths))}`, `#EXT-X-MAP:URI="${quality}-header.mp4${query}"`,
    ...lengths.flatMap((s, i) => [`#EXTINF:${s.toFixed(5)},`, `${quality}-${i}.m4s${query}`]), '#EXT-X-ENDLIST'].join('\n') + '\n';
}

/* ---------- making the segments ---------- */

// Converting is tried entirely on the graphics chip first, and with less and less of it
// there if that fails: not every chip can adapt HDR, or read every format. The first way
// that works is remembered.
const WAYS = ['chip', 'chip-hdr-by-processor', 'chip-encode', 'processor'];
const _way = new Map();                                   // kind of film -> way
const kindOf = (film) => `${film.vcodec}:${film.hdr}`;
const waysFor = (film) => WAYS.filter((w) => film.hdr || w !== 'chip-hdr-by-processor');

export function ffmpegArgs(film, quality, start, way) {
  const copy = quality === 'original';
  const size = `w=-2:h='min(${quality},ih)'`;
  const input = [], picture = [];
  if (copy) {
    // ffmpeg looks for the keyframe 0.13 s before the time it is given, to be safe.
    input.push('-noaccurate_seek', '-ss', String(start ? start + 0.135 : 0));
    picture.push('-c:v', 'copy', ...(film.hevc ? ['-tag:v', 'hvc1'] : []));
  } else {
    input.push('-ss', String(start));
    if (way !== 'processor') input.push('-init_hw_device', `vaapi=gpu:${VAAPI_DEVICE}`, '-filter_hw_device', 'gpu');
    if (way === 'chip' || way === 'chip-hdr-by-processor') input.push('-hwaccel', 'vaapi', '-hwaccel_device', 'gpu', '-hwaccel_output_format', 'vaapi');
    const table = film.hdr && way !== 'chip' ? hdrTable().replace(/\\/g, '/').replace(/:/g, '\\\\:') : '';
    const sdr = table && `scale=in_color_matrix=bt2020:in_range=tv,format=gbrp10,lut3d=file=${table}:interp=tetrahedral,scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,`;
    const filter = {
      chip: film.hdr ? `scale_vaapi=${size}:format=p010,tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709` : `format=nv12|p010|vaapi,hwupload,scale_vaapi=${size}:format=nv12`,
      'chip-hdr-by-processor': `format=nv12|p010|vaapi,hwupload,scale_vaapi=${size}:format=p010,hwdownload,format=p010,${sdr}format=nv12,hwupload`,
      'chip-encode': `scale=${size},${sdr}format=nv12,hwupload`,
      processor: `scale=${size},${sdr}format=yuv420p`
    }[way];
    picture.push('-vf', filter, ...(way === 'processor' ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21'] : ['-c:v', 'h264_vaapi', '-qp', '22']),
      ...(film.hdr ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : []),
      '-profile:v', 'high', '-g', '600', '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`);
  }
  return ['-hide_banner', '-nostdin', '-v', 'error', ...input, '-copyts', '-i', film.path,
    '-map', `0:${film.video}`, ...(film.sound === null ? [] : ['-map', `0:${film.sound}`]), '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    ...picture, ...(film.copyAudio && copy ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-ac', '2', '-b:a', '192k']),
    '-output_ts_offset', String(SHIFT), '-avoid_negative_ts', 'disabled', '-use_editlist', '0', '-max_muxing_queue_size', '4096',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+frag_discont', 'pipe:1'];
}

const _headers = new Map();                               // film, quality and way -> the MP4 header, the same for every segment
class Session {
  #cuts; #first; #proc; #ready = new Map(); #parts = []; #making; #wanted; #waiting = new Set(); #ended = null; #ways;
  used = Date.now();

  constructor(player, film, quality, first) {
    Object.assign(this, { player, film, quality });
    this.#cuts = cutsFor(film, quality);
    this.#first = this.#making = this.#wanted = first;
    this.#ways = waysFor(film);
    this.#ways.splice(0, this.#ways.indexOf(_way.get(kindOf(film))));
    this.#start();
  }
  get failed() { return !!this.#ended?.error; }
  get position() { return this.#cuts[this.#wanted]; }
  /** Is this segment here already, or about to be? Otherwise it's quicker to start again from it. */
  covers(n) { return this.#ready.has(n) || (n >= this.#making && n <= Math.max(this.#making, this.#wanted) + AHEAD); }

  #start() {
    const converting = this.quality !== 'original';
    const proc = this.#proc = spawn('ffmpeg', ffmpegArgs(this.film, this.quality, this.#cuts[this.#first], this.#ways[0]), { stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '', worked = false;
    const read = fragmentReader({
      onheader: (bytes) => { this.header = bytes; this.#tell(); },
      onfragment: (f) => {
        if (!worked) { worked = true; if (converting) _way.set(kindOf(this.film), this.#ways[0]); }
        this.#add(f);
      }
    });
    const end = (error) => {
      if (proc !== this.#proc || this.#ended) return;
      if (error && converting && !worked && this.#ways.length > 1) { this.#ways.shift(); return this.#start(); }
      if (error) console.error(`Playing ${this.quality} of ${this.film.codec || 'a film'} stopped: ${error}`);
      if (this.#parts.length) this.#finish();
      this.#ended = { error };
      this.#tell();
    };
    proc.stdout.on('data', (chunk) => {
      if (proc !== this.#proc || this.#ended) return;
      try { read(chunk); } catch (e) { end(e.message); proc.kill('SIGKILL'); }
    });
    proc.stderr.on('data', (d) => { said = (said + d).slice(-500); });
    proc.on('error', (e) => end(e.message));
    proc.on('close', (code) => end(code === 0 ? null : said.trim().split('\n').pop() || `ffmpeg stopped (${code})`));
  }

  #add({ start, end, parts }) {
    const near = 0.03;                                     // times in the file are rounded
    const next = () => this.#cuts[this.#making + 1] ?? Infinity;
    if (start !== undefined) {
      if (start - SHIFT < this.#cuts[this.#first] - near) return;          // before the part we asked for
      while (start - SHIFT >= next() - near) this.#finish();
    }
    this.#parts.push(...parts);
    if (end - SHIFT >= next() - near) this.#finish();
  }
  #finish() {
    if (this.#parts.length) this.#ready.set(this.#making, Buffer.concat(this.#parts));
    this.#parts = [];
    this.#making++;
    this.#tell();
    this.#pace();
  }
  #pace() {
    let ahead = 0, bytes = 0;
    for (const [n, segment] of this.#ready) if (n > this.#wanted) { ahead++; bytes += segment.length; }
    if (ahead >= AHEAD || (ahead && bytes >= AHEAD_BYTES)) this.#proc.stdout.pause(); else this.#proc.stdout.resume();
  }
  #tell() { for (const look of [...this.#waiting]) look(); }
  #until(have) {
    return new Promise((resolve, reject) => {
      const look = () => {
        const value = have();
        if (!value && !this.#ended) return;
        this.#waiting.delete(look);
        if (value) resolve(value); else if (this.#ended.error) reject(new Error(this.#ended.error)); else resolve(null);
      };
      this.#waiting.add(look);
      look();
    });
  }

  waitForHeader() { return this.#until(() => this.header); }
  /** A segment's bytes, or null if the film turned out to end before it. */
  segment(n) {
    this.used = Date.now();
    this.#wanted = n;
    for (const old of this.#ready.keys()) if (old < n - 1) this.#ready.delete(old);
    this.#pace();
    return this.#until(() => this.#ready.get(n)).finally(() => { this.used = Date.now(); });
  }
  stop() {
    this.#ended ??= { error: 'The player moved on.' };
    this.#proc.kill('SIGKILL');
    this.#ready.clear();
    this.#tell();
  }
}

const _sessions = new Set();                              // oldest first
let _tidy = null;
function close(session) {
  session.stop();
  _sessions.delete(session);
  if (!_sessions.size) { clearInterval(_tidy); _tidy = null; }
}
function open(player, film, quality, first) {
  for (const s of _sessions) if (s.player === player && s.quality === quality) {
    if (s.film === film && !s.failed && s.covers(first)) return s;
    close(s);
  }
  const session = new Session(player, film, quality, first);
  _sessions.add(session);
  while (_sessions.size > MAX_SESSIONS) close([..._sessions].sort((a, b) => a.used - b.used)[0]);
  _tidy ??= setInterval(() => {
    for (const s of _sessions) if (Date.now() - s.used > IDLE_MS) close(s);      // paused for long: starts again when needed
  }, 10_000).unref();
  return session;
}
/** The player closed. */
export function stopPlaying(player) {
  for (const s of _sessions) if (s.player === player) close(s);
}

/** The start of every segment's MP4. The same ffmpeg then goes on to make the segments,
 *  so it begins where the player is, or for a new player where it will be (`at`). */
export async function headerFor(player, film, quality, at = 0) {
  const key = `${film.path}:${film.bitrate}:${quality}`;
  if (_headers.has(key)) return _headers.get(key);
  const cuts = cutsFor(film, quality), playing = [..._sessions].find((s) => s.player === player && s.film === film);
  const first = Math.max(0, cuts.findLastIndex((t) => t <= (playing?.position ?? at)));
  const header = await open(player, film, quality, first).waitForHeader();
  if (header) { _headers.set(key, header); if (_headers.size > 100) _headers.delete(_headers.keys().next().value); }
  return header;
}
export async function segmentFor(player, film, quality, n) {
  if (n >= cutsFor(film, quality).length) return null;
  const session = open(player, film, quality, n), segment = await session.segment(n);
  for (const s of _sessions) {                             // it has moved on from any older quality
    if (s === session) break;
    if (s.player === player) close(s);
  }
  return segment;
}
