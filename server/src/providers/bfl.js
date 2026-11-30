// Black Forest Labs FLUX client (the photoreal renders).
import { env } from '../config.js';
import { log } from '../log.js';
import { b64, errMessage, now, sleep } from '../util.js';

export class RenderError extends Error {
  constructor(code, text = '') {
    super(`${code}: ${text}`);
    this.code = code;
    this.text = text;
  }
}

const MAX_RESULT_BYTES = 80 * 1024 * 1024;
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

function errCode(e) { return e?.cause?.code || e?.code; }

export class BFL {
  constructor() {
    this.key = env('BFL_API_KEY');
    this.base = env('BFL_BASE').replace(/\/+$/, '');
    this.refused = new Map(); // path -> optional body fields that endpoint rejects
  }

  get enabled() { return !!this.key; }

  /** Optional fields each FLUX 3 endpoint's schema does not take (additionalProperties is false), so the first request
   *  does not cost a 422 round trip: flux-3-image has no output_format; klein has no grounding. */
  static knownRefused(path) {
    if (path.includes('klein')) return new Set(['grounding']);
    if (path.includes('flux-3-image')) return new Set(['output_format']);
    return new Set();
  }

  /** Only BFL's own hosts may receive the API key (the polling URL comes from a response body). */
  trustedHost(url) {
    try {
      const u = new URL(url);
      const b = new URL(this.base);
      return u.protocol === b.protocol && (u.host === b.host || u.hostname.endsWith('.bfl.ai') || u.hostname === 'bfl.ai');
    } catch { return false; }
  }

  /** resolution "match_input" keeps the first reference's exact size (an edit that keeps the photo's geometry).
   *  Every call logs where its time went: how long BFL took to accept it (and the busy answers first), the wait in BFL's
   *  queue, the render itself and the download, so slow runs can be traced from the log. Returns a Buffer. */
  async generate(path, prompt, refs, resolution, aspect = 'auto', timeout = 300, tag = '') {
    const t0 = now();
    const body = {
      prompt, aspect_ratio: refs.length ? aspect : (aspect !== 'auto' ? aspect : '4:3'),
      resolution, safety_tolerance: Number.parseInt(env('BFL_SAFETY_TOLERANCE'), 10) || 2,
      output_format: 'jpeg', grounding: false,
    };
    if (resolution === 'match_input' && (!refs.length || path.includes('klein'))) {
      delete body.resolution;
      if (!refs.length) body.resolution = '1k';
    }
    for (const k of new Set([...(this.refused.get(path) || []), ...BFL.knownRefused(path)])) delete body[k];
    if (refs.length) body.images = refs.slice(0, 10).map((r) => b64(r));
    const headers = { 'x-key': this.key, accept: 'application/json', 'content-type': 'application/json' };
    const suffix = tag ? ` [${tag}]` : '';
    let job = null, busy = 0, waited = 0, netTries = 0;
    const busyBudget = Number(env('BFL_BUSY_WAIT_S')) || 90;
    for (let attempt = 0; attempt < 12; attempt++) {
      let r;
      try {
        r = await fetch(this.base + path, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
      } catch (e) {
        // Retry only when the request certainly never reached BFL (so a retry cannot bill twice).
        if (CONNECT_ERRORS.has(errCode(e)) && ++netTries < 3) { await sleep(1000 * netTries); continue; }
        throw new RenderError('bfl_unreachable', errMessage(e));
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
      job = await r.json();
      break;
    }
    if (!job) {
      log.warn('BFL %s: not accepted after %d busy answers and %ds%s', path, busy, Math.round(now() - t0), suffix);
      throw new RenderError('bfl_busy', 'BFL did not accept the request');
    }
    const tAcc = now();
    const poll = job.polling_url || `${this.base}/v1/get_result?id=${job.id}`;
    if (!this.trustedHost(poll)) throw new RenderError('bfl_bad_url', 'polling URL is not a BFL address');
    const deadline = now() + timeout;
    let delay = 0.5, tWork = null;
    while (now() < deadline) {
      await sleep(delay * 1000);
      delay = Math.min(delay * 1.25, 1.5);
      let g;
      try {
        g = await (await fetch(poll, { headers: { 'x-key': this.key, accept: 'application/json' }, signal: AbortSignal.timeout(30000) })).json();
      } catch { continue; }
      const st = String(g.status ?? '');
      if (tWork === null && ((g.progress !== undefined && g.progress !== null && g.progress !== 0) || !['Pending', 'Queued', ''].includes(st))) tWork = now();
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
        const queued = tWork !== null && tWork > tAcc + 0.6 ? `, queued at BFL ${(tWork - tAcc).toFixed(1)}s` : '';
        log.info('BFL %s%s: accepted in %ss (%d busy), ready %ss later%s, download %ss; %ss in all', path, suffix,
          (tAcc - t0).toFixed(1), busy, (tReady - tAcc).toFixed(1), queued, (now() - tReady).toFixed(1), (now() - t0).toFixed(1));
        return buf;
      }
      if (['Error', 'Failed', 'Content Moderated', 'Request Moderated', 'Task not found'].includes(st)) {
        throw new RenderError('bfl_' + st.toLowerCase().replaceAll(' ', '_'), JSON.stringify(g.details ?? '').slice(0, 200));
      }
    }
    throw new RenderError('bfl_timeout', 'render took too long');
  }
}
