// The pieces of the forensic logging and safeguards that need no server: visitor details, the effective brief numbers,
// the memory guard and upload gate, and the heartbeat / boot check that explains a dead process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClientInfo, cleanPageReport, parseUserAgent, visitorIp } from '../src/clientinfo.js';
import { MAX_USER_FLOORS, effectiveFloors, effectiveWidth } from '../src/effective.js';
import { Gate, MemoryGuard, busyError } from '../src/guard.js';
import { Telemetry, diagnose } from '../src/telemetry.js';
import { planHashFor } from '../src/pipeline/finals.js';
import { ctxCacheKey } from '../src/pipeline/common.js';
import { MemoryStore } from '../src/store/memory.js';
import { setLogSink } from '../src/log.js';

const req = (headers = {}, extra = {}) => ({
  get: (n) => headers[String(n).toLowerCase()], socket: { remoteAddress: extra.socket ?? '10.0.0.9' }, ip: extra.ip, id: 'req1',
});
const withEnv = async (vars, fn) => {
  const old = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

// ------------------------------------------------------------------ the visitor's details
test('visitorIp: Cloudflare\'s header beats the proxy chain; the last forwarded address is the fallback', () => {
  assert.deepEqual(visitorIp(req({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7, 162.158.79.30' })), { ip: '203.0.113.7', source: 'cf-connecting-ip' });
  assert.deepEqual(visitorIp(req({ 'x-forwarded-for': '1.2.3.4, 162.158.79.30' })), { ip: '162.158.79.30', source: 'x-forwarded-for-last' });
  assert.deepEqual(visitorIp(req({ 'true-client-ip': '198.51.100.2' })), { ip: '198.51.100.2', source: 'true-client-ip' });
  assert.deepEqual(visitorIp(req({}, { socket: '::ffff:192.0.2.5' })), { ip: '192.0.2.5', source: 'socket' });
  assert.deepEqual(visitorIp(req({ 'x-real': '9.9.9.9', 'cf-connecting-ip': 'not an address' }), {}).source, 'socket', 'a header that is not an address is ignored');
  assert.deepEqual(visitorIp(req({ 'x-my-ip': '198.51.100.99', 'cf-connecting-ip': '203.0.113.7' }), { pinnedHeader: 'X-My-IP' }), { ip: '198.51.100.99', source: 'x-my-ip' });
  assert.equal(visitorIp(req({}, { ip: '5.6.7.8' }), { trustProxy: true }).ip, '5.6.7.8');
});

test('parseUserAgent: browser, system and kind of device; scripted clients are flagged', () => {
  const edge = parseUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.51');
  assert.deepEqual([edge.browser, edge.browser_version, edge.os, edge.device_type, edge.bot], ['Edge', '131', 'Windows', 'desktop', false]);
  const mac = parseUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36');
  assert.deepEqual([mac.browser, mac.os, mac.device_type], ['Chrome', 'macOS', 'desktop']);
  const iphone = parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1');
  assert.deepEqual([iphone.browser, iphone.os, iphone.device_type], ['Safari', 'iOS', 'mobile']);
  const tablet = parseUserAgent('Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36');
  assert.deepEqual([tablet.os, tablet.device_type], ['Android', 'tablet']);
  assert.equal(parseUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36').bot, true);
  assert.equal(parseUserAgent('curl/8.4.0').bot, true);
  assert.equal(parseUserAgent('').browser, 'Other');
});

test('cleanPageReport: keeps the expected shape, drops and caps everything else', () => {
  const r = cleanPageReport({
    tz: 'Asia/Kolkata', tz_offset_min: -330, screen: [1920, 1080], viewport: [1280, 720], dpr: 2, touch_points: 0, langs: ['en-GB', 'hi', 'x'.repeat(100)],
    cores: 8, device_memory_gb: 8, webdriver: false, connection: { type: '4g', downlink_mbps: 9.5, rtt_ms: 50, save_data: false, evil: 'x' },
    landing_path: '/studio?utm_source=ads', referrer: 'https://www.google.com/', utm: { source: 'ads', medium: '<script>alert(1)</script>', bogus: 'x' },
    __proto__: { polluted: true }, extra: 'ignored',
  });
  assert.equal(r.tz, 'Asia/Kolkata');
  assert.deepEqual(r.screen, [1920, 1080]);
  assert.equal(r.langs.length, 3);
  assert.ok(r.langs[2].length <= 16);
  assert.equal(r.connection.evil, undefined);
  assert.equal(r.utm.bogus, undefined);
  assert.ok(!/[<>]/.test(r.utm.medium), 'markup characters are stripped from campaign fields');
  assert.equal(r.extra, undefined);
  assert.equal({}.polluted, undefined);
  assert.equal(cleanPageReport({ tz: 'Not A Zone!!', screen: [1e9, 5], cores: 99999, dpr: -3 }), null, 'junk values leave nothing to store');
  assert.equal(cleanPageReport([1, 2, 3]), null);
  assert.equal(cleanPageReport('x'), null);
});

test('buildClientInfo: the record kept on the session', () => {
  const headers = {
    'cf-connecting-ip': '203.0.113.7', 'cf-ipcountry': 'in', 'x-forwarded-for': '203.0.113.7, 162.158.79.30', 'accept-language': 'en-GB,en;q=0.9,hi;q=0.8',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.51',
    'sec-ch-ua-platform': '"Windows"', origin: 'https://example.test',
  };
  const a = buildClientInfo(req(headers), { signingKey: 'k'.repeat(32), report: { tz: 'Asia/Kolkata', screen: [1920, 1080] } });
  assert.equal(a.ip, '203.0.113.7');
  assert.equal(a.ip_source, 'cf-connecting-ip');
  assert.equal(a.country, 'IN');
  assert.equal(a.lang, 'en-GB');
  assert.deepEqual(a.langs, ['en-GB', 'en', 'hi']);
  assert.equal(a.browser, 'Edge');
  assert.equal(a.forwarded_for, '203.0.113.7, 162.158.79.30');
  assert.equal(a.ch_platform, '"Windows"');
  assert.equal(a.page.tz, 'Asia/Kolkata');
  assert.match(a.device, /^[0-9a-f]{12}$/);
  const b = buildClientInfo(req(headers), { signingKey: 'k'.repeat(32) });
  assert.equal(a.device, b.device, 'the same address and browser give the same device id');
  assert.equal(b.page, undefined);
  const none = buildClientInfo(req({}, { socket: '' }), { signingKey: 'k'.repeat(32) });
  assert.equal(none.ip, null, 'ip is always present, null when unknown');
  assert.ok(Object.values(none).every((v) => v !== '' && !(Array.isArray(v) && !v.length)), 'no empty values are stored');
});

// ------------------------------------------------------------------ the numbers the server really uses
test('effective floors and width: what the server clamps or ignores', () => {
  assert.equal(effectiveFloors({ floors: { value: 69 } }), MAX_USER_FLOORS);
  assert.equal(effectiveFloors({ floors: { value: '7' } }), 7);
  assert.equal(effectiveFloors({ floors: 5 }), 5);
  assert.equal(effectiveFloors({ floors: { value: 0 } }), null);
  assert.equal(effectiveFloors({ floors: { value: 'abc' } }), null);
  assert.equal(effectiveFloors({}), null);
  assert.equal(effectiveFloors(null), null);
  assert.equal(effectiveWidth({ width_m: 14 }), 14);
  assert.equal(effectiveWidth({ width_m: 1000 }), null);
  assert.equal(effectiveWidth({ width_m: 1.5 }), null);
  assert.equal(effectiveWidth({ width_m: 300 }), 300);
  assert.equal(effectiveWidth({ width_m: 2 }), 2);
  assert.equal(effectiveWidth({}), null);
});

test('typing 69 floors or 1000 m does not change the plan hash or the photo context key; a real change does', () => {
  const spec = { slots: { base: 'acp' } };
  const sess = { photo: { photo_id: 'ph_1' } };
  const base = { floors: { value: MAX_USER_FLOORS }, scope: { mode: 'all' } };
  const h = (brief) => planHashFor(spec, brief, sess);
  assert.equal(h({ ...base, floors: { value: 69 }, width_m: 1000 }), h({ ...base, floors: { value: MAX_USER_FLOORS } }), '69 floors and 1000 m are the same as 13 floors and no width');
  assert.equal(h({ ...base, floors: { value: 60 }, width_m: 999999 }), h({ ...base, width_m: 0 }));
  assert.notEqual(h({ ...base, floors: { value: 5 } }), h({ ...base, floors: { value: 6 } }));
  assert.notEqual(h({ ...base, width_m: 14 }), h({ ...base, width_m: 15 }));
  const key = (brief, mask = null) => ctxCacheKey('sid', 'ph_1', brief, mask);
  assert.equal(key({ floors: { value: 69 }, width_m: 1000 }), key({ floors: { value: MAX_USER_FLOORS } }));
  assert.notEqual(key({ floors: { value: 4 } }), key({ floors: { value: 5 } }));
  assert.notEqual(key({ width_m: 14 }), key({ width_m: 20 }));
  assert.notEqual(key({ floors: { value: 4 } }), key({ floors: { value: 4 } }, 'mk_a'), 'a painted mask is part of the key');
});

// ------------------------------------------------------------------ the safeguards
test('Gate: at most N at once, the rest wait, and a wait that is too long becomes a 503 with Retry-After', async () => {
  const gate = new Gate(2, 80);
  const a = await gate.acquire(), b = await gate.acquire();
  assert.equal(gate.active, 2);
  let third = false;
  const waiting = gate.acquire().then((release) => { third = true; return release; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(third, false, 'the third has to wait');
  a();
  const c = await waiting;
  assert.equal(third, true);
  assert.equal(gate.active, 2);
  a(); // releasing twice must not free a second place
  assert.equal(gate.active, 2);
  const late = gate.acquire();
  await assert.rejects(late, (e) => e.status === 503 && e.code === 'server_busy' && e.retryAfterS > 0);
  assert.equal(gate.pending, 0, 'the timed-out waiter is gone');
  b(); c();
  assert.equal(gate.active, 0);
  assert.equal(busyError().status, 503);
});

test('MemoryGuard: sheds only when the process is near its limit AND heavy work is already running', async () => {
  await withEnv({ MEMORY_LIMIT_MB: '1', MEMORY_GUARD: '1', MEMORY_SHED_AT: '0.85' }, () => {
    let busy = false;
    const g = new MemoryGuard({ busy: () => busy });
    assert.equal(g.limitMb, 1);
    assert.ok(g.pressure() > 0.85, 'a node process is far above a 1 MB limit');
    assert.equal(g.shouldShed(), false, 'idle: memory merely held by the process must not lock visitors out');
    busy = true;
    assert.equal(g.shouldShed(), true);
    assert.equal(g.noteShed('a photo'), true);
    assert.equal(g.noteShed('a photo'), false, 'the log line is rate limited');
    assert.equal(g.shedTotal, 2);
    const snap = g.snapshot();
    assert.equal(snap.limit_mb, 1);
    assert.ok(snap.rss_mb > 0 && snap.pressure > 1);
  });
  await withEnv({ MEMORY_LIMIT_MB: '1', MEMORY_GUARD: '0' }, () => {
    assert.equal(new MemoryGuard({ busy: () => true }).shouldShed(), false, 'switched off');
  });
  await withEnv({ MEMORY_LIMIT_MB: '100000', MEMORY_GUARD: '1' }, () => {
    assert.equal(new MemoryGuard({ busy: () => true }).shouldShed(), false, 'plenty of room');
  });
});

// ------------------------------------------------------------------ the black box
function fakeRuntime(store) {
  const vision = { stats: { workers: 1, busy: 0, queued: 0 }, running: () => [] };
  const rt = { store, vision, activeJobs: new Map(), jobs: { running: 0, pending: 0 }, renders: { running: 0, pending: 0 }, uploadGate: { active: 0 }, heavyBusy: () => false };
  return rt;
}

test('an unclean exit is found at the next boot, with what was running; a clean one is not reported', async () => {
  const lines = [];
  setLogSink((l) => lines.push(l));
  try {
    await withEnv({ TELEMETRY: '1', MEMORY_LIMIT_MB: '512', MEMORY_GUARD: '1' }, async () => {
      const store = new MemoryStore();
      const rt1 = fakeRuntime(store);
      const g1 = new MemoryGuard({ busy: () => true });
      const t1 = new Telemetry(rt1, g1);
      assert.equal(await t1.boot(), null, 'nothing before it: nothing to report');
      rt1.activeJobs.set(1, { job: 'photo', sid: 'a'.repeat(32), since: Date.now() / 1000 - 3 });
      rt1.vision.stats = { workers: 1, busy: 1, queued: 0 };
      t1.stage('a'.repeat(32), 'photo:readFloors', { pid: 'ph_x' });
      await t1.flush();
      const run = await store.lastRun('nobody');
      assert.equal(run.clean_exit, false);
      assert.equal(run.stage.name, 'photo:readFloors');
      assert.equal(run.jobs[0].job, 'photo');
      assert.equal(run.jobs[0].sid, 'aaaaaaaa');
      // the process dies here (no stop()): the next one finds it
      const t2 = new Telemetry(fakeRuntime(store), new MemoryGuard());
      const report = await t2.boot();
      assert.ok(report, 'the dead predecessor is reported');
      assert.equal(report.boot_id, t1.bootId);
      assert.equal(report.stage.name, 'photo:readFloors');
      assert.equal(report.jobs[0].job, 'photo');
      assert.ok(lines.some((l) => /died unexpectedly/.test(l) && /photo:readFloors/.test(l)), 'the log says so');
      assert.ok(lines.some((l) => /AUDIT .*"kind":"unclean_exit"/.test(l)), 'and so does an audit line');
      const rows = await store.listActivity({ kind: 'unclean_exit' });
      assert.equal(rows.length, 1);
      // this one leaves properly
      await t2.stop('SIGTERM');
      const t3 = new Telemetry(fakeRuntime(store), new MemoryGuard());
      assert.equal(await t3.boot(), null, 'a deploy (SIGTERM) is not a crash');
    });
  } finally { setLogSink((l) => process.stderr.write(l + '\n')); }
});

test('diagnose: memory close to the limit, or heavy work on most of it, reads as out of memory; an explicit exit reason wins', () => {
  const base = { _id: 'boot_x', started: 100, last_beat: 160, mem: { rss_mb: 480, limit_mb: 512 }, peak_rss_mb: 490, vision: { busy: 1, queued: 0 }, stage: { name: 'photo:readFloors', sid: 'abcd1234' }, jobs: [] };
  assert.equal(diagnose(base, 170).suspected, 'out_of_memory');
  assert.equal(diagnose(base, 170).silent_s, 10);
  assert.equal(diagnose({ ...base, mem: { rss_mb: 400, limit_mb: 2048 }, peak_rss_mb: 410 }, 170).suspected, 'killed_or_crashed', 'plenty of room: not memory');
  assert.equal(diagnose({ ...base, mem: { rss_mb: 380, limit_mb: 512 }, peak_rss_mb: 380, vision: { busy: 0, queued: 0 }, stage: null }, 170).suspected, 'killed_or_crashed', 'idle at 74%: not enough to say');
  assert.equal(diagnose({ ...base, mem: { rss_mb: 380, limit_mb: 512 }, peak_rss_mb: 380 }, 170).suspected, 'out_of_memory', 'heavy work at 74% of the limit');
  assert.equal(diagnose({ ...base, exit_reason: 'uncaught_exception', error: 'TypeError: x' }, 170).suspected, 'uncaught_exception');
});

test('audit never throws, keeps private fields out of the log, and is switched off by TELEMETRY=0', async () => {
  const lines = [];
  setLogSink((l) => lines.push(l));
  try {
    const store = new MemoryStore();
    await withEnv({ TELEMETRY: '1' }, async () => {
      const t = new Telemetry(fakeRuntime(store), new MemoryGuard());
      t.audit('photo_upload', { sid: 'b'.repeat(32), outcome: 'accepted', bytes: 1234 }, { gps: { lat: 12.5, lon: 77.6 } });
      await new Promise((r) => setTimeout(r, 20));
      const logged = lines.filter((l) => /AUDIT/.test(l)).join('\n');
      assert.match(logged, /"sid":"bbbbbbbb"/);
      assert.ok(!/77\.6|gps/.test(logged), 'GPS never reaches the log');
      const rows = await store.listActivity({ sid: 'b'.repeat(32) });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].private.gps.lat, 12.5, 'it is kept in the private part of the record');
      assert.equal(rows[0].data.bytes, 1234);
      const broken = { ...fakeRuntime(store), store: { addActivity: async () => { throw new Error('db down'); } } };
      assert.doesNotThrow(() => new Telemetry(broken, new MemoryGuard()).audit('x', { sid: 'c' }));
    });
    await withEnv({ TELEMETRY: '0' }, async () => {
      const before = (await store.listActivity({})).length;
      new Telemetry(fakeRuntime(store), new MemoryGuard()).audit('photo_upload', { sid: 'd'.repeat(32) });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal((await store.listActivity({})).length, before);
    });
  } finally { setLogSink((l) => process.stderr.write(l + '\n')); }
});

test('briefChange: logs the raw numbers next to the ones the server uses, and only when they changed', async () => {
  const store = new MemoryStore();
  await withEnv({ TELEMETRY: '1' }, async () => {
    const t = new Telemetry(fakeRuntime(store), new MemoryGuard());
    const sid = 'e'.repeat(32);
    t.briefChange(sid, { floors: { value: 4 }, width_m: 14 }, { floors: { value: 69 }, width_m: 1000, height_m: 1000 });
    t.briefChange(sid, { floors: { value: 69 }, width_m: 1000, height_m: 1000 }, { floors: { value: 69 }, width_m: 1000, height_m: 1000, notes: 'x' });
    await new Promise((r) => setTimeout(r, 20));
    const rows = await store.listActivity({ sid, kind: 'brief_change' });
    assert.equal(rows.length, 1, 'the second brief changed no number');
    assert.deepEqual([rows[0].data.floors, rows[0].data.floors_used, rows[0].data.width_m, rows[0].data.width_used_m], [69, MAX_USER_FLOORS, 1000, null]);
  });
});
