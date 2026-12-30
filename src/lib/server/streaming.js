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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matroskaKeyframes } from './matroska.js';
import { mp4Keyframes } from './mp4.js';
import { fragmentReader } from './fragments.js';
import { VAAPI_DEVICE } from './media.js';
import { hdrTable } from './hdr.js';

const SEGMENT_SECONDS = 2;                                // or a little more. A skip has to wait for a whole one
const MAX_GAP = 20;                                       // keyframes further apart than this make skipping slow
const MAX_PAIR = 145e6;                                   // bytes. Browsers have to hold two neighbouring segments
const AHEAD = 6, AHEAD_BYTES = 96e6;                      // how far to work ahead of the viewer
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
  return /\.(mp4|m4v|mov)$/i.test(path) ? mp4Keyframes(path) : null;
}

/** Some films go on for minutes after their last picture, with only sound. This is when that last one
 *  is, or null if there are many more pictures, and the index just doesn't mention them. */
async function lastPicture(path, video, keyframe) {
  const list = await run('ffprobe', ['-v', 'error', '-select_streams', String(video), '-read_intervals', `${keyframe}%+#600`,
    '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', path], 15_000);
  const times = list.split('\n').map(parseFloat).filter((t) => t >= 0);
  return times.length && times.length < 600 ? times.reduce((a, b) => Math.max(a, b)) : null;
}
/** How the file's size is spread over the film: how many `bytes` in some `times` are, about every ten
 *  seconds. Busy scenes can need twice the average, so players use it to see how far ahead to get. */
function spread(index, duration, size) {
  const times = [0], bytes = [0];
  index?.bytes?.forEach((place, i) => {
    if (index.times[i] - times.at(-1) >= 10 && place > bytes.at(-1) && place < size && index.times[i] < duration) { times.push(index.times[i]); bytes.push(place); }
  });
  return { times: [...times.map((t) => Math.round(t * 10) / 10), duration], bytes: [...bytes, size] };
}
/** When the picture ends, which can be well before the sound does. */
function pictureEnd(v, duration, keyframes) {
  const [, h, m, s] = /^(\d+):(\d+):([\d.]+)/.exec(v.tags?.DURATION || v.tags?.['DURATION-eng'] || '') || [];
  const end = Number(v.duration) || (h ? h * 3600 + m * 60 + Number(s) : 0);
  return end > (keyframes?.at(-1) ?? duration / 2) && end < duration ? end : duration;   // ignore a label that can't be right
}
/** The steady rate to convert at. Some files' own claims are far too high. */
function steadyRate(v, interlaced) {
  const rate = (text) => { const [n, d] = String(text || '').split('/').map(Number); return n > 0 && d > 0 ? { text: `${n}/${d}`, value: n / d } : null; };
  const claimed = rate(v.r_frame_rate), average = rate(v.avg_frame_rate);
  if (claimed?.value <= 61 && !(interlaced && average && claimed.value > average.value * 1.5)) return claimed.text;
  return average?.value <= 61 ? average.text : '24000/1001';
}

async function inspect(path, size) {
  const { format = {}, streams = [] } = JSON.parse(await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path], 30_000));
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(format.duration);
  if (!v || !(duration > 0)) throw new Error('There is no picture in this file.');
  // Dolby Vision profile 5 has no ordinary picture inside: untouched, it plays green and purple.
  const dolbyOnly = v.side_data_list?.some((d) => d.dv_profile === 5);
  const interlaced = /^(tt|bb|tb|bt)$/.test(v.field_order || '');     // browsers would show it with combed edges
  const codec = dolbyOnly || interlaced ? null : codecName(v);
  const index = await keyframesOf(path).catch(() => null), keyframes = index?.times;
  let end = pictureEnd(v, duration, keyframes);
  if (keyframes && end - keyframes.at(-1) > MAX_GAP) end = (await lastPicture(path, v.index, keyframes.at(-1)).catch(() => null)) ?? end;
  const [n, d] = String(v.avg_frame_rate || '').split('/').map(Number);
  const bitrate = Math.round((size * 8) / duration), alone = Number(v.tags?.BPS || v.tags?.['BPS-eng']);
  // Untouched, only the picture is sent, with one small sound track: discs often have many large ones.
  const sent = Math.min(bitrate, alone > 0 ? alone + 192e3 : Infinity);
  let cuts = codec ? cutAt(keyframes, end) : null;
  if (cuts && index.bytes) {
    const places = cuts.map((t) => index.bytes[keyframes.indexOf(t)]);
    if (places.some((place, i) => ((places[i + 2] ?? size) - place) * (sent / bitrate) > MAX_PAIR)) cuts = null;
  }
  return {
    path, duration: end, dolbyOnly, interlaced, rate: steadyRate(v, interlaced), reorders: v.has_b_frames > 0, tag: v.codec_tag_string, height: v.height, width: v.width, codec, audio: a?.codec_name || null, video: v.index, sound: a?.index ?? null,
    hdr: { smpte2084: 'PQ', 'arib-std-b67': 'HLG' }[v.color_transfer] || null, hevc: v.codec_name === 'hevc',
    // Stereo normally leaves the subwoofer out. With so few speakers, it can be the only bass there is.
    keepBass: /^[234]\.1/.test(a?.channel_layout || ''),
    copyAudio: a?.codec_name === 'aac' && a.profile === 'LC' && a.channels <= 2,
    // Browsers know Matroska as WebM, if it only has these inside.
    container: /\.(mp4|m4v|mov)$/i.test(path) ? 'video/mp4' : /\.(mkv|webm)$/i.test(path) && /^(av1|vp8|vp9)$/.test(v.codec_name) && /^(opus|vorbis|undefined)$/.test(a?.codec_name) ? 'video/webm' : null, vcodec: v.codec_name,
    fps: n > 0 && d > 0 ? n / d : 24, bitrate, cuts,
    sent, profile: spread(index, duration, size)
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
  const picture = (film.tag === 'hev1' ? film.codec?.replace('hvc1', 'hev1') : film.codec) || { vp8: 'vp8', vp9: 'vp09.00.40.08' }[film.vcodec];
  const sound = { aac: 'mp4a.40.2', mp3: 'mp4a.6B', opus: 'opus', vorbis: 'vorbis', flac: 'flac' }[film.audio];
  if (!film.container || !picture || (film.audio && !sound)) return null;
  return `${film.container}; codecs="${[picture, sound].filter(Boolean).join(', ')}"`;
}

/* ---------- playlists ---------- */

// The sizes a picture can be converted to, and what each may use at most, in bits a second.
const SIZES = { 1440: [2560, 1440], 1080: [1920, 1080], 720: [1280, 720] };
const limitFor = (size) => { const pixels = size.width * size.height; return pixels < 5e5 ? 3e6 : pixels < 1e6 ? 5e6 : pixels < 2.1e6 ? 12e6 : 18e6; };
const cutsFor = (film, quality) => (quality === 'original' ? film.cuts : cutEvenly(film.duration));

/** The picture's size when it has to fit in one of those. It is never made larger. */
function fitted({ width, height }, quality) {
  const [w, h] = SIZES[quality], scale = Math.min(1, w / width, h / height);
  return { width: Math.round((width * scale) / 2) * 2, height: Math.round((height * scale) / 2) * 2, smaller: scale < 1 };
}

/** The versions on offer, best first: the untouched picture, if it can be cut, and converted ones. */
export function versions(film) {
  const sizes = ['1440', '1080', '720'].map((name) => ({ name, ...fitted(film, name) }));
  const converted = sizes.filter((size, i) => size.smaller || !sizes[i + 1] || sizes[i + 1].smaller);       // one at its own size is enough
  return [
    ...(film.cuts ? [{ name: 'original', width: film.width, height: film.height, bitrate: film.sent, codec: film.codec }] : []),
    ...converted.map(({ name, width, height }) => ({ name, width, height, bitrate: limitFor({ width, height }) * 0.75, codec: { 1440: 'avc1.640032', 1080: 'avc1.640028', 720: 'avc1.64001f' }[name] }))
  ];
}

/** One version of the film as HLS. The player picks it beforehand, so it never changes while playing. */
export function masterPlaylist(film, quality, query = '') {
  const v = versions(film).find((v) => v.name === quality), sound = film.sound === null ? '' : ',mp4a.40.2';
  return v && ['#EXTM3U', '#EXT-X-VERSION:7',
    `#EXT-X-STREAM-INF:BANDWIDTH=${Math.round(v.bitrate * 1.3)},RESOLUTION=${v.width}x${v.height},CODECS="${v.codec}${sound}",VIDEO-RANGE=${(quality === 'original' && film.hdr) || 'SDR'}`,
    `${quality}.m3u8${query}`].join('\n') + '\n';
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
// that works for a film is remembered, and an hour later all are tried again.
const WAY_MS = 3600_000;
const _way = new Map();                                   // path -> { way, since }
const waysFor = (film) => (film.dolbyOnly ? ['chip']        // nothing else here understands its colours
  : ['chip', film.hdr && 'chip-hdr-by-processor', 'chip-encode', 'processor'].filter(Boolean));
function remember(film, way) {
  if (_way.get(film.path)?.way === way) return;
  _way.set(film.path, { way, since: Date.now() });
  if (_way.size > 200) _way.delete(_way.keys().next().value);
}

export function ffmpegArgs(film, quality, start, way) {
  const copy = quality === 'original';
  const { width, height } = copy ? film : fitted(film, quality), size = `w=${width}:h=${height}`;
  const input = [], picture = [];
  if (copy) {
    // With reordered frames, ffmpeg looks for the keyframe 0.13 s before the time it is given.
    input.push('-noaccurate_seek', '-seek_timestamp', '1', '-ss', String(start ? start + (film.reorders ? 0.135 : 0.005) : 0));
    picture.push('-c:v', 'copy', ...(film.hevc ? ['-tag:v', 'hvc1'] : []));
  } else {
    input.push('-ss', String(start));
    if (!/\.(mkv|webm)$/i.test(film.path)) input.push('-start_at_zero');      // recordings often start at some other time
    const adapt = way === 'chip' && (film.hdr || film.dolbyOnly);
    if (way !== 'processor') input.push('-init_hw_device', `vaapi=gpu:${VAAPI_DEVICE}`, ...(adapt ? ['-init_hw_device', 'vulkan=vk@gpu'] : []), '-filter_hw_device', adapt ? 'vk' : 'gpu');
    if (way === 'chip' || way === 'chip-hdr-by-processor') input.push('-hwaccel', 'vaapi', '-hwaccel_device', 'gpu', '-hwaccel_output_format', 'vaapi');
    const table = film.hdr && way !== 'chip' ? hdrTable(film.hdr).replace(/\\/g, '/').replace(/:/g, '\\\\:') : '';
    const sdr = table && `scale=in_color_matrix=bt2020:in_range=tv,format=gbrp10,lut3d=file=${table}:interp=tetrahedral,scale=out_color_matrix=bt709:out_range=tv,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,`;
    // A steady rate from exactly here, repeating pictures where the film has none.
    const steady = `fps=${film.rate}:start_time=${start},`;
    const resized = `${film.interlaced ? 'bwdif=mode=send_frame:deint=interlaced,' : ''}scale=${size}`;
    const onChip = `format=nv12|p010|vaapi,hwupload,${film.interlaced ? 'deinterlace_vaapi=auto=1,' : ''}scale_vaapi=${size}`;
    const filter = {
      // HDR goes through libplacebo, which is what mpv uses. (The chip's own tonemap_vaapi is far too dark.)
      chip: adapt ? `scale_vaapi=${size}:format=p010,hwmap=derive_device=vulkan,libplacebo=tonemapping=bt.2390:peak_detect=0:deband=0:upscaler=bilinear:downscaler=bilinear`
        + ':colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=nv12,hwdownload,format=nv12,hwupload=derive_device=vaapi' : `${onChip}:format=nv12`,
      'chip-hdr-by-processor': `${onChip}:format=p010,hwdownload,format=p010,${sdr}format=nv12,hwupload`,
      'chip-encode': `${resized},${sdr}format=nv12,hwupload`,
      processor: `${resized},${sdr}format=yuv420p`
    }[way];
    const most = limitFor({ width, height });
    picture.push('-vf', steady + filter, ...(way === 'processor' ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21'] : ['-c:v', 'h264_vaapi', '-b:v', String(most * 0.7)]),
      '-maxrate', String(most), '-bufsize', String(most * 2),
      ...(film.hdr || film.dolbyOnly ? ['-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709'] : []),
      '-profile:v', 'high', '-g', '600', '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`);
  }
  return ['-hide_banner', '-nostdin', '-v', 'error', ...input, '-copyts', '-i', film.path,
    '-map', `0:${film.video}`, ...(film.sound === null ? [] : ['-map', `0:${film.sound}`]), '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    ...picture, ...(film.copyAudio && copy ? ['-c:a', 'copy'] : [...(film.keepBass ? ['-af', 'aresample=lfe_mix_level=0.5'] : []), '-c:a', 'aac', '-ac', '2', '-b:a', '192k']),
    '-output_ts_offset', String(SHIFT), '-avoid_negative_ts', 'disabled', '-use_editlist', '0', '-max_muxing_queue_size', '4096',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+frag_discont', 'pipe:1'];
}

const _behind = new Set();                                // sessions converting something a viewer is waiting for
let _onConverting = () => {};
/** Be told (true or false) when viewers start or stop waiting for the server to convert something, so
 *  that other heavy work can make way. Not while a film plays on with plenty ready. */
export function onConverting(listener) { _onConverting = listener; if (_behind.size) listener(true); }
function behind(session, is) {
  const before = _behind.size > 0;
  if (is) _behind.add(session); else _behind.delete(session);
  if (before !== _behind.size > 0) _onConverting(!before);
}

const _headers = new Map();                               // film, quality and way -> the MP4 header, the same for every segment
class Session {
  #cuts; #first; #proc; #ready = new Map(); #parts = []; #making; #wanted; #waiting = new Set(); #ended = null; #ways; #known; #works = false;
  used = Date.now();

  constructor(player, film, quality, first) {
    Object.assign(this, { player, film, quality });
    this.#cuts = cutsFor(film, quality);
    this.#first = this.#making = this.#wanted = first;
    this.#known = _way.get(film.path)?.way;
    this.#ways = this.#known ? [this.#known] : waysFor(film);
    this.#hurry();
    this.#start();
  }
  get failed() { return !!this.#ended?.error; }
  /** Is this segment here already, or about to be? Otherwise it's quicker to start again from it. */
  covers(n) { return this.#ready.has(n) || (n >= this.#making && n <= Math.max(this.#making, this.#wanted) + AHEAD); }

  #start() {
    const converting = this.quality !== 'original';
    const proc = this.#proc = spawn('ffmpeg', ffmpegArgs(this.film, this.quality, this.#cuts[this.#first], this.#ways[0]), { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MESA_SHADER_CACHE_DIR: join(tmpdir(), 'films-shaders') } });
    let said = '';
    const read = fragmentReader({
      onheader: (bytes) => { this.header = bytes; this.#tell(); },
      onfragment: (f) => {
        if (!this.#works) { this.#works = true; if (converting) remember(this.film, this.#ways[0]); this.#tell(); }
        this.#add(f);
      }
    });
    const end = (error) => {
      if (proc !== this.#proc || this.#ended) return;
      if (error && converting && !this.#works) {
        if (this.#ways.length > 1) { this.#ways.shift(); return this.#start(); }
        _way.delete(this.film.path);                       // it used to work, so next time try them all
      }
      if (error) console.error(`Playing ${this.quality} of ${this.film.codec || 'a film'} stopped: ${error}`);
      if (this.#parts.length) this.#finish();
      if (error && converting && this.#works && this.#making < this.#cuts.length) {      // died part of the way: use the next way from now on
        const ways = waysFor(this.film), next = ways[ways.indexOf(this.#ways[0]) + 1];
        if (next) remember(this.film, next);
      }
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
  #hurry() { behind(this, this.quality !== 'original' && !this.#ended && !this.#ready.has(this.#wanted)); }
  #tell() { this.#hurry(); for (const look of [...this.#waiting]) look(); }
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

  /** The header, once this way of converting has proved to work: another way's would differ. */
  waitForHeader() { return this.#until(() => this.#works && this.header); }
  /** A segment's bytes, or null if the film turned out to end before it. */
  segment(n) {
    this.used = Date.now();
    this.#wanted = n;
    for (const old of this.#ready.keys()) if (old < n - 1) this.#ready.delete(old);
    this.#hurry();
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
  for (const s of _sessions) if (s.player === player) {
    if (s.film === film && s.quality === quality && !s.failed && s.covers(first)) return s;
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
 *  so it begins where the player will be (`at`). */
export async function headerFor(player, film, quality, at = 0) {
  const known = _way.get(film.path);
  if (known && known.way !== waysFor(film)[0] && Date.now() - known.since > WAY_MS) _way.delete(film.path);
  const key = () => `${film.path}:${film.bitrate}:${quality}:${quality === 'original' ? '' : _way.get(film.path)?.way}`;
  if (_headers.has(key())) return _headers.get(key());
  // Some players ask for this and a segment at the same moment, and the segment knows best where to start.
  const making = () => [..._sessions].find((s) => s.player === player && s.film === film && s.quality === quality && !s.failed);
  let session = making() ?? open(player, film, quality, Math.max(0, cutsFor(film, quality).findLastIndex((t) => t <= at))), header;
  for (;;) {
    try { header = await session.waitForHeader(); break; }
    catch (e) { const next = making(); if (!next || next === session) throw e; session = next; }
  }
  if (header) { _headers.set(key(), header); if (_headers.size > 100) _headers.delete(_headers.keys().next().value); }
  return header;
}
export async function segmentFor(player, film, quality, n) {
  return n < cutsFor(film, quality).length ? open(player, film, quality, n).segment(n) : null;
}
