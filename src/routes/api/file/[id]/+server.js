import { error } from '@sveltejs/kit';
import { extname } from 'node:path';
import { libraryFile } from '$lib/server/library.js';
import { encodedExists, encodedFile, fileResponse, resolveSource } from '$lib/server/media.js';
import { requireFilm } from '$lib/server/request.js';
import { displayTitle } from '$lib/util.js';

// Save the film to the visitor's device. ?copy=1 picks the smaller browser copy.
export async function GET({ params, request, url }) {
  const film = requireFilm(params);
  const id = film.id_tspdt;
  const original = resolveSource((await libraryFile(film).catch(() => null))?.path);
  const path = url.searchParams.get('copy') === '1' || !original ? (encodedExists(id) ? encodedFile(id) : original) : original;
  if (!path) throw error(409, 'There is no file to save yet.');
  const name = `${displayTitle(film.title)}${film.year ? ` (${film.year})` : ''}${extname(path)}`;
  return fileResponse(path, request.headers.get('range'), { type: 'application/octet-stream', downloadName: name });
}
