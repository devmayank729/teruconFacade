import crypto from 'node:crypto';
import { Store } from './base.js';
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
    this.catalogue = null;
  }

  async createSession(door) {
    const sid = crypto.randomUUID().replace(/-/g, '');
    const doc = { _id: sid, door, created: now(), seq: 0, brief_version: 0, client_rev: 0 };
    this.sessions.set(sid, doc);
    this.events.set(sid, []);
    this.briefs.set(sid, []);
    return clone(doc);
  }

  async getSession(sid) {
    const d = this.sessions.get(sid);
    return d ? clone(d) : null;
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

  async getCatalogue() { return clone(this.catalogue); }
  async putCatalogue(cat) { this.catalogue = clone(cat); }

  /** Sessions with unfinished work, for the startup recovery pass. */
  async listSessionIds() { return [...this.sessions.keys()]; }
}
