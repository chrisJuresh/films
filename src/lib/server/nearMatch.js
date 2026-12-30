// The nearest films to a search that found nothing: "citizan kane", "kubrik", "spiderman".

const LONGEST = 64;
let before = new Uint8Array(LONGEST), last = new Uint8Array(LONGEST), row = new Uint8Array(LONGEST);

/** Letters to change, add, drop or swap to turn `typed` into `word`, or into the start of
 *  a longer word ("thief" for "thieves"). Gives up once it is more than `max`. */
export function distance(typed, word, max) {
  const m = typed.length, n = Math.min(word.length, m + max);
  if (m - n > max || m + max >= LONGEST) return max + 1;
  for (let j = 0; j <= n; j++) last[j] = j;
  for (let i = 1; i <= m; i++) {
    row[0] = i;
    let least = i;
    for (let j = 1; j <= n; j++) {
      const same = typed[i - 1] === word[j - 1];
      let d = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (same ? 0 : 1));
      if (i > 1 && j > 1 && typed[i - 1] === word[j - 2] && typed[i - 2] === word[j - 1]) d = Math.min(d, before[j - 2] + 1);
      row[j] = d;
      if (d < least) least = d;
    }
    if (least > max) return max + 1;
    [before, last, row] = [last, row, before];
  }
  const whole = word.length === n ? last[n] : max + 1;
  return word.length > m ? Math.min(whole, last[m]) : whole;
}
const allowed = (word) => (word.length < 4 || /^\d+$/.test(word) ? 0 : word.length < 8 ? 1 : 2);

/** entries: [{ title, all }] with folded text. Returns a function from a folded phrase to
 *  the closest entries; the word list it needs is made on first use. */
export function createNearMatcher(entries) {
  let joinedTitles, entriesWith;                       // the titles without spaces; word -> the entries that have it
  const prepare = () => {
    joinedTitles = entries.map((e) => e.title.replaceAll(' ', ''));
    entriesWith = new Map();
    for (const e of entries) {
      for (const word of new Set(e.all.split(' '))) {
        if (!word) continue;
        const list = entriesWith.get(word);
        if (list) list.push(e); else entriesWith.set(word, [e]);
      }
    }
  };
  return (phrase) => {
    if (!entriesWith) prepare();
    const joined = phrase.replaceAll(' ', '');
    if (joined.length >= 5) {                          // spaces in other places
      const hits = entries.filter((_, i) => joinedTitles[i].includes(joined));
      if (hits.length) return hits;
    }
    // How far off each entry is, adding up its nearest word to each one typed.
    let totals = null;
    for (const typed of new Set(phrase.split(' ').filter(Boolean))) {
      const max = allowed(typed), nearest = new Map();
      for (const [word, list] of entriesWith) {
        const d = word.startsWith(typed) ? 0 : max ? distance(typed, word, max) : 1;
        if (d > max) continue;
        for (const e of list) if (!(nearest.get(e) <= d)) nearest.set(e, d);
      }
      if (totals) for (const [e, sum] of totals) { if (nearest.has(e)) totals.set(e, sum + nearest.get(e)); else totals.delete(e); }
      else totals = nearest;
      if (!totals.size) return [];
    }
    if (!totals) return [];
    const best = Math.min(...new Set(totals.values()));
    return [...totals].filter(([, sum]) => sum === best).map(([e]) => e);
  };
}
