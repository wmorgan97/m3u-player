import { test } from 'node:test';
import assert from 'node:assert/strict';
import { regionOk, channelRegion, regionRank, titleForeign, normRegion } from '../js/sportsregion.js';

const ch = (name, group = '') => ({ name, group });
// Real names from the dump of 8 Nov 2026.
const HR = ch('HR: SPORT KLUB 5', 'HR| SPORT'), PL = ch('PL| Canal+ Sport 2'), CZ = ch('CZ| Prima Sport 4'), SKY = ch('UK: Sky Sports Tennis', 'UK| Sports'), TVA = ch('CA: TVA Sports 2'),
  ESPN = ch('US: ESPN 2', 'US| Sports'), TSN = ch('CA: TSN 1'), STAN = ch('AU (STAN 25) | Indian Wells'), TNT = ch('TNT Sports 1 HD'), UNK = ch('Tennis Channel');

test('foreign-language channels are excluded unless All, whatever the country setting', () => {
  for (const pref of ['auto', 'uk', 'us', 'ukus', 'english']) for (const c of [HR, PL, CZ, TVA]) assert.equal(regionOk(c, pref), false, `${pref} ${c.name}`);
  for (const c of [HR, PL, CZ, TVA]) assert.equal(regionOk(c, 'all'), true);
});
test('country settings', () => {
  assert.deepEqual([SKY, TNT, ESPN, TSN, STAN].map(c => regionOk(c, 'uk')), [true, true, false, false, false]);
  assert.deepEqual([SKY, ESPN, TSN, STAN].map(c => regionOk(c, 'us')), [false, true, true, false]);
  assert.deepEqual([SKY, ESPN, TSN, STAN].map(c => regionOk(c, 'ukus')), [true, true, true, false]);
  assert.deepEqual([SKY, ESPN, STAN].map(c => regionOk(c, 'auto')), [true, true, true]);
  assert.equal(regionOk(STAN, 'english'), true);
  assert.equal(normRegion('nonsense'), 'auto');
});
test('ranking: the device country first, foreign last', () => {
  const l = [HR, ESPN, SKY, STAN].sort((a, b) => regionRank(a, 'ukus') - regionRank(b, 'ukus'));
  assert.deepEqual(l.map(c => c.name), [SKY.name, ESPN.name, STAN.name, HR.name]);
  assert.equal(channelRegion(PL).foreign, true);
});
test('programme titles in another language', () => {
  assert.ok(titleForeign('Tenis: Turniej WTA Finals'));
  assert.ok(titleForeign('Košarka - Euroleague: Hapoel Tel Aviv - Barcelona'));
  assert.ok(titleForeign('Tenis ATP: Paris Open na żywo'));
  assert.ok(!titleForeign('Live WTA Finals: Day 1 Singles'));
  assert.ok(!titleForeign('Live Tennis: WTA Finals 2026'));
});
