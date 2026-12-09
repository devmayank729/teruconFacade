// Fake BFL / Gemini / Modal GPU / CRM servers for load tests and for tests of the broker (v3 plan, Phase 0).
//
// One in-process HTTP server. It is built to be faithful where the load test measures something:
//   * BFL enforces ONE account limit (24 active tasks by default) shared by every endpoint, Klein included, so a fallback to
//     Klein costs a slot exactly as it does on the real account. A task is active from the accepted submit until it is
//     ready. A submit above the limit answers 429 with retry-after: 1.
//   * A BFL task is polled as Pending (short) -> Processing (with a progress value) -> Ready, because BFLClient.generate()
//     tells "queued at BFL" from "rendering" by the first Processing/progress answer. A fake that stays Pending until
//     Ready would book all the time as queued.
//   * The GPU endpoint never runs the real photo reader per request. That read is synchronous OpenCV work, and in a load
//     test it would block the event loop that also serves SSE, HTTP and the fake BFL's polls, so the test would measure
//     itself. The response is computed once (prime()) and served after a simulated latency, cold or warm per container.
// Latencies are in seconds at TIME_SCALE=1 and are multiplied by `timeScale`. The app's own retry back-offs are NOT scaled,
// so a run with timeScale < 1 is a smoke test, not a baseline.
import http from 'node:http';
import crypto from 'node:crypto';
import sharp from 'sharp';

const readBody = (req) => new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c))); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = () => performance.now() / 1000;

/** Deterministic random numbers (mulberry32), so two runs with the same seed draw the same latencies. */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const DEFAULT_LATENCY = {
  // [mean, plus/minus] seconds from an accepted submit to Ready, at TIME_SCALE=1
  bfl: { full1k: [12, 4], full2k: [25, 8], klein1k: [4, 1], flux31fast: [7.7, 0.5], flux31quality: [9.8, 1.0] }, // flux31*: accepted to ready, measured on 4 MP edits on 2026-12-06 (fast 7.6-7.9 s, quality 9.2-10.6 s; FLUX 3's 25 s and 12 s remain placeholders)
  gemini: { facts: [3, 1], check: [2, 0.5], image: [20, 5], other: [1, 0.3] },
  // Modal: a container boot (models loading) and one photo read. Placeholders until measured on the real endpoint.
  gpu: { cold: 25, warm: 4 },
};

/** The scene facts Gemini returns for test/fixtures/facade4_14m.jpg: four storeys, bottom up, boxes on the 0-1000 grid. */
export const FACADE4_FACTS = {
  is_building_exterior: true, floors: 4, floors_confidence: 0.9, issues: [],
  storeys: [[738, 920, 'ground'], [557, 738, 'floor'], [375, 557, 'floor'], [193, 375, 'floor']].map(([y0, y1, kind]) => ({ kind, counted: true, box_2d: [y0, 192, y1, 808] })),
};

/** Which kind of render a BFL request is, from its prompt (the same markers the e2e test uses). */
export function classifyPrompt(prompt = '') {
  if (prompt.includes('Reproduce image 1 at higher resolution')) return 'hd';
  if (prompt.includes('ref_image_0')) return 'final';
  if (prompt.includes('Image 1 is a photograph')) return 'reel';
  return 'other';
}

/**
 * Start the fakes. Options:
 *   timeScale   multiplies every latency (default 1)
 *   seed        random seed for latency jitter (default 1)
 *   bflLimit    active tasks BFL allows per account (default 24)
 *   latency     overrides for DEFAULT_LATENCY (merged per group)
 *   facts       what Gemini's scene-facts call returns (default FACADE4_FACTS)
 *   lettering   what the lettering check answers (new_text), changeable with fake.set({ lettering })
 *   structure   the edit check's "added floors or balconies": true, false, or a number of times to answer true (fake.set)
 *   checkDown   true = the edit check answers HTTP 500
 *   bflRefuse   (prompt) => true: that BFL render ends as "Request Moderated" (fake.set)
 *   geminiNoImage (prompt) => true: the Gemini image model answers without a picture (fake.set)
 *   bflEmpty    true = BFL answers every render with HTTP 402 (no credits), counted in stats.bfl.http402 (fake.set)
 *   gpu         { response, maxInputs = 2, targetInputs = 1, maxContainers = 10, scaledownS = 300, failFirst = 0 }
 *               `response` = { npz, summary, outline } (base64 strings for npz and outline) to serve for every photo
 *               instead of the primed cache
 *   artDirector (body) => object, the Phase 4 art-director answer (default {}: the caller falls back to the solver); also
 *               fake.set({ artDirector, artDirectorDelayS }). { httpError, message } makes it an HTTP error.
 */
export async function startFakeProviders(opts = {}) {
  const timeScale = opts.timeScale ?? 1;
  const rand = rng(opts.seed ?? 1);
  const lat = {
    bfl: { ...DEFAULT_LATENCY.bfl, ...(opts.latency?.bfl || {}) },
    gemini: { ...DEFAULT_LATENCY.gemini, ...(opts.latency?.gemini || {}) },
    gpu: { ...DEFAULT_LATENCY.gpu, ...(opts.latency?.gpu || {}) },
  };
  const gpuOpt = { maxInputs: 2, targetInputs: 1, maxContainers: 10, scaledownS: 300, failFirst: 0, ...(opts.gpu || {}) };
  const state = {
    lettering: !!opts.lettering, facts: opts.facts || FACADE4_FACTS, structure: opts.structure || false, checkDown: !!opts.checkDown,
    bflRefuse: opts.bflRefuse || null, geminiNoImage: opts.geminiNoImage || null, bflEmpty: !!opts.bflEmpty,
  };
  // true / false, or "true for the next N checks"
  const structureNow = () => (typeof state.structure === 'number' ? state.structure-- > 0 : !!state.structure);
  const editPrompts = []; // the text of every edit check, for tests
  const bflRequests = []; // accepted request reference counts and prompts
  const bflPrompts = []; // the prompt of every accepted BFL render
  const directorCalls = []; // { prompt, schema, thinking } of every art-director call
  const draw = ([mean, spread]) => Math.max(0.05, mean + (rand() * 2 - 1) * spread) * timeScale;

  const stats = {
    bfl: { submissions: 0, accepted: 0, http429: 0, http422: 0, http402: 0, peakActive: 0, byPath: {}, byKind: {} },
    gemini: { facts: 0, check: 0, editCheck: 0, image: 0, palette: 0, artDirector: 0, artDirectorDropped: 0, other: 0 },
    gpu: { requests: 0, cacheMisses: 0, containersStarted: 0, peakConcurrent: 0, warmPings: 0, failed: 0 },
  };
  const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

  // ---------------------------------------------------------------- BFL
  const tasks = new Map(); // id -> { path, acceptedAt, pendingUntil, readyAt, ref, kind }
  const active = (t = clock()) => { let n = 0; for (const k of tasks.values()) if (k.readyAt > t) n++; return n; };
  const sweep = (t) => { if (tasks.size > 2000) for (const [id, k] of tasks) if (k.readyAt < t - 120 && tasks.size > 1000) tasks.delete(id); };

  function bflLatency(path, resolution, mode) {
    if (path.includes('klein')) return lat.bfl.klein1k;
    if (isFlux31(path)) return mode === 'fast' ? lat.bfl.flux31fast : lat.bfl.flux31quality;
    return resolution === '1k' || resolution === undefined ? lat.bfl.full1k : lat.bfl.full2k;
  }

  // FLUX 3.1 (/v1/flux-3.1-image) as BFL documents it (https://docs.bfl.ai/api-reference/utility/generate-an-image-with-flux-3-1,
  // read 2026-12-06): additionalProperties is false, `grounding` is the string auto|force|off (a boolean is a type error, which
  // dropping a field cannot repair), `mode` is fast|quality, sizes may be `match_first_image` (which needs an input image).
  const isFlux31 = (p) => /flux-3\.1-image/.test(p);
  const FLUX31_FIELDS = new Set(['prompt', 'images', 'mask', 'aspect_ratio', 'resolution', 'width', 'height', 'safety_tolerance', 'grounding',
    'bounding_boxes', 'version', 'mode', 'output_format', 'webhook_url', 'webhook_secret', 'user']);
  const FLUX31_ASPECTS = new Set(['21:9', '2:1', '16:9', '3:2', '7:5', '4:3', '5:4', '1:1', '4:5', '3:4', '5:7', '2:3', '9:16', '1:2', '9:21', 'match_first_image', 'auto']);
  const FLUX31_SIZES = new Set(['1MP', '2MP', '4MP', '8MP', '12MP', '16MP', '1k', '2k', '4k', 'hd', 'fhd', 'qhd', 'uhd', 'match_first_image', 'auto']);
  function flux31Problems(b) {
    const out = [], bad = (type, field, msg) => out.push({ type, loc: ['body', field], msg });
    for (const k of Object.keys(b)) if (!FLUX31_FIELDS.has(k)) bad('extra_forbidden', k, 'Extra inputs are not permitted');
    if (typeof b.prompt !== 'string') bad('missing', 'prompt', 'Field required');
    if ('mode' in b && !['fast', 'quality'].includes(b.mode)) bad('enum', 'mode', "Input should be 'fast' or 'quality'");
    if ('grounding' in b && !['auto', 'force', 'off'].includes(b.grounding)) bad('enum', 'grounding', "Input should be 'auto', 'force' or 'off'");
    if ('output_format' in b && !['jpeg', 'png'].includes(b.output_format)) bad('enum', 'output_format', "Input should be 'jpeg' or 'png'");
    if ('aspect_ratio' in b && !FLUX31_ASPECTS.has(b.aspect_ratio)) bad('enum', 'aspect_ratio', 'Input should be one of the listed aspect ratios');
    if ('resolution' in b && !FLUX31_SIZES.has(b.resolution)) bad('enum', 'resolution', 'Input should be one of the listed resolutions');
    if ('safety_tolerance' in b && !(Number.isInteger(b.safety_tolerance) && b.safety_tolerance >= 0 && b.safety_tolerance <= 7)) bad('int_range', 'safety_tolerance', 'Input should be 0 to 7');
    const imgs = Array.isArray(b.images) ? b.images : (typeof b.images === 'string' ? [b.images] : []);
    if ('images' in b && (imgs.length > 10 || imgs.some((x) => typeof x !== 'string'))) bad('too_long', 'images', 'At most 10 images, each a string');
    if ((b.aspect_ratio === 'match_first_image' || b.resolution === 'match_first_image') && !imgs.length) bad('value_error', 'aspect_ratio', 'match_first_image needs an input image');
    return out;
  }

  async function bflSubmit(path, req, res, body) {
    stats.bfl.submissions++;
    bump(stats.bfl.byPath, path);
    let b;
    try { b = JSON.parse(body.toString()); } catch { return send(res, 400, { detail: 'bad json' }); }
    // The two endpoints' schemas forbid these optional fields (additionalProperties is false); BFL answers 422.
    const forbidden = isFlux31(path) ? [] : (path.includes('klein') ? ['grounding'] : ['output_format']);
    const extra = forbidden.filter((k) => k in b);
    if (extra.length) {
      stats.bfl.http422++;
      return send(res, 422, { detail: extra.map((k) => ({ type: 'extra_forbidden', loc: ['body', k], msg: 'Extra inputs are not permitted' })) });
    }
    const problems = isFlux31(path) ? flux31Problems(b) : [];
    if (problems.length) {
      stats.bfl.http422++;
      return send(res, 422, { detail: problems });
    }
    if (state.bflEmpty || opts.bflCredits === false) { // no credits: startFakeProviders({ bflCredits: false }) or fake.set({ bflEmpty: true })
      stats.bfl.http402 = (stats.bfl.http402 || 0) + 1;
      return send(res, 402, { detail: 'Insufficient credits' });
    }
    const t = clock();
    if (active(t) >= (opts.bflLimit ?? 24)) {
      stats.bfl.http429++;
      return send(res, 429, { detail: 'too many active tasks' }, { 'retry-after': '1' });
    }
    const id = crypto.randomUUID();
    const total = draw(bflLatency(path, b.resolution, b.mode));
    const pend = Math.min(total * 0.5, (0.5 + rand() * 0.5) * timeScale);
    const kind = classifyPrompt(b.prompt);
    const refused = !!state.bflRefuse?.(String(b.prompt));
    tasks.set(id, { path, acceptedAt: t, pendingUntil: t + pend, readyAt: t + total, ref: (b.images || [])[0] || null, kind, refused });
    stats.bfl.accepted++;
    bflPrompts.push(b.prompt);
    bflRequests.push({ path, prompt: b.prompt, nRefs: (b.images || []).length, body: { ...b, images: undefined, prompt: undefined } });
    bump(stats.bfl.byKind, kind);
    stats.bfl.peakActive = Math.max(stats.bfl.peakActive, active(t));
    sweep(t);
    const base = `http://${req.headers.host}`;
    // FLUX 3.1 reports what the request costs in credits (1 credit = $0.01); for a 4 MP edit BFL reported 5.5 (fast) and 14 (quality) on 2026-12-06.
    const reported = isFlux31(path) ? { cost: b.mode === 'fast' ? 5.5 : 14, input_mp: 4, output_mp: 3.98 } : {};
    return send(res, 200, { id, polling_url: `${base}/poll/${id}`, ...reported });
  }

  function bflPoll(id, res, base) {
    const k = tasks.get(id);
    if (!k) return send(res, 200, { status: 'Task not found' });
    const t = clock();
    if (t < k.pendingUntil) return send(res, 200, { id, status: 'Pending' });
    if (k.refused) return send(res, 200, { id, status: 'Request Moderated', details: { 'Moderation Reasons': ['Protected Content'] } });
    if (t < k.readyAt) {
      const progress = Math.min(0.95, Math.max(0.05, (t - k.pendingUntil) / Math.max(1e-6, k.readyAt - k.pendingUntil)));
      return send(res, 200, { id, status: 'Processing', progress: Math.round(progress * 100) / 100 });
    }
    return send(res, 200, { id, status: 'Ready', result: { sample: `${base}/sample/${id}.jpg` } });
  }

  /** The "render": the first reference, a little darker and warmer, same size, so the real vision steps run on it. */
  async function renderSample(ref) {
    if (!ref) return sharp({ create: { width: 1024, height: 768, channels: 3, background: { r: 180, g: 170, b: 160 } } }).jpeg({ quality: 90 }).toBuffer();
    return sharp(Buffer.from(ref, 'base64')).modulate({ brightness: 0.92 }).tint({ r: 255, g: 240, b: 225 }).jpeg({ quality: 92 }).toBuffer();
  }

  // ---------------------------------------------------------------- Gemini
  async function gemini(req, res, body) {
    const b = JSON.parse(body.toString());
    const cfg = b.generationConfig || {};
    const props = cfg.responseSchema?.properties || {};
    const reply = (obj) => send(res, 200, { candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });
    if ((cfg.responseModalities || []).includes('IMAGE')) {
      stats.gemini.image++;
      await sleep(draw(lat.gemini.image) * 1000);
      if (state.geminiNoImage?.((b.contents?.[0]?.parts || []).map((x) => x.text || '').join(''))) return reply({});
      const part = (b.contents?.[0]?.parts || []).find((p) => p.inlineData?.data);
      const img = await renderSample(part?.inlineData?.data);
      return send(res, 200, { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: img.toString('base64') } }] } }] });
    }
    if ('is_building_exterior' in props) { stats.gemini.facts++; await sleep(draw(lat.gemini.facts) * 1000); return reply(state.facts); }
    if ('added_floors_or_balconies' in props) {
      stats.gemini.check++;
      stats.gemini.editCheck++;
      editPrompts.push((b.contents?.[0]?.parts || []).map((x) => x.text || '').join(''));
      await sleep(draw(lat.gemini.check) * 1000);
      if (state.checkDown) return send(res, 500, { error: { code: 500, message: 'internal' } });
      return reply({ new_text: state.lettering, added_floors_or_balconies: structureNow(), added_or_moved_openings: false, changed_outside_area: false, looks_photographic: 4 });
    }
    if ('new_text' in props) { stats.gemini.check++; await sleep(draw(lat.gemini.check) * 1000); return reply({ new_text: state.lettering }); }
    if ('palette' in props) {
      stats.gemini.palette++;
      await sleep(draw(lat.gemini.other) * 1000);
      return reply({ palette: ['#b5653d', '#e3ddd1'], style: 'contemporary', systems: [{ key: 'terracotta' }], finish: 'matte', pattern: 'horizontal', has_glass: true });
    }
    if ('picks' in props) { // Phase 4: the art director
      stats.gemini.artDirector++;
      res.on('close', () => { if (!res.writableEnded) stats.gemini.artDirectorDropped++; }); // the caller hung up before the answer
      directorCalls.push({ prompt: (b.contents?.[0]?.parts || []).map((x) => x.text || '').join(''), schema: cfg.responseSchema, thinking: cfg.thinkingConfig });
      const answer = state.artDirector || opts.artDirector;
      await sleep((state.artDirectorDelayS ?? draw(lat.gemini.other)) * 1000);
      const out = answer ? answer(b) : {};
      if (out && out.httpError) return send(res, out.httpError, { error: { code: out.httpError, message: out.message } });
      return reply(out);
    }
    stats.gemini.other++;
    return reply({});
  }

  // ---------------------------------------------------------------- Modal GPU
  // Containers: one photo at a time each (the real endpoint holds a lock), up to maxInputs queued per container. A new
  // container starts when every live one is already working on its target number of inputs (target_inputs=1).
  const containers = [];
  const gpuCache = new Map(); // sha1(image) -> { npz, summary, outline }
  let gpuConcurrent = 0;
  const live = (c, t) => t - c.lastUsed < gpuOpt.scaledownS * timeScale;
  const startContainer = () => {
    const c = { id: containers.length + 1, busy: 0, lastUsed: clock(), chain: Promise.resolve() };
    c.ready = sleep(draw([lat.gpu.cold, lat.gpu.cold * 0.15]) * 1000);
    containers.push(c);
    stats.gpu.containersStarted++;
    return c;
  };
  function pickContainer() {
    const t = clock();
    const alive = containers.filter((c) => live(c, t));
    const idle = alive.find((c) => c.busy < gpuOpt.targetInputs);
    if (idle) return idle;
    if (alive.length < gpuOpt.maxContainers) return startContainer();
    return alive.filter((c) => c.busy < gpuOpt.maxInputs).sort((a, b) => a.busy - b.busy)[0] || alive.sort((a, b) => a.busy - b.busy)[0];
  }
  const photoKey = (b) => crypto.createHash('sha1').update(String(b.image)).digest('hex');

  async function gpuAnalyze(res, body) {
    stats.gpu.requests++;
    if (stats.gpu.requests <= gpuOpt.failFirst) { stats.gpu.failed++; return send(res, 503, { error: 'scaling' }); }
    const b = JSON.parse(body.toString());
    let out = opts.gpu?.response || gpuCache.get(photoKey(b));
    if (!out) { stats.gpu.cacheMisses++; out = await computeRead(b); gpuCache.set(photoKey(b), out); } // blocks the loop: prime() first
    const c = pickContainer();
    c.busy++;
    gpuConcurrent++;
    stats.gpu.peakConcurrent = Math.max(stats.gpu.peakConcurrent, gpuConcurrent);
    try {
      await c.ready;
      const run = c.chain.then(() => sleep(draw([lat.gpu.warm, lat.gpu.warm * 0.2]) * 1000));
      c.chain = run.catch(() => {});
      await run;
      c.lastUsed = clock();
    } finally { c.busy--; gpuConcurrent--; }
    return send(res, 200, out);
  }

  async function gpuStatus(res) {
    stats.gpu.warmPings++;
    const t = clock();
    let c = containers.filter((x) => live(x, t))[0];
    if (!c) c = startContainer();
    await c.ready;
    c.lastUsed = clock();
    return send(res, 200, { oneformer: 'ok (fake)' });
  }

  async function computeRead(b) {
    const { tasks: vt } = await import('../../src/vision/tasks.js');
    const { initCv } = await import('../../src/vision/cv.js');
    await initCv();
    const r = await vt.readPhoto({ workJpeg: Buffer.from(b.image, 'base64'), facts: b.facts });
    r.summary.models = { oneformer: 'ok (fake)' };
    return { npz: Buffer.from(r.npz).toString('base64'), summary: r.summary, outline: Buffer.from(r.outline).toString('base64') };
  }

  // ---------------------------------------------------------------- the server
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const base = `http://${req.headers.host}`;
      const body = req.method === 'POST' ? await readBody(req) : Buffer.alloc(0);
      if (req.method === 'POST' && url.pathname.startsWith('/v1/flux')) return await bflSubmit(url.pathname, req, res, body);
      if (url.pathname.startsWith('/poll/')) return bflPoll(url.pathname.split('/')[2], res, base);
      if (url.pathname.startsWith('/sample/')) {
        const k = tasks.get(url.pathname.split('/')[2].replace('.jpg', ''));
        const img = await renderSample(k?.ref);
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        return res.end(img);
      }
      if (url.pathname.includes(':generateContent')) return await gemini(req, res, body);
      if (url.pathname === '/gpu/analyze') return await gpuAnalyze(res, body);
      if (url.pathname === '/gpu/status') return await gpuStatus(res);
      if (url.pathname === '/crm') return send(res, 200, { ok: true });
      return send(res, 404, {});
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: String(e && e.message) });
    }
  });
  server.keepAliveTimeout = 65_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base, stats, timeScale, editPrompts, bflPrompts, bflRequests, directorCalls,
    /** Settings that point the app at these fakes (apply with Object.assign(process.env, fake.env())). */
    env: () => ({
      BFL_API_KEY: 'bfl-fake-key', BFL_BASE: base, GEMINI_API_KEY: 'gem-fake-key', GEMINI_BASE: base,
      PERCEPTION_URL: `${base}/gpu`, MODAL_PROXY_TOKEN_ID: 'wk-fake', MODAL_PROXY_TOKEN_SECRET: 'ws-fake', CRM_WEBHOOK_URL: `${base}/crm`,
      WAVESPEED_API_KEY: '', // blank = that step is skipped: a real key in the shell must never be reached by a test (test/helpers/fake-wavespeed.js)
    }),
    /** Change what the fakes answer while running ({ lettering, facts }). */
    set: (o) => Object.assign(state, o),
    /** BFL tasks accepted and not yet ready, now. */
    activeBfl: () => active(),
    /** Run the real photo reader once for a work-size photo, so the timed run serves it from the cache. `workJpeg` must be
     *  the bytes the app will send (the photo job's 1600 px JPEG at quality 92). */
    async prime(workJpeg) {
      const b = { image: Buffer.from(workJpeg).toString('base64'), facts: state.facts };
      gpuCache.set(photoKey(b), await computeRead(b));
    },
    primedKey: (workJpeg) => photoKey({ image: Buffer.from(workJpeg).toString('base64') }),
    close: async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); },
  };
}

function send(res, status, obj, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}
