// The building-name sign drawn by the image model (SIGN_MODE=ai, the default since 2026-12-10; docs/v3/decisions.md Phase 14).
//
// Why: the compositor (vision/sign.js) places the sign from the Modal wall fit, and on real photos it came out as a flat label
// pasted in the middle at the wrong angle (the user's report). The image model draws the letters in the wall's own perspective
// and light. What keeps it safe:
//   1. it draws on a copy of the finished design (the plate), never during the render, so a bad sign never costs a design;
//   2. a Gemini check reads the letters back and must match the name exactly (letters and digits, case ignored); it also
//      rejects a sign that does not follow the wall, sits off the building, covers a window or door, or brings other text;
//   3. only the sign's region of the model's picture is blended into the full-size design (vision/signblend.js); the rest of
//      the design stays as it was, byte for byte;
//   4. SIGN_AI_TRIES attempts (default 2), the second told why the first was turned down; after that the design keeps no sign
//      (SIGN_AI_FALLBACK=none, the default) or gets the compositor's (compose);
//   5. each attempt is one image call through the broker's Gemini lane, charged to the session budget (GEMINI_IMAGE_USD), and
//      a session makes at most SIGN_AI_MAX_PER_SESSION of them.
// Time: 30 to 64 s per attempt measured on 3 designs (gemini-nano-banana-2.1, 2026-12-10), so the design is shown at once and
// its sign arrives with a second final_ready (signJob).
import { PRIORITY } from '../broker.js';
import { BrokerReject } from '../errors.js';
import { env, envNum } from '../config.js';
import { nicheFor } from '../design.js';
import { log } from '../log.js';
import { geminiPriceUsd } from '../pricing.js';
import { errMessage, getPath, now } from '../util.js';
import { DESIGN_SIGN } from '../vision/sign.js';

const obj = (x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : {});

/** 'ai', 'compose' or 'off'. 'ai' needs Gemini: without it the compositor draws the sign as before. */
export function signMode(rt) {
  const m = String(env('SIGN_MODE')).trim().toLowerCase();
  if (m === 'off' || m === 'compose') return m;
  return rt?.gemini?.enabled ? 'ai' : 'compose';
}

/** The place for "auto", as the compositor's defaultPlace orders it, without the Modal sites. */
export function autoPlace(niche, floors, hasOldSign) {
  if (hasOldSign) return 'replace';
  if (['retail', 'hospitality', 'commercial'].includes(niche)) return 'front';
  if (niche === 'residential') return floors >= 3 ? 'top' : 'entrance';
  return 'top';
}

const PLACE_TEXT = {
  top: 'high on the main front wall, on the plain band just below the roof line or on the parapet, centred on the face of the building that is most turned towards the camera',
  front: 'on the plain fascia band directly above the ground-floor shop fronts or entrance, centred on that band',
  entrance: 'on the wall directly above the main entrance door, centred over the door',
  replace: 'where the building\'s existing signboard is, replacing it; if there is none, on the plain fascia band directly above the ground floor',
};
const FINISH_TEXT = { white: 'matte white', black: 'matte black', steel: 'brushed stainless steel', gold: 'brushed gold metal', bronze: 'dark bronze metal' };
const LETTERING_TEXT = {
  sans: 'a clean modern sans-serif', light: 'thin, widely spaced capital letters', serif: 'a classic serif',
  display: 'an elegant high-contrast display serif', condensed: 'a bold condensed sans-serif',
};
const SIZE_TEXT = { top: 'about one fifth of a storey tall', front: 'about one seventh of a storey tall', entrance: 'compact, about one tenth of a storey tall', replace: 'sized to fill the signboard comfortably' };
const SIZE_ADJ = { subtle: ' Make them on the small side (subtle).', bold: ' Make them on the large side (bold).', medium: '', auto: '' };

/** What the sign will be on this design: every "auto" resolved (finish and lettering from the design style). */
export function resolveSign(sign, variant, sess) {
  const brief = obj(sess.brief), ph = obj(sess.photo), style = DESIGN_SIGN[variant] || DESIGN_SIGN.modern;
  const floors = Number(obj(ph.summary).floors) || Number(obj(brief.floors).value) || 0;
  const old = obj(ph.sign_gem).existing;
  const place = sign.place === 'auto' ? autoPlace(nicheFor(brief)[0], floors, Array.isArray(old) && old.length > 0) : sign.place;
  const lettering = sign.lettering === 'auto' ? style.lettering : sign.lettering;
  return { ...sign, place, lettering, finishes: sign.finish === 'auto' ? style.finishes : [sign.finish] };
}

/** The edit prompt. `why` is the reason the previous attempt was turned down, said to the model so it does not repeat it. */
export function signPrompt(r, why = '') {
  const text = r.lettering === 'light' ? r.text.toUpperCase() : r.text;
  const line2 = r.line2 ? (r.lettering === 'light' ? r.line2.toUpperCase() : r.line2) : '';
  const colour = r.finishes.length === 1
    ? (r.finishes[0] === 'brand' && r.brand_hex ? `painted in the colour ${r.brand_hex}` : `in ${FINISH_TEXT[r.finishes[0]] || FINISH_TEXT.white}`)
    : `in ${r.finishes.map((f) => FINISH_TEXT[f]).filter(Boolean).join(' or ')}, whichever stands out best against the wall`;
  const kind = r.type === 'board'
    ? `a slim fascia signboard (a flat panel mounted on the wall) carrying the name in raised letters ${colour}`
    : r.type === 'letters'
      ? `individual raised 3D letters ${colour}, about 8 cm deep, fixed to the wall on short standoffs`
      : `individual raised 3D letters ${colour}, about 8 cm deep, fixed to the wall on short standoffs (on ribbed, slatted or mixed cladding, mount them on a slim fascia board instead)`;
  return [
    `Add one building-name sign to this photograph. The sign reads exactly "${text}"${line2 ? `, with a second, smaller line below it reading exactly "${line2}"` : ''}. `
      + 'Spell it exactly like this, letter for letter, and add nothing else: no other words, numbers or logo.',
    `Make it ${kind}, set in ${LETTERING_TEXT[r.lettering] || LETTERING_TEXT.sans}, lit by the same sun as the photo and casting a soft shadow on the wall.`,
    `Place it ${PLACE_TEXT[r.place] || PLACE_TEXT.top}.`,
    'The letters must lie flat on that wall and follow its perspective exactly: their tops and bottoms run parallel to the wall\'s own horizontal lines (window heads, slab edges, the roof line) and converge with them, and the letters get smaller where the wall goes away from the camera. Never draw the sign level with the picture frame on a wall seen at an angle.',
    `Letters ${SIZE_TEXT[r.place] || SIZE_TEXT.top}; the sign fills at most 60% of the width of the wall it is on.${SIZE_ADJ[r.size] || ''}`,
    'Do not cover, remove, move or resize any window, door or balcony: if there is no plain wall there, put the letters on the parapet or along the roof edge instead.',
    'Change nothing else: same framing and crop, same building, materials, colours, sky, trees and ground. Add no other text anywhere.',
    ...(why ? [`A previous attempt was turned down because ${why}. Do not repeat that.`] : []),
  ].join('\n');
}

const norm = (t) => String(t ?? '').normalize('NFKC').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Is the checker's answer good enough to use? Returns { ok: true } or { ok: false, why, code }. */
export function judgeSign(check, r) {
  if (!check || typeof check !== 'object') return { ok: false, code: 'ai_check', why: 'the sign could not be checked' };
  const want = norm(`${r.text}${r.line2 || ''}`), got = norm(check.sign_text);
  if (!got) return { ok: false, code: 'ai_no_sign', why: 'no sign was drawn' };
  if (got !== want) return { ok: false, code: 'ai_spelling', why: `the letters read "${String(check.sign_text).slice(0, 80)}" instead of "${r.text}${r.line2 ? ` / ${r.line2}` : ''}"` };
  const b = check.box_2d;
  if (!Array.isArray(b) || b.length !== 4 || !b.every(Number.isFinite) || !(b[2] > b[0] && b[3] > b[1])) return { ok: false, code: 'ai_box', why: 'the sign could not be located' };
  if (check.other_text === true) return { ok: false, code: 'ai_other_text', why: 'other text appeared besides the sign' };
  if (check.follows_wall_perspective === false) return { ok: false, code: 'ai_angle', why: 'the letters did not follow the wall\'s perspective' };
  if (check.on_building === false) return { ok: false, code: 'ai_off_building', why: 'the sign was not fixed to the building' };
  if (check.covers_openings === true) return { ok: false, code: 'ai_openings', why: 'the sign covered or removed a window or door' };
  return { ok: true };
}

// One sign per design at a time: a second job for the same design and the same sign waits for nothing and does nothing.
const running = new Set();

/** Count one more image call against the session's sign allowance; false when it is used up. */
async function takeAllowance(rt, sid) {
  const max = envNum('SIGN_AI_MAX_PER_SESSION', 24);
  let ok = false;
  await rt.lock(sid, async () => {
    const n = Number(getPath(await rt.store.getSession(sid) || {}, 'sign_ai_calls')) || 0;
    if (max > 0 && n >= max) return;
    await rt.store.set(sid, { sign_ai_calls: n + 1 });
    ok = true;
  });
  return ok;
}

/**
 * Draw the sign on one design with the image model. `shownJpeg` (the display plate, at most 1600 px) is what the model sees;
 * the result is blended into `fullJpeg`. Returns { result, full?, display?, edit?, box?, corners? } like composeSign: `result`
 * is { applied, reason?, place, type, finish, lettering, ai: true, tries }. Never throws.
 */
export async function aiSign(rt, sess, variant, sign, hash, { shownJpeg, fullJpeg }) {
  const sid = sess._id, key = `${sid}:${variant}:${hash}`, t0 = now();
  if (running.has(key)) return { result: { applied: false, reason: 'ai_running', ai: true }, skip: true };
  running.add(key);
  const r = resolveSign(sign, variant, sess);
  // `chosen` is where the compositor's answer keeps these too (signPublic reads it)
  const chosen = { place: r.place, type: r.type, finish: r.finishes.length === 1 ? r.finishes[0] : 'auto', lettering: r.lettering };
  const base = { ...chosen, chosen, ai: true };
  const tries = Math.max(1, Math.min(4, envNum('SIGN_AI_TRIES', 2)));
  let why = '', code = 'ai_failed';
  try {
    for (let t = 1; t <= tries; t++) {
      if (!(await takeAllowance(rt, sid))) return { result: { ...base, applied: false, reason: 'sign_limit', tries: t - 1 } };
      const q = { lane: 'gemini', sid, priority: PRIORITY.MORE, item: variant };
      let edit = null, check = null;
      try {
        edit = await rt.viaBroker({ ...q, kind: 'sign', estUsd: geminiPriceUsd('image') },
          (m) => rt.gemini.editImage(signPrompt(r, why), [shownJpeg], 150, { ...(m || {}), modelVar: 'GEMINI_SIGN_MODEL' }));
        if (edit) check = await rt.viaBroker({ ...q, kind: 'sign_check' }, (m) => rt.gemini.signCheck(shownJpeg, edit, m));
      } catch (e) {
        if (e instanceof BrokerReject) return { result: { ...base, applied: false, reason: e.code === 'session_budget' ? 'budget' : 'busy', tries: t } };
        throw e;
      }
      if (!edit) { code = 'ai_no_image'; why = ''; continue; }
      const v = judgeSign(check, r);
      if (!v.ok) {
        code = v.code; why = v.why;
        log.info('sign %s %s: attempt %d turned down (%s)', String(sid).slice(0, 8), variant, t, v.why);
        continue;
      }
      const out = await rt.vision.run('signBlend', { fullJpeg, editJpeg: edit, box: check.box_2d, corners: check.corners });
      if (!out.full) {
        code = out.result?.reason || 'ai_misaligned'; why = 'the picture came back reframed, so the sign could not be lined up with the design';
        log.info('sign %s %s: attempt %d not blended (%s)', String(sid).slice(0, 8), variant, t, code);
        continue;
      }
      log.info('sign %s %s: drawn by the image model on attempt %d in %ss (ncc %s, shift %s)', String(sid).slice(0, 8), variant, t,
        (now() - t0).toFixed(1), out.result.ncc, JSON.stringify(out.result.shift));
      return {
        result: { ...base, applied: true, tries: t, ms: Math.round((now() - t0) * 1000) },
        full: out.full, display: out.display, edit: Buffer.from(edit), box: check.box_2d, corners: Array.isArray(check.corners) ? check.corners : null,
      };
    }
    return { result: { ...base, applied: false, reason: code === 'ai_spelling' || code === 'ai_angle' || code === 'ai_openings' ? 'ai_check_failed' : 'ai_failed', detail: code, tries } };
  } catch (e) {
    log.warn('sign %s %s: the image model sign failed: %s', String(sid).slice(0, 8), variant, errMessage(e));
    return { result: { ...base, applied: false, reason: 'ai_failed' } };
  } finally {
    running.delete(key);
  }
}

/** The page reads reasons by name; these say what happened in the session record and the log. */
export const AI_FALLBACK = () => (String(env('SIGN_AI_FALLBACK')).trim().toLowerCase() === 'compose' ? 'compose' : 'none');
