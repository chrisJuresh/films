// Everything that talks to the desktop app (Tauri). In a browser `isApp` is false
// and none of it runs. The site can be newer than an installed app, so commands
// added in 0.2 are only offered when `modern` says they exist.
import { writable, derived, get } from 'svelte/store';
import { api } from './api.js';
import { compressedOnly, confirmAction, toast } from './stores.js';
import { displayTitle, folderName, inAppFolder, parentFolder, sameFolder, withFolder } from './util.js';

const tauri = typeof window === 'undefined' ? null : window.__TAURI__;
export const isApp = !!tauri?.core?.invoke;
const invoke = (command, args) => tauri.core.invoke(command, args);
const reason = (e) => (typeof e === 'string' ? e : e?.message) || 'something went wrong';
export const store = (key, value) => { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch { /* private mode */ } };
export const stored = (key) => { try { return localStorage.getItem(key); } catch { return null; } };

export const RELEASES_URL = 'https://github.com/chrisJuresh/films/releases/latest';

/* ---- app version ---- */
export const appVersion = writable(null);            // { available, current, latest, url, asset_url }
export const modern = derived(appVersion, (v) => {
  const [major, minor] = String(v?.current || '0.0').split('.').map(Number);
  return major > 0 || minor >= 2;
});
export function openExternal(url) {
  return invoke(...(get(modern) ? ['open_external', { url }] : ['open_in_player', { url, prefer: 'default' }]))
    .catch((e) => toast(`Couldn’t open that link: ${reason(e)}`, 'error'));
}
export const getUpdate = () => openExternal(get(appVersion)?.asset_url || get(appVersion)?.url || RELEASES_URL);

/* ---- films saved on this PC ----
   id -> { state: 'saving' | 'saved' | 'partial' | 'failed' | 'moving', pct, path, size, error, title } */
export const saves = writable({});
const setSave = (id, patch) => saves.update((all) => ({ ...all, [id]: { ...all[id], ...patch } }));
const dropSave = (id) => saves.update((all) => { const { [id]: _, ...rest } = all; return rest; });

/** Re-read what is on disk, leaving films that are being saved or moved alone. */
export async function refreshSaves() {
  if (!isApp) return;
  const files = await invoke('local_downloads').catch(() => null);
  if (!files) return;
  saves.update((all) => {
    const next = {};
    for (const f of files) next[f.id] = { state: f.complete === false ? 'partial' : 'saved', path: f.path, size: f.size, title: f.title || null, movable: !!f.movable };
    for (const [id, s] of Object.entries(all)) {
      if (s.state === 'saving' || s.state === 'moving' || (s.state === 'failed' && next[id]?.state !== 'saved')) next[id] = s;
    }
    return next;
  });
}

export const saveFolder = writable(stored('films-save-dir') || '');   // '' = the app's own folder
/** Folders films have been saved or moved to, latest first, to pick from without browsing. */
export const recentFolders = writable(readFolders());
function readFolders() {
  try { return JSON.parse(stored('films-folders')).filter((f) => f && typeof f === 'string'); }
  catch { return [stored('films-save-dir')].filter(Boolean); }
}
const remember = (dir) => recentFolders.update((all) => {
  const next = withFolder(all, dir);
  store('films-folders', JSON.stringify(next));
  return next;
});
const placeName = (dir) => (dir ? `“${folderName(dir)}”` : 'the app’s own folder');
/** Where new films go from now on; '' for the app's own folder. */
export function setSaveFolder(dir) {
  saveFolder.set(dir);
  store('films-save-dir', dir || null);
  if (dir) remember(dir);
  toast(`New films will be saved in ${placeName(dir)}.`);
}
async function pickFolder() {
  try { return await invoke('pick_folder'); }
  catch (e) { toast(`Couldn’t open the folder picker: ${reason(e)}`, 'error'); return null; }
}
export async function chooseSaveFolder() {
  const dir = await pickFolder();
  if (dir) setSaveFolder(dir);
}

/* mpv and the downloader sign in to Cloudflare with a service token, if there is one. */
let _auth;
const auth = () => (_auth ??= api('/api/app-auth').catch(() => { _auth = undefined; return {}; }));
// They aren't signed in as anyone, so the link says which file this person wants.
async function sourceOf(id) {
  let which = '';
  if (get(compressedOnly)) {
    const now = await api(`/api/library/${id}`).catch(() => null);
    which = now?.copy?.state === 'done' || now?.state === 'unreachable' ? '?copy=1' : '?copy=soon';
  }
  return { url: new URL(`/api/source/${id}${which}`, location.origin).href, file: which === '?copy=1' ? 'copy' : 'original' };
}
/** How the file's size is spread over the film, so the app can tell how far ahead to get before
 *  playing. Without it the app assumes it's even, so it isn't worth a long wait. */
const profileOf = (id, file) => Promise.race([
  api(`/api/stream/${id}?about=${file}`).then((about) => about.profile || null).catch(() => null),
  new Promise((done) => setTimeout(done, 3000, null))
]);

/** Save a film in the usual folder, or just this one in `dir` ('' for the app's own folder). */
export async function saveToPc(film, dir) {
  const id = film.id_tspdt, title = displayTitle(film.title);
  setSave(id, { state: 'saving', pct: 0, error: null, title });
  try {
    const movePart = dir !== undefined;
    if (movePart && get(modern)) await dropPartElsewhere(id, dir);
    const { cfId, cfSecret } = await auth();
    const path = await invoke('download_to_pc', {
      url: (await sourceOf(id)).url, id, ext: 'mkv', dest: (dir ?? get(saveFolder)) || null, movePart, cfId, cfSecret,
      title: film.year ? `${title} (${film.year})` : title
    });
    setSave(id, { state: 'saved', path, error: null });
    if (dir) remember(dir);
    toast(`“${title}” is saved on this PC. It’ll play without the internet now.`, 'ok');
    refreshSaves();
  } catch (e) {
    if (reason(e) === 'cancelled') { dropSave(id); refreshSaves(); return; }
    setSave(id, { state: 'failed', error: reason(e) });
    toast(`Couldn’t save “${title}”: ${reason(e)}`, 'error');
  }
}
/** Newer apps bring an unfinished save along to another folder (`movable`). Older ones always
 *  carry on where it is, so there it has to start again. */
async function dropPartElsewhere(id, dir) {
  const part = (await invoke('local_downloads')).find((f) => f.id === id && f.complete === false);
  if (part && !part.movable && !(dir ? sameFolder(parentFolder(part.path), dir) : inAppFolder(part.path))) await invoke('cancel_download', { id });
}
export async function saveElsewhere(film) {
  const dir = await pickFolder();
  if (dir) saveToPc(film, dir);
}
export const cancelSave = (id) => invoke('cancel_download', { id })
  .then((playing) => { if (playing) toast('No longer saving this film. It goes on playing.'); })
  .catch((e) => toast(`Couldn’t stop it: ${reason(e)}`, 'error'));
/** Delete a saved film, after asking. Anything half-saved goes without a question. */
export async function removeSave(id, title) {
  const whole = get(saves)[id]?.state === 'saved';
  if (whole) {
    const server = await api(`/api/library/${id}`).then((s) => s.state).catch(() => 'unreachable');
    const body = server === 'ready' ? 'It stays in your library on the server, so you can still stream it or save it again.'
      : server === 'unreachable' ? 'The server can’t be reached to check whether it has this film too, so this may be your only copy.'
      : 'It isn’t in your library on the server, so this is your only copy.';
    if (!await confirmAction({ title: `Delete “${title}” from this PC?`, body, action: 'Delete' })) return;
  }
  try { await invoke(whole ? 'delete_local_file' : 'cancel_download', { id }); dropSave(id); toast('Deleted from this PC.', 'ok'); }
  catch (e) { toast(`Couldn’t delete it: ${reason(e)}`, 'error'); }
}
/** Move a saved film to `destDir`, or to a folder picked now. */
export async function moveSave(id, destDir = null) {
  destDir ||= await pickFolder();
  if (!destDir) return;
  setSave(id, { state: 'moving', pct: 0 });
  try {
    const path = await invoke('move_local_file', { id, destDir });
    setSave(id, { state: 'saved', path });
    remember(destDir);
    toast(`Moved to ${placeName(destDir)}.`, 'ok');
  } catch (e) {
    setSave(id, { state: 'saved' });
    toast(`Couldn’t move it: ${reason(e)}`, 'error');
  }
}
/** Menu items that move a saved film: one per folder in `folders` it isn't in, and any other. */
export const moveItems = (id, path, folders) => [
  ...folders.filter((dir) => !sameFolder(dir, parentFolder(path))).map((dir) => ({ label: `Move to ${folderName(dir)}`, hint: dir, icon: 'folder', act: () => moveSave(id, dir) })),
  { label: 'Move to another folder…', icon: 'external', act: () => moveSave(id) }
];
/** Tell the app what its older saves are called, for its offline page. */
async function nameSaves() {
  const ids = Object.entries(get(saves)).filter(([, s]) => !s.title).map(([id]) => id);
  if (!ids.length || !get(modern)) return;
  const titles = {};
  for (const f of await api(`/api/films/by-id?ids=${ids.join(',')}`)) titles[f.id_tspdt] = displayTitle(f.title) + (f.year ? ` (${f.year})` : '');
  await invoke('name_local_files', { titles });
}
export const showInFolder = (path) => invoke('reveal_file', { path }).catch((e) => toast(`Couldn’t open the folder: ${reason(e)}`, 'error'));
/** Open the folder new films go to. The app can only open its own folder or show a file
 *  in its folder, so for any other show a film that's in it, or failing that the folder itself. */
export function openSaveFolder() {
  const dir = get(saveFolder);
  if (!dir) return invoke('open_downloads_dir').catch((e) => toast(`Couldn’t open the folder: ${reason(e)}`, 'error'));
  const inside = Object.values(get(saves)).find((s) => s.state === 'saved' && s.path && sameFolder(parentFolder(s.path), dir));
  return invoke('reveal_file', { path: inside?.path || dir })
    .catch(() => toast(`Couldn’t open ${placeName(dir)}. Is its drive connected?`, 'error'));
}

/* ---- playing ---- */
export const hasMpv = writable(true);                // until we know otherwise
export const shares = writable(false);               // watching and saving a film is one download (app 0.4)
/** Play in mpv (or the PC's default player), from the saved copy when there is one. */
export async function playInApp(film, { player = get(hasMpv) ? 'mpv' : 'default', resume = 0 } = {}) {
  const saved = get(saves)[film.id_tspdt];
  const local = saved?.state === 'saved' && saved.path;
  toast(`Opening in ${player === 'mpv' ? 'mpv' : 'your default player'}…`, 'ok');
  try {
    let source = { url: local }, signIn = {}, profile = null;
    if (!local) {
      source = await sourceOf(film.id_tspdt);
      [signIn, profile] = await Promise.all([auth(), get(shares) ? profileOf(film.id_tspdt, source.file) : null]);
    }
    await invoke('open_in_player', {
      url: source.url, title: displayTitle(film.title), prefer: player, filmId: film.id_tspdt, resume, profile,
      cfId: signIn.cfId, cfSecret: signIn.cfSecret
    });
  } catch (e) { toast(reason(e), 'error'); }
}

/* Where mpv stopped, for the film page: { id, position, finished }. */
export const lastPlayed = writable(null);

/* ---- start-up, once, from the root layout ---- */
let started = false;
export function startDesktop() {
  if (!isApp || started) return;
  started = true;
  invoke('player_info').then((p) => { hasMpv.set(!!p?.mpv); shares.set(!!p?.shares); }).catch(() => {});
  Promise.all([invoke('check_update').then((v) => appVersion.set(v)), refreshSaves()]).then(nameSaves).catch(() => {});
  const percent = (d) => (d.total ? Math.round((d.received / d.total) * 100) : 0);
  tauri.event?.listen('films-download-progress', ({ payload: d }) => {
    if (!d) return;
    // Mostly the promise in saveToPc() settles this; after a page reload only the events remain.
    if (d.error === 'cancelled') dropSave(d.id);
    else if (d.error) setSave(d.id, { state: 'failed', error: d.error });
    else setSave(d.id, { state: d.done ? 'saved' : 'saving', pct: percent(d) });
    if (d.done || d.error) refreshSaves();
  });
  tauri.event?.listen('films-move-progress', ({ payload: d }) => {
    if (d && !d.done && !d.error) setSave(d.id, { state: 'moving', pct: percent(d) });
  });
  tauri.event?.listen('mpv-progress', async ({ payload: d }) => {
    refreshSaves();                                  // watching a half-saved film gets more of it
    if (!d?.id || !(d.finished || d.position > 0)) return;
    try {
      if (d.finished) await api(`/api/playback/${d.id}`, { method: 'DELETE' });
      else await api(`/api/playback/${d.id}`, { method: 'POST', body: { position: d.position } });
      lastPlayed.set({ id: d.id, position: d.finished ? 0 : d.position, finished: !!d.finished });
    } catch { /* the position is a convenience; try again next time */ }
  });
  // Links that would open a new tab need the PC's browser: the app has no tabs.
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[target="_blank"], a[href^="magnet:"]');
    if (!a) return;
    e.preventDefault();
    openExternal(a.href);
  });
}
