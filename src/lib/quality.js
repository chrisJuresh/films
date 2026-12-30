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
      // It gives up on a segment after half its length, which a big one often needs anyway, and even
      // while the server is still converting it. Starting over with a smaller one then takes longer.
      const check = this._abandonRulesCheck;
      this._abandonRulesCheck = (loaded) => { const { first } = this.fragCurrent?.stats.loading || {}; if (first && performance.now() - first > 4000) check(loaded); };
    }
    /** Small pieces, such as a black screen, arrive too fast to say much about the connection. */
    initEstimator() {
      const estimator = super.initEstimator(), sample = estimator.sample.bind(estimator);
      estimator.sample = (ms, bytes) => { if (bytes > 1e6 || ms > 500) sample(ms, bytes); };
      return estimator;
    }
    findBestLevel(speed, lowest, highest) {
      return bestLevel(this.hls.levels, speed, { lowest, highest, now: this.lastLoadedFragLevel });
    }
  };
}
