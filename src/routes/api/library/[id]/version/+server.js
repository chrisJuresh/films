import { error } from '@sveltejs/kit';
import { setFilmVersion } from '$lib/server/db.js';
import { filesOf } from '$lib/server/files.js';
import { askForCopy, libraryFile } from '$lib/server/library.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// { compressed: true | false }   what this person watches and saves of this film, whatever their
// default is. If there is no compressed copy yet, it is made next, as they asked for it by hand.
export const POST = ({ params, request, locals }) => libraryAction(async () => {
  const film = requireFilm(params);
  const { compressed } = await request.json().catch(() => ({}));
  if (typeof compressed !== 'boolean') throw error(400, 'compressed must be true or false.');
  if (compressed && !filesOf(film.id_tspdt, await libraryFile(film)).copy) await askForCopy(film);
  setFilmVersion(locals.user, film.id_tspdt, compressed);
});
