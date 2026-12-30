// The parts of the server that nobody sees until they go wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchTorrent } from '../src/lib/server/qbittorrentClient.js';

test('dead and disguised torrent links are told apart from real ones', async () => {
  const answer = (body, status = 200, headers = {}) => async () => new Response(body, { status, headers });
  assert.equal(await fetchTorrent({ downloadUrl: 'http://x/1' }, answer('<html>Log in to continue</html>')), null);
  assert.deepEqual(await fetchTorrent({ downloadUrl: 'http://x/1' }, answer(null, 302, { location: 'magnet:?xt=1' })), { magnet: 'magnet:?xt=1' });
});
