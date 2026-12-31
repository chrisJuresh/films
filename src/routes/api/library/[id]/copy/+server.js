import { error } from '@sveltejs/kit';
import { askForCopy, compressing, libraryFile } from '$lib/server/library.js';
import { resolveSource } from '$lib/server/media.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// Compress this film next, whether or not it gets smaller (a browser may not be able to play
// the original). Progress is part of /api/library/[id].
export const POST = ({ params }) => libraryAction(async () => {
  const film = requireFilm(params);
  if (!compressing()) throw error(409, 'This server doesn’t make compressed copies.');
  if (!resolveSource((await libraryFile(film))?.path)) throw error(409, 'The server can’t reach this film’s file.');
  await askForCopy(film);
});
