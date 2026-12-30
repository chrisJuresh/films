import { filmsByIds } from '$lib/server/db.js';
import { queryFilms } from '$lib/server/catalogue.js';
import { refreshLibrary, searchingFilms } from '$lib/server/library.js';

// The page asks again every few seconds while it is open, so it needs a fresher
// copy of the library than the rest of the site does.
export async function load({ locals, depends }) {
  depends('app:library');
  await refreshLibrary(4000);
  const list = (library) => queryFilms({ library, user: locals.user, limit: 120 }).items;
  const looking = searchingFilms();
  const idle = (film) => !looking.includes(film.id_tspdt);
  return {
    searching: filmsByIds(looking, locals.user),
    downloading: list('downloading').filter(idle),
    replacing: list('replacing').filter(idle),
    waiting: list('wanted').filter(idle),
    problems: list('error').filter(idle)
  };
}
