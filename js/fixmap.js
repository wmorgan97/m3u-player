// Learned channel picks: "you chose Sky Sports Tennis for the WTA Finals" is remembered per sport + tournament (and team), applied to
// later fixtures of the same kind, expired after 14 days unused, and synced per profile as the `fixmap` pref: { key: { c, at, used } }
// (c: a stable channel key). Pure.
import { foldName } from './fixtures.js';
export const FIX_TTL = 14 * 86400_000, MAX_FIXMAP = 300;
const nick = t => foldName(t?.nick || t?.short || String(t?.name || '').split(' ').pop());
/** Keys for a fixture, most specific first: sport|team (each side), sport|tournament. */
export function fixKeys(f) {
  const sp = f.sport || '', out = [];
  if (f.home) { out.push(`${sp}|team|${nick(f.home)}`, `${sp}|team|${nick(f.away)}`); out.push(`${sp}|${foldName(f.comp)}`); }
  else out.push(`${sp}|${foldName(f.title || f.comp).replace(/\b(?:19|20)\d\d\b/g, '').replace(/\s+/g, ' ').trim()}`);
  return out;
}
/** A stable key for a channel across devices: the guide id, else its normalised name. */
export const channelKey = c => String(c.tvgId || '').trim().toLowerCase() || foldName(c.name);
export function rememberPick(map, f, channel, now = Date.now()) {
  const out = { ...(map || {}) }, c = channelKey(channel);
  const keys = f.home ? [fixKeys(f)[2], ...fixKeys(f).slice(0, 2)] : fixKeys(f);   // the competition always; teams too
  for (const k of keys) out[k] = { c, at: now, used: now };
  return trim(out);
}
const trim = m => { const ks = Object.keys(m); return ks.length > MAX_FIXMAP ? Object.fromEntries(ks.sort((a, b) => m[b].at - m[a].at).slice(0, MAX_FIXMAP).map(k => [k, m[k]])) : m; };
/** The remembered channel key for a fixture (unexpired), or ''. */
export function pickFor(map, f, now = Date.now()) {
  for (const k of fixKeys(f)) { const e = map?.[k]; if (e && now - (e.used || e.at) < FIX_TTL) return e.c; }
  return '';
}
/** Moves the remembered channel first (it ranks above every heuristic). entries: [{ channel }]. Returns { list, used: key|null }. */
export function applyPick(list, map, f, now = Date.now()) {
  const want = pickFor(map, f, now);
  if (!want) return { list, hit: false };
  const i = list.findIndex(e => channelKey(e.channel) === want);
  if (i < 0) return { list, hit: false };
  return { list: [{ ...list[i], ev: list[i].ev, picked: true }, ...list.slice(0, i), ...list.slice(i + 1)], hit: true };
}
/** Marks the entries a fixture used (so they don't expire while they keep matching). */
export function touch(map, f, now = Date.now()) {
  const out = { ...(map || {}) };
  for (const k of fixKeys(f)) if (out[k]) out[k] = { ...out[k], used: now };
  return out;
}
export const expire = (map, now = Date.now()) => Object.fromEntries(Object.entries(map || {}).filter(([, e]) => now - (e.used || e.at) < FIX_TTL));
/** Per-item newest-edit merge (devices learn together); unknown shapes dropped. */
export function mergeFixmap(a, b) {
  const out = { ...(a && typeof a === 'object' ? a : {}) };
  for (const [k, e] of Object.entries(b && typeof b === 'object' ? b : {})) {
    if (k.length > 200 || !e || typeof e !== 'object' || typeof e.c !== 'string' || e.c.length > 200 || !(+e.at > 0)) continue;
    const cur = out[k];
    if (!cur || +e.at > +cur.at) out[k] = { c: e.c, at: +e.at, used: Math.max(+e.used || 0, +cur?.used || 0) };
    else if ((+e.used || 0) > (+cur.used || 0)) out[k] = { ...cur, used: +e.used };
  }
  return trim(out);
}
