// The generation log: one record per render job (an inspiration idea, a final design or an HD download), kept for the admin
// panel. It answers four questions: WHICH generation ran, for WHICH visitor (session), HOW LONG it took, and whether the
// visitor was still there when it finished.
//
// "Still there" is read from two persisted signals, so it works on every instance and survives a restart:
//   delivered_at  the event announcing the image was written to the visitor's open event stream (first time only). Delivered
//                 within seconds of finishing = the visitor's page was open; delivered much later = they came back; never = gone.
//   viewed_at     the visitor's browser downloaded the image from /media (first time only).
//
// Nothing here may ever slow down or fail a paid render: every store call is wrapped, and logged at WARNING when it fails.
import { envNum } from './config.js';
import { log } from './log.js';
import { errMessage, newId, now } from './util.js';

/** A page that was open when the render finished receives the event within a poll or two (about 2 s). */
export const LIVE_WINDOW_S = 15;
/** Media keys a visitor can be shown: reel ideas, final designs and HD files. The key is the link between the image and its record. */
export const GEN_MEDIA_KEY = /^s\/[0-9a-f]{32}\/(reel|final|hd)\//;
export const DELIVERY_EVENTS = new Set(['reel_ready', 'final_ready', 'hd_ready']);
export const GEN_KINDS = ['reel', 'final', 'hd'];
export const GEN_STATUSES = ['running', 'ready', 'preview', 'failed', 'dropped', 'interrupted'];
const PROMPT_MAX = 8000;
const BOOT_TIME = now();
const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);

export const genRetentionDays = () => envNum('GENLOG_RETENTION_DAYS', 180);

/** The part of a design spec worth keeping in the log: which look, and exactly which materials went where. */
export function designSummary(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const pick = (o, ...ks) => Object.fromEntries(ks.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
  return {
    ...pick(spec, 'variant', 'label', 'move', 'move_label', 'summary', 'tier', 'makeover', 'layout', 'existing_windows', 'title', 'why'),
    slots: spec.slots && typeof spec.slots === 'object' ? { ...spec.slots } : undefined,
    products: Array.isArray(spec.products) ? spec.products.slice(0, 12).map((p) => pick(p, 'zone', 'code', 'name')) : [],
  };
}

/** The visitor details copied onto each generation record. */
export const clientOf = (sess) => { const c = (sess && sess.client) || {}; return { ip: c.ip || undefined, device: c.device || undefined }; };

/** A copy without undefined values (the Mongo driver would store them as null). */
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** What the admin sees for "did the visitor see it". Pure: the same record always gives the same answer at a given time.
 *    seen_live    the page was open when it finished, and the image was loaded
 *    seen_later   the visitor had left, came back later and loaded it
 *    delivered    the page was open and received it, but the image has not been loaded (another tab or step)
 *    returned     the visitor came back later and received it, but has not loaded the image
 *    left         the visitor was not on the page when it finished and has not come back
 *    pending      too soon to say (the event has had no time to reach an open page yet)
 *    none         nothing was shown (failed, dropped, still running) */
export function viewState(g, at = now()) {
  if (!['ready', 'preview'].includes(g.status) || !g.finished_at) return { code: 'none', present: null, delivered_after_s: null, seen_after_s: null };
  const fin = Number(g.finished_at);
  const delivered = g.delivered_at != null ? Number(g.delivered_at) : null;
  const viewed = g.viewed_at != null ? Number(g.viewed_at) : null;
  // Present = something reached the visitor's page right after the render finished (the event, or the image itself).
  const live = (delivered !== null && delivered - fin <= LIVE_WINDOW_S) || (viewed !== null && viewed - fin <= LIVE_WINDOW_S);
  const out = {
    present: live,
    delivered_after_s: delivered !== null ? round(Math.max(0, delivered - fin), 1) : null,
    seen_after_s: viewed !== null ? round(Math.max(0, viewed - fin), 1) : null,
  };
  if (viewed !== null) return { ...out, code: live ? 'seen_live' : 'seen_later' };
  if (delivered !== null) return { ...out, code: live ? 'delivered' : 'returned' };
  if (at - fin < LIVE_WINDOW_S) return { ...out, code: 'pending', present: null };
  return { ...out, code: 'left', present: false };
}

/** The shape the panel gets for one record (the prompt stays out of lists). */
export function publicGen(g, at = now()) {
  const { prompt, started_date: _d, ...rest } = g;
  return { ...rest, has_prompt: !!prompt, view: viewState(g, at), user: { sid: g.sid, door: g.door ?? null } };
}

/** Totals for a set of (slim) records: what the cards at the top of the panel show. */
export function summarize(rows, at = now()) {
  const done = rows.filter((g) => ['ready', 'preview'].includes(g.status));
  const runs = rows.filter((g) => Number.isFinite(g.run_s) && g.status !== 'dropped' && g.status !== 'interrupted').map((g) => g.run_s).sort((a, b) => a - b);
  const pct = (p) => (runs.length ? round(runs[Math.min(runs.length - 1, Math.floor(p * runs.length))], 1) : null);
  const views = done.map((g) => viewState(g, at).code);
  const count = (c) => views.filter((v) => v === c).length;
  const seen = count('seen_live') + count('seen_later');
  const judged = done.length - count('pending');
  return {
    generations: rows.length,
    by_kind: Object.fromEntries(GEN_KINDS.map((k) => [k, rows.filter((g) => g.kind === k).length])),
    ready: rows.filter((g) => g.status === 'ready').length,
    preview: rows.filter((g) => g.status === 'preview').length,
    failed: rows.filter((g) => g.status === 'failed').length,
    running: rows.filter((g) => g.status === 'running').length,
    visitors: new Set(rows.map((g) => g.sid)).size,
    run_s: { avg: runs.length ? round(runs.reduce((a, b) => a + b, 0) / runs.length, 1) : null, p50: pct(0.5), p90: pct(0.9), max: runs.length ? round(runs[runs.length - 1], 1) : null },
    seen, seen_live: count('seen_live'), seen_later: count('seen_later'), left: count('left'), delivered_unopened: count('delivered') + count('returned'),
    seen_rate: judged > 0 ? round(seen / judged, 3) : null,
  };
}

function viewMatches(g, want, at) {
  if (!want) return true;
  const c = viewState(g, at).code;
  if (want === 'seen') return c === 'seen_live' || c === 'seen_later';
  if (want === 'unseen') return ['delivered', 'returned', 'left', 'pending'].includes(c);
  return c === want;
}

/** Records page by page (newest first). Filters the stores cannot express (the viewer's state is derived from timestamps) are
 *  applied here, scanning at most MAX_SCAN records, so a page is full whenever enough matching records exist. */
export async function queryGenerations(store, f = {}, at = now()) {
  const limit = Math.max(1, Math.min(Number(f.limit) || 50, 200));
  const base = { sid: f.sid, sids: f.sids, kind: f.kind, status: f.status, since: f.since, until: f.until, slim: f.slim !== false };
  const out = [];
  let before = f.before ?? null, scanned = 0, more = false;
  const MAX_SCAN = 4000, CHUNK = 200;
  while (out.length < limit && scanned < MAX_SCAN) {
    const rows = await store.listGenerations({ ...base, before, limit: CHUNK });
    scanned += rows.length;
    let stopAt = -1;
    for (let i = 0; i < rows.length; i++) {
      if (viewMatches(rows[i], f.view, at)) { out.push(rows[i]); if (out.length === limit) { stopAt = i; break; } }
    }
    if (stopAt >= 0) { more = stopAt < rows.length - 1 || rows.length === CHUNK; before = rows[stopAt].started_at; break; }
    if (rows.length < CHUNK) { before = null; break; }
    before = rows[rows.length - 1].started_at;
    if (scanned >= MAX_SCAN) more = true;
  }
  return { items: out, next: more ? before : null, scanned };
}

/** Name, phone and email a visitor left on a quotation request (the only moment a visitor identifies themselves). */
export function contactOf(body) {
  const c = body && typeof body === 'object' ? body.contact : null;
  const pick = (o, ...ks) => { for (const k of ks) if (o && typeof o[k] === 'string' && o[k].trim()) return o[k].trim().slice(0, 120); return null; };
  if (typeof c === 'string') return { name: null, phone: null, email: null, raw: c.slice(0, 160) };
  return { name: pick(c, 'name', 'full_name'), phone: pick(c, 'phone', 'mobile', 'tel'), email: pick(c, 'email'), city: pick(c, 'city', 'location') };
}

/** Handle for one render job. Created before the job knows if it is worth recording; nothing is written until start(). */
class Gen {
  constructor(owner, meta) {
    this.o = owner;
    this.id = newId('g');
    this.doc = { _id: this.id, kind: meta.kind, sid: meta.sid, item: meta.item ?? null };
    this.meta = meta;
    this.started = false;
    this.done = false;
    this.calls = [];
    this.prompt = null;
    this.noted = {};
    this.pending = Promise.resolve();
    this.brokered = false; // some call went through the render broker: record its wait and cost separately
    this.brokerWaitS = 0;
    this.providerS = 0;
    this.usd = 0;
  }

  /** Persist the record as "running". Call once the job has decided it will really render (after its staleness checks). */
  async start(fields = {}) {
    if (this.started) return;
    this.started = true;
    const t = this.o.stamp();
    Object.assign(this.doc, clean(fields), { status: 'running', started_at: t });
    if (this.doc.queued_at && this.doc.queued_at <= t) this.doc.wait_s = round(t - this.doc.queued_at, 2);
    await this.o.safe('start', () => this.o.store.addGeneration({ ...this.doc, started_date: new Date(), calls: [] }));
  }

  /** Add fields to the record; written when it starts (noted before) or finishes (noted after). */
  note(fields) { Object.assign(this.doc, fields); Object.assign(this.noted, fields); }

  /** The job got its first render slot from the broker (its onStart). From here on `wait_s` is the time from queueing to this
   *  moment and `run_s` the time after it, as they were before the broker: with the broker on a job starts (g.start) the moment
   *  it is dispatched and then waits in line, and that wait would otherwise be booked as drawing time. Once per record. */
  ran() {
    if (!this.started || this.doc.run_started_at) return;
    const t = this.o.stamp();
    this.doc.run_started_at = t;
    if (this.doc.queued_at && this.doc.queued_at <= t) this.doc.wait_s = round(t - this.doc.queued_at, 2);
  }

  /** One provider call (an image model or a fallback). Returns the entry so the caller can set its outcome after the checks. */
  call(entry) {
    const e = { provider: entry.provider, model: entry.model ?? null, seconds: round(entry.seconds, 1), outcome: entry.outcome ?? 'ok' };
    if (entry.note) e.note = String(entry.note).slice(0, 200);
    if (Number.isFinite(entry.wait_s)) { // a call that went through the render broker: `seconds` is provider time only
      e.wait_s = round(entry.wait_s, 1);
      this.brokered = true;
      this.brokerWaitS += entry.wait_s;
      this.providerS += Number.isFinite(entry.seconds) ? entry.seconds : 0;
      this.usd += Number.isFinite(entry.usd) ? entry.usd : 0;
    }
    this.calls.push(e);
    return e;
  }

  /** The prompt of the last call; `version` for the renovation prompts that have one (PROMPT_VERSION). */
  setPrompt(text, version) {
    if (text) this.prompt = String(text).slice(0, PROMPT_MAX);
    if (version) this.promptVersion = version;
  }

  /** Terminal write. The media key goes in BEFORE the page is told about the image (call this before rt.emit), so the first
   *  delivery and the first download always find their record. */
  async finish(status, fields = {}) {
    if (!this.started || this.done) return;
    this.done = true;
    const t = this.o.stamp();
    const d = this.doc;
    const ok = [...this.calls].reverse().find((c) => c.outcome === 'ok');
    const set = clean({
      ...this.noted, ...fields, status, finished_at: t,
      run_s: round(t - (d.run_started_at ?? d.started_at), 2),
      ...(d.run_started_at ? { run_started_at: d.run_started_at, wait_s: d.wait_s } : {}),
      ...(this.brokered ? { broker_wait_s: round(this.brokerWaitS, 2), provider_s: round(this.providerS, 2), usd_est: round(this.usd, 4) } : {}),
      ...(d.queued_at && d.queued_at <= t ? { total_s: round(t - d.queued_at, 2) } : {}),
      calls: this.calls, attempts: fields.attempts ?? this.calls.length,
      provider: fields.provider ?? (ok ? ok.provider : (this.calls.length && status === 'failed' ? this.calls[this.calls.length - 1].provider : null)),
      model: fields.model ?? (ok ? ok.model : null),
    });
    if (this.prompt) set.prompt = this.prompt;
    if (this.promptVersion) set.prompt_version = this.promptVersion;
    Object.assign(this.doc, set);
    this.o.forget(set.media_key); // the same image key can be logged again (a repeated HD click): its first view counts again
    await this.o.safe('finish', () => this.o.store.updateGeneration(this.id, set));
  }

  /** The job gave up on purpose: the plan changed under it, or the photo it needed was replaced. */
  drop(reason) { return this.finish('dropped', { note: String(reason || '').slice(0, 200) }); }

  fail(err) { return this.finish('failed', { error: errMessage(err).slice(0, 300) }); }

  /** Whatever happened, a started record is never left "running". */
  async close() { if (this.started && !this.done) await this.drop('job ended without a result'); }
}

/** A handle that records nothing, for code that runs outside a job (tests, the selftest). */
export const NOOP_GEN = Object.freeze({
  start: async () => {}, note() {}, ran() {}, call: (e) => ({ ...e }), setPrompt() {}, finish: async () => {}, drop: async () => {}, fail: async () => {}, close: async () => {},
});

export class GenLog {
  constructor(rt) {
    this.rt = rt;
    this.last = 0;
    this.delivered_ = new Set();
    this.viewed_ = new Set();
  }

  get store() { return this.rt.store; }
  get enabled() { return typeof this.rt.store.addGeneration === 'function'; }

  /** Strictly increasing timestamps (milliseconds can repeat when four ideas start together), which also makes
   *  "older than this one" a safe page cursor. */
  stamp() {
    this.last = Math.max(now(), this.last + 1e-6);
    return this.last;
  }

  forget(key) {
    if (typeof key === 'string') { this.delivered_.delete(key); this.viewed_.delete(key); }
  }

  async safe(what, fn) {
    if (!this.enabled) return undefined;
    try { return await fn(); } catch (e) { log.warn('generation log (%s): %s', what, errMessage(e)); return undefined; }
  }

  /** Run a render job under a record. The job calls g.start(...) when it begins real work and g.finish(...) before it
   *  announces the result; a throw is recorded as a failure and rethrown (the job's own failure handling still runs). */
  async track(meta, fn) {
    const g = this.enabled ? new Gen(this, meta) : NOOP_GEN;
    try { return await fn(g); } catch (e) { await g.fail(e); throw e; } finally { await g.close(); }
  }

  /** The "ready" event reached the visitor's open event stream. Fire and forget. */
  delivered(key) {
    if (!this.enabled || typeof key !== 'string' || !GEN_MEDIA_KEY.test(key) || this.delivered_.has(key)) return;
    if (this.delivered_.size > 20000) this.delivered_.clear();
    this.delivered_.add(key);
    this.safe('delivered', () => this.store.markGeneration(key, 'delivered_at', now()));
  }

  /** The visitor's browser downloaded the image (or revalidated its copy). Fire and forget. */
  viewed(key) {
    if (!this.enabled || typeof key !== 'string' || !GEN_MEDIA_KEY.test(key) || this.viewed_.has(key)) return;
    if (this.viewed_.size > 20000) this.viewed_.clear();
    this.viewed_.add(key);
    this.safe('viewed', () => this.store.markGeneration(key, 'viewed_at', now()));
  }

  /** Records a previous process left "running" were cut short by its shutdown. */
  async settleInterrupted(before = BOOT_TIME) {
    return (await this.safe('interrupted', () => this.store.interruptGenerations(before, now()))) || 0;
  }
}

