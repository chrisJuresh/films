<script>
  import { onMount } from 'svelte';
  import Icon from '../Icon.svelte';
  import { api } from '$lib/api.js';
  import { chooserFor } from '$lib/quality.js';
  import { isApp, store, stored } from '$lib/desktop.js';
  import { panel } from '$lib/panel.js';
  let { film, resume = 0, onposition, onclose } = $props();

  const base = $derived(`/api/stream/${film.id_tspdt}`);
  let video = $state(), problem = $state('');
  // svelte-ignore state_referenced_locally
  let startAt = resume > 5 ? resume : 0;
  let loadingFrom = 0;                                 // where in the film the piece being fetched starts
  let saved = 0, hls = null, closed = false, stopStreaming = () => {}, instead = null, restarts = 0;

  onMount(() => {
    start().catch((e) => { problem = e.message; });
    const leave = () => { remember(); stopStreaming(); };
    addEventListener('pagehide', leave);
    return () => { closed = true; removeEventListener('pagehide', leave); leave(); hls?.destroy(); };
  });

  /** Open the file itself if this browser can. Otherwise stream it in segments. */
  async function start() {
    const library = import('hls.js/light');               // likely needed, so fetch it at the same time
    library.catch(() => {});
    const { file, direct, picture } = await api(base);
    const original = !!picture && (await canShow(picture));
    if (closed) return;
    const streamed = async (untouched) => stream((await library).default, file, untouched);
    if (!direct || !video.canPlayType(direct) || (picture && !original)) return streamed(original);
    instead = () => streamed(false);                       // if it turns out it can't play it after all
    video.src = `${base}?file=${file}`;
  }

  /** Playing failed. Carry on from the same moment in another way, if there is one left. */
  function failed(next) {
    startAt = video?.currentTime || startAt;
    hls?.destroy(); hls = null;
    stopStreaming();
    const giveUp = () => { problem = 'This film wouldn’t play here.'; };
    if (next) next().catch(giveUp); else giveUp();
  }

  /** Can it show the untouched picture, without stuttering? Many can't manage 4K. */
  async function canShow({ type, ...picture }) {
    const source = window.ManagedMediaSource || window.MediaSource;
    if (!(source ? source.isTypeSupported(type) : video.canPlayType(type))) return false;
    try {
      const { supported, smooth } = await navigator.mediaCapabilities.decodingInfo({ type: source ? 'media-source' : 'file', video: { contentType: type, ...picture } });
      return supported && smooth;
    } catch { return true; }
  }

  async function stream(Hls, file, original) {
    const player = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const url = `${base}/film.m3u8?file=${file}&player=${player}&at=${Math.floor(startAt)}${original ? '' : '&original=0'}`;
    stopStreaming = () => { fetch(url, { method: 'DELETE', keepalive: true }).catch(() => {}); };
    if (closed) return;
    if (!Hls.isSupported()) { video.src = url; return; }     // iPhones play HLS by themselves
    const known = Number(stored('films-connection'));        // how fast it was last time, in bits a second
    hls = new Hls({
      abrController: chooserFor(Hls),
      // The server starts converting when asked for a quality's header, so say where from.
      xhrSetup: (xhr, address) => { if (address.includes('-header.mp4')) xhr.open('GET', `${address}&now=${Math.floor(video?.currentTime || startAt)}`); },
      startPosition: startAt || -1, maxBufferLength: 30, maxMaxBufferLength: 60, backBufferLength: 60,
      abrEwmaDefaultEstimate: known || 80e6,               // the first time, try the best picture and step down if it can't keep up
      fragLoadPolicy: { default: { maxTimeToFirstByteMs: 30_000, maxLoadTimeMs: 120_000,
        timeoutRetry: { maxNumRetry: 2, retryDelayMs: 0, maxRetryDelayMs: 0 }, errorRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 4000 } } }
    });
    // Judge the connection by how fast a segment arrives, not by how long it took to make.
    hls.on(Hls.Events.FRAG_LOADED, (_, { frag: { stats: { loading } } }) => { loading.start = Math.max(loading.start, loading.first); });
    hls.on(Hls.Events.FRAG_BUFFERED, () => { store('films-connection', String(Math.round(hls.bandwidthEstimate))); });
    // By itself it never starts above 1080p if the smaller versions are in another format.
    if (original) hls.on(Hls.Events.MANIFEST_PARSED, () => {
      const best = hls.levels.findIndex((l) => l.uri.includes('/original.m3u8')), { bitrate } = hls.levels[best];
      if (known && known < bitrate) return;
      hls.startLevel = best;
      // Browsers only hold about 150 MB, which is not many seconds of a 4K disc.
      hls.config.maxBufferLength = Math.min(30, 640e6 / bitrate);
      hls.config.backBufferLength = Math.min(60, 320e6 / bitrate);
    });
    hls.on(Hls.Events.FRAG_LOADING, (_, { frag }) => { if (frag.sn !== 'initSegment') loadingFrom = frag.start; });
    let recovered = false, waited = 0;
    hls.on(Hls.Events.FRAG_LOADED, () => { waited = 0; });
    hls.on(Hls.Events.ERROR, (_, e) => {
      if (!e.fatal || closed) return;
      if (e.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) { recovered = true; hls.recoverMediaError(); return; }
      // The connection or the server is away. What has arrived plays on; keep asking for the rest for five minutes.
      const status = e.response?.code || 0;
      if (e.type === Hls.ErrorTypes.NETWORK_ERROR && (status === 0 || status === 502 || status >= 504) && waited++ < 100) {
        setTimeout(() => { if (hls && !closed) { if (hls.levels.length) hls.startLoad(); else hls.loadSource(url); } }, 3000);
        return;
      }
      // Either it couldn't show the untouched picture after all, or converting has to start over.
      failed(original || restarts++ < 2 ? () => stream(Hls, file, false) : null);
    });
    hls.loadSource(url);
    hls.attachMedia(video);
  }

  /** hls.js drops what it was loading if you skip forwards. Do the same backwards, or that has to finish first. */
  function onSeeking() {
    const to = video.currentTime, { buffered } = video;
    if (!hls || !(to < loadingFrom)) return;
    for (let i = 0; i < buffered.length; i++) if (to >= buffered.start(i) && to < buffered.end(i)) return;
    hls.stopLoad(); hls.startLoad(to);
  }

  function onReady() {
    if (startAt && Math.abs(video.currentTime - startAt) > 1) video.currentTime = startAt;
    startAt = 0;
    video.play().catch(() => {});
  }
  function remember() {
    if (!video || video.ended || !(video.currentTime > 5) || Math.abs(video.currentTime - saved) < 1) return;
    saved = video.currentTime;
    const duration = Number.isFinite(video.duration) ? video.duration : null;
    onposition(saved, duration);
    api(`/api/playback/${film.id_tspdt}`, { method: 'POST', body: { position: saved, duration }, keepalive: true }).catch(() => {});
  }
  function onTime() { if (Math.abs(video.currentTime - saved) >= 10) remember(); }
  function onEnded() {
    saved = 0;                                       // nothing left to resume
    onposition(0, null);
    api(`/api/playback/${film.id_tspdt}`, { method: 'DELETE' }).catch(() => {});
  }
</script>

<section class="player" use:panel={{ onclose, block: 'center', focus: 'video' }} aria-label="Player">
  <div class="frame">
    <!-- svelte-ignore a11y_media_has_caption -->
    <video bind:this={video} controls playsinline onloadedmetadata={onReady} ontimeupdate={onTime} onseeking={onSeeking} onpause={remember} onended={onEnded}
           onerror={() => { if (!hls && video?.error) { const next = instead; instead = null; failed(next); } }}></video>
    <button class="icon-btn close" onclick={onclose} aria-label="Close player" title="Close player (Esc)"><Icon name="x" size={16} /></button>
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
  .close { position: absolute; top: 12px; right: 12px; background: rgba(18,18,22,.78); border-color: rgba(255,255,255,.3); color: #fff; }
  .close:hover { color: #fff !important; border-color: #fff !important; }
  .info { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 12px 0 0; padding: 12px 15px; border-radius: 12px; border: 1px solid var(--border);
    background: var(--surface-2); font-size: 13.5px; line-height: 1.45; }
  .info > :global(.icon) { color: var(--accent); }
  .info span { flex: 1 1 260px; color: var(--muted); }
</style>
