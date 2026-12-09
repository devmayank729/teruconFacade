// Phase 4: 50 varied briefs, planned with STRICT_SYSTEMS (the requirements in the context): every product that is applied is in
// the catalogue, from an allowed system and within the price tier; ideas, designs and every candidate the art director may
// choose from.
import test from 'node:test';
import assert from 'node:assert/strict';
import { catalogueProducts, defaultCatalogue } from '../src/catalogue.js';
import { VARIANTS } from '../src/config.js';
import { NICHES, candidatePool, keepsRules, planFinals, planReel, reelPool } from '../src/design.js';
import { planContext, scopedSpec } from '../src/requirements.js';
import { compileFinalPrompt, compileReelPhotoPrompt } from '../src/prompts.js';

const cat = defaultCatalogue();
const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
const WALL_SLOTS = ['base', 'ground', 'accent'];

const PURPOSES = [['retail', 'Showroom'], ['commercial', 'Office'], ['hotel', 'Resort'], ['institutional', 'School'], ['industrial', 'Warehouse'], ['residential', 'Villa']];
const SYSTEMS = [null, ['acp'], ['stone'], ['wood', 'aluminium'], ['glass'], ['acp', 'glass'], ['terracotta'], ['metal'], ['hpl', 'grc'], ['pustone']];
const SCOPES = [{ mode: 'all' }, { mode: 'floors', floors: [1, 2] }, { mode: 'floors', floors: [0, 1] }, { mode: 'zones', zones: ['entrance'] }, { mode: 'mask' }];
const MAKEOVERS = ['replace', 'overclad', 'accent', null];
const WINDOWS = [null, 'keep', 'frame', 'replace']; // null: the question was not answered
const pick = (list, i, step) => list[(i * step) % list.length];

/** 50 briefs whose purpose, systems, budget, scope, makeover and windows cycle at different rates. */
export function auditBriefs() {
  return Array.from({ length: 50 }, (_, i) => {
    const [type, subtype] = PURPOSES[i % PURPOSES.length];
    const systems = pick(SYSTEMS, i, 3);
    return {
      schema: 'brief.v1', door: 'D2', purpose: { type, subtype }, budget: { tier: (i * 7) % 4, magnitude: 40, unsure: false },
      ...(systems ? { systems: systems.map((key) => ({ key })) } : {}),
      scope: pick(SCOPES, i, 2), makeover: pick(MAKEOVERS, i, 1), existing_windows: pick(WINDOWS, i, 1), floors: { value: 4 },
      ...(i % 4 === 0 ? { avoid: ['mirror', 'busy'] } : {}), ...(i % 5 === 0 ? { looks: ['Panels'] } : {}), notes: '',
    };
  });
}

/** What is wrong with a planned spec under these requirements (an empty list when nothing is). */
function audit(spec, req, where) {
  const bad = [];
  const inTier = (p) => (p.tier ?? 1) <= req.tier + 1;
  if (!req.keepWalls) {
    for (const slot of WALL_SLOTS) {
      const id = spec.slots[slot];
      if (!id) continue;
      const p = byid.get(id);
      if (!p) { bad.push(`${where} ${slot}: ${id} is not in the catalogue`); continue; }
      if (!req.wallSystems.includes(p.system)) bad.push(`${where} ${slot}: ${id} is ${p.system}, allowed ${req.wallSystems}`);
      // above the tier only when the allowed systems have nothing within it (the customer's system wins)
      if (!inTier(p) && catalogueProducts(cat).some((q) => req.wallSystems.includes(q.system) && inTier(q))) bad.push(`${where} ${slot}: ${id} is tier ${p.tier}, budget ${req.tier}`);
    }
  } else if (!spec.keep_walls) bad.push(`${where}: only glass was picked, but the walls would be reclad`);
  if (spec.glass.pattern !== 'none' && req.glazing === 'none') bad.push(`${where}: new glazing (${spec.glass.pattern}) although the windows were kept`);
  if (spec.glass.pattern !== 'none' && req.glazing === 'usual' && req.niche === 'industrial') bad.push(`${where}: an industrial building got glazing (${spec.glass.pattern}) nobody asked for`);
  if (!byid.has(spec.glass.product)) bad.push(`${where}: glass ${spec.glass.product} is not in the catalogue`);
  return bad;
}

test('the 50 briefs cover every niche, every system choice and every scope', () => {
  const briefs = auditBriefs();
  const niches = new Set(briefs.map((b) => planContext(b, cat, null, true).req.niche));
  assert.equal(niches.size, Object.keys(NICHES).length, [...niches].join(','));
  assert.equal(new Set(briefs.map((b) => JSON.stringify(b.systems ?? null))).size, SYSTEMS.length);
  assert.equal(new Set(briefs.map((b) => JSON.stringify(b.scope))).size, SCOPES.length);
  assert.equal(new Set(briefs.map((b) => b.budget.tier)).size, 4);
});

test('spec audit: designs, two rounds of ideas and every candidate pass for all 50 briefs', () => {
  const bad = [];
  let candidates = 0;
  auditBriefs().forEach((brief, i) => {
    const ctx = planContext(brief, cat, { _id: `audit-${i}` }, true);
    const finals = planFinals(brief, cat, ctx);
    for (const v of VARIANTS) bad.push(...audit(finals[v], ctx.req, `brief ${i} final ${v}`));
    const first = planReel(brief, cat, ctx, null, null, `audit-${i}:1`);
    const more = planReel(brief, cat, ctx, [...first.map((x) => x.spec), ...Object.values(finals)], first.map((x) => x.move), `audit-${i}:2`);
    assert.equal(first.length, 4, `brief ${i}: four ideas`);
    assert.equal(more.length, 4);
    for (const item of [...first, ...more]) bad.push(...audit(item.spec, ctx.req, `brief ${i} idea ${item.style}`));
    for (const [name, pool] of [['design', candidatePool(brief, cat, ctx)], ['idea', reelPool(brief, cat, ctx, null, null, `audit-${i}:1`)]]) {
      for (const v of Object.keys(pool)) {
        assert.ok(pool[v].length >= 1 && pool[v].length <= 6, `brief ${i} ${name} ${v}: ${pool[v].length}`);
        pool[v].forEach((spec, k) => {
          candidates++;
          bad.push(...audit(spec, ctx.req, `brief ${i} ${name} candidate ${v}#${k}`));
          if (k > 0 && !keepsRules(spec, cat)) bad.push(`brief ${i} ${name} ${v}#${k}: more than one bold pattern or four materials`);
        });
      }
    }
  });
  assert.deepEqual(bad.slice(0, 12), [], `${bad.length} problem(s)`);
  assert.ok(candidates > 1000, `the pools are not trivially small (${candidates})`);
});

test('without picks the first candidate of each design pool is what is planned (unless a rule removes it)', () => {
  for (const [i, brief] of auditBriefs().slice(0, 12).entries()) {
    const ctx = planContext(brief, cat, { _id: `audit-${i}` }, true);
    const finals = planFinals(brief, cat, ctx);
    const pool = candidatePool(brief, cat, ctx);
    for (const v of VARIANTS) if (keepsRules(finals[v], cat)) assert.deepEqual(pool[v][0].slots, finals[v].slots, `brief ${i} ${v}`);
    const picks = planFinals(brief, cat, { ...ctx, picks: { modern: 1 }, art: { modern: { title: 'Calm frame', why: 'Suits a tall front.' } } });
    assert.deepEqual(picks.modern.slots, (pool.modern[1] || pool.modern[0]).slots);
    assert.equal(picks.modern.title, 'Calm frame');
    assert.equal(picks.contemporary.title, undefined);
  }
});

test('only glass picked: no prompt asks for the walls to be reclad', () => {
  const brief = { purpose: { type: 'commercial', subtype: 'Office' }, budget: { tier: 1 }, systems: [{ key: 'glass', sub: 'curtain' }], existing_windows: 'replace' };
  const ctx = planContext(brief, cat, { _id: 'glass-only' }, true);
  const finals = planFinals(brief, cat, ctx);
  for (const spec of [...Object.values(finals), ...planReel(brief, cat, ctx, null, null, 'glass-only:1').map((x) => x.spec)]) {
    assert.equal(spec.keep_walls, true);
    for (const text of [compileFinalPrompt(spec, cat, { mode: 'all' }), compileReelPhotoPrompt(spec, cat, brief)]) {
      assert.ok(!/_cladding|Design idea|Replace the existing wall finish/.test(text), text);
      assert.ok(text.includes('"id": "glazing"'), 'the glazing is still asked for');
    }
    assert.ok(compileFinalPrompt(spec, cat, { mode: 'all' }).includes('Keep the existing wall finish and colour as they are'));
  }
});

test('scoped prompts name only the parts in scope, the glazing only when asked, and what must stay', () => {
  const rowIds = (text) => [...text.matchAll(/"id": "(base|ground|accent)_cladding"|"id": "(glazing)"/g)].map((m) => m[1] || m[2]);
  let narrowed = 0;
  auditBriefs().forEach((brief, i) => {
    const ctx = planContext(brief, cat, { _id: `audit-${i}` }, true);
    const specs = [...Object.values(planFinals(brief, cat, ctx)), ...planReel(brief, cat, ctx, null, null, `audit-${i}:1`).map((x) => x.spec)];
    for (const spec of specs) {
      const shown = scopedSpec(spec, ctx.req);
      for (const version of ['v2', 'v3']) {
        for (const text of [compileFinalPrompt(shown, cat, { mode: 'all' }, 0, null, null, brief, { version }), compileReelPhotoPrompt(shown, cat, brief, { version })]) {
          for (const id of rowIds(text)) assert.ok(id === 'glazing' ? ctx.req.glazing !== 'none' : ctx.req.slots.includes(id), `brief ${i}: ${id} is out of scope`);
          assert.match(text, /\nKeep exactly as in (image 1|ref_image_0): .*neighbouring buildings/, `brief ${i}`);
        }
      }
      if (ctx.req.slots.length < 3) narrowed++;
      assert.deepEqual(spec.slots, shown.slots, 'the spec keeps its products');
    }
  });
  assert.ok(narrowed > 40, `the audit includes narrowed scopes (${narrowed})`);
});
