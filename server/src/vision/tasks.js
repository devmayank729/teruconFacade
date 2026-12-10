// CPU-heavy tasks. Each takes plain data (bytes + JSON) and returns plain data, so they run unchanged in a worker thread
// (the normal case) or inline (tests). Nothing here talks to the network, the store or the file system.
import * as cv from './cv.js';
import * as np from './np.js';
import { decodeRaw, lanczosResize, loadRgb, toJpeg, toPng } from './image.js';
import {
  WORK_SIDE, buildZones, buildingWidth, levelHeights, mainBuildingMask, readPhoto as readPhotoHeuristic, outlineRgba,
} from './perception.js';
import { applyFloorRead, drawFloorLines, readFloors as readFloorsFromPhoto } from './floors.js';
import { compose, editRegion } from './compose.js';
import {
  buildCtx, canvasSize, compositeRender, eccAlign, fitCanvas, regionFor, renderZone, smallCopy,
} from './render.js';
import { cleanPoles, detectPoles } from './poles.js';
import { heuristicReference } from './reference.js';
import { defaultPlace, drawSignAuto, signSites } from './sign.js';
import { blendSign, boxFrom1000, quadFrom1000, sameFrame } from './signblend.js';
import { syntheticContext } from './synthetic.js';
import { combineEstimate, variantCost } from '../estimate.js';
import { dumpNpz, loadNpz } from '../npz.js';
import { VARIANTS } from '../config.js';
import { clamp, pyRound } from '../util.js';

export const DISPLAY_SIDE = 1600;
const buf = (u8) => (Buffer.isBuffer(u8) ? u8 : Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength));

// A render needs the same photo context for its prepare and finish steps, and a session renders four designs at once:
// keep the last few (keyed by the caller) so they are built once per worker, not once per step.
const ctxCache = new Map();
const CTX_KEEP = 2; // each context is tens of MB of pixel layers; the four designs of one session share one
function getCtx(p) {
  const key = p.cacheKey;
  if (key && ctxCache.has(key)) { const v = ctxCache.get(key); ctxCache.delete(key); ctxCache.set(key, v); return v; }
  const promise = buildCtx({ workJpeg: buf(p.workJpeg), npz: buf(p.npz), summary: p.summary, brief: p.brief, maskPng: p.maskPng ? buf(p.maskPng) : null });
  if (key) {
    ctxCache.set(key, promise);
    promise.catch(() => ctxCache.delete(key));
    while (ctxCache.size > CTX_KEEP) ctxCache.delete(ctxCache.keys().next().value);
  }
  return promise;
}

// The scaffold poles of a photo, found once per photo context (the four designs of a session share it).
const polesOf = (ctx) => (ctx.poles ??= detectPoles(ctx));

/** The photo the render is drawn on and composited with: the upload at canvas size. When only part of the building is edited
 *  (floors, zones, a painted area) the poles in front of the rest are taken out of it with the photo's own pixels (poles.js), so the
 *  floors that stay are unchanged but clean, and the model is shown the same clean picture it must match. The model input and
 *  the pixels kept outside the zone both come from here, so they agree. `rz` is the render zone; with the whole building in
 *  scope the photo is left exactly as it was. */
async function canvasPhoto(p, ctx, rz = null) {
  let src = null;
  if (p.origJpeg) { try { src = await loadRgb(buf(p.origJpeg), 4096); } catch { src = null; } }
  if (!src) src = ctx.img;
  const [W, H] = canvasSize(ctx.w, ctx.h, p.resolution);
  const photo = await fitCanvas(src, W, H);
  if (!rz || !rz.scope || rz.scope.mode === 'all') return photo;
  const det = polesOf(ctx);
  if (det.skipped) return photo;
  const { data, stats } = cleanPoles(photo.data, H, W, det.mask, ctx.h, ctx.w);
  return Object.assign({}, photo, { data, poles: { ...det.stats, ...stats } });
}

const alphaPngFrom = async (alphaF32, h, w) => {
  const s = DISPLAY_SIDE / Math.max(h, w);
  let a = alphaF32, hh = h, ww = w;
  if (s < 1) {
    ww = Math.max(1, pyRound(w * s)); hh = Math.max(1, pyRound(h * s));
    a = cv.resizeTo(alphaF32, h, w, 1, ww, hh, false, 'f32');
  }
  const u8 = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) u8[i] = Math.min(255, Math.max(0, Math.trunc(a[i] * 255 + 0.5)));
  return toPng(u8, ww, hh, 1);
};

export const tasks = {
  /** Stage 1 on this machine (heuristics): { workJpeg, facts } -> { npz, summary, outline }. */
  async readPhoto({ workJpeg, facts }) {
    const img = await loadRgb(buf(workJpeg), WORK_SIDE);
    const { arrays, summary, zones } = readPhotoHeuristic(img, facts || null);
    const shape = [img.h, img.w];
    const npz = dumpNpz({
      labels: { data: arrays.labels, shape }, building: { data: arrays.building, shape, isBool: true },
      u: { data: arrays.u, shape }, v: { data: arrays.v, shape }, area: { data: arrays.area, shape }, shading: { data: arrays.shading, shape },
    });
    const outline = await toPng(outlineRgba(zones, arrays.labels, img.h, img.w), img.w, img.h, 4);
    return { npz, summary, outline };
  },

  /** { image } -> the reference read without a language model. */
  async heuristicReference({ image }) {
    const img = await loadRgb(buf(image), 1024);
    return heuristicReference(img);
  },

  /** The render canvas for a design: { ...ctxInputs, origJpeg, resolution } -> { canvasJpeg, W, H, scope, share }. */
  async prepareRender(p) {
    const ctx = await getCtx(p);
    const rz = renderZone(ctx, p.zoneBrief || p.brief);
    const photo = await canvasPhoto(p, ctx, rz);
    const share = np.count(np.and(rz.zone, ctx.A.building)) / Math.max(1, np.count(ctx.A.building));
    return {
      canvasJpeg: await toJpeg(photo.data, photo.w, photo.h, 93), W: photo.w, H: photo.h, w: ctx.w, h: ctx.h,
      scope: rz.scope, share, floors: ctx.summary.floors, bands: (ctx.summary.bands || []).length,
      poles: photo.poles ? { cleaned: true, share: photo.poles.share, filled: photo.poles.filled }
        : { cleaned: false, skipped: rz.scope.mode === 'all' ? 'whole building in scope' : polesOf(ctx).skipped },
    };
  },

  /** Align a generated image to the canvas, keep the photo's own pixels outside the zone, and measure how well it fits:
   *  { ...ctxInputs, origJpeg, resolution, gen, wantSmall, alphaInward } -> { ncc, full, display, alphaPng, W, H, got, small }. */
  async finishRender(p) {
    const ctx = await getCtx(p);
    const rz = renderZone(ctx, p.zoneBrief || p.brief);
    const photo = await canvasPhoto(p, ctx, rz);
    const { w: W, h: H } = photo;
    let gen;
    try { gen = await loadRgb(buf(p.gen), 8192); } catch { return { badImage: true }; }
    const got = `${gen.w}x${gen.h}`;
    gen = await fitCanvas(gen, W, H);
    const { out, alpha, ncc } = compositeRender(ctx, rz, photo, gen.data, !!p.alphaInward);
    const disp = smallCopy({ data: out, w: W, h: H }, DISPLAY_SIDE);
    let small = null;
    if (p.wantSmall) {
      const a = smallCopy({ data: photo.data, w: W, h: H }, 1024), b = smallCopy({ data: out, w: W, h: H }, 1024);
      small = { photo: await toJpeg(a.data, a.w, a.h, 88), final: await toJpeg(b.data, b.w, b.h, 88) };
    }
    return {
      ncc, got, W, H, full: await toJpeg(out, W, H, 93), display: await toJpeg(disp.data, disp.w, disp.h, 88),
      alphaPng: await alphaPngFrom(alpha, H, W), small,
    };
  },

  /** A photo at 1024 px for a model to look at (the art director): { image } -> { image } (JPEG). */
  async smallPhoto({ image }) {
    const i = await loadRgb(buf(image), 1024);
    return { image: await toJpeg(i.data, i.w, i.h, 88) };
  },

  /** The two pictures of a check (gemini.checkEdit) at 1024 px: { photo, edited } image bytes -> the same, as JPEGs. */
  async checkPair({ photo, edited }) {
    const small = async (b) => { const i = await loadRgb(buf(b), 1024); return toJpeg(i.data, i.w, i.h, 88); };
    return { photo: await small(photo), edited: await small(edited) };
  },

  /** The labelled true-scale layout draft (every renderer failed, or none is configured):
   *  { ...ctxInputs, spec, cat } -> { display, alphaPng, W, H }. */
  async draftRender(p) {
    const ctx = await getCtx(p);
    const rz = renderZone(ctx, p.zoneBrief || p.brief);
    const comp = compose(ctx.img, ctx.A, ctx.zones, rz.region, p.spec, p.cat, ctx.summary);
    const alpha = Float32Array.from(comp.alpha);
    const disp = smallCopy({ data: comp.draft, w: ctx.w, h: ctx.h }, DISPLAY_SIDE);
    return { display: await toJpeg(disp.data, disp.w, disp.h, 88), alphaPng: await alphaPngFrom(alpha, ctx.h, ctx.w), W: ctx.w, H: ctx.h };
  },

  /** Measured estimate for every planned design: { ...ctxInputs, specs: {variant: spec}, cat } -> estimate. */
  async estimate(p) {
    const ctx = await getCtx(p);
    const region = regionFor(ctx, p.brief);
    const per = {}, glazedOnly = [];
    for (const v of VARIANTS) {
      const spec = p.specs[v];
      if (!spec) continue;
      const comp = compose(ctx.img, ctx.A, ctx.zones, region, spec, p.cat, ctx.summary);
      const els = comp.elements.map((e) => ({ kind: e.kind, system: e.system, area_m2: e.area_m2, productName: e.product ? e.product.name : null }));
      per[v] = variantCost(spec, els, p.cat, Number(ctx.summary.height_m) || 0);
      if (spec.keep_walls) {
        const done = new Uint8Array(region.edit.length);
        for (const e of comp.elements) if (e.kind !== 'cleanup') for (let i = 0; i < done.length; i++) if (e.mask[i]) done[i] = 1;
        glazedOnly.push(np.sum(ctx.A.area, done));
      }
    }
    // Only glass was picked: the area quoted is what the designs glaze or frame (the largest of them), not the whole front.
    const area = glazedOnly.length && glazedOnly.length === Object.keys(per).length ? Math.max(...glazedOnly) : np.sum(ctx.A.area, region.edit);
    return combineEstimate(per, area, ctx.summary);
  },

  /** Building share of the frame and the main building's width, from a stored arrays.npz: { npz } -> { share, width }. */
  async photoStats({ npz }) {
    const a = loadNpz(buf(npz));
    const [h, w] = a.labels.shape;
    const building = Uint8Array.from(a.building.data, (x) => (x ? 1 : 0));
    const share = np.count(building) / building.length;
    return { share, width: buildingWidth(Float32Array.from(a.u.data), mainBuildingMask(building, h, w)) };
  },

  /** After either photo read: the building's share of the frame and the main building's width (as photoStats), then its
   *  floors measured from the slab lines and fused with Gemini's storeys (floors.js), with the outline redrawn to show
   *  each floor. { workJpeg, npz, summary } -> { share, width, summary (patched copy) | null, issues, npz | null (only
   *  when the arrays changed), outline | null, error }. A failed floor read keeps the photo read's own floors. */
  async readFloors({ workJpeg, npz, summary }) {
    const a = loadNpz(buf(npz));
    const [h, w] = a.labels.shape;
    const building = Uint8Array.from(a.building.data, (x) => (x ? 1 : 0));
    const share = np.count(building) / building.length;
    const A = {
      labels: a.labels.data, building, u: Float32Array.from(a.u.data), v: Float32Array.from(a.v.data),
      area: Float32Array.from(a.area.data), shading: Float32Array.from(a.shading.data),
    };
    const main = mainBuildingMask(building, h, w);
    const out = { share, width: buildingWidth(A.u, main), summary: null, issues: [], npz: null, outline: null, error: null };
    try {
      let img = await loadRgb(buf(workJpeg), WORK_SIDE);
      if (img.h !== h || img.w !== w) img = { data: cv.resizeTo(img.data, img.h, img.w, 3, w, h), w, h, c: 3 };
      const gray8 = cv.cvtColor(img.data, h, w, 'gray');
      const s = structuredClone(summary || {});
      const fr = readFloorsFromPhoto({ gray8, labels: A.labels, building, u: A.u, v: A.v, summary: s, facts: s.facts || {}, h, w });
      if (!fr) return out;
      const changed = !!fr.V || fr.scale !== 1;
      applyFloorRead(A, s, fr, h, w);
      if (changed) {
        const shape = [h, w];
        out.npz = dumpNpz({
          labels: { data: A.labels, shape }, building: { data: building, shape, isBool: true },
          u: { data: A.u, shape }, v: { data: A.v, shape }, area: { data: A.area, shape }, shading: { data: A.shading, shape },
        });
      }
      // the outline the page shows: zones of the main building with the measured bands, and the floor lines over them,
      // on the same levelled height field the renders use
      const Vl = levelHeights(A.v, main, h, w);
      const zones = buildZones(A.labels, main, A.u, Vl, s.bands || [], h, w);
      const rgba = outlineRgba(zones, A.labels, h, w);
      drawFloorLines(rgba, main, Vl, s.floor_levels, h, w);
      out.outline = await toPng(rgba, w, h, 4);
      out.summary = s;
      out.issues = fr.issues;
      if (s.width_m) out.width = s.width_m;
    } catch (e) {
      out.error = e instanceof Error ? e.message : String(e);
    }
    return out;
  },

  /** HD download for a design that is not its own full-resolution file: the display render enlarged to the upload's size.
   *  { finalJpeg, origJpeg } -> { upJpeg, origJpeg2, W, H } (the two references for the optional second render). */
  async hdPrepare({ finalJpeg, origJpeg }) {
    const final = await loadRgb(buf(finalJpeg), 8192);
    const orig = await loadRgb(buf(origJpeg), 2400);
    const up = cv.resize(final.data, final.h, final.w, 3, orig.w, orig.h, 'cubic');
    return { upJpeg: await toJpeg(up, orig.w, orig.h, 92), origJpeg2: await toJpeg(orig.data, orig.w, orig.h, 92), W: orig.w, H: orig.h };
  },

  /** { finalJpeg, origJpeg, maskPng|null, gen|null } -> { jpeg, usedRender }: copy the surroundings back from the original;
   *  with a second render `gen`, use it when it aligns (ncc > 0.6) and its colour stays within 8 delta-E of the enlargement. */
  async hdCompose({ finalJpeg, origJpeg, maskPng, gen }) {
    const { rgbToLab, deltaE2000 } = await import('../colour.js');
    const final = await loadRgb(buf(finalJpeg), 8192);
    const orig = await loadRgb(buf(origJpeg), 2400);
    const { w: W, h: H } = orig;
    const up = cv.resize(final.data, final.h, final.w, 3, W, H, 'cubic');
    let alpha = new Uint8Array(W * H).fill(1);
    if (maskPng) {
      const m = await loadRgb(buf(maskPng), 4096);
      const g = new Uint8Array(m.w * m.h);
      for (let i = 0; i < g.length; i++) g[i] = Math.trunc((m.data[3 * i] + m.data[3 * i + 1] + m.data[3 * i + 2]) / 3) > 127 ? 1 : 0;
      alpha = cv.resizeTo(g, m.h, m.w, 1, W, H, true);
    }
    const copyBack = (g, photo) => {
      const af = cv.gaussF32(Float32Array.from(alpha), H, W, 3.0);
      const out = new Uint8Array(g.length);
      for (let i = 0; i < alpha.length; i++) {
        const a = alpha[i] ? Math.min(1, Math.max(0, af[i] * 2.0)) : 0;
        for (let c = 0; c < 3; c++) out[3 * i + c] = Math.min(255, Math.max(0, Math.trunc(g[3 * i + c] * a + photo[3 * i + c] * (1 - a))));
      }
      return out;
    };
    let out = null;
    if (gen) {
      try {
        let g = await loadRgb(buf(gen), 4096);
        g = { data: cv.resizeTo(g.data, g.h, g.w, 3, W, H), w: W, h: H };
        const { img: aligned, ncc } = eccAlign(g.data, up, new Uint8Array(W * H).fill(1), W, H);
        if (ncc > 0.6) {
          const merged = copyBack(aligned, orig.data);
          const mean = (arr) => { let r = 0, gg = 0, b = 0, c = 0; for (let i = 0; i < alpha.length; i++) if (alpha[i]) { r += arr[3 * i]; gg += arr[3 * i + 1]; b += arr[3 * i + 2]; c++; } return c ? rgbToLab([r / c, gg / c, b / c]) : null; };
          const d = mean(merged), t = mean(up);
          if (!d || deltaE2000(d, t) < 8) out = merged;
        }
      } catch { out = null; }
    }
    const usedRender = out !== null;
    if (!out) out = copyBack(up, orig.data);
    return { jpeg: await toJpeg(out, W, H, 94), usedRender };
  },

  /** A reel idea with neither a photo nor an image model: the draft on a synthetic elevation. */
  async syntheticDraft({ floors, spec, cat }) {
    const f = Math.trunc(clamp(floors, 1, 12));
    if (!synthCache.has(f)) synthCache.set(f, syntheticContext(f, 4.0 + 3.2 * Math.max(2, Math.min(f, 5))));
    const sc = synthCache.get(f);
    const region = editRegion({}, sc.A.labels, sc.A.building, sc.zones, sc.A.v, sc.summary.bands, null, 0.01, sc.h, sc.w);
    const comp = compose(sc.img, sc.A, sc.zones, region, spec, cat, sc.summary);
    return { display: await toJpeg(comp.draft, sc.w, sc.h, 88) };
  },

  /** The building-name sign on one design (vision/sign.js): { fullJpeg, npz, summary, gem, sign, variant, niche,
   *  removeCars, cacheKey } -> { result, full?, display? }. `full` and `display` (the page's copy) only when it was drawn. */
  async signCompose(p) {
    const A = await signArrays(p);
    const site = getSites(p, A);
    const img = await loadRgb(buf(p.fullJpeg), 8192);
    const place = p.sign.place === 'auto' ? site.recommended || defaultPlace(site.sites, p.niche, p.summary.floors) : p.sign.place;
    if (!place) return { result: { applied: false, reason: 'no_site' } };
    const result = await drawSignAuto(img, site.sites, { ...p.sign, place }, p.variant, {
      workW: A.w, workH: A.h, labels: A.labels, building: A.building, removeCars: !!p.removeCars,
    });
    if (!result.applied) return { result };
    const disp = smallCopy(img, DISPLAY_SIDE);
    return { result, full: await toJpeg(img.data, img.w, img.h, 93), display: await toJpeg(disp.data, disp.w, disp.h, 88) };
  },

  /** The image model's sign (SIGN_MODE=ai) blended into the full-size design: only the sign's region is taken from the model's
   *  picture (signblend.js). `box` is the checker's box_2d and `corners` its slanted outline (both 0..1000) on the model's
   *  picture, which has the design's framing. */
  async signBlend(p) {
    const plate = await loadRgb(buf(p.fullJpeg), 8192), W = plate.w, H = plate.h;
    const e = await decodeRaw(buf(p.editJpeg), 3);
    if (!sameFrame(e.w, e.h, W, H)) return { result: { applied: false, reason: 'ai_misaligned', frame: [e.w, e.h] } };
    const edit = await lanczosResize(e.data, e.w, e.h, 3, W, H);
    const box = boxFrom1000(p.box, W, H), quad = quadFrom1000(p.corners, W, H, box);
    const out = blendSign(plate.data, edit, W, H, box, quad);
    if (out.reject) return { result: { applied: false, reason: out.reject, ...(out.ncc != null ? { ncc: out.ncc } : {}) } };
    const img = { data: out.data, w: W, h: H, c: 3 }, disp = smallCopy(img, DISPLAY_SIDE);
    return {
      result: { applied: true, region: out.region, shift: out.shift, ncc: out.ncc, gain: out.gain, changed: out.changed, quad: !!quad },
      full: await toJpeg(img.data, W, H, 93), display: await toJpeg(disp.data, disp.w, disp.h, 88),
    };
  },

  /** Decode and re-encode a photo (used by tests to prove a worker round trip). */
  async ping({ n }) { await cv.initCv(); return { n: n + 1, cv: typeof cv.CV().Mat }; },
};

const synthCache = new Map();

// The sign's sites are measured once per photo (and per Gemini answer), not once per design.
const signCache = new Map();
async function signArrays(p) {
  const z = loadNpz(buf(p.npz));
  const [h, w] = z.labels.shape;
  return { labels: z.labels.data, building: z.building.data, U: z.u.data, V: z.v.data, shading: z.shading.data, w, h };
}
function getSites(p, A) {
  const key = p.cacheKey;
  if (key && signCache.has(key)) return signCache.get(key);
  const site = signSites(A, p.summary || {}, p.gem || null);
  if (key) {
    signCache.set(key, site);
    while (signCache.size > CTX_KEEP) signCache.delete(signCache.keys().next().value);
  }
  return site;
}
export { decodeRaw };
