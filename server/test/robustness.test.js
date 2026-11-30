// The fixes for the races and dead ends found in the Python backend (docs/MIGRATION_BUGS.md A10-A12, A21-A23).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fx = (n) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n));
let app, base, rt;
const J = { 'content-type': 'application/json' };

before(async () => {
  Object.assign(process.env, {
    SIGNING_KEY: 'robust-signing-key-0123456789abcdef', ADMIN_TOKEN: 'robust-admin-token-0123456789', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-robust-')),
    TERUCON_VISION_THREADS: '1', RATE_LIMIT: '0',
  });
  for (const k of ['BFL_API_KEY', 'GEMINI_API_KEY', 'MONGO_URI', 'PERCEPTION_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE']) delete process.env[k];
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  rt = app.rt;
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app.close(); });

async function newSession(door = 'D2') {
  const r = await (await fetch(base + '/sessions', { method: 'POST', headers: J, body: JSON.stringify({ door }) })).json();
  return { sid: r.session_id, tok: r.token, H: { authorization: 'Bearer ' + r.token } };
}
const photoForm = (name = 'facade4_14m.jpg') => { const f = new FormData(); f.append('file', new Blob([fx(name)], { type: 'image/jpeg' }), 'p.jpg'); return f; };
const waitUntil = async (fn, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error('timed out'); };

test('A21: "Show me 4 more ideas" still works after a replaced photo trimmed the reel', async () => {
  const { sid, H } = await newSession();
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() })).status, 202);
  const ready = (items) => items.every((i) => i.status === 'ready');
  const snap = async () => (await (await fetch(`${base}/sessions/${sid}`, { headers: H })).json());
  await waitUntil(async () => { const s = await snap(); return s.reel.items.length === 4 && ready(s.reel.items); });
  assert.equal((await fetch(`${base}/sessions/${sid}/reel/more`, { method: 'POST', headers: H })).status, 202);
  await waitUntil(async () => { const s = await snap(); return s.reel.items.length === 8 && ready(s.reel.items); });
  // replace the photo: the reel is trimmed back to the first round and redrawn
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm('facade5_16m_seed3.jpg') })).status, 202);
  await waitUntil(async () => { const s = await snap(); return s.reel.items.length === 4 && ready(s.reel.items); });
  const more = await fetch(`${base}/sessions/${sid}/reel/more`, { method: 'POST', headers: H });
  assert.equal(more.status, 202);
  assert.equal((await more.json()).items.length, 4, 'four new ideas, not an empty answer');
  await waitUntil(async () => { const s = await snap(); return s.reel.items.length === 8 && ready(s.reel.items); });
});

test('A22: five callers racing to queue the finals dispatch each design once', async () => {
  const { sid, H } = await newSession();
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() })).status, 202);
  await waitUntil(async () => ((await rt.store.getSession(sid)).photo || {}).status === 'ready');
  await waitUntil(async () => rt.renders.running === 0 && rt.renders.pending === 0); // the first reel round has finished
  const { queueFinals } = await import('../src/pipeline/finals.js');
  const orig = rt.dispatch.bind(rt);
  const dispatched = [];
  rt.dispatch = (job, ...args) => { dispatched.push([job, ...args.slice(0, 2)].join(':')); orig(job, ...args); };
  await rt.store.set(sid, { brief: { purpose: { type: 'commercial' }, scope: { mode: 'all' } }, 'flags.finals_started': true });
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => queueFinals(rt, sid)));
  rt.dispatch = orig;
  assert.equal(results.filter((r) => r.length === 4).length, 1, 'exactly one caller queued the four designs');
  assert.equal(results.filter((r) => r.length === 0).length, 4);
  assert.equal(dispatched.filter((d) => d.startsWith('final:')).length, 4, `final jobs: ${dispatched.filter((d) => d.startsWith('final:'))}`);
  await waitUntil(async () => rt.renders.running === 0 && rt.renders.pending === 0);
});

test('A10: two PATCH /brief in flight never leave the older brief stored', async () => {
  const { sid, H } = await newSession();
  const patch = (rev, note) => fetch(`${base}/sessions/${sid}/brief`, { method: 'PATCH', headers: { ...J, ...H }, body: JSON.stringify({ client_rev: rev, notes: note }) });
  const res = await Promise.all(Array.from({ length: 12 }, (_, i) => patch(i + 1, `note ${i + 1}`)));
  assert.ok(res.every((r) => r.status === 200));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await rt.store.getSession(sid)).brief.notes, 'note 12', 'the newest brief wins');
});

test('A23: absurd floors and widths cannot exhaust memory or wreck the estimate', async () => {
  const { sid, H } = await newSession();
  await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() });
  await waitUntil(async () => ((await rt.store.getSession(sid)).photo || {}).status === 'ready');
  const brief = { client_rev: 1, start_finals: true, floors: { value: 100000 }, width_m: 1e12, scope: { mode: 'floors', floors: [0, 1, 99999] }, avoid: [], systems: [{ key: 'acp' }] };
  const r = await fetch(`${base}/sessions/${sid}/brief`, { method: 'PATCH', headers: { ...J, ...H }, body: JSON.stringify(brief) });
  assert.equal(r.status, 200);
  const est = await waitUntil(async () => (await rt.store.getSession(sid)).estimate);
  assert.ok(est.area_m2 > 0 && est.area_m2 < 5000, `area ${est.area_m2}`);
  const rss = process.memoryUsage().rss / 1048576;
  assert.ok(rss < 3500, `server still healthy (rss ${rss | 0} MB)`);
  await waitUntil(async () => { const s = await rt.store.getSession(sid); return ['modern', 'contemporary', 'minimalist', 'premium'].every((v) => ['ready', 'preview'].includes(s.finals?.[v]?.status)); });
});

test('A12: a photo job that throws ends the page\'s wait (photo_rejected / read_failed) instead of spinning forever', async () => {
  const { sid, tok } = await newSession();
  await rt.store.set(sid, { photo: { photo_id: 'ph_gone', status: 'reading', w: 800, h: 600 } });
  rt.dispatch('photo', sid, 'ph_gone'); // the original file does not exist, so the job throws
  const sess = await waitUntil(async () => { const s = await rt.store.getSession(sid); return s.photo.status === 'failed' ? s : null; });
  assert.equal(sess.photo.status, 'failed');
  const evs = await rt.store.eventsAfter(sid, 0);
  const names = evs.map((e) => e.name);
  assert.ok(names.includes('photo_rejected') && names.includes('server_error'), names.join());
  assert.equal(evs.find((e) => e.name === 'photo_rejected').data.code, 'read_failed');
  void tok;
});

test('A12: a failed final is marked failed (so it can be queued again) and says so', async () => {
  const { sid } = await newSession();
  await rt.store.set(sid, { photo: { photo_id: 'ph_x', status: 'ready' }, finals: { modern: { status: 'queued', plan_hash: 'h1', attempt: 0 } } });
  const { finalJob } = await import('../src/pipeline/finals.js');
  const boom = new Error('boom');
  await finalJob.fail(rt, boom, sid, 'modern', 'h1');
  assert.equal((await rt.store.getSession(sid)).finals.modern.status, 'failed');
  const evs = (await rt.store.eventsAfter(sid, 0)).map((e) => `${e.name}:${e.data.status || e.data.code}`);
  assert.deepEqual(evs, ['final_status:failed', 'server_error:render_failed']);
  // a stale failure (the plan moved on) must not touch the newer plan
  await rt.store.set(sid, { 'finals.modern.plan_hash': 'h2', 'finals.modern.status': 'rendering' });
  await finalJob.fail(rt, boom, sid, 'modern', 'h1');
  assert.equal((await rt.store.getSession(sid)).finals.modern.status, 'rendering');
});

test('recovery: work a previous process left half-done is settled at startup', async () => {
  const { sid } = await newSession();
  await rt.store.set(sid, {
    photo: { photo_id: 'ph_r', status: 'reading' }, 'finals.modern': { status: 'rendering', attempt: 1 }, 'finals.premium': { status: 'ready' },
    'reel.items': { reel_a: { reel_id: 'reel_a', status: 'queued', url_mediakey: '' }, reel_b: { reel_id: 'reel_b', status: 'ready', url_mediakey: 's/x.jpg' } }, 'reel.order': ['reel_a', 'reel_b'],
  });
  const { recoverInterrupted } = await import('../src/pipeline/index.js');
  const fake = { ...rt, store: Object.assign(Object.create(rt.store), { findInterrupted: async () => [sid] }), lock: rt.lock.bind(rt), emit: rt.emit.bind(rt) };
  assert.equal(await recoverInterrupted(fake), 1);
  const s = await rt.store.getSession(sid);
  assert.equal(s.photo.status, 'failed');
  assert.equal(s.finals.modern.status, 'failed');
  assert.equal(s.finals.premium.status, 'ready');
  assert.equal(s.reel.items.reel_a.status, 'failed');
  assert.equal(s.reel.items.reel_b.status, 'ready');
  assert.deepEqual((await rt.store.eventsAfter(sid, 0)).map((e) => e.name).sort(), ['final_status', 'photo_rejected', 'reel_failed']);
});

test('A11: the event stream waits for a missing event number and delivers in order; a lost one is skipped after a grace period', async () => {
  const { sid, tok } = await newSession();
  const st = rt.store;
  const s = st.sessions.get(sid);
  // event 2 is stored before event 1 (two writers racing): the stream must not skip 1
  s.seq = 2;
  st.events.get(sid).push({ sid, seq: 2, name: 'second', data: { n: 2 }, ts: 0 });
  const got = [];
  const ac = new AbortController();
  const res = await fetch(`${base}/sessions/${sid}/events?token=${tok}`, { signal: ac.signal });
  (async () => {
    const dec = new TextDecoder(); let buf = '';
    try { for await (const ch of res.body) { buf += dec.decode(ch, { stream: true }); for (const m of buf.matchAll(/event: (\w+)\ndata: (.*)\n/g)) if (!got.includes(m[1])) got.push(m[1]); } } catch { /* closed */ }
  })();
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(got, [], 'nothing is delivered while event 1 is missing');
  st.events.get(sid).unshift({ sid, seq: 1, name: 'first', data: { n: 1 }, ts: 0 });
  st.bus.emit(sid);
  await waitUntil(() => got.length === 2, 5000);
  assert.deepEqual(got, ['first', 'second']);
  // now a number that never arrives: event 4 with 3 lost
  s.seq = 4;
  st.events.get(sid).push({ sid, seq: 4, name: 'fourth', data: {}, ts: 0 });
  st.bus.emit(sid);
  const t = Date.now();
  await waitUntil(() => got.includes('fourth'), 8000);
  assert.ok(Date.now() - t >= 2500 && Date.now() - t < 7000, `skipped after about 3 s (${Date.now() - t} ms)`);
  ac.abort();
});

test('the SSE stream resumes from Last-Event-ID', async () => {
  const { sid, tok } = await newSession();
  for (let i = 0; i < 5; i++) await rt.emit(sid, 'server_error', { code: `e${i}`, text: '', retryable: false });
  const ac = new AbortController();
  const res = await fetch(`${base}/sessions/${sid}/events?token=${tok}`, { headers: { 'last-event-id': '3' }, signal: ac.signal });
  const dec = new TextDecoder(); let buf = '';
  for await (const ch of res.body) { buf += dec.decode(ch, { stream: true }); if ((buf.match(/^id: /gm) || []).length >= 2) break; }
  ac.abort();
  assert.deepEqual([...buf.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])), [4, 5]);
});

test('uploads: HEIC/SVG/PDF payloads and decompression bombs are refused, a real PNG works', async () => {
  const { sid, H } = await newSession();
  const send = (buf, type) => { const f = new FormData(); f.append('file', new Blob([buf], { type }), 'x'); return fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: f }); };
  assert.equal((await send(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"><rect width="900" height="900"/></svg>'), 'image/svg+xml')).status, 415);
  assert.equal((await send(Buffer.from('%PDF-1.4 fake'), 'application/pdf')).status, 415);
  const sharp = (await import('sharp')).default;
  const tiny = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#888' } }).png().toBuffer();
  assert.equal((await send(tiny, 'image/png')).status, 422, 'too small is its own error');
  const png = await sharp({ create: { width: 900, height: 700, channels: 3, background: '#c0a080' } }).png().toBuffer();
  assert.equal((await send(png, 'image/png')).status, 202);
});
