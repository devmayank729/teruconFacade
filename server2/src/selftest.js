// `selftest`: an offline check of the whole pipeline on a synthetic facade (no GPU, keys, database or network), and
// `apitest`: start the server and walk the API contract. Ports of the Python commands of the same names.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { catalogueProducts, defaultCatalogue } from './catalogue.js';
import { VARIANTS } from './config.js';
import {
  DESIGN_MOVES, chooseMoves, designContext, moveText, planFinals, planReel, visualFamily,
} from './design.js';
import { combineEstimate, variantCost } from './estimate.js';
import { Media } from './media.js';
import { planHashFor } from './pipeline/finals.js';
import { renderOnPhoto, isHardReason } from './pipeline/render.js';
import { compileFinalPrompt, compileReelPhotoPrompt, floorPhrase } from './prompts.js';
import { Runtime } from './runtime.js';
import { MemoryStore } from './store/memory.js';
import { now } from './util.js';
import * as cv from './vision/cv.js';
import { loadRgb, toJpeg } from './vision/image.js';
import * as np from './vision/np.js';
import { VisionPool } from './vision/pool.js';
import { WALL, WINDOW, buildZones, levelHeights, readPhoto } from './vision/perception.js';
import { compose, editRegion } from './vision/compose.js';
import { tasks } from './vision/tasks.js';
import { blend, buildCtx, canvasSize, eccAlign, fixBuildingGeometry, regionFor, renderZone, softAlpha } from './vision/render.js';
import { syntheticFacade } from './vision/synthetic.js';

const say = (...a) => console.log(...a);

/** Raw arrays as the photo read returns them, at work size, with the building narrowed to the main one. */
async function readAndFix(img, facts) {
  const { arrays, summary } = readPhoto(img, facts);
  const A = { ...arrays, building: Uint8Array.from(arrays.building) };
  const full = A.building.slice();
  fixBuildingGeometry(A, summary, img.h, img.w);
  return { A, summary, full };
}

export async function selftest({ outDir = process.env.SELFTEST_OUT || '' } = {}) {
  const t0 = now();
  await cv.initCv();
  const img = syntheticFacade(4, 14.0);
  const { w, h } = img;
  const { arrays, summary } = readPhoto(img, null);
  say(`read_photo: floors=${summary.floors} width=${summary.width_m}m height=${summary.height_m}m windows=${summary.windows} doors=${summary.doors} used=${JSON.stringify(summary.used)}`);
  assert.ok(summary.windows >= 6, 'window detection failed');
  const cat = defaultCatalogue();
  const brief = {
    purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1 },
    systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }],
    glass: { share: 'balanced', appearance: 'tinted', tint: 'grey' }, existing_windows: 'keep',
    specs: { acp: { finish: 'solid', groove: '10' } }, swatches: { acp: 'TIPL-SB826' },
    colours: { primary: { hex: '#D7D1C7', code: 'TIPL-SB826' }, secondary: { hex: '#3E3C3D', code: 'TIPL-SB2006' } },
    pattern: 'vertical', highlight: { entrance: true }, avoid: ['mirror', 'busy'], scope: { mode: 'all' },
    remove: ['vehicles'], looks: ['panels', 'glass'],
  };
  const ctx = designContext(brief, cat, {});
  const specs = planFinals(brief, cat, ctx);
  for (const [v, s] of Object.entries(specs)) {
    say(`  ${v.padEnd(13)} ${s.summary}`);
    assert.ok(s.slots.base === 'TIPL-SB826' || s.base_system !== 'acp');
  }
  const fmoves = Object.values(specs).map((s) => s.move);
  assert.ok(fmoves.every(Boolean) && new Set(fmoves).size === 4, `finals must use four different design moves: ${fmoves}`);
  assert.ok(fmoves.every((m) => !DESIGN_MOVES[m].needs || DESIGN_MOVES[m].needs.includes('acp')), `a final uses a move the chosen systems cannot build: ${fmoves}`);
  const reel = planReel(brief, cat, ctx, Object.values(specs), fmoves, 'selftest:1');
  say('reel:', reel.map((i) => i.label));
  const rmoves = reel.map((i) => i.move);
  assert.equal(new Set(rmoves).size, 4, `reel ideas must use four different design moves: ${rmoves}`);
  const more = planReel(brief, cat, ctx, [...reel.map((i) => i.spec), ...Object.values(specs)], [...rmoves, ...fmoves], 'selftest:2');
  say('more ideas:', more.map((i) => i.label));
  assert.ok(more.filter((i) => rmoves.includes(i.move)).length <= 1, "a 'more ideas' round repeats the moves just shown");
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  assert.ok(reel.length === 4 && reel.map((i) => i.style).join() === VARIANTS.join(), 'reel must hold one idea per style');
  assert.ok(new Set(reel.map((i) => i.spec.slots.base)).size >= 3, 'reel not diverse');
  assert.ok(new Set(reel.map((i) => visualFamily(byid.get(i.spec.slots.base)))).size >= 3, 'reel ideas look alike');
  for (const i of reel) {
    assert.notDeepEqual(i.spec.slots, specs[i.style].slots, `reel ${i.style} repeats its final design`);
    assert.ok(i.swatches.length && i.swatches.every((s) => /^#[0-9A-Fa-f]{6}$/.test(s.hex)));
  }
  const wish = { ...brief, notes: 'Make the entrance "grand"\nwith warm lights' };
  const rp = compileReelPhotoPrompt(reel[0].spec, cat, wish);
  assert.ok(rp.includes('scaffolding') && rp.includes('Keep from image 1'));
  assert.ok(rp.includes('Design idea, ') && rp.includes("Make the entrance 'grand' with warm lights") && rp.includes('too much mirror glass'));
  const fp = compileFinalPrompt(specs.modern, cat, { mode: 'all' }, 0, null, null, wish);
  assert.ok(fp.includes(moveText(specs.modern, cat)) && fp.includes("Make the entrance 'grand'"));
  assert.notEqual(planHashFor(specs.modern, wish, {}), planHashFor(specs.modern, brief, {}), 'notes must re-render');
  const lines = reel.map((i) => compileReelPhotoPrompt(i.spec, cat));
  assert.equal(new Set(lines.map((l) => l.split('Design idea, ')[1].split(':')[0])).size, 4, 'reel prompts share a design idea');
  assert.ok(visualFamily(byid.get('TIPL-SB912')) === 'wood' && visualFamily(byid.get('WD-WALNUT')) === 'wood');
  assert.ok(isHardReason('lettering') && isHardReason('geometry_drift') && !isHardReason('colour_base_cladding'));

  const { A, summary: sm } = await readAndFix(img, null);
  const zones = buildZones(A.labels, A.building, A.u, A.v, sm.bands, h, w);
  const region = editRegion(brief, A.labels, A.building, zones, A.v, sm.bands, null, 0.01, h, w);
  const per = {};
  for (const [v, s] of Object.entries(specs)) {
    const comp = compose(img, A, zones, region, s, cat, sm);
    for (let i = 0; i < w * h; i++) {
      if (A.labels[i] === WINDOW && !comp.alpha[i]) assert.ok(comp.draft[3 * i] === img.data[3 * i] && comp.draft[3 * i + 1] === img.data[3 * i + 1], 'windows changed');
    }
    const noisy = new Uint8Array(img.data.length);
    let seed = 7;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < noisy.length; i++) noisy[i] = Math.min(255, Math.max(0, comp.draft[i] + Math.floor(rnd() * 13) - 6));
    const keep = comp.alpha.map((a) => (a ? 0 : 1));
    const { ncc } = eccAlign(noisy, img.data, keep, w, h);
    say(`  ${v.padEnd(13)} elements=${JSON.stringify(comp.elements.map((e) => e.id))} ncc=${ncc.toFixed(2)}`);
    assert.ok(ncc >= 0.35, `alignment check failed for ${v}: ${ncc}`);
    const els = comp.elements.map((e) => ({ kind: e.kind, system: e.system, area_m2: e.area_m2, productName: e.product ? e.product.name : null }));
    per[v] = variantCost(s, els, cat, sm.height_m);
    if (v === 'modern' && outDir) fs.writeFileSync(path.join(outDir, 'selftest_modern_draft.jpg'), await toJpeg(comp.draft, w, h, 85));
  }
  const acc = editRegion({ ...brief, makeover: 'accent' }, A.labels, A.building, zones, A.v, sm.bands, null, 0.01, h, w);
  let wall = 0, accWall = 0;
  for (let i = 0; i < w * h; i++) if (A.labels[i] === WALL && A.building[i]) { wall++; if (acc.edit[i]) accWall++; }
  assert.ok(accWall >= 0.15 * wall, 'an accent upgrade must cover a visible share of the facade');
  const est = combineEstimate(per, np.sum(A.area, region.edit), sm);
  say(`estimate: Rs ${est.low_inr.toLocaleString('en-IN')} - ${est.high_inr.toLocaleString('en-IN')} for ${est.area_m2} m2 (${est.confidence})`);
  assert.ok(est.low_inr > 0 && est.low_inr < est.high_inr);
  await selftestRender(cat, specs, outDir);
  say(`selftest passed in ${(now() - t0).toFixed(1)}s`);
  return 0;
}

/** A FLUX stand-in: returns the reference it was given, recoloured inside a box, at the size it was sent. */
class FakeBFL {
  constructor() { this.enabled = true; this.calls = []; }
  async generate(path_, prompt, refs, resolution) {
    this.calls.push({ path: path_, prompt, n_refs: refs.length, resolution });
    const im = await loadRgb(refs[0], 8192);
    const out = new Uint8Array(im.data);
    for (let i = 0; i < out.length; i += 3) { out[i] = out[i] / 2 + 110; out[i + 1] = out[i + 1] / 2 + 40; out[i + 2] = out[i + 2] / 2 + 20; }
    return toJpeg(out, im.w, im.h, 95);
  }
}

/** The final-render contract, offline: full-resolution canvas from the original upload, prompt without a layout draft,
 *  the neighbour and the unchosen floors keep the photo's own pixels, the chosen floors are re-rendered. */
export async function selftestRender(cat, specs, outDir = '') {
  let [W, H] = canvasSize(495, 619, '2k');
  assert.ok(W * H >= 3_600_000 && W * H <= 4_194_304 && W % 16 === 0 && H % 16 === 0, `${W}x${H}`);
  assert.ok(Math.abs(W / H - 495 / 619) < 0.01, 'the canvas must keep the photo aspect for the before/after slider');
  assert.equal(floorPhrase([1, 2, 3, 4]), 'the 1st to 4th floors');
  assert.equal(floorPhrase([0]), 'the ground floor');
  assert.equal(floorPhrase([0, 2, 3]), 'the ground floor and the 2nd to 3rd floors');
  // Height field re-joined across two wall planes: a 2 m step at a corner disappears.
  const V = new Float32Array(200 * 200);
  for (let y = 0; y < 200; y++) for (let x = 0; x < 200; x++) V[y * 200 + x] = 20 - (20 * y) / 199 - (x >= 120 ? 2 : 0);
  const main0 = new Uint8Array(200 * 200);
  for (let y = 20; y < 190; y++) for (let x = 10; x < 190; x++) main0[y * 200 + x] = 1;
  const Vl = levelHeights(V, main0, 200, 200);
  const step = np.median(Float64Array.from({ length: 100 }, (_, i) => Vl[(50 + i) * 200 + 125] - Vl[(50 + i) * 200 + 115]));
  assert.ok(Math.abs(step) < 0.3, `plane step kept: ${step}`);

  // A photo with a neighbour joined to the main building by a boundary wall.
  const floors = 4;
  const img = syntheticFacade(floors, 14.0, 1200, 900, 0, true);
  const { arrays, summary: s0 } = readPhoto(img, { floors });
  const workJpeg = await toJpeg(img.data, img.w, img.h, 95);
  const npzTask = await tasks.readPhoto({ workJpeg, facts: { floors } });
  assert.ok(npzTask.summary.floors === floors);
  const origJpeg = workJpeg;
  const base = { workJpeg, npz: Buffer.from(npzTask.npz), summary: npzTask.summary, brief: { scope: { mode: 'floors', floors: [1, 2, 3] }, remove: ['vehicles'] }, maskPng: null };
  const ctx = await buildCtx(base);
  const left = new Uint8Array(ctx.h * ctx.w);
  for (let y = 0; y < ctx.h; y++) for (let x = 0; x < Math.trunc(0.12 * ctx.w); x++) left[y * ctx.w + x] = 1;
  let nbRaw = 0, nbMain = 0;
  for (let i = 0; i < left.length; i++) if (left[i]) { if (ctx.A.building_all[i]) nbRaw++; if (ctx.A.building[i]) nbMain++; }
  assert.ok(nbRaw > 1000, 'the synthetic neighbour should be part of the raw building mask');
  assert.equal(nbMain, 0, 'the neighbour must not be part of the main building');
  assert.ok(ctx.summary.floors === floors && ctx.summary.bands.length === floors);
  void arrays; void s0;

  // render zone, alignment and blend, on raw arrays: pixels outside the scope are the photo's own, the chosen floors change
  const brief = base.brief;
  const rz = renderZone(ctx, brief);
  const [Wc, Hc] = canvasSize(ctx.w, ctx.h, '1.5k');
  const photoC = (await tasks.prepareRender({ ...base, cacheKey: 'st', origJpeg, resolution: '1.5k', zoneBrief: brief }));
  assert.equal(photoC.W, Wc); assert.equal(photoC.H, Hc);
  const photo = await loadRgb(Buffer.from(photoC.canvasJpeg), 8192);
  const alpha = softAlpha(rz.zone, ctx.h, ctx.w, Wc, Hc, Math.max(1.5, 0.0012 * Math.hypot(Wc, Hc)));
  const gen = await new FakeBFL().generate('', '', [Buffer.from(photoC.canvasJpeg)]);
  const genImg = await loadRgb(gen, 8192);
  const out = blend(genImg.data, photo.data, alpha);
  let outsideMax = 0, outsideN = 0, insideSum = 0, insideN = 0;
  for (let i = 0; i < alpha.length; i++) {
    const d = Math.max(Math.abs(out[3 * i] - photo.data[3 * i]), Math.abs(out[3 * i + 1] - photo.data[3 * i + 1]), Math.abs(out[3 * i + 2] - photo.data[3 * i + 2]));
    if (alpha[i] < 0.002) { outsideMax = Math.max(outsideMax, d); outsideN++; }
    else if (alpha[i] > 0.99) { insideSum += d; insideN++; }
  }
  assert.ok(outsideN > 1000 && outsideMax <= 1, `pixels outside the scope must be the photo's (max diff ${outsideMax})`);
  assert.ok(insideN > 1000 && insideSum / insideN > 20, 'the chosen floors must be re-rendered');

  // the full job path with the stand-in provider
  const media = new Media(fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-selftest-')));
  const store = new MemoryStore();
  const { _id: sid } = await store.createSession('D2');
  const pid = 'ph_selftest';
  await media.put(`s/${sid}/photo/${pid}/orig.jpg`, origJpeg);
  const bfl = new FakeBFL();
  const vision = new VisionPool(0);
  const rt = new Runtime({ store, media, bfl, vision, gemini: { enabled: false, mode: false }, wavespeed: { enabled: false } }); // offline whatever the shell exports
  rt.catalogue = async () => cat;
  const sess = { _id: sid, photo: { photo_id: pid } };
  const inputs = { ...base, cacheKey: 'st2' };
  const res = await renderOnPhoto(rt, { sess, inputs, brief, spec: specs.modern, path: '/v1/flux-3-image', resolution: '1.5k', maxAttempts: 1, tag: 'selftest' });
  assert.ok(!res.preview, 'the render should not be a preview');
  const disp = await loadRgb(res.display, 4096);
  assert.ok(Math.max(disp.w, disp.h) <= 1600 && Math.abs(disp.w / disp.h - Wc / Hc) < 0.01);
  assert.equal(res.W, Wc); assert.equal(res.H, Hc);
  const call = bfl.calls[0];
  assert.ok(call.resolution === 'match_input' && call.n_refs === 1, JSON.stringify(call));
  const p = call.prompt;
  assert.ok(!p.toLowerCase().includes('draft') && !p.toLowerCase().includes('image 2') && p.includes('ref_image_0') && p.includes('src_bbox'));
  assert.ok(p.includes('the 1st to 3rd floors') && p.includes('Leave the ground floor exactly as') && p.includes('parked vehicles'), p);
  // whole front: everything but the neighbour comes from the render
  bfl.calls.length = 0;
  const brief2 = { scope: { mode: 'all' } };
  await renderOnPhoto(rt, { sess, inputs: { ...base, cacheKey: 'st3', brief: brief2 }, brief: brief2, spec: specs.modern, path: '/v1/flux-3-image', resolution: '1k', maxAttempts: 1, tag: 'selftest' });
  assert.ok(bfl.calls[0].prompt.includes('whole visible facade'));
  const ctx2 = await buildCtx({ ...base, brief: brief2 });
  const rz2 = renderZone(ctx2, brief2);
  let mainIn = 0, mainAll = 0, nbIn = 0, nbAll = 0;
  for (let i = 0; i < rz2.zone.length; i++) {
    if (ctx2.A.building[i]) { mainAll++; if (rz2.zone[i]) mainIn++; }
    if (left[i] && ctx2.A.building_all[i]) { nbAll++; if (rz2.zone[i]) nbIn++; } // the neighbour: its building pixels only
  }
  assert.ok(mainIn / mainAll > 0.97 && nbAll > 1000 && nbIn / nbAll < 0.1, `whole front: main ${mainIn / mainAll}, neighbour ${nbIn / nbAll}`);
  if (outDir) fs.writeFileSync(path.join(outDir, 'selftest_render.jpg'), res.display);
  say(`render contract: ${Wc}x${Hc} canvas, floors 1-3 only, neighbour and ground floor kept`);
  void regionFor;
  await vision.close();
}

/** Start the server in this process (no provider keys, in-memory store) and walk the whole API contract. */
export async function apitest(port = 8765) {
  const { start } = await import('./server.js');
  const { runContract } = await import('../test/contract/run.mjs');
  const keep = { ...process.env };
  for (const k of ['BFL_API_KEY', 'WAVESPEED_API_KEY', 'GEMINI_API_KEY', 'MONGO_URI', 'PERCEPTION_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON']) delete process.env[k];
  process.env.SIGNING_KEY ||= 'apitest-key-0123456789abcdef';
  process.env.ADMIN_TOKEN ||= 'admin-test-token-0123456789';
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-apitest-'));
  const handle = await start({ host: '127.0.0.1', port, settings: false, background: false });
  try {
    await runContract(`http://127.0.0.1:${handle.port}`, { hardening: true, admin: process.env.ADMIN_TOKEN });
    return 0;
  } catch (e) {
    console.error('apitest failed:', e && e.stack ? e.stack : e);
    return 1;
  } finally {
    await handle.close();
    Object.assign(process.env, keep);
  }
}
