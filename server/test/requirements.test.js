// Phase 4: what the customer asked for (requirements.js), for every golden brief shape and the edge cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { defaultCatalogue } from '../src/catalogue.js';
import { designContext } from '../src/design.js';
import { planContext, requirementsFrom } from '../src/requirements.js';

const cat = defaultCatalogue();
const golden = JSON.parse(fs.readFileSync(new URL('./golden/design.json', import.meta.url), 'utf8'));
const OFFICE = { purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1 }, existing_windows: 'keep' };
const req = (extra = {}, summary = { floors: 4 }) => requirementsFrom({ ...OFFICE, ...extra }, summary, cat);
const WALL_SYSTEMS = new Set(cat.systems.map((s) => s.key).filter((k) => k !== 'glass'));

test('every golden brief gives sound requirements', () => {
  for (const [i, c] of golden.entries()) {
    const r = requirementsFrom(c.brief, null, cat, designContext(c.brief, cat, c.session));
    assert.ok(r.wallSystems.length && r.wallSystems.every((k) => WALL_SYSTEMS.has(k)), `case ${i}: ${r.wallSystems}`);
    assert.ok(['replace', 'keep', 'none'].includes(r.glazing), `case ${i}`);
    assert.equal(r.allowedSystems.includes('glass'), r.glazing === 'replace', `case ${i}: glass only when it was asked for`);
    assert.ok(r.slots.every((s) => ['base', 'ground', 'accent'].includes(s)), `case ${i}`);
    assert.ok(r.keep.at(-1).startsWith('the neighbouring buildings'), `case ${i}`);
    assert.ok([0, 1, 2, 3].includes(r.tier));
  }
});

test('no systems picked: the niche\'s likely ones; no glass and every window kept', () => {
  const r = req();
  assert.deepEqual(r.wallSystems, ['acp', 'aluminium', 'hpl', 'metal', 'stone'], 'office systems with weight 0.5 or more');
  assert.deepEqual(r.allowedSystems, r.wallSystems);
  assert.equal(r.glazing, 'keep');
  assert.deepEqual(r.slots, ['base', 'ground', 'accent']);
  assert.ok(r.keep.includes('every window and door as it is'));
});

test('picked systems are the only ones; glass counts only when it was asked for', () => {
  const r = req({ systems: [{ key: 'acp' }] });
  assert.deepEqual(r.allowedSystems, ['acp']);
  assert.equal(r.glazing, 'none');
  for (const extra of [{ existing_windows: 'replace' }, { glass: { share: 'balanced' } }, { looks: ['Glass & light'] }]) {
    const g = req({ systems: [{ key: 'acp' }], ...extra });
    assert.deepEqual(g.allowedSystems, ['acp', 'glass'], JSON.stringify(extra));
    assert.equal(g.glazing, 'replace');
  }
});

test('only glass picked: the walls stay as they are', () => {
  const r = req({ systems: [{ key: 'glass', sub: 'curtain' }] });
  assert.deepEqual(r.slots, []);
  assert.equal(r.keepWalls, true);
  assert.deepEqual(r.allowedSystems, ['glass']);
  assert.ok(r.wallSystems.length, 'the solver still has products to build a spec from');
  assert.ok(r.keep.includes('the existing walls and their finish'));
});

test('accent only: the accent slot, and the existing wall finish is kept', () => {
  const r = req({ makeover: 'accent', scope: { mode: 'floors', floors: [1, 2] } });
  assert.deepEqual(r.slots, ['accent']);
  assert.ok(r.keep.includes('the existing wall finish and colour'));
});

test('upper floors only: no ground slot, and the other floors are named', () => {
  const r = req({ scope: { mode: 'floors', floors: [1, 2, 3] } });
  assert.deepEqual(r.slots, ['base', 'accent']);
  assert.equal(r.keep[0], 'the ground floor');
  assert.equal(req({ scope: { mode: 'floors', floors: [0, 1] } }).keep[0], 'the 2nd to 3rd floors');
});

test('zones map to their slots', () => {
  assert.deepEqual(req({ scope: { mode: 'zones', zones: ['entrance', 'parapet'] } }).slots, ['accent']);
  assert.deepEqual(req({ scope: { mode: 'zones', zones: ['ground', 'balcony'] } }).slots, ['ground', 'accent']);
  assert.match(req({ scope: { mode: 'zones', zones: ['entrance'] } }).keep[0], /except the entrance surround/);
});

test('new window frames keep the openings; the reel reactions are the liked and disliked products', () => {
  assert.ok(req({ existing_windows: 'frame' }).keep.includes('the position and size of every window and door opening'));
  const item = (id, reaction, slots) => [id, { reel_id: id, reaction, spec: { slots } }];
  const session = { reel: { order: ['a', 'b'], items: Object.fromEntries([item('a', 'like', { base: 'TIPL-SB826' }), item('b', 'not', { base: 'TIPL-SB2006' })]) } };
  const brief = { ...OFFICE, notes: 'warm\nlights', avoid: ['mirror'] };
  const r = requirementsFrom(brief, null, cat, designContext(brief, cat, session));
  assert.deepEqual([r.liked, r.disliked, r.avoid], [['TIPL-SB826'], ['TIPL-SB2006'], ['mirror']]);
  assert.equal(r.notes, 'warm lights');
});

test('the context carries requirements only when asked (STRICT_SYSTEMS)', () => {
  assert.equal(planContext(OFFICE, cat).req, undefined);
  assert.ok(planContext(OFFICE, cat, { photo: { summary: { floors: 5 } } }, true).req.allowedSystems.length);
});
