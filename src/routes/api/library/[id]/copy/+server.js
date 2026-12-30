import { error } from '@sveltejs/kit';
import { libraryFile } from '$lib/server/library.js';
import { encodedFile, ffprobeInfo, resolveSource } from '$lib/server/media.js';
import { startEncode } from '$lib/server/transcode.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// Start making a browser-friendly copy of a film. Progress is part of /api/library/[id].
export const POST = ({ params }) => libraryAction(async () => {
  const film = requireFilm(params);
  const src = resolveSource((await libraryFile(film))?.path);
  if (!src) throw error(409, 'The server can’t reach this film’s file.');
  const job = startEncode(film.id_tspdt, src, encodedFile(film.id_tspdt), await ffprobeInfo(src));
  return { state: job.state, percent: job.percent };
});
