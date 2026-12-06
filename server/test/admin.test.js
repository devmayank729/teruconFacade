// The admin panel: the generation log (which generation, for whom, how long, did the visitor see it) and its page.
// No image-model keys are set, so every render is the labelled layout draft: the whole path (jobs, log, events, media) still runs.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIVE_WINDOW_S, queryGenerations, summarize, viewState } from '../src/genlog.js';
import { MemoryStore } from '../src/store/memory.js';
import sharp from 'sharp';
import { validateCatalogue } from '../src/app.js';
import { defaultCatalogue } from '../src/catalogue.js';

const fx = (n) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n));
const TOKEN = 'admin-test-token-0123456789abcdef';
const J = { 'content-type': 'application/json' };
const A = { authorization: `Bearer ${TOKEN}` };
let app, base, rt;
const keep = { ...process.env };

before(async () => {
  Object.assign(process.env, {
    SIGNING_KEY: 'admin-signing-key-0123456789abcdef', ADMIN_TOKEN: TOKEN, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-admin-')),
    TERUCON_VISION_THREADS: '1', RATE_LIMIT: '0', TRUST_PROXY: '1',
  });
  for (const k of ['BFL_API_KEY', 'GEMINI_API_KEY', 'MONGO_URI', 'PERCEPTION_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE']) delete process.env[k];
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  rt = app.rt;
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app.close(); for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); });

const waitUntil = async (fn, ms = 90000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error('timed out'); };
const photoForm = () => { const f = new FormData(); f.append('file', new Blob([fx('facade4_14m.jpg')], { type: 'image/jpeg' }), 'p.jpg'); return f; };
async function newSession(headers = {}) {
  const r = await (await fetch(base + '/sessions', { method: 'POST', headers: { ...J, ...headers }, body: JSON.stringify({ door: 'D2' }) })).json();
  return { sid: r.session_id, tok: r.token, H: { authorization: 'Bearer ' + r.token } };
}
const adminGet = async (p) => { const r = await fetch(base + p, { headers: A }); return { status: r.status, body: r.headers.get('content-type')?.includes('json') ? await r.json() : null, res: r }; };
const gens = async (sid) => (await adminGet(`/admin/api/generations?sid=${sid}&limit=200`)).body.items;

test('HTTP swatch upload stores a normalized JPEG and catalogue dimensions', async () => {
  const image = await sharp({ create: { width: 1600, height: 800, channels: 3, background: '#abcdef' } }).png().toBuffer();
  const form = new FormData();
  form.append('file', new Blob([image], { type: 'image/png' }), 'sample.png');
  const res = await fetch(`${base}/admin/swatch/TIPL-SB826`, { method: 'POST', headers: A, body: form });
  assert.equal(res.status, 200, await res.clone().text());
  const { img_key } = await res.json();
  const cat = (await adminGet('/admin/catalogue')).body;
  const product = cat.systems.flatMap((s) => s.products).find((p) => p.id === 'TIPL-SB826');
  assert.equal(product.img_key, img_key);
  assert.deepEqual([product.img_w, product.img_h], [1024, 512]);
  const meta = await sharp(await rt.media.get(img_key)).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', 1024, 512]);
  const cached = await sharp(await rt.swatch(product.id)).metadata();
  assert.deepEqual([cached.format, cached.width, cached.height], ['jpeg', 1024, 512]);
  const form2 = new FormData();
  form2.append('file', new Blob([image], { type: 'image/png' }), 'sample.png');
  const second = await fetch(`${base}/admin/swatch/TIPL-SB826`, { method: 'POST', headers: A, body: form2 });
  assert.equal(second.status, 200);
  assert.notEqual((await second.json()).img_key, img_key);
});

test('catalogue validation rejects empty names and names containing any product id', async () => {
  for (const kind of ['empty', 'own', 'other']) {
    const cat = defaultCatalogue();
    const [a, b] = cat.systems[0].products;
    a.name = kind === 'empty' ? '  ' : kind === 'own' ? `finish ${a.id.toLowerCase()}` : `finish ${b.id}`;
    assert.throws(() => validateCatalogue(structuredClone(cat)), (e) => e.status === 400 && /name/i.test(e.text));
    const res = await fetch(`${base}/admin/catalogue`, { method: 'PUT', headers: { ...A, ...J }, body: JSON.stringify(cat) });
    assert.equal(res.status, 400);
    assert.match((await res.json()).text, /name/i);
  }
});

test('admin writes return errors and invalidate swatches when the subsequent refresh fails', async () => {
  const productId = 'TIPL-SB826';
  const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: '#abc' } }).png().toBuffer();
  const originalPut = rt.store.putCatalogue;
  const originalGet = rt.store.getCatalogue;
  let failNext = false;
  rt.store.putCatalogue = async function (...args) { await originalPut.apply(this, args); failNext = true; };
  rt.store.getCatalogue = async function (...args) {
    if (failNext) { failNext = false; throw new Error('simulated refresh failure'); }
    return originalGet.apply(this, args);
  };
  try {
    assert.ok(await rt.swatch(productId));
    const cat = await rt.catalogue();
    let res = await fetch(`${base}/admin/catalogue`, { method: 'PUT', headers: { ...A, ...J }, body: JSON.stringify(cat) });
    assert.equal(res.status, 503);
    assert.match((await res.json()).text, /write was saved.*could not be refreshed/i);
    assert.equal(await rt.swatch(productId), null);
    await rt.catalogue(true, { strict: true });
    assert.ok(await rt.swatch(productId));
    const form = new FormData(); form.append('file', new Blob([image], { type: 'image/png' }), 'sample.png');
    res = await fetch(`${base}/admin/swatch/${productId}`, { method: 'POST', headers: A, body: form });
    assert.equal(res.status, 503);
    assert.match((await res.json()).text, /write was saved.*could not be refreshed/i);
    assert.equal(await rt.swatch(productId), null);
    await rt.catalogue(true, { strict: true });
    assert.ok(await rt.swatch(productId));
  } finally { rt.store.putCatalogue = originalPut; rt.store.getCatalogue = originalGet; }
});

/** Open the visitor's event stream; resolves handles to read events and to hang up. */
async function listen(sid, tok) {
  const ac = new AbortController();
  const res = await fetch(`${base}/sessions/${sid}/events?token=${encodeURIComponent(tok)}`, { signal: ac.signal });
  const events = [];
  (async () => {
    const dec = new TextDecoder(); let buf = '';
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const name = /^event: (.+)$/m.exec(block)?.[1], data = /^data: (.+)$/m.exec(block)?.[1];
          if (name && data) events.push({ name, data: JSON.parse(data) });
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, close: () => ac.abort() };
}

test('the panel page and its script are served with their own CSP; the API refuses a missing or wrong token', async () => {
  const page = await fetch(base + '/admin');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const csp = page.headers.get('content-security-policy');
  const html = await page.text();
  const nonce = /nonce-([A-Za-z0-9+/=]+)/.exec(csp)?.[1];
  assert.ok(nonce, 'the CSP allows this page\'s own script and style by nonce');
  assert.match(csp, /img-src [^;]*blob:/, 'photos are shown from blob: URLs');
  assert.ok(html.includes(`<script type="module" nonce="${nonce}">`) && html.includes(`<style nonce="${nonce}">`), 'one self-contained page: script and style inlined with the nonce');
  assert.ok(!html.includes('<!--STYLE-->') && !html.includes('<!--SCRIPT-->'), 'both placeholders replaced');
  assert.ok(html.includes('How to read this page') && html.includes('const KIND ='), 'the guide text and the script are both in the page');
  const second = await fetch(base + '/admin');
  assert.notEqual(/nonce-([A-Za-z0-9+/=]+)/.exec(second.headers.get('content-security-policy'))?.[1], nonce, 'a fresh nonce for every request');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  for (const p of ['/admin/api/overview', '/admin/api/generations', '/admin/api/users', `/admin/media/s/${'a'.repeat(32)}/final/x.jpg`]) {
    assert.equal((await fetch(base + p)).status, 401, p);
    assert.equal((await fetch(base + p, { headers: { authorization: 'Bearer wrong-token' } })).status, 401, p);
  }
});

test('with no ADMIN_TOKEN on the server the panel says so (503) instead of pretending the token is wrong', async () => {
  const t = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = '';
  try {
    const r = await fetch(base + '/admin/api/overview', { headers: A });
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'admin_disabled');
  } finally { process.env.ADMIN_TOKEN = t; }
});

test('a render is logged with who, what, how long, and the visitor-seen signals follow the visitor', async () => {
  const { sid, tok, H } = await newSession({ 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1', 'accept-language': 'en-IN,en;q=0.8', 'x-forwarded-for': '203.0.113.9' });
  const stream = await listen(sid, tok); // the visitor's page is open from the start
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() })).status, 202);
  const reelReady = await waitUntil(() => stream.events.filter((e) => e.name === 'reel_ready').length >= 4 && stream.events.filter((e) => e.name === 'reel_ready'));
  const rows = await waitUntil(async () => { const g = await gens(sid); return g.length === 4 && g.every((x) => x.status !== 'running') && g; });

  for (const g of rows) {
    assert.equal(g.kind, 'reel');
    assert.equal(g.sid, sid);
    assert.equal(g.user.door, 'D2');
    assert.ok(g.label && g.style && g.design.products.length, 'which exact design: label, style and materials');
    assert.ok(g.run_s > 0 && g.finished_at > g.started_at, 'time taken');
    assert.ok(g.media_key.startsWith(`s/${sid}/reel/`));
    assert.equal(g.provider, 'layout draft', 'no image model here: the log says it was the draft');
    assert.ok(g.delivered_at, 'the open event stream received it');
    assert.ok(g.delivered_at - g.finished_at < LIVE_WINDOW_S);
    assert.equal(g.viewed_at, undefined, 'nobody has downloaded the image yet');
    assert.equal(g.view.code, 'delivered');
    assert.equal(g.view.present, true);
  }

  // the visitor's browser loads one image (the signed link it was sent)
  const ev = reelReady.find((e) => e.data.reel_id);
  const img = await fetch(ev.data.url);
  assert.equal(img.status, 200);
  await img.arrayBuffer();
  const seen = await waitUntil(async () => (await gens(sid)).find((x) => x.viewed_at));
  assert.equal(seen.view.code, 'seen_live');
  assert.equal((await gens(sid)).filter((x) => x.viewed_at).length, 1, 'only the image that was opened');

  // the admin looking at that same image must not count as the visitor seeing it
  const other = (await gens(sid)).find((x) => !x.viewed_at);
  const adminImg = await fetch(`${base}/admin/media/${other.media_key}`, { headers: A });
  assert.equal(adminImg.status, 200);
  assert.match(adminImg.headers.get('content-type'), /image\/jpeg/);
  await adminImg.arrayBuffer();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await adminGet(`/admin/api/generations/${other._id}`)).body.generation.viewed_at, undefined, 'the admin panel is not a visitor');
  stream.close();

  // the visitor shows up with their device, and the detail view joins everything
  const detail = (await adminGet(`/admin/api/generations/${other._id}`)).body;
  assert.equal(detail.visitor.sid, sid);
  assert.match(detail.visitor.client.ua, /iPhone/);
  assert.equal(detail.visitor.client.lang, 'en-IN');
  assert.match(detail.visitor.client.device, /^[0-9a-f]{12}$/, 'a keyed hash of address + browser');
  assert.equal(detail.visitor.client.ip, '203.0.113.9', 'the visitor\'s address (TRUST_PROXY=1: from X-Forwarded-For)');
  assert.equal(detail.generation.ip, '203.0.113.9', 'copied onto each record, so the log shows it without a join');
  assert.equal(rows[0].ip, '203.0.113.9');
  assert.equal(detail.image.key, other.media_key);
  assert.ok(detail.photo.key.endsWith('/orig.jpg'), "the visitor's original photo");
  assert.ok(detail.generation.prompt === null || typeof detail.generation.prompt === 'string');

  const user = (await adminGet(`/admin/api/users/${sid}`)).body;
  assert.equal(user.generations.length, 4);
  assert.ok(user.timeline.some((e) => e.name === 'reel_ready'));
  assert.equal(user.totals.generations, 4);
});

test('a visitor who is gone when the render finishes is logged as having left; coming back later is told apart', async () => {
  const { sid, H } = await newSession();
  // no event stream at all: the page is closed
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() })).status, 202);
  const rows = await waitUntil(async () => { const g = await gens(sid); return g.length === 4 && g.every((x) => x.status !== 'running') && g; });
  for (const g of rows) { assert.equal(g.delivered_at, undefined); assert.equal(g.view.code, 'pending', 'too soon to call it'); }
  // time passes: nothing reached a page, so the visitor was not there
  for (const g of rows) await rt.store.updateGeneration(g._id, { finished_at: g.finished_at - 120 });
  const later = await gens(sid);
  assert.ok(later.every((x) => x.view.code === 'left' && x.view.present === false));
  assert.equal((await adminGet(`/admin/api/generations?sid=${sid}&view=left`)).body.items.length, 4);
  assert.equal((await adminGet(`/admin/api/generations?sid=${sid}&view=seen`)).body.items.length, 0);

  // they return later: the page resumes and the stream replays the events, then loads the first image
  const sess = await (await fetch(`${base}/sessions/${sid}`, { headers: H })).json();
  const item = sess.reel.items.find((i) => i.url);
  assert.equal((await fetch(item.url)).status, 200);
  const back = await waitUntil(async () => (await gens(sid)).find((x) => x.viewed_at));
  assert.equal(back.view.code, 'seen_later');
  assert.ok(back.view.seen_after_s >= 100, 'it was opened long after it finished');
  const sum = summarize(await gens(sid));
  assert.equal(sum.seen_later, 1);
  assert.equal(sum.left, 3);
  assert.equal(sum.seen_rate, 0.25);
});

test('final designs and HD downloads are logged too, with the exact materials, provider attempts and the prompt', async () => {
  const { sid, tok, H } = await newSession();
  const stream = await listen(sid, tok);
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() })).status, 202);
  await waitUntil(async () => ((await rt.store.getSession(sid)).photo || {}).status === 'ready');
  const brief = { purpose: { type: 'commercial' }, scope: { mode: 'all' }, start_finals: true };
  assert.equal((await fetch(`${base}/sessions/${sid}/brief`, { method: 'PATCH', headers: { ...J, ...H }, body: JSON.stringify(brief) })).status, 200);
  await waitUntil(() => stream.events.filter((e) => e.name === 'final_ready').length >= 4);
  const finals = await waitUntil(async () => { const g = (await gens(sid)).filter((x) => x.kind === 'final'); return g.length === 4 && g.every((x) => x.status !== 'running') && g; });
  assert.deepEqual(finals.map((g) => g.style).sort(), ['contemporary', 'minimalist', 'modern', 'premium']);
  for (const g of finals) {
    assert.ok(g.design.products.length && g.plan_hash && g.media_key.includes('/final/'));
    assert.ok(g.run_s > 0 && g.wait_s >= 0 && g.total_s >= g.run_s, 'run time, queue wait and total');
    assert.ok(g.delivered_at && g.view.code === 'delivered');
  }
  // HD
  assert.equal((await fetch(`${base}/sessions/${sid}/hd`, { method: 'POST', headers: { ...J, ...H }, body: JSON.stringify({ variant: 'modern' }) })).status, 202);
  await waitUntil(() => stream.events.some((e) => e.name === 'hd_ready'));
  const hd = (await waitUntil(async () => (await gens(sid)).find((g) => g.kind === 'hd' && g.status !== 'running')));
  assert.equal(hd.style, 'modern');
  assert.ok(hd.media_key.includes('/hd/'));
  stream.close();
  const one = (await adminGet(`/admin/api/generations?sid=${sid}&kind=hd`)).body;
  assert.equal(one.items.length, 1);
  assert.equal((await adminGet('/admin/api/generations?kind=bogus')).status, 200, 'an unknown filter value is ignored, not an error');
  const ov = (await adminGet('/admin/api/overview?hours=24')).body;
  assert.ok(ov.totals.generations >= 9 && ov.sessions_started >= 3);
  assert.equal(ov.server.store, 'memory');
  const users = (await adminGet('/admin/api/users?limit=10')).body;
  assert.ok(users.items.length >= 3 && users.items.every((u) => /^[0-9a-f]{32}$/.test(u.sid)));
  const mine = users.items.find((u) => u.sid === sid);
  assert.equal(mine.generations, 9, '4 ideas + 4 designs + 1 HD');
  assert.equal(mine.recent.length, 8, 'the visitor box lists their eight newest pictures');
  assert.equal(mine.more, 1, 'and says how many more there are');
  assert.equal(mine.recent[0].kind, 'hd', 'newest first');
});

test('a quotation request puts a name and phone on the visitor', async () => {
  const { sid, tok, H } = await newSession();
  const stream = await listen(sid, tok);
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() })).status, 202);
  await waitUntil(() => stream.events.filter((e) => e.name === 'reel_ready').length >= 4);
  await rt.store.set(sid, { 'finals.modern': { status: 'ready', spec: { products: [] } } });
  const q = await fetch(`${base}/sessions/${sid}/quote`, { method: 'POST', headers: { ...J, ...H }, body: JSON.stringify({ variant: 'modern', contact: { name: 'Asha Rao', phone: '+91 98200 00000' } }) });
  assert.equal(q.status, 200);
  stream.close();
  const row = (await gens(sid))[0];
  assert.equal(row.user.contact.name, 'Asha Rao');
  assert.equal(row.user.contact.phone, '+91 98200 00000');
  const u = (await adminGet('/admin/api/users?limit=50')).body.items.find((x) => x.sid === sid);
  assert.equal(u.contact.name, 'Asha Rao');
});

test('a session from before the log existed is shown as "made before logging began", not as empty', async () => {
  const { sid, tok, H } = await newSession();
  const stream = await listen(sid, tok);
  assert.equal((await fetch(`${base}/sessions/${sid}/photo`, { method: 'POST', headers: H, body: photoForm() })).status, 202);
  await waitUntil(() => stream.events.filter((e) => e.name === 'reel_ready').length >= 4);
  await waitUntil(async () => (await gens(sid)).length === 4);
  stream.close();
  rt.store.generations = rt.store.generations.filter((g) => g.sid !== sid); // as if these renders predate the log
  const u = (await adminGet('/admin/api/users?limit=100')).body.items.find((x) => x.sid === sid);
  assert.equal(u.generations, 0);
  assert.equal(u.images_made, 4, 'the session itself still holds its four ideas');
  const d = (await adminGet(`/admin/api/users/${sid}`)).body;
  assert.equal(d.visitor.images_made, 4);
  assert.equal(d.generations.length, 0);
});

test('the admin image route only serves a session\'s own images', async () => {
  for (const bad of ['../../etc/passwd', `s/${'a'.repeat(32)}/../../x`, `s/${'a'.repeat(32)}/mask/x.png`, 'catalogue/swatch/x.jpg', `s/${'a'.repeat(32)}/final/%2e%2e/x.jpg`]) {
    const r = await fetch(`${base}/admin/media/${bad}`, { headers: A });
    assert.ok([400, 404].includes(r.status), `${bad} -> ${r.status}`);
  }
  assert.equal((await fetch(`${base}/admin/media/s/${'a'.repeat(32)}/final/none.jpg`, { headers: A })).status, 404);
});

test('the IP address is recorded behind Google Cloud too: without TRUST_PROXY the last X-Forwarded-For entry (the proxy\'s own) is used', async () => {
  const keepTp = process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY;
  const { start } = await import('../src/server.js');
  const second = await start({ port: 0, settings: false, background: false });
  try {
    const b = `http://127.0.0.1:${second.port}`;
    const mk = async (headers) => { const r = await (await fetch(b + '/sessions', { method: 'POST', headers: { ...J, ...headers }, body: '{"door":"D3"}' })).json(); return (await second.rt.store.getSession(r.session_id)).client; };
    assert.equal((await mk({ 'x-forwarded-for': '6.6.6.6, 198.51.100.7' })).ip, '198.51.100.7', 'a visitor cannot choose the address by sending their own header');
    assert.equal((await mk({ 'x-forwarded-for': '2001:db8::1' })).ip, '2001:db8::1');
    assert.equal((await mk({})).ip, '127.0.0.1', 'no proxy: the connection\'s own address');
    assert.equal((await mk({ 'x-forwarded-for': '<script>alert(1)</script>' })).ip, null, 'junk is never stored as an address');
  } finally { await second.close(); if (keepTp !== undefined) process.env.TRUST_PROXY = keepTp; }
});

// ---------------------------------------------------------------- pure pieces
test('viewState: every case, from the timestamps alone', () => {
  const g = (o) => ({ status: 'ready', finished_at: 1000, ...o });
  assert.equal(viewState(g({ delivered_at: 1001, viewed_at: 1002 }), 1100).code, 'seen_live');
  assert.equal(viewState(g({ delivered_at: 1001 }), 1100).code, 'delivered');
  assert.equal(viewState(g({ delivered_at: 1500 }), 1600).code, 'returned');
  assert.equal(viewState(g({ delivered_at: 1500, viewed_at: 1501 }), 1600).code, 'seen_later');
  assert.equal(viewState(g({ viewed_at: 1003 }), 1100).code, 'seen_live', 'loaded through a resumed snapshot right away still counts as present');
  assert.equal(viewState(g({}), 1100).code, 'left');
  assert.equal(viewState(g({}), 1005).code, 'pending');
  assert.equal(viewState(g({ status: 'failed' }), 1100).code, 'none');
  assert.equal(viewState({ status: 'running' }, 1100).code, 'none');
});

test('queryGenerations: derived filters still fill a page, and the cursor walks the whole log without repeats', async () => {
  const s = new MemoryStore();
  for (let i = 0; i < 30; i++) {
    await s.addGeneration({ _id: `g_${String(i).padStart(12, '0')}`, kind: 'final', sid: i % 2 ? 'a'.repeat(32) : 'b'.repeat(32), status: 'ready', started_at: 1000 + i, finished_at: 1000 + i + 5,
      ...(i % 3 === 0 ? { viewed_at: 1000 + i + 6 } : {}) });
  }
  const at = 5000;
  const seen = await queryGenerations(s, { view: 'seen', limit: 4 }, at);
  assert.equal(seen.items.length, 4);
  assert.ok(seen.items.every((g) => g.viewed_at));
  const ids = [];
  let next = null;
  do { const p = await queryGenerations(s, { view: 'unseen', limit: 7, before: next ?? undefined }, at); ids.push(...p.items.map((g) => g._id)); next = p.next; } while (next);
  assert.equal(ids.length, 20, 'every unseen record exactly once');
  assert.equal(new Set(ids).size, 20);
  assert.equal((await queryGenerations(s, { sid: 'a'.repeat(32), limit: 100 }, at)).items.length, 15);
});

test('the log never breaks a render: a store that throws is only logged', async () => {
  const broken = new MemoryStore();
  broken.addGeneration = async () => { throw new Error('mongo down'); };
  broken.updateGeneration = async () => { throw new Error('mongo down'); };
  const { GenLog } = await import('../src/genlog.js');
  const gl = new GenLog({ store: broken });
  const out = await gl.track({ kind: 'final', sid: 'x', item: 'modern' }, async (g) => { await g.start({ label: 'x' }); await g.finish('ready', { media_key: 's/k' }); return 'rendered'; });
  assert.equal(out, 'rendered');
  await assert.rejects(gl.track({ kind: 'final', sid: 'x', item: 'modern' }, async (g) => { await g.start({}); throw new Error('boom'); }), /boom/);
});
