// One contract, two stores: MemoryStore and MongoStore (against a small in-memory stand-in for the driver, since no mongod
// is installed here). Covers the behaviour the Python versions disagreed on: claim(), client_rev handling, event numbering.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStore } from '../src/store/memory.js';
import { MongoStore } from '../src/store/mongo.js';
import { getPath, setPath } from '../src/util.js';

// ---------------------------------------------------------------- a minimal Mongo driver stand-in
const clone = (x) => structuredClone(x);
function matches(doc, filter) {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    const v = getPath(doc, k);
    if (cond !== null && typeof cond === 'object' && !Array.isArray(cond) && Object.keys(cond).some((x) => x.startsWith('$'))) {
      return Object.entries(cond).every(([op, arg]) => ({
        $ne: () => v !== arg, $gt: () => v > arg, $lte: () => v <= arg, $in: () => arg.includes(v),
      })[op]());
    }
    return v === cond;
  });
}
function applyUpdate(doc, upd) {
  for (const [k, val] of Object.entries(upd.$set || {})) setPath(doc, k, clone(val));
  for (const [k, val] of Object.entries(upd.$inc || {})) setPath(doc, k, (getPath(doc, k) || 0) + val);
  for (const [k, val] of Object.entries(upd.$max || {})) setPath(doc, k, Math.max(getPath(doc, k) ?? -Infinity, val));
}
const project = (doc, p) => {
  if (!p) return clone(doc);
  const inc = Object.entries(p).filter(([, v]) => v).map(([k]) => k);
  const out = {};
  if (inc.length) { for (const k of inc) if (k in doc) out[k] = clone(doc[k]); if (p._id !== 0) out._id = doc._id; } else { Object.assign(out, clone(doc)); for (const [k, v] of Object.entries(p)) if (!v) delete out[k]; }
  return out;
};
class FakeColl {
  constructor(name) { this.collectionName = name; this.docs = []; this.indexes = []; }
  async createIndex(spec, opts) { this.indexes.push({ spec, opts }); }
  async insertOne(doc) {
    if (this.collectionName === 'events' && this.docs.some((d) => d.sid === doc.sid && d.seq === doc.seq)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    this.docs.push(clone(doc));
  }
  async findOne(filter, opts = {}) {
    let hits = this.docs.filter((d) => matches(d, filter));
    if (opts.sort) { const [[k, dir]] = Object.entries(opts.sort); hits = hits.sort((a, b) => (a[k] - b[k]) * dir); }
    return hits.length ? project(hits[0], opts.projection) : null;
  }
  async updateOne(filter, upd, opts = {}) {
    const d = this.docs.find((x) => matches(x, filter));
    if (!d) { if (opts.upsert) { const nd = { _id: filter._id }; applyUpdate(nd, upd); this.docs.push(nd); return { modifiedCount: 0, upsertedCount: 1 }; } return { modifiedCount: 0 }; }
    const before = JSON.stringify(d); applyUpdate(d, upd);
    return { modifiedCount: JSON.stringify(d) === before ? 0 : 1 };
  }
  async findOneAndUpdate(filter, upd, opts = {}) {
    const d = this.docs.find((x) => matches(x, filter));
    if (!d) return null;
    applyUpdate(d, upd);
    return project(d, opts.projection);
  }
  find(filter, opts = {}) {
    let rows = this.docs.filter((d) => matches(d, filter));
    const api = {
      sort: (s) => { const [[k, dir]] = Object.entries(s); rows = rows.sort((a, b) => (a[k] - b[k]) * dir); return api; },
      limit: (n) => { rows = rows.slice(0, n); return api; },
      toArray: async () => rows.map((r) => project(r, opts.projection)),
    };
    return api;
  }
}
function fakeClient() {
  const colls = new Map();
  const db = { collection: (n) => { if (!colls.has(n)) colls.set(n, new FakeColl(n)); return colls.get(n); }, command: async () => ({ ok: 1 }) };
  return { db: () => db, close: async () => {}, colls };
}

const stores = {
  memory: () => new MemoryStore(),
  mongo: () => new MongoStore('', 'test', fakeClient()),
};

// Optional: the same contract against a REAL MongoDB. `TEST_MONGO_URI=mongodb://localhost:27017 npm run test:mongo`
// Every store gets its own throw-away database (terucon_test_<random>), dropped at the end. Never point this at production.
const liveDbs = [];
if (process.env.TEST_MONGO_URI) {
  const crypto = await import('node:crypto');
  stores['mongo-live'] = () => {
    const name = `terucon_test_${crypto.randomBytes(5).toString('hex')}`;
    liveDbs.push(name);
    return new MongoStore(process.env.TEST_MONGO_URI, name);
  };
  test.after(async () => {
    const { MongoClient } = await import('mongodb');
    const c = new MongoClient(process.env.TEST_MONGO_URI);
    for (const n of liveDbs) await c.db(n).dropDatabase().catch(() => {});
    await c.close();
  });
}

for (const [name, make] of Object.entries(stores)) {
  test(`${name}: sessions, set() with dotted paths, copies not aliases`, async () => {
    const s = make(); await s.init();
    const doc = await s.createSession('D2');
    assert.match(doc._id, /^[0-9a-f]{32}$/);
    await s.set(doc._id, { 'photo.status': 'reading', 'photo.w': 800, flags: { a: 1 } });
    const got = await s.getSession(doc._id);
    assert.deepEqual(got.photo, { status: 'reading', w: 800 });
    got.photo.status = 'mutated';
    assert.equal((await s.getSession(doc._id)).photo.status, 'reading', 'a caller cannot change stored state through a result');
    assert.equal(await s.getSession('0'.repeat(32)), null);
    await s.set('0'.repeat(32), { x: 1 }); // unknown session: no error, no document
  });

  test(`${name}: claim() is true for exactly one caller, and only "not exactly true" counts as unclaimed`, async () => {
    const s = make(); await s.init();
    const { _id } = await s.createSession('D1');
    const r = await Promise.all([1, 2, 3, 4, 5].map(() => s.claim(_id, 'flags.reel_for.x.y')));
    assert.equal(r.filter(Boolean).length, 1);
    assert.equal(await s.claim(_id, 'flags.reel_for.x.y'), false);
    await s.set(_id, { 'flags.k': 'a timestamp, not true' });
    assert.equal(await s.claim(_id, 'flags.k'), true, 'both stores treat any non-true value as unclaimed');
    assert.equal(await s.claim('0'.repeat(32), 'flags.z'), false);
  });

  test(`${name}: events are numbered 1, 2, 3 and eventsAfter returns them in order`, async () => {
    const s = make(); await s.init();
    const { _id } = await s.createSession('D3');
    const seqs = await Promise.all([1, 2, 3, 4].map((i) => s.addEvent(_id, 'e', { i })));
    assert.deepEqual([...seqs].sort(), [1, 2, 3, 4]);
    const evs = await s.eventsAfter(_id, 1, 200);
    assert.deepEqual(evs.map((e) => e.seq), [2, 3, 4]);
    assert.equal((await s.eventsAfter(_id, 0, 2)).length, 2);
    assert.equal(await s.addEvent('0'.repeat(32), 'e', {}), 0);
    let woke = 0; s.bus.on(_id, () => woke++);
    await s.addEvent(_id, 'e', {}); await new Promise((r) => setTimeout(r, 5));
    assert.equal(woke, 1, 'an in-process listener is woken by each event');
  });

  test(`${name}: saveBrief keeps the newest client_rev, accepts equal, ignores stale, survives junk revisions`, async () => {
    const s = make(); await s.init();
    const { _id } = await s.createSession('D2');
    assert.equal(await s.saveBrief(_id, { client_rev: 3 }), 1);
    assert.equal(await s.saveBrief(_id, { client_rev: 3 }), 2);
    assert.equal(await s.saveBrief(_id, { client_rev: 2 }), null, 'stale');
    assert.equal(await s.saveBrief(_id, { client_rev: 4 }), 3);
    for (const junk of ['abc', [], {}, null, 1e99, -5, NaN]) {
      const v = await s.saveBrief(_id, { client_rev: junk });
      assert.ok(v === null || Number.isInteger(v), `client_rev ${String(junk)} must not throw`);
    }
    assert.equal(await s.saveBrief(_id, {}), (await s.getSession(_id)).brief_version, 'a brief without a revision is always accepted');
    assert.equal((await s.latestBrief(_id)).version, (await s.getSession(_id)).brief_version);
    assert.equal(await s.saveBrief('0'.repeat(32), { client_rev: 1 }), null);
  });

  test(`${name}: quotes and catalogue`, async () => {
    const s = make(); await s.init();
    const { _id } = await s.createSession('D2');
    assert.equal(await s.getCatalogue(), null);
    await s.putCatalogue({ version: 'v1', systems: [] });
    assert.equal((await s.getCatalogue()).version, 'v1');
    const q1 = await s.addQuote(_id, { a: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const q2 = await s.addQuote(_id, { a: 2 });
    const list = await s.listQuotes(10);
    assert.deepEqual(list.map((q) => q._id), [q2, q1], 'newest first');
  });
}

test('mongo: indexes match the Python backend (names, uniqueness, TTL) so both can share a database', async () => {
  const client = fakeClient();
  const s = new MongoStore('', 'test', client);
  process.env.SESSION_TTL_DAYS = '30';
  await s.ensureIndexes();
  const idx = (c) => client.colls.get(c).indexes.map((i) => JSON.stringify([i.spec, i.opts || {}]));
  assert.deepEqual(idx('events'), [JSON.stringify([{ sid: 1, seq: 1 }, { unique: true }]), JSON.stringify([{ ts_date: 1 }, { expireAfterSeconds: 2592000 }])]);
  assert.deepEqual(idx('briefs'), [JSON.stringify([{ sid: 1, version: -1 }, {}])]);
  assert.deepEqual(idx('sessions'), [JSON.stringify([{ created_date: 1 }, { expireAfterSeconds: 2592000 }])]);
});

test('mongo: a changed SESSION_TTL_DAYS updates the TTL index with collMod instead of failing', async () => {
  const client = fakeClient();
  const calls = [];
  client.db().command = async (c) => { calls.push(c); return { ok: 1 }; };
  const s = new MongoStore('', 'test', client);
  const coll = client.db().collection('events');
  coll.createIndex = async (spec, opts) => { if (opts?.expireAfterSeconds) throw Object.assign(new Error('conflict'), { code: 85 }); };
  await s.ttlIndex(coll, 'ts_date', 86400);
  assert.deepEqual(calls[0], { collMod: 'events', index: { keyPattern: { ts_date: 1 }, expireAfterSeconds: 86400 } });
});

test('mongo: findInterrupted finds photos still reading and finals still busy', async () => {
  const client = fakeClient();
  const s = new MongoStore('', 'test', client);
  const a = await s.createSession('D1'), b = await s.createSession('D1'), c = await s.createSession('D1'), d = await s.createSession('D1');
  await s.set(a._id, { 'photo.status': 'reading' });
  await s.set(b._id, { 'finals.modern.status': 'rendering' });
  await s.set(c._id, { 'photo.status': 'ready', 'finals.modern.status': 'ready' });
  const ids = await s.findInterrupted();
  assert.deepEqual(ids.sort(), [a._id, b._id].sort());
  assert.ok(!ids.includes(c._id) && !ids.includes(d._id));
});

test('mongo-live: the indexes a real MongoDB reports have the names and TTL options the Python backend creates', { skip: !process.env.TEST_MONGO_URI && 'set TEST_MONGO_URI to run against a real MongoDB' }, async () => {
  process.env.SESSION_TTL_DAYS = '30';
  const s = stores['mongo-live']();
  await s.init();
  await s.ensureIndexes();
  const names = async (c) => Object.fromEntries((await s.db.collection(c).listIndexes().toArray()).map((i) => [i.name, i]));
  const ev = await names('events'), br = await names('briefs'), se = await names('sessions');
  assert.ok(ev['sid_1_seq_1'].unique, 'events (sid, seq) is unique, like Python');
  assert.equal(ev['ts_date_1'].expireAfterSeconds, 30 * 86400);
  assert.ok(br['sid_1_version_-1']);
  assert.equal(se['created_date_1'].expireAfterSeconds, 30 * 86400);
  // changing the TTL updates it in place (collMod) instead of failing
  process.env.SESSION_TTL_DAYS = '10';
  const s2 = new MongoStore(process.env.TEST_MONGO_URI, s.db.databaseName);
  await s2.ensureIndexes();
  assert.equal((await names('events'))['ts_date_1'].expireAfterSeconds, 10 * 86400);
  await s.close(); await s2.close();
});
