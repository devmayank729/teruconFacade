// The Phase 1 gate script: pure judging of load-test result files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, format, invalid, judge } from '../scripts/gate-phase1.mjs';

/** A passing result file for `n` sessions at a setting. */
function report(setting, n, over = {}) {
  const scale = setting === 'slow' ? 2.5 : 1;
  const first = n === 1 ? 8.7 * scale : 12 * scale + 5;
  return {
    meta: { broker: 1, time_scale: 1, bfl_latency_scale: scale, sessions: n, more_ideas: true },
    summary: {
      complete: n, bfl_busy_calls: 0, ideas_on_klein_or_gemini: 0, lane_timeouts: 0, session_budget_stops: 0,
      first_idea_s: { n, p50: first, p90: first, max: first },
      broker: { priority_violations_counter: 0, priority_violations_events: 0, busy_429: 0 },
    },
    bfl_fake: { submissions: 12 * n, http429: 0 }, bfl_app: { busy_giveups: 0 }, event_loop_delay_ms: { max: 80 },
    sessions: Array.from({ length: n }, () => ({ complete: true, counts: { busy_429: 0 } })),
    ...over,
  };
}
const full = () => ({ std: { 1: report('std', 1), 10: report('std', 10), 20: report('std', 20) }, slow: { 1: report('slow', 1), 10: report('slow', 10), 20: report('slow', 20) } });
const failing = (files) => evaluate(files).runs.flatMap((r) => r.checks.filter((c) => !c.pass).map((c) => `${r.setting}${r.n}: ${c.name}`));

test('six good files pass', () => {
  const r = evaluate(full());
  assert.equal(r.pass, true, format(r));
  assert.equal(r.runs.length, 6);
  assert.match(format(r), /GATE: PASS/);
});

test('each line of the gate can fail on its own', () => {
  const cases = [
    ['all sessions complete', (f) => { f.slow[20].summary.complete = 19; }],
    ['0 bfl_busy', (f) => { f.slow[10].summary.bfl_busy_calls = 1; }],
    ['0 ideas moved to Klein or Gemini', (f) => { f.std[10].summary.ideas_on_klein_or_gemini = 2; }],
    ['no lane time-out or budget stop', (f) => { f.slow[10].summary.lane_timeouts = 1; }],
    ['429s <= 1% of submissions', (f) => { f.slow[20].bfl_fake = { submissions: 100, http429: 2 }; }],
    ['no P1+ job started while a P0 job waited', (f) => { f.std[20].summary.broker.priority_violations_events = 1; }],
    ['no P1+ job started while a P0 job waited', (f) => { f.std[20].summary.broker.priority_violations_counter = 3; }],
    ['429s per session recorded', (f) => { f.slow[10].sessions[3].counts = {}; }],
  ];
  for (const [name, mutate] of cases) {
    const f = full();
    mutate(f);
    const bad = failing(f);
    assert.ok(bad.some((b) => b.endsWith(name)), `${name}: expected a failure, got ${JSON.stringify(bad)}`);
    assert.equal(evaluate(f).pass, false);
  }
});

test('at 10 sessions first-idea p90 is judged against the 1-session run at the SAME setting, with one render time + 10 s', () => {
  const f = full();
  // slow reference 8.7 x 2.5 = 21.75; allowance 21.75 + 30 + 10 = 61.75
  f.slow[10].summary.first_idea_s.p90 = 61.7;
  assert.equal(evaluate(f).pass, true);
  f.slow[10].summary.first_idea_s.p90 = 61.8;
  assert.ok(failing(f).some((b) => b.startsWith('slow10: first-idea')));
  // the standard setting: 8.7 + 12 + 10 = 30.7
  const g = full();
  g.std[10].summary.first_idea_s.p90 = 30.6;
  assert.equal(evaluate(g).pass, true);
  g.std[10].summary.first_idea_s.p90 = 30.8;
  assert.ok(failing(g).some((b) => b.startsWith('std10: first-idea')));
});

test('at 20 sessions there is no first-idea limit: the times are shown, and the run has to finish without failures', () => {
  const f = full();
  f.slow[20].summary.first_idea_s = { n: 20, p50: 51.1, p90: 67.2, max: 69 };
  const r = evaluate(f);
  assert.equal(r.pass, true, format(r));
  assert.match(format(r), /first-idea times recorded \(no limit at 20 sessions\): p90 67\.2 s/);
  f.slow[20].summary.complete = 19;
  assert.equal(evaluate(f).pass, false, 'an unfinished session still fails it');
});

test('a file made with the wrong settings is rejected, not judged', () => {
  const f = full();
  f.slow[10].meta.broker = 0;
  assert.match(invalid(f.slow[10], 'slow', 10), /broker was off/);
  assert.equal(evaluate(f).pass, false);
  assert.match(format(evaluate(f)), /FAIL  BFL render times x2.5 \(main\), 10 sessions: broker was off/);
  assert.match(invalid({ ...report('std', 10), meta: { ...report('std', 10).meta, time_scale: 0.2 } }, 'std', 10), /TIME_SCALE=1/);
  assert.match(invalid(report('std', 10), 'slow', 10), /latency scale 1, this is the slow setting/);
  assert.match(invalid(report('std', 20), 'std', 10), /20 session\(s\), expected 10/);
  assert.match(invalid({ meta: {} }, 'std', 1), /not a load-test result/);
  const g = full();
  g.std[1].meta.bfl_latency_scale = 2.5; // the reference is on the wrong setting: the runs it judges are not judged either
  const r = evaluate(g);
  assert.equal(r.pass, false);
  assert.ok(r.runs.filter((x) => x.setting === 'std' && x.n > 1).every((x) => /reference is unusable/.test(x.problem)));
});

test('a run in which the process stalled (the machine slept) is rejected, as a reference too', () => {
  const f = full();
  f.std[1].event_loop_delay_ms.max = 406142.8; // a real case: a closed lid during the 1-session run gave a 135 s first idea
  f.std[1].summary.first_idea_s.p90 = 135.4;
  assert.match(invalid(f.std[1], 'std', 1), /stalled for 406\.1 s/);
  const r = evaluate(f);
  assert.equal(r.pass, false);
  assert.ok(r.runs.filter((x) => x.setting === 'std' && x.n > 1).every((x) => /reference is unusable/.test(x.problem)), 'nothing is judged against it');
  const g = report('std', 10);
  delete g.event_loop_delay_ms;
  assert.match(invalid(g, 'std', 10), /not recorded/);
});

test('a missing file fails the gate', () => {
  const f = full();
  delete f.slow[20];
  const r = evaluate(f);
  assert.equal(r.pass, false);
  assert.equal(r.runs.find((x) => x.setting === 'slow' && x.n === 20).problem, 'missing');
});

test('judge() on its own returns eight checks', () => {
  assert.equal(judge(report('std', 10), report('std', 1), 'std').length, 8);
});
