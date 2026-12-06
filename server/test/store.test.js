// One contract, two stores: MemoryStore and MongoStore (against a small in-memory stand-in for the driver, since no mongod
// is installed here). Covers the behaviour the Python versions disagreed on: claim(), client_rev handling, event numbering.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderBroker } from '../src/broker.js';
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
        $ne: () => v !== arg, $gt: () => v > arg, $gte: () => v >= arg, $lt: () => v < arg, $lte: () => v <= arg, $in: () => arg.includes(v), $exists: () => (v !== undefined) === arg,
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
  if (inc.length) { for (const k of inc) { const v = getPath(doc, k); if (v !== undefined) setPath(out, k, clone(v)); } if (p._id !== 0) out._id = doc._id; } else { Object.assign(out, clone(doc)); for (const [k, v] of Object.entries(p)) if (!v) delete out[k]; }
  return out;
};
class FakeColl {
  constructor(name) { this.collectionName = name; this.docs = []; this.indexes = []; }
  async createIndex(spec, opts) { this.indexes.push({ spec, opts }); }
  async countDocuments(filter) { return this.docs.filter((d) => matches(d, filter)).length; }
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
  async updateMany(filter, upd) {
    let n = 0;
    for (const d of this.docs.filter((x) => matches(x, filter))) { applyUpdate(d, upd); n++; }
    return { modifiedCount: n };
  }
  async findOneAndUpdate(filter, upd, opts = {}) {
    let hits = this.docs.filter((x) => matches(x, filter));
    if (opts.sort) { const [[k, dir]] = Object.entries(opts.sort); hits = hits.sort((a, b) => (a[k] - b[k]) * dir); }
    const d = hits[0];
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
  test(`${name}: broker restart enforces the session record's remaining budget`, async (t) => {
    const store = make();
    t.after(() => store.close());
    await store.init();
    await store.ensureIndexes?.();
    const { _id: sid } = await store.createSession('D1');
    const broker = () => new RenderBroker({ lanes: { bfl: {} }, store, sessionMaxUsd: 0.1 });
    const job = { lane: 'bfl', sid, estUsd: 0.06 };
    const first = broker();
    await assert.rejects(first.run({ ...job, onStart: () => false }, assert.fail), { stale: true });
    assert.equal((await store.getSession(sid)).spent_usd, 0);
    await first.run(job, async () => assert.equal((await store.getSession(sid)).spent_usd, 0.06));
    first.close();
    const next = broker();
    await assert.rejects(next.run(job, assert.fail), { code: 'session_budget' });
    assert.equal(next.spent(sid), 0.06);
    const contenders = await Promise.allSettled([1, 2].map(() => next.run({ ...job, estUsd: 0.04 }, () => true)));
    assert.equal(contenders.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal((await store.getSession(sid)).spent_usd, 0.1);
    next.close();
  });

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
    assert.deepEqual((await s.quotesForSessions([_id])).map((q) => q._id).sort(), [q1, q2].sort());
    assert.deepEqual(await s.quotesForSessions(['0'.repeat(32)]), []);
    assert.deepEqual(await s.quotesForSessions([]), []);
  });

  test(`${name}: the generation log (admin panel): add, update, first-only delivery/view marks, filters, paging, interruption`, async () => {
    const s = make(); await s.init();
    const A = 'a'.repeat(32), B = 'b'.repeat(32);
    const base = { status: 'running', calls: [], prompt: 'a long prompt', started_date: new Date() };
    await s.addGeneration({ ...base, _id: 'g_000000000001', kind: 'reel', sid: A, started_at: 100 });
    await s.addGeneration({ ...base, _id: 'g_000000000002', kind: 'final', sid: A, started_at: 200 });
    await s.addGeneration({ ...base, _id: 'g_000000000003', kind: 'final', sid: B, started_at: 300 });
    await s.updateGeneration('g_000000000002', { status: 'ready', finished_at: 210, media_key: `s/${A}/final/modern-1.jpg` });
    assert.equal((await s.getGeneration('g_000000000002')).status, 'ready');
    assert.equal(await s.getGeneration('g_nope'), null);

    assert.deepEqual((await s.listGenerations({})).map((g) => g._id), ['g_000000000003', 'g_000000000002', 'g_000000000001'], 'newest first');
    assert.deepEqual((await s.listGenerations({ sid: A })).map((g) => g._id), ['g_000000000002', 'g_000000000001']);
    assert.deepEqual((await s.listGenerations({ sids: [A, B], kind: 'final' })).map((g) => g._id), ['g_000000000003', 'g_000000000002']);
    assert.deepEqual((await s.listGenerations({ status: ['ready', 'failed'] })).map((g) => g._id), ['g_000000000002']);
    assert.deepEqual((await s.listGenerations({ since: 150, before: 300 })).map((g) => g._id), ['g_000000000002'], 'since is inclusive, before is exclusive');
    assert.equal((await s.listGenerations({ limit: 2 })).length, 2);
    assert.equal('prompt' in (await s.listGenerations({ slim: true }))[0], false, 'slim leaves the prompt out');
    assert.equal((await s.listGenerations({}))[0].prompt, 'a long prompt');
    assert.deepEqual(Object.keys((await s.listGenerations({ fields: ['kind', 'status'] }))[0]).sort(), ['_id', 'kind', 'status'], 'fields: only what was asked for');

    // the first delivery and the first view are what count: later marks change nothing
    const key = `s/${A}/final/modern-1.jpg`;
    assert.equal(await s.markGeneration(key, 'delivered_at', 215), true);
    assert.equal(await s.markGeneration(key, 'delivered_at', 999), false);
    assert.equal(await s.markGeneration(key, 'viewed_at', 220), true);
    assert.equal(await s.markGeneration('s/unknown/final/x.jpg', 'viewed_at', 1), false);
    const g2 = await s.getGeneration('g_000000000002');
    assert.equal(g2.delivered_at, 215);
    assert.equal(g2.viewed_at, 220);
    // the same image logged again (a repeated HD click): the newest record without a mark gets it
    await s.addGeneration({ ...base, _id: 'g_000000000004', kind: 'final', sid: A, started_at: 400, status: 'ready', media_key: key });
    assert.equal(await s.markGeneration(key, 'viewed_at', 450), true);
    assert.equal((await s.getGeneration('g_000000000004')).viewed_at, 450);
    assert.equal((await s.getGeneration('g_000000000002')).viewed_at, 220);

    // records a dead process left "running"
    assert.equal(await s.interruptGenerations(250, 500), 1, 'only g_...01 started before 250 and is still running');
    assert.equal((await s.getGeneration('g_000000000001')).status, 'interrupted');
    assert.equal((await s.getGeneration('g_000000000003')).status, 'running');
  });

  test(`${name}: listSessions returns the newest first with the visitor's device; createSession keeps it`, async () => {
    const s = make(); await s.init();
    const a = await s.createSession('D1', { ua: 'UA-A', lang: 'en', device: 'abc' });
    await new Promise((r) => setTimeout(r, 5));
    const b = await s.createSession('D2');
    await s.set(b._id, { 'photo.status': 'ready', 'photo.w': 800, 'brief': { big: 'x' } });
    const rows = await s.listSessions({ limit: 10 });
    assert.deepEqual(rows.map((r) => r._id), [b._id, a._id]);
    assert.deepEqual(rows[1].client, { ua: 'UA-A', lang: 'en', device: 'abc' });
    assert.equal(rows[0].client, undefined);
    assert.equal(rows[0].brief, undefined, 'a list never carries the answers');
    assert.deepEqual((await s.listSessions({ before: rows[0].created, limit: 10 })).map((r) => r._id), [a._id], 'paging by created');
    assert.equal((await s.getSession(a._id)).client.ua, 'UA-A');
    assert.equal(rows[0].photo.w, 800);
    assert.equal(await s.countSessions(rows[1].created), 2, 'sessions started since a time');
    assert.equal(await s.countSessions(rows[0].created + 1), 0);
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
  // the generation log is new: its own collection, its own (longer) retention, indexes for the panel's queries
  assert.deepEqual(idx('generations'), [
    JSON.stringify([{ sid: 1, started_at: -1 }, {}]), JSON.stringify([{ started_at: -1 }, {}]), JSON.stringify([{ media_key: 1 }, {}]),
    JSON.stringify([{ started_date: 1 }, { expireAfterSeconds: 180 * 86400 }]),
  ]);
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
