// Local media helpers: turn a Radarr file path into a path THIS container can
// read, and choose which of a film's files to send. Pure Node (no SvelteKit deps) so it's testable standalone.
import { existsSync, rmSync, statSync, createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const ROOTS = (process.env.MEDIA_ROOTS || '/mnt/bay1/media,/mnt/bay2/media,/mnt/bay4/media')
  .split(',').map((s) => s.trim()).filter(Boolean);
const RADARR_PREFIX = process.env.RADARR_MEDIA_PREFIX || '/data/media';
const OLD_DIR = process.env.ENCODE_DIR || '/data/encoded';
export const COMPRESSED_DIR = process.env.COMPRESSED_DIR || OLD_DIR;
export const VAAPI_DEVICE = process.env.VAAPI_DEVICE || '/dev/dri/renderD128';

/** Map a Radarr file path to a path readable in this container, or null.
 *  Tries the path as-is (identical mount), then each configured media root. */
export function resolveSource(radarrPath) {
  if (!radarrPath) return null;
  if (existsSync(radarrPath)) return radarrPath;
  const rel = radarrPath.startsWith(RADARR_PREFIX) ? radarrPath.slice(RADARR_PREFIX.length) : radarrPath;
  for (const root of ROOTS) {
    const p = join(root, rel);
    if (existsSync(p)) return p;
  }
  return null;
}

// The "browser copies" made before there were compressed ones: no subtitles, no HDR, one
// soundtrack. Good enough until the compressed copy is there, which replaces them.
const oldCopyPath = (id) => join(OLD_DIR, `${id}.mp4`);
export const oldCopy = (id) => (existsSync(oldCopyPath(id)) ? oldCopyPath(id) : null);
export const dropOldCopy = (id) => rmSync(oldCopyPath(id), { force: true });

/** Which file to play or save. `compressed`: this person wants the compressed copy, not the
 *  original. Each falls back on the other, so there is always something to watch. */
export function chooseFile({ original, copy, old }, { compressed }) {
  return compressed ? copy || original || old : original || copy || old;
}

/** Content-Disposition for a download, with accents and quotes intact. */
export function attachment(name) {
  const clean = name.replace(/[/\\:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `attachment; filename="${clean.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

/** Serve a file with HTTP Range support (so <video> can seek). */
export function fileResponse(path, rangeHeader, { type = path.endsWith('.mkv') ? 'video/x-matroska' : 'video/mp4', downloadName = null, ifRange = null } = {}) {
  const { size, mtimeMs } = statSync(path);
  const tag = `"${size.toString(36)}-${Math.floor(mtimeMs).toString(36)}"`;
  if (ifRange && ifRange !== tag) rangeHeader = null;   // they have part of a different file: start again
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ETag: tag };
  if (downloadName) headers['Content-Disposition'] = attachment(downloadName);
  let start = 0, end = size - 1, status = 200;
  const m = /^bytes=(\d*)-(\d*)/.exec(rangeHeader || '');
  if (m && (m[1] || m[2])) {
    start = m[1] ? parseInt(m[1], 10) : Math.max(0, size - parseInt(m[2], 10));      // "-500" is the last 500
    end = m[1] && m[2] ? parseInt(m[2], 10) : size - 1;
    if (!Number.isFinite(start) || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    end = Math.min(end, size - 1);
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = String(end - start + 1);
  return new Response(Readable.toWeb(createReadStream(path, { start, end })), { status, headers });
}
