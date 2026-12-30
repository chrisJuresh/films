<script>
  // Demo only: there is no library here, so "watch" means where it is licensed.
  // Availability comes from TMDB's JustWatch feed.
  import { onMount } from 'svelte';
  import Icon from '../Icon.svelte';
  import { api } from '$lib/api.js';
  let { film, trailer = null } = $props();

  let where = $state(null);                          // { enabled, regions: { CC: { link, stream, rent, buy, free } }, region, regionNames }
  let region = $state('');
  onMount(async () => {
    try { region = localStorage.getItem('films-region') || ''; } catch { /* private mode */ }
    where = await api(`/api/where/${film.id_tspdt}`).catch(() => ({ enabled: false }));
    if (!where.regionNames?.some((r) => r.code === region)) region = where.region || '';
  });
  function pick(e) { region = e.target.value; try { localStorage.setItem('films-region', region); } catch { /* private mode */ } }

  let offers = $derived(where?.regions?.[region] || null);
  let name = $derived(where?.regionNames?.find((r) => r.code === region)?.name || region);
  // Only countries with something to offer, plus the one chosen.
  let countries = $derived((where?.regionNames || []).filter((r) => r.code === region || where.regions?.[r.code]));
  let elsewhere = $derived(countries.filter((r) => r.code !== region).length);
  const KINDS = [['free', 'Free'], ['stream', 'Stream'], ['rent', 'Rent'], ['buy', 'Buy']];
  let rows = $derived(KINDS.filter(([k]) => offers?.[k]?.length).map(([k, label]) => ({ label, services: offers[k] })));
</script>

{#if trailer}<div class="cta"><a class="btn primary" href={trailer} target="_blank" rel="noopener"><Icon name="video" size={16} /> Trailer</a></div>{/if}
<section class="where">
  <div class="wh-head">
    <h2>Where to watch</h2>
    {#if countries.length > 1}
      <select class="ctl" value={region} onchange={pick} aria-label="Country">
        {#each countries as r (r.code)}<option value={r.code}>{r.name}</option>{/each}
      </select>
    {/if}
  </div>
  {#if !where}
    <p class="wh-msg"><Icon name="sync" size={13} spin /> Checking where this is streaming</p>
  {:else if where.enabled === false}
    <p class="wh-msg">Can’t check availability right now.</p>
  {:else if rows.length}
    <div class="wh-rows">
      {#each rows as row (row.label)}
        <div class="wh-row">
          <span class="wh-kind">{row.label}</span>
          <div class="wh-provs">
            {#each row.services as p (p.name)}
              <span class="wh-prov">{#if p.logo}<img src={p.logo} alt="" loading="lazy" width="22" height="22" />{/if}<span>{p.name}</span></span>
            {/each}
          </div>
        </div>
      {/each}
    </div>
    <p class="wh-foot"><a href={offers.link} target="_blank" rel="noopener">See prices and links on JustWatch</a></p>
  {:else}
    <p class="wh-msg">Not available to stream, rent or buy in {name || 'your country'} right now.{elsewhere ? ` It is in ${elsewhere} other ${elsewhere === 1 ? 'country' : 'countries'}; pick one above.` : ''}</p>
    <p class="wh-foot">Availability from <a href="https://www.justwatch.com" target="_blank" rel="noopener">JustWatch</a>.</p>
  {/if}
</section>

<style>
  .cta { display: flex; }
  .where { margin-top: 18px; padding: 14px 16px 13px; border-radius: 13px;
    border: 1px solid var(--border); background: var(--surface-2); }
  .wh-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  h2 { margin: 0; font-size: 15px; font-weight: 600; }

  .wh-rows { display: flex; flex-direction: column; gap: 9px; margin-top: 11px; }
  .wh-row { display: flex; align-items: flex-start; gap: 12px; }
  .wh-kind { flex: none; width: 54px; padding-top: 5px; font-size: 11px; font-weight: 600; color: var(--faint);
    text-transform: uppercase; letter-spacing: .08em; }
  .wh-provs { display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
  .wh-prov { display: inline-flex; align-items: center; gap: 7px; padding: 4px 10px 4px 4px; border-radius: 999px;
    border: 1px solid var(--border); background: var(--surface); font-size: 12.5px; }
  /* Providers ship their own brand colour; a fixed radius keeps a row of mixed
     logos looking like one set. */
  .wh-prov img { width: 22px; height: 22px; border-radius: 6px; object-fit: cover; flex: none; background: var(--surface-2); }
  .wh-prov > span { white-space: nowrap; }

  .wh-msg { margin: 11px 0 0; font-size: 13px; color: var(--muted); line-height: 1.5;
    display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .wh-foot { margin: 11px 0 0; font-size: 11.5px; color: var(--faint); line-height: 1.5; }
  .wh-foot a { color: var(--muted); text-decoration: underline; text-underline-offset: 2px; }
  .wh-foot a:hover { color: var(--text); }
</style>
