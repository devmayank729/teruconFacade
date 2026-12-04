#!/usr/bin/env node
// Blind side-by-side of the designs as they are today (A) and with every Phase 5 setting on (B). PAID: real BFL and Gemini calls.
//
//   node scripts/compare.mjs                          what it would do and cost; nothing is called
//   node scripts/compare.mjs --yes                    render the pairs into bench-out/compare-<time>/
//   node scripts/compare.mjs --vote <run folder>      the voting page on http://127.0.0.1:8765
//
// Options: --photos DIR (bench/photos)  --n 10  --designs modern,contemporary  --max-usd (BENCH_MAX_USD, 5)  --brief file.json
//          --out DIR (bench-out)  --settings FILE (server/.env)  --voter NAME  --port 8765  --docs DIR (docs/v3)
//
// Each photo is read once (no upload route: that would start idea renders), then every design is rendered twice from the same
// reading, A then B, one at a time. A render that would take the estimate past the cap is refused and its pair left out, so only
// whole pairs are voted on. It never touches your database: an in-memory store is used and MONGO_URI is removed. It takes 2 of
// BFL's 24 slots (the live site holds 22). The page never learns which side is which; the votes saved to docs/v3 hold no images
// and no photo names.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PRIORITY } from '../src/broker.js';
import { env, envNum, loadEnvFile } from '../src/config.js';
import { BrokerReject } from '../src/errors.js';
import { bflPriceUsd } from '../src/pricing.js';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SERVER, '..');
const PHOTO_RE = /\.(jpe?g|png|webp)$/i;

/** The two configurations, passed explicitly to the renderer: nothing is switched in the environment between renders. */
export const CONFIGS = {
  A: { label: 'today', alphaInward: false, promptVersion: 'v2', edit: null },
  B: { label: 'Phase 5', alphaInward: true, promptVersion: 'v3', edit: { limitS: 60, priority: PRIORITY.SOON } },
};

/** The brief every bench photo is designed for (--brief merges over it). The floor count comes from the photo read. */
export const BENCH_BRIEF = {
  schema: 'brief.v1', client_rev: 1, door: 'D2', stage: 'review', purpose: { type: 'commercial', subtype: 'Business centre' },
  budget: { tier: 1, magnitude: 45, unsure: false }, scope: { mode: 'all' }, systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }],
  remove: ['vehicles', 'wires'], notes: '', avoid: [],
};

export function parseArgs(argv) {
  const a = {
    yes: false, vote: null, photos: path.join(REPO, 'bench', 'photos'), n: 10, designs: ['modern', 'contemporary'], maxUsd: null, brief: null,
    out: path.join(REPO, 'bench-out'), envFile: path.join(SERVER, '.env'), voter: null, port: 8765, docs: path.join(REPO, 'docs', 'v3'), help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
    if (k === '--yes') a.yes = true;
    else if (k === '--vote') a.vote = path.resolve(val());
    else if (k === '--photos') a.photos = path.resolve(val());
    else if (k === '--n') a.n = Number(val());
    else if (k === '--designs') a.designs = val().split(',').map((x) => x.trim()).filter(Boolean);
    else if (k === '--max-usd') a.maxUsd = Number(val());
    else if (k === '--brief') a.brief = path.resolve(val());
    else if (k === '--out') a.out = path.resolve(val());
    else if (k === '--settings') a.envFile = path.resolve(val()); // not --env-file: node itself takes that one
    else if (k === '--voter') a.voter = val().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || null;
    else if (k === '--port') a.port = Number(val());
    else if (k === '--docs') a.docs = path.resolve(val());
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!(a.n >= 1)) throw new Error('--n must be at least 1');
  if (a.maxUsd !== null && !(a.maxUsd > 0)) throw new Error('--max-usd must be above 0');
  return a;
}

export const listPhotos = (dir, n) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => PHOTO_RE.test(f)).sort().slice(0, n).map((f) => path.join(dir, f)) : []);

/** What a vote on the sides means for A and B, using the key the page never sees. */
export function toAB(vote, key) {
  const side = (s) => (key.left === s ? 'left' : 'right');
  return {
    winner: vote.winner === 'tie' ? 'tie' : (side('A') === vote.winner ? 'A' : 'B'),
    invented: { A: !!(side('A') === 'left' ? vote.invented_left : vote.invented_right), B: !!(side('B') === 'left' ? vote.invented_left : vote.invented_right) },
  };
}

/** The gate's numbers: B wins or ties on how many pairs, and on how many pairs B was ticked for invented floors or openings. */
export function voteSummary(votes, pairs) {
  const v = Object.values(votes);
  const count = (f) => v.filter(f).length;
  return {
    pairs, voted: v.length, b_wins: count((x) => x.winner === 'B'), ties: count((x) => x.winner === 'tie'), a_wins: count((x) => x.winner === 'A'),
    b_wins_or_ties_share: v.length ? Math.round((1000 * count((x) => x.winner !== 'A')) / v.length) / 1000 : null,
    pairs_with_invented_in_b: count((x) => x.invented.B), pairs_with_invented_in_a: count((x) => x.invented.A),
  };
}

// ------------------------------------------------------------------------------------------------ rendering

async function render(args, out) {
  loadEnvFile(args.envFile);
  for (const k of ['MONGO_URI', 'CRM_WEBHOOK_URL']) delete process.env[k];
  const maxUsd = args.maxUsd ?? envNum('BENCH_MAX_USD', 5);
  const photos = listPhotos(args.photos, args.n);
  const perRender = bflPriceUsd(env('BFL_FINAL_PATH'), env('FINAL_RESOLUTION') === '2k' ? 'match_input' : env('FINAL_RESOLUTION'), 3.98);
  const planned = photos.length * args.designs.length * 2;
  out(`${photos.length} photo(s) from ${path.relative(REPO, args.photos) || args.photos}, designs ${args.designs.join(' and ')}, A (today) and B (Phase 5): ${planned} renders.`);
  out(`About $${(planned * perRender).toFixed(2)} at $${perRender.toFixed(3)} a render; each rejected attempt adds one. The cap is $${maxUsd.toFixed(2)} (Gemini checks and the photo reads are not counted).`);
  if (!photos.length) { out(`No photos found. Put them (jpg, png or webp) in ${args.photos}.`); return 1; }
  if (!args.yes) { out('Nothing was called. Add --yes to run it.'); return 0; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const run = path.join(args.out, `compare-${stamp}`);
  for (const d of ['view', 'rejected', 'data']) fs.mkdirSync(path.join(run, d), { recursive: true });
  Object.assign(process.env, {
    DATA_DIR: path.join(run, 'data'), BROKER: '1', BFL_MAX_CONCURRENT: '2', BFL_MIN_CONCURRENT: '1',
    SESSION_MAX_USD: '0', // BENCH_MAX_USD is the cap here
  });

  const { Runtime } = await import('../src/runtime.js');
  const { designContext, planFinals } = await import('../src/design.js');
  const { photoKeys, loadPhotoInputs } = await import('../src/pipeline/common.js');
  const { photoJob } = await import('../src/pipeline/photo.js');
  const { registerJobs } = await import('../src/pipeline/index.js');
  const { renderOnPhoto } = await import('../src/pipeline/render.js');
  const { newId } = await import('../src/util.js');
  const { loadRgb, toJpeg } = await import('../src/vision/image.js');

  const rt = registerJobs(new Runtime());
  const key = {}, results = { run: path.basename(run), date: stamp.slice(0, 10), configs: CONFIGS, max_usd: maxUsd, spent_usd_est: 0, pairs: [], skipped: [] };
  const save = () => {
    fs.writeFileSync(path.join(run, 'key.json'), JSON.stringify(key, null, 1));
    fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 1));
  };
  try {
    if (!rt.bfl.enabled || !rt.gemini.enabled) { out('BFL_API_KEY and Gemini credentials are both needed (B is checked by Gemini).'); return 1; }
    // The cap: every paid render goes through viaBroker with its price estimate. One that would pass the cap is refused.
    let capHit = false;
    const viaBroker = rt.viaBroker.bind(rt);
    rt.viaBroker = (opts, fn) => {
      if (opts.estUsd > 0) {
        if (results.spent_usd_est + opts.estUsd > maxUsd + 1e-9) { capHit = true; return Promise.reject(new BrokerReject('bench_cap', `the $${maxUsd} cap`)); }
        results.spent_usd_est = Math.round((results.spent_usd_est + opts.estUsd) * 1e4) / 1e4;
      }
      return viaBroker(opts, fn);
    };

    const brief = { ...BENCH_BRIEF, ...(args.brief ? JSON.parse(fs.readFileSync(args.brief, 'utf8')) : {}) };
    for (let i = 0; i < photos.length && !capHit; i++) {
      const no = i + 1, tag = `p${String(no).padStart(2, '0')}`;
      const doc = await rt.store.createSession(brief.door, {});
      const sid = doc._id, pid = newId('ph');
      try {
        const img = await loadRgb(fs.readFileSync(photos[i]), 2400);
        await rt.media.put(photoKeys(sid, pid).orig, await toJpeg(img.data, img.w, img.h, 93));
        await rt.store.set(sid, { brief, photo: { photo_id: pid, status: 'reading', w: img.w, h: img.h } });
        out(`photo ${no}/${photos.length} (${path.basename(photos[i])}): reading ...`);
        await photoJob.run(rt, sid, pid); // no ideas are planned and no designs started, so this renders nothing
      } catch (e) {
        out(`photo ${no}: could not be read (${e.message}); left out`);
        results.skipped.push({ photo: no, why: 'unreadable' });
        continue;
      }
      const sess = await rt.store.getSession(sid);
      if ((sess.photo || {}).status !== 'ready') { out(`photo ${no}: rejected by the photo read; left out`); results.skipped.push({ photo: no, why: 'rejected' }); continue; }
      const cat = await rt.catalogue();
      const specs = planFinals(brief, cat, designContext(brief, cat, sess));
      const inputs = await loadPhotoInputs(rt, sess, brief);
      const original = await loadRgb(await rt.media.get(photoKeys(sid, pid).orig), 1600);
      fs.writeFileSync(path.join(run, 'view', `${tag}-photo.jpg`), await toJpeg(original.data, original.w, original.h, 88));

      for (const design of args.designs) {
        if (capHit) break;
        if (!specs[design]) throw new Error(`unknown design "${design}" (one of ${Object.keys(specs).join(', ')})`);
        const id = `${tag}-${design}`;
        let sides = null;
        for (let take = 1; take <= 2 && !capHit; take++) { // a B image that could not be checked: draw the pair again, once
          const got = {};
          for (const name of ['A', 'B']) {
            const cfg = CONFIGS[name];
            const attempts = [];
            const res = await renderOnPhoto(rt, {
              sess, inputs, brief, spec: specs[design], path: env('BFL_FINAL_PATH'), resolution: env('FINAL_RESOLUTION'),
              maxAttempts: (Number.parseInt(env('MAX_RETRIES'), 10) || 0) + 1, tag: `${id} ${name}`,
              alphaInward: cfg.alphaInward, promptVersion: cfg.promptVersion, edit: cfg.edit,
              onAttempt: (a) => attempts.push(a),
            });
            const rejected = attempts.filter((a) => !a.ok).map((a) => {
              const file = path.join('rejected', `${id}-${name}-take${take}-try${a.n + 1}.jpg`);
              fs.writeFileSync(path.join(run, file), a.display);
              return { file, reasons: a.reasons, check: a.check };
            });
            got[name] = {
              display: res.display,
              info: {
                layout_draft: res.preview, attempts: res.attempts, reasons: res.reasons, unchecked: !!res.unchecked,
                alignment: res.metrics.alignment ?? null, check: res.metrics.check ?? null, rejected,
              },
            };
            out(`  ${id} ${name}: ${res.preview ? 'layout draft' : 'rendered'} after ${res.attempts} attempt(s)${res.reasons.length ? ` [${res.reasons.join(', ')}]` : ''}; about $${results.spent_usd_est.toFixed(2)} so far`);
            if (capHit) break;
          }
          if (capHit) break;
          const broken = ['A', 'B'].filter((x) => got[x].info.layout_draft && !got[x].info.attempts);
          if (broken.length === 2) { out('Neither side produced a single image: the image model is not working. Stopping.'); results.stopped = 'no_images'; save(); return 1; }
          if (!got.B.info.unchecked) { sides = got; break; }
          out(`  ${id}: B could not be checked${take === 1 ? '; drawing the pair again' : '; left out'}`);
        }
        if (!sides) { if (!capHit) results.skipped.push({ photo: no, design, why: 'unchecked' }); continue; }
        const left = crypto.randomInt(2) ? 'A' : 'B';
        const right = left === 'A' ? 'B' : 'A';
        fs.writeFileSync(path.join(run, 'view', `${id}-left.jpg`), sides[left].display);
        fs.writeFileSync(path.join(run, 'view', `${id}-right.jpg`), sides[right].display);
        key[id] = { left, right };
        results.pairs.push({ id, photo: no, design, A: sides.A.info, B: sides.B.info });
        save();
      }
    }
    if (capHit) { results.stopped = 'cap'; out(`Stopped at the cap: about $${results.spent_usd_est.toFixed(2)} of $${maxUsd.toFixed(2)}.`); }
    save();
    out(`${results.pairs.length} pair(s) ready, ${results.skipped.length} left out, about $${results.spent_usd_est.toFixed(2)} spent on renders.`);
    out(`Vote with:  node scripts/compare.mjs --vote ${run}`);
    return results.pairs.length ? 0 : 1;
  } finally {
    await rt.close();
  }
}

// ------------------------------------------------------------------------------------------------ voting

const PAGE = `<!doctype html><meta charset="utf-8"><title>Which is better?</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:24px;max-width:1500px}img{width:100%;border-radius:8px;background:#eee}
.pair{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:12px}button{font:inherit;padding:10px 18px;margin-right:8px;border-radius:8px;border:1px solid #999;background:#fff;cursor:pointer}
.ref{max-width:520px}label{display:block;margin:8px 0}</style>
<h2 id="h">Loading</h2><div id="v" hidden>
<div class="ref"><p>The photo as taken</p><img id="p" alt="original photo"></div>
<div class="pair"><div><p><b>Left</b></p><img id="l" alt="left"><label><input type="checkbox" id="il"> Left has invented floors, balconies or windows</label></div>
<div><p><b>Right</b></p><img id="r" alt="right"><label><input type="checkbox" id="ir"> Right has invented floors, balconies or windows</label></div></div>
<p><button data-w="left">Left is better</button><button data-w="tie">No difference</button><button data-w="right">Right is better</button></p></div>
<script>
let todo=[],done=0,total=0;
const $=(i)=>document.getElementById(i);
function show(){ const id=todo[0]; $('v').hidden=!id;
  $('h').textContent=id?('Pair '+(done+1)+' of '+total):'All '+total+' pairs are voted. Thank you.';
  if(!id)return; $('p').src='img/'+id.split('-')[0]+'-photo.jpg'; $('l').src='img/'+id+'-left.jpg'; $('r').src='img/'+id+'-right.jpg'; $('il').checked=$('ir').checked=false; scrollTo(0,0); }
fetch('state').then(r=>r.json()).then(s=>{todo=s.todo;total=s.total;done=total-todo.length;show();});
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
    if (req.method === 'GET' && url.pathname === '/state') return json(200, { total: ids.length, todo: ids.filter((id) => !votes[id]) });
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
        votes[v.pair] = { photo: pair.photo, design: pair.design, left_was: key[v.pair].left, ...toAB(v, key[v.pair]) };
        fs.mkdirSync(args.docs, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ run: results.run, voter: args.voter, saved_at: new Date().toISOString(), summary: voteSummary(votes, ids.length), votes }, null, 1) + '\n');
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
  if (args.help) { out(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 15).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); return 0; }
  if (args.vote) {
    const { server, file } = voteServer(args);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(args.port, '127.0.0.1', resolve); });
    out(`Vote at http://127.0.0.1:${server.address().port}  (votes are saved to ${path.relative(REPO, file)}). Press Ctrl-C when done.`);
    return new Promise(() => {});
  }
  return render(args, out);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((c) => process.exit(c), (e) => { console.error(e.message || e); process.exit(2); });
}
