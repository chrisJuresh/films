<script module>
  // On a touch screen, opening one card's buttons closes the last one's.
  const opened = $state({ id: null });
</script>

<script>
  import Poster from './Poster.svelte';
  import Icon from './Icon.svelte';
  import CopyBadge from './CopyBadge.svelte';
  import { displayDirector, displayTitle, rankLabel, watchedPercent } from '$lib/util.js';
  import { changeStatus, listsOf } from '$lib/status.js';

  // `film` is reactive and updated in place when its lists change. `gone` dims a
  // film that no longer belongs to the list on screen, instead of whisking it away.
  let { film, findPosters = false, gone = false } = $props();
  let lists = $derived(listsOf(film));
  let title = $derived(displayTitle(film.title));
  let watched = $derived(watchedPercent(film.pb_position, film.length_min, film.pb_duration));
  let open = $derived(opened.id === film.id_tspdt);  // touch screens: the buttons are behind "⋯"
  let want = $derived(lists.seen ? 'rewatch' : 'watchlist');
  let wanted = $derived(lists.watchlist || lists.rewatch);
  const set = (kind, on) => changeStatus(film, kind, on);
</script>

<article class="card" class:open class:gone>
  <a class="cover" href="/film/{film.id_tspdt}" tabindex="-1" aria-hidden="true">
    <Poster title={film.title} rank={film.manually_added ? null : film.rank} src={film.poster} lookup={findPosters ? film.id_tspdt : null} />
    {#if film.manually_added}
      <span class="rank added" title="Added by you; not in the TSPDT ranking">ADDED</span>
    {:else}
      <span class="rank" title="Number {film.rank} in the TSPDT ranking">{rankLabel(film.rank)}</span>
    {/if}
    <span class="corner">
      {#if film.download === 'downloaded'}<span class="ready">{#if film.copy}<CopyBadge {...film.copy} />{/if}<span class="lib" title="Ready to watch"><Icon name="play" size={12} /></span></span>
      {:else if film.download === 'downloading'}<span class="lib busy" title="Downloading{film.download_progress != null ? ` · ${film.download_progress}%` : ''}"><Icon name="download" size={13} stroke={2.3} /></span>
      {:else if film.download === 'wanted'}<span class="lib wait" title="Waiting for a release to download"><Icon name="clock" size={13} stroke={2.2} /></span>
      {:else if film.download === 'error'}<span class="lib bad" title="The download needs attention"><Icon name="alert" size={12} stroke={2.2} /></span>{/if}
      {#if film.is_new}<span class="new" title="New to the ranking in this edition">NEW</span>{/if}
    </span>
    <span class="tags">
      {#if lists.watchlist}<span class="tag want" title="On your watchlist"><Icon name="heart" size={12} stroke={2.2} /></span>{/if}
      {#if lists.seen}<span class="tag seen" class:lb={lists.letterboxd} title={lists.letterboxd ? 'Seen, from Letterboxd' : 'Seen'}><Icon name="check" size={13} stroke={2.6} /></span>{/if}
      {#if lists.rewatch}<span class="tag rewatch" title="Want to rewatch"><Icon name="rotate" size={13} stroke={2.2} /></span>{/if}
      {#if lists.unfinished}<span class="tag unfinished" title="Unfinished"><Icon name="hourglass" size={12} stroke={2.2} /></span>{/if}
    </span>
    {#if film.download === 'downloading' && film.download_progress != null}
      <span class="progress"><span style:width="{film.download_progress}%"></span></span>
    {:else if watched != null}
      <span class="progress watched" title="You’re {watched}% through"><span style:width="{watched}%"></span></span>
    {/if}
  </a>
  <a class="meta" href="/film/{film.id_tspdt}">
    <span class="t">{title}</span>
    <span class="s">{[film.year, displayDirector(film.director)].filter(Boolean).join(' · ')}</span>
  </a>
  <button class="more" onclick={() => (opened.id = open ? null : film.id_tspdt)} aria-expanded={open} aria-label="Lists for {title}"><Icon name={open ? 'x' : 'more'} size={17} /></button>
  <div class="acts">
    <button class={want} class:on={wanted} aria-pressed={wanted} onclick={() => set(lists.watchlist ? 'watchlist' : want, !wanted)}
            aria-label="{want === 'rewatch' ? 'Rewatch' : 'Watchlist'}: {title}" title={want === 'rewatch' ? 'Want to rewatch' : 'Watchlist'}><Icon name={want === 'rewatch' ? 'rotate' : 'heart'} size={17} /></button>
    <button class="seen" class:on={lists.seen} class:lb={lists.letterboxd} aria-pressed={lists.seen} onclick={() => set('seen', !lists.seen)}
            aria-label="Seen: {title}" title="Seen"><Icon name="check" size={18} stroke={2.4} /></button>
    {#if !lists.seen || lists.unfinished}
      <button class="unfinished" class:on={lists.unfinished} aria-pressed={lists.unfinished} onclick={() => set('unfinished', !lists.unfinished)}
              aria-label="Unfinished: {title}" title="Started, not finished"><Icon name="hourglass" size={15} /></button>
    {/if}
  </div>
</article>

<style>
  .card { position: relative; display: grid; grid-template: auto 1fr / minmax(0, 1fr); }
  .cover { grid-area: 1 / 1; position: relative; display: block; text-decoration: none; transition: transform .2s; }
  .card :global(.poster) { transition: box-shadow .2s; }
  .rank { position: absolute; top: 9px; left: 9px; background: var(--accent);
    color: var(--accent-ink); font-weight: 700; font-size: 12.5px; padding: 3px 8px;
    border-radius: 7px; font-variant-numeric: tabular-nums; box-shadow: 0 2px 8px rgba(0,0,0,.4); }
  .rank.added { padding: 5px 8px; font-size: 10px; letter-spacing: .1em; background: rgba(20,22,28,.86); color: #f4efe4;
    border: 1px solid rgba(255,255,255,.22); }
  .corner { position: absolute; top: 9px; right: 9px; display: flex; flex-direction: column; align-items: flex-end; gap: 5px; }
  .ready { display: flex; gap: 5px; }
  .new { font-size: 10px; font-weight: 700; letter-spacing: .05em; padding: 4px 7px; border-radius: 6px;
    background: rgba(20,22,28,.86); color: #f3cd80; }
  .lib { width: 23px; height: 23px; border-radius: 7px; display: grid; place-items: center; color: #fff;
    background: var(--library); box-shadow: 0 2px 8px rgba(0,0,0,.45); }
  .lib.busy :global(.icon) { animation: pulse 1.4s ease-in-out infinite; }
  .lib.wait { background: #5f6776; }
  .lib.bad { background: var(--danger-bg); }
  @keyframes pulse { 50% { opacity: .35; } }
  .progress { position: absolute; left: 8px; right: 8px; bottom: 8px; height: 4px; border-radius: 999px; background: rgba(0,0,0,.6); overflow: hidden; }
  .progress span { display: block; height: 100%; background: var(--library); border-radius: 999px; transition: width .6s ease; }
  .progress.watched span { background: var(--accent); }
  .tags { position: absolute; top: 38px; left: 9px; display: flex; gap: 5px; }
  .tag { width: 22px; height: 22px; border-radius: 6px; display: grid; place-items: center; box-shadow: 0 2px 8px rgba(0,0,0,.45); }
  .want { background: var(--accent); color: var(--accent-ink); }
  .tag.seen { background: var(--free); color: var(--free-ink); }
  .tag.seen.lb { background: var(--lb); color: var(--lb-ink); }
  .tag.rewatch { background: var(--rewatch); color: var(--rewatch-ink); }
  .tag.unfinished { background: var(--unfinished); color: var(--unfinished-ink); }

  .meta { grid-area: 2 / 1; padding: 10px 2px 0; text-decoration: none; border-radius: 6px; }
  .t { font-family: var(--font-display); font-weight: 600; font-size: 14.5px; line-height: 1.22;
    display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .s { display: block; color: var(--muted); font-size: 12px; margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  .acts { grid-area: 1 / 1; position: relative; z-index: 1; align-self: end; display: flex; gap: 8px; padding: 34px 11px 12px; border-radius: 0 0 12px 12px;
    background: linear-gradient(transparent, rgba(0,0,0,.84)); opacity: 0; pointer-events: none; transition: opacity .16s, transform .2s; }
  .acts button, .more { width: 38px; height: 38px; border-radius: 999px; border: 1px solid rgba(255,255,255,.3); padding: 0;
    background: rgba(18,18,22,.78); color: #fff; cursor: pointer; display: grid; place-items: center; transition: background .14s, border-color .14s; }
  .acts button { pointer-events: auto; }
  .acts button:hover { border-color: #fff; background: rgba(50,50,58,.9); }
  .acts .on.watchlist { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
  .acts .on.seen { background: var(--free); color: var(--free-ink); border-color: var(--free); }
  .acts .on.seen.lb { background: var(--lb); color: var(--lb-ink); border-color: var(--lb); }
  .acts .on.rewatch { background: var(--rewatch); color: var(--rewatch-ink); border-color: var(--rewatch); }
  .acts .on.unfinished { background: var(--unfinished); color: var(--unfinished-ink); border-color: var(--unfinished); }
  .more { display: none; grid-area: 1 / 1; place-self: end; margin: 0 8px 8px 0; }

  .gone .cover, .gone .meta { opacity: .38; }

  @media (hover: hover) {
    .card:hover .cover, .card:hover .acts { transform: translateY(-5px); }
    .card:hover :global(.poster) { box-shadow: 0 20px 50px rgba(0,0,0,.55); }
  }
  .card:hover .acts, .card:focus-within .acts { opacity: 1; }
  .card:not(:hover, :focus-within) .acts button { pointer-events: none; }
  .card:hover .progress, .card:focus-within .progress { opacity: 0; }

  /* No hovering on a touch screen: one small button brings up the rest. */
  @media (hover: none) {
    .more { display: grid; z-index: 2; }
    .card:not(.open) .acts { opacity: 0; }
    .card:not(.open) .acts button { pointer-events: none !important; }
    .card.open .acts { opacity: 1; align-self: stretch; flex-direction: column; justify-content: flex-end; align-items: flex-end; gap: 7px;
      padding: 8px 8px 53px; border-radius: 12px; background: linear-gradient(90deg, transparent, rgba(0,0,0,.62)); }
    .card.open .acts button { pointer-events: auto !important; }
    .card.open .progress { opacity: 0; }
    .progress { right: 54px; }
  }
</style>
