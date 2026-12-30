// Works through the library, one film at a time, making each one's compressed copy
// (compress.js), newest downloads first. Everything it decides is recorded in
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
import { compress as realCompress, Stopped } from './compress.js';

const GB = 1e9;
const TRIES = 3, RETRY_AFTER = 6 * 3600_000;
const LOOK_AGAIN = 30 * 60_000;                      // after stopping for want of space
class NoRoom extends Error {}

/** store: see compressedStore() in db.js. resolve: Radarr's path -> ours, or null. */
export function createCompressor({ store, resolve, dir, reserve = 50 * GB, compress = realCompress, log = console, freeSpace = (d) => { const f = statfsSync(d); return f.bavail * f.bsize; }, onDone = () => {} }) {
  let films = [];                                    // [{ id_tspdt, file: { path, size, added } }]
  const asked = new Map();                           // id -> { force }: films to do before the rest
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
  const newestFirst = (a, b) => String(b.file.added || '').localeCompare(String(a.file.added || ''));
  function queue() {
    const wanted = [...asked.keys()].map((id) => films.find((f) => f.id_tspdt === id)).filter(Boolean);
    return [...wanted, ...films.filter((f) => !asked.has(f.id_tspdt) && due(f)).sort(newestFirst)].filter((f) => f.id_tspdt !== now?.id);
  }

  /** Can we write here, and is there space to spare? The database may share the disk, so never fill it. */
  function checkRoom(bytes = 0) {
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
    } catch { throw new NoRoom('The server can’t write to the folder for compressed copies.'); }
    if (freeSpace(dir) - bytes < reserve) throw new NoRoom('The server’s disk is nearly full.');
  }
  function tidy() {                                  // what a restart left half-made
    if (tidied) return;
    tidied = true;
    for (const name of readdirSync(dir)) if (/^-?\d+\.mkv\.part$/.test(name)) rmSync(join(dir, name), { force: true });
  }

  async function doOne(film) {
    const id = film.id_tspdt, { path: source, size: sourceSize } = film.file;
    const force = !!asked.get(id)?.force;
    const src = resolve(source);
    const abort = new AbortController();
    now = { id, path: source, stage: 'testing', percent: null, abort };
    const name = `${id}.mkv`, part = join(dir, `${name}.part`);
    const save = (row) => store.set(id, { source, source_size: sourceSize, file: null, size: null, note: null, tries: 0, ...row });
    const guard = setInterval(() => { try { checkRoom(-reserve / 2); } catch (e) { abort.abort(e); } }, 30_000);
    guard.unref?.();
    try {
      const made = await compress(src, part, { force, signal: abort.signal, room: checkRoom, onProgress: (p) => Object.assign(now, p) });
      if (made.keep) save({ state: 'kept', note: made.keep });
      else {
        renameSync(part, join(dir, name));
        save({ state: 'done', file: name, size: made.size });
        onDone(id);
      }
      asked.delete(id);
    } catch (e) {
      rmSync(part, { force: true });
      if (e instanceof Stopped && !(abort.signal.reason instanceof NoRoom)) { asked.delete(id); return; }
      if (e instanceof NoRoom || abort.signal.reason instanceof NoRoom) throw e instanceof NoRoom ? e : abort.signal.reason;
      asked.delete(id);
      log.error(`Compressing film ${id} failed:`, e.message);
      save({ state: 'failed', note: e.message, tries: (recordOf(id, film.file)?.tries || 0) + 1 });
    } finally { clearInterval(guard); now = null; }
  }

  let working = null;
  function work() {
    return (working ??= (async () => {
      while (Date.now() >= pausedUntil) {
        const next = queue().find((f) => resolve(f.file.path));
        if (!next) { paused = null; return; }
        try { checkRoom(); tidy(); paused = null; await doOne(next); }
        catch (e) {
          if (!(e instanceof NoRoom)) log.error('The compressor stopped:', e);
          paused = e.message; pausedUntil = Date.now() + LOOK_AGAIN;
        }
      }
    })().finally(() => { working = null; }));
  }

  return {
    /** The films in the library, each time it is read. Starts on anything new. */
    setLibrary(list) {
      films = list.filter((f) => f.file?.path && f.file.size);
      for (const f of films) if (!store.get(f.id_tspdt)) store.adopt(f.id_tspdt, f.file);
      // Its file was replaced while we were at it.
      const current = now && films.find((f) => f.id_tspdt === now.id);
      if (current && current.file.path !== now.path) now.abort.abort();
      return work();
    },
    /** Do this film next. `force`: even if the copy won't be smaller. */
    ask(id, { force = false } = {}) {
      if (now?.id === id) return;
      const film = films.find((f) => f.id_tspdt === id);
      if (!film || (!force && !due(film))) return;
      asked.set(id, { force: force || !!asked.get(id)?.force });
      if (force) pausedUntil = 0;
      return work();
    },
    /** The copy of a film's current file, or null. Without `file` (Radarr can't be reached): whatever there is. */
    copyOf: (id, file) => fileOf(file ? recordOf(id, file) : store.get(id)),
    /** { state: 'done' | 'kept' | 'failed' | 'working' | 'queued' | 'none', size, note, stage, percent } */
    status(id, file) {
      if (now?.id === id) return { state: 'working', stage: now.stage, percent: now.percent };
      const r = recordOf(id, file);
      if (asked.has(id)) return { state: 'queued', next: true, note: paused };
      if (r && !(r.state === 'done' && !fileOf(r))) return { state: r.state, size: r.size, note: r.note };
      return films.some((f) => f.id_tspdt === id) ? { state: 'queued', note: paused } : { state: 'none' };
    },
    overview() {
      const failed = films.filter((f) => recordOf(f.id_tspdt, f.file)?.state === 'failed');
      return { now: now && { id: now.id, stage: now.stage, percent: now.percent }, left: queue().length, paused,
        failed: failed.map((f) => ({ id: f.id_tspdt, note: store.get(f.id_tspdt).note })), ...store.totals() };
    }
  };
}
