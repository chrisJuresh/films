import { json } from '@sveltejs/kit';
import { queryFilms } from '$lib/server/catalogue.js';
import { withCopies } from '$lib/server/library.js';

export async function GET({ url, locals }) {
  const p = Object.fromEntries(url.searchParams);
  const found = queryFilms({ ...p, user: locals.user, demo: locals.demo });
  return json(locals.demo ? found : { ...found, items: await withCopies(found.items) });
}
