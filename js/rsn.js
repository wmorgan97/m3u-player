// US regional sports networks and team channels: which team(s) a channel like "Spectrum Lakers" or "NBC Sports California" carries,
// and the channel sheet's groups. Pure (shared by the app and the tests). Identity is the team nickname, never the city alone.
import { foldName, teamVariants, titleHasTeams, sameCityConflict } from './fixtures.js';

// Brand-only names -> the teams they carry (nicknames, folded). A name that also contains a team ("Spectrum Lakers", "Bally Sports Cavaliers") is read directly.
const RSN_TABLE = [
  [/\bspectrum sportsnet(?: la| lakers)?\b|\bspectrum sportsnet\b/, ['lakers'], 'Lakers'],
  [/\bsportsnet la\b/, ['dodgers'], 'Dodgers'],
  [/\bprime ticket\b/, ['lakers', 'clippers', 'kings'], ''],
  [/\bnbc sports california\b/, ['kings', 'athletics'], ''],
  [/\bnbc sports bay area\b/, ['warriors', 'giants', '49ers', 'sharks'], ''],
  [/\bnbc sports chicago\b/, ['bulls', 'blackhawks', 'white sox', 'bears'], ''],
  [/\bmarquee\b/, ['cubs'], 'Cubs'],
  [/\bnbc sports philadelphia\b/, ['76ers', 'flyers', 'phillies', 'eagles'], ''],
  [/\bnbc sports (?:washington|dc)\b/, ['wizards', 'capitals', 'commanders', 'nationals'], ''],
  [/\bmsg\b|\bmadison square garden\b/, ['knicks', 'rangers'], ''],
  [/\byes network\b|\byes\b(?! sports)/, ['nets', 'yankees'], ''],
  [/\bsny\b/, ['mets'], 'Mets'], [/\bnesn\b/, ['bruins', 'red sox'], ''], [/\bnbc sports boston\b/, ['celtics'], 'Celtics'],
  [/\baltitude\b/, ['nuggets', 'avalanche'], ''], [/\bspace city\b/, ['rockets', 'astros'], ''], [/\bsunsports\b/, ['heat', 'magic', 'rays', 'panthers'], ''],
  [/\bmonumental\b/, ['wizards', 'capitals'], ''], [/\broot sports northwest\b/, ['mariners', 'trail blazers'], ''],
];
const RSN_BRAND = /\b(?:spectrum(?: sportsnet)?|bally(?: sports)?|fanduel(?: sports(?: network)?)?|nbc sports|msg|yes|nesn|marquee|sportsnet|altitude|root sports|space city|sunsports|monumental|sny|prime ticket|mass(?: sports)?|mid[- ]?atlantic|victory)\b/;
export const isRegionalNetwork = name => RSN_BRAND.test(foldName(name));

/** Teams a regional network's name implies: { nicks: [...], label } or null. */
export function rsnTeams(name) {
  const n = foldName(name);
  for (const [re, nicks, label] of RSN_TABLE) if (re.test(n)) return { nicks, label };
  return null;
}
/** Regional / team networks showing this fixture: [{ channel, side: 'home' | 'away', label }]. The team must be named (or implied by the
 *  network's table entry) and be one of the two sides; another team of the same city never matches. */
export function regionalChannelsFor(f, chans) {
  if (!f?.home || !f?.away) return [];
  const out = [], hv = teamVariants(f.home), av = teamVariants(f.away);
  const nick = t => foldName(t.nick || t.short || String(t.name).split(' ').pop());
  for (const c of chans || []) {
    const n = foldName(c.name);
    if (!RSN_BRAND.test(n) && !/\b(?:team|local|regional)\b/.test(foldName(c.group || ''))) continue;
    let side = '';
    const impl = rsnTeams(c.name);
    if (!impl && sameCityConflict(c.name, f)) continue;   // (a table entry already says which teams the network carries)
    const named = (vs, t) => titleHasTeams(n, null, null, vs, vs) ? false : vs.some(v => ` ${n} `.includes(` ${v} `));
    if (named(hv)) side = 'home'; else if (named(av)) side = 'away';
    else if (impl && impl.nicks.includes(nick(f.home))) side = 'home';
    else if (impl && impl.nicks.includes(nick(f.away))) side = 'away';
    if (!side) continue;
    const t = side === 'home' ? f.home : f.away;
    out.push({ channel: c, side, label: `${t.short || t.name} ${side} broadcast` });
  }
  return out;
}

/** The channel sheet's groups, best first. entry: { channel, ev, ... }. */
export const SHEET_GROUPS = ['Best for you', 'League Pass', 'Broadcasters', 'Team / regional networks', 'Other countries'];
export function sheetGroup(entry, rank) {
  const c = entry.channel;
  if (rank === 9) return 'Other countries';
  if (entry.ev === 'regional') return 'Team / regional networks';
  if (/league pass|ppv event|\bevents?\b|sunday ticket|center ice/i.test(c.group || '')) return 'League Pass';
  return 'Broadcasters';
}
/** [{ title, entries }] with "Best for you" = the first entry of the best region (UK first), never empty groups. */
export function groupChannels(entries, rankOf) {
  if (!entries.length) return [];
  const out = new Map(SHEET_GROUPS.map(g => [g, []]));
  out.get('Best for you').push(entries[0]);
  for (const e of entries.slice(1)) out.get(sheetGroup(e, rankOf(e.channel))).push(e);
  return [...out].filter(([, l]) => l.length).map(([title, list]) => ({ title, entries: list }));
}
/** "4K" / "HD" / "SD" from the channel name. */
export const qualityTag = name => /\b(?:4k|uhd)\b/i.test(name) ? '4K' : /\b(?:fhd|1080)\b|\bhd\b/i.test(name) ? 'HD' : /\bsd\b/i.test(name) ? 'SD' : '';
