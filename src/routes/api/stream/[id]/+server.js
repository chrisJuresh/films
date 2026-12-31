import { json } from '@sveltejs/kit';
import { wantsCompressed } from '$lib/server/db.js';
import { pickFile } from '$lib/server/files.js';
import { fileResponse } from '$lib/server/media.js';
import { directType, versions } from '$lib/server/streaming.js';
import { requireFilm } from '$lib/server/request.js';
import { filmNamed } from './film.js';

/** How to watch this film in a browser. With ?file, that file as it is. Without, which file
 *  this person gets, the versions it can be streamed in, and how its size is spread over the film.
 *  ?about names a file to describe instead, for the desktop app. */
export async function GET({ params, url, request, locals }) {
  const film = requireFilm(params), wanted = url.searchParams.get('file');
  if (wanted) {
    const { path, container } = await filmNamed(film, wanted);
    return fileResponse(path, request.headers.get('range'), { ifRange: request.headers.get('if-range'), ...(container && { type: container }) });
  }
  const name = url.searchParams.get('about') || (await pickFile(film, { compressed: wantsCompressed(locals.user, film.id_tspdt) })).name;
  const file = await filmNamed(film, name);
  return json({
    file: name, direct: directType(file), framerate: file.fps, bitrate: file.bitrate, profile: file.profile, versions: versions(file)
  });
}
