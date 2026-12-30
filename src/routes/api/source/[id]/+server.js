import { error } from '@sveltejs/kit';
import { pickFile } from '$lib/server/files.js';
import { fileResponse } from '$lib/server/media.js';
import { requireFilm } from '$lib/server/request.js';

// For mpv and the desktop app's downloader, which play anything: the untouched original, or
// the compressed copy with ?copy=1. They sign in with a service token rather than as a person,
// so the page has to pass on which one its owner wants.
export async function GET({ params, request, url }) {
  const { path } = await pickFile(requireFilm(params), { compressed: url.searchParams.get('copy') === '1' });
  if (!path) throw error(409, 'There is no file to play yet.');
  return fileResponse(path, request.headers.get('range'));
}
