<script>
  import { onMount } from 'svelte';
  import { invalidate } from '$app/navigation';
  import FilmRow from '$lib/components/FilmRow.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import Menu from '$lib/components/Menu.svelte';
  import { api } from '$lib/api.js';
  import { confirmAction, toast } from '$lib/stores.js';
  import { displayTitle, fileSize, folderName, inAppFolder, parentFolder, resumeFrom, sameFolder } from '$lib/util.js';
  import { cancelSave, chooseSaveFolder, hasMpv, isApp, lastPlayed, modern, moveItems, openSaveFolder, playInApp, recentFolders, refreshSaves, removeSave, saveFolder, saves, saveToPc, setSaveFolder, shares, showInFolder } from '$lib/desktop.js';

  let { data } = $props();
  let findPosters = $derived(!!data.meta.tmdb);
  let ready = $derived(data.downloads?.downloaded || 0);

  /* ---- films on their way to the library ---- */
  let ending = $state(null);
  async function stop(film, { looking = false, replacing = false } = {}) {
    if (!looking && !await confirmAction({ title: replacing ? 'Cancel the replacement?' : 'Cancel this download?', body: replacing ? `You keep the copy of “${displayTitle(film.title)}” you already have.` : `“${displayTitle(film.title)}” will stop, and what’s been downloaded so far will be thrown away.`, action: 'Cancel download', cancel: 'Keep downloading' })) return;
    ending = film.id_tspdt;
    try {
      await api(`/api/library/${film.id_tspdt}`, { method: 'DELETE' });
      await invalidate('app:library');
      toast(looking ? 'No longer looking for this film.' : 'Download cancelled.');
    } catch (e) { toast(e.message, 'error'); }
    finally { ending = null; }
  }

  /* ---- compressed copies ---- */
  let packing = $derived(data.compressing);
  async function tryAgain(id) {
    try { await api(`/api/library/${id}/copy`, { method: 'POST' }); await invalidate('app:library'); toast('It will be compressed next.'); }
    catch (e) { toast(e.message, 'error'); }
  }

  /* ---- films saved on this PC (desktop app) ---- */
  const ORDER = ['saving', 'moving', 'failed', 'partial', 'saved'];
  let films = $state({});                            // id -> catalogue row, or null if it has none
  let local = $derived(Object.entries($saves).map(([id, s]) => ({ id: +id, ...s, film: films[id] }))
    .sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || (a.film?.title || '').localeCompare(b.film?.title || '')));
  let localBytes = $derived(local.reduce((n, s) => n + (s.state === 'saved' ? s.size || 0 : 0), 0));
  $effect(() => {
    const missing = Object.keys($saves).filter((id) => !(id in films));
    if (!missing.length) return;
    for (const id of missing) films[id] = null;
    api(`/api/films/by-id?ids=${missing.join(',')}`).then((rows) => { for (const f of rows) films[f.id_tspdt] = f; }).catch(() => {});
  });
  const describe = (s) => ({
    saving: `Saving to this PC · ${s.pct || 0}%`, moving: `Moving · ${s.pct || 0}%`, failed: `Couldn’t save: ${s.error}`,
    partial: `Stopped partway${s.size ? ` · ${fileSize(s.size)} saved so far` : ''}`,
    saved: [fileSize(s.size) || 'Saved', s.path && (inAppFolder(s.path) ? 'The app’s own folder' : folderName(parentFolder(s.path)))].filter(Boolean).join(' · ')
  })[s.state];
  const nameOf = (s) => (s.film ? displayTitle(s.film.title) : s.title || 'this film');
  let folders = $derived([
    { label: 'The app’s own folder', icon: 'hdd', checked: !$saveFolder, act: () => setSaveFolder('') },
    ...$recentFolders.map((dir) => ({ label: folderName(dir), hint: dir, icon: 'folder', checked: sameFolder(dir, $saveFolder), act: () => setSaveFolder(dir) })),
    { label: 'Another folder…', icon: 'external', act: chooseSaveFolder }
  ]);
  // Where mpv has just stopped.
  $effect(() => { if ($lastPlayed && films[$lastPlayed.id]) films[$lastPlayed.id].position = $lastPlayed.position; });

  onMount(() => {
    refreshSaves();
    const timer = setInterval(() => { if (!document.hidden) invalidate('app:library'); }, 5000);
    return () => clearInterval(timer);
  });
  let quiet = $derived(!data.searching.length && !data.downloading.length && !data.replacing.length && !data.waiting.length && !data.problems.length);
</script>

<svelte:head><title>Downloads · Film Index</title></svelte:head>

<div class="page">
  <h1>Downloads</h1>
  <p class="lede">Films on their way to your library{isApp ? ', and the ones saved on this PC' : ''}.
    {#if ready}<a href="/?library=downloaded">{ready.toLocaleString()} {ready === 1 ? 'film is' : 'films are'} ready to watch</a>.{/if}</p>

  {#if quiet && !(isApp && local.length) && !packing?.now && !packing?.left}
    <div class="empty-state">
      <Icon name="download" size={32} />
      <h2>Nothing is downloading</h2>
      <p>{data.downloads ? 'Open any film and press Download. You can follow it here.' : 'Downloads aren’t set up on this server.'}</p>
      <a class="btn" href="/">See all films</a>
    </div>
  {/if}

  {#if data.problems.length}
    <section>
      <h2>Needs attention <span>{data.problems.length}</span></h2>
      <ul>
        {#each data.problems as f (f.id_tspdt)}
          <FilmRow id={f.id_tspdt} film={f} {findPosters} warn note={f.download_message || 'The download ran into a problem'}>
            <a class="btn small" href="/film/{f.id_tspdt}#releases">Choose another release</a>
            <button class="btn small quiet" onclick={() => stop(f)} disabled={ending === f.id_tspdt}>Cancel</button>
          </FilmRow>
        {/each}
      </ul>
    </section>
  {/if}

  {#if data.searching.length || data.downloading.length || data.replacing.length}
    <section>
      <h2>Downloading <span>{data.searching.length + data.downloading.length + data.replacing.length}</span></h2>
      <ul>
        {#each data.searching as f (f.id_tspdt)}
          <FilmRow id={f.id_tspdt} film={f} {findPosters} note="Finding a release" progress={null}>
            <button class="btn small quiet" onclick={() => stop(f, { looking: true })} disabled={ending === f.id_tspdt}>Cancel</button>
          </FilmRow>
        {/each}
        {#each data.downloading as f (f.id_tspdt)}
          <FilmRow id={f.id_tspdt} film={f} {findPosters} progress={f.download_progress}
                   note={f.download_progress == null ? 'Starting' : f.download_progress >= 100 ? 'Moving into your library' : `${f.download_progress}%`}>
            <button class="btn small quiet" onclick={() => stop(f)} disabled={ending === f.id_tspdt}>Cancel</button>
          </FilmRow>
        {/each}
        {#each data.replacing as f (f.id_tspdt)}
          <FilmRow id={f.id_tspdt} film={f} {findPosters} progress={f.download_progress} warn={!!f.download_message}
                   note={`Replacing the one you have · ${f.download_message || `${f.download_progress}%`}`}>
            <button class="btn small quiet" onclick={() => stop(f, { replacing: true })} disabled={ending === f.id_tspdt}>Cancel</button>
          </FilmRow>
        {/each}
      </ul>
    </section>
  {/if}

  {#if data.waiting.length}
    <section>
      <h2>Waiting for a release <span>{data.waiting.length}</span></h2>
      <p class="hint">These will download by themselves when something suitable turns up.</p>
      <ul>
        {#each data.waiting as f (f.id_tspdt)}
          <FilmRow id={f.id_tspdt} film={f} {findPosters} note={f.download_message || 'Looking in the background'}>
            <a class="btn small" href="/film/{f.id_tspdt}#releases">Choose a release</a>
            <button class="btn small quiet" onclick={() => stop(f, { looking: true })} disabled={ending === f.id_tspdt}>Stop looking</button>
          </FilmRow>
        {/each}
      </ul>
    </section>
  {/if}

  {#if packing && (packing.now || packing.left || packing.failed.length || packing.done)}
    <section>
      <h2>Compressed copies <span>{packing.done.toLocaleString()} made{packing.before > packing.after ? ` · ${fileSize(packing.after)} instead of ${fileSize(packing.before)}` : ''}</span></h2>
      <p class="hint">
        {#if packing.paused}<span class="held"><Icon name="alert" size={14} /> On hold: {packing.paused}</span>
        {:else if packing.left}{packing.left.toLocaleString()} more {packing.left === 1 ? 'film' : 'films'} to go. It carries on by itself, newest first, and each takes a few hours.
        {:else if !packing.now}Every film added here has been looked at. New downloads are compressed when they arrive.
        {:else}This is the last one. New downloads are compressed when they arrive.{/if}
      </p>
      <ul>
        {#if packing.now?.film}
          <FilmRow id={packing.now.id} film={packing.now.film} {findPosters} progress={packing.now.percent}
                   note={packing.now.percent == null ? 'Finding the smallest size that looks the same' : `Compressing · ${packing.now.percent}%`} />
        {/if}
        {#each packing.failed as f (f.id)}
          <FilmRow id={f.id} film={f.film} {findPosters} warn note={`Couldn’t be compressed: ${f.note}`}>
            <button class="btn small" onclick={() => tryAgain(f.id)}>Try again</button>
          </FilmRow>
        {/each}
      </ul>
    </section>
  {/if}

  {#if isApp}
    <section>
      <h2>On this PC {#if local.length}<span>{local.length}{localBytes ? ` · ${fileSize(localBytes)}` : ''}</span>{/if}
        <button class="btn small quiet" onclick={openSaveFolder}><Icon name="folder" size={14} /> Open folder</button></h2>
      <div class="where">New films are saved in <Menu label="Where new films are saved" text={$saveFolder ? folderName($saveFolder) : 'The app’s own folder'} icon="folder" triggerClass="btn small" items={folders} /></div>
      {#if local.length}
        <ul>
          {#each local as s (s.id)}
            <FilmRow id={s.id} film={s.film} fallback={s.title} {findPosters} note={describe(s)} warn={s.state === 'failed'}
                     progress={s.state === 'saving' || s.state === 'moving' ? s.pct || null : undefined}>
              {#if s.state === 'saved' || (s.state === 'saving' && $shares && $hasMpv)}
                <button class="btn small" onclick={() => playInApp(s.film || { id_tspdt: s.id, title: s.title || 'Film' }, { resume: s.film ? resumeFrom(s.film.position, s.film.length_min, s.film.duration) : 0 })}><Icon name="play" size={13} /> Watch</button>
              {/if}
              {#if s.state === 'saved'}
                <Menu label="More" icon="more" triggerClass="btn small quiet" align="right" items={[
                  { label: 'Show in folder', icon: 'folder', act: () => showInFolder(s.path) },
                  ...moveItems(s.id, s.path, $recentFolders),
                  $modern && { label: 'Delete from this PC', icon: 'trash', danger: true, act: () => removeSave(s.id, nameOf(s)) }]} />
              {:else if s.state === 'saving'}
                {#if $modern}<button class="btn small quiet" onclick={() => cancelSave(s.id)}>Cancel</button>{/if}
              {:else if s.state === 'partial' || s.state === 'failed'}
                {#if s.film}<button class="btn small" onclick={() => saveToPc(s.film)}>{s.state === 'partial' ? 'Finish saving' : 'Try again'}</button>{/if}
                {#if $modern}<button class="btn small quiet" onclick={() => removeSave(s.id, nameOf(s))}>Delete</button>{/if}
              {/if}
            </FilmRow>
          {/each}
        </ul>
      {:else}<p class="hint">Nothing saved yet. On a film that’s ready to watch, press Save to PC to keep a copy that plays without the internet.</p>{/if}
    </section>
  {/if}
</div>

<style>
  section { margin-top: 34px; }
  h2 { display: flex; align-items: center; gap: 9px; margin: 0 0 12px; font: 600 19px var(--font-display); min-height: 32px; }
  h2 span { font: 400 13px var(--font-sans); color: var(--muted); font-variant-numeric: tabular-nums; }
  h2 .btn { margin-left: auto; font-family: var(--font-sans); }
  .hint { margin: -6px 0 13px; color: var(--muted); font-size: 13.5px; line-height: 1.5; }
  .where { display: flex; align-items: center; flex-wrap: wrap; gap: 9px; margin: -4px 0 14px; color: var(--muted); font-size: 13.5px; }
  ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
  .held { display: inline-flex; align-items: center; gap: 6px; color: var(--warn); }
  .lede a { color: var(--accent); }
</style>
