// Phase 5: the blind comparison script, against the fake providers only (it spends real money against real ones).
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { CONFIGS, listPhotos, main, parseArgs, toAB, voteServer, voteSummary } from '../scripts/compare.mjs';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg');
let fake, tmp, photos;

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.05, seed: 7 });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-compare-'));
  photos = path.join(tmp, 'photos');
  fs.mkdirSync(photos);
  for (const name of ['b-shop.jpg', 'a-office.jpg']) fs.copyFileSync(fixture, path.join(photos, name));
  fs.writeFileSync(path.join(photos, 'notes.txt'), 'not a photo');
  Object.assign(process.env, fake.env(), { SIGNING_KEY: 'compare-signing-key-0123456789abcdef', TERUCON_VISION_THREADS: '1' });
  for (const k of ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) delete process.env[k];
});
after(async () => { await fake.close(); });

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
  assert.deepEqual(CONFIGS.A, { label: 'today', alphaInward: false, promptVersion: 'v2', edit: null });
  assert.equal(CONFIGS.B.alphaInward, true);
  assert.equal(CONFIGS.B.promptVersion, 'v3');
  assert.ok(CONFIGS.B.edit);
});

test('without --yes nothing is called: it says what it would render and cost', async () => {
  const at = { bfl: fake.stats.bfl.accepted, facts: fake.stats.gemini.facts };
  const r = await run([]);
  assert.equal(r.code, 0);
  assert.equal(r.at, null);
  assert.match(r.lines.join('\n'), /2 photo\(s\).*: 4 renders\.\nAbout \$0\.40.*cap is \$5\.00.*\nNothing was called/s);
  assert.deepEqual({ bfl: fake.stats.bfl.accepted, facts: fake.stats.gemini.facts }, at);
});

test('a run: one read per photo, A then B for each pair, rejected tries kept, sides shuffled in a key the page never gets', async () => {
  fake.set({ structure: 1, checkDown: false, lettering: false }); // B's first try of the first pair is turned down
  const at = { bfl: fake.stats.bfl.accepted, gpu: fake.stats.gpu.requests, prompts: fake.editPrompts.length };
  const r = await run(['--yes']);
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
  const r = await run(['--yes', '--max-usd', '0.35']);
  assert.equal(fake.stats.bfl.accepted - at, 3, '$0.10 each: the fourth render would make $0.40');
  assert.equal(r.results.stopped, 'cap');
  assert.deepEqual(r.results.pairs.map((p) => p.id), ['p01-modern']);
  assert.deepEqual(Object.keys(r.key), ['p01-modern']);
  assert.match(r.lines.join('\n'), /Stopped at the cap: about \$0\.30 of \$0\.35/);
});

test('a B image that cannot be checked is never shown: the pair is drawn again once, then left out', async () => {
  fake.set({ structure: false, checkDown: true });
  const at = fake.stats.bfl.accepted;
  const r = await run(['--yes', '--n', '1']);
  fake.set({ checkDown: false });
  assert.equal(fake.stats.bfl.accepted - at, 4, 'two takes of A and B');
  assert.deepEqual(r.results.pairs, []);
  assert.deepEqual(r.results.skipped, [{ photo: 1, design: 'modern', why: 'unchecked' }]);
  assert.equal(r.code, 1);
});

test('votes on left and right are saved as A and B, without photo names or images', async () => {
  assert.deepEqual(toAB({ winner: 'left', invented_left: true }, { left: 'B', right: 'A' }), { winner: 'B', invented: { A: false, B: true } });
  assert.deepEqual(toAB({ winner: 'right', invented_right: true }, { left: 'B', right: 'A' }), { winner: 'A', invented: { A: true, B: false } });
  assert.equal(toAB({ winner: 'tie' }, { left: 'A', right: 'B' }).winner, 'tie');
  assert.deepEqual(voteSummary({ x: { winner: 'B', invented: { A: false, B: false } }, y: { winner: 'tie', invented: { A: true, B: false } }, z: { winner: 'A', invented: { A: false, B: true } } }, 4), {
    pairs: 4, voted: 3, b_wins: 1, ties: 1, a_wins: 1, b_wins_or_ties_share: 0.667, pairs_with_invented_in_b: 1, pairs_with_invented_in_a: 1,
  });

  fake.set({ structure: false });
  const r = await run(['--yes', '--n', '1']);
  const docs = path.join(tmp, 'docs');
  const { server, file } = voteServer(parseArgs(['--vote', r.at, '--docs', docs]));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(url)).text();
    assert.ok(page.includes('Left is better') && !/today|Phase 5/.test(page), 'the page does not say what the sides are');
    const state = await (await fetch(`${url}/state`)).json();
    assert.deepEqual(state, { total: 1, todo: ['p01-modern'] });
    assert.equal((await fetch(`${url}/img/p01-modern-left.jpg`)).status, 200);
    assert.equal((await fetch(`${url}/img/p01-photo.jpg`)).status, 200);
    for (const bad of ['key.json', '../key.json', '..%2Fkey.json', 'p01-modern-A.jpg']) assert.equal((await fetch(`${url}/img/${bad}`)).status, 404, bad);
    const post = (body) => fetch(`${url}/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ pair: 'nope', winner: 'left' })).status, 400);
    assert.equal((await post({ pair: 'p01-modern', winner: 'A' })).status, 400);
    const wantB = r.key['p01-modern'].left === 'B' ? 'left' : 'right';
    assert.equal((await post({ pair: 'p01-modern', winner: wantB, invented_left: false, invented_right: false })).status, 200);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.match(path.basename(file), /^compare-\d{4}-\d{2}-\d{2}-votes\.json$/);
    assert.equal(saved.votes['p01-modern'].winner, 'B');
    assert.equal(saved.summary.b_wins, 1);
    assert.equal(saved.summary.b_wins_or_ties_share, 1);
    assert.ok(!/a-office|b-shop|base64|\.jpg/.test(JSON.stringify(saved)), 'no photo names and no images');
    assert.deepEqual((await (await fetch(`${url}/state`)).json()).todo, []);
  } finally { server.close(); }
});
