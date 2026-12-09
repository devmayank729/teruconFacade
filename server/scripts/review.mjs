// The Phase 4 gate review (run through compare.mjs --review). PAID: real BFL and Gemini calls.
//
// Per photo: the four designs as today (A) against the four with Phase 4 on (B: STRICT_SYSTEMS, the art director, scoped
// prompts), rendered from the same photo read. The voting page shows the two sets side by side in random order, each design
// with its material list and without its title or reason, and asks which set suits the building better. Pass: B on at least
// 6 photos, with 10 or more voted, and no image of B ticked as invented (floors, balconies or windows that are not in the photo).
// The art director's fallback rate and how long each call took (the first-idea call too: that
// is the time ART_DIRECTOR_REEL adds before the first idea) are saved with the votes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PRIORITY } from '../src/broker.js';
import { VARIANTS, env, envNum, loadEnvFile } from '../src/config.js';
import { bflPriceUsd } from '../src/pricing.js';
import { BENCH_BRIEF, capRenders, ideaBrief, listPhotos, readBenchPhoto, stopNote } from './compare.mjs';

export const PASS_SETS = { better: 6, minVoted: 10 };

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };

/** The art director's record over the run: how often the solver had to stand in, and the time the calls took. */
export function directorStats(calls) {
  const of = (stage) => calls.filter((c) => c.stage === stage);
  const bad = calls.filter((c) => c.source !== 'director').length;
  const times = (list) => ({ median_s: median(list.map((c) => c.seconds)), max_s: list.length ? Math.max(...list.map((c) => c.seconds)) : null });
  return { calls: calls.length, fallbacks: bad, fallback_rate: calls.length ? Math.round((1000 * bad) / calls.length) / 1000 : null, designs: times(of('designs')), first_idea: times(of('first_idea')) };
}

export function reviewSummary(votes) {
  const v = Object.values(votes);
  const n = (w) => v.filter((x) => x.winner === w).length;
  const invented = (side) => v.reduce((sum, x) => sum + (x.invented?.[side]?.length || 0), 0); // images ticked as invented
  const inventedInB = invented('B');
  return {
    voted: v.length, b_better: n('B'), a_better: n('A'), no_difference: n('tie'), invented_in_b: inventedInB, invented_in_a: invented('A'),
    pass: v.length >= PASS_SETS.minVoted && n('B') >= PASS_SETS.better && inventedInB === 0,
  };
}

export async function review(args, out) {
  loadEnvFile(args.envFile);
  for (const k of ['MONGO_URI', 'CRM_WEBHOOK_URL']) delete process.env[k];
  const maxUsd = args.maxUsd ?? envNum('BENCH_MAX_USD', 5);
  const all = listPhotos(args.photos, args.n);
  if (!all.length) { out(`No photos found. Put them (jpg, png or webp) in ${args.photos}.`); return 1; }
  const startNo = args.from;
  if (startNo > all.length) { out(`--from ${startNo}: there are only ${all.length} photo(s).`); return 1; }
  const photos = all.slice(startNo - 1); // photo numbers startNo..all.length: the numbers (p07, ...) stay those of the whole list
  const idOf = (no) => `p${String(no).padStart(2, '0')}`;
  let kept = null; // the finished buildings before --from, from an earlier run folder
  if (args.keep) {
    try {
      const results = JSON.parse(fs.readFileSync(path.join(args.keep, 'results.json'), 'utf8'));
      const key = JSON.parse(fs.readFileSync(path.join(args.keep, 'key.json'), 'utf8'));
      if (results.mode !== 'review') throw new Error('not a review run folder');
      const ids = Array.from({ length: startNo - 1 }, (_, i) => idOf(i + 1));
      const files = (id) => [`${id}-photo.jpg`, ...['left', 'right'].flatMap((side) => VARIANTS.map((v) => `${id}-${side}-${v}.jpg`))];
      const lacking = ids.filter((id) => !key[id] || !results.photos.some((p) => p.id === id) || files(id).some((f) => !fs.existsSync(path.join(args.keep, 'view', f))));
      if (lacking.length) throw new Error(`no finished building for ${lacking.join(', ')}`);
      kept = { results, key, ids, files };
    } catch (e) { out(`--keep ${args.keep}: ${e.message}`); return 1; }
  }
  const each = bflPriceUsd(env('BFL_FINAL_PATH'), env('FINAL_RESOLUTION') === '2k' ? 'match_input' : env('FINAL_RESOLUTION'), 3.98);
  const renders = photos.length * VARIANTS.length * 2;
  if (kept) out(`Keeping ${kept.ids.length} finished building(s), ${kept.ids[0]} to ${kept.ids.at(-1)}, from ${path.basename(args.keep)}.`);
  out(`Phase 4 review, ${photos.length} photo(s)${startNo > 1 ? ` (photos ${startNo} to ${all.length})` : ''}: ${photos.map((f) => path.basename(f)).join(', ')}`);
  out(`${VARIANTS.length} designs as today (A) and with Phase 4 on (B) for each: ${renders} renders, about $${(renders * each).toFixed(2)} before retries. Cap $${maxUsd.toFixed(2)}.${renders * each > maxUsd + 1e-9 ? '  THE CAP IS TOO LOW FOR THIS.' : ''}`);
  out(`Plus ${photos.length * 2} art-director calls (Gemini, not counted) and the photo reads.`);
  out(`Pass: B suits the building better on at least ${PASS_SETS.better} photos, with ${PASS_SETS.minVoted} or more voted, and no image of B ticked as invented.`);
  if (!args.yes) { out('Nothing was called. Add --yes to run it.'); return 0; }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const run = path.join(args.out, `review-${stamp}`);
  for (const d of ['view', 'data']) fs.mkdirSync(path.join(run, d), { recursive: true });
  Object.assign(process.env, { DATA_DIR: path.join(run, 'data'), BROKER: '1', BFL_MAX_CONCURRENT: '2', BFL_MIN_CONCURRENT: '1', SESSION_MAX_USD: '0' });

  const { Runtime } = await import('../src/runtime.js');
  const { candidatePool, planFinals, reelPool } = await import('../src/design.js');
  const { planContext, scopedSpec } = await import('../src/requirements.js');
  const { direct, candidateRows } = await import('../src/pipeline/director.js');
  const { loadPhotoInputs, photoKeys } = await import('../src/pipeline/common.js');
  const { registerJobs } = await import('../src/pipeline/index.js');
  const { renderOnPhoto } = await import('../src/pipeline/render.js');
  const { loadRgb, toJpeg } = await import('../src/vision/image.js');

  const rt = registerJobs(new Runtime());
  const key = {};
  const spend = { spent_usd_est: 0, hit: false };
  const results = { mode: 'review', run: path.basename(run), date: stamp.slice(0, 10), max_usd: maxUsd, spent_usd_est: 0, photos: [], skipped: [], director_calls: [] };
  if (kept) { // the earlier buildings keep their pictures, side key, material lists and director calls; the old folder is only read
    for (const id of kept.ids) {
      for (const f of kept.files(id)) fs.copyFileSync(path.join(args.keep, 'view', f), path.join(run, 'view', f));
      key[id] = kept.key[id];
      results.photos.push(kept.results.photos.find((p) => p.id === id));
    }
    const before = (x) => x.photo < startNo;
    results.director_calls.push(...(kept.results.director_calls || []).filter(before));
    results.skipped.push(...(kept.results.skipped || []).filter(before));
    results.carried = { run: kept.results.run, buildings: kept.ids, spent_usd_est_of_that_run: kept.results.spent_usd_est };
  }
  const save = () => {
    results.spent_usd_est = spend.spent_usd_est; // this run's renders only (see `carried` for the earlier ones)
    fs.writeFileSync(path.join(run, 'key.json'), JSON.stringify(key, null, 1));
    fs.writeFileSync(path.join(run, 'results.json'), JSON.stringify({ ...results, director: directorStats(results.director_calls) }, null, 1));
  };
  try {
    if (!rt.bfl.enabled || !rt.gemini.enabled) { out('BFL_API_KEY and Gemini credentials are both needed.'); return 1; }
    capRenders(rt, spend, maxUsd);
    const brief = { ...BENCH_BRIEF, ...(args.brief ? JSON.parse(fs.readFileSync(args.brief, 'utf8')) : {}) };
    for (let i = 0; i < photos.length && !spend.hit; i++) {
      const no = startNo + i, id = idOf(no);
      out(`photo ${no}/${all.length} (${path.basename(photos[i])}): reading ...`);
      const read = await readBenchPhoto(rt, photos[i], brief);
      if (read.why) { out(`photo ${no}: ${read.error}; left out`); results.skipped.push({ photo: no, why: read.why }); continue; }
      const { sid, sess } = read;
      const cat = await rt.catalogue();
      const specsA = planFinals(brief, cat, planContext(brief, cat, sess, false));
      const ctx = planContext(brief, cat, sess, true);
      const choice = await direct(rt, sid, sess, { brief, ctx, cat, pool: candidatePool(brief, cat, ctx), priority: PRIORITY.FINAL });
      if (choice) { ctx.picks = choice.picks; ctx.art = choice.art; results.director_calls.push({ photo: no, stage: 'designs', source: choice.source, reasons: choice.reasons, seconds: choice.seconds }); }
      const specsB = planFinals(brief, cat, ctx);
      // The call ART_DIRECTOR_REEL would add before the first idea: asked and timed, nothing is drawn for it.
      const early = ideaBrief(brief);
      const earlyCtx = planContext(early, cat, sess, true);
      const first = await direct(rt, sid, sess, { brief: early, ctx: earlyCtx, cat, pool: reelPool(early, cat, earlyCtx, [], [], `bench:${no}`), priority: PRIORITY.FIRST });
      if (first) results.director_calls.push({ photo: no, stage: 'first_idea', source: first.source, reasons: first.reasons, seconds: first.seconds });

      const inputs = await loadPhotoInputs(rt, sess, brief);
      const images = { A: {}, B: {} }, materials = { A: {}, B: {} };
      let broken = false;
      for (const v of VARIANTS) {
        for (const name of ['A', 'B']) {
          const spec = name === 'A' ? specsA[v] : specsB[v];
          const res = await renderOnPhoto(rt, {
            sess, inputs, brief, spec, path: env('BFL_FINAL_PATH'), resolution: env('FINAL_RESOLUTION'),
            maxAttempts: (Number.parseInt(env('MAX_RETRIES'), 10) || 0) + 1, tag: `${id} ${v} ${name}`, scoped: name === 'B',
            chain: ['bfl', 'gemini'], // the providers a design had before the fallback chain: no new one (WaveSpeed, Klein) enters a blind review
          });
          if (spend.hit || (res.preview && !res.attempts)) { broken = true; break; }
          images[name][v] = res.display;
          const shown = name === 'B' ? scopedSpec(spec, ctx.req) : spec;
          materials[name][v] = candidateRows({ [v]: [shown] }, cat).rows[v][0].materials.map((m) => `${m.where}: ${m.product_name} (${m.system})`);
          out(`  ${id} ${v} ${name}: ${res.preview ? 'layout draft' : 'rendered'}; about $${spend.spent_usd_est.toFixed(2)} so far`);
        }
        if (broken) break;
      }
      if (broken) { if (!spend.hit) results.skipped.push({ photo: no, why: 'no_image' }); save(); continue; }
      const left = crypto.randomInt(2) ? 'A' : 'B';
      key[id] = { left, right: left === 'A' ? 'B' : 'A' };
      for (const side of ['left', 'right']) for (const v of VARIANTS) fs.writeFileSync(path.join(run, 'view', `${id}-${side}-${v}.jpg`), images[key[id][side]][v]);
      const shownPhoto = await loadRgb(await rt.media.get(photoKeys(sid, read.pid).orig), 1600);
      fs.writeFileSync(path.join(run, 'view', `${id}-photo.jpg`), await toJpeg(shownPhoto.data, shownPhoto.w, shownPhoto.h, 88));
      results.photos.push({ id, photo: no, A: materials.A, B: materials.B, titles: Object.fromEntries(VARIANTS.map((v) => [v, specsB[v].title ?? null])) });
      save();
    }
    if (spend.hit) { results.stopped = spend.empty ? 'bfl_credits_empty' : 'cap'; out(stopNote(spend, maxUsd)); }
    save();
    const d = directorStats(results.director_calls);
    out(`${results.photos.length} photo(s) to vote on, ${results.skipped.length} left out, about $${spend.spent_usd_est.toFixed(2)} spent on renders.`);
    out(`Art director: ${d.fallbacks} of ${d.calls} calls fell back to the solver; first-idea call median ${d.first_idea.median_s} s, max ${d.first_idea.max_s} s.`);
    out(`Vote with:  node scripts/compare.mjs --vote ${run}`);
    return results.photos.length && !spend.empty ? 0 : 1;
  } finally {
    await rt.close();
  }
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>Which set suits the building?</title>
<style>body{font:15px/1.45 system-ui,sans-serif;margin:24px}img{width:100%;border-radius:8px;background:#eee}.ref{max-width:520px}
.sets{display:grid;grid-template-columns:1fr 1fr;gap:28px}.set{display:grid;grid-template-columns:1fr 1fr;gap:12px}.m{white-space:pre-line;font-size:13px;color:#333;margin:4px 0 10px}
button{font:inherit;padding:10px 18px;margin-right:8px;border-radius:8px;border:1px solid #999;background:#fff;cursor:pointer}label{display:block;font-size:13px;margin:2px 0 8px}</style>
<h2 id="h">Loading</h2><div id="v" hidden><div class="ref"><p>The building</p><img id="p" alt="photo"></div>
<div class="sets"><div><h3>Set 1</h3><div class="set" id="left"></div></div><div><h3>Set 2</h3><div class="set" id="right"></div></div></div>
<p><button data-w="left">Set 1 suits this building better</button><button data-w="tie">No difference</button><button data-w="right">Set 2 suits it better</button></p></div>
<script>
const DESIGNS=${JSON.stringify(VARIANTS)};
let todo=[],done=0,total=0,items={};
const $=(i)=>document.getElementById(i);
function cell(id,side,v){return '<div><img src="img/'+id+'-'+side+'-'+v+'.jpg" alt="design"><label><input type="checkbox" class="inv" data-side="'+side+'" data-v="'+v+'"> Invented floors, balconies or windows</label><div class="m" id="m-'+side+'-'+v+'"></div></div>';}
function show(){const id=todo[0];$('v').hidden=!id;$('h').textContent=id?('Building '+(done+1)+' of '+total):'All '+total+' buildings are voted. Thank you.';
  if(!id)return;$('p').src='img/'+id+'-photo.jpg';
  for(const side of ['left','right']){$(side).innerHTML=DESIGNS.map(v=>cell(id,side,v)).join('');for(const v of DESIGNS)$('m-'+side+'-'+v).textContent=items[id][side][v].join('\\n');}scrollTo(0,0);}
fetch('state').then(r=>r.json()).then(s=>{todo=s.todo;total=s.total;items=s.items;done=total-todo.length;show();});
document.querySelectorAll('button').forEach(b=>b.onclick=async()=>{const invented={left:[],right:[]};document.querySelectorAll('input.inv').forEach(c=>{if(c.checked)invented[c.dataset.side].push(c.dataset.v);});
  const r=await fetch('vote',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:todo[0],winner:b.dataset.w,invented})});
  if(!r.ok){alert('The vote was not saved.');return;}todo.shift();done++;show();});
</script>`;

/** The review page for a run folder. It is sent the pictures and material lists by side, never which side is which. */
export function reviewServer(args) {
  const run = args.vote;
  const key = JSON.parse(fs.readFileSync(path.join(run, 'key.json'), 'utf8'));
  const results = JSON.parse(fs.readFileSync(path.join(run, 'results.json'), 'utf8'));
  const file = path.join(args.docs, `review-${results.date}-votes${args.voter ? `-${args.voter}` : ''}.json`);
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const votes = prev && prev.run === results.run ? prev.votes : {};
  const ids = Object.keys(key);
  const server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    const json = (code, obj) => send(code, 'application/json', JSON.stringify(obj));
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
    if (req.method === 'GET' && url.pathname === '/state') {
      const items = Object.fromEntries(results.photos.map((p) => [p.id, { left: p[key[p.id].left], right: p[key[p.id].right] }]));
      return json(200, { total: ids.length, todo: ids.filter((id) => !votes[id]), items });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/img/')) {
      const name = url.pathname.slice(5);
      const allowed = ids.some((id) => name === `${id}-photo.jpg` || VARIANTS.some((v) => name === `${id}-left-${v}.jpg` || name === `${id}-right-${v}.jpg`));
      return allowed ? send(200, 'image/jpeg', fs.readFileSync(path.join(run, 'view', name))) : json(404, { error: 'not found' });
    }
    if (req.method === 'POST' && url.pathname === '/vote') {
      let body = '';
      req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        let v;
        try { v = JSON.parse(body); } catch { return json(400, { error: 'bad body' }); }
        if (!Object.hasOwn(key, v.id) || !['left', 'right', 'tie'].includes(v.winner)) return json(400, { error: 'bad vote' });
        const ticked = (side) => (Array.isArray(v.invented?.[side]) ? VARIANTS.filter((d) => v.invented[side].includes(d)) : []);
        votes[v.id] = {
          photo: results.photos.find((p) => p.id === v.id).photo, left_was: key[v.id].left, winner: v.winner === 'tie' ? 'tie' : key[v.id][v.winner],
          invented: { [key[v.id].left]: ticked('left'), [key[v.id].right]: ticked('right') }, // design names ticked on each set, by A and B
        };
        fs.mkdirSync(args.docs, { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ run: results.run, voter: args.voter, saved_at: new Date().toISOString(), summary: reviewSummary(votes), director: results.director, votes }, null, 1) + '\n');
        return json(200, { ok: true });
      });
      return undefined;
    }
    return json(404, { error: 'not found' });
  });
  return { server, file };
}
