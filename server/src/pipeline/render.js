// Render one design on the user's photo at full resolution, lock the scope, check, retry.
import { catalogueProducts } from '../catalogue.js';
import { PRIORITY } from '../broker.js';
import { envOn } from '../config.js';
import { StaleJob, isNoProvider } from '../errors.js';
import { log } from '../log.js';
import { scopedFor } from '../requirements.js';
import { bflPriceUsd, geminiPriceUsd } from '../pricing.js';
import { allowedChanges, compileFinalPrompt, promptVersion } from '../prompts.js';
import { checkReasons, runCheck } from './check.js';
import { RenderError } from '../providers/bfl.js';
import { errMessage, now, pyRound } from '../util.js';
import { NOOP_GEN } from '../genlog.js';
import { MAX_SWATCHES, photoKeys } from './common.js';

export const THRESHOLDS = { ncc_min: 0.35, delta_e_max: 10.0, grid_overlap_min: 0.3 };
// Only these force a re-render (a whole new image). Colour and glazing-grid findings are warnings in the metrics.
// `structure_added` (added floors, balconies or openings) is only ever found by the check of FINAL_STRUCTURE_CHECK / REEL_CHECK.
export const HARD_REASONS = ['geometry_drift', 'lettering', 'structure_added'];
export const isHardReason = (r) => HARD_REASONS.includes(r);

const ms = (t) => (now() - t).toFixed(1);

/** { stale: true } when the plan changed under the render; otherwise
 *  { preview, attempts, metrics, reasons, display, full|null, alphaPng, W, H } (display = the 1600 px JPEG the page shows,
 *  full = the whole canvas as a JPEG, only for a real render). `hook(status, attempt)` is the page's status write; it runs when a
 *  provider slot is taken (with the render broker on, not while the job waits in line) and may return false to drop the job.
 *  With the broker: `priority` is the first attempt's (later attempts are PRIORITY.SOON, so a retry does not go to the back of
 *  the line), `isStale()` is a read-only "the plan changed" check run when a slot is picked, and `kind`/`item` name the job for
 *  the page's queue notice. Out of render budget or out of waiting patience (`session_budget`, `lane_timeout`) the render
 *  stops spending and ends as the labelled layout draft.
 *  `edit` = { limitS, priority, rejectRetry } asks the one check call of Phase 5 (text AND invented structure) instead of the
 *  lettering check. With `rejectRetry` (reel ideas) a hit gets exactly one more try on the same model, with the stricter
 *  prompt; if that gives no clean image the result is { rejected: true } and no layout draft. An image shown without an answer
 *  (Gemini down or slow) is marked `unchecked`.
 *  `onAttempt({ n, ok, reasons, check, display })` sees every drawn attempt, rejected ones included (the comparison script). */
export async function renderOnPhoto(rt, o) {
  // `inputs.brief` builds the photo context (the user's width, floors and painted mask); `brief` decides the render zone and
  // the prompt (a reel idea renders with a lean brief that always covers the whole front).
  const { sess, inputs, brief, spec, path, resolution, hook = null, maxAttempts = 3, strictChecks = true, tag = '', g = NOOP_GEN,
    priority = PRIORITY.FINAL, isStale = null, kind = 'final', item = null, alphaInward = envOn('ALPHA_INWARD'), promptVersion: version = promptVersion(kind),
    onAttempt = null, scoped = envOn('SCOPED_PROMPTS') } = o;
  const check = o.edit !== undefined ? o.edit : (strictChecks && envOn('FINAL_STRUCTURE_CHECK') ? { limitS: 60, priority: PRIORITY.SOON } : null);
  const tJob = now();
  const cat = await rt.catalogue();
  const origJpeg = await rt.media.get(photoKeys(sess._id, sess.photo.photo_id).orig);
  const base = { ...inputs, zoneBrief: brief, origJpeg, resolution };
  const prep = await rt.vision.run('prepareRender', base);
  log.info('render %s: %dx%d canvas from a %dx%d photo, scope %s, %d%% of the building renders (%ss)', tag, prep.W, prep.H,
    prep.w, prep.h, prep.scope.mode, Math.round(100 * prep.share), ms(tJob));
  // SCOPED_PROMPTS: what the prompt, the swatches and the check name is only what the brief puts in scope.
  const shown = scoped ? scopedFor(spec, sess.brief || brief, sess, cat) : spec;
  const swatches = [], swatchRows = [];
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  for (const [slot, where] of [['base', 'main walls'], ['ground', 'ground floor'], ['accent', 'accents']]) {
    if (spec.keep_walls || (shown.scoped && !shown.scoped.slots.includes(slot))) continue; // no sample for a wall that stays
    const p = byid.get(spec.slots[slot] || '');
    if (!p || !p.img_key || swatches.length >= MAX_SWATCHES) continue;
    const data = await rt.media.get(p.img_key);
    if (!data || swatchRows.some((r) => r.desc.startsWith(p.name))) continue;
    swatches.push(data);
    swatchRows.push({ id: `swatch_${slot}`, from: `ref_image_${swatches.length}`, src_bbox: [0, 0, 1000, 1000], tgt_bbox: prep.scope.box ?? null, desc: `${p.name} sample, for the ${where}` });
  }
  const refs = [Buffer.from(prep.canvasJpeg), ...swatches];
  const remove = (Array.isArray(brief.remove) ? brief.remove : []).map((x) => String(x).toLowerCase());
  const result = { preview: true, attempts: 0, metrics: {}, reasons: [], scope: prep.scope };
  let rejected = false; // a reel idea whose first try the check turned down
  let providers = [];
  if (rt.bfl.enabled) providers.push(['bfl', 0], ['bfl', 1]);
  if (rt.gemini.enabled) providers.push(['gemini', 1]);
  else if (rt.bfl.enabled) providers.push(['bfl', 2]);
  providers = providers.slice(0, Math.max(1, maxAttempts));
  for (let n = 0; n < providers.length; n++) {
    const [prov, firm] = providers[n];
    const prompt = compileFinalPrompt(shown, cat, prep.scope, firm, swatchRows, remove, brief, { version });
    g.setPrompt(prompt, version);
    const tGen = now();
    const model = prov === 'bfl' ? path : rt.gemini.imageModel;
    const meta = {};
    const q = {
      lane: prov, sid: sess._id, priority: n === 0 ? priority : (rejected ? PRIORITY.SOON : Math.min(priority, PRIORITY.SOON)), kind, item, stale: isStale, meta, g,
      onStart: hook ? () => hook(n === 0 ? 'rendering' : 'retrying', n) : null,
      estUsd: prov === 'bfl' ? bflPriceUsd(path, 'match_input', (prep.W * prep.H) / 1e6) : geminiPriceUsd('image'),
    };
    const took = () => meta.run_s ?? (now() - tGen); // provider time only when the broker made the call wait in line
    const callInfo = () => ({ wait_s: meta.wait_s, usd: meta.usd_est });
    let raw;
    try {
      if (prov === 'bfl') raw = await rt.viaBroker(q, (m) => rt.bfl.generate(path, prompt, refs, 'match_input', 'auto', 300, tag, m));
      else {
        raw = await rt.viaBroker(q, (m) => rt.gemini.editImage(prompt, refs, undefined, m));
        if (!raw) throw new RenderError('gemini_empty');
      }
    } catch (e) {
      if (e instanceof StaleJob) return { stale: true };
      const code = e instanceof RenderError ? e.code : 'provider_error';
      log.warn('render %s attempt %d (%s) %s after %ss: %s', tag, n, prov, e instanceof RenderError ? 'failed' : 'error', ms(tGen), errMessage(e));
      g.call({ provider: prov, model, seconds: took(), outcome: code, note: errMessage(e), ...callInfo() });
      result.reasons.push(code);
      if (isNoProvider(e)) break; // no render budget left, no slot in time, or shutting down: another model would not help, show the draft
      continue;
    }
    const genS = ms(tGen);
    const call = g.call({ provider: prov, model, seconds: took(), outcome: 'ok', ...callInfo() });
    if (hook && (await hook('checking', n)) === false) {
      call.outcome = 'dropped';
      log.info('render %s attempt %d: plan changed while rendering, dropped', tag, n);
      return { stale: true };
    }
    const wantSmall = (strictChecks || !!check) && rt.gemini.enabled;
    const fin = await rt.vision.run('finishRender', { ...base, gen: raw, wantSmall, alphaInward });
    if (fin.badImage) {
      log.warn('render %s attempt %d (%s): the provider returned an image that cannot be read', tag, n, prov);
      call.outcome = 'bad_image';
      result.reasons.push('bad_image');
      continue;
    }
    // Checks. Only drift and new lettering force another attempt; colour and glazing findings are warnings.
    const tCheck = now();
    const reasons = [];
    const metrics = { alignment: pyRound(fin.ncc, 3) };
    if (fin.ncc < THRESHOLDS.ncc_min) reasons.push('geometry_drift');
    const drifted = reasons.includes('geometry_drift'); // not shown whatever a check would say
    let hit = false, unchecked = false;
    if (check && !drifted) {
      const answer = wantSmall && fin.small ? await runCheck(rt, {
        sid: sess._id, item, priority: check.priority, limitS: check.limitS,
        photo: Buffer.from(fin.small.photo), edited: Buffer.from(fin.small.final), allowed: allowedChanges(shown, cat, prep.scope, remove),
      }) : null;
      if (answer) {
        call.check = metrics.check = answer;
        metrics.new_lettering = answer.new_text;
        const found = checkReasons(answer);
        hit = found.length > 0;
        reasons.push(...found);
      } else unchecked = true;
    } else if (wantSmall && fin.small && !drifted) {
      let lt = null;
      try {
        lt = await rt.viaBroker({ lane: 'gemini', sid: sess._id, priority: PRIORITY.SOON, kind: 'check', item, stale: null },
          (m) => rt.gemini.newLettering(Buffer.from(fin.small.photo), Buffer.from(fin.small.final), m));
      } catch (e) { log.warn('lettering check failed: %s', errMessage(e)); }
      metrics.new_lettering = lt;
      if (lt) reasons.push('lettering');
    }
    metrics.warnings = reasons.filter((r) => !isHardReason(r));
    metrics.check_s = pyRound(now() - tCheck, 1);
    const ok = !reasons.some(isHardReason);
    log.info('render %s attempt %d (%s, %d refs, got %s): generate %ss, checks %ss, %s%s; %ss so far', tag, n, prov, refs.length, fin.got,
      genS, metrics.check_s.toFixed(1), ok ? 'ok' : 'retry', reasons.length ? ` [${reasons.join(', ')}]` : '', ms(tJob));
    if (!ok) call.outcome = reasons.find(isHardReason);
    onAttempt?.({ n, ok, reasons: [...reasons], check: metrics.check ?? null, display: Buffer.from(fin.display) });
    result.attempts = n + 1;
    result.metrics = metrics;
    result.reasons.push(...reasons);
    if (ok) {
      if (unchecked) { g.note({ unchecked: true }); log.warn('render %s: shown without a structure check', tag); }
      return { ...result, ...(unchecked ? { unchecked: true } : {}), preview: false, display: Buffer.from(fin.display), full: Buffer.from(fin.full), alphaPng: Buffer.from(fin.alphaPng), W: fin.W, H: fin.H };
    }
    if (hit && check.rejectRetry && !rejected) { // exactly one more try, same model, stricter prompt
      rejected = true;
      providers.splice(n + 1, providers.length, [prov, 1]);
    }
  }
  if (rejected) {
    log.warn('render %s: rejected by the check and the second try gave no clean image (%s)', tag, result.reasons.join(', '));
    return { ...result, rejected: true, preview: true, display: null, full: null };
  }
  // Every renderer failed or drifted: the labelled true-scale layout draft, on the work-size photo.
  const d = await rt.vision.run('draftRender', { ...base, spec, cat });
  log.info('render %s: no attempt passed after %ss (%s); showing the layout draft', tag, ms(tJob), result.reasons.join(', ') || 'no provider');
  return { ...result, preview: true, display: Buffer.from(d.display), full: null, alphaPng: Buffer.from(d.alphaPng), W: d.W, H: d.H };
}
