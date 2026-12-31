import { chooseRelease, knownReleases, searchReleases } from '$lib/server/library.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// What the last search found: { at, searching, error, releases }. It doesn't start one.
// The links stay on the server: the page only ever sends back a release's guid.
export const GET = ({ params }) => libraryAction(() => {
  const known = knownReleases(requireFilm(params));
  return { ...known, releases: known.releases.map(({ guid, title, quality, size, seeders, languages, indexer, usable, reason }) =>
    ({ guid, title, quality, size, seeders, languages, indexer, usable, reason })) };
});

/** Search (again). Answers at once; GET says when it is done. */
export const PUT = ({ params }) => libraryAction(() => searchReleases(requireFilm(params)));

export const POST = ({ params, request }) => libraryAction(async () => {
  const { guid } = await request.json().catch(() => ({}));
  await chooseRelease(requireFilm(params), guid);
});
