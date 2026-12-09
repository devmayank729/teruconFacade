#!/usr/bin/env node
// Blind side-by-side of designs and first ideas as they are today (A) and with every Phase 5 setting on (B). PAID: real BFL and
// Gemini calls.
//
//   node scripts/compare.mjs                          what it would do and cost; nothing is called
//   node scripts/compare.mjs --yes                    render the pairs into bench-out/compare-<time>/
//   node scripts/compare.mjs --vote <run folder>      the voting page on http://127.0.0.1:8767
//   node scripts/compare.mjs --review [--yes]         the Phase 4 review instead (scripts/review.mjs): four designs against four
//
// Options: --photos DIR (bench/photos)  --n 10  --designs modern,contemporary  --ideas 2  --max-usd (BENCH_MAX_USD, 5)
//          --brief file.json  --out DIR (bench-out)  --settings FILE (server/.env)  --voter NAME  --port 8767  --docs DIR (docs/v3)
//          --review only: --from N (start at photo N, the earlier numbers are not drawn)  --keep RUN (carry the finished buildings before
//          --from over from that review run folder, so one folder holds all the buildings to vote on)
//          A run stops at the first BFL "no credits" answer (HTTP 402): "BFL credits are empty", with the spend so far.
//
// Pass rule (in the saved votes): for designs and for ideas separately, B wins or ties on at least 80% of pairs with at least 14
// voted; and no B image is ticked for invented floors or openings. An idea the check turns down leaves B with nothing to show:
// that pair is not voted, it counts as a loss for B and is listed.
//
// Each photo is read once (no upload route: that would start idea renders), then each design and idea is rendered twice from the
// same reading, A then B, one at a time. A render that would take the estimate past the cap is refused and its pair left out, so
// only whole pairs are voted on. It never touches your database: an in-memory store is used and MONGO_URI is removed. It takes 2
// of BFL's 24 slots (the live site holds 22). The page never learns which side is which; the votes saved to docs/v3 hold no
// images and no photo names.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PRIORITY } from '../src/broker.js';
import { env, envNum, loadEnvFile } from '../src/config.js';
import { MIN_PHOTO_SIDE } from '../src/pipeline/common.js';
import { allowedChanges } from '../src/prompts.js';
import { BrokerReject } from '../src/errors.js';
import { bflPriceUsd } from '../src/pricing.js';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SERVER, '..');
const PHOTO_RE = /\.(jpe?g|png|webp)$/i;

/** The two configurations, passed explicitly to the renderers: nothing is switched in the environment between renders.
 *  Designs use alphaInward, promptVersion and edit; ideas (drawn straight on the photo) use promptVersion and reelCheck. */
export const CONFIGS = {
  A: { label: 'today', alphaInward: false, promptVersion: 'v2', edit: null, reelCheck: false },
  B: { label: 'Phase 5', alphaInward: true, promptVersion: 'v3', edit: { limitS: 60, priority: PRIORITY.SOON }, reelCheck: true },
};

/** The pass mark, applied to designs and to ideas separately. */
export const PASS = { share: 0.8, minVoted: 14 };

/** The brief every bench photo is designed for (--brief merges over it). The floor count comes from the photo read. */
export const BENCH_BRIEF = {
  schema: 'brief.v1', client_rev: 1, door: 'D2', stage: 'review', purpose: { type: 'commercial', subtype: 'Business centre' },
  budget: { tier: 1, magnitude: 45, unsure: false }, scope: { mode: 'all' }, systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }],
  remove: ['vehicles', 'wires'], notes: '', avoid: [],
};

/** What production knows when it plans and draws a visitor's first ideas: the upload comes after purpose and budget only. */
export const ideaBrief = (brief) => Object.fromEntries(['schema', 'client_rev', 'door', 'purpose', 'budget'].filter((k) => k in brief).map((k) => [k, brief[k]]));

/** The check's "what was asked for" text as the list the voting page shows (the same for both pictures of a pair). */
export const askedLines = (text) => String(text).replace(/\.$/, '').split('.\n');

export function parseArgs(argv) {
  const a = {
    yes: false, vote: null, review: false, photos: path.join(REPO, 'bench', 'photos'), n: 10, designs: ['modern', 'contemporary'], ideas: 2, maxUsd: null, brief: null,
    out: path.join(SERVER, 'bench-out'), envFile: path.join(SERVER, '.env'), voter: null, port: 8767, docs: path.join(SERVER, 'docs', 'v3'), help: false,
    from: 1, keep: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
    if (k === '--yes') a.yes = true;
    else if (k === '--review') a.review = true;
    else if (k === '--vote') a.vote = path.resolve(val());
    else if (k === '--photos') a.photos = path.resolve(val());
    else if (k === '--n') a.n = Number(val());
    else if (k === '--designs') a.designs = val().split(',').map((x) => x.trim()).filter(Boolean);
    else if (k === '--ideas') a.ideas = Number(val());
    else if (k === '--max-usd') a.maxUsd = Number(val());
    else if (k === '--brief') a.brief = path.resolve(val());
    else if (k === '--out') a.out = path.resolve(val());
    else if (k === '--settings') a.envFile = path.resolve(val()); // not --env-file: node itself takes that one
    else if (k === '--voter') a.voter = val().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || null;
    else if (k === '--port') a.port = Number(val());
    else if (k === '--from') a.from = Number(val());
    else if (k === '--keep') a.keep = path.resolve(val());
    else if (k === '--docs') a.docs = path.resolve(val());
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!(a.n >= 1)) throw new Error('--n must be at least 1');
  if (!(a.ideas >= 0 && a.ideas <= 4)) throw new Error('--ideas takes 0 to 4 (the ideas of a first round)');
  if (a.maxUsd !== null && !(a.maxUsd > 0)) throw new Error('--max-usd must be above 0');
  if (!Number.isInteger(a.from) || a.from < 1) throw new Error('--from takes a photo number, 1 or more');
  if (a.keep && a.from < 2) throw new Error('--keep needs --from 2 or more: it carries over the buildings before that number');
  return a;
}

const filesIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && !f.name.startsWith('.')).map((f) => f.name).sort() : []);
export const listPhotos = (dir, n) => filesIn(dir).filter((f) => PHOTO_RE.test(f)).slice(0, n).map((f) => path.join(dir, f));
/** Files in the photo folder that will not be used because of their type (an iPhone's HEIC, say). */
export const ignoredFiles = (dir) => filesIn(dir).filter((f) => !PHOTO_RE.test(f));

/** A stand-in for the generation-log record that keeps the provider calls. call() hands back the stored entry, which the
 *  renderers change after their checks; as in the real record an entry without an outcome is 'ok', and the picture that came
 *  out was drawn by the model of the last 'ok' call. */
function callLog() {
  const calls = [], notes = {};
  return {
    calls, notes,
    model: () => [...calls].reverse().find((c) => c.outcome === 'ok')?.model ?? null,
    record: { note: (f) => Object.assign(notes, f), ran() {}, setPrompt() {}, call: (e) => { const entry = { ...e, outcome: e.outcome ?? 'ok' }; calls.push(entry); return entry; } },
  };
}

/** What a vote on the sides means for A and B, using the key the page never sees. */
export function toAB(vote, key) {
  const side = (s) => (key.left === s ? 'left' : 'right');
  return {
    winner: vote.winner === 'tie' ? 'tie' : (side('A') === vote.winner ? 'A' : 'B'),
    invented: { A: !!(side('A') === 'left' ? vote.invented_left : vote.invented_right), B: !!(side('B') === 'left' ? vote.invented_left : vote.invented_right) },
  };
}

/** The gate's numbers, designs and ideas apart. `no_image` are pairs where B had nothing to show: losses for B, not votes. */
export function voteSummary(votes, { pairs = [], no_image: noImage = [] } = {}) {
  const all = Object.values(votes);
  const of = (kind) => {
    const v = all.filter((x) => x.kind === kind);
    const lost = noImage.filter((x) => x.kind === kind).length;
    const judged = v.length + lost;
    const count = (f) => v.filter(f).length;
    const good = count((x) => x.winner !== 'A');
    return {
      pairs: pairs.filter((p) => p.kind === kind).length, voted: v.length, b_wins: count((x) => x.winner === 'B'), ties: count((x) => x.winner === 'tie'),
      a_wins: count((x) => x.winner === 'A'), b_showed_nothing: lost, b_wins_or_ties_share: judged ? Math.round((1000 * good) / judged) / 1000 : null,
      invented_in_b: count((x) => x.invented.B), invented_in_a: count((x) => x.invented.A),
      pass: v.length >= PASS.minVoted && good >= PASS.share * judged - 1e-9,
    };
  };
  const designs = of('design'), ideas = of('idea');
  return { designs, ideas, pass: designs.pass && ideas.pass && designs.invented_in_b + ideas.invented_in_b === 0 };
}

// ------------------------------------------------------------------------------------------------ shared by both runs

/** The cap: every paid render goes through viaBroker with its price estimate, and one that would pass `maxUsd` is refused.
 *  `spend.spent_usd_est` is the running total; `spend.hit` turns true once something was refused.
 *  The first BFL "no credits" answer (HTTP 402, code bfl_credits_empty) stops the whole run: `spend.empty` and `spend.hit` turn
 *  true, the refused render is taken off the total (nothing was drawn or billed), and every later call is refused, so no
 *  fallback model is paid for a run that cannot finish. */
export function capRenders(rt, spend, maxUsd) {
  const viaBroker = rt.viaBroker.bind(rt);
  const round = (n) => Math.round(n * 1e4) / 1e4;
  rt.viaBroker = async (opts, fn) => {
    if (spend.empty) throw new BrokerReject('bench_credits_empty', 'BFL credits are empty');
    let est = 0;
    if (opts.estUsd > 0) {
      if (spend.spent_usd_est + opts.estUsd > maxUsd + 1e-9) { spend.hit = true; throw new BrokerReject('bench_cap', `the $${maxUsd} cap`); }
      est = opts.estUsd;
      spend.spent_usd_est = round(spend.spent_usd_est + est);
    }
    try {
      return await viaBroker(opts, fn);
    } catch (e) {
      if (e?.code === 'bfl_credits_empty') { spend.empty = true; spend.hit = true; spend.spent_usd_est = round(spend.spent_usd_est - est); }
      throw e;
    }
  };
}

/** The closing line of a run that stopped on money, or null: BFL's credits ran out, or the cap was reached. */
export function stopNote(spend, maxUsd) {
  if (spend.empty) return `BFL credits are empty. The run stopped at the first HTTP 402, with about $${spend.spent_usd_est.toFixed(2)} spent on renders before it.`;
  if (spend.hit) return `Stopped at the cap: about $${spend.spent_usd_est.toFixed(2)} of $${maxUsd.toFixed(2)}.`;
  return null;
}

/** One bench photo through the app's photo read, without the upload route (which would start idea renders).
 *  { sid, pid, sess } or { why: 'unreadable' | 'rejected', error } . */
export async function readBenchPhoto(rt, file, brief) {
  const { photoKeys } = await import('../src/pipeline/common.js');
  const { photoJob } = await import('../src/pipeline/photo.js');
  const { newId } = await import('../src/util.js');
  const { loadRgb, toJpeg } = await import('../src/vision/image.js');
  const doc = await rt.store.createSession(brief.door, {});
  const sid = doc._id, pid = newId('ph');
  try {
    const img = await loadRgb(fs.readFileSync(file), 2400);
    if (Math.min(img.w, img.h) < MIN_PHOTO_SIDE) throw new Error('too small, the app would refuse it');
    await rt.media.put(photoKeys(sid, pid).orig, await toJpeg(img.data, img.w, img.h, 93));
    await rt.store.set(sid, { brief, photo: { photo_id: pid, status: 'reading', w: img.w, h: img.h } });
    await photoJob.run(rt, sid, pid); // no ideas are planned and no designs started, so this renders nothing
  } catch (e) { return { why: 'unreadable', error: e.message }; }
  const sess = await rt.store.getSession(sid);
  if ((sess.photo || {}).status !== 'ready') return { why: 'rejected', error: 'rejected by the photo read' };
  return { sid, pid, sess };
}

// ------------------------------------------------------------------------------------------------ rendering

/** What the run will do and cost, printed before anything is called. Reads only the photo files. */
async function describe(args, { photos, all, maxUsd }, out) {
  const { default: sharp } = await import('sharp');
  const designUsd = bflPriceUsd(env('BFL_FINAL_PATH'), env('FINAL_RESOLUTION') === '2k' ? 'match_input' : env('FINAL_RESOLUTION'), 3.98);
  const ideaUsd = bflPriceUsd(env('BFL_REEL_PATH'), env('REEL_RESOLUTION'));
  const designs = photos.length * args.designs.length * 2, ideas = photos.length * args.ideas * 2;
  const total = designs * designUsd + ideas * ideaUsd;
  out(`Photos in ${path.relative(REPO, args.photos) || args.photos}: ${photos.length} to use${all.length > photos.length ? ` of ${all.length} (--n ${args.n})` : ''}`);
  for (let i = 0; i < photos.length; i++) {
    const m = await sharp(photos[i]).metadata().catch(() => null);
    const size = m && m.width ? `${m.width} x ${m.height}${Math.min(m.width, m.height) < MIN_PHOTO_SIDE ? '  TOO SMALL: the app refuses it' : ''}` : 'CANNOT BE READ';
    out(`  ${String(i + 1).padStart(2)}. ${path.basename(photos[i])}  ${size}`);
  }
  const ignored = ignoredFiles(args.photos);
  if (ignored.length) out(`Not used (only jpg, png and webp are): ${ignored.join(', ')}`);
  out(`Designs: ${args.designs.join(' and ')}, A and B for each photo = ${designs} renders, about $${(designs * designUsd).toFixed(2)} ($${designUsd.toFixed(3)} each).`);
  out(`Ideas:   the first ${args.ideas} of each photo's first four, A and B = ${ideas} renders, about $${(ideas * ideaUsd).toFixed(2)} ($${ideaUsd.toFixed(3)} each).`);
  out(`Total about $${total.toFixed(2)} before retries; each rejected attempt adds one. Cap $${maxUsd.toFixed(2)}.${total > maxUsd + 1e-9 ? '  THE CAP IS TOO LOW FOR THIS.' : ''}`);
  out('Not counted: the Gemini checks, and the photo reads (Gemini and your photo-read GPU).');
  out('A is today (prompt v2, no new checks). B is all of Phase 5 on (prompt v3, inward edge, both checks).');
  out(`Pass: B wins or ties on at least ${PASS.share * 100}% of pairs, for designs (${PASS.minVoted} or more voted) and for ideas (${PASS.minVoted} or more voted), and no B image is ticked for invented floors or openings.`);
  out('If the check turns B\'s idea down twice, B has nothing to show: that pair is not voted, counts as a loss for B and is listed.');
  out('An idea pair drawn by two different image models (a refusal or an error) is drawn again once, then left out.');
  out('An idea with no picture on either side is left out (not counted against B); a design with none on either side stops the run.');
  out('A photo the photo read rejects is only found out with --yes, so add a spare or two if you can.');
}

async function render(args, out) {
  loadEnvFile(args.envFile);
  for (const k of ['MONGO_URI', 'CRM_WEBHOOK_URL']) delete process.env[k];
  const maxUsd = args.maxUsd ?? envNum('BENCH_MAX_USD', 5);
  const all = listPhotos(args.photos, Infinity);
  const photos = all.slice(0, args.n);
  if (!photos.length) {
    const ignored = ignoredFiles(args.photos);
    out(`No photos found. Put them (jpg, png or webp) in ${args.photos}.${ignored.length ? ` Not used: ${ignored.join(', ')}` : ''}`);
    return 1;
  }
  await describe(args, { photos, all, maxUsd }, out);
  if (!args.yes) { out('Nothing was called. Add --yes to run it.'); return 0; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const run = path.join(args.out, `compare-${stamp}`);
  for (const d of ['view', 'rejected', 'data']) fs.mkdirSync(path.join(run, d), { recursive: true });
  Object.assign(process.env, {
    DATA_DIR: path.join(run, 'data'), BROKER: '1', BFL_MAX_CONCURRENT: '2', BFL_MIN_CONCURRENT: '1',
    SESSION_MAX_USD: '0', // BENCH_MAX_USD is the cap here
  });

  const { Runtime } = await import('../src/runtime.js');
  const { designContext, planFinals, planReel } = await import('../src/design.js');
  const { photoKeys, loadPhotoInputs } = await import('../src/pipeline/common.js');
  const { registerJobs } = await import('../src/pipeline/index.js');
  const { renderOnPhoto } = await import('../src/pipeline/render.js');
  const { REEL_REJECTED, renderReelFromPhoto } = await import('../src/pipeline/reel.js');
  const { loadRgb, toJpeg } = await import('../src/vision/image.js');

  const rt = registerJobs(new Runtime());
  const key = {};
  const spend = { spent_usd_est: 0, hit: false };
  const results = { run: path.basename(run), date: stamp.slice(0, 10), configs: CONFIGS, max_usd: maxUsd, spent_usd_est: 0, pairs: [], no_image: [], skipped: [] };
  const save = () => {
    results.spent_usd_est = spend.spent_usd_est;
    fs.writeFileSync(path.join(run, 'key.json'), JSON.stringify(key, null, 1));
    fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 1));
  };
  /** Keep a picture outside the vote (a rejected try); returns its path inside the run folder. */
  const keep = (name, image) => { const file = path.join('rejected', `${name}.jpg`); fs.writeFileSync(path.join(run, file), image); return file; };
  try {
    if (!rt.bfl.enabled || !rt.gemini.enabled) { out('BFL_API_KEY and Gemini credentials are both needed (B is checked by Gemini).'); return 1; }
    capRenders(rt, spend, maxUsd);

    const brief = { ...BENCH_BRIEF, ...(args.brief ? JSON.parse(fs.readFileSync(args.brief, 'utf8')) : {}) };
    for (let i = 0; i < photos.length && !spend.hit; i++) {
      const no = i + 1, tag = `p${String(no).padStart(2, '0')}`;
      out(`photo ${no}/${photos.length} (${path.basename(photos[i])}): reading ...`);
      const read = await readBenchPhoto(rt, photos[i], brief);
      if (read.why) {
        out(`photo ${no}: ${read.error}; left out`);
        results.skipped.push({ photo: no, why: read.why });
        continue;
      }
      const { sid, pid, sess } = read;
      const cat = await rt.catalogue();
      const specs = planFinals(brief, cat, designContext(brief, cat, sess));
      for (const d of args.designs) if (!specs[d]) throw new Error(`unknown design "${d}" (one of ${Object.keys(specs).join(', ')})`);
      const early = ideaBrief(brief);
      const ideas = planReel(early, cat, designContext(early, cat, sess), [], [], `bench:${no}`).slice(0, args.ideas);
      const inputs = await loadPhotoInputs(rt, sess, brief);
      const orig = await rt.media.get(photoKeys(sid, pid).orig);
      const shown = await loadRgb(orig, 1600);
      fs.writeFileSync(path.join(run, 'view', `${tag}-photo.jpg`), await toJpeg(shown.data, shown.w, shown.h, 88));

      // One side of a design pair, as the app draws a design.
      const drawDesign = async (name, spec, id, take) => {
        const cfg = CONFIGS[name];
        const attempts = [], log_ = callLog();
        const res = await renderOnPhoto(rt, {
          sess, inputs, brief, spec, path: env('BFL_FINAL_PATH'), resolution: env('FINAL_RESOLUTION'),
          maxAttempts: (Number.parseInt(env('MAX_RETRIES'), 10) || 0) + 1, tag: `${id} ${name}`, item: `${id}-${name}`,
          alphaInward: cfg.alphaInward, promptVersion: cfg.promptVersion, edit: cfg.edit, onAttempt: (a) => attempts.push(a), g: log_.record,
          chain: ['bfl', 'gemini'], // the providers a design had before the fallback chain: no new one (WaveSpeed, Klein) enters a comparison
        });
        const model = res.preview ? null : log_.model(); // a layout draft is not a model's picture
        return {
          image: res.display, nothing: false, failed: res.preview && !res.attempts, unchecked: !!res.unchecked, model, scope: res.scope,
          what: res.preview ? 'layout draft' : 'rendered',
          info: {
            model, layout_draft: res.preview, attempts: res.attempts, reasons: res.reasons, unchecked: !!res.unchecked, alignment: res.metrics.alignment ?? null, check: res.metrics.check ?? null,
            rejected: attempts.filter((a) => !a.ok).map((a) => ({ file: keep(`${id}-${name}-take${take}-try${a.n + 1}`, a.display), reasons: a.reasons, check: a.check })),
          },
        };
      };
      // One side of an idea pair, as the app draws a first idea: straight on the photo, with its model fallbacks.
      const drawIdea = async (name, spec, id, take) => {
        const cfg = CONFIGS[name];
        const tries = [], log_ = callLog();
        const got = await renderReelFromPhoto(rt, orig, spec, cat, `${id} ${name}`, early, log_.record, { sid, rid: `${id}-${name}`, priority: PRIORITY.SOON, isStale: null },
          { version: cfg.promptVersion, check: cfg.reelCheck, onAttempt: (a) => tries.push(a), chain: ['bfl', 'klein', 'gemini'] });
        const nothing = got === REEL_REJECTED;
        const image = got && !nothing ? Buffer.from(got) : null;
        return {
          image, nothing, failed: !nothing && !image, unchecked: !!log_.notes.unchecked, model: image ? log_.model() : null,
          what: nothing ? 'nothing to show (turned down twice)' : image ? 'rendered' : 'no image',
          info: {
            model: image ? log_.model() : null, shown_nothing: nothing, calls: log_.calls.map((c) => ({ model: c.model, outcome: c.outcome })), unchecked: !!log_.notes.unchecked,
            rejected: tries.map((a, n) => ({ a, n })).filter((x) => !x.a.ok).map(({ a, n }) => ({ file: keep(`${id}-${name}-take${take}-try${n + 1}`, a.out), reasons: [a.reason], check: a.check })),
          },
        };
      };

      // Designs and ideas take turns, so a cap stop cannot leave one kind far behind the other.
      const jobs = [];
      for (let k = 0; k < Math.max(args.designs.length, ideas.length); k++) {
        if (args.designs[k]) jobs.push({ kind: 'design', id: `${tag}-${args.designs[k]}`, design: args.designs[k], spec: specs[args.designs[k]], draw: drawDesign });
        if (ideas[k]) jobs.push({ kind: 'idea', id: `${tag}-idea${k + 1}`, idea: k + 1, spec: ideas[k].spec, draw: drawIdea });
      }
      for (const job of jobs) {
        if (spend.hit) break;
        const { id, kind } = job;
        const label = { photo: no, kind, ...(kind === 'design' ? { design: job.design } : { idea: job.idea }) };
        let sides = null, why = null, models = null;
        for (let take = 1; take <= 2 && !spend.hit && !sides; take++) {
          const got = {};
          for (const name of ['A', 'B']) {
            got[name] = await job.draw(name, job.spec, id, take);
            if (spend.hit) break;
            out(`  ${id} ${name}: ${got[name].what}; about $${spend.spent_usd_est.toFixed(2)} so far`);
          }
          if (spend.hit) break;
          const { A, B } = got;
          if (A.failed && B.failed) {
            // No design from either side means the image models are down: stop. An idea can fail on its own (a model that
            // refuses its prompt): it is left out, not drawn again, and the run goes on.
            if (kind === 'design') { out('Neither side produced an image: the image model is not working. Stopping.'); results.stopped = 'no_images'; save(); return 1; }
            why = 'neither_side';
            out(`  ${id}: no picture on either side; left out`);
            break;
          }
          // A pair is only fair, and only safe to show, when B was really checked and both ideas were drawn by the same model.
          // (A design B ends on another model when the check turns BFL's tries down: that is what the app would show.)
          why = B.unchecked ? 'unchecked' : A.failed || B.failed ? 'no_image'
            : kind === 'idea' && !B.nothing && A.model !== B.model ? 'different_models' : null;
          models = why === 'different_models' ? [A.model, B.model] : null;
          if (!why) sides = got;
          else out(`  ${id}: ${why.replace('_', ' ')}${models ? ` (A ${models[0]}, B ${models[1]})` : ''}${take === 1 ? '; drawing the pair again' : '; left out'}`);
        }
        if (!sides) { if (!spend.hit) results.skipped.push({ ...label, why, ...(models ? { models } : {}) }); continue; }
        const { A, B } = sides;
        if (B.nothing) { // nothing to vote on: a loss for B, listed apart
          results.no_image.push({ id, ...label, a_image: keep(`${id}-A`, A.image), A: A.info, B: B.info });
          save();
          continue;
        }
        const asked = askedLines(kind === 'design' ? allowedChanges(job.spec, cat, A.scope, brief.remove) : allowedChanges(job.spec, cat));
        const left = crypto.randomInt(2) ? 'A' : 'B';
        const right = left === 'A' ? 'B' : 'A';
        fs.writeFileSync(path.join(run, 'view', `${id}-left.jpg`), sides[left].image);
        fs.writeFileSync(path.join(run, 'view', `${id}-right.jpg`), sides[right].image);
        key[id] = { left, right };
        results.pairs.push({ id, ...label, asked, A: A.info, B: B.info });
        save();
      }
    }
    if (spend.hit) { results.stopped = spend.empty ? 'bfl_credits_empty' : 'cap'; out(stopNote(spend, maxUsd)); }
    save();
    const of = (list, kind) => list.filter((p) => p.kind === kind).length;
    out(`To vote on: ${of(results.pairs, 'design')} design pair(s), ${of(results.pairs, 'idea')} idea pair(s). Idea pairs where B showed nothing: ${results.no_image.length}. Left out: ${results.skipped.length}. About $${spend.spent_usd_est.toFixed(2)} spent on renders.`);
    out(`Vote with:  node scripts/compare.mjs --vote ${run}`);
    return results.pairs.length && !spend.empty ? 0 : 1;
  } finally {
    await rt.close();
  }
}

// ------------------------------------------------------------------------------------------------ voting

const PAGE = `<!doctype html><meta charset="utf-8"><title>Which is better?</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:24px;max-width:1500px}img{width:100%;border-radius:8px;background:#eee}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:12px}button{font:inherit;padding:10px 18px;margin-right:8px;border-radius:8px;border:1px solid #999;background:#fff;cursor:pointer}
.ref{max-width:520px}.list{white-space:pre-line;max-width:1000px;margin:4px 0;color:#333;font-size:14px}label{display:block;margin:8px 0}</style>
<h2 id="h">Loading</h2><div id="v" hidden>
<div class="ref"><p>The photo as taken</p><img id="p" alt="original photo"></div>
<p><b>Asked for on both pictures</b> (intended, so not invented):</p><p class="list" id="a"></p>
<div class="pair"><div><p><b>Left</b></p><img id="l" alt="left"><label><input type="checkbox" id="il"> Left has invented floors, balconies or windows</label></div>
<div><p><b>Right</b></p><img id="r" alt="right"><label><input type="checkbox" id="ir"> Right has invented floors, balconies or windows</label></div></div>
<p><button data-w="left">Left is better</button><button data-w="tie">No difference</button><button data-w="right">Right is better</button></p></div>
<script>
let todo=[],done=0,total=0,items={};
const $=(i)=>document.getElementById(i);
function show(){ const id=todo[0]; $('v').hidden=!id;
  $('h').textContent=id?((items[id].kind==='idea'?'Idea':'Design')+' · pair '+(done+1)+' of '+total):'All '+total+' pairs are voted. Thank you.';
  if(!id)return; $('a').textContent=items[id].asked.map(x=>'• '+x).join('\\n'); $('p').src='img/'+id.split('-')[0]+'-photo.jpg'; $('l').src='img/'+id+'-left.jpg'; $('r').src='img/'+id+'-right.jpg'; $('il').checked=$('ir').checked=false; scrollTo(0,0); }
fetch('state').then(r=>r.json()).then(s=>{todo=s.todo;total=s.total;items=s.items;done=total-todo.length;show();});
document.querySelectorAll('button').forEach(b=>b.onclick=async()=>{ const r=await fetch('vote',{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({pair:todo[0],winner:b.dataset.w,invented_left:$('il').checked,invented_right:$('ir').checked})});
  if(!r.ok){alert('The vote was not saved.');return;} todo.shift();done++;show(); });
</script>`;

/** The voting page for a run folder. Serves only the pictures it names; the key stays here. */
export function voteServer(args) {
  const run = args.vote;
  const key = JSON.parse(fs.readFileSync(path.join(run, 'key.json'), 'utf8'));
  const results = JSON.parse(fs.readFileSync(path.join(run, 'results.json'), 'utf8'));
  const file = path.join(args.docs, `compare-${results.date}-votes${args.voter ? `-${args.voter}` : ''}.json`);
  const load = () => {
    if (!fs.existsSync(file)) return {};
    const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    return prev.run === results.run ? prev.votes : {};
  };
  const votes = load();
  const ids = Object.keys(key);
  const server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    const json = (code, obj) => send(code, 'application/json', JSON.stringify(obj));
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
    if (req.method === 'GET' && url.pathname === '/state') { // what each pair is and what was asked for: never which side is which
      return json(200, { total: ids.length, todo: ids.filter((id) => !votes[id]), items: Object.fromEntries(results.pairs.map((p) => [p.id, { kind: p.kind, asked: p.asked }])) });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/img/')) {
      const name = url.pathname.slice(5);
      const allowed = ids.some((id) => name === `${id}-left.jpg` || name === `${id}-right.jpg` || name === `${id.split('-')[0]}-photo.jpg`);
      return allowed ? send(200, 'image/jpeg', fs.readFileSync(path.join(run, 'view', name))) : json(404, { error: 'not found' });
    }
    if (req.method === 'POST' && url.pathname === '/vote') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        let v;
        try { v = JSON.parse(body); } catch { return json(400, { error: 'bad body' }); }
        if (!Object.hasOwn(key, v.pair) || !['left', 'right', 'tie'].includes(v.winner)) return json(400, { error: 'bad vote' });
        const pair = results.pairs.find((p) => p.id === v.pair);
        const which = pair.kind === 'design' ? { design: pair.design } : { idea: pair.idea };
        votes[v.pair] = { kind: pair.kind, photo: pair.photo, ...which, left_was: key[v.pair].left, ...toAB(v, key[v.pair]) };
        fs.mkdirSync(args.docs, { recursive: true });
        const nothing = (results.no_image || []).map((x) => ({ id: x.id, kind: x.kind, photo: x.photo }));
        fs.writeFileSync(file, JSON.stringify({ run: results.run, voter: args.voter, saved_at: new Date().toISOString(), summary: voteSummary(votes, results), b_showed_nothing: nothing, votes }, null, 1) + '\n');
        return json(200, { ok: true });
      });
      return undefined;
    }
    return json(404, { error: 'not found' });
  });
  return { server, file };
}

export async function main(argv = process.argv.slice(2), out = console.log) {
  const args = parseArgs(argv);
  if (args.help) { // the header comment of this file
    const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1);
    out(lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return 0;
  }
  if (args.vote) {
    const isReview = JSON.parse(fs.readFileSync(path.join(args.vote, 'results.json'), 'utf8')).mode === 'review';
    const { server, file } = isReview ? (await import('./review.mjs')).reviewServer(args) : voteServer(args);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(args.port, '127.0.0.1', resolve); });
    out(`Vote at http://127.0.0.1:${server.address().port}  (votes are saved to ${path.relative(REPO, file)}). Press Ctrl-C when done.`);
    return new Promise(() => {});
  }
  if (args.review) return (await import('./review.mjs')).review(args, out);
  return render(args, out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e.message || e); process.exit(2); });
}
