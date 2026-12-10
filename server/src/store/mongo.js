import crypto from 'node:crypto';
import { MongoClient } from 'mongodb';
import { Store, genQuery } from './base.js';
import { VARIANTS, env, envNum } from '../config.js';
import { log } from '../log.js';
import { newId, now, sleep } from '../util.js';

/** Same database layout as the Python backend (collections sessions / events / briefs / quotes / meta, same fields,
 *  same index definitions), so the two can share a database during a migration. */
export class MongoStore extends Store {
  constructor(uri, dbName, client = null) {
    super();
    this.kind = 'mongo';
    this.client = client || new MongoClient(uri, { serverSelectionTimeoutMS: 8000, maxPoolSize: 50 });
    this.db = this.client.db(dbName);
    this.sessions = this.db.collection('sessions');
    this.events = this.db.collection('events');
    this.briefs = this.db.collection('briefs');
    this.quotes = this.db.collection('quotes');
    this.meta = this.db.collection('meta');
    this.generations = this.db.collection('generations');
    this.activity = this.db.collection('activity');
    this.runs = this.db.collection('server_runs');
    this.indexed = null;
  }

  async init() {
    // Connect and build indexes in the background: the API answers (with errors per request) even while Mongo is down,
    // as the Python version did, and the driver reconnects by itself.
    this.ensureIndexes().catch((e) => log.warn('index creation: %s', e.message));
  }

  async close() { await this.client.close().catch(() => {}); }

  async ping() {
    await this.db.command({ ping: 1 });
    return true;
  }

  ensureIndexes() {
    if (!this.indexed) {
      this.indexed = (async () => {
        const ttl = Math.floor(Number(env('SESSION_TTL_DAYS')) * 86400);
        for (let attempt = 0; ; attempt++) {
          try {
            await this.events.createIndex({ sid: 1, seq: 1 }, { unique: true });
            await this.briefs.createIndex({ sid: 1, version: -1 });
            await this.ttlIndex(this.events, 'ts_date', ttl);
            await this.ttlIndex(this.sessions, 'created_date', ttl);
            // The generation log outlives sessions: its own retention (GENLOG_RETENTION_DAYS).
            await this.generations.createIndex({ sid: 1, started_at: -1 });
            await this.generations.createIndex({ started_at: -1 });
            await this.generations.createIndex({ media_key: 1 });
            await this.ttlIndex(this.generations, 'started_date', Math.floor(envNum('GENLOG_RETENTION_DAYS', 180) * 86400));
            // The black box: what happened to whom (kept as long as the generation log), and one record per server process.
            await this.activity.createIndex({ sid: 1, ts: -1 });
            await this.activity.createIndex({ kind: 1, ts: -1 });
            await this.ttlIndex(this.activity, 'ts_date', Math.floor(envNum('GENLOG_RETENTION_DAYS', 180) * 86400));
            await this.runs.createIndex({ started: -1 });
            await this.ttlIndex(this.runs, 'started_date', Math.floor(envNum('GENLOG_RETENTION_DAYS', 180) * 86400));
            return;
          } catch (e) {
            if (attempt >= 4) throw e;
            await sleep(2000 * (attempt + 1));
          }
        }
      })();
      this.indexed.catch(() => { this.indexed = null; });
    }
    return this.indexed;
  }

  /** Create a TTL index. If one already exists with a different lifetime (SESSION_TTL_DAYS changed), update it in
   *  place with collMod instead of failing with IndexOptionsConflict, as the Python version silently did. */
  async ttlIndex(coll, field, seconds) {
    try {
      await coll.createIndex({ [field]: 1 }, { expireAfterSeconds: seconds });
    } catch (e) {
      if (e.code === 85 || e.code === 86) {
        await this.db.command({ collMod: coll.collectionName, index: { keyPattern: { [field]: 1 }, expireAfterSeconds: seconds } });
      } else throw e;
    }
  }

  async createSession(door, client = null) {
    const sid = crypto.randomUUID().replace(/-/g, '');
    const doc = { _id: sid, door, created: now(), created_date: new Date(), seq: 0, brief_version: 0, client_rev: 0, ...(client ? { client } : {}) };
    await this.sessions.insertOne({ ...doc });
    delete doc.created_date;
    return doc;
  }

  async getSession(sid) {
    const d = await this.sessions.findOne({ _id: sid });
    if (d) delete d.created_date;
    return d;
  }

  async adjustSpend(sid, usd, cap) {
    const filter = { _id: sid };
    if (usd > 0 && cap > 0) {
      const available = cap + 1e-9 - usd;
      if (available < 0) return null;
      filter.$or = [{ spent_usd: { $exists: false } }, { spent_usd: { $lte: available } }];
    }
    const session = await this.sessions.findOneAndUpdate(filter, { $inc: { spent_usd: usd } },
      { returnDocument: 'after', projection: { spent_usd: 1 } });
    return session?.spent_usd ?? null;
  }

  async set(sid, updates) {
    if (updates && Object.keys(updates).length) await this.sessions.updateOne({ _id: sid }, { $set: updates });
  }

  async claim(sid, path) {
    const r = await this.sessions.updateOne({ _id: sid, [path]: { $ne: true } }, { $set: { [path]: true } });
    return r.modifiedCount === 1;
  }

  async addEvent(sid, name, data) {
    const d = await this.sessions.findOneAndUpdate({ _id: sid }, { $inc: { seq: 1 } },
      { returnDocument: 'after', projection: { seq: 1 } });
    if (!d) return 0;
    await this.events.insertOne({ sid, seq: d.seq, name, data, ts: now(), ts_date: new Date() });
    this.bus.emit(sid);
    return d.seq;
  }

  async eventsAfter(sid, after, limit = 200) {
    return this.events.find({ sid, seq: { $gt: after } }, { projection: { _id: 0, ts_date: 0 } })
      .sort({ seq: 1 }).limit(limit).toArray();
  }

  async saveBrief(sid, brief) {
    const rev = Store.rev(brief);
    const q = { _id: sid };
    if (rev) q.client_rev = { $lte: rev };
    const d = await this.sessions.findOneAndUpdate(q, { $inc: { brief_version: 1 }, $max: { client_rev: rev } },
      { returnDocument: 'after', projection: { brief_version: 1 } });
    if (!d) return null;
    await this.briefs.insertOne({ sid, version: d.brief_version, brief, ts: now() });
    return d.brief_version;
  }

  async latestBrief(sid) {
    return this.briefs.findOne({ sid }, { projection: { _id: 0 }, sort: { version: -1 } });
  }

  async addQuote(sid, body) {
    const qid = newId('q');
    await this.quotes.insertOne({ _id: qid, sid, body, ts: now() });
    return qid;
  }

  async listQuotes(limit = 100) {
    return this.quotes.find({}).sort({ ts: -1 }).limit(limit).toArray();
  }

  // ---- generation log
  async addGeneration(doc) { await this.generations.insertOne({ ...doc }); }

  async updateGeneration(id, set) { await this.generations.updateOne({ _id: id }, { $set: set }); }

  async getGeneration(id) { return this.generations.findOne({ _id: id }); }

  /** Sets `field` on the newest record of this image that does not have it yet. */
  async markGeneration(key, field, ts) {
    const d = await this.generations.findOneAndUpdate({ media_key: key, [field]: { $exists: false } }, { $set: { [field]: ts } },
      { sort: { started_at: -1 }, projection: { _id: 1 } });
    return !!d;
  }

  async listGenerations(f = {}) {
    const projection = Array.isArray(f.fields) ? Object.fromEntries(f.fields.map((k) => [k, 1])) : f.slim ? { prompt: 0 } : null;
    return this.generations.find(genQuery(f), projection ? { projection } : {}).sort({ started_at: -1 }).limit(f.limit || 100).toArray();
  }

  async interruptGenerations(before, ts) {
    const r = await this.generations.updateMany({ status: 'running', started_at: { $lt: before } },
      { $set: { status: 'interrupted', finished_at: ts, note: 'the server restarted while this was running' } });
    return r.modifiedCount || 0;
  }

  // ---- the black box
  async addActivity(doc) { await this.activity.insertOne({ ...doc }); }

  async listActivity({ sid, kind, since, before, limit = 200 } = {}) {
    const q = {};
    if (sid) q.sid = sid;
    if (kind) q.kind = kind;
    const t = {};
    if (since != null) t.$gte = Number(since);
    if (before != null) t.$lt = Number(before);
    if (Object.keys(t).length) q.ts = t;
    return this.activity.find(q).sort({ ts: -1 }).limit(Math.min(500, limit)).toArray();
  }

  async saveRun(bootId, doc) { await this.runs.updateOne({ _id: bootId }, { $set: doc }, { upsert: true }); }

  async lastRun(excludeBootId = null) {
    return this.runs.findOne(excludeBootId ? { _id: { $ne: excludeBootId } } : {}, { sort: { started: -1 } });
  }

  async listRuns(limit = 20) { return this.runs.find({}).sort({ started: -1 }).limit(Math.min(100, limit)).toArray(); }

  async listSessions({ before = null, since = null, limit = 50 } = {}) {
    const q = {};
    if (before != null || since != null) q.created_date = { ...(since != null ? { $gte: new Date(since * 1000) } : {}), ...(before != null ? { $lt: new Date(before * 1000) } : {}) };
    return this.sessions.find(q, { projection: { door: 1, created: 1, client: 1, 'photo.status': 1, 'photo.w': 1, 'photo.h': 1, 'photo.floors': 1, 'reel.order': 1, ...Object.fromEntries(VARIANTS.map((v) => [`finals.${v}.status`, 1])) } })
      .sort({ created_date: -1 }).limit(limit).toArray();
  }

  async countSessions(since) { return this.sessions.countDocuments({ created_date: { $gte: new Date(since * 1000) } }); }

  async quotesForSessions(sids) {
    return sids.length ? this.quotes.find({ sid: { $in: sids } }).toArray() : [];
  }

  async getCatalogue() {
    const d = await this.meta.findOne({ _id: 'catalogue' });
    return d ? d.value : null;
  }

  async putCatalogue(cat) {
    await this.meta.updateOne({ _id: 'catalogue' }, { $set: { value: cat, ts: now() } }, { upsert: true });
  }

  /** Sessions a previous process left mid-job: a photo still "reading" or a final queued / rendering. */
  async findInterrupted(limit = 500) {
    const busy = ['queued', 'rendering', 'retrying', 'checking'];
    const rows = await this.sessions.find({
      $or: [{ 'photo.status': 'reading' }, ...['modern', 'contemporary', 'minimalist', 'premium'].map((v) => ({ [`finals.${v}.status`]: { $in: busy } }))],
    }, { projection: { _id: 1 } }).limit(limit).toArray();
    return rows.map((r) => r._id);
  }

  async listSessionIds() {
    const rows = await this.sessions.find({}, { projection: { _id: 1 } }).toArray();
    return rows.map((r) => r._id);
  }
}
