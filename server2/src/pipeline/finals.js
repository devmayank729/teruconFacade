// The four final designs: planning, queueing, rendering, the measured estimate, HD download and the CRM hand-off.
import { PRIORITY } from '../broker.js';
import { Chain, draw, planChain } from '../chain.js';
import { VARIANTS, VARIANT_LABEL, env, envOn } from '../config.js';
import { clientLines, planFinals, reelItems } from '../design.js';
import { Trace } from '../flow.js';
import { log } from '../log.js';
import { clientOf, designSummary } from '../genlog.js';
import { planContext } from '../requirements.js';
import { errMessage, getPath, jsonable, now, retry, stableHash } from '../util.js';
import { BUSY_FINAL, HD_MIN_SIDE, loadPhotoInputs, photoKeys } from './common.js';
import { maybeRenderReel } from './reel.js';
import { adoptedArt, answeredHere, designQuestion, savedDirection } from './director.js';
import { renderOnPhoto } from './render.js';
import { composeSign, drawSign, finalReadyPayload, signHashFor, cleanSign, signUpdates } from './sign.js';
import { signMode } from './signai.js';

const obj = (x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : {});

export function planHashFor(spec, brief, sess) {
  const scope = obj(brief.scope);
  const fl = brief.floors;
  // The user's own words and dislikes are in the prompt, so changing them re-renders the design.
  return stableHash({
    spec: Object.fromEntries(['slots', 'zones', 'glass', 'layout', 'makeover', 'existing_windows', 'move'].map((k) => [k, spec[k] ?? null])),
    ...(spec.keep_walls ? { keep_walls: true } : {}),
    wishes: clientLines(brief),
    photo: (sess.photo || {}).photo_id ?? null, mask: scope.mask_id ?? null,
    scope: [scope.mode ?? null, scope.floors ?? null, scope.zones ?? null],
    remove: (Array.isArray(brief.remove) ? brief.remove : []).map(String).sort(),
    width: brief.width_m ?? null, floors: (fl !== null && typeof fl === 'object' ? fl.value : fl) ?? null,
  });
}

/** Plan the four finals; queue only the variants whose plan changed. Returns those variants. Everything that reads the
 *  session and then writes it runs under the session's lock: the PATCH that starts the finals, the photo read that
 *  finishes and the reference read all call this, and two of them seeing the same "waiting" state used to queue (and
 *  bill) the same render twice. */
export const queueFinals = (rt, sid, force = false) => rt.lock(sid, () => queueFinalsLocked(rt, sid, force));

/** As queueFinals, for a caller that already holds the session lock. */
export async function queueFinalsLocked(rt, sid, force = false) {
  const sess = await rt.store.getSession(sid);
  if (!sess) return [];
  const brief = sess.brief || {};
  const cat = await rt.catalogue();
  let specs, pickState = null;
  try {
    let ctx = planContext(brief, cat, sess, envOn('STRICT_SYSTEMS'));
    // ART_DIRECTOR: its choice is asked for outside this session lock (the 'direct' job queues the designs afterwards).
    // Designs it already chose stay unless they became invalid (sticky picks, director.js).
    if (envOn('ART_DIRECTOR') && rt.gemini.enabled && (sess.photo || {}).photo_id) {
      const question = designQuestion(sess, { brief, ctx, cat });
      ctx = question.ctx;
      pickState = question.state;
      let saved = { picks: {}, art: adoptedArt(ctx, question.pool) };
      if (question.ask) {
        const asked = savedDirection(sess, { brief, ctx, cat, pool: question.pool });
        saved = asked.saved || answeredHere(rt, sid, asked.key);
        // Nothing is queued yet: the marker tells a caller that the designs will follow.
        if (!saved) { rt.dispatch('direct', sid, 'finals'); return Object.assign([], { directing: true }); }
      }
      ctx.picks = saved.picks;
      ctx.art = saved.art;
    }
    specs = planFinals(brief, cat, ctx);
  } catch (e) {
    log.error('final %s: planning failed: %s', sid.slice(0, 8), errMessage(e));
    await rt.emit(sid, 'server_error', { code: 'plan_failed', text: 'We could not plan the designs from the current catalogue. Please try again later.', retryable: true });
    return [];
  }
  if (pickState && stableHash(pickState) !== stableHash(sess.pick_state ?? null)) await rt.store.set(sid, { pick_state: pickState });
  const photoReady = (sess.photo || {}).status === 'ready';
  const changed = [], updates = {};
  const hashes = Object.fromEntries(Object.entries(specs).map(([v, spec]) => [v, planHashFor(spec, brief, sess)]));
  for (const [v, spec] of Object.entries(specs)) {
    const h = hashes[v];
    const cur = (sess.finals || {})[v] || {};
    if (force || cur.plan_hash !== h || [undefined, null, 'failed', 'waiting'].includes(cur.status)) {
      changed.push(v);
      updates[`finals.${v}`] = {
        status: photoReady ? 'queued' : 'waiting', attempt: 0, plan_hash: h, spec: jsonable(spec), products: spec.products,
        preview: false, url_mediakey: cur.url_mediakey || '', queued_at: now(),
      };
      if (cur.plan_hash && cur.plan_hash !== h && BUSY_FINAL.includes(cur.status)) log.info('final %s %s: plan changed while %s, restarting', sid.slice(0, 8), v, cur.status);
    }
  }
  if (!changed.length) return [];
  await rt.store.set(sid, updates);
  if (!photoReady) {
    if (!(sess.photo || {}).photo_id) await maybeRenderReel(rt, sid, sess, true);
    return changed;
  }
  for (const v of changed) {
    await rt.emit(sid, 'final_status', { variant: v, status: 'queued', attempt: 0 });
    rt.dispatch('final', sid, v, updates[`finals.${v}`].plan_hash);
  }
  rt.dispatch('estimate', sid, stableHash(VARIANTS.map((v) => hashes[v] ?? null)));
  return changed;
}

export const finalJob = {
  session: (sid) => sid,
  quiet: true,
  async run(rt, sid, variant, planHash) {
    const t0 = now();
    const sess = await rt.store.getSession(sid);
    const cur = getPath(sess || {}, `finals.${variant}`) || {};
    if (cur.plan_hash !== planHash) return;
    // Everything below is one record in the generation log (admin panel): which design, how long, was the visitor there.
    await rt.genlog.track({ kind: 'final', sid, item: variant }, (g) => renderFinal(rt, g, { sid, variant, planHash, sess, cur, t0 }));
  },
  /** A render that threw: say so (and let the next brief change or the page's retry queue it again). */
  async fail(rt, e, sid, variant, planHash) {
    const s = await rt.store.getSession(sid);
    if (getPath(s || {}, `finals.${variant}.plan_hash`) !== planHash) return;
    await rt.store.set(sid, { [`finals.${variant}.status`]: 'failed' });
    await rt.emit(sid, 'final_status', { variant, status: 'failed', attempt: getPath(s, `finals.${variant}.attempt`) || 0 });
    await rt.emit(sid, 'server_error', { code: 'render_failed', text: `The ${VARIANT_LABEL[variant]} design could not be rendered. Change an answer to try again.`, retryable: true });
  },
};

/** One final design: render, check, store, announce. `g` records it in the generation log. */
async function renderFinal(rt, g, { sid, variant, planHash, sess, cur, t0 }) {
  const tag = `final ${sid.slice(0, 8)} ${variant}`;
  if (cur.queued_at) log.info('%s: started %ss after it was queued', tag, (t0 - Number(cur.queued_at)).toFixed(1));
  const brief = sess.brief || {};
  const inputs = await loadPhotoInputs(rt, sess, brief);
  if (!inputs) { await rt.store.set(sid, { [`finals.${variant}.status`]: 'waiting' }); return; }
  const spec = cur.spec;
  await g.start({
    door: sess.door ?? null, ...clientOf(sess), label: `${VARIANT_LABEL[variant]} design`, style: variant, design: designSummary(spec),
    photo_id: (sess.photo || {}).photo_id ?? null, plan_hash: planHash, queued_at: cur.queued_at ? Number(cur.queued_at) : undefined,
    resolution: env('FINAL_RESOLUTION'), scope: (brief.scope && brief.scope.mode) || null,
  });
  const hook = async (status, attempt) => {
    const s = await rt.store.getSession(sid);
    if (getPath(s || {}, `finals.${variant}.plan_hash`) !== planHash) return false;
    await rt.store.set(sid, { [`finals.${variant}.status`]: status, [`finals.${variant}.attempt`]: attempt });
    await rt.emit(sid, 'final_status', { variant, status, attempt });
    return true;
  };
  // Render order (the render broker): finals come after the first ideas, unless the visitor has no ideas to look at while they
  // wait (no photo): then the first final is their first look. `isStale` is the read-only twin of `hook`'s plan check.
  const firstFinal = reelItems(sess).length === 0 && VARIANTS.find((v) => BUSY_FINAL.includes(getPath(sess, `finals.${v}.status`))) === variant;
  const isStale = async () => getPath((await rt.store.getSession(sid)) || {}, `finals.${variant}.plan_hash`) !== planHash;
  const res = await renderOnPhoto(rt, {
    sess, inputs, brief, spec, path: env('BFL_FINAL_PATH'), resolution: env('FINAL_RESOLUTION'), hook,
    stepResolution: { wavespeed: env('WAVESPEED_FINAL_RESOLUTION') },
    maxAttempts: (Number.parseInt(env('MAX_RETRIES'), 10) || 0) + 1, tag, g,
    priority: firstFinal ? PRIORITY.FIRST : PRIORITY.FINAL, isStale, kind: 'final', item: variant, subject: `${VARIANT_LABEL[variant]} design`,
  });
  if (res.stale) { await g.drop('the design changed while it was rendering'); return; }
  const s = await rt.store.getSession(sid);
  if (getPath(s || {}, `finals.${variant}.plan_hash`) !== planHash) { await g.drop('the design changed while it was rendering'); return; }
  const key = `s/${sid}/final/${variant}-${planHash}.jpg`;
  const fullKey = `s/${sid}/hd/${variant}-${planHash}.jpg`;
  const maskKey = key.replace('.jpg', '-mask.png');
  // The page shows a display copy (a 4 MP JPEG is ~2 MB, slow on mobile data); the full canvas is the HD file.
  // These two are the clean design (the plate): the building-name sign is drawn on copies of them (pipeline/sign.js),
  // so a new name or colour redraws the sign without a new render.
  await rt.media.put(key, res.display);
  const hasFull = !res.preview && !!res.full && Math.max(res.W, res.H) >= HD_MIN_SIDE;
  if (res.full) await rt.media.put(fullKey, res.full);
  await rt.media.put(maskKey, res.alphaPng); // before the status flips: nothing may point at a file that is not there yet
  const plate = { plate_key: key, plate_full_key: res.full ? fullKey : '', has_full: hasFull };
  // SIGN_MODE=ai: the image model takes about half a minute, so the design is shown now, clean, and the sign job adds the sign
  // and sends final_ready again; the compositor (compose) is quick enough to draw it before the first final_ready, as before
  const drawn = signMode(rt) === 'ai' && cleanSign(s.brief || {}) ? { hash: null, result: null, pending: true }
    : await drawSign(rt, s, variant, { full: res.full || res.display, shown: res.display });
  const signU = await signUpdates(rt, sid, variant, planHash, plate, drawn);
  const status = res.preview ? 'preview' : 'ready';
  await rt.store.set(sid, {
    [`finals.${variant}.status`]: status, [`finals.${variant}.url_mediakey`]: key,
    [`finals.${variant}.full_mediakey`]: hasFull ? fullKey : '', [`finals.${variant}.preview`]: res.preview,
    [`finals.${variant}.metrics`]: jsonable(res.metrics), [`finals.${variant}.reasons`]: res.reasons.slice(0, 12),
    [`finals.${variant}.alpha_key`]: maskKey, [`finals.${variant}.plate_key`]: plate.plate_key,
    [`finals.${variant}.plate_full_key`]: plate.plate_full_key, [`finals.${variant}.hd_mediakey`]: '', ...signU,
  });
  const shownKey = signU[`finals.${variant}.url_mediakey`] || key;
  // Logged BEFORE the page is told, so the first delivery and the first download find their record.
  await g.finish(status, {
    media_key: shownKey, preview: res.preview, provider: res.preview ? 'layout draft' : undefined, attempts: res.attempts || 0,
    reasons: res.reasons.slice(0, 12), warnings: res.metrics.warnings || [], alignment: res.metrics.alignment ?? null, size: [res.W, res.H],
    ...(res.resolution ? { resolution: res.resolution } : {}),
  });
  await rt.emit(sid, 'final_status', { variant, status, attempt: res.attempts || 0 });
  await rt.emit(sid, 'final_ready', finalReadyPayload(variant, { spec, products: spec.products, preview: res.preview, url_mediakey: shownKey, sign: signU[`finals.${variant}.sign`] }));
  log.info('%s: %s in %ss%s, %d attempt(s), warnings: %s%s', tag, status, (now() - t0).toFixed(1),
    cur.queued_at ? `, ${(now() - Number(cur.queued_at)).toFixed(1)}s after queueing` : '', res.attempts || 0,
    (res.metrics.warnings || []).join(', ') || 'none',
    drawn.pending ? ', sign: the image model adds it next' : drawn.result ? `, sign ${drawn.result.applied ? 'drawn' : `not drawn (${drawn.result.reason})`} in ${drawn.result.ms ?? '?'} ms` : '');
  // the name or its look changed while this design was finishing: redraw the sign on it (the job checks)
  const latest = await rt.store.getSession(sid);
  if (signHashFor(cleanSign(latest?.brief || {}), latest || {}, latest?.brief || {}) !== drawn.hash) rt.dispatch('sign', sid, variant);
}

export const estimateJob = {
  session: (sid) => sid,
  async run(rt, sid, stamp) {
    const sess = await rt.store.getSession(sid);
    const brief = (sess || {}).brief || {};
    const inputs = await loadPhotoInputs(rt, sess, brief);
    if (!inputs) return;
    const cat = await rt.catalogue();
    const specs = Object.fromEntries(VARIANTS.map((v) => [v, getPath(sess, `finals.${v}.spec`) ?? null]));
    const est = await rt.vision.run('estimate', { ...inputs, specs, cat });
    const s2 = await rt.store.getSession(sid);
    if (stableHash(VARIANTS.map((v) => getPath(s2 || {}, `finals.${v}.plan_hash`) ?? null)) !== stamp) return;
    await rt.store.set(sid, { estimate: jsonable(est) });
    await rt.emit(sid, 'estimate_ready', est);
  },
};

export const hdJob = {
  session: (sid) => sid,
  async run(rt, sid, variant) {
    await rt.genlog.track({ kind: 'hd', sid, item: variant }, (g) => renderHd(rt, g, sid, variant));
  },
};

async function renderHd(rt, g, sid, variant) {
  const sess = await rt.store.getSession(sid);
  const fin = getPath(sess || {}, `finals.${variant}`) || {};
  if (!['ready', 'preview'].includes(fin.status) || !fin.url_mediakey) {
    await rt.emit(sid, 'server_error', { code: 'hd_not_ready', text: 'This design is not ready yet.', retryable: true });
    return;
  }
  await g.start({
    door: sess.door ?? null, ...clientOf(sess), label: `${VARIANT_LABEL[variant]} HD download`, style: variant, design: designSummary(fin.spec),
    photo_id: (sess.photo || {}).photo_id ?? null, plan_hash: fin.plan_hash ?? null, resolution: env('HD_RESOLUTION'),
  });
  if (!fin.preview && fin.full_mediakey && await rt.media.stat(fin.full_mediakey)) {
    // Finals are rendered at full resolution already: the download is that render, at once, with no second render
    // (which took another minute and could drift from the design the user picked).
    await rt.store.set(sid, { [`finals.${variant}.hd_mediakey`]: fin.full_mediakey });
    await g.finish('ready', { media_key: fin.full_mediakey, provider: 'stored full-size render', attempts: 0 });
    await rt.emit(sid, 'hd_ready', { variant, url_mediakey: fin.full_mediakey });
    return;
  }
  const [finalJpeg, origJpeg] = await Promise.all([rt.media.get(fin.plate_key || fin.url_mediakey), rt.media.get(photoKeys(sid, sess.photo.photo_id).orig)]);
  if (!finalJpeg || !origJpeg) throw new Error('the design or the photo is missing from storage');
  const maskPng = fin.alpha_key ? await rt.media.get(fin.alpha_key) : null;
  let gen = null;
  // The same fallback chain as the designs (BFL FLUX 3.1 Quality, fal.ai, Klein), but never Gemini: the download must reproduce the design
  // the visitor picked, and a model that redraws it would hand them a different picture. With no step available the upscale below is the answer.
  const steps = planChain(rt, { kind: 'hd', path: env('BFL_FINAL_PATH'), resolution: env('HD_RESOLUTION'), hasRefs: true });
  if (!fin.preview && steps.some((s) => s.enabled)) {
    const trace = new Trace(`hd ${sid.slice(0, 8)} ${variant}`);
    try {
      const prep = await rt.vision.run('hdPrepare', { finalJpeg, origJpeg });
      const prompt = 'Reproduce image 1 at higher resolution with crisp, realistic material detail. Change nothing: same layout, '
        + 'colours, joints, glass, perspective and lighting. Image 2 is the original photo for the unchanged surroundings. No text or logos.';
      g.setPrompt(prompt);
      const refs = [Buffer.from(prep.upJpeg), Buffer.from(prep.origJpeg2)];
      const chain = new Chain(steps, trace);
      const subject = `${VARIANT_LABEL[variant]} HD download`;
      trace.start(`${subject}: ${env('HD_RESOLUTION')} copy; chain: ${steps.map((x) => x.label).join(' → ')}`);
      for (const step of steps) {
        if (!chain.usable(step)) continue;
        // A download waits behind everything else (the lowest priority a visitor can trigger); if it waits too long or the session's
        // render budget is used up, the upscale below is the answer.
        const r = await draw(rt, step, { prompt, refs, tag: `hd ${sid.slice(0, 8)} ${variant}`, aspect: 'auto', q: { sid, priority: PRIORITY.HD, kind: 'hd', item: variant }, g, trace, subject, patience: chain.patience(step) });
        if (r.raw) { gen = r.raw; break; }
        chain.failed(step, r.error);
        if (chain.stops(step, r.error)) break;
      }
      if (!gen) chain.exhausted();
      trace.end(gen ? 'full-size copy drawn' : 'no provider drew it: the upscaled copy is used');
    } catch (e) {
      log.warn('hd render failed, using upscale: %s', errMessage(e));
      gen = null;
    }
  }
  const res = await rt.vision.run('hdCompose', { finalJpeg, origJpeg, maskPng, gen });
  // the sign is drawn on the HD design itself (the redraw prompt asks for no text, and an upscaled sign would be soft)
  let hdJpeg = Buffer.from(res.jpeg), signTag = '';
  if (fin.plate_key && fin.sign?.applied) {
    if (fin.sign_ai?.edit_key) {
      // the image model's sign: the same picture blended again at this size (no new call, so the same letters)
      const edit = await rt.media.get(fin.sign_ai.edit_key);
      const out = edit ? await rt.vision.run('signBlend', { fullJpeg: hdJpeg, editJpeg: edit, box: fin.sign_ai.box, corners: fin.sign_ai.corners }) : null;
      if (out?.full) { hdJpeg = Buffer.from(out.full); signTag = `-s${String(fin.sign.hash).slice(0, 10)}`; }
    } else {
      const drawn = await composeSign(rt, sess, variant, hdJpeg);
      if (drawn.full) { hdJpeg = Buffer.from(drawn.full); signTag = `-s${String(drawn.hash).slice(0, 10)}`; }
    }
  }
  const key = `s/${sid}/hd/${variant}-${fin.plan_hash || 'x'}${signTag}-up.jpg`;
  await rt.media.put(key, hdJpeg);
  await rt.store.set(sid, { [`finals.${variant}.hd_mediakey`]: key });
  await g.finish('ready', { media_key: key, provider: gen ? undefined : 'upscale (no image model)' });
  await rt.emit(sid, 'hd_ready', { variant, url_mediakey: key });
}

export const crmJob = {
  async run(rt, qid, payload) {
    const url = env('CRM_WEBHOOK_URL');
    if (!url) return;
    try {
      await retry(async () => {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
        if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
      }, { tries: 3, baseMs: 2000, shouldRetry: (e) => !e.status || e.status >= 500 || e.status === 429 });
    } catch (e) { log.warn('CRM webhook for %s failed: %s', qid, errMessage(e)); }
  },
};
