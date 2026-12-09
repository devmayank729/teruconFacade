#!/usr/bin/env node
// Load test against fake providers (v3 plan, Phase 0). No paid calls: BFL, Gemini and the Modal GPU endpoint are fakes
// (test/helpers/fake-providers.js), the app runs in this process on a MemoryStore, and the vision steps (alignment, blending,
// floor reading) run for real on this machine.
//
//   node scripts/loadtest.mjs --sessions 10 [--label baseline] [--time-scale 1] [--spread 5] [--threads 2] [--think-s 0]
//                             [--bfl-latency-scale 1] [--broker 0|1] [--no-warmup] [--no-more] [--timeout-s 1200] [--out DIR] [--no-write] [--no-fail]
//
// The broker holds the BFL lane at BFL_MIN_CONCURRENT (8) for the first 10 minutes after a process starts (review fix 29bbada: tasks
// accepted by BFL before a restart are not recovered, so a new process must not fill the account at once), and this script starts a
// fresh process, so by default a run measures that restart limit, not steady state. --no-warmup ends it before the first request:
// steady state, the only way to compare with the Phase 1 runs of 2026-12-04, which predate the limit and ran at 22.
//
// Each simulated visitor: creates a session, answers purpose and budget, uploads the fixture photo (starts spread over
// --spread seconds), waits for the photo read, sends the rest of the brief with start_finals, asks for "More ideas" once
// (when the first four ideas have settled), and waits for 4 ideas, 4 more ideas and 4 finals.
//
// --broker 1 turns the render broker on (BROKER=1: v3 plan, Phase 1), 0 turns it off; without the flag the BROKER setting decides.
// With the broker on the report also has 429s per session, the broker's own counters, and an independent check, built from the
// broker's events, that no priority 1+ job started while a first idea (priority 0) was waiting.
//
// Run at --time-scale 1 for numbers you can compare. Latencies scale with the time scale but the app's own retry back-offs
// do not, so a smaller scale is a smoke test only (the run says so, and BFL_BUSY_WAIT_S is scaled with it).
// Exit code: 1 when any session did not get its images (so a later phase can use it as a gate); --no-fail always exits 0.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_LATENCY, startFakeProviders } from '../test/helpers/fake-providers.js';
import { summariseGenerations, percentile } from './genlog-report.mjs';
import { watchPriorityOrder } from '../src/broker.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const REPO = path.resolve(SERVER, '..');
const FIXTURE = path.join(SERVER, 'test', 'fixtures', 'facade4_14m.jpg');
const clock = () => performance.now() / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : null);
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);

function parseArgs(argv) {
  const a = { sessions: 10, label: null, timeScale: 1, spread: 5, threads: null, thinkS: 0, bflScale: 1, broker: null, more: true, timeoutS: 1200, out: path.join(SERVER, 'docs', 'v3'), write: true, fail: true, warmup: true };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => argv[++i];
    if (k === '--sessions') a.sessions = Number(val());
    else if (k === '--label') a.label = val();
    else if (k === '--time-scale') a.timeScale = Number(val());
    else if (k === '--spread') a.spread = Number(val());
    else if (k === '--threads') a.threads = Number(val());
    else if (k === '--think-s') a.thinkS = Number(val());
    else if (k === '--timeout-s') a.timeoutS = Number(val());
    else if (k === '--bfl-latency-scale') a.bflScale = Number(val());
    else if (k === '--broker') { a.broker = val(); if (!['0', '1'].includes(a.broker)) throw new Error('--broker takes 0 or 1'); }
    else if (k === '--out') a.out = path.resolve(val());
    else if (k === '--no-more') a.more = false;
    else if (k === '--no-write') a.write = false;
    else if (k === '--no-fail') a.fail = false;
    else if (k === '--no-warmup') a.warmup = false;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!(a.sessions >= 1) || !(a.timeScale > 0)) throw new Error('--sessions must be at least 1 and --time-scale above 0');
  return a;
}

/** Server-sent events of one session, with the time (s) each arrived. Like the browser's EventSource it reconnects with
 *  Last-Event-ID when the server ends the stream (it does so every TERUCON_SSE_MAX_SECONDS, 900 by default): without that a long
 *  run silently loses every later event and reports finished sessions as incomplete. */
export const SSE_RETRY_MS = 3000; // the server sends "retry: 3000"
function openEvents(base, sid, tok) {
  const events = [];
  const ac = new AbortController();
  let lastId = 0, reconnects = 0;
  (async () => {
    while (!ac.signal.aborted) {
      try {
        const res = await fetch(`${base}/sessions/${sid}/events?token=${tok}`, { signal: ac.signal, headers: lastId ? { 'last-event-id': String(lastId) } : {} });
        if (res.status !== 200) throw new Error(`events answered ${res.status}`);
        let buf = '', name = null, id = 0;
        const dec = new TextDecoder();
        for await (const chunk of res.body) {
          buf += dec.decode(chunk, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            if (line.startsWith('id: ')) id = Number(line.slice(4)) || 0;
            else if (line.startsWith('event: ')) name = line.slice(7);
            else if (line.startsWith('data: ')) { try { events.push({ t: clock(), name, data: JSON.parse(line.slice(6)) }); lastId = id || lastId; } catch { /* keep-alive noise */ } }
          }
        }
      } catch { /* aborted, or the connection dropped: try again */ }
      if (ac.signal.aborted) break;
      reconnects++;
      await sleep(SSE_RETRY_MS);
    }
  })();
  const waitFor = async (pred, deadline) => {
    for (;;) {
      const hit = events.filter(pred);
      if (hit.length) return hit;
      if (clock() > deadline) return null;
      await sleep(40);
    }
  };
  const waitCount = async (pred, n, deadline) => {
    for (;;) {
      const hit = events.filter(pred);
      if (hit.length >= n) return hit;
      if (clock() > deadline) return null;
      await sleep(40);
    }
  };
  return { events, waitFor, waitCount, reconnects: () => reconnects, close: () => ac.abort() };
}

/** One visitor, start to finish. Returns its record (times in seconds from the run start, durations in seconds).
 *  ctx: { base, T0, startAt, photo (bytes), args: { thinkS, more }, deadline }, and optionally `mime` / `fileName` of the photo and
 *  `briefExtra`, fields that replace the load test's brief (scripts/staging.mjs sends the whole facade, not floors 1 to 3). */
export async function runSession(i, ctx) {
  const { base, T0, startAt, photo, args, deadline } = ctx;
  const rel = () => clock() - T0;
  const rec = { i, complete: false, marks: {}, d: {}, counts: {}, notes: [] };
  await sleep(Math.max(0, (T0 + startAt - clock()) * 1000));
  rec.marks.start = rel();
  const json = (method, p, body, tok, extra = {}) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), ...extra });
  let ev;
  try {
    const created = await (await json('POST', '/sessions', { door: 'D2' })).json();
    const { session_id: sid, token: tok } = created;
    rec.sid = sid;
    ev = openEvents(base, sid, tok);
    const purpose = { type: 'commercial', subtype: 'Business centre' }, budget = { tier: 1, magnitude: 45, unsure: false };
    await json('PATCH', `/sessions/${sid}/brief`, { schema: 'brief.v1', client_rev: 1, door: 'D2', purpose, budget }, tok);
    const form = new FormData();
    form.append('file', new Blob([photo], { type: ctx.mime || 'image/jpeg' }), ctx.fileName || 'p.jpg');
    const up = await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: form });
    if (up.status !== 202) throw new Error(`upload answered ${up.status}`);
    const pid = (await up.json()).photo_id;
    const tUpload = clock();
    rec.marks.upload = rel();

    const read = await ev.waitFor((e) => e.name === 'photo_read' || e.name === 'photo_rejected', deadline);
    if (!read || read[0].name === 'photo_rejected') throw new Error(read ? 'photo rejected' : 'no photo_read before the deadline');
    rec.d.photo_read_s = read[0].t - tUpload;
    if (args.thinkS > 0) await sleep(args.thinkS * 1000);

    const brief = {
      schema: 'brief.v1', client_rev: 2, door: 'D2', stage: 'review', start_finals: true, photo_id: pid, purpose, budget,
      floors: { value: 4, confirmed: true }, scope: { mode: 'floors', floors: [1, 2, 3], zones: [], mask_id: null }, remove: ['vehicles'],
      systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }], notes: 'keep the ground floor simple', avoid: ['mirror'],
      ...(ctx.briefExtra || {}),
    };
    const tFinals = clock();
    const r = await json('PATCH', `/sessions/${sid}/brief`, brief, tok);
    if (r.status !== 200) throw new Error(`brief answered ${r.status}`);
    rec.marks.finals_start = rel();

    // The first four ideas (planned at upload) settle: ready, or failed.
    const planned = await ev.waitFor((e) => e.name === 'reel_planned', deadline);
    const round1 = new Set(((planned && planned[0].data.items) || []).slice(0, 4).map((x) => x.reel_id));
    const isR1 = (e) => round1.has(e.data.reel_id);
    const settled = () => ev.events.filter((e) => ['reel_ready', 'reel_failed'].includes(e.name) && isR1(e));
    while (settled().length < round1.size && clock() < deadline) await sleep(40);
    const ready1 = ev.events.filter((e) => e.name === 'reel_ready' && isR1(e));
    if (ready1.length) rec.d.first_idea_s = ready1[0].t - tUpload;
    if (ready1.length >= 4) rec.d.ideas4_s = ready1[3].t - tUpload;
    rec.counts.ideas_ready = ready1.length;
    rec.counts.ideas_preview = ready1.filter((e) => e.data.preview).length;
    rec.counts.ideas_failed = ev.events.filter((e) => e.name === 'reel_failed' && isR1(e)).length;

    // "More ideas" once. The server says reel_busy (409) while the last round is still being drawn: the page waits and asks again.
    let moreIds = new Set();
    if (args.more) {
      let tMore = null;
      for (let tries = 0; clock() < deadline; tries++) {
        const m = await json('POST', `/sessions/${sid}/reel/more`, undefined, tok);
        if (m.status === 202) { tMore = clock(); moreIds = new Set(((await m.json()).items || []).map((x) => x.reel_id)); break; }
        const code = (await m.json().catch(() => ({}))).code || m.status;
        if (tries === 0) rec.notes.push(`more ideas answered ${code}`);
        if (m.status !== 409) break;
        await sleep(2000);
      }
      rec.counts.more_blocked = rec.notes.some((n) => n.startsWith('more ideas')) ? 1 : 0;
      rec.marks.more_start = tMore === null ? null : tMore - T0;
      if (tMore !== null) {
        const isMore = (e) => moreIds.has(e.data.reel_id);
        await ev.waitCount((e) => ['reel_ready', 'reel_failed'].includes(e.name) && isMore(e), moreIds.size, deadline);
        const readyMore = ev.events.filter((e) => e.name === 'reel_ready' && isMore(e));
        rec.counts.more_ready = readyMore.length;
        rec.counts.more_preview = readyMore.filter((e) => e.data.preview).length;
        if (readyMore.length >= 4) rec.d.more4_s = readyMore[3].t - tMore;
      }
    }

    const finals = await ev.waitCount((e) => e.name === 'final_ready', 4, deadline);
    const fr = ev.events.filter((e) => e.name === 'final_ready');
    rec.counts.finals_ready = new Set(fr.map((e) => e.data.variant)).size;
    rec.counts.finals_preview = fr.filter((e) => e.data.preview).length;
    rec.counts.final_retrying = ev.events.filter((e) => e.name === 'final_status' && e.data.status === 'retrying').length;
    if (finals) { rec.d.finals4_s = finals[3].t - tFinals; rec.d.finals4_from_upload_s = finals[3].t - tUpload; }
    rec.counts.server_errors = ev.events.filter((e) => e.name === 'server_error').length;
    rec.counts.queue_events = ev.events.filter((e) => e.name === 'render_queue').length;
    rec.complete = ready1.length >= 4 && rec.counts.finals_ready >= 4 && (!args.more || (rec.counts.more_ready || 0) >= 4);
    if (!rec.complete) rec.notes.push(`incomplete: ${ready1.length} of 4 ideas, ${rec.counts.finals_ready} of 4 finals${args.more ? `, ${rec.counts.more_ready || 0} of 4 more ideas` : ''}`);
    rec.marks.end = rel();
    rec.d.session_s = clock() - T0 - rec.marks.start;
  } catch (e) {
    rec.notes.push(`error: ${e.message}`);
    rec.marks.end = rel();
  } finally { rec.counts.stream_reconnects = ev ? ev.reconnects() : 0; ev?.close(); }
  return rec;
}

const sp = (vals) => {
  const v = vals.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? { n: v.length, p50: r1(percentile(v, 0.5)), p90: r1(percentile(v, 0.9)), max: r1(v[v.length - 1]) } : { n: 0, p50: null, p90: null, max: null };
};

function gitInfo() {
  const g = (...a) => { try { return execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8' }).trim(); } catch { return null; } };
  return { head: g('rev-parse', '--short', 'HEAD'), branch: g('branch', '--show-current'), dirty_src: !!g('status', '--porcelain', '--', 'server/src') };
}

function printTable(rec, summary, bflFake, bflApp, g, lag, meta) {
  const c = (v, w = 8) => String(v ?? '-').padStart(w);
  const L = [];
  L.push('', `Load test: ${meta.sessions} session(s), TIME_SCALE ${meta.time_scale}${meta.bfl_latency_scale !== 1 ? `, BFL render times x${meta.bfl_latency_scale}` : ''}, ${meta.vision_threads} vision thread(s), ${meta.date}${meta.git.head ? `, ${meta.git.head}${meta.git.dirty_src ? '+changes' : ''}` : ''}`);
  if (meta.time_scale < 1) L.push('NOTE: time scale below 1 is a smoke test. The app\'s retry back-offs are not scaled, so these numbers are not a baseline.');
  L.push('', `${c('session', 8)}${c('read', 8)}${c('1st idea', 9)}${c('4 ideas', 9)}${c('more 4', 8)}${c('4 finals', 9)}${c('total', 8)}${c('429s', 6)}  result`);
  for (const r of rec) {
    L.push(`${c(r.i + 1, 8)}${c(r1(r.d.photo_read_s), 8)}${c(r1(r.d.first_idea_s), 9)}${c(r1(r.d.ideas4_s), 9)}${c(r1(r.d.more4_s), 8)}${c(r1(r.d.finals4_s), 9)}${c(r1(r.d.session_s), 8)}${c(r.counts.busy_429 ?? '-', 6)}  ${r.complete ? 'ok' : r.notes.join('; ')}${r.counts.ideas_preview || r.counts.finals_preview ? ` (previews: ${r.counts.ideas_preview || 0} ideas, ${r.counts.finals_preview || 0} finals)` : ''}`);
  }
  const row = (n, s) => `${n.padEnd(26)} p50 ${c(s.p50, 6)}  p90 ${c(s.p90, 6)}  max ${c(s.max, 6)}  (n=${s.n})`;
  L.push('', 'seconds (ideas and finals are counted from the upload, finals from the start of the finals):');
  L.push(row('photo read', summary.photo_read_s), row('first idea', summary.first_idea_s), row('four ideas', summary.ideas4_s), row('four more ideas', summary.more4_s), row('four finals', summary.finals4_s), row('whole session', summary.session_s));
  L.push('', `sessions complete: ${summary.complete} of ${meta.sessions}; ideas failed ${summary.ideas_failed}, idea previews ${summary.ideas_preview}, final previews ${summary.finals_preview}, final retries ${summary.final_retrying}, "More ideas" blocked ${summary.more_blocked}, server errors ${summary.server_errors}`);
  const pct = bflFake.submissions ? ((100 * bflFake.http429) / bflFake.submissions).toFixed(1) : '0.0';
  L.push(`BFL (fake's view): ${bflFake.submissions} submissions, ${bflFake.accepted} accepted, ${bflFake.http429} x 429 (${pct}%), peak ${bflFake.peakActive} active tasks, ${JSON.stringify(bflFake.byKind)}`);
  if (bflApp) L.push(`BFL (app's counters): ${bflApp.submissions} submissions, ${bflApp.http429} x 429, ${bflApp.busy_giveups} gave up as bfl_busy, accepted in avg ${bflApp.accepted_s.avg}s (max ${bflApp.accepted_s.max}s), queued at BFL avg ${bflApp.queued_s.avg}s, render avg ${bflApp.render_s.avg}s`);
  for (const kind of ['reel', 'final', 'hd']) {
    const k = g.kinds[kind];
    if (!k.count) continue;
    L.push(`${kind.padEnd(5)} records ${k.count}: ${Object.entries(k.status).map(([s, n]) => `${s} ${n}`).join(', ')}; delivered by ${Object.entries(k.delivered_by).map(([s, n]) => `${s} x${n}`).join(', ') || 'nothing'}; failed calls ${Object.entries(k.call_outcomes).map(([s, n]) => `${s} x${n}`).join(', ') || 'none'}; wait p50 ${k.wait_s.p50}s p90 ${k.wait_s.p90}s`);
  }
  if (meta.broker) {
    const b = summary.broker;
    L.push(`render broker (P0 reserve ${meta.bfl_p0_reserve}): ${b.busy_429} x 429 handed back (${b.sessions_with_429} session(s)), limit at the end ${b.effective_limit_end}; priority violations: counter ${b.priority_violations_counter}, events ${b.priority_violations_events}; lane time-outs ${summary.lane_timeouts}, budget stops ${summary.session_budget_stops}; ideas on Klein or Gemini ${summary.ideas_on_klein_or_gemini}; queue notices ${summary.queue_events}`);
  }
  L.push(`GPU (fake): ${meta.gpu.requests} reads, ${meta.gpu.containersStarted} container(s) started, ${meta.gpu.cacheMisses} cache miss(es)`);
  L.push(`event loop delay: p99 ${r1(lag.p99)} ms, max ${r1(lag.max)} ms (a large value means the harness itself is slowing the numbers)`);
  return L.join('\n');
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 14).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); return 0; }
  const label = args.label || `s${args.sessions}`;
  const date = new Date();
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

  // --bfl-latency-scale stretches BFL's render times (a sensitivity run: docs/architecture.md puts real renders at 30-100 s).
  const bflLatency = Object.fromEntries(Object.entries(DEFAULT_LATENCY.bfl).map(([k, [m, j]]) => [k, [m * args.bflScale, j * args.bflScale]]));
  const fake = await startFakeProviders({ timeScale: args.timeScale, seed: 1, latency: { bfl: bflLatency } });
  Object.assign(process.env, fake.env(), {
    SIGNING_KEY: 'loadtest-signing-key-0123456789abcdef', ADMIN_TOKEN: 'loadtest-admin-token-0123456789', RATE_LIMIT: '0',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-load-')),
  });
  if (args.threads !== null) process.env.TERUCON_VISION_THREADS = String(args.threads);
  if (args.broker !== null) process.env.BROKER = args.broker;
  if (args.timeScale < 1) process.env.BFL_BUSY_WAIT_S = String(Math.max(1, Math.round(90 * args.timeScale)));
  for (const k of ['MONGO_URI', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) delete process.env[k];

  const photo = fs.readFileSync(FIXTURE);
  // Prime the GPU fake with the exact work-size photo the app will send, so the real (blocking) photo read happens now, not during the run.
  const { loadRgb, toJpeg } = await import('../src/vision/image.js');
  const o = await loadRgb(photo, 2400);
  const orig = await toJpeg(o.data, o.w, o.h, 93);
  const w = await loadRgb(orig, 1600);
  await fake.prime(await toJpeg(w.data, w.w, w.h, 92));

  const { start } = await import('../src/server.js');
  const app = await start({ port: 0, settings: false, background: false });
  const base = `http://127.0.0.1:${app.port}`;
  const rt = app.rt;
  // Steady state (--no-warmup): the restart limit on the BFL lane (see the header) is over before the first request.
  const bflLane = rt.broker ? rt.broker.lanes.get('bfl') : null;
  if (!args.warmup && bflLane) bflLane.warming = false;
  const meta = { date: day, label, sessions: args.sessions, time_scale: args.timeScale, vision_threads: rt.vision.size, spread_s: args.spread, think_s: args.thinkS, bfl_latency_scale: args.bflScale, broker: rt.broker ? 1 : 0, bfl_p0_reserve: rt.broker ? rt.broker.stats().lanes.bfl.reserve : null, bfl_restart_limit: rt.broker ? (args.warmup ? 'on (the lane is held at its minimum for the run)' : 'off (steady state)') : null, more_ideas: args.more, node: process.version, host: `${os.platform()} ${os.arch()}, ${os.availableParallelism()} cores`, git: gitInfo() };
  console.log(`Running ${args.sessions} session(s) at TIME_SCALE ${args.timeScale} against the in-process app on ${base} ...`);

  const watch = rt.broker ? watchPriorityOrder(rt.broker) : null; // independent of the broker's own violation counter
  const lagMon = monitorEventLoopDelay({ resolution: 10 });
  lagMon.enable();
  const timeline = [];
  const T0 = clock();
  const sampler = setInterval(() => timeline.push({ t: r1(clock() - T0), bfl_active: fake.activeBfl(), renders_running: rt.renders.running, renders_waiting: rt.renders.pending ?? rt.renders.waiting?.length ?? 0, gpu_concurrent: null }), 1000);
  const deadline = T0 + args.timeoutS;
  const startAt = Array.from({ length: args.sessions }, (_, i) => (args.sessions > 1 ? (args.spread * i) / (args.sessions - 1) : 0));
  const ctx = { base, T0, startAt: 0, photo, args, deadline };
  const recs = await Promise.all(startAt.map((s, i) => runSession(i, { ...ctx, startAt: s })));
  clearInterval(sampler);
  await Promise.race([rt.renders.onIdle(), sleep(30_000)]);
  lagMon.disable();

  const rows = await rt.store.listGenerations({ limit: 20000, slim: true });
  const g = summariseGenerations(rows);
  const brokerStats = rt.broker ? rt.broker.stats() : null;
  const perSession = rt.broker ? rt.broker.sessionStats() : {};
  for (const r of recs) r.counts.busy_429 = rt.broker ? (perSession[r.sid]?.busy_429 ?? 0) : undefined;
  const calls = (code) => Object.values(g.kinds).reduce((a, k) => a + (k.call_outcomes[code] || 0), 0);
  const onFallback = Object.entries(g.kinds.reel.delivered_by).filter(([k]) => /klein|gemini/i.test(k)).reduce((a, [, n]) => a + n, 0);
  const bflApp = typeof rt.bfl.snapshot === 'function' ? rt.bfl.snapshot() : null;
  const sum = (f) => recs.reduce((a, r) => a + (f(r) || 0), 0);
  const summary = {
    complete: recs.filter((r) => r.complete).length,
    photo_read_s: sp(recs.map((r) => r.d.photo_read_s)), first_idea_s: sp(recs.map((r) => r.d.first_idea_s)), ideas4_s: sp(recs.map((r) => r.d.ideas4_s)),
    more4_s: sp(recs.map((r) => r.d.more4_s)), finals4_s: sp(recs.map((r) => r.d.finals4_s)), finals4_from_upload_s: sp(recs.map((r) => r.d.finals4_from_upload_s)), session_s: sp(recs.map((r) => r.d.session_s)),
    ideas_failed: sum((r) => r.counts.ideas_failed), ideas_preview: sum((r) => r.counts.ideas_preview), finals_preview: sum((r) => r.counts.finals_preview),
    final_retrying: sum((r) => r.counts.final_retrying), more_blocked: sum((r) => r.counts.more_blocked), server_errors: sum((r) => r.counts.server_errors),
    bfl_busy_calls: calls('bfl_busy'), lane_timeouts: calls('lane_timeout'), session_budget_stops: calls('session_budget'),
    ideas_on_klein_or_gemini: onFallback, queue_events: sum((r) => r.counts.queue_events),
    broker: rt.broker ? {
      priority_violations_counter: brokerStats.priority_violations, priority_violations_events: watch.violations.length,
      busy_429: brokerStats.lanes.bfl.busy, effective_limit_end: brokerStats.lanes.bfl.effective_limit,
      sessions_with_429: Object.values(perSession).filter((x) => x.busy_429 > 0).length,
    } : null,
    rate_429: fake.stats.bfl.submissions ? r2(fake.stats.bfl.http429 / fake.stats.bfl.submissions) : 0,
  };
  const lag = { mean: lagMon.mean / 1e6, p99: lagMon.percentile(99) / 1e6, max: lagMon.max / 1e6 };
  meta.gpu = { ...fake.stats.gpu };
  const report = { meta, summary, sessions: recs.map(({ sid, ...r }) => r), bfl_fake: fake.stats.bfl, bfl_app: bflApp, broker_stats: brokerStats, priority_violations: watch ? watch.violations.slice(0, 50) : null, gemini_fake: fake.stats.gemini, gpu_fake: fake.stats.gpu, generations: g, event_loop_delay_ms: { mean: r1(lag.mean), p99: r1(lag.p99), max: r1(lag.max) }, timeline };
  console.log(printTable(recs, summary, fake.stats.bfl, bflApp, g, lag, meta));
  if (args.write) {
    fs.mkdirSync(args.out, { recursive: true });
    const file = path.join(args.out, `load-${day}-${label}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 1) + '\n');
    console.log(`\nwrote ${path.relative(process.cwd(), file) || file}`);
  }
  await app.close();
  await fake.close();
  return args.fail && summary.complete < args.sessions ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e.stack || e.message || e); process.exit(2); });
}
