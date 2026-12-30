<script>
  import { invalidateAll } from '$app/navigation';
  import AddFilmDialog from '$lib/components/AddFilmDialog.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import { api } from '$lib/api.js';
  import { displayTitle, rankLabel } from '$lib/util.js';
  import { confirmAction, toast } from '$lib/stores.js';

  let { data } = $props();
  let busy = $state(false), over = $state(false), result = $state(null), failed = $state(null);
  let input = $state();
  let adding = $state(null);                         // the unmatched entry being added by hand
  let imported = $derived(data.imported > 0 || data.unmatched.length > 0);

  async function upload(file) {
    if (!file || busy) return;
    busy = true; result = failed = null;
    try {
      const form = new FormData();
      form.append('file', file);
      const response = await fetch('/api/letterboxd', { method: 'POST', body: form });
      const d = await response.json().catch(() => null);
      if (!response.ok || !d) throw new Error(d?.message || 'That file couldn’t be imported.');
      result = d;
      await invalidateAll();
    } catch (e) { failed = e.message; }
    finally { busy = false; if (input) input.value = ''; }
  }
  function drop(e) { e.preventDefault(); over = false; upload(e.dataTransfer.files[0]); }

  async function forget(body) {
    try { await api('/api/letterboxd', { method: 'DELETE', body }); await invalidateAll(); }
    catch (e) { toast(e.message, 'error'); }
  }
  async function forgetAll() {
    if (await confirmAction({ title: 'Clear this list?', body: 'Importing the same file again brings it back. Nothing on Letterboxd changes.', action: 'Clear list' })) forget({ all: true });
  }
</script>

<svelte:head><title>Letterboxd · Film Index</title></svelte:head>
<svelte:window ondragover={(e) => e.preventDefault()} ondrop={(e) => e.preventDefault()} />

{#snippet films(list)}
  <ul class="films">
    {#each list as f (f.id_tspdt)}
      <li><a href="/film/{f.id_tspdt}"><span class="rk">{f.manually_added ? 'Added' : rankLabel(f.rank)}</span><span class="ti">{displayTitle(f.title)}</span><span class="yr">{f.year}</span></a></li>
    {/each}
  </ul>
{/snippet}

<div class="page">
  <h1>Letterboxd</h1>
  <p class="lede">Bring in the films you’ve logged on Letterboxd and they’ll be marked as seen here. Importing only ever adds; it never un-marks a film.</p>

  <ol class="steps">
    <li>On Letterboxd, open <a href="https://letterboxd.com/settings/data/" target="_blank" rel="noopener">Settings → Data</a> and choose <b>Export your data</b>.</li>
    <li>Bring the .zip it gives you here. There’s no need to unpack it.</li>
  </ol>

  <label class="drop" class:busy class:over ondragover={(e) => { e.preventDefault(); over = true; }} ondragleave={() => (over = false)} ondrop={drop}>
    <input class="sr-only" type="file" accept=".zip,.csv,text/csv,application/zip" onchange={(e) => upload(e.target.files[0])} bind:this={input} disabled={busy} />
    <Icon name={busy ? 'sync' : 'up'} size={24} spin={busy} />
    <span>{busy ? 'Importing' : over ? 'Drop it here' : ''}{#if !busy && !over}<span class="for-mouse">Drop your export here, or click to choose it</span><span class="for-touch">Choose your export</span>{/if}</span>
    <small>The .zip, or just its watched.csv</small>
  </label>

  <div aria-live="polite">
    {#if failed}<p class="outcome bad"><Icon name="alert" size={16} /> {failed}</p>
    {:else if result}
      <p class="outcome"><Icon name="check" size={16} stroke={2.4} />
        <span><b>{result.added.toLocaleString()} {result.added === 1 ? 'film' : 'films'} newly marked as seen.</b>
        {#if result.already}{result.already.toLocaleString()} already were.{/if}
        {#if result.unmatched.length}{result.unmatched.length.toLocaleString()} {result.unmatched.length === 1 ? 'isn’t' : 'aren’t'} in Film Index; see below.{/if}</span></p>
    {/if}
  </div>

  {#if data.unmatched.length}
    <section class="block">
      <div class="bhead"><h2>Not in Film Index <span>{data.unmatched.length.toLocaleString()}</span></h2><button class="btn small quiet" onclick={forgetAll}>Clear list</button></div>
      <p class="sub">You’ve logged these on Letterboxd, but they aren’t in the ranking (or go by another title here).</p>
      <ul class="films">
        {#each data.unmatched as u (u.name + '|' + u.year)}
          <li class="um">
            <span class="ti">{u.name}</span><span class="yr">{u.year}</span>
            {#if data.meta.tmdb && !data.demo}<button class="btn small quiet" onclick={() => (adding = u)} aria-label="Add {u.name} to Film Index"><Icon name="plus" size={13} /> Add</button>{/if}
            <button class="icon-btn" onclick={() => forget({ name: u.name, year: u.year })} title="Remove from this list" aria-label="Remove {u.name} from this list"><Icon name="x" size={13} /></button>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if imported && data.onlySite.length}
    <section class="block">
      <h2>Seen here, not on Letterboxd <span>{data.onlySite.length.toLocaleString()}</span></h2>
      <p class="sub">You may want to log these on Letterboxd.</p>
      {@render films(data.onlySite)}
    </section>
  {/if}

  {#if data.lbRemoved.length}
    <section class="block">
      <h2>On Letterboxd, but un-marked here <span>{data.lbRemoved.length.toLocaleString()}</span></h2>
      <p class="sub">These came from Letterboxd and you’ve since said you haven’t seen them. Importing again leaves them that way.</p>
      {@render films(data.lbRemoved)}
    </section>
  {/if}
</div>

<AddFilmDialog open={!!adding} start={adding?.name || ''} seen onclose={() => (adding = null)} onadded={() => { forget({ name: adding.name, year: adding.year }); }} />

<style>
  .steps { margin: 20px 0; padding-left: 20px; color: var(--muted); font-size: 14.5px; line-height: 1.75; }
  .steps a { color: var(--accent); } .steps b { color: var(--text); font-weight: 600; }
  .drop { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 34px 20px; border: 1.5px dashed var(--border-strong); border-radius: 16px;
    background: var(--surface); cursor: pointer; text-align: center; font-size: 15px; font-weight: 600; transition: border-color .15s, background .15s; }
  .drop:hover, .drop.over, .drop:focus-within { border-color: var(--accent); }
  .drop.over { background: color-mix(in srgb, var(--accent) 10%, var(--surface)); }
  .drop.busy { cursor: progress; }
  .drop > :global(.icon) { color: var(--accent); }
  .drop small { color: var(--muted); font-size: 12.5px; font-weight: 400; }
  .outcome { display: flex; gap: 10px; margin: 16px 0 0; padding: 13px 16px; border-radius: 12px; border: 1px solid var(--border); background: var(--surface-2); color: var(--muted); font-size: 14px; line-height: 1.5; }
  .outcome b { color: var(--text); }
  .outcome > :global(.icon) { margin-top: 3px; color: var(--free); }
  .outcome.bad { color: var(--text); } .outcome.bad > :global(.icon) { color: var(--danger); }
  .block { margin-top: 36px; border-top: 1px solid var(--border); padding-top: 22px; }
  .bhead { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  h2 { margin: 0 0 4px; font: 600 19px var(--font-display); }
  h2 span { margin-left: 5px; font: 400 13px var(--font-sans); color: var(--muted); }
  .sub { color: var(--muted); font-size: 13.5px; margin: 0 0 12px; }
  .films { list-style: none; margin: 0; padding: 0; }
  .films a, .um { display: flex; align-items: center; gap: 12px; padding: 9px 10px; border-radius: 8px; text-decoration: none; font-size: 14px; }
  .films a:hover, .um:hover { background: var(--surface); }
  .um { padding: 5px 10px; }
  .rk { color: var(--accent); font-size: 12px; font-weight: 700; font-variant-numeric: tabular-nums; flex: none; width: 58px; }
  .ti { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .yr { color: var(--muted); font-size: 12.5px; flex: none; }
</style>
