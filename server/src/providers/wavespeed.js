// WaveSpeed AI client: the second image provider, used when Black Forest Labs cannot draw an image. It runs the SAME model as the
// primary, FLUX 3.1 Image in Quality mode, so a visitor who falls back here gets the same kind of picture.
//
// Written from the user's sample and WaveSpeed's documentation (https://wavespeed.ai/docs/rest-api, /docs/upload-files-api,
// /docs/error-codes and the model pages of black-forest-labs/flux-3.1-image, read 2026-12-07). NOT yet run against the real
// service: no WAVESPEED_API_KEY was set when it was written.
//
//   POST /api/v3/media/uploads                {filename, size, content_type}  -> {download_url, upload: {method, url, headers}}
//   PUT  <upload.url>                         the bytes, with upload.headers and NO Authorization header
//   POST /api/v3/<model>/edit                 {prompt, images: [download_url...], resolution, mode, output_format}  -> {id}
//   POST /api/v3/<model>/text-to-image        the same without images, with aspect_ratio (when there is no photo)
//   GET  /api/v3/predictions/<id>/result      until status is completed | failed | cancelled | timeout | deleted
//
// Photos are uploaded first because the documentation does not say that data URIs are accepted. WaveSpeed keeps uploaded files for
// 7 days (their documentation), so a visitor's building photo is stored there for that long when a render falls back to them.
//
// Money rules: the submit POST is sent exactly once. WaveSpeed's documentation warns that a repeat may create and bill a second task,
// so it is repeated only when the request certainly never left this machine (the connection could not be opened). Uploads and
// polls cost nothing and are retried. The API key goes only to the host of WAVESPEED_BASE: never to the upload address or the
// address the finished image is downloaded from.
import sharp from 'sharp';
import { env } from '../config.js';
import { LaneBusy, RenderError } from '../errors.js';
import { log } from '../log.js';
import { bflMode } from '../pricing.js';
import { errMessage, now, sleep } from '../util.js';

export const WAVESPEED_DEFAULT_MODEL = 'black-forest-labs/flux-3.1-image';

const MAX_RESULT_BYTES = 80 * 1024 * 1024;
// The model takes images of at most 4 MP and at least 256 px a side. Our canvases are 3.98 MP, right at the edge, so they are shrunk a little.
const MAX_INPUT_MP = 3.7;
const MIN_INPUT_SIDE = 256;
const MAX_IMAGES = 10;
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
const DONE_BADLY = new Set(['failed', 'cancelled', 'timeout', 'deleted']);

const errCode = (e) => e?.cause?.code || e?.code;
const httpsOrLocal = (u) => /^https:\/\//i.test(String(u)) || /^http:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(String(u));
const mimeOf = (buf) => (Buffer.from(buf).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'image/png' : 'image/jpeg');

// What the app's size names come to in megapixels (BFL's own meaning of "2k" is 2048 x 2048).
const MP_OF_LABEL = { '768sq': 0.59, '768': 0.59, '1k': 1.05, '1.5k': 2.36, '2k': 4.19, '4k': 16.8 };

/** WaveSpeed's size tier ("1k", "2k", "4k") for a render. Its price list ($0.03, $0.06, $0.28 on Quality) is BFL's own FLUX 3.1 list
 *  for 1, 2 and 4 megapixels, so the tiers are read as those sizes: a 4 MP design asks for "4k". `resolution` is the app's name or
 *  "match_input" (then `megapixels` is the canvas). The size that really comes back is written to the log and the flow trace. */
export function wavespeedResolution(resolution, megapixels = null) {
  const r = String(resolution || '').toLowerCase();
  const mp = r === 'match_input' || r === 'match_first_image' ? megapixels : MP_OF_LABEL[r];
  if (!Number.isFinite(mp) || mp <= 0) return '4k'; // size unknown: the app's own final size
  return mp <= 1.1 ? '1k' : mp <= 2.05 ? '2k' : '4k';
}

/** Bring an image inside the model's limits: at most `maxMp` megapixels, at least 256 px on each side. */
export async function fitForWaveSpeed(buf, maxMp = MAX_INPUT_MP) {
  const data = Buffer.from(buf);
  try {
    const m = await sharp(data).metadata();
    const w = m.width || 0, h = m.height || 0;
    if (!w || !h) return data;
    const tooBig = w * h > maxMp * 1e6;
    const tooSmall = Math.min(w, h) < MIN_INPUT_SIDE;
    if (!tooBig && !tooSmall) return data;
    const k = tooBig ? Math.sqrt((maxMp * 1e6) / (w * h)) : MIN_INPUT_SIDE / Math.min(w, h);
    return await sharp(data).resize(Math.max(MIN_INPUT_SIDE, Math.floor(w * k)), Math.max(MIN_INPUT_SIDE, Math.floor(h * k)), { fit: 'fill' }).jpeg({ quality: 92 }).toBuffer();
  } catch { return data; } // not decodable here: let the service say so
}

/** The reason code for a failure the service describes (its numeric task code and its text). */
function codeFor(taskCode, text, status = '', fallback = 'wavespeed_failed') {
  const c = Number(taskCode);
  const t = String(text || '');
  if (c === 1407 || /insufficient.{0,3}(credit|balance|funds)|not enough (credit|balance)|top up/i.test(t)) return 'wavespeed_credits_empty';
  if (c === 1200 || /moderat|content policy|nsfw|safety/i.test(t)) return 'wavespeed_moderated';
  if (c === 1400 || c === 1401 || c === 1402) return 'wavespeed_rejected';
  if (c === 5004 || status === 'timeout') return 'wavespeed_timeout';
  return fallback;
}

const textOf = (body) => {
  const d = body?.data;
  const s = d?.error || body?.message || body?.error || '';
  return typeof s === 'string' ? s.slice(0, 200) : JSON.stringify(s).slice(0, 200);
};

export class WaveSpeed {
  constructor() {
    this.key = env('WAVESPEED_API_KEY');
    this.base = env('WAVESPEED_BASE').replace(/\/+$/, '');
    this.stats = { since: now(), submissions: 0, accepted: 0, ok: 0, http429: 0, uploads: 0, failed: {} };
    this.accountLogged = false;
  }

  get enabled() { return !!this.key; }

  /** The model family on WaveSpeed (blank setting = FLUX 3.1 Image). */
  get model() { return (env('WAVESPEED_MODEL') || WAVESPEED_DEFAULT_MODEL).replace(/^\/+|\/+$/g, ''); }

  snapshot() { return { ...this.stats, failed: { ...this.stats.failed }, model: this.model }; }

  /** The request body: an edit when there are images (the output follows image 1), else text-to-image. */
  static requestBody(prompt, imageUrls, resolution, aspect, mode = null) {
    const body = { prompt, resolution, mode: bflMode(mode), output_format: 'jpeg' };
    if (imageUrls.length) return { ...body, images: imageUrls };
    return { ...body, aspect_ratio: aspect && aspect !== 'auto' ? aspect : '4:3' };
  }

  #auth() { return { authorization: `Bearer ${this.key}`, accept: 'application/json' }; }

  /** What an HTTP error status from WaveSpeed's API means. */
  async #refusal(res, what) {
    const body = await res.json().catch(() => null);
    const text = textOf(body);
    const detail = `${what}: HTTP ${res.status}${text ? `: ${text}` : ''}`;
    let code;
    if (res.status === 401) code = 'wavespeed_auth';
    else if (res.status === 402) code = 'wavespeed_credits_empty';
    else if (res.status === 403) code = codeFor(body?.code, text, '', 'wavespeed_account');
    else if (res.status >= 500) code = 'wavespeed_unavailable';
    else code = codeFor(body?.data?.code ?? body?.code, text, '', 'wavespeed_rejected');
    if (['wavespeed_auth', 'wavespeed_account', 'wavespeed_credits_empty'].includes(code)) this.#accountTrouble(code, detail);
    return new RenderError(code, detail);
  }

  #accountTrouble(code, detail) {
    if (this.accountLogged) return; // once per outage (a success re-arms it), not once per render
    this.accountLogged = true;
    log.error('%s: WaveSpeed refused the account (%s); check WAVESPEED_API_KEY and the balance. Renders move on to the next provider', code, detail);
  }

  /** Upload one image and return the address the model is given. Costs nothing, so a lost answer is retried once. */
  async #upload(data, index, throwOnBusy) {
    const type = mimeOf(data);
    const filename = `ref-${index + 1}.${type === 'image/png' ? 'png' : 'jpg'}`;
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(`${this.base}/api/v3/media/uploads`, {
          method: 'POST', headers: { ...this.#auth(), 'content-type': 'application/json' },
          body: JSON.stringify({ filename, size: data.length, content_type: type }), signal: AbortSignal.timeout(30000), redirect: 'error',
        });
        if (r.status === 429) {
          this.stats.http429++;
          await r.arrayBuffer().catch(() => {});
          if (throwOnBusy) throw new LaneBusy(Number(r.headers.get('retry-after')) || 0);
          if (attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
          throw new RenderError('wavespeed_busy', 'upload kept answering HTTP 429');
        }
        if (r.status >= 500 && attempt < 1) { await r.arrayBuffer().catch(() => {}); await sleep(1000); continue; }
        if (!r.ok) throw await this.#refusal(r, 'upload');
        const body = await r.json();
        const d = body?.data ?? body;
        if (!d?.download_url || !d?.upload?.url) throw new RenderError('wavespeed_bad_response', `upload: ${textOf(body) || 'no upload address in the answer'}`);
        if (!httpsOrLocal(d.upload.url) || !httpsOrLocal(d.download_url)) throw new RenderError('wavespeed_bad_url', 'an upload address is not https');
        const put = await fetch(d.upload.url, { method: d.upload.method || 'PUT', headers: d.upload.headers || { 'content-type': type }, body: data, signal: AbortSignal.timeout(90000) });
        await put.arrayBuffer().catch(() => {});
        if (!put.ok) throw new RenderError('wavespeed_upload', `the file upload answered HTTP ${put.status}`);
        this.stats.uploads++;
        return d.download_url;
      } catch (e) {
        if (e instanceof LaneBusy || e instanceof RenderError) throw e;
        if (attempt < 1) { await sleep(1000); continue; }
        throw new RenderError('wavespeed_unreachable', `upload: ${errCode(e) || errMessage(e)}`);
      }
    }
  }

  /** Draw (or edit) one picture. `refs` are image buffers, the first is the photo; none = text-to-image. Returns a Buffer. Throws
   *  RenderError (wavespeed_auth, _account, _credits_empty, _rejected, _moderated, _failed, _timeout, _unavailable, _unreachable,
   *  _busy, _empty, _download, _upload, _bad_response) or, with `opts.busyMode === 'throw'` (the render broker's mode), LaneBusy. */
  async generate(prompt, refs, resolution = '4k', aspect = 'auto', timeout = 300, tag = '', opts = {}) {
    try {
      const buf = await this.#generate(prompt, refs, resolution, aspect, timeout, tag, opts.busyMode === 'throw');
      this.stats.ok++;
      this.accountLogged = false;
      return buf;
    } catch (e) {
      if (e instanceof LaneBusy) throw e; // not a failure: the broker retries it
      const code = e instanceof RenderError ? e.code : 'provider_error';
      this.stats.failed[code] = (this.stats.failed[code] || 0) + 1;
      throw e;
    }
  }

  async #generate(prompt, refs, resolution, aspect, timeout, tag, throwOnBusy) {
    const t0 = now();
    const suffix = tag ? ` [${tag}]` : '';
    const prepared = await Promise.all(refs.slice(0, MAX_IMAGES).map((r) => fitForWaveSpeed(r)));
    const urls = await Promise.all(prepared.map((r, i) => this.#upload(r, i, throwOnBusy)));
    const url = `${this.base}/api/v3/${this.model}/${urls.length ? 'edit' : 'text-to-image'}`;
    const body = JSON.stringify(WaveSpeed.requestBody(prompt, urls, resolution, aspect));
    let task = null;
    for (let attempt = 0, busy = 0; attempt < 3; attempt++) {
      let r;
      this.stats.submissions++;
      try {
        r = await fetch(url, { method: 'POST', headers: { ...this.#auth(), 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(90000), redirect: 'error' });
      } catch (e) {
        // Repeat only when the request certainly never reached WaveSpeed: anything else could create and bill a second task.
        if (CONNECT_ERRORS.has(errCode(e)) && attempt < 2) { await sleep(1000 * (attempt + 1)); continue; }
        throw new RenderError('wavespeed_unreachable', errCode(e) || errMessage(e));
      }
      if (r.status === 429) { // not accepted, so sending it again is safe
        this.stats.http429++;
        await r.arrayBuffer().catch(() => {});
        if (throwOnBusy) throw new LaneBusy(Number(r.headers.get('retry-after')) || 0);
        if (++busy > 3) throw new RenderError('wavespeed_busy', 'kept answering HTTP 429');
        await sleep(Math.max(Number(r.headers.get('retry-after')) || 0, 2 * busy) * 1000);
        attempt--;
        continue;
      }
      if (!r.ok) throw await this.#refusal(r, 'submit');
      let answer;
      try { answer = await r.json(); } catch (e) { throw new RenderError('wavespeed_bad_response', errMessage(e)); }
      task = answer?.data ?? answer;
      if (!task?.id) {
        const code = codeFor(answer?.code, textOf(answer), '', 'wavespeed_bad_response');
        if (code === 'wavespeed_credits_empty') this.#accountTrouble(code, textOf(answer));
        throw new RenderError(code, `submit: ${textOf(answer) || 'no prediction id in the answer'}`);
      }
      break;
    }
    this.stats.accepted++;
    const tAcc = now();
    const deadline = tAcc + timeout;
    const resultUrl = `${this.base}/api/v3/predictions/${encodeURIComponent(task.id)}/result`;
    let delay = 1, misses = 0;
    while (now() < deadline) {
      await sleep(delay * 1000);
      delay = Math.min(delay * 1.5, 2);
      let g;
      try { g = await fetch(resultUrl, { headers: this.#auth(), signal: AbortSignal.timeout(30000), redirect: 'error' }); } catch { if (++misses > 20) break; continue; }
      if (g.status === 429 || g.status >= 500) { await g.arrayBuffer().catch(() => {}); if (++misses > 20) break; continue; }
      if (!g.ok) throw await this.#refusal(g, 'result');
      const answer = await g.json().catch(() => null);
      const result = answer?.data ?? answer;
      const status = String(result?.status ?? '');
      if (DONE_BADLY.has(status)) {
        const code = codeFor(result?.code, result?.error, status);
        if (code === 'wavespeed_credits_empty') this.#accountTrouble(code, String(result?.error || ''));
        throw new RenderError(code, `${status}${result?.error ? `: ${String(result.error).slice(0, 200)}` : ''}`);
      }
      if (status !== 'completed') continue; // created, processing
      const out = result.outputs?.[0];
      if (typeof out !== 'string' || !httpsOrLocal(out)) throw new RenderError('wavespeed_empty', 'no image in the result');
      const tReady = now();
      const dl = await fetch(out, { signal: AbortSignal.timeout(90000) }); // no key: this is the image's own address
      if (!dl.ok) throw new RenderError('wavespeed_download', `HTTP ${dl.status}`);
      if ((Number(dl.headers.get('content-length')) || 0) > MAX_RESULT_BYTES) throw new RenderError('wavespeed_download', 'result is too large');
      const buf = Buffer.from(await dl.arrayBuffer());
      if (buf.length > MAX_RESULT_BYTES) throw new RenderError('wavespeed_download', 'result is too large');
      const size = await sharp(buf).metadata().then((m) => `${m.width}x${m.height}`, () => 'unreadable');
      log.info('WaveSpeed %s%s: asked %s, got %s; accepted in %ss, ready %ss later, download %ss; %ss in all', this.model, suffix, resolution, size,
        (tAcc - t0).toFixed(1), (tReady - tAcc).toFixed(1), (now() - tReady).toFixed(1), (now() - t0).toFixed(1));
      return buf;
    }
    throw new RenderError('wavespeed_timeout', `no result after ${Math.round(now() - tAcc)} s (the task may still finish and be billed)`);
  }
}
