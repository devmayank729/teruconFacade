// Facade Studio admin panel. Plain browser JavaScript, no build step. Every value from the server is put on the page with
// textContent (never innerHTML), so a visitor's own words (notes, name) cannot run code in the admin's browser.
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'terucon_admin_token';
const state = { token: sessionStorage.getItem(TOKEN_KEY) || '', hours: 24, tab: 'gen', gen: { items: [], next: null }, users: { items: [], next: null }, timer: null, stack: [], cur: null, opener: null, urls: [], filterTimer: null, seq: 0 };

// ------------------------------------------------------------------ small helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'hue') el.style.setProperty('--h', v);
    else if (k === 'w') el.style.setProperty('--w', v);
    else if (k === 'c') el.style.setProperty('--c', v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
}
const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
const pad = (n) => String(n).padStart(2, '0');
const dur = (s) => {
  if (s === null || s === undefined || !Number.isFinite(s)) return '—';
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  if (m < 60) return `${m} m ${pad(r)} s`;
  return `${Math.floor(m / 60)} h ${pad(m % 60)} m`;
};
const clock = (ts) => { if (!ts) return '—'; const d = new Date(ts * 1000); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const day = (ts) => new Date(ts * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const isToday = (ts) => new Date(ts * 1000).toDateString() === new Date().toDateString();
const when = (ts) => (!ts ? '—' : isToday(ts) ? clock(ts) : `${day(ts)}, ${clock(ts).slice(0, 5)}`);
const full = (ts) => (!ts ? '—' : new Date(ts * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }));
const ago = (ts) => {
  if (!ts) return '';
  const s = Date.now() / 1000 - ts;
  if (s < 5) return 'just now';
  if (s < 60) return `${Math.round(s)} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const pct = (x) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)}%`);
const hue = (sid) => { let n = 0; for (const c of String(sid || '')) n = (n * 31 + c.charCodeAt(0)) % 360; return n; };
const short = (sid) => String(sid || '').slice(0, 6);
const KIND = { reel: 'Idea', final: 'Design', hd: 'HD' };

function device(client) {
  const ua = (client && client.ua) || '';
  if (!ua) return 'unknown';
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /bot|crawl|spider/i.test(ua) ? 'Bot' : 'Browser';
  const mobile = /Mobi|Android|iPhone/.test(ua) ? 'mobile' : /iPad|Tablet/.test(ua) ? 'tablet' : 'desktop';
  return `${br} · ${os || 'OS ?'} · ${mobile}`;
}
function who(u) {
  const c = u && u.contact;
  const name = c && (c.name || c.phone || c.email || c.raw);
  return { name: name || null, label: name ? `${name}` : `Visitor ${short(u.sid)}` };
}

// ------------------------------------------------------------------ badges
function badge(text, tone, live) { return h('span', { class: `badge ${tone || ''} ${live ? 'live' : ''}` }, h('span', { class: 'dot' }), text); }
function resultBadge(g) {
  switch (g.status) {
    case 'ready': return badge('Ready', 'ok');
    case 'preview': return badge('Draft only', 'warn');
    case 'failed': return badge('Failed', 'bad');
    case 'running': return badge('Running', 'info', true);
    case 'dropped': return badge('Superseded', '');
    case 'interrupted': return badge('Interrupted', 'bad');
    default: return badge(g.status || '—', '');
  }
}
const VIEW = {
  seen_live: ['Seen live', 'ok', 'They were on the page when it finished and opened the image'],
  seen_later: ['Seen later', 'info', 'They had left, came back and opened the image'],
  delivered: ['Page open, not opened', 'warn', 'The page received it but the image was never loaded'],
  returned: ['Came back, not opened', 'warn', 'They came back later but the image was never loaded'],
  left: ['Left, not seen', 'bad', 'They were gone when it finished and have not come back'],
  pending: ['Checking…', '', 'Too soon to say'],
  none: ['—', '', ''],
};
function viewBadge(v) {
  const [text, tone, tip] = VIEW[v.code] || VIEW.none;
  const b = badge(text, tone);
  if (tip) b.title = tip;
  return b;
}
function viewDetail(v) {
  if (v.code === 'seen_live') return `opened ${dur(v.seen_after_s)} after ready`;
  if (v.code === 'seen_later') return `opened ${dur(v.seen_after_s)} after ready`;
  if (v.code === 'returned') return `got it ${dur(v.delivered_after_s)} after ready`;
  return '';
}

// ------------------------------------------------------------------ api
class AuthError extends Error {}
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${state.token}` }, cache: 'no-store' });
  if (res.status === 401) { signOut('That token was not accepted.'); throw new AuthError('unauthorized'); }
  if (!res.ok) {
    let msg = `The server answered ${res.status}.`;
    try { const j = await res.json(); if (j && j.text) msg = j.text; if (j && j.code === 'admin_disabled') msg = j.text; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  return opts.blob ? res.blob() : res.json();
}
const qs = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, v); const s = p.toString(); return s ? `?${s}` : ''; };
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 2600); }

// ------------------------------------------------------------------ sign in / out
function showLogin(msg) {
  $('app').hidden = true; $('login').hidden = false;
  const e = $('loginError'); e.hidden = !msg; e.textContent = msg || '';
  $('token').value = ''; $('token').focus();
}
function signOut(msg) {
  sessionStorage.removeItem(TOKEN_KEY); state.token = '';
  clearInterval(state.timer); closeDrawer(true); showLogin(msg);
}
$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  state.token = $('token').value.trim();
  if (!state.token) return;
  try {
    await api('/admin/api/overview?hours=1');
    sessionStorage.setItem(TOKEN_KEY, state.token);
    start();
  } catch (err) {
    if (!(err instanceof AuthError)) { const el = $('loginError'); el.hidden = false; el.textContent = err.message; state.token = ''; }
  }
});
$('logout').addEventListener('click', () => signOut());

// ------------------------------------------------------------------ overview
function card(k, v, s) { return h('div', { class: 'card' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), h('div', { class: 's' }, s || ' ')); }
async function loadOverview() {
  const box = $('cards');
  if (!box.firstChild) for (let i = 0; i < 5; i++) box.append(h('div', { class: 'card' }, h('div', { class: 'k skeleton' }, 'Loading'), h('div', { class: 'v skeleton' }, '00'), h('div', { class: 's skeleton' }, 'loading')));
  const o = await api(`/admin/api/overview${qs({ hours: state.hours })}`);
  const t = o.totals;
  clear(box).append(
    card('Generations', String(t.generations), `${t.by_kind.reel} ideas · ${t.by_kind.final} designs · ${t.by_kind.hd} HD`),
    card('Visitors', String(o.sessions_started), `${t.visitors} generated something`),
    card('Time per image', t.run_s.avg === null ? '—' : dur(t.run_s.avg), t.run_s.avg === null ? 'no renders yet' : `median ${dur(t.run_s.p50)} · slowest ${dur(t.run_s.max)}`),
    card('Seen by the visitor', pct(t.seen_rate), `${t.seen_live} live · ${t.seen_later} after coming back`),
    card('Left before seeing', String(t.left), `${t.delivered_unopened} reached the page, not opened`),
    card('Not clean', String(t.failed + t.preview), `${t.failed} failed · ${t.preview} draft only${t.running ? ` · ${t.running} running` : ''}`),
  );
  const sb = $('storeBadge');
  sb.textContent = o.server.store === 'mongo' ? 'Database: MongoDB' : 'Memory only';
  sb.className = `badge ${o.server.store === 'mongo' ? 'ok' : 'bad'}`;
  sb.title = `Records are kept ${o.server.retention_days} days. Uptime ${dur(o.server.uptime_s)}.`;
  const notes = [];
  if (o.server.store !== 'mongo') notes.push('This server runs without MONGO_URI: the log lives in memory and is lost at every restart or redeploy.');
  if (!o.server.trust_proxy) notes.push('TRUST_PROXY is not set: the device column cannot tell visitors apart behind your proxy, and rate limits are shared by everyone.');
  if (!o.server.image_models.bfl && !o.server.image_models.gemini) notes.push('No image model key is set: every generation is a layout draft.');
  if (o.truncated) notes.push('This window holds more than 5,000 generations; the cards cover the newest 5,000.');
  const n = $('notice'); n.hidden = !notes.length; n.textContent = notes.join(' ');
}

// ------------------------------------------------------------------ generations
function genRow(g) {
  const u = g.user, w = who(u), d = g.design || {};
  const mats = (d.products || []).slice(0, 3).map((p) => p.name || p.code).join(' · ');
  const tr = h('tr', { tabindex: '0', 'data-id': g._id, 'aria-label': `Open ${g.label || 'generation'}` },
    h('td', {}, h('div', {}, when(g.started_at)), h('div', { class: 'sub', title: full(g.started_at) }, ago(g.started_at))),
    h('td', {}, h('div', { class: 'who' }, h('span', { class: 'avatar', hue: hue(g.sid) }), h('div', {}, h('strong', {}, w.label), h('div', { class: 'sub' }, `${w.name ? `${short(g.sid)} · ` : ''}Door ${u.door || '?'}`)))),
    h('td', {}, h('div', { class: 'kind' }, KIND[g.kind] || g.kind), h('div', {}, g.label || '—'), mats ? h('div', { class: 'sub' }, mats) : null),
    h('td', {}, h('div', {}, g.status === 'preview' ? 'layout draft' : (g.provider || '—')), g.model ? h('div', { class: 'sub mono' }, String(g.model).replace(/^\/v1\//, '')) : null),
    h('td', { class: 'num' }, h('strong', {}, g.status === 'running' ? 'running…' : dur(g.run_s)), h('div', { class: 'sub' }, g.wait_s > 0.5 ? `waited ${dur(g.wait_s)}` : (g.attempts > 1 ? `${g.attempts} attempts` : ''))),
    h('td', {}, resultBadge(g)),
    h('td', {}, viewBadge(g.view), h('div', { class: 'sub' }, viewDetail(g.view))),
  );
  const open = () => openGeneration(g._id);
  tr.addEventListener('click', open);
  tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  return tr;
}
function filters() {
  const q = $('fSid').value.trim();
  return { kind: $('fKind').value, status: $('fStatus').value, view: $('fView').value, hours: state.hours, sid: /^[0-9a-f]{32}$/.test(q) ? q : '' };
}
function matchesSearch(g) {
  const q = $('fSid').value.trim().toLowerCase();
  if (!q || /^[0-9a-f]{32}$/.test(q)) return true;
  const c = g.user.contact || {};
  return [g.sid, c.name, c.phone, c.email, g.label].some((x) => x && String(x).toLowerCase().includes(q));
}
async function loadGenerations(more) {
  const mySeq = ++state.seq;
  const body = $('genBody'), st = $('genState');
  if (!more) { st.className = 'state'; if (!state.gen.items.length) st.textContent = 'Loading…'; }
  try {
    const r = await api(`/admin/api/generations${qs({ ...filters(), limit: 50, before: more ? state.gen.next : undefined })}`);
    if (mySeq !== state.seq) return;
    state.gen.items = more ? state.gen.items.concat(r.items) : r.items;
    state.gen.next = r.next;
    renderGenerations();
  } catch (e) {
    if (e instanceof AuthError) return;
    st.className = 'state err'; st.textContent = `Could not load the log: ${e.message}`; clear(body);
  }
}
function renderGenerations() {
  const rows = state.gen.items.filter(matchesSearch);
  const body = clear($('genBody')), st = $('genState');
  rows.forEach((g) => body.append(genRow(g)));
  st.className = 'state';
  const filtered = !!(filters().kind || filters().status || filters().view || $('fSid').value.trim());
  st.textContent = rows.length ? '' : (state.gen.items.length ? 'Nothing on this page matches the search. Load older to look further back.'
    : filtered ? 'No generations match these filters in this time window.' : 'No generations in this time window yet. They appear here as visitors use the studio.');
  $('genMore').hidden = !state.gen.next;
}

// ------------------------------------------------------------------ visitors
function userRow(u) {
  const w = who(u);
  const tr = h('tr', { tabindex: '0', 'aria-label': `Open ${w.label}` },
    h('td', {}, h('div', { class: 'who' }, h('span', { class: 'avatar', hue: hue(u.sid) }), h('div', {}, h('strong', {}, w.label), h('div', { class: 'sub' }, `${w.name ? `${short(u.sid)} · ` : ''}Door ${u.door || '?'}${u.contact ? ' · asked for a quote' : ''}`)))),
    h('td', {}, h('div', {}, when(u.created)), h('div', { class: 'sub' }, ago(u.created))),
    h('td', {}, h('div', {}, device(u.client)), h('div', { class: 'sub' }, [u.client && u.client.lang, u.client && u.client.device ? `id ${u.client.device}` : ''].filter(Boolean).join(' · '))),
    h('td', { class: 'num' }, h('strong', {}, String(u.generations)), h('div', { class: 'sub' }, u.generations ? [u.failed ? `${u.failed} failed` : '', u.preview ? `${u.preview} draft` : '', u.running ? `${u.running} running` : ''].filter(Boolean).join(' · ') || 'all fine' : (u.images_made ? `${u.images_made} made before logging began` : 'none'))),
    h('td', { class: 'num' }, u.generations ? `${u.seen}` : '—', u.left ? h('div', { class: 'sub' }, `${u.left} left unseen`) : null),
    h('td', { class: 'num' }, u.generations ? dur(u.run_s) : '—'),
    h('td', {}, h('div', {}, when(u.last_activity)), h('div', { class: 'sub' }, ago(u.last_activity))),
  );
  const open = () => openVisitor(u.sid);
  tr.addEventListener('click', open);
  tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  return tr;
}
async function loadUsers(more) {
  const body = $('userBody'), st = $('userState');
  if (!state.users.items.length) { st.className = 'state'; st.textContent = 'Loading…'; }
  try {
    const r = await api(`/admin/api/users${qs({ limit: 40, before: more ? state.users.next : undefined })}`);
    state.users.items = more ? state.users.items.concat(r.items) : r.items;
    state.users.next = r.next;
    clear(body);
    state.users.items.forEach((u) => body.append(userRow(u)));
    st.className = 'state';
    st.textContent = state.users.items.length ? '' : 'No visitors yet.';
    $('userMore').hidden = !state.users.next;
  } catch (e) {
    if (e instanceof AuthError) return;
    st.className = 'state err'; st.textContent = `Could not load visitors: ${e.message}`;
  }
}

// ------------------------------------------------------------------ drawer
// A stack of panels: opening a generation from a visitor (or the reverse) can go "Back". `build(body, cur)` may be async and
// must check `state.cur === cur` before touching the page again, because the visitor may have moved on while it waited.
function openDrawer(title, build, push = true) {
  const d = $('drawer');
  if (d.hidden) { state.opener = document.activeElement; state.stack = []; } else if (push && state.cur) state.stack.push(state.cur);
  const cur = { title, build };
  state.cur = cur;
  $('drawerTitle').textContent = title;
  $('drawerBack').hidden = !state.stack.length;
  state.urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  d.hidden = false; $('scrim').hidden = false;
  d.scrollTop = 0;
  build(clear($('drawerBody')), cur);
  $('drawerBody').scrollTop = 0;
  d.focus();
}
function closeDrawer(silent) {
  $('drawer').hidden = true; $('scrim').hidden = true; state.stack = []; state.cur = null;
  state.urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  clear($('drawerBody'));
  if (!silent && state.opener && state.opener.isConnected) state.opener.focus();
  state.opener = null;
}
$('drawerClose').addEventListener('click', () => closeDrawer());
$('scrim').addEventListener('click', () => closeDrawer());
$('drawerBack').addEventListener('click', () => { const prev = state.stack.pop(); if (prev) openDrawer(prev.title, prev.build, false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('drawer').hidden) closeDrawer(); });

function section(title, ...kids) { return [h('h3', {}, title), ...kids.flat().filter((k) => k !== null && k !== undefined && k !== false)]; }
function kv(rows) {
  const dl = h('dl', { class: 'kv' });
  for (const [k, v] of rows) { if (v === null || v === undefined || v === '') continue; dl.append(h('dt', {}, k), h('dd', {}, v)); }
  return dl;
}
async function showImage(figure, key, caption) {
  const img = h('img', { alt: caption });
  const cap = h('figcaption', {}, caption);
  const ph = h('div', { class: 'ph' }, key ? 'Loading image…' : 'Not available');
  figure.append(ph, cap);
  if (!key) return;
  try {
    const blob = await api(`/admin/media/${key.split('/').map(encodeURIComponent).join('/')}`, { blob: true });
    if (!figure.isConnected) return;
    const url = URL.createObjectURL(blob); state.urls.push(url);
    img.src = url; ph.replaceWith(img);
    img.addEventListener('click', () => window.open(url, '_blank', 'noopener'));
    img.style.cursor = 'zoom-in';
  } catch (e) { if (!(e instanceof AuthError)) ph.textContent = e.message; }
}

const openGeneration = (id) => openDrawer('Generation', async (body, cur) => {
  body.append(h('p', { class: 'muted' }, 'Loading…'));
  let r;
  try { r = await api(`/admin/api/generations/${id}`); } catch (e) { if (state.cur === cur && !(e instanceof AuthError)) clear(body).append(h('p', { class: 'error' }, e.message)); return; }
  if (state.cur !== cur) return;
  const g = r.generation, v = g.view, u = g.user, w = who(u), d = g.design || {};
  cur.title = g.label || 'Generation'; $('drawerTitle').textContent = cur.title;
  clear(body);
  const total = (g.wait_s || 0) + (g.run_s || 0);
  const imgs = h('div', { class: 'imgs' });
  const f1 = h('figure', { class: 'imgbox' }), f2 = h('figure', { class: 'imgbox' });
  imgs.append(f1, f2);
  showImage(f1, r.image && r.image.key, g.status === 'preview' ? 'Result (layout draft)' : 'Result');
  showImage(f2, r.photo && r.photo.key, 'Their original photo');
  body.append(
    h('div', { class: 'row' }, resultBadge(g), viewBadge(v), h('span', { class: 'kind' }, `${KIND[g.kind] || g.kind} · ${g._id}`)),
    ...section('Images', imgs),
    ...section('Time taken',
      h('div', { class: 'row between' }, h('strong', {}, g.status === 'running' ? 'still running…' : `${dur(g.run_s)} to generate`), g.total_s ? h('span', { class: 'muted' }, `${dur(g.total_s)} from queued to finished`) : null),
      total > 0 ? h('div', { class: 'timing', role: 'img', 'aria-label': `Waited ${dur(g.wait_s || 0)}, generated in ${dur(g.run_s || 0)}` }, g.wait_s > 0 ? h('i', { class: 'wait', w: g.wait_s }) : null, h('i', { class: 'run', w: Math.max(g.run_s || 0.1, 0.1) })) : null,
      h('div', { class: 'legend' }, h('span', { c: 'color-mix(in srgb, var(--warn) 45%, var(--neutral-bg))' }, `Waited in queue ${dur(g.wait_s || 0)}`), h('span', { c: 'var(--accent)' }, `Generating ${dur(g.run_s)}`)),
      kv([['Queued', g.queued_at ? full(g.queued_at) : null], ['Started', full(g.started_at)], ['Finished', g.finished_at ? full(g.finished_at) : null]])),
    ...section('Did the visitor see it?',
      kv([
        ['Answer', `${(VIEW[v.code] || VIEW.none)[0]} — ${(VIEW[v.code] || VIEW.none)[2] || 'nothing was shown'}`],
        ['Page received it', g.delivered_at ? `${full(g.delivered_at)} (${dur(v.delivered_after_s)} after ready)` : (v.code === 'none' ? null : 'Never: no open page was listening')],
        ['Image opened', g.viewed_at ? `${full(g.viewed_at)} (${dur(v.seen_after_s)} after ready)` : (v.code === 'none' ? null : 'Not yet')],
      ]),
      h('p', { class: 'muted small' }, '“Seen” means the visitor’s browser downloaded the image, which the page does as soon as it shows it. “Page open, not opened” usually means the visitor had not reached the step that shows it yet. The server cannot tell whether they looked at the screen.')),
    ...section('Visitor',
      kv([
        ['Who', w.label], ['Contact', u.contact ? [u.contact.name, u.contact.phone, u.contact.email].filter(Boolean).join(' · ') || u.contact.raw : 'None given (they have not asked for a quote)'],
        ['Door', u.door || '?'], ['Device', r.visitor ? device(r.visitor.client) : 'session expired'],
        ['Generations', `${r.visitor_generations} in total`],
      ]),
      h('p', {}, h('button', { class: 'btn', type: 'button', onclick: () => openVisitor(g.sid) }, 'Everything this visitor did →'))),
    ...section('What was generated',
      kv([
        ['Type', KIND[g.kind] || g.kind], ['Design', d.label ? `${d.label}${d.move_label ? ` · ${d.move_label}` : ''}` : g.label], ['Summary', d.summary],
        ['Scope', g.scope], ['Resolution', g.resolution], ['Output size', g.size ? `${g.size[0]} × ${g.size[1]} px` : null], ['How', g.mode],
      ]),
      d.products && d.products.length ? h('table', { class: 'mini' }, h('thead', {}, h('tr', {}, h('th', {}, 'Where'), h('th', {}, 'Material'), h('th', {}, 'Code'))),
        h('tbody', {}, d.products.map((p) => h('tr', {}, h('td', {}, p.zone || ''), h('td', {}, p.name || ''), h('td', { class: 'mono' }, p.code || ''))))) : null),
    ...section('Model calls',
      g.calls && g.calls.length ? h('table', { class: 'mini' }, h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Provider'), h('th', {}, 'Model'), h('th', { class: 'num' }, 'Took'), h('th', {}, 'Outcome'))),
        h('tbody', {}, g.calls.map((c, i) => h('tr', {}, h('td', {}, String(i + 1)), h('td', {}, c.provider), h('td', { class: 'mono' }, c.model || ''), h('td', { class: 'num' }, dur(c.seconds)),
          h('td', {}, c.outcome === 'ok' ? badge('ok', 'ok') : badge(String(c.outcome).replace(/_/g, ' '), 'bad'), c.note ? h('div', { class: 'sub' }, c.note) : null))))) : h('p', { class: 'muted' }, g.status === 'running' ? 'In progress.' : 'No image model was called (the layout draft is drawn by the server).')),
    ...section('Checks and notes',
      kv([['Alignment score', g.alignment], ['Warnings', (g.warnings || []).join(', ')], ['Retry reasons', (g.reasons || []).join(', ')], ['Note', g.note], ['Error', g.error], ['Photo', g.photo_id], ['Plan', g.plan_hash]])),
    ...(r.generation.prompt ? section('Prompt sent to the model', h('details', {}, h('summary', {}, 'Show the exact prompt'), h('pre', { class: 'prompt' }, r.generation.prompt),
      h('button', { class: 'btn', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(r.generation.prompt); toast('Prompt copied'); } catch { toast('Copy failed'); } } }, 'Copy'))) : []),
  );
});

const openVisitor = (sid) => openDrawer('Visitor', async (body, cur) => {
  body.append(h('p', { class: 'muted' }, 'Loading…'));
  let r;
  try { r = await api(`/admin/api/users/${sid}`); } catch (e) { if (state.cur === cur && !(e instanceof AuthError)) clear(body).append(h('p', { class: 'error' }, e.message)); return; }
  if (state.cur !== cur) return;
  const vis = r.visitor, t = r.totals;
  const w = who({ sid, contact: r.contact });
  cur.title = w.label; $('drawerTitle').textContent = w.label;
  clear(body);
  const key = new Set(['photo_read', 'final_ready', 'reel_ready', 'estimate_ready', 'hd_ready', 'server_error', 'photo_rejected']);
  body.append(
    ...section('About',
      kv([
        ['Visitor id', h('span', { class: 'mono' }, sid)], ['Contact', r.contact ? [r.contact.name, r.contact.phone, r.contact.email, r.contact.city].filter(Boolean).join(' · ') || r.contact.raw : 'None given'],
        ['Quotes requested', r.contact ? String(r.contact.quotes) : '0'], ['Door', vis.door || '?'],
        ['Started', vis.created ? `${full(vis.created)} (${ago(vis.created)})` : 'older than the session lifetime'], ['Device', vis.expired ? null : device(vis.client)], ['Language', vis.client && vis.client.lang],
        ['Device id', vis.client && vis.client.device ? h('span', { class: 'mono' }, vis.client.device) : null],
        ['Photo', vis.photo ? `${vis.photo.status || '?'}${vis.photo.w ? ` · ${vis.photo.w} × ${vis.photo.h}` : ''}${vis.photo.floors ? ` · ${vis.photo.floors} floors` : ''}` : (vis.expired ? null : 'none uploaded')],
      ]),
      vis.expired ? h('p', { class: 'muted small' }, 'This session has expired from the database; only its generation log is left.') : null),
    ...section(`Generations (${r.generations.length})`,
      h('p', { class: 'muted small' }, `${t.ready} ready · ${t.preview} draft · ${t.failed} failed · ${t.seen} seen · ${t.left} left unseen · ${dur(t.run_s.avg)} per image on average`),
      !r.generations.length && vis.images_made ? h('p', { class: 'muted' }, `${vis.images_made} image(s) were made in this session before the generation log existed, so their timing and viewing were not recorded.`) : null,
      r.generations.length ? h('table', { class: 'mini click' }, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Generation'), h('th', { class: 'num' }, 'Took'), h('th', {}, 'Result'), h('th', {}, 'Seen?'))),
        h('tbody', {}, r.generations.map((g) => { const tr = h('tr', { tabindex: '0' }, h('td', {}, when(g.started_at)), h('td', {}, `${KIND[g.kind] || g.kind}: ${g.label || ''}`), h('td', { class: 'num' }, dur(g.run_s)), h('td', {}, resultBadge(g)), h('td', {}, viewBadge(g.view)));
          const open = () => openGeneration(g._id); tr.addEventListener('click', open); tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); }); return tr; }))) : h('p', { class: 'muted' }, 'Nothing generated.')),
    ...section('Timeline', r.timeline.length ? h('ul', { class: 'timeline' }, r.timeline.map((e) => h('li', { class: key.has(e.name) ? 'key' : '' }, h('span', { class: 'mono' }, clock(e.ts)), ` ${e.name.replace(/_/g, ' ')}`, e.variant ? ` · ${e.variant}` : '', e.status ? ` · ${e.status}` : ''))) : h('p', { class: 'muted' }, 'No events (older than the session lifetime).')),
    ...(vis.brief ? section('Their answers', h('details', {}, h('summary', {}, 'Show the brief'), h('pre', { class: 'prompt' }, JSON.stringify(vis.brief, null, 2)))) : []),
  );
});

// ------------------------------------------------------------------ CSV
function csvCell(x) { const s = x === null || x === undefined ? '' : String(x); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
function exportCsv() {
  const head = ['started', 'finished', 'visitor_id', 'contact', 'door', 'type', 'generation', 'style', 'provider', 'model', 'seconds_to_generate', 'seconds_waited', 'result', 'seen_state', 'seconds_until_opened'];
  const rows = state.gen.items.filter(matchesSearch).map((g) => {
    const c = g.user.contact || {};
    return [new Date(g.started_at * 1000).toISOString(), g.finished_at ? new Date(g.finished_at * 1000).toISOString() : '', g.sid, [c.name, c.phone, c.email].filter(Boolean).join(' '), g.user.door, g.kind, g.label, g.style, g.provider, g.model, g.run_s, g.wait_s, g.status, g.view.code, g.view.seen_after_s];
  });
  const blob = new Blob([[head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n')], { type: 'text/csv' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `generations-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Exported ${rows.length} rows`);
}

// ------------------------------------------------------------------ wiring
function setTab(tab) {
  state.tab = tab;
  for (const t of ['gen', 'users']) { $(`tab-${t}`).setAttribute('aria-selected', String(t === tab)); $(`pane-${t}`).hidden = t !== tab; }
  if (tab === 'users' && !state.users.items.length) loadUsers(false);
}
$('tab-gen').addEventListener('click', () => setTab('gen'));
$('tab-users').addEventListener('click', () => setTab('users'));
$('windowSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  state.hours = Number(b.dataset.h);
  for (const x of $('windowSeg').children) x.classList.toggle('on', x === b);
  refresh();
});
for (const id of ['fKind', 'fStatus', 'fView']) $(id).addEventListener('change', () => loadGenerations(false));
$('fSid').addEventListener('input', () => { renderGenerations(); clearTimeout(state.filterTimer); state.filterTimer = setTimeout(() => { if (/^[0-9a-f]{32}$/.test($('fSid').value.trim()) || !$('fSid').value.trim()) loadGenerations(false); }, 350); });
$('filters').addEventListener('submit', (e) => e.preventDefault());
$('genMore').addEventListener('click', () => loadGenerations(true));
$('userMore').addEventListener('click', () => loadUsers(true));
$('csv').addEventListener('click', exportCsv);
$('reload').addEventListener('click', () => { refresh(); toast('Refreshed'); });

async function refresh() {
  try {
    await Promise.all([loadOverview(), loadGenerations(false), state.tab === 'users' ? loadUsers(false) : null]);
  } catch (e) { if (!(e instanceof AuthError)) { const n = $('notice'); n.hidden = false; n.className = 'notice bad'; n.textContent = `Could not reach the server: ${e.message}`; } }
}
function start() {
  $('login').hidden = true; $('app').hidden = false;
  $('notice').className = 'notice';
  refresh();
  clearInterval(state.timer);
  state.timer = setInterval(() => { if ($('auto').checked && !document.hidden && $('drawer').hidden) refresh(); }, 15000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.token && $('auto').checked && $('drawer').hidden) refresh(); });

if (state.token) start(); else showLogin();
