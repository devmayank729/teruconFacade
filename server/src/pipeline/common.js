import { stableHash, getPath } from '../util.js';
import { effectiveFloors, effectiveWidth } from '../effective.js';
import { envNum } from '../config.js';
import { catalogueProducts } from '../catalogue.js';
import { log } from '../log.js';

export const MAX_PHOTO = 15 * 1024 * 1024;
export const MIN_PHOTO_SIDE = 320;  // below this the photo is refused
export const LOW_RES_SIDE = 800;    // below this photo_read carries a "low_resolution" notice
export const MAX_SMALL = 6 * 1024 * 1024;
export const REEL_ROUND = 4;        // ideas per round
export const MAX_REEL_ITEMS = 16;   // four rounds per session at most (each idea is one paid render)
export const REEL_BUSY_S = 240;     // "More ideas" waits while the last round is still rendering, but never longer than this
export const REEL_MIN_SIDE = 1024;  // small uploads are upscaled to this long side before the reel render
export const HD_MIN_SIDE = 1200;    // a final at least this long on its long side is its own HD download (the designs are 1.5 MP or more: 1216 px square at least)
export const DISPLAY_SIDE = 1600;   // long side of the copy the results page shows (the full render is the HD file)
export const BUSY_FINAL = ['queued', 'rendering', 'retrying', 'checking'];

export const photoKeys = (sid, pid) => {
  const base = `s/${sid}/photo/${pid}`;
  // src: the visitor's file exactly as sent, kept only until it has been archived (src/cloudinary.js), then deleted.
  return { orig: `${base}/orig.jpg`, work: `${base}/work.jpg`, npz: `${base}/arrays.npz`, outline: `${base}/outline.png`, src: `${base}/source.bin` };
};

export const photoCurrent = (sess, pid) => {
  const ph = (sess || {}).photo || {};
  return ph.photo_id === pid && ph.status !== 'rejected' && ph.status !== 'failed';
};

const MASK_ID = /^mk_[0-9a-f]{12}$/;

/** Everything the vision tasks need to rebuild the photo context: the stored bytes, the photo summary, the brief and the
 *  painted mask. null when the photo is not read yet (or its files are gone). */
export async function loadPhotoInputs(rt, sess, brief) {
  const ph = sess.photo || {};
  if (ph.status !== 'ready') return null;
  const k = photoKeys(sess._id, ph.photo_id);
  const [workJpeg, npz] = await Promise.all([rt.media.get(k.work), rt.media.get(k.npz)]);
  if (!workJpeg || !npz) return null;
  const mid = (brief.scope && typeof brief.scope === 'object') ? brief.scope.mask_id : null;
  const maskPng = typeof mid === 'string' && MASK_ID.test(mid) ? await rt.media.get(`s/${sess._id}/mask/${mid}.png`) : null;
  return { workJpeg, npz, summary: ph.summary || {}, brief, maskPng, cacheKey: ctxCacheKey(sess._id, ph.photo_id, brief, maskPng ? mid : null) };
}

/** What the photo context (the pixel layers one render works on) depends on. Floors and width go in as the server really uses
 *  them (effective.js): typing 69 floors or a 1000 m width gives the same context as 13 floors and no width, so it is not
 *  rebuilt, and the four designs of a session share one. */
export const ctxCacheKey = (sid, photoId, brief, maskId) => `${sid}:${photoId}:${stableHash([effectiveWidth(brief), effectiveFloors(brief), maskId ?? null])}`;

export { getPath };

const missingSwatches = new Set();
const logMissingSwatch = (id) => {
  if (!missingSwatches.has(id)) { missingSwatches.add(id); log.info('swatch_missing %s', id); }
};

/** Select distinct cached references in slot order; image 1 is always the building photo. */
export async function collectSwatches(rt, spec, cat, scope = {}) {
  const limit = Math.max(0, Math.min(9, Math.trunc(envNum('MAX_SWATCH_REFS', 4))));
  if (!limit) return { refs: [], images: {} };
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const groundIn = scope.mode !== 'floors' || (scope.floors || []).some((floor) => Math.trunc(Number(floor)) === 0);
  // No sample for a wall that stays: only glass picked (STRICT_SYSTEMS: `keep_walls`), or a slot or glazing the brief leaves out
  // (SCOPED_PROMPTS: `spec.scoped`). The prompt names no product for them either, so the model would get a picture it is not told about.
  const wall = (slot) => (spec.keep_walls || (spec.scoped && !spec.scoped.slots.includes(slot)) ? null : spec.slots?.[slot]);
  const glazed = spec.glass?.pattern !== 'none' && (!spec.scoped || spec.scoped.glazing !== 'none');
  const ids = [wall('base'), groundIn ? wall('ground') : null, wall('accent'), glazed ? spec.glass?.product : null];
  const images = {}, refs = [], seen = new Set();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const p = byid.get(id);
    if (refs.length >= limit) continue;
    if (!p?.img_key) { logMissingSwatch(id); continue; }
    const data = await rt.swatch?.(id);
    if (!data) { logMissingSwatch(id); continue; }
    refs.push(data);
    images[id] = refs.length + 1;
  }
  return { refs, images };
}
