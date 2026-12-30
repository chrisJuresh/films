import { json, error } from '@sveltejs/kit';
import { restoreStatus, setStatus, STATUSES } from '$lib/server/db.js';

// { id_tspdt, kind, on }                       set or clear one status
// { id_tspdt, restore: { status, lb_state } }  put it back as it was (Undo)
export async function POST({ request, locals }) {
  const { id_tspdt, kind, on, restore } = await request.json().catch(() => ({}));
  if (!Number.isSafeInteger(id_tspdt)) throw error(400, 'A film id is required.');
  if (restore) {
    const status = STATUSES.includes(restore.status) ? restore.status : null;
    const lb_state = ['watched', 'unwatched'].includes(restore.lb_state) ? restore.lb_state : null;
    return json(restoreStatus(locals.user, id_tspdt, { status, lb_state }));
  }
  if (!STATUSES.includes(kind)) throw error(400, 'Unknown status.');
  return json(setStatus(locals.user, id_tspdt, kind, !!on));
}
