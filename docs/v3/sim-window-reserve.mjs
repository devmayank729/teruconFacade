// Experiment behind decisions.md D1.3 (not part of the app, no source change): a static BFL_P0_RESERVE against a reserve that is
// held only for N seconds after the latest first idea arrived. Virtual clock. First table: one burst, round-1 ideas only, 30
// seeds per row. Second table (below): visitors who keep arriving, with designs and "More ideas" too, 10 seeds per row.
// Run from the repo root:  LOG_LEVEL=ERROR node docs/v3/sim-window-reserve.mjs
// The windowed variant is made by overriding the lane's reserveNow() and pumping the lane when a window ends; it is NOT built.
import { RenderBroker } from '../../server/src/broker.js';
import { VirtualClock } from '../../server/test/helpers/virtual-clock.js';
const rng = (seed) => { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const q = (s, f) => s[Math.min(s.length - 1, Math.floor(f * s.length))];
async function sim({ sessions, scale, R = 0, N = null, seed, spread = 5 }) {
  const clock = new VirtualClock();
  const broker = new RenderBroker({ lanes: { bfl: { limit: 22, min: 8, reserve: R } }, maxWaitS: 0, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const lane = broker.lanes.get('bfl');
  if (N !== null) {
    let last = -Infinity;
    lane.reserveNow = () => (clock.now() - last < N ? Math.min(R, lane.eff - 1) : 0);
    broker.on('queued', (e) => { if (e.priority === 0) { last = clock.now(); clock.setTimeout(() => broker._pump(lane), N * 1000 + 5); } });
  }
  const rnd = rng(seed), first = [], all = [], jobs = [];
  for (let i = 0; i < sessions; i++) {
    clock.setTimeout(() => {
      const t0 = clock.now();
      for (let k = 0; k < 4; k++) {
        const dur = (12 + (rnd() * 2 - 1) * 4) * scale;
        jobs.push(broker.run({ lane: 'bfl', sid: 's' + i, priority: k === 0 ? 0 : 1, kind: 'reel', item: 'r' + k }, () => clock.sleep(dur))
          .then(() => { const d = clock.now() - t0 + 1; all.push(d); if (k === 0) first.push(d); }));
      }
    }, ((sessions > 1 ? (spread * i) / (sessions - 1) : 0) + 0.5) * 1000);
  }
  await clock.runUntilIdle(); await Promise.all(jobs);
  first.sort((a, b) => a - b); all.sort((a, b) => a - b);
  return { p90: q(first, 0.9), median: q(all, 0.5) };
}
const med = (x) => { const s = [...x].sort((a, b) => a - b); return Math.round(s[s.length >> 1] * 10) / 10; };
const rows = [];
for (const [label, cfg] of [['static 0', {}], ['static 12', { R: 12 }], ['static 16', { R: 16 }],
  ['R12, 5 s window', { R: 12, N: 5 }], ['R12, 10 s window', { R: 12, N: 10 }], ['R14, 10 s window', { R: 14, N: 10 }], ['R16, 5 s window', { R: 16, N: 5 }], ['R16, 10 s window', { R: 16, N: 10 }], ['R16, 20 s window', { R: 16, N: 20 }]]) {
  for (const [sessions, scale, spread] of [[20, 2.5, 5], [20, 2.5, 20]]) {
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => sim({ sessions, scale, spread, seed: i + 1, ...cfg })));
    rows.push({ variant: label, arrive_over_s: spread, p90_median: med(rs.map((r) => r.p90)), draws_over_60_8: rs.filter((r) => r.p90 > 60.8).length, round1_median: med(rs.map((r) => r.median)) });
  }
}
console.table(rows);

// Second table: visitors who keep arriving (one every A seconds, 40 of them, BFL times x2.5), with their whole load: round-1
// ideas on arrival, then 4 designs (priority 2, the 2k latency) when the photo read is done (31 s) and 4 "More ideas"
// (priority 3) once round 1 is done. One visitor is about 490 slot-seconds of work, so 22 slots keep up with one every ~22 s.
async function steady({ every, R = 0, N = null, seed, sessions = 40, scale = 2.5, readS = 31 }) {
  const clock = new VirtualClock();
  const broker = new RenderBroker({ lanes: { bfl: { limit: 22, min: 8, reserve: R } }, maxWaitS: 0, sessionMaxUsd: 0, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
  const lane = broker.lanes.get('bfl');
  if (N !== null) {
    let last = -Infinity;
    lane.reserveNow = () => (clock.now() - last < N ? Math.min(R, lane.eff - 1) : 0);
    broker.on('queued', (e) => { if (e.priority === 0) { last = clock.now(); clock.setTimeout(() => broker._pump(lane), N * 1000 + 5); } });
  }
  const rnd = rng(seed), first = [], ideas = [], designs = [], jobs = [];
  const dur = (mean, spread) => (mean + (rnd() * 2 - 1) * spread) * scale;
  const one = (sid, priority, item, d) => broker.run({ lane: 'bfl', sid, priority, kind: priority === 2 ? 'final' : 'reel', item }, () => clock.sleep(d));
  for (let i = 0; i < sessions; i++) {
    clock.setTimeout(() => {
      const sid = 's' + i, t0 = clock.now();
      const round1 = [0, 1, 2, 3].map((k) => one(sid, k === 0 ? 0 : 1, 'r' + k, dur(12, 4)).then(() => { const t = clock.now() - t0 + 1; ideas.push(t); if (k === 0) first.push(t); }));
      const read = clock.sleep(readS);
      jobs.push(...round1);
      jobs.push(read.then(() => {
        const t1 = clock.now();
        return Promise.all([0, 1, 2, 3].map((k) => one(sid, 2, 'f' + k, dur(25, 8)))).then(() => designs.push(clock.now() - t1));
      }));
      jobs.push(Promise.all([read, ...round1]).then(() => Promise.all([0, 1, 2, 3].map((k) => one(sid, 3, 'm' + k, dur(12, 4))))));
    }, i * every * 1000 + 500);
  }
  await clock.runUntilIdle(); await Promise.all(jobs);
  for (const x of [first, ideas, designs]) x.sort((a, b) => a - b);
  return { p90: q(first, 0.9), idea: q(ideas, 0.5), design50: q(designs, 0.5), design90: q(designs, 0.9) };
}
const steadyRows = [];
for (const every of [15, 25, 40]) {
  for (const [label, cfg] of [['no reserve', {}], ['static 12', { R: 12 }], ['static 16', { R: 16 }], ['R16, 10 s window', { R: 16, N: 10 }], ['R16, 5 s window', { R: 16, N: 5 }]]) {
    const rs = [];
    for (let seed = 1; seed <= 10; seed++) rs.push(await steady({ every, seed, ...cfg }));
    steadyRows.push({ arrival_every_s: every, variant: label, first_p90: med(rs.map((r) => r.p90)), idea_median: med(rs.map((r) => r.idea)), designs_p50: med(rs.map((r) => r.design50)), designs_p90: med(rs.map((r) => r.design90)) });
  }
}
console.table(steadyRows);
