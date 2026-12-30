import { error } from '@sveltejs/kit';
import { wantsCompressed } from '$lib/server/db.js';
import { pickFile } from '$lib/server/files.js';
import { fileResponse } from '$lib/server/media.js';
import { processStream, streamTranscode } from '$lib/server/transcode.js';
import { requireFilm } from '$lib/server/request.js';

// The browser player: a file it can play if there is one (seekable), else the
// original, converted live while it plays.
export async function GET({ params, request, locals }) {
  const film = requireFilm(params);
  const { path, original } = await pickFile(film, { compressed: wantsCompressed(locals.user), browser: true });
  // Browsers know Matroska with AV1 and Opus in it as WebM.
  if (path) return fileResponse(path, request.headers.get('range'), path.endsWith('.mkv') ? { type: 'video/webm' } : {});
  if (!original) throw error(409, 'There is no file to play yet.');

  // Converted live into a fragmented MP4: not seekable, and stopped when the player closes.
  const proc = streamTranscode(original, { maxH: 1080 });
  return new Response(processStream(proc), { status: 200, headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' } });
}
