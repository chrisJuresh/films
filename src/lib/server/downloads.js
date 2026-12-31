// Getting a film into the library, start to finish.
//
//   1. Make sure Radarr has the film, then search its indexers.
//   2. Take the best release Radarr approves of. If it only refused releases
//      because it couldn't work out which film they are, decide that ourselves
//      (releaseMatch.js) and grab by movie id.
//   3. Nothing there? Radarr always searches with TMDB's year, so ask Prowlarr
//      with the catalogue's year and send the torrent to qBittorrent directly,
//      tagged with the movie it belongs to. importFinished() files it when done.
//
// Everything the UI shows comes from status(), as one of these states:
//   none · searching · downloading · importing · waiting · problem · ready
import { matchRelease, resolution } from './releaseMatch.js';
import { fetchTorrent, isComplete } from './qbittorrentClient.js';

const CATEGORY = 'films';
const PENDING = 'films-import';                      // tag: not imported into Radarr yet
const movieTag = (id) => `films-movie-${id}`;
const taggedMovie = (t) => Number(/films-movie-(\d+)/.exec(t.tags || '')?.[1]) || null;

const NOTE_TTL = 30 * 60_000;                        // how long a failed attempt's explanation is shown
const LISTED = 80;                                   // releases kept from a search, best first
const TAKEN_TTL = 2 * 60_000;                        // Radarr can take a minute to list a download it has just started
const IMPORT_TRIES = 3;                              // failed imports before we say there is a problem
const MAX_TRIES = 6;
const COULDNT_MATCH = /unknown movie|unable to (parse|match|identify)/i;

/* Radarr explains refusals in its own terms; say them in ours. */
const REASONS = [
  [COULDNT_MATCH, 'May be a different film'],
  [/not wanted in profile|quality .*(not wanted|not allowed)/i, 'Not a quality you’ve asked for'],
  [/not wanted|language/i, 'Not in a language you’ve asked for'],
  [/existing file|cutoff|upgrade|do(es)? not improve/i, 'No better than the one you have'],
  [/block ?list/i, 'Has failed before'],
  [/seeder/i, 'Too few people are sharing it'],
  [/larger than|maximum/i, 'Bigger than your size limit'],
  [/smaller than|minimum/i, 'Too small for a whole film'],
  [/queue/i, 'Already downloading'],
  [/availab/i, 'Not released yet']
];
const plainReason = (text) => REASONS.find(([test]) => test.test(text || ''))?.[1] || text || 'Turned down by your settings';
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

export class DownloadError extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

/** film: { id, imdbId, tmdbId, title, year } with `title` in natural word order.
 *  saved: where each film's last search is kept: get(id) -> { at, releases } or null, set(id, { at, releases }). */
export function createDownloads({ radarr, prowlarr = null, qb = null, saved = new Map(), fetchImpl = globalThis.fetch, log = console, pollMs = 2000 }) {
  // film id -> { state: 'searching' | 'taken' | 'failed', message, at, movieId, cancelled, background }
  const jobs = new Map();
  const failedImports = new Map();                   // torrent hash -> { tries, at, message }
  const searches = new Map();                        // film id -> the search going on now, a promise
  const asked = new Map();                           // film id -> { at, running, error } of a search made by hand

  const attempt = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };
  const torrentsFor = (movieId) => (qb ? attempt(() => qb.list(movieTag(movieId)), []) : []);
  const pendingTorrent = async (movieId) => (await torrentsFor(movieId)).find((t) => t.tags.includes(PENDING)) || null;

  /* ---- searching ---- */
  /** All the releases on offer, best first. Asking again while it looks joins the same search. */
  function search(film, movie) {
    if (!searches.has(film.id)) searches.set(film.id, look(film, movie).finally(() => searches.delete(film.id)));
    return searches.get(film.id);
  }
  async function look(film, movie) {
    const target = {
      titles: [film.title, movie.title, movie.originalTitle, ...(movie.alternateTitles || []).map((t) => t.title)].filter(Boolean),
      years: [Number(film.year), movie.year, movie.secondaryYear]
    };
    const wanted = await attempt(() => radarr.wantedResolutions(resolution), []);
    // Radarr's own judgement is best; this only ranks releases it couldn't judge.
    const rank = (r) => {
      const res = resolution(r.quality || r.title);
      return wanted.length ? wanted.indexOf(res) : [0, 480, 576, 720, 2160, 1080].indexOf(res);
    };
    const bestFirst = (a, b) => (b.match === 'full') - (a.match === 'full') || rank(b) - rank(a) || (b.seeders || 0) - (a.seeders || 0);
    const judge = (found) => {
      const r = { ...found, match: matchRelease(found.title, target) };
      if (!r.match) return { ...r, usable: false, reason: 'May be a different film' };
      if (wanted.length && rank(r) < 0) return { ...r, usable: false, reason: 'Not a quality you’ve asked for' };
      if (r.seeders === 0) return { ...r, usable: false, reason: 'Nobody is sharing it right now' };
      return { ...r, usable: true, reason: null };
    };

    const found = await radarr.releases(movie.id);
    const approved = found.filter((r) => r.movieId === movie.id && !r.rejections.length).map((r) => ({ ...r, usable: true, reason: null }));
    const unmatched = found.filter((r) => r.movieId == null && r.rejections.every((x) => COULDNT_MATCH.test(x))).map(judge);
    const refused = found.filter((r) => !approved.some((a) => a.guid === r.guid) && !unmatched.some((u) => u.guid === r.guid))
      .map((r) => ({ ...r, usable: false, reason: plainReason(r.rejections[0]) }));
    let releases = [...approved, ...unmatched.sort(bestFirst), ...refused];

    // Releases Radarr recognised but refused are its settings at work, so leave it at
    // that, unless it was looking for the wrong year to begin with.
    const sameYear = !film.year || [movie.year, movie.secondaryYear].includes(Number(film.year));
    if (prowlarr && !releases.some((r) => r.usable || (sameYear && r.movieId === movie.id))) {
      const short = film.title.split(/[,:(]/)[0].trim() || film.title;    // indexers match short titles far better
      const queries = [...new Set([`${short} ${film.year || ''}`, `${movie.originalTitle || film.title} ${film.year || ''}`].map((q) => q.trim()))];
      for (const q of queries) {
        const extra = (await attempt(() => prowlarr.search(q), [])).filter((r) => !releases.some((x) => x.title === r.title));
        releases = [...releases, ...extra.map(judge).sort(bestFirst)];
        if (releases.some((r) => r.usable)) break;
      }
    }
    releases.sort((a, b) => b.usable - a.usable);    // stable: keeps the order within each half
    try { saved.set(film.id, { at: Date.now(), releases: releases.slice(0, LISTED) }); }
    catch (e) { log.error('Could not save a search:', e); }   // no reason not to download
    return releases;
  }

  async function take(release, movie) {
    if (release.source === 'radarr') return radarr.grab(release, movie.id);
    if (!qb) return radarr.push(release);
    const torrent = await fetchTorrent(release, fetchImpl);
    if (!torrent) throw new DownloadError('That release’s download link is dead.', 502);
    await qb.add(torrent, { category: CATEGORY, tags: `${PENDING},${movieTag(movie.id)}` });
  }

  async function run(film, job) {
    // Cancelled while something was under way: undo it, unless it has been started again since.
    const undo = async () => { if (!jobs.has(film.id)) await stop(movie); };
    const movie = await radarr.ensure(film);
    job.movieId = movie.id;
    if (job.cancelled) return undo();
    if (movie.hasFile || (await radarr.queue(movie.id)).length || (await pendingTorrent(movie.id))) return;
    const usable = (await search(film, movie)).filter((r) => r.usable);
    let lastError = null;
    for (const release of usable.slice(0, MAX_TRIES)) {
      if (job.cancelled) return undo();
      try { await take(release, movie); } catch (e) { lastError = e; continue; }
      if (!job.cancelled) { Object.assign(job, { state: 'taken', at: Date.now(), message: null }); return; }
      for (let i = 0; i < 5 && !(await radarr.queue(movie.id)).length; i++) await wait(pollMs);   // it may not be listed yet
      return undo();
    }
    if (job.cancelled) return undo();
    if (lastError) throw new DownloadError(`Found ${usable.length} release${usable.length === 1 ? '' : 's'}, but none would start: ${lastError.message}`);
    const down = prowlarr ? await attempt(() => prowlarr.indexersDown(), []) : [];
    throw new DownloadError(down.length
      ? `No release found, but ${down.join(' and ')} ${down.length > 1 ? 'are' : 'is'} temporarily down. Try again in a while.`
      : 'No suitable release found yet.');
  }

  /** Begin finding and downloading a film. Returns at once; status() has the progress.
   *  `background`: another look for a film that is waiting, which shouldn't be announced. */
  function start(film, { background = false } = {}) {
    const before = jobs.get(film.id);
    if (before?.state === 'searching') { before.background &&= background; return; }
    const job = { state: 'searching', at: Date.now(), message: background ? before?.message ?? null : null, cancelled: false, background };
    jobs.set(film.id, job);
    return run(film, job)
      .then(() => { if (jobs.get(film.id) === job && job.state !== 'taken') jobs.delete(film.id); })
      .catch((e) => {
        if (!e.status) log.error('Download failed unexpectedly:', e);
        Object.assign(job, { state: 'failed', at: Date.now(), message: e.status ? e.message : 'Something went wrong while looking for a release.' });
      });
  }

  /* ---- status ---- */
  const broken = (t) => /error|missingfiles/i.test(t.state);
  const stuck = (t) => (failedImports.get(t.hash)?.tries >= IMPORT_TRIES ? failedImports.get(t.hash).message : null);
  const fromTorrent = (t) => ({
    state: broken(t) || stuck(t) ? 'problem' : isComplete(t) ? 'importing' : 'downloading',
    progress: Math.floor((t.progress || 0) * 100), eta: t.eta < 8_640_000 ? t.eta : null, quality: resolution(t.name) ? `${resolution(t.name)}p` : null,
    size: t.size || null, message: broken(t) ? 'qBittorrent reported a problem with this download.' : stuck(t) ? `It downloaded, but couldn’t be added to your library: ${stuck(t)}` : t.state === 'stalledDL' ? 'Waiting for someone to share it.' : null
  });
  const fromQueue = (q) => ({
    state: q.failed ? 'problem' : q.importing || q.progress === 100 ? 'importing' : 'downloading',
    progress: q.progress, eta: q.eta, quality: q.quality !== 'Unknown' ? q.quality : null, size: q.size, message: q.message
  });

  const sizeOf = (movie) => Number(movie.movieFile?.size) || Number(movie.sizeOnDisk) || null;
  const STARTING = { state: 'downloading', progress: null, message: null };
  const noteOf = (job) => (job && Date.now() - job.at < NOTE_TTL ? job.message : null);
  const isTaken = (job) => job?.state === 'taken' && Date.now() - job.at < TAKEN_TTL;
  /** What is happening to a movie right now. A failed attempt only counts when nothing else is going on. */
  async function current(movieId) {
    const [queue, torrent] = await Promise.all([radarr.queue(movieId), pendingTorrent(movieId)]);
    const all = [...queue.map(fromQueue), ...(torrent ? [fromTorrent(torrent)] : [])];
    return all.find((a) => a.state !== 'problem') || all[0] || null;
  }

  async function status(film) {
    const job = jobs.get(film.id);
    if (job?.state === 'searching' && !job.background) return { state: 'searching' };
    const note = noteOf(job);
    const movie = await radarr.find(film);
    if (!movie) return { state: 'none', message: note };
    let activity = await current(movie.id);
    if (activity && job?.state === 'taken') jobs.delete(film.id);
    if (!activity && isTaken(job)) activity = STARTING;
    if (movie.hasFile) {
      const f = movie.movieFile || {};
      return { state: 'ready', replacing: activity || null, file: {
        path: f.path || null, quality: f.quality?.quality?.name || null, resolution: f.mediaInfo?.resolution || null,
        videoCodec: f.mediaInfo?.videoCodec || null, audioCodec: f.mediaInfo?.audioCodec || null,
        size: sizeOf(movie), group: f.releaseGroup || null
      } };
    }
    if (activity) return activity;
    if (!movie.monitored) return { state: 'none', message: note };
    return { state: 'waiting', message: note, found: !!saved.get(film.id)?.releases.some((r) => r.usable) };
  }

  /** Every film Radarr knows: [{ imdbId, tmdbId, state, progress, message, added, ours, language, file }].
   *  A downloaded film with progress is having its file replaced. */
  let lastQueue = null;
  async function library() {
    const [queue, torrents] = await Promise.all([radarr.queue(), qb ? attempt(() => qb.list(PENDING), []) : []]);
    // The list of films is big and rarely changes, unless a download has just started or finished.
    const inQueue = [...queue.map((q) => q.id), ...torrents.map((t) => t.hash)].sort().join();
    const movies = await radarr.movies(inQueue === lastQueue ? 15_000 : 0);
    lastQueue = inQueue;
    const active = new Map([...jobs.values()].filter(isTaken).map((j) => [j.movieId, STARTING]));
    for (const [id, a] of [...torrents.map((t) => [taggedMovie(t), fromTorrent(t)]), ...queue.map((q) => [q.movieId, fromQueue(q)])]) {
      if (!active.has(id) || a.state !== 'problem' || active.get(id) === STARTING) active.set(id, a);
    }
    const notes = new Map([...jobs.values()].filter((j) => j.movieId && noteOf(j)).map((j) => [j.movieId, noteOf(j)]));
    return movies.flatMap((m) => {
      const a = active.get(m.id);
      const state = m.hasFile ? 'downloaded' : a ? (a.state === 'problem' ? 'error' : 'downloading') : m.monitored ? 'wanted' : null;
      const message = a?.message || (state === 'wanted' && notes.get(m.id)) || null;
      const progress = !a || state === 'error' ? null : a.state === 'importing' ? 100 : m.hasFile ? a.progress ?? 0 : a.progress;
      const file = m.hasFile && m.movieFile?.path ? { path: m.movieFile.path, size: sizeOf(m), added: m.movieFile.dateAdded || null } : null;
      return state ? [{ imdbId: m.imdbId || null, tmdbId: m.tmdbId || null, state, progress, message, added: m.added || null, ours: m.ours, language: m.language, file }] : [];
    });
  }

  /* ---- choosing by hand ---- */
  /** What the last search found, however long ago: { at, releases, searching, error }. `at` is null if there was none. */
  function releases(film) {
    const last = saved.get(film.id), hand = asked.get(film.id);
    const error = hand?.error && !(last?.at > hand.at) ? hand.error : null;      // a later search went well
    return { at: last?.at ?? null, releases: last?.releases ?? [], searching: searches.has(film.id) || !!hand?.running, error };
  }
  const searched = (film) => searches.has(film.id) || !!asked.get(film.id)?.running || !!saved.get(film.id);
  /** Search (again). It carries on by itself; releases() says when it is done. */
  function searchReleases(film) {
    if (asked.get(film.id)?.running) return;
    const mine = { at: Date.now(), running: true, error: null };
    asked.set(film.id, mine);
    return radarr.ensure(film).then((movie) => search(film, movie)).catch((e) => {
      if (!e.status) log.error('Search failed unexpectedly:', e);
      mine.error = e.status ? e.message : 'Something went wrong while searching.';
    }).finally(() => { mine.running = false; });
  }
  /** Radarr only takes releases from a search in the last 30 minutes. After that, find this one again. */
  async function takeListed(release, film, movie) {
    try { return await take(release, movie); }
    catch (e) { if (release.source !== 'radarr' || e.status !== 404) throw e; }
    const found = await search(film, movie);
    const again = found.find((r) => r.guid === release.guid) || found.find((r) => r.title === release.title && r.indexer === release.indexer);
    if (!again) throw new DownloadError('That release isn’t on offer any more. The list now shows what is.', 410);
    return take(again, movie);
  }
  async function choose(film, guid) {
    const release = saved.get(film.id)?.releases.find((r) => r.guid === guid);
    if (!release) throw new DownloadError('That release isn’t on the list any more. Search again.', 410);
    const movie = await radarr.ensure(film);
    const failed = (await radarr.queue(movie.id)).filter((q) => q.failed);
    const failedTorrents = (await torrentsFor(movie.id)).filter((t) => t.tags.includes(PENDING) && fromTorrent(t).state === 'problem');
    await takeListed(release, film, movie);
    const job = jobs.get(film.id);
    if (job) job.cancelled = true;                   // a search still running has nothing left to find
    jobs.set(film.id, { state: 'taken', at: Date.now(), message: null, movieId: movie.id });
    // The new download takes the place of the ones that failed.
    for (const q of failed) await attempt(() => radarr.removeFromQueue(q.id));
    if (failedTorrents.length) await attempt(() => qb.remove(failedTorrents.map((t) => t.hash)));
  }

  /** Stop looking for / downloading a film. A file already in the library is kept. */
  async function cancel(film) {
    const job = jobs.get(film.id);
    if (job) { job.cancelled = true; jobs.delete(film.id); }
    const movie = await radarr.find(film);
    if (movie) await stop(movie);
  }
  async function stop(movie) {
    if (!movie.hasFile && movie.monitored) await radarr.setMonitored(movie.id, false);   // else Radarr would fetch another
    for (const q of await radarr.queue(movie.id)) await radarr.removeFromQueue(q.id);
    const pending = (await torrentsFor(movie.id)).filter((t) => t.tags.includes(PENDING));
    if (pending.length) await qb.remove(pending.map((t) => t.hash));
  }

  /* ---- torrents ---- */
  async function torrents(film) {
    const movie = qb && await radarr.find(film);
    if (!movie) return [];
    const [all, hashes] = await Promise.all([qb.list(), attempt(() => radarr.downloadHashes(movie.id), [])]);
    return all.filter((t) => taggedMovie(t) === movie.id || hashes.includes(String(t.hash).toLowerCase())).map((t) => ({
      hash: t.hash, name: t.name, magnet: `magnet:?xt=urn:btih:${t.hash}&dn=${encodeURIComponent(t.name || '')}`
    }));
  }

  /** File finished qBittorrent downloads into Radarr. Called on a timer. */
  let importing = false;
  async function importFinished() {
    if (!qb || importing) return;
    importing = true;
    try {
      for (const t of await attempt(() => qb.list(PENDING), [])) {
        const movieId = taggedMovie(t);
        if (!movieId || !isComplete(t)) continue;
        const failed = failedImports.get(t.hash);
        if (failed && Date.now() - failed.at < pollMs * Math.min(2 ** failed.tries * 10, 1800)) continue;   // 40 s, 80 s … 1 h
        try {
          await importTorrent(movieId, t);
          failedImports.delete(t.hash);
        } catch (e) {
          failedImports.set(t.hash, { tries: (failed?.tries || 0) + 1, at: Date.now(), message: e.message });
          log.error(`Importing "${t.name}" failed, will retry:`, e.message);
        }
      }
    } finally { importing = false; }
  }

  /* Radarr accepts an import straight away and does it afterwards, without saying
   * if it failed. So wait for it, and look for the file. */
  async function importTorrent(movieId, t) {
    const file = async () => { const f = (await radarr.movie(movieId)).movieFile; return f ? f.id ?? f.path : null; };
    const before = await file();
    const command = await radarr.importInto(movieId, t.content_path);
    for (let i = 0; i < 900 && !(await radarr.commandDone(command)); i++) await wait(pollMs);
    if ((await file()) === before) throw new DownloadError('Radarr didn’t accept the file.');
    await qb.untag(t.hash, PENDING);
  }

  const searching = () => [...jobs].filter(([, j]) => j.state === 'searching' && !j.background).map(([id]) => id);

  return { start, searching, status, library, releases, searched, searchReleases, choose, cancel, torrents, importFinished };
}
