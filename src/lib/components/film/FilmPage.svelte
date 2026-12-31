<script>
  import { onMount, untrack } from 'svelte';
  import Icon from '../Icon.svelte';
  import Poster from '../Poster.svelte';
  import StatusButtons from '../StatusButtons.svelte';
  import LibraryPanel from './LibraryPanel.svelte';
  import Player from './Player.svelte';
  import RankChart from './RankChart.svelte';
  import Releases from './Releases.svelte';
  import WhereToWatch from './WhereToWatch.svelte';
  import { afterNavigate } from '$app/navigation';
  import { api } from '$lib/api.js';
  import { FilmLibrary } from '$lib/filmLibrary.svelte.js';
  import { RELEASES_URL, appVersion, getUpdate, isApp, lastPlayed } from '$lib/desktop.js';
  import { lastList, toast } from '$lib/stores.js';
  import { colourLabel, displayDirector, displayTitle, gradientFor, rankLabel, resumeFrom, splitList, watchedPercent } from '$lib/util.js';

  // Created afresh for each film (see the route), so nothing carries over.
  let { data } = $props();
  const { film: loaded, demo } = untrack(() => data);
  const film = $state({ ...loaded });
  const title = displayTitle(film.title);
  let meta = $state.raw(untrack(() => data.knownMeta));
  let settled = $state(!!untrack(() => data.knownMeta));
  let choosing = $state(false);                      // someone opened the list of releases
  let dismissed = $state(false);                     // … or closed it
  const library = demo ? null : new FilmLibrary(film, !!untrack(() => data.downloads));

  // A film that was searched for shows what was found, until it is on its way or here.
  let listed = $derived(!!library && !dismissed && data.searched && ['none', 'waiting', 'problem', 'unreachable'].includes(library.now.state));

  onMount(() => {
    api(`/api/meta/${film.id_tspdt}`).then((m) => { if (m.enabled !== false) meta = m; }).catch(() => {}).finally(() => { settled = true; });
    if (library && location.hash === '#releases') choosing = true;   // from the Downloads page
    return library?.follow();
  });

  /* ---- going back ---- */
  let cameFromHere = $state(false);
  afterNavigate(({ from, type }) => { cameFromHere = !!from && type !== 'popstate'; });
  function back(e) {
    if (!cameFromHere || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    history.back();                                  // returns to the same spot in the list
  }

  /* ---- playing ---- */
  let position = $state(film.playback?.position || 0), length = $state(film.playback?.duration || null);
  let runtime = $derived(film.length_min || meta?.runtime);
  let percent = $derived(watchedPercent(position, runtime, length));
  let resume = $derived(resumeFrom(position, runtime, length));
  let playing = $state(null);                        // { resume } while the player is open
  // Where the player has got to. Shown once it closes: a line about it appearing above the
  // player would push the film down while someone watches it.
  let reached = null;
  function showPlace() {
    if (!reached) return;
    position = reached.position;
    length = reached.duration || length;
    reached = null;
  }
  async function play(options = {}) {
    if (!library.now.checked) await library.refresh();   // is it something a browser can play?
    showPlace();
    playing = { resume: options.resume ?? resume };
  }
  $effect(() => {
    if ($lastPlayed?.id !== film.id_tspdt) return;
    position = $lastPlayed.position;
    $lastPlayed = null;                              // used up, or it would undo “Clear”
  });
  async function forget() {
    const was = { position, duration: length };
    const send = (method, body) => api(`/api/playback/${film.id_tspdt}`, { method, body }).catch((e) => toast(e.message, 'error'));
    position = 0;
    await send('DELETE');
    toast('Your place in this film is cleared.', 'info', { key: 'status', undo: () => { position = was.position; send('POST', was); } });
  }

  /* ---- "get the app" ---- */
  let nudge = $state(false);
  onMount(() => {
    try { nudge = !demo && !isApp && matchMedia('(hover: hover)').matches && localStorage.getItem('films-hide-app-nudge') !== '1'; } catch { /* private mode */ }
  });
  function hideNudge() { nudge = false; try { localStorage.setItem('films-hide-app-nudge', '1'); } catch { /* private mode */ } }

  /* ---- facts ---- */
  // What the catalogue knows comes first: it is there from the start, so nothing under
  // it moves when the rest arrives.
  let director = $derived(displayDirector(film.director) || meta?.directors?.join(', '));
  let genres = $derived(splitList(film.genre).length ? splitList(film.genre) : meta?.genres || []);
  let certs = $derived(meta?.certifications?.length ? meta.certifications : film.certs || []);
  let cert = $derived(certs.find((c) => c.country === 'GB') || certs.find((c) => c.country === 'US') || certs[0]);
  const hours = (m) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ''}`.trim());
  const money = (n) => (n ? '$' + Number(n).toLocaleString() : null);
  let ratings = $derived([
    meta?.imdb_rating && { name: 'IMDb', value: meta.imdb_rating, href: meta.imdb_url, hint: meta.imdb_votes ? `${meta.imdb_votes} votes` : null },
    meta?.rotten && { name: 'Rotten Tomatoes', value: meta.rotten },
    (meta?.metacritic || meta?.metascore) && { name: 'Metacritic', value: meta.metacritic || `${meta.metascore}/100` },
    meta?.tmdb_rating && { name: 'TMDB', value: meta.tmdb_rating.toFixed(1), href: meta.tmdb_id ? `https://www.themoviedb.org/movie/${meta.tmdb_id}` : null }
  ].filter(Boolean));
  let facts = $derived([
    ['Director', director], ['Writer', meta?.writers?.join(', ')], ['Released', meta?.released], ['Country', meta?.country || splitList(film.country).join(', ')],
    ['Language', meta?.language], ['Awards', meta?.awards], ['Budget', money(meta?.budget)],
    ['Box office', meta?.box_office || money(meta?.revenue)], ['Production', meta?.companies?.join(', ')],
    ['Age ratings', certs.length > 1 ? certs.map((c) => `${c.country} ${c.cert}`).join(' · ') : null]
  ].filter(([, v]) => v));
</script>

<svelte:head><title>{title}{film.year ? ` (${film.year})` : ''} · Film Index</title></svelte:head>

{#if meta?.backdrop}<div class="backdrop img" style:background-image={`url("${meta.backdrop}")`}></div>
{:else}<div class="backdrop" style:background={gradientFor(film.title)}></div>{/if}

<article class="detail">
  <nav class="topline">
    <a class="back" href={$lastList.href} onclick={back}><Icon name="left" size={15} /> Back to {$lastList.label}</a>
    {#if isApp && $appVersion?.available}<button class="btn small quiet" onclick={getUpdate}><Icon name="download" size={14} /> Update the app to {$appVersion.latest}</button>{/if}
  </nav>

  <div class="top">
    <div class="poster-col"><Poster title={film.title} rank={film.manually_added ? null : film.latest_rank} src={meta?.poster} big /></div>

    <div class="info">
      <h1>{title}</h1>
      <p class="sub">{[film.year, director && `directed by ${director}`].filter(Boolean).join(', ')}</p>

      <div class="chips">
        {#if film.manually_added}<span class="chip rank added">Added by you</span>
        {:else}<span class="chip rank" title="Number {film.latest_rank} in the TSPDT ranking">{rankLabel(film.latest_rank)} in TSPDT</span>{/if}
        {#if runtime}<span class="chip">{hours(runtime)}</span>{/if}
        {#if cert}<span class="chip" title="Age rating ({cert.country})">{cert.country} {cert.cert}</span>{/if}
        {#each genres as g}<span class="chip">{g}</span>{/each}
        {#if film.colour && film.colour !== '---'}<span class="chip">{colourLabel(film.colour)}</span>{/if}
      </div>

      {#if data.meta.tmdb || data.meta.omdb}
        <div class="ratings">
          {#each ratings as r (r.name)}
            <svelte:element this={r.href ? 'a' : 'span'} class="rating" class:imdb={r.name === 'IMDb'} href={r.href || undefined} target={r.href ? '_blank' : undefined} rel={r.href ? 'noopener' : undefined} title={r.hint}>
              <b>{r.name}</b> {r.value}
            </svelte:element>
          {/each}
        </div>
      {/if}

      {#if demo}<WhereToWatch {film} trailer={meta?.trailer} />
      {:else}<LibraryPanel {film} {library} {resume} onplay={play} onchoose={() => (choosing = true)} />{/if}

      {#if percent != null}
        <div class="place">
          <div class="bar"><span style:width="{percent}%"></span></div>
          <span>{percent}% watched</span>
          <button onclick={forget}>Clear</button>
        </div>
      {/if}

      <div class="yours">
        <StatusButtons {film}>
          {#if meta?.trailer && !demo}<a href={meta.trailer} target="_blank" rel="noopener"><Icon name="video" size={15} /> Trailer</a>{/if}
        </StatusButtons>
      </div>

      {#if nudge && library?.now.state === 'ready'}
        <aside class="nudge">
          <Icon name="monitor" size={18} />
          <p><b>Watching on this computer?</b> The desktop app plays films in full quality, and can save them for offline.</p>
          <a class="btn small" href={RELEASES_URL} target="_blank" rel="noopener">Get the app</a>
          <button class="icon-btn" onclick={hideNudge} aria-label="Don’t show this again" title="Don’t show this again"><Icon name="x" size={14} /></button>
        </aside>
      {/if}
    </div>
  </div>

  {#if playing}{#key playing}<Player {film} resume={playing.resume} onposition={(position, duration) => { reached = { position, duration }; if (!playing) showPlace(); }} onclose={() => { showPlace(); playing = null; }} />{/key}{/if}
  {#if choosing || listed}{#key choosing}<Releases {library} quiet={!choosing} onclose={() => { choosing = false; dismissed = true; }} />{/key}{/if}

  {#if meta?.plot || meta?.overview}
    <section class="block"><h2 class="section-h">Synopsis</h2>{#if meta.tagline}<p class="tagline">“{meta.tagline}”</p>{/if}<p class="overview">{meta.plot || meta.overview}</p></section>
  {:else if !settled}
    <section class="block" aria-hidden="true"><div class="ghost-line"></div><div class="ghost-line"></div><div class="ghost-line short"></div></section>
  {/if}

  {#if meta?.cast?.length}
    <section class="block">
      <h2 class="section-h">Cast</h2>
      <div class="cast">
        {#each meta.cast as c}
          <div class="cast-card">
            <div class="avatar" style:background-image={c.photo ? `url("${c.photo}")` : undefined}>
              {#if !c.photo}<span>{c.name.split(' ').map((w) => w[0]).slice(0, 2).join('')}</span>{/if}
            </div>
            <div class="cn">{c.name}</div>
            {#if c.character}<div class="cc">{c.character}</div>{/if}
          </div>
        {/each}
      </div>
    </section>
  {/if}

  {#if facts.length}
    <section class="block">
      <h2 class="section-h">Details</h2>
      <dl class="facts">{#each facts as [name, value] (name)}<dt>{name}</dt><dd>{value}</dd>{/each}</dl>
    </section>
  {/if}

  <section class="block">
    <h2 class="section-h">Ranking history</h2>
    {#if film.manually_added}
      <p class="muted">You added this film, so it has no TSPDT rank and comes after the ranked ones. If a future edition includes it, it takes its place in the ranking and keeps your lists and downloads.</p>
    {:else}<RankChart history={film.history} />{/if}
  </section>
</article>

<style>
  .backdrop { position: absolute; inset: 0 0 auto 0; height: 520px; z-index: -1; opacity: .24;
    background-size: cover; background-position: center top; mask-image: linear-gradient(#000 8%, transparent), linear-gradient(90deg, rgba(0,0,0,.5) 45%, #000 85%); mask-composite: intersect; }
  :global([data-theme='light']) .backdrop.img { opacity: .15; }
  .backdrop:not(.img) { filter: blur(60px) saturate(1.2); opacity: .3; }
  :global([data-theme='light']) .backdrop:not(.img) { opacity: .16; }
  .detail { max-width: 1060px; margin: 0 auto; padding: 26px 30px 70px; }
  .topline { display: flex; align-items: center; justify-content: space-between; min-height: 32px; margin-bottom: 16px; }
  .back { display: inline-flex; align-items: center; gap: 5px; padding: 6px 10px 6px 0; color: var(--text); text-decoration: none; font-size: 14px; }
  .back:hover { text-decoration: underline; text-underline-offset: 3px; }
  .top { display: grid; grid-template-columns: 288px 1fr; gap: 36px; }
  .poster-col { position: sticky; top: 26px; align-self: start; }

  h1 { font-family: var(--font-display); font-weight: 700; font-size: clamp(28px, 4vw, 46px);
    line-height: 1.05; letter-spacing: -.02em; margin: 0 0 6px; overflow-wrap: break-word; }
  .tagline { margin: 0 0 12px; color: var(--muted); font-style: italic; font-family: var(--font-display); font-size: 16px; }
  .sub { color: var(--text); font-size: 15px; margin: 0 0 18px; }

  .chips { gap: 7px; margin-bottom: 16px; }
  .chip { background: var(--surface-2); cursor: default; }
  .chip:hover { border-color: var(--border); color: var(--muted); }
  .chip.rank { background: var(--accent); color: var(--accent-ink); border-color: var(--accent); font-weight: 700; }
  .chip.rank.added { background: var(--surface-2); color: var(--text); border-color: var(--border-strong); }
  .ratings { display: flex; flex-wrap: wrap; gap: 6px 20px; min-height: 22px; margin-bottom: 22px; font-size: 14px; font-weight: 700; font-variant-numeric: tabular-nums; }
  .rating { text-decoration: none; }
  .rating b { margin-right: 4px; font-size: 12px; font-weight: 500; color: var(--muted); }
  a.rating:hover { text-decoration: underline; text-underline-offset: 3px; }
  .place { display: flex; align-items: center; gap: 11px; margin: 14px 0 0; font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
  .place .bar { flex: 0 1 220px; }
  .place .bar span { background: var(--accent); }
  .place button { padding: 2px 4px; border: 0; background: none; color: var(--muted); font-size: 12.5px; text-decoration: underline; text-underline-offset: 2px; cursor: pointer; }
  .place button:hover { color: var(--text); }
  .yours { margin-top: 20px; }
  .nudge { display: flex; align-items: center; gap: 13px; margin-top: 22px; padding: 12px 14px; border-radius: 12px; border: 1px solid var(--border); background: var(--surface-2); }
  .nudge > :global(.icon) { color: var(--accent); }
  .nudge p { flex: 1; margin: 0; font-size: 13px; line-height: 1.45; color: var(--muted); }
  .nudge b { color: var(--text); }
  .nudge .icon-btn { border: 0; background: none; }
  .ghost-line { height: 14px; margin-bottom: 11px; border-radius: 6px; background: var(--surface-2); max-width: 74ch; }
  .ghost-line.short { max-width: 40ch; }
  .muted { margin: 0; color: var(--muted); font-size: 14px; line-height: 1.55; max-width: 74ch; }

  .block { margin-top: 36px; border-top: 1px solid var(--border); padding-top: 26px; }
  .overview { font-size: 15.5px; line-height: 1.62; color: var(--text); max-width: 74ch; margin: 0; }

  .cast { display: flex; gap: 14px; overflow-x: auto; padding-bottom: 8px; }
  .cast-card { flex: 0 0 104px; text-align: center; }
  .avatar { width: 104px; height: 104px; border-radius: 12px; background: var(--surface-2); background-size: cover;
    background-position: center; display: grid; place-items: center; border: 1px solid var(--border); margin-bottom: 8px; }
  .avatar span { font-family: var(--font-display); font-weight: 700; font-size: 26px; color: var(--faint); }
  .cn { font-size: 13px; font-weight: 600; line-height: 1.2; }
  .cc { font-size: 12px; color: var(--muted); line-height: 1.2; margin-top: 2px; }

  .facts { display: grid; grid-template-columns: 130px 1fr; gap: 10px 18px; margin: 0; font-size: 14px; }
  .facts dt { color: var(--faint); }
  .facts dd { margin: 0; }

  @media (max-width: 720px) {
    .detail { padding: 18px 16px 60px; }
    .backdrop { height: 340px; }
    .top { grid-template-columns: 1fr; gap: 22px; }
    .poster-col { position: static; max-width: 190px; }
    .facts { grid-template-columns: 104px 1fr; }
    .block { margin-top: 28px; padding-top: 22px; }
    .nudge { flex-wrap: wrap; }
  }
</style>
