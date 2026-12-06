import test from 'node:test';
import assert from 'node:assert/strict';
import { brokerFromEnv } from '../src/broker.js';
import { BFL } from '../src/providers/bfl.js';
import { VirtualClock } from './helpers/virtual-clock.js';

function setup(warmup = false) {
  const clock = new VirtualClock();
  const broker = brokerFromEnv({
    lanes: { bfl: { limit: warmup ? 3 : 1, min: 1 }, gemini: { limit: 3 } },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    maxWaitS: 0,
  });
  return { clock, broker };
}

test('startup limits only BFL and wakes queued jobs at ten minutes', async () => {
  const { broker, clock } = setup(true);
  const started = [];
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const jobs = ['bfl', 'bfl', 'bfl', 'gemini', 'gemini'].map((lane, item) =>
    broker.run({ lane, item }, () => { started.push(item); return pending; }));
  await clock.advance(599.999);
  assert.deepEqual(started, [0, 3, 4]);
  assert.equal(broker.stats().lanes.bfl.effective_limit, 1);
  await clock.advance(0.001);
  assert.deepEqual(started, [0, 3, 4, 1, 2]);
  assert.equal(broker.stats().lanes.bfl.effective_limit, 3);
  finish(); await Promise.all(jobs);
  broker.close();
});

const run = (broker, bfl) => broker.run({ lane: 'bfl' }, () =>
  bfl.generate('/submit', 'prompt', [], '1k', 'auto', 0, '', { busyMode: 'throw' }));

for (const terminal of ['Ready', 'Error', 'Failed', 'Content Moderated', 'Request Moderated']) {
  test('accepted timeout keeps polling and releases on ' + terminal, async (t) => {
    const { broker, clock } = setup();
    const bfl = new BFL();
    bfl.base = 'http://127.0.0.1';
    let polls = 0;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      if (opts.method === 'POST') return Response.json({ id: 'abc' });
      assert.equal(url, bfl.base + '/v1/get_result?id=abc');
      if (++polls === 1) throw new Error('lost poll');
      return Response.json({ status: polls === 2 ? 'Pending' : terminal });
    });
    await assert.rejects(run(broker, bfl), { code: 'bfl_timeout' });
    let started = false;
    const next = broker.run({ lane: 'bfl' }, () => { started = true; });
    await clock.advance(9.999);
    assert.equal(started, false);
    assert.equal(broker.stats().lanes.bfl.in_flight, 1);
    await clock.advance(0.001);
    await next;
    assert.equal(polls, 3);
    broker.close();
  });
}

for (const mode of ['lost response', 'gateway timeout', 'truncated acknowledgement', 'poll still pending', 'hung poll']) {
  test(mode + ' keeps the slot for at most fifteen minutes', async (t) => {
    const { broker, clock } = setup();
    const bfl = new BFL();
    bfl.base = 'http://127.0.0.1';
    let submissions = 0;
    t.mock.method(globalThis, 'fetch', async (url, opts) => {
      if (opts.method === 'POST') {
        submissions++;
        if (mode === 'lost response') throw new Error(mode);
        if (mode === 'gateway timeout') return new Response(null, { status: 504 });
        if (mode === 'truncated acknowledgement') return new Response('{');
        return Response.json({ id: 'abc' });
      }
      if (mode === 'hung poll') return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
      return Response.json({ status: 'Pending' });
    });
    await assert.rejects(run(broker, bfl));
    let started = false;
    const next = broker.run({ lane: 'bfl' }, () => { started = true; });
    await clock.advance(899.999);
    assert.equal(started, false);
    await clock.advance(0.001);
    await next;
    assert.equal(submissions, 1);
    assert.equal(clock.timers.length, 0);
    broker.close();
  });
}

for (const status of ['Content Moderated', 'Request Moderated']) {
  test('a render refused as ' + status + ' is finished: its slot is free at once', async (t) => {
    const { broker, clock } = setup(); // one BFL slot
    const bfl = new BFL();
    bfl.base = 'http://127.0.0.1';
    t.mock.method(globalThis, 'fetch', async (url, opts) => (opts.method === 'POST' ? Response.json({ id: 'abc' })
      : Response.json({ status, details: { 'Moderation Reasons': ['Protected Content'] } })));
    const refused = broker.run({ lane: 'bfl' }, () => bfl.generate('/submit', 'prompt', [], '1k', 'auto', 5, '', { busyMode: 'throw' }));
    await assert.rejects(refused, { code: 'bfl_' + status.toLowerCase().replaceAll(' ', '_') });
    assert.equal(broker.stats().lanes.bfl.in_flight, 0);
    assert.equal(broker.slotHolds.size, 0);
    let started = false;
    const next = broker.run({ lane: 'bfl' }, () => { started = true; });
    await clock.advance(0);
    assert.ok(started, 'the next render does not wait');
    await next;
    broker.close();
  });
}

test('closing the broker releases a held slot and clears every timer, the startup limit\'s too', async (t) => {
  const { broker, clock } = setup(true);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('lost response'); });
  await assert.rejects(run(broker, new BFL()));
  assert.equal(broker.slotHolds.size, 1);
  assert.ok(clock.timers.length >= 2, 'the startup limit and the fifteen-minute hold');
  broker.close();
  assert.equal(broker.slotHolds.size, 0);
  assert.equal(clock.timers.length, 0);
});

test('a rejected submission releases its slot immediately', async (t) => {
  const { broker } = setup();
  t.mock.method(globalThis, 'fetch', async () => new Response('bad request', { status: 400 }));
  await assert.rejects(run(broker, new BFL()), { code: 'bfl_rejected' });
  assert.equal(broker.stats().lanes.bfl.in_flight, 0);
  broker.close();
});
