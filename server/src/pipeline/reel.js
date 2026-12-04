// The inspiration reel ("first ideas"). Its first four ideas are planned and rendered the moment the photo is uploaded,
// from the answers given so far (purpose and budget come first), so the user sees designs on their own building within
// seconds of the upload while they answer the rest. The reel is never re-planned behind the user's back: later answers
// shape the finals, and "More ideas" adds four at a time, planned from the whole brief and the reactions, on design moves
// not shown yet.
import { PRIORITY } from '../broker.js';
import { env } from '../config.js';
import { designContext, nicheFor, planReel, reelItems } from '../design.js';
import { StaleJob, isNoProvider } from '../errors.js';
import { NOOP_GEN, clientOf, designSummary } from '../genlog.js';
import { log } from '../log.js';
import { bflPriceUsd, geminiPriceUsd } from '../pricing.js';
import { compileReelPhotoPrompt, compileReelPrompt, promptVersion } from '../prompts.js';
import { RenderError } from '../providers/bfl.js';
import { errMessage, getPath, jsonable, now, pyRound, stableHash } from '../util.js';
import { lanczosResize, loadRgb, toJpeg } from '../vision/image.js';
import { REEL_MIN_SIDE, REEL_ROUND, MAX_REEL_ITEMS, loadPhotoInputs, photoCurrent, photoKeys } from './common.js';
import { renderOnPhoto } from './render.js';
import { VARIANTS } from '../config.js';

const WORK_SIDE = 1600;

/** What the page gets for one reel card (events and snapshot). */
export const reelPublic = (item) => Object.fromEntries(['reel_id', 'label', 'summary', 'style', 'style_label', 'swatches', 'move', 'round'].map((k) => [k, item[k] ?? null]));

/** reel_planned always carries the whole list (every round), so the page keeps cards it already shows. */
export async function emitReelPlanned(rt, sid, sess = null) {
  const items = reelItems(sess || (await rt.store.getSession(sid)) || {});
  await rt.emit(sid, 'reel_planned', { items: items.map(reelPublic) });
  return items;
}

/** Plan four more ideas after the ones already planned and render them. Returns the new items ([] when another request
 *  planned this round first). */
export async function addReelRound(rt, sid, current = null) {
  const sess = current || (await rt.store.getSession(sid));
  if (!sess) return [];
  const existing = reelItems(sess);
  const rnd = Math.floor(existing.length / REEL_ROUND) + 1;
  // Keyed on the ideas already planned, so two requests that saw the same reel plan one round between them, and a reel
  // trimmed back to its first round (a new photo) can grow again (trim clears these keys).
  const key = 'flags.reel_round.' + stableHash(existing.map((i) => i.reel_id)).slice(0, 12);
  if (existing.length >= MAX_REEL_ITEMS || !(await rt.store.claim(sid, key))) return [];
  try {
    const t = now();
    const brief = sess.brief || {};
    const cat = await rt.catalogue();
    const ctx = designContext(brief, cat, sess);
    const finals = VARIANTS.map((v) => getPath(sess, `finals.${v}.spec`));
    const taken = [...existing.map((i) => i.spec), ...finals.filter(Boolean)];
    const shown = [...existing.map((i) => i.move), ...finals.filter(Boolean).map((f) => f.move)];
    const items = planReel(brief, cat, ctx, taken, shown, `${sid}:${rnd}`);
    for (const i of items) { i.round = rnd; i.planned_at = now(); }
    const updates = Object.fromEntries(items.map((i) => [`reel.items.${i.reel_id}`, jsonable(i)]));
    updates['reel.order'] = [...existing.map((i) => i.reel_id), ...items.map((i) => i.reel_id)];
    updates['reel.rounds'] = rnd;
    await rt.store.set(sid, updates);
    log.info('reel %s: round %d planned in %ss: %s', sid.slice(0, 8), rnd, (now() - t).toFixed(2), items.map((i) => i.label).join('; '));
    // One read serves both the event and the renders (each store call is a network hop to a hosted MongoDB). The event
    // goes first: the page drops a reel_ready for a card it has not been told about.
    const s = (await rt.store.getSession(sid)) || {};
    await emitReelPlanned(rt, sid, s);
    await maybeRenderReel(rt, sid, s, !(s.photo || {}).photo_id);
    return items;
  } catch (e) {
    await rt.store.set(sid, { [key]: false }).catch(() => {}); // a failed plan must not lock the round out for good
    throw e;
  }
}

/** Plan the first round as soon as there is something to draw on: the uploaded photo, or (no photo) the start of the
 *  finals. Once planned it only renders what is missing (a new photo redraws the same ideas on it). */
export async function ensureReel(rt, sid) {
  const sess = await rt.store.getSession(sid);
  if (!sess) return;
  if (reelItems(sess).length) { await maybeRenderReel(rt, sid, sess, !(sess.photo || {}).photo_id); return; }
  const ph = sess.photo || {};
  if ((ph.photo_id && !['rejected', 'failed'].includes(ph.status)) || getPath(sess, 'flags.finals_started')) await addReelRound(rt, sid, sess);
}

/** A replaced photo redraws the reel. Only the first round is kept, so a new photo does not re-buy every idea of every
 *  "More ideas" round. The round claims are cleared too, or "More ideas" would silently do nothing afterwards. */
export async function trimReelToFirstRound(rt, sid) {
  const sess = (await rt.store.getSession(sid)) || {};
  const items = reelItems(sess);
  if (items.length <= REEL_ROUND) return;
  await rt.store.set(sid, { 'reel.order': items.slice(0, REEL_ROUND).map((i) => i.reel_id), 'reel.rounds': 1, 'flags.reel_round': {} });
  await emitReelPlanned(rt, sid);
}

/** With an image model available, the reel renders straight from the uploaded photo and does not wait for the photo read.
 *  Without one it waits for the read and shows the compositor's labelled draft. */
export const quickReelEnabled = (rt) => rt.bfl.enabled || rt.gemini.enabled;

/** Render every planned idea that has no image for the current photo yet, all at once (one job each, on the render
 *  queue). With no photo at all it renders text-only (forceText). */
export async function maybeRenderReel(rt, sid, sess, forceText = false) {
  const items = reelItems(sess || {});
  if (!sess || !items.length) return;
  const ph = sess.photo || {};
  const pid = ph.photo_id, status = ph.status;
  if (pid && !['rejected', 'failed'].includes(status) && quickReelEnabled(rt)) {
    if (status === 'ready') { // the read is done: render any image whose quick render failed on the compositor
      for (const item of items) {
        if (item.status === 'waiting' && item.waiting_for === pid && await rt.store.claim(sid, `flags.reel_fallback.${pid}.${item.reel_id}`)) {
          rt.dispatch('reel', sid, item.reel_id, true, pid, false);
        }
      }
    }
    // All claims at once (each is atomic on its own), so the fourth render does not wait for three store round trips.
    const won = await Promise.all(items.map((i) => rt.store.claim(sid, `flags.reel_for.${pid}.${i.reel_id}`)));
    const todo = items.filter((_, k) => won[k]).map((i) => i.reel_id);
    for (const rid of todo) rt.dispatch('reel', sid, rid, true, pid);
    if (todo.length) log.info('reel %s: %d image(s) sent to render in parallel', sid.slice(0, 8), todo.length);
    return;
  }
  const photoReady = status === 'ready';
  if (!(photoReady || forceText)) return;
  for (const item of items) {
    if (await rt.store.claim(sid, `flags.reel_draft.${photoReady ? pid : 'text'}.${item.reel_id}`)) {
      if (photoReady) rt.dispatch('reel', sid, item.reel_id, true, pid, false); // tagged with the photo, so the page can drop a stale image
      else rt.dispatch('reel', sid, item.reel_id, false);
    }
  }
}

/** BFL endpoints for the reel, in order: the full model, then klein as the fallback. */
export function reelModelPaths() {
  const out = [];
  for (const p of [env('BFL_REEL_PATH'), env('BFL_REEL_FALLBACK_PATH')]) if (p && !out.includes(p)) out.push(p);
  return out;
}

async function recode(raw) {
  const img = await loadRgb(raw, WORK_SIDE);
  return toJpeg(img.data, img.w, img.h, 88);
}

/** What renderReelFromPhoto returns when the photo or the idea went away while it waited for a render slot. */
export const STALE_REEL = Symbol('stale reel');

/** Broker options for one idea's provider call. `ctx` = { sid, rid, priority, isStale } (null outside a job: no queue identity).
 *  A fallback call (Klein after the full model, Gemini after BFL) is a retry, so it is never later than PRIORITY.SOON. */
const reelQueue = (ctx, g, lane, estUsd, retry) => ({
  lane, sid: ctx?.sid ?? '', kind: 'reel', item: ctx?.rid ?? null, priority: retry ? Math.min(ctx?.priority ?? PRIORITY.SOON, PRIORITY.SOON) : (ctx?.priority ?? PRIORITY.SOON),
  stale: ctx?.isStale ?? null, estUsd, g, meta: {},
});

/** An image model edits the uploaded photo directly: no masks or layout draft, so it needs no photo read. Returns a JPEG,
 *  null when every provider fails (the caller then falls back), or STALE_REEL when the idea is no longer wanted. A render
 *  that ran out of budget or patience (session_budget, lane_timeout) does not try another model: that would be the same
 *  lane, or a different look chosen only because we were busy. */
export async function renderReelFromPhoto(rt, origBytes, spec, cat, tag, brief, g = NOOP_GEN, ctx = null) {
  const version = promptVersion();
  const prompt = compileReelPhotoPrompt(spec, cat, brief, { version });
  g.setPrompt(prompt, version);
  let photo = await loadRgb(origBytes, WORK_SIDE);
  if (Math.max(photo.h, photo.w) < REEL_MIN_SIDE) { // small uploads are enlarged first
    const k = REEL_MIN_SIDE / Math.max(photo.h, photo.w);
    const nw = pyRound(photo.w * k), nh = pyRound(photo.h * k);
    photo = { data: await lanczosResize(photo.data, photo.w, photo.h, 3, nw, nh), w: nw, h: nh, c: 3 };
  }
  const ref = await toJpeg(photo.data, photo.w, photo.h, 92);
  let noProvider = false;
  if (rt.bfl.enabled) {
    const paths = reelModelPaths();
    for (let i = 0; i < paths.length; i++) {
      const path = paths[i];
      const t = now();
      const q = reelQueue(ctx, g, 'bfl', bflPriceUsd(path, env('REEL_RESOLUTION')), i > 0);
      try {
        const raw = await rt.viaBroker(q, (m) => rt.bfl.generate(path, prompt, [ref], env('REEL_RESOLUTION'), 'auto', 300, `reel ${tag}`, m));
        const out = await recode(raw);
        g.call({ provider: 'bfl', model: path, seconds: q.meta.run_s ?? now() - t, wait_s: q.meta.wait_s, usd: q.meta.usd_est });
        log.info('reel %s: rendered on %s in %ss', tag, path, (q.meta.run_s ?? now() - t).toFixed(1));
        return out;
      } catch (e) {
        if (e instanceof StaleJob) return STALE_REEL;
        g.call({ provider: 'bfl', model: path, seconds: q.meta.run_s ?? now() - t, outcome: e instanceof RenderError ? e.code : 'provider_error', note: errMessage(e), wait_s: q.meta.wait_s, usd: q.meta.usd_est });
        log.warn('reel %s: render %s on %s after %ss: %s', tag, e instanceof RenderError ? 'failed' : 'error', path, (q.meta.run_s ?? now() - t).toFixed(1), errMessage(e));
        if (isNoProvider(e)) { noProvider = true; break; }
      }
    }
  }
  if (rt.gemini.enabled && !noProvider) {
    const t = now();
    const q = reelQueue(ctx, g, 'gemini', geminiPriceUsd('image'), rt.bfl.enabled);
    const took = () => q.meta.run_s ?? now() - t;
    try {
      const raw = await rt.viaBroker(q, (m) => rt.gemini.editImage(prompt, [ref], undefined, m));
      if (raw) { const out = await recode(raw); g.call({ provider: 'gemini', model: rt.gemini.imageModel, seconds: took(), wait_s: q.meta.wait_s, usd: q.meta.usd_est }); log.info('reel %s: rendered on Gemini in %ss', tag, took().toFixed(1)); return out; }
      g.call({ provider: 'gemini', model: rt.gemini.imageModel, seconds: took(), outcome: 'gemini_empty', wait_s: q.meta.wait_s, usd: q.meta.usd_est });
    } catch (e) {
      if (e instanceof StaleJob) return STALE_REEL;
      g.call({ provider: 'gemini', model: rt.gemini.imageModel, seconds: took(), outcome: e instanceof RenderError ? e.code : 'provider_error', note: errMessage(e), wait_s: q.meta.wait_s, usd: q.meta.usd_est });
      log.warn('reel %s: render on Gemini failed after %ss: %s', tag, took().toFixed(1), errMessage(e));
    }
  }
  return null;
}

export const reelJob = {
  session: (sid) => sid,
  quiet: true, // a failed idea ends with reel_failed, not a server_error toast
  async run(rt, sid, rid, usePhoto, pid = null, quick = true) {
    const sess = await rt.store.getSession(sid);
    const item = getPath(sess || {}, `reel.items.${rid}`);
    if (!item) return;
    if (pid && !photoCurrent(sess, pid)) return; // a newer photo replaced this one, or it was rejected
    // One record in the generation log (admin panel) per run. The fallback run further down is its own record.
    await rt.genlog.track({ kind: 'reel', sid, item: rid }, (g) => renderReel(rt, g, { sid, rid, usePhoto, pid, quick, sess, item }));
  },
  async fail(rt, e, sid, rid) {
    await rt.store.set(sid, { [`reel.items.${rid}.status`]: 'failed' });
    await rt.emit(sid, 'reel_failed', { reel_id: rid });
  },
};

async function renderReel(rt, g, { sid, rid, usePhoto, pid, quick, sess, item }) {
  const brief = sess.brief || {};
  const spec = item.spec;
  const cat = await rt.catalogue();
  const key = `s/${sid}/reel/${rid}` + (pid ? `-${pid}` : '') + '.jpg';
  const tag = `${sid.slice(0, 8)} ${spec.variant || ''} ${rid.slice(-6)}`;
  const t0 = now();
  await g.start({
    door: sess.door ?? null, ...clientOf(sess), label: item.label || spec.label || 'Inspiration idea', style: item.style ?? spec.variant ?? null, design: designSummary(spec),
    reel_id: rid, round: item.round ?? null, photo_id: pid, queued_at: item.planned_at ? Number(item.planned_at) : undefined,
    resolution: env('REEL_RESOLUTION'), mode: pid && quick ? 'photo edit' : pid ? 'layout compositor' : 'text only',
  });
  let preview = true;
  let out = null;
  // Render order (the render broker): the first idea of round 1 is a visitor's first look, the rest of round 1 come next,
  // and "More ideas" rounds wait behind the finals. Read-only check run when a slot is picked: the photo is still the current
  // one and the idea is still in the reel.
  const order = ((sess.reel || {}).order) || [];
  const priority = Number(item.round) > 1 ? PRIORITY.MORE : order[0] === rid ? PRIORITY.FIRST : PRIORITY.SOON;
  const isStale = async () => {
    const s = await rt.store.getSession(sid);
    return !s || (pid ? !photoCurrent(s, pid) : false) || !(((s.reel || {}).order) || []).includes(rid);
  };
  const ctx = { sid, rid, priority, isStale };
  if (pid && quick) {
    const data = await rt.media.get(photoKeys(sid, pid).orig);
    if (data) { out = await renderReelFromPhoto(rt, data, spec, cat, tag, brief, g, ctx); preview = out === null; }
    if (out === STALE_REEL) { await g.drop('the photo was replaced, or the ideas were re-planned, while this idea waited for a render slot'); return; }
    if (out === null) {
      // Every image model failed. Park the item; when the photo read finishes, maybeRenderReel renders it on the
      // compositor path. Mark first, then look, so the read cannot slip between the two.
      await g.finish('failed', { note: 'every image model failed on the quick render; the idea is redrawn after the photo read' });
      await rt.store.set(sid, { [`reel.items.${rid}.status`]: 'waiting', [`reel.items.${rid}.waiting_for`]: pid });
      const s2 = await rt.store.getSession(sid);
      if (photoCurrent(s2, pid) && (s2.photo || {}).status === 'ready' && await rt.store.claim(sid, `flags.reel_fallback.${pid}.${rid}`)) {
        await reelJob.run(rt, sid, rid, true, pid, false);
      }
      return;
    }
  }
  if (pid && !quick) sess = await rt.store.getSession(sid);
  if (usePhoto && out === null) {
    const inputs = await loadPhotoInputs(rt, sess, brief);
    if (inputs) {
      const lean = { scope: { mode: 'all' }, existing_windows: 'keep', makeover: 'replace' };
      const paths = reelModelPaths();
      const opts = { sess, inputs, brief: lean, spec, resolution: env('REEL_RESOLUTION'), maxAttempts: 1, strictChecks: false, tag: `reel ${tag}`, g,
        priority, isStale, kind: 'reel', item: rid };
      let res = await renderOnPhoto(rt, { ...opts, path: paths[0] });
      if (res.preview && rt.bfl.enabled && res.reasons.includes('bfl_rejected') && paths.length > 1) res = await renderOnPhoto(rt, { ...opts, path: paths[1], priority: Math.min(priority, PRIORITY.SOON) });
      if (res.stale) { await g.drop('the photo was replaced, or the ideas were re-planned, while this idea waited for a render slot'); return; }
      out = res.display; preview = res.preview;
      if (preview) log.info('reel %s kept as preview after %d attempt(s): %s', rid, res.attempts || 0, res.reasons.join(', ') || 'no render');
    }
  }
  if (out === null) {
    const [, niche] = nicheFor(brief);
    const floors = Math.trunc(Number((sess.photo || {}).floors) || niche.floors);
    const prompt = compileReelPrompt(spec, cat, niche, floors, brief);
    g.setPrompt(prompt);
    let raw = null, noProvider = false;
    if (rt.bfl.enabled) {
      const paths = reelModelPaths();
      for (let i = 0; i < paths.length && !raw; i++) {
        const path = paths[i];
        const t = now();
        const q = reelQueue(ctx, g, 'bfl', bflPriceUsd(path, env('REEL_RESOLUTION')), i > 0);
        try {
          raw = await rt.viaBroker(q, (m) => rt.bfl.generate(path, prompt, [], env('REEL_RESOLUTION'), '4:3', 300, '', m));
          g.call({ provider: 'bfl', model: path, seconds: q.meta.run_s ?? now() - t, wait_s: q.meta.wait_s, usd: q.meta.usd_est });
        } catch (e) {
          if (e instanceof StaleJob) { await g.drop('the photo was replaced, or the ideas were re-planned, while this idea waited for a render slot'); return; }
          g.call({ provider: 'bfl', model: path, seconds: q.meta.run_s ?? now() - t, outcome: e instanceof RenderError ? e.code : 'provider_error', note: errMessage(e), wait_s: q.meta.wait_s, usd: q.meta.usd_est });
          log.warn('reel text render failed on %s: %s', path, errMessage(e));
          if (isNoProvider(e)) { noProvider = true; break; }
        }
      }
    }
    if (!raw && rt.gemini.enabled && !noProvider) {
      const t = now();
      const q = reelQueue(ctx, g, 'gemini', geminiPriceUsd('image'), rt.bfl.enabled);
      try {
        raw = await rt.viaBroker(q, (m) => rt.gemini.editImage(prompt, [], undefined, m));
        g.call({ provider: 'gemini', model: rt.gemini.imageModel, seconds: q.meta.run_s ?? now() - t, outcome: raw ? 'ok' : 'gemini_empty', wait_s: q.meta.wait_s, usd: q.meta.usd_est });
      } catch (e) {
        if (e instanceof StaleJob) { await g.drop('the photo was replaced, or the ideas were re-planned, while this idea waited for a render slot'); return; }
        g.call({ provider: 'gemini', model: rt.gemini.imageModel, seconds: q.meta.run_s ?? now() - t, outcome: e instanceof RenderError ? e.code : 'provider_error', note: errMessage(e), wait_s: q.meta.wait_s, usd: q.meta.usd_est });
      }
    }
    if (raw) { out = await recode(raw); preview = false; }
    else out = Buffer.from((await rt.vision.run('syntheticDraft', { floors, spec, cat })).display);
  }
  const now2 = await rt.store.getSession(sid);
  if (pid && !photoCurrent(now2, pid)) { await g.drop('the photo was replaced while this idea rendered'); return; }
  if (!(((now2 || {}).reel || {}).order || []).includes(rid)) {
    log.info('reel %s: the reel was re-planned while this image rendered; dropped', tag);
    await g.drop('the ideas were re-planned while this one rendered');
    return;
  }
  log.info('reel %s: %s in %ss', tag, preview ? 'preview' : 'ready', (now() - t0).toFixed(1));
  await rt.media.put(key, out);
  await rt.store.set(sid, {
    [`reel.items.${rid}.status`]: 'ready', [`reel.items.${rid}.url_mediakey`]: key,
    [`reel.items.${rid}.preview`]: preview, [`reel.items.${rid}.photo_id`]: pid,
  });
  // Logged BEFORE the page is told, so the first delivery and the first download find their record.
  await g.finish(preview ? 'preview' : 'ready', { media_key: key, preview, provider: preview ? 'layout draft' : undefined });
  await rt.emit(sid, 'reel_ready', { reel_id: rid, url_mediakey: key, preview, photo_id: pid });
  if (pid && ((await rt.store.getSession(sid)) || {}).photo?.status === 'rejected') {
    // The read rejected the photo between the check above and the save: withdraw this image too.
    await rt.store.set(sid, { [`reel.items.${rid}.status`]: 'queued', [`reel.items.${rid}.url_mediakey`]: '', [`reel.items.${rid}.photo_id`]: null });
  }
}
