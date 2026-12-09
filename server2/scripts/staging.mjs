#!/usr/bin/env node
// Real staging run (v3 plan, Phase 8; PAID). N visitors upload at the same time against the app running in this process with the
// REAL providers (BFL, Gemini, the Modal GPU photo reader) from server/.env, using bench photos. Each visitor is the one of the load
// test (scripts/loadtest.mjs: upload, photo read, brief with start_finals, "More ideas" once, wait for 4 ideas, 4 more ideas, 4 designs).
//
//   node scripts/staging.mjs --photos ../bench/photos [--sessions 5] [--pick a.jpg,b.jpg] [--max-usd 4.5] [--spread 1]
//                            [--no-more] [--timeout-s 1500] [--label NAME] [--out DIR]        dry run: what it would do and cost
//   node scripts/staging.mjs ... --yes                                                          paid
//
// The cap is counted on what BFL REPORTS it charged (the `cost` of each submit answer: credits, 1 credit = $0.01), not on our list
// estimate (about twice the bill on FLUX 3.1 while BFL's promotion runs; the same on FLUX 3). A new BFL call is refused (it fails like a provider error, so the usual
// fallbacks apply) when the reported spend, plus the list estimate of every call BFL has not accepted yet, plus this call's estimate
// would pass the cap. Price surprise: the first call of each kind (idea, design, HD copy) that BFL accepts is checked: if its reported
// cost is more than 25% above its estimate, every further BFL call is refused (the run ends and says why). Nothing retries a paid call.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnvFile, env } from '../src/config.js';
import { RenderError } from '../src/errors.js';
import { bflFamily, bflModelId, bflPriceUsd } from '../src/pricing.js';
import { summariseGenerations } from './genlog-report.mjs';
import { runSession } from './loadtest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const REPO = path.resolve(SERVER, '..');
const clock = () => performance.now() / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r2 = (n) => (Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
const r3 = (n) => (Number.isFinite(n) ? Math.round(n * 1000) / 1000 : null);
const IMAGE = /\.(jpe?g|png|webp)$/i;
const MIME = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

export function parseArgs(argv) {
  const a = { sessions: 5, photos: null, pick: null, maxUsd: 4.5, spread: 1, more: true, timeoutS: 1500, label: null, out: path.join(SERVER, 'docs', 'v3'), yes: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], val = () => argv[++i];
    if (k === '--sessions') a.sessions = Number(val());
    else if (k === '--photos') a.photos = path.resolve(val());
    else if (k === '--pick') a.pick = val().split(',').map((s) => s.trim()).filter(Boolean);
    else if (k === '--max-usd') a.maxUsd = Number(val());
    else if (k === '--spread') a.spread = Number(val());
    else if (k === '--timeout-s') a.timeoutS = Number(val());
    else if (k === '--label') a.label = val();
    else if (k === '--out') a.out = path.resolve(val());
    else if (k === '--no-more') a.more = false;
    else if (k === '--yes') a.yes = true;
    else if (k === '-h' || k === '--help') a.help = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!(a.sessions >= 1)) throw new Error('--sessions must be at least 1');
  if (!(a.maxUsd > 0)) throw new Error('--max-usd must be above 0');
  return a;
}

/** The photos the visitors use: --pick names (in that order) or the folder's images in name order, repeated if there are fewer than visitors. */
export function choosePhotos(dir, pick, n) {
  const all = fs.readdirSync(dir).filter((f) => IMAGE.test(f)).sort();
  const names = pick && pick.length ? pick : all;
  for (const p of names) if (!all.includes(p)) throw new Error(`no photo ${p} in ${dir}`);
  if (!names.length) throw new Error(`no photos in ${dir}`);
  return Array.from({ length: n }, (_, i) => names[i % names.length]);
}

/** List-price estimate of one visitor's BFL work (4 ideas, "More ideas" 4, 4 designs at the final canvas of about 4 MP). */
export function sessionEstimateUsd(more = true) {
  const idea = bflPriceUsd(env('BFL_REEL_PATH'), env('REEL_RESOLUTION'));
  const design = bflPriceUsd(env('BFL_FINAL_PATH'), 'match_input', 3.98);
  const ideas = (more ? 8 : 4) * idea;
  return { ideas, designs: 4 * design, total: ideas + 4 * design, idea, design };
}

/** Wraps bfl.generate with the cap and the price-surprise stop, and keeps the ledger of what BFL reported, by kind and by visitor. */
export function guardBfl(bfl, { maxUsd, log = () => {} }) {
  const ledger = { reported_usd: 0, accepted: 0, inflight_est: 0, refused: 0, stopped: null, capped: false, kinds: {}, bySession: {} };
  const orig = bfl.generate.bind(bfl);
  // The tags the pipeline gives its BFL calls: "reel <sid8> <variant> <id>", "final <sid8> <variant>", "hd <sid8> <variant>".
  const kindOf = (tag) => (/^reel /.test(tag) ? 'idea' : /^hd /.test(tag) ? 'hd' : 'design');
  const sidOf = (tag) => (/^(?:final|hd|reel) ([0-9a-f]{8})/.exec(tag) || [])[1] || 'unknown';
  bfl.generate = async (path_, prompt, refs, resolution, aspect, timeout, tag = '', opts = {}) => {
    const kind = kindOf(String(tag)), sid = sidOf(String(tag));
    const est = bflPriceUsd(path_, resolution, null, opts.mode);
    if (ledger.stopped) { ledger.refused++; throw new RenderError('bfl_rejected', `staging stopped: ${ledger.stopped}`); }
    if (ledger.reported_usd + ledger.inflight_est + est > maxUsd) {
      ledger.refused++;
      if (!ledger.capped) { ledger.capped = true; log(`cap reached: BFL reported $${ledger.reported_usd.toFixed(3)}, about $${ledger.inflight_est.toFixed(2)} not yet accepted; further BFL calls are refused`); }
      throw new RenderError('bfl_rejected', 'staging cap reached');
    }
    let pending = est; // counted at its estimate until BFL accepts the task and reports its cost
    ledger.inflight_est += est;
    const release = () => { ledger.inflight_est -= pending; pending = 0; };
    const k = (ledger.kinds[kind] ||= { calls: 0, accepted: 0, est_usd: 0, reported_usd: 0, checked: false });
    const s = (ledger.bySession[sid] ||= { accepted: 0, est_usd: 0, reported_usd: 0 });
    k.calls++;
    const onAccepted = (info) => {
      const usd = Number.isFinite(Number(info?.cost)) && info?.cost !== null ? Number(info.cost) / 100 : est; // BFL did not say: the estimate counts
      release();
      ledger.reported_usd += usd; ledger.accepted++;
      k.accepted++; k.est_usd += est; k.reported_usd += usd; s.accepted++; s.est_usd += est; s.reported_usd += usd;
      if (!k.checked) {
        k.checked = true;
        if (usd > 1.25 * est) { ledger.stopped = `the first ${kind} BFL accepted was billed $${usd.toFixed(3)} against an estimate of $${est.toFixed(3)} (more than 25% above)`; log(`PRICE SURPRISE: ${ledger.stopped}; further BFL calls are refused`); }
      }
    };
    try { return await orig(path_, prompt, refs, resolution, aspect, timeout, tag, { ...opts, onAccepted }); } finally { release(); }
  };
  return ledger;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help || !args.photos) { console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 17).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); return args.help ? 0 : 1; }
  loadEnvFile(path.join(SERVER, '.env'));
  const names = choosePhotos(args.photos, args.pick, args.sessions);
  const est = sessionEstimateUsd(args.more);
  console.log(`Staging run: ${args.sessions} visitor(s), photos ${names.join(', ')}`);
  console.log(`Models: designs ${bflModelId(env('BFL_FINAL_PATH'))}, ideas ${bflModelId(env('BFL_REEL_PATH'))}. One visitor at list prices: ${args.more ? 8 : 4} ideas at $${est.idea.toFixed(3)} + 4 designs at $${est.design.toFixed(3)} = $${est.total.toFixed(2)};`
    + ` ${args.sessions} visitors about $${(est.total * args.sessions).toFixed(2)} at list${[env('BFL_FINAL_PATH'), env('BFL_REEL_PATH')].some((p) => bflFamily(p) === 'flux31') ? ' (BFL bills about half on FLUX 3.1 while its promotion runs, until 17 December)' : ''}. Cap $${args.maxUsd.toFixed(2)}, counted on BFL's reported cost.`);
  if (!args.yes) { console.log('Dry run: nothing was called. Add --yes to spend.'); return 0; }
  for (const k of ['BFL_API_KEY', 'PERCEPTION_URL']) if (!env(k)) { console.log(`${k} is not set in server/.env; stopping`); return 1; }

  Object.assign(process.env, { SIGNING_KEY: 'staging-signing-key-0123456789abcdef', ADMIN_TOKEN: 'staging-admin-token-0123456789', RATE_LIMIT: '0', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-staging-')) });
  delete process.env.MONGO_URI; // a MemoryStore: nothing touches a database
  process.env.RENDER_CHAIN = 'bfl,klein,gemini'; // this run's money cap counts BFL's reported cost: WaveSpeed spend would be outside it
  const { start } = await import('../src/server.js');
  const app = await start({ port: 0, settings: false, background: false });
  const base = `http://127.0.0.1:${app.port}`, rt = app.rt;
  const ledger = guardBfl(rt.bfl, { maxUsd: args.maxUsd, log: (m) => console.log(m) });
  const T0 = clock(), deadline = T0 + args.timeoutS;
  const startAt = Array.from({ length: args.sessions }, (_, i) => (args.sessions > 1 ? (args.spread * i) / (args.sessions - 1) : 0));
  const briefExtra = { scope: { mode: 'all', floors: [], zones: [], mask_id: null }, floors: { value: 0, confirmed: false } };
  const recs = await Promise.all(names.map((n, i) => runSession(i, { base, T0, startAt: startAt[i], photo: fs.readFileSync(path.join(args.photos, n)), mime: MIME[path.extname(n).toLowerCase()] || 'image/jpeg', fileName: n, args: { thinkS: 0, more: args.more }, deadline, briefExtra })));
  await Promise.race([rt.renders.onIdle(), sleep(60_000)]);

  const rows = await rt.store.listGenerations({ limit: 20000, slim: true });
  const g = summariseGenerations(rows);
  const bfl = rt.bfl.snapshot();
  const sessions = recs.map(({ sid, ...r }, i) => ({ photo: names[i], reported_usd: r3(ledger.bySession[(sid || '').slice(0, 8)]?.reported_usd ?? 0), est_usd: r3(ledger.bySession[(sid || '').slice(0, 8)]?.est_usd ?? 0), ...r }));
  const report = {
    meta: { date: new Date().toISOString().slice(0, 10), label: args.label || `staging-${args.sessions}`, sessions: args.sessions, photos: names, models: { final: bflModelId(env('BFL_FINAL_PATH')), reel: bflModelId(env('BFL_REEL_PATH')) }, max_usd: args.maxUsd, more: args.more },
    sessions, bfl: { ...bfl, reported_usd: r3(ledger.reported_usd) },
    ledger: { reported_usd: r3(ledger.reported_usd), accepted: ledger.accepted, refused: ledger.refused, stopped: ledger.stopped, capped: ledger.capped, kinds: ledger.kinds },
    genlog: g,
  };
  const complete = recs.filter((r) => r.complete).length;
  const estAll = Object.values(ledger.kinds).reduce((a, k) => a + k.est_usd, 0);
  console.log(`\n${complete} of ${args.sessions} visitors complete. BFL reported $${r2(ledger.reported_usd)} for ${ledger.accepted} accepted call(s); list estimate of those $${r2(estAll)}; 429s ${bfl.http429}, busy hand-backs ${bfl.busy_handed_back}.`);
  for (const [k, v] of Object.entries(ledger.kinds)) console.log(`  ${k}: ${v.accepted} accepted, reported $${r3(v.reported_usd)}, estimate $${r3(v.est_usd)}`);
  if (ledger.stopped) console.log(`STOPPED: ${ledger.stopped}`);
  if (ledger.capped) console.log(`CAPPED: ${ledger.refused} BFL call(s) were refused at the cap.`);
  fs.mkdirSync(args.out, { recursive: true });
  const file = path.join(args.out, `staging-${report.meta.date}-${report.meta.label}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 1) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), file) || file}`);
  await app.close();
  return complete === args.sessions && !ledger.stopped ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e.message || e); process.exit(2); });
}
