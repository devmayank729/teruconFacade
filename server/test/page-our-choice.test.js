// The results screen shows pictures at once: each design card holds "Our recommendation" (the idea of that style, drawn from the photo
// at upload and not shown before the results screen) until the design itself lands. index.html is one big script of a UI class that needs a browser, so the whole script is
// run here with stand-ins for the few browser objects it touches, and the page's own renderVals() is asked what it would show.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const script = html.match(/<script type="text\/x-dc" data-dc-script[^>]*>\n([\s\S]*?)<\/script>/)[1];

const context = vm.createContext({
  window: { innerWidth: 1440, innerHeight: 900, scrollTo() {} },
  document: { querySelector: () => null, getElementById: () => null, body: { style: {} } },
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
const idea = (style, over = {}) => ({ id: `r-${style}`, label: `Idea ${style}`, summary: '', style, styleLabel: style, swatches: [], url: `idea-${style}.jpg`, status: 'ready', reaction: null, preview: false, ...over });
const design = (style, over = {}) => ({ status: 'ready', url: `design-${style}.jpg`, preview: false, products: [], ...over });
const queued = () => Object.fromEntries(STYLES.map((s) => [s, { status: 'rendering', url: '' }]));

/** The page on its results screen with this state. */
function results(state = {}) {
  const page = new Page({});
  Object.assign(page.state, {
    door: 'guided', btype: 'residential', bsub: 'Villa', photo: { url: 'photo.jpg', w: 1600, h: 1200, name: 'house.jpg' },
    reel: STYLES.map((s) => idea(s)), finals: queued(), done: true, sessionId: 'sid', ...state,
  });
  page.state.step = page.steps().length;
  return page;
}
const view = (page) => page.renderVals();
const cards = (v) => Array.from(v.res.vars, (c) => ({ ours: c.isOurs, img: c.img, sub: c.sub }));
const ideasBelow = (v) => Array.from(v.blocks).filter((b) => b.isReel).flatMap((b) => Array.from(b.items, (i) => i.img));

test('the moment the visitor finishes, all four cards show "Our recommendation": no empty frame, nothing to download yet', () => {
  const v = view(results());
  assert.deepEqual(cards(v).map((c) => [c.ours, c.img]), STYLES.map((s) => [true, `idea-${s}.jpg`]));
  assert.equal(v.res.img, 'idea-modern.jpg');
  assert.equal(v.res.label, 'Our recommendation · Modern');
  assert.equal(v.res.isPh, false);
  assert.equal(v.res.canHd, false);
  assert.equal(v.res.updating, true);
  assert.equal(`${v.stepT} ${v.stepEm}`, 'Our recommendation for your building.');
  assert.match(v.stepSub, /^Your preferences are being processed\. Here is our recommendation/);
  assert.equal(v.res.progLabel, 'Your preferences are being processed');
  assert.match(v.res.desc, /may not follow every choice you made/);
  assert.doesNotMatch(v.res.desc, /untouched/); // nothing is promised about windows for a picture drawn before that answer
  assert.deepEqual(ideasBelow(v), [], 'the four ideas standing in above are not repeated below');
});

test('a design takes its own card; the large view stays where it is until its own design arrives', () => {
  const page = results({ finals: { ...queued(), contemporary: design('contemporary') } });
  let v = view(page);
  assert.deepEqual(cards(v).map((c) => c.ours), [true, false, true, true]);
  assert.equal(cards(v)[1].img, 'design-contemporary.jpg');
  assert.equal(v.res.img, 'idea-modern.jpg', 'the view does not jump to another card');
  assert.deepEqual(ideasBelow(v), ['idea-contemporary.jpg'], 'the replaced idea is still reachable below');

  page.state.finals = { ...page.state.finals, modern: design('modern') };
  v = view(page);
  assert.equal(v.res.img, 'design-modern.jpg', 'swapped in place');
  assert.equal(v.res.label, 'Modern · design 1 of 4');
  assert.equal(v.res.updating, false);
  assert.equal(v.res.canHd, true);
});

test('a design that could not be drawn keeps "Our recommendation" on its card, and the view moves to a design that is ready', () => {
  const page = results({ finals: { ...queued(), modern: { status: 'failed', url: '' }, premium: design('premium') } });
  const v = view(page);
  assert.deepEqual(cards(v)[0], { ours: true, img: 'idea-modern.jpg', sub: 'Yours could not be drawn' });
  assert.equal(v.res.img, 'design-premium.jpg');

  page.state.variant = 0;
  page.state.variantPicked = true;
  const picked = view(page);
  assert.equal(picked.res.img, 'idea-modern.jpg');
  assert.equal(picked.res.updating, false, 'no spinner for a design that will not arrive');
  assert.match(picked.res.desc, /could not be drawn/);
});

test('a design that only came out as a layout draft still takes its card, marked "Preview" (as it works today)', () => {
  const v = view(results({ finals: { ...queued(), modern: design('modern', { status: 'preview', preview: true, url: 'draft-modern.jpg' }) } }));
  assert.deepEqual([cards(v)[0].ours, cards(v)[0].img, v.res.img], [false, 'draft-modern.jpg', 'draft-modern.jpg']);
  assert.match(v.res.label, /Preview$/);
});

test('no stand-in from a layout draft, a failed idea or without a photo: the old waiting card is shown', () => {
  const reel = [idea('modern', { preview: true }), idea('contemporary', { status: 'failed', url: '' }), idea('minimalist', { url: '', status: 'planned' }), idea('premium')];
  const v = view(results({ reel }));
  assert.deepEqual(cards(v).map((c) => c.ours), [false, false, false, true]);
  assert.equal(cards(v)[0].img, '');
  assert.equal(v.res.img, 'idea-premium.jpg', 'the large view goes to the card that has a picture');

  const none = view(results({ reel: [] }));
  assert.deepEqual(cards(none).map((c) => c.ours), [false, false, false, false]);
  assert.equal(none.res.isPh, true);
  assert.equal(`${none.stepT} ${none.stepEm}`, 'Creating your four designs.');

  const gone = view(results({ photo: null }));
  assert.deepEqual(cards(gone).map((c) => c.ours), [false, false, false, false]);
});

test('an idea the visitor said no to is never badged "Our recommendation"; a later idea of that style can be', () => {
  const reel = [idea('modern', { reaction: 'not' }), idea('contemporary', { reaction: 'like' }), idea('minimalist'), idea('premium', { reaction: 'not' }),
    idea('modern', { id: 'r2-modern', url: 'idea2-modern.jpg' })];
  const v = view(results({ reel }));
  assert.deepEqual(cards(v).map((c) => [c.ours, c.img]), [[true, 'idea2-modern.jpg'], [true, 'idea-contemporary.jpg'], [true, 'idea-minimalist.jpg'], [false, '']]);
});

test('the HD download and the quotation are for the design on screen, also when the view moved there by itself', () => {
  const page = results({ reel: [], finals: { ...queued(), premium: design('premium') } });
  const asked = [];
  page.api.hd = (sid, variant) => { asked.push(variant); return Promise.resolve({ variant }); };
  page.later = () => 0;
  const v = view(page);
  assert.equal(v.res.img, 'design-premium.jpg');
  v.res.onHd();
  v.res.onQuote();
  assert.deepEqual(asked, ['premium']);
  assert.equal(page.state.variant, 3);
});
