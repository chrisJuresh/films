// Search, filters and lists, against a small real database.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dbPath = join(mkdtempSync(join(tmpdir(), 'films-catalogue-test-')), 'catalogue.db');
const seed = new DatabaseSync(dbPath);
seed.exec(`
  CREATE TABLE editions (edition_id INTEGER PRIMARY KEY, label TEXT, poll_year INTEGER, poll_date TEXT);
  CREATE TABLE films (
    id_tspdt INTEGER PRIMARY KEY, imdb_id TEXT, imdb_url TEXT, is_new INTEGER NOT NULL DEFAULT 0,
    director TEXT, title TEXT, year TEXT, country TEXT, length_min INTEGER, colour TEXT, genre TEXT,
    latest_rank INTEGER, latest_edition_id INTEGER, content_hash TEXT NOT NULL,
    first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, removed_at TEXT
  );
  CREATE TABLE rankings (id_tspdt INTEGER NOT NULL, edition_id INTEGER NOT NULL, position INTEGER NOT NULL, PRIMARY KEY(id_tspdt,edition_id));
  INSERT INTO editions VALUES(1,'2026',2026,'2026-01-01');
`);
const add = seed.prepare(`INSERT INTO films VALUES(?,?,'',0,?,?,?,?,100,'Col',?,?,1,'h','2026-01-01','2026-01-01',NULL)`);
[
  [1, 'Welles, Orson', 'Citizen Kane', '1941', 'USA', 'Drama'],
  [2, 'Renoir, Jean', 'Rules of the Game, The', '1939', 'France', 'Comedy-Drama'],
  [3, 'Jeunet, Jean-Pierre', 'Amélie', '2001', 'France-Germany', 'Romance'],
  [4, 'Welles, Orson', 'Touch of Evil', '1958', 'USA', 'Crime'],
  [5, 'Someone, Else', "Orson Welles' Lost Film", '2020', 'Nigeria', 'Documentary'],
  [6, 'Rouch, Jean', 'Jaguar', '1967', 'Niger', 'Documentary']
].forEach(([rank, director, title, year, country, genre]) => add.run(rank, `tt${rank}`, director, title, year, country, genre, rank));
seed.close();
process.env.TSPDT_DB = dbPath;
const { counts, importLetterboxd, restoreStatus, setFilmCerts, setStatus, syncFilmDownloads } = await import('../src/lib/server/db.js');
const { getFacets, queryFilms } = await import('../src/lib/server/catalogue.js');

const titles = (p) => queryFilms({ user: 'me', ...p }).items.map((f) => f.title);

test('search finds titles as people type them', () => {
  assert.deepEqual(titles({ q: 'the rules of the game' }), ['Rules of the Game, The']);
  assert.deepEqual(titles({ q: 'rules game' }), ['Rules of the Game, The']);
  assert.deepEqual(titles({ q: 'AMELIE' }), ['Amélie']);
  assert.deepEqual(titles({ q: 'kane 1941' }), ['Citizen Kane']);
});

test('a director’s films come in ranking order, along with titles that start with the name', () => {
  assert.deepEqual(titles({ q: 'orson welles' }), ['Citizen Kane', 'Touch of Evil', "Orson Welles' Lost Film"]);
});

test('filters match whole entries of a list', () => {
  assert.deepEqual(titles({ country: 'Niger' }), ['Jaguar']);
  assert.deepEqual(titles({ country: 'Germany' }), ['Amélie']);
  assert.deepEqual(titles({ genre: 'Drama', country: 'France' }), ['Rules of the Game, The']);
});

test('rows are ordinary objects, so the page can track changes to them', () => {
  assert.equal(Object.getPrototypeOf(queryFilms({ user: 'me' }).items[0]), Object.prototype);
});

test('a film is in one list at a time, and Undo puts it back exactly', () => {
  setStatus('me', 1, 'watchlist', true);
  assert.deepEqual(titles({ status: 'watchlist' }), ['Citizen Kane']);
  const seen = setStatus('me', 1, 'seen', true);
  assert.deepEqual(seen.counts, { watchlist: 0, seen: 1, rewatch: 0, unfinished: 0 });
  assert.equal(restoreStatus('me', 1, { status: 'watchlist', lb_state: null }).counts.watchlist, 1);
  setStatus('me', 1, 'watchlist', false);
  assert.equal(counts('me').watchlist, 0);
});

test('rewatch counts as seen, and un-ticking it leaves the film seen', () => {
  setStatus('me', 4, 'rewatch', true);
  assert.deepEqual(titles({ status: 'seen' }), ['Touch of Evil']);
  assert.equal(setStatus('me', 4, 'rewatch', false).status, 'seen');
  setStatus('me', 4, 'seen', false);
});

test('Letterboxd films can be un-marked here, and importing again respects that', () => {
  const rows = [{ name: 'The Rules of the Game', year: '1939' }, { name: 'Not In The List', year: '1999' }];
  const first = importLetterboxd('me', rows);
  assert.equal(first.added, 1);
  assert.equal(first.unmatched.length, 1);
  assert.deepEqual(titles({ status: 'seen' }), ['Rules of the Game, The']);
  setStatus('me', 2, 'seen', false);
  importLetterboxd('me', rows);
  assert.deepEqual(titles({ status: 'seen' }), []);
});

test('lists are private to each person', () => {
  setStatus('someone', 6, 'watchlist', true);
  assert.deepEqual(titles({ status: 'watchlist' }), []);
});

test('a search that finds nothing offers the closest films instead', () => {
  const near = (q) => { const r = queryFilms({ user: 'me', q }); return [r.closest, ...r.items.map((f) => f.title)]; };
  assert.deepEqual(near('citizan kane'), [true, 'Citizen Kane']);
  assert.deepEqual(near('wells evil'), [true, 'Touch of Evil']);
  assert.deepEqual(near('touchof evil'), [true, 'Touch of Evil']);
  assert.deepEqual(near('rules gmae'), [true, 'Rules of the Game, The']);
  assert.deepEqual(near('kane'), [false, 'Citizen Kane']);
  assert.deepEqual(near('kane 1951'), [false]);
  assert.deepEqual(near('xyzzyx'), [false]);
});

test('un-ticking a Letterboxd film leaves its other list alone', () => {
  importLetterboxd('un', [{ name: 'Citizen Kane', year: '1941' }]);
  setStatus('un', 1, 'unfinished', true);
  assert.equal(setStatus('un', 1, 'seen', false).status, 'unfinished');
});

test('importing from Letterboxd takes watched films off the watchlist', () => {
  setStatus('imp', 1, 'watchlist', true);
  setStatus('imp', 4, 'seen', true);
  const r = importLetterboxd('imp', [{ name: 'Citizen Kane', year: '1941' }, { name: 'Touch of Evil', year: '1958' }]);
  assert.deepEqual([r.added, r.already, r.counts.watchlist, r.counts.seen], [1, 1, 0, 2]);
});

test('a TMDB number only identifies a film when there is no IMDb one', () => {
  const db = new DatabaseSync(dbPath);
  db.exec('UPDATE films SET tmdb_id=500 WHERE id_tspdt=6');
  assert.deepEqual(syncFilmDownloads([{ imdbId: 'tt999', tmdbId: 500, state: 'downloaded' }]), []);
  assert.equal(syncFilmDownloads([{ imdbId: null, tmdbId: 500, state: 'wanted', message: 'Nothing yet' }])[0].id_tspdt, 6);
  assert.equal(queryFilms({ user: 'me', library: 'wanted' }).items[0].download_message, 'Nothing yet');
  db.exec("UPDATE films SET title='Jaguar [TV]' WHERE id_tspdt=6");
  assert.deepEqual(syncFilmDownloads([{ imdbId: null, tmdbId: 500, state: 'wanted' }]), []);
  db.close();
});

test('sorting, pages and totals', () => {
  assert.deepEqual(titles({ sort: 'year', order: 'desc', limit: 2 }), ["Orson Welles' Lost Film", 'Amélie']);
  assert.deepEqual(titles({ sort: 'title', limit: 2, offset: 1 }), ['Citizen Kane', 'Jaguar']);
  const page = queryFilms({ user: 'me', limit: 2, offset: 4 });
  assert.deepEqual([page.total, page.items.length], [6, 2]);
});

test('downloads follow Radarr, writing only what changed', () => {
  const look = (library) => queryFilms({ user: 'me', library }).items.map((f) => [f.id_tspdt, f.download_progress]);
  syncFilmDownloads([{ imdbId: 'tt1', state: 'downloading', progress: 10 }, { imdbId: 'tt2', state: 'wanted' }]);
  assert.deepEqual([look('downloading'), look('wanted')], [[[1, 10]], [[2, null]]]);
  const db = new DatabaseSync(dbPath), version = () => db.prepare('PRAGMA data_version').get().data_version, before = version();
  syncFilmDownloads([{ imdbId: 'tt1', state: 'downloading', progress: 10 }, { imdbId: 'tt2', state: 'wanted' }]);
  assert.equal(version(), before);                                  // the same again: nothing written
  syncFilmDownloads([{ imdbId: 'tt1', state: 'downloaded' }]);
  assert.notEqual(version(), before);
  assert.deepEqual([look('downloading'), look('wanted'), look('downloaded')], [[], [], [[1, null]]]);
  db.close();
});

test('changes to the catalogue show up', (t) => {
  setFilmCerts(1, [{ country: 'GB', cert: '12' }]);
  assert.deepEqual(titles({ maxage: '12' }), ['Citizen Kane']);
  assert.deepEqual(getFacets().ages, [{ age: 12, count: 1 }]);
  const db = new DatabaseSync(dbPath);                              // as the yearly sync does, from another process
  db.exec("UPDATE films SET title='Citizen Kane, Restored' WHERE id_tspdt=1");
  db.close();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11_000 });
  assert.deepEqual(titles({ q: 'restored' }), ['Citizen Kane, Restored']);
  assert.equal(getFacets().total, 6);
});

test('an import waits its turn while another process is saving', async (t) => {
  const { spawn } = await import('node:child_process');
  const busy = spawn(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
    db.exec("BEGIN IMMEDIATE; UPDATE films SET length_min=101 WHERE id_tspdt=2"); console.log('saving'); setTimeout(() => db.exec('COMMIT'), 300);`, dbPath], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => busy.kill());
  await new Promise((ok) => busy.stdout.once('data', ok));
  assert.equal(importLetterboxd('busy', [{ name: 'Touch of Evil', year: '1958' }]).added, 1);
});

test('a film the sync has just removed doesn’t stop the others updating', () => {
  const db = new DatabaseSync(dbPath);
  queryFilms({});                                                   // still remembers film 5
  db.exec('PRAGMA foreign_keys=ON; DELETE FROM films WHERE id_tspdt=5');
  syncFilmDownloads([{ imdbId: 'tt5', state: 'wanted' }, { imdbId: 'tt3', state: 'downloaded' }]);
  assert.deepEqual(db.prepare('SELECT id_tspdt id FROM film_download').all().map((r) => r.id), [3]);
  db.close();
});

test('an absurdly long search is cut short', () => {
  const start = Date.now();
  queryFilms({ q: 'zq '.repeat(5000) });
  assert.ok(Date.now() - start < 1000);
});
