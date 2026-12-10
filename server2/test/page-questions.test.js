// The question flow (the user's requests of 2026-12-10): no "Purpose" question in doors 1 and 2, no idea pictures between the
// questions (they wait for the results screen), and the "erase from the photo" and "avoid" questions coloured red with a ✕ so they
// are not read as "do you want parking?". index.html's script is run with stand-ins for the browser, as in page-our-choice.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../site/index.html', import.meta.url), 'utf8');
const script = html.match(/<script type="text\/x-dc" data-dc-script[^>]*>\n([\s\S]*?)<\/script>/)[1];

const context = vm.createContext({
  window: { innerWidth: 1440, innerHeight: 900, scrollTo() {} },
  document: { querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, body: { style: {} } },
  location: { hostname: 'localhost', search: '?mock=1', protocol: 'http:', origin: 'http://localhost' },
  navigator: { maxTouchPoints: 0 }, localStorage: { getItem: () => null, setItem() {} },
  console, setTimeout, clearTimeout, URL, Math, JSON, Date,
  DCLogic: class {
    constructor(props) { this.props = props; }
    setState(u) { Object.assign(this.state, typeof u === 'function' ? u(this.state) : u); }
  },
});
const Page = vm.runInContext(`${script}\n;Component`, context);

const STYLES = ['modern', 'contemporary', 'minimalist', 'premium'];
const idea = (style) => ({ id: `r-${style}`, label: `Idea ${style}`, summary: '', style, styleLabel: style, swatches: [], url: `idea-${style}.jpg`, status: 'ready', reaction: null, preview: false });

/** The page on step `k` of `door`, with a photo in and four ideas already drawn. */
function at(door, k, state = {}) {
  const page = new Page({});
  page.later = () => 0;
  Object.assign(page.state, { door, photo: { url: 'photo.jpg', w: 1600, h: 1200, name: 'house.jpg' }, photoState: 'done', reel: STYLES.map(idea), sessionId: 'sid', ...state });
  page.state.step = page.steps().findIndex((x) => x.k === k);
  assert.ok(page.state.step >= 0, `${door} has a step ${k}`);
  return page;
}
const blocks = (page) => Array.from(page.renderVals().blocks);
const keys = (page) => blocks(page).map((b) => b.key);

test('doors 1 and 2 no longer ask the purpose (villa, showroom…): the building type alone lets the visitor continue', () => {
  for (const [door, k] of [['guided', 'start2'], ['inspo', 'start1']]) {
    const page = at(door, k, { btype: 'residential' });
    assert.ok(!keys(page).includes('bsub'), `${door}: no purpose chips`);
    assert.deepEqual(Array.from(page.canNext()), [true, '']);
    assert.ok(!blocks(page).some((b) => /purpose/i.test(`${b.part} ${b.title} ${b.help}`)), `${door}: the word "purpose" is gone`);
    assert.doesNotMatch(page.steps()[page.state.step].sub, /purpose/i);
    page.state.btype = null;
    assert.equal(page.canNext()[0], false);
    // the brief still says which type; the subtype is simply empty, which the server reads as the type alone (nicheFor)
    page.state.btype = 'retail';
    assert.deepEqual(JSON.parse(JSON.stringify(page.brief().purpose)), { type: 'retail', subtype: null });
  }
});

test('door 3 (expert) keeps its subtype question and still needs it', () => {
  const page = at('expert', 'start3', { btype: 'residential' });
  assert.ok(keys(page).includes('bsub'));
  assert.equal(page.canNext()[0], false);
  page.state.bsub = 'Villa';
  assert.equal(page.canNext()[0], true);
});

test('the four idea pictures are not shown under the photo or on any later step: only the results screen shows them', () => {
  for (const [door, steps] of [['guided', ['photo2', 'scope2', 'last2', 'review']], ['inspo', ['photo1', 'last1', 'review']], ['expert', ['photo3', 'brief3', 'review']]]) {
    for (const k of steps) assert.ok(!blocks(at(door, k)).some((b) => b.isReel), `${door} ${k}: no idea pictures`);
  }
  // the last step no longer talks about picks it does not show
  for (const [door, k] of [['guided', 'last2'], ['inspo', 'last1'], ['expert', 'brief3']]) {
    const st = at(door, k).steps().find((x) => x.k === k);
    assert.doesNotMatch(`${st.name} ${st.t} ${st.em} ${st.sub}`, /feel right|your picks|reactions|first ideas|heart/i, `${door} ${k}`);
  }
  // results: the ideas stand in on the design cards as "Our recommendation" while the visitor's own designs are drawn
  const res = at('guided', 'review', { finals: Object.fromEntries(STYLES.map((s) => [s, { status: 'rendering', url: '' }])), done: true });
  res.state.step = res.steps().length;
  const v = res.renderVals();
  assert.deepEqual(Array.from(v.res.vars, (c) => c.isOurs), [true, true, true, true]);
  assert.equal(v.res.progLabel, 'Your preferences are being processed');
  assert.match(v.res.progNote, /^Here is our recommendation meanwhile\./);
});

test('"Anything to erase from your photo?" is its own red question: ✕ on every chip, verb-first labels, red when picked', () => {
  for (const [door, k] of [['guided', 'scope2'], ['inspo', 'scope1'], ['expert', 'scope3']]) {
    const page = at(door, k);
    const b = blocks(page).find((x) => x.key === 'remove');
    assert.ok(b, `${door}: has the erase question`);
    assert.equal(b.first, true, 'its own heading, not a sub-part of "Which floors are we redesigning?"');
    assert.equal(b.title, 'Anything to erase from your photo?');
    assert.equal(b.tone, 'neg');
    assert.equal(b.tag, 'Erase from photo');
    assert.equal(b.isNeg, true);
    assert.notEqual(b.secBg, 'transparent');
    assert.deepEqual(Array.from(b.options, (o) => o.label), ['Erase overhead wires & poles', 'Erase parked vehicles', 'Erase people']);
    assert.ok(Array.from(b.options).every((o) => o.hasX), 'the ✕ shows on every chip, picked or not');
    b.options[1].onClick();
    const again = blocks(page).find((x) => x.key === 'remove');
    assert.deepEqual(Array.from(page.state.remove), ['vehicles']);
    assert.equal(again.options[1].on, true);
    assert.equal(again.options[1].bg, '#A8372B', 'picked = red, not the brown of a positive pick');
    assert.equal(again.options[0].bg, 'rgba(255,255,255,.7)');
  }
  // the brief is unchanged: the server still receives the plain keys
  const page = at('guided', 'scope2', { remove: ['people', 'vehicles'] });
  assert.deepEqual(Array.from(page.brief().remove), ['people', 'vehicles']);
});

test('"Anything you want us to avoid?" uses the same red tone; positive questions keep the brown tone', () => {
  const page = at('guided', 'last2');
  const avoid = blocks(page).find((x) => x.key === 'avoid');
  assert.equal(avoid.tone, 'neg');
  assert.ok(Array.from(avoid.options).every((o) => o.hasX));
  const scope = blocks(at('guided', 'scope2')).find((x) => x.key === 'treat');
  assert.equal(scope.tone, '');
  assert.equal(scope.secBg, 'transparent');
});

test('every answerable question is marked for the scroll-to-next behaviour; notes and summaries are not', () => {
  const b = blocks(at('guided', 'review'));
  assert.equal(b.find((x) => x.key === 'review').ask, 'no');
  assert.equal(b.find((x) => x.key === 'guard').ask, 'no');
  assert.equal(b.find((x) => x.key === 'disclaimer').ask, 'yes');
  const s = blocks(at('guided', 'scope2'));
  assert.ok(s.filter((x) => ['scope', 'remove', 'treat'].includes(x.key)).every((x) => x.ask === 'yes'));
});

test('a tap the page did not get from the visitor, or a tap outside the questions, never moves the page', () => {
  const page = at('guided', 'scope2');
  let timers = 0;
  page.later = () => { timers += 1; return 0; };
  page.afterAnswer({ isTrusted: false, target: { closest: () => ({ closest: () => ({ id: 'q-treat', querySelectorAll: () => [] }) }) } });
  page.afterAnswer({ isTrusted: true, target: { closest: () => null } });
  page.afterAnswer({ isTrusted: true, target: { closest: () => ({ closest: () => null }) } });
  assert.equal(timers, 0);
});

test('the sign line on the results screen: "adding your sign" while the image model works, then where it went or why not', () => {
  const page = at('guided', 'review', { signOn: true, signText: 'Arvin Residency', signPlace: 'auto' });
  const all = (sign) => Object.fromEntries(STYLES.map((k) => [k, { status: 'ready', sign }]));
  page.state.finals = all({ hash: null, pending: true, applied: false, reason: null });
  assert.match(page.signStatus(), /^Adding your sign to all four designs\. It takes about half a minute/);
  page.state.finals = { ...all({ hash: 'h', applied: true, place: 'front' }), premium: { status: 'ready', sign: { hash: null, pending: true } } };
  assert.match(page.signStatus(), /^Adding your sign to Premium\./);
  page.state.finals = { ...all({ hash: 'h', applied: true, place: 'front' }), premium: { status: 'ready', sign: { hash: 'h', applied: false, reason: 'ai_check_failed' } } };
  const t = page.signStatus();
  assert.match(t, /^On 3 of 4 designs/);
  assert.match(t, /Premium: no sign, because our check found the letters or their angle were not right/);
  for (const reason of ['ai_failed', 'sign_limit', 'budget', 'busy', 'sign_off']) {
    page.state.finals = all({ hash: 'h', applied: false, reason });
    assert.doesNotMatch(page.signStatus(), /it could not be placed/, reason);
  }
});

test('"Try the sign again": offered only for a sign another attempt may fix; it raises the retry counter the brief sends', () => {
  const page = at('guided', 'review', { signOn: true, signText: 'Arvin Residency', signPlace: 'auto', signDirty: false });
  let sent = 0;
  page.syncBrief = () => { sent++; }; page.toast = () => {};
  const all = (sign) => Object.fromEntries(STYLES.map((k) => [k, { status: 'ready', sign }]));
  const btn = () => page.signB('results').find((b) => b.key === 'signgo');
  page.state.finals = all({ hash: 'h', applied: true, place: 'front' });
  assert.equal(btn().label, 'Sign is up to date');
  btn().onClick();
  assert.equal(sent, 0);
  page.state.finals = { ...all({ hash: 'h', applied: true, place: 'front' }), premium: { status: 'ready', sign: { hash: 'h', applied: false, reason: 'ai_check_failed', retry: 2 } } };
  assert.equal(btn().label, 'Try the sign again on Premium');
  btn().onClick();
  assert.equal(sent, 1);
  assert.equal(page.brief().signage.retry, 3, 'one more than the last tap the server answered (it survives a reload)');
  page.state.finals = all({ hash: 'h', applied: false, reason: 'sign_limit' });
  assert.equal(btn().label, 'Sign is up to date', 'the allowance is used up: another tap would not help');
  page.state.signDirty = true;
  assert.equal(btn().label, 'Update the sign on all four designs');
});
