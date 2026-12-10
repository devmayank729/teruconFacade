// What the admin panel's API shows of the new records: a visitor's device report, uploads and server log, and the server's own
// restarts (an unexpected one with what it was doing). The records are written through the same store the server uses.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Telemetry } from '../src/telemetry.js';
import { MemoryGuard } from '../src/guard.js';

const TOKEN = 'blackbox-admin-token-0123456789';
const J = { 'content-type': 'application/json' };
const A = { authorization: `Bearer ${TOKEN}` };
let app, base, rt;
const keep = { ...process.env };

before(async () => {
  Object.assign(process.env, {
    SIGNING_KEY: 'blackbox-signing-key-0123456789abcdef', ADMIN_TOKEN: TOKEN, DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-bb-')),
    TERUCON_VISION_THREADS: '1', RATE_LIMIT: '0', TELEMETRY: '1', MEMORY_LIMIT_MB: '512',
  });
  for (const k of ['BFL_API_KEY', 'GEMINI_API_KEY', 'MONGO_URI', 'PERCEPTION_URL', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']) delete process.env[k];
  const { start } = await import('../src/server.js');
  app = await start({ port: 0, settings: false, background: false });
  rt = app.rt;
  base = `http://127.0.0.1:${app.port}`;
});
after(async () => { await app.close(); for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); });

const adminGet = async (p, headers = A) => { const r = await fetch(base + p, { headers }); return { status: r.status, body: await r.json().catch(() => null) }; };
const settle = () => new Promise((r) => setTimeout(r, 50));

test('the visitor detail returns the device report and what was logged for them, newest first; GPS and archive links only for the admin', async () => {
  const s = await (await fetch(base + '/sessions', { method: 'POST', headers: { ...J, 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' }, body: JSON.stringify({ door: 'D2', client: { tz: 'Asia/Kolkata', screen: [390, 844], dpr: 3 } }) })).json();
  const sid = s.session_id;
  rt.telemetry.audit('photo_upload', { sid, outcome: 'accepted', photo_id: 'ph_x', sha256: 'a'.repeat(64), bytes: 1000, name: 'a.jpg', has_gps: true }, { gps: { lat: 12.5, lon: 77.6 } });
  await settle();
  rt.telemetry.audit('photo_archive', { sid, pid: 'ph_x', status: 'ok', clean: { status: 'ok' }, original: { status: 'ok', type: 'authenticated', public_id: 't/x/original' } }, { clean: { url: 'https://res.example.test/upload/x.jpg' }, original: { url: 'https://res.example.test/authenticated/x.jpg' } });
  await settle();
  const r = await adminGet(`/admin/api/users/${sid}`);
  assert.equal(r.status, 200);
  const c = r.body.visitor.client;
  assert.equal(c.ip, '203.0.113.9');
  assert.equal(c.os, 'iOS');
  assert.equal(c.device_type, 'mobile');
  assert.deepEqual(c.page.screen, [390, 844]);
  const kinds = r.body.activity.map((a) => a.kind);
  assert.deepEqual(kinds.slice(0, 2), ['photo_archive', 'photo_upload'], 'newest first');
  assert.ok(kinds.includes('session_start'));
  const up = r.body.activity.find((a) => a.kind === 'photo_upload');
  assert.deepEqual(up.gps, { lat: 12.5, lon: 77.6 });
  assert.equal(up.data.sha256, 'a'.repeat(64));
  assert.equal(JSON.stringify(up.data).includes('77.6'), false, 'the coordinates are a separate field, not mixed into the data');
  const ar = r.body.activity.find((a) => a.kind === 'photo_archive');
  assert.match(ar.archive.clean.url, /upload\/x\.jpg/);
  // nothing without the admin token
  assert.equal((await adminGet(`/admin/api/users/${sid}`, {})).status, 401);
  assert.equal((await adminGet('/admin/api/server', {})).status, 401);
  // and the visitor's own session answer never carries any of it
  const mine = await (await fetch(`${base}/sessions/${sid}`, { headers: { authorization: 'Bearer ' + s.token } })).text();
  assert.ok(!/77\.6|203\.0\.113\.9|sha256|authenticated/.test(mine), 'the visitor sees none of the logging');
});

test('a restart that was not on purpose appears on the overview and on the server page, with what was running', async () => {
  // a previous process: heartbeat written while a photo read was running, then it was killed (no clean exit)
  const dead = { ...rt, activeJobs: new Map([[1, { job: 'photo', sid: 'f'.repeat(32), since: Date.now() / 1000 - 4 }]]), vision: { stats: { workers: 1, busy: 1, queued: 0 }, running: () => ['readFloors'] } };
  const prev = new Telemetry(dead, new MemoryGuard());
  prev.stage('f'.repeat(32), 'photo:readFloors', { pid: 'ph_dead' });
  prev.peak.rss_mb = 505; // the highest it reached before it was killed
  await prev.flush();
  // this process's own start-up check finds it
  const report = await rt.telemetry.boot();
  assert.ok(report, 'the predecessor was reported');
  assert.equal(report.suspected, 'out_of_memory');
  await settle();
  const ov = await adminGet('/admin/api/overview?hours=24');
  assert.equal(ov.status, 200);
  assert.equal(ov.body.server.unclean_exits.length, 1);
  const x = ov.body.server.unclean_exits[0];
  assert.equal(x.suspected, 'out_of_memory');
  assert.equal(x.stage.name, 'photo:readFloors');
  assert.equal(x.jobs[0].job, 'photo');
  assert.equal(ov.body.server.memory.limit_mb, 512);
  assert.equal(ov.body.server.photo_archive, false);
  const sv = await adminGet('/admin/api/server?hours=24');
  assert.equal(sv.status, 200);
  assert.ok(sv.body.runs.length >= 2);
  const deadRun = sv.body.runs.find((r) => r.boot_id === prev.bootId);
  assert.equal(deadRun.clean_exit, false);
  assert.equal(deadRun.verdict, 'out_of_memory');
  assert.ok(sv.body.events.some((e) => e.kind === 'unclean_exit' && e.sid === null));
  const live = sv.body.runs.find((r) => r.boot_id === rt.telemetry.bootId);
  assert.equal(live.verdict, undefined, 'this process is not judged while it is alive');
  // the deep health check carries the same black box (admin only)
  const h = await adminGet('/health?deep=1');
  assert.equal(h.body.black_box.mem.limit_mb, 512);
  assert.equal(h.body.black_box.boot_id, rt.telemetry.bootId);
  assert.equal((await adminGet('/health?deep=1', {})).body.black_box, undefined);
});
