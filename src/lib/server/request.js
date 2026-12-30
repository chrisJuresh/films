import { error, json } from '@sveltejs/kit';
import { getFilmBasic } from './db.js';

/** The film a /…/[id] route is about, or a 404. Manual additions have negative ids. */
export function requireFilm(params) {
  const id = Number(params.id);
  const film = Number.isSafeInteger(id) && id !== 0 ? getFilmBasic(id) : null;
  if (!film) throw error(404, 'Film not found.');
  return film;
}

/** Run a library action; failures we understand reach the person as plain messages. */
export async function libraryAction(run) {
  try { return json((await run()) ?? { ok: true }); }
  catch (e) {
    if (e?.body) throw e;                            // already a SvelteKit error
    if (!e?.status) console.error('Library request failed:', e);
    throw error(e?.status || 500, e?.status ? e.message : 'Something went wrong on the server.');
  }
}
