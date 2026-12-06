import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { promptSpecs } from './helpers/prompt-cases.js';
import { renderOnPhoto } from '../src/pipeline/render.js';
import { renderReelFromPhoto, reelModelPaths } from '../src/pipeline/reel.js';

const photo = fs.readFileSync(new URL('./fixtures/facade4_14m.jpg', import.meta.url));

// Exercise the retry ladder with in-process providers; no network is used.
test('final Gemini depends on the latest failure and the compatibility flag', async () => {
  const prev = process.env.FINAL_GEMINI_AFTER_CHECK_FAIL;
  const { cat, finals, brief } = promptSpecs();
  let bflCalls = 0, gemCalls = 0, failSecond = false;
  const fin = { ncc: 0.1, got: 'ok', display: photo, full: photo, alphaPng: photo, W: 1000, H: 800 };
  const rt = {
    catalogue: async () => cat, swatch: async () => null, media: { get: async () => photo },
    bfl: { enabled: true, generate: async () => { bflCalls++; if (failSecond && bflCalls === 2) throw Error('provider failed'); return photo; } },
    gemini: { enabled: true, imageModel: 'fake', editImage: async () => { gemCalls++; return photo; } },
    viaBroker: async (_q, fn) => fn({}),
    vision: { run: async (name) => name === 'prepareRender'
      ? { W: 1000, H: 800, w: 1000, h: 800, share: 1, canvasJpeg: photo, scope: { mode: 'all' } }
      : name === 'finishRender' ? fin : { display: photo, alphaPng: photo, W: 1000, H: 800 } },
  };
  const run = () => renderOnPhoto(rt, { sess: { _id: 's', photo: { photo_id: 'p' } }, inputs: {}, brief, spec: finals.modern, path: '/v1/flux-3-image', resolution: '1k', strictChecks: false });
  try {
    process.env.FINAL_GEMINI_AFTER_CHECK_FAIL = '0';
    await run(); assert.equal(bflCalls, 2); assert.equal(gemCalls, 0);
    bflCalls = 0; failSecond = true;
    await run(); assert.equal(bflCalls, 2); assert.equal(gemCalls, 1, 'provider error permits Gemini');
    bflCalls = 0; gemCalls = 0; failSecond = false; process.env.FINAL_GEMINI_AFTER_CHECK_FAIL = '1';
    await run(); assert.equal(bflCalls, 2); assert.equal(gemCalls, 1, 'the old ladder stays reachable');
  } finally { if (prev === undefined) delete process.env.FINAL_GEMINI_AFTER_CHECK_FAIL; else process.env.FINAL_GEMINI_AFTER_CHECK_FAIL = prev; }
});

test('reel uses Klein after provider failure only when enabled', async () => {
  const prev = process.env.REEL_KLEIN_FALLBACK;
  const { cat, reel, brief } = promptSpecs();
  const paths = [];
  const rt = {
    swatch: async () => null, viaBroker: async (_q, fn) => fn({}), gemini: { enabled: false },
    bfl: { enabled: true, generate: async (path) => { paths.push(path); if (!path.includes('klein')) throw Error('provider failed'); return photo; } },
  };
  try {
    process.env.REEL_KLEIN_FALLBACK = '1';
    assert.ok(await renderReelFromPhoto(rt, photo, reel[0].spec, cat, 'retry', brief));
    assert.equal(paths.length, 2); assert.match(paths[1], /klein/);
    paths.length = 0; process.env.REEL_KLEIN_FALLBACK = '0';
    assert.equal(reelModelPaths().length, 1);
    assert.equal(await renderReelFromPhoto(rt, photo, reel[0].spec, cat, 'retry', brief), null);
    assert.equal(paths.length, 1);
  } finally { if (prev === undefined) delete process.env.REEL_KLEIN_FALLBACK; else process.env.REEL_KLEIN_FALLBACK = prev; }
});
