#!/usr/bin/env node
// Self-audit of fixture -> channel matching, per sport.
//   node scripts/sports-audit.mjs <guide-dump.txt> [fixtures.json] [--now=2026-11-08T20:00Z]
// guide-dump.txt: the TV's sports-guide dump (lines "N: e:<key>|<sport> | <title> | - | - | … | <start ISO> | <end ISO> | … | <n>ch | <channel> | raw: …",
//   as captured with the Sports debug log on the Shield; one sample channel per event). fixtures.json: a saved array of
//   fixtures; without it the non-football ESPN scoreboards (server/fixtures.js SOURCES) are fetched (personal/QA use only).
// Prints, per sport: live/upcoming fixtures, how many the OLD rules (names/place in the title) vs the NEW rules (tournament,
// dedicated sport channel) match, and for each fixture with no match WHY: no listing in that sport at all (not carried),
// no tournament token in any listing title, or listings exist but none overlaps the start time.
import fs from 'node:fs';
import { programmeIndex, channelsFor, matchChannels, tournamentKey, titleNamesTournament, foldName, dedicatedSport } from '../js/fixtures.js';
import { SOURCES, requestsFor } from '../server/fixtures.js';
import { normaliseEspn } from '../js/fixtures.js';

const [dumpPath, fxPath] = process.argv.slice(2).filter(a => !a.startsWith('--'));
if (!dumpPath) { console.error('usage: sports-audit.mjs <guide-dump.txt> [fixtures.json] [--now=ISO]'); process.exit(2); }
const nowArg = process.argv.find(a => a.startsWith('--now='));
const text = fs.readFileSync(dumpPath, 'utf8');
const dumpNow = /now=(\d{4}-\d\d-\d\dT[\d:]+Z)/.exec(text)?.[1];
const now = Date.parse(nowArg ? nowArg.slice(6) : dumpNow || new Date().toISOString());
const ISO = /^\d{4}-\d\d-\d\dT[\d:]+Z$/;
const progs = [];
for (const line of text.split('\n')) {
  const f = line.split(' | ').map(s => s.trim());
  const i = f.findIndex(x => ISO.test(x));
  const ch = f.findIndex(x => /^\d+ch$/.test(x));
  if (i < 0 || ch < 0) continue;
  const name = f[ch + 1] || 'unknown';
  progs.push({ id: foldName(name).replace(/ /g, '-'), name, title: f[2], start: Date.parse(f[i]), end: Date.parse(f[i + 1]), desc: '' });
}
let fixtures;
if (fxPath) fixtures = JSON.parse(fs.readFileSync(fxPath, 'utf8'));
else {
  fixtures = [];
  for (const src of SOURCES.filter(s => s.sport !== 'football')) {
    try {
      for (const u of requestsFor(src, now, now + 2 * 86400_000)) {
        const d = await (await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0' } })).json();
        for (const ev of d.events || []) fixtures.push(...normaliseEspn(ev, src));
      }
    } catch (e) { console.error(`fetch ${src.key}: ${e.message}`); }
  }
}
const byHour = programmeIndex(progs, now);
const live = fixtures.filter(f => !f.home && f.status !== 'final' && f.status !== 'postponed' && f.start < now + 2 * 86400_000 && f.end > now);
const old = {}, rows = {};
for (const f of live) {
  const o = channelsFor(f, byHour).length;
  const n = (matchChannels([f], byHour, undefined, undefined, now)[f.id] || []);
  const s = f.sport;
  (rows[s] ||= { total: 0, old: 0, now: 0, miss: [] }).total++;
  if (o) rows[s].old++;
  if (n.length) rows[s].now++;
  else {
    const k = tournamentKey(f), same = progs.filter(p => foldName(p.title).includes(s === 'f1' ? 'f1' : s) || dedicatedSport(p.name) === s);
    const named = k ? progs.filter(p => titleNamesTournament(foldName(p.title), k)) : [];
    const why = !same.length ? 'not carried: no listing in this sport in the dump'
      : k && !named.length ? 'no tournament token in any listing title'
      : named.length ? 'tournament listed but not on at its start time' : 'sport listed, but not live / not matchable by event name';
    rows[s].miss.push(`${f.status.padEnd(9)} ${new Date(f.start).toISOString().slice(0, 16)}Z  ${f.comp} ${f.title}${f.session ? ' · ' + f.session : ''}  -> ${why}`);
  }
}
console.log(`now=${new Date(now).toISOString()}  listings=${progs.length}  fixtures(non-team, live/next 2 days)=${live.length}`);
console.log('sport'.padEnd(10), 'fixtures'.padStart(8), 'old'.padStart(5), 'new'.padStart(5));
for (const [s, r] of Object.entries(rows)) console.log(s.padEnd(10), String(r.total).padStart(8), String(r.old).padStart(5), String(r.now).padStart(5));
for (const [s, r] of Object.entries(rows)) if (r.miss.length) { console.log(`\n${s}: unmatched`); r.miss.forEach(m => console.log('  ' + m)); }
