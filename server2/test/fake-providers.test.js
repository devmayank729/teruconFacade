// The load-test fakes behave like the real accounts where the load test measures something (v3 plan, Phase 0).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { classifyPrompt, startFakeProviders } from './helpers/fake-providers.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
const photoB64 = photo.toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (base, p, json, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(json) });
const submit = (f, p = '/v1/flux-3-image', extra = {}) => post(f.base, p, { prompt: 'Image 1 is a photograph', images: [photoB64], resolution: '1k', aspect_ratio: 'auto', safety_tolerance: 2, ...extra });

let fake;
before(async () => { fake = await startFakeProviders({ timeScale: 0.02, bflLimit: 3, gpu: { response: { npz: 'AA==', summary: {}, outline: 'AA==' } } }); });
after(() => fake.close());

test('BFL: one account limit shared by every endpoint, 429 with retry-after, and slots free up when tasks are ready', async () => {
  const a = await submit(fake);
  const b = await submit(fake, '/v1/flux-3-image-klein', { resolution: undefined });
  const c = await submit(fake);
  assert.deepEqual([a.status, b.status, c.status], [200, 200, 200]);
  assert.equal(fake.activeBfl(), 3);
  const d = await submit(fake, '/v1/flux-3-image-klein', { resolution: undefined }); // Klein does not get a free pool
  assert.equal(d.status, 429);
  assert.equal(d.headers.get('retry-after'), '1');
  assert.equal(fake.stats.bfl.http429, 1);
  let ok = null;
  for (let i = 0; i < 60 && !ok; i++) { await sleep(20); const r = await submit(fake); if (r.status === 200) ok = r; }
  assert.ok(ok, 'a slot opened once a task was ready');
  assert.ok(fake.stats.bfl.peakActive <= 3, 'never more than the limit active');
  while (fake.activeBfl() > 0) await sleep(20);
});

test('BFL: a task is Pending, then Processing with progress, then Ready with a decodable sample', async () => {
  const slow = await startFakeProviders({ timeScale: 0.1 });
  try {
    const r = await submit(slow);
    const job = await r.json();
    assert.ok(job.id && job.polling_url.startsWith(slow.base));
    const seen = [];
    let final = null;
    for (let i = 0; i < 400 && !final; i++) {
      const g = await (await fetch(job.polling_url)).json();
      if (!seen.length || seen[seen.length - 1].status !== g.status) seen.push({ status: g.status, progress: g.progress });
      if (g.status === 'Ready') final = g;
      else await sleep(10);
    }
    assert.ok(final, 'reached Ready');
    assert.deepEqual(seen.map((s) => s.status), ['Pending', 'Processing', 'Ready']);
    assert.ok(seen[1].progress > 0, 'Processing carries a progress value');
    const m = await sharp(Buffer.from(await (await fetch(final.result.sample)).arrayBuffer())).metadata();
    assert.equal(m.format, 'jpeg');
    assert.ok(m.width > 100);
  } finally { await slow.close(); }
});

test('BFL: the optional fields an endpoint does not take are refused with a 422, as the real schemas do', async () => {
  const full = await submit(fake, '/v1/flux-3-image', { output_format: 'jpeg' });
  assert.equal(full.status, 422);
  assert.equal((await full.json()).detail[0].loc[1], 'output_format');
  const klein = await submit(fake, '/v1/flux-3-image-klein', { grounding: false });
  assert.equal(klein.status, 422);
  while (fake.activeBfl() > 0) await sleep(20);
});

test('classifyPrompt tells reel, final and HD prompts apart', () => {
  assert.equal(classifyPrompt('Image 1 is a photograph of a building'), 'reel');
  assert.equal(classifyPrompt('ref_image_0 is a photograph of a real building'), 'final');
  assert.equal(classifyPrompt('Reproduce image 1 at higher resolution'), 'hd');
  assert.equal(classifyPrompt('something else'), 'other');
});

test('Gemini: scene facts, lettering check and image edit are told apart by the response schema', async () => {
  const url = `${fake.base}/models/gemini-x:generateContent`;
  const ask = async (cfg) => (await post(fake.base, '/models/gemini-x:generateContent', { contents: [{ parts: [{ inlineData: { mimeType: 'image/jpeg', data: photoB64 } }] }], generationConfig: cfg })).json();
  void url;
  const facts = JSON.parse((await ask({ responseSchema: { properties: { is_building_exterior: {} } } })).candidates[0].content.parts[0].text);
  assert.equal(facts.floors, 4);
  assert.equal(facts.storeys.length, 4);
  const chk = JSON.parse((await ask({ responseSchema: { properties: { new_text: {} } } })).candidates[0].content.parts[0].text);
  assert.equal(chk.new_text, false);
  fake.set({ lettering: true });
  assert.equal(JSON.parse((await ask({ responseSchema: { properties: { new_text: {} } } })).candidates[0].content.parts[0].text).new_text, true);
  fake.set({ lettering: false });
  const img = (await ask({ responseModalities: ['TEXT', 'IMAGE'] })).candidates[0].content.parts[0].inlineData;
  assert.equal(img.mimeType, 'image/jpeg');
  assert.equal((await sharp(Buffer.from(img.data, 'base64')).metadata()).format, 'jpeg');
  assert.equal(fake.stats.gemini.facts, 1);
  assert.equal(fake.stats.gemini.image, 1);
});

test('GPU: a container reads one photo at a time; concurrent reads start more containers; a later read reuses a warm one', async () => {
  const analyze = () => post(fake.base, '/gpu/analyze', { image: photoB64, facts: {} });
  const rs = await Promise.all([analyze(), analyze(), analyze()]);
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
  assert.equal(fake.stats.gpu.containersStarted, 3, 'target_inputs=1: each concurrent read gets its own container');
  assert.equal(fake.stats.gpu.peakConcurrent, 3);
  const before = fake.stats.gpu.containersStarted;
  assert.equal((await analyze()).status, 200);
  assert.equal(fake.stats.gpu.containersStarted, before, 'the next read reused a warm container');
  assert.equal((await fetch(`${fake.base}/gpu/status`)).status, 200);
  assert.equal(fake.stats.gpu.warmPings, 1);
});
