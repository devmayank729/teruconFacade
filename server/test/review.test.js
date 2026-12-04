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
  Object.assign(process.env, fake.env(), { SIGNING_KEY: 'review-signing-key-0123456789abcdef', TERUCON_VISION_THREADS: '1' });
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

test('numbers: B on at least 6 buildings with 10 or more voted; fallbacks and call times of the director', () => {
  const votes = (b, a, t) => Object.fromEntries([...Array(b).fill('B'), ...Array(a).fill('A'), ...Array(t).fill('tie')].map((winner, i) => [`p${i}`, { winner }]));
  assert.equal(reviewSummary(votes(6, 3, 1)).pass, true);
  assert.equal(reviewSummary(votes(5, 0, 5)).pass, false, 'no difference does not count for Phase 4');
  assert.equal(reviewSummary(votes(9, 0, 0)).pass, false, 'fewer than 10 voted');
  const s = directorStats([{ stage: 'designs', source: 'director', seconds: 1 }, { stage: 'first_idea', source: 'fallback', seconds: 4 }]);
  assert.deepEqual([s.calls, s.fallbacks, s.fallback_rate, s.first_idea.median_s], [2, 1, 0.5, 4]);
});

test('without --yes nothing is called', async () => {
  const at = fake.stats.bfl.accepted + fake.stats.gemini.facts;
  const r = await run(['--max-usd', '10']);
  assert.equal(r.code, 0);
  assert.match(r.lines.join('\n'), /office\.jpg\n4 designs .* 8 renders, about \$0\.80 .* Cap \$10\.00\.\n/);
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
  assert.equal(results.spent_usd_est, 0.8);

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
    vm.runInNewContext(page.split('<script>')[1].split('</script>')[0], {
      document: { getElementById: el, querySelectorAll: () => buttons }, fetch: (u, o) => fetch(url + u, o), scrollTo() {}, alert: (m) => assert.fail(m), JSON,
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.match(els.left.innerHTML, /img\/p01-left-modern\.jpg/);
    assert.match(els['m-left-modern'].textContent, /\w+ ?\w*: /);
    for (const side of ['left', 'right']) assert.equal((await fetch(`${url}img/p01-${side}-premium.jpg`)).status, 200);
    assert.equal((await fetch(`${url}img/key.json`)).status, 404);
    await buttons[0].onclick();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match(els.h.textContent, /All 1 buildings are voted/);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const key = JSON.parse(fs.readFileSync(path.join(r.at, 'key.json'), 'utf8'));
    assert.equal(saved.votes.p01.winner, key.p01.left);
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
