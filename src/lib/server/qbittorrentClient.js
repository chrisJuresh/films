// qBittorrent WebUI client (API v2; qBittorrent 4.x and 5.x). `settings` = { baseUrl: URL, username, password }.

import { createHash } from 'node:crypto';

export class QbError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'QbError';
    this.status = status;
  }
}

const FINISHED = new Set(['uploading', 'stalledUP', 'pausedUP', 'stoppedUP', 'forcedUP', 'queuedUP', 'checkingUP']);
export const isComplete = (t) => (t?.progress ?? 0) >= 1 || FINISHED.has(t?.state);

/** Turn a release's links into something qBittorrent can be given reliably: the
 *  .torrent's bytes, or a magnet. Never a plain URL — qBittorrent fetches those in
 *  the background and silently drops failures. Null when neither can be had. */
export async function fetchTorrent({ downloadUrl, magnetUrl }, fetchImpl = globalThis.fetch) {
  const isMagnet = (u) => /^magnet:/i.test(u || '');
  let url = downloadUrl;
  for (let hop = 0; hop < 5 && /^https?:/i.test(url || ''); hop++) {
    let res;
    try { res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(30_000) }); } catch { break; }
    const next = res.headers.get('location');
    if (next && res.status >= 300 && res.status < 400) { url = isMagnet(next) ? next : new URL(next, url).href; continue; }
    if (res.ok) {
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > 20 && bytes[0] === 0x64) return { bytes };      // bencoded dictionary = a real .torrent
    }
    break;
  }
  const magnet = [url, magnetUrl].find(isMagnet);
  return magnet ? { magnet } : null;
}

/** The hash qBittorrent will know a torrent by, or null if it can't be told. */
export function infoHash({ bytes, magnet }) {
  if (magnet) return /xt=urn:btih:([0-9a-f]{40})\b/i.exec(magnet)?.[1].toLowerCase() || null;
  const text = bytes.toString('latin1');
  const end = (at) => {                                // the position just after the bencoded value at `at`
    if (/\d/.test(text[at])) { const colon = text.indexOf(':', at); return colon + 1 + Number(text.slice(at, colon)); }
    if (text[at] === 'i') return text.indexOf('e', at) + 1;
    if (text[at] !== 'd' && text[at] !== 'l') return NaN;
    for (at++; text[at] !== 'e'; ) { at = end(at); if (!(at < text.length)) return NaN; }
    return at + 1;
  };
  for (let at = 1; at < text.length && text[at] !== 'e'; ) {
    const value = end(at), after = end(value);
    if (!(after <= text.length)) return null;
    if (text.slice(at, value) === '4:info') return createHash('sha1').update(bytes.subarray(value, after)).digest('hex');
    at = after;
  }
  return null;
}

export function createQb(settings, fetchImpl = globalThis.fetch) {
  const Referer = settings.baseUrl.origin;             // qBittorrent checks it against its own address
  let cookie = null;

  async function login() {
    let res;
    try {
      res = await fetchImpl(new URL('api/v2/auth/login', settings.baseUrl), {
        method: 'POST', headers: { Referer }, body: new URLSearchParams({ username: settings.username, password: settings.password })
      });
    } catch { throw new QbError('Could not reach qBittorrent.'); }
    // 200 "Ok." on older versions, an empty 204 on newer; the cookie is the real sign of success.
    const m = /((?:QBT_)?SID[^=;\s]*)=([^;]+)/.exec((res.headers.getSetCookie?.() || []).join('\n') || res.headers.get('set-cookie') || '');
    if (!m) throw new QbError(res.status === 403 ? 'qBittorrent has temporarily blocked this server after failed logins.' : 'qBittorrent rejected the login.');
    cookie = `${m[1]}=${m[2]}`;
  }

  async function call(path, body, retry = true) {
    if (!cookie) await login();
    let res;
    try {
      res = await fetchImpl(new URL(`api/v2/torrents/${path}`, settings.baseUrl), {
        headers: { Cookie: cookie, Referer }, ...(body ? { method: 'POST', body } : {})
      });
    } catch { throw new QbError('Could not reach qBittorrent.'); }
    if (res.status === 403 && retry) { cookie = null; return call(path, body, false); }
    return res;
  }
  const form = (o) => new URLSearchParams(o);

  return {
    async list(tag = null) {
      const res = await call(tag ? `info?tag=${encodeURIComponent(tag)}` : 'info');
      if (!res.ok) throw new QbError(`qBittorrent returned HTTP ${res.status}.`);
      return res.json();
    },
    async add(torrent, { category, tags }) {
      await call('createCategory', form({ category }));                 // fails harmlessly if it exists
      const fd = new FormData();
      if (torrent.bytes) fd.append('torrents', new Blob([torrent.bytes], { type: 'application/x-bittorrent' }), 'film.torrent');
      else fd.append('urls', torrent.magnet);
      fd.append('category', category);
      fd.append('tags', tags);
      const res = await call('add', fd);
      const text = (await res.text()).trim();
      let counts = null;
      try { counts = JSON.parse(text); } catch { /* 4.x answers in plain text */ }
      const refused = counts && !counts.success_count && !counts.pending_count && counts.failure_count;
      if (res.ok && !/^fails/i.test(text) && !refused) return;
      // Refused because it already has this torrent? Then that one will do.
      const hash = infoHash(torrent);
      if (!hash || !(await this.list()).some((t) => t.hash === hash)) throw new QbError('qBittorrent refused the torrent.');
      await call('addTags', form({ hashes: hash, tags }));
    },
    untag: (hash, tags) => call('removeTags', form({ hashes: hash, tags })),
    remove: (hashes) => call('delete', form({ hashes: hashes.join('|'), deleteFiles: 'true' })),
    async export(hash) {
      const res = await call(`export?hash=${encodeURIComponent(hash)}`);
      return res.ok ? Buffer.from(await res.arrayBuffer()) : null;
    }
  };
}
