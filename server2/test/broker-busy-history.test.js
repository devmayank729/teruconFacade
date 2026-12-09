import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderBroker, LaneBusy } from '../src/broker.js';
import { VirtualClock } from './helpers/virtual-clock.js';

test('old busy timestamps are pruned even without a health or admin request', async () => {
  const clock = new VirtualClock();
  const broker = new RenderBroker({ lanes: { bfl: { limit: 1 } }, now: clock.now,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, random: () => 0 });
  async function busyOnce() {
    let calls = 0;
    const result = broker.run({ lane: 'bfl', sid: 's' }, async () => {
      if (++calls === 1) throw new LaneBusy();
      return 'ok';
    });
    await clock.advance(2);
    await result;
  }
  await busyOnce();
  await clock.advance(3601);
  await busyOnce();
  assert.equal(broker.lanes.get('bfl').busyTimes.length, 1);
  broker.close();
});
