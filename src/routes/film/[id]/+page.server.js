import { error } from '@sveltejs/kit';
import { getFilm } from '$lib/server/db.js';
import { releasesSearched } from '$lib/server/library.js';
import { knownMeta } from '$lib/server/meta.js';

export function load({ params, locals }) {
  const film = getFilm(+params.id, locals.user, locals.demo);
  if (!film) throw error(404, 'That film isn’t in the catalogue.');
  return { film, knownMeta: knownMeta(film), searched: !locals.demo && releasesSearched(film) };
}
