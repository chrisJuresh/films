// Watching in the browser: films that are put together strangely. Skipped where ffmpeg isn't installed.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hdrToSdr } from '../src/lib/server/hdr.js';
import { matroskaKeyframes } from '../src/lib/server/matroska.js';
import { mp4Keyframes } from '../src/lib/server/mp4.js';
import { directType, ffmpegArgs, filmFile, headerFor, playlist, segmentFor, stopPlaying } from '../src/lib/server/streaming.js';

const skip = spawnSync('ffmpeg', ['-version']).status !== 0 && 'ffmpeg is not installed';
const dir = mkdtempSync(join(tmpdir(), 'films-odd-')), at = (name) => join(dir, name);
const ffmpeg = (...args) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]); assert.equal(r.status, 0, String(r.stderr)); };
const picture = (d) => ['-f', 'lavfi', '-i', `testsrc2=s=320x240:r=24000/1001:d=${d}`], sound = (d) => ['-f', 'lavfi', '-i', `sine=r=48000:d=${d}`];
const x264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
before(() => {
  if (skip) return;
  ffmpeg(...picture(21), ...sound(27), ...x264, '-c:a', 'ac3', at('long-sound.mkv'));
  ffmpeg(...picture(21), ...sound(60), ...x264, '-g', '48', '-c:a', 'ac3', '-metadata:s:v', 'DURATION=', '-fflags', '+bitexact', at('long-tail.mkv'));
  ffmpeg(...picture(40), ...sound(40), '-vf', "select='lt(t,10)+gt(t,24)'", '-fps_mode', 'vfr', '-c:v', 'mpeg4', '-c:a', 'ac3', at('gap.mkv'));
  ffmpeg(...picture(30), ...sound(30), '-vf', "select='gt(t,9)'", '-fps_mode', 'vfr', '-c:v', 'mpeg4', '-c:a', 'ac3', at('late.mkv'));
  ffmpeg(...picture(20), ...sound(20), '-c:v', 'mpeg2video', '-c:a', 'mp2', '-output_ts_offset', '601', at('recording.ts'));
  ffmpeg(...picture(30), ...sound(30), ...x264, '-bf', '0', '-g', '1', '-c:a', 'ac3', at('all-keyframes.mkv'));
  ffmpeg(...picture(30), ...sound(30), ...x264, '-bf', '3', '-g', '60', '-c:a', 'ac3', at('reordered.mp4'));
});
after(() => { for (let n = 1; n < 7; n++) stopPlaying(`odd-player-${n}`); rmSync(dir, { recursive: true, force: true, maxRetries: 10 }); });

function pictures(...parts) {
  const { stdout } = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', '-'], { input: Buffer.concat(parts) });
  const all = stdout.toString().trim().split(/\r?\n/).map((t) => Number(t.split(',')[0]) - 10);
  return [Math.min(...all), Math.max(...all)];
}
const near = (a, b, within = 0.06) => assert.ok(Math.abs(a - b) <= within, `${a} is not near ${b}`);
const count = (film, quality) => playlist(film, quality).match(/#EXTINF/g).length;
async function check(player, film, quality, segments) {
  const header = await headerFor(player, film, quality);
  for (const n of segments) {
    const [first, last] = pictures(header, await segmentFor(player, film, quality, n));
    if (quality === 'original') near(first, film.cuts[n]);
    else { near(first, n * 2); near(last, (n === count(film, quality) - 1 ? film.duration : n * 2 + 2) - 1 / 24, 0.1); }
  }
}

test('sound that goes on after the picture doesn’t add segments that never come', { skip }, async () => {
  const film = await filmFile(at('long-sound.mkv'));
  near(film.duration, 21, 0.1);
  for (const quality of ['original', '1080']) await check('odd-player-1', film, quality, [count(film, quality) - 1]);
});

test('a picture that stops long before the sound is still sent untouched', { skip }, async () => {
  const film = await filmFile(at('long-tail.mkv'));
  near(film.duration, 21, 0.2);
  await check('odd-player-1', film, 'original', [count(film, 'original') - 1]);
});

test('a stretch without pictures is filled, at the start as well', { skip }, async () => {
  await check('odd-player-2', await filmFile(at('gap.mkv')), '1080', [4, 5, 7, 9, 11, 12, 13]);
  await check('odd-player-3', await filmFile(at('late.mkv')), '1080', [0, 1, 4, 5]);
});

test('a recording that doesn’t start at zero plays from its own start', { skip }, async () => {
  const film = await filmFile(at('recording.ts'));
  near(film.duration, 20, 0.2);
  await check('odd-player-4', film, '1080', [0, 1, 7]);
});

test('skipping lands on the right keyframe when frames aren’t reordered', { skip }, async () => {
  const film = await filmFile(at('all-keyframes.mkv'));
  await check('odd-player-5', film, 'original', [0, 4, 2]);
});

test('an mp4’s keyframes come from its index, and match what ffmpeg finds', { skip }, async () => {
  const { stdout } = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', at('reordered.mp4')]);
  const real = stdout.toString().split(/\r?\n/).filter(Boolean).map(parseFloat), { times: found } = await mp4Keyframes(at('reordered.mp4'));
  assert.equal(found.length, real.length);
  for (const [i, t] of real.entries()) near(found[i], t, 0.001);
});

test('a film with a subwoofer but few speakers keeps its bass in stereo', { skip }, async () => {
  ffmpeg(...picture(12), '-f', 'lavfi', '-i', 'sine=f=60:r=48000:d=12', '-af', 'pan=2.1|LFE=c0', ...x264, '-c:a', 'ac3', at('bass.mkv'));
  const film = await filmFile(at('bass.mkv')), parts = [await headerFor('odd-player-6', film, 'original'), await segmentFor('odd-player-6', film, 'original', 0)];
  const { stderr } = spawnSync('ffmpeg', ['-hide_banner', '-i', '-', '-map', '0:a', '-af', 'volumedetect', '-f', 'null', '-'], { input: Buffer.concat(parts) });
  assert.ok(Number(/max_volume: (\S+)/.exec(stderr)[1]) > -40);
});

test('damaged files are refused, quickly', { skip }, async () => {
  for (const [name, read] of [['all-keyframes.mkv', matroskaKeyframes], ['reordered.mp4', mp4Keyframes]]) {
    const whole = readFileSync(at(name)), started = Date.now(), index = name.endsWith('4') ? whole.indexOf('moov') : whole.lastIndexOf(Buffer.from('1c53bb6b', 'hex'));
    for (let i = 0; i < 300; i++) {
      const bad = Buffer.from(whole);
      for (let k = 0; k < 4; k++) bad[index + ((i * 7919 + k * 104729) % (whole.length - index))] = [0xff, 0x01, 0x00, 0x80][(i + k) % 4];
      writeFileSync(at('bad'), bad);
      await read(at('bad')).catch((e) => assert.ok(e instanceof Error));
    }
    assert.ok(Date.now() - started < 20_000);
  }
});

test('ordinary white stays white in both kinds of HDR, and interlaced pictures are smoothed', () => {
  for (const [kind, white] of [['PQ', 0.5807], ['HLG', 0.75]]) {
    for (const v of hdrToSdr([white, white, white], kind)) assert.ok(v > 0.8 && v < 1, `${kind}: ${v}`);
    near(hdrToSdr([0, 0, 0], kind)[0], 0, 0.03);
    near(hdrToSdr([1, 1, 1], kind)[0], 1, 0.03);
  }
  assert.match(ffmpegArgs({ path: 'hdr.mkv', rate: '24/1', hdr: 'HLG', height: 2160, video: 0, sound: null }, '1080', 0, 'chip').join(' '), /vulkan=vk@gpu -filter_hw_device vk .*libplacebo/);
  const film = { path: 'dvd.mkv', rate: '25/1', interlaced: true, height: 576, video: 0, sound: null };
  assert.match(ffmpegArgs(film, '1080', 0, 'processor').join(' '), /bwdif/);
  assert.match(ffmpegArgs(film, '1080', 0, 'chip').join(' '), /deinterlace_vaapi/);
});

test('an mp4 is described to browsers by its real label', () => {
  const film = { container: 'video/mp4', codec: 'hvc1.2.4.L150.B0', tag: 'hev1', audio: 'aac' };
  assert.equal(directType(film), 'video/mp4; codecs="hev1.2.4.L150.B0, mp4a.40.2"');
});
