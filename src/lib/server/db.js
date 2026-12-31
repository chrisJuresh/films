// What we keep about films and people: seen and watchlist, playback, cached film
// details, downloads. Browsing and searching the catalogue is in catalogue.js.
import { getDb } from './sqlite.js';
import { ageChanged, filmById, findByImdb, forget, matchTitle } from './catalogue.js';
import { filmMinAge } from './certAge.mjs';

function resolveFilmId(db, id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n)) return null;
  if (db.prepare('SELECT 1 FROM films WHERE id_tspdt=?').get(n)) return n;
  return db.prepare(
    'SELECT merged_into FROM manual_films WHERE id_tspdt=? AND merged_into IS NOT NULL'
  ).get(n)?.merged_into ?? null;
}

// Basic rows for a set of ids (order not guaranteed). Used by the download
// tracker to resolve titles/posters for locally-saved films (desktop app),
// which aren't necessarily in any Radarr download state.
export function filmsByIds(ids, user = 'local') {
  const arr = [...new Set((ids || []).map(Number).filter(Number.isInteger))].slice(0, 300);
  if (!arr.length) return [];
  const db = getDb();
  const get = db.prepare(
    `SELECT f.id_tspdt, f.latest_rank AS rank, f.title, f.year, f.director, f.imdb_id, f.length_min,
            CASE WHEN mf.id_tspdt IS NULL THEN 0 ELSE 1 END AS manually_added, pb.position, pb.duration
     FROM films f
     LEFT JOIN manual_films mf ON mf.id_tspdt=f.id_tspdt AND mf.merged_into IS NULL
     LEFT JOIN playback pb ON pb.id_tspdt=f.id_tspdt AND pb.cf_user=?
     WHERE f.id_tspdt=?`
  );
  const rows = [];
  for (const requested of arr) {
    const actual = resolveFilmId(db, requested);
    const row = actual == null ? null : get.get(user, actual);
    // Desktop downloads keep the id used when the file was saved. Returning
    // that requested id preserves the local-file lookup after reconciliation;
    // /film/:id and /api/meta/:id resolve the durable alias transparently.
    if (row) rows.push({ ...row, id_tspdt: requested, canonical_id: actual });
  }
  return rows;
}

export const isTv = (title) => /\[TV/i.test(title || '');

export function getFilmBasic(id) {
  const db = getDb();
  const actual = resolveFilmId(db, id);
  if (actual == null) return null;
  return db.prepare(
    'SELECT id_tspdt, imdb_id, imdb_url, tmdb_id, title, year FROM films WHERE id_tspdt = ?'
  ).get(actual) || null;
}

export function getFilm(id, user = 'local', demo = false) {
  const db = getDb();
  const actual = resolveFilmId(db, id);
  if (actual == null) return null;
  const row = db.prepare(
    `SELECT f.*, us.status, lb.state AS lb_state,
            ${demo ? '' : 'fd.state AS download, fd.progress AS download_progress,'}
            CASE WHEN mf.id_tspdt IS NULL THEN 0 ELSE 1 END AS manually_added,
            mf.added_at AS manually_added_at
     FROM films f
     LEFT JOIN manual_films mf ON mf.id_tspdt = f.id_tspdt AND mf.merged_into IS NULL
     LEFT JOIN user_status us ON us.id_tspdt = f.id_tspdt AND us.cf_user = ?
     LEFT JOIN lb_seen lb ON lb.id_tspdt = f.id_tspdt AND lb.cf_user = ?
     ${demo ? '' : 'LEFT JOIN film_download fd ON fd.id_tspdt = f.id_tspdt'}
     WHERE f.id_tspdt = ?`
  ).get(user, user, actual);
  if (!row) return null;
  delete row.content_hash;
  row.history = db.prepare(
    `SELECT e.label, e.poll_year, r.position FROM rankings r
     JOIN editions e USING(edition_id) WHERE r.id_tspdt = ?
     ORDER BY e.poll_date ASC, e.edition_id ASC`
  ).all(actual);
  row.certs = db.prepare('SELECT country, cert FROM film_cert WHERE id_tspdt = ? ORDER BY country, cert').all(actual);
  row.playback = db.prepare('SELECT position, duration FROM playback WHERE cf_user=? AND id_tspdt=?').get(user, actual) || null;
  return row;
}

/* --------------------------------------------------- manual additions ---- */
function existingFilm(db, tmdbId, imdbId = null) {
  // manual_films survives reconciliation, so a TMDB result remains recognised
  // after its temporary negative id has been merged into a real TSPDT id.
  const tracked = db.prepare(
    `SELECT COALESCE(merged_into, id_tspdt) AS id_tspdt
     FROM manual_films WHERE tmdb_id=?`
  ).get(tmdbId);
  if (tracked && db.prepare('SELECT 1 FROM films WHERE id_tspdt=?').get(tracked.id_tspdt)) return tracked.id_tspdt;

  const clauses = ['f.tmdb_id=?'];
  const args = [tmdbId];
  if (imdbId) { clauses.push('f.imdb_id=?'); args.push(imdbId); }
  return db.prepare(
    `SELECT f.id_tspdt
     FROM films f
     LEFT JOIN manual_films mf ON mf.id_tspdt=f.id_tspdt AND mf.merged_into IS NULL
     WHERE f.removed_at IS NULL AND (f.latest_rank IS NOT NULL OR mf.id_tspdt IS NOT NULL)
       AND (${clauses.join(' OR ')})
     ORDER BY (f.latest_rank IS NULL), f.latest_rank
     LIMIT 1`
  ).get(...args)?.id_tspdt ?? null;
}

// Resolve search results to catalogue ids in one bounded query. Returned keys
// are TMDB ids and values are the film routes the UI should treat as existing.
export function existingFilmsByTmdb(tmdbIds) {
  const ids = [...new Set((tmdbIds || []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 20);
  if (!ids.length) return {};
  const db = getDb();
  const out = {};
  for (const id of ids) {
    const filmId = existingFilm(db, id);
    if (filmId != null) out[id] = filmId;
  }
  return out;
}

// `record` is the normalised result of a TMDB details lookup. The negative id
// namespace cannot collide with TSPDT's positive natural ids, while tmdb_id is
// the stable external identity used for deduplication and future reconciliation.
export function addManualFilm(user, record) {
  const db = getDb();
  const tmdbId = Number(record?.tmdbId);
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) throw new TypeError('A valid TMDB id is required.');
  const imdbId = /^tt\d+$/.test(record?.film?.imdb_id || '') ? record.film.imdb_id : null;
  const already = existingFilm(db, tmdbId, imdbId);
  if (already != null) return { id: already, created: false };

  const id = -tmdbId;
  const film = record.film || {};
  const now = new Date().toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const raced = existingFilm(db, tmdbId, imdbId);
    if (raced != null) { db.exec('COMMIT'); return { id: raced, created: false }; }
    if (db.prepare('SELECT 1 FROM films WHERE id_tspdt=?').get(id)) {
      throw new Error('The manual film id is already in use.');
    }
    db.prepare(
      `INSERT INTO films (
         id_tspdt, imdb_id, imdb_url, tmdb_id, is_new, director, title, year, country,
         length_min, colour, genre, latest_rank, latest_edition_id, content_hash,
         first_seen, last_seen, removed_at
       ) VALUES (?,?,?,?,0,?,?,?,?,?,?,?,NULL,NULL,?,?,?,NULL)`
    ).run(
      id, imdbId, film.imdb_url || null, tmdbId, film.director || null,
      film.title, film.year || null, film.country || null, film.length_min || null,
      film.colour || null, film.genre || null, `manual:tmdb:${tmdbId}`, now, now
    );
    db.prepare(
      `INSERT INTO manual_films(tmdb_id,id_tspdt,imdb_id,title,year,added_by,added_at)
       VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(tmdb_id) DO UPDATE SET
         id_tspdt=excluded.id_tspdt, imdb_id=excluded.imdb_id, title=excluded.title,
         year=excluded.year, added_by=excluded.added_by, added_at=excluded.added_at,
         merged_into=NULL, merged_at=NULL`
    ).run(tmdbId, id, imdbId, film.title, film.year || null, user || 'local', now);

    const meta = { ...(record.meta || {}), id_tspdt: id, tmdb_id: tmdbId };
    if (meta.poster_src) meta.poster = `/img/poster/${id}`;
    if (meta.backdrop_src) meta.backdrop = `/img/backdrop/${id}`;
    db.prepare('INSERT INTO film_meta(id_tspdt,level,json,fetched_at) VALUES(?,?,?,datetime(\'now\'))')
      .run(id, 'full', JSON.stringify(meta));

    const certs = [];
    const insCert = db.prepare('INSERT OR IGNORE INTO film_cert(id_tspdt,country,cert) VALUES(?,?,?)');
    for (const c of record.certs || []) {
      const country = String(c?.country || '').trim();
      const cert = String(c?.cert || '').trim();
      if (cert) { insCert.run(id, country, cert); certs.push({ country, cert }); }
    }
    const age = filmMinAge(certs);
    if (age != null) db.prepare('INSERT INTO film_age(id_tspdt,min_age) VALUES(?,?)').run(id, age);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  forget();
  return { id, created: true };
}

/* -------------------------------------------------------------- status ---- */
// Each film has at most one site status per person. 'rewatch' means "seen, and
// want to see again", so it counts as seen everywhere. Letterboxd's "watched" is
// tracked separately in lb_seen; a film is seen if either says so.
export const STATUSES = ['watchlist', 'seen', 'rewatch', 'unfinished'];

export function filmStatus(user, id) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  return {
    status: db.prepare('SELECT status FROM user_status WHERE cf_user=? AND id_tspdt=?').get(user, id)?.status ?? null,
    lb_state: db.prepare('SELECT state FROM lb_seen WHERE cf_user=? AND id_tspdt=?').get(user, id)?.state ?? null
  };
}
function writeStatus(db, user, id, { status, lb_state }) {
  if (status) {
    db.prepare(
      `INSERT INTO user_status(cf_user, id_tspdt, status, updated_at) VALUES(?,?,?,datetime('now'))
       ON CONFLICT(cf_user, id_tspdt) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at`
    ).run(user, id, status);
  } else db.prepare('DELETE FROM user_status WHERE cf_user=? AND id_tspdt=?').run(user, id);
  // Only ever flips a row an import created; it never makes one.
  if (lb_state) db.prepare("UPDATE lb_seen SET state=?, updated_at=datetime('now') WHERE cf_user=? AND id_tspdt=? AND state<>?").run(lb_state, user, id, lb_state);
}

export function setStatus(user, id, kind, on) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  const now = filmStatus(user, id);
  const next = { ...now };
  if (kind === 'seen') {
    // Un-ticking a Letterboxd film keeps the import on record as 'unwatched';
    // ticking it again picks that record back up.
    if (on) next.status = now.lb_state ? null : 'seen';
    else if (['seen', 'rewatch'].includes(now.status)) next.status = null;
    if (now.lb_state) next.lb_state = on ? 'watched' : 'unwatched';
  } else if (on) next.status = kind;
  else if (now.status === kind) next.status = kind === 'rewatch' && now.lb_state !== 'watched' ? 'seen' : null;
  writeStatus(db, user, id, next);
  return { ...filmStatus(user, id), counts: counts(user) };
}
/** Put a film back exactly as it was (the Undo button). */
export function restoreStatus(user, id, previous) {
  const db = getDb();
  writeStatus(db, user, resolveFilmId(db, id) ?? id, previous);
  return { ...filmStatus(user, id), counts: counts(user) };
}

export function counts(user = 'local') {
  const db = getDb();
  const s = db.prepare(
    `SELECT COALESCE(SUM(status='watchlist'),0) watchlist,
            COALESCE(SUM(status='rewatch'),0)   rewatch,
            COALESCE(SUM(status='unfinished'),0) unfinished
     FROM user_status WHERE cf_user=?`
  ).get(user);
  const seen = db.prepare(
    `SELECT count(*) c FROM (
       SELECT id_tspdt FROM user_status WHERE cf_user=? AND status IN ('seen','rewatch')
       UNION
       SELECT id_tspdt FROM lb_seen WHERE cf_user=? AND state='watched'
     )`
  ).get(user, user).c;
  return { watchlist: s.watchlist, seen, rewatch: s.rewatch, unfinished: s.unfinished };
}

/* ------------------------------------------------- enrichment cache ------ */
export function getMetaCache(id) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  return db.prepare('SELECT json, level, fetched_at FROM film_meta WHERE id_tspdt = ?').get(id) || null;
}
export function setMetaCache(id, obj, level) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  db.prepare(
    `INSERT INTO film_meta(id_tspdt, level, json, fetched_at) VALUES(?,?,?,datetime('now'))
     ON CONFLICT(id_tspdt) DO UPDATE SET level=excluded.level, json=excluded.json, fetched_at=excluded.fetched_at`
  ).run(id, level, JSON.stringify(obj));
  if (Number.isSafeInteger(obj?.tmdb_id) && obj.tmdb_id > 0) {
    db.prepare('UPDATE films SET tmdb_id=? WHERE id_tspdt=? AND tmdb_id IS NULL').run(obj.tmdb_id, id);
    const film = filmById(id);
    if (film) film.tmdb_id ??= obj.tmdb_id;
  }
}

/* ------------------------------------------ where-to-watch cache -------- */
export function getWatchCache(id) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  return db.prepare('SELECT json, fetched_at FROM film_watch WHERE id_tspdt = ?').get(id) || null;
}
export function setWatchCache(id, obj) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  db.prepare(
    `INSERT INTO film_watch(id_tspdt, json, fetched_at) VALUES(?,?,datetime('now'))
     ON CONFLICT(id_tspdt) DO UPDATE SET json=excluded.json, fetched_at=excluded.fetched_at`
  ).run(id, JSON.stringify(obj));
}

/* -------------------------------------------------- playback position ---- */
export function setPlayback(user, id, position, duration) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  db.prepare(
    `INSERT INTO playback(cf_user, id_tspdt, position, duration, updated_at) VALUES(?,?,?,?,datetime('now'))
     ON CONFLICT(cf_user, id_tspdt) DO UPDATE SET position=excluded.position, duration=excluded.duration, updated_at=excluded.updated_at`
  ).run(user, id, position, duration ?? null);
}
export function clearPlayback(user, id) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  db.prepare('DELETE FROM playback WHERE cf_user=? AND id_tspdt=?').run(user, id);
}

/* ---------------------------------------------- Radarr download state ---- */
// Bring film_download in line with Radarr's view: [{ imdbId, tmdbId, state, progress, message }].
// Returns the ones that are in the catalogue, with their id_tspdt.
export function syncFilmDownloads(films) {
  const db = getDb();
  // TMDB numbers films and series separately, so its id only counts when there is
  // no IMDb id to go by, and never for something that was on TV.
  const byTmdb = db.prepare(
    `SELECT f.id_tspdt, f.imdb_id, f.title FROM films f
     LEFT JOIN manual_films mf ON mf.id_tspdt=f.id_tspdt AND mf.merged_into IS NULL
     WHERE f.tmdb_id=? AND f.removed_at IS NULL AND (f.latest_rank IS NOT NULL OR mf.id_tspdt IS NOT NULL)
     ORDER BY (f.latest_rank IS NULL), f.latest_rank LIMIT 1`
  );
  const byTmdbOnly = (f) => {
    const row = f.tmdbId && byTmdb.get(f.tmdbId);
    return row && !(f.imdbId && row.imdb_id) && !isTv(row.title) ? row : null;
  };
  const matched = [], wanted = new Map();
  for (const f of films) {
    const row = (f.imdbId && findByImdb(f.imdbId)) || byTmdbOnly(f);
    if (!row) continue;
    matched.push({ ...f, id_tspdt: row.id_tspdt });
    wanted.set(row.id_tspdt, [f.state, f.progress ?? null, f.message ?? null]);
  }
  // Nearly always nothing or one film has changed, so write only that.
  const gone = [];
  for (const r of db.prepare('SELECT id_tspdt, state, progress, message FROM film_download').all()) {
    const now = wanted.get(r.id_tspdt);
    if (!now) gone.push(r.id_tspdt);
    else if (now[0] === r.state && now[1] === r.progress && now[2] === r.message) wanted.delete(r.id_tspdt);
  }
  if (!gone.length && !wanted.size) return matched;
  db.exec('BEGIN');
  try {
    for (const id of gone) db.prepare('DELETE FROM film_download WHERE id_tspdt=?').run(id);
    for (const [id, values] of wanted) db.prepare('INSERT OR REPLACE INTO film_download(id_tspdt, state, progress, message) SELECT id_tspdt,?,?,? FROM films WHERE id_tspdt=?').run(...values, id);   // unless the sync has just removed it
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return matched;
}
export function downloadCounts() {
  const out = { downloaded: 0, downloading: 0, wanted: 0, error: 0 };
  for (const r of getDb().prepare('SELECT state, count(*) c FROM film_download GROUP BY state').all())
    if (r.state in out) out[r.state] = r.c;
  out.downloading += getDb().prepare("SELECT count(*) c FROM film_download WHERE state='downloaded' AND progress IS NOT NULL").get().c;   // replacements
  return out;
}

/* ------------------------------------------------- compressed copies ---- */
/** Does this person want compressed copies instead of the originals? With a film's `id`: of that film, if they chose for it. */
export function wantsCompressed(user, id = null) {
  const chosen = id != null && getDb().prepare('SELECT compressed FROM user_film_version WHERE cf_user=? AND id_tspdt=?').get(user, id);
  return !!(chosen || getDb().prepare('SELECT compressed FROM user_settings WHERE cf_user=?').get(user))?.compressed;
}
export function setWantsCompressed(user, on) {
  getDb().prepare('INSERT INTO user_settings(cf_user, compressed) VALUES(?,?) ON CONFLICT(cf_user) DO UPDATE SET compressed=excluded.compressed').run(user, on ? 1 : 0);
}

/** What this person wants of one film. The same as their default isn't kept, so the film goes on following it. */
export function setFilmVersion(user, id, compressed) {
  if (compressed === wantsCompressed(user)) getDb().prepare('DELETE FROM user_film_version WHERE cf_user=? AND id_tspdt=?').run(user, id);
  else getDb().prepare('INSERT OR REPLACE INTO user_film_version(cf_user, id_tspdt, compressed) VALUES(?,?,?)').run(user, id, compressed ? 1 : 0);
}

/** Someone here asked for this film, whoever added it to Radarr. */
export const setRequested = (id) => { getDb().prepare('INSERT OR IGNORE INTO film_requested(id_tspdt) VALUES(?)').run(id); };
export const requestedFilms = () => new Set(getDb().prepare('SELECT id_tspdt FROM film_requested').all().map((r) => r.id_tspdt));

/** Where downloads.js keeps what each film's last search found. */
export const releaseStore = () => ({
  get(id) {
    const row = getDb().prepare('SELECT at, json FROM film_releases WHERE id_tspdt=?').get(id);
    return row ? { at: row.at, releases: JSON.parse(row.json) } : null;
  },
  set: (id, { at, releases }) => { getDb().prepare('INSERT OR REPLACE INTO film_releases(id_tspdt, at, json) VALUES(?,?,?)').run(id, at, JSON.stringify(releases)); }
});

/** Where compressor.js keeps its records. */
export const compressedStore = () => ({
  get: (id) => getDb().prepare('SELECT * FROM film_compressed WHERE id_tspdt=?').get(id) || null,
  set(id, r) {
    getDb().prepare('INSERT OR REPLACE INTO film_compressed(id_tspdt, source, source_size, state, file, size, note, tries, at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, r.source, r.source_size, r.state, r.file, r.size, r.note, r.tries, Date.now());
  },
  /** A film that has just become another one brings its record along. */
  adopt: (id, file) => getDb().prepare(`UPDATE film_compressed SET id_tspdt=? WHERE source=? AND source_size=?
    AND id_tspdt IN (SELECT id_tspdt FROM manual_films WHERE merged_into=?)`).run(id, file.path, file.size, id),
  totals: () => getDb().prepare(`SELECT count(*) done, COALESCE(SUM(source_size),0) before, COALESCE(SUM(size),0) after FROM film_compressed WHERE state='done'`).get()
});

/* ------------------------------------------------- age-rating certs ------ */
// Replace all stored certifications for a film. certs = [{ country, cert }].
export function setFilmCerts(id, certs) {
  const db = getDb();
  id = resolveFilmId(db, id) ?? id;
  db.prepare('DELETE FROM film_cert WHERE id_tspdt = ?').run(id);
  const ins = db.prepare('INSERT OR IGNORE INTO film_cert(id_tspdt, country, cert) VALUES(?,?,?)');
  const clean = [];
  for (const c of certs || []) {
    const cert = String(c?.cert ?? '').trim();
    const country = String(c?.country ?? '').trim();
    if (cert) { ins.run(id, country, cert); clean.push({ country, cert }); }
  }
  const age = filmMinAge(clean);
  if (age == null) db.prepare('DELETE FROM film_age WHERE id_tspdt=?').run(id);
  else db.prepare('INSERT INTO film_age(id_tspdt, min_age) VALUES(?,?) ON CONFLICT(id_tspdt) DO UPDATE SET min_age=excluded.min_age').run(id, age);
  ageChanged(id, age);
}

/* --------------------------------------------------- letterboxd import --- */
// rows = [{ date, name, year }] parsed from a letterboxd watched.csv.
// Only ever ADDS: an existing lb_seen row (watched OR unwatched) is left as-is,
// so a manual un-tick is never resurrected by a re-import. A film that turns out to
// be watched comes off the watchlist, as it would if it were ticked by hand.
export function importLetterboxd(user, rows) {
  const db = getDb();
  const has = db.prepare('SELECT state FROM lb_seen WHERE cf_user=? AND id_tspdt=?');
  const ins = db.prepare(
    `INSERT INTO lb_seen(cf_user, id_tspdt, state, lb_date, imported_at, updated_at)
     VALUES(?,?,'watched',?,datetime('now'),datetime('now'))`
  );
  // Persist rows that matched nothing so the reconciliation page can always show
  // them; a row that matches on a later import is dropped from this list.
  const insU = db.prepare(
    `INSERT INTO lb_unmatched(cf_user, name, year, lb_date, imported_at)
     VALUES(?,?,?,?,datetime('now'))
     ON CONFLICT(cf_user, name, year) DO UPDATE SET lb_date=excluded.lb_date`
  );
  const delU = db.prepare('DELETE FROM lb_unmatched WHERE cf_user=? AND name=? AND year=?');
  const site = db.prepare('SELECT status FROM user_status WHERE cf_user=? AND id_tspdt=?');
  const done = db.prepare("DELETE FROM user_status WHERE cf_user=? AND id_tspdt=? AND status IN ('watchlist','unfinished')");
  let matched = 0, added = 0, already = 0; const unmatched = [];
  db.exec('BEGIN IMMEDIATE');                          // matching reads first, and SQLite won't wait to turn a read into a write
  try {
    for (const r of rows) {
      const yr = String(r.year || '');
      const id = matchTitle(r.name, r.year);
      if (!id) { insU.run(user, r.name, yr, r.date || null); unmatched.push({ name: r.name, year: r.year }); continue; }
      delU.run(user, r.name, yr);   // it matches now — no longer "not found"
      matched++;
      if (has.get(user, id)) { already++; continue; }
      if (['seen', 'rewatch'].includes(site.get(user, id)?.status)) already++; else added++;
      ins.run(user, id, r.date || null);
      done.run(user, id);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { total: rows.length, matched, added, already, unmatched, counts: counts(user) };
}

// The two lists shown on the /letterboxd reconciliation page.
export function reconciliation(user) {
  const db = getDb();
  const onlySite = db.prepare(
    `SELECT f.id_tspdt, f.latest_rank AS rank, f.title, f.year, f.director,
            CASE WHEN mf.id_tspdt IS NULL THEN 0 ELSE 1 END AS manually_added
     FROM user_status us JOIN films f USING(id_tspdt)
     LEFT JOIN manual_films mf ON mf.id_tspdt=f.id_tspdt AND mf.merged_into IS NULL
     LEFT JOIN lb_seen lb ON lb.id_tspdt = f.id_tspdt AND lb.cf_user = ?
     WHERE us.cf_user = ? AND us.status IN ('seen','rewatch') AND lb.id_tspdt IS NULL
     ORDER BY (mf.id_tspdt IS NOT NULL), f.latest_rank, mf.added_at`
  ).all(user, user);
  const lbRemoved = db.prepare(
    `SELECT f.id_tspdt, f.latest_rank AS rank, f.title, f.year, f.director, lb.lb_date,
            CASE WHEN mf.id_tspdt IS NULL THEN 0 ELSE 1 END AS manually_added
     FROM lb_seen lb JOIN films f USING(id_tspdt)
     LEFT JOIN manual_films mf ON mf.id_tspdt=f.id_tspdt AND mf.merged_into IS NULL
     WHERE lb.cf_user = ? AND lb.state = 'unwatched'
     ORDER BY (mf.id_tspdt IS NOT NULL), f.latest_rank, mf.added_at`
  ).all(user);
  const unmatched = db.prepare(
    `SELECT name, year, lb_date FROM lb_unmatched WHERE cf_user = ? ORDER BY name COLLATE NOCASE`
  ).all(user);
  const imported = db.prepare('SELECT count(*) c FROM lb_seen WHERE cf_user=?').get(user).c;
  return { imported, onlySite, lbRemoved, unmatched };
}

// Remove a single "not found" entry, or clear the whole list for a user.
export function dismissUnmatched(user, name, year) {
  getDb().prepare('DELETE FROM lb_unmatched WHERE cf_user=? AND name=? AND year=?').run(user, name, String(year ?? ''));
}
export function clearUnmatched(user) {
  getDb().prepare('DELETE FROM lb_unmatched WHERE cf_user=?').run(user);
}
