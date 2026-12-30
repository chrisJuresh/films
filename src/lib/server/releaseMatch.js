// Is this release the film we asked for?
//
// Radarr answers that by parsing the release name, which fails when a title
// contains a number that looks like a resolution or a year ("Jeanne Dielman,
// 23, quai du Commerce, 1080 Bruxelles", "2001: A Space Odyssey") or when TMDB
// and the release disagree on the year. We know the title already, so instead of
// parsing we check whether the release name starts with it.
import { fold } from '../util.js';

const ARTICLE = /^(the|a|an|le|la|les|l|un|une|il|lo|el|los|las|der|die|das|ein|eine) /;
const words = (s) => fold(s).replace(ARTICLE, '').split(' ').filter(Boolean);
const startsWith = (list, prefix) => prefix.every((w, i) => list[i] === w);

const SET = /\b(19|20)\d\d ?- ?(19|20)\d\d\b|\b(trilogy|quadrilogy|box ?set|filmography)\b/i;

/** 'full' when a release carries the film's whole title, 'short' for a shortened one
 *  ("Jeanne Dielman 1975"), or null. film: { titles: string[], years: number[] } */
export function matchRelease(name, { titles, years }) {
  if (SET.test(name.replace(/[._]/g, ' ')) && !titles.some((t) => SET.test(t))) return null;      // several films in one
  const wanted = new Set(years.filter(Boolean).map(String));
  const wantedTitles = titles.map(words).filter((t) => t.length);
  // "Three Colours" is a series, not a short name for "Three Colours: Red".
  const series = new Set(titles.filter((t) => t.includes(':')).map((t) => words(t.split(':')[0]).join(' ')));
  let best = null;
  // A release may carry two titles: "Le.Mepris.AKA.Contempt.1963…"
  fold(name).split(/ aka /).forEach((part, i, parts) => {
    const rel = words(i < parts.length - 1 ? `${part} ${/\b(18|19|20)\d\d\b.*$/.exec(parts.at(-1))?.[0] || ''}` : part);
    rel.forEach((w, at) => {
      if (!at || !wanted.has(w)) return;
      const got = rel.slice(0, at);
      for (const full of wantedTitles) {
        if (!startsWith(full, got)) continue;          // a longer title is another film
        if (got.length === full.length) best = 'full';
        else if (got.length >= 2 && !series.has(got.join(' '))) best ??= 'short';
      }
    });
  });
  return best;
}

const RES = /\b(2160|1080|720|576|480)[pi]\b|\b(4k|uhd)\b/i;

/** Vertical resolution from "Bluray-1080p" or a full release name; 0 if unknown. */
export function resolution(text) {
  // The last hit: "…1080.Bruxelles.1975.720p…" is a 720p release.
  const hits = [...String(text || '').matchAll(new RegExp(RES, 'gi'))];
  const m = hits.at(-1);
  if (m) return m[1] ? Number(m[1]) : 2160;
  return /dvd|sdtv|xvid/i.test(text || '') ? 480 : 0;
}
