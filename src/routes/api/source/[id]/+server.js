import { error } from '@sveltejs/kit';
import { fromLink, pickFile } from '$lib/server/files.js';
import { fileResponse } from '$lib/server/media.js';
import { requireFilm } from '$lib/server/request.js';

// For mpv and the desktop app's downloader, which play anything: the untouched original, or
// the compressed copy (see fromLink). They sign in with a service token rather than as a person,
// so the page has to pass on which one its owner wants.
export async function GET({ params, request, url }) {
  const { path } = await pickFile(requireFilm(params), fromLink(url));
  if (!path) throw error(409, 'There is no file to play yet.');
  return fileResponse(path, request.headers.get('range'), { ifRange: request.headers.get('if-range') });
}
