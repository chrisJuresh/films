// Folder names and paths, as the desktop app reports them on each system.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ago, folderName, inAppFolder, parentFolder, sameFolder, withFolder } from '../src/lib/util.js';

test('how long ago something was is said in words, then as a date', () => {
  const now = Date.UTC(2026, 2, 20, 12), hour = 3600_000;
  const said = [-5000, 30_000, 60_000, 59 * 60_000, hour, 23 * hour, 24 * hour, 72 * hour, 17 * 24 * hour].map((ms) => ago(now - ms, now));
  assert.deepEqual(said, ['just now', 'just now', '1 minute ago', '59 minutes ago', '1 hour ago', '23 hours ago', 'yesterday', '3 days ago', 'on 3 March 2026']);
});

test('folders are named so that the same name on two drives can be told apart', () => {
  assert.equal(folderName('D:\\Films'), 'Films on D:');
  assert.equal(folderName('g:\\Video\\Films\\'), 'Films on G:');
  assert.equal(folderName('D:\\'), 'D:');
  assert.equal(folderName('\\\\nas\\media\\films'), 'films');
  assert.equal(folderName('/mnt/big/films'), 'films');
  assert.equal(folderName('/'), '/');
});

test('a film is matched to the folder it is in', () => {
  assert.equal(parentFolder('D:\\Films\\Ran (1985).mkv'), 'D:\\Films');
  assert.equal(parentFolder('/films/Ran (1985).mkv'), '/films');
  assert.equal(parentFolder(undefined), '');
  assert.ok(sameFolder(parentFolder('D:\\Ran (1985).mkv'), 'D:\\'));
  assert.ok(sameFolder(parentFolder('/Ran (1985).mkv'), '/'));
  assert.ok(!sameFolder('D:\\Films', 'E:\\Films'));
  assert.ok(inAppFolder('C:\\Users\\me\\AppData\\Local\\uk.chrisj.films.desktop\\films\\1.mkv'));
  assert.ok(!inAppFolder('D:\\Films\\1.mkv'));
});

test('recent folders: latest first, once each, five at most', () => {
  assert.deepEqual(withFolder(['D:\\a', 'D:\\b'], 'D:\\b\\'), ['D:\\b\\', 'D:\\a']);
  assert.deepEqual(withFolder(['1', '2', '3', '4', '5'], '6'), ['6', '1', '2', '3', '4']);
});
