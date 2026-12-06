// Phase 4: what the customer asked for (requirements.js), for every golden brief shape and the edge cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { defaultCatalogue } from '../src/catalogue.js';
import { designContext, planFinals, planReel } from '../src/design.js';
import { planContext, requirementsFrom } from '../src/requirements.js';

const cat = defaultCatalogue();
const golden = JSON.parse(fs.readFileSync(new URL('./golden/design.json', import.meta.url), 'utf8'));
const OFFICE = { purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1 } }; // the windows question not answered
const req = (extra = {}, summary = { floors: 4 }) => requirementsFrom({ ...OFFICE, ...extra }, summary, cat);
const WALL_SYSTEMS = new Set(cat.systems.map((s) => s.key).filter((k) => k !== 'glass'));

test('every golden brief gives sound requirements', () => {
  for (const [i, c] of golden.entries()) {
    const r = requirementsFrom(c.brief, null, cat, designContext(c.brief, cat, c.session));
    assert.ok(r.wallSystems.length && r.wallSystems.every((k) => WALL_SYSTEMS.has(k)), `case ${i}: ${r.wallSystems}`);
    assert.ok(['replace', 'usual', 'none'].includes(r.glazing), `case ${i}`);
    assert.equal(r.allowedSystems.includes('glass'), r.glazing !== 'none', `case ${i}: glass unless the windows were kept`);
    assert.ok(r.slots.every((s) => ['base', 'ground', 'accent'].includes(s)), `case ${i}`);
    assert.ok(r.keep.at(-1).startsWith('the neighbouring buildings'), `case ${i}`);
    assert.ok([0, 1, 2, 3].includes(r.tier));
  }
});

test('nothing picked: the niche\'s likely cladding, and the building type\'s usual glazing', () => {
  const r = req();
  assert.deepEqual(r.wallSystems, ['acp', 'aluminium', 'hpl', 'metal', 'stone'], 'office systems with weight 0.5 or more');
  assert.deepEqual(r.allowedSystems, [...r.wallSystems, 'glass']);
  assert.equal(r.glazing, 'usual');
  assert.deepEqual(r.slots, ['base', 'ground', 'accent']);
  assert.ok(r.keep.includes('the position and size of every window and door opening'));
  assert.equal(req({ existing_windows: null }).glazing, 'usual', 'the page sends null until the question is answered');
});

test('picked cladding systems are the only ones; the pick says nothing about glass', () => {
  const r = req({ systems: [{ key: 'acp' }] });
  assert.deepEqual(r.allowedSystems, ['acp', 'glass']);
  assert.equal(r.glazing, 'usual');
  for (const extra of [{ existing_windows: 'replace' }, { glass: { share: 'balanced' } }, { looks: ['Glass & light'] }]) {
    const g = req({ systems: [{ key: 'acp' }], ...extra });
    assert.deepEqual(g.allowedSystems, ['acp', 'glass'], JSON.stringify(extra));
    assert.equal(g.glazing, 'replace');
  }
});

test('"keep them as they are" is the one answer that blocks new glass', () => {
  for (const extra of [{}, { systems: [{ key: 'acp' }] }, { systems: [{ key: 'acp' }, { key: 'glass' }] }, { glass: { share: 'max' } }, { looks: ['Glass & light'] }]) {
    const r = req({ ...extra, existing_windows: 'keep' });
    assert.equal(r.glazing, 'none', JSON.stringify(extra));
    assert.ok(!r.allowedSystems.includes('glass'), JSON.stringify(extra));
    assert.ok(r.keep.includes('every window and door as it is'));
  }
  assert.equal(req({ existing_windows: 'frame' }).glazing, 'usual', 'new frames are not "keep them as they are"');
});

test('glass as the only pick: it stays allowed even with the windows kept (there is nothing else to change)', () => {
  const r = req({ systems: [{ key: 'glass', sub: 'curtain' }], existing_windows: 'keep' });
  assert.deepEqual([r.glazing, r.allowedSystems, r.slots], ['replace', ['glass'], []]);
});

test('planned designs and first ideas: shops and offices get glazing, industrial gets none, "keep" gets none', () => {
  const patterns = (brief) => {
    const ctx = planContext(brief, cat, { _id: 'glazing' }, true);
    return [...Object.values(planFinals(brief, cat, ctx)), ...planReel(brief, cat, ctx, null, null, 'glazing:1').map((i) => i.spec)].map((s) => s.glass.pattern);
  };
  // what the page sends before the first ideas: purpose and budget, and nothing about glass
  const shop = { purpose: { type: 'retail', subtype: 'Showroom' }, budget: { tier: 1 }, systems: [], glass: null, existing_windows: null };
  for (const brief of [shop, OFFICE, { ...OFFICE, systems: [{ key: 'acp' }] }]) {
    assert.ok(patterns(brief).every((p) => p !== 'none'), `${brief.purpose.subtype}: ${patterns(brief)}`);
  }
  const works = { purpose: { type: 'industrial', subtype: 'Warehouse' }, budget: { tier: 1 } };
  assert.ok(patterns(works).every((p) => p === 'none'), `warehouse: ${patterns(works)}`);
  for (const brief of [shop, OFFICE]) assert.ok(patterns({ ...brief, existing_windows: 'keep' }).every((p) => p === 'none'), brief.purpose.subtype);
  // a wall system and glass both picked, the windows kept: what makes "untouched in every design" true on the page
  const kept = { ...OFFICE, systems: [{ key: 'acp' }, { key: 'glass' }], existing_windows: 'keep' };
  assert.ok(patterns(kept).every((p) => p === 'none'), `walls and glass, windows kept: ${patterns(kept)}`);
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
