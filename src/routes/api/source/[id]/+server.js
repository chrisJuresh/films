import { error } from '@sveltejs/kit';
import { libraryFile } from '$lib/server/library.js';
import { encodedExists, encodedFile, fileResponse, resolveSource } from '$lib/server/media.js';
import { requireFilm } from '$lib/server/request.js';

// The untouched original, for mpv and the desktop app. mpv plays anything, so it
// never needs a converted copy; that is only used when the original is missing.
export async function GET({ params, request }) {
  const film = requireFilm(params);
  const file = await libraryFile(film).catch(() => null);
  const path = resolveSource(file?.path) || (encodedExists(film.id_tspdt) ? encodedFile(film.id_tspdt) : null);
  if (!path) throw error(409, 'There is no file to play yet.');
  return fileResponse(path, request.headers.get('range'));
}
