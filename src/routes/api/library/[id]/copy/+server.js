import { askForCopy } from '$lib/server/library.js';
import { libraryAction, requireFilm } from '$lib/server/request.js';

// Compress this film next, whether or not it gets smaller (a browser may not be able to play
// the original). Progress is part of /api/library/[id].
export const POST = ({ params }) => libraryAction(() => askForCopy(requireFilm(params)));
