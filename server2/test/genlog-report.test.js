// The generation-log report (v3 plan, Phase 0): aggregation, paging, time parsing, and "never writes to the database".
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { formatReport, openStore, parseWhen, percentile, readRows, rowsFromJson, spread, summariseGenerations } from '../scripts/genlog-report.mjs';

const row = (o) => ({ _id: 'g' + Math.random(), kind: 'reel', status: 'ready', started_at: 1000, wait_s: 1, run_s: 10, total_s: 11, attempts: 1, provider: 'bfl', model: '/v1/flux-3-image', calls: [{ provider: 'bfl', model: '/v1/flux-3-image', seconds: 10, outcome: 'ok' }], ...o });

test('percentiles use nearest rank, and empty data is reported as empty', () => {
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.5), 6);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 10);
  assert.equal(percentile([], 0.5), null);
  assert.deepEqual(spread([]), { n: 0, p50: null, p90: null, max: null, avg: null });
  assert.deepEqual(spread([2, undefined, 4, NaN]), { n: 2, p50: 4, p90: 4, max: 4, avg: 3 });
});

test('summary per kind: status mix, wait/run/total spread, provider seconds per model, failed-call outcomes', () => {
  const rows = [
    row({ wait_s: 2, run_s: 12, total_s: 14 }),
    row({ wait_s: 40, run_s: 100, total_s: 140, status: 'preview', provider: 'gemini', model: 'gemini-img', attempts: 3,
      calls: [
        { provider: 'bfl', model: '/v1/flux-3-image', seconds: 90, outcome: 'bfl_busy' },
        { provider: 'bfl', model: '/v1/flux-3-image-klein', seconds: 3, outcome: 'bfl_busy' },
        { provider: 'gemini', model: 'gemini-img', seconds: 7, outcome: 'ok' },
      ] }),
    row({ kind: 'final', status: 'ready', wait_s: 5, run_s: 60, total_s: 65, calls: [
      { provider: 'bfl', model: '/v1/flux-3-image', seconds: 30, outcome: 'geometry_drift' },
      { provider: 'bfl', model: '/v1/flux-3-image', seconds: 30, outcome: 'lettering' },
      { provider: 'bfl', model: '/v1/flux-3-image', seconds: 28, outcome: 'ok' }] }),
    row({ kind: 'final', status: 'failed', wait_s: null, run_s: null, total_s: null, calls: [{ provider: 'gemini', model: 'gemini-img', seconds: 2, outcome: 'gemini_empty' }] }),
    row({ kind: 'hd', status: 'ready' }),
  ];
  const s = summariseGenerations(rows);
  assert.equal(s.total, 5);
  const reel = s.kinds.reel;
  assert.equal(reel.count, 2);
  assert.deepEqual(reel.status, { ready: 1, preview: 1 });
  assert.equal(reel.wait_s.max, 40);
  assert.equal(reel.total_s.p50, 140);
  assert.deepEqual(reel.call_outcomes, { bfl_busy: 2 });
  assert.equal(reel.records_with_a_failed_call, 1);
  assert.equal(reel.models['bfl /v1/flux-3-image'].seconds.sum, 100);
  assert.equal(reel.models['bfl /v1/flux-3-image'].calls, 2);
  assert.deepEqual(reel.delivered_by, { 'bfl /v1/flux-3-image': 1, 'gemini gemini-img': 1 });
  const fin = s.kinds.final;
  assert.deepEqual(fin.call_outcomes, { geometry_drift: 1, lettering: 1, gemini_empty: 1 });
  assert.deepEqual(fin.status, { ready: 1, failed: 1 });
  assert.equal(fin.wait_s.n, 1, 'records without a wait are left out of the spread');
  assert.equal(s.kinds.hd.count, 1);
  const text = formatReport(s, { source: 'test' });
  assert.match(text, /== reel: 2/);
  assert.match(text, /bfl_busy 2/);
  assert.match(text, /5 record\(s\)/);
});

test('time arguments: 24h / 7d / ISO date / epoch seconds', () => {
  assert.equal(parseWhen('24h', 100000), 100000 - 86400);
  assert.equal(parseWhen('7d', 1e6), 1e6 - 7 * 86400);
  assert.equal(parseWhen('2026-12-01'), Date.parse('2026-12-01') / 1000);
  assert.equal(parseWhen('1700000000'), 1700000000);
  assert.equal(parseWhen(undefined), null);
  assert.throws(() => parseWhen('last tuesday'), /cannot read a time/);
});

test('readRows pages newest first until the range is covered', async () => {
  const all = Array.from({ length: 1234 }, (_, i) => row({ started_at: 5000 - i }));
  const calls = [];
  const store = {
    async listGenerations(f) {
      calls.push(f);
      return all.filter((g) => (f.since == null || g.started_at >= f.since) && (f.before == null || g.started_at < f.before)).slice(0, f.limit);
    },
  };
  const rows = await readRows(store, { since: 4000, pageSize: 500 });
  assert.equal(rows.length, 1001, 'started_at 5000 down to 4000');
  assert.equal(new Set(rows.map((r) => r.started_at)).size, 1001, 'no record twice');
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.slim === true && c.limit === 500));
});

test('a JSON export (array or JSON lines) is filtered by time', () => {
  const a = [row({ started_at: 10 }), row({ started_at: 20 }), row({ started_at: 30 })];
  assert.equal(rowsFromJson(JSON.stringify(a), { since: 15 }).length, 2);
  assert.equal(rowsFromJson(a.map((x) => JSON.stringify(x)).join('\n'), { since: 15, until: 30 }).length, 1);
  assert.equal(rowsFromJson(JSON.stringify(a))[0].started_at, 30, 'newest first');
});

/** A MongoClient stand-in that records every call made on the client, the db, each collection and each cursor. */
function recordingClient(rows) {
  const calls = [];
  const cursor = (coll) => new Proxy({}, {
    get: (_, m) => (m === 'then' ? undefined : (...a) => { calls.push(`${coll}.cursor.${String(m)}`); return m === 'toArray' ? Promise.resolve(rows) : cursor(coll); }),
  });
  const collection = (name) => new Proxy({}, {
    get: (_, m) => (m === 'then' ? undefined : (...a) => { calls.push(`${name}.${String(m)}`); return m === 'find' ? cursor(name) : Promise.resolve(null); }),
  });
  const db = new Proxy({}, { get: (_, m) => (m === 'collection' ? (n) => { calls.push(`db.collection(${n})`); return collection(n); } : (...a) => { calls.push(`db.${String(m)}`); return Promise.resolve(null); }) });
  const client = new Proxy({}, { get: (_, m) => (m === 'db' ? () => db : (...a) => { calls.push(`client.${String(m)}`); return Promise.resolve(null); }) });
  return { client, calls };
}

test('read-only by construction: the real MongoStore, read through the script, only runs find / sort / limit / toArray and close', async () => {
  const stored = [row({ started_at: 30 }), row({ started_at: 20 })];
  const { client, calls } = recordingClient(stored);
  const store = openStore({ uri: 'mongodb://example.invalid', db: 'd', client });
  assert.equal(store.constructor.name, 'MongoStore');
  assert.equal(store.indexed, null, 'no index work was started');
  const rows = await readRows(store, { since: 10 });
  await store.close();
  assert.equal(rows.length, 2);
  const allowed = new Set(['db.collection(sessions)', 'db.collection(events)', 'db.collection(briefs)', 'db.collection(quotes)', 'db.collection(meta)', 'db.collection(generations)',
    'generations.find', 'generations.cursor.sort', 'generations.cursor.limit', 'generations.cursor.toArray', 'client.close']);
  const outside = calls.filter((c) => !allowed.has(c));
  assert.deepEqual(outside, [], `calls outside the read-only set: ${outside.join(', ')}`);
  assert.ok(calls.includes('generations.find') && calls.includes('generations.cursor.toArray'));
  assert.equal(store.indexed, null);
  // And the report script itself has no path that calls init() / ensureIndexes() (the store is only ever opened with openStore).
  const src = fs.readFileSync(fileURLToPath(new URL('../scripts/genlog-report.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(src.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('/**') && !l.trim().startsWith('*')).join('\n'), /\.init\(|ensureIndexes/);
});
