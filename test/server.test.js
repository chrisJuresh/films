// The parts of the server that nobody sees until they go wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { processStream } from '../src/lib/server/transcode.js';
import { fetchTorrent } from '../src/lib/server/qbittorrentClient.js';

const fakeProcess = () => Object.assign(new EventEmitter(), { stdout: new PassThrough(), killed: false, kill() { this.killed = true; } });

test('closing the player stops the conversion, and late output does no harm', async () => {
  const proc = fakeProcess();
  const reader = processStream(proc).getReader();
  proc.stdout.write('one');
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'one');
  await reader.cancel();
  assert.ok(proc.killed);
  proc.stdout.emit('data', Buffer.from('late'));                    // used to throw, taking the server down
  proc.stdout.emit('end');
});

test('a conversion that cannot start ends the stream instead of crashing', async () => {
  const proc = fakeProcess();
  const reader = processStream(proc).getReader();
  proc.emit('error', new Error('spawn ffmpeg ENOENT'));
  assert.equal((await reader.read()).done, true);
});

test('dead and disguised torrent links are told apart from real ones', async () => {
  const answer = (body, status = 200, headers = {}) => async () => new Response(body, { status, headers });
  assert.equal(await fetchTorrent({ downloadUrl: 'http://x/1' }, answer('<html>Log in to continue</html>')), null);
  assert.deepEqual(await fetchTorrent({ downloadUrl: 'http://x/1' }, answer(null, 302, { location: 'magnet:?xt=1' })), { magnet: 'magnet:?xt=1' });
});
