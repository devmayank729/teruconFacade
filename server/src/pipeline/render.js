// Render one design on the user's photo at full resolution, lock the scope, check, retry.
import { PRIORITY } from '../broker.js';
import { Chain, draw, planChain } from '../chain.js';
import { envNum, envOn } from '../config.js';
import { RenderError, StaleJob } from '../errors.js';
import { Trace } from '../flow.js';
import { log } from '../log.js';
import { scopedFor } from '../requirements.js';
import { allowedChanges, compileFinalPrompt, promptVersion } from '../prompts.js';
import { checkReasons, runCheck } from './check.js';
import { errMessage, now, pyRound } from '../util.js';
import { NOOP_GEN } from '../genlog.js';
import { collectSwatches, photoKeys } from './common.js';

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
 *  `onAttempt({ n, ok, reasons, check, display })` sees every drawn attempt, rejected ones included (the comparison script).
 *
 *  The providers are the fallback chain (src/chain.js, in RENDER_CHAIN order): WaveSpeed, BFL (`path`), BFL Klein, Gemini; a step
 *  without its key is skipped. A provider that errors hands the render to the next step at once and does NOT use up `maxAttempts`, which
 *  counts the pictures that came back. A picture the check turns down gets one more try on the same step with the stricter prompt;
 *  after that the other steps are tried only with FINAL_GEMINI_AFTER_CHECK_FAIL=1 (another provider would draw a different look).
 *  `chain` ('bfl', 'wavespeed', 'klein', 'gemini' in order) pins the steps (the paid scripts do); `trace` is the job's flow trace
 *  (one is made from `tag` when none is given); `subject` is what the picture is called in it.
 *  `resolution` is the canvas the picture is drawn and composited on; `stepResolution` ({ wavespeed: '2MP' }) gives a step its own.
 *  The result says which one the shown picture used (`resolution`).
 *  The lettering check waits LETTERING_CHECK_LIMIT_S at most; without an answer the picture is shown and marked `unchecked`. */
export async function renderOnPhoto(rt, o) {
  // `inputs.brief` builds the photo context (the user's width, floors and painted mask); `brief` decides the render zone and
  // the prompt (a reel idea renders with a lean brief that always covers the whole front).
  const { sess, inputs, brief, spec, path, resolution, hook = null, maxAttempts = 3, strictChecks = true, tag = '', g = NOOP_GEN,
    priority = PRIORITY.FINAL, isStale = null, kind = 'final', item = null, alphaInward = envOn('ALPHA_INWARD'), promptVersion: version = promptVersion(kind),
    onAttempt = null, scoped = envOn('SCOPED_PROMPTS'), promptGuard = {}, chain: chainIds = null, subject = null, stepResolution = {} } = o;
  const trace = o.trace ?? new Trace(tag || `${kind} ${String(sess._id ?? '').slice(0, 8)}`);
  const check = o.edit !== undefined ? o.edit : (strictChecks && envOn('FINAL_STRUCTURE_CHECK') ? { limitS: 60, priority: PRIORITY.SOON } : null);
  const tJob = now();
  const cat = await rt.catalogue();
  const origJpeg = await rt.media.get(photoKeys(sess._id, sess.photo.photo_id).orig);
  const base = { ...inputs, zoneBrief: brief, origJpeg, resolution };
  // The fallback chain (src/chain.js). It is planned first: the size of the canvas can differ from step to step.
  const steps = planChain(rt, { kind, path, resolution: 'match_input', hasRefs: true, chain: chainIds });
  const sizeOf = (s) => stepResolution[s?.id] || resolution;
  const canvases = new Map(); // size -> the prepared canvas, made once however many steps share it
  const canvasFor = (size) => {
    if (!canvases.has(size)) canvases.set(size, rt.vision.run('prepareRender', { ...base, resolution: size }));
    return canvases.get(size);
  };
  const firstSize = sizeOf(steps.find((s) => s.enabled));
  const prep = await canvasFor(firstSize); // the scope is the same on every size: it is read on the photo, not on the canvas
  log.info('render %s: %dx%d canvas from a %dx%d photo, scope %s, %d%% of the building renders (%ss)', tag, prep.W, prep.H,
    prep.w, prep.h, prep.scope.mode, Math.round(100 * prep.share), ms(tJob));
  // SCOPED_PROMPTS: what the prompt, the swatches and the check name is only what the brief puts in scope.
  const shown = scoped ? scopedFor(spec, sess.brief || brief, sess, cat) : spec;
  const { refs: swatches, images: swatchImages } = await collectSwatches(rt, shown, cat, prep.scope);
  const swatchRows = swatches.map((_, i) => ({ id: `swatch_${i + 1}`, from: `ref_image_${i + 1}`, src_bbox: [0, 0, 1000, 1000], tgt_bbox: prep.scope.box ?? null, desc: 'product sample' }));
  const remove = (Array.isArray(brief.remove) ? brief.remove : []).map((x) => String(x).toLowerCase());
  const result = { preview: true, attempts: 0, metrics: {}, reasons: [], scope: prep.scope };
  let lastFailure = null;
  let rejected = false; // a reel idea whose first try the check turned down
  // `n` counts provider calls (the page's "retrying" status and the stricter prompt follow it); `drawn` counts the pictures that came
  // back, which is what maxAttempts limits: a provider error costs the visitor time, not an attempt.
  const chain = new Chain(steps, trace);
  let n = 0, drawn = 0, idx = 0;
  let budget = Math.max(1, maxAttempts);
  let again = null;      // the step to run once more, on the stricter prompt, after the check turned its picture down
  // One such second try per design when Gemini is in the chain, two when it is not (the ladder as it was before the chain).
  let sameStepRetries = steps.some((s) => s.id === 'gemini' && s.enabled) ? 1 : 2;
  let oneMore = false;   // reel ideas: after that one more try nothing else is tried
  // After the check turned a picture down the only other provider ever tried is Gemini, and only with FINAL_GEMINI_AFTER_CHECK_FAIL=1.
  const afterCheckFail = (s) => {
    if (lastFailure !== 'check' || (s.id === 'gemini' && envOn('FINAL_GEMINI_AFTER_CHECK_FAIL'))) return null;
    return `the check turned the last picture down, and another provider would draw a different look${s.id === 'gemini' ? ' (FINAL_GEMINI_AFTER_CHECK_FAIL=0)' : ''}`;
  };
  trace.start(`${subject ?? tag}: ${prep.W}x${prep.H} canvas from a ${prep.w}x${prep.h} photo, scope ${prep.scope.mode}, ${swatches.length} product sample${swatches.length === 1 ? '' : 's'}; ` +
    `chain: ${steps.map((s) => s.label).join(' → ') || 'none'}`);
  while (drawn < budget) {
    if (oneMore && !again) break;
    let step = again;
    again = null;
    while (!step && idx < steps.length) {
      const next = steps[idx++];
      if (chain.usable(next, n > 0 ? afterCheckFail : null)) step = next;
    }
    if (!step) { chain.exhausted(); break; }
    const attempt = n++;
    const prompt = compileFinalPrompt(shown, cat, prep.scope, attempt === 0 ? 0 : 1, swatchRows, remove, brief, { version, swatchImages, promptGuard });
    g.setPrompt(prompt, version);
    const tGen = now();
    const q = {
      sid: sess._id, priority: attempt === 0 ? priority : (rejected ? PRIORITY.SOON : Math.min(priority, PRIORITY.SOON)), kind, item, stale: isStale,
      onStart: hook ? () => hook(attempt === 0 ? 'rendering' : 'retrying', attempt) : null,
    };
    const size = sizeOf(step);
    const canvas = await canvasFor(size);
    if (size !== firstSize) trace.info('canvas', `${canvas.W}x${canvas.H} for ${step.label}`);
    const refs = [Buffer.from(canvas.canvasJpeg), ...swatches];
    const outMp = (canvas.W * canvas.H) / 1e6;
    let got;
    try { got = await draw(rt, step, { prompt, refs, tag, aspect: 'auto', mp: outMp, q, g, trace, subject: subject ?? tag, swatches: swatches.length, patience: chain.patience(step) }); } catch (e) {
      if (e instanceof StaleJob) return { stale: true };
      throw e;
    }
    if (got.error) {
      result.reasons.push(got.code);
      lastFailure = 'provider';
      chain.failed(step, got.error);
      if (chain.stops(step, got.error)) break; // no render budget, shutting down, or no slot in time and nobody to take over: show the draft
      continue;
    }
    const { raw, entry: call } = got;
    const genS = ms(tGen);
    if (hook && (await hook('checking', attempt)) === false) {
      call.outcome = 'dropped';
      log.info('render %s attempt %d: plan changed while rendering, dropped', tag, attempt);
      return { stale: true };
    }
    const wantSmall = (strictChecks || !!check) && rt.gemini.enabled;
    const fin = await rt.vision.run('finishRender', { ...base, resolution: size, gen: raw, wantSmall, alphaInward });
    if (fin.badImage) {
      log.warn('render %s attempt %d (%s): the provider returned an image that cannot be read', tag, attempt, step.id);
      call.outcome = 'bad_image';
      trace.fail(step.label, 'bad_image', 'the picture that came back cannot be read');
      result.reasons.push('bad_image');
      lastFailure = 'provider';
      chain.failed(step, new RenderError('bad_image', 'the image cannot be read'));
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
        photo: Buffer.from(fin.small.photo), edited: Buffer.from(fin.small.final), allowed: allowedChanges(shown, cat, prep.scope, remove, { promptGuard }),
      }) : null;
      if (answer) {
        call.check = metrics.check = answer;
        metrics.new_lettering = answer.new_text;
        const found = checkReasons(answer);
        hit = found.length > 0;
        reasons.push(...found);
      } else unchecked = true;
    } else if (wantSmall && fin.small && !drifted) {
      const small = [Buffer.from(fin.small.photo), Buffer.from(fin.small.final)];
      const limitS = envNum('LETTERING_CHECK_LIMIT_S', 8);
      let lt = null;
      if (limitS > 0) {
        const answer = await runCheck(rt, {
          sid: sess._id, item, priority: PRIORITY.SOON, limitS, what: 'lettering check',
          ask: async (m) => { const x = await rt.gemini.newLettering(...small, m); return x === null ? null : { new_text: x }; },
        });
        if (answer) lt = answer.new_text; else unchecked = true;
      } else {
        try {
          lt = await rt.viaBroker({ lane: 'gemini', sid: sess._id, priority: PRIORITY.SOON, kind: 'check', item, stale: null },
            (m) => rt.gemini.newLettering(...small, m));
        } catch (e) { log.warn('lettering check failed: %s', errMessage(e)); }
      }
      metrics.new_lettering = lt;
      if (lt) reasons.push('lettering');
    }
    metrics.warnings = reasons.filter((r) => !isHardReason(r));
    metrics.check_s = pyRound(now() - tCheck, 1);
    const ok = !reasons.some(isHardReason);
    log.info('render %s attempt %d (%s, %d refs, got %s): generate %ss, checks %ss, %s%s; %ss so far', tag, attempt, step.id, refs.length, fin.got,
      genS, metrics.check_s.toFixed(1), ok ? 'ok' : 'retry', reasons.length ? ` [${reasons.join(', ')}]` : '', ms(tJob));
    trace.info('check', `${ok ? 'passed' : 'turned the picture down'}: alignment ${metrics.alignment}${reasons.length ? `, ${reasons.join(', ')}` : ''}${ok ? '' : '; trying again'} (${metrics.check_s.toFixed(1)} s)`);
    if (!ok) call.outcome = reasons.find(isHardReason);
    onAttempt?.({ n: attempt, ok, reasons: [...reasons], check: metrics.check ?? null, display: Buffer.from(fin.display) });
    drawn++;
    result.attempts = attempt + 1;
    result.metrics = metrics;
    result.reasons.push(...reasons);
    if (ok) {
      const asked = check ? 'structure check' : 'lettering check';
      if (unchecked) { g.note({ unchecked: true }); log.warn('render %s: shown without a %s', tag, asked); }
      trace.end(`shown${unchecked ? ` (no ${asked} answered)` : ''}`);
      return { ...result, ...(unchecked ? { unchecked: true } : {}), preview: false, resolution: size, display: Buffer.from(fin.display), full: Buffer.from(fin.full), alphaPng: Buffer.from(fin.alphaPng), W: fin.W, H: fin.H };
    }
    lastFailure = 'check';
    if (hit && check.rejectRetry && !rejected) { // exactly one more try, same model, stricter prompt, and then nothing else
      rejected = true;
      oneMore = true;
      again = step;
      budget = drawn + 1;
    } else if (sameStepRetries > 0) { // the picture drifted or carries new lettering: the same step once more, on the stricter prompt
      sameStepRetries--;
      again = step;
    }
  }
  if (rejected) {
    log.warn('render %s: rejected by the check and the second try gave no clean image (%s)', tag, result.reasons.join(', '));
    trace.end('rejected: the check turned the picture down twice');
    return { ...result, rejected: true, preview: true, display: null, full: null };
  }
  // Every renderer failed or drifted: the labelled true-scale layout draft, on the work-size photo.
  const d = await rt.vision.run('draftRender', { ...base, spec, cat });
  log.info('render %s: no attempt passed after %ss (%s); showing the layout draft', tag, ms(tJob), result.reasons.join(', ') || 'no provider');
  trace.end(`no provider gave a picture that passed (${result.reasons.join(', ') || 'none configured'}): the labelled layout draft is shown`);
  return { ...result, preview: true, display: Buffer.from(d.display), full: null, alphaPng: Buffer.from(d.alphaPng), W: d.W, H: d.H };
}
