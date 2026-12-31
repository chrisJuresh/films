// Works through the films that were added here, one at a time, making each one's compressed
// copy (compress.js), newest downloads first. Radarr can be shared, and films it got from
// elsewhere are only done when someone asks. Everything it decides is recorded in
// film_compressed, so it carries on where it was after a restart.
//
//   done    there is a copy
//   kept    the original is the one to use: it is already small, or can't be converted
//   failed  tried a few times, given up; asking for it by hand tries again
//
// A record is about one file, by path and size. When a film's file is replaced, the
// record no longer matches and the film is done again.
import { accessSync, constants, mkdirSync, readdirSync, renameSync, rmSync, statSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { compress as realCompress, selfTest, Stopped } from './compress.js';

const GB = 1e9;
const TRIES = 3, RETRY_AFTER = 6 * 3600_000;
const LOOK_AGAIN = 30 * 60_000;                      // after stopping because of the server
class Held extends Error {}                          // the server's problem, not the film's: nothing is recorded

/** How long until a daily pause such as "02:50-04:30" is over, or 0 outside it. */
export function restUntil(hours, now = new Date()) {
  const m = /(\d+):(\d+)-(\d+):(\d+)/.exec(hours || '');
  if (!m) return 0;
  const from = m[1] * 60 + Number(m[2]), to = m[3] * 60 + Number(m[4]);
  const minutes = now.getHours() * 60 + now.getMinutes();
  const left = (to - minutes + 1440) % 1440, whole = (to - from + 1440) % 1440;      // it may go past midnight
  return left && left <= whole ? left * 60_000 : 0;
}

/** store: see compressedStore() in db.js. resolve: Radarr's path -> ours, or null.
 *  rest: how many ms it is until films may be started again, or 0 (see restUntil). */
export function createCompressor({ store, resolve, dir, reserve = 50 * GB, compress = realCompress, test = selfTest, log = console, rest = () => 0, freeSpace = (d) => { const f = statfsSync(d); return f.bavail * f.bsize; }, onDone = () => {} }) {
  let films = [];                                    // [{ id_tspdt, ours, language, file: { path, size, added } }]
  const asked = new Map();                           // id -> { force }: films to do before the rest
  const needs = new Map();                           // id -> bytes, for films there wasn't room for
  let now = null;                                    // { id, path, stage, percent, abort }
  let paused = null, pausedUntil = 0, tidied = false;

  const recordOf = (id, file) => {
    const r = store.get(id);
    return r && file && r.source === file.path && r.source_size === file.size ? r : null;
  };
  /** Is there anything left to do for a film? */
  function due(film) {
    const r = recordOf(film.id_tspdt, film.file);
    if (!r) return true;
    if (r.state === 'done') return !fileOf(r);
    return r.state === 'failed' && r.tries < TRIES && Date.now() - r.at > RETRY_AFTER;
  }
  const fileOf = (r) => {
    if (r?.state !== 'done') return null;
    const path = join(dir, r.file);
    try { return statSync(path).size === r.size ? path : null; } catch { return null; }
  };
  const wanted = (film) => film.ours !== false && due(film);
  const newestFirst = (a, b) => String(b.file.added || '').localeCompare(String(a.file.added || ''));
  function queue() {
    const first = [...asked.keys()].map((id) => films.find((f) => f.id_tspdt === id)).filter(Boolean);
    return [...first, ...films.filter((f) => !asked.has(f.id_tspdt) && wanted(f)).sort(newestFirst)].filter((f) => f.id_tspdt !== now?.id);
  }

  const FULL = 'The server’s disk is nearly full.';
  /** Can we write here, and is there space to spare? The database may share the disk, so never fill it. */
  function checkRoom(bytes = 0) {
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
    } catch { throw new Held('The server can’t write to the folder for compressed copies.'); }
    if (freeSpace(dir) - bytes < reserve) throw new Held(FULL);
  }
  const fits = (film) => !needs.has(film.id_tspdt) || freeSpace(dir) - needs.get(film.id_tspdt) >= reserve;
  function tidy() {                                  // what a restart left half-made
    if (tidied) return;
    tidied = true;
    for (const name of readdirSync(dir)) if (/^-?\d+\.mkv\.part$/.test(name)) rmSync(join(dir, name), { force: true });
  }

  async function doOne(film) {
    const { path: source, size: sourceSize } = film.file;
    const force = !!asked.get(film.id_tspdt)?.force;
    const src = resolve(source);
    const abort = new AbortController();
    // A film added by hand can get its official id while this runs, so ask `job` for it.
    const job = now = { id: film.id_tspdt, path: source, stage: 'testing', percent: null, abort };
    const name = `${film.id_tspdt}.mkv`, part = join(dir, `${name}.part`);
    const save = (row) => store.set(job.id, { source, source_size: sourceSize, file: null, size: null, note: null, tries: 0, ...row });
    let size = 0, held = null;
    const room = (bytes) => { size = bytes; checkRoom(bytes); };
    const guard = setInterval(() => { try { checkRoom(-reserve / 2); } catch (e) { abort.abort(e); } }, 30_000);
    guard.unref?.();
    try {
      const made = await compress(src, part, { force, language: film.language, signal: abort.signal, room, onProgress: (p) => Object.assign(job, p) });
      if (made.keep) save({ state: 'kept', note: made.keep });
      else {
        renameSync(part, join(dir, name));
        save({ state: 'done', file: name, size: made.size });
        try { onDone(job.id); } catch (e) { log.error('Couldn’t remove an old copy:', e.message); }
      }
      needs.delete(job.id);
    } catch (e) {
      rmSync(part, { force: true });
      held = e instanceof Held ? e : abort.signal.reason instanceof Held ? abort.signal.reason : null;
      if (held) {
        // Don't go through the long search again until it would fit. An abort means the guess was too low.
        if (size) needs.set(job.id, e === held ? size : size * 1.5);
        throw held;
      }
      if (e instanceof Stopped) return;
      log.error(`Compressing film ${job.id} failed:`, e.message);
      if (/no space left/i.test(e.message)) throw new Held('The server has run out of room for temporary files.');
      try { await test(); } catch (cause) { throw new Held(`Compressing isn’t working on this server: ${cause.message}`); }
      save({ state: 'failed', note: e.message, tries: (recordOf(job.id, film.file)?.tries || 0) + 1 });
    } finally { clearInterval(guard); if (!held) asked.delete(job.id); now = null; }      // what someone asked for still goes first later
  }

  let working = null;
  async function workThrough() {
    while (Date.now() >= pausedUntil) {
      try {
        const waiting = queue().filter((f) => resolve(f.file.path));
        if (!waiting.length) { paused = null; return; }
        const pause = rest();
        if (pause) {
          paused = 'The server is busy with its nightly jobs.';
          setTimeout(work, pause + 1000).unref?.();
          return;
        }
        checkRoom();
        tidy();
        const next = waiting.find(fits);
        if (!next) throw new Held(FULL);
        paused = null;
        await doOne(next);
      } catch (e) {
        if (e instanceof Held && e.message === FULL && queue().some(fits) && freeSpace(dir) >= reserve) continue;   // a smaller film may still fit
        if (!(e instanceof Held)) log.error('The compressor stopped:', e);
        paused = e instanceof Held ? e.message : 'Something went wrong. It will try again soon.';
        pausedUntil = Date.now() + LOOK_AGAIN;
      }
    }
  }
  const work = () => (working ??= workThrough().catch((e) => log.error('The compressor stopped:', e)).finally(() => { working = null; }));

  return {
    /** The films in the library, each time it is read. Starts on anything new. */
    setLibrary(list) {
      films = list.filter((f) => f.file?.path && f.file.size);
      for (const f of films) if (!store.get(f.id_tspdt)) store.adopt(f.id_tspdt, f.file);
      const same = now && films.find((f) => f.file.path === now.path);
      if (same) now.id = same.id_tspdt;
      // Its file was replaced while we were at it.
      const current = now && films.find((f) => f.id_tspdt === now.id);
      if (current && current.file.path !== now.path) now.abort.abort();
      return work();
    },
    /** Do this film next. `force`: someone asked for it by hand, so even if it was added elsewhere or won't get smaller. */
    ask(id, { force = false } = {}) {
      if (now?.id === id) return;
      const film = films.find((f) => f.id_tspdt === id);
      if (!film || (!force && !wanted(film))) return;
      asked.set(id, { force: force || !!asked.get(id)?.force });
      if (force) pausedUntil = 0;
      return work();
    },
    /** The copy of a film's current file, or null. Without `file` (Radarr can't be reached): whatever there is. */
    copyOf: (id, file) => fileOf(file ? recordOf(id, file) : store.get(id)),
    /** { state: 'done' | 'kept' | 'failed' | 'working' | 'queued' | 'elsewhere' (not added here) | 'none', size, note, stage, percent } */
    status(id, file) {
      if (now?.id === id) return { state: 'working', stage: now.stage, percent: now.percent };
      const r = recordOf(id, file);
      if (asked.has(id)) return { state: 'queued', next: true, note: paused };
      if (r && !(r.state === 'done' && !fileOf(r))) return { state: r.state, size: r.size, note: r.note };
      const film = films.find((f) => f.id_tspdt === id);
      return !film ? { state: 'none' } : film.ours === false ? { state: 'elsewhere' } : { state: 'queued', note: paused };
    },
    /** What a list of films shows, by id: { state: 'done' | 'working' | 'queued', percent }. Others are left out. */
    states(ids) {
      const known = new Map(films.map((f) => [f.id_tspdt, f])), out = {};
      for (const id of ids) {
        const film = known.get(id);                  // not there: being replaced, or the library hasn't been read yet
        const { state, percent } = film ? this.status(id, film.file) : { state: this.copyOf(id) ? 'done' : 'none' };
        if (state === 'working') out[id] = { state, percent };
        else if (state === 'done' || state === 'queued') out[id] = { state };
      }
      return out;
    },
    overview() {
      const failed = films.filter((f) => recordOf(f.id_tspdt, f.file)?.state === 'failed');
      return { now: now && { id: now.id, stage: now.stage, percent: now.percent }, left: queue().length, paused,
        failed: failed.map((f) => ({ id: f.id_tspdt, note: store.get(f.id_tspdt).note })), ...store.totals() };
    }
  };
}
