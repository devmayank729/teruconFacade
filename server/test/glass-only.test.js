// Phase 4: only glass was picked (STRICT_SYSTEMS, spec.keep_walls). The walls stay as they are in the render, so the estimate,
// the layout draft, the product list and the product samples count and draw only the glass (and window frames when asked for).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { catalogueProducts, defaultCatalogue } from '../src/catalogue.js';
import { VARIANTS } from '../src/config.js';
import { planFinals } from '../src/design.js';
import { planContext } from '../src/requirements.js';
import { renderOnPhoto } from '../src/pipeline/render.js';
import { initCv } from '../src/vision/cv.js';
import { compose, editRegion } from '../src/vision/compose.js';
import { loadRgb, toJpeg } from '../src/vision/image.js';
import { WORK_SIDE, buildZones, readPhoto } from '../src/vision/perception.js';
import { tasks } from '../src/vision/tasks.js';
import { collectSwatches } from '../src/pipeline/common.js';

await initCv();

const cat = defaultCatalogue();
const img = await loadRgb(fs.readFileSync(new URL('./fixtures/facade4_14m.jpg', import.meta.url)), WORK_SIDE);
const { arrays: A, summary } = readPhoto(img, {});
const zones = buildZones(A.labels, A.building, A.u, A.v, summary.bands, img.h, img.w);

const OFFICE = { purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1 }, scope: { mode: 'all' } };
const GLASS_ONLY = { ...OFFICE, systems: [{ key: 'glass', sub: 'curtain' }] };
const plan = (brief) => planFinals(brief, cat, planContext(brief, cat, { _id: 'glass-only' }, true));
const draw = (brief, spec) => {
  const region = editRegion(brief, A.labels, A.building, zones, A.v, summary.bands, null, 0.01, img.h, img.w);
  return { region, comp: compose(img, A, zones, region, spec, cat, summary) };
};
const changedWhere = (draft, test_) => {
  let n = 0;
  for (let i = 0; i < img.w * img.h; i++) if (test_(i) && (draft[3 * i] !== img.data[3 * i] || draft[3 * i + 1] !== img.data[3 * i + 1] || draft[3 * i + 2] !== img.data[3 * i + 2])) n++;
  return n;
};

test('the draft paints only the glazing; every other pixel is the photo, and its mask says so', () => {
  for (const spec of Object.values(plan(GLASS_ONLY))) {
    assert.equal(spec.keep_walls, true);
    const { region, comp } = draw(GLASS_ONLY, spec);
    assert.deepEqual(comp.elements.map((e) => e.id), ['glazing'], spec.variant);
    assert.equal(changedWhere(comp.draft, (i) => !comp.glass[i]), 0, `${spec.variant}: nothing outside the glazing changes`);
    assert.ok(comp.alpha.every((a, i) => a === comp.glass[i]), `${spec.variant}: the mask is the glazing`);
    assert.ok(region.edit.some((e, i) => e && !comp.glass[i]), 'the fixture has wall that stays');
    // the same spec with its walls reclad would paint far more (so the test above can see a leak)
    const reclad = draw(GLASS_ONLY, { ...spec, keep_walls: false }).comp;
    assert.ok(changedWhere(reclad.draft, (i) => !reclad.glass[i]) > 1000);
  }
});

test('new window frames are rendered, so they are drawn; replaced windows are glass', () => {
  const framed = draw({ ...GLASS_ONLY, existing_windows: 'frame' }, plan({ ...GLASS_ONLY, existing_windows: 'frame' }).modern);
  assert.deepEqual(framed.comp.elements.map((e) => e.id), ['glazing', 'window_frames']);
  assert.ok(framed.comp.alpha.every((a, i) => a === (framed.comp.glass[i] || framed.region.frames[i] ? 1 : 0)));
  const replaced = { ...GLASS_ONLY, existing_windows: 'replace' };
  const r = draw(replaced, plan(replaced).modern);
  assert.deepEqual(r.comp.elements.map((e) => e.id), ['glazing']);
});

test('the estimate counts the glass only, over the glazed area only', async () => {
  const work = await toJpeg(img.data, img.w, img.h, 93);
  const read = await tasks.readPhoto({ workJpeg: work, facts: {} });
  const inputs = { workJpeg: work, npz: Buffer.from(read.npz), summary: read.summary, brief: GLASS_ONLY, cat };
  const specs = plan(GLASS_ONLY);
  const glass = await tasks.estimate({ ...inputs, specs });
  const reclad = await tasks.estimate({ ...inputs, specs: Object.fromEntries(VARIANTS.map((v) => [v, { ...specs[v], keep_walls: false }])) });
  const labels = (e) => e.lines.map((l) => l.label).filter((l) => l !== 'GST 18%');
  assert.deepEqual(labels(glass), ['Glass'], 'one line, for the glass');
  assert.ok(labels(reclad).length > 1, 'walls reclad would add cladding lines');
  assert.ok(glass.area_m2 > 0 && glass.area_m2 < 0.8 * reclad.area_m2, `${glass.area_m2} m2 glazed against ${reclad.area_m2} m2 of front`);
  assert.ok(glass.high_inr > 0);
});

test('the design lists no wall product', () => {
  const walls = new Set(catalogueProducts(cat).filter((p) => p.system !== 'glass').map((p) => p.id));
  for (const spec of Object.values(plan(GLASS_ONLY))) {
    assert.deepEqual(spec.products.map((p) => p.zone), ['glass'], spec.variant);
    assert.ok(spec.products.every((p) => !walls.has(p.code)));
  }
  assert.ok(Object.values(plan(OFFICE)).every((s) => s.products.some((p) => walls.has(p.code))), 'other briefs still list their walls');
});

test('no sample of a wall product is sent with a glass-only render', async () => {
  const withSamples = structuredClone(cat);
  for (const s of withSamples.systems) for (const p of s.products) p.img_key = `swatch/${p.id}`;
  const sent = []; // the product ids whose sample came with each render (after the photo)
  const walls = new Set(catalogueProducts(cat).filter((p) => p.system !== 'glass').map((p) => p.id));
  const rt = {
    catalogue: async () => withSamples,
    media: { get: async (key) => Buffer.from(String(key)) },
    swatch: async (id) => Buffer.from(`swatch ${id}`), // the cached reference of a product (Phase 3)
    vision: {
      run: async (task) => (task === 'prepareRender'
        ? { canvasJpeg: Buffer.from('canvas'), W: 100, H: 100, w: 100, h: 100, scope: { mode: 'all' }, share: 1 }
        : { ncc: 1, got: '100x100', W: 100, H: 100, full: Buffer.from('f'), display: Buffer.from('d'), alphaPng: Buffer.from('a') }),
    },
    bfl: { enabled: true, generate: async (path, prompt, refs) => { sent.push(refs.slice(1).map((r) => String(r).replace('swatch ', ''))); return Buffer.from('render'); } },
    gemini: { enabled: false },
    viaBroker: async (q, fn) => fn({}),
  };
  const o = { sess: { _id: 'glass-only', photo: { photo_id: 'ph' } }, inputs: {}, brief: GLASS_ONLY, path: '/v1/x', resolution: '2k', strictChecks: false, scoped: false };
  await renderOnPhoto(rt, { ...o, spec: plan(GLASS_ONLY).modern });
  await renderOnPhoto(rt, { ...o, spec: plan(OFFICE).modern, brief: OFFICE });
  assert.ok(sent[0].length >= 1 && sent[0].every((id) => !walls.has(id)), 'only the glass sample (Phase 3 sends it), never a wall product');
  assert.ok(sent[1].some((id) => walls.has(id)), 'another brief does send its wall samples');
});

test('SCOPED_PROMPTS: a sample only for the wall slots and the glazing the brief puts in scope', async () => {
  const withSamples = structuredClone(cat);
  for (const sys of withSamples.systems) for (const p of sys.products) p.img_key = `swatch/${p.id}`;
  const rt = { swatch: async (id) => Buffer.from(`swatch ${id}`) };
  const spec = plan(OFFICE).modern;
  const all = Object.keys((await collectSwatches(rt, spec, withSamples)).images);
  assert.ok(all.includes(spec.slots.base), 'without scoping the main wall sample is sent');
  const scoped = { ...spec, scoped: { slots: ['accent'], glazing: 'none', keep: [] } };
  const kept = Object.keys((await collectSwatches(rt, scoped, withSamples)).images);
  assert.deepEqual(kept, spec.slots.accent && spec.slots.accent !== spec.slots.base ? [spec.slots.accent] : [], 'only the accent in scope, and no glass sample for glazing that stays');
});
