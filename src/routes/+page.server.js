import { queryFilms } from '$lib/server/catalogue.js';
import { withCopies } from '$lib/server/library.js';

export async function load({ url, locals }) {
  const filters = Object.fromEntries(url.searchParams);
  const { total, closest, items } = queryFilms({ ...filters, user: locals.user, demo: locals.demo, limit: 60, offset: 0 });
  return { films: locals.demo ? items : await withCopies(items), total, closest, filters };
}
