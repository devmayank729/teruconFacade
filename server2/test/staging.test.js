// The real staging run's guard rails (scripts/staging.mjs). No provider is called: a stand-in BFL object plays the account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { choosePhotos, guardBfl, parseArgs, sessionEstimateUsd } from '../scripts/staging.mjs';
import { env } from '../src/config.js';
import { bflPriceUsd } from '../src/pricing.js';

const P31 = '/v1/flux-3.1-image';
const call = (bfl, tag = 'final abcd1234 modern') => bfl.generate(P31, 'p', [Buffer.from('r')], 'match_input', 'auto', 60, tag, {});

/** A BFL stand-in: a call is "accepted" after `acceptMs` (BFL then reports `credits` through opts.onAccepted) and "ready" `renderMs` later. */
function fakeBfl(credits, { acceptMs = 0, renderMs = 0 } = {}) {
  const state = { calls: 0 };
  return {
    state,
    generate: async (path_, prompt, refs, resolution, aspect, timeout, tag, opts = {}) => {
      if (acceptMs) await new Promise((r) => setTimeout(r, acceptMs));
      opts.onAccepted?.({ cost: credits });
      if (renderMs) await new Promise((r) => setTimeout(r, renderMs));
      state.calls++;
      return Buffer.from('img');
    },
  };
}

test('arguments: the defaults are the user\'s: 5 visitors, a $4.50 cap, a dry run unless --yes', () => {
  const a = parseArgs(['--photos', '/x']);
  assert.deepEqual([a.sessions, a.maxUsd, a.yes, a.more, a.spread], [5, 4.5, false, true, 1]);
  assert.equal(parseArgs(['--yes', '--no-more', '--sessions', '3', '--max-usd', '2']).more, false);
  assert.throws(() => parseArgs(['--sessions', '0']), /at least 1/);
  assert.throws(() => parseArgs(['--max-usd', '0']), /above 0/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
});

test('photos: the named ones in order, else the folder\'s images by name, repeated when there are fewer than visitors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'terucon-staging-photos-'));
  for (const f of ['b.jpg', 'a.png', 'c.webp', 'notes.txt']) fs.writeFileSync(path.join(dir, f), 'x');
  assert.deepEqual(choosePhotos(dir, null, 5), ['a.png', 'b.jpg', 'c.webp', 'a.png', 'b.jpg']);
  assert.deepEqual(choosePhotos(dir, ['c.webp', 'a.png'], 3), ['c.webp', 'a.png', 'c.webp']);
  assert.throws(() => choosePhotos(dir, ['zzz.jpg'], 1), /no photo zzz\.jpg/);
});

test('the estimate of one visitor is the list price of the models in use: 8 ideas and 4 designs', () => {
  const e = sessionEstimateUsd(true);
  assert.equal(e.design, bflPriceUsd(env('BFL_FINAL_PATH'), 'match_input', 3.98), 'the models the settings name, whichever they are');
  assert.ok(Math.abs(e.total - (8 * e.idea + 4 * e.design)) < 1e-9);
  assert.ok(Math.abs(sessionEstimateUsd(false).total - (4 * e.idea + 4 * e.design)) < 1e-9, '--no-more leaves out the second round of ideas');
});

test('the cap counts what BFL reported plus the calls it has not accepted yet at their estimate, and refuses what would pass it', async () => {
  // $0.14 reported per call; the list estimate of a 4 MP design on 3.1 Quality is $0.28. Three calls start together and BFL takes 20 ms to accept:
  // while they wait they count at $0.28 each, so the second already passes $0.5.
  const bfl = fakeBfl(14, { acceptMs: 20 });
  const ledger = guardBfl(bfl, { maxUsd: 0.5 });
  const settled = await Promise.allSettled([call(bfl), call(bfl), call(bfl)]);
  assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
  assert.ok(settled.filter((s) => s.status === 'rejected').every((s) => s.reason.code === 'bfl_rejected' && /cap reached/.test(s.reason.message)));
  assert.equal(ledger.refused, 2);
  assert.equal(ledger.capped, true);
  assert.equal(bfl.state.calls, 1, 'a refused call never reaches BFL');
  assert.ok(Math.abs(ledger.inflight_est) < 1e-9, 'nothing is left counted as in flight');
  // One at a time, accepted at once: 0.14 reported per call; a call goes through while reported + its estimate stays within 0.5
  const b2 = fakeBfl(14);
  const l2 = guardBfl(b2, { maxUsd: 0.5 });
  const results = [];
  for (let i = 0; i < 4; i++) results.push(await call(b2).then(() => 'ok', (e) => e.code));
  assert.deepEqual(results, ['ok', 'ok', 'bfl_rejected', 'bfl_rejected'], '0.14 + 0.14 + the next estimate 0.28 passes 0.5');
  assert.equal(b2.state.calls, 2);
  assert.ok(Math.abs(l2.reported_usd - 0.28) < 1e-9);
});

test('a price surprise stops every further call: the first of a kind that BFL accepts is billed more than 25% above its estimate', async () => {
  const bfl = fakeBfl(70); // $0.70 reported for a call estimated at $0.28 (an idea billed like a design, say)
  const ledger = guardBfl(bfl, { maxUsd: 10 });
  await call(bfl);
  assert.match(ledger.stopped, /more than 25% above/);
  await assert.rejects(() => call(bfl), (e) => e.code === 'bfl_rejected' && /staging stopped/.test(e.message));
  assert.equal(bfl.state.calls, 1);
  // the promotion halves the bill: reported below the list estimate is no surprise; and only the first of each kind is checked
  const ok = fakeBfl(14);
  const l2 = guardBfl(ok, { maxUsd: 10 });
  await call(ok, 'reel abcd1234 modern 000001');
  assert.equal(l2.stopped, null);
});

test('calls are told apart by their tags: ideas, designs and HD copies, per visitor, with BFL\'s reported cost', async () => {
  const bfl = fakeBfl(7);
  const ledger = guardBfl(bfl, { maxUsd: 10 });
  for (const tag of ['reel abcd1234 modern 000001', 'reel abcd1234 modern 000002', 'final abcd1234 modern', 'hd abcd1234 modern', 'final ffff0000 modern']) await call(bfl, tag);
  assert.deepEqual(Object.fromEntries(Object.entries(ledger.kinds).map(([k, v]) => [k, v.accepted])), { idea: 2, design: 2, hd: 1 });
  assert.equal(ledger.bySession.abcd1234.accepted, 4);
  assert.equal(ledger.bySession.ffff0000.accepted, 1);
  assert.ok(Math.abs(ledger.bySession.abcd1234.reported_usd - 0.28) < 1e-9, '4 calls at 7 credits');
  assert.ok(Math.abs(ledger.reported_usd - 0.35) < 1e-9);
});
