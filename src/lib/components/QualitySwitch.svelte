<script module>
  // Every switch on the page shows the same choice, straight away.
  let saving = $state(null);
</script>

<script>
  // Which file this person watches and saves: the original, or the compressed copy.
  // It belongs to their account, so it is the same in the browser and in the app.
  import { invalidate } from '$app/navigation';
  import { page } from '$app/stores';
  import { api } from '$lib/api.js';
  import { toast } from '$lib/stores.js';
  let { onchange = () => {} } = $props();
  const id = $props.id();
  const CHOICES = [{ label: 'Original', compressed: false }, { label: 'Compressed', compressed: true }];
  let compressed = $derived(saving ?? !!$page.data.compressed);

  async function choose(value) {
    if (value === compressed) return;
    saving = value;
    try {
      await api('/api/settings', { method: 'POST', body: { compressed: value } });
      await Promise.all([invalidate('app:library'), onchange()]);
    } catch (e) { toast(e.message, 'error'); }
    finally { saving = null; }
  }
</script>

<div class="switch" class:right={compressed} role="radiogroup" aria-label="Which file to watch and save">
  {#each CHOICES as c (c.label)}
    <label><input type="radio" name="quality-{id}" checked={compressed === c.compressed} disabled={saving != null} onchange={() => choose(c.compressed)} />{c.label}</label>
  {/each}
</div>

<style>
  .switch { position: relative; display: grid; grid-template-columns: 1fr 1fr; padding: 3px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface); }
  .switch::before { content: ''; position: absolute; top: 3px; bottom: 3px; left: 3px; width: calc(50% - 3px); border-radius: 7px;
    background: var(--accent); transition: transform .18s ease; }
  .switch.right::before { transform: translateX(100%); }
  label { position: relative; padding: 6px 12px; border-radius: 7px; color: var(--muted); font-size: 13px; line-height: 1.3; text-align: center; cursor: pointer; transition: color .12s; }
  label:hover { color: var(--text); }
  label:has(:checked) { color: var(--accent-ink); font-weight: 600; }
  label:has(:focus-visible) { outline: 2px solid var(--accent); outline-offset: 3px; }
  input { position: absolute; opacity: 0; pointer-events: none; }
  @media (max-width: 820px) { label { padding: 10px 12px; font-size: 14px; } }
</style>
