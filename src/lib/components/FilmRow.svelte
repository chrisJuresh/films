<script>
  // One film in a list of things happening to it. `children` are the buttons.
  import Poster from './Poster.svelte';
  import { displayDirector, displayTitle } from '$lib/util.js';
  let { id, film = null, fallback = null, note, warn = false, progress = undefined, findPosters = false, children } = $props();
  let title = $derived(film ? displayTitle(film.title) : fallback || 'Unknown film');
</script>

<li>
  <a class="thumb" href="/film/{id}" tabindex="-1" aria-hidden="true"><Poster title={title} src={film?.poster} lookup={findPosters ? id : null} /></a>
  <div class="mid">
    <a class="t" href="/film/{id}">{title}</a>
    {#if film}<p class="s">{[film.year, displayDirector(film.director)].filter(Boolean).join(' · ')}</p>{/if}
    <p class="note" class:warn>{note}</p>
    {#if progress !== undefined}<div class="bar" class:unknown={progress == null}><span style:width={progress == null ? undefined : `${progress}%`}></span></div>{/if}
  </div>
  <div class="end">{@render children?.()}</div>
</li>

<style>
  li { display: flex; align-items: center; gap: 15px; padding: 11px 14px 11px 11px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface); }
  .thumb { width: 46px; flex: none; text-decoration: none; }
  .thumb :global(.ptitle) { font-size: 7px; margin: auto 3px; }
  .thumb :global(.poster) { border-radius: 6px; box-shadow: none; }
  .mid { flex: 1; min-width: 0; }
  .t { display: block; font-family: var(--font-display); font-weight: 600; font-size: 15.5px; line-height: 1.25; text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .t:hover { text-decoration: underline; text-underline-offset: 3px; }
  p { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .note { color: var(--text); font-variant-numeric: tabular-nums; white-space: normal; }
  .note.warn { color: var(--warn); }
  .bar { margin-top: 8px; }
  .end { flex: none; display: flex; align-items: center; gap: 8px; }
  .thumb :global(.wm) { display: none; }
  @media (max-width: 620px) { li { flex-wrap: wrap; } .mid { flex-basis: calc(100% - 65px); } .end { width: 100%; justify-content: flex-end; } }
</style>
