// Experiment behind decisions.md D1.3 (not part of the app, no source change): a static BFL_P0_RESERVE against a reserve that is
// held only for N seconds after the latest first idea arrived. Virtual clock, round-1 ideas only, 30 seeds per row.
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
  ['R12, 5 s window', { R: 12, N: 5 }], ['R12, 10 s window', { R: 12, N: 10 }], ['R14, 10 s window', { R: 14, N: 10 }], ['R16, 10 s window', { R: 16, N: 10 }], ['R16, 20 s window', { R: 16, N: 20 }]]) {
  for (const [sessions, scale, spread] of [[20, 2.5, 5], [20, 2.5, 20]]) {
    const rs = await Promise.all(Array.from({ length: 30 }, (_, i) => sim({ sessions, scale, spread, seed: i + 1, ...cfg })));
    rows.push({ variant: label, arrive_over_s: spread, p90_median: med(rs.map((r) => r.p90)), draws_over_60_8: rs.filter((r) => r.p90 > 60.8).length, round1_median: med(rs.map((r) => r.median)) });
  }
}
console.table(rows);
