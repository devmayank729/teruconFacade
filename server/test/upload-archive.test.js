// A photo upload end to end: the scan, the record of what was uploaded, the safeguards, and the Cloudinary archive
// (against a fake Cloudinary that checks the signed request the way the real one does).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { scanUpload, readExif } from '../src/uploadscan.js';
import { Cloudinary } from '../src/cloudinary.js';
import { Media } from '../src/media.js';
import { MemoryStore } from '../src/store/memory.js';

const fx = (n) => fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n));
const withEnv = async (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
const waitUntil = async (fn, ms = 15000) => {
  const t = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 40)); }
};
const SECRET = 'cl-secret-0123456789';

const jpeg = (w = 900, h = 700, exif = null) => {
  let p = sharp({ create: { width: w, height: h, channels: 3, background: '#8a8d90' } });
  if (exif) p = p.withExif(exif);
  return p.jpeg().toBuffer();
};
const GPS_EXIF = { IFD0: { Make: 'TestCam', Model: 'X1', Software: 'unit-test' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 30/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '77/1 36/1 0/1' } };

// ------------------------------------------------------------------ a fake Cloudinary
const seen = { uploads: [], badSignatures: 0 };
let fake, fakeBase, mode = { fail503: 0, status: 0 };
async function startFakeCloudinary() {
  fake = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const url = new URL(req.url, 'http://x');
    const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const m = /^\/v1_1\/([^/]+)\/image\/upload$/.exec(url.pathname);
    if (!m || req.method !== 'POST') return send(404, { error: { message: 'not found' } });
    const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type'] } }).formData();
    const fields = {};
    let file = null;
    for (const [k, v] of form.entries()) { if (k === 'file') file = Buffer.from(await v.arrayBuffer()); else fields[k] = String(v); }
    // the signature: every field except file, api_key, resource_type and cloud_name, sorted, plus the secret
    const toSign = Object.keys(fields).filter((k) => !['signature', 'api_key', 'resource_type', 'cloud_name', 'file'].includes(k)).sort().map((k) => `${k}=${fields[k]}`).join('&');
    const want = crypto.createHash('sha1').update(toSign + SECRET).digest('hex');
    if (fields.signature !== want) { seen.badSignatures++; return send(401, { error: { message: `Invalid Signature ${fields.signature}.` } }); }
    if (fields.api_key !== 'cl-key') return send(401, { error: { message: 'Invalid api_key' } });
    if (mode.status) return send(mode.status, { error: { message: 'refused' } });
    if (mode.fail503 > 0) { mode.fail503--; return send(503, { error: { message: 'try later' } }); }
    seen.uploads.push({ cloud: m[1], fields, bytes: file ? file.length : 0, file });
    return send(200, { public_id: fields.public_id, secure_url: `https://res.example.test/${fields.type}/${fields.public_id}.jpg`, bytes: file ? file.length : 0, width: 10, height: 10, version: 1, asset_id: 'a' + seen.uploads.length });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakeBase = `http://127.0.0.1:${fake.address().port}`;
}

// ------------------------------------------------------------------ the scan
test('scan: a good photo is described (hash, size, format, EXIF), GPS only in its private part', async () => {
  const buf = await jpeg(900, 700, GPS_EXIF);
  const { info, gps } = await scanUpload(buf, { declared: 'image/jpeg', name: 'C:\\fakepath\\my building.jpg' });
  assert.equal(info.sha256, crypto.createHash('sha256').update(buf).digest('hex'));
  assert.equal(info.bytes, buf.length);
  assert.equal(info.real_format, 'jpeg');
  assert.equal(info.name, 'my building.jpg', 'only the file name, without the visitor\'s folders');
  assert.deepEqual([info.w, info.h, info.megapixels], [900, 700, 0.6]);
  assert.equal(info.exif.make, 'TestCam');
  assert.equal(info.exif.software, 'unit-test');
  assert.equal(info.has_gps, true);
  assert.equal(info.gps, undefined, 'the coordinates are not part of the public info');
  assert.ok(Math.abs(gps.lat - 12.5) < 1e-6 && Math.abs(gps.lon - 77.6) < 1e-6, JSON.stringify(gps));
  assert.ok(info.scan_ms >= 0);
  const plain = await scanUpload(await jpeg(), {});
  assert.equal(plain.info.has_gps, false);
  assert.equal(plain.gps, null);
});

test('scan: what is not a usable photo is refused with its fingerprint, before anything decodes it', async () => {
  const refused = async (buf, opts, code, status) => {
    await assert.rejects(scanUpload(buf, opts), (e) => {
      assert.equal(e.code, code); assert.equal(e.status, status);
      assert.equal(e.scan.reason, code);
      assert.equal(e.scan.sha256, crypto.createHash('sha256').update(buf).digest('hex'));
      return true;
    });
  };
  await refused(Buffer.from('<?php system($_GET["c"]); ?>'), { declared: 'image/jpeg', name: 'shell.jpg' }, 'not_an_image', 415);
  await refused(Buffer.from('%PDF-1.7 not a photo'), { declared: 'image/png' }, 'not_an_image', 415);
  await refused(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]), {}, 'not_an_image', 415);
  await refused(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>1</script></svg>'), { declared: 'image/svg+xml' }, 'not_an_image', 415);
  await assert.rejects(scanUpload(Buffer.alloc(0), {}), (e) => e.code === 'file_missing');
  // animated: two frames
  const still = (c) => sharp({ create: { width: 40, height: 40, channels: 3, background: c } }).png().toBuffer();
  const gif = await sharp([await still('#ff0000'), await still('#0000ff')], { join: { animated: true } }).gif({ delay: [100, 100], loop: 0 }).toBuffer();
  await refused(gif, { declared: 'image/gif' }, 'animated_image', 415);
});

test('scan: the pixel cap depends on the format (a PNG cannot be decoded at reduced size)', async () => {
  const png = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#fff' } }).png().toBuffer();
  const jpg = await jpeg(200, 100);
  await withEnv({ UPLOAD_MAX_MP_OTHER: '0.01', UPLOAD_MAX_MP_JPEG: '100' }, async () => {
    await assert.rejects(scanUpload(png, {}), (e) => e.code === 'too_many_pixels' && e.status === 422 && /megapixels/.test(e.text));
    await scanUpload(jpg, {}); // the same pixel count, but a JPEG
  });
  await withEnv({ UPLOAD_MAX_MP_OTHER: '40' }, async () => { await scanUpload(png, {}); });
});

test('readExif: a file with no, broken or partial EXIF gives an empty answer, never an error', () => {
  assert.deepEqual(readExif(null), { exif: {}, has_gps: false, gps: null });
  assert.deepEqual(readExif(Buffer.alloc(0)), { exif: {}, has_gps: false, gps: null });
  assert.deepEqual(readExif(Buffer.from('not exif at all')), { exif: {}, has_gps: false, gps: null });
});

// ------------------------------------------------------------------ the Cloudinary client
const stubRt = (dir) => {
  const audits = [];
  return { audits, media: new Media(dir), store: new MemoryStore(), telemetry: { audit: (kind, pub, priv) => audits.push({ kind, pub, priv }) } };
};
const CL_ENV = () => ({ CLOUDINARY_CLOUD_NAME: 'demo-cloud', CLOUDINARY_API_KEY: 'cl-key', CLOUDINARY_API_SECRET: SECRET, CLOUDINARY_BASE: fakeBase, CLOUDINARY_FOLDER: 'terucon-test', CLOUDINARY_TRIES: '3' });

test('cloudinary: both files are uploaded, signed the way Cloudinary checks, the original as an authenticated asset', async () => {
  seen.uploads.length = 0; seen.badSignatures = 0; mode = { fail503: 0, status: 0 };
  await withEnv(CL_ENV(), async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-test-'));
    const rt = stubRt(dir);
    const sid = 'a1'.repeat(16), pid = 'ph_abc123';
    const { photoKeys } = await import('../src/pipeline/common.js');
    const k = photoKeys(sid, pid);
    const clean = await jpeg(), original = await jpeg(1200, 900, GPS_EXIF);
    await rt.media.put(k.orig, clean); await rt.media.put(k.src, original);
    await rt.store.set(sid, {}); // (no session: the result is then only audited)
    const cl = new Cloudinary();
    assert.equal(cl.enabled, true);
    await cl.archivePhoto(rt, sid, pid, { sha256: 'f'.repeat(64), device: 'abc123abc123' });
    assert.equal(seen.badSignatures, 0, 'every signature was valid');
    assert.equal(seen.uploads.length, 2);
    const byType = Object.fromEntries(seen.uploads.map((u) => [u.fields.type, u]));
    assert.equal(byType.upload.fields.public_id, `terucon-test/${sid}/${pid}/photo`);
    assert.equal(byType.authenticated.fields.public_id, `terucon-test/${sid}/${pid}/original`, 'the original (it may hold GPS) is not publicly deliverable');
    assert.equal(byType.upload.bytes, clean.length);
    assert.equal(byType.authenticated.bytes, original.length);
    assert.match(byType.upload.fields.context, /sid=a1a1/);
    assert.match(byType.upload.fields.tags, /terucon,photo,clean/);
    assert.equal(seen.uploads[0].cloud, 'demo-cloud');
    const audit = rt.audits.find((a) => a.kind === 'photo_archive');
    assert.equal(audit.pub.status, 'ok');
    assert.equal(audit.pub.clean.status, 'ok');
    assert.equal(audit.pub.original.type, 'authenticated');
    assert.ok(audit.priv.original.url.includes('authenticated'), 'the links are kept in the private part only');
    assert.equal(audit.pub.clean.url, undefined);
    assert.equal(await rt.media.get(k.src), null, 'the original is removed from the local disk once archived');
    assert.ok(await rt.media.get(k.orig), 'the cleaned copy stays: the pipeline uses it');
  });
});

test('cloudinary: a temporary failure is retried; a refusal is recorded and never thrown; no credentials means off', async () => {
  seen.uploads.length = 0; seen.badSignatures = 0;
  await withEnv({ ...CL_ENV(), CLOUDINARY_TRIES: '3' }, async () => {
    const { photoKeys } = await import('../src/pipeline/common.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-test-'));
    const rt = stubRt(dir);
    const sid = 'b2'.repeat(16), pid = 'ph_retry1';
    await rt.media.put(photoKeys(sid, pid).orig, await jpeg());
    mode = { fail503: 1, status: 0 };
    await new Cloudinary().archivePhoto(rt, sid, pid, { sha256: '', device: '' });
    assert.equal(seen.uploads.length, 1, 'the second try went through');
    assert.equal(rt.audits.at(-1).pub.status, 'ok');
    assert.equal(rt.audits.at(-1).pub.original.status, 'missing', 'no original was stored');
    // refused for good: 4xx
    mode = { fail503: 0, status: 403 };
    const sid2 = 'c3'.repeat(16);
    await rt.media.put(photoKeys(sid2, pid).orig, await jpeg());
    await new Cloudinary().archivePhoto(rt, sid2, pid, { sha256: '', device: '' });
    const failed = rt.audits.at(-1);
    assert.equal(failed.pub.status, 'failed');
    assert.equal(failed.pub.clean.status, 'failed');
    assert.match(failed.pub.clean.error, /refused/);
    mode = { fail503: 0, status: 0 };
  });
  await withEnv({ CLOUDINARY_CLOUD_NAME: '', CLOUDINARY_API_KEY: '', CLOUDINARY_API_SECRET: '' }, async () => {
    const rt = stubRt(fs.mkdtempSync(path.join(os.tmpdir(), 'cl-test-')));
    assert.equal(new Cloudinary().enabled, false);
    assert.equal(new Cloudinary().queuePhoto(rt, 'a'.repeat(32), 'ph_1', {}), false, 'off: nothing is queued');
  });
});

// ------------------------------------------------------------------ the whole route
let app, base, rt;
const J = { 'content-type': 'application/json' };
before(async () => {
  await startFakeCloudinary();
  Object.assign(process.env, {
    SIGNING_KEY: 'upload-signing-key-0123456789abcdef', ADMIN_TOKEN: 'upload-admin-token-0123456789', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-upload-')),
    TERUCON_VISION_THREADS: '1', RATE_LIMIT: '0', TELEMETRY: '1', MEMORY_GUARD: '1', ...CL_ENV(),
  });
  for (const k of ['BFL_API_KEY', 'GEMINI_API_KEY', 'MONGO_URI', 'PERCEPTION_URL', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_SERVICE_ACCOUNT_FILE', 'WAVESPEED_API_KEY']) delete process.env[k];
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  rt = app.rt;
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app.close(); await new Promise((r) => fake.close(r)); });

async function newSession(body = { door: 'D2' }, headers = {}) {
  const res = await fetch(base + '/sessions', { method: 'POST', headers: { ...J, ...headers }, body: JSON.stringify(body) });
  const r = await res.json();
  return { sid: r.session_id, H: { authorization: 'Bearer ' + r.token }, status: res.status };
}
const form = (buf, name = 'p.jpg', type = 'image/jpeg') => { const f = new FormData(); f.append('file', new Blob([buf], { type }), name); return f; };
const upload = (s, buf, name, type) => fetch(`${base}/sessions/${s.sid}/photo`, { method: 'POST', headers: s.H, body: form(buf, name, type) });

test('session start records the visitor: real address, parsed browser, what the page reported, and an audit row', async () => {
  const s = await newSession({
    door: 'D3', client: { tz: 'Asia/Kolkata', screen: [1920, 1080], viewport: [1280, 720], dpr: 1.5, webdriver: false, langs: ['en-GB'], utm: { source: 'ads' }, evil: '<script>' },
  }, {
    'cf-connecting-ip': '203.0.113.7', 'cf-ipcountry': 'IN', 'x-forwarded-for': '203.0.113.7, 162.158.79.30',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.51',
  });
  assert.equal(s.status, 201);
  const sess = await rt.store.getSession(s.sid);
  const c = sess.client;
  assert.equal(c.ip, '203.0.113.7', 'the visitor, not Cloudflare');
  assert.equal(c.ip_source, 'cf-connecting-ip');
  assert.equal(c.country, 'IN');
  assert.equal(c.browser, 'Edge');
  assert.equal(c.os, 'Windows');
  assert.equal(c.page.tz, 'Asia/Kolkata');
  assert.deepEqual(c.page.screen, [1920, 1080]);
  assert.equal(c.page.evil, undefined);
  assert.equal(sess.door, 'D3');
  const rows = await waitUntil(async () => { const r = await rt.store.listActivity({ sid: s.sid, kind: 'session_start' }); return r.length ? r : null; });
  assert.equal(rows[0].data.ip, '203.0.113.7');
  assert.equal(rows[0].private.client.page.tz, 'Asia/Kolkata');
  const plain = await newSession({ door: 'D1' });
  assert.equal(plain.status, 201, 'the old request shape (door only) still works');
});

test('a good upload is recorded in full and archived to Cloudinary; GPS stays out of the session and the log line', async () => {
  seen.uploads.length = 0; seen.badSignatures = 0; mode = { fail503: 0, status: 0 };
  const s = await newSession();
  const buf = await jpeg(1400, 1000, GPS_EXIF);
  const r = await upload(s, buf, 'front.jpg', 'image/jpeg');
  assert.equal(r.status, 202);
  const { photo_id: pid } = await r.json();
  const rows = await waitUntil(async () => { const a = await rt.store.listActivity({ sid: s.sid, kind: 'photo_upload' }); return a.length ? a : null; });
  const d = rows[0].data;
  assert.equal(d.outcome, 'accepted');
  assert.equal(d.photo_id, pid);
  assert.equal(d.sha256, crypto.createHash('sha256').update(buf).digest('hex'));
  assert.equal(d.real_format, 'jpeg');
  assert.equal(d.has_gps, true);
  assert.equal(d.exif.make, 'TestCam');
  assert.equal(d.name, 'front.jpg');
  assert.ok(d.total_ms >= 0 && d.scan_ms >= 0);
  assert.ok(d.rss_mb > 0);
  assert.ok(Math.abs(rows[0].private.gps.lat - 12.5) < 1e-6, 'GPS is in the private record');
  assert.equal(JSON.stringify(d).includes('77.6'), false);
  const sess = await rt.store.getSession(s.sid);
  assert.equal(sess.photo.upload.sha256, d.sha256);
  assert.equal(sess.photo.upload.gps, undefined);
  assert.equal(JSON.stringify(sess.photo.upload).includes('77.6'), false, 'no coordinates in the session document');
  // the archive happens in the background
  const arch = await waitUntil(async () => { const a = await rt.store.listActivity({ sid: s.sid, kind: 'photo_archive' }); return a.length ? a : null; }, 20000);
  assert.equal(arch[0].data.status, 'ok');
  assert.equal(seen.badSignatures, 0);
  assert.deepEqual(seen.uploads.map((u) => u.fields.type).sort(), ['authenticated', 'upload']);
  const original = seen.uploads.find((u) => u.fields.type === 'authenticated');
  assert.equal(crypto.createHash('sha256').update(original.file).digest('hex'), d.sha256, 'the original file arrived byte for byte');
  const withCloud = await waitUntil(async () => { const x = await rt.store.getSession(s.sid); return x.photo.cloud ? x : null; });
  assert.equal(withCloud.photo.cloud.status, 'ok');
});

test('a refused upload gets a clear answer and leaves a record with the file\'s fingerprint', async () => {
  const s = await newSession();
  const bad = Buffer.from('MZ\x90\x00 definitely not a photo');
  const r = await upload(s, bad, 'invoice.jpg', 'image/jpeg');
  assert.equal(r.status, 415);
  assert.equal((await r.json()).code, 'not_an_image');
  const rows = await waitUntil(async () => { const a = await rt.store.listActivity({ sid: s.sid, kind: 'photo_upload' }); return a.length ? a : null; });
  assert.equal(rows[0].data.outcome, 'rejected');
  assert.equal(rows[0].data.reason, 'not_an_image');
  assert.equal(rows[0].data.sha256, crypto.createHash('sha256').update(bad).digest('hex'));
  assert.equal(rows[0].data.declared_type, 'image/jpeg');
  assert.equal(rows[0].data.name, 'invoice.jpg');
  const sess = await rt.store.getSession(s.sid);
  assert.ok(!sess.photo, 'nothing was started for it');
  // too small (an existing rule) is also on record
  const tiny = await upload(s, await jpeg(100, 100), 'tiny.jpg', 'image/jpeg');
  assert.equal(tiny.status, 422);
  const tinyRows = await waitUntil(async () => { const a = await rt.store.listActivity({ sid: s.sid, kind: 'photo_upload' }); return a.length > 1 ? a : null; });
  assert.ok(tinyRows.some((x) => x.data.reason === 'too_small'));
});

test('memory guard: a busy, nearly full server turns uploads away politely; an idle one accepts them', async () => {
  const s = await newSession();
  const buf = await jpeg(1000, 800);
  await withEnv({ MEMORY_LIMIT_MB: '1', MEMORY_GUARD: '1' }, async () => {
    await waitUntil(() => !rt.heavyBusy(), 30000); // the earlier tests' photo reads must have finished: the guard is about work in flight
    rt.guard.limitMb = 1; // read at start in production; forced here
    const idle = await upload(s, buf, 'a.jpg', 'image/jpeg');
    assert.equal(idle.status, 202, 'nothing running: held-back memory alone does not lock anyone out');
    const busyBefore = rt.heavyBusy;
    rt.heavyBusy = () => true;
    try {
      const r = await upload(s, buf, 'b.jpg', 'image/jpeg');
      assert.equal(r.status, 503);
      assert.equal(r.headers.get('retry-after'), '20');
      assert.equal((await r.json()).code, 'server_busy');
      const rows = await waitUntil(async () => { const a = await rt.store.listActivity({ sid: s.sid, kind: 'upload_shed' }); return a.length ? a : null; });
      assert.ok(rows[0].data.rss_mb > 0);
    } finally { rt.heavyBusy = busyBefore; rt.guard.limitMb = 100000; }
  });
});

test('the upload gate: only as many photos are decoded at once as UPLOAD_CONCURRENCY allows', async () => {
  const gate = rt.uploadGate;
  assert.equal(gate.max, 2);
  assert.equal(gate.active, 0, 'every request released its place');
});
