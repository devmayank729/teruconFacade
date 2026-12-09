// Black-box API contract test: a port of the Python `apitest`. It talks HTTP only, so the same script runs against the
// original Python server and against the Node server:
//
//   BASE=http://127.0.0.1:8766 node test/contract/run.mjs            # any server started without provider keys
//   BASE=... HARDENING=1 node test/contract/run.mjs                  # also the Node-only hardening checks
//
// The server must be started with ADMIN_TOKEN=admin-test and no BFL/Gemini/Mongo settings (every image is the draft).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => fs.readFileSync(path.join(here, '../fixtures', n));
const VARIANTS = ['modern', 'contemporary', 'minimalist', 'premium'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const eq = (a, b, m) => assert.deepEqual([...a].sort(), [...b].sort(), m);

export async function runContract(base, { hardening = false, log = console.log, admin = 'admin-test' } = {}) {
  const seen = [];
  const ac = new AbortController();
  const fail = (m) => { throw new assert.AssertionError({ message: m }); };

  async function call(method, url, { json, form, headers = {}, expect } = {}) {
    const init = { method, headers: { ...headers } };
    if (json !== undefined) { init.body = JSON.stringify(json); init.headers['content-type'] = 'application/json'; }
    if (form) init.body = form;
    const r = await fetch(url.startsWith('http') ? url : base + url, init);
    if (expect !== undefined) {
      const text = r.status === expect ? '' : await r.clone().text().catch(() => '');
      assert.equal(r.status, expect, `${method} ${url} -> ${r.status} ${text.slice(0, 300)}`);
    }
    return r;
  }
  const jf = async (r) => r.json();
  const file = (field, buf, name, type) => { const f = new FormData(); f.append(field, new Blob([buf], { type }), name); return f; };

  let r = await call('POST', '/sessions', { json: { door: 'D2' }, expect: 201 });
  const { session_id: sid, token: tok } = await jf(r);
  const H = { authorization: 'Bearer ' + tok };
  await call('GET', `/sessions/${sid}`, { headers: { authorization: 'Bearer nope' }, expect: 401 });

  // ---- event stream
  (async () => {
    try {
      const res = await fetch(`${base}/sessions/${sid}/events?token=${encodeURIComponent(tok)}`, { signal: ac.signal });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
      const dec = new TextDecoder();
      let buf = '', name = null, id = null;
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          if (line.startsWith('event: ')) name = line.slice(7);
          else if (line.startsWith('id: ')) id = Number(line.slice(4));
          else if (line.startsWith('data: ')) seen.push({ id, name, data: JSON.parse(line.slice(6)) });
        }
      }
    } catch (e) { if (e.name !== 'AbortError') log('event stream ended: ' + e.message); }
  })();

  async function waitFor(pred, timeout = 90) {
    const t = Date.now();
    while (Date.now() - t < timeout * 1000) {
      const hits = seen.filter(pred);
      if (hits.length) return hits;
      await sleep(150);
    }
    fail('timed out waiting for event; seen: ' + seen.map((e) => e.name).join(', '));
  }
  const readyIds = (from = -1, extra = () => true) => new Set(seen.filter((e) => e.name === 'reel_ready' && e.id > from && extra(e)).map((e) => e.data.reel_id));
  const mark = () => Math.max(0, ...seen.map((e) => e.id));

  // ---- catalogue + ETag
  r = await call('GET', '/catalogue', { expect: 200 });
  const etag = r.headers.get('etag');
  assert.ok((await jf(r)).systems.length && etag, 'catalogue systems and ETag');
  await call('GET', '/catalogue', { headers: { 'if-none-match': etag }, expect: 304 });

  // ---- brief
  const brief = {
    schema: 'brief.v1', client_rev: 1, door: 'D2', stage: 'start', start_finals: false,
    purpose: { type: 'commercial', subtype: 'Business centre' }, budget: { tier: 1, magnitude: 45, unsure: false },
  };
  r = await call('PATCH', `/sessions/${sid}/brief`, { json: brief, headers: H, expect: 200 });
  assert.equal((await jf(r)).brief_version, 1);

  // ---- photo
  r = await call('POST', `/sessions/${sid}/photo`, { form: file('file', fx('facade4_14m.jpg'), 'photo.jpg', 'image/jpeg'), headers: H, expect: 202 });
  const pid = (await jf(r)).photo_id;
  const pr = (await waitFor((e) => e.name === 'photo_read' || e.name === 'photo_rejected'))[0];
  assert.equal(pr.name, 'photo_read', JSON.stringify(pr));
  const out = await call('GET', pr.data.outline_url, { expect: 200 });
  assert.equal(out.headers.get('content-type'), 'image/png');

  // The first four ideas are planned at upload, from the answers so far, and render without waiting for later steps.
  const planned = (await waitFor((e) => e.name === 'reel_planned'))[0].data;
  assert.equal(planned.items.length, 4);
  assert.ok(planned.items.every((i) => i.swatches?.length && i.style), JSON.stringify(planned));
  assert.equal(new Set(planned.items.map((i) => i.move)).size, 4, 'the four ideas must use four design moves');
  await waitFor(() => readyIds().size >= 4, 120);

  // ---- mask + reference
  r = await call('POST', `/sessions/${sid}/mask`, { form: file('file', fx('mask_800x600.png'), 'mask.png', 'image/png'), headers: H, expect: 200 });
  assert.ok((await jf(r)).mask_id);
  await call('POST', `/sessions/${sid}/reference`, { form: file('file', fx('facade3_10m.jpg'), 'ref.jpg', 'image/jpeg'), headers: H, expect: 202 });
  await waitFor((e) => e.name === 'reference_read');

  // ---- entering the last step starts the finals
  Object.assign(brief, {
    client_rev: 2, stage: 'dislikes', start_finals: true, photo_id: pid,
    floors: { value: 4, confirmed: true }, scope: { mode: 'all', floors: [], zones: [], mask_id: null },
    systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }],
    glass: { share: 'balanced', appearance: 'tinted', tint: 'grey' }, existing_windows: 'keep',
    swatches: { acp: 'TIPL-SB826' }, avoid: ['mirror'],
  });
  r = await call('PATCH', `/sessions/${sid}/brief`, { json: brief, headers: H, expect: 200 });
  eq((await jf(r)).rerender, VARIANTS, 'all four variants render');
  assert.equal(seen.filter((e) => e.name === 'reel_planned').length, 1, 'entering the last step must not re-plan the reel');
  const reelUrl = seen.find((e) => e.name === 'reel_ready').data.url;
  await call('GET', reelUrl, { expect: 200 });
  await call('GET', reelUrl.replace('sig=', 'sig=x'), { expect: 403 });
  const rid0 = planned.items[0].reel_id;
  await call('POST', `/sessions/${sid}/reactions`, { json: { reel_id: rid0, reaction: 'like' }, headers: H, expect: 204 });
  r = await call('PATCH', `/sessions/${sid}/brief`, { json: { ...brief, client_rev: 1 }, headers: H, expect: 200 });
  const stale = await jf(r);
  assert.ok(stale.stale && stale.rerender.length === 0, JSON.stringify(stale));

  await waitFor((e) => e.name === 'final_ready' && new Set(seen.filter((x) => x.name === 'final_ready').map((x) => x.data.variant)).size >= 4, 240);
  const est = (await waitFor((e) => e.name === 'estimate_ready')).at(-1).data;
  assert.ok(est.low_inr > 0 && est.lines.length, JSON.stringify(est));
  const statuses = new Set(seen.filter((e) => e.name === 'final_status').map((e) => `${e.data.variant}:${e.data.status}`));
  assert.ok(statuses.has('modern:queued') && (statuses.has('modern:preview') || statuses.has('modern:ready')), [...statuses].join(' '));
  log('final statuses: ' + [...statuses].sort().join(' '));

  // Later answers never re-plan the reel behind the user's back.
  Object.assign(brief, { client_rev: 3, stage: 'dislikes', avoid: ['mirror', 'busy'], notes: 'warm wood at the entrance' });
  r = await call('PATCH', `/sessions/${sid}/brief`, { json: brief, headers: H, expect: 200 });
  assert.ok((await jf(r)).rerender.length, 'a new wish (notes) must re-render the finals');
  Object.assign(brief, { client_rev: 4, stage: 'review', colours: { primary: { hex: '#3E3C3D', code: null } } });
  r = await call('PATCH', `/sessions/${sid}/brief`, { json: brief, headers: H, expect: 200 });
  log('rerender after colour change: ' + JSON.stringify((await jf(r)).rerender));
  let snap = await jf(await call('GET', `/sessions/${sid}`, { headers: H, expect: 200 }));
  eq(snap.reel.items.map((i) => i.reel_id), planned.items.map((i) => i.reel_id), 'reel re-planned');

  // "More ideas" adds four new ones on design moves not shown yet.
  let m = mark();
  r = await call('POST', `/sessions/${sid}/reel/more`, { headers: H, expect: 202 });
  const more = await jf(r);
  assert.equal(more.items.length, 4);
  const firstMoves = new Set(planned.items.map((i) => i.move));
  assert.ok(more.items.filter((i) => firstMoves.has(i.move)).length <= 1, 'more ideas repeat the moves already shown');
  const full = (await waitFor((e) => e.name === 'reel_planned' && e.id > m))[0].data;
  assert.deepEqual(full.items.slice(0, 4).map((i) => i.reel_id), planned.items.map((i) => i.reel_id));
  assert.equal(full.items.length, 8);
  const newIds = new Set(more.items.map((i) => i.reel_id));
  await waitFor(() => [...readyIds()].filter((x) => newIds.has(x)).length === 4, 120);
  log('more ideas: ' + more.items.map((i) => i.label).join(' | '));
  snap = await jf(await call('GET', `/sessions/${sid}`, { headers: H, expect: 200 }));
  assert.equal(snap.reel.items.length, 8);

  // ---- adopt
  m = mark();
  r = await call('POST', `/sessions/${sid}/adopt`, { json: { reel_id: snap.reel.items[0].reel_id }, headers: H, expect: 202 });
  const ad = await jf(r);
  log('adopt: ' + JSON.stringify(ad));
  if (ad.rerender.length) await waitFor((e) => e.name === 'final_ready' && e.id > m && ad.rerender.includes(e.data.variant), 240);
  for (let t = Date.now(); Date.now() - t < 60000;) {
    snap = await jf(await call('GET', `/sessions/${sid}`, { headers: H, expect: 200 }));
    if (['ready', 'preview'].includes(snap.finals.modern.status)) break;
    await sleep(500);
  }

  // ---- HD, quote, admin
  await call('POST', `/sessions/${sid}/hd`, { json: { variant: 'modern' }, headers: H, expect: 202 });
  const hdv = (await waitFor((e) => e.name === 'hd_ready'))[0].data;
  const hdimg = await call('GET', hdv.url, { expect: 200 });
  assert.ok((await hdimg.arrayBuffer()).byteLength > 10000);
  r = await call('POST', `/sessions/${sid}/quote`, {
    headers: H, expect: 200,
    json: { variant: 'modern', contact: { name: 'Test', phone: '+91 90000 00000' }, city: 'Bengaluru', boq: true, brands: ['TIPL'], metal_base: 'aluminium' },
  });
  const q = await jf(r);
  assert.ok(q.quote_id);
  await call('POST', `/sessions/${sid}/quote`, { headers: H, json: { variant: 'modern', contact: {} }, expect: 400 });
  const A = { authorization: 'Bearer ' + admin };
  const qs = await jf(await call('GET', '/admin/quotes', { headers: A, expect: 200 }));
  assert.ok(qs.length && qs[0]._id === q.quote_id);
  await call('GET', '/admin/quotes', { expect: 401 });
  const adm = await jf(await call('GET', '/admin/catalogue', { headers: A, expect: 200 }));
  await call('PUT', '/admin/catalogue', { json: adm, headers: A, expect: 200 });
  await call('POST', '/admin/swatch/TIPL-SB826', { form: file('file', fx('swatch_grey.jpg'), 's.jpg', 'image/jpeg'), headers: A, expect: 200 });
  snap = await jf(await call('GET', `/sessions/${sid}`, { headers: H, expect: 200 }));
  assert.ok(snap.photo.outline_url.startsWith('http') && snap.reel.items.length === 8);
  for (const v of VARIANTS) assert.ok(['ready', 'preview', 'queued', 'rendering', 'checking'].includes(snap.finals[v].status), `${v}: ${snap.finals[v].status}`);

  // ---- a replaced photo keeps only the first round of ideas and redraws them on the new photo
  const firstIds = planned.items.map((i) => i.reel_id);
  m = mark();
  r = await call('POST', `/sessions/${sid}/photo`, { form: file('file', fx('facade5_16m_seed3.jpg'), 'p2.jpg', 'image/jpeg'), headers: H, expect: 202 });
  const pid2 = (await jf(r)).photo_id;
  const trimmed = (await waitFor((e) => e.name === 'reel_planned' && e.id > m))[0].data;
  assert.deepEqual(trimmed.items.map((i) => i.reel_id), firstIds, 'a new photo must keep only the first round');
  await waitFor(() => readyIds(m, (e) => e.data.photo_id === pid2).size >= 4, 150);

  const ids = seen.map((e) => e.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'event ids not monotonic');
  assert.equal(new Set(ids).size, ids.length, 'event ids not unique');
  const names = [...new Set(seen.map((e) => e.name))].sort();
  log('events seen: ' + names.join(', '));
  const prd = seen.find((e) => e.name === 'photo_read').data;
  log(`photo_read: floors=${prd.floors} width=${prd.width_m} m issues=${JSON.stringify(prd.issues.map((i) => i.code))}`);

  const extra = hardening ? await hardeningChecks({ base, call, jf, file, fx, sid, H, snap, admin }) : [];
  ac.abort();
  log(`contract passed: ${ids.length} events, estimate Rs ${est.low_inr.toLocaleString('en-IN')} - ${est.high_inr.toLocaleString('en-IN')} (${est.area_m2} m2, ${est.confidence})` +
    (extra.length ? `; hardening: ${extra.join(', ')}` : ''));
  return { events: ids.length, estimate: est, photoRead: prd, names };
}

/** Checks for behaviour the Node port fixed (the Python server fails these, see docs/MIGRATION_BUGS.md). */
async function hardeningChecks({ base, call, jf, file, fx, sid, H, snap, admin }) {
  const done = [];
  const ok = (name) => done.push(name);
  // A3: hostile token text is a 401, never a 500.
  await call('GET', `/sessions/${sid}`, { headers: { authorization: 'Bearer é'.repeat(3) }, expect: 401 });
  await call('GET', `/admin/quotes`, { headers: { authorization: 'Bearer ééé' }, expect: 401 });
  ok('non-ASCII tokens -> 401');
  // A4: the query token works for the stream only.
  await call('GET', `/sessions/${sid}?token=${H.authorization.slice(7)}`, { expect: 401 });
  ok('query token only on /events');
  // A5: reel ids are validated, not spliced into store paths.
  const rid = snap.reel.items[0].reel_id;
  for (const bad of [`${rid}.status`, `${rid}.url_mediakey`, '__proto__', ['x'], { a: 1 }, 'x'.repeat(200)]) {
    await call('POST', `/sessions/${sid}/reactions`, { json: { reel_id: bad, reaction: 'like' }, headers: H, expect: 400 });
  }
  const after = await jf(await call('GET', `/sessions/${sid}`, { headers: H, expect: 200 }));
  assert.equal(after.reel.items[0].status, snap.reel.items[0].status, 'item status survived the injection attempts');
  ok('reel_id path injection refused');
  // A6: oversize upload -> 413 without buffering the whole thing.
  const big = Buffer.alloc(16 * 1024 * 1024, 7);
  await call('POST', `/sessions/${sid}/photo`, { form: file('file', big, 'big.jpg', 'image/jpeg'), headers: H, expect: 413 });
  ok('oversize upload -> 413');
  await call('POST', `/sessions/${sid}/photo`, { form: file('file', Buffer.from('not an image'), 'x.jpg', 'image/jpeg'), headers: H, expect: 415 });
  ok('non-image -> 415');
  // A2: /health is minimal in public.
  const pub = await jf(await call('GET', '/health?deep=1', { expect: 200 }));
  assert.deepEqual(Object.keys(pub).sort(), ['ok', 'store']);
  const full = await jf(await call('GET', '/health', { headers: { authorization: 'Bearer ' + admin }, expect: 200 }));
  assert.ok('gemini' in full && 'bfl' in full);
  ok('/health public minimal, detailed for admin');
  // Errors are JSON everywhere.
  const nf = await call('GET', '/nope', { expect: 404 });
  assert.equal((await jf(nf)).code, 'not_found');
  const bj = await call('POST', '/sessions', { headers: { 'content-type': 'application/json' }, form: undefined, json: undefined });
  assert.ok([400, 201].includes(bj.status));
  const bad = await fetch(base + '/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'bad_json');
  ok('JSON errors (404, bad_json)');
  return done;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const base = process.env.BASE;
  if (!base) { console.error('Set BASE=http://host:port'); process.exit(2); }
  runContract(base.replace(/\/+$/, ''), { hardening: process.env.HARDENING === '1', admin: process.env.ADMIN_TOKEN || 'admin-test' })
    .then(() => process.exit(0))
    .catch((e) => { console.error('CONTRACT FAILED:', e.stack || e); process.exit(1); });
}
