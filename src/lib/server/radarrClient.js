// Radarr API v3 client. `settings` = { baseUrl: URL, apiKey, rootFolderPath, qualityProfileId }.

export class RadarrError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'RadarrError';
    this.status = status;
  }
}

const seconds = (t) => {                             // "1.02:03:04" / "00:21:14" -> seconds
  const m = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)/.exec(t || '');
  return m ? (+m[1] || 0) * 86400 + +m[2] * 3600 + +m[3] * 60 + +m[4] : null;
};

export function createRadarr(settings, fetchImpl = globalThis.fetch) {
  let changes = 0;                                   // how many times we have changed something in Radarr
  async function request(path, options = {}) {
    if (!options.method) return send(path, options);
    changes++;                                       // before and after, so nothing read meanwhile is trusted
    try { return await send(path, options); } finally { changes++; }
  }
  async function send(path, { method = 'GET', body, timeout = 20_000 }) {
    let res, text;
    try {
      res = await fetchImpl(new URL(`api/v3/${path}`, settings.baseUrl), {
        method,
        signal: AbortSignal.timeout(timeout),
        headers: { accept: 'application/json', 'X-Api-Key': settings.apiKey, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      text = await res.text();
    } catch (cause) {
      if (cause?.name === 'TimeoutError' || cause?.name === 'AbortError') throw new RadarrError('Radarr did not respond in time.', 504);
      throw new RadarrError('Could not connect to Radarr.');
    }
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { if (res.ok) throw new RadarrError('Radarr returned an invalid response.'); }
    if (res.ok) return data ?? {};
    if (res.status === 401 || res.status === 403) throw new RadarrError('Radarr rejected the configured API key.');
    const detail = (Array.isArray(data) ? data[0]?.errorMessage : data?.message) || `Radarr returned HTTP ${res.status}.`;
    throw new RadarrError(detail, res.status === 404 ? 404 : 502);
  }
  const list = async (path, opts) => { const d = await request(path, opts); return Array.isArray(d) ? d : []; };

  const byImdb = (imdbId) => /^tt\d{7,10}$/i.test(imdbId || '');

  // Radarr can only list its whole library at once, several MB of it. Keep the few
  // facts we use, until they are `maxAge` old or we change something.
  let known = null;                                  // { at, changes, movies: a promise }
  function movies(maxAge = 45_000) {
    if (known && known.changes === changes && Date.now() - known.at < maxAge) return known.movies;
    const mine = known = { at: Date.now(), changes, movies: list('movie').then((all) => all.map(
      ({ id, imdbId, tmdbId, hasFile, monitored, added, sizeOnDisk, qualityProfileId, originalLanguage, movieFile: f }) => ({ id, imdbId, tmdbId, hasFile, monitored, added,
        sizeOnDisk, ours: qualityProfileId === settings.qualityProfileId, language: originalLanguage?.name || null, movieFile: f && { path: f.path, size: f.size, dateAdded: f.dateAdded } }))) };
    mine.movies.catch(() => { if (known === mine) known = null; });
    return mine.movies;
  }

  return {
    /** Every film in the library: [{ id, imdbId, tmdbId, hasFile, monitored, added, sizeOnDisk, ours, language, movieFile }].
     *  `ours`: it has the quality profile this app gives films, so it wasn't added to a shared Radarr by something else.
     *  `language`: the one it was made in, in English ("Japanese"). */
    movies,

    /** The library entry for a film, or null. */
    async find({ tmdbId, imdbId }) {
      if (tmdbId) {
        const m = (await list(`movie?tmdbId=${tmdbId}`))[0];
        if (m && (!imdbId || !m.imdbId || m.imdbId === imdbId)) return m;
      }
      const entry = byImdb(imdbId) && (await movies()).find((m) => m.imdbId === imdbId);
      if (!entry) return null;
      try { return await request(`movie/${entry.id}`); } catch (e) { if (e.status === 404) return null; throw e; }
    },

    movie: (id) => request(`movie/${id}`),

    /** Find the film in the library or add it, and make sure Radarr is looking for it. */
    async ensure({ tmdbId, imdbId }) {
      if (!tmdbId && !byImdb(imdbId)) throw new RadarrError('This film has no IMDb or TMDB id, so Radarr can’t look it up.', 422);
      let found = null;
      try {
        found = await request(byImdb(imdbId) ? `movie/lookup/imdb?imdbId=${imdbId}` : `movie/lookup/tmdb?tmdbId=${tmdbId}`);
      } catch (e) { if (e.status !== 404) throw e; }
      if (!found?.tmdbId) throw new RadarrError('Radarr doesn’t know this film.', 422);
      const existing = (await list(`movie?tmdbId=${found.tmdbId}`))[0];
      if (existing) {
        if (!existing.monitored && !existing.hasFile) await this.setMonitored(existing.id, true);
        return existing;
      }
      return request('movie', { method: 'POST', body: {
        ...found, qualityProfileId: settings.qualityProfileId, rootFolderPath: settings.rootFolderPath,
        monitored: true, minimumAvailability: 'released', addOptions: { ...(found.addOptions || {}), searchForMovie: false }
      } });
    },

    setMonitored: (movieId, monitored) =>
      request('movie/editor', { method: 'PUT', body: { movieIds: [movieId], monitored } }),

    /** Vertical resolutions the quality profile accepts, best last. Empty if unknown. */
    async wantedResolutions(resolution) {
      const profile = await request(`qualityprofile/${settings.qualityProfileId}`);
      const names = (profile.items || []).filter((i) => i.allowed).flatMap((i) => (i.items?.length ? i.items : [i]).map((q) => q.quality?.name));
      return [...new Set(names.map(resolution).filter(Boolean))];
    },

    /** Search every indexer for a film. Slow: it waits for all of them. */
    async releases(movieId) {
      return (await list(`release?movieId=${movieId}`, { timeout: 120_000 })).map((r) => ({
        source: 'radarr', guid: r.guid, indexerId: r.indexerId, indexer: r.indexer || null, title: r.title,
        quality: r.quality?.quality?.name || null, size: Number(r.size) || null, seeders: r.seeders ?? null,
        languages: (r.languages || []).map((l) => l.name).filter((n) => n && n !== 'Unknown'),
        rejections: r.rejections || [], movieId: r.mappedMovieId ?? null
      }));
    },

    /** Download a release for a film. Naming the movie is what makes this work for
     *  releases whose title Radarr can't match by itself; Radarr then also imports
     *  the finished file on its own. */
    grab: ({ guid, indexerId }, movieId) => request('release', { method: 'POST', body: { guid, indexerId, movieId }, timeout: 60_000 }),

    /** Hand Radarr a release it didn't find itself. It must match by title and year. */
    async push(release) {
      const res = await request('release/push', { method: 'POST', body: {
        title: release.title, downloadUrl: release.downloadUrl || release.magnetUrl, protocol: 'Torrent',
        publishDate: release.publishDate || new Date().toISOString(), indexer: release.indexer || undefined
      } });
      const row = (Array.isArray(res) ? res[0] : res) || {};
      // HTTP 200 only means "understood": nothing downloads unless it is also mapped and approved.
      if (!(row.mappedMovieId ?? row.movieId) || row.approved === false) {
        throw new RadarrError(row.rejections?.[0] || 'Radarr could not match that release to the film.', 422);
      }
    },

    /** Active downloads: for one movie, or all of them. */
    async queue(movieId = null) {
      const items = await list(movieId ? `queue/details?movieIds=${movieId}` : 'queue/details');
      return items.filter((q) => movieId == null || q.movieId === movieId).map((q) => {
        const size = Number(q.size) || 0;
        const notes = (q.statusMessages || []).flatMap((m) => m.messages || []);
        return {
          id: q.id, movieId: q.movieId,
          progress: size ? Math.max(0, Math.min(100, Math.floor((1 - (Number(q.sizeleft) || 0) / size) * 100))) : null,
          importing: /^import/i.test(q.trackedDownloadState || ''),
          failed: q.trackedDownloadStatus === 'error' || /blocked|failed/i.test(q.trackedDownloadState || ''),
          eta: seconds(q.timeleft), quality: q.quality?.quality?.name || null, size: size || null,
          message: q.errorMessage || notes.join(' ') || null
        };
      });
    },

    removeFromQueue: (id) => request(`queue/${id}?removeFromClient=true&blocklist=false`, { method: 'DELETE' }),

    /** Hashes of the torrents Radarr fetched for a movie. */
    async downloadHashes(movieId) {
      return [...new Set((await list(`history/movie?movieId=${movieId}`)).map((h) => h.downloadId?.toLowerCase()).filter(Boolean))];
    },

    /** Import a finished download into a specific movie, whatever it is called. Returns
     *  the command to wait for with commandDone(). */
    async importInto(movieId, contentPath) {
      const scan = async (folder) => (await list(`manualimport?folder=${encodeURIComponent(folder)}&filterExistingFiles=false`, { timeout: 60_000 }))
        .filter((x) => x.path && Number(x.size) > 0);
      let files = await scan(contentPath);
      if (!files.length) {
        // A single-file torrent: scan its folder, but keep only that file so a
        // neighbouring download is never imported by mistake.
        const cut = contentPath.replace(/\/+$/, '').lastIndexOf('/');
        files = (await scan(contentPath.slice(0, cut))).filter((f) => f.path === contentPath);
      }
      const feature = files.sort((a, b) => Number(b.size) - Number(a.size))[0];
      if (!feature) throw new RadarrError('No importable file found in the download.', 422);
      const command = await request('command', { method: 'POST', body: {
        name: 'ManualImport', importMode: 'copy',      // hard-links, so the torrent keeps seeding
        files: [{ path: feature.path, movieId, quality: feature.quality || { quality: { id: 0, name: 'Unknown' } },
          languages: feature.languages || [{ id: 0, name: 'Unknown' }], releaseGroup: feature.releaseGroup || '' }]
      } });
      return command.id;
    },
    async commandDone(id) {
      return /completed|failed|aborted|cancelled|orphaned/i.test((await request(`command/${id}`)).status || '');
    }
  };
}
