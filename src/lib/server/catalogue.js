// The catalogue, held in memory: browsing, filtering, searching, and the numbers
// beside the filters.
//
// The films themselves only change when the yearly sync runs or someone adds one,
// so they are read once and kept in order. What does change -- who has seen what,
// downloads, playback -- stays in the database, and is looked up for just the
// films being shown.
import { displayDirector, displayTitle, fold, splitList } from '../util.js';
import { getDb } from './sqlite.js';
import { createNearMatcher } from './nearMatch.js';

const IN_CATALOGUE = `FROM films f
  LEFT JOIN manual_films mf ON mf.id_tspdt = f.id_tspdt AND mf.merged_into IS NULL
  WHERE f.removed_at IS NULL AND (f.latest_rank IS NOT NULL OR mf.id_tspdt IS NOT NULL)`;
const SORTS = { rank: 'f.latest_rank', year: 'CAST(f.year AS INT)', title: 'f.title COLLATE NOCASE' };
const SETTLE_MS = 10_000;                            // a sync or backfill saves many times in a row; reread at most this often

let _all = null, _readAt = 0, _version = null;

/** Everything about the catalogue, reread if another process has changed the database. */
function catalogue() {
  const db = getDb();
  const version = db.prepare('PRAGMA data_version').get().data_version;
  if (_all && (version === _version || Date.now() - _readAt < SETTLE_MS)) return _all;
  _all = read(db);
  _version = version;
  _readAt = Date.now();
  return _all;
}
/** Read it all again next time. */
export const forget = () => { _all = null; };
/** A film's age rating has just been saved. */
export function ageChanged(id, age) {
  const entry = _all?.byId.get(id);
  if (!entry) return;
  entry.age = age;
  if (_all.facets) _all.facets.ages = countAges(_all.entries);
}
/** Do the reading and indexing now, rather than while the first visitor waits. */
export function warmUp() { getFacets(); catalogue().nearest(''); }

function read(db) {
  const repeated = new Map();                        // "USA", "Drama" and "1959" are each held once, not thousands of times
  const once = (text) => (text == null ? text : repeated.get(text) ?? repeated.set(text, text).get(text));
  const directors = new Map();
  const foldDirector = (name) => directors.get(name) ?? directors.set(name, fold(displayDirector(name))).get(name);
  const entries = db.prepare(
    `SELECT f.id_tspdt, f.latest_rank AS rank, f.title, f.year, f.director, f.country,
            f.genre, f.length_min, f.colour, f.imdb_id, f.imdb_url, f.tmdb_id, f.is_new,
            CASE WHEN mf.id_tspdt IS NULL THEN 0 ELSE 1 END AS manually_added
     ${IN_CATALOGUE} ORDER BY manually_added, f.latest_rank, mf.added_at, f.id_tspdt`
  ).all().map((row) => {
    // The copy matters: SQLite rows have no prototype, and Svelte only tracks changes to ordinary objects.
    const film = { ...row, year: once(row.year), director: once(row.director), country: once(row.country), genre: once(row.genre), colour: once(row.colour) };
    const title = fold(displayTitle(film.title)), director = foldDirector(film.director);
    return {
      film, title, director, all: ` ${title} ${director} ${film.year || ''}`, age: null,
      year: /^\d{4}$/.test(film.year || '') ? +film.year : null, genre: once(`-${film.genre ?? ''}-`), country: once(`-${film.country ?? ''}-`)
    };
  });
  const byId = new Map(entries.map((e) => [e.film.id_tspdt, e]));
  for (const { id_tspdt, min_age } of db.prepare('SELECT id_tspdt, min_age FROM film_age').all()) {
    const e = byId.get(id_tspdt);
    if (e) e.age = min_age;
  }
  const lazy = (make) => { let made; return () => (made ??= make()); };
  const orders = { 'rank ASC': entries };
  return {
    entries, byId, facets: null,
    byImdb: lazy(() => new Map(entries.filter((e) => e.film.imdb_id).reverse().map((e) => [e.film.imdb_id, e.film]))),   // reversed, so the highest ranked wins
    byTitle: lazy(() => Map.groupBy(entries.filter((e) => e.title), (e) => squash(e.title))),
    nearest: createNearMatcher(entries),
    /** All of it in one order. SQLite does the sorting, once, so titles compare the way it compares them. */
    inOrder: (sort, order) => orders[`${sort} ${order}`] ??= db.prepare(
      `SELECT f.id_tspdt id ${IN_CATALOGUE}
       ORDER BY (mf.id_tspdt IS NOT NULL), ${SORTS[sort]} ${order}, f.latest_rank, mf.added_at, f.id_tspdt`
    ).all().map((r) => byId.get(r.id)).filter(Boolean)
  };
}

/* ------------------------------------------------------------- filters ---- */
export function getFacets() {
  const all = catalogue();
  return (all.facets ??= countFacets(all.entries));
}
function countFacets(entries) {
  const countries = new Map(), genres = new Map(), colours = new Map(), decades = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  let added = 0;
  for (const { film, year } of entries) {
    for (const s of splitList(film.country)) bump(countries, s);
    for (const s of splitList(film.genre)) bump(genres, s);
    const colour = String(film.colour || '').trim();
    if (colour && colour !== '---') bump(colours, colour);
    if (year != null) bump(decades, Math.floor(year / 10) * 10);
    added += film.manually_added;
  }
  const top = (m, n) => [...m].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(b[0])).slice(0, n).map(([value, count]) => ({ value, count }));
  return {
    total: entries.length,
    latestEdition: getDb().prepare('SELECT label FROM editions ORDER BY poll_date DESC, edition_id DESC LIMIT 1').get()?.label ?? null,
    countries: top(countries, 80),
    genres: top(genres, 60).filter((g) => g.count >= Math.min(9, entries.length / 100)),   // the rest are one-offs and misspellings
    colours: top(colours, 6),
    decades: [...decades].sort((a, b) => a[0] - b[0]).map(([value, count]) => ({ value, count })),
    ages: countAges(entries),
    added
  };
}

/** How many films there are of each age rating, for the slider. */
function countAges(entries) {
  const ages = new Map();
  for (const { age } of entries) if (age != null) ages.set(age, (ages.get(age) || 0) + 1);
  return [...ages].sort((a, b) => a[0] - b[0]).map(([age, count]) => ({ age, count }));
}

/* -------------------------------------------------------------- search ---- */
// What people type rarely matches how TSPDT stores it ("Rules of the Game, The",
// "Welles, Orson", accents), so search a folded copy in natural word order.
/** { hits, closest }: the films found and how well they fit, or with `closest`, the nearest thing to it. */
function search(all, q) {
  const phrase = fold(q);
  const hits = exactMatches(all.entries, phrase);
  if (hits.size || !phrase) return { hits, closest: false };
  return { hits: new Map(all.nearest(phrase).map((e) => [e, 1])), closest: true };
}
/** Map of entry -> tier: every typed word must appear; tier 0 is an exact title, 1 a
 *  title that starts that way or a director of that name, 3 the loosest. */
function exactMatches(entries, phrase) {
  const words = phrase.split(' ').filter(Boolean);
  const hits = new Map();
  if (!words.length) return hits;
  for (const f of entries) {
    if (!words.every((w) => f.all.includes(w))) continue;
    const bare = f.title.replace(/^(the|a|an|le|la|les|il|el|der|die|das) /, '');
    hits.set(f, f.title === phrase || bare === phrase ? 0
      : f.title.startsWith(phrase) || bare.startsWith(phrase) || ` ${f.director} `.includes(` ${phrase} `) ? 1
      : words.every((w) => f.all.includes(` ${w}`)) ? 2 : 3);
  }
  return hits;
}

/* ------------------------------------------------------------ browsing ---- */
const MAX_VALUES = 40;                                              // cap multi-select values
const multi = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, MAX_VALUES);
const LIBRARY = ['downloaded', 'downloading', 'wanted', 'error'];
// "seen" spans this site and Letterboxd; the rest are this site's alone.
const LISTS = {
  watchlist: "SELECT id_tspdt id FROM user_status WHERE cf_user=:user AND status='watchlist'",
  seen: `SELECT id_tspdt id FROM user_status WHERE cf_user=:user AND status IN ('seen','rewatch')
         UNION SELECT id_tspdt FROM lb_seen WHERE cf_user=:user AND state='watched'`,
  rewatch: "SELECT id_tspdt id FROM user_status WHERE cf_user=:user AND status='rewatch'",
  unfinished: "SELECT id_tspdt id FROM user_status WHERE cf_user=:user AND status='unfinished'"
};

/** One page of films: { total, closest, items }. `p` is the address bar's filters, plus `user` and `demo`. */
export function queryFilms(p = {}) {
  const db = getDb(), all = catalogue();
  const user = p.user ?? 'local';                                  // per-user watchlist/seen (Cloudflare identity)
  // The demo has no library behind it, so film_download is not just hidden —
  // it is never read, and never reaches the page payload.
  const demo = !!p.demo;
  const q = String(p.q || '').trim().slice(0, 100);
  const tests = [];                                                // OR within a filter, AND across them
  const among = (sql, ...args) => {
    const ids = new Set(db.prepare(sql).all(...args).map((r) => r.id));
    tests.push((e) => ids.has(e.film.id_tspdt));
  };

  if (Object.hasOwn(LISTS, p.status ?? '')) among(LISTS[p.status], { user });
  if (!demo && p.library === 'replacing') among("SELECT id_tspdt id FROM film_download WHERE state='downloaded' AND progress IS NOT NULL");
  else if (!demo && LIBRARY.includes(p.library)) among('SELECT id_tspdt id FROM film_download WHERE state=?', p.library);

  const decades = multi(p.decade).filter((d) => /^\d{4}$/.test(d)).map(Number);
  if (decades.length) tests.push((e) => e.year != null && decades.some((d) => e.year >= d && e.year <= d + 9));
  // Genre and country hold "Crime-Drama" style lists: match whole entries, so
  // "Niger" doesn't also find "Nigeria".
  const genres = multi(p.genre).map((g) => `-${g}-`), countries = multi(p.country).map((c) => `-${c}-`);
  if (genres.length) tests.push((e) => genres.some((g) => e.genre.includes(g)));
  if (countries.length) tests.push((e) => countries.some((c) => e.country.includes(c)));
  const colours = multi(p.colour);
  if (colours.length) tests.push((e) => colours.includes(e.film.colour));
  if (p.new === '1' || p.new === true) tests.push((e) => e.film.is_new === 1);
  if (p.added === '1') tests.push((e) => e.film.manually_added === 1);
  // Age slider: a film's age is its most restrictive rating, so nothing unsuitable
  // slips into a younger bracket. At 18 the slider is off, and unrated films show too.
  const maxage = p.maxage === '' || p.maxage == null ? NaN : Math.trunc(+p.maxage);
  if (maxage < 18) tests.push((e) => e.age != null && e.age <= maxage);

  const found = q ? search(all, q) : null;
  if (found) tests.unshift((e) => found.hits.has(e));
  const sort = Object.hasOwn(SORTS, p.sort ?? '') ? p.sort : 'rank';
  const ordered = all.inOrder(sort, p.order === 'desc' ? 'DESC' : 'ASC');
  const matches = tests.length ? ordered.filter((e) => tests.every((t) => t(e))) : ordered;
  // A search with no explicit sort puts the closest titles first.
  if (found && !p.sort) matches.sort((a, b) => found.hits.get(a) - found.hits.get(b));

  const limit = Math.trunc(Math.max(1, Math.min(120, +p.limit || 60)));
  const offset = Math.max(0, Math.trunc(+p.offset || 0));
  const personal = db.prepare(
    `SELECT us.status, lb.state AS lb_state,
            ${demo ? '' : 'fd.state AS download, fd.progress AS download_progress, fd.message AS download_message,'}
            pb.position AS pb_position, pb.duration AS pb_duration,
            (SELECT CASE WHEN json_valid(json) THEN json_extract(json, '$.poster') END FROM film_meta WHERE id_tspdt=:id) AS poster
     FROM (SELECT 1) LEFT JOIN user_status us ON us.id_tspdt=:id AND us.cf_user=:user
     LEFT JOIN lb_seen lb ON lb.id_tspdt=:id AND lb.cf_user=:user
     ${demo ? '' : 'LEFT JOIN film_download fd ON fd.id_tspdt=:id'}
     LEFT JOIN playback pb ON pb.id_tspdt=:id AND pb.cf_user=:user`
  );
  return {
    total: matches.length, closest: !!found?.closest && matches.length > 0,
    items: matches.slice(offset, offset + limit).map(({ film }) => ({ ...film, ...personal.get({ id: film.id_tspdt, user }) }))
  };
}

/* ------------------------------------------------------------- look-ups ---- */
export const filmById = (id) => catalogue().byId.get(id)?.film;
/** The catalogue's film with this IMDb id, or undefined. */
export const findByImdb = (imdbId) => catalogue().byImdb().get(imdbId);

const squash = (folded) => folded.replaceAll(' ', '');
/** The id of the film Letterboxd calls `name`, or null. */
export function matchTitle(name, year) {
  const same = catalogue().byTitle().get(squash(fold(displayTitle(name))));
  if (!same) return null;
  const y = parseInt(year, 10), off = (e) => Math.abs(parseInt(e.film.year, 10) - y);
  const hit = Number.isNaN(y) ? same[0]
    : same.find((e) => off(e) === 0) || same.find((e) => off(e) <= 1) || (same.length === 1 ? same[0] : null);
  return hit?.film.id_tspdt ?? null;
}
