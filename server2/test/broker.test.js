// The render broker (v3 plan, Phase 1): ordering, fairness, caps, stale jobs, 429 requeue, cost cap, time-outs, ETA.
// All on a virtual clock: a provider call "takes" `clock.sleep(s)` seconds and the test moves time by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderBroker, PRIORITY, LaneBusy, watchPriorityOrder } from '../src/broker.js';
import { BrokerReject, StaleJob } from '../src/errors.js';
import { VirtualClock } from './helpers/virtual-clock.js';

/** A broker on a virtual clock. `random` is fixed so back-off jitter is 0.85 + 0.5 x 0.4 = 1.05. */
function setup(cfg = {}, lane = {}) {
  const clock = new VirtualClock();
  const broker = new RenderBroker({
    lanes: { bfl: { limit: 2, min: 1, ...lane } }, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, random: () => 0.5, ...cfg,
  });
  const order = []; // the order jobs were picked
  broker.on('pick', (e) => order.push(e.item));
  return { clock, broker, order };
}

const job = (broker, o, fn) => broker.run({ lane: 'bfl', sid: 'a', priority: 1, kind: 'reel', ...o }, fn);
/** The outcome of a promise, captured at once: a job that is rejected while the test is still moving the clock must not count as unhandled. */
const settled = (p) => p.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
/** A provider call that takes `s` virtual seconds and returns its own name. */
const takes = (clock, s, value = 'ok') => async () => { await clock.sleep(s); return value; };

test('concurrent start hooks reserve the session budget before either provider call', async () => {
  const { broker } = setup({ sessionMaxUsd: 0.1 });
  let release;
  const hook = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const first = job(broker, { estUsd: 0.06, onStart: () => hook }, async () => { calls++; });
  const second = settled(job(broker, { estUsd: 0.06, onStart: () => hook }, async () => { calls++; }));
  const result = await second;
  assert.equal(result.error.code, 'session_budget');
  release(true);
  await first;
  assert.equal(calls, 1);
  assert.equal(broker.spent('a'), 0.06);
});

test('a failed start hook releases its reserved budget', async () => {
  const { broker } = setup({ sessionMaxUsd: 0.1 });
  const result = await settled(job(broker, { estUsd: 0.06, onStart: () => false }, async () => {}));
  assert.ok(result.error instanceof StaleJob);
  assert.equal(broker.spent('a'), 0);
  await job(broker, { estUsd: 0.1 }, async () => {});
  assert.equal(broker.spent('a'), 0.1);
});

test('a job runs at once when a slot is free, and its meta says how long it waited and ran', async () => {
  const { clock, broker } = setup();
  const meta = {};
  const p = job(broker, { item: 'x', meta }, takes(clock, 5, 'done'));
  await clock.advance(5);
  assert.equal(await p, 'done');
  assert.equal(meta.wait_s, 0);
  assert.equal(meta.run_s, 5);
  assert.equal(meta.requeues, 0);
});

test('no more than `limit` jobs are in a lane at once', async () => {
  const { clock, broker } = setup();
  let now = 0, peak = 0;
  const run = async () => { peak = Math.max(peak, ++now); await clock.sleep(10); now--; };
  const all = [1, 2, 3, 4, 5].map((i) => job(broker, { item: `j${i}`, sid: `s${i}` }, run));
  await clock.advance(1);
  assert.equal(broker.stats().lanes.bfl.in_flight, 2);
  assert.equal(broker.stats().lanes.bfl.queued_total, 3);
  await clock.advance(60);
  await Promise.all(all);
  assert.equal(peak, 2);
});

test('P0 blocks higher numbers: a waiting first idea starts before earlier-queued later work', async () => {
  const { clock, broker, order } = setup();
  const w = watchPriorityOrder(broker);
  const all = [
    job(broker, { item: 'busy1', sid: 'x', priority: 1 }, takes(clock, 10)),
    job(broker, { item: 'busy2', sid: 'y', priority: 1 }, takes(clock, 10)),
    job(broker, { item: 'late-p1', sid: 'z', priority: 1 }, takes(clock, 10)), // queued first ...
    job(broker, { item: 'final', sid: 'z', priority: 2 }, takes(clock, 10)),
    job(broker, { item: 'first', sid: 'q', priority: 0 }, takes(clock, 10)), // ... then a first idea arrives
  ];
  await clock.advance(1);
  assert.deepEqual(order, ['busy1', 'busy2']);
  await clock.advance(10); // two slots free: the first idea goes first, then the P1
  assert.deepEqual(order.slice(2), ['first', 'late-p1']);
  await clock.advance(60);
  await Promise.all(all);
  assert.deepEqual(order.slice(4), ['final']);
  assert.deepEqual(w.violations, []);
  assert.equal(broker.stats().priority_violations, 0);
});

test('a P0 job waiting out a 429 still holds back the higher numbers', async () => {
  const { clock, broker, order } = setup({}, { limit: 3 });
  const w = watchPriorityOrder(broker);
  let tries = 0;
  const first = job(broker, { item: 'first', priority: 0, sid: 'a' }, async () => { if (++tries === 1) throw new LaneBusy(5); await clock.sleep(1); return 'ok'; });
  await clock.advance(0.1); // first is in back-off now (about 5 s)
  const later = job(broker, { item: 'later', priority: 1, sid: 'b' }, takes(clock, 1));
  await clock.advance(3);
  assert.deepEqual(order, ['first'], 'the P1 job must not start while the first idea waits out its back-off');
  await clock.advance(10);
  assert.equal(await first, 'ok');
  await later;
  assert.deepEqual(order, ['first', 'first', 'later']);
  assert.deepEqual(w.violations, []);
});

test('inside one priority the session with the fewest jobs in flight goes first, then the longest waiting', async () => {
  const { clock, broker, order } = setup({}, { limit: 3 });
  const all = [
    job(broker, { item: 'a1', sid: 'A' }, takes(clock, 10)),
    job(broker, { item: 'a2', sid: 'A' }, takes(clock, 10)),
    job(broker, { item: 'b0', sid: 'B', priority: 5 }, takes(clock, 30)), // fills the third slot
  ];
  await clock.advance(1);
  all.push(job(broker, { item: 'a3', sid: 'A' }, takes(clock, 1))); // A queues first ...
  await clock.advance(1);
  all.push(job(broker, { item: 'c1', sid: 'C' }, takes(clock, 1))); // ... C arrives later but has nothing in flight
  await clock.advance(1);
  await clock.advance(9); // A's two jobs finish
  assert.deepEqual(order.slice(3, 5), ['c1', 'a3'], 'C (0 in flight) before A (2 in flight... then 0 after they ended): fewest first');
  await clock.advance(60);
  await Promise.all(all);
});

test('ties in fairness go to the job that has waited longest', async () => {
  const { clock, broker, order } = setup({}, { limit: 1 });
  const all = [job(broker, { item: 'run', sid: 'R' }, takes(clock, 10))];
  await clock.advance(1);
  all.push(job(broker, { item: 'old', sid: 'A' }, takes(clock, 1)));
  await clock.advance(1);
  all.push(job(broker, { item: 'new', sid: 'B' }, takes(clock, 1)));
  await clock.advance(30);
  await Promise.all(all);
  assert.deepEqual(order, ['run', 'old', 'new']);
});

test('a session at its cap does not hold others back while they wait, and the cap does not apply to priority 0 and 1', async () => {
  const { clock, broker, order } = setup({ perSessionMax: 2 }, { limit: 3 });
  const all = [];
  for (let i = 1; i <= 3; i++) all.push(job(broker, { item: `hold${i}`, sid: 'H' }, takes(clock, 10))); // the lane is full for 10 s
  for (let i = 1; i <= 4; i++) all.push(job(broker, { item: `fin${i}`, sid: 'A', priority: 2 }, takes(clock, 10)));
  all.push(job(broker, { item: 'more', sid: 'B', priority: 3 }, takes(clock, 10))); // a higher number than A's capped finals, and it still runs
  for (let i = 1; i <= 3; i++) all.push(job(broker, { item: `idea${i}`, sid: 'A', priority: 1 }, takes(clock, 10))); // not capped
  await clock.advance(1);
  assert.deepEqual(order, ['hold1', 'hold2', 'hold3']);
  await clock.advance(10);
  // P1 first (never capped); the three slots go to A's three ideas.
  assert.deepEqual(order.slice(3), ['idea1', 'idea2', 'idea3']);
  await clock.advance(10);
  // A still holds two slots when the first idea ends, so it is capped and B's later "more" gets that slot; A's designs follow as its slots free.
  assert.deepEqual(order.slice(6), ['more', 'fin1', 'fin2']);
  await clock.advance(10);
  assert.deepEqual(order.slice(9), ['fin3', 'fin4']);
  await clock.advance(60);
  await Promise.all(all);
  assert.equal(broker.stats().priority_violations, 0, 'passing over a capped session is not a priority violation');
});

test('the cap is lifted when nobody else is waiting: an idle lane never holds a session\'s designs behind its own "More ideas"', async () => {
  const { clock, broker, order } = setup({ perSessionMax: 2 }, { limit: 6 });
  const all = [];
  for (let i = 1; i <= 4; i++) all.push(job(broker, { item: `more${i}`, sid: 'A', priority: 3 }, takes(clock, 10)));
  await clock.advance(1);
  assert.deepEqual(order, ['more1', 'more2', 'more3', 'more4'], 'a lone session may use the free slots');
  for (let i = 1; i <= 2; i++) all.push(job(broker, { item: `fin${i}`, sid: 'A', priority: 2 }, takes(clock, 10)));
  await clock.advance(1);
  assert.deepEqual(order.slice(4), ['fin1', 'fin2'], 'its designs start at once next to its own "More ideas" while slots are free');
  assert.equal(broker.stats().lanes.bfl.in_flight, 6);
  await clock.advance(60);
  await Promise.all(all);
});

test('a stale job is dropped without calling the provider, and its slot goes to the next job', async () => {
  const { clock, broker, order } = setup({}, { limit: 1 });
  let called = 0;
  const w = watchPriorityOrder(broker);
  const blocker = job(broker, { item: 'blocker' }, takes(clock, 10));
  const gone = settled(job(broker, { item: 'gone', stale: async () => true }, async () => { called++; }));
  const next = job(broker, { item: 'next', sid: 'b' }, takes(clock, 1));
  await clock.advance(10);
  const g = await gone;
  assert.ok(!g.ok && g.error instanceof StaleJob && g.error.stale === true);
  await clock.advance(5);
  assert.equal(await next, 'ok');
  assert.equal(called, 0);
  assert.equal(await blocker, 'ok');
  assert.equal(broker.stats().lanes.bfl.stale, 1);
  assert.deepEqual(w.violations, []);
  assert.deepEqual(order, ['blocker', 'gone', 'next']);
});

test('onStart runs once per job, after stale() says no, and false from it drops the job', async () => {
  const { clock, broker } = setup();
  const log = [];
  const p = job(broker, { item: 'a', stale: () => { log.push('stale'); return false; }, onStart: () => { log.push('start'); } }, async () => { log.push('fn'); });
  await clock.advance(1);
  await p;
  assert.deepEqual(log, ['stale', 'start', 'fn']);
  let ran = false;
  const dropped = settled(job(broker, { item: 'b', onStart: () => false }, async () => { ran = true; }));
  await clock.advance(1);
  assert.ok((await dropped).error instanceof StaleJob);
  assert.equal(ran, false);
  assert.equal(broker.stats().lanes.bfl.in_flight, 0, 'the slot was freed');
});

test('a 429 puts the job back in line without failing it; stale() runs again, onStart does not', async () => {
  const { clock, broker } = setup({}, { limit: 4, min: 2 });
  const calls = [];
  let n = 0;
  const meta = {};
  const p = job(broker, {
    item: 'r', meta, stale: () => { calls.push('stale'); return false; }, onStart: () => { calls.push('start'); },
  }, async () => { calls.push('fn'); if (++n <= 2) throw new LaneBusy(2); await clock.sleep(3); return 'ok'; });
  await clock.advance(60);
  assert.equal(await p, 'ok');
  assert.deepEqual(calls, ['stale', 'start', 'fn', 'stale', 'fn', 'stale', 'fn']);
  assert.equal(meta.requeues, 2);
  assert.ok(meta.wait_s >= 4, `waited out two back-offs of 2+ s each, got ${meta.wait_s}`);
  assert.equal(meta.run_s, 3, 'run_s is the last provider call only');
  assert.equal(broker.stats().lanes.bfl.busy, 2);
});

test('a 429 lowers the limit to inFlight - 1 (not under the minimum), for 60 s, then +1 per 10 successes', async () => {
  const { clock, broker } = setup({ recoverEvery: 10 }, { limit: 6, min: 3 });
  let first = true;
  // Five jobs in flight; one of them gets a 429.
  const all = [1, 2, 3, 4, 5].map((i) => job(broker, { item: `j${i}`, sid: `s${i}` }, async () => {
    await clock.sleep(2);
    if (i === 1 && first) { first = false; throw new LaneBusy(1); }
    return 'ok';
  }));
  await clock.advance(1);
  assert.equal(broker.stats().lanes.bfl.in_flight, 5);
  await clock.advance(1.5); // the 429 arrives with 5 in flight
  let st = broker.stats().lanes.bfl;
  assert.equal(st.effective_limit, 4, 'inFlight (5) - 1');
  assert.ok(st.hold_s_left > 55);
  assert.equal(st.busy_429_last_hour, 1);
  await clock.advance(30);
  await Promise.all(all);
  // Within the 60 s hold, successes do not raise it.
  const more = [];
  for (let i = 0; i < 12; i++) more.push(job(broker, { item: `m${i}`, sid: `m${i}` }, takes(clock, 1)));
  await clock.advance(20);
  await Promise.all(more);
  assert.equal(broker.stats().lanes.bfl.effective_limit, 4, 'still held');
  await clock.advance(30); // the hold is over
  const after = [];
  for (let i = 0; i < 10; i++) after.push(job(broker, { item: `r${i}`, sid: `r${i}` }, takes(clock, 1)));
  await clock.advance(30);
  await Promise.all(after);
  assert.equal(broker.stats().lanes.bfl.effective_limit, 5, '10 successes after the hold: +1');
  const more2 = [];
  for (let i = 0; i < 10; i++) more2.push(job(broker, { item: `z${i}`, sid: `z${i}` }, takes(clock, 1)));
  await clock.advance(30);
  await Promise.all(more2);
  assert.equal(broker.stats().lanes.bfl.effective_limit, 6, 'and back to the full limit');
  await clock.advance(1);
});

test('a burst of 429s sent under the same limit lowers it once; the limit never goes below the minimum', async () => {
  const { clock, broker } = setup({}, { limit: 6, min: 4 });
  const all = [1, 2, 3, 4, 5, 6].map((i) => job(broker, { item: `j${i}`, sid: `s${i}` }, async () => { await clock.sleep(1); throw new LaneBusy(1); }).catch(() => {}));
  await clock.advance(1.2);
  assert.equal(broker.stats().lanes.bfl.effective_limit, 5, 'six in flight, six 429s: 6 - 1 once, not 6 - 6');
  await clock.advance(1);
  assert.ok(broker.stats().lanes.bfl.effective_limit >= 4);
  broker.close();
  await Promise.all(all);
});

test('the dollar estimate keeps its fractions of a cent', async () => {
  const { clock, broker } = setup();
  const meta = {};
  const p = job(broker, { item: 'k', estUsd: 0.009, sid: 'K', meta }, takes(clock, 1));
  await clock.advance(2);
  await p;
  assert.equal(meta.usd_est, 0.009);
  assert.equal(broker.sessionStats().K.spent_usd, 0.009);
});

test('a 429 is refunded: it does not count toward the session budget', async () => {
  const { clock, broker } = setup({ sessionMaxUsd: 0.15 });
  let n = 0;
  const p = job(broker, { item: 'a', estUsd: 0.1, sid: 'S' }, async () => { if (++n === 1) throw new LaneBusy(1); return 'ok'; });
  await clock.advance(10);
  assert.equal(await p, 'ok');
  assert.equal(broker.spent('S'), 0.1, 'charged once, not twice');
});

test('the cost cap rejects with session_budget, before onStart and without calling the provider', async () => {
  const { clock, broker } = setup({ sessionMaxUsd: 0.15 });
  let ran = 0, started = 0;
  const a = job(broker, { item: 'a', estUsd: 0.1, sid: 'S' }, async () => { ran++; });
  await clock.advance(1);
  await a;
  const b = settled(job(broker, { item: 'b', estUsd: 0.1, sid: 'S', onStart: () => { started++; } }, async () => { ran++; }));
  await clock.advance(1);
  const rb = await b;
  assert.ok(!rb.ok && rb.error instanceof BrokerReject && rb.error.code === 'session_budget');
  assert.equal(ran, 1);
  assert.equal(started, 0);
  const other = job(broker, { item: 'c', estUsd: 0.1, sid: 'T' }, async () => { ran++; }); // another session is not affected
  await clock.advance(1);
  await other;
  assert.equal(ran, 2);
  const m = {};
  const d = settled(job(broker, { item: 'd', estUsd: 0.1, sid: 'S', meta: m }, async () => {}));
  await clock.advance(1);
  assert.ok(!(await d).ok);
  assert.equal(m.usd_est, 0);
  assert.equal(broker.stats().lanes.bfl.rejected, 2);
});

test('a job that waits longer than maxWaitS is rejected with lane_timeout and the lane moves on', async () => {
  const { clock, broker, order } = setup({ maxWaitS: 30 }, { limit: 1 });
  const blocker = job(broker, { item: 'blocker' }, takes(clock, 100));
  const waiting = settled(job(broker, { item: 'waiting', sid: 'b', priority: 0 }, takes(clock, 1)));
  const behind = settled(job(broker, { item: 'behind', sid: 'c', priority: 1 }, takes(clock, 1)));
  await clock.advance(31);
  const rw = await waiting;
  assert.ok(!rw.ok && rw.error instanceof BrokerReject && rw.error.code === 'lane_timeout');
  assert.equal((await behind).error.code, 'lane_timeout');
  await clock.advance(100);
  await blocker;
  assert.deepEqual(order, ['blocker']);
});

test('BFL_P0_RESERVE: priority >= 1 cannot take the last R free slots, priority 0 can', async () => {
  const { clock, broker, order } = setup({}, { limit: 4, reserve: 2 });
  const all = [];
  for (let i = 1; i <= 4; i++) all.push(job(broker, { item: `p1-${i}`, sid: `s${i}`, priority: 1 }, takes(clock, 10)));
  await clock.advance(1);
  assert.deepEqual(order, ['p1-1', 'p1-2'], 'two slots held back for first ideas');
  all.push(job(broker, { item: 'first', sid: 'q', priority: 0 }, takes(clock, 10)));
  await clock.advance(1);
  assert.deepEqual(order.slice(2), ['first']);
  await clock.advance(60);
  await Promise.all(all);
  assert.equal(order.length, 5);
});

test('position and ETA: etaS = ceil((ahead + 1) / effectiveLimit) x average run time of that kind', async () => {
  const { clock, broker } = setup({}, { limit: 2 });
  // Teach it that "reel" calls take 10 s.
  const taught = [job(broker, { item: 't1', kind: 'reel', sid: 't' }, takes(clock, 10)), job(broker, { item: 't2', kind: 'reel', sid: 't' }, takes(clock, 10))];
  await clock.advance(10);
  await Promise.all(taught);
  const all = [
    settled(job(broker, { item: 'r1', sid: 'x' }, takes(clock, 100))),
    settled(job(broker, { item: 'r2', sid: 'y' }, takes(clock, 100))),
  ];
  for (let i = 1; i <= 5; i++) all.push(settled(job(broker, { item: `w${i}`, sid: 'W', priority: 1 }, takes(clock, 100))));
  all.push(settled(job(broker, { item: 'mine', sid: 'ME', priority: 1, kind: 'reel' }, takes(clock, 100))));
  await clock.advance(1);
  const pos = broker.position('ME');
  assert.equal(pos.length, 1);
  assert.equal(pos[0].ahead, 5, 'five jobs of the same priority queued before it (and W has them first by arrival)');
  assert.equal(pos[0].eta_s, Math.ceil(6 / 2) * 10);
  assert.equal(broker.etaS('bfl', 'reel', 0), 10);
  assert.deepEqual(broker.position('nobody'), []);
  broker.close(); // the five waiting jobs are rejected; the two in flight finish when their time is up
  await clock.advance(200);
  await Promise.all(all);
});

test('429s are counted per session', async () => {
  const { clock, broker } = setup({}, { limit: 4, min: 1 });
  let a = 0, b = 0;
  const pa = job(broker, { item: 'a', sid: 'SA' }, async () => { if (++a <= 2) throw new LaneBusy(1); return 'ok'; });
  const pb = job(broker, { item: 'b', sid: 'SB' }, async () => { if (++b <= 1) throw new LaneBusy(1); return 'ok'; });
  const pc = job(broker, { item: 'c', sid: 'SC' }, async () => 'ok');
  await clock.advance(60);
  await Promise.all([pa, pb, pc]);
  const s = broker.sessionStats();
  assert.equal(s.SA.busy_429, 2);
  assert.equal(s.SB.busy_429, 1);
  assert.equal(s.SC.busy_429, 0);
});

test('a provider error (not a 429) fails the call once and frees the slot', async () => {
  const { clock, broker } = setup({}, { limit: 1 });
  const bad = settled(job(broker, { item: 'bad' }, async () => { throw Object.assign(new Error('boom'), { code: 'bfl_rejected' }); }));
  const next = job(broker, { item: 'next', sid: 'b' }, takes(clock, 1));
  await clock.advance(5);
  assert.match((await bad).error.message, /boom/);
  assert.equal(await next, 'ok');
  assert.equal(broker.stats().lanes.bfl.failed, 1);
});

test('close() rejects what is still in line and refuses new work', async () => {
  const { clock, broker } = setup({}, { limit: 1 });
  const running = job(broker, { item: 'running' }, takes(clock, 5));
  const waiting = settled(job(broker, { item: 'waiting', sid: 'b' }, takes(clock, 5)));
  await clock.advance(1);
  broker.close();
  assert.equal((await waiting).error.code, 'broker_closed');
  await assert.rejects(job(broker, { item: 'late' }, takes(clock, 1)), (e) => e.code === 'broker_closed');
  await clock.advance(10);
  assert.equal(await running, 'ok', 'a call already in flight finishes on its own');
});

test('two lanes do not share slots', async () => {
  const clock = new VirtualClock();
  const broker = new RenderBroker({ lanes: { bfl: { limit: 1 }, gemini: { limit: 1 } }, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const order = [];
  broker.on('pick', (e) => order.push(`${e.lane}:${e.item}`));
  const all = [
    broker.run({ lane: 'bfl', sid: 'a', priority: 1, item: 'b1' }, takes(clock, 10)),
    broker.run({ lane: 'gemini', sid: 'a', priority: 1, item: 'g1' }, takes(clock, 10)),
  ];
  await clock.advance(1);
  assert.deepEqual(order, ['bfl:b1', 'gemini:g1']);
  await clock.advance(10);
  await Promise.all(all);
  assert.throws(() => broker.run({ lane: 'nope', sid: 'a' }, async () => {}), /unknown render lane/);
});

test('PRIORITY has the numbers the plan gives', () => {
  assert.deepEqual({ ...PRIORITY }, { FIRST: 0, SOON: 1, FINAL: 2, MORE: 3, HD: 4, BENCH: 9 });
});
