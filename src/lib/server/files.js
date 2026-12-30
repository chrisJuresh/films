// A film's files, for the routes that play and save them.
import { compressor, libraryFile } from './library.js';
import { browserPlayable, chooseFile, oldCopy, resolveSource } from './media.js';

/** The files there are for a film: paths, or null. `file` is Radarr's record, when it is known. */
export function filesOf(id, file) {
  const original = resolveSource(file?.path);
  return { original, playable: !!original && browserPlayable(file), copy: compressor().copyOf(id, file), old: oldCopy(id) };
}

/** The file to send for a film (see chooseFile), and the original for when there is none to send as it is.
 *  `soon`: someone would rather have had the compressed copy, so make it next. */
export async function pickFile(film, { soon = false, ...options }) {
  const id = film.id_tspdt;
  const files = filesOf(id, await libraryFile(film).catch(() => null));
  if ((soon || options.compressed) && !files.copy) compressor().ask(id);
  return { path: chooseFile(files, options), original: files.original };
}

/** ?copy=1 for the compressed copy, ?copy=soon for the original while there isn't one. A link has to
 *  go on meaning the same file: players and downloads come back to it for more, and a copy can be
 *  finished in the meantime. */
export const fromLink = (url) => ({ compressed: url.searchParams.get('copy') === '1', soon: url.searchParams.get('copy') === 'soon' });
