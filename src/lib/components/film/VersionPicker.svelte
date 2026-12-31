<script>
  // Which version of this film you get, and which you get when you haven't said (the default,
  // also in the sidebar). The highlighted one is always what Watch and Save use right now, so
  // a film without a compressed copy shows Original, whatever you would rather have.
  import { invalidate } from '$app/navigation';
  import { page } from '$app/stores';
  import Icon from '../Icon.svelte';
  import { api } from '$lib/api.js';
  import { toast } from '$lib/stores.js';
  import { fileSize } from '$lib/util.js';

  let { library, saved = false } = $props();         // saved: it plays from this PC
  let now = $derived(library.now);
  let copy = $derived(now.copy || {});
  let wanted = $derived(!!now.compressed);
  let small = $derived(wanted && copy.state === 'done');
  let coming = $derived(wanted && ['working', 'queued'].includes(copy.state));
  let byDefault = $derived(!!$page.data.compressed);

  let offer = $derived.by(() => {                    // what it says under "Compressed"
    switch (copy.state) {
      case 'done': return fileSize(copy.size);
      case 'working': return copy.percent == null ? 'Starting…' : `${copy.percent}% made`;
      case 'queued': return copy.note ? 'On hold' : copy.next ? 'Next in line' : 'In the queue';
      case 'failed': return 'Try again';
      case 'kept': case 'elsewhere': return 'Make one';
      default: return 'Not available';
    }
  });
  const until = 'You get the original until it’s ready.';
  let why = $derived.by(() => {
    if (saved) return { text: 'Watch plays the one saved on this PC. This is for streaming it, or saving it again.' };
    if (wanted && !small) switch (copy.state) {
      case 'working': return { text: `Being compressed. ${until}` };
      case 'queued': return { text: copy.note ? `Compressing is on hold: ${copy.note} ${until}` : `Waiting to be compressed. ${until}` };
      case 'kept': return { text: `Not compressed: ${copy.note}` };
      case 'elsewhere': return { text: 'Not compressed, because it wasn’t added here.' };
      case 'failed': return { warn: true, text: 'This film couldn’t be compressed.' };
    }
    return wanted !== byDefault ? { text: 'Your choice for this film only.' } : null;
  });

  function choose(compressed) {
    const nothingToDo = compressed ? small || copy.state === 'working' && wanted || copy.next && wanted : !wanted;
    if (!nothingToDo) library.useVersion(compressed);
  }
  let saving = $state(false);
  async function changeDefault() {
    if (saving) return;
    saving = true;
    try {
      await api('/api/settings', { method: 'POST', body: { compressed: !byDefault } });
      await Promise.all([invalidate('app:library'), library.refresh()]);
    } catch (e) { toast(e.message, 'error'); }
    finally { saving = false; }
  }
</script>

{#snippet option(name, detail, on, compressed)}
  <button class:on class:coming={compressed && coming} aria-pressed={on} disabled={compressed && !copy.state || compressed && copy.state === 'none'} onclick={() => choose(compressed)}>
    <span class="name">{#if on}<Icon name="check" size={13} stroke={2.6} />{:else if compressed && coming}<Icon name={copy.state === 'working' ? 'sync' : 'clock'} size={13} spin={copy.state === 'working'} />{/if}{name}</span>
    <small>{detail}</small>
  </button>
{/snippet}

<div class="version">
  <h3 id="version-this">This film</h3>
  <div>
    <div class="options" role="group" aria-labelledby="version-this">
      {@render option('Original', fileSize(now.file?.size), !small, false)}
      {@render option('Compressed', offer, small, true)}
    </div>
    {#if why}<p class="why" class:warn={why.warn} aria-live="polite">{why.text}</p>{/if}
  </div>
  <h3>All films</h3>
  <p class="default"><span><b>{byDefault ? 'Compressed' : 'Original'}</b> by default</span> <button onclick={changeDefault} disabled={saving}>Change to {byDefault ? 'original' : 'compressed'}</button></p>
</div>

<style>
  .version { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 12px 16px; margin-top: 16px; font-size: 13px; line-height: 1.45; }
  h3 { margin: 0; color: var(--muted); font-size: 13px; font-weight: 400; }
  h3:first-child { padding-top: 9px; }
  .options { display: inline-grid; grid-template-columns: 1fr 1fr; gap: 8px; max-width: 100%; }
  .options button { display: flex; flex-direction: column; gap: 1px; min-width: 132px; padding: 8px 13px; border-radius: 10px; border: 1px solid var(--border-strong);
    background: var(--surface); color: var(--text); font: inherit; text-align: left; cursor: pointer; transition: border-color .12s; }
  .options button:hover:not(:disabled) { border-color: var(--accent); }
  .options button:disabled { opacity: .5; cursor: default; }
  .options .on { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, var(--surface)); }
  .options .coming { border-style: dashed; border-color: var(--accent); }
  .name { display: flex; align-items: center; gap: 6px; font-weight: 600; }
  .options :global(.icon) { color: var(--accent); }
  small { color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  p { margin: 0; color: var(--muted); }
  .why { margin-top: 7px; }
  .why.warn { color: var(--warn); }
  .default { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 12px; }
  .default b { color: var(--text); font-weight: 600; }
  .default button { padding: 0; border: 0; background: none; color: var(--accent); font: inherit; cursor: pointer; }
  .default button:hover { text-decoration: underline; }
  @media (max-width: 720px) {
    .version { grid-template-columns: minmax(0, 1fr); gap: 6px; }
    h3:first-child { padding: 0; }
    h3:not(:first-child) { margin-top: 8px; }
    .options { display: grid; }
    .options button { min-width: 0; }
    .default button { padding: 6px 0; }
  }
</style>
