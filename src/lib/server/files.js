// A film's files, for the routes that play and save them.
import { error } from '@sveltejs/kit';
import { compressor, libraryFile } from './library.js';
import { chooseFile, oldCopy, resolveSource } from './media.js';

/** The files there are for a film: paths, or null. `file` is Radarr's record, when it is known. */
export function filesOf(id, file) {
  return { original: resolveSource(file?.path), copy: compressor().copyOf(id, file), old: oldCopy(id) };
}

/** The file to send for a film (see chooseFile), and which of its files that is.
 *  `soon`: someone would rather have had the compressed copy, so make it next.
 *  `strict`: rather nothing for now than another file, just because we can't find this one. */
export async function pickFile(film, { soon = false, strict = false, compressed }) {
  const id = film.id_tspdt;
  const file = await libraryFile(film).catch(() => undefined);          // undefined: can't tell
  const files = filesOf(id, file);
  const lost = compressed ? !files.copy && file === undefined : !files.original && (file === undefined || file?.path);
  if (strict && lost) throw error(503, 'The server can’t find this film’s file right now. Try again in a minute.');
  if ((soon || compressed) && !files.copy) compressor().ask(id);
  const path = chooseFile(files, { compressed });
  return { path, name: path && Object.keys(files).find((name) => files[name] === path) };
}

/** ?copy=1 for the compressed copy, ?copy=soon for the original while there isn't one. A link has to
 *  go on meaning the same file: players and downloads come back to it for more, and a copy can be
 *  finished in the meantime. */
export const fromLink = (url) => ({ strict: true, compressed: url.searchParams.get('copy') === '1', soon: url.searchParams.get('copy') === 'soon' });
