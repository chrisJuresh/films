// Client-safe helpers (no DB / node imports).

const ARTICLES = new Set(['the', 'a', 'an', 'le', 'la', 'les', "l'", 'un', 'une', 'il', 'lo', 'i', 'gli', 'uno', 'una',
  'el', 'los', 'las', 'der', 'die', 'das', 'den', 'ein', 'eine', 'de', 'het', 'een', 'det', 'o', 'os', 'as', 'um', 'uma']);

/** "Rules of the Game, The" -> "The Rules of the Game"; a "[TV]"-style suffix stays last. */
export function displayTitle(title) {
  const m = /^(.*),\s*([\p{L}]+['’]?)(\s*[[(].*)?$/u.exec(String(title || ''));
  if (!m || !ARTICLES.has(m[2].toLowerCase().replace('’', "'"))) return title || '';
  const [, name, article, suffix = ''] = m;
  return (/['’]$/.test(article) ? article + name : `${article} ${name}`) + suffix;
}

/** "Powell, Michael & Emeric Pressburger" -> "Michael Powell & Emeric Pressburger".
 *  TSPDT inverts only the first name in a list. */
export function displayDirector(director) {
  const m = /^([^,/&]+),\s*([^/&]+?)(\s*[/&].*)?$/.exec(String(director || ''));
  const name = m ? `${m[2]} ${m[1]}${m[3] || ''}` : director || '';
  return name.replace(/\s*\/\s*/g, ', ');
}

/** "Crime-Drama" -> ["Crime", "Drama"], minding "Avant-Garde". */
export const splitList = (text) => String(text || '').split(/-(?!Garde)/).map((s) => s.trim()).filter(Boolean);

/** Lower-case, accent-free words, for matching what people type against titles. */
export function fold(text) {
  if (/^[\x00-\x7f]*$/.test(text || '')) return String(text || '').toLowerCase().replace(/['`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();   // most text needs no more
  return String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '').replace(/ø/g, 'o').replace(/ł/g, 'l').replace(/đ/g, 'd').replace(/ı/g, 'i')
    .replace(/æ/g, 'ae').replace(/œ/g, 'oe').replace(/ß/g, 'ss')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Deterministic, pleasant gradient for a typographic poster. */
export function gradientFor(title) {
  let h = 0;
  const s = String(title || 'film');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return `linear-gradient(155deg, hsl(${h} 32% 24%), hsl(${(h + 46) % 360} 40% 11%))`;
}

export function colourLabel(c) {
  return c === 'BW' ? 'Black & white' : c === 'Col' ? 'Colour' : c === 'Col-BW' ? 'Part colour' : c;
}

/** Radarr's "Bluray-1080p" / "WEBDL-1080p" -> "1080p Blu-ray" / "1080p web". */
export function qualityName(q) {
  const [, source, size] = /^(.+?)-(\d{3,4}p)$/.exec(q || '') || [];
  if (!size) return !q || q === 'Unknown' ? '' : q;
  const name = { Bluray: 'Blu-ray', Remux: 'Blu-ray remux', WEBDL: 'web', WEBRip: 'web', HDTV: 'TV' }[source] || source;
  return `${size} ${name}`;
}

export function fileSize(bytes) {
  if (!bytes) return '';
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/* ---- folders on the PC (desktop app), as Windows, macOS or Linux paths ---- */
const trimSlash = (path) => path.replace(/(?<=.)[\\/]+$/, '');
export const parentFolder = (path) => trimSlash(String(path || '').replace(/[^\\/]*$/, ''));
export const sameFolder = (a, b) => trimSlash(a || '') === trimSlash(b || '');
/** Films saved without choosing a folder are in the app's cache, named after its identifier. */
export const inAppFolder = (path) => /[\\/]uk\.chrisj\.films\.desktop[\\/]/.test(path || '');

/** "D:\Films" -> "Films on D:", "D:\" -> "D:", "/mnt/big/films" -> "films" */
export function folderName(path) {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) || path;
  return parts.length > 1 && /^[a-z]:$/i.test(parts[0]) ? `${name} on ${parts[0].toUpperCase()}` : name;
}

/** The folders to offer again, latest first. */
export const withFolder = (folders, dir) => [dir, ...folders.filter((f) => !sameFolder(f, dir))].slice(0, 5);

/** 4210 -> "1h 10m left" */
export function timeLeft(seconds) {
  if (!(seconds > 0)) return '';
  const m = Math.ceil(seconds / 60);
  return m < 60 ? `${m} min left` : `${Math.floor(m / 60)}h ${m % 60}m left`;
}

/** When something happened: "just now", "5 minutes ago", "yesterday", then "on 3 March 2026". */
export function ago(at, now = Date.now()) {
  const minutes = Math.floor((now - at) / 60_000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  const some = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (minutes < 1) return 'just now';
  if (hours < 1) return some(minutes, 'minute');
  if (days < 1) return some(hours, 'hour');
  if (days < 14) return days === 1 ? 'yesterday' : some(days, 'day');
  return `on ${new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}`;
}

/** 14166 -> "#14,166" */
export const rankLabel = (rank) => `#${Number(rank).toLocaleString()}`;

/** How far through a film someone is, in %, or null when that isn't meaningful. */
export function watchedPercent(position, runtimeMin, duration) {
  if (!(position >= 30)) return null;
  const total = runtimeMin ? runtimeMin * 60 : duration;
  if (!(total >= 300) || position > total * 1.05) return null;
  return Math.min(100, Math.round((position / total) * 100));
}

/** Where to pick a film up again: 0 (the start) if it was barely begun or all but finished. */
export function resumeFrom(position, runtimeMin, duration) {
  const percent = watchedPercent(position, runtimeMin, duration);
  return percent != null && percent < 97 ? position : 0;
}
