// The live "can I watch this, and how is it coming along?" for one film page.
import { invalidate } from '$app/navigation';
import { api } from './api.js';
import { toast } from './stores.js';
import { displayTitle } from './util.js';

const FROM_SNAPSHOT = { downloaded: 'ready', downloading: 'downloading', wanted: 'waiting', error: 'problem' };
const POLL_MS = { searching: 2000, downloading: 4000, importing: 4000, waiting: 20_000, problem: 20_000, unreachable: 15_000 };

export class FilmLibrary {
  /** See /api/library/[id]. `checked` is false while this is only the server's last known state. */
  now = $state.raw({});
  busy = $state(false);
  #film; #timer; #stopped = false; #asked = 0;

  constructor(film, enabled) {
    this.#film = film;
    this.now = enabled
      ? { state: FROM_SNAPSHOT[film.download] || 'none', progress: film.download_progress ?? null, checked: false }
      : { state: 'off', checked: true };
  }
  get url() { return `/api/library/${this.#film.id_tspdt}`; }

  /** Keep up to date until the returned function is called. */
  follow() {
    if (this.now.state === 'off') return () => {};
    const onShow = () => { if (!document.hidden) this.refresh(); };
    document.addEventListener('visibilitychange', onShow);
    this.refresh();
    return () => { this.#stopped = true; clearTimeout(this.#timer); document.removeEventListener('visibilitychange', onShow); };
  }

  async refresh() {
    clearTimeout(this.#timer);
    const asked = ++this.#asked;
    const next = await api(this.url).catch((e) => ({ ...this.now, state: this.now.checked ? this.now.state : 'unreachable', message: e.message }));
    if (asked !== this.#asked || this.#stopped) return;       // something newer is on its way
    const before = this.now;
    this.now = { ...next, checked: true };
    if (before.checked && before.state !== next.state) {
      invalidate('app:library');
      if (next.state === 'ready') toast(`“${displayTitle(this.#film.title)}” is ready to watch.`, 'ok');
    }
    this.#again(next.copy?.state === 'working' || next.replacing ? 4000 : next.copy?.state === 'queued' ? 20_000 : POLL_MS[next.state]);
  }
  #again(ms) {
    if (ms && !this.#stopped) this.#timer = setTimeout(() => (document.hidden ? this.#again(ms) : this.refresh()), ms);
  }

  async #act(run, done = null) {
    if (this.busy) return;
    this.busy = true;
    try { await run(); if (done) toast(done); } catch (e) { toast(e.message, 'error'); }
    finally { this.busy = false; await this.refresh(); }
  }
  download() {
    this.now = { state: 'searching', checked: true };
    return this.#act(() => api(this.url, { method: 'POST' }));
  }
  cancel() {
    const { state, replacing } = this.now;
    return this.#act(() => api(this.url, { method: 'DELETE' }),
      replacing ? 'Replacement cancelled. You still have the film.' : ['waiting', 'searching'].includes(state) ? 'No longer looking for this film.' : 'Download cancelled.');
  }
  choose(guid) { return this.#act(() => api(`${this.url}/releases`, { method: 'POST', body: { guid } })); }
  /** Get this version of the film from now on. The compressed one is made if there isn't one yet. */
  useVersion(compressed) { return this.#act(() => api(`${this.url}/version`, { method: 'POST', body: { compressed } })); }
}
