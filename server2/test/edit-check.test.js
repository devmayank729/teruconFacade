// Phase 5: the one check of an edited image (new text, invented floors / balconies / openings), through the fake providers:
// the design retry ladder, what happens when the check cannot answer, the reel idea's single retry, and the flag wiring.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { checkReasons, runCheck } from '../src/pipeline/check.js';
import { setLogSink } from '../src/log.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fake, app, base, rt, sid, tok, pid, ctx;

const j = (method, p, body, token) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
async function until(fn, ms = 90000) {
  const t = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    assert.ok(Date.now() - t < ms, 'timed out');
    await sleep(100);
  }
}
const PURPOSE = { type: 'commercial', subtype: 'Business centre' }, BUDGET = { tier: 1, magnitude: 45, unsure: false };
const brief = (rev, extra = {}) => ({
  schema: 'brief.v1', client_rev: rev, door: 'D2', stage: 'review', photo_id: pid, purpose: PURPOSE, budget: BUDGET,
  floors: { value: 4, confirmed: true }, scope: { mode: 'floors', floors: [1, 2, 3], zones: [], mask_id: null }, remove: ['vehicles'],
  systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }], notes: '', avoid: [], ...extra,
});

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.05, seed: 5 });
  Object.assign(process.env, fake.env(), {
    SIGNING_KEY: 'edit-check-signing-key-0123456789ab', ADMIN_TOKEN: 'edit-check-admin-token-0123456789', RATE_LIMIT: '0',
    DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-edit-check-')), TERUCON_VISION_THREADS: '1',
  });
  for (const k of ['MONGO_URI', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON',
    'FINAL_STRUCTURE_CHECK', 'REEL_CHECK', 'PROMPT_VERSION', 'PROMPT_VERSION_FINAL', 'PROMPT_VERSION_REEL', 'ALPHA_INWARD']) delete process.env[k];
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  base = `http://127.0.0.1:${app.port}`;
  rt = app.rt;

  // One visitor with a read photo; no designs yet (start_finals not sent).
  const s = await (await j('POST', '/sessions', { door: 'D2' })).json();
  sid = s.session_id;
  tok = s.token;
  await j('PATCH', `/sessions/${sid}/brief`, { schema: 'brief.v1', client_rev: 1, door: 'D2', purpose: PURPOSE, budget: BUDGET }, tok);
  const form = new FormData();
  form.append('file', new Blob([photo], { type: 'image/jpeg' }), 'p.jpg');
  const up = await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: { authorization: 'Bearer ' + tok }, body: form });
  assert.equal(up.status, 202);
  pid = (await up.json()).photo_id;
  await until(async () => ((await rt.store.getSession(sid)).photo || {}).status === 'ready');
  assert.equal((await j('PATCH', `/sessions/${sid}/brief`, brief(2), tok)).status, 200);
  await rt.renders.onIdle();

  const { loadPhotoInputs } = await import('../src/pipeline/common.js');
  const { designContext, planFinals } = await import('../src/design.js');
  const sess = await rt.store.getSession(sid);
  const cat = await rt.catalogue();
  const inputs = await loadPhotoInputs(rt, sess, sess.brief);
  const spec = planFinals(sess.brief, cat, designContext(sess.brief, cat, {})).modern;
  ctx = { sess, inputs, brief: sess.brief, spec, path: '/v1/flux-3-image', resolution: '1k', tag: 'edit-check' };
});
after(async () => { await app.close(); await fake.close(); });

const EDIT = { limitS: 20, priority: 1 };
async function render(opts, answers = {}) {
  const { renderOnPhoto } = await import('../src/pipeline/render.js');
  fake.set({ lettering: false, structure: false, checkDown: false, ...answers });
  const before_ = { check: fake.stats.gemini.check, edit: fake.stats.gemini.editCheck, bfl: fake.stats.bfl.accepted };
  const res = await renderOnPhoto(rt, { ...ctx, ...opts });
  return { res, checks: fake.stats.gemini.check - before_.check, editChecks: fake.stats.gemini.editCheck - before_.edit, renders: fake.stats.bfl.accepted - before_.bfl };
}

test('hard reasons from an answer: text, and added floors, balconies or openings; the rest is only logged', () => {
  const clean = { new_text: false, added_floors_or_balconies: false, added_or_moved_openings: false, changed_outside_area: true, looks_photographic: 1 };
  assert.deepEqual(checkReasons(clean), []);
  assert.deepEqual(checkReasons({ ...clean, new_text: true }), ['lettering']);
  assert.deepEqual(checkReasons({ ...clean, added_floors_or_balconies: true }), ['structure_added']);
  assert.deepEqual(checkReasons({ ...clean, added_or_moved_openings: true, new_text: true }), ['lettering', 'structure_added']);
});

test('off: designs get today\'s lettering question, not the edit check', async () => {
  process.env.FINAL_STRUCTURE_CHECK = '0';
  try {
    const { res, checks, editChecks } = await render({}, { structure: true });
    assert.equal(res.preview, false);
    assert.equal(res.attempts, 1);
    assert.equal(editChecks, 0);
    assert.equal(checks, 1, 'the lettering check, as before');
  } finally { delete process.env.FINAL_STRUCTURE_CHECK; }
});

test('a structure hit on a design is re-rendered and ships; the check is told what was intended', async () => {
  const at = fake.editPrompts.length;
  const { res, editChecks, renders } = await render({ edit: EDIT }, { structure: 1 });
  assert.equal(res.preview, false);
  assert.equal(res.attempts, 2);
  assert.deepEqual(res.reasons, ['structure_added']);
  assert.equal(editChecks, 2);
  assert.equal(renders, 2);
  assert.equal(res.metrics.check.added_floors_or_balconies, false);
  assert.equal(res.metrics.check.looks_photographic, 4);
  const asked = fake.editPrompts[at];
  assert.match(asked, /These changes are intended and must not be reported/);
  assert.match(asked, /the 1st to 3rd floors of the main building/);
  assert.match(asked, /Design idea, /, 'the design idea is named, so bands, frames or a screen are not reported as structure');
  assert.match(asked, /Removing .*parked vehicles/);
  // the user's rule (decisions.md D5.6): walls between columns may be filled, the design's open spaces may not be closed
  assert.match(asked, /filling the missing walls between its columns/);
  assert.match(asked, /open terrace, a roof deck, a loggia or recessed balcony, or an open floor.*Walling or glazing one of those in was not asked for and must be reported/);
  assert.match(asked, /added_or_moved_openings: .*or an open terrace, loggia or open floor of the design that image 2 walls or glazes in\?/);
  assert.doesNotMatch(asked, /closing the open floor plates/);
});

test('every try turned down: the labelled layout draft, as today', async () => {
  process.env.FINAL_GEMINI_AFTER_CHECK_FAIL = '1'; // exercise the legacy ladder explicitly
  try {
    const { res, renders } = await render({ edit: EDIT }, { structure: true });
    assert.equal(res.preview, true);
    assert.equal(res.rejected, undefined);
    assert.equal(res.attempts, 3, 'the legacy design retry ladder: BFL, BFL stricter, Gemini');
    assert.equal(renders, 2);
    assert.ok(res.display, 'a draft to show');
  } finally { delete process.env.FINAL_GEMINI_AFTER_CHECK_FAIL; }
});

test('the check cannot answer: the image is shown and marked unchecked, in the log record too', async () => {
  const { renderOnPhoto } = await import('../src/pipeline/render.js');
  fake.set({ lettering: false, structure: true, checkDown: true });
  const item = 'unchecked-case';
  let res;
  await rt.genlog.track({ kind: 'final', sid, item }, async (g) => {
    await g.start({ label: 'edit check test' });
    res = await renderOnPhoto(rt, { ...ctx, edit: EDIT, g, promptVersion: 'v3' });
    await g.finish('ready');
  });
  fake.set({ checkDown: false });
  assert.equal(res.preview, false);
  assert.equal(res.unchecked, true);
  const rec = (await rt.store.listGenerations({ limit: 100 })).find((x) => x.item === item);
  assert.equal(rec.unchecked, true);
  assert.equal(rec.prompt_version, 'v3');
});

test('reel idea: one more try with the stricter prompt; a clean second try ships', async () => {
  const { res, renders } = await render({ edit: { ...EDIT, rejectRetry: true }, maxAttempts: 1, strictChecks: false }, { structure: 1 });
  assert.equal(res.preview, false);
  assert.equal(res.rejected, undefined);
  assert.equal(renders, 2);
});

test('reel idea: turned down twice is rejected, with no third try and no layout draft', async () => {
  const { res, renders, editChecks } = await render({ edit: { ...EDIT, rejectRetry: true }, maxAttempts: 1, strictChecks: false }, { structure: true });
  assert.equal(res.rejected, true);
  assert.equal(res.display, null);
  assert.equal(renders, 2, 'at most two renders');
  assert.equal(editChecks, 2, 'and two checks');
});

test('FINAL_STRUCTURE_CHECK=1 wires the check into the four designs', async () => {
  fake.set({ lettering: false, structure: false, checkDown: false });
  process.env.FINAL_STRUCTURE_CHECK = '1';
  try {
    const before_ = fake.stats.gemini.editCheck;
    assert.equal((await j('PATCH', `/sessions/${sid}/brief`, brief(3, { start_finals: true }), tok)).status, 200);
    await until(async () => {
      const finals = (await rt.store.getSession(sid)).finals || {};
      return ['modern', 'contemporary', 'minimalist', 'premium'].every((v) => (finals[v] || {}).status === 'ready');
    }, 180000);
    assert.ok(fake.stats.gemini.editCheck - before_ >= 4, 'each design was checked');
  } finally { delete process.env.FINAL_STRUCTURE_CHECK; }
});

// ---- reel ideas (REEL_CHECK)

/** A new visitor whose photo is uploaded: the four ideas are planned and drawn at once. Returns its session id. */
async function uploader() {
  const made = await (await j('POST', '/sessions', { door: 'D2' })).json();
  await j('PATCH', `/sessions/${made.session_id}/brief`, { schema: 'brief.v1', client_rev: 1, door: 'D2', purpose: PURPOSE, budget: BUDGET }, made.token);
  const form = new FormData();
  form.append('file', new Blob([photo], { type: 'image/jpeg' }), 'p.jpg');
  const up = await fetch(`${base}/sessions/${made.session_id}/photo`, { method: 'POST', headers: { authorization: 'Bearer ' + made.token }, body: form });
  assert.equal(up.status, 202);
  return made.session_id;
}
const reelOf = async (s) => { const r = (await rt.store.getSession(s)).reel || {}; return (r.order || []).map((rid) => ({ rid, ...r.items[rid] })); };
const eventsOf = async (s, name) => (await rt.store.eventsAfter(s, 0, 500)).filter((e) => e.name === name);
async function ideasSettled(s) {
  await until(async () => { const items = await reelOf(s); return items.length >= 4 && items.every((i) => ['ready', 'failed'].includes(i.status)); });
  await until(async () => ((await rt.store.getSession(s)).photo || {}).status === 'ready');
  await sleep(500);
  await rt.renders.onIdle();
  return reelOf(s);
}
const counters = () => ({ edit: fake.stats.gemini.editCheck, bfl: fake.stats.bfl.accepted, gemini: fake.stats.gemini.image });
const since = (c) => { const n = counters(); return { checks: n.edit - c.edit, renders: n.bfl - c.bfl, geminiImages: n.gemini - c.gemini }; };

test('REEL_CHECK: a hit on one idea is drawn once more with the stricter prompt, and all four ideas arrive', async () => {
  fake.set({ lettering: false, structure: 1, checkDown: false });
  process.env.REEL_CHECK = '1';
  try {
    const c = counters();
    const s = await uploader();
    const items = await ideasSettled(s);
    assert.deepEqual(items.map((i) => i.status), ['ready', 'ready', 'ready', 'ready']);
    assert.deepEqual(since(c), { checks: 5, renders: 5, geminiImages: 0 });
    assert.equal((await eventsOf(s, 'reel_failed')).length, 0);
    const recs = (await rt.store.listGenerations({ limit: 1000 })).filter((g) => g.sid === s && g.kind === 'reel');
    const retried = recs.filter((g) => g.calls.length === 2);
    assert.equal(retried.length, 1);
    assert.deepEqual(retried[0].calls.map((x) => x.outcome), ['structure_added', 'ok']);
    assert.ok(retried[0].calls[0].check.added_floors_or_balconies);
  } finally { delete process.env.REEL_CHECK; }
});

test('REEL_CHECK: turned down twice, an idea fails: no other model, no redraw after the photo read, no draft', async () => {
  fake.set({ lettering: false, structure: true, checkDown: false });
  process.env.REEL_CHECK = '1';
  try {
    const c = counters();
    const s = await uploader();
    const items = await ideasSettled(s);
    assert.deepEqual(items.map((i) => i.status), ['failed', 'failed', 'failed', 'failed']);
    assert.deepEqual(since(c), { checks: 8, renders: 8, geminiImages: 0 }, 'two tries each, nothing else, even after the read finished');
    assert.equal((await eventsOf(s, 'reel_failed')).length, 4);
    assert.equal((await eventsOf(s, 'reel_ready')).length, 0, 'nothing with added structure is ever shown');
    const recs = (await rt.store.listGenerations({ limit: 1000 })).filter((g) => g.sid === s && g.kind === 'reel');
    assert.ok(recs.every((g) => g.status === 'failed' && /added structure or text/.test(g.note)), JSON.stringify(recs.map((g) => [g.status, g.note])));

    // The compositor path (an idea redrawn after the read) rejects the same way.
    const sess = await rt.store.getSession(s);
    const rid = sess.reel.order[0];
    const { reelJob } = await import('../src/pipeline/reel.js');
    await rt.store.set(s, { [`reel.items.${rid}.status`]: 'queued' });
    const d = counters();
    await reelJob.run(rt, s, rid, true, sess.photo.photo_id, false);
    assert.equal((await reelOf(s))[0].status, 'failed');
    assert.deepEqual(since(d), { checks: 2, renders: 2, geminiImages: 0 });

    // ... and a clean one is shown.
    fake.set({ structure: false });
    await rt.store.set(s, { [`reel.items.${rid}.status`]: 'queued' });
    await reelJob.run(rt, s, rid, true, sess.photo.photo_id, false);
    assert.equal((await reelOf(s))[0].status, 'ready');
  } finally { delete process.env.REEL_CHECK; }
});

test('REEL_CHECK: when the check cannot answer, ideas are shown and marked unchecked', async () => {
  fake.set({ lettering: false, structure: true, checkDown: true });
  process.env.REEL_CHECK = '1';
  try {
    const s = await uploader();
    const items = await ideasSettled(s);
    assert.deepEqual(items.map((i) => i.status), ['ready', 'ready', 'ready', 'ready']);
    const recs = (await rt.store.listGenerations({ limit: 1000 })).filter((g) => g.sid === s && g.kind === 'reel');
    assert.ok(recs.every((g) => g.unchecked === true), JSON.stringify(recs.map((g) => g.unchecked)));
  } finally { delete process.env.REEL_CHECK; fake.set({ checkDown: false }); }
});

test('REEL_CHECK off: ideas are not checked', async () => {
  fake.set({ lettering: false, structure: true, checkDown: false });
  const c = counters();
  const items = await ideasSettled(await uploader());
  assert.ok(items.every((i) => i.status === 'ready'));
  assert.equal(since(c).checks, 0);
});

test('every check logs how long it took; one given up on also logs how its call ended, and a late failure is handled', async () => {
  const stub = (ms, answer) => ({
    gemini: { enabled: true, checkEdit: () => new Promise((ok, fail) => setTimeout(() => (answer instanceof Error ? fail(answer) : ok(answer)), ms)) },
    viaBroker: (opts, fn) => fn(undefined),
  });
  const ask = (rtStub, item, limitS) => runCheck(rtStub, { sid: 's', item, priority: 1, limitS, photo: null, edited: null, allowed: '' });
  const lines = [];
  setLogSink((line) => lines.push(line));
  try {
    assert.deepEqual(await ask(stub(5, { new_text: false }), 'quick', 5), { new_text: false });
    assert.equal(await ask(stub(60, new Error('late boom')), 'fails', 0.02), null);
    assert.equal(await ask(stub(60, { new_text: false }), 'slow', 0.02), null);
    await sleep(150);
  } finally { setLogSink((line) => process.stderr.write(line + '\n')); }
  const text = lines.join('\n');
  assert.match(text, /structure check quick: answered after \d+\.\ds \(limit 5 s\)/);
  assert.match(text, /structure check fails: no answer within 0\.02 s/);
  assert.match(text, /structure check fails: the call given up on ended after \d+\.\ds: late boom/);
  assert.match(text, /structure check slow: the call given up on ended after \d+\.\ds: an answer/);
});

// Last on purpose: the call that was given up on keeps retrying inside the Gemini client for a few seconds, and the fake would
// count those retries against a following test.
test('a check slower than its limit does not hold the image back', async () => {
  const t = Date.now();
  const { res } = await render({ edit: { limitS: 0.01, priority: 1 } }, { structure: true });
  assert.equal(res.preview, false);
  assert.equal(res.unchecked, true);
  assert.ok(Date.now() - t < 60000);
});
