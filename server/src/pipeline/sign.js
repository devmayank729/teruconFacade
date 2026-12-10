// The building-name sign. The design render never draws it (the prompts still say "no text"): each finished design gets it
// afterwards, on a copy of the design (the plate). Two ways (SIGN_MODE):
//   ai (default, with Gemini): the image model adds the sign to the plate, a check reads the letters back, and only the sign's
//     region is blended in (pipeline/signai.js). About half a minute, so the design is shown first and its sign follows.
//   compose (and ai without Gemini): a 3D object placed and lit from the Modal photo read (vision/sign.js), in under a second.
// The sign is not part of a design's plan hash: changing the name, colour or place redraws the sign on the stored plate and
// never re-renders the design.
import { PRIORITY } from '../broker.js';
import { BrokerReject } from '../errors.js';
import { VARIANTS } from '../config.js';
import { nicheFor } from '../design.js';
import { log } from '../log.js';
import { errMessage, getPath, jsonable, now, stableHash } from '../util.js';
import { photoKeys } from './common.js';
import { AI_FALLBACK, aiSign, signMode } from './signai.js';

export const SIGN_TEXT_MAX = 40;
// Bump when the drawing changes enough that stored signs should be redrawn. 2: the image model draws it (SIGN_MODE=ai).
export const SIGN_VERSION = 2;
const CHOICES = {
  type: ['auto', 'letters', 'board'],
  place: ['auto', 'front', 'top', 'entrance', 'replace'],
  finish: ['auto', 'white', 'black', 'steel', 'gold', 'bronze', 'brand'],
  size: ['auto', 'subtle', 'medium', 'bold'],
  lettering: ['auto', 'sans', 'light', 'serif', 'display', 'condensed'],
};
const obj = (x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : {});
const pick = (v, list) => (list.includes(v) ? v : list[0]);
// Printable text only: no control characters or markup, single spaces, at most SIGN_TEXT_MAX characters.
const cleanText = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>{}]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SIGN_TEXT_MAX).trim();

/** The sign the brief asks for, with every choice checked, or null when there is no sign (off, or no name). */
export function cleanSign(brief) {
  const s = obj(obj(brief).signage);
  if (s.on === false) return null;
  const text = cleanText(s.text);
  if (!text) return null;
  const out = { on: true, text, line2: cleanText(s.line2) };
  for (const [k, list] of Object.entries(CHOICES)) out[k] = pick(s[k], list);
  const hex = /^#?([0-9a-f]{6})$/i.exec(String(s.brand_hex || ''));
  out.brand_hex = hex ? `#${hex[1].toLowerCase()}` : null;
  if (out.finish === 'brand' && !out.brand_hex) out.finish = 'auto';
  return out;
}

/** What the drawn sign depends on besides the design: the sign itself, the photo, the existing signs Gemini found and the
 *  building type (the default place). null when there is no sign. */
export function signHashFor(sign, sess, brief) {
  if (!sign) return null;
  const ph = obj(sess.photo);
  // no answer yet and "no old sign" place the sign the same way: both hash as null, so Gemini's empty answer redraws nothing
  const existing = obj(ph.sign_gem).existing;
  return stableHash({
    v: SIGN_VERSION, sign, photo: ph.photo_id ?? null, existing: Array.isArray(existing) && existing.length ? existing : null,
    niche: nicheFor(brief || sess.brief || {})[0], remove: removeCars(brief || sess.brief || {}),
  });
}

const removeCars = (brief) => (Array.isArray(brief.remove) ? brief.remove : []).some((x) => /car|vehicle/i.test(String(x)));

/** Draw the sign on one design. `fullJpeg` is the clean design at full size. Returns
 *  { hash, result, full?, display? }: `full` and `display` only when the sign was drawn; `result` says why not otherwise
 *  ({ applied: false, reason }). Never throws: a failure here leaves the design without a sign. */
export async function composeSign(rt, sess, variant, fullJpeg) {
  const brief = sess.brief || {};
  const sign = cleanSign(brief);
  const hash = signHashFor(sign, sess, brief);
  if (!sign) return { hash, result: null };
  const ph = obj(sess.photo);
  const t0 = now();
  try {
    const npz = await rt.media.get(photoKeys(sess._id, ph.photo_id).npz);
    if (!npz) return { hash, result: { applied: false, reason: 'no_photo_read' } };
    const out = await rt.vision.run('signCompose', {
      fullJpeg, npz, summary: ph.summary || {}, gem: ph.sign_gem || null, sign, variant,
      niche: nicheFor(brief)[0], removeCars: removeCars(brief), cacheKey: `${sess._id}:${ph.photo_id}:${stableHash(ph.sign_gem ?? null)}`,
    });
    const result = { ...out.result, ms: Math.round((now() - t0) * 1000) };
    return out.full ? { hash, result, full: out.full, display: out.display } : { hash, result };
  } catch (e) {
    log.warn('sign %s %s: could not be drawn: %s', String(sess._id).slice(0, 8), variant, errMessage(e));
    return { hash, result: { applied: false, reason: 'error' } };
  }
}

/** The sign for one design, the way SIGN_MODE says (see the top of this file). `full` is the clean design at full size,
 *  `shown` its display copy (what the image model is shown). Same answer as composeSign; `skip` when the same sign is
 *  already being drawn on this design by another job. Never throws. */
export async function drawSign(rt, sess, variant, { full, shown }) {
  const brief = sess.brief || {};
  const sign = cleanSign(brief);
  const hash = signHashFor(sign, sess, brief);
  if (!sign) return { hash, result: null };
  const mode = signMode(rt);
  if (mode === 'off') return { hash, result: { applied: false, reason: 'sign_off' } };
  if (mode !== 'ai') return composeSign(rt, sess, variant, full);
  const out = await aiSign(rt, sess, variant, sign, hash, { shownJpeg: shown || full, fullJpeg: full });
  if (out.skip) return { hash, skip: true };
  if (out.full || AI_FALLBACK() !== 'compose' || ['budget', 'sign_limit'].includes(out.result?.reason)) return { hash, ...out };
  const c = await composeSign(rt, sess, variant, full); // SIGN_AI_FALLBACK=compose: the compositor's sign rather than none
  return c.full ? c : { hash, ...out };
}

/** What the page and the session keep about a drawn sign (no geometry, no timings beyond the total). */
export function signPublic(hash, result) {
  if (!hash || !result) return null;
  const c = obj(result.chosen);
  return {
    hash, applied: !!result.applied, reason: result.applied ? null : result.reason || 'not_placed', ...(result.ai ? { ai: true } : {}),
    ...(result.applied ? { place: c.place ?? null, type: c.type ?? null, finish: c.finish ?? null, lettering: c.lettering ?? null } : {}),
    ms: result.ms ?? null,
  };
}

/** Store the drawn sign for a design and return the store updates for it: the shown and full-size files point at the
 *  signed copies, or back at the clean plate when there is no sign. */
export async function signUpdates(rt, sid, variant, planHash, f, drawn) {
  // pending: the image model is about to draw it (SIGN_MODE=ai); the page says so and shows the clean design meanwhile
  const pub = drawn.pending ? { hash: null, pending: true, applied: false, reason: null } : signPublic(drawn.hash, drawn.result);
  const u = { [`finals.${variant}.sign`]: pub, [`finals.${variant}.sign_ai`]: null };
  const hasFull = !!f.full_mediakey || !!f.has_full;
  if (drawn.full) {
    const tag = String(drawn.hash).slice(0, 10);
    const key = `s/${sid}/final/${variant}-${planHash}-s${tag}.jpg`;
    await rt.media.put(key, drawn.display);
    u[`finals.${variant}.url_mediakey`] = key;
    if (drawn.edit) {
      // the model's picture is kept, so an upscaled HD download can take the same sign again without another call
      const editKey = `s/${sid}/final/${variant}-${planHash}-s${tag}-edit.jpg`;
      await rt.media.put(editKey, drawn.edit);
      u[`finals.${variant}.sign_ai`] = { edit_key: editKey, box: drawn.box, corners: drawn.corners ?? null };
    }
    if (hasFull) {
      const fullKey = `s/${sid}/hd/${variant}-${planHash}-s${tag}.jpg`;
      await rt.media.put(fullKey, drawn.full);
      u[`finals.${variant}.full_mediakey`] = fullKey;
    }
  } else {
    u[`finals.${variant}.url_mediakey`] = f.plate_key;
    if (hasFull) u[`finals.${variant}.full_mediakey`] = f.plate_full_key;
  }
  return u;
}

/** The design's ready event, as renderFinal sends it; sent again when only its sign changed. */
export function finalReadyPayload(variant, f) {
  const spec = f.spec || {};
  return {
    variant, url_mediakey: f.url_mediakey, preview: !!f.preview, products: f.products || spec.products || [],
    ...(spec.title ? { title: spec.title, why: spec.why } : {}), sign: f.sign ?? null,
  };
}

// A sign left off for one of these reasons may come out right on another attempt: the page offers "Try the sign again", which
// raises `signage.retry` in the brief. That counter is not part of the sign's hash, so only the designs without a sign are redrawn,
// and each design takes one new attempt per tap (it keeps the counter it was drawn for in `sign.retry`): no loop, no redraw of a
// sign that came out right.
export const SIGN_RETRYABLE = new Set(['ai_check_failed', 'ai_failed', 'busy', 'error']);
export const signRetryOf = (brief) => Math.min(1e6, Math.max(0, Math.trunc(Number(obj(obj(brief).signage).retry)) || 0));

/** Redraw the sign of every finished design whose sign is out of date (the job checks; this only queues). */
export function queueSigns(rt, sid, sess) {
  for (const v of VARIANTS) {
    const f = getPath(sess || {}, `finals.${v}`) || {};
    if (['ready', 'preview'].includes(f.status) && f.plate_key) rt.dispatch('sign', sid, v);
  }
}

/** A finished design whose sign changed (or is still to be drawn by the image model): draw it on the stored clean design,
 *  and tell the page. */
export const signJob = {
  session: (sid) => sid,
  quiet: true,
  async run(rt, sid, variant) {
    const sess = await rt.store.getSession(sid);
    const f = getPath(sess || {}, `finals.${variant}`) || {};
    if (!['ready', 'preview'].includes(f.status) || !f.plate_key) return;
    const want = signHashFor(cleanSign(sess.brief || {}), sess, sess.brief || {}), retry = signRetryOf(sess.brief);
    const again = !!f.sign && !f.sign.applied && SIGN_RETRYABLE.has(f.sign.reason) && retry > (f.sign.retry ?? 0);
    if ((f.sign?.hash ?? null) === want && !f.sign?.pending && !again) return;
    const plate = await rt.media.get(f.plate_full_key || f.plate_key);
    if (!plate) return;
    const shown = f.plate_full_key ? await rt.media.get(f.plate_key) : plate;
    if (want && signMode(rt) === 'ai' && !f.sign?.pending) {
      // half a minute ahead: the page says the sign is being redrawn (the design on screen stays as it is meanwhile)
      await rt.lock(sid, async () => {
        const cur = getPath(await rt.store.getSession(sid) || {}, `finals.${variant}`) || {};
        if (cur.plan_hash !== f.plan_hash) return;
        await rt.store.set(sid, { [`finals.${variant}.sign`]: { ...(cur.sign || {}), pending: true } });
        await rt.emit(sid, 'final_ready', finalReadyPayload(variant, { ...cur, sign: { ...(cur.sign || {}), pending: true } }));
      });
    }
    const drawn = await drawSign(rt, sess, variant, { full: plate, shown: shown || plate });
    if (drawn.skip) return;
    await rt.lock(sid, async () => {
      const s = await rt.store.getSession(sid);
      const cur = getPath(s || {}, `finals.${variant}`) || {};
      // the design was re-rendered, or the sign changed again, while this one was drawn: the newer job has it
      if (cur.plan_hash !== f.plan_hash || !['ready', 'preview'].includes(cur.status)) return;
      if (signHashFor(cleanSign(s.brief || {}), s, s.brief || {}) !== drawn.hash) return;
      const u = await signUpdates(rt, sid, variant, cur.plan_hash, cur, drawn);
      const pub = u[`finals.${variant}.sign`];
      if (pub && retry) u[`finals.${variant}.sign`] = { ...pub, retry }; // the "Try again" tap this attempt answered
      u[`finals.${variant}.hd_mediakey`] = ''; // a download made with the old sign is out of date
      await rt.store.set(sid, u);
      const after = getPath(await rt.store.getSession(sid), `finals.${variant}`) || {};
      await rt.emit(sid, 'final_ready', finalReadyPayload(variant, after));
    });
  },
  /** The job failed outside the drawing (which never throws): never leave the page saying "Adding your sign…" for good. The
   *  clean design is shown, with "it could not be drawn this time" and the offer to try again. */
  async fail(rt, _e, sid, variant) {
    await rt.lock(sid, async () => {
      const cur = getPath(await rt.store.getSession(sid) || {}, `finals.${variant}`) || {};
      if (!cur.sign?.pending || !cur.plate_key) return;
      const sign = { hash: null, applied: false, reason: 'error', ms: null, ...(cur.sign.retry ? { retry: cur.sign.retry } : {}) };
      await rt.store.set(sid, {
        [`finals.${variant}.sign`]: sign, [`finals.${variant}.url_mediakey`]: cur.plate_key, [`finals.${variant}.sign_ai`]: null, [`finals.${variant}.hd_mediakey`]: '',
        ...(cur.full_mediakey || cur.has_full ? { [`finals.${variant}.full_mediakey`]: cur.plate_full_key } : {}), // as signUpdates does with no sign
      });
      await rt.emit(sid, 'final_ready', finalReadyPayload(variant, { ...cur, sign, url_mediakey: cur.plate_key }));
    });
  },
};

/** Gemini looks for signs already on the photo, once per photo, so a new sign covers the old one instead of showing beside
 *  it. Low priority and never waited for: without it the sign is placed from the Modal read alone. */
export const signSpotsJob = {
  session: (sid) => sid,
  quiet: true,
  async run(rt, sid, pid) {
    if (!rt.gemini.enabled) return;
    const sess = await rt.store.getSession(sid);
    if (getPath(sess || {}, 'photo.photo_id') !== pid || getPath(sess, 'photo.sign_gem')) return;
    const work = await rt.media.get(photoKeys(sid, pid).work);
    if (!work) return;
    let gem = null;
    try {
      gem = await rt.viaBroker({ lane: 'gemini', sid, priority: PRIORITY.MORE, kind: 'sign_spots' }, (m) => rt.gemini.signSpots(work, m));
    } catch (e) {
      if (!(e instanceof BrokerReject)) log.warn('sign spots %s: %s', sid.slice(0, 8), errMessage(e));
      return;
    }
    if (!gem) return;
    await rt.lock(sid, async () => {
      const s = await rt.store.getSession(sid);
      if (getPath(s || {}, 'photo.photo_id') !== pid) return;
      await rt.store.set(sid, { 'photo.sign_gem': jsonable(gem) });
      if (gem.existing.length) queueSigns(rt, sid, await rt.store.getSession(sid));
    });
  },
};
