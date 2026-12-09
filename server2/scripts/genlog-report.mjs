#!/usr/bin/env node
// Generation-log report (v3 plan, Phase 0): how long renders waited and ran, which models answered, and how they ended.
//
//   node scripts/genlog-report.mjs --since 30d [--until 2026-12-01] [--env-file /path/to/.env] [--json]
//   node scripts/genlog-report.mjs --from-json generations.json --since 30d       (an export: a JSON array or JSON lines)
//
// READ-ONLY. It reads records with store.listGenerations() and never calls store.init(): MongoStore.init() builds indexes
// and can change the TTL indexes (collMod), which are writes to the database and need write rights. The driver connects
// lazily, so listGenerations() works without it.
//
// Per kind (reel, final, hd) it prints: how many, the status mix, p50 / p90 of wait_s (queued before it started), run_s and
// total_s, the seconds spent in each provider model (from calls[]), and how the calls ended (bfl_busy, geometry_drift,
// lettering, gemini_empty, ...).
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env, loadEnvFile } from '../src/config.js';
import { GEN_KINDS } from '../src/genlog.js';
import { MongoStore } from '../src/store/index.js';

const r2 = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

/** Nearest-rank percentile of an ascending array (the rule genlog.js summarize() uses). */
export function percentile(sorted, p) {
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;
}

/** { n, p50, p90, max, avg } of the finite numbers in `values`. */
export function spread(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return { n: 0, p50: null, p90: null, max: null, avg: null };
  return { n: v.length, p50: r2(percentile(v, 0.5)), p90: r2(percentile(v, 0.9)), max: r2(v[v.length - 1]), avg: r2(v.reduce((a, b) => a + b, 0) / v.length) };
}

const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

/** Aggregate generation records (any list of them) per kind. Pure, so it can be tested with synthetic rows. */
export function summariseGenerations(rows) {
  const out = { total: rows.length, kinds: {} };
  for (const kind of GEN_KINDS) {
    const g = rows.filter((x) => x.kind === kind);
    const status = {}, outcomes = {}, delivered = {}, perModel = {};
    let withFailedCall = 0;
    for (const x of g) {
      bump(status, x.status || 'unknown');
      if (x.provider || x.model) bump(delivered, `${x.provider || '?'} ${x.model || ''}`.trim());
      const calls = Array.isArray(x.calls) ? x.calls : [];
      if (calls.some((c) => c.outcome && c.outcome !== 'ok')) withFailedCall++;
      for (const c of calls) {
        const key = `${c.provider || '?'} ${c.model || ''}`.trim();
        const m = perModel[key] || (perModel[key] = { calls: 0, outcomes: {}, secs: [] });
        m.calls++;
        bump(m.outcomes, c.outcome || 'ok');
        if (c.outcome && c.outcome !== 'ok') bump(outcomes, c.outcome);
        if (Number.isFinite(c.seconds)) m.secs.push(c.seconds);
      }
    }
    const models = Object.fromEntries(Object.entries(perModel).map(([k, m]) => [k, {
      calls: m.calls, outcomes: m.outcomes, seconds: { ...spread(m.secs), sum: r2(m.secs.reduce((a, b) => a + b, 0)) },
    }]));
    out.kinds[kind] = {
      count: g.length, status, wait_s: spread(g.map((x) => x.wait_s)), run_s: spread(g.map((x) => x.run_s)), total_s: spread(g.map((x) => x.total_s)),
      attempts: spread(g.map((x) => x.attempts)), records_with_a_failed_call: withFailedCall, call_outcomes: outcomes, delivered_by: delivered, models,
    };
  }
  return out;
}

/** "24h", "7d", "30d", an ISO date or epoch seconds -> epoch seconds. */
export function parseWhen(text, nowS = Date.now() / 1000) {
  if (text == null || text === '') return null;
  const m = /^(\d+(?:\.\d+)?)([hdw])$/i.exec(String(text).trim());
  if (m) return nowS - Number(m[1]) * { h: 3600, d: 86400, w: 604800 }[m[2].toLowerCase()];
  if (/^\d+(\.\d+)?$/.test(String(text).trim())) return Number(text);
  const t = Date.parse(text);
  if (!Number.isFinite(t)) throw new Error(`cannot read a time from "${text}" (use 24h, 7d, 30d, an ISO date, or epoch seconds)`);
  return t / 1000;
}

/** All records in [since, until), newest first, page by page (the stores page on started_at). */
export async function readRows(store, { since = null, until = null, maxRows = 200000, pageSize = 500 } = {}) {
  const rows = [];
  let before = until;
  while (rows.length < maxRows) {
    const page = await store.listGenerations({ since, before, limit: pageSize, slim: true });
    rows.push(...page);
    if (page.length < pageSize) break;
    before = page[page.length - 1].started_at;
  }
  return rows;
}

/** A store for reading only. Never init()s it (see the note at the top). `client` lets a test pass a recording MongoClient. */
export function openStore({ uri, db, StoreClass = MongoStore, client = null }) { return new StoreClass(uri, db, client); }

/** Records from a JSON export (an array, or one JSON object per line), filtered to the time range. */
export function rowsFromJson(text, { since = null, until = null } = {}) {
  const t = text.trim();
  const all = t.startsWith('[') ? JSON.parse(t) : t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  return all.filter((g) => (since == null || g.started_at >= since) && (until == null || g.started_at < until)).sort((a, b) => b.started_at - a.started_at);
}

const fmt = (s) => (s.n ? `p50 ${s.p50}  p90 ${s.p90}  max ${s.max}  (n=${s.n})` : 'no data');
const kv = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';

export function formatReport(summary, meta = {}) {
  const L = [];
  L.push(`Generation log report: ${meta.from || 'start'} to ${meta.to || 'now'}${meta.source ? ` (${meta.source})` : ''}`);
  L.push(`${summary.total} record(s)`);
  for (const kind of GEN_KINDS) {
    const k = summary.kinds[kind];
    L.push('', `== ${kind}: ${k.count}`);
    if (!k.count) continue;
    L.push(`  status        ${kv(k.status)}`);
    L.push(`  wait_s        ${fmt(k.wait_s)}`);
    L.push(`  run_s         ${fmt(k.run_s)}`);
    L.push(`  total_s       ${fmt(k.total_s)}`);
    L.push(`  attempts      ${fmt(k.attempts)}`);
    L.push(`  delivered by  ${kv(k.delivered_by)}`);
    L.push(`  call outcomes ${kv(k.call_outcomes)}   (${k.records_with_a_failed_call} record(s) had a failed call)`);
    for (const [model, m] of Object.entries(k.models)) {
      L.push(`  model ${model}: ${m.calls} call(s), ${m.seconds.sum}s in all, ${fmt(m.seconds)}; ended ${kv(m.outcomes)}`);
    }
  }
  return L.join('\n');
}

function parseArgs(argv) {
  const a = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') a.json = true;
    else if (['--since', '--until', '--env-file', '--from-json', '--max-rows'].includes(k)) a[k.slice(2).replace(/-/g, '_')] = argv[++i];
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`unknown argument ${k}`);
  }
  return a;
}

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (a.help) { console.log('usage: genlog-report.mjs [--since 30d] [--until DATE] [--env-file FILE] [--from-json FILE] [--max-rows N] [--json]'); return 0; }
  const since = parseWhen(a.since ?? '7d'), until = parseWhen(a.until);
  let rows, source;
  if (a.from_json) {
    rows = rowsFromJson(fs.readFileSync(a.from_json, 'utf8'), { since, until });
    source = a.from_json;
  } else {
    if (a.env_file) loadEnvFile(a.env_file);
    const uri = env('MONGO_URI');
    if (!uri) { console.error('No MONGO_URI (set it in the environment or pass --env-file), and no --from-json export: nothing to read.'); return 2; }
    const store = openStore({ uri, db: env('MONGO_DB') });
    try { rows = await readRows(store, { since, until, maxRows: Number(a.max_rows) || 200000 }); } finally { await store.close?.(); }
    source = `MongoDB database ${env('MONGO_DB')}`;
  }
  const summary = summariseGenerations(rows);
  const meta = { from: since ? new Date(since * 1000).toISOString() : null, to: until ? new Date(until * 1000).toISOString() : null, source };
  console.log(a.json ? JSON.stringify({ meta, ...summary }, null, 2) : formatReport(summary, meta));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fileURLToPath(pathToFileURL(process.argv[1]))).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e.message || e); process.exit(1); });
}
