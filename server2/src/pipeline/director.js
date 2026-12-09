// The art director (v3 plan, Phase 4): for each design (or style of idea) one of the solver's candidates, with a short title
// and reason, chosen by one Gemini call that sees the customer's photo. It only chooses: what it answers is checked here, and
// on a time-out, an error or a bad answer the solver's pick stands. The answer is saved on the session under a key of
// everything it depended on, so planning again does not ask again: a different pick would re-render designs, which is paid.
import { catalogueProducts, SYSTEM_INFO } from '../catalogue.js';
import { VARIANTS, envNum } from '../config.js';
import { candidatePool, keepsRules, rebuildSpec, sameDesign, stillBuildable } from '../design.js';
import { StaleJob } from '../errors.js';
import { log } from '../log.js';
import { requirementsFrom } from '../requirements.js';
import { errMessage, getPath, now, pyRound, stableHash } from '../util.js';
import { photoKeys } from './common.js';

export const TITLE_WORDS = 4;
export const WHY_WORDS = 20;

/** The first `n` words of a model's text, on one line. */
export const clipWords = (text, n) => String(text ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, n).join(' ').replace(/[,;:\-–—]+$/, '');

/** The pool as the model sees it: { rows: { variant: [...] }, ids: { variant: ['mod1', ...] } }. */
export function candidateRows(pool, cat) {
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  const rows = {}, ids = {};
  for (const v of Object.keys(pool)) {
    ids[v] = pool[v].map((_, k) => `${v.slice(0, 3)}${k + 1}`);
    rows[v] = pool[v].map((s, k) => ({
      id: ids[v][k], move_label: s.move_label, summary: s.summary,
      materials: [['upper floors', s.keep_walls ? null : s.slots.base], ['ground floor', s.keep_walls ? null : s.slots.ground],
        ['accents', s.keep_walls ? null : s.slots.accent], ['glazing', s.glass.pattern !== 'none' ? s.glass.product : null]]
        .filter(([, id]) => id && byid.has(id))
        .map(([where, id]) => { const p = byid.get(id); return { where, product_name: p.name, system: (SYSTEM_INFO[p.system] || [p.system])[0], finish: p.finish, colour: p.hex }; }),
    }));
  }
  return { rows, ids };
}

const GLAZING_WORDS = {
  replace: 'new glass was asked for', usual: 'nothing was said, the usual glazing for this building use is fine',
  none: 'the windows stay as they are, no new glass',
};

function requirementLines(req, cat) {
  const name = new Map(catalogueProducts(cat).map((p) => [p.id, p.name]));
  const names = (list) => list.map((id) => name.get(id) || id).join(', ');
  const slot = { base: 'upper walls', ground: 'ground floor', accent: 'accents' };
  return [
    `Building use: ${req.niche}`,
    `Allowed systems: ${req.allowedSystems.join(', ')}`,
    `Glazing: ${GLAZING_WORDS[req.glazing]}`,
    `Wall parts that may change: ${req.slots.map((s) => slot[s]).join(', ') || 'none'}`,
    `Budget tier: ${req.tier} of 3`,
    req.looks.length && `Looks asked for: ${req.looks.join(', ')}`,
    req.avoid.length && `Avoid: ${req.avoid.join(', ')}`,
    req.liked.length && `Liked on earlier ideas: ${names(req.liked)}`,
    req.disliked.length && `Disliked on earlier ideas: ${names(req.disliked)}`,
    req.notes && `In their words: "${req.notes}"`,
    `Must stay as it is: ${req.keep.join('; ')}`,
  ].filter(Boolean);
}

function factLines(summary) {
  const facts = (summary || {}).facts || {};
  const out = [
    summary?.floors && `Floors: ${summary.floors}`,
    summary?.width_m && `Front width: about ${Math.round(summary.width_m)} m`,
    Array.isArray(facts.materials) && facts.materials.length && `Existing materials: ${facts.materials.slice(0, 6).join(', ')}`,
  ].filter(Boolean);
  return out.length ? out : ['not read yet'];
}

export function directorPrompt(req, summary, rows, cat, kept = []) {
  return [
    'You are a senior façade designer at Terucon. Image 1 is the customer\'s building.',
    'For each slot, choose one design from that slot\'s candidates. Never invent products or materials.',
    'Choose what suits this building: its proportions (tall narrow fronts suit vertical rhythm, long low fronts suit horizontal '
      + 'lines), its use, its surroundings, the customer\'s budget, likes and dislikes.',
    kept.length
      ? `The choices must look clearly different from each other and from the designs the customer keeps: ${kept.map((s) => s.summary).join(' | ')}`
      : 'The four choices must look clearly different from each other.',
    'For each choice give a title of at most 4 words and a reason of at most 20 words that a customer understands.',
    'Customer requirements:', ...requirementLines(req, cat),
    'Photo facts:', ...factLines(summary),
    'Candidates by slot:', JSON.stringify(rows),
  ].join('\n');
}

const conflicts = (spec, chosen) => chosen.some((c) => sameDesign(spec, c));

/** The model's answer checked against the pool: { picks: { variant: index }, art: { variant: { title, why } }, reasons }.
 *  A slot whose answer is missing, unknown, a repeat of an earlier design or against the rules takes the solver's pick (the
 *  first candidate that repeats nothing), and its words are not used. */
export function validatePicks(answer, pool, ids, cat, kept = []) {
  const picks = {}, art = {}, reasons = {}, chosen = [...kept];
  for (const v of VARIANTS.filter((x) => pool[x])) {
    const a = answer?.picks?.[v];
    let k = a ? ids[v].indexOf(a.id) : -1;
    const why = !a ? 'missing' : k < 0 ? 'unknown_id' : conflicts(pool[v][k], chosen) ? 'duplicate' : k > 0 && !keepsRules(pool[v][k], cat) ? 'breaks_rules' : null;
    if (why) {
      reasons[v] = why;
      k = Math.max(0, pool[v].findIndex((s) => !conflicts(s, chosen)));
    } else {
      const title = clipWords(a.title, TITLE_WORDS), reason = clipWords(a.why, WHY_WORDS);
      if (title && reason) art[v] = { title, why: reason };
    }
    picks[v] = k;
    chosen.push(pool[v][k]);
  }
  return { picks, art, reasons };
}

/** Ask once. Giving up drops the Gemini request. Always resolves, within `timeoutS` (waiting for a lane slot included), to
 *  { picks, art, source: 'director'|'partial'|'fallback', reasons, seconds }. */
export async function directorPicks(rt, { sid, photo, summary, req, pool, cat, priority, timeoutS, kept = [] }) {
  const { rows, ids } = candidateRows(pool, cat);
  const t = now();
  let answer = null, failure = null, late = false, timer = null;
  const giveUp = new AbortController();
  try {
    const call = rt.viaBroker({ lane: 'gemini', sid, priority, kind: 'director', stale: () => late },
      (m) => rt.gemini.pickDesigns(photo, directorPrompt(req, summary, rows, cat, kept), ids, { ...m, timeout: timeoutS, signal: giveUp.signal }));
    call.catch(() => {}); // given up on: it may still fail later
    const limit = new Promise((resolve) => { timer = setTimeout(() => { late = true; giveUp.abort(); resolve(null); }, timeoutS * 1000); });
    answer = await Promise.race([call, limit]);
    if (late) failure = 'timeout';
    else if (!answer) failure = 'no_answer';
  } catch (e) {
    failure = e instanceof StaleJob ? 'timeout' : 'error';
    log.warn('art director call failed: %s', errMessage(e));
  } finally { clearTimeout(timer); }
  const checked = validatePicks(answer, pool, ids, cat, kept);
  const bad = Object.keys(checked.reasons).length;
  const source = failure || bad === Object.keys(pool).length ? 'fallback' : bad ? 'partial' : 'director';
  const reasons = failure ? { all: failure } : checked.reasons;
  const seconds = pyRound(now() - t, 2);
  if (source === 'director') log.info('art director %s: %d choice(s) in %ss', sid.slice(0, 8), Object.keys(pool).length, seconds);
  else log.warn('art_director_fallback %s: %s after %ss', sid.slice(0, 8), JSON.stringify(reasons), seconds);
  return { picks: checked.picks, art: failure ? {} : checked.art, source, reasons, seconds };
}

/** Everything a choice depended on. */
export function directionKey(photoId, req, pool, kept = null) {
  const brief = (s) => [s.move, s.slots, s.glass.pattern, s.glass.product];
  return stableHash({
    photo: photoId, req,
    pool: Object.fromEntries(Object.entries(pool).map(([v, list]) => [v, list.map(brief)])),
    ...(Object.keys(kept || {}).length ? { kept: Object.fromEntries(Object.entries(kept).map(([v, s]) => [v, brief(s)])) } : {}),
  }).slice(0, 24);
}

/** Sticky picks: a like, a "not this" or new ideas do not throw the director's choice away. While nothing else the choice
 *  depended on has changed since the designs were last planned, a design stays unless it became invalid:
 *   - a product of it is no longer in the catalogue or may no longer be used there, or its design move is no longer usable;
 *   - one of its wall products is on an idea marked "not this" since then (not if the same product is also liked or was
 *     picked in the brief; not for glass only, where no wall product is applied; not for a design the customer chose with
 *     "Use this design");
 *   - the customer chose "Use this design" for it since then, or chose for another design an idea that looks the same.
 *  Returns { ctx, state }: ctx.kept = { variant: spec } and ctx.exclude (rejected products, left out of the new
 *  candidates), and the state to store with the designs. When anything else changed, ctx comes back as it was. */
export function stickyPicks(sess, { brief, ctx, cat }) {
  const ph = sess.photo || {};
  // The question as it would be with no reaction, idea or adoption: unchanged means only those can have happened.
  const quiet = { ...ctx, likes: new Set(), nots: new Set(), reel: [], adopted: {}, stored: {} };
  const req = requirementsFrom(brief, ph.summary, cat, quiet);
  if (ctx.req) quiet.req = req;
  const basis = `${directionKey(ph.photo_id ?? null, req, candidatePool(brief, cat, quiet))}${ctx.req ? ':strict' : ''}`;
  const pinned = new Set(Object.values(brief.swatches || {}).filter(Boolean));
  const rejected = [...ctx.nots].filter((id) => !ctx.likes.has(id) && !pinned.has(id)).sort();
  const state = { basis, nots: rejected, adopted: { ...ctx.adopted } };
  const before = sess.pick_state || {};
  if (before.basis !== basis) return { ctx, state };

  const fresh = new Set(rejected.filter((id) => !(before.nots || []).includes(id)));
  const idea = (rid) => (ctx.reel.find((i) => i.reel_id === rid) || {}).spec;
  const newlyAdopted = Object.entries(ctx.adopted).filter(([v, rid]) => (before.adopted || {})[v] !== rid && idea(rid));
  const keepWalls = !!requirementsFrom(brief, ph.summary, cat, ctx).keepWalls;
  const kept = {};
  for (const v of VARIANTS) {
    const stored = ((sess.finals || {})[v] || {}).spec;
    if (!stored?.slots || newlyAdopted.some(([a]) => a === v)) continue;
    if (!stillBuildable(stored, v, brief, cat, ctx)) continue;
    if (!keepWalls && !ctx.adopted[v] && Object.values(stored.slots).some((id) => fresh.has(id))) continue;
    if (newlyAdopted.some(([, rid]) => sameDesign(stored, idea(rid)))) continue;
    kept[v] = rebuildSpec(stored, v, brief, cat, ctx);
  }
  return { ctx: { ...ctx, kept, exclude: new Set(rejected) }, state };
}

/** How the four designs are to be planned with the director: { ctx, state, pool (designs still to be chosen), ask }.
 *  `ask` is false when nothing is left to ask about: every design is kept, or the only ones that are not are ideas the
 *  customer just adopted (their own choice, one candidate each). */
export function designQuestion(sess, { brief, ctx: from, cat }) {
  const { ctx, state } = stickyPicks(sess, { brief, ctx: from, cat });
  const pool = candidatePool(brief, cat, ctx);
  const ask = !ctx.kept || Object.keys(pool).some((v) => !ctx.adopted[v]);
  return { ctx, state, pool, ask };
}

/** The ideas' own titles for designs the customer adopted and nobody was asked about. */
export function adoptedArt(ctx, pool) {
  const out = {};
  for (const v of Object.keys(pool)) {
    const item = ctx.reel.find((i) => i.reel_id === ctx.adopted[v]) || {};
    if (item.title) out[v] = { title: item.title, why: item.why };
  }
  return out;
}

/** What the director would be asked now, and its saved answer if there is one: { key, req, saved }. */
export function savedDirection(sess, { brief, ctx, cat, pool }) {
  const ph = sess.photo || {};
  const req = requirementsFrom(brief, ph.summary, cat, ctx);
  const key = directionKey(ph.photo_id ?? null, req, pool, ctx.kept);
  return { key, req, saved: getPath(sess, `art.${key}`) || null };
}

/** The answer this process already has for a question (kept in case saving it on the session failed), or null. */
export const answeredHere = (rt, sid, key) => rt.directedHere?.get(`${sid}:${key}`) ?? null;

const REMEMBER = 2000;
function remember(rt, flight, result) {
  rt.directedHere ||= new Map();
  rt.directedHere.set(flight, result);
  if (rt.directedHere.size > REMEMBER) rt.directedHere.delete(rt.directedHere.keys().next().value);
}

/** The director's answer for this session and pool, asked once and saved. null when there is nothing to ask it about (no
 *  Gemini, or no photo). It does not throw once there is a question: if the photo is gone or anything fails, the answer is
 *  "the solver's picks", kept like any other, so planning cannot ask forever or stop. Never call this while holding the
 *  session lock: it can take ART_DIRECTOR_TIMEOUT_S. */
export async function direct(rt, sid, sess, { brief, ctx, cat, pool, priority }) {
  const ph = sess.photo || {};
  if (!rt.gemini.enabled || !ph.photo_id) return null;
  const { key, req, saved } = savedDirection(sess, { brief, ctx, cat, pool });
  const known = saved || answeredHere(rt, sid, key);
  if (known) return known;
  rt.directing ||= new Map();
  const flight = `${sid}:${key}`;
  if (!rt.directing.has(flight)) {
    rt.directing.set(flight, (async () => {
      const solver = (why) => {
        log.warn('art_director_fallback %s: {"all":"%s"}', sid.slice(0, 8), why);
        return { picks: {}, art: {}, source: 'fallback', reasons: { all: why }, seconds: 0 };
      };
      let result;
      try {
        const orig = await rt.media.get(photoKeys(sid, ph.photo_id).orig);
        if (!orig) result = solver('no_photo');
        else {
          const photo = Buffer.from((await rt.vision.run('smallPhoto', { image: orig })).image);
          result = await directorPicks(rt, {
            sid, photo, summary: ph.summary, req, pool, cat, priority, timeoutS: envNum('ART_DIRECTOR_TIMEOUT_S', 9.3),
            kept: Object.values(ctx.kept || {}),
          });
        }
      } catch (e) {
        log.warn('art director %s: %s', sid.slice(0, 8), errMessage(e));
        result = solver('error');
      }
      remember(rt, flight, result);
      try { await rt.store.set(sid, { [`art.${key}`]: result }); } // a fallback is saved too: no retry on every save
      catch (e) { log.warn('art director %s: the answer could not be saved: %s', sid.slice(0, 8), errMessage(e)); }
      return result;
    })().finally(() => rt.directing.delete(flight)));
  }
  return rt.directing.get(flight);
}
