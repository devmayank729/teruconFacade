// The provider adapters' `busyMode: 'throw'` (v3 plan, Phase 1): a 429 goes back to the broker as LaneBusy at once;
// 5xx and connection errors are still retried inside the adapter; without the option nothing changes.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { LaneBusy, RenderError } from '../src/errors.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
const FULL = '/v1/flux-3-image';
let fake;

before(async () => { fake = await startFakeProviders({ timeScale: 0.02, bflLimit: 1 }); });
after(async () => { await fake.close(); });

const withEnv = async (vars, fn) => {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
const occupy = () => fetch(`${fake.base}${FULL}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'x', images: [photo.toString('base64')], resolution: '1k' }) });

/** A tiny server: `handler(req, res, n)` is called with the request count so far. */
async function server(handler) {
  let n = 0;
  const srv = http.createServer((req, res) => { n++; handler(req, res, n); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, count: () => n, close: () => new Promise((r) => srv.close(r)) };
}

test('BFL, throw mode: a 429 becomes LaneBusy at once, with Retry-After, and is not counted as a failure', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  await withEnv({ BFL_API_KEY: 'k', BFL_BASE: fake.base }, async () => {
    const bfl = new BFL();
    assert.equal((await occupy()).status, 200, 'the one account slot is taken');
    const t0 = Date.now();
    await assert.rejects(() => bfl.generate(FULL, 'p', [photo], '1k', 'auto', 60, 'x', { busyMode: 'throw' }), (e) => e instanceof LaneBusy && e.retryAfterS === 1);
    assert.ok(Date.now() - t0 < 800, `returned at once, not after a back-off sleep (${Date.now() - t0} ms)`);
    const s = bfl.snapshot();
    assert.equal(s.http429, 1);
    assert.equal(s.busy_handed_back, 1);
    assert.deepEqual(s.failed, {}, 'a 429 handed to the broker is not a failed call');
    assert.equal(s.busy_giveups, 0);
  });
});

test('BFL, default mode is unchanged: a 429 is waited out here and the call succeeds once the slot frees', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  await withEnv({ BFL_API_KEY: 'k', BFL_BASE: fake.base }, async () => {
    const bfl = new BFL();
    for (let i = 0; i < 100 && fake.activeBfl() > 0; i++) await new Promise((r) => setTimeout(r, 50)); // the slot from the test above
    assert.equal((await occupy()).status, 200);
    const out = await bfl.generate(FULL, 'p', [photo], '1k', 'auto', 60, 'x');
    assert.ok(out.length > 1000);
    assert.ok(bfl.snapshot().http429 >= 1);
    assert.equal(bfl.snapshot().busy_handed_back, 0);
  });
});

test('BFL, throw mode: 5xx answers are still retried inside the adapter, and running out ends as bfl_unavailable, not bfl_busy', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  const srv = await server((req, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"down"}'); });
  try {
    await withEnv({ BFL_API_KEY: 'k', BFL_BASE: srv.base, BFL_BUSY_WAIT_S: '2' }, async () => {
      const bfl = new BFL();
      await assert.rejects(() => bfl.generate(FULL, 'p', [photo], '1k', 'auto', 60, 'x', { busyMode: 'throw' }), (e) => e instanceof RenderError && e.code === 'bfl_unavailable');
      assert.ok(srv.count() >= 2, `it retried the 5xx here (${srv.count()} requests)`);
      const s = bfl.snapshot();
      assert.equal(s.failed.bfl_unavailable, 1);
      assert.equal(s.busy_giveups, 0);
      assert.equal(s.failed.bfl_busy, undefined);
    });
  } finally { await srv.close(); }
});

test('BFL: the cost BFL returns on submit is counted when present', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  const srv = await server((req, res, n) => {
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(body); };
    if (req.method === 'POST') { req.resume(); return send(200, JSON.stringify({ id: 'a', polling_url: `${srv.base}/poll`, cost: 4.8 })); }
    if (req.url === '/poll') return send(200, JSON.stringify({ status: 'Ready', result: { sample: `${srv.base}/img` } }));
    return send(200, Buffer.from('jpeg-bytes'), 'image/jpeg');
  });
  try {
    await withEnv({ BFL_API_KEY: 'k', BFL_BASE: srv.base }, async () => {
      const bfl = new BFL();
      await bfl.generate(FULL, 'p', [photo], '1k', 'auto', 60, 'x', { busyMode: 'throw' });
      assert.deepEqual(bfl.snapshot().reported_cost, { n: 1, sum: 4.8 });
    });
  } finally { await srv.close(); }
});

test('Gemini, throw mode: a 429 / RESOURCE_EXHAUSTED becomes LaneBusy at once; default mode retries inside the client', async () => {
  const { Gemini, _resetGeminiCaches } = await import('../src/providers/gemini.js');
  const ok = { candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] };
  const srv = await server((req, res, n) => {
    req.resume();
    if (n <= 2) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' }); return res.end('{"error":{"status":"RESOURCE_EXHAUSTED"}}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(ok));
  });
  try {
    await withEnv({ GEMINI_API_KEY: 'k', GEMINI_BASE: srv.base, GEMINI_TEXT_MODEL: 'm1' }, async () => {
      _resetGeminiCaches();
      const g = new Gemini();
      const t0 = Date.now();
      await assert.rejects(() => g.askJson('p', [], { type: 'OBJECT' }, 10, { busyMode: 'throw' }), (e) => e instanceof LaneBusy && e.retryAfterS === 3);
      assert.ok(Date.now() - t0 < 1000, 'no sleeping before handing it back');
      assert.equal(srv.count(), 1);
      // Default mode: the client sleeps and tries again by itself (the second answer is still 429, the third is fine).
      assert.deepEqual(await g.askJson('p', [], { type: 'OBJECT' }, 10), { a: 1 });
      assert.equal(srv.count(), 3);
    });
  } finally { await srv.close(); }
});
