<script>
  import { onMount, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import AddFilmDialog from '$lib/components/AddFilmDialog.svelte';
  import FilmCard from '$lib/components/FilmCard.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import { api } from '$lib/api.js';
  import { activeFilters, clearFilters, currentList, listHref, withParams } from '$lib/lists.js';
  import { latestStatus, listsOf } from '$lib/status.js';

  let { data } = $props();
  let params = $derived($page.url.searchParams);
  let list = $derived(currentList(params));
  let filters = $derived(activeFilters(params, data.facets.latestEdition));
  let q = $derived(params.get('q'));

  // svelte-ignore state_referenced_locally
  let items = $state(data.films);
  let more = $state('idle');                         // idle | loading | failed | end
  // `data` is also replaced when only the sidebar's numbers refresh; start over just
  // for a different list, or what was loaded and ticked here would be lost.
  let served = $derived(data.films);
  $effect.pre(() => { items = served; more = 'idle'; });
  let adding = $state(false);
  let sentinel;

  // Un-ticking a film on its own list leaves it there, dimmed, until the next visit.
  const belongs = (film) => !data.filters.status || listsOf(film)[data.filters.status];
  let here = $derived(items.reduce((n, f) => n + (belongs(f) ? 1 : 0), 0));
  let total = $derived(data.total - (items.length - here));

  async function loadMore() {
    if (more === 'loading' || more === 'end' || here >= total) return;
    more = 'loading';
    const asked = served, at = items.length;
    try {
      const next = await api(`/api/films?${withParams(data.filters, { offset: here, limit: 60 })}`);
      if (asked !== served || items.length !== at) return;         // the list changed meanwhile
      const have = new Set(items.map((f) => f.id_tspdt));
      const fresh = next.items.filter((f) => !have.has(f.id_tspdt));
      items.push(...fresh);
      more = fresh.length ? 'idle' : 'end';        // never keep asking for a page that adds nothing
      await tick();
      if (sentinel?.getBoundingClientRect().top < innerHeight + 900) loadMore();   // still in view
    } catch { if (asked === served) more = 'failed'; }
  }
  onMount(() => {
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting && more !== 'failed') loadMore(); }, { rootMargin: '900px' });
    io.observe(sentinel);
    const timer = setInterval(followCopies, 10_000);
    return () => { io.disconnect(); clearInterval(timer); };
  });

  // Films being compressed, or waiting for it, while the list is open.
  async function followCopies() {
    const ids = items.filter((f) => f.copy && f.copy.state !== 'done').map((f) => f.id_tspdt);
    if (!ids.length || document.hidden) return;
    const now = await api(`/api/library?ids=${ids}`).catch(() => null);
    if (now) for (const f of items) if (ids.includes(f.id_tspdt)) f.copy = now[f.id_tspdt] ?? null;
  }

  // Coming back from a film finds the list exactly as it was left.
  export const snapshot = {
    capture: () => ({ search: location.search, items: $state.snapshot(items), y: scrollY }),
    restore: async (was) => {
      if (was.search !== location.search) return;
      // The first page has just been fetched; what was loaded after it comes from memory.
      const first = new Set(data.films.map((f) => f.id_tspdt));
      const rest = was.items.slice(data.films.length).filter((f) => !first.has(f.id_tspdt)).map(latestStatus).filter((f) => belongs(f));
      more = 'idle';
      items = [...data.films, ...(data.films.length < data.total ? rest : [])];
      await tick();
      scrollTo(0, was.y);
    }
  };

  let sort = $derived(params.get('sort') ? `${params.get('sort')}|${params.get('order') || 'asc'}` : q ? 'match' : 'rank|asc');
  function onSort(e) {
    const [by, order] = e.target.value.split('|');
    const isDefault = by === 'match' || (!q && e.target.value === 'rank|asc');
    goto(listHref(withParams(params, isDefault ? { sort: '', order: '' } : { sort: by, order })), { keepFocus: true });
  }
  const films = (n) => `${n.toLocaleString()} ${n === 1 ? 'film' : 'films'}`;
</script>

<svelte:head><title>{q ? `“${q}”` : list.label} · Film Index</title></svelte:head>

<div class="results-bar">
  <h1>{q && list.key === 'all' ? 'Search' : list.label} <span>{films(total)}</span></h1>
  <div class="tools">
    <button class="btn small quiet only-mobile" onclick={() => window.dispatchEvent(new CustomEvent('open-filters'))}><Icon name="filter" size={15} /> Filters{filters.length ? ` · ${filters.length}` : ''}</button>
    {#if data.meta.tmdb}
      <button class="btn small quiet add" onclick={() => (adding = true)} title="Add a film that isn’t in the TSPDT ranking" aria-label="Add a film"><Icon name="plus" size={15} stroke={2.2} /><span>Add a film</span></button>
    {/if}
    <select class="ctl" onchange={onSort} value={sort} aria-label="Sort by">
      {#if q}<option value="match">Best match</option>{/if}
      <option value="rank|asc">Highest ranked</option>
      <option value="rank|desc">Lowest ranked</option>
      <option value="year|desc">Newest</option>
      <option value="year|asc">Oldest</option>
      <option value="title|asc">Title A–Z</option>
    </select>
  </div>
  {#if filters.length}
    <div class="active" aria-label="Filters in use">
      {#each filters as f (f.key)}
        <a class="chip" href={listHref(f.without)} aria-label="Remove filter: {f.label}">{f.label} <Icon name="x" size={11} stroke={2.4} /></a>
      {/each}
      {#if filters.length > 1}<a class="clear" href={listHref(clearFilters(params))}>Clear all</a>{/if}
    </div>
  {/if}
</div>

<main class="grid-wrap">
  {#if data.closest}<p class="closest">Nothing matches “{q}” exactly. These are the closest.</p>{/if}
  {#if !items.length}
    <div class="empty-state">
      <Icon name={filters.length ? 'search' : list.icon} size={32} />
      {#if filters.length}
        <h2>No films match{list.key === 'all' ? '' : ` in ${list.label}`}</h2>
        <p>{q ? 'Check the spelling, or try just a surname or one word of the title.' : 'Try taking away a filter or two.'}</p>
        <a class="btn" href={listHref(clearFilters(params))}>Clear {filters.length > 1 ? 'all filters' : q ? 'search' : 'filter'}</a>
        {#if q && list.key !== 'all'}<a class="btn quiet" href={listHref({ q })}>Search all films</a>{/if}
        {#if q && data.meta.tmdb}<button class="btn quiet" onclick={() => (adding = true)}>Add “{q}” to Film Index</button>{/if}
      {:else}
        <h2>{list.key === 'library' ? 'No films downloaded yet' : 'Nothing here yet'}</h2>
        <p>{list.empty}</p>
        <a class="btn" href="/">See all films</a>
      {/if}
    </div>
  {:else}
    <div class="grid">
      {#each items as film (film.id_tspdt)}
        <FilmCard {film} findPosters={data.meta.tmdb} gone={!belongs(film)} />
      {/each}
    </div>
  {/if}
  <div bind:this={sentinel} style="height:1px"></div>
  {#if more === 'loading'}<p class="more"><Icon name="sync" size={16} spin /> Loading more</p>
  {:else if more === 'failed'}<p class="more">Couldn’t load more films. <button class="btn small" onclick={loadMore}>Try again</button></p>{/if}
</main>

<AddFilmDialog open={adding} demo={data.demo} start={items.length ? '' : q || ''} onclose={() => (adding = false)} />

<style>
  .results-bar { position: sticky; top: 0; z-index: 20; display: flex; flex-wrap: wrap; align-items: center;
    justify-content: space-between; gap: 12px 16px; padding: 16px 30px;
    background: color-mix(in srgb, var(--bg) 86%, transparent); backdrop-filter: blur(10px);
    border-bottom: 1px solid var(--border); }
  h1 { margin: 0; font-family: var(--font-display); font-size: 22px; font-weight: 600; }
  h1 span { margin-left: 6px; color: var(--muted); font: 400 14px var(--font-sans); font-variant-numeric: tabular-nums; }
  .tools { display: flex; align-items: center; gap: 10px; }
  .only-mobile { display: none; }
  .active { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 7px; }
  .active .chip { text-decoration: none; color: var(--text); background: var(--surface-2); border-color: var(--border-strong); }
  .active .chip:hover { border-color: var(--accent); }
  .active .clear { margin-left: 5px; text-decoration: none; }
  .active .clear:hover { text-decoration: underline; }

  .grid-wrap { padding: 26px 30px 60px; }
  .closest { margin: 0 0 20px; color: var(--muted); font-size: 14px; }
  .grid { display: grid; gap: 26px 20px; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); }
  .more { display: flex; align-items: center; justify-content: center; gap: 10px; padding: 30px; margin: 0; color: var(--muted); font-size: 13.5px; }

  @media (max-width: 820px) {
    .results-bar { position: static; padding: 13px 14px; }
    h1 { flex-basis: 100%; font-size: 20px; }
    .tools { width: 100%; gap: 8px; }
    .only-mobile { display: inline-flex; }
    .add span { display: none; }
    .tools .ctl { flex: 1; min-width: 0; font-size: 16px; }
    .tools .btn { height: 40px; }
    .grid-wrap { padding: 16px 14px 56px; }
    .grid { gap: 18px 12px; grid-template-columns: repeat(auto-fill, minmax(142px, 1fr)); }
  }
</style>
