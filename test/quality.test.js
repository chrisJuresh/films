// Which version of a film the browser plays, and how far ahead it gets first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aheadNeeded, headStart, pickVersion, reach, screenSize, versionLabel } from '../src/lib/quality.js';

const HOUR = 3600;
/** A film from its bitrate in each ten minutes, in Mb/s. */
function filmOf(...rates) {
  const times = [0], bytes = [0];
  for (const rate of rates) for (let i = 0; i < 60; i++) { times.push(times.at(-1) + 10); bytes.push(bytes.at(-1) + (rate * 1e6 * 10) / 8); }
  return { times, bytes };
}
/** Play it for real, a second at a time: does it ever run out? */
function stops({ times, bytes }, speed, seconds, from = 0) {
  const at = (t) => { const i = Math.min(times.length - 2, Math.floor(t / 10)); return bytes[i] + ((bytes[i + 1] - bytes[i]) * (t - times[i])) / 10; };
  const end = times.at(-1);
  let here = at(Math.min(end, from + seconds));
  for (let t = from; t < end; t++) { if (here < at(t + 1) - 1000) return true; here += speed / 8; }
  return false;
}

test('no head start is needed when the connection always keeps up', () => {
  assert.equal(headStart(filmOf(20, 30, 20), { speed: 40e6 }).seconds, 0);
});

test('the head start covers a busy scene, and is no longer than that takes', () => {
  const film = filmOf(60, 20, 20);
  const { seconds } = headStart(film, { speed: 50e6 });
  assert.ok(seconds > 90);
  assert.equal(stops(film, 50e6, seconds + 1), false);
  assert.equal(stops(film, 50e6, seconds * 0.9), true);
  assert.equal(headStart(film, { from: 600, speed: 50e6 }).seconds, 0);     // skipped past it
});

test('a connection slower than the film needs a lot first, and then it plays to the end', () => {
  const film = filmOf(...Array(12).fill(40)), { seconds } = headStart(film, { speed: 30e6 });
  assert.ok(Math.abs(seconds - 2 * HOUR * 0.25) < 5, String(seconds));
  assert.equal(stops(film, 30e6, seconds + 1), false);
});

const versions = [
  { name: 'original', width: 3840, height: 2160, bitrate: 60e6 }, { name: '1440', width: 2560, height: 1440, bitrate: 13.5e6 },
  { name: '1080', width: 1920, height: 1080, bitrate: 9e6 }, { name: '720', width: 1280, height: 720, bitrate: 3.75e6 }
];
const disc = { profile: filmOf(60, 60, 60), bitrate: 60e6, screen: { width: 2560, height: 1440 } };
const pick = (wanted, speed, all = versions) => pickVersion(all, wanted, { ...disc, speed }).name;

test('by default you get the original if it will play through, or else the best this screen shows', () => {
  assert.equal(pick('screen', 95e6), 'original');
  assert.equal(pick('screen', 78e6), '1440');                              // it would only just fit
  assert.equal(pick('screen', 14e6), '1080');
  assert.equal(pick('screen', 1e6), '720');
  assert.equal(pickVersion(versions, 'screen', { ...disc, screen: { width: 1920, height: 1080 }, speed: 30e6 }).name, '1080');
});

test('a busy scene later on counts too, as browsers can only hold so much', () => {
  const film = filmOf(20, 60, 20), start = headStart(film, { speed: 50e6 });
  assert.equal(start.bytes, 0);
  assert.equal(Math.round(start.most / 1e6), 750);
  const v = [{ ...versions[0], bitrate: 33.3e6 }, ...versions.slice(1)], about = { profile: film, bitrate: 33.3e6, screen: disc.screen };
  assert.equal(pickVersion(v, 'screen', { ...about, speed: 60e6 }).name, '1440');
  assert.equal(pickVersion(v, 'screen', { ...about, speed: 95e6 }).name, 'original');
  assert.equal(aheadNeeded({ version: v[0], ...about, from: 0, speed: 50e6 }).last, false);
});

test('a browser gets as far ahead as whole pieces fit, further in a quiet scene than a busy one', () => {
  const about = { version: { ...versions[0], bitrate: 40e6 }, profile: filmOf(20, 60), bitrate: 40e6 };
  const pieces = Array.from({ length: 120 }, (_, i) => ({ start: i * 10, end: i * 10 + 10 }));
  assert.deepEqual(reach(pieces, { ...about, from: 5 }), { until: 35.1, held: 45 });         // five of 25 MB
  assert.deepEqual(reach(pieces, { ...about, from: 700 }), { until: 10.1, held: 20 });       // always the next one, at 75 MB each
  assert.deepEqual(reach(pieces, { ...about, from: 1195 }), { until: 0.1, held: 5 });
  assert.deepEqual(reach([], { ...about, from: 0 }), { until: 10, held: 10 });
});

test('what you choose is what you get, however slow the connection', () => {
  for (const name of ['original', '1440', '1080', '720']) assert.equal(pick(name, 1e6), name);
});

test('choosing more than a film has gives you the film as it is', () => {
  const small = [{ name: 'original', width: 1920, height: 1080, bitrate: 10e6 }, versions[2], versions[3]];
  assert.equal(pick('1440', 50e6, small), 'original');
  assert.equal(pick('1080', 50e6, small), 'original');
  assert.equal(pick('720', 50e6, small), '720');
  assert.equal(pick('1440', 50e6, small.slice(1)), '1080');                  // it can only be converted
  assert.equal(pick('original', 50e6, small.slice(1)), '1080');
});

test('a converted film waits for longer when the server only just keeps up', () => {
  const need = (pace, stalls = 0) => aheadNeeded({ version: versions[1], ...disc, from: 0, speed: 90e6, pace, stalls, held: 60 });
  assert.ok(need(2).seconds < 5);
  assert.ok(need(1.1).seconds > need(2).seconds);
  assert.ok(need(0.8).seconds > 300);
  assert.equal(need(0.8).last, false);
  assert.ok(need(2, 2).seconds > need(2).seconds);
});

test('screens and versions are named the way people know them', () => {
  assert.deepEqual(screenSize({ width: 412, height: 915 }, 2.625), { width: 2401.875, height: 1081.5 });
  assert.equal(versionLabel(versions[0]), 'Original, 4K');
  assert.equal(versionLabel({ name: 'original', width: 1920, height: 800 }), 'Original, 1080p');
  assert.equal(versionLabel(versions[1]), '1440p');
});
