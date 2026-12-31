// The download flow end to end, against stand-ins for Radarr, Prowlarr and qBittorrent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockStack, INFO_HASH } from './mock-stack.mjs';
import { createDownloads } from '../src/lib/server/downloads.js';
import { createRadarr } from '../src/lib/server/radarrClient.js';
import { createProwlarr } from '../src/lib/server/prowlarrClient.js';
import { createQb, infoHash } from '../src/lib/server/qbittorrentClient.js';

const JEANNE = { imdbId: 'tt0073198', tmdbId: 44012, title: 'Jeanne Dielman, 23, quai du Commerce, 1080 Bruxelles', year: 1976 };
const KANE = { imdbId: 'tt0033467', tmdbId: 15, title: 'Citizen Kane', year: 1941 };
const film = (f, extra = {}) => ({ id: f.tmdbId, imdbId: f.imdbId, title: f.title, year: String(f.year), ...extra });
const JEANNE_FILM = film(JEANNE, { title: 'Jeanne Dielman, 23 quai du Commerce, 1080 Bruxelles', year: '1975' });
const RELEASE = 'Jeanne.Dielman.23.Quai.du.Commerce.1080.Bruxelles.1975.1080p.BluRay.x264-GRP';

async function setup(t, options, { withQb = true, saved } = {}) {
  const stack = createMockStack(options);
  const baseUrl = new URL((await stack.listen()) + '/');
  t.after(() => stack.close());
  const downloads = createDownloads({
    radarr: createRadarr({ baseUrl, apiKey: 'k', rootFolderPath: '/movies', qualityProfileId: 1 }),
    prowlarr: createProwlarr({ baseUrl, apiKey: 'k' }),
    qb: withQb ? createQb({ baseUrl, username: 'u', password: 'p' }) : null,
    log: { error() {} }, pollMs: 0, saved
  });
  return { stack, downloads };
}
const searchFor = async (downloads, f) => { await downloads.searchReleases(f); return downloads.releases(f).releases; };

test('downloads the release Radarr likes best', async (t) => {
  const { stack, downloads } = await setup(t, { films: [KANE], releases: { [KANE.imdbId]: [
    { title: 'Citizen.Kane.1941.2160p', rejections: ['Not wanted'] }, { title: 'Citizen.Kane.1941.1080p.A' }, { title: 'Citizen.Kane.1941.1080p.B', seeders: 900 }] } });
  const done = downloads.start(film(KANE));
  assert.equal((await downloads.status(film(KANE))).state, 'searching');
  await done;
  const s = await downloads.status(film(KANE));
  assert.equal(s.state, 'downloading');
  assert.equal(s.eta, 42 * 60);
  assert.equal(stack.log.find((l) => l.path === '/api/v3/release' && l.method === 'POST').body.guid, 'rel-tt0033467-1');
});

test('a title with "1080" in it, which Radarr cannot match, still downloads through Radarr', async (t) => {
  const { stack, downloads } = await setup(t, { films: [JEANNE], releases: { [JEANNE.imdbId]: [
    { title: 'Some.Other.Film.1975.1080p.BluRay', unknown: true, seeders: 999 },
    { title: RELEASE.replace('1975.1080p', '1975.720p'), quality: 'Bluray-720p', unknown: true, seeders: 50 },
    { title: RELEASE, unknown: true, seeders: 5 }] } });
  await downloads.start(JEANNE_FILM);
  assert.equal((await downloads.status(JEANNE_FILM)).state, 'downloading');
  const grab = stack.log.find((l) => l.path === '/api/v3/release' && l.method === 'POST').body;
  assert.equal(grab.guid, 'rel-tt0073198-2');                       // right film, best wanted quality
  assert.equal(grab.movieId, [...stack.movies.keys()][0]);
  assert.equal(stack.torrents.length, 0);
});

test('when Radarr finds nothing, Prowlarr → qBittorrent → imported into the right film', async (t) => {
  const { stack, downloads } = await setup(t, { films: [JEANNE], prowlarr: [
    { title: RELEASE.replace('GRP', 'DEAD'), seeders: 80, dead: true }, { title: RELEASE, seeders: 5 },
    { title: 'Making.Of.Jeanne.Dielman.1975.1080p', seeders: 500 }] });
  await downloads.start(JEANNE_FILM);
  assert.equal(stack.torrents.length, 1);
  assert.match(stack.torrents[0].tags, /films-import,films-movie-\d+/);
  assert.equal((await downloads.status(JEANNE_FILM)).state, 'downloading');
  assert.equal((await downloads.library())[0].state, 'downloading');
  stack.torrents[0].progress = 1;
  assert.equal((await downloads.status(JEANNE_FILM)).state, 'importing');
  await downloads.importFinished();
  assert.equal((await downloads.status(JEANNE_FILM)).state, 'ready');
  assert.doesNotMatch(stack.torrents[0].tags, /films-import/);
});

test('finding nothing says so, and keeps waiting', async (t) => {
  const { downloads } = await setup(t, { films: [KANE] });
  await downloads.start(film(KANE));
  assert.deepEqual(await downloads.status(film(KANE)), { state: 'waiting', message: 'No suitable release found yet.', found: false });
  assert.equal((await downloads.library())[0].message, 'No suitable release found yet.');
});

test('cancelling stops Radarr downloads, direct downloads and the search for more', async (t) => {
  const { stack, downloads } = await setup(t, { films: [KANE, JEANNE], releases: { [KANE.imdbId]: [{ title: 'Citizen.Kane.1941.1080p' }] }, prowlarr: [{ title: RELEASE }] });
  for (const f of [film(KANE), JEANNE_FILM]) {
    await downloads.start(f);
    assert.equal((await downloads.status(f)).state, 'downloading');
    await downloads.cancel(f);
    assert.equal((await downloads.status(f)).state, 'none');
  }
  assert.equal(stack.queue.length + stack.torrents.length, 0);
  assert.ok([...stack.movies.values()].every((m) => !m.monitored));
  await downloads.start(film(KANE));                                // and it can be started again
  assert.equal((await downloads.status(film(KANE))).state, 'downloading');
});

test('choosing by hand works for any listed release, and only those', async (t) => {
  const { downloads } = await setup(t, { films: [KANE], releases: { [KANE.imdbId]: [{ title: 'Citizen.Kane.1941.2160p', rejections: ['Not wanted in profile'] }] } });
  await assert.rejects(downloads.choose(film(KANE), 'rel-tt0033467-0'), /Search again/);
  const [r] = await searchFor(downloads, film(KANE));
  assert.deepEqual([r.usable, r.reason], [false, 'Not a quality you’ve asked for']);
  await downloads.choose(film(KANE), r.guid);
  assert.equal((await downloads.status(film(KANE))).state, 'downloading');
});

const ONE = { films: [KANE], releases: { [KANE.imdbId]: [{ title: 'Citizen.Kane.1941.1080p' }] } };
const searchesIn = (stack) => stack.log.filter((l) => l.method === 'GET' && l.path.startsWith('/api/v3/release?')).length;

test('what a search found is still there after a restart, without searching again', async (t) => {
  const saved = new Map();
  const first = await setup(t, ONE, { saved });
  assert.deepEqual(first.downloads.releases(film(KANE)), { at: null, releases: [], searching: false, error: null });
  assert.equal(first.downloads.searched(film(KANE)), false);
  await searchFor(first.downloads, film(KANE));
  const second = await setup(t, ONE, { saved });
  const known = second.downloads.releases(film(KANE));
  assert.deepEqual([known.releases.map((r) => r.title), known.searching], [['Citizen.Kane.1941.1080p'], false]);
  assert.ok(Date.now() - known.at < 10_000);
  assert.equal(second.downloads.searched(film(KANE)), true);
  assert.equal(second.stack.log.length, 0);
  const { state, found } = await first.downloads.status(film(KANE));
  assert.deepEqual([state, found], ['waiting', true]);
});

test('searches made by the Download button are kept too', async (t) => {
  const { downloads } = await setup(t, ONE);
  await downloads.start(film(KANE));
  assert.equal(downloads.releases(film(KANE)).releases.length, 1);
});

test('coming back during a search joins it, and the old list stays until it is done', async (t) => {
  const { stack, downloads } = await setup(t, ONE, { saved: new Map([[KANE.tmdbId, { at: 1, releases: [{ guid: 'old' }] }]]) });
  let release;
  stack.faults.hold = new Promise((ok) => { release = ok; });
  const done = downloads.searchReleases(film(KANE));
  downloads.searchReleases(film(KANE));
  const during = downloads.releases(film(KANE));
  assert.deepEqual([during.at, during.searching, during.releases[0].guid], [1, true, 'old']);
  release();
  await done;
  const after = downloads.releases(film(KANE));
  assert.deepEqual([after.at > 1, after.searching, after.releases[0].title], [true, false, 'Citizen.Kane.1941.1080p']);
  assert.equal(searchesIn(stack), 1);
});

test('a failed search says why and keeps the old list', async (t) => {
  const { downloads } = await setup(t, { films: [] }, { saved: new Map([[KANE.tmdbId, { at: 1, releases: [{ guid: 'old' }] }]]) });
  await downloads.searchReleases(film(KANE));
  const s = downloads.releases(film(KANE));
  assert.deepEqual([s.at, s.releases.length, s.searching], [1, 1, false]);
  assert.match(s.error, /doesn’t know this film/);
});

test('a release from an old list is found again before it is downloaded', async (t) => {
  const { stack, downloads } = await setup(t, ONE);
  const [r] = await searchFor(downloads, film(KANE));
  stack.faults.forgotten = true;
  await downloads.choose(film(KANE), r.guid);
  assert.equal((await downloads.status(film(KANE))).state, 'downloading');
  assert.equal(searchesIn(stack), 2);
});

test('a release that is gone since says so, and the list is brought up to date', async (t) => {
  const old = { source: 'radarr', guid: 'gone', indexerId: 1, indexer: 'MockIndexer', title: 'Citizen.Kane.1941.720p' };
  const { stack, downloads } = await setup(t, ONE, { saved: new Map([[KANE.tmdbId, { at: 1, releases: [old] }]]) });
  await assert.rejects(downloads.choose(film(KANE), 'gone'), /isn’t on offer any more/);
  assert.equal(stack.queue.length, 0);
  assert.deepEqual(downloads.releases(film(KANE)).releases.map((x) => x.title), ['Citizen.Kane.1941.1080p']);
});

test('a film with no IMDb id is found by its TMDB id', async (t) => {
  const { downloads } = await setup(t, { films: [{ tmdbId: 7, title: 'Home Movie', year: 2020 }] });
  const f = { id: -7, imdbId: null, tmdbId: 7, title: 'Home Movie', year: '2020' };
  await downloads.start(f);
  assert.equal((await downloads.status(f)).state, 'waiting');
});

test('choosing another release after a failure replaces the failed one', async (t) => {
  const { stack, downloads } = await setup(t, { films: [{ ...KANE, inLibrary: true, queue: { size: 1, sizeleft: 1, trackedDownloadStatus: 'error', trackedDownloadState: 'failed', errorMessage: 'It broke' } }],
    releases: { [KANE.imdbId]: [{ title: 'Citizen.Kane.1941.1080p' }] } });
  assert.deepEqual([(await downloads.status(film(KANE))).state, (await downloads.library())[0].message], ['problem', 'It broke']);
  const [r] = await searchFor(downloads, film(KANE));
  await downloads.choose(film(KANE), r.guid);
  assert.equal((await downloads.status(film(KANE))).state, 'downloading');
  assert.equal(stack.queue.length, 1);
});

test('replacing a film you have is listed as such, and can be cancelled without losing the film', async (t) => {
  const { downloads } = await setup(t, { films: [{ ...KANE, hasFile: true, file: { id: 1, path: '/k.mkv', size: 1 } }], releases: { [KANE.imdbId]: [{ title: 'Citizen.Kane.1941.1080p' }] } });
  const [r] = await searchFor(downloads, film(KANE));
  await downloads.choose(film(KANE), r.guid);
  assert.equal((await downloads.status(film(KANE))).replacing.state, 'downloading');
  const [row] = await downloads.library();
  assert.deepEqual([row.state, row.progress], ['downloaded', 0]);
  await downloads.cancel(film(KANE));
  const s = await downloads.status(film(KANE));
  assert.deepEqual([s.state, s.replacing], ['ready', null]);
});

test('a download Radarr has not listed yet counts as starting, not as waiting', async (t) => {
  const { stack, downloads } = await setup(t, { films: [KANE], releases: { [KANE.imdbId]: [{ title: 'Citizen.Kane.1941.1080p' }] } });
  await downloads.start(film(KANE));
  const unlisted = stack.queue.splice(0);
  assert.equal((await downloads.status(film(KANE))).state, 'downloading');
  assert.equal((await downloads.library())[0].state, 'downloading');
  stack.queue.push(...unlisted);
  assert.equal((await downloads.status(film(KANE))).eta, 42 * 60);
});

test('Prowlarr is asked too when Radarr was looking for the wrong year', async (t) => {
  const refused = { [JEANNE.imdbId]: [{ title: 'Jeanne.Dielman.1976.480p', rejections: ['Not wanted in profile'] }] };
  const { stack, downloads } = await setup(t, { films: [JEANNE], releases: refused, prowlarr: [{ title: RELEASE }] });
  await downloads.start(JEANNE_FILM);
  assert.equal(stack.torrents.length, 1);
});

test('cancelling mid-search leaves nothing running', async (t) => {
  const { stack, downloads } = await setup(t, { films: [KANE], releases: { [KANE.imdbId]: [{ title: 'Citizen.Kane.1941.1080p' }] } });
  let release;
  stack.faults.hold = new Promise((ok) => { release = ok; });
  const done = downloads.start(film(KANE));
  while (!stack.log.some((l) => l.path.startsWith('/api/v3/release?'))) await new Promise((ok) => setTimeout(ok, 5));
  await downloads.cancel(film(KANE));
  release();
  await done;
  assert.equal((await downloads.status(film(KANE))).state, 'none');
  assert.equal(stack.queue.length, 0);
  assert.ok([...stack.movies.values()].every((m) => !m.monitored));
});

test('an import Radarr will not take is reported, and still retried', async (t) => {
  const { stack, downloads } = await setup(t, { films: [JEANNE], prowlarr: [{ title: RELEASE }] });
  await downloads.start(JEANNE_FILM);
  stack.torrents[0].progress = 1;
  stack.faults.refuseImports = true;
  await downloads.importFinished();
  assert.equal((await downloads.status(JEANNE_FILM)).state, 'importing');
  await downloads.importFinished();
  await downloads.importFinished();
  const s = await downloads.status(JEANNE_FILM);
  assert.deepEqual([s.state, s.message], ['problem', 'It downloaded, but couldn’t be added to your library: Radarr didn’t accept the file.']);
  stack.faults.refuseImports = false;
  await downloads.importFinished();
  assert.equal((await downloads.status(JEANNE_FILM)).state, 'ready');
});

test('a torrent qBittorrent already has is used, not lost', async (t) => {
  const { stack, downloads } = await setup(t, { films: [JEANNE], prowlarr: [{ title: RELEASE }] });
  assert.equal(infoHash({ bytes: Buffer.from('d8:announce11:http://mock4:infod4:name4:filmee') }), INFO_HASH);
  stack.torrents.push({ hash: INFO_HASH, name: 'film', tags: '', progress: 1, state: 'stalledUP', eta: 0, size: 8e9, content_path: '/data/torrents/films/film' });
  await downloads.start(JEANNE_FILM);
  assert.equal((await downloads.status(JEANNE_FILM)).state, 'importing');
});

test('another look in the background is not announced', async (t) => {
  const { stack, downloads } = await setup(t, { films: [KANE] });
  await downloads.start(film(KANE));
  let release;
  stack.faults.hold = new Promise((ok) => { release = ok; });
  const done = downloads.start(film(KANE), { background: true });
  assert.equal((await downloads.status(film(KANE))).state, 'waiting');
  assert.deepEqual(downloads.searching(), []);
  downloads.start(film(KANE));                                      // pressing Download joins in
  assert.deepEqual(downloads.searching(), [KANE.tmdbId]);
  release();
  await done;
});

test('the whole Radarr library is only fetched again when something has changed', async (t) => {
  const file = { id: 1, path: '/movies/kane.mkv', size: 8e9 };
  const { stack, downloads } = await setup(t, { films: [{ ...KANE, inLibrary: true, queue: { size: 100, sizeleft: 50, trackedDownloadStatus: 'ok' } }, { ...JEANNE, inLibrary: true }] });
  const fetched = () => stack.log.filter((l) => l.method === 'GET' && l.path === '/api/v3/movie').length;
  const states = async () => (await downloads.library()).map((f) => [f.state, f.progress]);
  assert.deepEqual(await states(), [['downloading', 50], ['wanted', null]]);
  stack.queue[0].sizeleft = 20;
  assert.deepEqual(await states(), [['downloading', 80], ['wanted', null]]);     // progress is live, from the queue alone
  assert.equal((await downloads.status(film(KANE))).state, 'downloading');      // and so is finding one film
  assert.equal(fetched(), 1);

  stack.queue.length = 0;                                           // it finishes
  Object.assign([...stack.movies.values()][0], { hasFile: true, movieFile: file });
  assert.deepEqual(await states(), [['downloaded', null], ['wanted', null]]);
  assert.equal(fetched(), 2);

  await downloads.cancel(film(JEANNE));                             // we change something ourselves
  assert.deepEqual(await states(), [['downloaded', null]]);
  assert.equal(fetched(), 3);
});

test('the library says which file each film has, the same way a film’s own page does', async (t) => {
  const file = { id: 1, path: '/data/media/kane.mkv', size: 5e9, dateAdded: '2026-01-02' };
  const { downloads } = await setup(t, { films: [{ ...KANE, hasFile: true, file }, JEANNE] });
  const [row] = await downloads.library();
  assert.deepEqual(row.file, { path: file.path, size: 5e9, added: '2026-01-02' });
  const { file: own } = await downloads.status(film(KANE));
  assert.deepEqual([own.path, own.size], [row.file.path, row.file.size]);
});
