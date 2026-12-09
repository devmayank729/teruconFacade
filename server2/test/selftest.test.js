// The offline pipeline check and the full API contract (provider-less), as part of `npm test`.
import test from 'node:test';
import assert from 'node:assert/strict';

test('selftest: perception, brain, compositor, alignment, estimate and the render contract (offline)', async () => {
  const { selftest } = await import('../src/selftest.js');
  assert.equal(await selftest(), 0);
});

test('apitest: the whole API contract and the event stream against this server, plus the hardening checks', async () => {
  const { apitest } = await import('../src/selftest.js');
  assert.equal(await apitest(0), 0);
});
