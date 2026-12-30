// The catalogue's named lists and its filters, as they appear in the URL.
import { colourLabel } from './util.js';

export const LISTS = [
  { key: 'all', label: 'All films', icon: 'film', params: {} },
  { key: 'watchlist', label: 'Watchlist', icon: 'heart', params: { status: 'watchlist' }, empty: 'Use the heart on any film to save it for later.' },
  { key: 'seen', label: 'Seen', icon: 'check', params: { status: 'seen' }, empty: 'Tick films off as you watch them, or import your history from Letterboxd.' },
  { key: 'rewatch', label: 'Rewatch', icon: 'rotate', params: { status: 'rewatch' }, empty: 'Films you’ve seen and want to see again. Mark one as seen, then press Rewatch.' },
  { key: 'unfinished', label: 'Unfinished', icon: 'hourglass', params: { status: 'unfinished' }, empty: 'Films you started and mean to come back to.' }
];
export const LIBRARY = { key: 'library', label: 'Ready to watch', icon: 'play', params: { library: 'downloaded' }, empty: 'Films you download appear here when they’re ready.' };

const FILTERS = ['q', 'new', 'added', 'decade', 'genre', 'country', 'colour', 'maxage'];
export const values = (params, key) => (params.get(key) || '').split(',').filter(Boolean);

export const currentList = (params) => (params.get('library') === 'downloaded' ? LIBRARY
  : LISTS.find((l) => l.params.status && l.params.status === params.get('status')) || LISTS[0]);

/** The catalogue URL for these params, e.g. "/?status=seen&sort=year". */
export const listHref = (params) => { const s = new URLSearchParams(params).toString(); return s ? `/?${s}` : '/'; };

/** A list with nothing filtered out, keeping only the chosen order. */
export function openList(list, params) {
  const next = new URLSearchParams(list.params);
  for (const k of ['sort', 'order']) if (params.get(k)) next.set(k, params.get(k));
  return listHref(next);
}

/** Copy of `params` with changes applied; empty values are removed. */
export function withParams(params, patch) {
  const next = new URLSearchParams(params);
  for (const [k, v] of Object.entries(patch)) {
    const s = Array.isArray(v) ? v.join(',') : String(v ?? '');
    if (s) next.set(k, s); else next.delete(k);
  }
  return next;
}
export const clearFilters = (params) => withParams(params, Object.fromEntries(FILTERS.map((k) => [k, ''])));

export const ageLabel = (age) => (age >= 18 ? 'Any age' : age <= 0 ? 'Suitable for everyone' : `Suitable up to age ${age}`);

/** Every filter in use, each with the params that would remove it. */
export function activeFilters(params, latestEdition) {
  const chips = [];
  const one = (key, label) => params.get(key) && chips.push({ key, label, without: withParams(params, { [key]: '' }) });
  const many = (key, label) => values(params, key).forEach((v) =>
    chips.push({ key: `${key}:${v}`, label: label(v), without: withParams(params, { [key]: values(params, key).filter((x) => x !== v) }) }));
  one('q', `“${params.get('q')}”`);
  one('new', `New in ${latestEdition}`);
  one('added', 'Added by you');
  many('decade', (v) => `${v}s`);
  many('genre', (v) => v);
  many('country', (v) => v);
  many('colour', colourLabel);
  if (params.get('maxage')) one('maxage', ageLabel(+params.get('maxage')));
  return chips;
}
