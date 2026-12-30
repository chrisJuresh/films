<script>
  import { rankLabel } from '$lib/util.js';
  let { history = [] } = $props();

  const H = 230, pad = { l: 48, r: 20, t: 22, b: 30 };
  let width = $state(1000);                          // drawn at its real size, so the labels stay readable on a phone
  let W = $derived(Math.max(240, width));
  // One point a year: an edition published twice in a year counts once, at its latest.
  let pts = $derived([...new Map(history.filter((h) => h.position > 0).map((h) => [h.poll_year, h])).values()]);
  let best = $derived(pts.reduce((a, b) => (b.position <= a.position ? b : a), pts[0]));

  function fmt(n) {
    if (n < 1000) return String(n);
    const k = n / 1000;
    return (k < 10 ? k.toFixed(1).replace(/\.0$/, '') : Math.round(k)) + 'k';
  }

  function niceTicks(min, max) {
    if (min === max) return [min];
    const raw = new Set([min, max]);
    for (let e = 0; e <= 6; e++) { const v = 10 ** e; if (v > min && v < max) raw.add(v); }
    const sorted = [...raw].sort((a, b) => a - b);
    const minGap = (Math.log10(max) - Math.log10(min)) * 0.14;   // keep labels visually apart
    const kept = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const v = sorted[i], isMax = i === sorted.length - 1;
      if (Math.log10(v) - Math.log10(kept[kept.length - 1]) >= minGap) kept.push(v);
      else if (isMax) kept[kept.length - 1] = v;                  // keep max; drop the too-close neighbour
    }
    const seen = new Set(), out = [];                             // no duplicate labels
    for (const v of kept) { const l = fmt(v); if (!seen.has(l)) { seen.add(l); out.push(v); } }
    return out;
  }

  function build(pts, W) {
    if (pts.length < 2) return null;
    const years = pts.map((p) => p.poll_year);
    const positions = pts.map((p) => p.position);
    const logs = positions.map((p) => Math.log10(p));
    const minY = Math.min(...years), maxY = Math.max(...years);
    const minP = Math.min(...positions), maxP = Math.max(...positions);
    const minL = Math.min(...logs), maxL = Math.max(...logs);
    const spanL = maxL - minL;
    const plotH = H - pad.t - pad.b;
    const x = (yr) => pad.l + (maxY === minY ? 0.5 : (yr - minY) / (maxY - minY)) * (W - pad.l - pad.r);
    // rank 1 (best) at top; higher rank number lower down
    const y = (lg) => spanL === 0 ? pad.t + plotH / 2 : pad.t + (lg - minL) / spanL * plotH;

    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.poll_year).toFixed(1)},${y(Math.log10(p.position)).toFixed(1)}`).join(' ');
    const area = `${line} L${x(maxY).toFixed(1)},${H - pad.b} L${x(minY).toFixed(1)},${H - pad.b} Z`;
    const dots = pts.map((p) => ({ cx: x(p.poll_year), cy: y(Math.log10(p.position)), yr: p.poll_year, pos: p.position }));
    const gridY = niceTicks(minP, maxP).map((v) => ({ v, gy: y(Math.log10(v)) }));
    const last = dots[dots.length - 1];
    const first = dots[0];
    const labelY = Math.min(Math.max(last.cy - 12, pad.t + 6), H - pad.b - 6);
    return { line, area, dots, gridY, minY, maxY, last, first, labelY };
  }
  let g = $derived(build(pts, W));
</script>

{#if pts.length > 1 && pts.every((p) => p.position === pts[0].position)}
  <p class="summary"><b>{rankLabel(pts[0].position)}</b> in every edition since {pts[0].poll_year}.</p>
{:else if g}
  <p class="summary">Now <b>{rankLabel(pts.at(-1).position)}</b>{#if best.position < pts.at(-1).position}, at its highest <b>{rankLabel(best.position)}</b> in {best.poll_year}{:else}, its highest yet{/if}.</p>
  <div bind:clientWidth={width}><svg class="spark" viewBox="0 0 {W} {H}" height={H} role="img" aria-label="Rank each year from {g.minY} to {g.maxY}">
    <defs>
      <linearGradient id="sg" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="var(--accent)" stop-opacity=".24" />
        <stop offset="1" stop-color="var(--accent)" stop-opacity="0" />
      </linearGradient>
    </defs>

    <!-- y gridlines + rank labels -->
    {#each g.gridY as t}
      <line x1={pad.l} y1={t.gy} x2={W - pad.r} y2={t.gy} stroke="var(--border)" stroke-width="1" />
      <text x={pad.l - 8} y={t.gy + 3.5} text-anchor="end" font-size="13" fill="var(--faint)">#{fmt(t.v)}</text>
    {/each}

    <!-- area + line -->
    <path d={g.area} fill="url(#sg)" />
    <path d={g.line} fill="none" stroke="var(--accent)" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" />

    <!-- points -->
    {#each g.dots as d}
      <circle cx={d.cx} cy={d.cy} r="3.5" fill="var(--accent)" />
      <circle cx={d.cx} cy={d.cy} r="13" fill="transparent"><title>{d.yr}: {rankLabel(d.pos)}</title></circle>
    {/each}
    <!-- highlight latest edition (rank value is already on the y-axis) -->
    <circle cx={g.last.cx} cy={g.last.cy} r="5" fill="var(--accent)" stroke="var(--bg)" stroke-width="2" />

    <!-- x year labels -->
    <text x={g.first.cx} y={H - 9} text-anchor="start" font-size="13" fill="var(--faint)">{g.minY}</text>
    <text x={g.last.cx} y={H - 9} text-anchor="end" font-size="13" fill="var(--faint)">{g.maxY}</text>
  </svg></div>
{:else}
  <p class="none">This is its first year in the ranking.</p>
{/if}

<style>
  .spark { width: 100%; display: block; }
  .summary { margin: 0 0 12px; color: var(--muted); font-size: 14px; }
  .summary b { color: var(--text); }
  .none { color: var(--faint); font-size: 13px; }
</style>
