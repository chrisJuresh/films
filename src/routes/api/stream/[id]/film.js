import { error } from '@sveltejs/kit';
import { filesOf } from '$lib/server/files.js';
import { libraryFile } from '$lib/server/library.js';
import { filmFile } from '$lib/server/streaming.js';

/** One of the film's files by name (original, copy or old), looked into. Players keep to the
 *  one they were given, as a compressed copy can be finished in the meantime. */
export async function filmNamed(film, name) {
  const files = filesOf(film.id_tspdt, await libraryFile(film).catch(() => null));
  const path = ['original', 'copy', 'old'].includes(name) && files[name];
  if (!path) throw error(409, 'There is no file to play yet.');
  try { return await filmFile(path); }
  catch (e) { console.error(`Could not look into film ${film.id_tspdt}: ${e.message}`); throw error(500, 'The server couldn’t read this film’s file.'); }
}
