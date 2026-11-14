// Real fixtures: what is actually being played (from a fixtures feed, see server/fixtures.js), and which of your channels
// shows it (from the TV guide). Pure, so the server, the app and the tests share it.
//
// A fixture: { id, sport, comp, compRank, start, end, status: 'scheduled'|'live'|'final'|'postponed', minute?,
//   home?: { name, short, crest, score? }, away?: {…}, title?, session?, venue?, round? }
// (team sports have home/away; F1 sessions and UFC cards have a title instead).

import { ukFirst } from './sportsregion.js';
import { IMPORTANCE, isLiveEvent, isNotGame, isWomens, classify, otherPlace } from './sports.js';

// ---------- the feed (ESPN's public site API) ----------

const HOUR = 3600_000;
// How long each sport's events run, for "is it still on" and channel matching (the feed only gives the start).
const LENGTH = { football: 2 * HOUR, f1: 2 * HOUR, tennis: 3 * HOUR, nfl: 3.5 * HOUR, nba: 2.5 * HOUR, ufc: 5 * HOUR, rugby: 2 * HOUR };
const SESSION = { FP1: 'Practice 1', FP2: 'Practice 2', FP3: 'Practice 3', Qual: 'Qualifying', Race: 'Race', Sprint: 'Sprint', SS: 'Sprint Qualifying', SQ: 'Sprint Qualifying', SR: 'Sprint' };
const SESSION_LEN = { Race: 2 * HOUR, Sprint: HOUR, 'Sprint Qualifying': HOUR, Qualifying: 1.25 * HOUR };
// "MSC Cruises São Paulo Grand Prix" -> "São Paulo Grand Prix": title sponsors in front of the race name.
const SPONSOR = /^(?:msc cruises|heineken|qatar airways|etihad airways|aramco|pirelli|lenovo|crypto\.com|aws|louis vuitton|rolex|singapore airlines|gulf air|stc|tag heuer|moët & chandon|santander|emirates|liqui moly|airbnb|formula 1)\s+/i;

const statusOf = st => {
  const t = st?.type || {};
  if (/POSTPONED|CANCELED|CANCELLED|ABANDONED|SUSPENDED|FORFEIT/i.test(t.name || '')) return 'postponed';
  return t.state === 'in' ? 'live' : t.state === 'post' ? 'final' : 'scheduled';
};
const team = c => {
  const t = c?.team || {};
  const out = { name: t.displayName || t.name || '', short: t.shortDisplayName || t.displayName || '', crest: t.logo || '' };
  if (t.name && t.name !== out.name) out.nick = t.name;   // NFL/NBA: "Bills" for "Buffalo Bills"
  if (c?.score != null && c.score !== '') out.score = String(c.score?.displayValue ?? c.score);
  return out;
};

/**
 * One ESPN scoreboard event -> fixtures (F1: one per session). src: { key, sport, comp, rank?, rankAs? }.
 * Returns [] for anything it can't read, never throws.
 */
export function normaliseEspn(ev, src) {
  try {
    const compRank = src.rank ?? IMPORTANCE[src.rankAs || src.comp] ?? 0;
    const base = { sport: src.sport, comp: src.comp, compRank, ...(src.women ? { women: true } : {}) };
    const comps = ev.competitions || [];
    if (src.sport === 'f1') {
      const gp = String(ev.name || ev.shortName || '').replace(SPONSOR, '').replace(SPONSOR, '').trim();
      const country = String(ev.circuit?.address?.country || '').trim();
      // Everyone who took part in any session (for "follow a driver"; the server fills it in for weekends not started).
      const drivers = [...new Set(comps.flatMap(c => (c.competitors || []).map(x => x.athlete?.displayName || x.athlete?.fullName).filter(Boolean)))];
      return comps.map(c => {
        const session = SESSION[c.type?.abbreviation] || c.type?.abbreviation || 'Session';
        const start = Date.parse(c.date || c.startDate);
        const st = statusOf(c.status);
        const order = /^(?:Race|Sprint)$/.test(session) && st !== 'scheduled' ? f1Order(c) : [];
        return { id: `${src.key}:${c.id}`, ...base, start, end: start + (SESSION_LEN[session] || HOUR), status: st,
          ...(st === 'live' && c.status?.type?.shortDetail ? { minute: c.status.type.shortDetail } : {}),
          title: gp, session, venue: ev.circuit?.fullName || '', ...(country ? { country } : {}), ...(order.length ? { order } : {}), ...(drivers.length ? { drivers } : {}) };
      }).filter(f => f.start);
    }
    if (src.sport === 'tennis') return tennisDays(ev, src, base);
    if (src.sport === 'golf') {
      // A tournament: one item per round day (the feed gives the days, not tee times; the guide gives the coverage).
      const from = Date.parse(ev.date), to = Date.parse(ev.endDate) || from;
      if (!from) return [];
      const st = statusOf(ev.status), out = [];
      for (let t = from, r = 1; t <= to && r <= 4; t += 24 * HOUR, r++) {
        const now = Date.now(), status = st === 'final' ? 'final' : t + 24 * HOUR <= now ? 'final' : st === 'live' && t <= now ? 'live' : 'scheduled';
        out.push({ id: `${src.key}:${ev.id}:${r}`, ...base, start: t, end: t + 24 * HOUR, allDay: true, status, title: String(ev.name || ''), session: `Round ${r}` });
      }
      return out;
    }
    if (src.sport === 'ufc') {
      // A fight card: the event's date is the prelims, the last bouts' time the main card.
      const times = comps.map(c => Date.parse(c.date)).filter(Boolean);
      const prelims = Date.parse(ev.date) || Math.min(...times), start = times.length ? Math.max(...times) : prelims;
      if (!start) return [];
      const st = statusOf(ev.status || comps[0]?.status);
      const fights = ufcCard(comps, start), on = fights.find(b => b.status === 'live');
      return [{ id: `${src.key}:${ev.id}`, ...base, start, prelims, end: start + 3 * HOUR, status: st,
        ...(st === 'live' && on ? { minute: `${on.a.short || on.a.name} v ${on.b.short || on.b.name}${on.detail ? ` · ${on.detail}` : ''}` } : {}),
        title: String(ev.name || '').replace(/\s+vs\.?\s+/i, ' v '), venue: comps[0]?.venue?.fullName || '', ...(fights.length ? { fights } : {}) }];
    }
    const c = comps[0];
    if (!c) return [];
    const home = c.competitors?.find(x => x.homeAway === 'home') || c.competitors?.[0];
    const away = c.competitors?.find(x => x.homeAway === 'away') || c.competitors?.[1];
    if (!home || !away) return [];
    const start = Date.parse(c.date || ev.date);
    if (!start) return [];
    const st = statusOf(c.status || ev.status);
    const h = team(home), a = team(away);
    if (st === 'scheduled') { delete h.score; delete a.score; }
    const round = String(c.altGameNote || '').split(',').slice(1).join(',').trim();
    return [{ id: `${src.key}:${ev.id}`, ...base, start, end: start + (LENGTH[src.sport] || 2 * HOUR), status: st,
      ...(st === 'live' && c.status?.type?.shortDetail ? { minute: c.status.type.shortDetail } : {}),
      home: h, away: a, venue: c.venue?.fullName || '', ...(round ? { round } : {}) }];
  } catch { return []; }
}

// ---------- F1, tennis and UFC: the people in them ----------

const flagOf = a => { const m = /countries\/500\/([a-z]{3})\.png/i.exec(a?.flag?.href || ''); return m ? m[1].toUpperCase() : ''; };
const person = x => {
  const a = x?.athlete || {};
  const out = { name: a.displayName || a.fullName || '', short: a.shortName || '' };
  const fl = flagOf(a);
  if (fl) out.flag = fl;
  return out;
};
const statValue = (x, names) => { for (const s of x?.statistics || []) if (names.includes(s.name) || names.includes(s.abbreviation)) return String(s.displayValue ?? s.value ?? ''); return ''; };
/** A race's running order (Race / Sprint, on or done): the top 3, the gap to the leader when the feed has one. */
function f1Order(c) {
  return (c.competitors || []).filter(x => x.athlete).sort((a, b) => (a.order ?? 99) - (b.order ?? 99)).slice(0, 3).map((x, i) => {
    const p = person(x), gap = i ? statValue(x, ['behindTime', 'gap', 'timeBehind', 'behind', 'GAP']) : '';
    return { ...p, pos: x.order ?? i + 1, ...(gap && gap !== '0' ? { gap: /^[+]/.test(gap) || /lap/i.test(gap) ? gap : `+${gap}` } : {}) };
  });
}
/** 2026 teams, for following a team ("McLaren") rather than a driver. Drivers not listed simply follow by name. */
export const F1_TEAMS = { 'red bull': ['Max Verstappen', 'Isack Hadjar'], ferrari: ['Charles Leclerc', 'Lewis Hamilton'], mercedes: ['George Russell', 'Kimi Antonelli'],
  mclaren: ['Lando Norris', 'Oscar Piastri'], 'aston martin': ['Fernando Alonso', 'Lance Stroll'], alpine: ['Pierre Gasly', 'Franco Colapinto'], williams: ['Alexander Albon', 'Carlos Sainz'],
  'racing bulls': ['Liam Lawson', 'Arvid Lindblad'], haas: ['Esteban Ocon', 'Oliver Bearman'], audi: ['Nico Hülkenberg', 'Gabriel Bortoleto'], sauber: ['Nico Hülkenberg', 'Gabriel Bortoleto'],
  cadillac: ['Sergio Pérez', 'Valtteri Bottas'] };

// "Rolex Paris Masters" -> "Paris Masters": title sponsors in front of the tournament.
const T_SPONSOR = /^(?:rolex|prudential|mutua|bnp paribas|reto win|lexus|nitto|cinch|hsbc|terra wortmann|libema|boss|mubadala|adidas|fage|internazionali bnl d'italia)\s+/i;
const T_BIG = /masters|indian wells|miami open|mutua madrid|madrid open|internazionali|italian open|canadian open|national bank|cincinnati|shanghai|wuhan|china open|dubai|qatar|doha/i;
const tennisRank = ev => ev.major ? 90 : /\bfinals?\b/i.test(ev.name || '') && !/next ?gen/i.test(ev.name || '') ? 82 : T_BIG.test(ev.name || '') ? 74 : IMPORTANCE.Tennis ?? 52;
const ukDay = t => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t).replace(/-/g, '');
const ROUND = { 'Quarterfinal': 'Quarter-final', 'Semifinal': 'Semi-final', 'Final': 'Final' };
/** One tennis match (singles): both players, round, court, sets so far. */
function tennisMatch(c) {
  const st = statusOf(c.status), side = x => {
    const p = person(x), seed = x.curatedRank?.current;
    if (seed && seed < 99) p.seed = seed;
    const sets = (x.linescores || []).map(l => l.value).filter(v => v != null).map(v => String(Math.round(v)));
    if (st !== 'scheduled' && sets.length) { p.sets = sets; const tb = (x.linescores || []).map(l => l.tiebreak ?? null); if (tb.some(v => v != null)) p.tb = tb; }
    if (x.winner && st === 'final') p.win = true;
    return p;
  };
  const cs = [...(c.competitors || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (cs.length < 2 || !cs[0].athlete || !cs[1].athlete) return null;
  const start = Date.parse(c.date || c.startDate);
  const r = String(c.round?.displayName || '');
  return { id: String(c.id), start, status: st, round: ROUND[r] || r, ...(c.venue?.court ? { court: c.venue.court } : {}),
    ...(st === 'live' && c.status?.type?.shortDetail ? { detail: c.status.type.shortDetail } : {}), a: side(cs[0]), b: side(cs[1]) };
}
/** A tournament -> one item per UK day: its order of play (singles), live while any match is on. */
function tennisDays(ev, src, base) {
  const title = String(ev.name || ev.shortName || '').replace(T_SPONSOR, '').trim();
  const singles = (ev.groupings || []).filter(g => /singles/i.test(g.grouping?.slug || g.grouping?.displayName || '')).flatMap(g => g.competitions || []);
  const byDay = new Map();
  for (const c of singles) {
    const m = tennisMatch(c);
    if (!m || !m.start) continue;
    const d = ukDay(m.start);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(m);
  }
  const compRank = src.rank ?? tennisRank(ev);
  return [...byDay].map(([d, matches]) => {
    matches.sort((a, b) => a.start - b.start || String(a.court || '').localeCompare(String(b.court || '')));
    const live = matches.some(m => m.status === 'live'), left = matches.filter(m => m.status === 'scheduled');
    const status = live ? 'live' : left.length ? 'scheduled' : 'final';
    // While nothing is on, the next match's time (play resumes); the day ends three hours after its last start.
    const start = live ? matches[0].start : (left[0] || matches[0]).start;
    const rounds = [...new Set(matches.map(m => m.round).filter(Boolean))];
    return { id: `${src.key}:${ev.id}:${d}`, ...base, compRank, start, from: matches[0].start, end: matches[matches.length - 1].start + 3 * HOUR, status,
      ...(live ? { minute: `${matches.filter(m => m.status === 'live').length} on court` } : {}),
      title, session: rounds.length > 2 ? `${rounds[0]} – ${rounds[rounds.length - 1]}` : rounds.join(' · '), venue: String(ev.venue?.displayName || ''), matches };
  });
}
/** A UFC card, main event first: [{ a, b, weight, card: 'Main card' | 'Prelims' | 'Early prelims', main?, status, detail?, win? }]. */
function ufcCard(comps, mainAt) {
  const times = [...new Set(comps.map(c => Date.parse(c.date)).filter(Boolean))].sort((a, b) => b - a);
  const card = t => t >= mainAt ? 'Main card' : t === times[1] || times.length < 3 ? 'Prelims' : 'Early prelims';
  return comps.map((c, i) => ({ c, i })).sort((x, y) => (Date.parse(y.c.date) || 0) - (Date.parse(x.c.date) || 0) || y.i - x.i).map(({ c }, k) => {
    const cs = [...(c.competitors || [])].sort((x, y) => (x.order ?? 0) - (y.order ?? 0));   // as the card's name has them
    if (cs.length < 2) return null;
    const side = x => { const p = person(x); const rec = x.records?.[0]?.summary; if (rec) p.record = rec; if (x.winner) p.win = true; return p; };
    const st = statusOf(c.status);
    return { a: side(cs[0]), b: side(cs[1]), weight: String(c.type?.abbreviation || ''), card: card(Date.parse(c.date)), ...(k === 0 ? { main: true } : {}), status: st,
      ...(st !== 'scheduled' && c.status?.type?.shortDetail && !/^\d+\/\d+ - /.test(c.status.type.shortDetail) ? { detail: c.status.type.shortDetail } : {}) };
  }).filter(Boolean);
}
/** Everyone named in a fixture without teams (drivers, players, fighters), for follows. */
export const athletesOf = f => f.drivers || (f.order || []).map(p => p.name).concat(
  (f.matches || []).flatMap(m => [m.a.name, m.b.name]), (f.fights || []).flatMap(b => [b.a.name, b.b.name]));

/** A follow names this person? "Lewis Hamilton", "Hamilton" (surname, 4+ letters), "Alcaraz"; folded. */
export function namesPerson(q, name) {
  const k = foldName(q), n = foldName(name);
  if (!k || !n) return false;
  if (k === n) return true;
  const w = n.split(' ');
  return k.length >= 4 && w.length > 1 && (k === w.slice(1).join(' ') || k === w[w.length - 1]);
}

/** A short line for a fixture: "Arsenal v Chelsea", "São Paulo Grand Prix · Qualifying", "UFC 334: Gane v Hokit". */
export const fixtureTitle = f => f.home ? `${f.home.short || f.home.name} v ${f.away.short || f.away.name}` : f.session ? `${f.title} · ${f.session}` : f.title || '';
/** Live now, or due on: started and not reported finished (feeds lag a minute or two). */
// (Tennis: only a match in progress. Its later times are "not before" guesses, so a passed time doesn't mean it's on.)
export const isOn = (f, now = Date.now()) => f.status === 'live' || (f.status === 'scheduled' && !f.matches && f.start <= now && now < f.end);

// ---------- team names ----------

// "Brighton & Hove Albion" -> "brighton and hove albion"; "Nott'm Forest" -> "nottm forest"; "Man Utd" -> "man united";
// "Paris Saint-Germain" -> "paris st germain". The same folding for guide titles and for team names.
export const foldName = s => ` ${String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[ᴬ-ᵪᶜ-ᶿ²³¹⁰-₟ⱽ]+/g, '').toLowerCase()
  .replace(/&/g, ' and ').replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ')} `
  .replace(/ utd /g, ' united ').replace(/ saint /g, ' st ').replace(/\s+/g, ' ').trim();

// Names the guide uses that the feed's names don't contain (folded). Generic rules below cover "Leicester City" ->
// "leicester", "VfB Stuttgart" -> "stuttgart", "Real Betis Balompié"… these are the rest.
const ALIASES = [
  ['manchester united', 'man united', 'man u'], ['manchester city', 'man city'], ['tottenham hotspur', 'spurs', 'tottenham'],
  ['wolverhampton wanderers', 'wolves', 'wolverhampton'], ['brighton and hove albion', 'brighton', 'brighton hove albion'],
  ['nottingham forest', 'nottm forest', 'notts forest', 'forest'], ['sheffield united', 'sheff united'], ['sheffield wednesday', 'sheff wed', 'sheffield wed'],
  ['west bromwich albion', 'west brom', 'wba'], ['queens park rangers', 'qpr'], ['middlesbrough', 'boro'], ['afc bournemouth', 'bournemouth'],
  ['preston north end', 'preston', 'pne'], ['milton keynes dons', 'mk dons'], ['crystal palace', 'palace', 'c palace'],
  ['heart of midlothian', 'hearts'], ['hibernian', 'hibs'], ['st mirren'], ['st johnstone'],
  ['paris st germain', 'psg', 'paris sg', 'paris'], ['olympique lyonnais', 'lyon'], ['olympique de marseille', 'marseille'], ['olympique marseille', 'marseille'],
  ['as monaco', 'monaco'], ['losc lille', 'lille'], ['stade rennais', 'rennes'], ['ogc nice', 'nice'], ['rc lens', 'lens'],
  ['internazionale', 'inter', 'inter milan', 'inter milano'], ['ac milan', 'milan'], ['juventus', 'juve'], ['ssc napoli', 'napoli'],
  ['bayern munich', 'bayern munchen', 'bayern', 'fc bayern'], ['borussia dortmund', 'dortmund', 'bvb'], ['borussia monchengladbach', 'gladbach', 'monchengladbach'],
  ['bayer leverkusen', 'leverkusen', 'bayer 04 leverkusen'], ['rb leipzig', 'leipzig'], ['eintracht frankfurt', 'frankfurt'], ['1 fc koln', 'koln', 'cologne', 'fc koln'],
  ['tsg hoffenheim', 'hoffenheim'], ['hamburg sv', 'hamburger sv', 'hsv', 'hamburg'], ['vfl wolfsburg', 'wolfsburg'], ['sv werder bremen', 'werder bremen', 'bremen'], ['werder bremen', 'bremen'], ['fc st pauli', 'st pauli'],
  ['barcelona', 'barca', 'fc barcelona'], ['atletico madrid', 'atletico', 'atleti', 'atletico de madrid'], ['athletic club', 'athletic bilbao', 'bilbao'],
  ['real betis', 'betis'], ['real sociedad', 'sociedad'], ['sevilla', 'seville'], ['celta vigo', 'celta'], ['deportivo alaves', 'alaves'],
  ['sporting cp', 'sporting lisbon', 'sporting'], ['fc porto', 'porto'], ['sl benfica', 'benfica'], ['psv eindhoven', 'psv'], ['feyenoord rotterdam', 'feyenoord'],
  ['club brugge', 'club bruges', 'brugge'], ['red star belgrade', 'crvena zvezda', 'red star'], ['fc copenhagen', 'copenhagen', 'fc kobenhavn', 'kobenhavn'],
  ['red bull salzburg', 'salzburg', 'rb salzburg'], ['shakhtar donetsk', 'shakhtar'], ['dinamo zagreb', 'gnk dinamo'], ['slavia prague', 'slavia praha', 'slavia'],
  ['sparta prague', 'sparta praha', 'sparta'], ['bodo glimt', 'bodo/glimt', 'bodoe glimt'], ['olympiacos', 'olympiakos'], ['union st gilloise', 'union sg', 'usg'],
  ['young boys', 'bsc young boys'], ['ferencvaros', 'ferencvarosi'], ['qarabag', 'qarabag fk'], ['fenerbahce'], ['besiktas'], ['galatasaray'],
  // NFL / NBA: the feed gives "Los Angeles Lakers" (+ nickname), guides say "LA Lakers" — the nickname covers those.
];
const ALIAS_OF = new Map();
for (const [canon, ...rest] of ALIASES) for (const n of [canon, ...rest]) { const k = foldName(n); if (!ALIAS_OF.has(k)) ALIAS_OF.set(k, foldName(canon)); }
const PREFIX = /^(?:afc|fc|cf|ac|as|ssc|ss|us|sc|sv|vfb|vfl|tsg|rc|rcd|ud|cd|sd|ca|1 fc|fk|nk|sk|bsc|kv|krc|kaa|rsc|sl|gnk)\s+/;
const SUFFIX = /\s+(?:fc|afc|cf|sc|ac|bc|fk|city|town|united|rovers|albion|athletic|county|wanderers|hotspur|rugby|rfc|north end|argyle|alexandra|orient|stanley)$/;
// Cores shared by two clubs: "Manchester" alone could be City or United.
const AMBIGUOUS = new Set(['manchester', 'sheffield', 'bristol', 'dundee', 'nottingham', 'notts', 'leicester tigers', 'real', 'inter', 'sporting', 'athletic', 'paris', 'new york', 'los angeles', 'la']);

/** Every way the guide might write a team: its names, nickname, aliases and the core without "FC" / "City" etc. */
export function teamVariants(t) {
  const out = new Set();
  const add = s => { const k = foldName(s); if (k.length >= 3 || /^[a-z]{2}\d|^\d/.test(k)) out.add(k); };
  for (const n of [t?.name, t?.short, t?.nick]) {
    if (!n) continue;
    const k = foldName(n);
    add(k);
    let core = k.replace(PREFIX, '');
    for (let i = 0; i < 2; i++) core = core.replace(SUFFIX, '');
    if (core && !AMBIGUOUS.has(core)) add(core);
    const canon = ALIAS_OF.get(k) || ALIAS_OF.get(core);
    if (canon) { add(canon); for (const [c, ...rest] of ALIASES) if (foldName(c) === canon) rest.forEach(add); }
  }
  for (const v of [...out]) if (AMBIGUOUS.has(v)) out.delete(v);
  return [...out].sort((a, b) => b.length - a.length);
}

// Where a variant appears in a folded title, as whole words: [[from, to], …].
function spans(t, variants) {
  const out = [], s = ` ${t} `;
  for (const v of variants) {
    for (let i = s.indexOf(` ${v} `); i >= 0; i = s.indexOf(` ${v} `, i + 1)) out.push([i, i + v.length]);
  }
  return out;
}
/** True when a guide title names both teams (in either order, not the same words twice). */
export function titleHasTeams(title, home, away, hv = teamVariants(home), av = teamVariants(away)) {
  const t = foldName(title);
  const a = spans(t, hv);
  if (!a.length) return false;
  const b = spans(t, av);
  return b.some(([x0, x1]) => a.some(([y0, y1]) => x1 <= y0 || y1 <= x0));
}

/** A follow ("Man Utd", "Spurs", "Chelsea Women", "F1") matches this fixture? "Chelsea" is the men's team, "Chelsea
 *  Women" (or "… Ladies", "… W", "… WFC") the women's. */
const WOMEN_Q = / (?:women|womens|ladies|wfc|lfc|w)\b/g;
// A side's name marks it as a women's or a youth / reserve side ("Chelsea Women", "Arsenal W", "Chelsea U21", "Chelsea
// Academy"): following "Chelsea" means the men's first team only, whatever the feed or a channel calls the others.
const WOMEN_NAME = /\b(?:women|womens|ladies|wfc|wsl|w)\b/;
const YOUTH_NAME = /\b(?:u ?(?:1[5-9]|2[0-3])s?|under ?(?:1[5-9]|2[0-3])s?|academy|reserves?|youth|b team)\b/;
export const isWomensName = s => WOMEN_NAME.test(foldName(s));
export const isYouthName = s => YOUTH_NAME.test(foldName(s));
export function followMatches(q, f) {
  let k = foldName(q);
  const women = WOMEN_Q.test(` ${k}`); WOMEN_Q.lastIndex = 0;
  if (women) k = ` ${k}`.replace(WOMEN_Q, '').trim();
  if (!k || women !== !!f.women) return false;
  const youth = YOUTH_NAME.test(k);
  if (!f.home) {
    const c = classify(q);
    if (c) return c.sport === f.sport && (c.comp === f.comp || ['tennis', 'f1', 'ufc'].includes(f.sport));
    if (women) return false;
    const people = athletesOf(f);
    if (f.sport === 'f1') { const team = F1_TEAMS[k] || F1_TEAMS[k.replace(/ (?:f1|racing|team)$/, '')]; if (team) return true; }
    return people.some(n => namesPerson(k, n));
  }
  const canon = ALIAS_OF.get(k) || k;
  for (const t of [f.home, f.away]) {
    if (!t?.name) continue;
    if (isYouthName(t.name) !== youth || (!women && isWomensName(t.name))) continue;
    const vs = teamVariants(t);
    if (vs.includes(k) || vs.includes(canon)) return true;
    if (k.length >= 4 && ` ${foldName(t.name)} `.includes(` ${k} `) && !AMBIGUOUS.has(k) && !otherPlace(k, t.name)) return true;
  }
  return false;
}

// ---------- sport words in other languages: a basketball Euroleague game is never football or tennis ----------
// classify() (sports.js) knows the English words; feeds in Croatian, Polish, Czech, Spanish, Italian… name the sport otherwise.
const WORD_SPORT = [
  ['basketball', /\bbasketball\b|euroleague|eurocup|\bfiba\b|ko[sš]arka|koszyk[oó]wka|baloncesto|pallacanestro|\bbasquet|\bacb\b|lega basket|\bbbl\b/],
  ['hockey', /\bhokej\b|eishockey|hockey sur glace|\bkhl\b|\bshl\b/],
  ['handball', /handball|rukomet|szczypiorniak|r[ae]ncznych|\bhandbal/],
  ['volleyball', /volleyball|odbojka|siatk[oó]wka|voleibol|pallavolo/],
  ['football', /f[uú]tbol|fotbal|nogomet|pi[lł]ka no[zż]na|\bcalcio\b|fu[sß]ball|voetbal|futebol|\bfoot\b|\bliga\b.*\bkola\b/],
  ['tennis', /\btenis\b|\btenisz\b|tennisti/], ['golf', /\bgolfo?\b/],
];
const wordSport = title => { const t = String(title || '').toLowerCase().normalize('NFC'); for (const [sp, re] of WORD_SPORT) if (re.test(t) || re.test(foldName(title))) return sp; return null; };
const SPORT_FAMILY = { nba: 'basketball', nhl: 'hockey', nfl: 'gridiron', mlb: 'baseball' };
const familyOf = s => SPORT_FAMILY[s] || s;
/** The sport a programme title names (English words first, then other languages), or null. */
export const titleSport = title => classify(title)?.sport || wordSport(title);
/** Two sports are the same game family (an NBA game and a "Baloncesto" listing; not football and basketball). Unknown matches anything. */
export const sameSport = (a, b) => !a || !b || familyOf(a) === familyOf(b);

// ---------- which channels show it ----------

const MIN = 60_000;
const MATCHUP = /\S\s+(?:v|vs\.?|@|at|[-–])\s+\S/i;
/**
 * A small index of the guide's sport programmes, by hour, so each fixture looks at a handful of programmes instead of
 * every channel: progs = [{ id, name, start, end, title, desc }] (one channel's guide id + display name per programme).
 */
export function programmeIndex(progs, now = Date.now()) {
  const byHour = new Map();
  for (const p of progs) {
    if (p.end <= now - 4 * HOUR) continue;
    // Not sports.js isNoise: an event channel whose programme is its own name ("NFL | 03 - 1pm Titans at Bengals") or
    // a long block is fine here, because a match needs both teams and the kick-off time.
    if (isNotGame(p.title, now) || NO_EVENT.test(p.title) || (!MATCHUP.test(p.title) && !classify(p.title) && !TOUR_NAMED.test(foldName(p.title)) && !dedicatedSport(p.name))) continue;
    const prog = [p.start, p.end, p.title, p.desc || ''];
    const it = { ...p, t: foldName(p.title), live: isLiveEvent(prog), women: isWomens(p.title, p.desc), sport: titleSport(p.title) || dedicatedSport(p.name) || null };
    for (let h = Math.floor(p.start / HOUR); h <= Math.floor((p.end - 1) / HOUR); h++) {
      const l = byHour.get(h);
      if (l) l.push(it); else byHour.set(h, [it]);
    }
  }
  return byHour;
}

// ---------- individual sports: the guide lists the tournament, not the players ----------
// "Live Tennis: WTA Finals 2026", "Finale de la WTA 2026 - Match 1", "Live WTA Finals: Day 1 Singles", "AU (STAN 25) | Indian Wells".
// A fixture's tournament name is cut to a tour ("wta") + the event ("finals") + the place ("indian wells"); a listing that names
// the tour and event (or the place) in its TITLE, on air when the match starts, is probably the coverage ("Likely on …").
const NO_EVENT = /no event streaming/i;
const TOUR_NAMED = /\b(?:wta|atp|indian wells)\b/;
const T_FILLER = new Set('the a of de la le du des and presented by tennis tour live open masters championships championship classic international cup 1000 500 250 ladies mens womens men women singles doubles day round match'.split(' '));
// Other tournaments' places: a listing naming one of these (and not the fixture's own place) is a different event.
const T_PLACES = ['hong kong', 'canadian', 'montreal', 'toronto', 'wuhan', 'chennai', 'paris', 'madrid', 'rome', 'miami', 'cincinnati', 'shanghai', 'beijing', 'tokyo', 'seoul', 'brisbane', 'sydney', 'melbourne', 'adelaide', 'auckland',
  'dubai', 'doha', 'abu dhabi', 'stuttgart', 'eastbourne', 'queens', 'halle', 'wimbledon', 'roland garros', 'us open', 'australian open', 'monte carlo', 'barcelona', 'hamburg', 'basel', 'vienna', 'turin', 'riyadh', 'jeddah', 'guadalajara', 'washington', 'los cabos', 'osaka', 'tokyo', 'linz', 'ningbo', 'zhengzhou', 'monterrey', 'charleston', 'strasbourg', 'berlin', 'birmingham', 'nottingham', 'cluj', 'bogota'];
const SKIP_PLACE = /^(?:finals?|tour|next gen)$/;
/** { tour: 'wta'|'atp'|'', core: 'finals'|'', place: 'indian wells', label: 'WTA Finals' } for a tournament, or null. */
export function tournamentKey(f) {
  if (f.sport !== 'tennis' || f.home) return null;
  const t = foldName(String(f.title || '').replace(T_SPONSOR, '')).split(' ').filter(Boolean);
  const tour = /^(?:wta|atp)$/i.test(f.comp || '') ? String(f.comp).toLowerCase() : (t.find(w => w === 'wta' || w === 'atp') || '');
  const words = t.filter(w => w !== 'wta' && w !== 'atp' && !/^(?:19|20)\d\d$/.test(w));
  const core = words.includes('finals') ? 'finals' : '';
  const place = words.filter(w => !T_FILLER.has(w) && !SKIP_PLACE.test(w)).join(' ');
  if (!core && !place) return null;
  return { tour, core, place, label: [tour.toUpperCase(), core && 'Finals', !core && place && words.filter(w => !/^(?:19|20)\d\d$/.test(w)).map(w => w[0].toUpperCase() + w.slice(1)).join(' ')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() };
}
/** Does a listing's TITLE name this tournament (and no other)? t: the folded title. */
export function titleNamesTournament(t, k) {
  if (!k) return false;
  t = ` ${t.replace(/\bfinale\b/g, 'finals').replace(/\b(?:de la|de|du|la|le)\b/g, ' ').replace(/\s+/g, ' ').trim()} `;
  const wta = t.includes(' wta '), atp = t.includes(' atp ');
  if ((k.tour === 'wta' && atp && !wta) || (k.tour === 'atp' && wta && !atp)) return false;   // the other tour
  const placeHit = !!k.place && t.includes(` ${k.place} `);
  const coreHit = !!k.core && t.includes(` ${k.core} `) && (k.tour ? t.includes(` ${k.tour} `) : true);
  if (!placeHit && !coreHit) return false;
  // Another tournament named: "WTA Final: Hong Kong", "ATP Paris Masters" (a singular "final" with a place is a final of that event).
  if (T_PLACES.some(pl => pl !== k.place && t.includes(` ${pl} `) && !(k.place && k.place.includes(pl)))) return false;
  if (!placeHit && /\bfinal\b/.test(t) && !/\bfinals\b/.test(t)) return false;
  return true;
}
const UK_CH = /\b(?:sky sports|tnt|premier sports|eurosport|bbc|itv|amazon|dazn)\b|\buk\b|\bgb\b/i;
/** Tournament-level coverage of an individual-sport fixture from the guide: programmes naming the tournament that are on
 *  at its start (or live now). [{ id, name, start, end, title, desc, live, ev: 'tournament', tour: 'WTA Finals' }], UK first, longest overlap. */
export function tournamentChannelsFor(f, byHour, now = Date.now()) {
  const k = tournamentKey(f);
  if (!k) return [];
  const from = f.start - 30 * MIN, to = f.start + 30 * MIN, seen = new Set(), out = [];
  for (let h = Math.floor((Math.min(from, f.status === 'live' ? now : from)) / HOUR); h <= Math.floor(Math.max(to, f.status === 'live' ? now : to) / HOUR); h++) {
    for (const p of byHour.get(h) || []) {
      if (seen.has(p)) continue;
      seen.add(p);
      if (NO_EVENT.test(p.title) || (p.sport && p.sport !== 'tennis') || !titleNamesTournament(p.t, k)) continue;
      const onAtStart = p.start <= to && p.end >= f.start, onNow = f.status === 'live' && p.start <= now && p.end > now;
      if (!onAtStart && !onNow) continue;
      out.push({ ...p, overlap: Math.max(0, Math.min(p.end, f.end) - Math.max(p.start, f.start)), now: p.start <= now && p.end > now });
    }
  }
  const best = new Map();
  for (const p of out) { const b = best.get(p.id); if (!b || p.overlap > b.overlap) best.set(p.id, p); }
  const own = p => dedicatedSport(p.name) === 'tennis' ? 1 : 0;   // Sky Sports Tennis before Main Event when both list the tournament
  return [...best.values()].sort((a, b) => (UK_CH.test(b.name) - UK_CH.test(a.name)) || (own(b) - own(a)) || (b.now - a.now) || b.overlap - a.overlap).slice(0, 12)
    .map(({ id, name, start, end, title, desc, live }) => ({ id, name, start, end, title, desc: (desc || '').slice(0, 300), live: !!live, ev: 'tournament', tour: k.label }));
}

// ---------- dedicated sport channels: what a channel carries all day, whatever the programme is called ----------
// Names are folded (lower case, no accents). A multi-sport channel (Main Event, Arena, Mix, ESPN, beIN) carries no sport of its own.
const SPORT_CHANNELS = [
  ['tennis', /\b(?:sky sports tennis|tennis channel|tennis\b.*\bchannel|eurosport|tnt sports?|premier sports|tsn|bein|stan sport|supertennis|sport klub tennis|tva sports|sportsnet|tennistv)\b/, /\btennis\b|\bstan\b.*\bsport\b|supertennis/],
  ['golf', /\b(?:sky sports golf|golf channel|pga tour live|golftv|golf)\b/],
  ['f1', /\b(?:sky sports f1|f1 tv|dazn f1|sky sports racing|motorsport|motogp|moto gp)\b/],
  ['cricket', /\b(?:sky sports cricket|willow|fox cricket|cricket)\b/],
  ['darts', /\b(?:sky sports darts|pdc|darts)\b/],
  ['snooker', /\b(?:snooker|sky sports snooker)\b/],
  ['ufc', /\b(?:ufc|fight pass|sky sports boxing|box office)\b/],
  ['rugby', /\b(?:sky sports rugby|premier sports rugby|rugby)\b/],
];
// Only these name the sport on their own (not Eurosport, TSN, beIN or TNT, which carry several).
const OWN_SPORT = { tennis: /\bsky sports tennis\b|\btennis channel\b|\bsupertennis\b|\bstan sport\b|\btennistv\b/, golf: /./, f1: /./, cricket: /./, darts: /./, snooker: /./, ufc: /\bufc\b|\bfight pass\b|\bbox office\b/, rugby: /./ };
/** The sport a channel is dedicated to (from its name), or null. */
export function dedicatedSport(name) {
  const n = foldName(name);
  for (const [sport, re] of SPORT_CHANNELS) if (OWN_SPORT[sport].test(n) && re.test(n)) return sport;
  return null;
}
const NOT_LIVE = /\b(?:highlights?|replays?|repeats?|classic|magazine|preview|review|show|studio|rewind|catch[- ]?up|recap|archive|best of|documentary|story)\b/;
const ukDedicated = n => UK_CH.test(n) && /sky sports|premier sports|tnt|eurosport|bbc|\buk\b/i.test(n);
/** The score says it's on: every live-now programme in the fixture's sport (dedicated channel, or titled with the sport),
 *  never needing a name in the title. Tournament-named ones were found first; this finds the rest. */
export function liveSportChannelsFor(f, byHour, now = Date.now()) {
  if (f.home || f.status !== 'live' || !['tennis', 'golf', 'f1', 'ufc', 'cricket', 'rugby', 'darts', 'snooker'].includes(f.sport)) return [];
  const seen = new Set(), out = [];
  const other = f.sport === 'tennis' ? (f.comp === 'ATP' ? /\bwta\b|women/ : f.comp === 'WTA' ? /\batp\b|\bmen s\b/ : null) : null;
  const k = tournamentKey(f);
  for (const p of byHour.get(Math.floor(now / HOUR)) || []) {
    if (seen.has(p)) continue;
    seen.add(p);
    if (p.start > now || p.end <= now || p.sport !== f.sport || NO_EVENT.test(p.title) || NOT_LIVE.test(p.t) || (other && other.test(p.t))) continue;
    if (k && T_PLACES.some(pl => pl !== k.place && ` ${p.t} `.includes(` ${pl} `))) continue;   // another event's coverage
    const own = dedicatedSport(p.name) === f.sport;
    if (!own && !p.live && !(k && titleNamesTournament(p.t, k))) continue;   // a news show on a general channel, not coverage
    out.push({ ...p, own });
  }
  const best = new Map();
  for (const p of out) { const b = best.get(p.id); if (!b || (p.live && !b.live)) best.set(p.id, p); }
  return [...best.values()].sort((a, b) => (ukDedicated(b.name) - ukDedicated(a.name)) || (UK_CH.test(b.name) - UK_CH.test(a.name)) || (b.own - a.own) || (b.live - a.live)).slice(0, 12)
    .map(({ id, name, start, end, title, desc, live }) => ({ id, name, start, end, title, desc: (desc || '').slice(0, 300), live: !!live, ev: 'sportlive', tour: k?.label || f.comp || '' }));
}

/** "Find a channel": a live (or starting within 15 minutes) individual-sport fixture nothing confident matched. Every programme on
 *  air now in that sport, whatever its title says: dedicated sport channels first, then others. [{ …, ev: 'candidate' }]. */
export function findChannelsFor(f, byHour, now = Date.now()) {
  if (f.home || !['tennis', 'golf', 'f1', 'ufc', 'cricket', 'rugby', 'darts', 'snooker'].includes(f.sport)) return [];
  if (!(f.status === 'live' || (f.status === 'scheduled' && f.start <= now + 15 * MIN && f.end > now))) return [];
  const seen = new Set(), out = [];
  const other = f.sport === 'tennis' ? (f.comp === 'ATP' ? /\bwta\b|women/ : f.comp === 'WTA' ? /\batp\b|\bmen s\b/ : null) : null;
  for (const p of byHour.get(Math.floor(now / HOUR)) || []) {
    if (seen.has(p)) continue;
    seen.add(p);
    if (p.start > now + 15 * MIN || p.end <= now || p.sport !== f.sport || NO_EVENT.test(p.title) || NOT_LIVE.test(p.t) || (other && other.test(p.t))) continue;
    out.push({ ...p, own: dedicatedSport(p.name) === f.sport });
  }
  const best = new Map();
  for (const p of out) { const b = best.get(p.id); if (!b || (p.live && !b.live)) best.set(p.id, p); }
  return [...best.values()].sort((a, b) => (ukDedicated(b.name) - ukDedicated(a.name)) || (UK_CH.test(b.name) - UK_CH.test(a.name)) || (b.own - a.own) || (b.live - a.live)).slice(0, 20)
    .map(({ id, name, start, end, title, desc, live }) => ({ id, name, start, end, title, desc: (desc || '').slice(0, 300), live: !!live, ev: 'candidate', tour: f.comp || '' }));
}

const F1_SESSION = { 'Practice 1': /practice 1|\bfp1\b|first practice/, 'Practice 2': /practice 2|\bfp2\b|second practice/, 'Practice 3': /practice 3|\bfp3\b|third practice/,
  Qualifying: /(?<!sprint )qualifying|\bqualy\b/, 'Sprint Qualifying': /sprint (?:qualifying|shootout)/, Sprint: /\bsprint\b(?! (?:qualifying|shootout))/, Race: /\brace\b|grand prix(?!.*(?:practice|qualifying|sprint))/ };

/** Channels showing a fixture: programmes overlapping kick-off ±30 min that name both teams (F1: the session; UFC:
 *  the card). [{ id, name, start, end, title, desc, live }], live-tagged first, at most 24. */
export function channelsFor(f, byHour, hv, av) {
  const span = f.allDay || f.sport === 'tennis';   // a day's coverage, not one kick-off
  const from = (f.prelims || f.from || f.start) - 30 * MIN, to = span ? f.end : f.start + 30 * MIN;
  const seen = new Set(), out = [];
  const place = f.sport === 'f1' ? foldName(f.title).split(' ').filter(w => w.length >= 4 && !/^(?:grand|prix|city)$/.test(w)) : [];
  if (f.home && !hv) { hv = teamVariants(f.home); av = teamVariants(f.away); }
  for (let h = Math.floor(from / HOUR); h <= Math.floor(to / HOUR); h++) {
    for (const p of byHour.get(h) || []) {
      // On at kick-off and still on a quarter of an hour in: not the build-up show before, not the replay after.
      if (seen.has(p) || p.start > to || p.end < (span ? f.start : (f.prelims || f.start) + 15 * MIN)) continue;
      seen.add(p);
      if (p.women !== !!f.women && f.sport !== 'tennis') continue;
      // Both teams, and not another sport's game between same-named cities ("New England v Miami": MLS, not the NFL).
      if (f.home) { if (!titleHasTeams(p.t, null, null, hv, av) || !sameSport(p.sport, f.sport)) continue; }
      else if (f.sport === 'f1') {
        // The session, and the race's place ("Mexico") or Formula 1 by name: "ISU Grand Prix" skating and a MotoGP
        // "Grand Prix of Malaysia" are on at the same time too.
        if (classify(p.title)?.sport !== 'f1' || !(F1_SESSION[f.session] || /$^/).test(p.t)) continue;
        if (!place.some(w => ` ${p.t} `.includes(` ${w} `)) && !/\b(?:formula (?:1|one)|f1)\b/.test(p.t)) continue;
        const named = (/((?:[a-z0-9]+ ){0,3})grand prix/.exec(p.t)?.[1] || '').split(' ')
          .filter(w => w.length >= 3 && !/^(?:f1|formula|one|live|the|fia|and|race|day|sunday|saturday|\d+)$/.test(w));
        if (named.length && !named.some(w => place.includes(w))) continue;   // another race: "2026 United States Grand Prix" 
      }
      else if (f.sport === 'golf') {
        if (classify(p.title)?.sport !== 'golf' || !p.live) continue;
        const words = foldName(f.title).split(' ').filter(w => w.length >= 5 && !/^(?:championship|open|classic|invitational|tour|world|international)$/.test(w));
        if (words.length && !words.some(w => ` ${p.t} `.includes(` ${w} `))) continue;
      }
      else if (f.sport === 'tennis') {
        // Live tennis naming the tournament's place ("ATP Masters 1000 Paris"), and not the other tour's coverage.
        if (classify(p.title)?.sport !== 'tennis' || !p.live) continue;
        const other = f.comp === 'ATP' ? /\bwta\b|women/ : f.comp === 'WTA' ? /\batp\b|\bmen s\b/ : /$^/;
        if (other.test(p.t)) continue;
        const words = foldName(f.title).split(' ').filter(w => w.length >= 4 && !/^(?:open|masters|tennis|championships?|classic|international|ladies|cup|finals?|1000|500|250)$/.test(w));
        if (words.length && !words.some(w => ` ${p.t} `.includes(` ${w} `))) continue;
      }
      else if (f.sport === 'ufc') {
        if (classify(p.title)?.sport !== 'ufc') continue;
        const num = /\bufc (\d{3})\b/.exec(foldName(f.title))?.[1];
        const names = foldName(f.title.split(':').slice(1).join(' ')).split(' ').filter(w => w.length >= 4 && w !== 'night');
        if (!(num && p.t.includes(num)) && !names.some(w => ` ${p.t} `.includes(` ${w} `)) && !/\b(?:prelims|main card|fight night)\b/.test(p.t)) continue;
      } else continue;
      out.push(p);
    }
  }
  const best = new Map();   // one entry per channel: its live-tagged programme if it has one
  for (const p of out) { const b = best.get(p.id); if (!b || (p.live && !b.live)) best.set(p.id, p); }
  return [...best.values()].sort((a, b) => b.live - a.live || Math.abs(a.start - f.start) - Math.abs(b.start - f.start)).slice(0, 24)
    .map(({ id, name, start, end, title, desc, live }) => ({ id, name, start, end, title, desc: (desc || '').slice(0, 300), live, ev: live ? 'live' : 'listed' }));
}

// ---------- club channels confirmed by their own guide ----------
// A club channel's guide often names only the opponent ("vs Stoke City", "Stoke City (H)"), so the both-teams rule above
// misses it. These are found by the channel's name or guide id ("Blackburn Rovers", "BlackburnRovers.efl"), then
// confirmed by a programme at kick-off that names the other side.
const compact = s => foldName(s).replace(/ /g, '');
function channelKeys(id, name) {
  const keys = new Set();
  const t = channelTeam(name);
  if (t) { keys.add(t.replace(/ /g, '')); keys.add(t.replace(PREFIX, '').replace(SUFFIX, '').replace(/ /g, '')); }
  const fromId = String(id || '').toLowerCase().split('.')[0].replace(/[^a-z0-9]/g, '');
  if (fromId.length >= 4) keys.add(fromId);
  keys.delete('');
  return keys;
}
/** chans: [{ id, name }] (guide id + display name). -> Map(compact team name -> [channel id]) for the fixtures' teams. */
export function clubIndex(chans, fixtures) {
  const wanted = new Set();
  for (const f of fixtures) if (f.home) for (const t of [f.home, f.away]) for (const v of teamVariants(t)) if (v.length >= 4) wanted.add(v.replace(/ /g, ''));
  const out = new Map();
  for (const c of chans) for (const k of channelKeys(c.id, c.name)) if (wanted.has(k)) { const l = out.get(k) || []; if (!l.includes(c.id)) l.push(c.id); out.set(k, l); }
  return out;
}
/** Club channels whose own guide shows this game: [{ id, name, start, end, title, desc, live, ev: 'club' }].
 *  progsOf(id) -> { name, progs: [[start, end, title, desc]] } for a channel in the index. */
export function clubChannelsFor(f, clubs, progsOf, now = Date.now()) {
  if (!f.home || !clubs.size) return [];
  const out = [];
  for (const [side, other] of [[f.home, f.away], [f.away, f.home]]) {
    const ov = teamVariants(other);
    const ids = new Set(teamVariants(side).flatMap(v => clubs.get(v.replace(/ /g, '')) || []));
    for (const id of ids) {
      const ch = progsOf(id);
      if (sameCityConflict(ch?.name, f)) continue;
      for (const p of ch?.progs || []) {
        if (p[0] > f.start + 30 * MIN || p[1] < f.start + 15 * MIN || isNotGame(p[2], now)) continue;
        const sp = titleSport(p[2]);
        if (isWomens(p[2], p[3]) !== !!f.women || !sameSport(sp, f.sport) || !spans(foldName(p[2]), ov).length) continue;
        out.push({ id, name: ch.name, start: p[0], end: p[1], title: p[2], desc: String(p[3] || '').slice(0, 300), live: isLiveEvent(p), ev: 'club' });
        break;
      }
    }
  }
  return out;
}

/** { fixtureId: [channels] } for every fixture with at least one. */
/** One key for every copy of a channel: "UK: Sky Sports Tennis HD", "SKY Sports TENNIS UHD" and "Sky Sports Tennis" are the same channel. */
export const sameChannelKey = name => foldName(name).replace(/\b(?:uk|gb|ie|us|usa|hd|fhd|uhd|4k|sd|hevc|h265|raw|hdr|50fps|60fps|backup|vip|low|multi)\b/g, ' ').replace(/\s+/g, ' ').trim();
export function matchChannels(fixtures, byHour, clubs = new Map(), progsOf = () => null, now = Date.now()) {
  const out = {}, sure = new Map(), claimed = new Map();   // claimed: a programme (channel|start) a fixture's own listing names -> that fixture
  for (const f of fixtures) {
    if (f.status === 'final' || f.status === 'postponed') continue;
    const l = channelsFor(f, byHour);
    for (const c of clubChannelsFor(f, clubs, progsOf, now)) if (!l.some(x => x.id === c.id)) l.push(c);
    for (const c of tournamentChannelsFor(f, byHour, now)) if (!l.some(x => x.id === c.id)) l.push(c);   // always: a UK tournament listing beats a foreign one that names the place
    sure.set(f, l);
    for (const c of l) { const k = sameChannelKey(c.name); if (!claimed.has(k)) claimed.set(k, []); claimed.get(k).push({ fid: f.id, start: c.start, end: c.end }); }
  }
  // A guess ("the tennis channel that is live now") never points at a programme another event's listing names:
  // Sky Sports Tennis showing the ATP match is not where the WTA tournament is.
  const free = f => c => !(claimed.get(sameChannelKey(c.name)) || []).some(o => o.fid !== f.id && o.start < c.end && o.end > c.start);   // (every copy of the channel: HD, UHD, another provider's)
  for (const [f, l] of sure) {
    if (!l.length) l.push(...liveSportChannelsFor(f, byHour, now).filter(free(f)));
    if (!l.length || l.every(x => x.ev === 'sportlive')) for (const c of findChannelsFor(f, byHour, now).filter(free(f))) if (!l.some(x => x.id === c.id)) l.push(c);   // the rest showing the sport now
    if (l.length) out[f.id] = ukFirst(l, 'auto');   // UK (and Irish) channels first for every sport and tier; foreign last
  }
  return out;
}

/** How sure "where to watch" is, best first: a programme naming both teams tagged live; one on air (not tagged); the
 *  club's own channel confirmed by its guide; a club channel by name only (the app's guess, no guide entry). */
export const EVIDENCE = { live: 3, listed: 2, event: 2, club: 1, tournament: 0, sportlive: 0, candidate: 0, likely: 0 };

/** Soonest first; at the same time, the bigger competition first. */
export function sortFixtures(list) {
  return [...list].sort((a, b) => a.start - b.start || b.compRank - a.compRank || fixtureTitle(a).localeCompare(fixtureTitle(b)));
}

// ---------- team channels: the fallback when no main channel lists a game ----------
// Providers carry a channel per club ("UK| CHAMPIONSHIP PPV": "Blackburn Rovers", "UK| SPFL PPV": "Celtic TV",
// "UK| SERIE A TEAM PPV": "UK: SERIE A - AC MILAN 4K") or per match ("National League 4 | Barrow vs Eastleigh // …").
// Premier League club channels sit in groups like "UK| PREMIER LEAGUE TEAMS", "UK| PREMIER LEAGUE CLUBS" or "EPL TEAMS".
const TEAM_GROUP = /\bppv\b|\bteams?\b|\bclubs?\b|\bepl\b|\bpremier league\b/i;
const CHANNEL_NOISE = / (?:uk|gb|serie a|la ?liga|premier league|epl|efl|spfl|championship|league one|league two|4k|uhd|fhd|hd|sd|raw|ppv|tv|channel|official)\b/g;
export const isTeamChannelGroup = g => TEAM_GROUP.test(g || '');
export const channelTeam = name => (` ${foldName(name)} `).replace(CHANNEL_NOISE, ' ').replace(/\s+/g, ' ').trim();
/** The team channels worked out once (per channel list): the team each is named after, and whether it is a women's or a
 *  youth side's. teamChannelFor takes this or the plain channel list. */
const teamIxCache = new WeakMap();
export function teamChannelIndex(chans) {
  let ix = teamIxCache.get(chans);
  if (!ix) {
    ix = { chans, byKey: new Map(), list: [] };
    for (const c of chans) {
      const t = channelTeam(c.name), e = { c, women: isWomensName(c.name), youth: isYouthName(c.name) };
      ix.list.push(e);
      if (!t) continue;
      // (a women's / youth channel is also filed under the club's own name: "chelsea women" -> "chelsea", checked by side)
      const bare = t.replace(/\b(?:women|womens|ladies|wfc|w|u ?(?:1[5-9]|2[0-3])s?|academy|reserves?|youth)\b/g, ' ').replace(/\s+/g, ' ').trim();
      for (const k of new Set([t, t.replace(PREFIX, '').replace(SUFFIX, ''), bare, bare.replace(PREFIX, '').replace(SUFFIX, '')])) {
        if (!k) continue;
        const l = ix.byKey.get(k);
        if (!l) ix.byKey.set(k, [e]); else if (!l.includes(e)) l.push(e);
      }
    }
    teamIxCache.set(chans, ix);
  }
  return ix;
}
// ---------- same-city teams: identity is the nickname, never the city ----------
// "Los Angeles Clippers" is not the Lakers' channel, nor is "New York Jets" the Giants'. A channel or programme that names another
// team of the same city (or only the city) is not this fixture's.
export const SAME_CITY = {
  'los angeles': ['lakers', 'clippers', 'rams', 'chargers', 'dodgers', 'angels', 'kings', 'galaxy', 'lafc', 'sparks'],
  'new york': ['giants', 'jets', 'knicks', 'nets', 'yankees', 'mets', 'rangers', 'islanders', 'red bulls', 'nycfc', 'liberty'],
  'new jersey': ['devils', 'nets', 'jets', 'giants'],
  chicago: ['bulls', 'bears', 'cubs', 'white sox', 'blackhawks', 'fire', 'sky'],
  'san francisco': ['giants', '49ers', 'warriors'], 'bay area': ['giants', '49ers', 'warriors', 'athletics', 'sharks'],
};
const CITY_PHRASE = { 'los angeles': /\b(?:los angeles|la)\b/, 'new york': /\b(?:new york|ny|nyc)\b/, 'new jersey': /\b(?:new jersey|nj)\b/, chicago: /\bchicago\b/, 'san francisco': /\b(?:san francisco|sf)\b/, 'bay area': /\bbay area\b/ };
const hasWord = (t, w) => ` ${t} `.includes(` ${w} `);
const sideNick = t => foldName(t?.nick || t?.short || String(t?.name || '').split(' ').pop());
/** Does this channel / programme name another team of the fixture's city (or only the city)? Only for team-channel style matches. */
export function sameCityConflict(text, f) {
  if (!f?.home || !f?.away) return false;
  const t = foldName(text).replace(/ vs? /g, ' ');
  const nicks = new Set([sideNick(f.home), sideNick(f.away)]);
  const allNicks = new Set(Object.values(SAME_CITY).flat());
  for (const n of allNicks) if (hasWord(t, n) && !nicks.has(n)) {
    // "Giants" for a San Francisco game with "new york" in the name is the other Giants; without a city it is not another team
    if (!Object.values(SAME_CITY).some(l => l.includes(n)) ) continue;
    return true;
  }
  for (const side of [f.home, f.away]) {
    const nick = sideNick(side), city = foldName(String(side.name || '').slice(0, Math.max(0, String(side.name || '').length - String(side.nick || side.short || '').length)).trim());
    for (const [c, re] of Object.entries(CITY_PHRASE)) {
      if (!re.test(t)) continue;
      const mine = c === city || (c === 'los angeles' && /^(?:los angeles|la)$/.test(city)) || (c === 'new york' && /^(?:new york|ny)$/.test(city));
      if (!mine) { if (SAME_CITY[c]?.some(n => hasWord(t, n)) && !SAME_CITY[c].some(n => nicks.has(n) && hasWord(t, n))) return true; continue; }
      if (SAME_CITY[c].some(n => hasWord(t, n)) === false && SAME_CITY[c].includes(nick)) return true;   // the city alone, and a city with several teams
    }
  }
  return false;
}
/** The club's own channel for this fixture (home side first), or a channel named after the match itself. Never a women's
 *  or youth side's channel for a men's game (nor the other way round). */
export function teamChannelFor(f, chans) {
  if (!f?.home || !f?.away || !(chans?.length || chans?.list?.length)) return null;
  const ix = chans.byKey ? chans : teamChannelIndex(chans);
  const women = !!f.women || isWomensName(f.home.name), youth = isYouthName(f.home.name) || isYouthName(f.away.name);
  const ok = e => e.women === women && e.youth === youth;
  const hv = teamVariants(f.home), av = teamVariants(f.away);
  const named = side => { for (const v of side) { const e = ix.byKey.get(v)?.find(e => ok(e) && !sameCityConflict(e.c.name, f)); if (e) return e.c; } return null; };
  const home = named(hv);
  if (home) return { channel: home, side: 'home' };
  const away = named(av);
  if (away) return { channel: away, side: 'away' };
  const match = ix.list.find(e => ok(e) && titleHasTeams(e.c.name, f.home, f.away, hv, av) && !sameCityConflict(e.c.name, f));
  return match ? { channel: match.c, side: 'match' } : null;
}

// ---------- one card per game ----------
// US teams: the guide often says the city alone ("NHL: Seattle v Calgary" for Seattle Kraken v Calgary Flames).
const cityOf = t => { const n = foldName(t?.name), k = foldName(t?.nick); return k && n.endsWith(` ${k}`) ? n.slice(0, -k.length - 1) : ''; };
const sideWords = t => { const v = teamVariants(t), c = cityOf(t); if (c && !AMBIGUOUS.has(c) && !v.includes(c)) v.push(c); return v; };
/** The fixture a guide programme is the same game as (both teams named, starting within 90 minutes, not another sport),
 *  so the page shows the fixture's card once instead of a second card for the guide listing. */
/** A guide listing of an event the feed already has as one tile (a golf tournament, a tennis day, an F1 session, a UFC card):
 *  "DP World Tour Golf" next to DP World Tour Championship · Round 3 is that fixture, not a second tile. */
export function eventForProgramme(title, start, fixtures) {
  const t = foldName(title);
  return fixtures.find(f => !f.home && Math.abs(f.start - start) < 14 * HOUR && [f.comp, f.title].some(n => { const k = foldName(n); return k.trim().length >= 3 && t.includes(k); })) || null;
}
/** Sports whose calendar is known well ahead: when none of theirs is on the 3-day page, the next one is listed anyway
 *  (the next Grand Prix's race, the next golf tournament's first round, the next UFC card). */
export function nextUp(all, until) {
  const out = [];
  for (const sport of ['f1', 'golf', 'ufc']) {
    const mine = all.filter(f => f.sport === sport && f.status !== 'postponed' && f.status !== 'final');
    if (!mine.length || mine.some(f => f.start < until)) continue;
    const later = [...mine].sort((a, b) => a.start - b.start), first = later[0];
    const weekend = later.filter(f => f.title === first.title && f.start < first.start + 5 * 86400_000);
    out.push({ ...(sport === 'f1' ? weekend.find(f => /^race$/i.test(f.session || '')) || weekend[weekend.length - 1] : first), next: true });
  }
  return out;
}
/** Players not known yet ("TBD v TBD"). */
export const isTbd = s => /^\s*(tbd|tba|tbc|to be (decided|determined|announced|confirmed))?\s*$/i.test(s || '');
export function fixtureForProgramme(title, start, fixtures) {
  const sport = classify(title)?.sport || null;
  for (const f of fixtures || []) {
    if (!f.home || !f.away || Math.abs(f.start - start) > 90 * MIN || (sport && sport !== f.sport)) continue;
    if (isWomens(title, '') !== !!f.women) continue;
    if (titleHasTeams(title, null, null, sideWords(f.home), sideWords(f.away))) return f;
  }
  return null;
}

/** One follow per team: "Lakers" and "Los Angeles Lakers" (or "Man Utd" and "Manchester United") name the same side, so
 *  they show as one tile. The team a follow resolves to is the side it matches in the fixture list (else its alias). */
export function followTeamKey(q, fixtures) {
  const k = foldName(q);
  for (const f of fixtures || []) {
    if (!f.home || !followMatches(q, f)) continue;
    const t = [f.home, f.away].find(x => followMatches(q, { ...f, home: x, away: { name: '' } }));
    if (t) return `${f.sport}:${foldName(t.name)}${f.women ? ':w' : ''}`;
  }
  return ALIAS_OF.get(k) || k;
}
export function dedupeFollows(follows, fixtures) {
  const seen = new Set();
  return (follows || []).filter(fl => { const key = followTeamKey(fl.q, fixtures); if (seen.has(key)) return false; seen.add(key); return true; });
}

// ---------- event / league-pass channels: the matchup is in the channel's name ----------
// "Lakers @ Jazz" (tvg-id teamarr-event-<feed id>), "MLB 01 |  Rays x Brewers start:2026-10-25 01:00:00 stop:…",
// "PPV EVENT 05: UFC 333 Volkanovski vs. Evloev (10.24 2:00 PM ET)", "LIVE EVENT 04 - 1pm Browne v Burden",
// "National League 4 | Barrow vs Eastleigh // UK Sat 31 Oct 3:00pm". Providers rename these daily, so a date in the name
// must agree with the fixture's (a name left over from an earlier game doesn't count); "No Game Today" never matches.
const PASS_GROUP = /league pass|sunday ticket|center ice|mlb\.?tv|\bppv\b|\bevents?\b|college|flo ?sports|b\/r max|dazn|\bteam\b|\bclubs?\b/i;
export const isEventGroup = g => PASS_GROUP.test(g || '');
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
/** The date a channel name carries, as [month, day] (or null): "start:2026-10-25 …", "(10.24 2:00 PM ET)", "Sat 31 Oct", "@ Oct 23". */
export function nameDate(name) {
  const n = String(name || '');
  let m = /start:\s*(\d{4})-(\d\d)-(\d\d)/i.exec(n);
  if (m) return [+m[2] - 1, +m[3]];
  m = /\((\d{1,2})[./](\d{1,2})\b/.exec(n);
  if (m) return [+m[1] - 1, +m[2]];
  m = /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i.exec(n);
  if (m) return [MONTHS[m[2].toLowerCase()], +m[1]];
  m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})\b/i.exec(n);
  if (m) return [MONTHS[m[1].toLowerCase()], +m[2]];
  return null;
}
const dateNear = (md, t) => [-DAY_MS, 0, DAY_MS].some(d => { const x = new Date(t + d); return x.getUTCMonth() === md[0] && x.getUTCDate() === md[1]; });
const DAY_MS = 24 * HOUR;
/** Event / league-pass channels among a playlist's live channels, per group: { chans, groups: { group: count } }. Independent of the
 *  TV guide, the sports-country setting and the Sports channel cache: they are matched by their own names. keep(c) decides
 *  visibility (hidden / locked groups). */
export function collectEventChannels(channels, keep = () => true) {
  const okGroup = new Map(), chans = [], groups = {};
  for (const c of channels || []) {
    const g = c.group || '';
    let ev = okGroup.get(g);
    if (ev === undefined) okGroup.set(g, ev = isEventGroup(g));
    if (!ev || (c.kind && c.kind !== 'live') || !keep(c)) continue;
    chans.push(c); groups[g] = (groups[g] || 0) + 1;
  }
  return { chans, groups };
}
/** A signature of what decides which channels a playlist shows (hidden / locked groups, unlock state): cached lists are keyed on it. */
export const visibilitySig = (p, unlocked) => `${(p?.hiddenGroups || []).join('\u0001')}|${(p?.lockedGroups || []).join('\u0001')}|${unlocked ? 1 : 0}`;
/** Event channels whose name is this fixture: [{ channel, how: 'id' | 'name' }], an exact feed-id match first. */
export function eventChannelsFor(f, chans) {
  if (!chans?.length) return [];
  const espnId = String(f.id).split(':')[1];
  const out = [];
  const hv = f.home && teamVariants(f.home), av = f.away && teamVariants(f.away);
  const num = f.sport === 'ufc' && /\bufc (\d{3})\b/.exec(foldName(f.title))?.[1];
  const names = f.sport === 'ufc' ? foldName(f.title.split(':').slice(1).join(' ')).split(' ').filter(w => w.length >= 4) : [];
  for (const c of chans) {
    if (espnId && String(c.tvgId || '').endsWith(`-${espnId}`)) { out.push({ channel: c, how: 'id' }); continue; }
    const n = String(c.name || '');
    if (/no (?:game|event)s? today|^#|off ?air/i.test(n)) continue;
    if (!sameSport(titleSport(n), f.sport)) continue;   // "Barcelona" the basketball club is not the football club
    let hit = false;
    if (f.home) hit = titleHasTeams(n, null, null, hv, av);
    else if (f.sport === 'ufc') { const t = ` ${foldName(n)} `; hit = (num && t.includes(` ufc ${num} `)) || (names.length >= 2 && names.filter(w => t.includes(` ${w} `)).length >= 2); }
    if (!hit) continue;
    const md = nameDate(n);
    if (md && !dateNear(md, f.start)) continue;
    out.push({ channel: c, how: 'name', prelims: f.sport === 'ufc' && /prelim/i.test(n) });
  }
  return out.sort((a, b) => (a.how === 'id' ? 0 : 1) - (b.how === 'id' ? 0 : 1) || (a.prelims ? 1 : 0) - (b.prelims ? 1 : 0));
}
