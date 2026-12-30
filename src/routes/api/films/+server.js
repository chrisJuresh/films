import { json } from '@sveltejs/kit';
import { queryFilms } from '$lib/server/catalogue.js';

export function GET({ url, locals }) {
  const p = Object.fromEntries(url.searchParams);
  return json(queryFilms({ ...p, user: locals.user, demo: locals.demo }));
}
