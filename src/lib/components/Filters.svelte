<script>
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import Icon from './Icon.svelte';
  import { colourLabel } from '$lib/util.js';
  import { activeFilters, ageLabel, clearFilters, listHref, values, withParams } from '$lib/lists.js';

  let { facets } = $props();
  let params = $derived($page.url.searchParams);
  let countryQuery = $state('');
  let countries = $derived(facets.countries.filter((c) => c.value.toLowerCase().includes(countryQuery.trim().toLowerCase())));
  let inUse = $derived(activeFilters(params, facets.latestEdition).length);

  // The list starts again from the top whenever what it shows changes.
  const apply = (patch) => goto(listHref(withParams(params, patch)), { keepFocus: true });
  const has = (key, value) => values(params, key).includes(String(value));
  const toggle = (key, value) => {
    const now = values(params, key), v = String(value);
    apply({ [key]: now.includes(v) ? now.filter((x) => x !== v) : [...now, v] });
  };

  let age = $state(18);
  $effect(() => { age = params.has('maxage') ? +params.get('maxage') : 18; });
  let rated = $derived(facets.ages.reduce((n, a) => n + a.count, 0));
</script>

{#snippet checklist(key, options)}
  <div class="checklist">
    {#each options as o (o.value)}
      <label class="check" class:on={has(key, o.value)}>
        <input type="checkbox" checked={has(key, o.value)} onchange={() => toggle(key, o.value)} />
        <span class="cl-name">{o.value}</span><span class="cl-count">{o.count.toLocaleString()}</span>
      </label>
    {:else}<p class="none">No matches</p>{/each}
  </div>
{/snippet}

<div class="filters" id="filters">
  <div class="fhead">
    <h3>Filters</h3>
    {#if inUse}<button class="clear" onclick={() => goto(listHref(clearFilters(params)), { keepFocus: true })}>Clear all</button>{/if}
  </div>

  <section class="chips">
    <button class="chip" class:on={has('new', 1)} aria-pressed={has('new', 1)} onclick={() => toggle('new', 1)}><Icon name="sparkles" size={13} /> New in {facets.latestEdition}</button>
    {#if facets.added || has('added', 1)}
      <button class="chip" class:on={has('added', 1)} aria-pressed={has('added', 1)} onclick={() => toggle('added', 1)}><Icon name="plus" size={13} /> Added by you</button>
    {/if}
  </section>

  <section>
    <h4>Decade</h4>
    <div class="chips">
      {#each facets.decades as d (d.value)}
        <button class="chip" class:on={has('decade', d.value)} aria-pressed={has('decade', d.value)} title="{d.count.toLocaleString()} films" onclick={() => toggle('decade', d.value)}>{d.value}s</button>
      {/each}
    </div>
  </section>

  <section><h4>Genre</h4>{@render checklist('genre', facets.genres)}</section>

  <section>
    <h4>Country</h4>
    <input class="mini-search" placeholder="Find a country" aria-label="Find a country" bind:value={countryQuery} />
    {@render checklist('country', countries)}
  </section>

  <section>
    <h4>Colour</h4>
    <div class="chips">
      {#each facets.colours as c (c.value)}
        <button class="chip" class:on={has('colour', c.value)} aria-pressed={has('colour', c.value)} title="{c.count.toLocaleString()} films" onclick={() => toggle('colour', c.value)}>{colourLabel(c.value)}</button>
      {/each}
    </div>
  </section>

  {#if rated}
    <section>
      <h4>Age rating</h4>
      <input class="age-range" type="range" min="0" max="18" step="1" value={age} aria-label="Highest age rating to show" aria-valuetext={ageLabel(age)}
             oninput={(e) => (age = +e.target.value)} onchange={() => apply({ maxage: age >= 18 ? '' : age })} />
      <p class="age">{ageLabel(age)}</p>
      {#if age < 18}<p class="age note">Only {rated.toLocaleString()} films have a rating; the rest are hidden.</p>{/if}
    </section>
  {/if}
</div>

<style>
  h3 { margin: 0; font-size: 11px; font-weight: 400; text-transform: uppercase; letter-spacing: .14em; color: var(--faint); }
  .none { margin: 0; padding: 8px; font-size: 12.5px; color: var(--faint); }
  .age { margin: 6px 0 0; font-size: 12.5px; color: var(--muted); }
  .age.note { margin-top: 3px; font-size: 11.5px; color: var(--faint); }
</style>
