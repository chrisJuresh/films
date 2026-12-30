<script>
  import '../app.css';
  import { onMount } from 'svelte';
  import { page, navigating } from '$app/stores';
  import { afterNavigate, goto } from '$app/navigation';
  import { compressedOnly, counts, lastList } from '$lib/stores.js';
  import { LISTS, LIBRARY, currentList, listHref, openList, withParams } from '$lib/lists.js';
  import { RELEASES_URL, appVersion, getUpdate, isApp, startDesktop } from '$lib/desktop.js';
  import ConfirmDialog from '$lib/components/ConfirmDialog.svelte';
  import DemoStrip from '$lib/components/DemoStrip.svelte';
  import Filters from '$lib/components/Filters.svelte';
  import Icon from '$lib/components/Icon.svelte';
  import QualitySwitch from '$lib/components/QualitySwitch.svelte';
  import Toast from '$lib/components/Toast.svelte';

  let { data, children } = $props();
  let path = $derived($page.url.pathname);
  let params = $derived($page.url.searchParams);
  let onCatalogue = $derived(path === '/' && !$page.error);
  let onFilm = $derived(path.startsWith('/film/') && !$page.error);   // full width, no sidebar
  // The sidebar is only hidden on a film page, so it comes back scrolled as it was.
  let filtersShown = $state(false);
  $effect.pre(() => { if (!onFilm) filtersShown = onCatalogue; });
  let list = $derived(onCatalogue ? currentList(params) : null);
  let library = $derived(data.demo ? null : data.downloads);

  $effect.pre(() => { counts.set(data.counts); compressedOnly.set(!!data.compressed); });
  const countOf = (key) => (key === 'all' ? data.facets.total : $counts[key]);

  /* ---- search ---- */
  let q = $state('');
  let typing = $state(false);
  let timer;
  // Follow the address bar, except while someone is typing.
  $effect(() => { const now = params.get('q') || ''; if (!typing) q = now; });
  function onSearch(e) {
    q = e.target.value;
    clearTimeout(timer);
    timer = setTimeout(search, 220);
  }
  function search() {
    clearTimeout(timer);
    const before = onCatalogue ? params.get('q') || '' : '';
    if (q.trim() === before) return;
    // One history entry per search, not one per letter: Back leaves the search.
    goto(listHref(withParams(onCatalogue ? params : {}, { q: q.trim() })), { keepFocus: true, replaceState: onCatalogue && !!before });
  }

  /* ---- mobile drawer ---- */
  let drawer = $state(false);
  let sidebar = $state(), burger = $state();
  function openDrawer(toFilters = false) {
    drawer = true;
    requestAnimationFrame(() => {
      sidebar.scrollTo({ top: toFilters ? document.getElementById('filters').offsetTop - 16 : 0 });
      sidebar.querySelector('.drawer-close').focus({ preventScroll: true });
    });
  }
  function closeDrawer() { if (drawer) { drawer = false; burger?.focus({ preventScroll: true }); } }
  $effect(() => {
    document.body.style.overflow = drawer ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  });

  /* ---- keyboard ---- */
  function keydown(e) {
    if (e.key === 'Escape') return closeDrawer();
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.('input, textarea, select, dialog')) return;
    const box = [...document.querySelectorAll('.search input')].find((el) => el.offsetParent);
    if (box) { e.preventDefault(); box.focus(); box.select(); }
  }

  afterNavigate(({ to }) => {
    if (to?.url.pathname === '/') {
      const now = to.url.searchParams;
      lastList.set({ href: to.url.pathname + to.url.search, label: now.get('q') ? 'search' : currentList(now).label });
    } else if (['/downloads', '/letterboxd'].includes(to?.url.pathname)) {
      lastList.set({ href: to.url.pathname, label: to.url.pathname === '/downloads' ? 'Downloads' : 'Letterboxd' });
    }
  });

  let light = $state(false);
  onMount(() => {
    light = document.documentElement.dataset.theme === 'light';
    startDesktop();
    const wide = window.matchMedia('(min-width: 821px)');
    const onWide = () => { drawer = false; };
    const onOpen = () => openDrawer(true);
    wide.addEventListener('change', onWide);
    window.addEventListener('open-filters', onOpen);
    return () => { wide.removeEventListener('change', onWide); window.removeEventListener('open-filters', onOpen); };
  });
  function toggleTheme() {
    light = !light;
    document.documentElement.dataset.theme = light ? 'light' : 'dark';
    try { localStorage.setItem('tspdt-theme', light ? 'light' : 'dark'); } catch { /* private mode */ }
  }
</script>

<svelte:window onkeydown={keydown} />

{#snippet searchBox()}
  <form class="search" role="search" onsubmit={(e) => { e.preventDefault(); search(); e.currentTarget.querySelector('input').blur(); }}>
    <span class="search-ico"><Icon name="search" size={16} /></span>
    <input type="search" placeholder="Title, director or year" aria-label="Search films" value={q} oninput={onSearch}
           onfocus={() => (typing = true)} onblur={() => (typing = false)} autocomplete="off" enterkeyhint="search" />
  </form>
{/snippet}

<a class="skip" href="#content">Skip to {onCatalogue ? 'the films' : 'content'}</a>
{#if $navigating}<div class="loading-line" aria-hidden="true"></div>{/if}
{#if data.demo}<DemoStrip github={data.github} />{/if}

{#if !onFilm}
  <header class="mobilebar">
    <button class="mb-burger" bind:this={burger} onclick={() => openDrawer()} aria-label="Menu" aria-expanded={drawer}><Icon name="menu" size={20} /></button>
    {@render searchBox()}
  </header>
{/if}

<div class="app" class:has-strip={data.demo}>
    <div class="scrim" class:show={drawer} onclick={closeDrawer} aria-hidden="true"></div>
    <aside class="sidebar" class:open={drawer} hidden={onFilm} bind:this={sidebar}>
      <button class="drawer-close" onclick={closeDrawer} aria-label="Close menu"><Icon name="x" size={16} /></button>
      <a class="brand" href="/" onclick={closeDrawer}>
        <svg class="brand-mark" viewBox="0 0 13 11" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M1 0h11a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H1a1 1 0 0 1-1-1V1a1 1 0 0 1 1-1zM1 1h2v1H1zM4 1h2v1H4zM7 1h2v1H7zM10 1h2v1h-2zM1 3h5v5H1zM7 3h5v5H7zM1 9h2v1H1zM4 9h2v1H4zM7 9h2v1H7zM10 9h2v1h-2z"/></svg><span class="brand-word">FILM&nbsp;INDEX</span>
      </a>
      {@render searchBox()}
      {#if isApp && $appVersion?.available}<button class="foot-link update" onclick={getUpdate}><Icon name="download" size={15} /> Update the app to {$appVersion.latest}</button>{/if}

      <nav class="lists" aria-label="Lists">
        {#each LISTS as l (l.key)}
          <a class="list" href={openList(l, params)} aria-current={list?.key === l.key ? 'page' : undefined} onclick={closeDrawer}>
            <Icon name={l.icon} size={15} /><b>{l.label}</b><span class="n">{countOf(l.key).toLocaleString()}</span>
          </a>
        {/each}
      </nav>
      <nav class="lists" aria-label="Library">
        {#if library}
          <a class="list" href={openList(LIBRARY, params)} aria-current={list?.key === LIBRARY.key ? 'page' : undefined} onclick={closeDrawer}>
            <Icon name={LIBRARY.icon} size={15} /><b>{LIBRARY.label}</b><span class="n">{library.downloaded.toLocaleString()}</span>
          </a>
        {/if}
        {#if library || isApp}
          <a class="list" href="/downloads" aria-current={path === '/downloads' ? 'page' : undefined} onclick={closeDrawer}>
            <Icon name="download" size={15} /><b>Downloads</b>
            {#if library}
              {#if library.error}<span class="warn" title="{library.error} need{library.error === 1 ? 's' : ''} your attention"><Icon name="alert" size={13} /></span>{/if}
              <span class="n">{(library.downloading + library.wanted + library.error).toLocaleString()}</span>
            {/if}
          </a>
        {/if}
        <a class="list" href="/letterboxd" aria-current={path === '/letterboxd' ? 'page' : undefined} onclick={closeDrawer}>
          <Icon name="sync" size={15} /><b>Letterboxd</b>
        </a>
      </nav>

      {#if library}
        <section class="quality">
          <h4>Watch and save</h4>
          <QualitySwitch />
          <p>{data.compressed ? 'Smaller copies that look and sound the same.' : 'The full-size files, as they were downloaded.'}</p>
        </section>
      {/if}

      {#if filtersShown}<Filters facets={data.facets} />{/if}

      <div class="side-foot">
        {#if data.user && data.user !== 'local'}<div class="whoami" title="Signed in as {data.user}"><Icon name="user" size={15} /><span>{data.user}</span></div>{/if}
        {#if data.demo}
          <a class="foot-link" href={data.github} target="_blank" rel="noopener"><Icon name="github" size={15} /> Source code</a>
        {:else if !isApp}
          <a class="foot-link" href={RELEASES_URL} target="_blank" rel="noopener"><Icon name="monitor" size={15} /> Get the desktop app</a>
        {/if}
        <button class="foot-link" onclick={toggleTheme}><Icon name={light ? 'moon' : 'sun'} size={15} /> Switch to {light ? 'dark' : 'light'}</button>
        {#if isApp && $appVersion?.current}<span class="app-version">App version {$appVersion.current}</span>{/if}
      </div>

      {#if onCatalogue}
        <div class="drawer-done"><button class="btn primary" onclick={closeDrawer}>Show {$page.data.total?.toLocaleString()} {$page.data.total === 1 ? 'film' : 'films'}</button></div>
      {/if}
    </aside>

  <div class="content" id="content" tabindex="-1">{@render children()}</div>
</div>

<Toast />
<ConfirmDialog />

<style>
  /* Only shows if a page takes a moment, so quick changes don't flicker. */
  .loading-line { position: fixed; inset: 0 0 auto; height: 2px; z-index: 400; background: var(--accent); transform-origin: left;
    animation: load 6s .2s cubic-bezier(.1,.7,.3,1) both; }
  .quality { padding-top: 14px; border-top: 1px solid var(--border); }
  .quality h4 { margin: 0 0 9px; font-size: 12px; font-weight: 600; color: var(--muted); }
  .quality p { margin: 8px 2px 0; font-size: 12px; line-height: 1.4; color: var(--faint); }
  @keyframes load { from { transform: scaleX(0); } to { transform: scaleX(.9); } }
</style>
