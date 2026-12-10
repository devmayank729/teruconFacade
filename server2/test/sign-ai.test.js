// The building-name sign drawn by the image model (SIGN_MODE=ai; pipeline/signai.js, vision/signblend.js). The model is a fake
// here: it hands back the design with a dark "sign" painted on, a little shifted and with its colours a little off, as the real
// one does. What is checked: only the sign's region is taken (the rest stays byte for byte), the letters must read back exactly,
// a turned-down attempt is retried with the reason, the session allowance holds, the design is shown first and the sign follows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { blendSign, boxFrom1000, quadFrom1000, sameFrame } from '../src/vision/signblend.js';
import { autoPlace, judgeSign, resolveSign, signPrompt } from '../src/pipeline/signai.js';
import { tasks } from '../src/vision/tasks.js';
import { MemoryStore } from '../src/store/memory.js';
import { Media } from '../src/media.js';

const W = 320, H = 240;
/** A textured "design": gradients, a grid of windows, so alignment has something to lock onto. */
function design() {
  const d = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const k = (y * W + x) * 3, win = (x % 40 > 26 && y % 36 > 20) ? 1 : 0;
    d[k] = win ? 40 : 150 + ((x * 7 + y * 3) % 50); d[k + 1] = win ? 55 : 120 + ((x * 3 + y * 11) % 40); d[k + 2] = win ? 70 : 90 + ((x * 5 + y) % 30);
  }
  return d;
}
const SIGN = [100, 60, 220, 84]; // x0, y0, x1, y1 of the painted letters
/** The model's picture: the design shifted by (sx, sy), colours scaled, with the sign painted in. */
function modelPicture(plate, { sx = 2, sy = 1, gain = 1.06, sign = true } = {}) {
  const e = new Uint8Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const X = Math.min(W - 1, Math.max(0, x - sx)), Y = Math.min(H - 1, Math.max(0, y - sy)), k = (y * W + x) * 3, s = (Y * W + X) * 3;
    for (let c = 0; c < 3; c++) e[k + c] = Math.min(255, Math.round(plate[s + c] * gain));
    const inSign = sign && X >= SIGN[0] && X < SIGN[2] && Y >= SIGN[1] && Y < SIGN[3] && (X % 12 < 8);
    if (inSign) { e[k] = 230; e[k + 1] = 190; e[k + 2] = 60; }
  }
  return e;
}
const box1000 = [SIGN[1] / H * 1000, SIGN[0] / W * 1000, SIGN[3] / H * 1000, SIGN[2] / W * 1000].map(Math.round);

test('only the sign region is taken from the model; the rest of the design is unchanged byte for byte', () => {
  const plate = design(), edit = modelPicture(plate);
  const out = blendSign(plate, edit, W, H, boxFrom1000(box1000, W, H));
  assert.ok(!out.reject, JSON.stringify(out));
  assert.deepEqual(out.shift, [2, 1], 'the model\'s 2 px / 1 px shift is found');
  assert.ok(out.ncc > 0.9);
  const [x0, y0, x1, y1] = out.region;
  let outside = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
    const k = (y * W + x) * 3;
    if (out.data[k] !== plate[k] || out.data[k + 1] !== plate[k + 1] || out.data[k + 2] !== plate[k + 2]) outside++;
  }
  assert.equal(outside, 0);
  // a letter pixel in the middle of the sign is the sign's colour (colour-matched back to the design's exposure)
  const k = (72 * W + 160) * 3;
  assert.ok(out.data[k] > 190 && out.data[k + 2] < 90, `sign pixel ${out.data.slice(k, k + 3)}`);
  // a wall pixel inside the region but between letters keeps the design's own value (within a little blur)
  const j = (72 * W + 165) * 3;
  assert.ok(Math.abs(out.data[j] - plate[j]) < 40);
});

test('the slanted outline limits what is taken: a change inside the box but away from the letters is not copied', () => {
  const plate = design(), edit = modelPicture(plate);
  // the model also "redrew" a patch inside the box, far from the letters (the crane rods in the sky on a real design)
  for (let y = 40; y < 50; y++) for (let x = 205; x < 215; x++) { const k = (y * W + x) * 3; edit[k] = 255; edit[k + 1] = 255; edit[k + 2] = 255; }
  const box = boxFrom1000([Math.round(36 / H * 1000), box1000[1], box1000[2], box1000[3]], W, H);
  const corners = [SIGN[0], SIGN[1], SIGN[2], SIGN[1], SIGN[2], SIGN[3], SIGN[0], SIGN[3]].map((v, i) => Math.round(v / (i % 2 ? H : W) * 1000));
  const quad = quadFrom1000(corners, W, H, box);
  assert.ok(quad);
  const withQuad = blendSign(plate, edit, W, H, box, quad), boxOnly = blendSign(plate, edit, W, H, box);
  const k = (44 * W + 210) * 3;
  assert.equal(withQuad.data[k], plate[k], 'outside the outline band: the design');
  assert.ok(boxOnly.data[k] > plate[k] + 40, 'with the box alone the patch would have been copied');
});

test('a picture that is reframed, unrelated or has no sign is refused', () => {
  const plate = design();
  assert.equal(sameFrame(1024, 1024, 1600, 1067), false);
  assert.equal(sameFrame(1264, 843, 1600, 1067), true);
  const noise = new Uint8Array(W * H * 3).map((_, i) => (i * 2654435761) >>> 24);
  assert.equal(blendSign(plate, noise, W, H, boxFrom1000(box1000, W, H)).reject, 'ai_misaligned');
  assert.equal(blendSign(plate, modelPicture(plate, { sign: false }), W, H, boxFrom1000(box1000, W, H)).reject, 'ai_no_sign');
  assert.equal(boxFrom1000([0, 0, 1000, 1000], W, H), null, 'a box over the whole picture is not a sign');
  assert.equal(quadFrom1000([0, 0, 1000, 0, 0, 1000, 1000, 1000], W, H, [0, 0, W, H]), null, 'a crossed outline is not used');
});

const sign = { on: true, text: 'Arvin Residency', line2: '', type: 'auto', place: 'auto', finish: 'auto', size: 'auto', lettering: 'auto', brand_hex: null };
const good = { sign_text: 'ARVIN RESIDENCY', box_2d: box1000, corners: null, on_building: true, follows_wall_perspective: true, covers_openings: false, other_text: false };

test('the letters must read back exactly (case and spacing aside); a crooked sign or a lost window is turned down', () => {
  const r = resolveSign(sign, 'premium', { brief: { purpose: { type: 'retail' } }, photo: {} });
  assert.deepEqual(judgeSign(good, r), { ok: true });
  assert.deepEqual(judgeSign({ ...good, sign_text: 'arvin  residency.' }, r), { ok: true });
  assert.equal(judgeSign({ ...good, sign_text: 'ARVIN RESIDENCEY' }, r).code, 'ai_spelling');
  assert.equal(judgeSign({ ...good, sign_text: '' }, r).code, 'ai_no_sign');
  assert.equal(judgeSign({ ...good, follows_wall_perspective: false }, r).code, 'ai_angle');
  assert.equal(judgeSign({ ...good, covers_openings: true }, r).code, 'ai_openings');
  assert.equal(judgeSign({ ...good, other_text: true }, r).code, 'ai_other_text');
  assert.equal(judgeSign({ ...good, box_2d: [5, 5] }, r).code, 'ai_box');
  assert.equal(judgeSign(null, r).code, 'ai_check');
});

test('the prompt: the exact name, the place for the building type, the design style\'s finish and lettering, no lost windows', () => {
  assert.equal(autoPlace('retail', 2, false), 'front');
  assert.equal(autoPlace('residential', 5, false), 'top');
  assert.equal(autoPlace('residential', 2, false), 'entrance');
  assert.equal(autoPlace('office', 2, true), 'replace');
  const r = resolveSign(sign, 'premium', { brief: { purpose: { type: 'retail' } }, photo: {} });
  assert.equal(r.place, 'front');
  const p = signPrompt(r);
  assert.match(p, /reads exactly "Arvin Residency"/);
  assert.match(p, /fascia band directly above the ground-floor/);
  assert.match(p, /brushed gold metal or dark bronze metal or matte white/);
  assert.match(p, /classic serif/);
  assert.match(p, /follow its perspective exactly/);
  assert.match(p, /Do not cover, remove, move or resize any window/);
  assert.doesNotMatch(p, /turned down/);
  assert.match(signPrompt(r, 'the letters read "X"'), /A previous attempt was turned down because the letters read "X"/);
  const caps = resolveSign({ ...sign, lettering: 'light', place: 'top', finish: 'steel' }, 'modern', { brief: {}, photo: {} });
  assert.match(signPrompt(caps), /reads exactly "ARVIN RESIDENCY"/);
  assert.match(signPrompt(caps), /in brushed stainless steel/);
});

// ---------------------------------------------------------------- the sign job, end to end with a fake model
async function jpeg(raw) { return sharp(Buffer.from(raw), { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 95 }).toBuffer(); }

async function setup({ checks, env = {}, onEdit = null }) {
  const saved = {};
  for (const [k, v] of Object.entries({ SIGN_MODE: 'ai', SIGN_AI_TRIES: '2', SIGN_AI_MAX_PER_SESSION: '24', SIGN_AI_FALLBACK: 'none', ...env })) { saved[k] = process.env[k]; process.env[k] = v; }
  const store = new MemoryStore(), media = new Media(fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-signai-')));
  const s = await store.createSession('D2');
  const sid = s._id, plate = design(), plateJ = await jpeg(plate), editJ = await jpeg(modelPicture(plate));
  await media.put(`s/${sid}/final/modern-p1.jpg`, plateJ);
  await store.set(sid, {
    brief: { purpose: { type: 'retail' }, signage: { on: true, text: 'Arvin Residency' } }, photo: { photo_id: 'ph1', summary: { floors: 3 } },
    'finals.modern': { status: 'ready', plan_hash: 'p1', plate_key: `s/${sid}/final/modern-p1.jpg`, plate_full_key: '', url_mediakey: `s/${sid}/final/modern-p1.jpg`, sign: { hash: null, pending: true, applied: false, reason: null } },
  });
  const calls = { edit: [], check: 0 }, events = [];
  const rt = {
    store, media, gemini: {
      enabled: true,
      editImage: async (prompt) => { calls.edit.push(prompt); if (onEdit) await onEdit(calls.edit.length); return editJ; },
      signCheck: async () => (typeof checks === 'function' ? checks(calls.check++) : checks[Math.min(calls.check++, checks.length - 1)]),
    },
    viaBroker: async (opts, fn) => fn(undefined),
    vision: { run: async (name, p) => tasks[name](p) },
    lock: async (_sid, fn) => fn(),
    emit: async (_sid, name, data) => { events.push({ name, data }); },
    dispatch: () => {},
  };
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  return { rt, sid, store, media, calls, events, restore, plateJ };
}

test('sign job: a misspelt first attempt is retried with the reason; the second is blended in and the page is told', async () => {
  const { signJob } = await import('../src/pipeline/sign.js');
  const { rt, sid, store, media, calls, events, restore } = await setup({ checks: [{ ...good, sign_text: 'ARVIN RESIDENSY' }, good] });
  try {
    await signJob.run(rt, sid, 'modern');
    assert.equal(calls.edit.length, 2);
    assert.match(calls.edit[1], /turned down because the letters read "ARVIN RESIDENSY"/);
    const f = (await store.getSession(sid)).finals.modern;
    assert.equal(f.sign.applied, true, JSON.stringify(f.sign));
    assert.equal(f.sign.ai, true);
    assert.equal(f.sign.place, 'front');
    assert.ok(f.sign.hash);
    assert.notEqual(f.url_mediakey, f.plate_key, 'the page is shown the signed copy');
    assert.ok(await media.get(f.url_mediakey));
    assert.ok(f.sign_ai && await media.get(f.sign_ai.edit_key), 'the model\'s picture is kept for the HD download');
    const ready = events.filter((e) => e.name === 'final_ready');
    assert.equal(ready.at(-1).data.sign.applied, true);
    assert.equal((await store.getSession(sid)).sign_ai_calls, 2);
  } finally { restore(); }
});

test('sign job: every attempt turned down leaves the clean design and says why; the allowance stops further calls', async () => {
  const { signJob } = await import('../src/pipeline/sign.js');
  const bad = { ...good, follows_wall_perspective: false };
  let t = await setup({ checks: [bad, bad] });
  try {
    await signJob.run(t.rt, t.sid, 'modern');
    const f = (await t.store.getSession(t.sid)).finals.modern;
    assert.equal(t.calls.edit.length, 2);
    assert.deepEqual([f.sign.applied, f.sign.reason, f.sign.pending ?? false], [false, 'ai_check_failed', false]);
    assert.equal(f.url_mediakey, f.plate_key, 'no sign: the clean design');
  } finally { t.restore(); }

  t = await setup({ checks: [bad, good], env: { SIGN_AI_MAX_PER_SESSION: '1' } });
  try {
    await signJob.run(t.rt, t.sid, 'modern');
    assert.equal(t.calls.edit.length, 1, 'one image call allowed, so no second attempt');
    assert.equal((await t.store.getSession(t.sid)).finals.modern.sign.reason, 'sign_limit');
  } finally { t.restore(); }
});

test('SIGN_MODE=compose (or no Gemini) never asks the image model', async () => {
  const { signJob } = await import('../src/pipeline/sign.js');
  for (const env of [{ SIGN_MODE: 'compose' }, {}]) {
    const t = await setup({ checks: [good], env });
    if (!env.SIGN_MODE) t.rt.gemini.enabled = false;
    try {
      await signJob.run(t.rt, t.sid, 'modern');
      assert.equal(t.calls.edit.length, 0);
      // the compositor needs the stored photo read, which this test does not have: it says so
      assert.equal((await t.store.getSession(t.sid)).finals.modern.sign.reason, 'no_photo_read');
    } finally { t.restore(); }
  }
});

test('"Try the sign again": a failed sign gets one new attempt per tap, and never without one', async () => {
  const { signJob } = await import('../src/pipeline/sign.js');
  const bad = { ...good, sign_text: 'ARVIN RESIDENSY' };
  const t = await setup({ checks: (n) => (n < 2 ? bad : good) });
  try {
    await signJob.run(t.rt, t.sid, 'modern');
    assert.equal((await t.store.getSession(t.sid)).finals.modern.sign.reason, 'ai_check_failed');
    await signJob.run(t.rt, t.sid, 'modern'); // any other brief save queues the job again: nothing is redrawn
    assert.equal(t.calls.edit.length, 2);
    const brief = (await t.store.getSession(t.sid)).brief;
    await t.store.set(t.sid, { brief: { ...brief, signage: { ...brief.signage, retry: 1 } } }); // the tap
    await signJob.run(t.rt, t.sid, 'modern');
    assert.equal(t.calls.edit.length, 3);
    const f = (await t.store.getSession(t.sid)).finals.modern;
    assert.deepEqual([f.sign.applied, f.sign.retry], [true, 1]);
    await signJob.run(t.rt, t.sid, 'modern');
    assert.equal(t.calls.edit.length, 3, 'a sign that came out right is not redrawn for the same tap');
  } finally { t.restore(); }
});

test('a name changed while the model draws the old one: the old sign is dropped, the new one is shown', async () => {
  const { signJob } = await import('../src/pipeline/sign.js');
  let t;
  t = await setup({
    checks: (n) => (n === 0 ? good : { ...good, sign_text: 'NOVA TOWERS' }),
    onEdit: async (n) => {
      if (n !== 1) return;
      const brief = (await t.store.getSession(t.sid)).brief;
      await t.store.set(t.sid, { brief: { ...brief, signage: { ...brief.signage, text: 'Nova Towers' } } });
    },
  });
  try {
    await signJob.run(t.rt, t.sid, 'modern'); // drew "Arvin Residency", but the name is now "Nova Towers"
    let f = (await t.store.getSession(t.sid)).finals.modern;
    assert.equal(f.sign.pending, true, 'the old sign is not written');
    assert.equal(f.url_mediakey, f.plate_key);
    await signJob.run(t.rt, t.sid, 'modern'); // the job the name change queued
    f = (await t.store.getSession(t.sid)).finals.modern;
    assert.equal(f.sign.applied, true);
    assert.match(t.calls.edit[1], /reads exactly "Nova Towers"/);
  } finally { t.restore(); }
});

test('a sign job that fails outside the drawing never leaves "Adding your sign…" on the page', async () => {
  const { signJob } = await import('../src/pipeline/sign.js');
  const t = await setup({ checks: [good] });
  try {
    await signJob.fail(t.rt, new Error('disk'), t.sid, 'modern');
    const f = (await t.store.getSession(t.sid)).finals.modern;
    assert.deepEqual([f.sign.pending ?? false, f.sign.applied, f.sign.reason, f.url_mediakey], [false, false, 'error', f.plate_key]);
    assert.equal(t.events.at(-1).data.sign.reason, 'error');
  } finally { t.restore(); }
});
