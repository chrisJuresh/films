<script>
  import { fly } from 'svelte/transition';
  import { toasts, dismissToast } from '$lib/stores.js';
  import Icon from './Icon.svelte';
  const ICON = { ok: 'check', error: 'alert', info: 'info' };
</script>

<div class="wrap" aria-live="polite">
  {#each $toasts as t (t.id)}
    <div class="toast {t.type}" transition:fly={{ y: 16, duration: 200 }}>
      <span class="ic"><Icon name={ICON[t.type]} size={13} stroke={2.4} /></span>
      <span class="msg">{t.message}</span>
      {#if t.undo}<button class="undo" onclick={() => { dismissToast(t.id); t.undo(); }}>Undo</button>{/if}
      <button class="x" onclick={() => dismissToast(t.id)} aria-label="Dismiss"><Icon name="x" size={13} stroke={2.2} /></button>
    </div>
  {/each}
</div>

<style>
  .wrap { position: fixed; right: 18px; bottom: 18px; z-index: 300; display: flex;
    flex-direction: column; gap: 10px; width: max-content; max-width: min(400px, calc(100vw - 28px)); }
  .toast { display: flex; align-items: center; gap: 10px; padding: 11px 10px 11px 14px;
    background: var(--surface-2); color: var(--text); border: 1px solid var(--border-strong);
    border-radius: 12px; box-shadow: var(--shadow); font-size: 13.5px; line-height: 1.4; }
  .msg { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .ic { display: grid; place-items: center; width: 21px; height: 21px; border-radius: 999px; flex: none;
    background: var(--accent); color: var(--accent-ink); }
  .error { border-color: color-mix(in srgb, var(--danger) 55%, var(--border-strong)); }
  .error .ic { background: var(--danger); color: #fff; }
  .ok .ic { background: var(--free); color: var(--free-ink); }
  .undo { flex: none; padding: 5px 11px; border-radius: 8px; border: 1px solid var(--border-strong); background: transparent;
    color: var(--accent); font-size: 13px; font-weight: 700; cursor: pointer; }
  .undo:hover { border-color: var(--accent); }
  .x { flex: none; display: grid; place-items: center; width: 26px; height: 26px; border: 0; border-radius: 7px; background: none;
    color: var(--faint); cursor: pointer; }
  .x:hover { color: var(--text); }
  /* At the top on a phone, clear of the thumb and of buttons fixed to the bottom. */
  @media (max-width: 820px) { .wrap { left: 12px; right: 12px; top: calc(68px + env(safe-area-inset-top)); bottom: auto; width: auto; max-width: none; } }
</style>
