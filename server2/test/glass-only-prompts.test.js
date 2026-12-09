// A glass-only pick changes the glazing and nothing else: the v3 prompts must not name materials nobody picked (the contemporary
// style's caption names fins or battens, the premium's natural stone). v2 stays byte for byte what it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultCatalogue } from '../src/catalogue.js';
import { planContext, scopedFor } from '../src/requirements.js';
import { planFinals } from '../src/design.js';
import { compileFinalPrompt, compileReelPhotoPrompt } from '../src/prompts.js';
import { STYLE_PRESETS } from '../src/design.js';

const cat = defaultCatalogue();
const BRIEF = { floors: { value: 4 }, scope: { mode: 'floors', floors: [2] }, systems: [{ key: 'glass' }], existing_windows: 'replace', glass: { share: 0.6 }, notes: 'car showroom on the second floor' };
const SCOPE = { mode: 'floors', total: 4, floors: [2], box: [44, 210, 748, 998], keep_boxes: [] };
const sess = { photo: { summary: { floors: 4 } } };
const specs = planFinals(BRIEF, cat, planContext(BRIEF, cat, null, true));
const line = (text, start) => text.split('\n').find((l) => l.startsWith(start)) || '';
const WORDS = /\bfins?\b|\bbattens?\b|\bstone\b|\bentrance\b|\bparapet\b|\btimber\b|\bwood\b|panel joints/i;
const RULE = 'add no fins, battens, louvres, screens, timber or stone';

test('v3, glass only: no design names fins, battens, stone or an entrance in its concept line, and each says nothing else changes', () => {
  for (const [variant, spec] of Object.entries(specs)) {
    const shown = scopedFor(spec, BRIEF, sess, cat);
    assert.equal(shown.keep_walls, true, variant);
    const text = compileFinalPrompt(shown, cat, SCOPE, 0, [], ['people'], BRIEF, { version: 'v3' });
    const concept = line(text, 'Design concept:');
    assert.ok(concept, `${variant}: has a concept line`);
    assert.ok(!WORDS.test(concept), `${variant}: ${concept}`);
    assert.ok(/glazing/i.test(concept), `${variant}: the concept is about the glazing`);
    assert.ok(line(text, 'Rules:').includes(RULE), variant);
    assert.ok(text.includes('Keep the existing wall finish and colour as they are; change only the glazing.'), variant);
    // the whole text: the only place those words appear is the rule that forbids them
    assert.deepEqual(text.split('\n').filter((l) => /\bfins?\b|\bbattens?\b|louvre|\btimber\b|\bstone\b/i.test(l) && !l.startsWith('Rules:')), [], `${variant}: another line names them`);
  }
});

test('v3, glass only: ideas get the same mood and rule', () => {
  for (const [variant, spec] of Object.entries(specs)) {
    const text = compileReelPhotoPrompt(scopedFor(spec, BRIEF, sess, cat), cat, BRIEF, { version: 'v3' });
    assert.ok(!WORDS.test(line(text, 'Design concept:')), `${variant}: ${line(text, 'Design concept:')}`);
    assert.ok(line(text, 'Rules:').includes(RULE), variant);
  }
});

test('v2 is not touched, glass only or not: the style caption stays and no rule is added', () => {
  for (const [variant, spec] of Object.entries(specs)) {
    const shown = scopedFor(spec, BRIEF, sess, cat);
    const design = compileFinalPrompt(shown, cat, SCOPE, 0, [], [], BRIEF, { version: 'v2' });
    const idea = compileReelPhotoPrompt(shown, cat, BRIEF, { version: 'v2' });
    for (const text of [design, idea]) {
      assert.ok(text.includes(STYLE_PRESETS[variant].caption), `${variant}: the style caption is still there`);
      assert.ok(!text.includes(RULE), variant);
    }
  }
});

test('v3, a pick that re-clads the walls keeps the style caption and the rules as they were', () => {
  const brief = { ...BRIEF, systems: [{ key: 'glass' }, { key: 'acp' }] };
  const wall = planFinals(brief, cat, planContext(brief, cat, null, true));
  for (const [variant, spec] of Object.entries(wall)) {
    assert.ok(!spec.keep_walls, variant);
    const text = compileFinalPrompt(scopedFor(spec, brief, sess, cat), cat, SCOPE, 0, [], [], brief, { version: 'v3' });
    assert.ok(!text.includes(RULE), variant);
    assert.ok(text.includes(STYLE_PRESETS[variant].caption), variant);
  }
});
