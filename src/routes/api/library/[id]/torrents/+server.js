import { error, json } from '@sveltejs/kit';
import { filmTorrents, torrentFile } from '$lib/server/library.js';
import { attachment } from '$lib/server/media.js';
import { requireFilm } from '$lib/server/request.js';

// The film's torrents on the server; with ?hash=, one of them as a .torrent file.
export async function GET({ params, url }) {
  const torrents = await filmTorrents(requireFilm(params)).catch(() => []);
  const hash = url.searchParams.get('hash');
  if (!hash) return json({ torrents });
  const t = torrents.find((x) => x.hash === hash);
  const bytes = t && await torrentFile(hash);
  if (!bytes) throw error(404, 'That torrent is no longer on the server.');
  return new Response(bytes, { headers: { 'Content-Type': 'application/x-bittorrent', 'Content-Disposition': attachment(`${t.name}.torrent`) } });
}
