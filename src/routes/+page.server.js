import { queryFilms } from '$lib/server/catalogue.js';

export function load({ url, locals }) {
  const filters = Object.fromEntries(url.searchParams);
  const { total, closest, items } = queryFilms({ ...filters, user: locals.user, demo: locals.demo, limit: 60, offset: 0 });
  return { films: items, total, closest, filters };
}
