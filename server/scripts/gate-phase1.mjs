#!/usr/bin/env node
// The Phase 1 gate (v3 plan): reads the six load-test result files and says PASS or FAIL for every line of the gate.
//
//   node scripts/gate-phase1.mjs [--dir ../docs/v3] [--date 2026-12-04] [--prefix p1] [--json]
//
// Files: load-<date>-<prefix>-<setting>-<n>.json with setting std (standard fake render times) or slow (--bfl-latency-scale 2.5,
// the MAIN setting) and n = 1, 10 or 20 sessions. The 1-session runs are the references. A file made with the wrong settings
// (broker off, a smoke-scale time scale, a different latency scale, another number of sessions) is rejected, not judged.
// So is a run in which the process stalled (event-loop delay above 1 s: the machine slept or was starved), whose timings mean
// nothing. `caffeinate -i` does NOT stop a laptop sleeping when its lid is closed.
//
// Per 10- and 20-session run:
//   - all sessions complete (4 ideas, 4 more ideas, 4 finals)
//   - 0 bfl_busy calls, 0 ideas moved to Klein or Gemini, and no lane time-out or budget stop (those are failures too)
//   - BFL 429s at most 1% of submissions
//   - no priority 1+ job started while a priority 0 job waited (the broker's counter AND the independent check on its events)
//   - 10 sessions only: first-idea p90 at most one render time + 10 s above the 1-session run at the same setting
//     (one render time = the fake's mean full-model 1k render time: 12 s standard, 30 s at x2.5). At 20 sessions the run only
//     has to finish without failures; its first-idea times are shown, not judged.
//   - 429s per session recorded
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SETTINGS = { std: { scale: 1, render_s: 12, label: 'standard render times' }, slow: { scale: 2.5, render_s: 30, label: 'BFL render times x2.5 (main)' } };
export const SESSIONS = [1, 10, 20];
export const MAX_429_SHARE = 0.01;
export const FIRST_IDEA_SLACK_S = 10;
export const FIRST_IDEA_LINE_UP_TO = 10; // sessions: the plan's speed target is "under 10 sessions"
export const MAX_STALL_MS = 1000; // clean runs measure at most about 150 ms

const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const check = (name, pass, detail) => ({ name, pass: !!pass, detail });

/** Why a result file cannot be judged (null when it can). */
export function invalid(report, setting, n) {
  const m = (report && report.meta) || {};
  const want = SETTINGS[setting];
  if (!report || !report.summary) return 'not a load-test result';
  if (m.broker !== 1) return `broker was ${m.broker === 0 ? 'off' : 'not recorded'} (the gate runs with BROKER=1)`;
  if (m.time_scale !== 1) return `time scale ${m.time_scale} (the gate runs at TIME_SCALE=1)`;
  if (m.bfl_latency_scale !== want.scale) return `BFL latency scale ${m.bfl_latency_scale}, this is the ${setting} setting (${want.scale})`;
  if (m.sessions !== n) return `${m.sessions} session(s), expected ${n}`;
  if (m.more_ideas === false) return 'ran with --no-more';
  const stall = report.event_loop_delay_ms ? report.event_loop_delay_ms.max : undefined;
  if (!Number.isFinite(stall)) return 'the event-loop delay was not recorded';
  if (stall > MAX_STALL_MS) return `the process stalled for ${r1(stall / 1000)} s during the run (machine asleep or starved): run it again`;
  return null;
}

/** The checks for one 10- or 20-session run, against its 1-session reference. */
export function judge(report, ref, setting) {
  const s = report.summary, m = report.meta;
  const fake = report.bfl_fake || {}, app = report.bfl_app || {};
  const b = s.broker || {};
  const allowance = (ref.summary.first_idea_s.p90 ?? NaN) + SETTINGS[setting].render_s + FIRST_IDEA_SLACK_S;
  const share = fake.submissions ? fake.http429 / fake.submissions : null;
  const per = (report.sessions || []).map((x) => x.counts && x.counts.busy_429);
  const firstIdea = `p90 ${s.first_idea_s.p90} s (p50 ${s.first_idea_s.p50}, max ${s.first_idea_s.max})`;
  return [
    check('all sessions complete', s.complete === m.sessions, `${s.complete} of ${m.sessions}`),
    check('0 bfl_busy', s.bfl_busy_calls === 0 && (app.busy_giveups || 0) === 0, `${s.bfl_busy_calls} calls, ${app.busy_giveups ?? 0} give-ups`),
    check('0 ideas moved to Klein or Gemini', s.ideas_on_klein_or_gemini === 0, `${s.ideas_on_klein_or_gemini}`),
    check('no lane time-out or budget stop', s.lane_timeouts === 0 && s.session_budget_stops === 0, `${s.lane_timeouts} time-outs, ${s.session_budget_stops} budget stops`),
    check('429s <= 1% of submissions', share !== null && share <= MAX_429_SHARE, share === null ? 'no submissions' : `${fake.http429} of ${fake.submissions} (${(100 * share).toFixed(2)}%)`),
    check('no P1+ job started while a P0 job waited', b.priority_violations_counter === 0 && b.priority_violations_events === 0,
      `counter ${b.priority_violations_counter}, events ${b.priority_violations_events}`),
    m.sessions <= FIRST_IDEA_LINE_UP_TO
      ? check(`first-idea p90 <= 1-session ${r1(ref.summary.first_idea_s.p90)} + ${SETTINGS[setting].render_s} + ${FIRST_IDEA_SLACK_S} = ${r1(allowance)} s`,
        s.first_idea_s.p90 !== null && s.first_idea_s.p90 <= allowance, firstIdea)
      : check(`first-idea times recorded (no limit at ${m.sessions} sessions)`, s.first_idea_s.p90 !== null, firstIdea),
    check('429s per session recorded', per.length === m.sessions && per.every((x) => Number.isFinite(x)), `${per.length} of ${m.sessions} sessions, total ${per.reduce((a, x) => a + (x || 0), 0)}`),
  ];
}

/** `files` = { std: { 1: report, 10: report, 20: report }, slow: {...} }. Returns { pass, runs: [{ setting, n, problem?, checks }] }. */
export function evaluate(files) {
  const runs = [];
  for (const setting of ['slow', 'std']) { // the main setting first
    const ref = (files[setting] || {})[1];
    const refProblem = !ref ? 'missing' : invalid(ref, setting, 1) || (ref.summary.complete !== 1 ? 'the 1-session reference did not complete' : null);
    runs.push({ setting, n: 1, problem: refProblem, checks: [] });
    for (const n of SESSIONS.filter((x) => x > 1)) {
      const rep = (files[setting] || {})[n];
      const problem = !rep ? 'missing' : invalid(rep, setting, n) || (refProblem ? `its 1-session reference is unusable (${refProblem})` : null);
      runs.push({ setting, n, problem, checks: problem ? [] : judge(rep, ref, setting) });
    }
  }
  const pass = runs.every((r) => !r.problem && r.checks.every((c) => c.pass));
  return { pass, runs };
}

export function format(result) {
  const L = [];
  for (const r of result.runs) {
    const head = `${SETTINGS[r.setting].label}, ${r.n} session${r.n > 1 ? 's' : ''}`;
    if (r.problem) { L.push(`${r.n === 1 ? 'REF ' : 'FAIL'}  ${head}: ${r.problem}`); continue; }
    if (r.n === 1) { L.push(`ref   ${head}: ok`); continue; }
    L.push(`${r.checks.every((c) => c.pass) ? 'PASS' : 'FAIL'}  ${head}`);
    for (const c of r.checks) L.push(`        ${c.pass ? 'pass' : 'FAIL'}  ${c.name}: ${c.detail}`);
  }
  L.push('', result.pass ? 'GATE: PASS' : 'GATE: FAIL');
  return L.join('\n');
}

export function loadFiles({ dir, date, prefix }) {
  const out = { std: {}, slow: {} };
  for (const setting of Object.keys(out)) for (const n of SESSIONS) {
    const f = path.join(dir, `load-${date}-${prefix}-${setting}-${n}.json`);
    if (fs.existsSync(f)) out[setting][n] = JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  return out;
}

export async function main(argv = process.argv.slice(2)) {
  const a = { dir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'v3'), date: new Date().toISOString().slice(0, 10), prefix: 'p1', json: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--dir') a.dir = path.resolve(argv[++i]);
    else if (k === '--date') a.date = argv[++i];
    else if (k === '--prefix') a.prefix = argv[++i];
    else if (k === '--json') a.json = true;
    else throw new Error(`unknown argument ${k}`);
  }
  const result = evaluate(loadFiles(a));
  console.log(a.json ? JSON.stringify(result, null, 1) : format(result));
  return result.pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e.message || e); process.exit(2); });
}
