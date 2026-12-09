#!/usr/bin/env node
// Does the check agree with the voters' "invented" marks? Asks the app's check (gemini.checkEdit) about every picture of a voted
// comparison run, against its photo and the list of what was asked, and compares "structure added" with the marks.
// PAID: Gemini only, no image renders.
//
//   node scripts/check-votes.mjs <run folder>                  what it would do and cost; nothing is called
//   node scripts/check-votes.mjs <run folder> --yes            ask the check; saves bench-out/check-votes-<time>.json
//
// Options: --votes FILE (docs/v3/compare-<run date>-votes.json)  --max-usd 1  --passes 1  --settings FILE (server/.env)
// Cost is counted from Google's usage numbers at the Gemini API list price of gemini-3.8-flash; a call without usage numbers
// counts as $0.01. The run stops before the estimate would pass the cap.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnvFile } from '../src/config.js';
import { checkReasons } from '../src/pipeline/check.js';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SERVER, '..');
const PRICE = { in: 0.75, out: 3.75 }; // USD per 1M tokens; output includes thinking
const UNKNOWN_CALL_USD = 0.01;

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); if (i < 0) return dflt; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const yes = argv.includes('--yes') && argv.splice(argv.indexOf('--yes'), 1);
const votesFile = opt('--votes', null), maxUsd = Number(opt('--max-usd', '1')), passes = Number(opt('--passes', '1'));
const settings = opt('--settings', path.join(SERVER, '.env'));
if (argv.length !== 1) { console.log('usage: node scripts/check-votes.mjs <run folder> [--yes] (see the head of this file)'); process.exit(1); }

const run = path.resolve(argv[0]);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const results = read(path.join(run, 'results.json')), key = read(path.join(run, 'key.json'));
const voted = read(votesFile ?? path.join(REPO, 'docs', 'v3', `compare-${results.date}-votes.json`));
if (voted.run !== results.run) { console.log(`the votes are for ${voted.run}, not ${results.run}`); process.exit(1); }

const pictures = [];
for (const p of results.pairs) {
  const vote = voted.votes[p.id];
  if (!vote) continue;
  for (const side of ['A', 'B']) {
    const where = key[p.id].left === side ? 'left' : 'right';
    pictures.push({
      id: p.id, side, kind: p.kind, marked: !!vote.invented[side], asked: `${p.asked.join('.\n')}.`,
      image: path.join(run, 'view', `${p.id}-${where}.jpg`), photo: path.join(run, 'view', `${p.id.split('-')[0]}-photo.jpg`),
      // what the run's own check said about this picture, in its wording of the time (only B pictures were checked)
      before: p[side].check ? checkReasons(p[side].check).includes('structure_added') : null,
    });
  }
}
const marked = pictures.filter((x) => x.marked).length;
console.log(`${pictures.length} voted pictures, ${marked} ticked as invented. ${passes} pass(es), about $${(pictures.length * passes * 0.0056).toFixed(2)}; cap $${maxUsd.toFixed(2)}.`);
if (!yes) { console.log('Nothing was called. Add --yes to ask the check.'); process.exit(0); }

loadEnvFile(settings);
for (const k of ['MONGO_URI', 'CRM_WEBHOOK_URL']) delete process.env[k];
let spent = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const r = await realFetch(url, init);
  if (String(url).includes(':generateContent')) {
    const u = r.ok ? (await r.clone().json().catch(() => ({}))).usageMetadata : null;
    if (u) spent += ((u.promptTokenCount || 0) * PRICE.in + ((u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)) * PRICE.out) / 1e6;
    else if (r.status !== 401 && r.status !== 403) spent += UNKNOWN_CALL_USD;
  }
  return r;
};
const { Runtime } = await import('../src/runtime.js');
const rt = new Runtime();
if (!rt.gemini.enabled) { console.log('Gemini is not configured'); process.exit(1); }
const out = path.join(SERVER, 'bench-out', `check-votes-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);
const rows = [];
let stopped = null;
try {
  outer: for (let pass = 1; pass <= passes; pass++) {
    for (const [i, x] of pictures.entries()) {
      if (spent + UNKNOWN_CALL_USD > maxUsd) { stopped = `the $${maxUsd} cap, at pass ${pass}, picture ${i + 1}`; break outer; }
      const small = await rt.vision.run('checkPair', { photo: fs.readFileSync(x.photo), edited: fs.readFileSync(x.image) });
      let answer = null;
      try { answer = await rt.gemini.checkEdit(Buffer.from(small.photo), Buffer.from(small.edited), x.asked, { timeout: 60 }); } catch (e) { console.log(`${x.id} ${x.side}: ${String(e.message || e).slice(0, 160)}`); }
      rows.push({ pass, id: x.id, side: x.side, kind: x.kind, marked: x.marked, before: x.before, invented: answer ? checkReasons(answer).includes('structure_added') : null, answer });
      if ((i + 1) % 16 === 0) console.log(`pass ${pass}: ${i + 1}/${pictures.length}, about $${spent.toFixed(3)}`);
    }
  }
} finally {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify({ run: results.run, spent_usd_est: Math.round(spent * 1000) / 1000, stopped, rows }, null, 1));
  await rt.close();
}

/** One line of agreement: of the ticked pictures how many the check calls invented, and of the others how many it also does. */
const score = (label, list, said) => {
  const done = list.filter((r) => said(r) !== null);
  const hit = done.filter((r) => r.marked), rest = done.filter((r) => !r.marked);
  const caught = hit.filter((r) => said(r)), extra = rest.filter((r) => said(r));
  const agree = caught.length + rest.length - extra.length;
  console.log(`${label}: ${done.length} answered | agrees on ${agree} (${(100 * agree / Math.max(1, done.length)).toFixed(0)}%) | of ${hit.length} ticked it calls ${caught.length} invented${caught.length ? ` (${caught.map((r) => `${r.id} ${r.side}`).join(', ')})` : ''} | of ${rest.length} not ticked it calls ${extra.length} invented${extra.length ? ` (${extra.map((r) => `${r.id} ${r.side}`).join(', ')})` : ''}`);
};
for (let pass = 1; pass <= passes; pass++) score(`pass ${pass}`, rows.filter((r) => r.pass === pass), (r) => r.invented);
if (passes > 1) {
  const first = rows.filter((r) => r.pass === 1), second = rows.filter((r) => r.pass === 2);
  const same = first.filter((r) => second.some((s) => s.id === r.id && s.side === r.side && s.invented === r.invented)).length;
  console.log(`the two passes gave the same verdict on ${same} of ${first.length} pictures`);
}
const old = rows.filter((r) => r.pass === 1 && r.before !== null);
score('same v3 pictures, the run\'s earlier wording', old, (r) => r.before);
score('same v3 pictures, new wording', old, (r) => r.invented);
console.log(`about $${spent.toFixed(3)} of $${maxUsd.toFixed(2)}${stopped ? `; stopped: ${stopped}` : ''}; saved ${path.relative(REPO, out)}`);
process.exit(0);
