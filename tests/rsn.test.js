import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rsnTeams, regionalChannelsFor, groupChannels, qualityTag, isRegionalNetwork } from '../js/rsn.js';
import { rememberPick, pickFor, applyPick, mergeFixmap, expire, fixKeys, channelKey, touch } from '../js/fixmap.js';
import { regionRank } from '../js/sportsregion.js';

const tm = (name, nick) => ({ name, short: nick, nick });
const fx = (sport, h, a, comp = 'NBA') => ({ id: `${sport}:1`, sport, comp, start: 1e12, end: 1e12 + 3 * 3600_000, status: 'live', home: h, away: a });
const ch = (name, group = 'US| Regional Sports') => ({ name, group, url: name, tvgId: '' });
const lakersHawks = fx('nba', tm('Atlanta Hawks', 'Hawks'), tm('Los Angeles Lakers', 'Lakers'));
const clippers = fx('nba', tm('Los Angeles Clippers', 'Clippers'), tm('Atlanta Hawks', 'Hawks'));

test('regional networks: "Spectrum Lakers" and "Spectrum SportsNet LA" are the Lakers, not the Clippers', () => {
  assert.deepEqual(rsnTeams('Spectrum SportsNet LA').nicks, ['lakers']);
  const chans = [ch('Spectrum Lakers'), ch('Spectrum SportsNet LA'), ch('Spectrum Clippers'), ch('Bally Sports Hawks'), ch('NBC Sports Chicago'), ch('SportsNet LA')];
  const names = f => regionalChannelsFor(f, chans).map(x => x.channel.name).sort();
  assert.deepEqual(names(lakersHawks), ['Bally Sports Hawks', 'Spectrum Lakers', 'Spectrum SportsNet LA'].sort());
  assert.deepEqual(names(clippers), ['Bally Sports Hawks', 'Spectrum Clippers'].sort());   // not Spectrum SportsNet LA, not Spectrum Lakers
  const r = regionalChannelsFor(lakersHawks, chans).find(x => x.channel.name === 'Spectrum Lakers');
  assert.equal(r.side, 'away');
  assert.equal(r.label, 'Lakers away broadcast');
  assert.equal(regionalChannelsFor(fx('nba', tm('Los Angeles Lakers', 'Lakers'), tm('Boston Celtics', 'Celtics')), chans).find(x => x.channel.name === 'Spectrum Lakers').label, 'Lakers home broadcast');
});
test('regional networks by table: NBC Sports, MSG, YES, NESN, Marquee, FanDuel / Bally by team', () => {
  assert.ok(isRegionalNetwork('NBC Sports Bay Area') && isRegionalNetwork('FanDuel Sports Network Detroit') && !isRegionalNetwork('Sky Sports Tennis'));
  const bulls = fx('nba', tm('Chicago Bulls', 'Bulls'), tm('Philadelphia 76ers', '76ers'));
  assert.deepEqual(regionalChannelsFor(bulls, [ch('NBC Sports Chicago'), ch('NBC Sports Philadelphia'), ch('MSG'), ch('NBC Sports Bay Area')]).map(x => x.channel.name), ['NBC Sports Chicago', 'NBC Sports Philadelphia']);
  const nyk = fx('nba', tm('New York Knicks', 'Knicks'), tm('Brooklyn Nets', 'Nets'));
  assert.deepEqual(regionalChannelsFor(nyk, [ch('MSG'), ch('YES Network'), ch('NESN')]).map(x => x.channel.name).sort(), ['MSG', 'YES Network']);
  const cubs = fx('mlb', tm('Chicago Cubs', 'Cubs'), tm('St. Louis Cardinals', 'Cardinals'), 'MLB');
  assert.deepEqual(regionalChannelsFor(cubs, [ch('Marquee Sports Network'), ch('NBC Sports Chicago')]).map(x => x.channel.name), ['Marquee Sports Network']);
  const dodgers = fx('mlb', tm('Los Angeles Dodgers', 'Dodgers'), tm('Los Angeles Angels', 'Angels'), 'MLB');
  assert.deepEqual(regionalChannelsFor(dodgers, [ch('SportsNet LA'), ch('Spectrum Lakers')]).map(x => x.channel.name), ['SportsNet LA']);
});
test('channel sheet groups: Best for you, League Pass, Broadcasters, Team / regional, Other countries; quality tags', () => {
  const E = (name, group, ev) => ({ channel: { name, group }, ev });
  const list = [E('UK: Sky Sports NBA', 'UK| Sports', 'listed'), E('Lakers @ Hawks', '🏀 NBA League Pass', 'event'), E('US: ESPN 2', 'US| Sports', 'listed'), E('Spectrum Lakers', 'US| Regional', 'regional'), E('HR: SPORT KLUB 3', 'HR| SPORT', 'listed')];
  const g = groupChannels(list, c => regionRank(c, 'auto'));
  assert.deepEqual(g.map(x => x.title), ['Best for you', 'League Pass', 'Broadcasters', 'Team / regional networks', 'Other countries']);
  assert.equal(g[0].entries[0].channel.name, 'UK: Sky Sports NBA');
  assert.deepEqual([qualityTag('Sky Sports Tennis 4K'), qualityTag('TNT Sports 1 HD'), qualityTag('Some SD'), qualityTag('Plain')], ['4K', 'HD', 'SD', '']);
});
test('learned picks: remembered per sport + tournament and team, applied above heuristics, expire after 14 days, merge per item', () => {
  const day = 86400_000, t0 = 1e12;
  const wta = { id: 'w', sport: 'tennis', comp: 'WTA', title: 'WTA Finals Indian Wells', start: t0 };
  const sky = { name: 'UK: Sky Sports Tennis', tvgId: 'skytennis.uk' }, tsn = { name: 'CA: TSN 2' };
  const m = rememberPick({}, wta, sky, t0);
  assert.equal(pickFor(m, { ...wta, title: 'WTA Finals Indian Wells 2027' }, t0 + day), 'skytennis.uk');   // the same tournament next year
  assert.equal(pickFor(m, { ...wta, title: 'WTA Hong Kong Open' }, t0 + day), '');
  const l = [{ channel: tsn, ev: 'live' }, { channel: sky, ev: 'tournament' }];
  const r = applyPick(l, m, wta, t0 + day);
  assert.ok(r.hit); assert.equal(r.list[0].channel.name, sky.name); assert.equal(r.list[0].picked, true);
  assert.equal(pickFor(m, wta, t0 + 15 * day), '');   // 14 days unused
  assert.equal(pickFor(touch(m, wta, t0 + 10 * day), wta, t0 + 20 * day), 'skytennis.uk');   // kept alive while it keeps matching
  assert.deepEqual(expire(m, t0 + 15 * day), {});
  const lk = fx('nba', tm('Atlanta Hawks', 'Hawks'), tm('Los Angeles Lakers', 'Lakers'));
  const m2 = rememberPick({}, lk, { name: 'Spectrum Lakers' }, t0);
  assert.ok(fixKeys(lk).some(k => pickFor(m2, { ...lk, away: tm('Los Angeles Lakers', 'Lakers'), home: tm('Boston Celtics', 'Celtics') }, t0)));   // a Lakers game again, other opponent
  // merge: newest wins per item, devices learn together
  const a = { x: { c: 'one', at: 5, used: 5 }, y: { c: 'old', at: 1, used: 1 } }, b = { y: { c: 'new', at: 9, used: 9 }, z: { c: 'two', at: 3, used: 3 }, bad: 1 };
  const mm = mergeFixmap(a, b);
  assert.deepEqual([mm.x.c, mm.y.c, mm.z.c, mm.bad], ['one', 'new', 'two', undefined]);
  assert.equal(channelKey({ name: 'UK: Sky Sports Tennis' }), 'uk sky sports tennis');
});

import { mergePrefs } from '../server/sync.js';
test('fixmap syncs through prefs: merged per item, other prefs untouched, junk dropped', () => {
  const a = { hideScores: { v: true, at: 1 }, fixmap: { v: { 'tennis|wta finals indian wells': { c: 'skytennis', at: 5, used: 5 } }, at: 5 } };
  const b = { fixmap: { v: { 'tennis|wta finals indian wells': { c: 'tsn', at: 9, used: 9 }, 'nba|team|lakers': { c: 'spectrum lakers', at: 6, used: 6 }, evil: { c: 7 } }, at: 9 }, nonsense: { v: 1, at: 1 } };
  const m = mergePrefs(a, b);
  assert.equal(m.hideScores.v, true);
  assert.equal(m.fixmap.v['tennis|wta finals indian wells'].c, 'tsn');
  assert.equal(m.fixmap.v['nba|team|lakers'].c, 'spectrum lakers');
  assert.equal(m.fixmap.v.evil, undefined);
  assert.equal(m.nonsense, undefined);
});
