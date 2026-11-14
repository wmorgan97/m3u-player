// Continue watching: which saved places make the row. Pure (tested in tests/cw.test.js); the TV app follows the same
// rules (CwRules.kt).

// One card per film or episode: copies in other qualities (4K / 1080p / HD) are the same thing.
const CW_QUALITY = /\b(?:4k|uhd|2160p?|1080p?|720p?|fhd|hdr10\+?|hdr|dolby ?vision|dv|sd|hevc|h\.?265)\b|[ᵁᴴᴰᴿ]+/gi;
export const cwKey = e => (e.item?.kind || '') + ':' + String(e.item?.name || e.url || '').replace(/^(?:[A-Za-z0-9+&]{1,5}(?:-[A-Za-z0-9+&]{1,5})*\s*[-|:]\s+)+/, '')
  .replace(CW_QUALITY, ' ').toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Removed from the row. The phone marks the entry, the TV app marks its item: either counts, whichever device did it. */
export const cwHidden = e => !!(e?.hidden || e?.item?.hidden);

/** The row, newest first. The newest entry of a title speaks for all its copies: when that one is finished or was
 *  removed, an older copy in another quality does not come back in its place. */
export function cwList(progress, max = 20) {
  const seen = new Set();
  return Object.values(progress || {}).filter(e => e && typeof e === 'object').sort((a, b) => (b.at || 0) - (a.at || 0))
    .filter(e => { const k = cwKey(e); if (seen.has(k)) return false; seen.add(k); return true; })
    .filter(e => !e.done && !cwHidden(e) && e.t > 5).slice(0, max);
}

/** The entry as saved when it is removed from the row: marked both ways, so every app version drops it. */
export const cwRemoved = (e, now = Date.now()) => ({ ...e, hidden: true, at: now, item: { ...(e?.item || {}), hidden: true } });
