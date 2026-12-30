<script>
  // A button that opens a menu; `text` is shown on it, or just the icon with `label` as its name. items: [{ label, hint, icon, href, download, act, danger, checked }]
  // Falsy items are skipped, so callers can write  condition && { … }.
  import { tick } from 'svelte';
  import Icon from './Icon.svelte';
  let { label, text = null, icon = 'chevron', items = [], triggerClass = 'btn', align = 'left', onopen = () => {}, busy = false } = $props();
  let open = $state(false);
  let root = $state(), trigger = $state(), list = $state();
  let up = $state(false), shift = $state(0);          // so it always fits on the screen
  let shown = $derived(items.filter(Boolean));

  const entries = () => [...root.querySelectorAll('[role="menuitem"]')];
  async function toggle() {
    open = !open;
    if (!open) return;
    up = false; shift = 0;
    onopen();
    await tick();
    const box = list.getBoundingClientRect(), above = trigger.getBoundingClientRect().top;
    up = box.bottom > innerHeight - 8 && above > innerHeight - above;
    shift = box.right > innerWidth - 8 ? innerWidth - 8 - box.right : box.left < 8 ? 8 - box.left : 0;
    entries()[0]?.focus({ preventScroll: true });
  }
  function close(refocus) { open = false; if (refocus) trigger?.focus(); }
  function keydown(e) {
    if (!open) return;
    const all = entries(), at = all.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.stopPropagation(); close(true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); all[(at + 1) % all.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); all[(at - 1 + all.length) % all.length]?.focus(); }
    else if (e.key === 'Tab') close(false);
  }
</script>

<svelte:window onclick={(e) => { if (open && !root?.contains(e.target)) close(false); }} />

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="menu-root" bind:this={root} onkeydown={keydown}>
  <button bind:this={trigger} class={triggerClass} onclick={toggle} aria-haspopup="menu" aria-expanded={open} aria-label={label} title={label}><Icon name={icon} size={16} />{#if text} {text} <Icon name="chevron" size={14} />{/if}</button>
  {#if open}
    <div class="menu {align}" class:up style:translate="{shift}px" role="menu" aria-label={label} bind:this={list}>
      {#each shown as item}
        {#snippet inside()}
          {#if item.icon}<Icon name={item.icon} size={15} />{/if}
          <span class="text"><span>{item.label}</span>{#if item.hint}<small title={item.hint}>{item.hint}</small>{/if}</span>
          {#if item.checked}<Icon name="check" size={14} stroke={2.4} />{/if}
        {/snippet}
        {#if item.href}
          <a role="menuitem" href={item.href} download={item.download ? '' : undefined} onclick={() => close(false)}>{@render inside()}</a>
        {:else}
          <button role="menuitem" class:danger={item.danger} onclick={() => { close(true); item.act(); }}>{@render inside()}</button>
        {/if}
      {/each}
      {#if busy}<p>Looking…</p>{/if}
    </div>
  {/if}
</div>

<style>
  .menu-root { position: relative; display: inline-flex; }
  .menu { position: absolute; top: calc(100% + 7px); left: 0; z-index: 40; width: max-content; min-width: 210px; max-width: min(330px, calc(100vw - 32px));
    max-height: 330px; overflow-y: auto; padding: 6px; background: var(--surface-2); border: 1px solid var(--border-strong);
    border-radius: 13px; box-shadow: var(--shadow); }
  .menu.right { left: auto; right: 0; }
  .menu.up { top: auto; bottom: calc(100% + 7px); }
  .menu a, .menu button { display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 11px; border: 0; border-radius: 8px;
    background: transparent; color: var(--text); font-size: 13.5px; text-align: left; text-decoration: none; cursor: pointer; }
  .menu a:hover, .menu button:hover, .menu a:focus-visible, .menu button:focus-visible { background: color-mix(in srgb, var(--text) 9%, transparent); outline-offset: -2px; }
  .menu :global(.icon) { color: var(--muted); }
  .menu .danger, .menu .danger :global(.icon) { color: var(--danger); }
  .text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
  small { font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; }
  p { margin: 0; padding: 9px 11px; font-size: 12.5px; color: var(--muted); }
</style>
