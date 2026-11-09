// "Sports channels from": which of your channels the Sports hub considers, by country and language. Pure (the app, the tests
// and the TV's FixtureRules in Fixtures.kt share these rules).
//   uk      UK & Ireland          us      USA & Canada            ukus     UK + USA (+ IE, CA)
//   english any English-language channel (any country)            all      everything, any language
//   auto    the English-speaking sports countries (UK, IE, US, CA, AU, NZ), the device's own country first
import { isUkChannel, otherLanguage } from './sports.js';

export const REGIONS = [
  { id: 'auto', label: 'Automatic' }, { id: 'uk', label: 'UK & Ireland' }, { id: 'us', label: 'USA & Canada' },
  { id: 'ukus', label: 'UK + USA' }, { id: 'english', label: 'English-speaking' }, { id: 'all', label: 'All countries' },
];
export const REGION_IDS = REGIONS.map(r => r.id);
export const normRegion = v => (REGION_IDS.includes(v) ? v : 'auto');
export const regionLabel = v => REGIONS.find(r => r.id === v)?.label || 'UK & Ireland';

const TAG = '(?:^|[\\s|:·\\-–\\[(/])';
const END = '(?=$|[\\s|:·\\-–\\])/])';
const tagRe = codes => new RegExp(`${TAG}(?:${codes})${END}`, 'i');
const COUNTRY_TAGS = { ie: tagRe('ie|ireland|🇮🇪'), us: tagRe('us|usa|united states|🇺🇸'), ca: tagRe('ca|can|canada|🇨🇦'), au: tagRe('au|aus|australia|🇦🇺'), nz: tagRe('nz|new zealand|🇳🇿') };
// A leading tag that names another (non-English) country: "HR: SPORT KLUB 5", "PL | Canal+", "CZ| Prima Sport".
const FOREIGN_TAG = /^\s*(?:fr|de|es|it|nl|pt|pl|tr|ar|ru|gr|ro|bg|hu|cz|sk|se|no|dk|fi|be|ch|at|br|mx|la|il|ir|al|rs|hr|si|ba|mk|cn|jp|kr|ex|ku|lat|swe|nor|den|ger|ita|esp|por|pol|tur|ara|rus|bra|mex|hrv|cze|ukr|ua|lt|lv|ee|me|by|kz|az|ge|am|cy|mt)\s*[:|\-]/i;
// Broadcasters by name: language/country the name implies (when the playlist gives no tag).
const OTHER_LANG_BRAND = /\b(?:canal\+|canal plus|prima sport|prima max|sport klub|polsat|nova sport|arena sport|movistar|sky sport(?!s)|rai sport|tva sports|\brds\b|sportdigital|l'?equipe|eleven sports|tv3|sportitalia|rtl|ziggo|viaplay (?:polska|norge|sverige)|telekom sport|premiere sport|csc|digi sport|orange sport|cosmote|nova|bein sports? (?:fr|es|tr)|dazn (?:es|it|de|fr))\b/i;
const US_BRAND = /\b(?:espn|fox sports|nbc sports|cbs sports|nfl network|nba tv|mlb network|nhl network|tennis channel|golf channel|usa network|peacock|big ten|acc network|sec network|fs1|fs2|nesn|bally|msg|ppv event)\b/i;
const CA_BRAND = /\b(?:tsn|sportsnet|\bcbc\b|dazn canada)\b/i;
const AU_BRAND = /\b(?:kayo|optus|stan sport|fox cricket|foxtel|sky racing|ten sport|channel 9|seven)\b/i;

/** { country: 'uk'|'ie'|'us'|'ca'|'au'|'nz'|'other'|'', foreign: boolean (another language) } from the channel's tags and brand. */
export function channelRegion(c) {
  const name = c.name || '', group = c.group || '';
  const foreign = FOREIGN_TAG.test(name) || FOREIGN_TAG.test(group) || otherLanguage(c) || OTHER_LANG_BRAND.test(name);
  if (foreign) return { country: 'other', foreign: true };
  if (isUkChannel(c)) return { country: 'uk', foreign: false };
  for (const [k, re] of Object.entries(COUNTRY_TAGS)) if (re.test(group) || re.test(name)) return { country: k, foreign: false };
  if (CA_BRAND.test(name)) return { country: 'ca', foreign: false };
  if (AU_BRAND.test(name)) return { country: 'au', foreign: false };
  if (US_BRAND.test(name) || US_BRAND.test(group)) return { country: 'us', foreign: false };
  return { country: '', foreign: false };
}
const OK = { uk: ['uk', 'ie'], us: ['us', 'ca'], ukus: ['uk', 'ie', 'us', 'ca'], auto: ['uk', 'ie', 'us', 'ca', 'au', 'nz'] };
/** Should this channel be used for sports under the chosen setting? unknown-country English channels count only for english/all. */
export function regionOk(c, pref = 'uk') {
  pref = normRegion(pref);
  if (pref === 'all') return true;
  const r = channelRegion(c);
  if (r.foreign) return false;
  if (pref === 'english') return true;
  return OK[pref].includes(r.country);
}
/** The hard ordering rule, for every sport and tier (lower first): UK & Ireland > your other chosen regions > other English-speaking >
 *  foreign-language (always last; only listed under All). A UK channel beats a higher-evidence foreign one. */
export function regionRank(c, pref = 'uk') {
  const r = channelRegion(c);
  if (r.foreign) return 9;
  if (r.country === 'uk' || r.country === 'ie') return 0;
  return normRegion(pref) !== 'all' && OK[normRegion(pref)]?.includes(r.country) ? 1 : 2;
}
/** Stable sort by regionRank (the order within a region is kept: evidence, live, quality). get(x) -> the channel. */
export const ukFirst = (list, pref = 'uk', get = x => x) => list.map((x, i) => [x, i, regionRank(get(x), pref)]).sort((a, b) => a[2] - b[2] || a[1] - b[1]).map(e => e[0]);

// A programme title in a language the viewer doesn't read: stop words and sport words of the usual foreign feeds.
const FOREIGN_WORDS = new Set(('tenis turniej finale finale kosarka kosarkarski kosarkaski koszykowka pilka nozna fotbal fotbalu hokej lyziarstvo sport zivo uzivo uzivo prijenos prenos izravno emisija ' +
  'tenisz tennisti partido jugador jugadores futbol baloncesto carrera directo en vivo transmision en direct match tennis basket course journee ' +
  'spiel fussball livestream uebertragung rennen und der die das con del los las per della degli giornata partita calcio pallacanestro gara').split(' '));
// English words that look foreign ("tennis" is English too; "final", "live", "match" are shared).
const SHARED = new Set(['tennis', 'match', 'sport', 'final', 'finale', 'live', 'basket', 'en']);
export function titleForeign(title) {
  const t = String(title || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  if (!t.length) return false;
  const hits = t.filter(w => FOREIGN_WORDS.has(w) && !SHARED.has(w)).length;
  const accents = /[ščćžđłąęśźżřěůýáíéóúñãõçßäöü]/i.test(String(title || ''));
  return hits >= 2 || (hits >= 1 && accents) || (accents && /\b(?:turniej|košarka|kosarka|tenis)\b/i.test(String(title || '').normalize('NFC')));
}
