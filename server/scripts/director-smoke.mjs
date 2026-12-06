#!/usr/bin/env node
// Smoke test of the art director against the real Gemini: how long a choice takes, and whether ART_DIRECTOR_TIMEOUT_S is
// enough. PAID, but Gemini text calls only: no image is rendered, and no app runtime is built, so there is no image-model
// client, database or CRM in this process.
//
//   node scripts/director-smoke.mjs --photos DIR           what it would do; nothing is called
//   node scripts/director-smoke.mjs --photos DIR --yes     the calls, into bench-out/director-smoke-<time>/
//
// Options: --calls 10  --max-requests 14 (hard stop on generateContent requests, retries included)  --timeout 30
//          --max-usd 0.4 (no further request once the tokens used so far cost this much)  --settings FILE (server/.env)
//          --out DIR (bench-out)
//
// The photos are only read. Each is read once on this machine (no Gemini), then the director is asked about the four designs
// exactly as in production (same prompt, schema, thinking level and small photo), but with a generous time limit, so that the
// real time of every answer is seen. As in production, a question given up on is dropped, not sent again. "Over the limit" is
// then counted against the current ART_DIRECTOR_TIMEOUT_S.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultCatalogue } from '../src/catalogue.js';
import { envNum, loadEnvFile } from '../src/config.js';
import { candidatePool } from '../src/design.js';
import { candidateRows, directorPrompt, validatePicks } from '../src/pipeline/director.js';
import { Gemini, vertexToken } from '../src/providers/gemini.js';
import { planContext, requirementsFrom } from '../src/requirements.js';
import { initCv } from '../src/vision/cv.js';
import { loadRgb, toJpeg } from '../src/vision/image.js';
import { tasks } from '../src/vision/tasks.js';
import { BENCH_BRIEF, listPhotos } from './compare.mjs';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// US dollars per million tokens the spend stop counts with, thinking billed as output. Deliberately high: gemini-3.8-flash is
// $0.75 in and $3.75 out until 2026-12-31 and $1.50 / $7.50 from 2027 (https://aistudio.google.com/docs/pricing, read
// 2026-12-05); these are above both, for a regional Vertex endpoint or a fallback model.
const USD_PER_M = { in: 1.65, out: 8.25 };
const args = { photos: path.join(SERVER, '..', 'bench', 'photos'), calls: 10, maxRequests: 14, maxUsd: 0.4, timeout: 30, yes: false, envFile: path.join(SERVER, '.env'), out: path.join(SERVER, '..', 'bench-out') };
for (let argv = process.argv.slice(2), i = 0; i < argv.length; i++) {
  const k = argv[i];
  if (k === '--yes') args.yes = true;
  else if (k === '--photos') args.photos = path.resolve(argv[++i]);
  else if (k === '--calls') args.calls = Number(argv[++i]);
  else if (k === '--max-requests') args.maxRequests = Number(argv[++i]);
  else if (k === '--timeout') args.timeout = Number(argv[++i]);
  else if (k === '--max-usd') args.maxUsd = Number(argv[++i]);
  else if (k === '--settings') args.envFile = path.resolve(argv[++i]);
  else if (k === '--out') args.out = path.resolve(argv[++i]);
  else throw new Error(`unknown argument ${k}`);
}
if (!(args.calls >= 1 && args.maxRequests >= args.calls)) throw new Error('--max-requests must be at least --calls, and --calls at least 1');

// The second brief is for the calls after every photo has been used once: another building use, so other candidates.
const BRIEFS = [BENCH_BRIEF, { ...BENCH_BRIEF, purpose: { type: 'retail', subtype: 'Showroom' }, systems: [], budget: { tier: 2, magnitude: 65, unsure: false } }];

const photos = listPhotos(args.photos, args.calls);
if (!photos.length) { console.log(`No photos found in ${args.photos}.`); process.exit(1); }
const plan = Array.from({ length: args.calls }, (_, i) => ({ file: photos[i % photos.length], brief: BRIEFS[Math.floor(i / photos.length) % BRIEFS.length] }));
console.log(`Director smoke test: ${args.calls} call(s) over ${photos.length} photo(s); at most ${args.maxRequests} Gemini requests and $${args.maxUsd}. No image is rendered.`);
if (!args.yes) { console.log('Nothing was called. Add --yes to run it.'); process.exit(0); }

loadEnvFile(args.envFile);
// Nothing here uses these; removed so that nothing that is imported can.
for (const k of Object.keys(process.env)) if (/^(BFL_|MONGO_|CRM_|PERCEPTION_|MODAL_)/.test(k)) delete process.env[k];

// Every request to a model goes through here: counted, capped, timed, and its token counts kept.
const requests = [];
const usd = () => requests.reduce((a, r) => a + ((r.usage?.promptTokenCount || 0) * USD_PER_M.in
  + ((r.usage?.candidatesTokenCount || 0) + (r.usage?.thoughtsTokenCount || 0)) * USD_PER_M.out) / 1e6, 0);
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const m = /\/models\/([^/:]+):generateContent/.exec(String(url));
  if (!m) return realFetch(url, init); // the access token
  if (requests.length >= args.maxRequests) throw new Error(`the cap of ${args.maxRequests} Gemini requests is reached`);
  if (usd() >= args.maxUsd) throw new Error(`the cap of $${args.maxUsd} is reached`);
  const entry = { model: m[1], status: null, seconds: null, usage: null };
  requests.push(entry);
  const t = performance.now();
  try {
    const r = await realFetch(url, init);
    entry.status = r.status;
    const body = await r.clone().text();
    try { entry.usage = JSON.parse(body).usageMetadata || null; } catch { /* not JSON */ }
    if (r.status >= 400) entry.error = body.slice(0, 300);
    return r;
  } catch (e) { entry.error = e.name; throw e; } finally { entry.seconds = Math.round((performance.now() - t) / 10) / 100; }
};

await initCv();
const gemini = new Gemini();
if (!gemini.enabled) { console.log('No Gemini credentials.'); process.exit(1); }
if (gemini.vertex) await vertexToken(gemini.sa); // production holds a token already: it is not part of a choice's time
const cat = defaultCatalogue();
const limit = envNum('ART_DIRECTOR_TIMEOUT_S', 9.3);
const run = path.join(args.out, `director-smoke-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`);
fs.mkdirSync(run, { recursive: true });
console.log(`Gemini: ${gemini.vertex ? `Vertex AI, ${gemini.location}` : 'API key'}; production limit ${limit} s; asking with ${args.timeout} s. Results: ${run}`);

const calls = [];
const read = new Map();
for (let i = 0; i < plan.length && requests.length < args.maxRequests && usd() < args.maxUsd; i++) {
  const { file, brief } = plan[i];
  if (!read.has(file)) {
    const img = await loadRgb(fs.readFileSync(file), 2400);
    const orig = await toJpeg(img.data, img.w, img.h, 93);
    const { summary } = await tasks.readPhoto({ workJpeg: orig, facts: {} });
    read.set(file, { summary, small: Buffer.from((await tasks.smallPhoto({ image: orig })).image) });
  }
  const { summary, small } = read.get(file);
  const sess = { _id: `smoke-${i}`, photo: { photo_id: `smoke-${i}`, summary } };
  const ctx = planContext(brief, cat, sess, true);
  const pool = candidatePool(brief, cat, ctx);
  const req = requirementsFrom(brief, summary, cat, ctx);
  const { rows, ids } = candidateRows(pool, cat);
  const prompt = directorPrompt(req, summary, rows, cat);
  const from = requests.length;
  const t = performance.now();
  let answer = null, error = null;
  try { answer = await gemini.pickDesigns(small, prompt, ids, { timeout: args.timeout, signal: AbortSignal.timeout(args.timeout * 1000) }); } catch (e) { error = e.message; }
  const seconds = Math.round((performance.now() - t) / 10) / 100;
  const checked = validatePicks(answer, pool, ids, cat);
  const call = {
    call: i + 1, photo: photos.indexOf(file) + 1, use: brief.purpose.subtype, seconds, answered: !!answer, error,
    candidates: Object.fromEntries(Object.entries(ids).map(([v, l]) => [v, l.length])), prompt_chars: prompt.length, photo_bytes: small.length,
    rejected: checked.reasons, picks: answer?.picks || null, requests: requests.slice(from),
  };
  calls.push(call);
  const last = call.requests.at(-1) || {};
  console.log(`call ${i + 1}/${plan.length}: photo ${call.photo} (${call.use}) ${seconds} s, ${last.model || '-'} HTTP ${last.status ?? '-'}, `
    + `${answer ? `${Object.keys(checked.reasons).length} choice(s) turned down` : 'NO ANSWER'}${call.requests.length > 1 ? `, ${call.requests.length} requests` : ''}`);
  fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ limit_s: limit, asked_with_s: args.timeout, location: gemini.vertex ? gemini.location : 'api_key', calls }, null, 1));
}

/** Nearest-rank percentile. */
const pct = (list, p) => [...list].sort((a, b) => a - b)[Math.max(0, Math.ceil((p / 100) * list.length) - 1)];
const times = calls.map((c) => c.seconds);
const over = (s) => calls.filter((c) => c.seconds > s || !c.answered || Object.keys(c.rejected).length === Object.keys(c.candidates).length).length;
const tokens = requests.reduce((a, r) => ({
  prompt: a.prompt + (r.usage?.promptTokenCount || 0), output: a.output + (r.usage?.candidatesTokenCount || 0), thoughts: a.thoughts + (r.usage?.thoughtsTokenCount || 0),
}), { prompt: 0, output: 0, thoughts: 0 });
const summaryOut = {
  calls: calls.length, requests: requests.length, models: [...new Set(requests.filter((r) => r.status === 200).map((r) => r.model))],
  p50_s: pct(times, 50), p90_s: pct(times, 90), min_s: Math.min(...times), max_s: Math.max(...times),
  fallbacks_at_limit: over(limit), partial: calls.filter((c) => c.answered && Object.keys(c.rejected).length).length,
  fallbacks_at: Object.fromEntries([4, 6, 8, 10, 12, 15].map((s) => [s, over(s)])), tokens,
  usd_at_most: Math.round(usd() * 1e4) / 1e4,
};
fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ limit_s: limit, asked_with_s: args.timeout, location: gemini.vertex ? gemini.location : 'api_key', summary: summaryOut, calls }, null, 1));
console.log(JSON.stringify(summaryOut, null, 1));
