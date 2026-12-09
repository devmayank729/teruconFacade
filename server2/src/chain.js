// The fallback chain: which image providers a render tries, in which order, and how one try is made and told to the terminal.
//
//   WaveSpeed (FLUX 3.1 quality)  ->  BFL (FLUX 3.1 quality)  ->  BFL Klein  ->  Gemini     (RENDER_CHAIN, D11)
//
// A step without its key (or switched off) is skipped, with a line saying why, and the next one is tried: nothing here fails
// because one provider is not configured. A provider that errors hands the picture to the next step at once, so a visitor waits
// for the failing call and no longer.
//
// "Too many requests" is not an error: the render broker puts the job back in line (broker.js). When WaveSpeed comes after BFL in
// the order, BFL gets BFL_BUSY_FALLBACK_S seconds of that and then WaveSpeed takes the render over: it runs the same model, so the
// visitor gets the same kind of picture sooner. Otherwise the job stays in its provider's line, because Klein shares the BFL
// account and Gemini would draw a different look only because we were busy. So a busy WaveSpeed that is first is waited for, up to
// BROKER_MAX_WAIT_S; then the render becomes the layout draft and BFL is NOT tried.
//
// The order is `RENDER_CHAIN` (default "wavespeed,bfl,klein,gemini"). A caller pins its own steps by passing `chain` (an array of
// those ids) to the render functions; the paid comparison scripts do, so a new provider never enters a result.
import sharp from 'sharp';
import { env, envNum, envOn } from './config.js';
import { BflTaskOutstanding, RenderError, StaleJob, isNoProvider } from './errors.js';
import { log } from './log.js';
import { bflFamily, bflMode, bflModelId, bflPriceUsd, geminiPriceUsd, wavespeedPriceUsd } from './pricing.js';
import { WAVESPEED_DEFAULT_MODEL, wavespeedResolution } from './providers/wavespeed.js';
import { errMessage, now } from './util.js';

export const CHAIN_IDS = ['bfl', 'wavespeed', 'klein', 'gemini'];

/** The name a BFL model goes by in the trace: "BFL FLUX 3.1 quality", "BFL FLUX 3", "BFL Klein". */
export function bflLabel(path, mode = null) {
  const family = bflFamily(path);
  if (family === 'klein') return 'BFL Klein';
  if (family === 'flux31') return `BFL FLUX 3.1 ${bflMode(mode)}`;
  if (family === 'flux3') return 'BFL FLUX 3';
  return `BFL ${String(path || '').replace(/^\/v1\//, '')}`;
}

/** The name the WaveSpeed model goes by in the trace: "WaveSpeed FLUX 3.1 quality". */
export function wavespeedLabel(model = null, mode = null) {
  const m = String(model || WAVESPEED_DEFAULT_MODEL);
  return /flux-3\.1-image/.test(m) ? `WaveSpeed FLUX 3.1 ${bflMode(mode)}` : `WaveSpeed ${m.split('/').pop()}`;
}

/** Failures that say the whole BFL account is out of reach, so Klein (same account) would fail the same way. A BFL answer
 *  that the request may have reached BFL (a timeout, a lost acknowledgement) says nothing about the account. */
export function isBflAccountDown(e) {
  if (!(e instanceof RenderError) || e instanceof BflTaskOutstanding) return false;
  return e.code === 'bfl_credits_empty' || e.code === 'bfl_unreachable' || (e.code === 'bfl_rejected' && /HTTP 40[13]\b/.test(e.text || e.message || ''));
}

const chainSetting = () => String(env('RENDER_CHAIN') || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => CHAIN_IDS.includes(s));

/**
 * The steps for one render, in order, each with `enabled` (and `why` when it is not). Nothing is called here.
 *   kind        'final' | 'reel' | 'hd'. An HD download never goes to Gemini: it must reproduce the design it is the download of.
 *   path        the BFL path of the first step (BFL_FINAL_PATH or BFL_REEL_PATH)
 *   resolution  the size the caller asks for ('match_input', '1k', '2k'); the same for every step, each in its own spelling
 *   hasRefs     false = a text-only render
 *   chain       the ids to use, in order (default: RENDER_CHAIN)
 */
export function planChain(rt, { kind = 'final', path, resolution = 'match_input', hasRefs = true, chain = null } = {}) {
  const wanted = (chain && chain.length ? chain : chainSetting()).filter((id, i, a) => CHAIN_IDS.includes(id) && a.indexOf(id) === i);
  const kleinPath = env('BFL_REEL_FALLBACK_PATH');
  const kleinOn = envOn('KLEIN_FALLBACK') && (kind !== 'reel' || envOn('REEL_KLEIN_FALLBACK'));
  const steps = [];
  for (const id of wanted) {
    if (id === 'gemini' && kind === 'hd') continue;
    if (id === 'bfl') {
      steps.push({
        id, group: 'bfl', lane: 'bfl', provider: 'bfl', path, model: bflModelId(path), label: bflLabel(path),
        enabled: rt.bfl.enabled, why: 'BFL_API_KEY is not set',
        price: (mp) => bflPriceUsd(path, resolution, mp),
        run: (prompt, refs, tag, m, aspect) => rt.bfl.generate(path, prompt, refs, resolution, aspect, 300, tag, m),
      });
    } else if (id === 'wavespeed') {
      const ws = rt.wavespeed;
      const model = ws?.model || WAVESPEED_DEFAULT_MODEL;
      steps.push({
        id, group: 'wavespeed', lane: 'wavespeed', provider: 'wavespeed', model: `wavespeed:${model}:${bflMode()}`, label: wavespeedLabel(model),
        enabled: !!ws?.enabled, why: 'WAVESPEED_API_KEY is not set',
        price: (mp) => wavespeedPriceUsd(wavespeedResolution(resolution, mp)),
        run: (prompt, refs, tag, m, aspect, mp) => ws.generate(prompt, refs, wavespeedResolution(resolution, mp), aspect, 300, tag, m),
      });
    } else if (id === 'klein') {
      const duplicate = bflFamily(path) === 'klein';
      steps.push({
        id, group: 'bfl', lane: 'bfl', provider: 'bfl', path: kleinPath, model: bflModelId(kleinPath), label: bflLabel(kleinPath),
        enabled: rt.bfl.enabled && kleinOn && !!kleinPath && !duplicate,
        why: !rt.bfl.enabled ? 'BFL_API_KEY is not set' : duplicate ? 'the first step already is Klein' : !kleinPath ? 'BFL_REEL_FALLBACK_PATH is empty' : kind === 'reel' && !envOn('REEL_KLEIN_FALLBACK') ? 'REEL_KLEIN_FALLBACK=0' : 'KLEIN_FALLBACK=0',
        price: (mp) => bflPriceUsd(kleinPath, resolution, mp),
        run: (prompt, refs, tag, m, aspect) => rt.bfl.generate(kleinPath, prompt, refs, resolution, aspect, 300, tag, m),
      });
    } else if (id === 'gemini') {
      steps.push({
        id, group: 'gemini', lane: 'gemini', provider: 'gemini', get model() { return rt.gemini.imageModel; }, label: 'Gemini image',
        enabled: !!rt.gemini.enabled, why: 'no Gemini key or service account is set',
        price: () => geminiPriceUsd('image'),
        run: async (prompt, refs, tag, m) => {
          const raw = await rt.gemini.editImage(prompt, refs, undefined, m);
          if (!raw) throw new RenderError('gemini_empty', 'Gemini answered without a picture');
          return raw;
        },
      });
    }
  }
  return steps;
}

/** Walks the steps of one render. It remembers which provider accounts are down and says (in the trace) why a step is skipped
 *  and which step a failure fell back to. */
export class Chain {
  constructor(steps, trace) {
    this.steps = steps;
    this.trace = trace;
    this.down = new Map();   // group -> the code that took the account out
    this.skipped = new Set();
    this.lastFail = null;    // { who, code } of the failure the next step falls back from
  }

  /** Can this step be tried now? A step that cannot is traced once, with the reason. `extra(step)` may veto it with a reason. */
  usable(step, extra = null) {
    const why = !step.enabled ? step.why : this.down.has(step.group) ? `the same ${step.group === 'bfl' ? 'BFL account' : step.group} already failed: ${this.down.get(step.group)}` : extra?.(step) || null;
    if (why) {
      if (!this.skipped.has(step.id)) { this.skipped.add(step.id); this.trace.skip(step.label, why); }
      return false;
    }
    if (this.lastFail) { this.trace.fallback(step.label, `${this.lastFail.who} did not draw it (${this.lastFail.code})`); this.lastFail = null; }
    return true;
  }

  /** The step that may take a render over while `step`'s provider keeps answering "too many requests": a later, configured
   *  WaveSpeed step (the same model on another account), for a BFL step only. null = stay in line. */
  takeover(step) {
    if (step.group !== 'bfl') return null;
    return this.steps.slice(this.steps.indexOf(step) + 1).find((s) => s.id === 'wavespeed' && s.enabled) || null;
  }

  /** What the render broker needs to give up on a busy BFL in favour of `takeover`: { seconds, to } or null. */
  patience(step) {
    const to = this.takeover(step);
    const seconds = envNum('BFL_BUSY_FALLBACK_S', 30);
    return to && seconds > 0 ? { seconds, to: to.label } : null;
  }

  /** Record a failed step: the next usable one is announced as the fallback; a dead or busy account takes its other steps out. */
  failed(step, e) {
    const code = e instanceof RenderError ? e.code : 'provider_error';
    this.lastFail = { who: step.label, code };
    if (step.group === 'bfl' && (isBflAccountDown(e) || code === 'lane_busy' || code === 'lane_timeout')) this.down.set('bfl', code);
  }

  /** Does this failure end the render? A budget stop or a shutdown does. Giving up on a busy line does too, unless WaveSpeed can
   *  take the render over. */
  stops(step, e) {
    if (!isNoProvider(e)) return false;
    const busy = e.code === 'lane_busy' || e.code === 'lane_timeout';
    return !(busy && this.takeover(step));
  }

  /** Nothing left to try: say what happened to the last failure, once. */
  exhausted() {
    if (this.lastFail) { this.trace.info('chain', `no provider is left after ${this.lastFail.who} (${this.lastFail.code})`); this.lastFail = null; }
  }
}

const kb = (b) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

/**
 * One try on one step: the render broker's slot, the provider call, the generation log entry and the trace lines.
 *   Returns { raw, entry, seconds, meta } when a picture came back, or { error, code, seconds, meta } when the provider failed.
 *   Throws StaleJob when the job is no longer wanted (the caller drops it); a BrokerReject (budget, patience) comes back as an
 *   { error } the caller tests with chain.stops().
 * `o`: { prompt, refs, tag, aspect, mp (output size, for the price), q (broker options without lane/estUsd/meta: sid, priority,
 *   kind, item, stale, onStart), g (generation record), trace, subject (what the picture is: "Modern design"), swatches (how many
 *   of the refs are product samples), patience (chain.patience(step)) }.
 */
export async function draw(rt, step, o) {
  const { prompt, refs = [], tag = '', aspect = 'auto', mp = null, q = {}, g, trace, subject = 'this image', swatches = 0, patience = null } = o;
  const meta = {};
  const t = now();
  const took = () => meta.run_s ?? now() - t;
  const what = refs.length === 0 ? 'the prompt only' : `the photo${swatches ? ` + ${swatches} product sample${swatches > 1 ? 's' : ''}` : refs.length > 1 ? ` + ${refs.length - 1} more` : ''}`;
  trace.send(step.label, `sending ${what} for "${subject}"`);
  const brokered = {
    ...q, lane: step.lane, estUsd: step.price(mp), meta, g, trace, who: step.label,
    ...(patience ? { busyPatienceS: patience.seconds, takeover: patience.to } : {}),
  };
  try {
    const raw = await rt.viaBroker(brokered, (m) => step.run(prompt, refs, tag, m, aspect, mp));
    const waited = Number(meta.wait_s) > 1 ? `, after ${meta.wait_s.toFixed(1)} s in line${meta.requeues ? ` (${meta.requeues} busy answer${meta.requeues > 1 ? 's' : ''})` : ''}` : '';
    const size = await sharp(raw).metadata().then((m) => `${m.width}x${m.height}, `, () => '');
    trace.ok(step.label, `image received in ${took().toFixed(1)} s (${size}${kb(raw.length)})${waited}`);
    const entry = g.call({ provider: step.provider, model: step.model, seconds: took(), outcome: 'ok', wait_s: meta.wait_s, usd: meta.usd_est });
    return { raw, entry, seconds: took(), meta };
  } catch (e) {
    if (e instanceof StaleJob) throw e;
    const code = e instanceof RenderError ? e.code : 'provider_error';
    trace.fail(step.label, code, `${code}: ${e instanceof RenderError ? (e.text || e.message) : errMessage(e)} (after ${(now() - t).toFixed(1)} s)`); // waiting in line included
    g.call({ provider: step.provider, model: step.model, seconds: took(), outcome: code, note: errMessage(e), wait_s: meta.wait_s, usd: meta.usd_est });
    log.warn('%s: %s failed after %ss: %s', tag || subject, step.label, took().toFixed(1), errMessage(e));
    return { error: e, code, seconds: took(), meta };
  }
}
