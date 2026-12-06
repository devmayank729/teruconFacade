// Phase 4: the art director. Its answer is only ever a choice among the solver's candidates; anything else, a time-out or an
// error gives the solver's pick. Asked once per set of inputs, outside any request that must stay quick.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { catalogueProducts, defaultCatalogue } from '../src/catalogue.js';
import { VARIANTS } from '../src/config.js';
import { candidatePool, designContext, sameDesign } from '../src/design.js';
import { candidateRows, clipWords, validatePicks } from '../src/pipeline/director.js';

const cat = defaultCatalogue();
const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the checks on an answer

const BRIEF = { purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1 }, systems: [{ key: 'acp' }, { key: 'glass' }] };
const pool = candidatePool(BRIEF, cat, designContext(BRIEF, cat, { _id: 'director' }));
const { rows, ids } = candidateRows(pool, cat);
const answerFor = (choose) => ({ picks: Object.fromEntries(VARIANTS.map((v) => [v, { id: choose(v), title: 'A very long title of many words indeed', why: 'Because it suits this front.' }])) });

test('candidates are shown with short ids and their products, never with prices or codes the model could invent', () => {
  assert.deepEqual(Object.keys(rows), VARIANTS);
  assert.ok(ids.modern.length >= 2 && ids.modern[0] === 'mod1' && ids.contemporary[0] === 'con1' && ids.minimalist[0] === 'min1');
  const first = rows.modern[0];
  assert.deepEqual(Object.keys(first), ['id', 'move_label', 'summary', 'materials']);
  assert.ok(first.materials.every((m) => m.product_name && m.system && m.where));
});

test('a good answer is taken, with its words cut to size', () => {
  const r = validatePicks(answerFor((v) => ids[v][1] || ids[v][0]), pool, ids, cat);
  assert.deepEqual(r.reasons, {});
  for (const v of VARIANTS) assert.equal(r.picks[v], pool[v][1] ? 1 : 0);
  assert.equal(r.art.modern.title, 'A very long title');
  assert.equal(clipWords('  one\ntwo,  three -', 3), 'one two, three');
});

test('unknown ids, missing slots and repeats fall back to the solver, slot by slot', () => {
  const unknown = validatePicks(answerFor((v) => (v === 'modern' ? 'mod99' : ids[v][0])), pool, ids, cat);
  assert.deepEqual(unknown.reasons, { modern: 'unknown_id' });
  assert.equal(unknown.picks.modern, 0);
  assert.equal(unknown.art.modern, undefined, 'words that came with a bad choice are not used');
  assert.deepEqual(Object.keys(validatePicks({}, pool, ids, cat).reasons), VARIANTS);
  assert.deepEqual(Object.keys(validatePicks(null, pool, ids, cat).reasons), VARIANTS);

  const twin = { modern: pool.modern, contemporary: [pool.modern[0], pool.contemporary[0]] };
  const two = candidateRows(twin, cat);
  const repeated = validatePicks({ picks: { modern: { id: two.ids.modern[0], title: 'a', why: 'b' }, contemporary: { id: two.ids.contemporary[0], title: 'a', why: 'b' } } }, twin, two.ids, cat);
  assert.deepEqual(repeated.reasons, { contemporary: 'duplicate' });
  assert.equal(repeated.picks.contemporary, 1, 'the first candidate that repeats nothing');
});

// ---- through the app

let fake, app, base, rt;
const j = (method, p, body, token) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
async function until(fn, ms = 90000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    assert.ok(Date.now() - t < ms, 'timed out');
    await sleep(50);
  }
}
/** A scripted art director: the second candidate of every slot. */
const second = (b) => ({
  picks: Object.fromEntries(Object.entries(b.generationConfig.responseSchema.properties.picks.properties)
    .map(([v, s]) => [v, { id: s.properties.id.enum[1] || s.properties.id.enum[0], title: `Calm ${v} lines`, why: 'Its vertical rhythm suits this tall front.' }])),
});

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.05, seed: 11 });
  Object.assign(process.env, fake.env(), {
    SIGNING_KEY: 'director-signing-key-0123456789abcd', ADMIN_TOKEN: 'director-admin-token-0123456789', RATE_LIMIT: '0',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-director-')), TERUCON_VISION_THREADS: '1',
  });
  for (const k of ['MONGO_URI', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON',
    'ART_DIRECTOR', 'ART_DIRECTOR_REEL', 'STRICT_SYSTEMS', 'ART_DIRECTOR_TIMEOUT_S']) delete process.env[k];
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  base = `http://127.0.0.1:${app.port}`;
  rt = app.rt;
});
after(async () => { await app.close(); await fake.close(); });

const PURPOSE = { type: 'commercial', subtype: 'Business centre' }, BUDGET = { tier: 1, magnitude: 45, unsure: false };
const brief = (pid, rev, extra = {}) => ({
  schema: 'brief.v1', client_rev: rev, door: 'D2', stage: 'review', photo_id: pid, purpose: PURPOSE, budget: BUDGET, floors: { value: 4, confirmed: true },
  scope: { mode: 'all' }, systems: [{ key: 'acp' }, { key: 'glass', sub: 'semi' }], remove: [], notes: '', avoid: [], start_finals: true, ...extra,
});
async function visitor() {
  const made = await (await j('POST', '/sessions', { door: 'D2' })).json();
  const sid = made.session_id, tok = made.token;
  await j('PATCH', `/sessions/${sid}/brief`, { schema: 'brief.v1', client_rev: 1, door: 'D2', purpose: PURPOSE, budget: BUDGET }, tok);
  const form = new FormData();
  form.append('file', new Blob([photo], { type: 'image/jpeg' }), 'p.jpg');
  const t = Date.now();
  const up = await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: form });
  assert.equal(up.status, 202);
  const uploadMs = Date.now() - t;
  const pid = (await up.json()).photo_id;
  await until(async () => ((await rt.store.getSession(sid)).photo || {}).status === 'ready');
  return { sid, tok, pid, uploadMs };
}
const sessionOf = (sid) => rt.store.getSession(sid);
const finalsDone = (sid) => until(async () => { const f = (await sessionOf(sid)).finals || {}; return VARIANTS.every((v) => ['ready', 'preview'].includes((f[v] || {}).status)) && f; }, 180000);
const settled = async () => { await sleep(300); await rt.jobs.onIdle(); await rt.renders.onIdle(); };

test('ART_DIRECTOR: the designs take its choices and words; asked once, and saving the brief again changes nothing', async () => {
  process.env.ART_DIRECTOR = '1';
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  try {
    const me = await visitor();
    await settled();
    const before_ = fake.stats.gemini.artDirector;
    const reply = await (await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2), me.tok)).json();
    assert.deepEqual(reply.rerender, [], 'nothing is queued inside the request: the director is asked by a job');
    const finals = await finalsDone(me.sid);
    assert.equal(fake.stats.gemini.artDirector - before_, 1, 'one call for the four designs');

    const sess = await sessionOf(me.sid);
    const saved = Object.values(sess.art);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].source, 'director');
    for (const v of VARIANTS) {
      assert.equal(finals[v].spec.title, `Calm ${v} lines`);
      assert.equal(finals[v].spec.why, 'Its vertical rhythm suits this tall front.');
    }
    // ... and the page gets them: the event, the snapshot after a reload, and the generation log
    const ready = (await rt.store.eventsAfter(me.sid, 0, 500)).filter((e) => e.name === 'final_ready');
    assert.ok(ready.length === 4 && ready.every((e) => /^Calm /.test(e.data.title) && e.data.why), 'final_ready carries the title');
    const snap = await (await j('GET', `/sessions/${me.sid}`, undefined, me.tok)).json();
    assert.equal(snap.finals.modern.title, 'Calm modern lines');
    assert.ok((await rt.store.listGenerations({ limit: 100 })).some((g) => g.sid === me.sid && g.design?.title === 'Calm modern lines'));
    const asked = fake.directorCalls.at(-1);
    assert.match(asked.prompt, /You are a senior façade designer at Terucon/);
    assert.match(asked.prompt, /Allowed systems: acp, glass/);
    assert.match(asked.prompt, /Floors: \d/);
    assert.deepEqual(asked.thinking, { thinkingLevel: 'LOW' });
    assert.deepEqual(asked.schema.properties.picks.properties.modern.properties.id.type, 'STRING');
    assert.ok(asked.schema.properties.picks.properties.modern.properties.id.enum.length >= 2);

    const queued = VARIANTS.map((v) => finals[v].queued_at);
    const again = await (await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 3), me.tok)).json();
    assert.deepEqual(again.rerender, [], 'same inputs, same saved choice: nothing is re-rendered');
    await settled();
    assert.equal(fake.stats.gemini.artDirector - before_, 1, 'and nobody is asked again');
    assert.deepEqual(VARIANTS.map((v) => (sess.finals[v] || {}).queued_at), queued);
  } finally { delete process.env.ART_DIRECTOR; }
});

test('too slow: the solver\'s picks are used after the time limit, logged and saved as a fallback', async () => {
  Object.assign(process.env, { ART_DIRECTOR: '1', ART_DIRECTOR_TIMEOUT_S: '0.3' });
  fake.set({ artDirector: second, artDirectorDelayS: 3 });
  try {
    const me = await visitor();
    await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2), me.tok);
    const finals = await finalsDone(me.sid);
    const saved = Object.values((await sessionOf(me.sid)).art)[0];
    assert.deepEqual([saved.source, saved.reasons], ['fallback', { all: 'timeout' }]);
    assert.ok(saved.seconds < 2, `gave up after about the limit, not after the answer (${saved.seconds} s)`);
    assert.equal(finals.modern.spec.title, undefined);
  } finally { delete process.env.ART_DIRECTOR; delete process.env.ART_DIRECTOR_TIMEOUT_S; fake.set({ artDirectorDelayS: 0 }); await sleep(3500); }
});

test('when the director gives up, the request is dropped and not sent again', async () => {
  Object.assign(process.env, { ART_DIRECTOR: '1', ART_DIRECTOR_TIMEOUT_S: '0.3' });
  fake.set({ artDirector: second, artDirectorDelayS: 1 });
  const { artDirector: sent, artDirectorDropped: dropped } = fake.stats.gemini;
  try {
    const me = await visitor();
    await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2), me.tok);
    await finalsDone(me.sid);
    await sleep(4500); // a client that retries sends again about 1.3 s and 3.6 s after the first request
    assert.equal(fake.stats.gemini.artDirector - sent, 1);
    assert.equal(fake.stats.gemini.artDirectorDropped - dropped, 1);
  } finally { delete process.env.ART_DIRECTOR; delete process.env.ART_DIRECTOR_TIMEOUT_S; fake.set({ artDirectorDelayS: 0 }); }
});

// The provider's own limit is far away in these: only the caller's signal can end the call.
for (const [when, set] of [
  ['while the request is waiting', { artDirector: second, artDirectorDelayS: 3 }],
  ['while it waits to retry a 503', { artDirector: () => ({ httpError: 503, message: 'busy' }), artDirectorDelayS: 0 }],
]) {
  test(`a caller that gives up ${when}: answered at once, nothing more is sent`, async () => {
    fake.set(set);
    const sent = fake.stats.gemini.artDirector;
    const stop = new AbortController();
    const t = Date.now();
    setTimeout(() => stop.abort(), 300);
    try {
      assert.equal(await rt.gemini.pickDesigns(photo, 'pick', ids, { timeout: 30, signal: stop.signal }), null);
      assert.ok(Date.now() - t < 1200, `returned ${Date.now() - t} ms after the call, not after the request or the back-off`);
      await sleep(2000);
      assert.equal(fake.stats.gemini.artDirector - sent, 1);
    } finally { fake.set({ artDirectorDelayS: 0 }); }
  });
}

test('thinking "low" goes to the models that have the setting; gemini-2.5 would refuse the request', async () => {
  const { _resetGeminiCaches } = await import('../src/providers/gemini.js');
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  const models = process.env.GEMINI_TEXT_MODEL;
  try {
    for (const [model, thinking] of [['gemini-3.8-flash', { thinkingLevel: 'LOW' }], ['gemini-2.5-flash', undefined]]) {
      process.env.GEMINI_TEXT_MODEL = model;
      _resetGeminiCaches();
      assert.ok(await rt.gemini.pickDesigns(photo, 'pick', ids, { timeout: 5 }));
      assert.deepEqual(fake.directorCalls.at(-1).thinking, thinking, model);
    }
  } finally {
    if (models === undefined) delete process.env.GEMINI_TEXT_MODEL; else process.env.GEMINI_TEXT_MODEL = models;
    _resetGeminiCaches(); // or the last model would be remembered as the one that works
  }
});

test('an API that rejects the schema ("not supported") is one logged fallback, not a stuck design', async () => {
  process.env.ART_DIRECTOR = '1';
  fake.set({ artDirector: () => ({ httpError: 400, message: 'enum is not supported for this model' }), artDirectorDelayS: 0 });
  try {
    const me = await visitor();
    await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2), me.tok);
    await finalsDone(me.sid);
    const saved = Object.values((await sessionOf(me.sid)).art);
    assert.equal(saved.length, 1);
    assert.deepEqual([saved[0].source, saved[0].reasons], ['fallback', { all: 'no_answer' }]);
  } finally { delete process.env.ART_DIRECTOR; }
});

test('ART_DIRECTOR_REEL: the upload does not wait for the director, and the ideas carry its titles', async () => {
  process.env.ART_DIRECTOR_REEL = '1';
  fake.set({ artDirector: second, artDirectorDelayS: 2 });
  const before_ = fake.stats.gemini.artDirector;
  try {
    const me = await visitor();
    assert.ok(me.uploadMs < 1500, `the upload answered before the director did (${me.uploadMs} ms)`);
    const items = await until(async () => { const r = (await sessionOf(me.sid)).reel || {}; return (r.order || []).length === 4 && r.order.map((rid) => r.items[rid]); });
    assert.equal(fake.stats.gemini.artDirector - before_, 1);
    assert.ok(items.every((i) => /^Calm \w+ lines$/.test(i.title) && i.spec.why), JSON.stringify(items.map((i) => i.title)));
    const planned = (await rt.store.eventsAfter(me.sid, 0, 500)).filter((e) => e.name === 'reel_planned').at(-1);
    assert.ok(planned.data.items.every((i) => i.title && i.why), 'the page is told the titles');
    await until(async () => { const r = (await sessionOf(me.sid)).reel; return r.order.every((rid) => ['ready', 'failed'].includes(r.items[rid].status)); });
  } finally { delete process.env.ART_DIRECTOR_REEL; fake.set({ artDirectorDelayS: 0 }); }
});

test('off: nobody is asked', async () => {
  fake.set({ artDirector: second });
  const before_ = fake.stats.gemini.artDirector;
  const me = await visitor();
  await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2), me.tok);
  const finals = await finalsDone(me.sid);
  assert.equal(fake.stats.gemini.artDirector, before_);
  assert.equal(finals.modern.spec.title, undefined);
  assert.equal((await sessionOf(me.sid)).art, undefined);
});

test('SCOPED_PROMPTS: the renders get the keep line and only the parts in scope', async () => {
  process.env.SCOPED_PROMPTS = '1';
  try {
    const me = await visitor();
    await settled();
    const at = fake.bflPrompts.length;
    await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2, { makeover: 'accent' }), me.tok);
    await finalsDone(me.sid);
    const prompts = fake.bflPrompts.slice(at).filter((p) => p.includes('ref_image_0'));
    assert.ok(prompts.length >= 4);
    for (const p of prompts) {
      // The designs are on the v3 prompt by default, which names the photo "image 1"; v2 names it "ref_image_0".
      assert.match(p, /Keep exactly as in (image 1|ref_image_0): the existing wall finish and colour/);
      assert.ok(!/base_cladding|ground_cladding/.test(p), 'accent only');
    }
  } finally { delete process.env.SCOPED_PROMPTS; }
});

// ---- failures around the call, and what a reaction costs

/** Count the 'direct' jobs and break something, until the returned function is called. */
function withFault(patch) {
  const dispatch = rt.dispatch, seen = [];
  rt.dispatch = function (job, ...args) { if (job === 'direct') seen.push(args[1]); return dispatch.call(this, job, ...args); };
  const undo = patch();
  return { seen, restore: () => { rt.dispatch = dispatch; undo(); } };
}
const ideasDone = (sid) => until(async () => { const r = (await sessionOf(sid)).reel || {}; return (r.order || []).length === 4 && r.order.every((rid) => ['ready', 'failed'].includes(r.items[rid].status)); });

for (const [what, patch] of [
  ['preparing the photo fails', () => { const run = rt.vision.run.bind(rt.vision); rt.vision.run = (task, p) => (task === 'smallPhoto' ? Promise.reject(new Error('worker died')) : run(task, p)); return () => { rt.vision.run = run; }; }],
  ['the answer cannot be saved', () => { const set = rt.store.set.bind(rt.store); rt.store.set = (sid, u) => (Object.keys(u).some((k) => k.startsWith('art.')) ? Promise.reject(new Error('store down')) : set(sid, u)); return () => { rt.store.set = set; }; }],
]) {
  test(`${what}: four ideas and four designs still arrive, and nothing is asked in a loop`, async () => {
    Object.assign(process.env, { ART_DIRECTOR: '1', ART_DIRECTOR_REEL: '1' });
    fake.set({ artDirector: second, artDirectorDelayS: 0 });
    const fault = withFault(patch);
    try {
      const me = await visitor();
      await ideasDone(me.sid);
      await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2), me.tok);
      await finalsDone(me.sid);
      await settled();
      assert.deepEqual(fault.seen, ['reel', 'finals'], 'one job for the ideas and one for the designs');
    } finally { fault.restore(); delete process.env.ART_DIRECTOR; delete process.env.ART_DIRECTOR_REEL; }
  });
}

test('the photo is gone from storage: the solver\'s picks, saved as a fallback', async () => {
  const { direct } = await import('../src/pipeline/director.js');
  const made = await (await j('POST', '/sessions', { door: 'D2' })).json();
  const sess = { ...(await sessionOf(made.session_id)), photo: { photo_id: 'ph_gone', status: 'ready' } };
  const ctx = designContext(BRIEF, cat, sess);
  const got = await direct(rt, made.session_id, sess, { brief: BRIEF, ctx, cat, pool: candidatePool(BRIEF, cat, ctx), priority: 2 });
  assert.deepEqual([got.source, got.reasons, got.picks], ['fallback', { all: 'no_photo' }, {}]);
  assert.equal(Object.keys((await sessionOf(made.session_id)).art).length, 1);
});

test('"Use this design" while the director is on says that design is being reworked', async () => {
  process.env.ART_DIRECTOR = '1';
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  try {
    const me = await visitor();
    await settled();
    await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, 2), me.tok);
    await finalsDone(me.sid);
    await settled();
    const r = (await sessionOf(me.sid)).reel;
    const rid = r.order[1];
    const reply = await (await j('POST', `/sessions/${me.sid}/adopt`, { reel_id: rid }, me.tok)).json();
    assert.deepEqual(reply.rerender, [reply.variant]);
    await sleep(500);
    await settled();
    await finalsDone(me.sid);
  } finally { delete process.env.ART_DIRECTOR; }
});

// ---- sticky picks: a reaction keeps every design that is still valid

const specsOf = async (sid) => Object.fromEntries(Object.entries((await sessionOf(sid)).finals).map(([v, f]) => [v, f.spec]));
const hashesOf = async (sid) => Object.fromEntries(Object.entries((await sessionOf(sid)).finals).map(([v, f]) => [v, f.plan_hash]));
const wallIds = (spec) => Object.values(spec.slots).filter(Boolean);

/** A visitor with four ideas and four finished designs. `save()` saves the brief again; `costOf(act)` says what a step and the
 *  save after it cost: director calls, the slots of the last call, and the designs whose plan changed. */
async function designed() {
  const me = await visitor();
  await ideasDone(me.sid);
  let rev = 2;
  const save = async (extra) => {
    await j('PATCH', `/sessions/${me.sid}/brief`, brief(me.pid, ++rev, extra), me.tok);
    await sleep(500);
    await settled();
    await finalsDone(me.sid);
  };
  await save();
  const costOf = async (act, extra) => {
    const calls = fake.stats.gemini.artDirector, before_ = await hashesOf(me.sid);
    await act();
    await save(extra);
    const now_ = await hashesOf(me.sid);
    const asked = fake.stats.gemini.artDirector - calls;
    return {
      calls: asked, renders: VARIANTS.filter((v) => now_[v] !== before_[v]),
      asked: asked ? Object.keys(fake.directorCalls.at(-1).schema.properties.picks.properties) : [],
    };
  };
  const react = (rid, reaction) => async () => assert.equal((await j('POST', `/sessions/${me.sid}/reactions`, { reel_id: rid, reaction }, me.tok)).status, 204);
  const ideas = (await sessionOf(me.sid)).reel.order;
  return { ...me, save, costOf, react, ideas };
}
/** A copy of the first idea (already drawn, so nothing renders it) made of the given wall products. */
async function addIdea(sid, rid, slots) {
  const r = (await sessionOf(sid)).reel;
  const like = r.items[r.order[0]];
  const item = { ...like, reel_id: rid, spec: { ...like.spec, slots, move: null }, move: null, reaction: null };
  await rt.store.set(sid, { [`reel.items.${rid}`]: item, 'reel.order': [...r.order, rid] });
}
/** The wall product on the fewest designs, and the designs that hold it. */
function rarest(specs) {
  const held = new Map();
  for (const v of VARIANTS) for (const id of new Set(wallIds(specs[v]))) held.set(id, [...(held.get(id) || []), v]);
  return [...held].sort((a, b) => a[1].length - b[1].length)[0];
}

async function likesCost(on) {
  if (on) process.env.ART_DIRECTOR = '1';
  try {
    const me = await designed();
    const steps = [];
    for (const rid of me.ideas.slice(0, 3)) steps.push(await me.costOf(me.react(rid, 'like')));
    return steps;
  } finally { delete process.env.ART_DIRECTOR; }
}

test('sticky picks: a like asks nobody and re-renders nothing, never more than without the director', async () => {
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  const off = await likesCost(false), on = await likesCost(true);
  console.log(`MEASURED three likes, one save each: director off ${off.map((s) => s.renders.length)} design render(s); on ${on.map((s) => s.renders.length)} render(s), ${on.map((s) => s.calls)} call(s)`);
  on.forEach((step, i) => {
    assert.ok(step.renders.length <= off[i].renders.length, `like ${i + 1}: ${step.renders.length} > ${off[i].renders.length}`);
    assert.deepEqual([step.calls, step.renders], [0, []], `like ${i + 1}`);
  });
});

test('sticky picks: "not this" asks only about the designs holding that idea\'s products; the others stay', async () => {
  process.env.ART_DIRECTOR = '1';
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  try {
    const me = await designed();
    const specs = await specsOf(me.sid);
    const [product, holders] = rarest(specs);
    assert.ok(holders.length < 4, `the fixture has a product that is not on all four designs (${product} on ${holders})`);
    await addIdea(me.sid, 'reel_no', { base: null, ground: null, accent: product });
    const step = await me.costOf(me.react('reel_no', 'not'));
    console.log(`MEASURED "not this" on a product of ${holders.length} design(s): ${step.calls} call(s) about ${step.asked.length}, ${step.renders.length} render(s)`);
    assert.equal(step.calls, 1);
    assert.deepEqual(step.asked, VARIANTS.filter((v) => holders.includes(v)), 'only the invalid designs are asked about');
    assert.deepEqual(step.renders, step.asked, 'and only they are rendered again');
    const after = await specsOf(me.sid);
    for (const v of VARIANTS) assert.ok(!wallIds(after[v]).includes(product), `${v} still holds the rejected product`);
    for (const v of VARIANTS.filter((x) => !holders.includes(x))) assert.equal(after[v].title, specs[v].title);
    const asked = fake.directorCalls.at(-1);
    assert.match(asked.prompt, /and from the designs the customer keeps: /);

    // nothing more happens: the same rejection is not new any more, and a like still changes nothing
    assert.deepEqual(await me.costOf(async () => {}), { calls: 0, renders: [], asked: [] });
    assert.deepEqual(await me.costOf(me.react(me.ideas[0], 'like')), { calls: 0, renders: [], asked: [] });

    // an idea that shares no product with any design
    const used = new Set(VARIANTS.flatMap((v) => wallIds(after[v])));
    const unused = catalogueProducts(cat).find((p) => p.system !== 'glass' && !used.has(p.id)).id;
    await addIdea(me.sid, 'reel_other', { base: unused, ground: null, accent: null });
    assert.deepEqual(await me.costOf(me.react('reel_other', 'not')), { calls: 0, renders: [], asked: [] });
  } finally { delete process.env.ART_DIRECTOR; }
});

test('sticky picks: a changed answer asks about all four again, with or without a like', async () => {
  process.env.ART_DIRECTOR = '1';
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  try {
    const me = await designed();
    const step = await me.costOf(me.react(me.ideas[0], 'like'), { notes: 'more shade on the front' });
    assert.equal(step.calls, 1);
    assert.deepEqual(step.asked, VARIANTS);
  } finally { delete process.env.ART_DIRECTOR; }
});

test('sticky picks: "Use this design" reworks that design only, and nobody is asked about the customer\'s own choice', async () => {
  process.env.ART_DIRECTOR = '1';
  fake.set({ artDirector: second, artDirectorDelayS: 0 });
  try {
    const me = await designed();
    const specs = await specsOf(me.sid);
    const items = (await sessionOf(me.sid)).reel.items;
    // an idea that looks like none of the OTHER designs, so only its own design has to change
    const rid = me.ideas.find((r) => VARIANTS.every((v) => v === items[r].style || !sameDesign(specs[v], items[r].spec)));
    assert.ok(rid, 'the fixture has such an idea');
    const calls = fake.stats.gemini.artDirector;
    const reply = await (await j('POST', `/sessions/${me.sid}/adopt`, { reel_id: rid }, me.tok)).json();
    await sleep(500);
    await settled();
    await finalsDone(me.sid);
    const after = await specsOf(me.sid);
    assert.deepEqual(reply.rerender, [reply.variant]);
    assert.equal(fake.stats.gemini.artDirector, calls, 'the customer chose: no director call');
    assert.deepEqual(after[reply.variant].slots.base, items[rid].spec.slots.base);
    assert.equal(after[reply.variant].move, items[rid].move);
    for (const v of VARIANTS.filter((x) => x !== reply.variant)) assert.deepEqual(after[v].slots, specs[v].slots, v);
    assert.deepEqual(await me.costOf(me.react(me.ideas[0], 'like')), { calls: 0, renders: [], asked: [] }, 'and it stays');
  } finally { delete process.env.ART_DIRECTOR; }
});
