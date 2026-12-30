// Prowlarr client: a plain text search across every movie indexer, used when
// Radarr's own search (which insists on TMDB's year) comes back empty.
import { resolution } from './releaseMatch.js';

export function createProwlarr(settings, fetchImpl = globalThis.fetch) {
  const get = async (path, timeout = 15_000) => {
    const res = await fetchImpl(new URL(path, settings.baseUrl), { headers: { 'X-Api-Key': settings.apiKey }, signal: AbortSignal.timeout(timeout) });
    if (!res.ok) throw new Error(`Prowlarr returned HTTP ${res.status}.`);
    const body = await res.json();
    return Array.isArray(body) ? body : [];
  };
  return {
    async search(query) {
      const params = new URLSearchParams({ query, type: 'search', limit: '100', categories: '2000' });
      return (await get(`api/v1/search?${params}`, 90_000)).filter((r) => String(r.protocol || 'torrent') === 'torrent').map((r) => ({
        source: 'prowlarr', guid: r.guid, indexer: r.indexer || null, title: r.title,
        quality: resolution(r.title) ? `${resolution(r.title)}p` : null, size: Number(r.size) || null, seeders: r.seeders ?? null,
        languages: [], rejections: [], downloadUrl: r.downloadUrl || null, magnetUrl: r.magnetUrl || null, publishDate: r.publishDate || null
      }));
    },

    /** Names of indexers Prowlarr has temporarily switched off after errors. */
    async indexersDown() {
      const [status, indexers] = await Promise.all([get('api/v1/indexerstatus'), get('api/v1/indexer')]);
      const names = new Map(indexers.map((i) => [i.id, i.name]));
      return status.filter((s) => Date.parse(s.disabledTill) > Date.now()).map((s) => names.get(s.indexerId) || 'an indexer');
    }
  };
}
