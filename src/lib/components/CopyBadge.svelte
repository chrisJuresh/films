<script>
  // How a film's compressed copy is coming along: an outline while it waits, a ring that
  // fills while it is made, solid once it is there.
  import Icon from './Icon.svelte';
  let { state, percent = null } = $props();
  let label = $derived(state === 'done' ? 'Compressed' : state === 'queued' ? 'Waiting to be compressed'
    : percent == null ? 'Getting ready to compress' : `Compressing · ${percent}%`);
</script>

<span class="copy {state}" class:unknown={percent == null} title={label}>
  {#if state === 'working'}
    <svg viewBox="0 0 23 23" aria-hidden="true">
      <rect x="1" y="1" width="21" height="21" rx="6" pathLength="100" />
      <rect class="done" x="1" y="1" width="21" height="21" rx="6" pathLength="100" stroke-dasharray="{percent ?? 25} 100" />
    </svg>
  {/if}
  <Icon name="compress" size={13} stroke={2.4} />
</span>

<style>
  .copy { position: relative; width: 23px; height: 23px; border-radius: 7px; display: grid; place-items: center; color: #fff;
    background: rgba(20,22,28,.86); box-shadow: 0 2px 8px rgba(0,0,0,.45); }
  .copy.done { background: var(--library); }
  .queued { color: rgba(255,255,255,.62); outline: 1.5px dashed rgba(255,255,255,.42); outline-offset: -1.5px; }
  svg { position: absolute; inset: 0; width: 100%; height: 100%; }
  rect { fill: none; stroke: rgba(255,255,255,.2); stroke-width: 2; }
  rect.done { stroke: #6aa9ff; transition: stroke-dasharray .6s ease; }
  .unknown rect.done { animation: round 1.8s linear infinite; }
  @keyframes round { to { stroke-dashoffset: -100; } }
</style>
