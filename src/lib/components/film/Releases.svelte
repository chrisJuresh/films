<script>
  import { onDestroy, onMount } from 'svelte';
  import Icon from '../Icon.svelte';
  import { api } from '$lib/api.js';
  import { panel } from '$lib/panel.js';
  import { ago, fileSize, qualityName } from '$lib/util.js';

  let { library, onclose, quiet = false } = $props();
  let at = $state(null), releases = $state.raw(null), searching = $state(true), failed = $state(null);
  let sort = $state('best'), taking = $state(null), now = $state(Date.now());
  const url = `${library.url}/releases`;
  const RADARR_FORGETS = 30 * 60_000, OLD = 24 * 3600_000;

  // The server does the searching and keeps what it finds, so closing the page loses nothing.
  let timer, closed = false;
  async function load() {
    clearTimeout(timer);
    try {
      const known = await api(url);
      now = Date.now();
      ({ at, searching, error: failed } = known);
      releases = at ? known.releases : null;
    } catch (e) { failed = e.message; searching = false; }
    if (searching && !closed) timer = setTimeout(load, 2000);
  }
  async function search() {
    searching = true; failed = null;
    try { await api(url, { method: 'PUT' }); } catch (e) { failed = e.message; searching = false; return; }
    await load();
  }
  onMount(async () => {
    await load();
    if (!at && !searching && !closed) await search();
  });
  onMount(() => { const clock = setInterval(() => (now = Date.now()), 30_000); return () => clearInterval(clock); });
  onDestroy(() => { closed = true; clearTimeout(timer); });

  // The server already lists the best first.
  const by = { best: null, seeders: (a, b) => (b.seeders || 0) - (a.seeders || 0), size: (a, b) => (b.size || 0) - (a.size || 0) };
  const ordered = (all) => (by[sort] ? [...all].sort(by[sort]) : all);
  let good = $derived(ordered((releases || []).filter((r) => r.usable)));
  let rest = $derived(ordered((releases || []).filter((r) => !r.usable)));
  let best = $derived((releases || []).find((r) => r.usable)?.guid);

  async function take(r) {
    taking = r.guid;
    await library.choose(r.guid);
    taking = null;
    if (['downloading', 'importing'].includes(library.now.state) || library.now.replacing) onclose();
    else load();                                     // it may have found the list out of date
  }
</script>

{#snippet row(r)}
  <li class:best={r.guid === best}>
    <div class="what">
      <p class="name">{r.title}</p>
      <p class="facts">
        {#if r.quality}<b>{qualityName(r.quality)}</b>{/if}
        {#if r.size}<span>{fileSize(r.size)}</span>{/if}
        {#if r.seeders != null}<span class:low={r.seeders < 3} title="More people sharing means a faster download">{r.seeders} {r.seeders === 1 ? 'seeder' : 'seeders'}</span>{/if}
        {#if r.languages?.length}<span>{r.languages.join(', ')}</span>{/if}
        {#if r.indexer}<span>{r.indexer}</span>{/if}
      </p>
      {#if r.reason}<p class="reason">{r.reason}</p>{/if}
    </div>
    {#if r.guid === best}<span class="tag">Recommended</span>{/if}
    <button class="btn small" class:primary={r.guid === best} disabled={!!taking} onclick={() => take(r)} aria-label="Download {r.title}">
      {#if taking === r.guid}<Icon name="sync" size={13} spin /> Starting{:else}Download{/if}
    </button>
  </li>
{/snippet}

<section class="block" use:panel={{ onclose, quiet }} aria-label="Choose a release" aria-busy={searching}>
  <header>
    <h2>Choose a release</h2>
    {#if good.length + rest.length > 1}
      <div class="sort" role="group" aria-label="Sort releases by">
        {#each [['best', 'Best match'], ['seeders', 'Seeders'], ['size', 'Size']] as [key, label]}
          <button class="chip" class:on={sort === key} aria-pressed={sort === key} onclick={() => (sort = key)}>{label}</button>
        {/each}
      </div>
    {/if}
    <button class="icon-btn" onclick={onclose} aria-label="Close releases" title="Close (Esc)"><Icon name="x" size={15} /></button>
  </header>

  <div class="msg" role="status">
    {#if taking && now - at > RADARR_FORGETS}<Icon name="sync" size={15} spin /> Finding that release again, as this list is from {ago(at, now)}. This can take a minute.
    {:else if searching}<Icon name="sync" size={15} spin /> {releases ? `Searching again. This list is from ${ago(at, now)}.` : 'Looking through your indexers. This can take a minute, and carries on if you leave.'}
    {:else if failed}<Icon name="alert" size={15} /> {failed}{at ? ` This list is from ${ago(at, now)}.` : ''} <button class="btn small" onclick={search}>Try again</button>
    {:else if at}
      <span title={new Date(at).toLocaleString()}>Searched {ago(at, now)}.{now - at > OLD ? ' It may be out of date.' : ''}</span>
      <button class="btn small" onclick={search} disabled={!!taking}>Search again</button>
    {/if}
  </div>
  {#if releases && !releases.length}
    <p class="none">Nobody was sharing this film.</p>
  {:else if releases}
    {#if good.length}<ul>{#each good as r (r.guid)}{@render row(r)}{/each}</ul>
    {:else}<p class="none">None of these are a good match. You can still pick one if you know it’s right.</p>{/if}
    {#if rest.length}
      <details open={!good.length}>
        <summary>{rest.length} less suitable</summary>
        <ul>{#each rest as r (r.guid)}{@render row(r)}{/each}</ul>
      </details>
    {/if}
  {/if}
</section>

<style>
  .block { margin-top: 32px; border-top: 1px solid var(--border); padding-top: 24px; scroll-margin-top: 8px; min-height: 180px; outline: none; }
  header { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; }
  h2 { flex: 1; margin: 0; font: 600 20px var(--font-display); }
  .sort { display: flex; gap: 6px; }
  .msg { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; min-height: 32px; margin: 0 0 12px; color: var(--muted); font-size: 14px; }
  .none { color: var(--muted); font-size: 14px; }
  ul { list-style: none; margin: 0; padding: 0; }
  li { display: flex; align-items: center; gap: 13px; padding: 12px; border-bottom: 1px solid var(--border); }
  li:last-child { border-bottom: 0; }
  li.best { border: 1px solid color-mix(in srgb, var(--accent) 40%, var(--border)); border-radius: 12px; background: color-mix(in srgb, var(--accent) 8%, transparent); }
  .what { flex: 1; min-width: 0; }
  p { margin: 0; }
  .name { font-size: 13.5px; line-height: 1.35; overflow-wrap: anywhere; }
  .facts { display: flex; flex-wrap: wrap; gap: 3px 14px; margin-top: 5px; font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .facts b { color: var(--text); }
  .facts .low, .reason { color: var(--warn); }
  .reason { margin-top: 4px; font-size: 12.5px; }
  .tag { flex: none; font-size: 11px; font-weight: 700; color: var(--accent); }
  details { margin-top: 12px; }
  summary { padding: 8px 12px; color: var(--muted); font-size: 13.5px; cursor: pointer; }
  summary:hover { color: var(--text); }
  @media (max-width: 720px) {
    header { flex-wrap: wrap; } .sort { order: 3; flex-basis: 100%; }
    li { flex-wrap: wrap; } .what { flex-basis: 100%; } li .btn { margin-left: auto; }
  }
</style>
