// Phase 5: the blind comparison script, against the fake providers only (it spends real money against real ones).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { BENCH_BRIEF, CONFIGS, askedLines, ideaBrief, ignoredFiles, listPhotos, main, parseArgs, toAB, voteServer, voteSummary } from '../scripts/compare.mjs';
import { defaultCatalogue } from '../src/catalogue.js';
import { designContext, planReel } from '../src/design.js';
import { allowedChanges } from '../src/prompts.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg');
let fake, tmp, photos;

// The amounts and model names below are FLUX 3's ($0.10 a design, $0.048 an idea, /v1/flux-3-image): these tests run the rollback
// configuration (decisions.md D9). The default model, FLUX 3.1, has its own prices and request tests in flux31.test.js.
const savedPaths = { BFL_FINAL_PATH: process.env.BFL_FINAL_PATH, BFL_REEL_PATH: process.env.BFL_REEL_PATH, FINAL_RESOLUTION: process.env.FINAL_RESOLUTION };
before(async () => {
  // and the 4 MP designs that price belongs to (the default is 1.5 MP since D11).
  Object.assign(process.env, { BFL_FINAL_PATH: '/v1/flux-3-image', BFL_REEL_PATH: '/v1/flux-3-image', FINAL_RESOLUTION: '2k' });
  fake = await startFakeProviders({ timeScale: 0.05, seed: 7 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-compare-'));
  photos = path.join(tmp, 'photos');
  fs.mkdirSync(photos);
  for (const name of ['b-shop.jpg', 'a-office.jpg']) fs.copyFileSync(fixture, path.join(photos, name));
  fs.writeFileSync(path.join(photos, 'notes.txt'), 'not a photo');
  Object.assign(process.env, fake.env(), { SIGNING_KEY: 'compare-signing-key-0123456789abcdef', TERUCON_VISION_THREADS: '1' });
  for (const k of ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) delete process.env[k];
});
after(async () => {
  await fake.close();
  for (const [k, v] of Object.entries(savedPaths)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/** Run the script with nothing from the developer's own .env, into its own folders. */
async function run(extra) {
  const dir = fs.mkdtempSync(path.join(tmp, 'run-'));
  const lines = [];
  process.env.MONGO_URI = 'mongodb://must-not-be-used.invalid:27017';
  const code = await main(['--photos', photos, '--designs', 'modern', '--out', dir, '--settings', path.join(tmp, 'no-such-env'), ...extra], (l) => lines.push(l));
  const folder = fs.readdirSync(dir)[0];
  const at = folder ? path.join(dir, folder) : null;
  const read = (f) => JSON.parse(fs.readFileSync(path.join(at, f), 'utf8'));
  return { code, lines, at, results: at && read('results.json'), key: at && read('key.json') };
}

test('arguments, photo list and the two configurations', () => {
  assert.equal(parseArgs([]).yes, false);
  assert.deepEqual(parseArgs(['--designs', 'modern, premium']).designs, ['modern', 'premium']);
  assert.throws(() => parseArgs(['--max-usd', '0']), /above 0/);
  assert.throws(() => parseArgs(['--env-file', 'x']), /unknown argument/);
  assert.deepEqual(listPhotos(photos, 10).map((f) => path.basename(f)), ['a-office.jpg', 'b-shop.jpg']);
  assert.deepEqual(CONFIGS.A, { label: 'today', alphaInward: false, promptVersion: 'v2', edit: null, reelCheck: false });
  assert.equal(CONFIGS.B.alphaInward, true);
  assert.equal(CONFIGS.B.promptVersion, 'v3');
  assert.ok(CONFIGS.B.edit);
  assert.equal(CONFIGS.B.reelCheck, true);
  assert.equal(parseArgs([]).ideas, 2);
  assert.throws(() => parseArgs(['--ideas', '5']), /0 to 4/);
  assert.deepEqual(ignoredFiles(photos), ['notes.txt']);
  assert.deepEqual(Object.keys(ideaBrief(BENCH_BRIEF)), ['schema', 'client_rev', 'door', 'purpose', 'budget'], 'first ideas know purpose and budget only');
});

test('without --yes nothing is called: it says what it would render and cost', async () => {
  const at = { bfl: fake.stats.bfl.accepted, facts: fake.stats.gemini.facts };
  const r = await run(['--designs', 'modern,contemporary', '--max-usd', '9']);
  assert.equal(r.code, 0);
  assert.equal(r.at, null);
  const said = r.lines.join('\n');
  assert.match(said, /2 to use\n {3}1\. a-office\.jpg {2}1600 x 1200\n {3}2\. b-shop\.jpg {2}1600 x 1200\n/);
  assert.match(said, /Not used .*notes\.txt/);
  assert.match(said, /Designs: modern and contemporary, .* = 8 renders, about \$0\.80 \(\$0\.100 each\)/);
  assert.match(said, /Ideas: .* first 2 .* = 8 renders, about \$0\.38 \(\$0\.048 each\)/);
  assert.match(said, /Total about \$1\.18 before retries.*Cap \$9\.00\.\n/);
  assert.ok(!said.includes('TOO LOW'));
  assert.match(said, /counts as a loss for B/);
  assert.match(said, /Nothing was called/);
  assert.match((await run(['--max-usd', '0.5'])).lines.join('\n'), /THE CAP IS TOO LOW/);
  assert.deepEqual({ bfl: fake.stats.bfl.accepted, facts: fake.stats.gemini.facts }, at);
});

test('a run: one read per photo, A then B for each pair, rejected tries kept, sides shuffled in a key the page never gets', async () => {
  fake.set({ structure: 1, checkDown: false, lettering: false }); // B's first try of the first pair is turned down
  const at = { bfl: fake.stats.bfl.accepted, gpu: fake.stats.gpu.requests, prompts: fake.editPrompts.length };
  const r = await run(['--yes', '--ideas', '0']);
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(process.env.MONGO_URI, undefined, 'the database setting is removed');
  assert.equal(process.env.BFL_MAX_CONCURRENT, '2');
  assert.equal(fake.stats.bfl.accepted - at.bfl, 5, '4 renders and 1 retry: no ideas are drawn when a photo is read');
  assert.equal(fake.editPrompts.length - at.prompts, 3, 'only B is checked: twice for the first pair, once for the second');
  assert.deepEqual(r.results.pairs.map((p) => p.id), ['p01-modern', 'p02-modern']);
  assert.equal(r.results.spent_usd_est, 0.5);
  const [first] = r.results.pairs;
  assert.equal(first.A.attempts, 1);
  assert.equal(first.B.attempts, 2);
  assert.deepEqual(first.B.rejected.map((x) => x.reasons), [['structure_added']]);
  assert.ok(fs.statSync(path.join(r.at, first.B.rejected[0].file)).size > 1000, 'the rejected image is kept');
  for (const id of Object.keys(r.key)) {
    assert.deepEqual([r.key[id].left, r.key[id].right].sort(), ['A', 'B']);
    for (const f of [`${id}-left.jpg`, `${id}-right.jpg`, `${id.split('-')[0]}-photo.jpg`]) assert.ok(fs.existsSync(path.join(r.at, 'view', f)), f);
  }
});

test('the cap: a render that would pass it is refused, and only whole pairs are left to vote on', async () => {
  fake.set({ structure: false });
  const at = fake.stats.bfl.accepted;
  const r = await run(['--yes', '--ideas', '0', '--max-usd', '0.35']);
  assert.equal(fake.stats.bfl.accepted - at, 3, '$0.10 each: the fourth render would make $0.40');
  assert.equal(r.results.stopped, 'cap');
  assert.deepEqual(r.results.pairs.map((p) => p.id), ['p01-modern']);
  assert.deepEqual(Object.keys(r.key), ['p01-modern']);
  assert.match(r.lines.join('\n'), /Stopped at the cap: about \$0\.30 of \$0\.35/);
});

test('a B image that cannot be checked is never shown: the pair is drawn again once, then left out', async () => {
  fake.set({ structure: false, checkDown: true });
  const at = fake.stats.bfl.accepted;
  const r = await run(['--yes', '--n', '1', '--ideas', '0']);
  fake.set({ checkDown: false });
  assert.equal(fake.stats.bfl.accepted - at, 4, 'two takes of A and B');
  assert.deepEqual(r.results.pairs, []);
  assert.deepEqual(r.results.skipped, [{ photo: 1, kind: 'design', design: 'modern', why: 'unchecked' }]);
  assert.equal(r.code, 1);
});

test('BFL credits empty: the run stops at the first 402, nothing else is paid for, and it says so', async () => {
  const at = { http402: fake.stats.bfl.http402, accepted: fake.stats.bfl.accepted, gemini: fake.stats.gemini.image };
  fake.set({ bflEmpty: true, structure: false });
  let r;
  try { r = await run(['--yes', '--ideas', '0']); } finally { fake.set({ bflEmpty: false }); }
  assert.equal(r.code, 1);
  assert.match(r.lines.join('\n'), /BFL credits are empty\. The run stopped at the first HTTP 402, with about \$0\.00 spent on renders before it\./);
  assert.equal(fake.stats.bfl.http402 - at.http402, 1);
  assert.equal(fake.stats.bfl.accepted, at.accepted);
  assert.equal(fake.stats.gemini.image, at.gemini, 'no fallback model was paid for');
  assert.equal(r.results.stopped, 'bfl_credits_empty');
  assert.equal(r.results.spent_usd_est, 0);
  assert.deepEqual(r.results.pairs, []);
  assert.deepEqual(r.results.skipped, [], 'the photos after it were not tried');
});

// ---- ideas

test('ideas: the first two of the first round, A with today\'s prompt and B with v3 and the check, whatever the shell says', async () => {
  fake.set({ structure: false, checkDown: false, lettering: false });
  const shell = { PROMPT_VERSION: 'v3', PROMPT_VERSION_FINAL: 'v3', PROMPT_VERSION_REEL: 'v3', REEL_CHECK: '1', FINAL_STRUCTURE_CHECK: '1', ALPHA_INWARD: '1' };
  Object.assign(process.env, shell); // explicit settings must win
  const at = { prompts: fake.bflPrompts.length, checks: fake.editPrompts.length };
  const r = await run(['--yes', '--n', '1']);
  for (const k of Object.keys(shell)) delete process.env[k];
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(r.results.pairs.map((p) => [p.id, p.kind]), [['p01-modern', 'design'], ['p01-idea1', 'idea'], ['p01-idea2', 'idea']], 'designs and ideas take turns');
  const prompts = fake.bflPrompts.slice(at.prompts);
  assert.deepEqual(prompts.map((p) => p.includes('Re-clad only the parts listed below')), [false, true, false, true, false, true], 'A v2, B v3, for each pair');
  assert.equal(fake.editPrompts.length - at.checks, 3, 'only the B side of each pair is checked');
  assert.equal(r.results.spent_usd_est, 0.392, 'two designs at $0.10 and four ideas at $0.048');

  const early = ideaBrief(BENCH_BRIEF);
  const cat = defaultCatalogue();
  const planned = planReel(early, cat, designContext(early, cat, {}), [], [], 'bench:1');
  for (const [k, id] of ['p01-idea1', 'p01-idea2'].entries()) {
    const pair = r.results.pairs.find((p) => p.id === id);
    assert.deepEqual(pair.asked, askedLines(allowedChanges(planned[k].spec, cat)), 'the page shows what the check was told');
    assert.ok(pair.asked.some((l) => l.startsWith('Materials: ')));
  }
  const design = r.results.pairs[0];
  assert.ok(design.asked.some((l) => /parked vehicles/.test(l)));
  assert.ok(fake.editPrompts.slice(at.checks)[0].includes(design.asked.join('.\n')), 'word for word');
});

test('an idea the check turns down twice leaves B with nothing: not voted, listed as B\'s loss', async () => {
  fake.set({ structure: true });
  const r = await run(['--yes', '--n', '1']);
  fake.set({ structure: false });
  assert.deepEqual(r.results.pairs.map((p) => p.id), ['p01-modern'], 'the design shows its layout draft and is voted');
  assert.equal(r.results.pairs[0].B.layout_draft, true);
  assert.deepEqual(r.results.no_image.map((x) => x.id), ['p01-idea1', 'p01-idea2']);
  assert.deepEqual(Object.keys(r.key), ['p01-modern']);
  for (const x of r.results.no_image) {
    assert.equal(x.B.shown_nothing, true);
    assert.equal(x.B.rejected.length, 2, 'both turned-down tries are kept to look at');
    for (const f of [x.a_image, ...x.B.rejected.map((y) => y.file)]) assert.ok(fs.statSync(path.join(r.at, f)).size > 1000, f);
  }
});

test('an idea that cannot be checked is drawn again once, then left out', async () => {
  fake.set({ checkDown: true });
  const at = fake.stats.bfl.accepted;
  const r = await run(['--yes', '--n', '1', '--ideas', '1']);
  fake.set({ checkDown: false });
  assert.deepEqual(r.results.skipped.map((x) => [x.kind, x.why]), [['design', 'unchecked'], ['idea', 'unchecked']]);
  assert.equal(fake.stats.bfl.accepted - at, 8, 'two takes of A and B, for the design and for the idea');
});

test('an idea pair drawn by two different image models is drawn again once, then left out; a design pair is kept, with both models noted', async () => {
  // BFL refuses B's idea prompt only (v3's part list, on the prompt that completes a building), and B's first design try.
  let designTries = 0;
  fake.set({ structure: false, bflRefuse: (p) => p.includes('Re-clad only the parts listed below') && (p.includes('Show the building completed') || designTries++ < 2) });
  const at = fake.stats.gemini.image;
  const r = await run(['--yes', '--n', '1', '--ideas', '1']);
  fake.set({ bflRefuse: null });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(fake.stats.gemini.image - at, 3, "B's design once, and B's idea in each of two takes");
  assert.deepEqual(r.results.pairs.map((p) => p.id), ['p01-modern']);
  const [design] = r.results.pairs;
  assert.equal(design.A.model, '/v1/flux-3-image');
  assert.match(design.B.model, /^gemini-/, 'noted for the report; the pair is still voted on');
  assert.equal(r.results.skipped.length, 1);
  const [left] = r.results.skipped;
  assert.deepEqual([left.kind, left.why, left.models[0]], ['idea', 'different_models', '/v1/flux-3-image']);
  assert.match(left.models[1], /^gemini-/);
  assert.match(r.lines.join('\n'), /p01-idea1: different models .*drawing the pair again/);
});

test('an idea with no picture on either side is left out without a redraw and the run goes on; a design with none stops it', async () => {
  const idea = (p) => p.includes('Show the building completed');
  fake.set({ structure: false, bflRefuse: idea, geminiNoImage: idea });
  const at = { bfl: fake.stats.bfl.accepted, image: fake.stats.gemini.image };
  const r = await run(['--yes', '--n', '1']);
  fake.set({ bflRefuse: null, geminiNoImage: null });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(r.results.stopped, undefined);
  assert.deepEqual(r.results.skipped, [{ photo: 1, kind: 'idea', idea: 1, why: 'neither_side' }, { photo: 1, kind: 'idea', idea: 2, why: 'neither_side' }]);
  assert.deepEqual(r.results.no_image, [], "not counted against B");
  assert.deepEqual(r.results.pairs.map((p) => p.id), ['p01-modern']);
  assert.equal(fake.stats.bfl.accepted - at.bfl, 2 + 8, 'the design pair, then both BFL models once for each side of each idea');
  assert.equal(fake.stats.gemini.image - at.image, 4, 'once a side: no second take');

  fake.set({ bflRefuse: () => true, geminiNoImage: () => true });
  const down = await run(['--yes', '--n', '1']);
  fake.set({ bflRefuse: null, geminiNoImage: null });
  assert.deepEqual([down.code, down.results.stopped, down.results.pairs.length, down.results.skipped.length], [1, 'no_images', 0, 0]);
});

test('the pass mark: designs and ideas apart,80% with 14 or more voted, B showing nothing counts against, invented B images fail', () => {
  const votes = (kind, b, ties, a, extra = {}) => Object.fromEntries([...Array(b).fill('B'), ...Array(ties).fill('tie'), ...Array(a).fill('A')]
    .map((winner, i) => [`${kind}${i}`, { kind, winner, invented: { A: false, B: false }, ...extra }]));
  const both = { ...votes('design', 12, 1, 3), ...votes('idea', 16, 0, 0) };
  let s = voteSummary(both);
  assert.deepEqual([s.designs.voted, s.designs.b_wins_or_ties_share, s.designs.pass, s.ideas.pass, s.pass], [16, 0.813, true, true, true]);
  s = voteSummary({ ...votes('design', 12, 0, 4), ...votes('idea', 16, 0, 0) });
  assert.deepEqual([s.designs.b_wins_or_ties_share, s.designs.pass, s.ideas.pass, s.pass], [0.75, false, true, false], 'one kind failing fails the gate');
  s = voteSummary({ ...votes('design', 13, 0, 0), ...votes('idea', 20, 0, 0) });
  assert.equal(s.designs.pass, false, '13 voted is not enough, however good');
  assert.equal(voteSummary(votes('design', 14, 0, 0)).designs.pass, true, '14 is');
  const lost = (n) => ({ no_image: Array.from({ length: n }, (_, i) => ({ id: `x${i}`, kind: 'idea' })) });
  s = voteSummary({ ...votes('design', 16, 0, 0), ...votes('idea', 16, 0, 0) }, lost(4));
  assert.deepEqual([s.ideas.b_showed_nothing, s.ideas.b_wins_or_ties_share, s.ideas.pass], [4, 0.8, true]);
  s = voteSummary({ ...votes('design', 16, 0, 0), ...votes('idea', 16, 0, 0) }, lost(5));
  assert.deepEqual([s.ideas.b_wins_or_ties_share, s.ideas.pass, s.pass], [0.762, false, false]);
  s = voteSummary({ ...votes('design', 16, 0, 0), ...votes('idea', 16, 0, 0), design0: { kind: 'design', winner: 'B', invented: { A: false, B: true } } });
  assert.deepEqual([s.designs.pass, s.designs.invented_in_b, s.pass], [true, 1, false], 'an invented floor or window in a B image fails the gate');
});

test('votes on left and right are saved as A and B, without photo names or images', async () => {
  assert.deepEqual(toAB({ winner: 'left', invented_left: true }, { left: 'B', right: 'A' }), { winner: 'B', invented: { A: false, B: true } });
  assert.deepEqual(toAB({ winner: 'right', invented_right: true }, { left: 'B', right: 'A' }), { winner: 'A', invented: { A: true, B: false } });
  assert.equal(toAB({ winner: 'tie' }, { left: 'A', right: 'B' }).winner, 'tie');

  fake.set({ structure: false });
  const r = await run(['--yes', '--n', '1', '--ideas', '1']);
  const docs = path.join(tmp, 'docs');
  const { server, file } = voteServer(parseArgs(['--vote', r.at, '--docs', docs]));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(url)).text();
    assert.ok(page.includes('Left is better') && page.includes('Asked for on both pictures') && !/today|Phase 5/.test(page), 'the page does not say what the sides are');
    const state = await (await fetch(`${url}/state`)).json();
    assert.deepEqual([state.total, state.todo], [2, ['p01-modern', 'p01-idea1']]);
    assert.deepEqual(state.items, Object.fromEntries(r.results.pairs.map((p) => [p.id, { kind: p.kind, asked: p.asked }])), 'kind and asked changes only: nothing about the sides');
    for (const ok of ['p01-modern-left.jpg', 'p01-idea1-right.jpg', 'p01-photo.jpg']) assert.equal((await fetch(`${url}/img/${ok}`)).status, 200, ok);
    for (const bad of ['key.json', '../key.json', '..%2Fkey.json', 'p01-modern-A.jpg']) assert.equal((await fetch(`${url}/img/${bad}`)).status, 404, bad);
    const post = (body) => fetch(`${url}/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ pair: 'nope', winner: 'left' })).status, 400);
    assert.equal((await post({ pair: 'p01-modern', winner: 'A' })).status, 400);
    for (const id of ['p01-modern', 'p01-idea1']) {
      const wantB = r.key[id].left === 'B' ? 'left' : 'right';
      assert.equal((await post({ pair: id, winner: wantB, invented_left: false, invented_right: false })).status, 200);
    }
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.match(path.basename(file), /^compare-\d{4}-\d{2}-\d{2}-votes\.json$/);
    assert.deepEqual([saved.votes['p01-modern'].kind, saved.votes['p01-modern'].winner, saved.votes['p01-idea1'].kind, saved.votes['p01-idea1'].idea], ['design', 'B', 'idea', 1]);
    assert.deepEqual([saved.summary.designs.b_wins, saved.summary.ideas.b_wins, saved.summary.pass], [1, 1, false], 'one pair each is far below 14');
    assert.ok(!/a-office|b-shop|base64|\.jpg/.test(JSON.stringify(saved)), 'no photo names and no images');
    assert.deepEqual((await (await fetch(`${url}/state`)).json()).todo, []);
  } finally { server.close(); }
});
