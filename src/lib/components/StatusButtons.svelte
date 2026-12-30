<script>
  import Icon from './Icon.svelte';
  import { changeStatus, listsOf } from '$lib/status.js';
  let { film, children } = $props();
  let lists = $derived(listsOf(film));
  let want = $derived(lists.seen ? 'rewatch' : 'watchlist');
  let wanted = $derived(lists.watchlist || lists.rewatch);
</script>

<!-- The first button asks "want to watch (again)?", the second "seen it?". Each
     keeps its place and size; only its colour says whether it is on. -->
<div class="lists-row" role="group" aria-label="Your lists">
  <button class={want} class:on={wanted} aria-pressed={wanted} onclick={() => changeStatus(film, lists.watchlist ? 'watchlist' : want, !wanted)}>
    <Icon name={want === 'rewatch' ? 'rotate' : 'heart'} size={15} /> {want === 'rewatch' ? 'Rewatch' : 'Watchlist'}</button>
  <button class="seen" class:on={lists.seen} class:lb={lists.letterboxd} aria-pressed={lists.seen} title={lists.letterboxd ? 'From your Letterboxd import' : undefined}
          onclick={() => changeStatus(film, 'seen', !lists.seen)}><Icon name="check" size={16} stroke={2.3} /> Seen</button>
  <button class="unfinished" class:on={lists.unfinished} aria-pressed={lists.unfinished} disabled={lists.seen && !lists.unfinished}
          title={lists.seen && !lists.unfinished ? 'You’ve seen this one to the end' : 'Started, not finished'}
          onclick={() => changeStatus(film, 'unfinished', !lists.unfinished)}><Icon name="hourglass" size={14} /> Unfinished</button>
  {@render children?.()}
</div>

<style>
  .lists-row { display: flex; flex-wrap: wrap; gap: 9px; }
  .lists-row > :global(*) { display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 9px 15px; border-radius: 10px; border: 1px solid var(--border-strong);
    background: transparent; color: var(--text); font-size: 13.5px; text-decoration: none; cursor: pointer; transition: border-color .12s, background .12s; }
  .lists-row > :global(:hover:not(:disabled)) { border-color: var(--muted); }
  .lists-row > :first-child { min-width: 116px; }
  button:disabled { opacity: .42; cursor: default; }
  .on.watchlist { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); }
  .on.seen { background: var(--free); color: var(--free-ink); border-color: var(--free); }
  .on.seen.lb { background: var(--lb); color: var(--lb-ink); border-color: var(--lb); }
  .on.rewatch { background: var(--rewatch); color: var(--rewatch-ink); border-color: var(--rewatch); }
  .on.unfinished { background: var(--unfinished); color: var(--unfinished-ink); border-color: var(--unfinished); }
</style>
