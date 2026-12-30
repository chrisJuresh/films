// Identity for per-user state (watchlist / seen) comes from Cloudflare Access.
// Access authenticates every request at the edge and injects the signed-in
// user's email as a request header on everything it proxies through the tunnel.
//
// Trust model: this app is reachable ONLY through the Access-gated tunnel — the
// container's port is not published to the LAN (see deploy/compose.yaml) — so
// the header cannot be set by an outside client. When Access is not in front
// (local dev, or the loopback health check), there is no header and everyone
// shares a single 'local' identity, which is the old shared behaviour.
//
// The public demo has no Access in front of it, so it takes the other branch:
// an anonymous per-visitor cookie identity, and the acquisition/playback routes
// refused outright. See lib/server/demo.js.
import { error } from '@sveltejs/kit';
import { isDemo, demoUser, demoRefusal } from '$lib/server/demo.js';
import { downloadsConfigured } from '$lib/server/library.js';
import { warmUp } from '$lib/server/catalogue.js';

/** Read the catalogue before the first visitor has to wait for it, and connect to the
 *  download stack, so finished downloads are filed even if nobody visits. */
export function init() {
  try { warmUp(); } catch (e) { console.error(e.message); }   // no database yet: every page will say so
  if (!isDemo()) downloadsConfigured();
}

export async function handle({ event, resolve }) {
  if (isDemo()) {
    // Refuse the home-server-only routes, and the writes to shared state, before
    // anything else runs — so the demo genuinely lacks them rather than merely
    // lacking (or greying out) the buttons.
    // By route, not by URL: "/api/str%65am/1" reaches the same route as "/api/stream/1".
    const refused = demoRefusal(event.route.id || event.url.pathname, event.request.method);
    if (refused) error(refused.status, refused.message);
    event.locals.demo = true;
    event.locals.user = demoUser(event.cookies);
    return resolve(event);
  }

  const email = event.request.headers.get('cf-access-authenticated-user-email');
  event.locals.demo = false;
  event.locals.user = (email || process.env.TSPDT_DEFAULT_USER || 'local').trim().toLowerCase();
  return resolve(event);
}
