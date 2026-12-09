import crypto from 'node:crypto';

export const now = () => Date.now() / 1000;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export const newId = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
export const b64 = (buf) => Buffer.from(buf).toString('base64');

// ---------------------------------------------------------------- Python-compatible numerics
/** Python's round(): half to even, decided on the exact binary value (round(2.675, 2) == 2.67). */
export function pyRound(x, nd = 0) {
  if (!Number.isFinite(x)) return x;
  if (nd === 0) {
    const f = Math.floor(x);
    const d = x - f;
    if (d < 0.5) return f;
    if (d > 0.5) return f + 1;
    return f % 2 === 0 ? f : f + 1;
  }
  const s = Math.abs(x).toFixed(Math.min(100, nd + 30));
  const dot = s.indexOf('.');
  const keep = s.slice(0, dot + 1 + nd);
  const rest = s.slice(dot + 1 + nd);
  let up;
  if (rest[0] > '5') up = true;
  else if (rest[0] < '5') up = false;
  else if (/[1-9]/.test(rest.slice(1))) up = true;
  else up = (Number(keep.slice(-1)) % 2) === 1; // exact tie: to even
  let out = Number(keep);
  if (up) out += Math.pow(10, -nd);
  out = Number(out.toFixed(nd));
  return x < 0 ? -out : out;
}

/** Python's `%` for a positive modulus (result is never negative). */
export const pyMod = (a, n) => ((a % n) + n) % n;

/** Python's `//` (floor division). */
export const floorDiv = (a, b) => Math.floor(a / b);

/** Python truthiness: [] {} '' 0 null undefined NaN false are falsy. JS treats [] and {} as truthy. */
export function truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '' || (typeof v === 'number' && Number.isNaN(v))) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map || v instanceof Set) return v.size > 0;
  if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) return Object.keys(v).length > 0;
  return true;
}

/** A number that Python holds as a float: it prints as `10.0` in json.dumps (and so in a plan hash), while plain JS numbers
 *  cannot tell 10 from 10.0. Only the values Python builds with float(...) are wrapped (the joint widths in a design spec);
 *  everything stored or sent goes through jsonable(), which unwraps it. */
export class PyFloat {
  constructor(v) { this.v = Number(v); }
  valueOf() { return this.v; }
  toString() { return String(this.v); }
  toJSON() { return this.v; }
}

// ---------------------------------------------------------------- JSON like Python's json.dumps(sort_keys=True)
function pyFloat(n) {
  if (!Number.isFinite(n)) return 'null';
  let s = JSON.stringify(n);
  // JS writes 1e-7 / 1e+21 where Python writes 1e-07 / 1e+21
  s = s.replace(/e([+-])(\d)$/, 'e$10$2');
  return s;
}

function pyString(s, ascii = true) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ch = s[i];
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (c < 0x20 || (ascii && (c > 0x7e))) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out + '"';
}

/** Python's json.dumps: `", "` and `": "` separators, optional key sorting and ensure_ascii. Used where text built by
 *  the Python backend (prompts) or a persisted hash includes dumped JSON. Integer-valued floats print without ".0". */
export function pyJson(o, { sortKeys = false, ascii = true } = {}) {
  const rec = (x) => {
    if (x === null || x === undefined) return 'null';
    if (typeof x === 'boolean') return x ? 'true' : 'false';
    if (x instanceof PyFloat) return Number.isInteger(x.v) && Math.abs(x.v) < 1e16 ? x.v.toFixed(1) : pyFloat(x.v);
    if (typeof x === 'number') return pyFloat(x);
    if (typeof x === 'bigint') return x.toString();
    if (typeof x === 'string') return pyString(x, ascii);
    if (Array.isArray(x) || ArrayBuffer.isView(x)) return '[' + Array.from(x).map(rec).join(', ') + ']';
    if (x instanceof Set) return '[' + [...x].map(rec).join(', ') + ']';
    if (x instanceof Map) x = Object.fromEntries(x);
    if (typeof x === 'object') {
      let keys = Object.keys(x).filter((k) => x[k] !== undefined);
      if (sortKeys) keys = keys.sort(cmpCodepoints);
      return '{' + keys.map((k) => pyString(k, ascii) + ': ' + rec(x[k])).join(', ') + '}';
    }
    return pyString(String(x), ascii);
  };
  return rec(o);
}

/** json.dumps(obj, sort_keys=True) */
export const pyDumps = (o) => pyJson(o, { sortKeys: true, ascii: true });

function cmpCodepoints(a, b) {
  const A = Array.from(a, (c) => c.codePointAt(0));
  const B = Array.from(b, (c) => c.codePointAt(0));
  for (let i = 0; i < Math.min(A.length, B.length); i++) if (A[i] !== B[i]) return A[i] - B[i];
  return A.length - B.length;
}

export const stableHash = (o) => crypto.createHash('sha256').update(pyDumps(o)).digest('hex').slice(0, 16);

// ---------------------------------------------------------------- JSON hygiene
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Plain JSON for storage and the wire: typed arrays and sets become arrays, non-finite numbers become null. */
export function jsonable(o) {
  if (o === null || o === undefined) return null;
  if (o instanceof PyFloat) return o.v;
  if (typeof o === 'number') return Number.isFinite(o) ? o : null;
  if (typeof o === 'bigint') return Number(o);
  if (Array.isArray(o)) return o.map(jsonable);
  if (ArrayBuffer.isView(o)) return Array.from(o, jsonable);
  if (o instanceof Set) return [...o].map(jsonable);
  if (o instanceof Map) return jsonable(Object.fromEntries(o));
  if (o instanceof Date) return o.toISOString();
  if (Buffer.isBuffer(o)) return o.toString('base64');
  if (typeof o === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      if (v === undefined || BAD_KEYS.has(k)) continue;
      out[String(k)] = jsonable(v);
    }
    return out;
  }
  return o;
}

/** Client JSON is stored in Mongo: drop operator-like keys and cap depth, lists and strings. */
export function cleanClientJson(o, depth = 0, maxDepth = 8, maxList = 200) {
  if (depth > maxDepth) return null;
  if (Array.isArray(o)) return o.slice(0, maxList).map((x) => cleanClientJson(x, depth + 1, maxDepth, maxList));
  if (o && typeof o === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      const key = String(k);
      if (key.startsWith('$') || key.includes('.') || BAD_KEYS.has(key)) continue;
      out[Array.from(key).slice(0, 64).join('')] = cleanClientJson(v, depth + 1, maxDepth, maxList);
    }
    return out;
  }
  if (typeof o === 'string') return Array.from(o).slice(0, 2000).join('');
  return o;
}

// ---------------------------------------------------------------- dotted-path access (the store's field paths)
export function setPath(doc, path, value) {
  const parts = path.split('.');
  if (parts.some((p) => BAD_KEYS.has(p))) throw new Error('bad path');
  let cur = doc;
  for (const p of parts.slice(0, -1)) {
    if (cur[p] === null || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = value;
}

export function getPath(doc, path, dflt = undefined) {
  let cur = doc;
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, p)) return dflt;
    cur = cur[p];
  }
  return cur;
}

/** Both strings, any content, compared in constant time. Unequal lengths are a plain `false`, never an exception. */
export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''), 'utf8');
  const y = Buffer.from(String(b ?? ''), 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- colour literals
export function hexToRgb(h) {
  let s = String(h || '#888888').replace(/^#+/, '');
  if (s.length === 3) s = [...s].map((c) => c + c).join('');
  const out = [];
  for (const i of [0, 2, 4]) {
    const pair = s.slice(i, i + 2);
    if (!/^[0-9a-fA-F]{2}$/.test(pair)) return [136, 136, 136];
    out.push(parseInt(pair, 16));
  }
  return out;
}

// ---------------------------------------------------------------- concurrency
/** Runs `fn` for one key at a time (FIFO). Used where the Python code relied on the GIL and thread pools being short. */
export class KeyedMutex {
  constructor() { this.tails = new Map(); }

  async run(key, fn) {
    const prev = this.tails.get(key) || Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = prev.then(() => gate);
    this.tails.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

/** A FIFO job queue that runs at most `limit` jobs at once (the thread-pool replacement). */
export class JobQueue {
  constructor(limit, name = 'jobs') {
    this.limit = Math.max(1, limit | 0);
    this.name = name;
    this.running = 0;
    this.waiting = [];
    this.idleWaiters = [];
  }

  submit(fn) {
    return new Promise((resolve, reject) => {
      this.waiting.push({ fn, resolve, reject });
      this._pump();
    });
  }

  _pump() {
    while (this.running < this.limit && this.waiting.length) {
      const { fn, resolve, reject } = this.waiting.shift();
      this.running++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        this.running--;
        this._pump();
        if (!this.running && !this.waiting.length) {
          const w = this.idleWaiters.splice(0);
          w.forEach((r) => r());
        }
      });
    }
  }

  get pending() { return this.waiting.length; }

  onIdle() {
    if (!this.running && !this.waiting.length) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }
}

/** Retry an async function with jittered exponential back-off. `shouldRetry(err, attempt)` decides. */
export async function retry(fn, { tries = 3, baseMs = 400, maxMs = 8000, shouldRetry = () => true } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      lastErr = e;
      if (attempt === tries - 1 || !shouldRetry(e, attempt)) break;
      const wait = Math.min(maxMs, baseMs * 2 ** attempt) * (0.5 + Math.random() / 2);
      await sleep(wait);
    }
  }
  throw lastErr;
}

export function errMessage(e) {
  return e && e.message ? String(e.message) : String(e);
}
