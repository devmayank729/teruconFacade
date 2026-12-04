// A prediction, not a measurement: the load test's arrival pattern replayed on the REAL broker with a virtual clock (N sessions
// starting over 5 s, 4 first-round ideas each, render times 12 +/- 4 s x the latency scale, 22 BFL slots). It compares first-idea
// p90 with the allowance the gate uses at 10 sessions (at 20 the gate has no first-idea limit), in milliseconds, and shows what
// BFL_P0_RESERVE buys. The gate itself is decided by the real load-test runs. PRINT_SIM=1 prints the table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderBroker, watchPriorityOrder } from '../src/broker.js';
import { VirtualClock } from './helpers/virtual-clock.js';

const rng = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const p = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];

async function simulate({ sessions, scale, reserve = 0, seed, limit = 22 }) {
  const clock = new VirtualClock();
  const broker = new RenderBroker({ lanes: { bfl: { limit, min: 8, reserve } }, maxWaitS: 0, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const watch = watchPriorityOrder(broker);
  const rnd = rng(seed);
  const first = [], all = [];
  let peak = 0;
  broker.on('pick', () => { peak = Math.max(peak, broker.stats().lanes.bfl.in_flight); });
  const jobs = [];
  for (let i = 0; i < sessions; i++) {
    const at = (sessions > 1 ? (5 * i) / (sessions - 1) : 0) + 0.5; // the upload, then the ideas are planned and sent to render
    clock.setTimeout(() => {
      const t0 = clock.now();
      for (let k = 0; k < 4; k++) {
        const dur = (12 + (rnd() * 2 - 1) * 4) * scale;
        const run = broker.run({ lane: 'bfl', sid: `s${i}`, priority: k === 0 ? 0 : 1, kind: 'reel', item: `r${k}` }, () => clock.sleep(dur));
        jobs.push(run.then(() => { const d = clock.now() - t0 + 1; all.push(d); if (k === 0) first.push(d); }));
      }
    }, at * 1000);
  }
  await clock.runUntilIdle();
  await Promise.all(jobs);
  first.sort((a, b) => a - b);
  all.sort((a, b) => a - b);
  return { p90: p(first, 0.9), roundOneMedian: p(all, 0.5), roundOneMax: all[all.length - 1], peak, violations: watch.violations.length, counter: broker.stats().priority_violations, jobs: all.length };
}

// Measured first idea of the 1-session load test at each setting (docs/v3): the reference the gate adds its slack to.
const ONE_SESSION_FIRST_IDEA_S = { 1: 8.7, 2.5: 20.8 };

const SEEDS = Array.from({ length: 30 }, (_, i) => i + 1);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[s.length >> 1]; };
async function many(cfg) { return Promise.all(SEEDS.map((seed) => simulate({ ...cfg, seed }))); }

test('whatever the load: never more than 22 in flight, never a P1 start while a P0 waits, every job runs', async () => {
  for (const cfg of [{ sessions: 10, scale: 1 }, { sessions: 20, scale: 1 }, { sessions: 10, scale: 2.5 }, { sessions: 20, scale: 2.5, reserve: 12 }]) {
    for (const r of await many(cfg)) {
      assert.ok(r.peak <= 22, `peak ${r.peak} for ${JSON.stringify(cfg)}`);
      assert.equal(r.violations, 0);
      assert.equal(r.counter, 0);
      assert.equal(r.jobs, cfg.sessions * 4);
    }
  }
});

test('predicted first-idea p90 against the gate allowance (1-session time + one render time + 10 s)', async () => {
  const rows = [];
  for (const [sessions, scale, reserve] of [[10, 1, 0], [20, 1, 0], [10, 2.5, 0], [20, 2.5, 0], [20, 2.5, 8], [20, 2.5, 10], [20, 2.5, 12], [20, 2.5, 14], [20, 2.5, 16]]) {
    const rs = await many({ sessions, scale, reserve });
    const allow = ONE_SESSION_FIRST_IDEA_S[scale] + 12 * scale + 10; // one render time: 12 s at x1, 30 s at x2.5
    const p90s = rs.map((r) => r.p90);
    rows.push({ sessions, scale, reserve, median_p90: median(p90s), worst_p90: Math.max(...p90s), allowance: allow, seeds_over: p90s.filter((x) => x > allow).length, round1_median: median(rs.map((r) => r.roundOneMedian)) });
  }
  if (process.env.PRINT_SIM) console.table(rows.map((r) => ({ ...r, median_p90: Math.round(r.median_p90 * 10) / 10, worst_p90: Math.round(r.worst_p90 * 10) / 10, allowance: Math.round(r.allowance * 10) / 10, round1_median: Math.round(r.round1_median * 10) / 10 })));
  const at = (s, sc, rv) => rows.find((r) => r.sessions === s && r.scale === sc && r.reserve === rv);
  // The standard setting holds with room to spare.
  assert.equal(at(10, 1, 0).seeds_over, 0);
  assert.equal(at(20, 1, 0).seeds_over, 0);
  // BFL_P0_RESERVE does what it is for: first ideas get faster, and the price is slower later ideas.
  assert.ok(at(20, 2.5, 12).median_p90 < at(20, 2.5, 0).median_p90 - 3, 'a reserve of 12 makes first ideas at least 3 s faster at 20 sessions x2.5');
  assert.ok(at(20, 2.5, 12).round1_median > at(20, 2.5, 0).round1_median, 'and the other ideas of round 1 finish later');
  assert.ok(at(20, 2.5, 16).median_p90 <= at(20, 2.5, 8).median_p90);
});
