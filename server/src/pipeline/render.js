// Render one design on the user's photo at full resolution, lock the scope, check, retry.
import { catalogueProducts } from '../catalogue.js';
import { log } from '../log.js';
import { compileFinalPrompt } from '../prompts.js';
import { RenderError } from '../providers/bfl.js';
import { errMessage, now, pyRound } from '../util.js';
import { NOOP_GEN } from '../genlog.js';
import { MAX_SWATCHES, photoKeys } from './common.js';

export const THRESHOLDS = { ncc_min: 0.35, delta_e_max: 10.0, grid_overlap_min: 0.3 };
// Only these force a re-render (a whole new image). Colour and glazing-grid findings are warnings in the metrics.
export const HARD_REASONS = ['geometry_drift', 'lettering'];
export const isHardReason = (r) => HARD_REASONS.includes(r);

const ms = (t) => (now() - t).toFixed(1);

/** { stale: true } when the plan changed under the render; otherwise
 *  { preview, attempts, metrics, reasons, display, full|null, alphaPng, W, H } (display = the 1600 px JPEG the page shows,
 *  full = the whole canvas as a JPEG, only for a real render). `hook(status, attempt)` may return false to drop the job. */
export async function renderOnPhoto(rt, o) {
  // `inputs.brief` builds the photo context (the user's width, floors and painted mask); `brief` decides the render zone and
  // the prompt (a reel idea renders with a lean brief that always covers the whole front).
  const { sess, inputs, brief, spec, path, resolution, hook = null, maxAttempts = 3, strictChecks = true, tag = '', g = NOOP_GEN } = o;
  const tJob = now();
  const cat = await rt.catalogue();
  const origJpeg = await rt.media.get(photoKeys(sess._id, sess.photo.photo_id).orig);
  const base = { ...inputs, zoneBrief: brief, origJpeg, resolution };
  const prep = await rt.vision.run('prepareRender', base);
  log.info('render %s: %dx%d canvas from a %dx%d photo, scope %s, %d%% of the building renders (%ss)', tag, prep.W, prep.H,
    prep.w, prep.h, prep.scope.mode, Math.round(100 * prep.share), ms(tJob));
  const swatches = [], swatchRows = [];
  const byid = new Map(catalogueProducts(cat).map((p) => [p.id, p]));
  for (const [slot, where] of [['base', 'main walls'], ['ground', 'ground floor'], ['accent', 'accents']]) {
    const p = byid.get(spec.slots[slot] || '');
    if (!p || !p.img_key || swatches.length >= MAX_SWATCHES) continue;
    const data = await rt.media.get(p.img_key);
    if (!data || swatchRows.some((r) => r.desc.startsWith(p.name))) continue;
    swatches.push(data);
    swatchRows.push({ id: `swatch_${slot}`, from: `ref_image_${swatches.length}`, src_bbox: [0, 0, 1000, 1000], tgt_bbox: prep.scope.box ?? null, desc: `${p.name} sample, for the ${where}` });
  }
  const refs = [Buffer.from(prep.canvasJpeg), ...swatches];
  const remove = (Array.isArray(brief.remove) ? brief.remove : []).map((x) => String(x).toLowerCase());
  const result = { preview: true, attempts: 0, metrics: {}, reasons: [] };
  let providers = [];
  if (rt.bfl.enabled) providers.push(['bfl', 0], ['bfl', 1]);
  if (rt.gemini.enabled) providers.push(['gemini', 1]);
  else if (rt.bfl.enabled) providers.push(['bfl', 2]);
  providers = providers.slice(0, Math.max(1, maxAttempts));
  for (let n = 0; n < providers.length; n++) {
    const [prov, firm] = providers[n];
    if (hook && (await hook(n === 0 ? 'rendering' : 'retrying', n)) === false) return { stale: true };
    const prompt = compileFinalPrompt(spec, cat, prep.scope, firm, swatchRows, remove, brief);
    g.setPrompt(prompt);
    const tGen = now();
    const model = prov === 'bfl' ? path : rt.gemini.imageModel;
    let raw;
    try {
      if (prov === 'bfl') raw = await rt.bfl.generate(path, prompt, refs, 'match_input', 'auto', 300, tag);
      else {
        raw = await rt.gemini.editImage(prompt, refs);
        if (!raw) throw new RenderError('gemini_empty');
      }
    } catch (e) {
      const code = e instanceof RenderError ? e.code : 'provider_error';
      log.warn('render %s attempt %d (%s) %s after %ss: %s', tag, n, prov, e instanceof RenderError ? 'failed' : 'error', ms(tGen), errMessage(e));
      g.call({ provider: prov, model, seconds: now() - tGen, outcome: code, note: errMessage(e) });
      result.reasons.push(code);
      continue;
    }
    const genS = ms(tGen);
    const call = g.call({ provider: prov, model, seconds: now() - tGen, outcome: 'ok' });
    if (hook && (await hook('checking', n)) === false) {
      call.outcome = 'dropped';
      log.info('render %s attempt %d: plan changed while rendering, dropped', tag, n);
      return { stale: true };
    }
    const wantSmall = strictChecks && rt.gemini.enabled;
    const fin = await rt.vision.run('finishRender', { ...base, gen: raw, wantSmall });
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
    if (wantSmall && fin.small && !reasons.includes('geometry_drift')) {
      let lt = null;
      try { lt = await rt.gemini.newLettering(Buffer.from(fin.small.photo), Buffer.from(fin.small.final)); } catch (e) { log.warn('lettering check failed: %s', errMessage(e)); }
      metrics.new_lettering = lt;
      if (lt) reasons.push('lettering');
    }
    metrics.warnings = reasons.filter((r) => !isHardReason(r));
    metrics.check_s = pyRound(now() - tCheck, 1);
    const ok = !reasons.some(isHardReason);
    log.info('render %s attempt %d (%s, %d refs, got %s): generate %ss, checks %ss, %s%s; %ss so far', tag, n, prov, refs.length, fin.got,
      genS, metrics.check_s.toFixed(1), ok ? 'ok' : 'retry', reasons.length ? ` [${reasons.join(', ')}]` : '', ms(tJob));
    if (!ok) call.outcome = reasons.find(isHardReason);
    result.attempts = n + 1;
    result.metrics = metrics;
    result.reasons.push(...reasons);
    if (ok) {
      return { ...result, preview: false, display: Buffer.from(fin.display), full: Buffer.from(fin.full), alphaPng: Buffer.from(fin.alphaPng), W: fin.W, H: fin.H };
    }
  }
  // Every renderer failed or drifted: the labelled true-scale layout draft, on the work-size photo.
  const d = await rt.vision.run('draftRender', { ...base, spec, cat });
  log.info('render %s: no attempt passed after %ss (%s); showing the layout draft', tag, ms(tJob), result.reasons.join(', ') || 'no provider');
  return { ...result, preview: true, display: Buffer.from(d.display), full: null, alphaPng: Buffer.from(d.alphaPng), W: d.W, H: d.H };
}
