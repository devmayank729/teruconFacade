// Black Forest Labs FLUX client (the photoreal renders).
import { env } from '../config.js';
import { BflTaskOutstanding, LaneBusy, RenderError } from '../errors.js';
import { log } from '../log.js';
import { bflFamily, bflMode, bflModelId } from '../pricing.js';
import { b64, errMessage, now, sleep } from '../util.js';

export { RenderError };

const MAX_RESULT_BYTES = 80 * 1024 * 1024;
// BFL's final answers about a task: it has left BFL's workers and holds no slot there, whether it drew or refused.
const FINISHED = ['Ready', 'Error', 'Failed', 'Content Moderated', 'Request Moderated'];
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

function errCode(e) { return e?.cause?.code || e?.code; }

const r2 = (n) => Math.round(n * 100) / 100;

/** The size argument as FLUX 3.1 spells it. "match_input" is "match_first_image" (without a reference image there is nothing to
 *  match: 1k, as on FLUX 3); FLUX 3's tiers 768sq and 1.5k have no 3.1 name, 1MP and 2MP are the nearest; "1k", "2k" and "4k"
 *  are the same on both. */
export function resolution31(resolution, hasRefs) {
  const r = String(resolution || '').toLowerCase();
  if (r === 'match_input' || r === 'match_first_image') return hasRefs ? 'match_first_image' : '1k';
  if (r === '768sq' || r === '768') return '1MP';
  if (r === '1.5k') return '2MP';
  return resolution;
}

/** Running total of a duration: how many, the sum and the longest. */
class Timing {
  n = 0; sum = 0; max = 0;
  add(s) { if (Number.isFinite(s) && s >= 0) { this.n++; this.sum += s; this.max = Math.max(this.max, s); } }
  toJSON() { return { n: this.n, avg: this.n ? r2(this.sum / this.n) : null, max: r2(this.max), sum: r2(this.sum) }; }
}

/** What the BFL account saw from this process since it started (read-only, shown in /health?deep=1 for the admin).
 *  `submissions` counts every POST sent, retries included, so `rate_429` = http429 / submissions is the share of BFL's
 *  answers that were "too many requests". Times are seconds: accepted = generate() start until BFL took the task (busy
 *  answers and their waits included); queued = accepted until BFL started it; render = started until ready. A task whose
 *  polls never showed a started state is booked in `unsplit` (queue and render cannot be told apart). */
class BFLStats {
  constructor() { this.reset(); }

  reset() {
    this.since = now();
    this.submissions = 0; this.accepted = 0; this.ok = 0;
    this.http429 = 0; this.http5xx = 0; this.http4xx = 0; this.net_errors = 0; this.busy_giveups = 0;
    this.busy_handed_back = 0;       // 429s passed to the broker (busyMode "throw") instead of being waited out here
    this.reported_n = 0; this.reported_cost = 0; // the `cost` BFL returned on submit, when it does
    this.failed = {};
    this.by_path = {};
    this.t = { accepted: new Timing(), queued: new Timing(), render: new Timing(), unsplit: new Timing(), download: new Timing() };
  }

  path(p) { return this.by_path[p] || (this.by_path[p] = { submissions: 0, ok: 0, http429: 0 }); }

  snapshot() {
    return {
      since: this.since, submissions: this.submissions, accepted: this.accepted, ok: this.ok,
      http429: this.http429, http5xx: this.http5xx, http4xx: this.http4xx, net_errors: this.net_errors, busy_giveups: this.busy_giveups,
      busy_handed_back: this.busy_handed_back, reported_cost: { n: this.reported_n, sum: r2(this.reported_cost) },
      rate_429: this.submissions ? r2(this.http429 / this.submissions) : null,
      failed: { ...this.failed }, by_path: JSON.parse(JSON.stringify(this.by_path)),
      accepted_s: this.t.accepted.toJSON(), queued_s: this.t.queued.toJSON(), render_s: this.t.render.toJSON(),
      unsplit_s: this.t.unsplit.toJSON(), download_s: this.t.download.toJSON(),
    };
  }
}

export class BFL {
  constructor() {
    this.key = env('BFL_API_KEY');
    this.base = env('BFL_BASE').replace(/\/+$/, '');
    this.refused = new Map(); // path -> optional body fields that endpoint rejects
    this.creditsEmptyLogged = false;
    this.stats = new BFLStats();
  }

  /** The counters so far (see BFLStats). */
  snapshot() { return this.stats.snapshot(); }

  get enabled() { return !!this.key; }

  /** Optional fields each FLUX 3 endpoint's schema does not take (additionalProperties is false), so the first request
   *  does not cost a 422 round trip: flux-3-image has no output_format; klein has no grounding. FLUX 3.1 takes both. */
  static knownRefused(path) {
    const family = bflFamily(path);
    if (family === 'klein') return new Set(['grounding']);
    if (family === 'flux3') return new Set(['output_format']);
    return new Set();
  }

  /** The request body. FLUX 3 (and Klein, and any other path) as always. FLUX 3.1 (`/v1/flux-3.1-image`, docs/v3/decisions.md
   *  D9.1) differs in four ways: `mode` ("quality" or "fast"); `grounding` is the string "off", not a boolean (a boolean is a 422
   *  that cannot be repaired by dropping a field); sizes are `match_first_image` where FLUX 3 said `match_input`; and an `auto`
   *  aspect ratio is chosen from the prompt, not from the photo, so an edit must ask for the first image's. */
  static requestBody(path, prompt, refs, resolution, aspect, mode = null) {
    const safety = Number.parseInt(env('BFL_SAFETY_TOLERANCE'), 10) || 2;
    if (bflFamily(path) === 'flux31') {
      return {
        prompt, aspect_ratio: refs.length ? (aspect === 'auto' ? 'match_first_image' : aspect) : (aspect !== 'auto' ? aspect : '4:3'),
        resolution: resolution31(resolution, refs.length > 0), safety_tolerance: safety, output_format: 'jpeg', grounding: 'off', mode: bflMode(mode),
      };
    }
    const body = {
      prompt, aspect_ratio: refs.length ? aspect : (aspect !== 'auto' ? aspect : '4:3'),
      resolution, safety_tolerance: safety,
      output_format: 'jpeg', grounding: false,
    };
    if (resolution === 'match_input' && (!refs.length || path.includes('klein'))) {
      delete body.resolution;
      if (!refs.length) body.resolution = '1k';
    }
    return body;
  }

  /** Only BFL's own hosts may receive the API key (the polling URL comes from a response body). */
  trustedHost(url) {
    try {
      const u = new URL(url);
      const b = new URL(this.base);
      return u.protocol === b.protocol && (u.host === b.host || u.hostname.endsWith('.bfl.ai') || u.hostname === 'bfl.ai');
    } catch { return false; }
  }

  async #readStatus(url, signal) {
    const res = await fetch(url, { headers: { 'x-key': this.key, accept: 'application/json' }, signal, redirect: 'error' });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`poll returned HTTP ${res.status}`);
    }
    return res.json();
  }

  #outstanding(code, message, poll) {
    if (!poll) return new BflTaskOutstanding(code, message);
    return new BflTaskOutstanding(code, message, async (signal) => {
      const result = await this.#readStatus(poll, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
      return FINISHED.includes(result?.status);
    });
  }

  /** resolution "match_input" keeps the first reference's exact size (an edit that keeps the photo's geometry).
   *  Every call logs where its time went: how long BFL took to accept it (and the busy answers first), the wait in BFL's
   *  queue, the render itself and the download, so slow runs can be traced from the log. Returns a Buffer.
   *
   *  `opts.busyMode`: by default a 429 (or 5xx) is waited out here, with back-off, for up to BFL_BUSY_WAIT_S, then the call
   *  fails with `bfl_busy`. With 'throw' (the render broker's mode) a 429 throws LaneBusy at once so the broker can put the
   *  job back in line. Lost gateway acknowledgements retain the slot. Other 5xx and definite connection failures are retried here, ending in
   *  `bfl_unavailable` (not `bfl_busy`: the account was not the problem). */
  async generate(path, prompt, refs, resolution, aspect = 'auto', timeout = 300, tag = '', opts = {}) {
    try {
      const buf = await this.#generate(path, prompt, refs, resolution, aspect, timeout, tag, opts.busyMode === 'throw', opts.mode, opts.onAccepted);
      this.creditsEmptyLogged = false;
      this.stats.ok++;
      this.stats.path(bflModelId(path, opts.mode)).ok++;
      return buf;
    } catch (e) {
      if (e instanceof LaneBusy) { this.stats.busy_handed_back++; throw e; } // not a failure: the broker retries it
      const code = e instanceof RenderError ? e.code : 'provider_error';
      this.stats.failed[code] = (this.stats.failed[code] || 0) + 1;
      if (code === 'bfl_busy') this.stats.busy_giveups++;
      throw e;
    }
  }

  async #generate(path, prompt, refs, resolution, aspect, timeout, tag, throwOnBusy, modeArg = null, onAccepted = null) {
    const family = bflFamily(path), mode = family === 'flux31' ? bflMode(modeArg) : null;
    const bs = this.stats, ps = bs.path(bflModelId(path, mode));
    const t0 = now();
    const body = BFL.requestBody(path, prompt, refs, resolution, aspect, mode);
    for (const k of new Set([...(this.refused.get(path) || []), ...BFL.knownRefused(path)])) delete body[k];
    if (refs.length) body.images = refs.slice(0, 10).map((r) => b64(r));
    const headers = { 'x-key': this.key, accept: 'application/json', 'content-type': 'application/json' };
    const suffix = tag ? ` [${tag}]` : '';
    let job = null, busy = 0, waited = 0, netTries = 0;
    const busyBudget = Number(env('BFL_BUSY_WAIT_S')) || 90;
    for (let attempt = 0; attempt < 12; attempt++) {
      let r;
      bs.submissions++; ps.submissions++;
      try {
        r = await fetch(this.base + path, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
      } catch (e) {
        bs.net_errors++;
        // Retry only when the request certainly never reached BFL (so a retry cannot bill twice).
        if (CONNECT_ERRORS.has(errCode(e)) && ++netTries < 3) { await sleep(1000 * netTries); continue; }
        if (!CONNECT_ERRORS.has(errCode(e))) throw new BflTaskOutstanding('bfl_unreachable', errMessage(e));
        throw new RenderError('bfl_unreachable', errMessage(e));
      }
      if (r.status === 429) { bs.http429++; ps.http429++; } else if (r.status >= 500) bs.http5xx++; else if (r.status >= 400) bs.http4xx++;
      if (r.status === 402) { // the account has no credits: nothing was drawn or billed, and waiting or resending cannot help
        await r.arrayBuffer().catch(() => {});
        if (!this.creditsEmptyLogged) { // once per outage (a success re-arms it), not once per render
          this.creditsEmptyLogged = true;
          log.error('bfl_credits_empty: BFL answered HTTP 402 (insufficient credits) on %s%s; add credits. Renders fall back to the next provider until then', path, suffix);
        }
        throw new RenderError('bfl_credits_empty', 'BFL credits are empty (HTTP 402)');
      }
      if (r.status === 429 && throwOnBusy) {
        await r.arrayBuffer().catch(() => {});
        throw new LaneBusy(Number(r.headers.get('retry-after')) || 0);
      }
      if (throwOnBusy && (r.status === 502 || r.status === 504)) {
        // The gateway lost the upstream response. Reposting could start a second paid task.
        await r.body?.cancel();
        throw new BflTaskOutstanding('bfl_unavailable', `gateway returned HTTP ${r.status}`);
      }
      if (r.status === 429 || r.status >= 500) {
        busy++;
        const hint = Number(r.headers.get('retry-after')) || 0;
        const delay = Math.max(hint, Math.min(10.0, 1.5 * 2 ** Math.min(busy - 1, 3))) * (0.85 + Math.random() * 0.4);
        await r.arrayBuffer().catch(() => {});
        if (waited + delay > busyBudget) break;
        log.info('BFL %s busy (HTTP %s), retry %d in %ss%s', path, r.status, busy, delay.toFixed(1), suffix);
        await sleep(delay * 1000);
        waited += delay;
        continue;
      }
      if (r.status === 422) {
        // BFL models differ in which optional fields they take. Drop the optional fields the API names as forbidden and resend.
        const extra = new Set();
        try {
          for (const d of (await r.clone().json()).detail || []) {
            const loc = d.loc || [];
            if (d.type === 'extra_forbidden' && loc.length === 2 && loc[0] === 'body') extra.add(loc[1]);
          }
        } catch { /* not JSON */ }
        for (const k of [...extra]) if (!(k in body) || k === 'prompt' || k === 'images') extra.delete(k);
        if (extra.size) {
          log.info('BFL %s does not take %s; resending without', path, [...extra].sort().join(', '));
          for (const k of extra) delete body[k];
          this.refused.set(path, new Set([...(this.refused.get(path) || []), ...extra]));
          continue;
        }
      }
      if (r.status >= 400) throw new RenderError('bfl_rejected', `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      try { job = await r.json(); }
      catch (e) { throw new BflTaskOutstanding('bfl_bad_response', errMessage(e)); }
      if (!job?.polling_url && !job?.id) throw new BflTaskOutstanding('bfl_bad_response', 'missing task handle');
      break;
    }
    if (!job) {
      log.warn('BFL %s: not accepted after %d busy answers and %ds%s', path, busy, Math.round(now() - t0), suffix);
      if (throwOnBusy) throw new RenderError('bfl_unavailable', 'BFL kept answering with server errors'); // 429s never get here in this mode
      throw new RenderError('bfl_busy', 'BFL did not accept the request');
    }
    const tAcc = now();
    const reported = job.cost === null || job.cost === undefined ? NaN : Number(job.cost); // credits; null / missing = BFL did not say
    if (Number.isFinite(reported)) { bs.reported_n++; bs.reported_cost += reported; }
    // A caller may ask to be told, the moment BFL has accepted the task, what BFL says it costs (credits; null if it did not say), so a
    // paid script can keep its own books per call. A hook must never fail a render.
    if (typeof onAccepted === 'function') {
      try { onAccepted({ cost: Number.isFinite(reported) ? reported : null, input_mp: job.input_mp ?? null, output_mp: job.output_mp ?? null, path, mode }); } catch { /* ignored */ }
    }
    bs.accepted++;
    bs.t.accepted.add(tAcc - t0);
    const byId = job.id ? `${this.base}/v1/get_result?id=${encodeURIComponent(job.id)}` : null;
    const poll = job.polling_url || byId;
    if (!this.trustedHost(poll)) throw this.#outstanding('bfl_bad_url', 'polling URL is not a BFL address', byId);
    const deadline = now() + timeout;
    let delay = 0.5, tWork = null;
    while (now() < deadline) {
      await sleep(delay * 1000);
      delay = Math.min(delay * 1.25, 1.5);
      let g;
      try {
        g = await this.#readStatus(poll, AbortSignal.timeout(30000));
      } catch { continue; }
      const st = String(g?.status ?? '');
      if (tWork === null && ((g?.progress !== undefined && g.progress !== null && g.progress !== 0) || !['Pending', 'Queued', ''].includes(st))) tWork = now();
      if (st === 'Ready') {
        const url = g.result?.sample;
        if (!url || !/^https:\/\//i.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)/i.test(url)) throw new RenderError('bfl_empty', 'no sample in result');
        const tReady = now();
        const img = await fetch(url, { signal: AbortSignal.timeout(90000) });
        if (!img.ok) throw new RenderError('bfl_download', `HTTP ${img.status}`);
        const len = Number(img.headers.get('content-length')) || 0;
        if (len > MAX_RESULT_BYTES) throw new RenderError('bfl_download', 'result is too large');
        const buf = Buffer.from(await img.arrayBuffer());
        if (buf.length > MAX_RESULT_BYTES) throw new RenderError('bfl_download', 'result is too large');
        bs.t.download.add(now() - tReady);
        if (tWork !== null) { bs.t.queued.add(tWork - tAcc); bs.t.render.add(tReady - tWork); } else bs.t.unsplit.add(tReady - tAcc);
        const queued = tWork !== null && tWork > tAcc + 0.6 ? `, queued at BFL ${(tWork - tAcc).toFixed(1)}s` : '';
        log.info('BFL %s%s: accepted in %ss (%d busy), ready %ss later%s, download %ss; %ss in all%s', path, suffix,
          (tAcc - t0).toFixed(1), busy, (tReady - tAcc).toFixed(1), queued, (now() - tReady).toFixed(1), (now() - t0).toFixed(1),
          (mode ? `; mode ${mode}` : '') + (Number.isFinite(reported) ? `; BFL reported cost ${reported}` : '')
            + (job.output_mp != null && Number.isFinite(Number(job.output_mp)) ? ` (${Number(job.output_mp)} MP out)` : ''));
        return buf;
      }
      if (['Error', 'Failed', 'Content Moderated', 'Request Moderated', 'Task not found'].includes(st)) {
        const code = 'bfl_' + st.toLowerCase().replaceAll(' ', '_');
        const detail = JSON.stringify(g.details ?? '').slice(0, 200);
        if (!FINISHED.includes(st)) throw this.#outstanding(code, detail, poll); // 'Task not found': it may still be running
        throw new RenderError(code, detail);
      }
    }
    throw this.#outstanding('bfl_timeout', 'render took too long', poll);
  }
}
