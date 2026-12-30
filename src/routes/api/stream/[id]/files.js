import { error } from '@sveltejs/kit';
import { libraryFile } from '$lib/server/library.js';
import { encodedExists, encodedFile, resolveSource } from '$lib/server/media.js';
import { filmFile } from '$lib/server/streaming.js';

/** The film's own file, looked into. Null if there isn't one here. */
export async function originalOf(film) {
  const path = resolveSource((await libraryFile(film).catch(() => null))?.path);
  if (!path) return null;
  try { return await filmFile(path); }
  catch (e) { console.error(`Could not look into film ${film.id_tspdt}: ${e.message}`); throw error(500, 'The server couldn’t read this film’s file.'); }
}
export const copyOf = (film) => (encodedExists(film.id_tspdt) ? filmFile(encodedFile(film.id_tspdt)) : null);
