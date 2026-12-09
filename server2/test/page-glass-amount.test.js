// Phase 4 (D4.12): with glass as the only system the walls stay and "Minimal glass" plans no glazing, which left four copies of
// the photo. The page does not offer it then. index.html is one big script of a UI class that needs a browser, so the small methods
// that decide this are cut out of the page source and run against a stand-in `this`; a change to their text fails here, loudly.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
const lines = src.split('\n');
const take = (re, what) => {
  const hit = lines.filter((l) => re.test(l));
  assert.equal(hit.length, 1, `index.html: expected exactly one ${what}, found ${hit.length}`);
  return hit[0].trim();
};
const GLASS_LINE = take(/^const GLASS = \[/, 'GLASS list');
const METHODS = ['glassOnly', 'glassOpts', 'glassAmt', 'keepHolds'].map((m) => take(new RegExp(`^  ${m}\\(\\) \\{`), `${m}() method`));
const page = vm.runInNewContext(`${GLASS_LINE}\n({ ${METHODS.join(',\n')} })`);

/** The page with these systems picked (keys only) and this state. */
const pageWith = (systems, state = {}) => Object.assign(Object.create(page), { state: { glass: null, windows: 'keep', windowsAnswered: false, ...state }, sysList: () => systems.map((key) => ({ key })) });
const keys = (p) => Array.from(p.glassOpts(), (o) => o[0]); // an array of this realm, not the page's

test('glass as the only system: no "Minimal glass", only balanced and maximum', () => {
  assert.deepEqual(keys(pageWith(['glass'])), ['balanced', 'max']);
  assert.ok(!page.glassOpts.call(pageWith(['glass'])).some((o) => /minimal/i.test(o[1])));
});

test('with a wall system too, or nothing picked yet, all three amounts are offered', () => {
  assert.deepEqual(keys(pageWith(['acp', 'glass'])), ['min', 'balanced', 'max']);
  assert.deepEqual(keys(pageWith(['glass', 'aluminium'])), ['min', 'balanced', 'max']);
  assert.deepEqual(keys(pageWith([])), ['min', 'balanced', 'max']);
});

test('a "Minimal" picked before the systems changed to glass only counts as no amount, whatever is picked next', () => {
  assert.equal(pageWith(['glass'], { glass: 'min' }).glassAmt(), null, 'not sent, not shown: the server then lifts a chosen-glass minimum');
  assert.equal(pageWith(['acp', 'glass'], { glass: 'min' }).glassAmt(), 'min', 'with walls the choice stands');
  assert.equal(pageWith(['glass'], { glass: 'max' }).glassAmt(), 'max');
  assert.equal(pageWith(['glass'], { glass: 'balanced' }).glassAmt(), 'balanced');
  assert.equal(pageWith(['glass'], { glass: null }).glassAmt(), null);
});

test('"keep" holds unless glass is the only system (the server draws the glass anyway)', () => {
  assert.equal(pageWith(['acp', 'glass'], { windowsAnswered: true }).keepHolds(), true);
  assert.equal(pageWith(['glass'], { windowsAnswered: true }).keepHolds(), false);
  assert.equal(pageWith(['acp', 'glass'], { windowsAnswered: false }).keepHolds(), false, 'the pre-selected keep is not an answer');
});

test('every read of the amount goes through glassAmt(): the page sends, shows and draws what it offers', () => {
  const reads = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /\b(s|st|state|this\.state)\.glass\b(?!Sub|Pref)/.test(l) && !/^  glassAmt\(\)/.test(l));
  assert.deepEqual(reads.map(([n, l]) => `${n}: ${l.trim().slice(0, 100)}`), [], 'use this.glassAmt() instead');
  assert.ok(src.includes('options: this.glassOpts().map('), 'the guided step offers glassOpts()');
  assert.ok(src.includes('this.seg(this.glassOpts().map('), 'the details step offers glassOpts()');
});
