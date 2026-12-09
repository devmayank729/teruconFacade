// BFL answers HTTP 402 when the account has no credits: one clear error code, logged once per outage, never retried or resent.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeProviders } from './helpers/fake-providers.js';
import { setLogSink } from '../src/log.js';
import { RenderError } from '../src/errors.js';
import { BFL } from '../src/providers/bfl.js';

const photo = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'facade4_14m.jpg'));
let fake, bfl;
const lines = [];

before(async () => {
  fake = await startFakeProviders({ timeScale: 0.02 });
  Object.assign(process.env, fake.env());
  bfl = new BFL();
  setLogSink((l) => lines.push(l));
});
after(async () => {
  setLogSink((l) => process.stderr.write(l + '\n'));
  await fake.close();
});

const draw = (busyMode) => bfl.generate('/v1/flux-3-image', 'a prompt', [photo], 'match_input', 'auto', 10, 'credits-test', busyMode ? { busyMode } : {});
const credits = () => lines.filter((l) => l.includes('bfl_credits_empty:'));

test('a 402 is the code bfl_credits_empty: not resent, not waited out, counted, and logged once at error level', async () => {
  fake.set({ bflEmpty: true });
  try {
    for (const mode of [undefined, 'throw']) {
      const at = fake.stats.bfl.http402;
      await assert.rejects(draw(mode), (e) => e instanceof RenderError && e.code === 'bfl_credits_empty' && /credits are empty/.test(e.message));
      assert.equal(fake.stats.bfl.http402 - at, 1, 'one request each');
    }
    assert.equal(credits().length, 1, 'once for the outage, not for every render');
    assert.match(credits()[0], / ERROR terucon: bfl_credits_empty: BFL answered HTTP 402 \(insufficient credits\) on \/v1\/flux-3-image \[credits-test\]/);
    const snap = bfl.snapshot();
    assert.equal(snap.failed.bfl_credits_empty, 2);
    assert.equal(snap.http4xx, 2);
    assert.equal(snap.busy_giveups, 0);
    assert.ok(!lines.join('\n').includes(process.env.BFL_API_KEY || '\u0000'), 'the key is never logged');
  } finally { fake.set({ bflEmpty: false }); }
});

test('after a top-up the next outage is logged again', async () => {
  assert.ok((await draw()).length > 1000, 'a render works again');
  fake.set({ bflEmpty: true });
  try { await assert.rejects(draw(), { code: 'bfl_credits_empty' }); } finally { fake.set({ bflEmpty: false }); }
  assert.equal(credits().length, 2);
});
