import { error } from '@sveltejs/kit';
import { libraryFile } from '$lib/server/library.js';
import { browserPlayable, encodedExists, encodedFile, fileResponse, resolveSource } from '$lib/server/media.js';
import { processStream, streamTranscode } from '$lib/server/transcode.js';
import { requireFilm } from '$lib/server/request.js';

// The browser player: a browser copy if there is one, else the original when a
// browser can play it (both seekable), else converted live while it plays.
export async function GET({ params, request }) {
  const film = requireFilm(params);
  const range = request.headers.get('range');
  if (encodedExists(film.id_tspdt)) return fileResponse(encodedFile(film.id_tspdt), range);

  const file = await libraryFile(film).catch(() => null);
  const src = resolveSource(file?.path);
  if (!src) throw error(409, 'There is no file to play yet.');
  if (browserPlayable(file)) return fileResponse(src, range);

  // Converted live into a fragmented MP4: not seekable, and stopped when the player closes.
  const proc = streamTranscode(src, { maxH: 1080 });
  return new Response(processStream(proc), { status: 200, headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' } });
}
