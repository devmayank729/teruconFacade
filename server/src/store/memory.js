import crypto from 'node:crypto';
import { Store, genMatches } from './base.js';
import { getPath, newId, now, setPath } from '../util.js';

const clone = (x) => (x === undefined ? undefined : structuredClone(x));

/** In-process store for local runs. Every method is one synchronous step, so each is atomic with respect to the others
 *  (the Python version needed an RLock for this). Reads and writes copy, so callers never alias stored state. */
export class MemoryStore extends Store {
  constructor() {
    super();
    this.kind = 'memory';
    this.sessions = new Map();
    this.events = new Map();
    this.briefs = new Map();
    this.quotes = [];
    this.generations = [];
    this.activity = [];
    this.runs = new Map();
    this.catalogue = null;
  }

  async createSession(door, client = null) {
    const sid = crypto.randomUUID().replace(/-/g, '');
    const doc = { _id: sid, door, created: now(), seq: 0, brief_version: 0, client_rev: 0, ...(client ? { client } : {}) };
    this.sessions.set(sid, doc);
    this.events.set(sid, []);
    this.briefs.set(sid, []);
    return clone(doc);
  }

  async getSession(sid) {
    const d = this.sessions.get(sid);
    return d ? clone(d) : null;
  }

  async adjustSpend(sid, usd, cap) {
    const session = this.sessions.get(sid);
    if (!session) return null;
    const total = (session.spent_usd || 0) + usd;
    if (usd > 0 && cap > 0 && total > cap + 1e-9) return null;
    session.spent_usd = total;
    return total;
  }

  async set(sid, updates) {
    const d = this.sessions.get(sid);
    if (!d) return;
    for (const [k, v] of Object.entries(updates)) setPath(d, k, clone(v));
  }

  /** True for exactly one caller: the one that flips `path` to true. (Mongo uses `$ne: true`; so does this.) */
  async claim(sid, path) {
    const d = this.sessions.get(sid);
    if (!d || getPath(d, path) === true) return false;
    setPath(d, path, true);
    return true;
  }

  async addEvent(sid, name, data) {
    const d = this.sessions.get(sid);
    if (!d) return 0;
    d.seq += 1;
    this.events.get(sid).push({ sid, seq: d.seq, name, data: clone(data), ts: now() });
    queueMicrotask(() => this.bus.emit(sid));
    return d.seq;
  }

  async eventsAfter(sid, after, limit = 200) {
    return (this.events.get(sid) || []).filter((e) => e.seq > after).slice(0, limit).map(clone);
  }

  async saveBrief(sid, brief) {
    const d = this.sessions.get(sid);
    if (!d) return null;
    const rev = Store.rev(brief);
    if (rev && rev < (d.client_rev || 0)) return null;
    d.client_rev = Math.max(rev, d.client_rev || 0);
    d.brief_version += 1;
    this.briefs.get(sid).push({ sid, version: d.brief_version, brief: clone(brief), ts: now() });
    return d.brief_version;
  }

  async latestBrief(sid) {
    const b = this.briefs.get(sid) || [];
    return b.length ? clone(b[b.length - 1]) : null;
  }

  async addQuote(sid, body) {
    const q = { _id: newId('q'), sid, body: clone(body), ts: now() };
    this.quotes.push(q);
    return q._id;
  }

  async listQuotes(limit = 100) {
    return this.quotes.slice(-limit).reverse().map(clone);
  }

  // ---- generation log
  async addGeneration(doc) { this.generations.push(clone(doc)); }

  async updateGeneration(id, set) {
    const g = this.generations.find((x) => x._id === id);
    if (g) Object.assign(g, clone(set));
  }

  async getGeneration(id) {
    const g = this.generations.find((x) => x._id === id);
    return g ? clone(g) : null;
  }

  async markGeneration(key, field, ts) {
    for (let i = this.generations.length - 1; i >= 0; i--) {
      const g = this.generations[i];
      if (g.media_key === key && g[field] == null) { g[field] = ts; return true; }
    }
    return false;
  }

  async listGenerations(f = {}) {
    const rows = this.generations.filter((g) => genMatches(g, f)).sort((a, b) => b.started_at - a.started_at).slice(0, f.limit || 100);
    return rows.map((g) => {
      if (Array.isArray(f.fields)) return clone(Object.fromEntries(['_id', ...f.fields].filter((k) => k in g).map((k) => [k, g[k]])));
      const c = clone(g); if (f.slim) delete c.prompt; return c;
    });
  }

  async interruptGenerations(before, ts) {
    let n = 0;
    for (const g of this.generations) {
      if (g.status === 'running' && g.started_at < before) { Object.assign(g, { status: 'interrupted', finished_at: ts, note: 'the server restarted while this was running' }); n++; }
    }
    return n;
  }

  async listSessions({ before = null, since = null, limit = 50 } = {}) {
    return [...this.sessions.values()].filter((d) => (before == null || d.created < before) && (since == null || d.created >= since))
      .sort((a, b) => b.created - a.created).slice(0, limit)
      .map((d) => clone({ _id: d._id, door: d.door, created: d.created, client: d.client, photo: d.photo && { status: d.photo.status, w: d.photo.w, h: d.photo.h, floors: d.photo.floors },
        reel: d.reel && { order: d.reel.order }, finals: d.finals && Object.fromEntries(Object.entries(d.finals).map(([k, f]) => [k, { status: f.status }])) }));
  }

  async countSessions(since) { return [...this.sessions.values()].filter((d) => d.created >= since).length; }

  async quotesForSessions(sids) {
    const want = new Set(sids);
    return this.quotes.filter((q) => want.has(q.sid)).map(clone);
  }

  // ---- the black box
  async addActivity(doc) { this.activity.push(clone(doc)); if (this.activity.length > 20000) this.activity.splice(0, 5000); }

  async listActivity({ sid, kind, since, before, limit = 200 } = {}) {
    return this.activity.filter((a) => (!sid || a.sid === sid) && (!kind || a.kind === kind) && (since == null || a.ts >= since) && (before == null || a.ts < before))
      .sort((a, b) => b.ts - a.ts).slice(0, limit).map(clone);
  }

  async saveRun(bootId, doc) { this.runs.set(bootId, { ...clone(doc), _id: bootId }); }

  async lastRun(excludeBootId = null) {
    const rows = [...this.runs.values()].filter((r) => r._id !== excludeBootId).sort((a, b) => (b.started || 0) - (a.started || 0));
    return rows.length ? clone(rows[0]) : null;
  }

  async listRuns(limit = 20) { return [...this.runs.values()].sort((a, b) => (b.started || 0) - (a.started || 0)).slice(0, limit).map(clone); }

  async getCatalogue() { return clone(this.catalogue); }
  async putCatalogue(cat) { this.catalogue = clone(cat); }

  /** Sessions with unfinished work, for the startup recovery pass. */
  async listSessionIds() { return [...this.sessions.keys()]; }
}
