// Compressed copies: how films are judged and queued, and who gets which file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { encodeArgs, findQuality, lost, opusRate, pictureFilter, reasonToKeep, Stopped } from '../src/lib/server/compress.js';
import { chooseFile } from '../src/lib/server/media.js';
import { createCompressor } from '../src/lib/server/compressor.js';

const dbPath = join(mkdtempSync(join(tmpdir(), 'films-compress-test-')), 'c.db');
const seed = new DatabaseSync(dbPath);
seed.exec('CREATE TABLE films (id_tspdt INTEGER PRIMARY KEY, title TEXT)');
seed.close();
process.env.TSPDT_DB = dbPath;
const { compressedStore, setWantsCompressed, wantsCompressed } = await import('../src/lib/server/db.js');
const { getDb } = await import('../src/lib/server/sqlite.js');

/* ---- choosing a file ---- */
const all = { original: 'o', playable: true, copy: 'c', old: 'x' };
test('each person gets the file they asked for, or the next best thing', () => {
  assert.equal(chooseFile(all, { compressed: false }), 'o');
  assert.equal(chooseFile(all, { compressed: true }), 'c');
  assert.equal(chooseFile({ ...all, copy: null }, { compressed: true }), 'o');
  assert.equal(chooseFile({ ...all, original: null, copy: null }, { compressed: false }), 'x');
  assert.equal(chooseFile(all, { compressed: false, browser: true }), 'o');
  assert.equal(chooseFile(all, { compressed: true, browser: true }), 'c');
  assert.equal(chooseFile({ ...all, playable: false }, { compressed: false, browser: true }), 'c');
  assert.equal(chooseFile({ original: 'o', playable: false, copy: null, old: null }, { compressed: true, browser: true }), null);   // converted live
});

test('the setting belongs to one person', () => {
  assert.equal(wantsCompressed('me'), false);
  setWantsCompressed('me', true);
  assert.equal(wantsCompressed('me'), true);
  assert.equal(wantsCompressed('you'), false);
  setWantsCompressed('me', false);
  assert.equal(wantsCompressed('me'), false);
});

/* ---- judging a film ---- */
test('quality lost is measured against what the original scores itself', () => {
  assert.deepEqual(lost([97.4, 97.4], [97.4, 97.4]), { mean: 0, worst: 0 });   // a still scene never scores 100
  assert.equal(lost([90, 100], [100, 100]).mean, 5);
});

const film = (limit, sizeAt) => { const tried = []; return { tried, attempt: async (crf) => { tried.push(crf); return { crf, loss: crf <= limit ? { mean: 1, worst: 2 } : { mean: 9, worst: 9 }, size: sizeAt(crf) }; } }; };
test('finds the smallest setting that looks the same', async () => {
  for (const limit of [12, 13, 17, 19, 22, 26, 40]) {
    const f = film(limit, (crf) => 40 - crf);
    assert.equal((await findQuality(f.attempt, 1000)).crf, Math.min(limit, 26));
    assert.ok(f.tried.length <= 4, `${f.tried}`);
  }
});
test('uses the best setting when nothing scores well enough, and there is still a saving', async () => {
  assert.equal((await findQuality(film(0, () => 10).attempt, 1000)).crf, 12);
});
test('leaves films alone that are already small, unless told to', async () => {
  const f = film(15, () => 900);
  assert.equal(await findQuality(f.attempt, 1000), null);
  assert.equal(f.tried.length, 1);                                  // no time wasted
  assert.equal(await findQuality(film(26, () => 900).attempt, 1000), null);
  assert.equal((await findQuality(film(15, () => 900).attempt, 1000, { force: true })).crf, 15);
});
test('some pictures cannot be converted faithfully', () => {
  const v = { codec_type: 'video', width: 1920, height: 1080, field_order: 'progressive' };
  const info = (x) => ({ duration: 6000, streams: [{ ...v, ...x }] });
  assert.equal(reasonToKeep(info({})), null);
  assert.match(reasonToKeep(info({ field_order: 'tt' })), /interlaced/);
  assert.equal(reasonToKeep(info({ field_order: 'tt' }), true), null);
  const dv = (id) => ({ side_data_list: [{ side_data_type: 'DOVI configuration record', dv_bl_signal_compatibility_id: id }] });
  assert.match(reasonToKeep(info(dv(0)), true), /Dolby Vision/);
  assert.equal(reasonToKeep(info(dv(1))), null);
  assert.equal(pictureFilter(v), 'format=yuv420p10le');             // never scaled up
  assert.match(pictureFilter({ ...v, width: 3840, height: 1600 }), /w=2560:h=1440/);
});
test('keeps every soundtrack and subtitle', () => {
  const streams = [
    { index: 0, codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 },
    { index: 1, codec_type: 'audio', codec_name: 'truehd', channels: 8 },
    { index: 2, codec_type: 'audio', codec_name: 'ac3', channels: 2, bit_rate: '192000' },
    { index: 3, codec_type: 'audio', codec_name: 'aac', channels: 2 },
    { index: 4, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle' },
    { index: 5, codec_type: 'subtitle', codec_name: 'mov_text' },
    { index: 6, codec_type: 'subtitle', codec_name: 'eia_608' },
    { index: 7, codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } }
  ];
  const args = encodeArgs({ streams }, 'in', 'out', 18).join(' ');
  assert.deepEqual([...args.matchAll(/-map 0:(\d)/g)].map((m) => +m[1]), [0, 1, 2, 3, 4, 5]);
  assert.match(args, /-drc_scale:2 0 .*-i in/);
  assert.match(args, /-c:a:0 libopus -b:a:0 768k/);
  assert.match(args, /-c:a:2 copy -c:s:0 copy -c:s:1 srt/);
  assert.equal(opusRate(streams[2]), 192);
  assert.equal(opusRate({ codec_name: 'flac', channels: 1 }), 160);
});

/* ---- the queue ---- */
const entry = (id, over = {}) => ({ id_tspdt: id, file: { path: `/m/${id}.mkv`, size: 1000, added: `2026-01-0${Math.abs(id)}`, ...over } });
function setup(compress, extra = {}) {
  getDb().exec('DELETE FROM film_compressed; DELETE FROM manual_films');
  const dir = mkdtempSync(join(tmpdir(), 'films-compressor-'));
  const order = [];
  const c = createCompressor({ store: compressedStore(), resolve: (p) => p, dir, reserve: 100, freeSpace: () => 1e6, log: { error() {} }, ...extra,
    compress: async (src, out, options) => { order.push(src); return (compress || (async () => { writeFileSync(out, 'copy'); return { size: 4 }; }))(src, out, options); } });
  return { c, dir, order };
}

test('works through the library newest first, once', async () => {
  const { c, dir, order } = setup();
  await c.setLibrary([entry(1), entry(3), entry(2)]);
  assert.deepEqual(order, ['/m/3.mkv', '/m/2.mkv', '/m/1.mkv']);
  assert.equal(c.copyOf(1, entry(1).file), join(dir, '1.mkv'));
  assert.deepEqual(c.status(1, entry(1).file), { state: 'done', size: 4, note: null });
  await c.setLibrary([entry(1), entry(3), entry(2)]);
  assert.equal(order.length, 3);
  assert.deepEqual({ ...c.overview(), failed: 0 }, { now: null, left: 0, paused: null, failed: 0, done: 3, before: 3000, after: 12 });
});

test('a replaced film is compressed again, and its old copy is never used for it', async () => {
  const { c, order } = setup();
  await c.setLibrary([entry(1)]);
  const better = entry(1, { path: '/m/1-better.mkv' });
  assert.equal(c.copyOf(1, better.file), null);
  await c.setLibrary([better]);
  assert.deepEqual(order, ['/m/1.mkv', '/m/1-better.mkv']);
  assert.ok(c.copyOf(1, better.file));
});

test('a film someone is waiting for goes next', async () => {
  let open; const gate = new Promise((ok) => { open = ok; });
  const { c, order } = setup(async (src, out) => { await gate; writeFileSync(out, 'copy'); return { size: 4 }; });
  const done = c.setLibrary([entry(1), entry(2), entry(3)]);
  await new Promise((ok) => setTimeout(ok, 5));
  c.ask(1);
  assert.equal(c.status(1, entry(1).file).next, true);
  assert.equal(c.status(3, entry(3).file).state, 'working');
  open();
  await done;
  assert.deepEqual(order, ['/m/3.mkv', '/m/1.mkv', '/m/2.mkv']);
});

test('small films keep their original, and can be compressed anyway', async () => {
  const { c } = setup(async (src, out, { force }) => { if (!force) return { keep: 'Already small.' }; writeFileSync(out, 'copy'); return { size: 4 }; });
  await c.setLibrary([entry(1)]);
  assert.deepEqual(c.status(1, entry(1).file), { state: 'kept', size: null, note: 'Already small.' });
  await c.ask(1);                                                   // watching it doesn't ask again
  assert.equal(c.status(1, entry(1).file).state, 'kept');
  await c.ask(1, { force: true });
  assert.equal(c.status(1, entry(1).file).state, 'done');
});

test('a film that fails is left alone, and does not hold up the others', async () => {
  const { c, dir, order } = setup(async (src, out) => { writeFileSync(out, 'half'); if (src === '/m/2.mkv') throw new Error('Bad data'); return { size: 4 }; });
  await c.setLibrary([entry(1), entry(2)]);
  await c.setLibrary([entry(1), entry(2)]);
  assert.deepEqual(order, ['/m/2.mkv', '/m/1.mkv']);
  assert.deepEqual(c.overview().failed, [{ id: 2, note: 'Bad data' }]);
  assert.deepEqual(readdirSync(dir), ['1.mkv']);
});

test('a full disk stops it without blaming the film', async () => {
  const { c, order } = setup(null, { freeSpace: () => 50 });
  await c.setLibrary([entry(1)]);
  assert.deepEqual(order, []);
  assert.match(c.overview().paused, /disk/);
  assert.equal(c.overview().left, 1);
  const { c: later } = setup(async (src, out, { room }) => { room(999_950); throw new Error('unreachable'); });
  await later.setLibrary([entry(1)]);
  assert.match(later.overview().paused, /disk/);
  assert.equal(compressedStore().get(1), null);
});

test('replacing a film while it is being compressed starts over with the new one', async () => {
  const { c, order } = setup((src, out, { signal }) => (src === '/m/1.mkv'
    ? new Promise((_, no) => signal.addEventListener('abort', () => no(new Stopped())))
    : (writeFileSync(out, 'copy'), Promise.resolve({ size: 4 }))));
  const done = c.setLibrary([entry(1)]);
  await new Promise((ok) => setTimeout(ok, 5));
  c.setLibrary([entry(1, { path: '/m/new.mkv' })]);
  await done;
  assert.deepEqual(order, ['/m/1.mkv', '/m/new.mkv']);
});

test('what a restart left half-made is cleared away, and nothing else', async () => {
  const { c, dir } = setup();
  for (const name of ['9.mkv.part', '8.mkv', 'notes.part']) writeFileSync(join(dir, name), 'x');
  await c.setLibrary([entry(1)]);
  assert.deepEqual(readdirSync(dir).sort(), ['1.mkv', '8.mkv', 'notes.part']);
});

test('a film added by hand keeps its copy when it joins the ranking', async () => {
  const { c, dir, order } = setup();
  await c.setLibrary([entry(-5)]);
  getDb().exec("INSERT INTO manual_films(tmdb_id, id_tspdt, title, merged_into) VALUES(5, -5, 'x', 7)");
  await c.setLibrary([{ ...entry(-5), id_tspdt: 7 }]);
  assert.equal(order.length, 1);
  assert.equal(c.copyOf(7, entry(-5).file), join(dir, '-5.mkv'));
  assert.ok(existsSync(join(dir, '-5.mkv')));
});
