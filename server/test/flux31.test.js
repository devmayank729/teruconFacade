// FLUX 3.1 Image (docs/v3/decisions.md D9.1): the request body BFL's schema takes, the mode, the prices, the stats and log names,
// the FLUX 3 request staying exactly as it was (the rollback), and a 402 ending the way it always ended. The fake BFL validates
// the 3.1 body strictly (additionalProperties false, `grounding` a string), so a body that BFL would refuse fails here too.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { BFL, RenderError, resolution31 } from '../src/providers/bfl.js';
import { bflFamily, bflMode, bflModelId, bflPriceUsd, tier31 } from '../src/pricing.js';
import { DEFAULTS } from '../src/config.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
const P31 = '/v1/flux-3.1-image', P3 = '/v1/flux-3-image', KLEIN = '/v1/flux-3-image-klein';
const savedEnv = { ...process.env };
let fake;

before(async () => { fake = await startFakeProviders({ timeScale: 0.02 }); });
after(async () => { await fake.close(); });
const setEnv = (extra = {}) => { for (const k of ['BFL_IMAGE_MODE']) delete process.env[k]; Object.assign(process.env, fake.env(), extra); };
const restore = () => { for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k]; Object.assign(process.env, savedEnv); };

test('the paths: which schema and price table, which mode, how the model is named in logs and stats', () => {
  assert.deepEqual([P31, P3, KLEIN, '/v1/other'].map(bflFamily), ['flux31', 'flux3', 'klein', 'other']);
  assert.equal(DEFAULTS.BFL_IMAGE_MODE, 'quality', 'Quality is the default; Fast is the configurable alternative');
  assert.deepEqual([DEFAULTS.BFL_FINAL_PATH, DEFAULTS.BFL_REEL_PATH], [P31, P31],
    'the default model is FLUX 3.1 for designs and ideas, by the user\'s decision of 2026-12-07 (decisions.md D10.1; it had failed the check of D9.5)');
  assert.equal(bflMode(), 'quality');
  assert.equal(bflMode('fast'), 'fast');
  assert.equal(bflMode(' FAST '), 'fast');
  assert.equal(bflMode('turbo'), 'quality', 'anything BFL does not name is Quality');
  process.env.BFL_IMAGE_MODE = 'fast';
  try { assert.equal(bflMode(), 'fast'); assert.equal(bflMode('quality'), 'quality', 'an explicit mode beats the setting'); } finally { delete process.env.BFL_IMAGE_MODE; }
  assert.equal(bflModelId(P31), '/v1/flux-3.1-image:quality');
  assert.equal(bflModelId(P31, 'fast'), '/v1/flux-3.1-image:fast');
  assert.equal(bflModelId(P3), P3, 'FLUX 3 and Klein are named by the path alone, as before');
  assert.equal(bflModelId(KLEIN), KLEIN);
});

test('FLUX 3.1 prices: list price per column and mode; our 3.98 MP final is the "4K" column, as BFL billed it; FLUX 3 and Klein are unchanged', () => {
  const cols = ['1MP', '1.5MP', '2MP', '2.5MP', '3.5MP', '4MP'];
  assert.deepEqual(cols.map((t) => bflPriceUsd(P31, t, null, 'fast')), [0.015, 0.024, 0.04, 0.066, 0.089, 0.11]);
  assert.deepEqual(cols.map((t) => bflPriceUsd(P31, t, null, 'quality')), [0.03, 0.042, 0.06, 0.13, 0.203, 0.28]);
  // The measured point (decisions.md D9.2): a 2448x1632 edit was reported by BFL at 5.5 credits in Fast and 14 in Quality, the "4K"
  // column at the 50% promotion: half of 0.11 and half of 0.28 dollars.
  assert.equal(bflPriceUsd(P31, 'match_first_image', (2448 * 1632) / 1e6, 'fast'), 0.11);
  assert.equal(bflPriceUsd(P31, 'match_first_image', (2448 * 1632) / 1e6, 'quality'), 0.28);
  assert.equal(bflPriceUsd(P31, 'match_input', 3.98), 0.28, 'the default mode is quality; the callers still say match_input');
  assert.equal(bflPriceUsd(P31, 'match_first_image', (2304 * 1728) / 1e6, 'fast'), 0.11, 'the p05 canvas, 3.98 MP');
  assert.equal(bflPriceUsd(P31, 'match_first_image', 3.4, 'quality'), 0.203);
  assert.equal(bflPriceUsd(P31, 'match_first_image', 1.9, 'quality'), 0.06);
  assert.ok(Math.abs(bflPriceUsd(P31, 'match_first_image', 4.5, 'quality') - 0.315) < 1e-9, 'above 4 MP the 4K price grows with the megapixels (unmeasured, the cautious side)');
  assert.ok(Math.abs(bflPriceUsd(P31, '2k', null, 'quality') - 0.28 * ((2048 * 2048) / 1e6 / 4)) < 1e-9, 'the API\'s 2k is the square of 2048: 4.19 MP, a little above the 4K column');
  assert.equal(bflPriceUsd(P31, '1k', null, 'quality'), 0.042, 'the API\'s 1k is 1.05 MP, a little above the 1 MP column');
  assert.equal(bflPriceUsd(P31, '768sq', null, 'fast'), 0.015);
  assert.equal(bflPriceUsd(P31, 'match_first_image', null, 'quality'), 0.28, 'size unknown: the app\'s own final size');
  assert.equal(bflPriceUsd(P31, 'weird', null, 'fast'), 0.11, 'an unknown size is priced in the biggest column, the cautious side');
  assert.deepEqual([tier31(0.9), tier31(1.2), tier31(3.98), tier31(100), tier31(null)], ['1k', '1.5k', '4k', '4k', '4k']);
  process.env.BFL_IMAGE_MODE = 'fast';
  try { assert.equal(bflPriceUsd(P31, 'match_input', 3.98), 0.11, 'the setting picks the mode when the caller does not'); } finally { delete process.env.BFL_IMAGE_MODE; }
  assert.equal(bflPriceUsd(P3, 'match_input', 3.98), 0.10);
  assert.equal(bflPriceUsd(KLEIN, 'match_input', 3.98), 0.014);
});

test('FLUX 3.1 sizes: match_input becomes match_first_image, FLUX 3 only tiers get their nearest name, an edit keeps the photo\'s aspect', () => {
  assert.equal(resolution31('match_input', true), 'match_first_image');
  assert.equal(resolution31('match_input', false), '1k', 'nothing to match without a reference image');
  assert.equal(resolution31('2k', true), '2k');
  assert.equal(resolution31('1k', false), '1k');
  assert.equal(resolution31('1.5k', true), '2MP');
  assert.equal(resolution31('768sq', false), '1MP');
  const ref = [Buffer.from('r')];
  const photoEdit = BFL.requestBody(P31, 'p', ref, 'match_input', 'auto');
  assert.deepEqual(photoEdit, { prompt: 'p', aspect_ratio: 'match_first_image', resolution: 'match_first_image', safety_tolerance: 2, output_format: 'jpeg', grounding: 'off', mode: 'quality' },
    'on 3.1 "auto" is chosen from the prompt, so an edit asks for the first image\'s aspect ratio');
  const hd = BFL.requestBody(P31, 'p', ref, '2k', 'auto');
  assert.equal(hd.aspect_ratio, 'match_first_image', 'the HD call (two references, a tier, auto) keeps the photo\'s aspect too');
  assert.equal(hd.resolution, '2k');
  assert.equal(BFL.requestBody(P31, 'p', ref, 'match_input', '3:2').aspect_ratio, '3:2', 'an aspect ratio the caller names is kept');
  const idea = BFL.requestBody(P31, 'p', [], '1k', '4:3');
  assert.deepEqual([idea.aspect_ratio, idea.resolution], ['4:3', '1k']);
  assert.equal(BFL.requestBody(P31, 'p', [], 'match_input', 'auto').aspect_ratio, '4:3', 'text to image without an aspect ratio: 4:3, as on FLUX 3');
  assert.equal(BFL.requestBody(P31, 'p', ref, 'match_input', 'auto', 'fast').mode, 'fast');
  assert.equal(typeof photoEdit.grounding, 'string', 'a boolean would be a 422 that dropping a field cannot repair');
});

test('the fake refuses what BFL would refuse, so the tests can catch it: a boolean grounding, an unknown field, match_first_image without an image', async () => {
  const post = (body) => fetch(`${fake.base}${P31}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const img = [photo.toString('base64')];
  assert.equal((await post({ prompt: 'x', images: img, grounding: false })).status, 422, 'grounding: false is a type error on 3.1');
  const extra = await post({ prompt: 'x', images: img, input_image: 'nope' });
  assert.equal(extra.status, 422);
  assert.equal((await extra.json()).detail[0].type, 'extra_forbidden');
  assert.equal((await post({ prompt: 'x', aspect_ratio: 'match_first_image' })).status, 422);
  assert.equal((await post({ prompt: 'x', images: img, mode: 'turbo' })).status, 422);
  assert.equal((await post({ prompt: 'x', images: img, mode: 'fast', grounding: 'off', output_format: 'jpeg', aspect_ratio: 'match_first_image', resolution: 'match_first_image' })).status, 200);
});

test('the client end to end on 3.1: the body that reaches BFL, Quality by default, Fast on request, stats and cost by model and mode', async () => {
  setEnv();
  try {
    const bfl = new BFL();
    const before = fake.bflRequests.length;
    const q = await bfl.generate(P31, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'quality test');
    assert.ok(q.length > 1000);
    const f = await bfl.generate(P31, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'fast test', { mode: 'fast' });
    assert.ok(f.length > 1000);
    const sent = fake.bflRequests.slice(before);
    assert.equal(sent.length, 2);
    const common = { aspect_ratio: 'match_first_image', resolution: 'match_first_image', safety_tolerance: 2, output_format: 'jpeg', grounding: 'off' };
    assert.deepEqual(JSON.parse(JSON.stringify(sent[0].body)), { ...common, mode: 'quality' });
    assert.deepEqual(JSON.parse(JSON.stringify(sent[1].body)), { ...common, mode: 'fast' });
    assert.ok(sent.every((r) => r.path === P31 && r.nRefs === 1));
    const s = bfl.snapshot();
    assert.equal(s.by_path[`${P31}:quality`].ok, 1);
    assert.equal(s.by_path[`${P31}:fast`].ok, 1);
    assert.deepEqual(s.reported_cost, { n: 2, sum: 19.5 }, 'BFL\'s own cost in credits is counted: 14 for quality and 5.5 for fast, what it reported for a 4 MP edit');
  } finally { restore(); }
});

test('BFL_IMAGE_MODE=fast makes Fast the default for every 3.1 call', async () => {
  setEnv({ BFL_IMAGE_MODE: 'fast' });
  try {
    const bfl = new BFL();
    const before = fake.bflRequests.length;
    await bfl.generate(P31, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'env fast');
    assert.equal(fake.bflRequests[before].body.mode, 'fast');
    assert.equal(bfl.snapshot().by_path[`${P31}:fast`].ok, 1);
  } finally { restore(); }
});

test('rollback: BFL_FINAL_PATH / BFL_REEL_PATH back on /v1/flux-3-image sends exactly the request it always sent', async () => {
  setEnv({ BFL_IMAGE_MODE: 'fast' }); // the mode setting must not reach FLUX 3 or Klein
  try {
    const bfl = new BFL();
    const before = fake.bflRequests.length;
    await bfl.generate(P3, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'rollback');
    await bfl.generate(P3, 'Image 1 is a photograph', [], '1k', '4:3', 60, 'rollback idea');
    await bfl.generate(KLEIN, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'klein');
    const [edit, idea, klein] = fake.bflRequests.slice(before).map((r) => JSON.parse(JSON.stringify(r.body)));
    assert.deepEqual(edit, { aspect_ratio: 'auto', resolution: 'match_input', safety_tolerance: 2, grounding: false }, 'FLUX 3 edit: no output_format, no mode, grounding false, match_input');
    assert.deepEqual(idea, { aspect_ratio: '4:3', resolution: '1k', safety_tolerance: 2, grounding: false });
    assert.deepEqual(klein, { aspect_ratio: 'auto', safety_tolerance: 2, output_format: 'jpeg' }, 'Klein: no grounding, no resolution for match_input');
    const s = bfl.snapshot();
    assert.equal(s.by_path[P3].ok, 2, 'FLUX 3 is still named by its path alone');
    assert.ok(!(`${P3}:fast` in s.by_path));
    assert.equal(bflPriceUsd(P3, 'match_input', 3.98), 0.10);
  } finally { restore(); }
});

test('credit exhaustion is the same on both paths: a 402 ends as bfl_credits_empty (HTTP 402, v3/phase4), and nothing is retried', async () => {
  const broke = await startFakeProviders({ timeScale: 0.02, bflCredits: false });
  setEnv();
  Object.assign(process.env, broke.env());
  try {
    const bfl = new BFL();
    for (const p of [P31, P3]) {
      await assert.rejects(() => bfl.generate(p, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 20, 'broke'),
        (e) => e instanceof RenderError && e.code === 'bfl_credits_empty' && /HTTP 402/.test(e.message), p);
    }
    assert.equal(broke.stats.bfl.http402, 2, 'one request each: a 402 is not retried');
    assert.equal(bfl.snapshot().failed.bfl_credits_empty, 2);
  } finally { restore(); await broke.close(); }
});

test('a caller can ask to be told what BFL says a task costs the moment it is accepted; a failing hook never fails the render', async () => {
  setEnv();
  try {
    const bfl = new BFL();
    const told = [];
    await bfl.generate(P31, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'hook', { mode: 'fast', onAccepted: (i) => told.push(i) });
    assert.deepEqual(told, [{ cost: 5.5, input_mp: 4, output_mp: 3.98, path: P31, mode: 'fast' }]);
    await bfl.generate(P3, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'hook flux 3', { onAccepted: (i) => told.push(i) });
    assert.deepEqual(told[1], { cost: null, input_mp: null, output_mp: null, path: P3, mode: null }, 'FLUX 3 here reports nothing: null, not 0');
    const out = await bfl.generate(P31, 'Image 1 is a photograph', [photo], 'match_input', 'auto', 60, 'hook throws', { onAccepted: () => { throw new Error('boom'); } });
    assert.ok(out.length > 1000, 'the render still arrives');
    assert.equal(bfl.snapshot().reported_cost.n, 2, 'a missing cost is not counted as a reported zero');
  } finally { restore(); }
});
