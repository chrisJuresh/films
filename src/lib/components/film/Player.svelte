<script>
  import { onMount } from 'svelte';
  import Icon from '../Icon.svelte';
  import { api } from '$lib/api.js';
  import { isApp } from '$lib/desktop.js';
  import { panel } from '$lib/panel.js';
  let { film, library, resume = 0, onposition, onclose } = $props();

  // A copy the browser can play itself is seekable. Anything else is converted
  // while it plays: it starts at once, but only runs forwards from the beginning.
  // svelte-ignore state_referenced_locally
  let seekable = $state(!!library.now.watch?.browser);
  let video = $state(), broken = $state(false);
  // svelte-ignore state_referenced_locally
  let startAt = resume;
  let version = $state(0);
  let saved = 0;
  let copy = $derived(library.now.copy);

  onMount(() => remember);

  function onReady() { if (seekable && startAt > 5) video.currentTime = startAt; startAt = 0; video.play().catch(() => {}); }
  function remember() {
    if (!seekable || !video || video.ended || !(video.currentTime > 5) || Math.abs(video.currentTime - saved) < 1) return;
    saved = video.currentTime;
    const duration = Number.isFinite(video.duration) ? video.duration : null;
    onposition(saved, duration);
    api(`/api/playback/${film.id_tspdt}`, { method: 'POST', body: { position: saved, duration } }).catch(() => {});
  }
  function onTime() { if (Math.abs(video.currentTime - saved) >= 10) remember(); }
  function onEnded() {
    if (!seekable) return;
    saved = 0;                                       // nothing left to resume
    onposition(0, null);
    api(`/api/playback/${film.id_tspdt}`, { method: 'DELETE' }).catch(() => {});
  }
  function useCopy() { startAt = video?.currentTime || 0; seekable = true; broken = false; version++; }
</script>

<section class="player" use:panel={{ onclose, block: 'center', focus: 'video' }} aria-label="Player">
  <div class="frame">
    {#key version}
      <!-- svelte-ignore a11y_media_has_caption -->
      <video bind:this={video} src="/api/stream/{film.id_tspdt}?v={version}" controls playsinline onloadedmetadata={onReady}
             ontimeupdate={onTime} onpause={remember} onended={onEnded} onerror={() => (broken = true)}></video>
    {/key}
    <button class="icon-btn close" onclick={onclose} aria-label="Close player" title="Close player (Esc)"><Icon name="x" size={16} /></button>
  </div>

  {#if !seekable && library.now.watch?.browser}
    <p class="info"><Icon name="check" size={16} stroke={2.4} /><span>The compressed copy is ready. You can skip around in it.</span><button class="btn small primary" onclick={useCopy}>Switch to it</button></p>
  {:else if broken}
    <p class="info"><Icon name="alert" size={16} /><span>This film wouldn’t play here. {isApp ? 'Try the Watch button, which opens it in mpv.' : 'The desktop app can play it, or you can save a copy.'}</span></p>
  {:else if !seekable}
    <p class="info"><Icon name="info" size={16} />
      <span>This film is being converted as you watch, so you can’t skip around{resume > 5 ? ' and it starts from the beginning' : ''}. The compressed copy won’t have that problem.</span>
      {#if copy?.state === 'working'}<b>{copy.percent == null ? 'Making it' : `Making it · ${copy.percent}%`}</b>
      {:else if copy?.next}<b>It’s next in line</b>
      {:else}<button class="btn small" onclick={() => library.makeCopy()} disabled={library.busy}>{copy?.state === 'failed' ? 'Try again' : 'Make it now'}</button>{/if}
    </p>
  {/if}
</section>

<style>
  .player { margin-top: 30px; outline: none; }
  video:focus-visible { outline: none; }
  .frame { position: relative; }
  video { width: 100%; max-height: 78vh; min-height: 240px; border-radius: 14px; background: #000; display: block; }
  .close { position: absolute; top: 12px; right: 12px; background: rgba(18,18,22,.78); border-color: rgba(255,255,255,.3); color: #fff; }
  .close:hover { color: #fff !important; border-color: #fff !important; }
  .info { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 12px 0 0; padding: 12px 15px; border-radius: 12px; border: 1px solid var(--border);
    background: var(--surface-2); font-size: 13.5px; line-height: 1.45; }
  .info > :global(.icon) { color: var(--accent); }
  .info span { flex: 1 1 260px; color: var(--muted); }
  .info b { font-variant-numeric: tabular-nums; }
</style>
