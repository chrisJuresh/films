<script>
  // The row of buttons under a film's title, and the line beneath that explains them.
  //   first button    the one thing to do next: Download, Choose a release, Watch …
  //   second button   what goes with it: Cancel, Stop looking, Save
  // Both keep their place as a film goes from "not here" to "ready".
  import Icon from '../Icon.svelte';
  import Menu from '../Menu.svelte';
  import QualitySwitch from '../QualitySwitch.svelte';
  import { api } from '$lib/api.js';
  import { compressedOnly, confirmAction } from '$lib/stores.js';
  import { displayTitle, fileSize, folderName, inAppFolder, parentFolder, qualityName, sameFolder, timeLeft } from '$lib/util.js';
  import { isApp, modern, hasMpv, shares, saves, saveFolder, recentFolders, saveToPc, saveElsewhere, cancelSave, removeSave, moveItems, showInFolder,
    chooseSaveFolder, playInApp } from '$lib/desktop.js';

  let { film, library, resume = 0, onplay, onchoose } = $props();
  let now = $derived(library.now);
  let id = $derived(film.id_tspdt);
  let save = $derived($saves[id] || null);
  let saved = $derived(save?.state === 'saved' || save?.state === 'moving');
  let watch = $derived(now.watch || {});
  let copy = $derived(now.copy || {});
  let smaller = $derived($compressedOnly && copy.state === 'done');   // what Watch and Save use
  let watchable = $derived(saved || (now.state === 'unreachable' && watch.copy) || (now.state === 'ready' && (!now.checked || watch.original || watch.copy)));
  // In the app: mpv, or for a saved film without it, whatever this PC plays videos with.
  let outside = $derived(isApp && ($hasMpv || saved));

  const play = (options = {}) => (options.window || !outside ? onplay(options) : playInApp(film, { resume, ...options }));
  let ways = $derived([
    resume > 0 && (!outside || $hasMpv) && { label: 'Start from the beginning', icon: 'rotate', act: () => play({ resume: 0 }) },
    outside && $hasMpv && { label: 'Open in my default player', hint: 'The app Windows uses for video files', icon: 'external', act: () => play({ player: 'default' }), needs: saved },
    outside && (watch.original || watch.copy) && { label: 'Play in this window', hint: save?.state === 'saving' ? 'Without opening mpv. This downloads it separately' : 'Without opening mpv', icon: 'video', act: () => play({ window: true }) }
  ].filter((w) => w && w.needs !== false));

  /* ---- saving to this PC (desktop app) ---- */
  // Older apps can't take a half-saved film to another folder.
  let restart = $derived(save?.state === 'partial' && !save.movable && 'Starts again from the beginning');
  let folders = $derived([                           // each saves this film there; the last changes what the button does
    ...$recentFolders.map((dir) => ({ label: `Save to ${folderName(dir)}`, hint: (!sameFolder(parentFolder(save?.path), dir) && restart) || dir, icon: 'folder', checked: sameFolder(dir, $saveFolder), act: () => saveToPc(film, dir) })),
    { label: 'Save to the app’s own folder', hint: !inAppFolder(save?.path) && restart, icon: 'hdd', checked: !$saveFolder, act: () => saveToPc(film, '') },
    { label: 'Save to another folder…', hint: restart || 'Just this film', icon: 'external', act: () => saveElsewhere(film) },
    { label: 'Change the usual folder…', hint: 'For films you save from now on', icon: 'hdd', act: chooseSaveFolder }
  ]);

  /* ---- downloading to the library ---- */
  async function cancel() {
    if (now.replacing) {
      if (await confirmAction({ title: 'Cancel the replacement?', body: 'You keep the film you already have.', action: 'Cancel replacement', cancel: 'Keep downloading' })) library.cancel();
      return;
    }
    if (now.state === 'waiting' || now.state === 'searching' || !(now.progress > 0)) return library.cancel();
    if (await confirmAction({ title: 'Cancel this download?', body: `What’s been downloaded so far (${now.progress}%) will be thrown away.`, action: 'Cancel download', cancel: 'Keep downloading' })) library.cancel();
  }

  let torrents = $state(null);
  async function findTorrents() {
    if (now.state === 'ready' && !torrents) torrents = (await api(`${library.url}/torrents`).catch(() => ({ torrents: [] }))).torrents;
  }
  let extras = $derived([
    now.state === 'ready' && { label: 'Get a different release…', hint: 'Replaces the one in your library', icon: 'search', act: onchoose },
    now.state === 'ready' && watch.original && ['failed', 'queued', 'kept', 'elsewhere'].includes(copy.state) && !copy.next &&
      { label: copy.state === 'failed' ? 'Try compressing it again' : copy.state === 'kept' ? 'Compress it anyway' : copy.state === 'elsewhere' ? 'Make a compressed copy' : 'Compress it next', hint: copy.state === 'kept' ? 'It won’t save much space' : copy.state === 'elsewhere' ? 'This film wasn’t added here, so it isn’t done by itself' : 'Ahead of the other films', icon: 'video', act: () => library.makeCopy() },
    ...(torrents || []).flatMap((t) => [
      { label: 'Torrent file', hint: t.name, icon: 'download', href: `${library.url}/torrents?hash=${t.hash}`, download: true },
      { label: 'Magnet link', hint: t.name, icon: 'magnet', href: t.magnet }
    ])
  ].filter((x) => x && !(isApp && x.download)));   // the app's window has nowhere to put a download

  let waiting = $derived($compressedOnly ? ' Until then you get the original.' : '');

  /* ---- the line underneath ---- */
  const list = (...parts) => parts.filter(Boolean).join(' · ');
  let note = $derived.by(() => {
    const about = list(qualityName(now.quality), fileSize(now.size));
    switch (now.state) {
      case 'off': return { text: saved ? 'Saved on this PC.' : 'Downloads aren’t set up on this server.' };
      case 'searching': return { text: 'Looking through your indexers. This can take a minute, and carries on if you leave.' };
      case 'downloading': return { text: list(about, timeLeft(now.eta), now.message) || 'Starting…' };
      case 'importing': return { text: 'Downloaded. Moving it into your library.' };
      case 'waiting': if (now.found && !now.message) return { text: 'Releases were found. Choose one, or the best one will download by itself later.' };
        return { text: `${now.message || 'Nothing suitable has turned up yet.'} It’ll download by itself when something does.` };
      case 'problem': return { warn: true, text: now.message || 'The download ran into a problem.' };
      case 'unreachable': return { warn: true, text: now.message || 'Can’t reach your library right now.' };
      case 'ready': {
        if (now.replacing) return { text: list('Downloading a replacement', `${now.replacing.progress ?? 0}%`, timeLeft(now.replacing.eta)) };
        if (now.checked && !watchable) return { warn: true, text: 'This is downloaded, but the server can’t open the file. Check that its media folder is connected.' };
        if (isApp && !$hasMpv) return { warn: !saved, text: saved ? 'Saved on this PC. It opens in your usual video player; mpv would also remember where you stopped.' : 'Install mpv to play the original file in full quality.', link: ['Get mpv', 'https://mpv.io/installation/'] };
        const f = now.file;
        if (saved) return { good: true, text: list('Saved on this PC', fileSize(save.size)) };
        if (save?.state === 'saving' && $shares) return { text: 'Saving to this PC. You can watch it meanwhile, without downloading it twice.' };
        if (smaller) return { good: true, text: list('In your library', 'compressed copy', `${fileSize(copy.size)} instead of ${fileSize(f?.size)}`) };
        return { good: true, text: list('In your library', qualityName(f?.quality), fileSize(f?.size)) };
      }
      default: return now.message ? { warn: true, text: now.message } : saved ? { good: true, text: 'Saved on this PC.' } : { text: 'Not in your library yet.' };
    }
  });
</script>

{#snippet working(text, percent = null)}
  <span class="btn working" role="status"><span class="fill" style:width="{percent ?? 0}%"></span><Icon name="sync" size={16} spin /> <span>{text}</span></span>
{/snippet}

<div class="cta">
  {#if watchable}
    <div class="split" class:joined={ways.length}>
      <button class="btn primary" onclick={() => play()}><Icon name="play" size={16} /> {resume > 0 ? 'Resume' : 'Watch'}</button>
      {#if ways.length}<Menu label="Other ways to watch" triggerClass="btn primary caret" items={ways} />{/if}
    </div>
  {:else if now.state === 'ready'}
    <button class="btn primary" disabled><Icon name="play" size={16} /> Watch</button>
  {:else if now.state === 'none'}
    <div class="split joined">
      <button class="btn primary" onclick={() => library.download()} disabled={library.busy}><Icon name="download" size={16} /> Download</button>
      <Menu label="Download options" triggerClass="btn primary caret" items={[{ label: 'Choose a release…', hint: 'See everything on offer and pick one', icon: 'search', act: onchoose }]} />
    </div>
  {:else if now.state === 'searching'}{@render working('Finding a release')}
  {:else if now.state === 'downloading'}{@render working(`Downloading${now.progress != null ? ` ${now.progress}%` : ''}`, now.progress)}
  {:else if now.state === 'importing'}{@render working('Almost ready', 100)}
  {:else if now.state === 'waiting' || now.state === 'problem'}
    <button class="btn primary" onclick={onchoose}><Icon name="search" size={16} /> Choose {now.state === 'problem' ? 'another' : 'a'} release</button>
  {:else if now.state === 'unreachable'}
    <button class="btn" onclick={() => library.refresh()}><Icon name="rotate" size={16} /> Try again</button>
  {/if}

  {#if ['searching', 'downloading', 'importing', 'waiting', 'problem'].includes(now.state)}
    <button class="btn quiet" onclick={cancel} disabled={library.busy}>{now.state === 'waiting' ? 'Stop looking' : 'Cancel'}</button>
  {/if}
  {#if now.replacing}<button class="btn quiet" onclick={cancel} disabled={library.busy}>Cancel replacement</button>{/if}

  {#if isApp && save?.state === 'moving'}
    {@render working(`Moving ${save.pct || 0}%`, save.pct)}
  {:else if isApp && saved}
    <Menu label="The copy saved on this PC" text="On this PC" icon="hdd" triggerClass="btn" items={[
      { label: 'Show in folder', icon: 'folder', act: () => showInFolder(save.path) },
      ...moveItems(id, save.path, $recentFolders),
      $modern && { label: 'Delete from this PC', icon: 'trash', danger: true, act: () => removeSave(id, displayTitle(film.title)) }]} />
  {:else if isApp && save?.state === 'saving'}
    {@render working(`Saving to PC ${save.pct || 0}%`, save.pct)}
    {#if $modern}<button class="btn quiet" onclick={() => cancelSave(id)}>Cancel</button>{/if}
  {:else if isApp && watchable}
    <div class="split joined">
      <button class="btn" onclick={() => saveToPc(film)} title="Save into {$saveFolder || 'the app’s own folder'}"><Icon name="hdd" size={16} /> {save?.state === 'partial' ? 'Finish saving' : save?.state === 'failed' ? 'Try saving again' : 'Save to PC'}</button>
      <Menu label="Save it somewhere else" triggerClass="btn caret" items={folders} />
    </div>
  {:else if watchable && now.state === 'ready'}
    <a class="btn" href="/api/file/{id}{smaller ? '?copy=1' : $compressedOnly ? '?copy=soon' : ''}" download title="Download the file to this device{now.file?.size ? ` (${fileSize(smaller ? copy.size : now.file.size)})` : ''}"><Icon name="download" size={16} /> Save a copy</a>
  {/if}

  {#if now.state === 'ready' && now.checked && extras.length}<Menu label="More" icon="more" triggerClass="btn quiet square" align="right" items={extras} onopen={findTorrents} busy={!torrents} />{/if}
</div>

<p class="note" class:warn={note.warn} class:good={note.good} aria-live="polite">
  {#if note.warn}<Icon name="alert" size={14} />{:else if note.good}<Icon name="check" size={14} stroke={2.4} />{/if}
  <span>{note.text}{#if note.link}{' '}<a href={note.link[1]} target="_blank" rel="noopener">{note.link[0]}</a>{/if}</span>
</p>
{#if save?.state === 'failed'}<p class="note warn"><Icon name="alert" size={14} /> <span>Couldn’t save to this PC: {save.error}</span></p>{/if}
{#if now.state === 'ready' && now.checked && watch.original}
  <div class="quality">
    <QualitySwitch onchange={() => library.refresh()} />
    {#if copy.state === 'working'}
      <p class="note"><Icon name="sync" size={14} spin /> <span>{copy.percent == null ? 'Finding the best way to compress it' : `Compressing · ${copy.percent}%`}{waiting}</span></p>
    {:else if copy.state === 'queued' && ($compressedOnly || copy.next)}
      <p class="note"><Icon name="clock" size={14} /> <span>{copy.note ? `Compressing is on hold: ${copy.note}` : copy.next ? 'Next to be compressed.' : 'Waiting to be compressed.'}{waiting}</span></p>
    {:else if copy.state === 'kept' && $compressedOnly}
      <p class="note"><span>You get the original. {copy.note}</span></p>
    {:else if copy.state === 'elsewhere' && $compressedOnly}
      <p class="note"><span>You get the original. Only films added here are compressed by themselves.</span></p>
    {:else if copy.state === 'failed' && $compressedOnly}
      <p class="note warn"><Icon name="alert" size={14} /> <span>This film couldn’t be compressed, so you get the original.</span></p>
    {/if}
  </div>
{/if}

<style>
  .cta { display: flex; gap: 9px; flex-wrap: wrap; align-items: stretch; min-height: 46px; }
  .split { display: inline-flex; gap: 2px; }
  .split.joined > .btn { border-top-right-radius: 4px; border-bottom-right-radius: 4px; }
  .cta :global(.btn.caret) { padding: 12px 10px; border-top-left-radius: 4px; border-bottom-left-radius: 4px; }
  .cta :global(.btn.square) { padding: 12px 14px; }
  .working { position: relative; overflow: hidden; cursor: default; font-variant-numeric: tabular-nums; }
  .working:hover { border-color: var(--border-strong) !important; }
  .working > :global(*) { position: relative; }
  .working .fill { position: absolute; inset: 0 auto 0 0; background: color-mix(in srgb, var(--library) 38%, transparent); transition: width .6s ease; }
  .note { display: flex; align-items: center; gap: 7px; min-height: 20px; margin: 11px 0 0; color: var(--muted); font-size: 13px; line-height: 1.45; font-variant-numeric: tabular-nums; }
  .note.warn { color: var(--warn); }
  .note.good > :global(.icon) { color: var(--free); }
  .note a { color: var(--accent); }
  .quality { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; margin-top: 14px; }
  .quality .note { flex: 1 1 240px; margin: 0; }
  @media (max-width: 720px) {
    .cta > .btn, .cta .split { flex: 1 1 auto; }
    .split > .btn { flex: 1; }
  }
</style>
