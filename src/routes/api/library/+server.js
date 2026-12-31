import { json } from '@sveltejs/kit';
import { compressor, refreshLibrary } from '$lib/server/library.js';

// How the compressed copies of ?ids= are coming along, for a list that is open meanwhile.
export async function GET({ url }) {
  const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number).filter(Number.isInteger);
  await refreshLibrary();
  return json(compressor().states(ids));
}
