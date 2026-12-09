// The speed change of 2026-12-09 (docs/v3/decisions.md D11), on the default settings and against fake providers: WaveSpeed draws
// first; ideas ("Our choice") are 1K; designs are WaveSpeed's 2K tier on a 2 MP canvas, or BFL's 1.5K on a 1.5 MP one; a design is
// its own HD download; and a lettering check that does not answer holds a design back only for LETTERING_CHECK_LIMIT_S.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { startFakeProviders } from './helpers/fake-providers.js';
import { startFakeWaveSpeed } from './helpers/fake-wavespeed.js';
import { brokerFromEnv } from '../src/broker.js';
import { Chain, planChain } from '../src/chain.js';
import { BrokerReject, RenderError } from '../src/errors.js';
import { Trace } from '../src/flow.js';
import { env } from '../src/config.js';
import { HD_MIN_SIDE } from '../src/pipeline/common.js';
import { bflPriceUsd, tier31, wavespeedPriceUsd } from '../src/pricing.js';
import { wavespeedResolution } from '../src/providers/wavespeed.js';
import { canvasSize } from '../src/vision/render.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// What this file is about must be the code's own defaults, whatever the shell has set.
const DEFAULTED = ['RENDER_CHAIN', 'FINAL_RESOLUTION', 'WAVESPEED_FINAL_RESOLUTION', 'REEL_RESOLUTION', 'LETTERING_CHECK_LIMIT_S', 'FINAL_STRUCTURE_CHECK', 'REEL_CHECK', 'WAVESPEED_MODEL'];
for (const k of DEFAULTED) delete process.env[k];
// Read now: the end-to-end part below shortens the lettering check's limit before any test runs.
const atStart = ['RENDER_CHAIN', 'REEL_RESOLUTION', 'FINAL_RESOLUTION', 'WAVESPEED_FINAL_RESOLUTION', 'LETTERING_CHECK_LIMIT_S'].map((k) => env(k));

test('the defaults: WaveSpeed first, ideas 1K, designs 1.5 MP on BFL and 2 MP on WaveSpeed, 8 s for the lettering check', () => {
  assert.deepEqual(atStart, ['wavespeed,bfl,klein,gemini', '1k', '1.5MP', '2MP', '8']);
});

test('the default chain: WaveSpeed, BFL, Klein, Gemini; an HD download never goes to Gemini', () => {
  const rt = { bfl: { enabled: true }, wavespeed: { enabled: true }, gemini: { enabled: true } };
  const ids = (kind) => planChain(rt, { kind, path: '/v1/flux-3.1-image' }).map((s) => s.id);
  assert.deepEqual([ids('final'), ids('reel'), ids('hd')], [['wavespeed', 'bfl', 'klein', 'gemini'], ['wavespeed', 'bfl', 'klein', 'gemini'], ['wavespeed', 'bfl', 'klein']]);
});

test('WaveSpeed first: its errors move on to BFL, but a line that gave up on it ends the render (BFL is not tried)', () => {
  const rt = { bfl: { enabled: true }, wavespeed: { enabled: true }, gemini: { enabled: true } };
  const chain = new Chain(planChain(rt, { path: '/v1/flux-3.1-image' }), new Trace('t'));
  const first = chain.steps[0];
  assert.equal(chain.stops(first, new RenderError('wavespeed_credits_empty', 'x')), false);
  assert.equal(chain.patience(first), null, 'a busy WaveSpeed is waited for');
  assert.equal(chain.stops(first, new BrokerReject('lane_timeout', 'x')), true, 'the documented limit (D11.5): if this changes, change the documents');
});

test('every photo shape lands in the asked price column on both providers, and is long enough to be its own HD download', () => {
  for (const [w, h] of [[1000, 1000], [1500, 1200], [1600, 1200], [1500, 1000], [1920, 1080], [2100, 900], [1200, 1600], [1080, 1920], [640, 480], [4000, 800]]) {
    const [wW, wH] = canvasSize(w, h, env('WAVESPEED_FINAL_RESOLUTION'));
    const [bW, bH] = canvasSize(w, h, env('FINAL_RESOLUTION'));
    const tier = wavespeedResolution('match_input', (wW * wH) / 1e6);
    assert.deepEqual([tier, wavespeedPriceUsd(tier, 'quality')], ['2k', 0.06], `${w}x${h} on WaveSpeed: ${wW}x${wH}`);
    assert.deepEqual([tier31((bW * bH) / 1e6), bflPriceUsd('/v1/flux-3.1-image', 'match_input', (bW * bH) / 1e6, 'quality')], ['1.5k', 0.042], `${w}x${h} on BFL: ${bW}x${bH}`);
    assert.ok(Math.max(wW, wH) >= HD_MIN_SIDE && Math.max(bW, bH) >= HD_MIN_SIDE, `${w}x${h}: the design is kept as the HD file`);
  }
  assert.equal(wavespeedResolution(env('REEL_RESOLUTION')), '1k');
});

// ------------------------------------------------------------------------------------------------ one visitor, start to download
let fake, ws, app, base;
before(async () => {
  // The lettering check answers only after 30 s here (600 s at the 0.05 time scale); the limit is set to 2 s to keep the test short.
  fake = await startFakeProviders({ timeScale: 0.05, seed: 7, latency: { gemini: { check: [600, 0] } } });
  ws = await startFakeWaveSpeed({ latencyS: 0.3 });
  Object.assign(process.env, fake.env(), ws.env(), {
    SIGNING_KEY: 'defaults-e2e-signing-key-0123456789', ADMIN_TOKEN: 'defaults-e2e-admin-token-012345678', RATE_LIMIT: '0',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-defaults-e2e-')), TERUCON_VISION_THREADS: '1', BROKER: '1',
    LETTERING_CHECK_LIMIT_S: '2',
  });
  for (const k of ['MONGO_URI', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) delete process.env[k];
  const { start } = await import('../src/server.js');
  const { Runtime } = await import('../src/runtime.js');
  const { MemoryStore } = await import('../src/store/memory.js');
  const store = new MemoryStore();
  app = await start({ port: 0, settings: false, background: false, runtime: new Runtime({ store, broker: brokerFromEnv({ store, bflWarmupS: 0 }) }) });
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app?.close(); await fake?.close(); await ws?.close(); delete process.env.LETTERING_CHECK_LIMIT_S; });

function openEvents(sid, tok) {
  const events = [];
  const ac = new AbortController();
  (async () => {
    try {
      const res = await fetch(`${base}/sessions/${sid}/events?token=${tok}`, { signal: ac.signal });
      let buf = '', name = null;
      const dec = new TextDecoder();
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (line.startsWith('event: ')) name = line.slice(7);
          else if (line.startsWith('data: ')) { try { events.push({ name, data: JSON.parse(line.slice(6)), at: performance.now() }); } catch { /* keep-alive */ } }
        }
      }
    } catch { /* aborted */ }
  })();
  const until = async (pred, ms = 60000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { if (pred(events)) return true; await sleep(50); }
    return false;
  };
  return { events, until, of: (n) => events.filter((e) => e.name === n), close: () => ac.abort() };
}

test('one visitor: four 1K ideas, four 2K designs from WaveSpeed, none held back by a silent lettering check, and a free download', { timeout: 180000 }, async () => {
  const j = (method, p, body, tok) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const { session_id: sid, token } = await (await j('POST', '/sessions', { door: 'D2' })).json();
  const ev = openEvents(sid, token);
  const purpose = { type: 'commercial', subtype: 'Business centre' }, budget = { tier: 1, magnitude: 45, unsure: false };
  await j('PATCH', `/sessions/${sid}/brief`, { schema: 'brief.v1', client_rev: 1, door: 'D2', purpose, budget }, token);
  const form = new FormData();
  form.append('file', new Blob([photo], { type: 'image/jpeg' }), 'p.jpg');
  const up = await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: { authorization: 'Bearer ' + token }, body: form });
  assert.equal(up.status, 202);
  const pid = (await up.json()).photo_id;

  // the ideas start with the photo, before any other answer
  assert.ok(await ev.until(() => ev.of('reel_ready').length === 4), 'four ideas arrived');
  assert.deepEqual(ws.stats.bodies.map((b) => [b.resolution, b.mode]), Array(4).fill(['1k', 'quality']));
  const planned = ev.of('reel_planned').at(-1).data.items;
  assert.deepEqual(planned.map((i) => i.style).sort(), ['contemporary', 'minimalist', 'modern', 'premium'], 'one idea per design card: what "Our choice" is matched on');
  const snap = await (await j('GET', `/sessions/${sid}`, undefined, token)).json();
  assert.ok(snap.reel.items.every((i) => i.style && i.url && !i.preview), 'a reload gets the same');

  const asked = performance.now();
  await j('PATCH', `/sessions/${sid}/brief`, {
    schema: 'brief.v1', client_rev: 2, door: 'D2', stage: 'review', start_finals: true, photo_id: pid, purpose, budget,
    floors: { value: 4, confirmed: true }, scope: { mode: 'all' }, remove: [], systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }], notes: '', avoid: [],
  }, token);
  assert.ok(await ev.until(() => ev.of('final_ready').length === 4), 'four designs arrived');
  const waited = (Math.max(...ev.of('final_ready').map((e) => e.at)) - asked) / 1000;
  assert.ok(waited >= 2 && waited < 20, `the designs waited for the check's limit, not for its 30 s answer: ${waited.toFixed(1)} s`);
  assert.ok(ev.of('final_ready').every((e) => !e.data.preview), 'shown as designs, not as drafts');

  const designs = ws.stats.bodies.slice(4);
  assert.deepEqual(designs.map((b) => [b.resolution, b.mode]), Array(4).fill(['2k', 'quality']));
  assert.equal(fake.stats.bfl.submissions, 0, 'nothing went to BFL while WaveSpeed answered');

  const before_ = ws.stats.submissions;
  assert.equal((await j('POST', `/sessions/${sid}/hd`, { variant: 'modern' }, token)).status, 202);
  assert.ok(await ev.until(() => ev.of('hd_ready').length === 1), 'the download is ready');
  const hd = ev.of('hd_ready')[0].data.url;
  const meta = await sharp(Buffer.from(await (await fetch(new URL(hd, base))).arrayBuffer())).metadata();
  const mp = (meta.width * meta.height) / 1e6;
  assert.ok(mp > 1.9 && mp <= 2, `the download is the 2 MP design itself: ${meta.width}x${meta.height}`);
  assert.equal(ws.stats.submissions, before_, 'no second render');
  ev.close();
});

test('WaveSpeed refuses: BFL draws the same designs on a 1.5 MP canvas', async () => {
  const sizes = [];
  const { renderOnPhoto } = await import('../src/pipeline/render.js');
  const { promptSpecs } = await import('./helpers/prompt-cases.js');
  const { cat, finals, brief } = promptSpecs();
  const rt = {
    catalogue: async () => cat, swatch: async () => null, media: { get: async () => photo },
    bfl: { enabled: true, generate: async (_path, _prompt, _refs, resolution) => { sizes.push(['bfl is asked', resolution]); return photo; } },
    wavespeed: { enabled: true, model: 'black-forest-labs/flux-3.1-image', generate: async () => { throw new RenderError('wavespeed_unavailable', 'boom'); } },
    gemini: { enabled: false },
    viaBroker: async (_q, fn) => fn({}),
    vision: {
      run: async (name, args) => {
        sizes.push([name, args.resolution]);
        const [W, H] = canvasSize(1600, 1200, args.resolution);
        return name === 'prepareRender' ? { W, H, w: 1600, h: 1200, share: 1, canvasJpeg: photo, scope: { mode: 'all' } }
          : { ncc: 0.9, got: 'ok', display: photo, full: photo, alphaPng: photo, W, H };
      },
    },
  };
  const res = await renderOnPhoto(rt, { sess: { _id: 'abcdef123456', photo: { photo_id: 'p' } }, inputs: {}, brief, spec: finals.modern, path: '/v1/flux-3.1-image', resolution: env('FINAL_RESOLUTION'),
    stepResolution: { wavespeed: env('WAVESPEED_FINAL_RESOLUTION') }, strictChecks: false, tag: 'final abcdef12 modern' });
  assert.deepEqual(sizes, [['prepareRender', '2MP'], ['prepareRender', '1.5MP'], ['bfl is asked', 'match_input'], ['finishRender', '1.5MP']]);
  assert.deepEqual([res.preview, res.resolution, res.W * res.H <= 1.5e6], [false, '1.5MP', true]);
});
