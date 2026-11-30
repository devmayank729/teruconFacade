import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

const calls = { token: 0, gemini: [], bfl: [], polls: 0 };
let server, base, geminiPlan = {};

const readBody = (req) => new Promise((r) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
const send = (res, status, obj, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); };

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const body = await readBody(req);
    if (url.pathname === '/token') {
      calls.token++;
      const form = new URLSearchParams(body.toString());
      const [h, p, s] = form.get('assertion').split('.');
      const ok = crypto.createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'));
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      if (!ok || claims.iss !== 'sa@proj.iam.gserviceaccount.com' || !/cloud-platform/.test(claims.scope)) return send(res, 400, { error: 'bad jwt' });
      return send(res, 200, { access_token: `tok-${calls.token}`, expires_in: 3600 });
    }
    if (url.pathname.includes(':generateContent')) {
      const model = url.pathname.split('/models/')[1].split(':')[0];
      calls.gemini.push({ model, auth: req.headers.authorization, body: JSON.parse(body.toString()) });
      const plan = (geminiPlan[model] || []).shift() ?? 'ok';
      if (plan === 404) return send(res, 404, { error: { message: 'model not found' } });
      if (plan === 400) return send(res, 400, { error: { message: 'Bad request: invalid argument' } });
      if (plan === 429) return send(res, 429, { error: 'slow down' });
      if (plan === 401) return send(res, 401, { error: 'expired' });
      const text = model.startsWith('img') ? undefined : JSON.stringify({ is_building_exterior: true, floors: 99, floors_confidence: 0.9, issues: [] });
      const parts = text ? [{ text }] : [{ text: 'here' }, { inlineData: { mimeType: 'image/png', data: Buffer.from('PNGDATA').toString('base64') } }];
      return send(res, 200, { candidates: [{ content: { parts } }] });
    }
    if (url.pathname.startsWith('/v1/') && req.method === 'POST') {
      const b = JSON.parse(body.toString());
      calls.bfl.push({ path: url.pathname, key: req.headers['x-key'], body: b });
      const n = calls.bfl.filter((c) => c.path === url.pathname).length;
      if (url.pathname === '/v1/busy' && n < 3) return send(res, 429, { error: 'busy' }, { 'retry-after': '0' });
      if (url.pathname === '/v1/strict' && 'grounding' in b) return send(res, 422, { detail: [{ type: 'extra_forbidden', loc: ['body', 'grounding'], msg: 'no' }] });
      if (url.pathname === '/v1/reject') return send(res, 400, { error: 'nope' });
      return send(res, 200, { id: 'job1', polling_url: `${base}/poll/job1` });
    }
    if (url.pathname === '/poll/job1') {
      calls.polls++;
      if (req.headers['x-key'] !== 'bfl-key') return send(res, 403, {});
      return calls.polls < 2 ? send(res, 200, { status: 'Pending' }) : send(res, 200, { status: 'Ready', result: { sample: `${base}/img/1.jpg` } });
    }
    if (url.pathname === '/img/1.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(Buffer.from('JPEGBYTES')); }
    send(res, 404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({ type: 'service_account', project_id: 'proj', private_key: pem, client_email: 'sa@proj.iam.gserviceaccount.com', token_uri: `${base}/token` });
  process.env.VERTEX_BASE = base;
  process.env.BFL_BASE = base;
  process.env.BFL_API_KEY = 'bfl-key';
  process.env.GEMINI_TEXT_MODEL = 'txt-missing,txt-ok';
  process.env.GEMINI_IMAGE_MODEL = 'img-ok';
});
after(() => server.close());

test('service account parsing accepts raw, quoted, double-encoded and base64 forms, and rejects junk', async () => {
  const { parseServiceAccount } = await import('../src/providers/gemini.js');
  const info = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const raw = JSON.stringify(info);
  assert.equal(parseServiceAccount(raw).project_id, 'proj');
  assert.equal(parseServiceAccount(`'${raw}'`).project_id, 'proj');
  assert.equal(parseServiceAccount(JSON.stringify(raw)).project_id, 'proj');
  assert.equal(parseServiceAccount(Buffer.from(raw).toString('base64')).project_id, 'proj');
  assert.equal(parseServiceAccount(raw.replaceAll('\n', '\\n')).private_key.includes('\n'), true);
  assert.equal(parseServiceAccount('{"type":"authorized_user"}'), null);
  assert.equal(parseServiceAccount('hello'), null);
  assert.equal(parseServiceAccount(''), null);
});

test('Gemini: vertex mode, signed JWT, model fallthrough on 404, remembered model, 429 retry, 401 refresh, floors clamp', async () => {
  const { Gemini, _resetGeminiCaches } = await import('../src/providers/gemini.js');
  _resetGeminiCaches();
  const g = new Gemini();
  assert.equal(g.enabled, true);
  assert.match(g.mode, /^vertex \(proj, global, sa@proj\.iam\.gserviceaccount\.com\)$/);
  geminiPlan = { 'txt-missing': [404], 'txt-ok': [429, 401] };
  const t0 = calls.token;
  const facts = await g.sceneFacts(Buffer.from([0xff, 0xd8, 0xff]));
  assert.equal(facts.floors, 60, 'floors clamped to 60');
  assert.equal(facts.is_building_exterior, true);
  const seq = calls.gemini.map((c) => c.model);
  assert.deepEqual(seq.slice(-4), ['txt-missing', 'txt-ok', 'txt-ok', 'txt-ok']);
  assert.ok(calls.token - t0 >= 2, 'a 401 forces a token refresh');
  assert.ok(calls.gemini.at(-1).auth.startsWith('Bearer tok-'));
  const before = calls.gemini.length;
  await g.sceneFacts(Buffer.from([0xff, 0xd8, 0xff]));
  assert.equal(calls.gemini[before].model, 'txt-ok', 'the model that worked is tried first next time');
  const body = calls.gemini.at(-1).body;
  assert.equal(body.generationConfig.responseMimeType, 'application/json');
  assert.equal(body.contents[0].parts[0].inlineData.mimeType, 'image/jpeg');
  const img = await g.editImage('make it nicer', [Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2])]);
  assert.equal(img.toString(), 'PNGDATA');
  assert.equal(calls.gemini.at(-1).body.contents[0].parts[0].inlineData.mimeType, 'image/png');
});

test('Gemini: all candidate models missing returns null; bad JSON answers return null', async () => {
  const { Gemini, _resetGeminiCaches } = await import('../src/providers/gemini.js');
  _resetGeminiCaches();
  const g = new Gemini();
  geminiPlan = { 'txt-missing': [404], 'txt-ok': [404] };
  assert.equal(await g.askJson('x', [], { type: 'OBJECT' }), null);
});

test('Gemini scene facts: the storey list is asked for first; if that request is refused, the flat question still answers', async () => {
  const { Gemini, _resetGeminiCaches } = await import('../src/providers/gemini.js');
  _resetGeminiCaches();
  const g = new Gemini();
  geminiPlan = { 'txt-missing': [404, 404], 'txt-ok': [400] };
  const before = calls.gemini.length;
  const facts = await g.sceneFacts(Buffer.from([0xff, 0xd8, 0xff]));
  const sent = calls.gemini.slice(before).filter((c) => c.model === 'txt-ok').map((c) => c.body.generationConfig.responseSchema);
  assert.equal(sent.length, 2, 'the refused storey schema, then the flat one');
  assert.ok('storeys' in sent[0].properties && sent[0].propertyOrdering[1] === 'storeys', 'storeys are listed before the count');
  assert.ok(!('storeys' in sent[1].properties));
  assert.equal(facts.is_building_exterior, true, 'the early building check survives');
  assert.equal(facts.floors, 60);
});

test('BFL: busy answers are retried, 422 extra_forbidden fields are dropped and remembered, result is downloaded', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  const b = new BFL();
  calls.polls = 0;
  const img = await b.generate('/v1/busy', 'a prompt', [Buffer.from('ref')], 'match_input', 'auto', 20, 'unit');
  assert.equal(img.toString(), 'JPEGBYTES');
  assert.equal(calls.bfl.filter((c) => c.path === '/v1/busy').length, 3, 'two busy answers then success');
  assert.equal(calls.bfl.at(-1).key, 'bfl-key');
  calls.polls = 0;
  await b.generate('/v1/strict', 'p', [Buffer.from('r')], 'match_input', 'auto', 20);
  const strict = calls.bfl.filter((c) => c.path === '/v1/strict');
  assert.equal(strict.length, 2);
  assert.ok('grounding' in strict[0].body && !('grounding' in strict[1].body));
  calls.polls = 0;
  await b.generate('/v1/strict', 'p', [Buffer.from('r')], 'match_input', 'auto', 20);
  assert.equal(calls.bfl.filter((c) => c.path === '/v1/strict').length, 3, 'the refusal is remembered: one request, not two');
  assert.ok(!('grounding' in calls.bfl.at(-1).body));
});

test('BFL: known-refused fields are dropped up front, klein drops resolution for match_input, errors are typed', async () => {
  const { BFL, RenderError } = await import('../src/providers/bfl.js');
  const b = new BFL();
  calls.polls = 0;
  await b.generate('/v1/flux-3-image', 'p', [Buffer.from('r')], 'match_input', 'auto', 20);
  const first = calls.bfl.at(-1).body;
  assert.ok(!('output_format' in first) && first.resolution === 'match_input' && first.images.length === 1);
  calls.polls = 0;
  await b.generate('/v1/flux-3-image-klein', 'p', [Buffer.from('r')], 'match_input', 'auto', 20);
  const klein = calls.bfl.at(-1).body;
  assert.ok(!('resolution' in klein) && !('grounding' in klein));
  await assert.rejects(b.generate('/v1/reject', 'p', [], '1k'), (e) => e instanceof RenderError && e.code === 'bfl_rejected');
  assert.equal(BFL.knownRefused('/v1/other').size, 0);
});

test('BFL: the API key is never sent to a polling URL on a foreign host', async () => {
  const { BFL } = await import('../src/providers/bfl.js');
  const b = new BFL();
  assert.equal(b.trustedHost(`${base}/poll/x`), true);
  assert.equal(b.trustedHost('http://evil.example.com/poll'), false);
  assert.equal(b.trustedHost('https://evil-bfl.ai.example.com/x'), false);
  const real = new BFL();
  real.base = 'https://api.bfl.ai';
  assert.equal(real.trustedHost('https://api.eu1.bfl.ai/v1/get_result?id=1'), true);
  assert.equal(real.trustedHost('http://api.bfl.ai/v1/get_result'), false, 'no downgrade to http');
});
