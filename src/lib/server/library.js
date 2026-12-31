// Wires downloads.js to this server's configuration, for the routes to use.
import { env } from '$env/dynamic/private';
import { displayTitle } from '../util.js';
import { createRadarr } from './radarrClient.js';
import { createProwlarr } from './prowlarrClient.js';
import { createQb } from './qbittorrentClient.js';
import { createDownloads, DownloadError } from './downloads.js';
import { createCompressor, restUntil } from './compressor.js';
import { makeWay } from './compress.js';
import { onConverting } from './streaming.js';
import { COMPRESSED_DIR, dropOldCopy, resolveSource } from './media.js';
import { compressedStore, getFilmBasic, isTv, releaseStore, requestedFilms, setRequested, syncFilmDownloads } from './db.js';

const baseUrl = (raw) => {
  try {
    const url = new URL(String(raw || '').trim().replace(/\/*$/, '/'));
    return /^https?:$/.test(url.protocol) ? url : null;
  } catch { return null; }
};
const text = (v) => String(v || '').trim();

let _downloads;                                      // undefined = not built yet, null = not configured
function downloads() {
  if (_downloads !== undefined) return _downloads;
  const radarr = { baseUrl: baseUrl(env.RADARR_URL), apiKey: text(env.RADARR_API_KEY),
    rootFolderPath: text(env.RADARR_ROOT_FOLDER), qualityProfileId: Number(env.RADARR_QUALITY_PROFILE_ID) };
  if (!radarr.baseUrl || !radarr.apiKey || !radarr.rootFolderPath || !(radarr.qualityProfileId > 0)) return (_downloads = null);
  const prowlarr = { baseUrl: baseUrl(env.PROWLARR_URL), apiKey: text(env.PROWLARR_API_KEY) };
  const qb = { baseUrl: baseUrl(env.QBITTORRENT_URL), username: text(env.QBITTORRENT_USER), password: env.QBITTORRENT_PASS ?? '' };
  _downloads = createDownloads({
    radarr: createRadarr(radarr),
    prowlarr: prowlarr.baseUrl && prowlarr.apiKey ? createProwlarr(prowlarr) : null,
    qb: qb.baseUrl && qb.username ? createQb(qb) : null,
    saved: releaseStore()
  });
  if (qb.baseUrl && qb.username) setInterval(_downloads.importFinished, 30_000).unref();
  // Nothing else reads the library while nobody is visiting, and new films need compressing.
  setTimeout(() => refreshLibrary(), 20_000).unref();
  setInterval(() => refreshLibrary(), 5 * 60_000).unref();
  setTimeout(lookAgain, 2 * 60_000).unref();
  setInterval(lookAgain, 20 * 60_000).unref();
  return _downloads;
}

export const downloadsConfigured = () => !!downloads();

/** Only once it has been told where: a whole library of copies mustn't land on whichever disk is there. */
export const compressing = () => downloadsConfigured() && !!env.COMPRESSED_DIR && env.COMPRESS !== '0';
let _compressor;
export function compressor() {
  if (!_compressor) onConverting(makeWay);           // it freezes while someone waits for a converted film
  return (_compressor ??= createCompressor({
    store: compressedStore(), resolve: resolveSource, dir: COMPRESSED_DIR, onDone: dropOldCopy, rest: () => restUntil(env.COMPRESS_REST),
    reserve: (Number(env.COMPRESSED_RESERVE_GB) || 50) * 1e9
  }));
}

/** Compress this film next, because someone asked. From now on it counts as one of ours, so a restart doesn't forget it. */
export async function askForCopy(film) {
  if (!compressing()) throw new DownloadError('This server doesn’t make compressed copies.', 409);
  if (!resolveSource((await libraryFile(film))?.path)) throw new DownloadError('The server can’t reach this film’s file.', 409);
  setRequested(film.id_tspdt);
  await refreshLibrary();
  compressor().ask(film.id_tspdt, { force: true });
}

/** Films for a list, each with how its compressed copy is coming along as `copy` (see states() in compressor.js). */
export async function withCopies(films) {
  const ids = films.filter((f) => f.download === 'downloaded').map((f) => f.id_tspdt);
  // Just after a start the queue isn't known yet. Wait for it, but not for long.
  if (ids.length && !_refreshed) await Promise.race([refreshLibrary(), new Promise((ok) => setTimeout(ok, 1500))]);
  const states = compressor().states(ids);
  return films.map((f) => ({ ...f, copy: states[f.id_tspdt] ?? null }));
}

const target = (film) => ({ id: film.id_tspdt, imdbId: film.imdb_id, tmdbId: isTv(film.title) ? null : film.tmdb_id, title: displayTitle(film.title), year: film.year });
function configured() {
  const d = downloads();
  if (!d) throw new DownloadError('Downloads aren’t set up on this server.', 503);
  return d;
}

export async function filmStatus(film) {
  if (!downloads()) return { state: 'off' };
  return downloads().status(target(film));
}
export function startDownload(film) {
  configured();
  setRequested(film.id_tspdt);
  _looked.set(film.id_tspdt, Date.now());
  configured().start(target(film))?.then(() => refreshLibrary(0));
}

// "It'll download by itself": Radarr watches for new releases, but only ones whose
// title it can read. So look again ourselves, one film at a time and at most twice
// a day each, starting with any whose search was cut short by a restart.
const _looked = new Map();                           // id_tspdt -> when
let _waiting = [];                                   // newest first
async function lookAgain() {
  await refreshLibrary(60_000);
  const last = (f) => _looked.get(f.id_tspdt) || 0;
  const next = [..._waiting].sort((a, b) => last(a) - last(b))[0];
  if (!next || Date.now() - last(next) < 12 * 3600_000) return;
  _looked.set(next.id_tspdt, Date.now());
  downloads().start(target(getFilmBasic(next.id_tspdt)), { background: true })?.then(() => refreshLibrary(0));
}

export async function cancelDownload(film) {
  await configured().cancel(target(film));
  await refreshLibrary(0);
}
export const searchingFilms = () => downloads()?.searching() ?? [];
export const knownReleases = (film) => configured().releases(target(film));
export const searchReleases = (film) => { configured().searchReleases(target(film)); };
/** Is there a list of releases to show for this film, or one on its way? */
export const releasesSearched = (film) => !!downloads()?.searched(target(film));
export async function chooseRelease(film, guid) {
  await configured().choose(target(film), guid);
  setRequested(film.id_tspdt);
  await refreshLibrary(0);
}
export const filmTorrents = (film) => configured().torrents(target(film));
export const torrentFile = (hash) => createQb({ baseUrl: baseUrl(env.QBITTORRENT_URL), username: text(env.QBITTORRENT_USER), password: env.QBITTORRENT_PASS ?? '' }).export(hash);

// Path + codecs of a film's file, or null if it has none. Players ask for it on every seek, so
// remember it briefly, and for longer while Radarr can't say. Throws if nobody knows.
const _files = new Map();
export async function libraryFile(film) {
  const hit = _files.get(film.id_tspdt);
  if (hit && Date.now() - hit.at < 60_000) return hit.file;
  try {
    const s = await filmStatus(film);
    if (s.state === 'searching') throw new Error('Radarr is looking for another release.');     // it isn't asked meanwhile
    const file = s.state === 'ready' && s.file.path ? s.file : null;
    if (file) _files.set(film.id_tspdt, { file, at: Date.now() }); else _files.delete(film.id_tspdt);
    return file;
  } catch (e) {
    if (hit) return hit.file;
    throw e;
  }
}

// Radarr's view of the whole library, copied into film_download so the catalogue
// can filter and badge by it. Failures keep the previous copy.
let _refreshed = 0, _refreshing = null;
export function refreshLibrary(maxAgeMs = 45_000) {
  if (!downloads() || Date.now() - _refreshed < maxAgeMs) return Promise.resolve();
  if (_refreshing && maxAgeMs === 0) return _refreshing.then(() => refreshLibrary(0));   // that one may predate the change
  _refreshing ??= downloads().library()
    .then((films) => {
      const matched = syncFilmDownloads(films);
      if (compressing()) {
        const asked = requestedFilms();
        compressor().setLibrary(matched.filter((f) => f.state === 'downloaded' && f.progress == null)      // not ones being replaced
          .map((f) => ({ ...f, ours: f.ours || asked.has(f.id_tspdt) })));
      }
      _waiting = matched.filter((f) => f.state === 'wanted').sort((a, b) => String(b.added).localeCompare(String(a.added)));
      _refreshed = Date.now();
    })
    .catch(() => { _refreshed = Date.now(); })
    .finally(() => { _refreshing = null; });
  return _refreshing;
}
