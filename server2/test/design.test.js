// Parity with the Python design brain: 60 randomised briefs, with and without a reference, reel reactions and an adopted
// idea. Each case holds Python's plan_finals / plan_reel / choose_moves output (test/golden/gen_design.py).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultCatalogue } from '../src/catalogue.js';
import * as D from '../src/design.js';
import { VARIANTS } from '../src/config.js';
import { jsonable } from '../src/util.js';
import { planHashFor } from '../src/pipeline/finals.js';

const cases = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden/design.json'), 'utf8'));
const cat = defaultCatalogue();
const strip = (r) => r.map(({ reel_id, ...rest }) => rest);

function same(actual, expected, where) {
  if (typeof expected === 'number') {
    assert.ok(typeof actual === 'number' && Math.abs(actual - expected) < 2e-3, `${where}: ${actual} vs ${expected}`);
  } else if (Array.isArray(expected)) {
    assert.equal(actual.length, expected.length, `${where}: length`);
    expected.forEach((e, i) => same(actual[i], e, `${where}[${i}]`));
  } else if (expected && typeof expected === 'object') {
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${where}: keys`);
    for (const k of Object.keys(expected)) same(actual[k], expected[k], `${where}.${k}`);
  } else assert.equal(actual, expected, where);
}

test('plan_finals, plan_reel and choose_moves equal Python for 60 randomised briefs', () => {
  // The goldens use the same tie rule as the port (see gen_design.py): the original's np.argsort left the order of exactly
  // tied scores to the numpy build, so its picks could differ between CPUs. With one rule, the match is exact.
  cases.forEach((c, i) => {
    const ctx = D.designContext(c.brief, cat, c.session);
    const finals = D.planFinals(c.brief, cat, ctx);
    same(jsonable(finals), c.finals, `case ${i} finals`);
    const r1 = D.planReel(c.brief, cat, ctx, null, null, c.session._id);
    same(jsonable(strip(r1)), c.reel1, `case ${i} reel1`);
    const r2 = D.planReel(c.brief, cat, ctx, VARIANTS.map((v) => finals[v]), Object.values(finals).map((f) => f.move), c.session._id);
    same(jsonable(strip(r2)), c.reel2, `case ${i} reel2`);
    same(D.chooseMoves(c.brief, D.moveCtx(ctx), true, null, null, c.session._id), c.moves_strict, `case ${i} moves strict`);
    same(D.chooseMoves(c.brief, D.moveCtx(ctx), false, ['fins', 'bands'], null, c.session._id), c.moves_loose, `case ${i} moves loose`);
  });
  assert.equal(cases.length, 60);
});

test('every design move is used somewhere (the corpus is not trivially narrow)', () => {
  const used = new Set();
  for (const c of cases) for (const f of Object.values(c.finals)) used.add(f.move);
  for (const c of cases) for (const r of c.reel1) used.add(r.move);
  assert.ok(used.size >= 8, `only ${[...used]} used`);
});

test('reelItems honours an empty order list like Python (falls back to the keys)', () => {
  const sess = { reel: { items: { a: { x: 1 }, b: { x: 2 } }, order: [] } };
  assert.deepEqual(D.reelItems(sess).map((i) => i.x), [1, 2]);
  assert.deepEqual(D.reelItems({ reel: { items: { a: { x: 1 }, b: { x: 2 } }, order: ['b'] } }).map((i) => i.x), [2]);
  assert.deepEqual(D.reelItems({}), []);
});

test('cleanNote / clientLines / moveText', () => {
  assert.equal(D.cleanNote('  hello\n\t"world"  \u0000 x '), "hello 'world' x");
  assert.equal(D.cleanNote('y'.repeat(500)).length, 400);
  const lines = D.clientLines({ avoid: ['mirror', 'mirror', 'no pink'], notes: 'warm "wood"' });
  assert.deepEqual(lines, ['The client wants to avoid: too much mirror glass; no pink.', `The client's own request, follow it wherever it fits the rules below: "warm 'wood'"`]);
  const spec = cases[0].finals.modern;
  const t = D.moveText(spec, cat);
  assert.match(t, /^Design idea, /);
  assert.doesNotMatch(t, /\{(base|ground|accent)\}/);
});

test('permutations match itertools.permutations order', () => {
  assert.deepEqual([...D.permutations(['a', 'b', 'c'], 2)].map((p) => p.join('')), ['ab', 'ac', 'ba', 'bc', 'ca', 'cb']);
  assert.deepEqual([...D.permutations(['a', 'b'], 0)], [[]]);
  assert.deepEqual([...D.permutations(['a'], 2)], []);
});

// ---------------------------------------------------------------- the switch from the Python server
const readJson = (n) => JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'golden', n), 'utf8'));

test('plan hashes equal the Python server\'s (deterministic tie rule on both sides): float joint widths hash as Python floats', () => {
  for (const c of readJson('hashes_deterministic.json')) {
    const f = D.planFinals(c.brief, cat, D.designContext(c.brief, cat, c.session));
    for (const v of VARIANTS) assert.equal(planHashFor(f[v], c.brief, c.session), c.hashes[v], `${v}: ${JSON.stringify(c.brief.specs)}`);
  }
});

test('existing sessions keep their designs across the switch: Python picks that tie with the best stay put', () => {
  // hashes_original.json: what the ORIGINAL server (numpy tie order) planned and hashed for 60 sessions. Planned again here
  // from a session that already holds those designs, every variant must hash the same (no re-render, no swapped product).
  let same = 0, total = 0;
  for (const c of readJson('hashes_original.json')) {
    const sess = { ...c.session, finals: Object.fromEntries(VARIANTS.map((v) => [v, { spec: c.finals[v], plan_hash: c.hashes[v], status: 'ready' }])) };
    const f = D.planFinals(c.brief, cat, D.designContext(c.brief, cat, sess));
    for (const v of VARIANTS) { total++; if (planHashFor(f[v], c.brief, sess) === c.hashes[v]) same++; }
  }
  assert.equal(same, total, `${same}/${total} designs kept`);
  // and a new session (nothing stored) is deterministic: planning twice gives the same designs
  const c = readJson('hashes_original.json')[4];
  const a = D.planFinals(c.brief, cat, D.designContext(c.brief, cat, { _id: 'x' })), b = D.planFinals(c.brief, cat, D.designContext(c.brief, cat, { _id: 'x' }));
  assert.deepEqual(jsonable(a), jsonable(b));
});

test('a stored design is only kept on an exact tie: when the brief changes the best, the best wins', () => {
  const c = readJson('hashes_original.json')[4];
  const sess = { ...c.session, finals: { modern: { spec: { ...c.finals.modern, slots: { base: 'GRC-IVORY', ground: 'GRC-IVORY', accent: null } } } } };
  const f = D.planFinals(c.brief, cat, D.designContext(c.brief, cat, sess));
  assert.notEqual(f.modern.slots.base, 'GRC-IVORY', 'a clearly worse stored design is not preserved');
});
