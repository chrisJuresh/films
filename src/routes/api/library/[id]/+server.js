import { json } from '@sveltejs/kit';
import { cancelDownload, compressor, filmStatus, startDownload } from '$lib/server/library.js';
import { wantsCompressed } from '$lib/server/db.js';
import { filesOf } from '$lib/server/files.js';
import { chooseFile } from '$lib/server/media.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// Everything the film page needs to know about getting and playing a film, in
// one answer, so its buttons never show half of the picture:
//   state, progress, eta, quality, size, message   see downloads.js
//   file      what is in the library
//   watch     original: the server can read the file · copy: there is a compressed copy
//             browser: this person's browser gets a file it can skip around in
//   copy      how the compressed copy is coming along: see status() in compressor.js
export async function GET({ params, locals }) {
  const film = requireFilm(params);
  const id = film.id_tspdt;
  let status;
  try { status = await filmStatus(film); }
  catch (e) { status = { state: 'unreachable', message: e.message }; }
  const { path, ...file } = status.file || {};
  const files = filesOf(id, status.file);
  return json({
    ...status,
    file: status.file ? file : null,
    watch: { original: !!files.original, copy: !!(files.copy || files.old), browser: !!chooseFile(files, { compressed: wantsCompressed(locals.user), browser: true }) },
    copy: status.file ? compressor().status(id, status.file) : null
  });
}

export const POST = ({ params }) => libraryAction(() => startDownload(requireFilm(params)));
export const DELETE = ({ params }) => libraryAction(() => cancelDownload(requireFilm(params)));
