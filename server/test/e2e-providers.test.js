// End to end with every provider faked over HTTP: Gemini (scene facts, lettering check), the Modal GPU endpoint (with a
// 503 first, to exercise the retry), FLUX (busy answer, polling, download) and a CRM webhook. This is the path production
// takes; the keyless contract test only covers the layout-draft path.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const fx = (n) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n));
const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
const send = (res, status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };

const seen = { bfl: [], gemini: [], gpu: [], crm: [], gpuHeaders: [], bflKeys: new Set() };
let fake, fakeBase, app, base, sid, tok, H, lettering = false;
const jobs = new Map();

async function startFake() {
  fake = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readBody(req);
    // ---- FLUX
    if (req.method === 'POST' && url.pathname.startsWith('/v1/flux')) {
      const b = JSON.parse(body.toString());
      seen.bflKeys.add(req.headers['x-key']);
      seen.bfl.push({ path: url.pathname, prompt: b.prompt, nRefs: (b.images || []).length, resolution: b.resolution });
      if (seen.bfl.length === 1) return send(res, 429, { error: 'busy' }, { 'retry-after': '0' });
      const id = `job${seen.bfl.length}`;
      jobs.set(id, Buffer.from(b.images[0], 'base64'));
      return send(res, 200, { id, polling_url: `${fakeBase}/poll/${id}` });
    }
    if (url.pathname.startsWith('/poll/')) return send(res, 200, { status: 'Ready', result: { sample: `${fakeBase}/sample/${url.pathname.split('/')[2]}.jpg` } });
    if (url.pathname.startsWith('/sample/')) {
      const ref = jobs.get(url.pathname.split('/')[2].replace('.jpg', ''));
      // "render": the reference, a little darker and warmer, same size
      const out = await sharp(ref).modulate({ brightness: 0.92 }).tint({ r: 255, g: 240, b: 225 }).jpeg({ quality: 92 }).toBuffer();
      res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(out);
    }
    // ---- Gemini (API-key mode)
    if (url.pathname.includes(':generateContent')) {
      const b = JSON.parse(body.toString());
      seen.gemini.push({ key: req.headers['x-goog-api-key'], schema: Object.keys(b.generationConfig.responseSchema?.properties || {}).join(',') });
      const props = b.generationConfig.responseSchema?.properties || {};
      let out;
      // facade4_14m: four storeys, listed bottom up with their boxes on the 0-1000 grid, as the scene-facts schema asks
      if ('is_building_exterior' in props) {
        out = {
          is_building_exterior: true, floors: 4, floors_confidence: 0.9, issues: [],
          storeys: [[738, 920, 'ground'], [557, 738, 'floor'], [375, 557, 'floor'], [193, 375, 'floor']].map(([y0, y1, kind]) => ({ kind, counted: true, box_2d: [y0, 192, y1, 808] })),
        };
      }
      // the edit check (REEL_CHECK, FINAL_STRUCTURE_CHECK) needs every answer, or it counts as no answer
      else if ('added_floors_or_balconies' in props) out = { new_text: lettering, added_floors_or_balconies: false, added_or_moved_openings: false, changed_outside_area: false, looks_photographic: 4 };
      else if ('new_text' in props) out = { new_text: lettering };
      else if ('palette' in props) out = { palette: ['#b5653d', '#e3ddd1'], style: 'contemporary', systems: [{ key: 'terracotta' }, { key: 'glass', sub: 'curtain' }], finish: 'matte', pattern: 'horizontal', has_glass: true };
      return send(res, 200, { candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] });
    }
    // ---- Modal GPU endpoint
    if (url.pathname === '/gpu/analyze') {
      seen.gpuHeaders.push({ key: req.headers['modal-key'], secret: req.headers['modal-secret'] });
      const b = JSON.parse(body.toString());
      seen.gpu.push({ facts: b.facts });
      if (seen.gpu.length === 1) return send(res, 503, { error: 'scaling' });
      const { tasks } = await import('../src/vision/tasks.js');
      const { initCv } = await import('../src/vision/cv.js');
      await initCv();
      const r = await tasks.readPhoto({ workJpeg: Buffer.from(b.image, 'base64'), facts: b.facts });
      r.summary.models = { oneformer: 'ok (fake)' };
      return send(res, 200, { npz: Buffer.from(r.npz).toString('base64'), summary: r.summary, outline: Buffer.from(r.outline).toString('base64') });
    }
    if (url.pathname === '/gpu/status') return send(res, 200, { oneformer: 'ok (fake)' });
    // ---- CRM
    if (url.pathname === '/crm') { seen.crm.push(JSON.parse(body.toString())); return send(res, 200, { ok: true }); }
    send(res, 404, {});
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakeBase = `http://127.0.0.1:${fake.address().port}`;
}

async function sse(sidv, tokv) {
  const events = [];
  const ac = new AbortController();
  (async () => {
    const res = await fetch(`${base}/sessions/${sidv}/events?token=${tokv}`, { signal: ac.signal });
    let buf = '', name = null, id = null;
    const dec = new TextDecoder();
    try {
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (line.startsWith('event: ')) name = line.slice(7); else if (line.startsWith('id: ')) id = Number(line.slice(4));
          else if (line.startsWith('data: ')) events.push({ id, name, data: JSON.parse(line.slice(6)) });
        }
      }
    } catch { /* aborted */ }
  })();
  const waitFor = async (pred, ms = 60000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { const h = events.filter(pred); if (h.length) return h; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error('timed out; saw ' + events.map((e) => e.name).join(','));
  };
  return { events, waitFor, close: () => ac.abort() };
}

const api = async (method, p, { json, form, headers = {} } = {}) => {
  const init = { method, headers: { ...H, ...headers } };
  if (json !== undefined) { init.body = JSON.stringify(json); init.headers['content-type'] = 'application/json'; }
  if (form) init.body = form;
  return fetch(base + p, init);
};
const file = (buf, name = 'p.jpg', type = 'image/jpeg') => { const f = new FormData(); f.append('file', new Blob([buf], { type }), name); return f; };

before(async () => {
  await startFake();
  Object.assign(process.env, {
    SIGNING_KEY: 'e2e-signing-key-0123456789abcdef', ADMIN_TOKEN: 'e2e-admin-token-0123456789', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-e2e-')),
    BFL_API_KEY: 'bfl-e2e-key', BFL_BASE: fakeBase, GEMINI_API_KEY: 'gem-e2e-key', GEMINI_BASE: fakeBase,
    PERCEPTION_URL: `${fakeBase}/gpu`, MODAL_PROXY_TOKEN_ID: 'wk-test', MODAL_PROXY_TOKEN_SECRET: 'ws-test',
    CRM_WEBHOOK_URL: `${fakeBase}/crm`, TERUCON_VISION_THREADS: '1', RATE_LIMIT: '0', MAX_RETRIES: '2',
    // the sign test below is about the compositor (drawn in under a second, no model asked); the image model's sign
    // (SIGN_MODE=ai, the default with Gemini) is covered by sign-ai.test.js
    SIGN_MODE: 'compose',
  });
  delete process.env.MONGO_URI; delete process.env.GOOGLE_APPLICATION_CREDENTIALS; delete process.env.GOOGLE_SERVICE_ACCOUNT_FILE;
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  base = `http://127.0.0.1:${app.port}`;
  const r = await (await fetch(base + '/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"door":"D2"}' })).json();
  sid = r.session_id; tok = r.token; H = { authorization: 'Bearer ' + tok };
});
after(async () => { await app.close(); fake.close(); });

test('photo -> Gemini facts -> GPU endpoint (503 then ok, proxy-token headers) -> photo_read; reel rendered by FLUX from the upload', async () => {
  const ev = await sse(sid, tok);
  const brief = { schema: 'brief.v1', client_rev: 1, door: 'D2', purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1, magnitude: 45, unsure: false } };
  assert.equal((await api('PATCH', `/sessions/${sid}/brief`, { json: brief })).status, 200);
  const up = await api('POST', `/sessions/${sid}/photo`, { form: file(fx('facade4_14m.jpg')) });
  assert.equal(up.status, 202);
  const pid = (await up.json()).photo_id;
  const pr = (await ev.waitFor((e) => e.name === 'photo_read'))[0].data;
  assert.equal(pr.photo_id, pid);
  assert.equal(pr.floors, 4);
  assert.ok(pr.floors_confidence >= 0.85, `Gemini's storeys and the slab lines agree: ${pr.floors_confidence}`);
  assert.ok(pr.floor_height_m > 2.4 && pr.floor_height_m < 4.5 && pr.ground_floor_m > 2.4, JSON.stringify(pr));
  assert.ok(!pr.issues.some((i) => i.code === 'floors_unsure'));
  // the GPU endpoint saw Gemini's facts, the proxy token, and was retried after the 503
  assert.equal(seen.gpu.length, 2, 'one 503 then one success');
  assert.deepEqual(seen.gpuHeaders[1], { key: 'wk-test', secret: 'ws-test' });
  assert.equal(seen.gpu[1].facts.floors, 4);
  assert.ok(seen.gemini.some((g) => g.schema.includes('is_building_exterior')) && seen.gemini.every((g) => g.key === 'gem-e2e-key'));
  // the reel: four ideas drawn by FLUX on the user's own photo
  const ready = await ev.waitFor((e) => e.name === 'reel_ready' && ev.events.filter((x) => x.name === 'reel_ready').length >= 4);
  assert.equal(ready.length >= 4, true);
  for (const e of ev.events.filter((x) => x.name === 'reel_ready')) {
    assert.equal(e.data.preview, false, 'a FLUX image, not a draft');
    assert.equal(e.data.photo_id, pid);
    const img = await fetch(e.data.url);
    assert.equal(img.status, 200);
    const m = await sharp(Buffer.from(await img.arrayBuffer())).metadata();
    assert.ok(m.format === 'jpeg' && Math.max(m.width, m.height) >= 1000 && Math.max(m.width, m.height) <= 1600, `${m.width}x${m.height}`);
  }
  const reelCalls = seen.bfl.filter((c) => c.prompt.includes('Image 1 is a photograph'));
  assert.ok(reelCalls.length >= 4 && reelCalls.every((c) => c.nRefs === 1 && c.resolution === '1k'));
  const { promptVersion } = await import('../src/prompts.js'); // ideas and designs each have their own wording setting
  assert.ok(reelCalls.every((c) => c.prompt.includes('Re-clad only the parts listed below') === (promptVersion('reel') === 'v3')), 'ideas use theirs');
  assert.ok(seen.bflKeys.has('bfl-e2e-key'));
  ev.close();
});

test('finals: FLUX on the original at ~1.5 MP (match_input), aligned, scope-locked, lettering check, estimate, HD is the full render', async () => {
  const ev = await sse(sid, tok);
  const sess = await (await api('GET', `/sessions/${sid}`)).json();
  const brief = {
    schema: 'brief.v1', client_rev: 2, door: 'D2', stage: 'review', start_finals: true, photo_id: sess.photo.photo_id,
    purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1, magnitude: 45, unsure: false },
    floors: { value: 4, confirmed: true }, scope: { mode: 'floors', floors: [1, 2, 3], zones: [], mask_id: null }, remove: ['vehicles'],
    systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }], notes: 'keep the ground floor simple', avoid: ['mirror'],
  };
  const r = await api('PATCH', `/sessions/${sid}/brief`, { json: brief });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).rerender.length, 4);
  const before = seen.bfl.length, asksBefore = seen.gemini.length;
  await ev.waitFor((e) => e.name === 'final_ready' && ev.events.filter((x) => x.name === 'final_ready').length >= 4, 120000);
  const finals = ev.events.filter((x) => x.name === 'final_ready');
  assert.equal(new Set(finals.map((f) => f.data.variant)).size, 4);
  assert.ok(finals.every((f) => f.data.preview === false), 'real renders, not drafts');
  const calls = seen.bfl.slice(before).filter((c) => c.prompt.includes('ref_image_0'));
  assert.ok(calls.length >= 4, 'each design is one FLUX call');
  // FLUX 3 says match_input; FLUX 3.1 (the default since the migration, decisions.md D9) says match_first_image for the same thing.
  const { env: setting } = await import('../src/config.js');
  const sizeWord = /flux-3\.1-image/.test(setting('BFL_FINAL_PATH')) ? 'match_first_image' : 'match_input';
  assert.ok(calls.every((c) => c.resolution === sizeWord && c.nRefs === 1));
  assert.ok(calls.every((c) => c.prompt.includes('the 1st to 3rd floors') && c.prompt.includes('Leave the ground floor exactly as') && c.prompt.includes('keep the ground floor simple') && c.prompt.includes('parked vehicles')));
  const { promptVersion } = await import('../src/prompts.js');
  assert.ok(calls.every((c) => c.prompt.includes('Re-clad only the parts listed below') === (promptVersion('final') === 'v3')), 'designs use their own wording setting');
  // FINAL_STRUCTURE_CHECK picks what the designs are asked: lettering only, or the whole edit check
  const { envOn } = await import('../src/config.js');
  const asked = envOn('FINAL_STRUCTURE_CHECK') ? 'new_text,added_floors_or_balconies,added_or_moved_openings,changed_outside_area,looks_photographic' : 'new_text';
  assert.ok(seen.gemini.slice(asksBefore).some((g) => g.schema === asked), 'the check of the designs ran');
  const est = (await ev.waitFor((e) => e.name === 'estimate_ready'))[0].data;
  assert.ok(est.low_inr > 0 && est.high_inr > est.low_inr && est.lines.length);
  // the shown copy is <= 1600 px; HD is the full canvas (1.5 MP on BFL since D11), with no second render
  const modern = finals.find((f) => f.data.variant === 'modern').data;
  const shown = await sharp(Buffer.from(await (await fetch(modern.url)).arrayBuffer())).metadata();
  assert.ok(Math.max(shown.width, shown.height) <= 1600);
  const bflBeforeHd = seen.bfl.length;
  assert.equal((await api('POST', `/sessions/${sid}/hd`, { json: { variant: 'modern' } })).status, 202);
  const hd = (await ev.waitFor((e) => e.name === 'hd_ready'))[0].data;
  const full = await sharp(Buffer.from(await (await fetch(hd.url)).arrayBuffer())).metadata();
  assert.ok(full.width * full.height >= 1_400_000 && full.width * full.height <= 1_500_000, `${full.width}x${full.height}`);
  assert.equal(seen.bfl.length, bflBeforeHd, 'HD reused the final render: no second FLUX call');
  ev.close();
});

test('a lettering hit forces another attempt, then the design ships; a quote reaches the CRM webhook', async () => {
  const ev = await sse(sid, tok);
  lettering = true;
  const snap = await (await api('GET', `/sessions/${sid}`)).json();
  const brief = { ...snap.brief, client_rev: 3, notes: 'now with a different request' };
  const before = seen.bfl.filter((c) => c.prompt.includes('ref_image_0')).length;
  const r = await (await api('PATCH', `/sessions/${sid}/brief`, { json: brief })).json();
  assert.equal(r.rerender.length, 4, 'a changed note re-renders every design');
  await ev.waitFor((e) => e.name === 'final_status' && e.data.status === 'retrying', 60000);
  lettering = false;
  await ev.waitFor((e) => e.name === 'final_ready' && ev.events.filter((x) => x.name === 'final_ready').length >= 4, 120000);
  const calls = seen.bfl.filter((c) => c.prompt.includes('ref_image_0')).slice(before);
  assert.ok(calls.length > 4, 'at least one design was rendered again');
  assert.ok(calls.some((c) => c.prompt.includes('Be strict')), 'the retry asks the model to be strict');
  const q = await (await api('POST', `/sessions/${sid}/quote`, { json: { variant: 'modern', contact: { name: 'T', phone: '+91 90000 00000' }, city: 'Pune' } })).json();
  assert.ok(q.quote_id);
  for (let i = 0; i < 50 && !seen.crm.length; i++) await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(seen.crm[0].quote_id, q.quote_id);
  assert.equal(seen.crm[0].session_id, sid);
  ev.close();
});

test('the building-name sign: drawn on each finished design with no new render; a new name redraws it; HD carries it', async () => {
  const keyOf = (url) => new URL(url).pathname.replace(/^\/media\//, '');
  const ev = await sse(sid, tok);
  let snap;
  for (let i = 0; i < 600; i++) { // the last test's designs finish first
    snap = await (await api('GET', `/sessions/${sid}`)).json();
    if (Object.values(snap.finals).every((f) => f.status === 'ready')) break;
    await new Promise((r2) => setTimeout(r2, 100));
  }
  assert.ok(Object.values(snap.finals).every((f) => f.status === 'ready'), JSON.stringify(Object.values(snap.finals).map((f) => f.status)));
  const plates = Object.fromEntries(Object.entries(snap.finals).map(([v, f]) => [v, keyOf(f.url)]));
  const bflBefore = seen.bfl.length, gemBefore = seen.gemini.length;
  const brief = { ...snap.brief, client_rev: 10, signage: { on: true, text: 'Arvin Residency', place: 'front' } };
  const r = await (await api('PATCH', `/sessions/${sid}/brief`, { json: brief })).json();
  assert.deepEqual(r.rerender, [], 'a sign is not a new design');
  const signedReady = () => ev.events.filter((x) => x.name === 'final_ready' && x.data.sign);
  await ev.waitFor(() => signedReady().length >= 4, 60000);
  const first = Object.fromEntries(signedReady().map((x) => [x.data.variant, x.data]));
  assert.equal(Object.keys(first).length, 4);
  for (const [v, d] of Object.entries(first)) {
    assert.equal(d.sign.applied, true, `${v}: ${JSON.stringify(d.sign)}`);
    assert.equal(d.sign.place, 'front');
    assert.ok(d.sign.ms < 3000, `${v}: the sign took ${d.sign.ms} ms`);
    console.log(`sign on ${v}: ${d.sign.ms} ms (${d.sign.type}, ${d.sign.finish})`);
    assert.notEqual(keyOf(d.url), plates[v], 'the page is shown the signed copy');
  }
  assert.equal(seen.bfl.length, bflBefore, 'no render was paid for');
  // a new name and colour: drawn again on the stored designs
  const n0 = ev.events.filter((x) => x.name === 'final_ready').length;
  await api('PATCH', `/sessions/${sid}/brief`, { json: { ...brief, client_rev: 11, signage: { on: true, text: 'Kaveri Heights', finish: 'gold' } } });
  await ev.waitFor(() => ev.events.filter((x) => x.name === 'final_ready').length >= n0 + 4, 60000);
  const again = ev.events.filter((x) => x.name === 'final_ready').slice(n0);
  assert.ok(again.every((e) => e.data.sign && e.data.sign.hash !== first[e.data.variant].sign.hash));
  assert.ok(again.every((e) => !e.data.sign.applied || e.data.sign.finish === 'gold'));
  assert.equal(seen.bfl.length, bflBefore);
  // the session says the same; the HD download is the signed full-size design
  const s2 = await (await api('GET', `/sessions/${sid}`)).json();
  assert.equal(s2.finals.modern.sign.hash, again.find((e) => e.data.variant === 'modern').data.sign.hash);
  const hdBefore = ev.events.filter((x) => x.name === 'hd_ready').length; // the stream replays the earlier download
  assert.equal((await api('POST', `/sessions/${sid}/hd`, { json: { variant: 'modern' } })).status, 202);
  await ev.waitFor(() => ev.events.filter((x) => x.name === 'hd_ready').length > hdBefore);
  const hd = ev.events.filter((x) => x.name === 'hd_ready').at(-1).data;
  assert.match(keyOf(hd.url), /-s[0-9a-f]{10}\.jpg$/);
  // switched off: back to the clean designs
  const n1 = ev.events.filter((x) => x.name === 'final_ready').length;
  await api('PATCH', `/sessions/${sid}/brief`, { json: { ...brief, client_rev: 12, signage: { on: false, text: 'Kaveri Heights' } } });
  await ev.waitFor(() => ev.events.filter((x) => x.name === 'final_ready').length >= n1 + 4, 60000);
  const off = ev.events.filter((x) => x.name === 'final_ready').slice(n1);
  assert.ok(off.every((e) => e.data.sign === null && keyOf(e.data.url) === plates[e.data.variant]));
  assert.equal(seen.bfl.length, bflBefore);
  assert.equal(seen.gemini.length, gemBefore, 'no model was asked anything for a sign change');
  ev.close();
});

test('a photo rejected by Gemini never reaches the GPU', async () => {
  const gpuBefore = seen.gpu.length;
  const prevFetch = http.Server.prototype; void prevFetch;
  // make the fake Gemini say "not a building" for this one request
  const orig = fake.listeners('request')[0];
  fake.removeAllListeners('request');
  fake.on('request', (req, res) => {
    if (req.url.includes(':generateContent')) {
      readBody(req).then(() => send(res, 200, { candidates: [{ content: { parts: [{ text: JSON.stringify({ is_building_exterior: false, floors: 1, floors_confidence: 0.5, issues: [{ code: 'interior', text: 'That looks like a room, not a building front.' }] }) }] } }] }));
    } else orig(req, res);
  });
  const s2 = await (await fetch(base + '/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"door":"D1"}' })).json();
  const ev = await sse(s2.session_id, s2.token);
  const up = await fetch(`${base}/sessions/${s2.session_id}/photo`, { method: 'POST', headers: { authorization: 'Bearer ' + s2.token }, body: file(fx('facade3_10m.jpg')) });
  assert.equal(up.status, 202);
  const rej = (await ev.waitFor((e) => e.name === 'photo_rejected'))[0].data;
  assert.equal(rej.text, 'That looks like a room, not a building front.');
  assert.equal(seen.gpu.length, gpuBefore, 'no GPU time was spent');
  ev.close();
  fake.removeAllListeners('request');
  fake.on('request', orig);
});
