// Chooses the quality while a film plays. By itself hls.js won't move between versions in different
// formats, and here the untouched picture is often HEVC in HDR and the converted ones H.264. One slow
// moment would drop it to the smallest version, and it would stay there for the rest of the film.

/** The best level this connection can carry: `speed` and bitrates are in bits a second. */
export function bestLevel(levels, speed, { lowest = 0, highest = levels.length - 1, now = -1 } = {}) {
  for (let i = highest; i > lowest; i--) {
    if (i !== now && (levels[i].loadError || levels[i].fragmentError)) continue;
    if (speed * (now >= 0 && i > now ? 0.65 : 0.9) >= levels[i].maxBitrate) return i;      // going up needs room to spare
  }
  return lowest;
}

export function chooserFor(Hls) {
  return class extends Hls.DefaultConfig.abrController {
    constructor(hls) {
      super(hls);
      // It gives up on a segment that is slow to arrive. But while the server is still converting it,
      // asking for a smaller one instead only starts that work again.
      const check = this._abandonRulesCheck;
      this._abandonRulesCheck = (loaded) => { if (this.fragCurrent?.stats.loading.first) check(loaded); };
    }
    findBestLevel(speed, lowest, highest) {
      return bestLevel(this.hls.levels, speed, { lowest, highest, now: this.lastLoadedFragLevel });
    }
  };
}
