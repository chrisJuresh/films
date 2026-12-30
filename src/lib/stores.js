import { writable, get } from 'svelte/store';

/* ---- toasts ----
   toast('Saved.')  ·  toast('Removed.', 'info', { undo: () => … })
   A toast with a `key` replaces the previous one with that key, so quick
   repeated actions don't pile up. */
export const toasts = writable([]);
let nextId = 0;
export function toast(message, type = 'info', { undo = null, key = null, ttl = undo ? 7000 : type === 'error' ? 7000 : 3800 } = {}) {
  const t = { id: ++nextId, message, type, undo, key };
  toasts.update((all) => [...all.filter((x) => !key || x.key !== key), t].slice(-3));
  setTimeout(() => dismissToast(t.id), ttl);
}
export const dismissToast = (id) => toasts.update((all) => all.filter((x) => x.id !== id));

/* ---- "are you sure?" ----
   if (await confirmAction({ title, body, action: 'Delete' })) … */
export const confirmation = writable(null);
export function confirmAction({ title, body = '', action = 'Continue', cancel = 'Keep it', danger = true }) {
  get(confirmation)?.resolve(false);
  return new Promise((resolve) => {
    confirmation.set({ title, body, action, cancel, danger, resolve: (ok) => { confirmation.set(null); resolve(ok); } });
  });
}

/* The sidebar's list counts, kept in step with every status change. */
export const counts = writable({ watchlist: 0, seen: 0, rewatch: 0, unfinished: 0 });

/* The catalogue view someone was last looking at, for "back" links: { href, label }. */
export const lastList = writable({ href: '/', label: 'All films' });

/** This account watches and saves compressed copies instead of originals. Set by the root layout. */
export const compressedOnly = writable(false);
