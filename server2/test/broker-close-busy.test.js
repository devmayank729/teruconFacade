import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderBroker, LaneBusy } from '../src/broker.js';

test('a busy response after close rejects instead of leaving a job and timers behind', async () => {
  const broker = new RenderBroker({ lanes: { bfl: { limit: 1 } } });
  let answer;
  const provider = new Promise((_, reject) => { answer = reject; });
  const result = broker.run({ lane: 'bfl', sid: 's' }, () => provider);
  const rejected = assert.rejects(result, (e) => e.code === 'broker_closed');
  broker.close();
  answer(new LaneBusy());
  await rejected;
  assert.equal(broker.stats().lanes.bfl.queued_total, 0);
  assert.equal(broker.stats().lanes.bfl.in_flight, 0);
  assert.equal(broker.pumpTimers.size, 0);
});
