import crypto from 'node:crypto';
import { MongoClient } from 'mongodb';
import { Store } from './base.js';
import { env } from '../config.js';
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

  async createSession(door) {
    const sid = crypto.randomUUID().replace(/-/g, '');
    const doc = { _id: sid, door, created: now(), created_date: new Date(), seq: 0, brief_version: 0, client_rev: 0 };
    await this.sessions.insertOne({ ...doc });
    delete doc.created_date;
    return doc;
  }

  async getSession(sid) {
    const d = await this.sessions.findOne({ _id: sid });
    if (d) delete d.created_date;
    return d;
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
