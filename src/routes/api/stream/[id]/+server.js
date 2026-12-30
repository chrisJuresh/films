import { json } from '@sveltejs/kit';
import { wantsCompressed } from '$lib/server/db.js';
import { pickFile } from '$lib/server/files.js';
import { fileResponse } from '$lib/server/media.js';
import { directType } from '$lib/server/streaming.js';
import { requireFilm } from '$lib/server/request.js';
import { filmNamed } from './film.js';

/** How to watch this film in a browser. With ?file, that file as it is. Without, which file
 *  this person gets, what to ask their browser about it, and whether it can be streamed. */
export async function GET({ params, url, request, locals }) {
  const film = requireFilm(params), wanted = url.searchParams.get('file');
  if (wanted) {
    const { path, container } = await filmNamed(film, wanted);
    return fileResponse(path, request.headers.get('range'), { ifRange: request.headers.get('if-range'), ...(container && { type: container }) });
  }
  const { name } = await pickFile(film, { compressed: wantsCompressed(locals.user) });
  const file = await filmNamed(film, name);
  return json({
    file: name, direct: directType(file),
    picture: file.cuts ? { type: `video/mp4; codecs="${file.codec}"`, width: file.width, height: file.height, bitrate: file.bitrate, framerate: file.fps } : null,
    problem: file.dolbyOnly ? 'This film’s picture is only in Dolby Vision, which browsers can’t show properly.' : null
  });
}
