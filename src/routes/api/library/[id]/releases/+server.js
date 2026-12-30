import { chooseRelease, findReleases } from '$lib/server/library.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// The links stay on the server: the page only ever sends back a release's guid.
export const GET = ({ params }) => libraryAction(async () => ({
  releases: (await findReleases(requireFilm(params))).slice(0, 80).map(({ guid, title, quality, size, seeders, languages, indexer, usable, reason }) =>
    ({ guid, title, quality, size, seeders, languages, indexer, usable, reason }))
}));

export const POST = ({ params, request }) => libraryAction(async () => {
  const { guid } = await request.json().catch(() => ({}));
  await chooseRelease(requireFilm(params), guid);
});
