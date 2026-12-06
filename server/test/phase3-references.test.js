import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startFakeProviders } from './helpers/fake-providers.js';
import { promptCases, promptSpecs } from './helpers/prompt-cases.js';
import { collectSwatches } from '../src/pipeline/common.js';
import { allowedChanges, compileFinalPrompt, compileReelPhotoPrompt, compileReelPrompt, reelRows } from '../src/prompts.js';
import { renderReelFromPhoto } from '../src/pipeline/reel.js';
import { renderOnPhoto } from '../src/pipeline/render.js';
import { BFL } from '../src/providers/bfl.js';
import { setLogSink } from '../src/log.js';

const photo = fs.readFileSync(new URL('./fixtures/facade4_14m.jpg', import.meta.url));
const sample = fs.readFileSync(new URL('./fixtures/swatch_grey.jpg', import.meta.url));
const V2 = JSON.parse(fs.readFileSync(new URL('./fixtures/prompts-v2.json', import.meta.url)));

test('prompt guard strips catalogue IDs from legacy data, preserves visitor text, and logs once per render', () => {
  const { cat, finals } = promptSpecs();
  const products = cat.systems.flatMap((s) => s.products);
  const product = products.find((p) => p.id === finals.modern.slots.base);
  const other = products.find((p) => p.id !== product.id);
  product.name = `Finish ${product.id} and ${other.id.toLowerCase()}`;
  const brief = { notes: `Visitor requested ${product.id}` };
  const logs = [], promptGuard = {};
  setLogSink((line) => logs.push(line));
  try {
    const final = compileFinalPrompt(finals.modern, cat, { mode: 'all' }, 0, null, [], brief, { promptGuard });
    const reel = compileReelPhotoPrompt(finals.modern, cat, brief, { promptGuard });
    const textReel = compileReelPrompt(finals.modern, cat, { noun: 'building' }, 3, brief, { promptGuard });
    const check = allowedChanges(finals.modern, cat, {}, null, { promptGuard });
    for (const prompt of [final, reel, textReel]) {
      assert.ok(prompt.includes(`Visitor requested ${product.id}`));
      assert.equal(prompt.split(product.id).length - 1, 1);
      assert.ok(!prompt.toLowerCase().includes(other.id.toLowerCase()));
    }
    assert.ok(!check.toLowerCase().includes(product.id.toLowerCase()));
    assert.ok(!check.toLowerCase().includes(other.id.toLowerCase()));
    assert.equal(logs.filter((s) => s.includes('prompt_id_stripped')).length, 1);
  } finally { setLogSink((line) => process.stderr.write(line + '\n')); }
});

test('floor scope omits ground references before applying the limit', async () => {
  const previous = process.env.MAX_SWATCH_REFS;
  process.env.MAX_SWATCH_REFS = '2';
  try {
    const { cat, finals } = promptSpecs();
    const products = cat.systems[0].products.slice(0, 3);
    for (const p of products) p.img_key = p.id;
    const spec = structuredClone(finals.modern);
    Object.assign(spec.slots, { base: products[0].id, ground: products[1].id, accent: products[2].id });
    spec.glass.pattern = 'none';
    const reads = [];
    const picked = await collectSwatches({ swatch: async (id) => { reads.push(id); return sample; } }, spec, cat, { mode: 'floors', floors: [1, 2] });
    assert.deepEqual(reads, [products[0].id, products[2].id]);
    assert.deepEqual(Object.keys(picked.images), reads);
    assert.equal(picked.refs.length, 2);
    assert.ok(!reelRows(spec, cat, picked.images).find((r) => r.id === 'ground_cladding').desc.includes('as in image'));
  } finally { if (previous === undefined) delete process.env.MAX_SWATCH_REFS; else process.env.MAX_SWATCH_REFS = previous; }
});

test('missing swatch logs once per product and remains silent when disabled', async () => {
  const previous = process.env.MAX_SWATCH_REFS;
  const { cat, finals } = promptSpecs();
  const spec = structuredClone(finals.modern);
  spec.slots = { base: 'TEST-MISSING-SWATCH', ground: null, accent: null };
  spec.glass.pattern = 'none';
  const logs = []; setLogSink((line) => logs.push(line));
  try {
    process.env.MAX_SWATCH_REFS = '0';
    await collectSwatches({}, spec, cat);
    assert.equal(logs.length, 0);
    process.env.MAX_SWATCH_REFS = '4';
    await collectSwatches({}, spec, cat);
    await collectSwatches({}, spec, cat);
    assert.equal(logs.filter((s) => s.includes('swatch_missing TEST-MISSING-SWATCH')).length, 1);
  } finally {
    setLogSink((line) => process.stderr.write(line + '\n'));
    if (previous === undefined) delete process.env.MAX_SWATCH_REFS; else process.env.MAX_SWATCH_REFS = previous;
  }
});

test('seed catalogue product IDs do not appear in generated prompts', () => {
  const { cat, finals, brief } = promptSpecs();
  const products = cat.systems.flatMap((system) => system.products);
  for (const p of products) {
    const spec = structuredClone(finals.modern);
    if (p.system === 'glass') spec.glass.product = p.id;
    else Object.assign(spec.slots, { base: p.id, ground: p.id, accent: p.id });
    for (const version of ['v2', 'v3']) for (const withImage of [false, true]) {
      const swatchImages = withImage ? { [p.id]: 2 } : {};
      const prompts = [
        compileFinalPrompt(spec, cat, { mode: 'all' }, 0, null, [], brief, { version, swatchImages }),
        compileReelPhotoPrompt(spec, cat, brief, { version, swatchImages }),
        compileReelPrompt(spec, cat, { noun: 'building' }, 3, brief),
        allowedChanges(spec, cat),
      ];
      for (const prompt of prompts) for (const product of products) {
        assert.ok(!prompt.toLowerCase().includes(product.id.toLowerCase()), `${p.id}: found ${product.id} in prompt`);
      }
    }
  }
});

// The provider sees the same reference order that the product rows describe.
test('fake requests carry capped, deduplicated references with matching image numbers', async (t) => {
  let fake;
  try { fake = await startFakeProviders({ timeScale: 0 }); }
  catch (e) { if (e.code === 'EPERM') return t.skip('sandbox denies loopback listeners'); throw e; }
  const saved = { ...process.env };
  Object.assign(process.env, fake.env(), { MAX_SWATCH_REFS: '4' });
  try {
    const { cat, finals, brief } = promptSpecs();
    const all = cat.systems.flatMap((s) => s.products);
    const chosen = [all[0], all[1], all[2], cat.systems.find((s) => s.key === 'glass').products[0]];
    for (const p of chosen) p.img_key = `swatches/${p.id}`;
    const spec = structuredClone(finals.modern);
    spec.slots = { ...spec.slots, base: chosen[0].id, ground: chosen[1].id, accent: chosen[2].id };
    spec.glass = { ...spec.glass, product: chosen[3].id, pattern: 'ribbon' };
    let storeReads = 0;
    const rt = {
      catalogue: async () => cat, swatch: async (id) => chosen.some((p) => p.id === id) ? sample : null,
      media: { get: async (key) => { assert.match(key, /^s\//); storeReads++; return photo; } },
      viaBroker: async (_q, fn) => fn({}), bfl: new BFL(), gemini: { enabled: false },
      vision: { run: async (name) => name === 'prepareRender'
        ? { W: 1000, H: 800, w: 1000, h: 800, share: 1, canvasJpeg: photo, scope: { mode: 'all' } }
        : { ncc: 1, got: 'ok', display: photo, full: photo, alphaPng: sample, W: 1000, H: 800 } },
    };
    const picked = await collectSwatches(rt, spec, cat);
    assert.deepEqual(Object.values(picked.images), [2, 3, 4, 5]);
    assert.deepEqual(reelRows(spec, cat, picked.images).map((r) => r.desc.match(/as in image \d/)?.[0]), ['as in image 2', 'as in image 3', 'as in image 4', 'as in image 5']);
    await renderReelFromPhoto(rt, photo, spec, cat, 'test', brief);
    await renderOnPhoto(rt, { sess: { _id: 'abc', photo: { photo_id: 'p' } }, inputs: {}, brief, spec, path: '/v1/flux-3-image', resolution: '1k', strictChecks: false });
    assert.equal(storeReads, 1, 'only the original photo is read during the render');
    assert.equal(fake.bflRequests.length, 2);
    for (const request of fake.bflRequests) {
      assert.equal(request.nRefs, 5);
      for (let i = 2; i <= 5; i++) assert.match(request.prompt, new RegExp(`as in image ${i}`));
      for (const p of chosen) assert.ok(!request.prompt.includes(p.id));
    }
    process.env.MAX_SWATCH_REFS = '2';
    assert.equal((await collectSwatches(rt, spec, cat)).refs.length, 2);
    spec.slots.ground = spec.slots.base;
    process.env.MAX_SWATCH_REFS = '4';
    assert.deepEqual(Object.values((await collectSwatches(rt, spec, cat)).images), [2, 3, 4]);
  } finally {
    await fake.close();
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});

test('no swatches keeps existing v2 prompt snapshots', () => {
  const actual = promptCases();
  for (const key of Object.keys(V2).filter((key) => key !== 'final_floors_swatch_retry')) assert.equal(actual[key], V2[key]);
  const { cat, brief, reel, finals } = promptSpecs();
  assert.equal(compileReelPhotoPrompt(reel[0].spec, cat, brief, { swatchImages: {} }), V2.reel_photo);
  assert.equal(compileFinalPrompt(finals.modern, cat, { mode: 'all' }, 0, [], ['vehicles'], brief, { swatchImages: {} }), V2.final_all);
});

test('reel and final pass every selected reference and image number to the provider', async () => {
  const saved = process.env.MAX_SWATCH_REFS;
  process.env.MAX_SWATCH_REFS = '4';
  try {
    const { cat, finals, brief } = promptSpecs();
    const all = cat.systems.flatMap((s) => s.products);
    const chosen = [all[0], all[1], all[2], cat.systems.find((s) => s.key === 'glass').products[0]];
    for (const p of chosen) p.img_key = `swatches/${p.id}`;
    const spec = structuredClone(finals.modern);
    Object.assign(spec.slots, { base: chosen[0].id, ground: chosen[1].id, accent: chosen[2].id });
    Object.assign(spec.glass, { product: chosen[3].id, pattern: 'ribbon' });
    assert.deepEqual(reelRows(spec, cat, Object.fromEntries(chosen.map((p, i) => [p.id, i + 2]))), [
      { id: 'base_cladding', desc: 'upper floors: acp panels (as in image 2, solid finish), 1220 x 2440 mm panels with 6 mm dark recessed joints' },
      { id: 'ground_cladding', desc: 'ground floor: acp panels (as in image 3, solid finish), 1220 x 2440 mm panels with 6 mm dark recessed joints' },
      { id: 'accent_cladding', desc: 'parapet, entrance and edges: acp panels (as in image 4, metallic finish), 1220 x 2440 mm panels with 6 mm dark recessed joints' },
      { id: 'glazing', desc: 'ribbon glazing as in image 5, semi-structural system' },
    ]);
    const calls = [];
    let catalogueReads = 0, swatchReads = 0, photoReads = 0;
    const rt = {
      catalogue: async () => cat,
      store: { getCatalogue: () => { catalogueReads++; throw Error('render read store'); } },
      swatch: async (id) => chosen.some((p) => p.id === id) ? sample : null,
      media: { get: async (key) => { if (!key.startsWith('s/')) swatchReads++; else photoReads++; return photo; } },
      viaBroker: async (_q, fn) => fn({}),
      bfl: { enabled: true, generate: async (_path, prompt, refs) => { calls.push({ prompt, refs }); return photo; } },
      gemini: { enabled: false },
      vision: { run: async (name) => name === 'prepareRender'
        ? { W: 1000, H: 800, w: 1000, h: 800, share: 1, canvasJpeg: photo, scope: { mode: 'all' } }
        : { ncc: 1, got: 'ok', display: photo, full: photo, alphaPng: sample, W: 1000, H: 800 } },
    };
    await renderReelFromPhoto(rt, photo, spec, cat, 'test', brief);
    await renderOnPhoto(rt, { sess: { _id: 'abc', photo: { photo_id: 'p' } }, inputs: {}, brief, spec, path: '/v1/flux-3-image', resolution: '1k', strictChecks: false });
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.refs.length, 5);
      for (let i = 2; i <= 5; i++) assert.match(c.prompt, new RegExp(`as in image ${i}`));
      const rows = JSON.parse(c.prompt.split('Facade elements:\n')[1].split('\n')[0]);
      for (const p of chosen) for (const row of rows) { assert.ok(!row.desc.includes(p.id)); assert.ok(!row.desc.includes(p.name)); assert.ok(!row.desc.includes(p.hex)); }
    }
    assert.deepEqual([catalogueReads, swatchReads, photoReads], [0, 0, 1]);
    process.env.MAX_SWATCH_REFS = '2';
    assert.equal((await collectSwatches(rt, spec, cat)).refs.length, 2);
    spec.slots.ground = spec.slots.base;
    process.env.MAX_SWATCH_REFS = '4';
    assert.deepEqual(Object.values((await collectSwatches(rt, spec, cat)).images), [2, 3, 4]);
  } finally { if (saved === undefined) delete process.env.MAX_SWATCH_REFS; else process.env.MAX_SWATCH_REFS = saved; }
});
