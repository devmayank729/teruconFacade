// Phase 4: the gate review (compare.mjs --review), against the fake providers only.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { main, parseArgs } from '../scripts/compare.mjs';
import { directorStats, reviewServer, reviewSummary } from '../scripts/review.mjs';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg');
const second = (b) => ({
  picks: Object.fromEntries(Object.entries(b.generationConfig.responseSchema.properties.picks.properties)
    .map(([v, s]) => [v, { id: s.properties.id.enum[1] || s.properties.id.enum[0], title: 'Calm lines', why: 'Suits the front.' }])),
});
let fake, tmp, photos;

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.05, seed: 13 });
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-review-'));
  photos = path.join(tmp, 'photos');
  fs.mkdirSync(photos);
  fs.copyFileSync(fixture, path.join(photos, 'office.jpg'));
  // The amounts below are for 4 MP designs ($0.28 each on FLUX 3.1 Quality); the default is 1.5 MP since D11.
  Object.assign(process.env, fake.env(), { SIGNING_KEY: 'review-signing-key-0123456789abcdef', TERUCON_VISION_THREADS: '1', FINAL_RESOLUTION: '2k' });
  for (const k of ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) delete process.env[k];
});
after(async () => { await fake.close(); });

async function run(extra) {
  const dir = fs.mkdtempSync(path.join(tmp, 'run-'));
  const lines = [];
  const code = await main(['--review', '--photos', photos, '--out', dir, '--settings', path.join(tmp, 'none'), ...extra], (l) => lines.push(l));
  const folder = fs.readdirSync(dir)[0];
  return { code, lines, at: folder ? path.join(dir, folder) : null };
}
const readJson = (at, f) => JSON.parse(fs.readFileSync(path.join(at, f), 'utf8'));

test('numbers: B on at least 6 buildings with 10 or more voted; fallbacks and call times of the director', () => {
  const votes = (b, a, t) => Object.fromEntries([...Array(b).fill('B'), ...Array(a).fill('A'), ...Array(t).fill('tie')].map((winner, i) => [`p${i}`, { winner }]));
  assert.equal(reviewSummary(votes(6, 3, 1)).pass, true);
  assert.equal(reviewSummary(votes(5, 0, 5)).pass, false, 'no difference does not count for Phase 4');
  assert.equal(reviewSummary(votes(9, 0, 0)).pass, false, 'fewer than 10 voted');
  const ticked = votes(8, 2, 0);
  ticked.p3.invented = { A: [], B: ['modern'] };
  assert.equal(reviewSummary(ticked).pass, false, 'one image of B ticked as invented fails the gate, whatever the count');
  assert.equal(reviewSummary(ticked).invented_in_b, 1);
  ticked.p3.invented = { A: ['premium'], B: [] };
  assert.equal(reviewSummary(ticked).pass, true, 'an invented image on today\'s side (A) does not');
  assert.equal(reviewSummary(ticked).invented_in_a, 1);
  const s = directorStats([{ stage: 'designs', source: 'director', seconds: 1 }, { stage: 'first_idea', source: 'fallback', seconds: 4 }]);
  assert.deepEqual([s.calls, s.fallbacks, s.fallback_rate, s.first_idea.median_s], [2, 1, 0.5, 4]);
});

test('without --yes nothing is called', async () => {
  const at = fake.stats.bfl.accepted + fake.stats.gemini.facts;
  const r = await run(['--max-usd', '10']);
  assert.equal(r.code, 0);
  assert.match(r.lines.join('\n'), /office\.jpg\n4 designs .* 8 renders, about \$2\.24 .* Cap \$10\.00\.\n/);
  assert.equal(fake.stats.bfl.accepted + fake.stats.gemini.facts, at);
});

test('a review run: four designs each way, the director asked and timed, and a page that never says which side is which', async () => {
  const at = { renders: fake.stats.bfl.accepted, prompts: fake.bflPrompts.length, director: fake.stats.gemini.artDirector };
  const r = await run(['--yes', '--max-usd', '10']);
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fake.stats.bfl.accepted - at.renders, 8);
  assert.equal(fake.stats.gemini.artDirector - at.director, 2, 'the designs, and the first-idea call that is only timed');
  const prompts = fake.bflPrompts.slice(at.prompts);
  assert.equal(prompts.filter((p) => p.includes('Keep exactly as in')).length, 4, 'only the Phase 4 side has the scoped prompts');
  const results = JSON.parse(fs.readFileSync(path.join(r.at, 'results.json'), 'utf8'));
  assert.deepEqual(results.director_calls.map((c) => [c.stage, c.source]), [['designs', 'director'], ['first_idea', 'director']]);
  assert.equal(results.director.fallback_rate, 0);
  assert.equal(results.spent_usd_est, 2.24); // 8 designs at the list price of FLUX 3.1 Quality, the default model (D10.1)

  const docs = path.join(tmp, 'docs');
  const { server, file } = reviewServer(parseArgs(['--vote', r.at, '--docs', docs]));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    // run the page's own script with a stand-in document, and click "set 1"
    const page = await (await fetch(url)).text();
    assert.ok(!/Calm lines|Phase 4|today/.test(page));
    const state = await (await fetch(`${url}state`)).json();
    assert.ok(!JSON.stringify(state).includes('Calm lines'), 'titles would give the side away');
    assert.equal(state.items.p01.left.modern.length >= 1, true);
    const els = {}, el = (id) => (els[id] ||= { textContent: '', src: '', innerHTML: '', hidden: false });
    const buttons = ['left', 'tie', 'right'].map((w) => ({ dataset: { w } }));
    // the tick under each picture: the page sends the ones ticked, by side
    const ticks = [['left', 'modern', true], ['left', 'premium', false], ['right', 'modern', false]].map(([side, v, checked]) => ({ dataset: { side, v }, checked }));
    vm.runInNewContext(page.split('<script>')[1].split('</script>')[0], {
      document: { getElementById: el, querySelectorAll: (sel) => (sel === 'button' ? buttons : ticks) }, fetch: (u, o) => fetch(url + u, o), scrollTo() {}, alert: (m) => assert.fail(m), JSON,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.match(els.left.innerHTML, /img\/p01-left-modern\.jpg/);
    assert.match(els.left.innerHTML, /type="checkbox" class="inv" data-side="left" data-v="modern"/);
    assert.ok(!/class="inv"[^>]*(\bA\b|\bB\b)/.test(els.left.innerHTML), 'a tick does not say which set it is');
    assert.match(els['m-left-modern'].textContent, /\w+ ?\w*: /);
    for (const side of ['left', 'right']) assert.equal((await fetch(`${url}img/p01-${side}-premium.jpg`)).status, 200);
    assert.equal((await fetch(`${url}img/key.json`)).status, 404);
    await buttons[0].onclick();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match(els.h.textContent, /All 1 buildings are voted/);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const key = JSON.parse(fs.readFileSync(path.join(r.at, 'key.json'), 'utf8'));
    assert.equal(saved.votes.p01.winner, key.p01.left);
    const other = key.p01.left === 'A' ? 'B' : 'A';
    assert.deepEqual(saved.votes.p01.invented, { [key.p01.left]: ['modern'], [other]: [] }, 'the tick on the left set is saved under whichever of A or B was on the left');
    assert.equal(saved.summary.invented_in_b, key.p01.left === 'B' ? 1 : 0);
    assert.equal(saved.director.calls, 2);
    assert.ok(!/office|\.jpg/.test(JSON.stringify(saved)), 'no photo names and no images');
  } finally { server.close(); }
});

test('the cap: a building that is not complete is left out', async () => {
  const r = await run(['--yes', '--max-usd', '0.5']);
  const results = JSON.parse(fs.readFileSync(path.join(r.at, 'results.json'), 'utf8'));
  assert.equal(results.stopped, 'cap');
  assert.deepEqual(results.photos, []);
});

test('--from and --keep: one vote set from the finished buildings of an earlier run and the new ones, the old folder untouched', async () => {
  const two = path.join(tmp, 'photos-two');
  fs.mkdirSync(two);
  for (const n of ['a.jpg', 'b.jpg']) fs.copyFileSync(fixture, path.join(two, n));
  assert.throws(() => parseArgs(['--review', '--keep', tmp]), /--from 2 or more/);
  assert.throws(() => parseArgs(['--from', '0']), /1 or more/);
  const first = await run(['--yes', '--max-usd', '10', '--photos', two, '--n', '1']);
  assert.equal(first.code, 0, first.lines.join('\n'));
  const before = fs.readFileSync(path.join(first.at, 'key.json'), 'utf8');

  const dry = await run(['--from', '2', '--keep', first.at, '--photos', two]);
  assert.equal(dry.code, 0);
  assert.match(dry.lines.join('\n'), /Keeping 1 finished building\(s\), p01 to p01, from review-.*\nPhase 4 review, 1 photo\(s\) \(photos 2 to 2\): b\.jpg\n4 designs .* 8 renders, about \$2\.24/);
  assert.equal(dry.at, null, 'nothing is created without --yes');
  const none = await run(['--from', '3', '--keep', first.at, '--photos', two]);
  assert.equal(none.code, 1);
  assert.match(none.lines.join('\n'), /--from 3: there are only 2 photo/);

  const at = fake.stats.bfl.accepted;
  const second = await run(['--yes', '--max-usd', '10', '--photos', two, '--from', '2', '--keep', first.at]);
  assert.equal(second.code, 0, second.lines.join('\n'));
  assert.equal(fake.stats.bfl.accepted - at, 8, 'only photo 2 is drawn');
  const key = readJson(second.at, 'key.json'), results = readJson(second.at, 'results.json');
  assert.deepEqual(Object.keys(key), ['p01', 'p02'], 'the vote tool asks in this order');
  assert.deepEqual(key.p01, readJson(first.at, 'key.json').p01);
  assert.deepEqual(results.photos.map((p) => [p.id, p.photo]), [['p01', 1], ['p02', 2]]);
  assert.deepEqual(results.director_calls.map((c) => c.photo), [1, 1, 2, 2]);
  assert.equal(results.spent_usd_est, 2.24, 'this run only');
  assert.equal(results.carried.run, readJson(first.at, 'results.json').run);
  for (const f of fs.readdirSync(path.join(first.at, 'view'))) assert.ok(fs.readFileSync(path.join(second.at, 'view', f)).equals(fs.readFileSync(path.join(first.at, 'view', f))), `${f} is carried over unchanged`);
  assert.equal(fs.readdirSync(path.join(second.at, 'view')).length, 2 * 9);
  assert.equal(fs.readFileSync(path.join(first.at, 'key.json'), 'utf8'), before, 'the earlier run folder is only read');
});

test('BFL credits empty: the run stops at the first 402, pays for nothing more, and says so', async () => {
  const at = { http402: fake.stats.bfl.http402, accepted: fake.stats.bfl.accepted, gemini: fake.stats.gemini.image };
  fake.set({ bflEmpty: true });
  let r;
  try { r = await run(['--yes', '--max-usd', '10']); } finally { fake.set({ bflEmpty: false }); }
  const said = r.lines.join('\n');
  assert.equal(r.code, 1);
  assert.match(said, /BFL credits are empty\. The run stopped at the first HTTP 402, with about \$0\.00 spent on renders before it\./);
  assert.ok(!/Stopped at the cap/.test(said));
  assert.equal(fake.stats.bfl.http402 - at.http402, 1, 'one request, no resend and no second design');
  assert.equal(fake.stats.bfl.accepted, at.accepted);
  assert.equal(fake.stats.gemini.image, at.gemini, 'no other image model is paid for the rest of the run');
  const results = readJson(r.at, 'results.json');
  assert.equal(results.stopped, 'bfl_credits_empty');
  assert.equal(results.spent_usd_est, 0, 'the refused render was never billed');
  assert.deepEqual(results.photos, []);
});
