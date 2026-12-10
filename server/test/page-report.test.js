// The page's two additions for this feature, run the same way as page-floors-cap.test.js: the pieces are cut out of index.html
// and run against stand-ins. (1) the device report the page sends when a session starts must be exactly what the server keeps;
// (2) a width or height typed above the studio's longest is cut back to it, and the page and the server agree on that number.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { cleanPageReport } from '../src/clientinfo.js';
import { MAX_WIDTH_M } from '../src/effective.js';

const src = fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const lines = src.split('\n');
const take = (re, what) => {
  const hit = lines.filter((l) => re.test(l));
  assert.equal(hit.length, 1, `index.html: expected exactly one ${what}, found ${hit.length}`);
  return hit[0].trim();
};
const fnSource = (name) => {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`));
  assert.ok(start >= 0, `index.html: function ${name} not found`);
  let end = start;
  while (end < lines.length && lines[end] !== '}') end++;
  return lines.slice(start, end + 1).join('\n');
};

test('the page and the server agree on the longest width or height', () => {
  const MAX_DIM_M = vm.runInNewContext(`${take(/^const MAX_DIM_M = /, 'MAX_DIM_M')}\nMAX_DIM_M`);
  assert.equal(MAX_DIM_M, MAX_WIDTH_M, 'index.html MAX_DIM_M and effective.js MAX_WIDTH_M are one rule');
});

test('setDim: a typed number above the longest is cut back to it; anything shorter is left as typed', () => {
  const page = vm.runInNewContext(`${take(/^const MAX_DIM_M = /, 'MAX_DIM_M')}\n({ setDim: ${take(/^ {2}setDim\(k, v\) \{/, 'setDim() method').replace(/^setDim/, 'function')} })`);
  const p = { state: { dims: { width: '', height: '' } } };
  p.setState = (u) => { p.state = { ...p.state, ...(typeof u === 'function' ? u(p.state) : u) }; };
  const set = (k, v) => { page.setDim.call(p, k, v); return p.state.dims[k]; };
  assert.equal(set('width', '14'), '14');
  assert.equal(set('width', '1'), '1', 'a number still being typed is not pushed up to the minimum');
  assert.equal(set('width', '14.5'), '14.5');
  assert.equal(set('width', '300'), '300');
  assert.equal(set('width', '1000'), '300');
  assert.equal(set('height', '99999'), '300');
  assert.equal(set('width', ''), '');
  assert.equal(p.state.dims.height, '300', 'the other field is kept');
});

/** Run the page's pageReport() in a context that looks like a browser. */
function report(env = {}) {
  const ctx = {
    navigator: { languages: ['en-GB', 'en'], maxTouchPoints: 5, hardwareConcurrency: 8, deviceMemory: 8, webdriver: false, connection: { effectiveType: '4g', downlink: 9.5, rtt: 50, saveData: false }, ...env.navigator },
    screen: { width: 1920, height: 1080 }, innerWidth: 1280, innerHeight: 720, devicePixelRatio: 2,
    location: { pathname: '/studio', search: '?utm_source=ads&utm_medium=cpc&token=SECRET&utm_campaign=' + 'x'.repeat(200), ...env.location },
    document: { referrer: 'https://www.google.com/search?q=private+words#frag', ...env.document },
    Intl, URL, URLSearchParams, Array, Object, Date,
  };
  const out = vm.runInNewContext(`${fnSource('pageReport')}\npageReport()`, ctx);
  return out && JSON.parse(JSON.stringify(out)); // (arrays made inside the vm context are not the same kind as ours)
}

test('pageReport: plain browser facts, no query strings, and the server keeps every field the page sends', () => {
  const r = report();
  assert.equal(r.landing_path, '/studio', 'the page address without its query string');
  assert.equal(r.referrer, 'https://www.google.com/search', 'the referrer without its query string or fragment');
  assert.ok(!JSON.stringify(r).includes('SECRET') && !JSON.stringify(r).includes('private'), 'nothing from a query string leaks');
  assert.deepEqual(r.screen, [1920, 1080]);
  assert.deepEqual(r.langs, ['en-GB', 'en']);
  assert.equal(r.utm.source, 'ads');
  assert.equal(r.utm.campaign.length, 80, 'long campaign values are cut');
  const kept = cleanPageReport(JSON.parse(JSON.stringify(r)));
  for (const k of ['tz', 'tz_offset_min', 'screen', 'viewport', 'dpr', 'touch_points', 'langs', 'cores', 'device_memory_gb', 'webdriver', 'connection', 'landing_path', 'referrer', 'utm']) {
    assert.notEqual(kept[k], undefined, `the server dropped "${k}", which the page sends`);
  }
  assert.deepEqual(kept.connection, { type: '4g', downlink_mbps: 9.5, rtt_ms: 50, save_data: false });
  assert.equal(kept.webdriver, false);
});

test('pageReport: a browser without these features still gives a usable report, and never throws', () => {
  const bare = report({ navigator: { languages: undefined, connection: undefined, deviceMemory: undefined, maxTouchPoints: undefined }, document: { referrer: '' }, location: { pathname: '/', search: '' } });
  assert.equal(bare.connection, undefined);
  assert.equal(bare.utm, undefined);
  assert.equal(bare.referrer, '');
  assert.ok(cleanPageReport(JSON.parse(JSON.stringify(bare))), 'still accepted by the server');
  assert.equal(report({ document: { referrer: 'not a url' } }).referrer, '', 'a malformed referrer is dropped, not an error');
  const broken = vm.runInNewContext(`${fnSource('pageReport')}\npageReport()`, { navigator: null }); // everything missing: the report is skipped
  assert.equal(broken, null);
});
