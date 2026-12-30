import { json } from '@sveltejs/kit';
import { cancelDownload, filmStatus, startDownload } from '$lib/server/library.js';
import { browserPlayable, encodedExists, resolveSource } from '$lib/server/media.js';
import { filmFile } from '$lib/server/streaming.js';
import { encodeJob } from '$lib/server/transcode.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// Everything the film page needs to know about getting and playing a film, in
// one answer, so its buttons never show half of the picture:
//   state, progress, eta, quality, size, message   see downloads.js
//   file      what is in the library
//   watch     original: the server can read the file · browser: plays as it is · copy: a browser copy exists
//   encode    the running (or failed) browser-copy job, or null
export async function GET({ params }) {
  const film = requireFilm(params);
  const id = film.id_tspdt;
  let status;
  try { status = await filmStatus(film); }
  catch (e) { status = { state: 'unreachable', message: e.message }; }
  const { path, ...file } = status.file || {};
  const source = resolveSource(path), original = !!source;
  if (source) filmFile(source).catch(() => {});            // look into it now, so Watch starts sooner
  const copy = encodedExists(id);
  const job = encodeJob(id);
  return json({
    ...status,
    file: status.file ? file : null,
    watch: { original, copy, browser: copy || (original && browserPlayable(status.file)) },
    encode: job && job.state !== 'done' ? { state: job.state, percent: job.percent, error: job.error } : null
  });
}

export const POST = ({ params }) => libraryAction(() => startDownload(requireFilm(params)));
export const DELETE = ({ params }) => libraryAction(() => cancelDownload(requireFilm(params)));
