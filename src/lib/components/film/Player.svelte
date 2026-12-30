<script>
  import { onMount } from 'svelte';
  import Icon from '../Icon.svelte';
  import Menu from '../Menu.svelte';
  import { api } from '$lib/api.js';
  import { aheadNeeded, pickVersion, reach, screenSize, versionLabel } from '$lib/quality.js';
  import { isApp, store, stored } from '$lib/desktop.js';
  import { panel } from '$lib/panel.js';
  let { film, resume = 0, onposition, onclose } = $props();

  const base = $derived(`/api/stream/${film.id_tspdt}`);
  let video = $state(), problem = $state('');
  let about = $state.raw(null);                        // what the server says about the film's file
  let version = $state.raw(null);                      // the one playing. It only changes if you pick another
  let wanted = $state(stored('films-quality') || 'screen');
  let waiting = $state.raw(null);                      // while getting far enough ahead: { seconds, tooSlow }
  // svelte-ignore state_referenced_locally
  let startAt = resume > 5 ? resume : 0;
  let loadingFrom = 0;                                 // where in the film the piece being fetched starts
  let saved = 0, hls = null, closed = false, stopStreaming = () => {}, restarts = 0, turn = 0;

  onMount(() => {
    start().catch((e) => { problem = e.message; });
    const leave = () => { remember(); stopStreaming(); };
    addEventListener('pagehide', leave);
    return () => { closed = true; clearTimeout(leaving); removeEventListener('pagehide', leave); leave(); release(); hls?.destroy(); };
  });

  async function start() {
    const library = import('hls.js/light');               // likely needed, so fetch it at the same time
    library.catch(() => {});
    const found = await api(base);
    const [original] = found.versions, untouched = original.name === 'original';
    const able = !untouched || (await canShow({ ...original, framerate: found.framerate }));
    if (!able) found.versions = found.versions.slice(1);
    if (found.bitrate > 4e6) await measure(found);
    if (closed) return;
    const { default: Hls } = await library;
    about = found;
    if (!turn) await play(Hls);
  }

  /** Play the version that suits, from `startAt`. The file itself is simplest, where the connection has
   *  speed to spare; otherwise it comes in pieces, to know how far ahead they are. */
  async function play(Hls) {
    if (closed) return;
    known = null; stalls = 0;
    version = pickVersion(about.versions, wanted, { screen: screenSize(screen, devicePixelRatio), speed: speed(), profile: about.profile, bitrate: about.bitrate, from: startAt });
    const asItIs = version.name === 'original' || (wanted === 'screen' && about.versions[0].name !== 'original');
    if (asItIs && about.direct && video.canPlayType(about.direct) && about.bitrate * 2 < speed()) video.src = `${base}?file=${about.file}`;
    else stream(Hls);
  }

  /** Stop, and carry on from the same moment with whichever version `wanted` now means. */
  async function restart() {
    const mine = ++turn;
    startAt = video?.currentTime || startAt;
    release();
    hls?.destroy(); hls = null;
    stopStreaming();
    const { default: Hls } = await import('hls.js/light');
    if (mine === turn) await play(Hls);
  }
  function choose(name) {
    wanted = name;
    store('films-quality', name === 'screen' ? null : name);
    problem = '';
    if (about) restart().catch((e) => { problem = e.message; });
  }
  /** Playing failed: go on without that version if it was the untouched one, or try the same again. */
  function failed() {
    const untouched = version.name === 'original';
    about = { ...about, direct: null, versions: about.versions.filter((v) => !untouched || v !== version) };
    if (untouched || restarts++ < 2) restart().catch(giveUp); else giveUp();
  }
  const giveUp = () => { release(); problem = 'This film wouldn’t play here.'; };

  /** Can it show the untouched picture, without stuttering? Many can't manage 4K. */
  async function canShow({ codec, name, ...picture }) {
    const source = window.ManagedMediaSource || window.MediaSource, contentType = `video/mp4; codecs="${codec}"`;
    if (!(source ? source.isTypeSupported(contentType) : video.canPlayType(contentType))) return false;
    try {
      const { supported, smooth } = await navigator.mediaCapabilities.decodingInfo({ type: source ? 'media-source' : 'file', video: { contentType, ...picture } });
      return supported && smooth;
    } catch { return true; }
  }

  /* ---- the connection's speed, in bits a second ---- */
  let arrived = [];                                    // the latest big pieces: { bytes, ms }
  function speed() {
    const ms = arrived.reduce((sum, p) => sum + p.ms, 0);
    return ms ? (arrived.reduce((sum, p) => sum + p.bytes, 0) * 8000) / ms : 40e6;
  }
  /** Small pieces, such as a black screen, arrive too fast to say much. */
  function timed(bytes, ms) { if (bytes > 1e6 && ms > 0) arrived = [...arrived, { bytes, ms }].slice(-8); }
  /** Fetch a little of the film to see how fast it comes. */
  async function measure({ file }) {
    const stop = new AbortController(), limit = setTimeout(() => stop.abort(), 4000);
    try {
      const body = (await fetch(`${base}?file=${file}`, { headers: { Range: 'bytes=0-24999999' }, cache: 'no-store', signal: stop.signal })).body.getReader();
      let bytes = 0, from = performance.now(), last = from, warm = false;
      while (!(warm && last - from > 700)) {
        const { done, value } = await body.read();
        if (done) break;
        last = performance.now();
        bytes += value.length;
        if (!warm && last - from > 300) { warm = true; bytes = 0; from = last; }      // it takes a moment to get going
      }
      timed(bytes, last - from);
    } catch { /* go by the usual speed */ } finally { clearTimeout(limit); stop.abort(); }
  }

  /* ---- getting far enough ahead ----
     The film is held at speed 0, so to the controls it is playing, and pausing still works. */
  let timer = null, rate = 1, stalls = 0, pieces = [], known = null;
  const parts = () => Array.from(video.buffered, (_, i) => [video.buffered.start(i), video.buffered.end(i)]);
  const GAP = 0.4;                                     // parts can start a moment late, or miss a little sound where they meet
  const ahead = () => parts().reduce((to, [start, end]) => (start <= to + GAP && end > to ? end : to), video.currentTime) - video.currentTime;
  /** How far ahead the browser has room for, which hls.js is told as the film goes on. */
  function room() {
    const next = reach(hls.levels[0]?.details?.fragments ?? [], { version, profile: about.profile, bitrate: about.bitrate, from: startAt || video.currentTime });
    hls.config.maxBufferLength = hls.config.maxMaxBufferLength = next.until;
    return next.held;
  }
  /** If the film stands just before a part that is here, step to it. (hls.js won't at speed 0.) */
  function stepOver() {
    const { currentTime } = video, all = parts();
    const next = !all.some(([start, end]) => start <= currentTime && end > currentTime + 0.05) && all.find(([start]) => start > currentTime && start < currentTime + GAP);
    if (next) video.currentTime = next[0] + 0.001;
    return !!next;
  }
  /** How many seconds of film arrive each second, once four pieces have. Before that, what it was last time. */
  function pace() {
    if (pieces.length > 3) known = pieces.slice(1).reduce((sum, p) => sum + p.seconds, 0) / ((pieces.at(-1).at - pieces[0].at) / 1000 || 1);
    return known;
  }
  function hold() {
    if (!hls || timer || !video) return;
    rate = video.playbackRate || 1;
    pieces = [];
    const since = Date.now();
    const look = () => {
      if (stepOver()) return;
      const from = video.currentTime, left = (video.duration || Infinity) - from, now = ahead(), most = room() - 0.5;
      const { seconds: need, last } = aheadNeeded({ version, profile: about.profile, bitrate: about.bitrate, from, speed: speed(), rate, pace: pace(), stalls, held: most });
      if (!video.seeking && now > 0 && now >= Math.min(need, most, left - 1)) return release();
      video.playbackRate = 0;
      if (Date.now() - since < 1200) return;
      const gain = pace() || (version.name === 'original' ? speed() / version.bitrate : 1);
      waiting = { time: duration((Math.min(need, most, left) - now) / gain), tooSlow: !last };
    };
    timer = setInterval(look, 200);
    look();
  }
  const duration = (s) => (s > 90 ? `${Math.round(s / 60)}\u00a0minutes` : `${s > 15 ? Math.ceil(s / 5) * 5 : Math.max(1, Math.ceil(s))}\u00a0s`);
  function release() {
    clearInterval(timer);
    if (timer && video) video.playbackRate = rate;
    timer = null; waiting = null;
  }

  function stream(Hls) {
    const player = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const url = `${base}/film.m3u8?file=${about.file}&player=${player}&at=${Math.floor(startAt)}&quality=${version.name}`;
    stopStreaming = () => { fetch(url, { method: 'DELETE', keepalive: true }).catch(() => {}); };
    if (!Hls.isSupported()) { video.src = url; return; }     // iPhones play HLS by themselves
    hls = new Hls({
      startPosition: startAt || -1, maxBufferLength: 1, maxMaxBufferLength: 1, maxBufferHole: GAP, backBufferLength: Math.min(60, 8e7 / version.bitrate),
      fragLoadPolicy: { default: { maxTimeToFirstByteMs: 30_000, maxLoadTimeMs: 120_000,
        timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 4000 } } }
    });
    let recovered = false, waited = 0;
    hls.on(Hls.Events.LEVEL_LOADED, room);
    hls.on(Hls.Events.FRAG_LOADING, (_, { frag }) => { if (frag.sn !== 'initSegment') loadingFrom = frag.start; });
    hls.on(Hls.Events.FRAG_LOADED, (_, { frag: { sn, duration, stats: { loading, loaded } } }) => {
      waited = 0;
      if (sn === 'initSegment') return;
      timed(loaded, loading.end - loading.first);          // how fast it came, not how long it took to make
      pieces.push({ at: performance.now(), seconds: duration });
    });
    hls.on(Hls.Events.ERROR, (_, e) => {
      if (!e.fatal || closed) return;
      if (e.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; hls.recoverMediaError(); return; }
      // The connection or the server is away. What has arrived plays on; keep asking for the rest for five minutes.
      const status = e.response?.code || 0;
      if (e.type === Hls.ErrorTypes.NETWORK_ERROR && (status === 0 || status === 502 || status >= 504) && waited++ < 100) {
        setTimeout(() => { if (hls && !closed) { if (hls.levels.length) hls.startLoad(); else hls.loadSource(url); } }, 3000);
        return;
      }
      failed();
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  }

  function onSeeking() {
    if (!hls || ahead() > 0) return;
    // hls.js drops what it was loading if you skip forwards. Do the same backwards, or that has to finish first.
    if (video.currentTime < loadingFrom) { hls.stopLoad(); hls.startLoad(video.currentTime); }
    pieces = [];
    hold();
  }
  function onStalled() {
    if (!hls || timer || video.seeking || !(video.currentTime > 0)) return;
    if (stepOver()) return;
    stalls++;                                          // it ran dry after all, so get further ahead this time
    hold();
  }

  function onReady() {
    if (startAt && Math.abs(video.currentTime - startAt) > 1) video.currentTime = startAt;
    startAt = 0;
    hold();
    video.play().catch(() => {});
  }

  let choices = $derived.by(() => {
    if (!about) return [];
    const [first, ...rest] = about.versions, original = first.name === 'original';
    const pick = (name, label, hint) => ({ label, hint, checked: wanted === name, act: () => choose(name) });
    return [pick('screen', 'Best for this screen', wanted === 'screen' ? `Now ${versionLabel(version)}` : 'Whatever will play without stopping'),
      ...(original ? [pick('original', versionLabel(first), `${Math.round(first.bitrate / 1e6) || 1} Mb/s`)] : []),
      ...(original ? rest.filter((v) => v.width < first.width) : about.versions).map((v) => pick(v.name, versionLabel(v), `About ${Math.round(v.bitrate / 1e6)} Mb/s`))];
  });
  /** What to offer if this version can't get here in time: the best that can, or if the server can't
   *  convert it fast enough, the next one down. */
  let easier = $derived(waiting?.tooSlow && (version.name !== 'original' ? about.versions[about.versions.indexOf(version) + 1] : pickVersion(about.versions, 'screen', { screen: screenSize(screen, devicePixelRatio), speed: speed(), profile: about.profile, bitrate: about.bitrate })));

  /* The buttons over the film come and go with the browser's own controls. */
  let near = $state(true), leaving;
  function stir() {
    near = true;
    clearTimeout(leaving);
    leaving = setTimeout(() => { near = !video || video.paused || !!waiting; if (near) stir(); }, 3000);
  }

  function remember() {
    if (!video || video.ended || !(video.currentTime > 5) || Math.abs(video.currentTime - saved) < 1) return;
    saved = video.currentTime;
    const duration = Number.isFinite(video.duration) ? video.duration : null;
    onposition(saved, duration);
    api(`/api/playback/${film.id_tspdt}`, { method: 'POST', body: { position: saved, duration }, keepalive: true }).catch(() => {});
  }
  function onTime() { if (hls) room(); if (Math.abs(video.currentTime - saved) >= 10) remember(); }
  function onEnded() {
    saved = 0;                                       // nothing left to resume
    onposition(0, null);
    api(`/api/playback/${film.id_tspdt}`, { method: 'DELETE' }).catch(() => {});
  }
</script>

<section class="player" use:panel={{ onclose, block: 'center', focus: 'video' }} aria-label="Player">
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="frame" onpointermove={stir} onpointerdown={stir} onfocusin={stir}>
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} controls playsinline onloadedmetadata={onReady} ontimeupdate={onTime} onseeking={onSeeking} onwaiting={onStalled} onplaying={stir} onpause={() => { remember(); stir(); }} onended={onEnded}
           onerror={() => { if (!hls && video?.error) failed(); }}></video>
    <div class="over" class:away={!near}>
      {#if version && !problem}<Menu label="Picture quality" text={versionLabel(version)} icon="video" triggerClass="btn small dark" align="right" items={choices} />{/if}
      <button class="icon-btn dark" onclick={onclose} aria-label="Close player" title="Close player (Esc)"><Icon name="x" size={16} /></button>
    </div>
    {#if waiting}
      <div class="wait" role="status">
        {#if !waiting.tooSlow}
          <span>Getting far enough ahead to play without stopping. About {waiting.time}.</span>
        {:else if easier && easier !== version}
          <span>{version.name === 'original' ? 'The original' : versionLabel(version)} is arriving too slowly to play without stopping. {versionLabel(easier)} should play straight through.</span>
          <button class="btn small primary" onclick={() => choose(easier.name)}>Use {versionLabel(easier)}</button>
        {:else}
          <span>Getting as far ahead as this browser can, about {waiting.time}. It’s arriving slowly, so the film may still stop later.</span>
        {/if}
        <button class="btn small dark" onclick={release}>Play now</button>
      </div>
    {/if}
  </div>
  {#if problem}
    <p class="info"><Icon name="alert" size={16} /><span>{problem} {isApp ? 'Try the Watch button, which opens it in mpv.' : 'The desktop app can play it, or you can save a copy.'}</span></p>
  {/if}
</section>

<style>
  .player { margin-top: 30px; outline: none; }
  video:focus-visible { outline: none; }
  .frame { position: relative; }
  video { width: 100%; aspect-ratio: 16 / 9; max-height: 78vh; min-height: 240px; border-radius: 14px; background: #000; display: block; }
  .over { position: absolute; top: 12px; right: 12px; display: flex; align-items: center; gap: 8px; transition: opacity .3s; }
  .over.away:not(:has(:focus-visible), :has([aria-expanded="true"])) { opacity: 0; pointer-events: none; }
  .frame :global(.dark) { background: rgba(18,18,22,.78); border-color: rgba(255,255,255,.3); color: #fff; }
  .frame :global(.dark:hover) { color: #fff !important; border-color: #fff !important; }
  .wait { position: absolute; left: 50%; top: 50%; translate: -50% -50%; width: max-content; max-width: min(420px, calc(100% - 32px)); display: flex; flex-wrap: wrap; justify-content: center; gap: 10px;
    padding: 14px 18px; border-radius: 13px; background: rgba(18,18,22,.86); color: #fff; font-size: 14px; line-height: 1.45; text-align: center; }
  .wait span { flex: 1 1 100%; text-wrap: balance; }
  @media (max-width: 600px) { .wait { padding: 9px 12px; gap: 8px; font-size: 13px; line-height: 1.35; } }
  .info { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 12px 0 0; padding: 12px 15px; border-radius: 12px; border: 1px solid var(--border);
    background: var(--surface-2); font-size: 13.5px; line-height: 1.45; }
  .info > :global(.icon) { color: var(--accent); }
  .info span { flex: 1 1 260px; color: var(--muted); }
</style>
