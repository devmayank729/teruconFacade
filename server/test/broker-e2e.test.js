// The render broker end to end (v3 plan, Phase 1), BROKER=1 with the fake providers. The fake BFL account allows 3 active tasks
// while the broker allows 6, so BFL really answers 429 several times: the jobs must be put back in line, not fail, and every
// idea and design still arrives, with no `bfl_busy`, nothing moved to Klein, and the page told where it stands in line.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { brokerFromEnv, watchPriorityOrder } from '../src/broker.js';
import { env } from '../src/config.js';
import { bflPriceUsd } from '../src/pricing.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fake, app, base, rt, watch;

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.05, seed: 3, bflLimit: 3 });
  Object.assign(process.env, fake.env(), {
    SIGNING_KEY: 'broker-e2e-signing-key-0123456789ab', ADMIN_TOKEN: 'broker-e2e-admin-token-0123456789', RATE_LIMIT: '0',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-broker-e2e-')), TERUCON_VISION_THREADS: '1',
    BROKER: '1', BFL_MAX_CONCURRENT: '6', BFL_MIN_CONCURRENT: '2',
  });
  for (const k of ['MONGO_URI', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) delete process.env[k];
  const { start } = await import('../src/server.js');
  const { Runtime } = await import('../src/runtime.js');
  const { MemoryStore } = await import('../src/store/memory.js');
  const store = new MemoryStore();
  const runtime = new Runtime({ store, broker: brokerFromEnv({ store, bflWarmupS: 0 }) });
  app = await start({ port: 0, settings: false, background: false, runtime });
  base = `http://127.0.0.1:${app.port}`;
  rt = app.rt;
  watch = watchPriorityOrder(rt.broker);
});
after(async () => { await app.close(); await fake.close(); });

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
          else if (line.startsWith('data: ')) { try { events.push({ name, data: JSON.parse(line.slice(6)) }); } catch { /* keep-alive */ } }
        }
      }
    } catch { /* aborted */ }
  })();
  const until = async (pred, ms = 90000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { if (pred(events)) return true; await sleep(50); }
    return false;
  };
  return { events, until, close: () => ac.abort() };
}

async function visitor() {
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
  assert.ok(await ev.until((e) => e.some((x) => x.name === 'photo_read')), 'the photo was read');
  const brief = {
    schema: 'brief.v1', client_rev: 2, door: 'D2', stage: 'review', start_finals: true, photo_id: pid, purpose, budget,
    floors: { value: 4, confirmed: true }, scope: { mode: 'floors', floors: [1, 2, 3], zones: [], mask_id: null }, remove: ['vehicles'],
    systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }], notes: '', avoid: [],
  };
  assert.equal((await j('PATCH', `/sessions/${sid}/brief`, brief, token)).status, 200);
  return { sid, token, ev };
}

test('BROKER=1: BFL answers 429, the broker requeues, and every idea and design still arrives', { timeout: 180000 }, async () => {
  assert.ok(rt.broker, 'the runtime has a steady-state broker');
  assert.equal(rt.renders.limit, 512, 'the render pool is 512 with the broker on (its default)');
  const people = await Promise.all([visitor(), visitor()]);
  for (const p of people) {
    const ok = await p.ev.until((e) => e.filter((x) => x.name === 'reel_ready').length >= 4 && e.filter((x) => x.name === 'final_ready').length >= 4);
    assert.ok(ok, `session ${p.sid.slice(0, 8)} got 4 ideas and 4 designs; saw ${[...new Set(p.ev.events.map((x) => x.name))].join(',')}`);
  }
  await Promise.race([rt.renders.onIdle(), sleep(20000)]);

  const bflFake = fake.stats.bfl;
  assert.ok(bflFake.http429 > 0, `the fake BFL did answer 429 (${bflFake.http429}), so the requeue path ran`);
  const st = rt.broker.stats();
  assert.ok(st.lanes.bfl.busy > 0, 'the broker saw the busy answers');
  assert.ok(st.lanes.bfl.effective_limit < 6, 'and lowered its limit');
  assert.equal(rt.bfl.snapshot().busy_giveups, 0, 'no call gave up as bfl_busy');
  assert.equal(rt.bfl.snapshot().failed.bfl_busy, undefined);
  assert.equal(st.priority_violations, 0);
  assert.deepEqual(watch.violations, [], 'independent check: no P1+ started while a P0 waited');

  const rows = await rt.store.listGenerations({ limit: 1000, slim: true });
  const reels = rows.filter((g) => g.kind === 'reel');
  assert.equal(reels.filter((g) => ['ready', 'preview'].includes(g.status)).length, 8);
  assert.equal(reels.filter((g) => /klein|gemini/i.test(`${g.provider || ''} ${g.model || ''}`)).length, 0, 'no idea moved to Klein or Gemini');
  assert.ok(rows.every((g) => !(g.calls || []).some((c) => ['bfl_busy', 'lane_timeout', 'session_budget'].includes(c.outcome))));
  // The generation log keeps its meaning with the broker on: queued -> run_started_at is the wait, the rest is run time.
  const done = rows.filter((g) => g.run_started_at);
  assert.ok(done.length > 0, 'records know when they got a slot');
  for (const g of done) {
    assert.ok(g.broker_wait_s >= 0 && g.provider_s > 0, `broker fields on ${g.kind}: ${JSON.stringify({ w: g.broker_wait_s, p: g.provider_s, u: g.usd_est })}`);
    assert.ok(g.run_s <= g.total_s + 0.01);
    // The estimate uses BFL's price list for the model in use (the default is FLUX 3.1 Quality since the migration; FLUX 3 was an idea
    // at $0.048 and a design at $0.10): an idea is one 1k image; a design is a 1408 x 1056 canvas (1.5 MP on BFL since D11) once per attempt.
    // 429s are refunded, so they never add to it.
    const idea = bflPriceUsd(env('BFL_REEL_PATH'), env('REEL_RESOLUTION')), design = bflPriceUsd(env('BFL_FINAL_PATH'), 'match_input', (1408 * 1056) / 1e6);
    if (g.kind === 'reel') assert.equal(g.usd_est, idea, 'an idea costs one 1k image');
    if (g.kind === 'final') assert.ok([1, 2, 3].some((n) => Math.abs(g.usd_est - n * design) < 0.0005), `a design costs ${design} per attempt, got ${g.usd_est}`);
  }
  const per = rt.broker.sessionStats();
  for (const p of people) assert.ok(per[p.sid] && per[p.sid].picks > 0);
  assert.equal(Object.values(per).reduce((a, s) => a + s.busy_429, 0), st.lanes.bfl.busy);
});

test('BROKER=1: waiting renders are announced as render_queue, and cleared when they start', async () => {
  const [a, b] = await Promise.all([visitor(), visitor()]);
  const both = [a, b];
  for (const p of both) await p.ev.until((e) => e.filter((x) => x.name === 'final_ready').length >= 4);
  const queued = both.flatMap((p) => p.ev.events.filter((x) => x.name === 'render_queue'));
  assert.ok(queued.length > 0, 'at least one session was told it was in line');
  const withItems = queued.filter((x) => x.data.items.length);
  assert.ok(withItems.length > 0, 'some notice listed waiting renders');
  for (const x of withItems) for (const it of x.data.items) {
    assert.ok(['reel', 'final', 'hd'].includes(it.kind) && Number.isInteger(it.ahead) && it.ahead >= 0 && it.eta_s >= 5, JSON.stringify(it));
  }
  for (const p of both) {
    const mine = p.ev.events.filter((x) => x.name === 'render_queue');
    if (mine.some((x) => x.data.items.length)) assert.deepEqual(mine[mine.length - 1].data.items, [], 'the last notice is the all-clear');
  }
  await Promise.race([rt.renders.onIdle(), sleep(20000)]);
  const gaps = both.map((p) => p.ev.events.filter((x) => x.name === 'render_queue').length);
  assert.ok(gaps.every((n) => n < 40), `throttled (${gaps.join(', ')} notices)`);
});

test('/health?deep=1 shows the broker for the admin, and the admin overview too', async () => {
  const h = await (await fetch(`${base}/health?deep=1`, { headers: { authorization: 'Bearer ' + process.env.ADMIN_TOKEN } })).json();
  assert.ok(h.broker && h.broker.lanes.bfl.limit === 6, JSON.stringify(h.broker));
  assert.equal(h.broker.lanes.bfl.in_flight >= 0, true);
  assert.deepEqual(Object.keys(h.broker.lanes).sort(), ['bfl', 'gemini', 'wavespeed']);
  const o = await (await fetch(`${base}/admin/api/overview`, { headers: { authorization: 'Bearer ' + process.env.ADMIN_TOKEN } })).json();
  assert.ok(o.server.broker && o.server.broker.lanes.bfl.limit === 6);
});

test('the broker is on when BROKER is not set, with the 512-slot render pool', async () => {
  const { Runtime } = await import('../src/runtime.js');
  const prev = process.env.BROKER;
  delete process.env.BROKER;
  try {
    const on = new Runtime({ store: rt.store, media: rt.media, bfl: rt.bfl, gemini: rt.gemini, vision: rt.vision });
    assert.ok(on.broker, 'on by default since the Phase 1 gate');
    assert.equal(on.renders.limit, 512);
    assert.equal(on.broker.stats().lanes.bfl.effective_limit, 2, 'startup uses BFL_MIN_CONCURRENT');
    on.broker.close();
  } finally { if (prev === undefined) delete process.env.BROKER; else process.env.BROKER = prev; }
});

test('BROKER=0 builds no broker and keeps the 64-slot render pool', async () => {
  const { Runtime } = await import('../src/runtime.js');
  const prev = process.env.BROKER;
  process.env.BROKER = '0';
  try {
    const off = new Runtime({ store: rt.store, media: rt.media, bfl: rt.bfl, gemini: rt.gemini, vision: rt.vision });
    assert.equal(off.broker, null);
    assert.equal(off.renders.limit, 64);
    // viaBroker is then just the call: onStart (the page's status write) runs first, false drops the job.
    const order = [];
    assert.equal(await off.viaBroker({ lane: 'bfl', onStart: () => { order.push('start'); } }, async (m) => { order.push(`call ${m}`); return 'x'; }), 'x');
    assert.deepEqual(order, ['start', 'call undefined']);
    await assert.rejects(off.viaBroker({ lane: 'bfl', onStart: () => false }, async () => 'no'), (e) => e.stale === true);
  } finally { if (prev === undefined) delete process.env.BROKER; else process.env.BROKER = prev; }
});
