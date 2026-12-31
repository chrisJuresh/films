// The connection to tspdt.db, built by sync/tspdt_sync.py, through Node's own
// node:sqlite module -- no native dependency to compile.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { filmMinAge } from './certAge.mjs';

// Find tspdt.db whether launched from the repo root or elsewhere (dev/build/preview differ).
const here = dirname(fileURLToPath(import.meta.url));

// The connection is opened LAZILY on first query, not at module load. That lets
// this module be imported without a database present -- notably during
// `vite build`, whose analyse step imports every server module to read its
// exports. (Opening at import time would make the build require a prebuilt DB.)
let _db = null;
export function getDb() {
  if (_db) return _db;
  const CANDIDATES = [
    process.env.TSPDT_DB,
    resolve(process.cwd(), 'tspdt.db'),
    resolve(process.cwd(), 'sync', 'tspdt.db'),
    resolve(here, '../../../tspdt.db'),      // src/lib/server -> repo root
    resolve(here, '../../../sync/tspdt.db')  // repo root/sync
  ].filter(Boolean);
  const DB_PATH = CANDIDATES.find((p) => existsSync(p));
  if (!DB_PATH) {
    throw new Error(
      'tspdt.db not found. Run  python tspdt_sync.py  in the project root first. Looked in:\n  ' +
      CANDIDATES.join('\n  ')
    );
  }
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 4000;');
  // Personal state + metadata caches -- added alongside the synced data; the
  // Python sync never touches these tables.
  //   * user_status is PER USER: the film's status ON THIS SITE (watchlist XOR
  //     seen), keyed on (cf_user, id_tspdt) per Cloudflare Access identity.
  //   * lb_seen is the SEPARATE Letterboxd "watched" tracker, PER USER. state is
  //     'watched' (imported) or 'unwatched' (was imported, then un-ticked here --
  //     we keep the row as a record). A film counts as seen if it's site-seen OR
  //     lb_seen='watched'. Import only ever ADDS; it never flips a row back.
  //   * film_cert is a film property (age ratings, all countries), shared across
  //     users -- queryable so the catalogue can be filtered by rating.
  //   * film_meta is a film property (poster art, ratings), shared across users.
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_status (
      cf_user    TEXT NOT NULL,
      id_tspdt   INTEGER NOT NULL REFERENCES films(id_tspdt) ON DELETE CASCADE,
      status     TEXT NOT NULL CHECK(status IN ('watchlist','seen','rewatch','unfinished')),
      updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (cf_user, id_tspdt)
    );
    CREATE TABLE IF NOT EXISTS lb_seen (
      cf_user     TEXT NOT NULL,
      id_tspdt    INTEGER NOT NULL REFERENCES films(id_tspdt) ON DELETE CASCADE,
      state       TEXT NOT NULL CHECK(state IN ('watched','unwatched')),
      lb_date     TEXT,
      imported_at TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (cf_user, id_tspdt)
    );
    CREATE TABLE IF NOT EXISTS film_cert (
      id_tspdt   INTEGER NOT NULL REFERENCES films(id_tspdt) ON DELETE CASCADE,
      country    TEXT NOT NULL,
      cert       TEXT NOT NULL,
      PRIMARY KEY (id_tspdt, country, cert)
    );
    CREATE INDEX IF NOT EXISTS film_cert_cert ON film_cert(cert);
    CREATE TABLE IF NOT EXISTS film_age (
      id_tspdt INTEGER PRIMARY KEY REFERENCES films(id_tspdt) ON DELETE CASCADE,
      min_age  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS film_age_age ON film_age(min_age);
    CREATE TABLE IF NOT EXISTS film_meta (
      id_tspdt      INTEGER PRIMARY KEY REFERENCES films(id_tspdt) ON DELETE CASCADE,
      level         TEXT,
      json          TEXT NOT NULL,
      fetched_at    TEXT DEFAULT (datetime('now'))
    );
    -- Legal streaming availability (TMDB's JustWatch feed), per film, all
    -- cached regions in one blob. Separate from film_meta because it changes on
    -- its own schedule -- a licence lapses long before a cast list does -- so it
    -- carries its own, shorter TTL instead of waiting on the enrichment cache.
    CREATE TABLE IF NOT EXISTS film_watch (
      id_tspdt   INTEGER PRIMARY KEY REFERENCES films(id_tspdt) ON DELETE CASCADE,
      json       TEXT NOT NULL,
      fetched_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS playback (
      cf_user    TEXT NOT NULL,
      id_tspdt   INTEGER NOT NULL REFERENCES films(id_tspdt) ON DELETE CASCADE,
      position   REAL NOT NULL,
      duration   REAL,
      updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (cf_user, id_tspdt)
    );
    CREATE TABLE IF NOT EXISTS film_download (
      id_tspdt INTEGER PRIMARY KEY REFERENCES films(id_tspdt) ON DELETE CASCADE,
      state    TEXT NOT NULL,            -- downloaded | downloading | wanted | error
      progress INTEGER,                  -- 0-100 while downloading (or replacing a downloaded film), else null
      message  TEXT                      -- what went wrong, or what it is waiting for
    );
    -- What the compressor made of each film's file (see compressor.js). Not tied to
    -- films: when a manual film is merged into an official one, adopt() finds it by file.
    CREATE TABLE IF NOT EXISTS film_compressed (
      id_tspdt    INTEGER PRIMARY KEY,
      source      TEXT NOT NULL,         -- the original, as Radarr names it
      source_size INTEGER NOT NULL,
      state       TEXT NOT NULL CHECK(state IN ('done','kept','failed')),
      file        TEXT,                  -- the copy's name in the folder for them
      size        INTEGER,
      note        TEXT,                  -- why it was kept, or what went wrong
      tries       INTEGER NOT NULL DEFAULT 0,
      at          INTEGER NOT NULL       -- ms
    );
    -- Films someone here asked for that Radarr already had from elsewhere. (It shows by
    -- itself which ones this app added: see "ours" in radarrClient.js.)
    CREATE TABLE IF NOT EXISTS film_requested (
      id_tspdt INTEGER PRIMARY KEY
    );
    -- What the last search for each film found (see downloads.js). The links in it can
    -- carry the Prowlarr API key, so it never leaves the server as it is.
    CREATE TABLE IF NOT EXISTS film_releases (
      id_tspdt INTEGER PRIMARY KEY REFERENCES films(id_tspdt) ON DELETE CASCADE,
      at       INTEGER NOT NULL,         -- ms
      json     TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_settings (
      cf_user    TEXT PRIMARY KEY,
      compressed INTEGER NOT NULL DEFAULT 0   -- watch and save compressed copies, not originals
    );
    -- Films someone wants in another version than their default above.
    CREATE TABLE IF NOT EXISTS user_film_version (
      cf_user    TEXT NOT NULL,
      id_tspdt   INTEGER NOT NULL REFERENCES films(id_tspdt) ON DELETE CASCADE,
      compressed INTEGER NOT NULL,
      PRIMARY KEY (cf_user, id_tspdt)
    );
    CREATE INDEX IF NOT EXISTS film_download_state ON film_download(state);
    CREATE TABLE IF NOT EXISTS lb_unmatched (
      cf_user     TEXT NOT NULL,
      name        TEXT NOT NULL,
      year        TEXT NOT NULL DEFAULT '',   -- '' when the CSV had no year
      lb_date     TEXT,
      imported_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (cf_user, name, year)
    );
    CREATE TABLE IF NOT EXISTS manual_films (
      tmdb_id     INTEGER PRIMARY KEY,
      id_tspdt    INTEGER NOT NULL UNIQUE,
      imdb_id     TEXT,
      title       TEXT NOT NULL,
      year        TEXT,
      added_by    TEXT,
      added_at    TEXT NOT NULL DEFAULT (datetime('now')),
      merged_into INTEGER,
      merged_at   TEXT
    );
    CREATE INDEX IF NOT EXISTS manual_films_active ON manual_films(id_tspdt) WHERE merged_into IS NULL;
    CREATE INDEX IF NOT EXISTS manual_films_imdb ON manual_films(imdb_id) WHERE imdb_id IS NOT NULL;
  `);
  // Manual additions store their TMDB identity on the film row as well as in
  // manual_films. The latter is the durable audit trail; the former keeps
  // duplicate checks and integrations cheap. Existing databases gain it here.
  const filmCols = new Set(db.prepare('PRAGMA table_info(films)').all().map((c) => c.name));
  if (!filmCols.has('tmdb_id')) db.exec('ALTER TABLE films ADD COLUMN tmdb_id INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS idx_films_tmdb ON films(tmdb_id) WHERE tmdb_id IS NOT NULL');
  // Backfill TMDB ids already learned by the enrichment cache. JSON1 ships
  // with the Node SQLite build, but keep startup tolerant of an unusual build.
  try {
    db.exec(`UPDATE films SET tmdb_id=CAST(json_extract(
      (SELECT json FROM film_meta WHERE film_meta.id_tspdt=films.id_tspdt), '$.tmdb_id'
    ) AS INTEGER)
    WHERE tmdb_id IS NULL AND EXISTS (
      SELECT 1 FROM film_meta WHERE film_meta.id_tspdt=films.id_tspdt
        AND json_valid(film_meta.json) AND json_extract(film_meta.json, '$.tmdb_id') IS NOT NULL
    )`);
  } catch { /* JSON1 unavailable: duplicate checks still fall back to IMDb. */ }
  // Migration for DBs created before film_download had these columns.
  for (const column of ['progress INTEGER', 'message TEXT']) {
    try { db.exec(`ALTER TABLE film_download ADD COLUMN ${column}`); } catch { /* already present */ }
  }
  // Migration: older DBs created user_status with CHECK IN ('watchlist','seen').
  // Rebuild it (preserving every row) so 'rewatch' / 'unfinished' are allowed.
  const usSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='user_status'").get()?.sql || '';
  if (!usSql.includes('rewatch')) {
    // Atomic: if interrupted (e.g. a lock timeout), the whole rebuild rolls back
    // and re-runs next open — the existing watchlist/seen rows are never stranded.
    db.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE user_status RENAME TO _user_status_old;
      CREATE TABLE user_status (
        cf_user    TEXT NOT NULL,
        id_tspdt   INTEGER NOT NULL REFERENCES films(id_tspdt) ON DELETE CASCADE,
        status     TEXT NOT NULL CHECK(status IN ('watchlist','seen','rewatch','unfinished')),
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (cf_user, id_tspdt)
      );
      INSERT INTO user_status SELECT * FROM _user_status_old;
      DROP TABLE _user_status_old;
      COMMIT;
    `);
  }
  // One-time: derive film_age from the already-downloaded film_cert data (no
  // network). Runs once — when certs exist but no ages have been computed yet.
  const cov = db.prepare('SELECT (SELECT count(*) FROM film_cert) certs, (SELECT count(*) FROM film_age) ages').get();
  if (cov.certs > 0 && cov.ages === 0) recomputeFilmAges(db);
  // Every query is a fixed piece of text, so each only needs compiling once.
  const prepare = db.prepare.bind(db), compiled = new Map();
  db.prepare = (sql) => compiled.get(sql) ?? compiled.set(sql, prepare(sql)).get(sql);
  _db = db;
  return _db;
}

// Rebuild film_age from film_cert using the shared cert→age mapping. Pure
// compute (no network), safe to re-run; used for the one-time bulk derivation.
function recomputeFilmAges(db) {
  const rows = db.prepare('SELECT id_tspdt, country, cert FROM film_cert ORDER BY id_tspdt').all();
  const ins = db.prepare('INSERT INTO film_age(id_tspdt, min_age) VALUES(?,?) ON CONFLICT(id_tspdt) DO UPDATE SET min_age=excluded.min_age');
  db.exec('BEGIN');
  try {
    let cur = null, certs = [];
    const flush = () => { if (cur != null) { const a = filmMinAge(certs); if (a != null) ins.run(cur, a); } };
    for (const r of rows) {
      if (r.id_tspdt !== cur) { flush(); cur = r.id_tspdt; certs = []; }
      certs.push({ country: r.country, cert: r.cert });
    }
    flush();
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
