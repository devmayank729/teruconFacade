// Gemini over Google AI Studio (GEMINI_API_KEY) or Vertex AI (a service-account key). Vertex is used when a key is
// present. GEMINI_TEXT_MODEL / GEMINI_IMAGE_MODEL are comma-separated candidates; the first one this key or project can
// use is remembered. Runs on this server only: no credential is ever sent to Modal.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { env } from '../config.js';
import { LaneBusy } from '../errors.js';
import { log } from '../log.js';
import { b64, clamp, errMessage, now, sleep } from '../util.js';
import { SYSTEM_INFO } from '../catalogue.js';
import { VARIANTS } from '../config.js';

export const SA_ENV_KEYS = ['VERTEX_AI_SA_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON'];
const parsed = new Map();

/** A service-account key as pasted: raw JSON, quoted, JSON inside a JSON string, or base64. null if invalid. */
export function parseServiceAccount(raw) {
  let text = String(raw || '').trim();
  if (!text) return null;
  const h = crypto.createHash('sha256').update(text).digest('hex');
  if (parsed.has(h)) return parsed.get(h);
  if (text.length >= 2 && text[0] === text[text.length - 1] && (text[0] === "'" || text[0] === '"') && !text.startsWith('"{')) {
    text = text.slice(1, -1).trim();
  }
  let info = null;
  try {
    info = JSON.parse(text);
    if (typeof info === 'string') info = JSON.parse(info);
  } catch {
    try {
      if (!/^[A-Za-z0-9+/=\s]+$/.test(text)) throw new Error('not base64');
      info = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
    } catch { info = null; }
  }
  if (!info || typeof info !== 'object' || Array.isArray(info) || info.type !== 'service_account'
      || !['project_id', 'private_key', 'client_email'].every((k) => info[k])) {
    log.warn('a Vertex AI service-account key is set but is not a valid service-account JSON; Gemini stays off');
    info = null;
  } else if (info.private_key.includes('\\n')) {
    info.private_key = info.private_key.replaceAll('\\n', '\n'); // key pasted with escaped newlines
  }
  parsed.set(h, info);
  return info;
}

export function serviceAccountInfo() {
  for (const k of SA_ENV_KEYS) if (process.env[k]) return parseServiceAccount(process.env[k]);
  let p = '', v = '';
  for (v of ['GOOGLE_SERVICE_ACCOUNT_FILE', 'GOOGLE_APPLICATION_CREDENTIALS']) {
    const raw = (process.env[v] || '').trim();
    if (raw.replace(/^['"]+/, '').startsWith('{')) return parseServiceAccount(raw); // the key's JSON pasted instead of a path
    p = raw.replace(/^['"]+|['"]+$/g, '');
    if (p.startsWith('~')) p = os.homedir() + p.slice(1);
    if (p) break;
  }
  if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
    try { return parseServiceAccount(fs.readFileSync(p, 'utf8')); } catch (e) {
      log.warn('could not read the service-account key file named by %s (%s)', v, e.code || e.name);
      return null;
    }
  }
  // Never log the value: a mis-set variable can hold a secret.
  if (p) log.warn('%s does not name an existing key file; Gemini through Vertex AI stays off', v);
  return null;
}

// ---------------------------------------------------------------- OAuth for the service account (cached, single flight)
const tokens = new Map(); // client_email -> { token, exp, pending }

export async function vertexToken(info, force = false) {
  const slot = tokens.get(info.client_email) || {};
  tokens.set(info.client_email, slot);
  if (!force && slot.token && slot.exp - now() > 60) return slot.token;
  if (!slot.pending) {
    slot.pending = (async () => {
      const aud = info.token_uri || 'https://oauth2.googleapis.com/token';
      const iat = Math.floor(now());
      const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
      const unsigned = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iss: info.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud, iat, exp: iat + 3600 })}`;
      const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(info.private_key, 'base64url');
      const r = await fetch(aud, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error(`token endpoint HTTP ${r.status}`);
      const j = await r.json();
      slot.token = j.access_token;
      slot.exp = now() + Number(j.expires_in || 3000);
      return slot.token;
    })().finally(() => { slot.pending = null; });
  }
  return slot.pending;
}

export function _resetGeminiCaches() { tokens.clear(); resolved.clear(); parsed.clear(); }

const resolved = new Map(); // `${vertex}:${var}` -> model name

/** The wait before a retry, cut short when the caller gives up. */
const backoff = (ms, signal) => (signal ? delay(ms, undefined, { signal }).catch(() => {}) : sleep(ms));

export class Gemini {
  constructor() {
    this.key = env('GEMINI_API_KEY');
    this.base = env('GEMINI_BASE').replace(/\/+$/, '');
    this.sa = serviceAccountInfo();
    this.vertex = this.sa !== null;
    if (this.vertex) {
      this.project = env('VERTEX_PROJECT') || this.sa.project_id;
      this.location = env('VERTEX_LOCATION') || 'global';
      const host = this.location === 'global' ? 'aiplatform.googleapis.com' : `${this.location}-aiplatform.googleapis.com`;
      this.vbase = `${(env('VERTEX_BASE') || `https://${host}`).replace(/\/+$/, '')}/v1/projects/${this.project}/locations/${this.location}/publishers/google/models`;
    }
  }

  get enabled() { return this.vertex || !!this.key; }

  /** The image model that last answered (or the first candidate): for the generation log. */
  get imageModel() { return resolved.get(`${this.vertex}:GEMINI_IMAGE_MODEL`) || this._models('GEMINI_IMAGE_MODEL')[0] || ''; }

  get mode() {
    if (this.vertex) return `vertex (${this.project}, ${this.location}, ${this.sa.client_email})`;
    return this.key ? 'api_key' : false;
  }

  _models(name) {
    const names = env(name).split(',').map((m) => m.trim()).filter(Boolean);
    const first = resolved.get(`${this.vertex}:${name}`);
    return names.includes(first) ? [first, ...names.filter((m) => m !== first)] : names;
  }

  async _headers(refresh = false) {
    if (this.vertex) return { authorization: 'Bearer ' + await vertexToken(this.sa, refresh), 'content-type': 'application/json' };
    return { 'x-goog-api-key': this.key, 'content-type': 'application/json' };
  }

  _url(model) { return this.vertex ? `${this.vbase}/${model}:generateContent` : `${this.base}/models/${model}:generateContent`; }

  /** `opts.busyMode === 'throw'` (the render broker's mode): a 429 / RESOURCE_EXHAUSTED throws LaneBusy at once, so the broker
   *  puts the call back in line, instead of this client sleeping and retrying on its own. Other errors keep the short retries.
   *  `opts.signal` aborted = the caller gave up: the request under way is dropped, nothing is sent again, the answer is null.
   *  `opts.thinkingLevel` is sent to Gemini 3 and later only: an older model refuses the whole request. */
  async _post(varName, parts, cfg, timeout = 90, opts = {}) {
    const tried = [];
    for (const model of this._models(varName)) {
      const generationConfig = opts.thinkingLevel && /^gemini-[3-9]/.test(model) ? { ...cfg, thinkingConfig: { thinkingLevel: opts.thinkingLevel } } : cfg;
      const res = await this._postOne(model, { contents: [{ role: 'user', parts }], generationConfig }, timeout, opts);
      if (res === 'missing') { tried.push(model); continue; }
      if (res !== null) resolved.set(`${this.vertex}:${varName}`, model);
      return res;
    }
    log.warn('gemini: none of %s is available to this %s (%s)', JSON.stringify(tried), this.vertex ? 'project' : 'key', varName);
    return null;
  }

  async _postOne(model, body, timeout, { busyMode, signal } = {}) {
    let last = null, refreshed = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      let headers;
      try { headers = await this._headers(); } catch (e) {
        log.warn('gemini: could not get a Vertex AI token for %s: %s', this.sa?.client_email, errMessage(e));
        return null;
      }
      if (signal?.aborted) return null;
      try {
        const limit = AbortSignal.timeout(timeout * 1000);
        const r = await fetch(this._url(model), { method: 'POST', headers, body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, limit]) : limit });
        if (r.status === 401 && this.vertex && !refreshed) {
          refreshed = true;
          await vertexToken(this.sa, true);
          continue;
        }
        const text = r.status >= 400 ? await r.text() : null;
        if (r.status === 404 || (r.status === 400 && /not found|not supported|is not available|unknown model/i.test(text))) {
          log.info('gemini model %s not available here (HTTP %s); trying the next one', model, r.status);
          return 'missing';
        }
        if (r.status === 429 && busyMode === 'throw') throw new LaneBusy(Number(r.headers.get('retry-after')) || 0);
        if ([429, 500, 502, 503, 504].includes(r.status)) {
          last = `HTTP ${r.status}`;
          await backoff(1500 * (attempt + 1), signal);
          continue;
        }
        if (r.status >= 400) {
          log.warn('gemini %s: HTTP %s %s', model, r.status, text.slice(0, 300));
          return null;
        }
        return await r.json();
      } catch (e) {
        if (e instanceof LaneBusy) throw e;
        if (signal?.aborted) return null;
        last = errMessage(e);
        await backoff(1000 * (attempt + 1), signal);
      }
    }
    log.warn('gemini %s failed: %s', model, last);
    return null;
  }

  static part(data) {
    const buf = Buffer.from(data);
    const mime = buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'image/png' : 'image/jpeg';
    return { inlineData: { mimeType: mime, data: b64(buf) } };
  }

  async askJson(prompt, images, schema, timeout = 60, opts = {}) {
    if (!this.enabled) return null;
    const parts = [...images.map(Gemini.part), { text: prompt }];
    const res = await this._post('GEMINI_TEXT_MODEL', parts, { responseMimeType: 'application/json', responseSchema: schema, temperature: 0 }, timeout, opts);
    try {
      const text = res.candidates[0].content.parts.map((p) => p.text || '').join('');
      const out = JSON.parse(text);
      return out && typeof out === 'object' ? out : null;
    } catch { return null; }
  }

  /** Nano Banana fallback renderer. Returns image bytes or null. `opts.modelVar` names another setting with the model list
   *  (GEMINI_SIGN_MODEL for the building-name sign); left blank, that setting falls back to GEMINI_IMAGE_MODEL. */
  async editImage(prompt, images, timeout = 150, opts = {}) {
    if (!this.enabled) return null;
    const { modelVar, ...rest } = opts || {};
    const parts = [...images.map(Gemini.part), { text: prompt }];
    const res = await this._post(modelVar && env(modelVar).trim() ? modelVar : 'GEMINI_IMAGE_MODEL', parts, { responseModalities: ['TEXT', 'IMAGE'] }, timeout, rest);
    try {
      for (const p of res.candidates[0].content.parts) {
        const d = p.inlineData || p.inline_data;
        if (d && d.data) return Buffer.from(d.data, 'base64');
      }
    } catch { return null; }
    return null;
  }

  static ISSUE_CODES = ['blurry', 'too_dark', 'tilted', 'partial', 'obstructed', 'interior', 'not_building',
    'multiple_buildings', 'night', 'screenshot'];

  static STOREY_KINDS = ['basement', 'plinth', 'stilt', 'ground', 'floor', 'open_frame', 'rooftop_structure'];
  static COUNTED_KINDS = new Set(['stilt', 'ground', 'floor', 'open_frame']);

  /** Scene facts, with the main building's storeys listed one by one (bottom up, each with its kind and box) before the
   *  count: listing them first makes the model count instead of guess, and the boxes let floors.js check the count
   *  against the slab lines in the photo. The counting rule: every storey with a slab above it counts, finished or
   *  not; a stilt level is the ground floor; rebar, scaffolding, a stair room, tanks, parapets, a plinth and a basement
   *  never count. */
  async sceneFacts(img, opts = {}) {
    const box = { type: 'ARRAY', items: { type: 'INTEGER' } };
    const schema = {
      type: 'OBJECT', properties: {
        is_building_exterior: { type: 'BOOLEAN' },
        storeys: {
          type: 'ARRAY', items: {
            type: 'OBJECT', properties: {
              kind: { type: 'STRING', enum: Gemini.STOREY_KINDS }, counted: { type: 'BOOLEAN' }, box_2d: box,
            }, required: ['kind', 'counted', 'box_2d'], propertyOrdering: ['kind', 'counted', 'box_2d'],
          },
        },
        floors: { type: 'INTEGER' }, floors_confidence: { type: 'NUMBER' },
        top_cut_off: { type: 'BOOLEAN' }, bottom_hidden: { type: 'BOOLEAN' },
        materials: { type: 'ARRAY', items: { type: 'STRING' } },
        issues: { type: 'ARRAY', items: { type: 'OBJECT', properties: { code: { type: 'STRING', enum: Gemini.ISSUE_CODES }, text: { type: 'STRING' } }, required: ['code', 'text'] } },
      },
      required: ['is_building_exterior', 'storeys', 'floors', 'floors_confidence', 'issues'],
      propertyOrdering: ['is_building_exterior', 'storeys', 'floors', 'floors_confidence', 'top_cut_off', 'bottom_hidden', 'materials', 'issues'],
    };
    const prompt = 'You check photos for a facade design tool. Report only what is visible. '
      + 'is_building_exterior: true only if the main subject is the outside front of a building. '
      + 'storeys: the storeys of the main building (the one the photo is about, not its neighbours), listed from the '
      + 'bottom up. Find them from the slab edges and floor bands, the rows of windows and the balconies; follow one '
      + 'column of windows or balconies from the ground to the roof and check the list against it. For each storey: '
      + 'kind is "basement" (below street level), "plinth" (a raised base under about 1.5 m, not a storey), "stilt" '
      + '(an open ground level of columns, such as parking), "ground" (the ground storey with walls, shops or an '
      + 'entrance), "floor" (an upper storey with walls or windows), "open_frame" (an unfinished storey of bare columns '
      + 'and beams with a slab above it, with or without scaffolding or brickwork), or "rooftop_structure" (a stair '
      + 'room or mumty, lift room, water tank or parapet on the roof, narrower or much lower than the storeys below). '
      + 'counted is true for stilt, ground, floor and open_frame, and false for the others. Rebar sticking up from the '
      + 'roof, scaffolding above the last slab and columns with no slab above them are not storeys: leave them out. '
      + 'box_2d is [ymin, xmin, ymax, xmax] of that storey on the main building, on a 0-1000 grid of the image. '
      + 'floors: the number of counted storeys, so a stilt or ground level with three storeys above it is 4. '
      + 'floors_confidence: 0 to 1, lower when the top or the base is cut off by the frame or hidden, or the storeys '
      + 'are hard to tell apart. top_cut_off: true if the frame cuts off the top of the main building. bottom_hidden: '
      + 'true if its base is hidden. materials: short names of the current facade materials. '
      + 'issues: problems that would hurt a redesign, each with a one-sentence text for the user. '
      + 'Use an empty list when there are none.';
    const t0 = now();
    let out = await this.askJson(prompt, [img], schema, 60, opts);
    if (!out && this.enabled && now() - t0 < 20) {
      // A fast failure (a model refusing the storey schema, an unparsable answer), not a timeout: ask the old flat
      // question once, so the early "not a building front" check and a floor count are never lost to the new schema.
      log.warn('gemini scene facts with storeys failed; asking without the storey list');
      const flat = {
        type: 'OBJECT', properties: {
          is_building_exterior: schema.properties.is_building_exterior, floors: schema.properties.floors,
          floors_confidence: schema.properties.floors_confidence, materials: schema.properties.materials, issues: schema.properties.issues,
        },
        required: ['is_building_exterior', 'floors', 'floors_confidence', 'issues'],
      };
      out = await this.askJson(prompt.replace(/storeys: [\s\S]*?floors: the number of counted storeys/, 'floors: the number of storeys of the main building by these rules: every storey with a slab above it counts, finished or not; an open stilt level is the ground floor; rebar, scaffolding, a stair room, water tanks, parapets, a plinth and a basement do not count'), [img], flat, 60, opts);
    }
    return Gemini.cleanSceneFacts(out || {});
  }

  static SIGN_PLACES = ['front', 'top', 'entrance', 'replace'];

  /** Signs already on the main building, for the sign renderer (vision/sign.js): a new sign covers the largest one, so
   *  two never show. Only this is asked: on an unfinished photo the plain bands, the main face and even the entrance a
   *  sign would sit on do not exist yet (they appear in the designs), and boxes for them made the placement worse.
   *  `recommended` is kept as information only. Boxes are box_2d [ymin, xmin, ymax, xmax] on 0..1000. */
  async signSpots(img, opts = {}) {
    const box = { type: 'ARRAY', items: { type: 'INTEGER' } };
    const schema = {
      type: 'OBJECT', properties: {
        existing: { type: 'ARRAY', items: box },
        recommended: { type: 'STRING', enum: Gemini.SIGN_PLACES },
      },
      required: ['existing', 'recommended'],
      propertyOrdering: ['existing', 'recommended'],
    };
    const prompt = 'This photo is of a building that will get a name sign. '
      + 'existing: a box_2d [ymin, xmin, ymax, xmax] on a 0-1000 grid of the image for every sign, name board or '
      + 'lettering already fixed on the main building (the one the photo is about), not on neighbours, vehicles or '
      + 'banners on scaffolding; an empty list when there is none. '
      + 'recommended: where a designer would put this building\'s name: "replace" if a sign is already there, "top" '
      + 'for a tall building seen from afar, "entrance" for a small residence, else "front".';
    const out = await this.askJson(prompt, [img], schema, 30, { thinkingLevel: 'LOW', ...opts });
    return out ? Gemini.cleanSignSpots(out) : null;
  }

  /** Boxes checked (four numbers on 0..1000, non-empty), at most six, the place from the list. */
  static cleanSignSpots(out) {
    const ok = (b) => (Array.isArray(b) && b.length === 4 && b.every((x) => Number.isFinite(x) && x >= 0 && x <= 1000) && b[2] > b[0] && b[3] > b[1] ? b.map(Math.round) : null);
    const o = out && typeof out === 'object' && !Array.isArray(out) ? out : {};
    return {
      existing: Array.isArray(o.existing) ? o.existing.map(ok).filter(Boolean).slice(0, 6) : [],
      recommended: Gemini.SIGN_PLACES.includes(o.recommended) ? o.recommended : null,
    };
  }

  /** Bound and normalise a scene-facts answer: storey kinds and boxes checked, `counted` set by the counting rule, and
   *  `floors` taken from the counted storeys when the list and the number disagree. */
  static cleanSceneFacts(out) {
    out = out && typeof out === 'object' && !Array.isArray(out) ? out : {};
    if (Array.isArray(out.storeys)) {
      const kinds = new Set(Gemini.STOREY_KINDS);
      out.storeys = out.storeys.filter((s) => s && typeof s === 'object').slice(0, 80).map((s) => {
        const kind = kinds.has(s.kind) ? s.kind : 'floor';
        const b = Array.isArray(s.box_2d) && s.box_2d.length === 4 && s.box_2d.every((x) => Number.isFinite(Number(x)))
          ? s.box_2d.map((x) => clamp(Math.round(Number(x)), 0, 1000)) : null;
        const box2d = b && b[2] > b[0] && b[3] > b[1] ? b : null;
        return { kind, counted: Gemini.COUNTED_KINDS.has(kind), box_2d: box2d };
      });
      const n = out.storeys.filter((s) => s.counted).length;
      if (n >= 1) out.floors = n;
    } else delete out.storeys;
    if (out.floors !== undefined && out.floors !== null) {
      const n = Math.trunc(Number(out.floors));
      if (Number.isFinite(n)) out.floors = clamp(n, 1, 60); else delete out.floors;
    }
    if (out.floors_confidence !== undefined) {
      const c = Number(out.floors_confidence);
      if (Number.isFinite(c)) out.floors_confidence = clamp(c, 0, 1); else delete out.floors_confidence;
    }
    for (const k of ['top_cut_off', 'bottom_hidden']) if (k in out && typeof out[k] !== 'boolean') delete out[k];
    if (!Array.isArray(out.issues)) out.issues = [];
    return out;
  }

  async readReference(img, opts = {}) {
    const schema = {
      type: 'OBJECT', properties: {
        palette: { type: 'ARRAY', items: { type: 'STRING' } },
        style: { type: 'STRING', enum: VARIANTS },
        systems: { type: 'ARRAY', items: { type: 'OBJECT', properties: { key: { type: 'STRING', enum: Object.keys(SYSTEM_INFO) }, sub: { type: 'STRING' } }, required: ['key'] } },
        finish: { type: 'STRING', enum: ['matte', 'gloss', 'metallic', 'textured', 'natural'] },
        pattern: { type: 'STRING', enum: ['horizontal', 'vertical', 'grid', 'none'] },
        has_glass: { type: 'BOOLEAN' },
      },
      required: ['palette', 'style', 'systems', 'finish', 'pattern', 'has_glass'],
    };
    const prompt = 'This is a reference photo of a building facade a customer likes. Describe only the facade. '
      + 'palette: 2 to 4 dominant facade colours as #RRGGBB. style: closest of modern, contemporary, '
      + 'minimalist, premium. systems: cladding systems visible, from the allowed keys only '
      + '(acp = aluminium composite panels, hpl = high pressure laminate, pustone = PU stone panels, '
      + 'grc = glass reinforced concrete). sub: for glass one of curtain, semi-structural, structural, spider; '
      + 'otherwise a short note. pattern: dominant line direction.';
    return this.askJson(prompt, [img], schema, 60, opts);
  }

  /** The building-name sign the image model added (pipeline/signai.js): its text read back letter by letter, where it is
   *  (box_2d, and the slanted outline `corners`, both 0..1000) and whether it sits right. Image 1 is the design without the
   *  sign, image 2 with it. null when the question could not be answered. */
  async signCheck(design, signed, opts = {}) {
    const B = { type: 'BOOLEAN' }, I = { type: 'INTEGER' };
    const schema = {
      type: 'OBJECT',
      properties: {
        sign_text: { type: 'STRING' }, box_2d: { type: 'ARRAY', items: I }, corners: { type: 'ARRAY', items: I },
        on_building: B, follows_wall_perspective: B, covers_openings: B, other_text: B,
      },
      required: ['sign_text', 'box_2d', 'corners', 'on_building', 'follows_wall_perspective', 'covers_openings', 'other_text'],
    };
    return this.askJson('Image 1 is a photo of a building. Image 2 is the same photo with a building-name sign added.\n'
      + '- sign_text: the text of the NEW sign in image 2, copied letter by letter exactly as drawn (keep its spelling; both lines if it has two), or "" if there is no new sign.\n'
      + '- box_2d: the box around that new sign in image 2, [ymin, xmin, ymax, xmax] on a 0-1000 scale.\n'
      + '- corners: the four corners of the slanted outline that tightly encloses the sign\'s letters in image 2, following their slant and perspective: '
      + '[x_topleft, y_topleft, x_topright, y_topright, x_bottomright, y_bottomright, x_bottomleft, y_bottomleft] on a 0-1000 scale (x across, y down).\n'
      + '- on_building: is the sign attached to the building (a wall, fascia, parapet or roof edge), not floating in the air?\n'
      + '- follows_wall_perspective: do the tops and bottoms of the letters run parallel to the horizontal lines of the wall they are on (window heads, slab edges)?\n'
      + '- covers_openings: compared with image 1, does the sign cover, or did adding it remove, move or brick up, any window, door or balcony?\n'
      + '- other_text: is there any other new text in image 2 besides that sign?', [design, signed], schema, 60, opts);
  }

  /** true when the edited picture shows readable lettering the original did not have; null when the check failed. */
  async newLettering(photo, finalImg, { timeout = 60, ...opts } = {}) {
    const schema = { type: 'OBJECT', properties: { new_text: { type: 'BOOLEAN' } }, required: ['new_text'] };
    const out = await this.askJson('Image 1 is the original photo and image 2 is an edited version. Does image 2 contain '
      + 'readable letters, words, numbers, logos or signage that are not present in image 1?', [photo, finalImg], schema, timeout, opts);
    return out ? !!out.new_text : null;
  }

  /** The art director (v3 plan, Phase 4): for each variant in `ids`, one of its candidate ids with a title and a reason.
   *  The ids are an enum in the schema (the form the photo-facts call already uses); the caller still checks them. Asked with
   *  thinking "low", the lowest gemini-3.8-flash has: the designs wait for this answer. */
  async pickDesigns(photo, prompt, ids, { timeout = 9.3, ...opts } = {}) {
    const slot = (list) => ({
      type: 'OBJECT', properties: { id: { type: 'STRING', enum: list }, title: { type: 'STRING' }, why: { type: 'STRING' } }, required: ['id', 'title', 'why'],
    });
    const picks = { type: 'OBJECT', properties: Object.fromEntries(Object.entries(ids).map(([v, list]) => [v, slot(list)])), required: Object.keys(ids) };
    return this.askJson(prompt, [photo], { type: 'OBJECT', properties: { picks }, required: ['picks'] }, timeout, { thinkingLevel: 'LOW', ...opts });
  }

  /** Did an edit invent text or structure? One call: image 1 is the photo, image 2 the edit; `allowed` says what was asked
   *  for, so intended changes are not reported. Returns the answers, or null when the question could not be answered. */
  async checkEdit(photo, edited, allowed, { timeout = 60, ...opts } = {}) {
    const yes = { type: 'BOOLEAN' };
    const properties = { new_text: yes, added_floors_or_balconies: yes, added_or_moved_openings: yes, changed_outside_area: yes, looks_photographic: { type: 'INTEGER' } };
    const out = await this.askJson('Image 1 is the original photo of a building. Image 2 is an edited version showing a renovation.\n'
      + `What was asked for. These changes are intended and must not be reported:\n${allowed}\n`
      + 'If image 1 shows a building under construction (bare slabs or columns, scaffolding), completing its shell is also '
      + 'intended and must not be reported: filling the missing walls between its columns with the design\'s cladding or '
      + 'glazing; finishing a top floor whose slab or columns already exist in image 1; removing scaffolding.\n'
      + 'Open spaces that are part of the building\'s design are different and must stay open, whether or not it is finished: '
      + 'an open terrace, a roof deck, a loggia or recessed balcony, or an open floor (such as a floor of columns left open for '
      + 'parking or as a terrace). Walling or glazing one of those in was not asked for and must be reported.\n'
      + 'Compare image 2 with image 1 and answer:\n'
      + '- new_text: does image 2 contain readable letters, words, numbers, logos or signage that are not in image 1?\n'
      + '- added_floors_or_balconies: is there a storey above the highest slab or columns that exist in image 1, a building '
      + 'outline that is wider or taller than in image 1, or a new projecting balcony or box? Filling the missing walls of floors '
      + 'that already exist, a parapet on top of them and the shallow depth of new cladding, fins or frames do not count.\n'
      + '- added_or_moved_openings: apart from the intended changes, is there a window or door that is new, gone, moved or '
      + 'resized, or an open terrace, loggia or open floor of the design that image 2 walls or glazes in? Windows, doors and '
      + 'walls that fill the missing walls between the columns of an unfinished building do not count.\n'
      + '- changed_outside_area: did a neighbouring building or the background (sky, trees, street) change? Removing '
      + 'scaffolding, vehicles, wires or debris, and a soft edge where the building meets its surroundings, do not count.\n'
      + '- looks_photographic: from 1 (clearly a drawing or a computer render) to 5 (could be a real photograph).',
    [photo, edited], { type: 'OBJECT', properties, required: Object.keys(properties) }, timeout, opts);
    // A reply without the three deciding answers is no answer: never read a missing field as "all clear".
    if (!out || ['new_text', 'added_floors_or_balconies', 'added_or_moved_openings'].some((k) => typeof out[k] !== 'boolean')) return null;
    const score = Math.round(Number(out.looks_photographic));
    return {
      new_text: out.new_text, added_floors_or_balconies: out.added_floors_or_balconies, added_or_moved_openings: out.added_or_moved_openings,
      changed_outside_area: out.changed_outside_area === true, looks_photographic: Number.isFinite(score) ? Math.min(5, Math.max(1, score)) : null,
    };
  }
}
