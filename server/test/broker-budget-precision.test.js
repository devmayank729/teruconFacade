import test from 'node:test';
import assert from 'node:assert/strict';
import { RenderBroker } from '../src/broker.js';

test('an exact budget is accepted despite floating point rounding', async () => {
  const broker = new RenderBroker({ lanes: { bfl: { limit: 1 } }, sessionMaxUsd: 0.3 });
  const run = (estUsd) => broker.run({ lane: 'bfl', sid: 's', estUsd }, async () => 'ok');
  assert.equal(await run(0.1), 'ok');
  assert.equal(await run(0.2), 'ok');
  await assert.rejects(run(0.001), (e) => e.code === 'session_budget');
  broker.close();
});
