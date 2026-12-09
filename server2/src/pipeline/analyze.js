// Photo analysis: Gemini scene facts on this server, perception on the Modal GPU API (or here, with heuristics).
import { PRIORITY } from '../broker.js';
import { env } from '../config.js';
import { Trace, flowLine } from '../flow.js';
import { log } from '../log.js';
import { b64, errMessage, jsonable, now, retry, sleep } from '../util.js';

/** Modal proxy-token headers. The token can only call this workspace's web endpoints; it is not an API token. */
export function perceptionHeaders() {
  if (env('MODAL_PROXY_TOKEN_ID') && env('MODAL_PROXY_TOKEN_SECRET')) {
    return { 'Modal-Key': env('MODAL_PROXY_TOKEN_ID'), 'Modal-Secret': env('MODAL_PROXY_TOKEN_SECRET') };
  }
  return {};
}

const perceptionBase = () => env('PERCEPTION_URL').replace(/\/+$/, '');

class HttpError extends Error { constructor(status, text) { super(`HTTP ${status}${text ? ': ' + text : ''}`); this.status = status; } }

const transient = (e) => e instanceof HttpError ? [408, 425, 429, 500, 502, 503, 504].includes(e.status)
  : ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'EAI_AGAIN'].includes(e?.cause?.code || e?.code);

/** POST the work-size photo and the scene facts to the Modal GPU endpoint. Only image data and facts leave this server;
 *  no key, token or session data is sent. `PERCEPTION_TIMEOUT` is a total deadline (Python's was per read) and transient
 *  failures (502/503, a dropped connection while Modal scales) are retried before falling back to the heuristic reader. */
export async function remoteAnalyze(imageBytes, facts, trace = null) {
  const deadline = now() + (Number(env('PERCEPTION_TIMEOUT')) || 600);
  const tries = 3;
  return retry(async (attempt) => {
    const left = deadline - now();
    if (left < 5) throw new Error('perception deadline passed');
    const t = now();
    trace?.send('Modal GPU reader', `photo sent for reading (${(imageBytes.length / 1024).toFixed(0)} KB${attempt ? `, try ${attempt + 1} of ${tries}` : ''}); a cold container boots and loads its models first`);
    try {
      const r = await fetch(perceptionBase() + '/analyze', {
        method: 'POST', headers: { ...perceptionHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ image: b64(imageBytes), facts: jsonable(facts || {}) }), signal: AbortSignal.timeout(Math.max(1000, Math.floor(left * 1000))),
      });
      if (!r.ok) throw new HttpError(r.status, (await r.text().catch(() => '')).slice(0, 120));
      const d = await r.json();
      return { npz: Buffer.from(d.npz, 'base64'), summary: d.summary, outline: Buffer.from(d.outline, 'base64') };
    } catch (e) {
      const again = attempt < tries - 1 && transient(e);
      trace?.fail('Modal GPU reader', e instanceof HttpError ? `http_${e.status}` : 'unreachable', `${errMessage(e)} after ${(now() - t).toFixed(1)} s${again ? '; trying again shortly' : ''}`);
      throw e;
    }
  }, { tries, baseMs: 1500, shouldRetry: transient });
}

export async function remoteStatus() {
  const r = await fetch(perceptionBase() + '/status', { headers: perceptionHeaders(), signal: AbortSignal.timeout(900_000) });
  if (!r.ok) throw new HttpError(r.status);
  return r.json();
}

const warm = { started: 0 };
export const WARM_EVERY_S = 60;
const COLD_START_GUESS_S = 5;

/** Start the Modal GPU container before the photo arrives, so its cold start (container boot plus model load) overlaps with
 *  the user answering questions. The ping is GET /status: Modal holds it until the models have loaded. It never blocks the
 *  caller, runs at most once per WARM_EVERY_S across all sessions, and not at all once this session's photo is read. */
export function warmPerception(sess = null) {
  if (!env('PERCEPTION_URL')) return;
  if (sess && (sess.photo || {}).status === 'ready') return;
  if (now() - warm.started < WARM_EVERY_S) return;
  warm.started = now();
  const t = now();
  const tag = sess?._id ? `photo ${String(sess._id).slice(0, 8)}` : 'photo (any visitor)';
  flowLine(tag, 'send', 'Modal GPU reader', 'warm-up ping sent: wakes the GPU container if it is asleep (a cold start is the container booting and loading its models)');
  remoteStatus().then(
    () => {
      const s = now() - t;
      log.info('GPU endpoint warm (%ss)', s.toFixed(1));
      // Modal holds the ping until the models are loaded, so a long wait means the container was cold (a guess from the time, not a flag Modal sends).
      flowLine(tag, 'ok', 'Modal GPU reader', s >= COLD_START_GUESS_S ? `GPU ready after ${s.toFixed(1)} s: it was a cold start (container boot + model load)` : `GPU ready after ${s.toFixed(1)} s: it was already warm`);
    },
    (e) => {
      log.info('GPU warm-up ping ended without an answer after %ss: %s', (now() - t).toFixed(1), e?.name || errMessage(e));
      flowLine(tag, 'fail', 'Modal GPU reader', `warm-up ping ended without an answer after ${(now() - t).toFixed(1)} s: ${e?.name || errMessage(e)}`);
    },
  );
}
export function _resetWarm() { warm.started = 0; }

/** Read a photo: Gemini facts first (cheap; can reject the photo before any GPU is paid for), then the GPU endpoint, then
 *  this server's heuristic reader. Returns { rejected } or { npz, summary, outline }. */
export async function analyze(rt, workJpeg, sid = '') {
  let facts = {};
  const t0 = now();
  const trace = new Trace(`photo ${String(sid).slice(0, 8)}`);
  trace.start(`reading the uploaded photo (${(workJpeg.length / 1024).toFixed(0)} KB work copy)`);
  if (rt.gemini.enabled) {
    trace.send('Gemini scene facts', 'photo sent: is it a building front, how many floors');
    try {
      // A visitor's first look depends on this answer: first in line in the Gemini lane.
      facts = (await rt.viaBroker({ lane: 'gemini', sid, priority: PRIORITY.FIRST, kind: 'facts' }, (m) => rt.gemini.sceneFacts(workJpeg, m))) || {};
      if (Object.keys(facts).length) trace.ok('Gemini scene facts', `answer received in ${(now() - t0).toFixed(1)} s${Number.isFinite(Number(facts.floors)) ? ` (${facts.floors} floors seen)` : ''}`);
      else trace.fail('Gemini scene facts', 'no_answer', `no answer after ${(now() - t0).toFixed(1)} s: the photo read goes on without facts`);
    } catch (e) { log.warn('scene facts failed: %s', errMessage(e)); trace.fail('Gemini scene facts', 'error', `${errMessage(e)}: the photo read goes on without facts`); }
    log.info('photo read: scene facts %ss', (now() - t0).toFixed(1));
  } else trace.skip('Gemini scene facts', 'no Gemini key or service account is set');
  // Gemini already says this is not a building front: reject now instead of spending ~40 s on the GPU first.
  const bad = (Array.isArray(facts.issues) ? facts.issues : []).filter((i) => i && typeof i === 'object' && ['not_building', 'interior'].includes(i.code));
  if (facts.is_building_exterior === false || bad.length) {
    trace.fail('photo check', 'not_building', 'Gemini says this is not the front of a building: the photo is rejected before the GPU is paid for');
    return { rejected: (bad[0] && bad[0].text) || 'We could not find a building front in this photo. Please take a photo of the whole front from the street.' };
  }
  const t1 = now();
  if (env('PERCEPTION_URL')) {
    try {
      const res = await remoteAnalyze(workJpeg, facts, trace);
      log.info('photo read: GPU endpoint %ss (total %ss)', (now() - t1).toFixed(1), (now() - t0).toFixed(1));
      const fl = res.summary?.floors;
      trace.ok('Modal GPU reader', `photo read arrived after ${(now() - t1).toFixed(1)} s${fl !== undefined && fl !== null ? ` (${fl} floors)` : ''}`).end();
      return res;
    } catch (e) {
      log.error('GPU perception endpoint failed after %ss, reading the photo on this server instead: %s', (now() - t1).toFixed(1), errMessage(e));
      trace.fallback('this server', 'the GPU reader did not answer; local heuristics read the photo');
    }
  } else trace.skip('Modal GPU reader', 'PERCEPTION_URL is not set');
  const t2 = now();
  trace.send('this server', 'reading the photo here (no GPU)');
  const res = await rt.vision.run('readPhoto', { workJpeg, facts });
  log.info('photo read: on this server %ss (total %ss)', (now() - t2).toFixed(1), (now() - t0).toFixed(1));
  trace.ok('this server', `photo read in ${(now() - t2).toFixed(1)} s`).end();
  return { npz: Buffer.from(res.npz), summary: res.summary, outline: Buffer.from(res.outline) };
}

export { sleep };
