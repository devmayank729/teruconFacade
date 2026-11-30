// Run this against the NEW (Node) server, using a session the OLD (Python) server created, to prove the switch is safe for
// returning customers before you send real traffic to it:
//
//   node test/cutover/check.mjs https://api.example.com <session_id> <session token> [--no-patch]
//
// It checks that (1) the session loads, (2) every image link in it still resolves, (3) the event stream resumes from the
// last event id, and (4) a step that changes nothing would not re-render (and re-bill) any design. (4) sends one PATCH with
// the stored brief and a higher client_rev; the session is otherwise untouched. Use --no-patch to skip it.
const [base0, sid, token] = process.argv.slice(2);
const noPatch = process.argv.includes('--no-patch');
if (!base0 || !sid || !token) { console.error('usage: node test/cutover/check.mjs <base url> <session id> <session token> [--no-patch]'); process.exit(2); }
const base = base0.replace(/\/+$/, '');
const H = { authorization: 'Bearer ' + token };
let failed = 0;
const ok = (m) => console.log('  ok    ' + m);
const bad = (m) => { failed++; console.log('  FAIL  ' + m); };

const r = await fetch(`${base}/sessions/${sid}`, { headers: H });
if (r.status !== 200) { bad(`GET /sessions/${sid} -> ${r.status} ${(await r.text()).slice(0, 120)} (is SIGNING_KEY the same as the Python server's?)`); process.exit(1); }
const snap = await r.json();
ok(`session loads: photo ${snap.photo?.status ?? 'none'}, ${snap.reel.items.length} reel ideas, designs ${Object.entries(snap.finals).map(([v, f]) => `${v}:${f.status}`).join(' ')}`);

const urls = [];
(function walk(o, k = '') { if (o && typeof o === 'object') for (const [key, v] of Object.entries(o)) walk(v, key); else if (typeof o === 'string' && /^https?:\/\/.+\/media\//.test(o)) urls.push(o); })(snap);
let good = 0;
for (const u of urls) {
  const m = await fetch(u);
  if (m.status === 200 && /^image\//.test(m.headers.get('content-type') || '')) good++;
  else bad(`image link ${new URL(u).pathname} -> ${m.status} (is DATA_DIR pointing at the Python backend's media folder?)`);
}
if (urls.length) (good === urls.length ? ok : () => {})(`${good}/${urls.length} image links resolve`); else ok('no images in this session yet');

if (snap.last_event_id > 0) {
  const ac = new AbortController();
  const es = await fetch(`${base}/sessions/${sid}/events?token=${encodeURIComponent(token)}`, { headers: { 'last-event-id': String(snap.last_event_id - 1) }, signal: ac.signal });
  const t = setTimeout(() => ac.abort(), 4000);
  let buf = '';
  try { for await (const c of es.body) { buf += new TextDecoder().decode(c); if (buf.includes(`id: ${snap.last_event_id}\n`)) break; } } catch { /* aborted */ }
  clearTimeout(t); ac.abort();
  buf.includes(`id: ${snap.last_event_id}\n`) ? ok(`event stream resumes (got event ${snap.last_event_id})`) : bad('the event stream did not deliver the last event');
}

if (!noPatch && snap.brief) {
  const brief = { ...snap.brief, client_rev: (Number(snap.brief.client_rev) || 0) + 1 };
  const p = await fetch(`${base}/sessions/${sid}/brief`, { method: 'PATCH', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(brief) });
  const j = await p.json();
  if (p.status !== 200) bad(`no-op PATCH -> ${p.status}`);
  else if (j.rerender && j.rerender.length) bad(`a step that changes nothing would re-render ${j.rerender.length} design(s): ${j.rerender.join(', ')} (that is paid work the customer did not ask for)`);
  else ok('a step that changes nothing re-renders nothing');
} else if (!noPatch) ok('no brief stored yet: nothing to re-plan');

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
