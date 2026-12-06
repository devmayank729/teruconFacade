import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderBroker, LaneBusy } from '../src/broker.js';
import { VirtualClock } from './helpers/virtual-clock.js';

test('429 retries respect long provider hints and the one-second minimum', async () => {
  for (const hint of [0, 100]) {
    const clock = new VirtualClock();
    const broker = new RenderBroker({ lanes: { bfl: { limit: 1 } }, now: clock.now,
      setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, random: () => 0 });
    const picks = [];
    broker.on('pick', () => picks.push(clock.now()));
    let attempts = 0;
    const result = broker.run({ lane: 'bfl', sid: 's' }, async () => {
      if (++attempts === 1) throw new LaneBusy(hint);
      return 'ok';
    });
    await clock.advance(0);
    const minimum = hint || 1;
    await clock.advance(minimum - 0.01);
    assert.equal(attempts, 1);
    await clock.advance(1);
    assert.equal(await result, 'ok');
    assert.ok(picks[1] - picks[0] >= minimum);
    broker.close();
  }
});
