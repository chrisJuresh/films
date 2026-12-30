import { error, json } from '@sveltejs/kit';
import { encodedFile, fileResponse } from '$lib/server/media.js';
import { directType } from '$lib/server/streaming.js';
import { requireFilm } from '$lib/server/request.js';
import { copyOf, originalOf } from './files.js';

/** How this film can be watched in a browser: files it might open as they are, best
 *  first, and what the picture is, for when it has to be streamed in segments. */
export async function GET({ params, url, request }) {
  const film = requireFilm(params);
  const wanted = url.searchParams.get('file');
  if (wanted === 'copy' && copyOf(film)) return fileResponse(encodedFile(film.id_tspdt), request.headers.get('range'));
  const original = await originalOf(film);
  if (wanted) {
    if (wanted !== 'original' || !original) throw error(409, 'There is no file to play yet.');
    return fileResponse(original.path, request.headers.get('range'));
  }

  const copy = await copyOf(film)?.catch(() => null);
  if (!original && !copy) throw error(409, 'There is no file to play yet.');
  const files = [copy && { file: 'copy', type: directType(copy) }, original && { file: 'original', type: directType(original) }].filter((f) => f?.type);
  return json({ files, picture: original?.cuts ? {
    type: `video/mp4; codecs="${original.codec}"`, width: original.width, height: original.height, bitrate: original.bitrate, framerate: original.fps
  } : null, segments: !!original });
}
