// The generation log keeps the meaning of wait_s / run_s / total_s with the render broker on (v3 plan, Phase 1): a job starts its
// record the moment it is dispatched and then waits in the broker, so without ran() that wait would be booked as drawing time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { GenLog } from '../src/genlog.js';
import { MemoryStore } from '../src/store/index.js';
import { now } from '../src/util.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function oneRecord(fn) {
  const store = new MemoryStore();
  const gl = new GenLog({ store });
  await gl.track({ kind: 'reel', sid: 's1', item: 'r1' }, fn);
  const [rec] = await store.listGenerations({ limit: 10 });
  return rec;
}

test('without the broker nothing changes: run_s counts from the start, wait_s is the time queued before it', async () => {
  const rec = await oneRecord(async (g) => {
    await g.start({ queued_at: now() - 5 });
    await sleep(60);
    g.call({ provider: 'bfl', model: '/v1/flux-3-image', seconds: 0.05 });
    await g.finish('ready', {});
  });
  assert.ok(rec.wait_s >= 5 && rec.wait_s < 5.5, `wait_s ${rec.wait_s}`);
  assert.ok(rec.run_s >= 0.05 && rec.run_s < 1, `run_s ${rec.run_s}`);
  assert.equal(rec.run_started_at, undefined);
  assert.equal(rec.broker_wait_s, undefined);
  assert.equal(rec.usd_est, undefined);
});

test('with the broker: wait_s runs until the first slot, run_s from it, total_s is unchanged, and the call splits wait from provider time', async () => {
  const queued = now() - 5;
  const rec = await oneRecord(async (g) => {
    await g.start({ queued_at: queued }); // dispatched at once ...
    await sleep(200);                     // ... then 200 ms in line in the broker
    g.ran();
    g.ran();                              // once per record
    await sleep(60);
    g.call({ provider: 'bfl', model: '/v1/flux-3-image', seconds: 0.04, wait_s: 0.2, usd: 0.048 });
    g.call({ provider: 'bfl', model: '/v1/flux-3-image', seconds: 0.03, wait_s: 1.5, usd: 0.07, outcome: 'geometry_drift' });
    await g.finish('ready', {});
  });
  assert.ok(rec.wait_s >= 5.2 && rec.wait_s < 5.6, `wait_s covers the broker wait: ${rec.wait_s}`);
  assert.ok(rec.run_s >= 0.05 && rec.run_s < 0.2, `run_s does not: ${rec.run_s}`);
  assert.ok(rec.total_s >= 5.25 && rec.total_s < 5.8, `total_s ${rec.total_s}`);
  assert.ok(Math.abs(rec.total_s - (rec.wait_s + rec.run_s)) < 0.02, 'wait + run = total');
  assert.equal(rec.broker_wait_s, 1.7);
  assert.equal(rec.provider_s, 0.07);
  assert.equal(rec.usd_est, 0.118);
  assert.deepEqual(rec.calls.map((c) => c.wait_s), [0.2, 1.5]);
  assert.deepEqual(rec.calls.map((c) => c.seconds), [0, 0], 'seconds are provider time, rounded to 0.1 s as before');
});

test('a job that never got a slot (dropped while waiting) keeps the old arithmetic', async () => {
  const rec = await oneRecord(async (g) => {
    await g.start({ queued_at: now() - 3 });
    await sleep(50);
    await g.drop('the photo was replaced while this idea waited for a render slot');
  });
  assert.equal(rec.status, 'dropped');
  assert.ok(rec.wait_s >= 3 && rec.wait_s < 3.5);
  assert.equal(rec.run_started_at, undefined);
  assert.ok(rec.run_s >= 0.04 && rec.run_s < 1);
});
