// The fallback chain (docs/v3/decisions.md D10): BFL FLUX 3.1 Quality -> WaveSpeed (the same model) -> BFL Klein -> Gemini, the WaveSpeed client against a fake,
// and the flow trace a person reads in the terminal. No network and no paid call: every provider is a fake.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sharp from 'sharp';
import { promptSpecs } from './helpers/prompt-cases.js';
import { startFakeWaveSpeed } from './helpers/fake-wavespeed.js';
import { WaveSpeed, wavespeedResolution } from '../src/providers/wavespeed.js';
import { RenderBroker } from '../src/broker.js';
import { Chain, bflLabel, isBflAccountDown, planChain } from '../src/chain.js';
import { BflTaskOutstanding, BrokerReject, LaneBusy, RenderError } from '../src/errors.js';
import { Trace, clean } from '../src/flow.js';
import { setLogSink } from '../src/log.js';
import { wavespeedPriceUsd } from '../src/pricing.js';
import { renderOnPhoto } from '../src/pipeline/render.js';
import { renderReelFromPhoto } from '../src/pipeline/reel.js';

const photo = fs.readFileSync(new URL('./fixtures/facade4_14m.jpg', import.meta.url));
const ENV_KEYS = ['WAVESPEED_API_KEY', 'WAVESPEED_BASE', 'WAVESPEED_MODEL', 'BFL_BUSY_FALLBACK_S', 'RENDER_CHAIN', 'KLEIN_FALLBACK', 'REEL_KLEIN_FALLBACK', 'FINAL_GEMINI_AFTER_CHECK_FAIL', 'FLOW_LOG', 'REEL_CHECK'];
// These tests are about falling back from BFL to what comes after it, so they run a BFL-first chain. The default order (WaveSpeed
// first, D11) has its own tests in render-defaults.test.js.
process.env.RENDER_CHAIN = 'bfl,wavespeed,klein,gemini';
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const reset = () => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
let ws, lines = [];
before(async () => { ws = await startFakeWaveSpeed({ latencyS: 0.2 }); });
after(async () => { reset(); setLogSink((l) => process.stderr.write(l + '\n')); await ws.close(); });
const capture = () => { lines = []; setLogSink((l) => lines.push(l)); };
const flowLines = () => lines.filter((l) => l.includes('│'));
const wsEnv = () => { Object.assign(process.env, ws.env()); delete process.env.WAVESPEED_MODEL; ws.set({ submitStatus: 0, uploadStatus: 0, failCode: 0, failError: '', emptyOutputs: false }); };

// ------------------------------------------------------------------------------------------------ the WaveSpeed client
test('WaveSpeed: upload, submit FLUX 3.1 edit in quality mode, poll, download; the key goes only to the API', async () => {
  wsEnv();
  const big = await sharp(photo).resize(2448, 1632, { fit: 'fill' }).jpeg().toBuffer(); // 3.995 MP: right at the 4 MP input limit
  const tiny = await sharp(photo).resize(200, 150).jpeg().toBuffer();                    // under the 256 px minimum
  const before_ = { ...ws.stats, inputSizes: ws.stats.inputSizes.length };
  const out = await new WaveSpeed().generate('make it modern', [big, tiny], '4k', 'auto', 30, 'unit');
  assert.ok((await sharp(out).metadata()).width > 0, 'a picture came back');
  assert.deepEqual([ws.stats.uploads - before_.uploads, ws.stats.puts - before_.puts, ws.stats.submissions - before_.submissions], [2, 2, 1]);
  assert.equal(ws.stats.keyLeaks, 0, 'the key is never sent to the upload address or the image address');
  assert.equal(ws.stats.badAuth, 0, 'every API call carried "Authorization: Bearer ..."');
  assert.equal(ws.stats.paths.at(-1), 'black-forest-labs/flux-3.1-image/edit');
  const sent = ws.stats.bodies.at(-1);
  assert.deepEqual([sent.images, sent.resolution, sent.mode, sent.output_format, sent.aspect_ratio], [2, '4k', 'quality', 'jpeg', undefined]);
  const [[w1, h1], [w2, h2]] = ws.stats.inputSizes.slice(before_.inputSizes);
  assert.ok(w1 * h1 <= 3.71e6, `shrunk below 4 MP: ${w1}x${h1}`);
  assert.ok(Math.min(w2, h2) >= 256, `enlarged to the minimum: ${w2}x${h2}`);
});

test('WaveSpeed: with no photo it is text-to-image with an aspect ratio', async () => {
  wsEnv();
  await new WaveSpeed().generate('a modern facade', [], '1k', 'auto', 30);
  assert.equal(ws.stats.paths.at(-1), 'black-forest-labs/flux-3.1-image/text-to-image');
  assert.deepEqual([ws.stats.bodies.at(-1).aspect_ratio, ws.stats.bodies.at(-1).images], ['4:3', undefined]);
});

test('WaveSpeed: size tiers follow the megapixels of its price list, and a 4 MP design costs what BFL charges', () => {
  assert.equal(wavespeedResolution('match_input', 3.98), '4k');
  assert.equal(wavespeedResolution('match_input', 1.0), '1k');
  assert.equal(wavespeedResolution('match_input', 1.9), '2k');
  assert.deepEqual(['1k', '2k', '768sq', undefined].map((r) => wavespeedResolution(r)), ['1k', '4k', '1k', '4k']);
  assert.deepEqual([wavespeedPriceUsd('4k'), wavespeedPriceUsd('1k'), wavespeedPriceUsd('4k', 'fast')], [0.28, 0.03, 0.11]);
});

for (const [name, setup, code, needle] of [
  ['401 is wavespeed_auth', () => ws.set({ uploadStatus: 401 }), 'wavespeed_auth', 'HTTP 401'],
  ['403 at submit is wavespeed_account', () => ws.set({ submitStatus: 403 }), 'wavespeed_account', 'account suspended'],
  ['task code 1407 is wavespeed_credits_empty', () => ws.set({ failCode: 1407, failError: 'insufficient_credits' }), 'wavespeed_credits_empty', 'insufficient_credits'],
  ['task code 1200 is wavespeed_moderated', () => ws.set({ failCode: 1200, failError: 'content moderation' }), 'wavespeed_moderated', 'moderation'],
  ['task code 1402 is wavespeed_rejected', () => ws.set({ failCode: 1402, failError: 'Media Access Failed' }), 'wavespeed_rejected', 'Media Access'],
  ['any other failed task is wavespeed_failed', () => ws.set({ failCode: 1403, failError: 'Task execution failed' }), 'wavespeed_failed', 'execution'],
  ['completed with no output is wavespeed_empty', () => ws.set({ emptyOutputs: true }), 'wavespeed_empty', 'no image'],
]) {
  test(`WaveSpeed errors: ${name}`, async () => {
    wsEnv(); setup();
    await assert.rejects(() => new WaveSpeed().generate('x', [photo], '1k', 'auto', 30), (e) => e instanceof RenderError && e.code === code && e.message.includes(needle), `${code} / ${needle}`);
  });
}

test('WaveSpeed: a 5xx at submit is NOT sent again (a repeat could bill a second task)', async () => {
  wsEnv(); ws.set({ submitStatus: 502 });
  const before_ = ws.stats.submissions;
  await assert.rejects(() => new WaveSpeed().generate('x', [photo], '1k', 'auto', 30), (e) => e.code === 'wavespeed_unavailable');
  assert.equal(ws.stats.submissions - before_, 1);
});

test('WaveSpeed: HTTP 429 in the broker\'s mode is LaneBusy, not a failure', async () => {
  wsEnv(); ws.set({ submitStatus: 429 });
  await assert.rejects(() => new WaveSpeed().generate('x', [photo], '1k', 'auto', 30, '', { busyMode: 'throw' }), (e) => e instanceof LaneBusy && e.retryAfterS === 1);
});

// ------------------------------------------------------------------------------------------------ the chain
const rtOf = (o = {}) => ({
  bfl: { enabled: true, generate: async () => photo, ...(o.bfl || {}) },
  wavespeed: o.wavespeed === null ? undefined : { enabled: true, model: 'black-forest-labs/flux-3.1-image', generate: async () => photo, ...(o.wavespeed || {}) },
  gemini: { enabled: true, imageModel: 'nano-banana', editImage: async () => photo, ...(o.gemini || {}) },
});

test('planChain: the order is BFL, WaveSpeed, Klein, Gemini; a step without its key says why', () => {
  reset();
  const steps = planChain(rtOf({ wavespeed: { enabled: false } }), { kind: 'final', path: '/v1/flux-3.1-image' });
  assert.deepEqual(steps.map((s) => s.id), ['bfl', 'wavespeed', 'klein', 'gemini']);
  assert.deepEqual(steps.map((s) => s.enabled), [true, false, true, true]);
  assert.match(steps[1].why, /WAVESPEED_API_KEY is not set/);
  assert.deepEqual(steps.map((s) => s.label), ['BFL FLUX 3.1 quality', 'WaveSpeed FLUX 3.1 quality', 'BFL Klein', 'Gemini image']);
});

test('planChain: RENDER_CHAIN and the chain option pin steps; an HD download never goes to Gemini; no photo still reaches WaveSpeed', () => {
  reset();
  assert.deepEqual(planChain(rtOf(), { path: '/v1/flux-3.1-image', chain: ['bfl'] }).map((s) => s.id), ['bfl']);
  process.env.RENDER_CHAIN = 'gemini,bfl';
  assert.deepEqual(planChain(rtOf(), { path: '/v1/flux-3.1-image' }).map((s) => s.id), ['gemini', 'bfl']);
  reset();
  assert.deepEqual(planChain(rtOf(), { kind: 'hd', path: '/v1/flux-3.1-image' }).map((s) => s.id), ['bfl', 'wavespeed', 'klein']);
  const text = planChain(rtOf(), { kind: 'reel', path: '/v1/flux-3.1-image', hasRefs: false });
  assert.equal(text.find((s) => s.id === 'wavespeed').enabled, true, 'WaveSpeed has a text-to-image endpoint');
});

test('planChain: Klein is switched off by KLEIN_FALLBACK, by REEL_KLEIN_FALLBACK for ideas only, and is not doubled when it is the first step', () => {
  reset();
  process.env.REEL_KLEIN_FALLBACK = '0';
  assert.equal(planChain(rtOf(), { kind: 'reel', path: '/v1/flux-3.1-image' }).find((s) => s.id === 'klein').enabled, false);
  assert.equal(planChain(rtOf(), { kind: 'final', path: '/v1/flux-3.1-image' }).find((s) => s.id === 'klein').enabled, true);
  reset(); process.env.KLEIN_FALLBACK = '0';
  assert.equal(planChain(rtOf(), { kind: 'final', path: '/v1/flux-3.1-image' }).find((s) => s.id === 'klein').enabled, false);
  reset();
  const dup = planChain(rtOf(), { kind: 'final', path: '/v1/flux-3-image-klein' });
  assert.equal(dup.find((s) => s.id === 'klein').enabled, false);
  assert.match(dup.find((s) => s.id === 'klein').why, /already is Klein/);
});

test('planChain: a runtime with no WaveSpeed client at all (an older caller) just skips it', () => {
  reset();
  const steps = planChain(rtOf({ wavespeed: null }), { path: '/v1/flux-3.1-image' });
  assert.equal(steps.find((s) => s.id === 'wavespeed').enabled, false);
});

test('a BFL failure that takes the whole account out also takes Klein out', () => {
  assert.equal(isBflAccountDown(new RenderError('bfl_credits_empty', 'x')), true);
  assert.equal(isBflAccountDown(new RenderError('bfl_unreachable', 'could not connect')), true);
  assert.equal(isBflAccountDown(new RenderError('bfl_rejected', 'HTTP 403: forbidden')), true);
  assert.equal(isBflAccountDown(new RenderError('bfl_rejected', 'HTTP 422: bad field')), false);
  assert.equal(isBflAccountDown(new BflTaskOutstanding('bfl_unreachable', 'timeout after sending')), false, 'the request may have reached BFL');
  assert.equal(isBflAccountDown(new RenderError('bfl_request_moderated', 'x')), false);
  assert.equal(bflLabel('/v1/flux-3.1-image'), 'BFL FLUX 3.1 quality');
  assert.equal(bflLabel('/v1/flux-3-image'), 'BFL FLUX 3');
});

// ------------------------------------------------------------------------------------------------ a whole render through the chain
const FIN = { ncc: 0.9, got: 'ok', display: photo, full: photo, alphaPng: photo, W: 1000, H: 800 };
function harness({ bfl, ws: wsGen, gemini, finishRender, wsEnabled = true, geminiEnabled = true, bflEnabled = true } = {}) {
  const calls = [];
  const note = (who, fn) => async (...a) => { calls.push(who === 'bfl' ? `bfl${a[0].includes('klein') ? ':klein' : ''}` : who); return fn ? fn(...a) : photo; };
  const { cat } = promptSpecs();
  const rt = {
    catalogue: async () => cat, swatch: async () => null, media: { get: async () => photo },
    bfl: { enabled: bflEnabled, generate: note('bfl', bfl) },
    wavespeed: { enabled: wsEnabled, model: 'black-forest-labs/flux-3.1-image', generate: note('wavespeed', wsGen) },
    gemini: { enabled: geminiEnabled, imageModel: 'nano-banana', editImage: note('gemini', gemini) },
    viaBroker: async (_q, fn) => fn({}),
    vision: { run: async (name) => (name === 'prepareRender'
      ? { W: 1000, H: 800, w: 1000, h: 800, share: 1, canvasJpeg: photo, scope: { mode: 'all' } }
      : name === 'finishRender' ? (finishRender ? finishRender() : FIN) : { display: photo, alphaPng: photo, W: 1000, H: 800 }) },
  };
  const run = (extra = {}) => { const { finals, brief } = promptSpecs(); return renderOnPhoto(rt, { sess: { _id: 'abcdef123456', photo: { photo_id: 'p' } }, inputs: {}, brief, spec: finals.modern, path: '/v1/flux-3.1-image', resolution: '1k', strictChecks: false, tag: 'final abcdef12 modern', subject: 'Modern design', ...extra }); };
  return { rt, calls, run };
}
const down = (code) => async () => { throw new RenderError(code, 'boom'); };

test('BFL credits empty: WaveSpeed draws it, and the trace tells the story line by line', async () => {
  reset(); capture();
  const h = harness({ bfl: down('bfl_credits_empty') });
  const res = await h.run();
  assert.equal(res.preview, false);
  assert.deepEqual(h.calls, ['bfl', 'wavespeed']);
  const t = flowLines().join('\n');
  assert.match(t, /▶ BFL FLUX 3\.1 quality\s+│ sending the photo for "Modern design"/);
  assert.match(t, /✗ BFL FLUX 3\.1 quality\s+│ bfl_credits_empty/);
  assert.match(t, /↪ WaveSpeed FLUX 3\.1 quality\s+│ falling back to WaveSpeed FLUX 3\.1 quality: BFL FLUX 3\.1 quality did not draw it \(bfl_credits_empty\)/);
  assert.match(t, /✔ WaveSpeed FLUX 3\.1 quality\s+│ image received/);
  assert.doesNotMatch(t, /Klein\s+│ (▶|skipped)/, 'WaveSpeed drew it, so Klein is never considered');
  assert.match(t, /■ result\s+│ BFL FLUX 3\.1 quality ✗ bfl_credits_empty → WaveSpeed FLUX 3\.1 quality ✔/);
});

test('BFL timed out and WaveSpeed failed: Klein is tried (a timeout says nothing about the account), then it works', async () => {
  reset(); capture();
  const h = harness({
    bfl: async (path) => { if (!path.includes('klein')) throw new BflTaskOutstanding('bfl_timeout', 'render took too long'); return photo; },
    ws: down('wavespeed_timeout'),
  });
  const res = await h.run();
  assert.equal(res.preview, false);
  assert.deepEqual(h.calls, ['bfl', 'wavespeed', 'bfl:klein']);
  assert.doesNotMatch(flowLines().join('\n'), /▶ Gemini/, 'Gemini is never reached');
});

test('everything but Gemini fails: Gemini draws it; no WaveSpeed key is a one-line skip, not an error', async () => {
  reset(); capture();
  const h = harness({ bfl: down('bfl_credits_empty'), wsEnabled: false });
  const res = await h.run();
  assert.equal(res.preview, false);
  assert.deepEqual(h.calls, ['bfl', 'gemini']);
  const t = flowLines().join('\n');
  assert.match(t, /⊘ WaveSpeed FLUX 3\.1 quality\s+│ skipped: WAVESPEED_API_KEY is not set/);
  assert.match(t, /⊘ BFL Klein\s+│ skipped: the same BFL account already failed/);
  assert.match(t, /✔ Gemini image\s+│ image received/);
});

test('BFL credits empty and WaveSpeed failing too: Klein is skipped (same BFL account), Gemini draws it', async () => {
  reset(); capture();
  const h = harness({ bfl: down('bfl_credits_empty'), ws: down('wavespeed_account') });
  const res = await h.run();
  assert.equal(res.preview, false);
  assert.deepEqual(h.calls, ['bfl', 'wavespeed', 'gemini'], 'Klein would have failed the same way as BFL: it is not called');
  const t = flowLines().join('\n');
  assert.match(t, /⊘ BFL Klein\s+│ skipped: the same BFL account already failed: bfl_credits_empty/);
  assert.match(t, /■ result\s+│ BFL FLUX 3\.1 quality ✗ bfl_credits_empty → WaveSpeed FLUX 3\.1 quality ✗ wavespeed_account → BFL Klein ⊘ [^|]*→ Gemini image ✔/);
});

test('no provider configured at all: the labelled layout draft, and the trace says why', async () => {
  reset(); capture();
  const h = harness({ bflEnabled: false, wsEnabled: false, geminiEnabled: false });
  const res = await h.run();
  assert.equal(res.preview, true);
  assert.deepEqual(h.calls, []);
  const t = flowLines().join('\n');
  assert.match(t, /BFL_API_KEY is not set/);
  assert.match(t, /layout draft is shown/);
});

test('every provider fails: all four are tried in order, then the layout draft', async () => {
  reset(); capture();
  const h = harness({ bfl: down('bfl_timeout'), ws: down('wavespeed_failed'), gemini: down('gemini_empty') });
  const res = await h.run();
  assert.equal(res.preview, true);
  assert.deepEqual(h.calls, ['bfl', 'wavespeed', 'bfl:klein', 'gemini']);
  assert.deepEqual(res.reasons, ['bfl_timeout', 'wavespeed_failed', 'bfl_timeout', 'gemini_empty']);
  assert.match(flowLines().join('\n'), /■ result.*BFL FLUX 3\.1 quality ✗ bfl_timeout.*WaveSpeed FLUX 3\.1 quality ✗ wavespeed_failed.*BFL Klein ✗ bfl_timeout.*Gemini image ✗ gemini_empty/);
});

test('provider errors do not use up maxAttempts: one attempt is enough to reach the last provider', async () => {
  reset();
  const h = harness({ bfl: down('bfl_timeout'), ws: down('wavespeed_failed'), bflEnabled: true });
  const res = await h.run({ maxAttempts: 1 });
  assert.equal(res.preview, false);
  assert.deepEqual(h.calls, ['bfl', 'wavespeed', 'bfl:klein', 'gemini'], 'BFL, WaveSpeed and Klein all failed and none of them used the one attempt; Gemini drew it');
});

test('a picture the check turns down gets the same step once more, and no other provider unless FINAL_GEMINI_AFTER_CHECK_FAIL=1', async () => {
  reset(); capture();
  const drift = () => ({ ...FIN, ncc: 0.1 });
  const h = harness({ finishRender: drift });
  const res = await h.run();
  assert.equal(res.preview, true);
  assert.deepEqual(h.calls, ['bfl', 'bfl'], 'the stricter second try on the same step, nothing on WaveSpeed, Klein or Gemini');
  assert.match(flowLines().join('\n'), /⊘ WaveSpeed FLUX 3\.1 quality\s+│ skipped: the check turned the last picture down/);
  process.env.FINAL_GEMINI_AFTER_CHECK_FAIL = '1';
  const h2 = harness({ finishRender: drift });
  await h2.run();
  assert.deepEqual(h2.calls, ['bfl', 'bfl', 'gemini'], 'the legacy switch allows Gemini after a drifted picture, never another FLUX provider');
  reset();
});

test('a pinned chain never mixes in another provider', async () => {
  reset();
  const h = harness({ bfl: down('bfl_credits_empty') });
  const res = await h.run({ chain: ['bfl'] });
  assert.equal(res.preview, true);
  assert.deepEqual(h.calls, ['bfl']);
});

test('an unreadable picture from one provider moves on to the next', async () => {
  reset();
  let first = true;
  const h = harness({ finishRender: () => { if (first) { first = false; return { badImage: true }; } return FIN; } });
  const res = await h.run();
  assert.equal(res.preview, false);
  assert.deepEqual(h.calls, ['bfl', 'wavespeed']);
});

// ------------------------------------------------------------------------------------------------ BFL busy: WaveSpeed takes over
const realBroker = () => new RenderBroker({ lanes: { bfl: { limit: 4, min: 2 }, wavespeed: { limit: 4, min: 2 }, gemini: { limit: 4, min: 2 } }, maxWaitS: 60 });
const through = (broker, seen) => async ({ g, ...opts }, fn) => { seen?.push(opts); return broker.run(opts, () => fn({ busyMode: 'throw' })); };

test('BFL keeps answering "too many requests": after BFL_BUSY_FALLBACK_S WaveSpeed takes the render over, and Klein is not tried', async () => {
  reset(); capture(); process.env.BFL_BUSY_FALLBACK_S = '2';
  const broker = realBroker();
  const h = harness({ bfl: async () => { throw new LaneBusy(0); } });
  h.rt.viaBroker = through(broker);
  const t = Date.now();
  const res = await h.run();
  broker.close();
  assert.equal(res.preview, false);
  assert.ok(Date.now() - t < 8000, `handed over soon, not after the 20-minute line: ${Date.now() - t} ms`);
  assert.equal(h.calls.at(-1), 'wavespeed');
  assert.ok(h.calls.slice(0, -1).every((c) => c === 'bfl') && h.calls.length >= 2, `only BFL before it, never Klein: ${h.calls}`);
  assert.deepEqual(res.reasons, ['lane_busy']);
  const out = flowLines().join('\n');
  assert.match(out, /⏳ BFL FLUX 3\.1 quality\s+│ bfl answered "too many requests".*WaveSpeed FLUX 3\.1 quality takes over after 2 s/);
  assert.match(out, /✗ BFL FLUX 3\.1 quality\s+│ lane_busy/);
  assert.match(out, /✔ WaveSpeed FLUX 3\.1 quality/);
  reset();
});

test('without WaveSpeed nothing changes: no patience is set, the render stays in BFL\'s line', async () => {
  reset();
  const seen = [];
  const h = harness({ wsEnabled: false });
  const broker = realBroker();
  h.rt.viaBroker = through(broker, seen);
  await h.run();
  broker.close();
  assert.equal(seen[0].lane, 'bfl');
  assert.equal(seen[0].busyPatienceS, undefined);
});

test('which failures end a render: a budget stop always; a busy or full line only when WaveSpeed cannot take over', () => {
  reset();
  const chainOf = (rt) => new Chain(planChain(rt, { path: '/v1/flux-3.1-image' }), new Trace('t'));
  const withWs = chainOf(rtOf()), without = chainOf(rtOf({ wavespeed: { enabled: false } }));
  const bfl = (c) => c.steps[0];
  for (const code of ['lane_busy', 'lane_timeout']) {
    assert.equal(withWs.stops(bfl(withWs), new BrokerReject(code, 'x')), false, `${code} goes on to WaveSpeed`);
    assert.equal(without.stops(bfl(without), new BrokerReject(code, 'x')), true, `${code} stops: Gemini would be a different look just because we were busy`);
  }
  for (const code of ['session_budget', 'broker_closed']) assert.equal(withWs.stops(bfl(withWs), new BrokerReject(code, 'x')), true, code);
  assert.equal(withWs.stops(bfl(withWs), new RenderError('bfl_timeout', 'x')), false, 'a provider error never stops the chain');
  assert.equal(withWs.patience(withWs.steps[1]), null, 'WaveSpeed itself stays in its own line');
  process.env.BFL_BUSY_FALLBACK_S = '0';
  assert.equal(withWs.patience(bfl(withWs)), null, '0 = stay in line, as before');
  reset();
});

// ------------------------------------------------------------------------------------------------ the ideas
test('an idea falls back the same way: BFL fails, WaveSpeed draws it, with the same trace', async () => {
  reset(); capture();
  const { cat, reel, brief } = promptSpecs();
  const calls = [];
  const rt = {
    swatch: async () => null, viaBroker: async (_q, fn) => fn({}),
    bfl: { enabled: true, generate: async (path) => { calls.push(path.includes('klein') ? 'klein' : 'bfl'); throw new RenderError('bfl_rejected', 'HTTP 422: nope'); } },
    wavespeed: { enabled: true, model: 'black-forest-labs/flux-3.1-image', generate: async () => { calls.push('wavespeed'); return photo; } },
    gemini: { enabled: false },
  };
  const out = await renderReelFromPhoto(rt, photo, reel[0].spec, cat, 'abcdef12 modern 0f3a2c', brief, undefined, null, { subject: 'Modern idea' });
  assert.ok(out && out.length > 1000, 'a JPEG');
  assert.deepEqual(calls, ['bfl', 'wavespeed']);
  const t = flowLines().join('\n');
  assert.match(t, /▶ BFL FLUX 3\.1 quality\s+│ sending the photo for "Modern idea"/);
  assert.match(t, /✔ WaveSpeed FLUX 3\.1 quality/);
  assert.match(t, /BFL Klein/, 'Klein is only reached when WaveSpeed fails too');
});

test('an idea: REEL_KLEIN_FALLBACK=0 keeps Klein out, and nothing left means null (the caller falls back to the photo read)', async () => {
  reset(); process.env.REEL_KLEIN_FALLBACK = '0';
  const { cat, reel, brief } = promptSpecs();
  const calls = [];
  const rt = {
    swatch: async () => null, viaBroker: async (_q, fn) => fn({}),
    bfl: { enabled: true, generate: async (path) => { calls.push(path); throw new RenderError('bfl_timeout', 'x'); } },
    wavespeed: { enabled: false }, gemini: { enabled: false },
  };
  assert.equal(await renderReelFromPhoto(rt, photo, reel[0].spec, cat, 'retry', brief), null);
  assert.equal(calls.length, 1);
  reset();
});

// ------------------------------------------------------------------------------------------------ the trace itself
test('the trace: one tag on every line, the road at the end, nothing printed with FLOW_LOG=0', () => {
  reset(); capture();
  const t = new Trace('final abcdef12 modern');
  t.send('BFL FLUX 3.1 quality', 'sending').fail('BFL FLUX 3.1 quality', 'bfl_busy', 'busy').fallback('WaveSpeed FLUX 3.1 quality', 'why').skip('BFL Klein', 'because').ok('WaveSpeed FLUX 3.1 quality', 'done').end('shown');
  const out = flowLines();
  assert.equal(out.length, 6);
  assert.ok(out.every((l) => l.includes('final abcdef12 modern')), 'every line carries the job');
  assert.match(out.at(-1), /BFL FLUX 3\.1 quality ✗ bfl_busy → BFL Klein ⊘ because → WaveSpeed FLUX 3\.1 quality ✔ \| shown/);
  assert.ok(out.every((l) => !l.includes('\x1b')), 'a custom log sink never gets colour codes');
  lines = [];
  process.env.FLOW_LOG = '0';
  t.send('x', 'y').end();
  assert.deepEqual(flowLines(), []);
  reset();
});

test('the trace never prints a key, a token or image data', () => {
  const dirty = `HTTP 422: {"input":"data:image/jpeg;base64,${'A'.repeat(500)}","authorization":"Key abcdefghijklmnopqrstuvwxyz0123456789","x-key":"sk_live_abcdefghijklmnop"} ${'Z'.repeat(300)}`;
  const c = clean(dirty, 400);
  assert.doesNotMatch(c, /AAAAAAAAAA/);
  assert.doesNotMatch(c, /abcdefghijklmnopqrstuvwxyz0123456789/);
  assert.doesNotMatch(c, /sk_live_abcdefghijklmnop/);
  assert.ok(c.length <= 400);
});
