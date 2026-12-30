import { error } from '@sveltejs/kit';
import { headerFor, masterPlaylist, playlist, segmentFor, stopPlaying } from '$lib/server/streaming.js';
import { requireFilm } from '$lib/server/request.js';
import { originalOf } from '../files.js';

const answer = (body, type, cache = 'no-store') => new Response(body, { headers: { 'Content-Type': type, 'Cache-Control': cache } });

// The film as HLS: film.m3u8 lists the qualities, <quality>.m3u8 the segments.
// `player` tells the players apart, so each gets an ffmpeg of its own.
export async function GET({ params, url }) {
  const player = url.searchParams.get('player') || '';
  if (!/^[\w-]{8,64}$/.test(player)) throw error(400, 'Which player is this for?');
  const film = await originalOf(requireFilm(params));
  if (!film) throw error(409, 'There is no file to play yet.');

  const list = 'application/vnd.apple.mpegurl';
  if (params.file === 'film.m3u8') return answer(masterPlaylist(film, { original: url.searchParams.get('original') !== '0' }, url.search), list);
  const [, quality, what] = /^(original|1080|720)(\.m3u8|-header\.mp4|-\d{1,6}\.m4s)$/.exec(params.file) || [];
  if (!quality || (quality === 'original' && !film.cuts)) throw error(404, 'Not found.');
  if (what === '.m3u8') return answer(playlist(film, quality, url.search), list);

  const at = Number(url.searchParams.get('at')) || 0;
  const bytes = await (what === '-header.mp4' ? headerFor(player, film, quality, at) : segmentFor(player, film, quality, parseInt(what.slice(1), 10)))
    .catch(() => { throw error(503, 'The film couldn’t be prepared for playing.'); });
  if (!bytes) throw error(404, 'Not found.');
  return answer(bytes, 'video/mp4', 'private, max-age=3600');
}

/** The player closed. */
export function DELETE({ params, url }) {
  if (params.file !== 'film.m3u8') throw error(404, 'Not found.');
  stopPlaying(url.searchParams.get('player'));
  return new Response(null, { status: 204 });
}
