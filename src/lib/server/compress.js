// Making the compressed copy of a film: as small as it can be while nobody could
// tell it from the original on the screen it is made for, a Dell S3220DGF (32",
// 2560x1440, with its HDR off), or through a hi-fi. The original is only ever read.
//
//   picture   AV1, 10-bit. Never scaled up, and only down to what the screen can show.
//             The quality is found per film: short clips from across it are compressed
//             and compared with the original, and the smallest setting that still can't
//             be told apart is used for the whole film. HDR becomes ordinary video, as the
//             player would show it here: that looks the same and takes less room.
//   sound     the main track in the film's own language, and the main one in English, with
//             all their channels (but height speakers, which Opus has no place for, are mixed
//             into the front): Opus at rates where listening tests can't separate it from the
//             source. Tracks that are already AAC, MP3 or Opus are left as they are, since
//             compressing them twice would only hurt.
//   the rest  English subtitles, chapters and fonts, unchanged.
//
// It is a Matroska file, the only container that holds the picture subtitles from
// Blu-rays. mpv plays it as it is, and so do browsers, which see a WebM.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFile } from 'node:fs';
import { availableParallelism, constants, setPriority, tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSdr } from './hdr.js';

const SCREEN = { width: 2560, height: 1440 };
const PRESET = 6;                                    // slower ones only save a little more space, at the same quality
// Lower is better and bigger, and film grain starts to go beyond 26. Very grainy films never score well
// enough, as VMAF takes every speck that lands a little differently for damage. `best` is where they stop:
// even enlarged, their frames can't be told from the original's at 28, and at 8 the copy is as big as the film.
const CRF = { best: 20, start: 23, most: 26 };
const CLIPS = 16, CLIP_SECONDS = 2.5;                // many short ones: how much room a film needs changes from scene to scene
/** Points of VMAF a copy may lose. People notice a difference at about 6: this allows less than
 *  half that on average, and less than one whole step in the worst twentieth of frames. */
export const MAY_LOSE = { mean: 2.5, worst: 5 };
export const WORTHWHILE = 0.8;                       // a copy bigger than this share of the original isn't worth having

// The comparing needs an ffmpeg with libvmaf, which Debian's doesn't have (see deploy/Dockerfile).
const FFMPEG = process.env.COMPRESS_FFMPEG || 'ffmpeg';

// Intel's chip can read the original, which is exact and saves the processor a fifth of the work. It has no
// AV1 encoder, its HEVC needs about three times the room, and its resizing scores worse, so it does nothing else.
const CHIP = process.env.VAAPI_DEVICE;
let _chip;
const chipWorks = () => (_chip ??= !CHIP ? Promise.resolve(false)
  : run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-init_hw_device', `vaapi=chip:${CHIP}`, '-f', 'lavfi', '-i', 'nullsrc=duration=0.1', '-f', 'null', '-']).then(() => true, () => false));
/** For before `-i`. What the chip can't read, ffmpeg reads by itself. */
const readBy = (chip) => (chip ? ['-hwaccel', 'vaapi', '-hwaccel_device', CHIP] : []);

/** Stopped on purpose: not the film's fault, so it isn't recorded against it. */
export class Stopped extends Error {}

/** Can anything be compressed here at all? Throws if not. For telling a bad film from a bad server. */
export async function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'films-compress-'));
  try {
    const film = ['-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=0.5'];
    await run(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-v', 'error', ...film, '-vf', 'format=yuv420p10le', ...pictureCodec(CRF.start), 'clip.mkv'], { cwd: dir });
    const filter = pictureFilter({ width: 320, height: 180, color_transfer: 'smpte2084' });
    await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', 'clip.mkv', ...film, '-lavfi', `[1:v]${filter}[o];[0:v]${filter}[c];[c][o]libvmaf`, '-f', 'null', '-'], { cwd: dir });
    await probe(join(dir, 'clip.mkv'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// Linux keeps freed memory apart for each thread, and with 180 of them that grew to 12 GB. This holds it at 3.
const TIDY = { MALLOC_ARENA_MAX: '2', MALLOC_MMAP_THRESHOLD_: '1048576' };

// Even at the lowest priority this slows down converting a film for someone who is watching, so it can be frozen.
const _running = new Set();
let _frozen = false, _thaw;
const freezeOrThaw = (p) => { if (process.platform !== 'win32') p.kill(_frozen ? 'SIGSTOP' : 'SIGCONT'); };
function freeze(on) {
  _frozen = on;
  _running.forEach(freezeOrThaw);
}
/** Freeze everything run() has started or will start, until told `false`. It carries on where it was
 *  after a quiet moment, as people often skip a few times in a row. */
export function makeWay(on, quiet = 3000) {
  clearTimeout(_thaw);
  if (on) freeze(true);
  else if (_frozen) _thaw = setTimeout(freeze, quiet, false);
}

/** Run ffmpeg or ffprobe behind everything else on the machine. Resolves with { out, err }. */
export function run(command, args, { signal, cwd, onLine } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Stopped());
    const p = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd, env: { ...process.env, ...TIDY } });
    try { setPriority(p.pid, constants.priority.PRIORITY_LOW); } catch { /* it just competes a little more */ }
    if (process.platform === 'linux' && p.pid) writeFile(`/proc/${p.pid}/oom_score_adj`, '1000', () => {});   // if memory runs out, this goes first
    _running.add(p);
    if (_frozen) freezeOrThaw(p);
    let out = '', err = '', line = '';
    const stop = () => p.kill('SIGKILL');
    signal?.addEventListener('abort', stop, { once: true });
    p.stdout.setEncoding('utf8').on('data', (d) => {
      if (!onLine) { out += d; return; }
      const lines = (line + d).split('\n');
      line = lines.pop();
      lines.forEach(onLine);
    });
    p.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-20_000); });
    p.on('error', (e) => { _running.delete(p); signal?.removeEventListener('abort', stop); reject(e); });
    p.on('close', (code) => {
      _running.delete(p);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new Stopped());
      else if (code === 0) resolve({ out, err });
      else reject(new Error(err.trim().split('\n').pop() || `${command} stopped (${code})`));
    });
  });
}

/* ---- what is in the file ---- */
export async function probe(path, options) {
  const { out } = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path], options);
  const { format = {}, streams = [] } = JSON.parse(out);
  return { duration: Number(format.duration) || 0, size: Number(format.size) || 0, streams };
}

const isPicture = (s) => s.codec_type === 'video' && !s.disposition?.attached_pic;

const interlaced = (v) => ['tt', 'bb', 'tb', 'bt'].includes(v.field_order);

/** Why a film is better left as it is, or null. */
export function reasonToKeep({ streams, duration }, force = false) {
  const v = streams.find(isPicture);
  if (!v) throw new Error('There is no picture in this file.');
  if (!(duration > 60)) throw new Error('Couldn’t tell how long this film is.');
  const vision = (v.side_data_list || []).find((d) => /DOVI/.test(d.side_data_type || ''));
  if (vision && Number(vision.dv_bl_signal_compatibility_id) === 0) return 'It’s in a kind of Dolby Vision that can’t be converted without changing its colours.';
  if (interlaced(v) && !force) return 'Its picture is interlaced, which can’t be compressed without changing it.';
  return null;
}

/* ---- the settings for a film ---- */
const HDR = { smpte2084: 'PQ', 'arib-std-b67': 'HLG' };
export function pictureFilter(v) {
  const box = v.width > SCREEN.width || v.height > SCREEN.height
    ? `scale=w=${SCREEN.width}:h=${SCREEN.height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos+accurate_rnd+full_chroma_int,` : '';
  const sdr = HDR[v.color_transfer] ? `${toSdr(HDR[v.color_transfer], 'gbrp12')},sidedata=mode=delete,` : '';     // what it says about its HDR goes too
  return `${interlaced(v) ? 'bwdif=mode=send_frame,' : ''}${box}${sdr}format=yuv420p10le`;
}
const pictureCodec = (crf) => ['-c:v', 'libsvtav1', '-preset', String(PRESET), '-crf', String(crf),
  '-svtav1-params', 'tune=0:enable-variance-boost=1:lp=4', '-fps_mode:v', 'passthrough'];   // the boost is for dark, flat areas, where banding shows; lp=4 needs far less memory than all cores, and is as quick

const LOSSY_AND_PLAYABLE = ['aac', 'mp3', 'opus', 'vorbis'];
const TEXT_SUBTITLES = ['mov_text', 'text'];
const SUBTITLES = ['subrip', 'ass', 'ssa', 'webvtt', 'hdmv_pgs_subtitle', 'hdmv_text_subtitle', 'dvd_subtitle', 'dvb_subtitle', ...TEXT_SUBTITLES];
/** The speakers to compress a track for: the nearest to its own that Opus has. ffmpeg would take
 *  stereo to be nearest to 2.1 and leave the subwoofer out, so those with one get 5.1. */
export const opusSpeakers = (a) => (/^[234]\.1$/.test(a.channel_layout || '') ? '5.1' : 'mono|stereo|3.0|quad|5.0|5.1|6.1|7.1');

/** kbit/s at which Opus can't be told from its source, and never more than a lossy source has itself. */
export function opusRate(a) {
  const ch = a.channels || 2;
  const enough = ch <= 1 ? 160 : ch === 2 ? 256 : ch <= 6 ? 512 : 768;
  const has = ['ac3', 'eac3'].includes(a.codec_name) ? Math.round(Number(a.bit_rate) / 1000) || Infinity : Infinity;
  return Math.max(Math.min(enough, has), 64 * ch);
}

const isCommentary = (s) => !!s.disposition?.comment || /comment|trivia/i.test(s.tags?.title || '');
const isExtra = (s) => isCommentary(s) || !!s.disposition?.visual_impaired || /descri|narrat|isolated|music.only|karaoke/i.test(s.tags?.title || '');
const languageNames = new Intl.DisplayNames(['en'], { type: 'language' });
// Where that and Radarr have different names for a language, or one of them is more precise.
const SAME = { Flemish: 'Dutch', Bangla: 'Bengali', Cantonese: 'Chinese', Mandarin: 'Chinese', Filipino: 'Tagalog', Unknown: null, Original: null };
const plainName = (name) => { const word = name?.split(' ')[0]; return word in SAME ? SAME[word] : word || null; };      // "Norwegian Bokmål", "Portuguese (Brazil)"
/** "jpn" -> "Japanese", as Radarr says it, or null if the file doesn't say. */
function languageOf(stream) {
  const code = stream.tags?.language;
  if (!code || code === 'und') return null;
  try { return plainName(languageNames.of(Intl.getCanonicalLocales(code)[0].split('-')[0])); } catch { return null; }
}
/** The tracks a copy gets: one soundtrack in the film's own language, which goes first and is the one
 *  switched on, one in English, and the English subtitles. Where it isn't known which language is the
 *  film's own, or none of the soundtracks is in it, they all stay, as leaving out the wrong one is worse. */
export function chooseTracks(streams, language) {
  const own = plainName(language || '');
  const sound = streams.filter((s) => s.codec_type === 'audio' && s.channels);
  const films = sound.every(isExtra) ? sound : sound.filter((s) => !isExtra(s));
  const main = (name) => { const list = films.filter((s) => languageOf(s) === name); return list.find((s) => s.disposition?.default) || list[0]; };
  const first = own && (main(own) || main(null));
  if (!first) return streams;
  const kept = [...new Set([first, main('English')])].filter(Boolean).map((s) => ({ ...s, disposition: { ...s.disposition, default: s === first ? 1 : 0 } }));
  const rest = streams.filter((s) => s.codec_type !== 'audio' && (s.codec_type !== 'subtitle' || (!isCommentary(s) && ['English', null].includes(languageOf(s)))));
  return [...rest.filter(isPicture), ...kept, ...rest.filter((s) => !isPicture(s))];
}

/** ffmpeg's arguments, apart from the video quality search. */
export function encodeArgs(info, src, out, crf, chip = false) {
  const v = info.streams.find(isPicture);
  const decode = [], map = ['-map', `0:${v.index}`], codec = [];
  let a = 0, s = 0, t = 0;
  for (const stream of info.streams) {
    const from = ['-map', `0:${stream.index}`];
    if (stream.codec_type === 'audio' && stream.channels) {
      map.push(...from);
      if (LOSSY_AND_PLAYABLE.includes(stream.codec_name)) codec.push(`-c:a:${a}`, 'copy');
      else {
        // Dolby decoders squash loud and quiet together unless told not to.
        if (['ac3', 'eac3'].includes(stream.codec_name)) decode.push(`-drc_scale:${stream.index}`, '0');
        codec.push(`-c:a:${a}`, 'libopus', `-b:a:${a}`, `${opusRate(stream)}k`, `-filter:a:${a}`, `aformat=channel_layouts=${opusSpeakers(stream)}`);
      }
      a++;
    } else if (stream.codec_type === 'subtitle' && SUBTITLES.includes(stream.codec_name)) {
      map.push(...from);
      codec.push(`-c:s:${s++}`, TEXT_SUBTITLES.includes(stream.codec_name) ? 'srt' : 'copy');
    } else if (stream.codec_type === 'attachment' && stream.tags?.mimetype && stream.tags?.filename) {
      map.push(...from);
      codec.push(`-c:t:${t++}`, 'copy');
    }
  }
  // Which tracks are on by default comes along from the film. Left to itself, ffmpeg switches the first
  // subtitles on in a film where none are; it leaves them all alone once it's told about any one track.
  const marksOf = (stream) => Object.entries(stream.disposition || {}).filter(([, set]) => set).map(([name]) => name).join('+') || '0';
  const sound = info.streams.filter((stream) => stream.codec_type === 'audio' && stream.channels);
  const marks = ['-disposition:v:0', marksOf(v), ...sound.flatMap((stream, i) => [`-disposition:a:${i}`, marksOf(stream)])];
  return ['-hide_banner', '-nostdin', '-y', '-v', 'error', ...decode, ...readBy(chip), '-i', src, ...map,
    '-vf', pictureFilter(v), ...pictureCodec(crf), ...codec,
    ...marks,
    '-max_muxing_queue_size', '9999', '-cues_to_front', '1', '-progress', 'pipe:1', '-nostats', '-f', 'matroska', out];
}

/* ---- finding the quality ---- */
const mean = (list) => list.reduce((a, b) => a + b, 0) / list.length;

/** Points of VMAF lost, from per-frame scores and the scores the original gets against itself
 *  (which is under 100 where nothing moves, so 100 can't be the yardstick). */
export function lost(scores, perfect) {
  const losses = scores.map((s, i) => Math.max(0, (perfect[i] ?? 100) - s)).sort((a, b) => a - b);
  return { mean: mean(losses), worst: losses[Math.floor((losses.length - 1) * 0.95)] };
}
export const looksTheSame = (loss) => loss.mean <= MAY_LOSE.mean && loss.worst <= MAY_LOSE.worst;

/** The smallest setting that looks the same, trying as few as possible.
 *  `attempt(crf)` resolves with { crf, loss, size }. Null means no copy worth having can be made. */
export async function findQuality(attempt, originalSize, { force = false } = {}) {
  let low = CRF.best, high = CRF.most, best = null, crf = CRF.start;
  while (low <= high) {
    const tried = await attempt(crf);
    if (looksTheSame(tried.loss)) { best = tried; low = crf + 1; }
    else {
      // Better quality only gets bigger, so this film has nothing to give.
      if (!force && !best && tried.size > originalSize * WORTHWHILE) return null;
      high = crf - 1;
      if (crf === CRF.best) best = tried;            // grain: see CRF
    }
    crf = Math.floor((low + high + 1) / 2);
  }
  return !force && best.size > originalSize * WORTHWHILE ? null : best;
}

/** Reads what ffmpeg says as it goes, and tells `heard` how much is done (from 0 to 1) and written (bytes).
 *  It counts frames, as the time ffmpeg gives stands still while a film has no subtitles. */
export function follow(info, heard) {
  const [frames, seconds] = (info.streams.find(isPicture).avg_frame_rate || '').split('/').map(Number);
  const total = info.duration * (frames / seconds) || Infinity;
  let done = 0;
  return (line) => {
    const [, name, value] = /^(frame|total_size)=\s*(\d+)/.exec(line) || [];
    if (name === 'frame') done = value / total;
    if (name === 'total_size') heard(done, Number(value));
  };
}

/** Is a half-made copy (`done` from 0 to 1) going to be too big to be worth having? A film may need
 *  more room at the start than later on, so it gets some leeway there. */
export const headingOver = (written, done, originalSize) => done > 0.05 && written > originalSize * WORTHWHILE * (0.1 + 0.9 * done);

async function tryOut(info, src, chip, options) {
  const v = info.streams.find(isPicture);
  const filter = pictureFilter(v);
  const dir = mkdtempSync(join(tmpdir(), 'films-compress-'));
  const clips = Array.from({ length: CLIPS }, (_, i) => String(Math.floor(info.duration * (0.08 + (0.84 * i) / (CLIPS - 1)))));
  const clip = (at) => ['-ss', at, '-t', String(CLIP_SECONDS), ...readBy(chip), '-i', src];
  const count = 'settb=1/24,setpts=N';               // pair the frames up by number: their times are rounded differently
  const threads = Math.min(16, availableParallelism());
  async function score(inputs, graph) {
    await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', ...inputs, '-lavfi', `${graph}libvmaf=log_fmt=json:log_path=vmaf.json:n_threads=${threads}`, '-f', 'null', '-'], { ...options, cwd: dir });
    return JSON.parse(readFileSync(join(dir, 'vmaf.json'), 'utf8')).frames.map((f) => f.metrics.vmaf);
  }
  // The rest of the file hardly depends on the setting.
  const others = info.streams.reduce((n, s) => n + (s.codec_type !== 'audio' ? 0 : LOSSY_AND_PLAYABLE.includes(s.codec_name) ? Number(s.bit_rate) || 0 : opusRate(s) * 1000), 0) / 8;
  const perfect = [];
  async function attempt(crf) {
    const scores = [], ideal = [];
    let bytes = 0;
    for (const [i, at] of clips.entries()) {
      const out = join(dir, 'clip.mkv');
      await run(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-v', 'error', ...clip(at), '-map', `0:${v.index}`, '-vf', filter, ...pictureCodec(crf), out], options);
      bytes += statSync(out).size;
      perfect[i] ??= await score(clip(at), `[0:${v.index}]${filter},${count},split[a][b];[a][b]`);
      const got = await score(['-i', out, ...clip(at)], `[0:v]format=yuv420p10le,${count}[copy];[1:${v.index}]${filter},${count}[original];[copy][original]`);
      scores.push(...got);
      ideal.push(...got.map((_, n) => perfect[i][n] ?? 100));
    }
    if (!scores.length) throw new Error('Couldn’t compare the compressed clips with the original.');
    return { crf, loss: lost(scores, ideal), size: Math.round((bytes / (CLIPS * CLIP_SECONDS) + others) * info.duration) };
  }
  return { attempt, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Compress a film. Resolves with { size, crf, loss }, or { keep: 'why the original is the one to use' }.
 *  `language` is the one the film was made in ("Japanese"): see chooseTracks.
 *  `force` makes a copy even if it isn't smaller, for browsers that can't play the original.
 *  `room(bytes)` is asked before the long part whether that much can be written. */
export async function compress(src, out, { force = false, language = null, signal, room, onProgress = () => {} } = {}) {
  const info = await probe(src, { signal });
  info.streams = chooseTracks(info.streams, language);
  const keep = reasonToKeep(info, force);
  if (keep) return { keep };
  onProgress({ stage: 'testing', percent: null });
  const chip = await chipWorks();
  const clips = await tryOut(info, src, chip, { signal });
  let best;
  try { best = await findQuality(clips.attempt, info.size, { force }); } finally { clips.done(); }
  const small = { keep: 'It’s already as small as it can get without looking worse.' };
  if (!best) return small;
  await room?.(best.size);

  const tooBig = new AbortController();
  try {
    onProgress({ stage: 'compressing', percent: 0 });
    await run(FFMPEG, encodeArgs(info, src, out, best.crf, chip), { signal: AbortSignal.any([tooBig.signal, ...(signal ? [signal] : [])]), onLine: follow(info, (done, written) => {
      onProgress({ stage: 'compressing', percent: Math.min(99, Math.floor(done * 100)) });
      if (!force && headingOver(written, done, info.size)) tooBig.abort();
    }) });
    // Never let a copy that stops early stand in for the film.
    const made = await probe(out, { signal });
    if (Math.abs(made.duration - info.duration) > Math.max(5, info.duration * 0.01)) throw new Error('The compressed copy came out shorter than the film.');
    if (!force && made.size > info.size * WORTHWHILE) { rmSync(out, { force: true }); return small; }
    return { size: made.size, crf: best.crf, loss: best.loss };
  } catch (e) {
    rmSync(out, { force: true });
    if (tooBig.signal.aborted && !signal?.aborted) return small;
    throw e;
  }
}
