// Which version of a film to play, and how far ahead to get before starting, so that it plays
// through without stopping and without ever changing its quality on the way. Speeds are in bits a second.

/** Browsers hold about 150 MB of film, and throw away what is over that. Whole pieces have to fit:
 *  the one being watched, those after it, and room for a little that was already watched. */
const HOLDS = 140e6, AHEAD = 90e6;

/** Read off a line through points: the value in `ys` at `x` in `xs`. */
function read(xs, ys, x) {
  let i = xs.findIndex((v) => v >= x);
  if (i < 0) return ys.at(-1);
  if (i === 0) return ys[0];
  return ys[i - 1] + ((ys[i] - ys[i - 1]) * (x - xs[i - 1])) / (xs[i] - xs[i - 1] || 1);
}

/** How far ahead the browser can get. `pieces` are { start, end } in seconds. In seconds from now: `held`
 *  is where the last piece that fits ends, and it can be fetched once less than `until` is left. */
export function reach(pieces, { version, profile: { times, bytes }, bitrate, from }) {
  const size = ({ start, end }) => (version.name === 'original' ? (read(times, bytes, end) - read(times, bytes, start)) * (version.bitrate / bitrate) : ((end - start) * version.bitrate) / 6);
  const now = Math.max(0, pieces.findIndex((p) => p.end > from));
  let last = now, total = pieces.length ? size(pieces[now]) : 0;
  while (last + 1 < pieces.length && pieces[last].end - from < 240 && ((total += size(pieces[last + 1])) < HOLDS || last === now)) last++;
  return pieces.length ? { until: Math.max(0.1, pieces[last].start - from + 0.1), held: pieces[last].end - from } : { until: 10, held: 10 };
}

/** How much of the untouched film has to be here, from the moment `from`, for the rest to arrive in
 *  time at this speed: in seconds of film, and in bytes. `most` is the bytes that the worst stretch of
 *  the rest uses up, all of which have to fit in the browser at once. `profile` is the whole file's;
 *  `share` is how much of that is sent. `rate` is the playing speed. */
export function headStart({ times, bytes }, { from = 0, speed, share = 1, rate = 1 }) {
  const here = read(times, bytes, from);
  let need = 0, most = 0, lowest = 0;
  times.forEach((t, i) => {
    if (t <= from) return;
    const short = (bytes[i] - here) * share - ((t - from) / rate) * (speed / 8);     // played by then, less what has arrived
    need = Math.max(need, short);
    most = Math.max(most, short - lowest);
    lowest = Math.min(lowest, short);
  });
  return { bytes: need, seconds: read(bytes, times, here + need / share) - from, most };
}

/** The screen's size in real pixels, on its side: films are wide, however a phone is held. */
export const screenSize = ({ width, height }, ratio = 1) => ({ width: Math.max(width, height) * ratio, height: Math.min(width, height) * ratio });

/** Pick from the server's `versions` (best first) the one to play from start to end. `wanted` is a
 *  version's name, or 'screen' for the best this screen can show and this connection can carry. */
export function pickVersion(versions, wanted, { screen, speed, profile, bitrate, from = 0 }) {
  const original = versions.find((v) => v.name === 'original'), converted = versions.filter((v) => v !== original);
  if (wanted !== 'screen') {
    if (!original) return converted.find((v) => Number(v.name) <= Number(wanted)) || converted[wanted === 'original' ? 0 : converted.length - 1];
    // Choosing 1440p for a film that is no larger than that means the film as it is.
    return converted.find((v) => v.name === wanted && v.width < original.width) || original;
  }
  if (original) {
    // With a good margin: where it only just fits, every skip would mean a long wait.
    const start = headStart(profile, { from, speed: speed * 0.75, share: original.bitrate / bitrate });
    if (start.most < AHEAD && start.bytes * 8 < speed * 30) return original;      // half a minute's wait at most
  }
  const fits = converted.filter((v) => Number(v.name) <= Math.max(720, screen.height * 1.05));
  return fits.find((v) => v.bitrate <= speed * 0.75) || fits.at(-1) || converted.at(-1);
}

/** How far ahead to be before playing on, in `seconds` of film, and whether the browser can hold
 *  enough for that to `last` (it can get to `held` seconds from here). For a converted film, `pace` is how many seconds of it arrive each
 *  second, once that is known: the server may be busy. */
export function aheadNeeded({ version, profile, bitrate, from, speed, rate = 1, pace, stalls = 0, held = Infinity }) {
  const spare = 4 + Math.min(stalls, 4) * 6;             // more each time that wasn't enough
  if (version.name === 'original') {
    const start = headStart(profile, { from, speed: speed * 0.85, share: version.bitrate / bitrate, rate });
    return { seconds: spare + start.seconds, last: start.most < AHEAD };
  }
  if (!pace) return { seconds: spare + 4, last: true };      // long enough to find out
  if (pace >= rate * 1.25) return { seconds: spare, last: true };
  if (pace >= rate * 1.05) return { seconds: spare + 8, last: true };
  const seconds = spare + Math.max(20, (profile.times.at(-1) - from) * (1 - (pace * 0.95) / rate));
  return { seconds, last: seconds < held };
}

/** What to call a version in a menu. */
export function versionLabel({ name, width, height }) {
  if (name !== 'original') return `${name}p`;
  const size = width > 2600 || height > 1500 ? '4K' : width > 1950 || height > 1100 ? '1440p' : width > 1300 || height > 750 ? '1080p' : height > 576 ? '720p' : 'DVD quality';
  return `Original, ${size}`;
}
