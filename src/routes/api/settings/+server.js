import { json, error } from '@sveltejs/kit';
import { setWantsCompressed } from '$lib/server/db.js';

// { compressed: true | false }   what this person watches and saves
export async function POST({ request, locals }) {
  const { compressed } = await request.json().catch(() => ({}));
  if (typeof compressed !== 'boolean') throw error(400, 'compressed must be true or false.');
  setWantsCompressed(locals.user, compressed);
  return json({ compressed });
}
