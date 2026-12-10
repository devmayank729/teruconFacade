// A building has at most 13 floors in the studio (ground floor included), in every door. The page enforces it where a count is set
// (the stepper, a typed number, the quick chips, a photo read, a resumed draft); the server caps the confirmed count in the brief.
// index.html is one big script of a UI class that needs a browser, so the small pieces that decide this are cut out of the page
// source and run against a stand-in `this`; a change to their text fails here, loudly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { MAX_USER_FLOORS } from '../src/vision/render.js';

const src = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
const lines = src.split('\n');
const take = (re, what) => {
  const hit = lines.filter((l) => re.test(l));
  assert.equal(hit.length, 1, `index.html: expected exactly one ${what}, found ${hit.length}`);
  return hit[0].trim();
};
const page = vm.runInNewContext(`${take(/^const clamp = /, 'clamp helper')}\n${take(/^const MAX_FLOORS = /, 'MAX_FLOORS')}\n({ MAX_FLOORS, setFloors: ${take(/^ {2}setFloors\(n\) \{/, 'setFloors() method').replace(/^setFloors/, 'function')} })`);

/** A stand-in page whose setState applies an updater to a state, like the real one. */
const pageWith = (state) => {
  const p = Object.assign(Object.create(page), { state: { floors: 4, floorsTouched: false, owned: [], ...state } });
  p.setState = (u) => { p.state = { ...p.state, ...(typeof u === 'function' ? u(p.state) : u) }; };
  return p;
};
const set = (n, state) => { const p = pageWith(state); page.setFloors.call(p, n); return p.state; };

test('13 floors is the most the page accepts, and the server agrees', () => {
  assert.equal(page.MAX_FLOORS, 13);
  assert.equal(MAX_USER_FLOORS, page.MAX_FLOORS, 'render.js MAX_USER_FLOORS and the page MAX_FLOORS are one rule');
});

test('setFloors: anything above 13 becomes 13, anything below 1 or not a number becomes 1', () => {
  assert.equal(set(13).floors, 13);
  assert.equal(set(14).floors, 13);
  assert.equal(set(60).floors, 13);
  assert.equal(set(100000).floors, 13);
  assert.equal(set(0).floors, 1);
  assert.equal(set(-5).floors, 1);
  assert.equal(set('abc').floors, 1);
  assert.equal(set('7').floors, 7);
  assert.equal(set(12.6).floors, 13, 'rounds first, then caps');
  assert.equal(set(40).floorsTouched, true, 'a typed count counts as the user confirming it');
});

test('setFloors drops picked floors that no longer exist', () => {
  assert.deepEqual(set(13, { owned: [0, 5, 12] }).owned, [0, 5, 12]);
  assert.deepEqual(set(40, { owned: [0, 5, 12] }).owned, [0, 5, 12], 'capped to 13 first, so floor 12 (the 13th) stays');
  assert.deepEqual(set(3, { owned: [0, 1, 2, 5, 12] }).owned, [0, 1, 2]);
});

test('no other path can set more: a photo read and a resumed draft are capped, and no 60 is left in the page', () => {
  assert.ok(src.includes('clamp(d.floors, 1, MAX_FLOORS)'), 'photo_read applies the cap');
  assert.ok(src.includes('const fl = clamp(Math.round(+d.floors || 1), 1, MAX_FLOORS)'), 'resumeDraft applies the cap');
  const stale = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /clamp\([^)]*floors[^)]*,\s*1,\s*60\)|\(1[–-]60\)/.test(l));
  assert.deepEqual(stale.map(([n, l]) => `${n}: ${l.trim().slice(0, 100)}`), [], 'a floor limit of 60 is left in the page');
  assert.ok(src.includes('count is off (1–13)'), 'the expert step names the real limit');
});

test('every quick-pick chip is within the cap', () => {
  const m = /q = \[([\d,\s]+)\], pr = s\.photoRead/.exec(src);
  assert.ok(m, 'the stepper quick-pick list was not found');
  for (const n of m[1].split(',').map(Number)) assert.ok(n >= 1 && n <= page.MAX_FLOORS, `chip ${n}`);
});
