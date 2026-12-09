// Phase 5: prompt v3 behind PROMPT_VERSION_FINAL / PROMPT_VERSION_REEL (PROMPT_VERSION for both). v2 must stay byte for byte
// the text it was (fixtures/prompts-v2.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { compileFinalPrompt, compileReelPhotoPrompt, promptVersion } from '../src/prompts.js';
import { promptCases, promptSpecs } from './helpers/prompt-cases.js';

const V2 = JSON.parse(fs.readFileSync(new URL('./fixtures/prompts-v2.json', import.meta.url), 'utf8'));
const RECLAD = "Re-clad only the parts listed below with the products shown. Keep the building's shape, its floors, and every window, door and balcony exactly where they are.";

test('v2, and no option at all, give the same text as before Phase 5', () => {
  const expected = { ...V2, final_floors_swatch_retry: V2.final_floors_swatch_retry.replace('\nElements, boxes', '\nIn the element rows below, ref_image_0 is image 1; ref_image_1 and higher are images 2 and higher, the product samples.\nElements, boxes') };
  assert.deepEqual(promptCases(), expected);
  assert.deepEqual(promptCases({ version: 'v2' }), expected);
});

test('v3: the new opening in ideas and designs; the scope, materials, cleanup and rules lines stay', () => {
  const v3 = promptCases({ version: 'v3' });
  for (const [name, text] of Object.entries(v3)) {
    assert.ok(text.includes(RECLAD), name);
    assert.ok(!/professionally designed facade renovation/.test(text.split('\n')[0]), name);
    assert.ok(text.startsWith('Image 1 is a photograph'), name);
    assert.equal(text.split('\n')[0].includes('ref_image'), false, `${name}: the opening counts images by position`);
    // everything after the opening is the v2 text, except the one added numbering line (designs)
    const rest = text.split('\n').slice(1).filter((l) => !l.startsWith('In the element rows below'));
    assert.deepEqual(rest, V2[name].split('\n').slice(1), name);
  }
});

test('v3 designs, and only they, ask to keep open terraces and balconies open', () => {
  const keep = 'Keep open terraces and balconies open, with their railings, and keep an open ground floor on columns open; '
    + 'do not enclose any of them with glass or walls.';
  for (const [name, text] of Object.entries(promptCases({ version: 'v3' }))) assert.equal(text.includes(keep), name.startsWith('final_'), name);
  for (const [name, text] of Object.entries(promptCases({ version: 'v2' }))) assert.equal(text.includes(keep), false, name);
});

test('v3 designs say once how the box rows\' ref_image names map to image numbers', () => {
  const v3 = promptCases({ version: 'v3' });
  const mapping = (t) => t.split('\n').filter((l) => l.startsWith('In the element rows below'));
  assert.deepEqual(mapping(v3.final_floors_swatch_retry), ['In the element rows below, ref_image_0 is image 1; ref_image_1 and higher are images 2 and higher, the product samples.']);
  assert.deepEqual(mapping(v3.final_mask), ['In the element rows below, ref_image_0 is image 1.']);
  assert.deepEqual(mapping(v3.final_all), [], 'no element rows, nothing to explain');
  assert.ok(v3.final_floors_swatch_retry.includes('"from": "ref_image_1"'), 'the box rows keep BFL\'s own names');
});

test('both versions explain sample numbering, without inventing a photo row', () => {
  const { cat, finals, swatchRows } = promptSpecs();
  for (const version of ['v2', 'v3']) {
    const all = compileFinalPrompt(finals.modern, cat, { mode: 'all' }, 0, swatchRows, [], null, { version });
    assert.ok(all.includes('In the element rows below, ref_image_1 and higher are images 2 and higher, the product samples.'));
    assert.ok(!all.includes('In the element rows below, ref_image_0'));
    const boxed = compileFinalPrompt(finals.modern, cat, { mode: 'mask', box: [0, 0, 1000, 1000] }, 0, swatchRows, [], null, { version });
    assert.ok(boxed.includes('ref_image_0 is image 1; ref_image_1 and higher are images 2 and higher'));
  }
});

test('a second try at an idea adds the strict line (and only then)', () => {
  const { cat, brief, reel } = promptSpecs();
  const strict = 'Be strict: the camera, perspective, building outline and every opening stay exactly where they are in the photo.';
  const again = compileReelPhotoPrompt(reel[0].spec, cat, brief, { version: 'v3', attempt: 1 });
  assert.equal(again.split('\n').at(-1), strict);
  assert.ok(!compileReelPhotoPrompt(reel[0].spec, cat, brief, { version: 'v3' }).includes(strict));
  assert.equal(compileReelPhotoPrompt(reel[0].spec, cat, brief, { attempt: 1 }), `${V2.reel_photo}\n${strict}`);
  assert.ok(compileFinalPrompt(promptSpecs().finals.modern, cat, { mode: 'all' }, 1).includes(strict));
});

test('each kind takes its own setting, then PROMPT_VERSION, then its default; only "v3" means v3', () => {
  const names = ['PROMPT_VERSION', 'PROMPT_VERSION_FINAL', 'PROMPT_VERSION_REEL'];
  const prev = names.map((n) => [n, process.env[n]]);
  const set = (vars) => { for (const n of names) delete process.env[n]; Object.assign(process.env, vars); };
  const both = () => [promptVersion('final'), promptVersion('reel')];
  try {
    set({}); assert.deepEqual(both(), ['v3', 'v2'], 'the defaults');
    set({ PROMPT_VERSION: 'v2' }); assert.deepEqual(both(), ['v2', 'v2']);
    set({ PROMPT_VERSION: 'v3' }); assert.deepEqual(both(), ['v3', 'v3']);
    set({ PROMPT_VERSION: 'v2', PROMPT_VERSION_FINAL: 'v3' }); assert.deepEqual(both(), ['v3', 'v2']);
    set({ PROMPT_VERSION: 'v3', PROMPT_VERSION_REEL: 'v2' }); assert.deepEqual(both(), ['v3', 'v2']);
    set({ PROMPT_VERSION: 'v3', PROMPT_VERSION_FINAL: '' }); assert.equal(promptVersion('final'), 'v3', 'empty counts as unset');
    for (const [v, want] of [['V3', 'v3'], [' v3 ', 'v3'], ['v2', 'v2'], ['3', 'v2']]) {
      set({ PROMPT_VERSION_REEL: v }); assert.equal(promptVersion('reel'), want, JSON.stringify(v));
    }
  } finally { for (const [n, v] of prev) { if (v === undefined) delete process.env[n]; else process.env[n] = v; } }
});
