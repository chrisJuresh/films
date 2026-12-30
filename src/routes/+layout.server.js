import { counts, downloadCounts, wantsCompressed } from '$lib/server/db.js';
import { getFacets } from '$lib/server/catalogue.js';
import { metaProviders } from '$lib/server/meta.js';
import { downloadsConfigured, refreshLibrary } from '$lib/server/library.js';
import { GITHUB_URL } from '$lib/server/demo.js';

export function load({ locals, depends }) {
  depends('app:library');                              // re-run when a download starts, stops or lands
  const demo = !!locals.demo;
  if (!demo) refreshLibrary();                       // in the background; this page shows the last copy
  return {
    counts: counts(locals.user),
    meta: metaProviders(),
    facets: getFacets(),
    // The demo identity is an opaque cookie id, not a person — nothing to show.
    user: demo ? null : locals.user,
    // Omitted outright in the demo (not nulled): the key itself would otherwise
    // sit in the serialised page payload describing a library that isn't here.
    ...(demo ? {} : { downloads: downloadsConfigured() ? downloadCounts() : null, compressed: wantsCompressed(locals.user) }),
    demo,
    github: GITHUB_URL
  };
}
