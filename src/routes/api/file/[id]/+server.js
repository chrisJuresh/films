import { error } from '@sveltejs/kit';
import { extname } from 'node:path';
import { fromLink, pickFile } from '$lib/server/files.js';
import { fileResponse } from '$lib/server/media.js';
import { requireFilm } from '$lib/server/request.js';
import { displayTitle } from '$lib/util.js';

// Save the film to the visitor's device. See fromLink() for ?copy.
export async function GET({ params, request, url }) {
  const film = requireFilm(params);
  const { path } = await pickFile(film, fromLink(url));
  if (!path) throw error(409, 'There is no file to save yet.');
  const name = `${displayTitle(film.title)}${film.year ? ` (${film.year})` : ''}${extname(path)}`;
  return fileResponse(path, request.headers.get('range'), { ifRange: request.headers.get('if-range'), type: 'application/octet-stream', downloadName: name });
}
