<script>
  import { confirmation } from '$lib/stores.js';
  let dialog = $state();
  $effect(() => { if ($confirmation) dialog?.showModal(); });
</script>

{#if $confirmation}
  {@const c = $confirmation}
  <!-- A native modal: focus stays inside, Esc cancels, and focus returns afterwards. -->
  <dialog bind:this={dialog} oncancel={(e) => { e.preventDefault(); c.resolve(false); }}
          onclick={(e) => { if (e.target === dialog) c.resolve(false); }} aria-labelledby="confirm-title">
    <div class="box">
      <h2 id="confirm-title">{c.title}</h2>
      {#if c.body}<p>{c.body}</p>{/if}
      <div class="row">
        <!-- svelte-ignore a11y_autofocus -->
        <button class="btn quiet small" autofocus onclick={() => c.resolve(false)}>{c.cancel}</button>
        <button class="btn small" class:danger={c.danger} class:primary={!c.danger} onclick={() => c.resolve(true)}>{c.action}</button>
      </div>
    </div>
  </dialog>
{/if}

<style>
  dialog { padding: 0; border: 1px solid var(--border-strong); border-radius: 16px; background: var(--surface); color: var(--text);
    box-shadow: var(--shadow); width: min(420px, calc(100vw - 32px)); }
  dialog::backdrop { background: rgba(2,3,6,.66); }
  .box { padding: 22px 22px 18px; }
  h2 { margin: 0; font: 600 20px/1.25 var(--font-display); }
  p { margin: 9px 0 0; color: var(--muted); font-size: 14px; line-height: 1.5; }
  .row { display: flex; justify-content: flex-end; gap: 9px; margin-top: 20px; }
</style>
