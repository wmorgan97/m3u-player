// Real fixtures for the Sports page. The TV guide alone is a noisy source of "what's on" (replays, re-airs, placeholders,
// foreign copies); the fixture list says what is actually being played, and the guide is only used to find which of the
// user's channels shows each game.
//
//   GET  /fixtures?key=<PROXY_KEY>&days=3            -> { at, sources: { [key]: { at, ok } }, fixtures: [fixture…] }
//        live now + the next `days` days (max 7) + games that ended in the last 3 hours; fixture shape in js/fixtures.js
//   POST /fixtures/channels?key=…  body { urls, ids, names, days? }
//        -> { at, guideAt, channels: { [fixtureId]: [{ id, name, start, end, title, desc, live }] } }
//        (urls = the playlist's guide links, ids/names = its channels, exactly as for POST /guide)
//
// Source: ESPN's public site API (no key). Personal use only — see the note in docs or the PR. Each competition is
// fetched on its own, so one failing keeps its last good copy; the whole set is kept on disk (data/fixtures-cache.json)
// so a restart doesn't start empty. Refreshed every 15 minutes while someone has asked in the last 6 hours, and every
// 2 minutes for competitions with a game on.

import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { normaliseEspn, programmeIndex, matchChannels, clubIndex, sortFixtures, isOn } from '../js/fixtures.js';
import { readBody } from './sync.js';
import { guideIndex } from './guide.js';

const PROXY_KEY = process.env.PROXY_KEY || '';
const BASE = process.env.FIXTURES_BASE || 'https://site.api.espn.com/apis/site/v2/sports';
const DIR = fileURLToPath(new URL('../data/', import.meta.url));
const CACHE_FILE = process.env.FIXTURES_CACHE || join(DIR, 'fixtures-cache.json');
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const EMPTY_EVERY = 3 * HOUR, FULL_EVERY = 15 * MIN, LIVE_EVERY = 2 * MIN, IDLE_AFTER = 6 * HOUR, WINDOW = 7 * DAY, KEEP_PAST = 12 * HOUR;

// rank: overrides the IMPORTANCE score of comp (sports.js); rankAs: use another competition's score.
// by: 'month' (one request per calendar month the window touches), 'day' (busy US leagues: one per day) or 'current'
// (tennis: one request, the tournaments being played now with their whole order of play; ~250-450 KB).
// Tennis is one item per tournament day (its singles order of play), F1 one per session, UFC one per card.
export const SOURCES = [
  { key: 'eng.1', path: 'soccer/eng.1', sport: 'football', comp: 'Premier League' },
  { key: 'uefa.champions', path: 'soccer/uefa.champions', sport: 'football', comp: 'Champions League' },
  { key: 'eng.fa', path: 'soccer/eng.fa', sport: 'football', comp: 'FA Cup' },
  { key: 'uefa.europa', path: 'soccer/uefa.europa', sport: 'football', comp: 'Europa League' },
  { key: 'uefa.europa.conf', path: 'soccer/uefa.europa.conf', sport: 'football', comp: 'Conference League', rank: 80 },
  { key: 'eng.league_cup', path: 'soccer/eng.league_cup', sport: 'football', comp: 'Carabao Cup' },
  { key: 'sco.1', path: 'soccer/sco.1', sport: 'football', comp: 'Scottish Premiership' },
  { key: 'eng.2', path: 'soccer/eng.2', sport: 'football', comp: 'Championship', rankAs: 'EFL' },
  { key: 'eng.3', path: 'soccer/eng.3', sport: 'football', comp: 'League One', rank: 68 },
  { key: 'eng.4', path: 'soccer/eng.4', sport: 'football', comp: 'League Two', rank: 66 },
  { key: 'eng.5', path: 'soccer/eng.5', sport: 'football', comp: 'National League', rank: 54 },
  { key: 'eng.trophy', path: 'soccer/eng.trophy', sport: 'football', comp: 'EFL Trophy', rank: 53 },
  { key: 'sco.cis', path: 'soccer/sco.cis', sport: 'football', comp: 'Scottish League Cup', rank: 73 },
  { key: 'sco.tennents', path: 'soccer/sco.tennents', sport: 'football', comp: 'Scottish Cup', rank: 70 },
  { key: 'sco.2', path: 'soccer/sco.2', sport: 'football', comp: 'Scottish Championship', rank: 57 },
  { key: 'uefa.nations', path: 'soccer/uefa.nations', sport: 'football', comp: 'Nations League', rank: 79 },
  { key: 'eng.w.1', path: 'soccer/eng.w.1', sport: 'football', comp: 'WSL', rank: 60, women: true },
  { key: 'uefa.wchampions', path: 'soccer/uefa.wchampions', sport: 'football', comp: "Women's Champions League", rank: 58, women: true },
  { key: 'esp.1', path: 'soccer/esp.1', sport: 'football', comp: 'LaLiga' },
  { key: 'ita.1', path: 'soccer/ita.1', sport: 'football', comp: 'Serie A' },
  { key: 'ger.1', path: 'soccer/ger.1', sport: 'football', comp: 'Bundesliga' },
  { key: 'fra.1', path: 'soccer/fra.1', sport: 'football', comp: 'Ligue 1', rank: 64 },
  { key: 'por.1', path: 'soccer/por.1', sport: 'football', comp: 'Primeira Liga', rank: 52 },
  { key: 'ned.1', path: 'soccer/ned.1', sport: 'football', comp: 'Eredivisie', rank: 50 },
  { key: 'usa.1', path: 'soccer/usa.1', sport: 'football', comp: 'MLS' },
  { key: 'f1', path: 'racing/f1', sport: 'f1', comp: 'F1' },
  { key: 'nfl', path: 'football/nfl', sport: 'nfl', comp: 'NFL', by: 'day' },
  { key: 'nba', path: 'basketball/nba', sport: 'nba', comp: 'NBA', by: 'day' },
  { key: 'nhl', path: 'hockey/nhl', sport: 'nhl', comp: 'NHL', by: 'day' },
  { key: 'mlb', path: 'baseball/mlb', sport: 'mlb', comp: 'MLB', by: 'day' },
  { key: 'ufc', path: 'mma/ufc', sport: 'ufc', comp: 'UFC' },
  { key: 'tennis.atp', path: 'tennis/atp', sport: 'tennis', comp: 'ATP', by: 'current', liveEvery: 5 * MIN },
  { key: 'tennis.wta', path: 'tennis/wta', sport: 'tennis', comp: 'WTA', by: 'current', liveEvery: 5 * MIN },
  { key: 'golf.pga', path: 'golf/pga', sport: 'golf', comp: 'PGA Tour', rankAs: 'Golf' },
  { key: 'golf.eur', path: 'golf/eur', sport: 'golf', comp: 'DP World Tour', rank: 54 },
  { key: 'golf.lpga', path: 'golf/lpga', sport: 'golf', comp: 'LPGA Tour', rank: 40 },
  { key: 'rugby.6n', path: 'rugby/180659', sport: 'rugby', comp: 'Six Nations' },
  { key: 'rugby.tests', path: 'rugby/289234', sport: 'rugby', comp: 'Rugby internationals', rankAs: 'Rugby' },
  { key: 'rugby.prem', path: 'rugby/267979', sport: 'rugby', comp: 'Premiership Rugby', rankAs: 'Rugby' },
  { key: 'rugby.urc', path: 'rugby/270557', sport: 'rugby', comp: 'URC', rank: 56 },
  { key: 'rugby.ecc', path: 'rugby/271937', sport: 'rugby', comp: 'Champions Cup', rankAs: 'Rugby' },
];

// The feed's days are US Eastern days (an NBA game at 00:30 UTC is "yesterday").
const etDay = t => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(t).replace(/-/g, '');

/** The scoreboard requests for one source covering [from, to]. */
export function requestsFor(src, from, to) {
  if (src.by === 'current') return [`${BASE}/${src.path}/scoreboard`];
  const out = new Set();
  if (src.by === 'day') for (let t = from; t <= Math.min(to, from + 4 * DAY); t += DAY) out.add(`dates=${etDay(t)}`);   // busy leagues: 4 days is plenty
  else for (let t = from; t <= to + DAY; t += 20 * DAY) out.add(`dates=${etDay(t).slice(0, 6)}&limit=200`);
  if (src.by !== 'day') out.add(`dates=${etDay(to).slice(0, 6)}&limit=200`);
  return [...out].map(q => `${BASE}/${src.path}/scoreboard?${q}`);
}

const state = { loaded: false, at: 0, liveAt: 0, asked: 0, job: null, liveJob: null, sources: {} };   // key -> { at, ok, error, fixtures }

let requestCount = 0;
async function getJson(url) {
  requestCount++;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (m3u-player fixtures)' }, signal: AbortSignal.timeout(12_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 6_000_000) throw new Error('reply too big');
  return JSON.parse(text);
}

async function fetchSource(src, urls) {
  const byId = new Map();
  for (const u of urls) {
    const d = await getJson(u);
    for (const ev of d.events || []) for (const f of normaliseEspn(ev, src)) byId.set(f.id, f);
  }
  const list = [...byId.values()];
  if (src.sport === 'f1') fillDrivers(list);
  return list;
}
/** F1 weekends not started yet have no drivers in the feed: the latest weekend's field (for "follow a driver"). */
export function fillDrivers(list, prev = []) {
  const done = [...list, ...prev].filter(f => f.drivers?.length).sort((a, b) => b.start - a.start)[0];
  if (done) for (const f of list) if (!f.drivers?.length) f.drivers = done.drivers;
  return list;
}
const windowOf = sport => NEXT_UP.includes(sport) ? 35 * DAY : WINDOW;   // F1, golf and UFC are kept further ahead (see nextUp)
const inWindow = (f, now) => f.start < now + windowOf(f.sport) && (f.end > now - KEEP_PAST || f.status === 'live');

let saveTimer = 0;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fs.mkdir(DIR, { recursive: true });
      const tmp = `${CACHE_FILE}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ at: state.at, sources: state.sources }));
      await fs.rename(tmp, CACHE_FILE);
    } catch (e) { console.error('[fixtures] save failed:', e.message); }
  }, 2000);
  saveTimer.unref?.();
}
async function load() {
  if (state.loaded) return;
  state.loaded = true;
  try {
    const d = JSON.parse(await fs.readFile(CACHE_FILE, 'utf8'));
    const now = Date.now();
    for (const src of SOURCES) {
      const s = d.sources?.[src.key];
      if (s && Array.isArray(s.fixtures)) state.sources[src.key] = { at: s.at || 0, ok: s.ok !== false, error: s.error || '', fixtures: s.fixtures.filter(f => inWindow(f, now)) };
    }
    state.at = d.at || 0;
  } catch {}
}

// A few requests at a time; a source that fails keeps the fixtures it had (marked not ok).
async function runAll(jobs) {
  let i = 0;
  await Promise.all([0, 1, 2, 3].map(async () => { while (i < jobs.length) await jobs[i++](); }));
}
async function refreshAll() {
  const now = Date.now(), t0 = now;
  let ok = 0;
  const before = requestCount;
  // A competition with nothing in the window (off season, a break) is asked again every 3 hours, not every 15 minutes.
  await runAll(SOURCES.filter(src => { const p = state.sources[src.key]; return !(p?.ok && !p.fixtures.length && now - p.at < EMPTY_EVERY && !NEXT_UP.includes(src.sport)); }).map(src => async () => {
    const prev = state.sources[src.key];
    try {
      const list = (await fetchSource(src, requestsFor(src, now - (src.by === 'day' ? DAY : 6 * HOUR), now + windowOf(src.sport)))).filter(f => inWindow(f, now));
      state.sources[src.key] = { at: Date.now(), ok: true, error: '', fixtures: list };
      ok++;
    } catch (e) {
      state.sources[src.key] = { at: prev?.at || 0, ok: false, error: String(e.message || e).slice(0, 120), fixtures: (prev?.fixtures || []).filter(f => inWindow(f, now)) };
    }
  }));
  state.at = Date.now(); state.liveAt = state.at;
  console.log(`[fixtures] ${ok}/${SOURCES.length} competitions (${requestCount - before} requests), ${allFixtures().length} fixtures in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  saveSoon();
}
// Games on (or due on) now: only their competitions' days are fetched again.
async function refreshLive() {
  const now = Date.now(), want = new Map();
  for (const src of SOURCES) {
    if (src.liveEvery && now - (state.sources[src.key]?.liveAt || 0) < src.liveEvery) continue;   // big replies: less often
    const days = new Set();
    for (const f of state.sources[src.key]?.fixtures || []) if (isOn(f, now) || (f.status === 'scheduled' && f.start <= now + LIVE_EVERY && f.start > now - 6 * HOUR)) days.add(etDay(f.start));
    if (days.size) want.set(src, src.by === 'current' ? requestsFor(src) : [...days].map(d => `${BASE}/${src.path}/scoreboard?dates=${d}`));
  }
  state.liveAt = now;
  if (!want.size) return;
  await runAll([...want].map(([src, urls]) => async () => {
    try {
      const fresh = new Map((await fetchSource(src, urls)).map(f => [f.id, f]));
      const s = state.sources[src.key];
      s.liveAt = Date.now();
      s.fixtures = s.fixtures.map(f => { const n = fresh.get(f.id); return !n ? f : !n.drivers && f.drivers ? { ...n, drivers: f.drivers } : n; });
    } catch {}
  }));
  saveSoon();
}
const anyOn = now => SOURCES.some(src => (state.sources[src.key]?.fixtures || []).some(f => isOn(f, now) || (f.status === 'scheduled' && f.start <= now + LIVE_EVERY && f.start > now - 6 * HOUR)));

function tick() {
  const now = Date.now();
  if (state.job || state.liveJob) return state.job;
  if (now - state.at > FULL_EVERY) {
    state.job = refreshAll().catch(e => console.error('[fixtures]', e.message)).finally(() => { state.job = null; });
    return state.job;
  }
  if (now - state.liveAt > LIVE_EVERY && anyOn(now)) state.liveJob = refreshLive().catch(() => {}).finally(() => { state.liveJob = null; });
  return null;
}
setInterval(() => { if (state.asked && Date.now() - state.asked < IDLE_AFTER) tick(); }, MIN).unref();

function allFixtures() {
  return SOURCES.flatMap(src => state.sources[src.key]?.fixtures || []);
}
/** The fixtures from now (and anything on) to `days` ahead, plus results from the last 3 hours. */
export async function currentFixtures(days = 3) {
  await load();
  state.asked = Date.now();
  const job = tick();
  if (job && !allFixtures().length) {   // first ever request: wait for the feed (not forever)
    let timer;
    await Promise.race([job, new Promise(r => { timer = setTimeout(r, 25_000); })]);
    clearTimeout(timer);
  }
  const now = Date.now(), until = now + Math.min(7, Math.max(1, days)) * DAY;
  const all = allFixtures();
  const out = all.filter(f => f.start < until && (f.end > now - 3 * HOUR || isOn(f, now)));
  return sortFixtures(out.concat(nextUp(all, out, until)));
}

/** Sports whose calendar is known well ahead: when none of theirs is in the window, the next one is listed anyway
 *  (the next Grand Prix's race, the next golf tournament's first round, the next UFC card), up to 5 weeks out. */
const NEXT_UP = ['f1', 'golf', 'ufc'];
export function nextUp(all, inWindow, until) {
  const out = [];
  for (const sport of NEXT_UP) {
    if (inWindow.some(f => f.sport === sport)) continue;
    const later = all.filter(f => f.sport === sport && f.start >= until && f.start < until + 35 * DAY).sort((a, b) => a.start - b.start);
    if (!later.length) continue;
    const first = later[0];
    const weekend = later.filter(f => f.title === first.title && f.start < first.start + 5 * DAY);
    const pick = sport === 'f1' ? (weekend.find(f => /^race$/i.test(f.session || '')) || weekend[weekend.length - 1]) : first;
    out.push({ ...pick, next: true });
  }
  return out;
}

const sendJson = (req, res, send, obj) => {
  const body = JSON.stringify(obj);
  const gz = body.length > 2000 && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  send(res, 200, gz ? gzipSync(body) : body, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(gz ? { 'content-encoding': 'gzip', vary: 'accept-encoding' } : {}) });
};

// The guide's sport programmes on one set of channels, by hour: built once per guide build / channel set (and at most
// every 20 minutes as the window moves), so a request is a few small lookups per fixture.
const progIndexes = new Map();   // key -> { at, guideAt, byHour }
function progIndexFor(ix, only, now) {
  let h = 0;
  for (const id of [...only].sort()) for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  const key = `${ix.at}|${only.size}|${h}`;
  let hit = progIndexes.get(key);
  if (hit && now - hit.at < 20 * MIN) return hit.byHour;
  const progs = [], until = now + 8 * DAY;
  for (const id of only.size ? only : []) {
    const json = ix.chans.get(id);
    if (!json || !/ v | vs|@| at |f1|formula|grand prix|ufc|tennis|atp|wta/i.test(json)) continue;
    const name = ix.display?.[id] || id;
    for (const p of JSON.parse(json)) if (p[1] > now - 4 * HOUR && p[0] < until) progs.push({ id, name, start: p[0], end: p[1], title: p[2], desc: p[3] || '' });
  }
  const byHour = programmeIndex(progs, now);
  while (progIndexes.size >= 4) progIndexes.delete(progIndexes.keys().next().value);
  progIndexes.set(key, { at: now, byHour });
  return byHour;
}

export async function handleFixtures(req, res, url, send, allow) {
  if (PROXY_KEY && url.searchParams.get('key') !== PROXY_KEY) return send(res, 403, 'Wrong or missing key');
  if (url.pathname === '/fixtures') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'GET only');
    const days = Number(url.searchParams.get('days')) || 3;
    const fixtures = await currentFixtures(days);
    const sources = Object.fromEntries(SOURCES.map(s => [s.key, { at: state.sources[s.key]?.at || 0, ok: state.sources[s.key]?.ok !== false && !!state.sources[s.key] }]));
    return sendJson(req, res, send, { at: state.at, sources, fixtures });
  }
  if (url.pathname === '/fixtures/channels') {
    if (req.method !== 'POST') return send(res, 405, 'POST only');
    let q;
    try { q = JSON.parse(await readBody(req)); } catch { return send(res, 400, 'Bad body'); }
    const urls = [...new Set((Array.isArray(q.urls) ? q.urls : []).map(String))].filter(u => { try { return allow(new URL(u)); } catch { return false; } }).slice(0, 4);
    if (!urls.length) return send(res, 400, 'No usable guide link');
    const [fixtures, ix] = await Promise.all([currentFixtures(Number(q.days) || 3), guideIndex(urls, allow)]);
    if (!ix?.chans) return send(res, 502, 'TV guide not ready');
    const only = new Set();
    for (const id of q.ids || []) if (ix.chans.has(id)) only.add(id);
    for (const n of q.names || []) { const id = ix.names[n]; if (id && ix.chans.has(id)) only.add(id); }
    const now = Date.now();
    // Club channels among yours, confirmed by their own guide (parsed only for the clubs playing in the window).
    const chans = [...only].map(id => ({ id, name: ix.display?.[id] || id }));
    const clubs = clubIndex(chans, fixtures), parsed = new Map();
    const progsOf = id => {
      if (!parsed.has(id)) { let progs = []; try { progs = JSON.parse(ix.chans.get(id) || '[]'); } catch {} parsed.set(id, { name: ix.display?.[id] || id, progs }); }
      return parsed.get(id);
    };
    const channels = matchChannels(fixtures, progIndexFor(ix, only, now), clubs, progsOf, now);
    return sendJson(req, res, send, { at: state.at, guideAt: ix.at, channels });
  }
  send(res, 404, 'Not found');
}

export const _state = state;   // tests
