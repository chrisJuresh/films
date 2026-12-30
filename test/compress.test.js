// Compressed copies: how films are judged and queued, and who gets which file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { asSeen, encodeArgs, findQuality, lost, makeWay, opusRate, opusSpeakers, pictureFilter, probe, reasonToKeep, run, selfTest, Stopped } from '../src/lib/server/compress.js';
import { chooseFile, fileResponse } from '../src/lib/server/media.js';
import { createCompressor } from '../src/lib/server/compressor.js';

const dbPath = join(mkdtempSync(join(tmpdir(), 'films-compress-test-')), 'c.db');
const seed = new DatabaseSync(dbPath);
seed.exec('CREATE TABLE films (id_tspdt INTEGER PRIMARY KEY, title TEXT)');
seed.close();
process.env.TSPDT_DB = dbPath;
const { compressedStore, setWantsCompressed, wantsCompressed } = await import('../src/lib/server/db.js');
const { getDb } = await import('../src/lib/server/sqlite.js');

/* ---- choosing a file ---- */
const all = { original: 'o', copy: 'c', old: 'x' };
test('each person gets the file they asked for, or the next best thing', () => {
  assert.equal(chooseFile(all, { compressed: false }), 'o');
  assert.equal(chooseFile(all, { compressed: true }), 'c');
  assert.equal(chooseFile({ ...all, copy: null }, { compressed: true }), 'o');
  assert.equal(chooseFile({ ...all, original: null, copy: null }, { compressed: false }), 'x');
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
    assert.ok(f.tried.length <= 5, `${f.tried}`);
  }
});
test('uses the best setting when nothing scores well enough, and there is still a saving', async () => {
  assert.equal((await findQuality(film(0, () => 10).attempt, 1000)).crf, 8);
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


test('HDR is judged as an ordinary screen shows it', async (t) => {
  assert.equal(asSeen({ color_transfer: 'bt709' }), '');
  assert.equal(asSeen({}), '');
  assert.match(asSeen({ color_transfer: 'smpte2084' }), /tin=smpte2084.*tonemap/);
  assert.match(asSeen({ color_transfer: 'arib-std-b67' }), /tin=arib-std-b67.*tonemap/);
  try { await selfTest(); } catch (e) { if (e.code === 'ENOENT') return t.skip('needs ffmpeg'); throw e; }   // runs it for real
});

test('makes way for someone watching, and carries on afterwards', async (t) => {
  if (process.platform === 'win32') return t.skip('Windows can’t freeze a program');
  const ticks = [], tick = 'setInterval(() => console.log(1), 20)';
  const wait = (ms) => new Promise((done) => setTimeout(done, ms));
  const during = async (ms) => { await wait(200); const before = ticks.length; await wait(ms); return ticks.length - before; };
  const stop = new AbortController(), start = () => run(process.execPath, ['-e', tick], { signal: stop.signal, onLine: () => ticks.push(1) }).catch(() => {});
  const all = [start()];
  assert.ok(await during(500) > 5, 'runs');
  makeWay(true);
  all.push(start());                                                // one that starts meanwhile waits too
  assert.equal(await during(500), 0, 'frozen');
  makeWay(false, 400); makeWay(true); makeWay(false, 400);          // skipping about doesn't let it start in between
  assert.equal(await during(100), 0, 'still quiet');
  await wait(300);
  assert.ok(await during(500) > 20, 'both carry on');
  makeWay(true);
  stop.abort();                                                     // and a frozen one can still be stopped
  await Promise.all(all);
  makeWay(false, 0);
});

test('no speaker is left out', async (t) => {
  for (const [layout, speaker] of [['2.1', 2], ['3.1', 3], ['4.1', 4], ['5.1', 3], ['5.1(side)', 5], ['6.1', 6], ['7.1', 7], ['5.1.2', 7]]) {
    // A tone in one speaker only: it has to come out somewhere.
    const graph = `sine=duration=0.2,pan=${layout}|c${speaker}=c0,aformat=channel_layouts=${opusSpeakers({ channel_layout: layout })},astats=measure_perchannel=none`;
    let err;
    try { ({ err } = await run('ffmpeg', ['-hide_banner', '-nostdin', '-f', 'lavfi', '-i', graph, '-f', 'null', '-'])); }
    catch (e) { if (e.code === 'ENOENT') return t.skip('needs ffmpeg'); throw e; }
    assert.ok(Number(/RMS level dB: (\S+)/.exec(err)[1]) > -60, `${layout}, speaker ${speaker}`);
  }
});

test('languages, titles, fonts and which tracks are on come along', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'films-compress-real-'));
  const src = join(dir, 'in.mkv'), out = join(dir, 'out.mkv');
  writeFileSync(join(dir, 's.srt'), '1\n00:00:00,000 --> 00:00:01,000\nHello\n');
  writeFileSync(join(dir, 'f.ttf'), 'not really a font');
  try {
    await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1', '-f', 'lavfi', '-i', 'sine=duration=1', '-i', join(dir, 's.srt'),
      '-map', '0', '-map', '1', '-map', '1', '-map', '2', '-map', '2', '-c:v', 'mpeg4', '-c:a', 'flac', '-c:s', 'srt', '-metadata:s:a:0', 'language=fre', '-metadata:s:a:1', 'title=Commentary',
      '-metadata:s:s:0', 'language=eng',
      '-disposition:a:0', '0', '-disposition:a:1', 'default+comment', '-disposition:s:0', '0', '-attach', join(dir, 'f.ttf'), '-metadata:s:t', 'mimetype=font/ttf', src]);
  } catch (e) { if (e.code === 'ENOENT') return t.skip('needs ffmpeg'); throw e; }
  await run('ffmpeg', encodeArgs(await probe(src), src, out, 30));
  const made = await probe(out);
  assert.deepEqual(made.streams.map((s) => (s.codec_type === 'attachment' ? 'attachment' : s.codec_name)), ['av1', 'opus', 'opus', 'subrip', 'subrip', 'attachment']);
  assert.deepEqual([made.streams[1].tags.language, made.streams[2].tags.title, made.streams[3].tags.language], ['fre', 'Commentary', 'eng']);
  const on = (info) => info.streams.map((s) => Object.keys(s.disposition).filter((k) => s.disposition[k]).join('+'));
  assert.deepEqual(on(await probe(src)).slice(1), ['', 'default+comment', '', '', '']);
  assert.deepEqual(on(made), on(await probe(src)));                  // subtitles that are off must not switch themselves on
  const font = (info) => info.streams[5].tags.filename;               // ffmpeg on Windows names it by its full path
  assert.match(font(made), /f\.ttf$/);
  assert.equal(font(made), font(await probe(src)));
});

test('a download that comes back for more never gets the rest of another file', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'films-range-')), 'a.mkv');
  writeFileSync(path, 'abcdef');
  const tag = fileResponse(path, null).headers.get('etag');
  assert.equal(await fileResponse(path, 'bytes=3-', { ifRange: tag }).text(), 'def');
  const other = fileResponse(path, 'bytes=3-', { ifRange: '"other"' });
  assert.equal(other.status, 200);
  assert.equal(await other.text(), 'abcdef');
});

/* ---- the queue ---- */
const entry = (id, over = {}) => ({ id_tspdt: id, file: { path: `/m/${id}.mkv`, size: 1000, added: `2026-01-0${Math.abs(id)}`, ...over } });
function setup(compress, extra = {}) {
  getDb().exec('DELETE FROM film_compressed; DELETE FROM manual_films');
  const dir = mkdtempSync(join(tmpdir(), 'films-compressor-'));
  const order = [];
  const c = createCompressor({ store: compressedStore(), resolve: (p) => p, dir, reserve: 100, freeSpace: () => 1e6, log: { error() {} }, test: async () => {}, ...extra,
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

test('a film too big for the disk waits, without being tested over and over, while smaller ones go on', async () => {
  const { c, order } = setup(async (src, out, { room }) => { room(src === '/m/3.mkv' ? 999_950 : 10); writeFileSync(out, 'copy'); return { size: 4 }; });
  await c.setLibrary([entry(1), entry(2), entry(3)]);
  assert.deepEqual(order, ['/m/3.mkv', '/m/2.mkv', '/m/1.mkv']);
  assert.match(c.overview().paused, /disk/);
  assert.equal(c.overview().left, 1);
});

test('a broken server is not held against the films', async () => {
  const { c, order } = setup(async () => { throw new Error('No such filter'); }, { test: async () => { throw new Error('No such filter: libvmaf'); } });
  await c.setLibrary([entry(1), entry(2)]);
  assert.equal(order.length, 1);
  assert.match(c.overview().paused, /isn’t working.*libvmaf/);
  assert.deepEqual(c.overview().failed, []);
});

test('trouble clearing an old copy away does not cost the new one', async () => {
  const { c } = setup(null, { onDone: () => { throw new Error('EPERM'); } });
  await c.setLibrary([entry(1)]);
  assert.equal(c.status(1, entry(1).file).state, 'done');
});

test('a database error stops the queue, not the server', async () => {
  let reads = 0;
  const { c, order } = setup(null, { store: { ...compressedStore(), get: () => { if (++reads > 1) throw new Error('disk I/O error'); return null; } } });
  await c.setLibrary([entry(1)]);                                   // the first read is setLibrary's own; the queue's fails
  assert.deepEqual(order, []);
  assert.ok(reads > 1);
});

test('a film that joins the ranking while it is being compressed is done once', async () => {
  let open; const gate = new Promise((ok) => { open = ok; });
  const { c, order } = setup(async (src, out) => { await gate; writeFileSync(out, 'copy'); return { size: 4 }; });
  const done = c.setLibrary([entry(-5)]);
  await new Promise((ok) => setTimeout(ok, 5));
  c.setLibrary([{ ...entry(-5), id_tspdt: 7 }]);
  open();
  await done;
  assert.equal(order.length, 1);
  assert.equal(c.status(7, entry(-5).file).state, 'done');
});
