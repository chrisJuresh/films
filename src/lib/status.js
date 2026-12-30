// A film's place in someone's lists, shared by the cards and the film page.
import { api } from './api.js';
import { counts, toast } from './stores.js';
import { displayTitle } from './util.js';

/** What to show for a film: { watchlist, seen, rewatch, unfinished, letterboxd }. */
export function listsOf({ status, lb_state }) {
  const letterboxd = lb_state === 'watched';
  return {
    watchlist: status === 'watchlist',
    seen: letterboxd || status === 'seen' || status === 'rewatch',
    rewatch: status === 'rewatch',
    unfinished: status === 'unfinished',
    letterboxd
  };
}

// Changes made since this tab opened, so a list restored with the Back button can
// catch up with what happened on the film page.
const changed = new Map();
export const latestStatus = (film) => ({ ...film, ...changed.get(film.id_tspdt) });

const NAMES = { watchlist: 'your watchlist', seen: 'Seen', rewatch: 'Rewatch', unfinished: 'Unfinished' };
function describe(title, kind, on, before) {
  if (!on) return kind === 'seen'
    ? `“${title}” is no longer marked as seen.${before.letterboxd ? ' Your Letterboxd page keeps the record.' : ''}`
    : `Removed “${title}” from ${NAMES[kind]}.`;
  if (kind === 'seen' && before.watchlist) return `Marked as seen, and taken off your watchlist.`;
  if (kind === 'seen' && before.unfinished) return `Moved from Unfinished to Seen.`;
  if (kind === 'unfinished' && before.watchlist) return `Moved from your watchlist to Unfinished.`;
  return null;                                       // the button itself shows it worked
}

/** Turn one list on or off for `film` (a reactive object; updated in place). */
export async function changeStatus(film, kind, on) {
  const id = film.id_tspdt;
  const before = { status: film.status ?? null, lb_state: film.lb_state ?? null };
  const send = async (body) => {
    const { counts: c, ...now } = await api('/api/status', { method: 'POST', body: { id_tspdt: id, ...body } });
    counts.set(c);
    changed.set(id, now);
    Object.assign(film, now);
  };
  try {
    await send({ kind, on });
    const message = describe(displayTitle(film.title), kind, on, listsOf(before));
    if (message) toast(message, 'info', { key: 'status', undo: () => send({ restore: before }).catch((e) => toast(e.message, 'error')) });
  } catch (e) { toast(e.message, 'error', { key: 'status' }); }
}
