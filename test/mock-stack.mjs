// A stand-in Radarr + Prowlarr + qBittorrent for development and tests.
// It models the behaviours the download pipeline depends on, taken from
// Radarr's source: a release whose title Radarr cannot map is listed as
// rejected ("Unknown Movie…"), a grab of it 404s UNLESS the request carries a
// movieId, and release/push only maps titles whose year Radarr agrees with.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

/** The info hash of the .torrent it serves. */
export const INFO_HASH = createHash('sha1').update('d4:name4:filme').digest('hex');

const J = (res, body, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const readBody = async (req) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
};

/** films: [{ imdbId, tmdbId, title, year, originalTitle?, hasFile?, file?, monitored?, inLibrary? , queue? }]
 *  releases: { [imdbId]: [{ title, quality, size, seeders, unknown?, rejections? }] }  (Radarr's search)
 *  prowlarr: [{ title, size, seeders }]                                                (text search) */
export function createMockStack({ films = [], releases = {}, prowlarr = [], speed = 0 } = {}) {
  // Tests flip these to misbehave: refuse imports, or hold searches until released.
  // forgotten: Radarr's search results have expired, until it searches again.
  const faults = { refuseImports: false, hold: null, forgotten: false };
  const log = [];
  let nextId = 100;
  const lookup = new Map(films.map((f) => [f.imdbId, f]));
  const movies = new Map();        // radarr id -> movie
  const queue = [];                // { id, movieId, size, sizeleft, … }
  const torrents = [];
  const add = (f, extra = {}) => {
    const id = nextId++;
    movies.set(id, { id, tmdbId: f.tmdbId, imdbId: f.imdbId, title: f.title, originalTitle: f.originalTitle || f.title,
      year: f.year, secondaryYear: null, alternateTitles: (f.alternateTitles || []).map((title) => ({ title })), monitored: true,
      hasFile: !!f.hasFile, status: 'released', sizeOnDisk: f.file?.size || 0, movieFile: f.hasFile ? f.file : undefined, ...extra });
    return movies.get(id);
  };
  for (const f of films) if (f.inLibrary || f.hasFile) {
    const m = add(f, { monitored: f.monitored !== false });
    if (f.queue) queue.push({ id: nextId++, movieId: m.id, ...f.queue });
  }
  const releaseList = (m) => (releases[m.imdbId] || []).map((r, i) => ({
    guid: `rel-${m.imdbId}-${i}`, indexerId: 1, indexer: r.indexer || 'MockIndexer', protocol: 'torrent', title: r.title,
    quality: { quality: { name: r.quality || 'Bluray-1080p' } }, size: r.size || 8e9, seeders: r.seeders ?? 10,
    languages: [{ id: 1, name: r.language || 'English' }], customFormatScore: r.score || 0, releaseWeight: i + 1,
    rejected: !!(r.unknown || r.rejections?.length),
    rejections: r.unknown ? ['Unknown Movie. Unable to match to correct movie using release title.'] : (r.rejections || []),
    mappedMovieId: r.unknown ? undefined : m.id
  }));
  const startDownload = (movieId, r) => {
    const item = { id: nextId++, movieId, size: r.size || 8e9, sizeleft: r.size || 8e9, trackedDownloadState: 'downloading',
      trackedDownloadStatus: 'ok', timeleft: '00:42:00', quality: r.quality, protocol: 'torrent', indexer: r.indexer, downloadClient: 'qBittorrent' };
    queue.push(item);
    return item;
  };
  // `speed` = fraction of a download completed per second (0 = frozen, for tests).
  const timer = speed ? setInterval(() => {
    for (const q of [...queue]) {
      if (q.trackedDownloadStatus !== 'ok') continue;
      q.sizeleft = Math.max(0, q.sizeleft - q.size * speed);
    }
    for (const t of torrents) if (t.progress < 1) t.progress = Math.min(1, t.progress + speed);
  }, 1000) : null;
  timer?.unref?.();

  async function handler(req, res) {
    const u = new URL(req.url, 'http://mock');
    const path = u.pathname;
    const raw = ['POST', 'PUT', 'DELETE'].includes(req.method) ? await readBody(req) : null;
    const body = raw && /json/.test(req.headers['content-type'] || '') && raw.length ? JSON.parse(raw) : raw?.toString('latin1');
    log.push({ method: req.method, path: path + u.search, body });

    if (faults.hold && path === '/api/v3/release') await faults.hold;

    /* ---- Radarr ---- */
    const one = /^\/api\/v3\/movie\/(\d+)$/.exec(path);
    if (one) return movies.has(+one[1]) ? J(res, movies.get(+one[1])) : J(res, {}, 404);
    if (/^\/api\/v3\/command\/\d+$/.test(path)) return J(res, { status: 'completed' });
    if (path === '/api/v3/movie/lookup/imdb') {
      const f = lookup.get(u.searchParams.get('imdbId'));
      return f ? J(res, { tmdbId: f.tmdbId, imdbId: f.imdbId, title: f.title, originalTitle: f.originalTitle || f.title, year: f.year }) : J(res, {}, 404);
    }
    if (path === '/api/v3/movie' && req.method === 'GET') {
      const t = u.searchParams.get('tmdbId');
      const all = [...movies.values()];
      return J(res, t ? all.filter((m) => m.tmdbId === Number(t)) : all);
    }
    if (path === '/api/v3/movie/lookup/tmdb') {
      const f = films.find((x) => x.tmdbId === Number(u.searchParams.get('tmdbId')));
      return f ? J(res, { tmdbId: f.tmdbId, title: f.title, year: f.year }) : J(res, {}, 404);
    }
    if (path === '/api/v3/movie/editor') { for (const id of body.movieIds) movies.get(id).monitored = body.monitored; return J(res, [], 202); }
    if (path.startsWith('/api/v3/qualityprofile/')) return J(res, { items: [
      { quality: { name: 'DVD' }, allowed: false, items: [] }, { quality: { name: 'Bluray-720p' }, allowed: true, items: [] },
      { name: 'WEB 1080p', allowed: true, items: [{ quality: { name: 'WEBDL-1080p' } }] }, { quality: { name: 'Bluray-1080p' }, allowed: true, items: [] },
      { quality: { name: 'Bluray-2160p' }, allowed: false, items: [] }] });
    if (path === '/api/v3/movie' && req.method === 'POST') return J(res, add(lookup.get(body.imdbId) || films.find((f) => f.tmdbId === body.tmdbId) || body), 201);
    if (path === '/api/v3/queue/details') {
      const only = u.searchParams.get('movieIds');
      return J(res, only ? queue.filter((q) => q.movieId === Number(only)) : queue);
    }
    if (path.startsWith('/api/v3/queue/') && req.method === 'DELETE') {
      const i = queue.findIndex((q) => q.id === Number(path.split('/').pop()));
      if (i >= 0) queue.splice(i, 1);
      return J(res, {});
    }
    if (path === '/api/v3/history/movie') return J(res, []);
    if (path === '/api/v3/release' && req.method === 'GET') {
      const m = movies.get(Number(u.searchParams.get('movieId')));
      faults.forgotten = false;
      return J(res, m ? releaseList(m) : []);
    }
    if (path === '/api/v3/release' && req.method === 'POST') {
      for (const m of faults.forgotten ? [] : movies.values()) {
        const r = releaseList(m).find((x) => x.guid === body.guid);
        if (!r) continue;
        const movieId = r.mappedMovieId ?? body.movieId;
        if (!movieId) return J(res, { message: 'Unable to find matching movie, will need to be manually provided' }, 404);
        startDownload(movieId, r);
        return J(res, body);
      }
      return J(res, { message: "Couldn't find requested release in cache, try searching again" }, 404);
    }
    if (path === '/api/v3/release/push') return J(res, [{ errorMessage: 'Unable to parse' }], 400);
    if (path === '/api/v3/manualimport') {
      const folder = u.searchParams.get('folder');
      return J(res, [{ path: `${folder}/film.mkv`, size: 8e9, quality: { quality: { id: 7, name: 'Bluray-1080p' } }, languages: [{ id: 2, name: 'French' }] }]);
    }
    if (path === '/api/v3/command') {
      if (body?.name === 'ManualImport' && !faults.refuseImports) for (const f of body.files) { const m = movies.get(f.movieId); if (m) { m.hasFile = true; m.movieFile = { id: nextId++, path: f.path, size: 8e9 }; } }
      return J(res, { id: nextId++ }, 201);
    }

    /* ---- Prowlarr ---- */
    if (path === '/api/v1/search') {
      const words = (u.searchParams.get('query') || '').toLowerCase().split(/\W+/).filter(Boolean);
      const hits = prowlarr.filter((r) => { const t = r.title.toLowerCase(); return words.every((w) => t.includes(w)); });
      return J(res, hits.map((r, i) => ({ guid: `pw-${i}`, indexer: 'MockIndexer', indexerId: 1, protocol: 'torrent', size: 8e9, seeders: 5,
        downloadUrl: `http://${req.headers.host}/dl/${r.dead ? 'dead' : 'ok'}-${i}`, ...r })));
    }
    if (path === '/api/v1/indexerstatus' || path === '/api/v1/indexer') return J(res, []);
    if (path.startsWith('/dl/')) {
      if (path.includes('dead')) return J(res, {}, 500);
      res.writeHead(200, { 'content-type': 'application/x-bittorrent' });
      return res.end('d8:announce11:http://mock4:infod4:name4:filmee');
    }

    /* ---- qBittorrent ---- */
    if (path === '/api/v2/auth/login') { res.writeHead(204, { 'set-cookie': 'QBT_SID_7900=mock; path=/' }); return res.end(); }
    if (path === '/api/v2/torrents/add') {
      const tags = /films-import,films-movie-\d+/.exec(body || '')?.[0] || '';
      if (torrents.some((t) => t.hash === INFO_HASH)) return J(res, {}, 409);
      torrents.push({ hash: `hash${torrents.length}`, name: 'film', tags, progress: 0, state: 'downloading', eta: 1800, size: 8e9, content_path: '/data/torrents/films/film' });
      return J(res, { success_count: 1 }, 202);
    }
    if (path === '/api/v2/torrents/info') {
      const tag = u.searchParams.get('tag');
      return J(res, tag ? torrents.filter((t) => t.tags.split(',').includes(tag)) : torrents);
    }
    if (path === '/api/v2/torrents/delete') {
      const hashes = new URLSearchParams(body).get('hashes').split('|');
      for (const h of hashes) { const i = torrents.findIndex((t) => t.hash === h); if (i >= 0) torrents.splice(i, 1); }
      res.writeHead(200); return res.end();
    }
    if (path === '/api/v2/torrents/addTags') {
      const p = new URLSearchParams(body);
      for (const t of torrents) if (p.get('hashes') === t.hash) t.tags = [t.tags, p.get('tags')].filter(Boolean).join(',');
      res.writeHead(200); return res.end();
    }
    if (path === '/api/v2/torrents/removeTags') {
      const p = new URLSearchParams(body);
      for (const t of torrents) if (p.get('hashes') === t.hash) t.tags = t.tags.split(',').filter((x) => x !== p.get('tags')).join(',');
      res.writeHead(200); return res.end();
    }
    if (path.startsWith('/api/v2/')) { res.writeHead(200); return res.end(); }
    return J(res, { message: 'not mocked: ' + path }, 404);
  }

  const server = createServer((req, res) => handler(req, res).catch((e) => J(res, { message: e.message }, 500)));
  return {
    movies, queue, torrents, log, faults,
    listen: (port = 0) => new Promise((ok) => server.listen(port, '127.0.0.1', () => ok(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((ok) => { if (timer) clearInterval(timer); server.close(ok); server.closeAllConnections?.(); })
  };
}
