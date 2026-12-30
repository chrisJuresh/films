// A film's files, for the routes that play and save them.
import { compressor, libraryFile } from './library.js';
import { browserPlayable, chooseFile, oldCopy, resolveSource } from './media.js';

/** The files there are for a film: paths, or null. `file` is Radarr's record, when it is known. */
export function filesOf(id, file) {
  const original = resolveSource(file?.path);
  return { original, playable: !!original && browserPlayable(file), copy: compressor().copyOf(id, file), old: oldCopy(id) };
}

/** The file to send for a film (see chooseFile), and the original for when there is none to send as it is. */
export async function pickFile(film, options) {
  const id = film.id_tspdt;
  const files = filesOf(id, await libraryFile(film).catch(() => null));
  if (options.compressed && !files.copy) compressor().ask(id);   // someone is waiting for this one: do it next
  return { path: chooseFile(files, options), original: files.original };
}
