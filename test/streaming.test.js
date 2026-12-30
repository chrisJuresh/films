// Watching in the browser, with real files made by ffmpeg. Skipped where it isn't installed.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matroskaKeyframes } from '../src/lib/server/matroska.js';
import { codecName, cutAt, directType, filmFile, headerFor, masterPlaylist, onConverting, playlist, segmentFor, stopPlaying, versions } from '../src/lib/server/streaming.js';

const skip = spawnSync('ffmpeg', ['-version']).status !== 0 && 'ffmpeg is not installed';
const dir = mkdtempSync(join(tmpdir(), 'films-stream-'));
const mkv = join(dir, 'film.mkv'), avi = join(dir, 'old.avi'), mp4 = join(dir, 'surround.mp4');
const make = (out, ...args) => spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24000/1001:d=60', '-f', 'lavfi', '-i', 'sine=r=48000:d=60', ...args, out]);
before(() => {
  if (skip) return;
  make(mkv, '-c:v', 'libx264', '-preset', 'veryfast', '-bf', '3', '-g', '120', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-ac', '6');
  make(avi, '-c:v', 'mpeg4', '-c:a', 'mp3');
  make(mp4, '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'ac3');
});
after(() => { for (let n = 1; n < 5; n++) stopPlaying(`player-${n}`); rmSync(dir, { recursive: true, force: true, maxRetries: 10 }); });

/** When the first and last pictures and sounds of some segments are, as a player would see them. */
function times(...parts) {
  const { stdout } = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'packet=codec_type,pts_time', '-of', 'csv=p=0', '-'], { input: Buffer.concat(parts) });
  const all = { video: [], audio: [] };
  for (const line of stdout.toString().trim().split(/\r?\n/)) { const [type, t] = line.split(','); all[type].push(Number(t) - 10); }
  return Object.fromEntries(Object.entries(all).map(([k, v]) => [k, [Math.min(...v), Math.max(...v)]]));
}
const near = (a, b, within = 0.06) => assert.ok(Math.abs(a - b) <= within, `${a} is not near ${b}`);

test('cut points are at least a few seconds apart, and unusable keyframes are refused', () => {
  assert.deepEqual(cutAt([0, 1, 5, 6, 10, 19.5], 20), [0, 5, 10]);         // none in the last moments
  assert.equal(cutAt([0, 50], 60), null);
  assert.equal(cutAt([5, 10], 20), null);
  assert.equal(cutAt(null, 20), null);
});

test('formats are described the way browsers name them', () => {
  assert.equal(codecName({ codec_name: 'h264', profile: 'High', level: 41 }), 'avc1.640029');
  assert.equal(codecName({ codec_name: 'h264', profile: 'High 10', level: 41, pix_fmt: 'yuv420p10le' }), null);
  assert.equal(codecName({ codec_name: 'hevc', profile: 'Main 10', level: 153, pix_fmt: 'yuv420p10le' }), 'hvc1.2.4.L153.B0');
  assert.equal(codecName({ codec_name: 'av1', profile: 'Main', level: 8, pix_fmt: 'yuv420p10le' }), 'av01.0.08M.10');
});

test('an mkv is cut at its own keyframes, and every segment is where the playlist says', { skip }, async () => {
  const film = await filmFile(mkv);
  const keyframes = await matroskaKeyframes(mkv), whole = readFileSync(mkv);
  near(keyframes.times[0], 0); near(keyframes.times[1], 5.005);
  for (const place of keyframes.bytes) assert.equal(whole.readUInt32BE(place), 0x1f43b675);      // each really is a cluster
  assert.equal(film.codec, 'avc1.64000d');
  assert.equal(directType(film), null);
  const list = playlist(film, 'original', '?player=p');
  assert.equal(list.match(/#EXTINF/g).length, film.cuts.length);
  near(list.match(/#EXTINF:([\d.]+)/g).reduce((sum, l) => sum + Number(l.slice(8)), 0), film.duration);

  const header = await headerFor('player-1', film, 'original');
  for (const n of [0, 1, 2, 7, 8, 3, film.cuts.length - 1]) {                // straight on, forwards, back, and the end
    const { video, audio } = times(header, await segmentFor('player-1', film, 'original', n));
    near(video[0], film.cuts[n]);
    near(video[1], (film.cuts[n + 1] ?? 60) - 1 / 24);
    near(audio[0], film.cuts[n], 0.15);
  }
  assert.equal(await segmentFor('player-1', film, 'original', 99), null);
  stopPlaying('player-1');
});

test('segments that follow each other leave no gap in the sound', { skip }, async () => {
  const film = await filmFile(mkv), header = await headerFor('player-2', film, 'original');
  const parts = [];
  for (const n of [4, 5, 6]) parts.push(await segmentFor('player-2', film, 'original', n));
  const { stdout } = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', '-'], { input: Buffer.concat([header, ...parts]) });
  const at = stdout.toString().trim().split(/\r?\n/).map(Number);
  assert.ok(at.length > 600);
  for (let i = 1; i < at.length; i++) near(at[i] - at[i - 1], 1024 / 48000, 0.002);
  stopPlaying('player-2');
});

test('an mp4 whose sound browsers can’t play keeps its picture too', { skip }, async () => {
  const film = await filmFile(mp4);
  assert.equal(directType(film), null);
  assert.ok(film.cuts.length > 3);
});

test('a film no browser can show is converted, here without a graphics chip', { skip }, async () => {
  const film = await filmFile(avi);
  assert.equal(film.cuts, null);
  assert.deepEqual(versions(film).map((v) => v.name), ['720']);              // it's tiny: nothing larger to offer
  assert.match(masterPlaylist(film, '720', '?file=copy'), /RESOLUTION=320x240,CODECS="avc1\.64001f,mp4a\.40\.2".*\n720\.m3u8\?file=copy\n$/);
  assert.equal(masterPlaylist(film, 'original'), undefined);
  const header = await headerFor('player-3', film, '1080', 21);
  for (const n of [10, 11, 1]) {
    const { video } = times(header, await segmentFor('player-3', film, '1080', n));
    near(video[0], n * 2);
    near(video[1], n * 2 + 2 - 1 / 24);
  }
  stopPlaying('player-3');
});

test('only versions smaller than the film are made, in its own shape', () => {
  const sizes = (width, height) => versions({ width, height, cuts: [0], sent: 1, codec: 'x' }).map((v) => `${v.name} ${v.width}x${v.height}`);
  assert.deepEqual(sizes(3840, 1600), ['original 3840x1600', '1440 2560x1066', '1080 1920x800', '720 1280x534']);
  assert.deepEqual(sizes(1920, 1080), ['original 1920x1080', '1080 1920x1080', '720 1280x720']);
  assert.deepEqual(sizes(720, 576), ['original 720x576', '720 720x576']);
});

test('the profile says where in the file each moment is', { skip }, async () => {
  const { profile: { times, bytes } } = await filmFile(mkv);
  assert.equal(times[0], 0); assert.equal(bytes[0], 0);
  near(times.at(-1), 60, 0.2); assert.equal(bytes.at(-1), readFileSync(mkv).length);
  assert.ok(times.length >= 5 && times.length === bytes.length);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] > times[i - 1] && bytes[i] > bytes[i - 1]);
});

test('stopping while a segment is being made lets go of the request', { skip }, async () => {
  const film = await filmFile(avi);
  const waiting = segmentFor('player-4', film, '1080', 3);
  stopPlaying('player-4');
  await assert.rejects(waiting, /moved on/);
});

test('other work is asked to make way only while someone waits for a conversion', { skip }, async () => {
  const film = await filmFile(avi), copied = await filmFile(mkv), said = [];
  stopPlaying('player-3');
  onConverting((on) => said.push(on));
  await segmentFor('player-1', copied, 'original', 0);
  assert.deepEqual(said, []);                                                // copying is no work
  const first = segmentFor('player-1', film, '720', 2);
  assert.deepEqual(said, [true]);                                            // at once, before it starts
  await first;
  assert.deepEqual(said, [true, false]);
  await new Promise((done) => setTimeout(done, 500));
  for (const n of [3, 4, 5]) await segmentFor('player-1', film, '720', n);    // these were ready
  assert.deepEqual(said, [true, false]);
  const [a, b] = [segmentFor('player-1', film, '720', 25), segmentFor('player-2', film, '1080', 20)];
  assert.deepEqual(said, [true, false, true]);
  stopPlaying('player-1');
  await assert.rejects(a);
  assert.equal(said.length, 3);                                              // the other one still waits
  stopPlaying('player-2');
  await assert.rejects(b);
  assert.deepEqual(said, [true, false, true, false]);
  await assert.rejects(segmentFor('player-1', { ...film, path: join(dir, 'gone.avi') }, '720', 0));
  assert.equal(said.at(-1), false);                                          // also when it fails
  onConverting(() => {});
});

test('a player that asks for another quality lets go of the first', { skip }, async () => {
  const film = await filmFile(avi), first = segmentFor('player-1', film, '720', 4);
  const [segment] = await Promise.all([segmentFor('player-1', film, '1080', 5), assert.rejects(first, /moved on/)]);
  near(times(await headerFor('player-1', film, '1080'), segment).video[0], 10);
  stopPlaying('player-1');
});

test('a quality can be asked for its header and a segment at once, wherever the player was', { skip }, async () => {
  const film = await filmFile(mkv);
  await segmentFor('player-4', film, 'original', 0);
  for (const [quality, n, first] of [['720', 20, 'segment'], ['1080', 12, 'header']]) {
    const asks = { segment: () => segmentFor('player-4', film, quality, n), header: () => headerFor('player-4', film, quality) };
    const order = first === 'segment' ? ['segment', 'header'] : ['header', 'segment'];
    const [a, b] = await Promise.all(order.map((k) => asks[k]()));
    const [header, segment] = first === 'segment' ? [b, a] : [a, b];
    near(times(header, segment).video[0], n * 2);
  }
});
