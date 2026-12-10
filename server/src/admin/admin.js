// Facade Studio admin panel. Plain browser JavaScript, no build step. Every value from the server is put on the page with
// textContent (never innerHTML), so a visitor's own words (name, notes) cannot run code in the admin's browser.
const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'terucon_admin_token', THEME_KEY = 'terucon_admin_theme', HELP_KEY = 'terucon_admin_help';
const state = { token: sessionStorage.getItem(TOKEN_KEY) || '', hours: 24, tab: 'users', gen: { items: [], next: null }, users: { items: [], next: null }, timer: null, stack: [], cur: null, opener: null, urls: [], filterTimer: null, seq: 0, useq: 0 };

// ------------------------------------------------------------------ small helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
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
const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || `${one}s`)}`;
const dur = (s) => {
  if (s === null || s === undefined || !Number.isFinite(s)) return '—';
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} sec`;
  const m = Math.floor(s / 60), r = Math.round(s % 60);
  if (m < 60) return `${m} min ${pad(r)} sec`;
  return `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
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
  if (s < 60) return `${Math.round(s)} sec ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
};
const pct = (x) => (x === null || x === undefined ? '—' : `${Math.round(x * 100)}%`);
const hue = (sid) => { let n = 0; for (const c of String(sid || '')) n = (n * 31 + c.charCodeAt(0)) % 360; return n; };
const short = (sid) => String(sid || '').slice(0, 6);

const KIND = { reel: 'First idea', final: 'Final design', hd: 'HD download' };
const DOOR = { D1: 'Inspiration photo', D2: 'Guided', D3: 'Expert' };
const doorName = (d) => DOOR[d] || (d ? `Option ${d}` : 'unknown');
const CALL_RESULT = {
  ok: ['worked', 'ok'], geometry_drift: ['rejected: it changed the building’s shape', 'bad'], lettering: ['rejected: it added unwanted text', 'bad'], structure_added: ['rejected: it added floors, balconies or windows', 'bad'], bad_image: ['returned an unreadable image', 'bad'],
  provider_error: ['service error', 'bad'], gemini_empty: ['returned nothing', 'bad'], bfl_rejected: ['refused the request', 'bad'], bfl_unreachable: ['could not be reached', 'bad'], dropped: ['cancelled (the design changed)', ''], error: ['service error', 'bad'],
};

function device(client) {
  const ua = (client && client.ua) || '';
  if (!ua) return 'unknown device';
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung browser' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /bot|crawl|spider/i.test(ua) ? 'Bot' : 'Browser';
  const kind = /Mobi|Android|iPhone/.test(ua) ? 'phone' : /iPad|Tablet/.test(ua) ? 'tablet' : 'computer';
  return `${br} on ${os || 'unknown system'} (${kind})`;
}
/** Name shown for a visitor: what they told us in a quotation, else a short id. */
function who(u) {
  const c = u && u.contact;
  const name = c && (c.name || c.phone || c.email || c.raw);
  return { name: name || null, label: name || `Visitor #${short(u.sid)}` };
}
const ipOf = (u) => (u && ((u.client && u.client.ip) || u.ip)) || null;

// ------------------------------------------------------------------ badges
function badge(text, tone, live, tip) { const b = h('span', { class: `badge ${tone || ''} ${live ? 'live' : ''}` }, text); if (tip) b.title = tip; return b; }
const RESULT = {
  ready: ['✓ Picture ready', 'ok', 'The picture was drawn and shown to the visitor.'],
  preview: ['◐ Layout drawing only', 'warn', 'The AI image service did not return a usable picture, so the visitor got a plain labelled drawing of the design instead.'],
  failed: ['✕ Failed', 'bad', 'Something went wrong while drawing this picture.'],
  running: ['Drawing now…', 'info', 'The studio is still working on this picture.', true],
  dropped: ['Cancelled', '', 'The visitor changed their answers or photo while this was drawing, so it was replaced.'],
  interrupted: ['✕ Cut off', 'bad', 'The server restarted while this was drawing.'],
};
function resultBadge(g) { const r = RESULT[g.status] || [g.status || '—', '', '']; return badge(r[0], r[1], r[3], r[2]); }
const VIEW = {
  seen_live: ['✓ Saw it', 'ok', 'Their page was open when the picture finished, and it loaded the picture.'],
  seen_later: ['↩ Saw it later', 'info', 'They had left when it finished, came back later and opened the picture.'],
  delivered: ['… Not opened yet', 'warn', 'Their page received the picture, but it was not loaded (usually they have not reached the step that shows it).'],
  returned: ['↩ Back, not opened', 'warn', 'They came back later but the picture was never loaded.'],
  left: ['✕ Left, never saw it', 'bad', 'They had left when it finished and have not come back.'],
  pending: ['… Checking', '', 'Too early to say.'],
};
function viewBadge(v) { const x = VIEW[v.code]; return x ? badge(x[0], x[1], false, x[2]) : h('span', { class: 'muted' }, '—'); }
function viewDetail(v) {
  if (v.code === 'seen_live') return `opened ${dur(v.seen_after_s)} after it was ready`;
  if (v.code === 'seen_later') return `opened ${dur(v.seen_after_s)} after it was ready`;
  if (v.code === 'returned') return `back ${dur(v.delivered_after_s)} after it was ready`;
  return '';
}

// ------------------------------------------------------------------ api
class AuthError extends Error {}
async function api(path, opts = {}) {
  const res = await fetch(path, { method: 'GET', headers: { authorization: `Bearer ${state.token}` }, cache: 'no-store' });
  if (res.status === 401) { signOut('That password was not accepted. Please try again.'); throw new AuthError('unauthorized'); }
  if (!res.ok) {
    let msg = `The server answered with an error (${res.status}).`;
    try { const j = await res.json(); if (j && j.text) msg = j.text; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  return opts.blob ? res.blob() : res.json();
}
const qs = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, v); const s = p.toString(); return s ? `?${s}` : ''; };
function toast(msg) { const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, 2600); }

// ------------------------------------------------------------------ theme and help
function applyTheme() {
  const t = localStorage.getItem(THEME_KEY) || 'auto';
  if (t === 'auto') document.documentElement.removeAttribute('data-theme'); else document.documentElement.dataset.theme = t;
  $('theme').textContent = `Theme: ${t === 'auto' ? 'automatic' : t}`;
}
$('theme').addEventListener('click', () => {
  const order = ['auto', 'light', 'dark'], cur = localStorage.getItem(THEME_KEY) || 'auto';
  localStorage.setItem(THEME_KEY, order[(order.indexOf(cur) + 1) % 3]); applyTheme();
});
function setHelp(open, remember) {
  $('help').hidden = !open; $('helpBtn').setAttribute('aria-expanded', String(open));
  if (remember) localStorage.setItem(HELP_KEY, open ? 'shown' : 'hidden');
}
$('helpBtn').addEventListener('click', () => setHelp($('help').hidden, true));
$('helpClose').addEventListener('click', () => setHelp(false, true));
applyTheme();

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

// ------------------------------------------------------------------ at a glance
function card(k, v, s, cls) { return h('div', { class: `card ${cls || ''}` }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v), h('div', { class: 's' }, s || ' ')); }
const PERIOD = { 1: 'the last hour', 24: 'the last 24 hours', 168: 'the last 7 days', 720: 'the last 30 days' };
function sentence(o) {
  const t = o.totals, p = PERIOD[o.hours] || `the last ${o.hours} hours`;
  if (!o.sessions_started && !t.generations) return `Nobody has used the studio in ${p}.`;
  const parts = [`In ${p}, ${plural(o.sessions_started, 'person', 'people')} opened the studio`];
  parts[0] += t.visitors ? ` and ${t.visitors === o.sessions_started ? 'all' : t.visitors} of them got pictures drawn.` : ', but nobody got a picture drawn.';
  if (t.generations) {
    parts.push(`The studio drew ${plural(t.generations, 'picture')}${t.run_s.avg !== null ? `, ${dur(t.run_s.avg)} each on average` : ''}.`);
    const judged = t.seen + t.left + t.delivered_unopened;
    if (judged) parts.push(`${plural(t.seen, 'picture was', 'pictures were')} seen by the visitor${t.left ? `; ${plural(t.left, 'was', 'were')} never seen because the visitor had left` : ''}.`);
    if (t.failed) parts.push(`${plural(t.failed, 'picture')} failed.`);
  }
  return parts.join(' ');
}
/** The image queue (render broker), when it is on: how many pictures are being drawn now, how many wait, and whether the image
 *  provider has been saying "too many requests" (the limit is then lowered for a minute). Nothing when the broker is off. */
function queueCard(b) {
  if (!b || !b.lanes || !b.lanes.bfl) return [];
  const l = b.lanes.bfl;
  const waiting = l.queued_total;
  const lowered = l.effective_limit < l.limit;
  const sub = `${waiting ? `${waiting} waiting for a free slot` : 'nobody waiting'} · ${l.busy_429_last_hour} "too many requests" in the last hour${lowered ? ` · limit lowered to ${l.effective_limit}` : ''}`;
  return [card('Image queue', `${l.in_flight} of ${l.effective_limit}`, sub, lowered ? 'problem' : '')];
}
/** Server memory and unexpected restarts: the two numbers that say whether the server is healthy. */
function serverCards(sv) {
  const m = sv.memory, bad = (sv.unclean_exits || []).length;
  return [
    m ? card('Server memory', `${m.rss_mb} MB`, `of ${m.limit_mb} MB${sv.shed_total ? ` · ${plural(sv.shed_total, 'upload')} turned away since the last start` : ''}`, m.pressure >= 0.85 ? 'problem' : '') : null,
    card('Unexpected restarts', String(bad), bad ? `latest ${ago(sv.unclean_exits[0].ts)}` : 'none in this period', bad ? 'problem' : ''),
  ].filter(Boolean);
}
const SUSPECT = { out_of_memory: 'it most likely ran out of memory', killed_or_crashed: 'it was killed or crashed', uncaught_exception: 'a program error stopped it' };
/** What the server knew just before it stopped: why, how full memory was, and what it was doing. */
function restartText(x) {
  const m = x.mem || {};
  const doing = x.stage ? `It was in the step "${x.stage.name}"${x.stage.sid ? ` for visitor #${String(x.stage.sid).slice(0, 6)}` : ''}.` : (x.jobs && x.jobs.length ? `It was running ${x.jobs.map((j) => `${j.job} for #${String(j.sid || '').slice(0, 6)}`).join(', ')}.` : 'It was idle.');
  return `${SUSPECT[x.suspected] || x.suspected || 'unknown cause'}. Memory at the last check: ${m.rss_mb ?? '?'} of ${m.limit_mb ?? '?'} MB (peak ${x.peak_rss_mb ?? '?'} MB). ${doing}${x.error ? ` Error: ${x.error.slice(0, 160)}` : ''}`;
}

async function loadOverview() {
  const box = $('cards');
  if (!box.firstChild) for (let i = 0; i < 5; i++) box.append(h('div', { class: 'card' }, h('div', { class: 'k skeleton' }, 'Loading'), h('div', { class: 'v skeleton' }, '00'), h('div', { class: 's skeleton' }, 'loading')));
  const o = await api(`/admin/api/overview${qs({ hours: state.hours })}`);
  const t = o.totals, bad = t.failed + t.preview;
  $('sentence').textContent = sentence(o);
  clear(box).append(
    card('People who opened the studio', String(o.sessions_started), `${t.visitors} of them got pictures drawn`),
    card('Pictures drawn', String(t.generations), `${t.by_kind.reel} first ideas · ${t.by_kind.final} final designs · ${t.by_kind.hd} HD`),
    card('Average time to draw one', t.run_s.avg === null ? '—' : dur(t.run_s.avg), t.run_s.avg === null ? 'nothing drawn yet' : `typical ${dur(t.run_s.p50)} · slowest ${dur(t.run_s.max)}`),
    card('Pictures the visitor saw', pct(t.seen_rate), `${t.seen} seen · ${t.left} never seen (visitor left)`),
    card('Needs attention', String(bad), `${t.failed} failed · ${t.preview} layout drawing only${t.running ? ` · ${t.running} drawing now` : ''}`, bad ? 'problem' : ''),
    ...queueCard(o.server.broker),
    ...serverCards(o.server),
  );
  const sb = $('storeBadge');
  sb.textContent = o.server.store === 'mongo' ? '● Database connected' : '● No database (memory only)';
  sb.className = `badge ${o.server.store === 'mongo' ? 'ok' : 'bad'}`;
  sb.title = `Records are kept for ${o.server.retention_days} days. The server has been running for ${dur(o.server.uptime_s)}.`;
  const notes = [];
  if (o.server.store !== 'mongo') notes.push(['bad', 'This log is only kept in memory', 'It is wiped every time the server restarts or is redeployed. Set MONGO_URI on the server to keep it permanently.']);
  if (!o.server.trust_proxy) notes.push(['info', 'Tip: set TRUST_PROXY=1 on the server', 'Visitor IP addresses are still recorded (Cloudflare’s CF-Connecting-IP header, else X-Forwarded-For), but with TRUST_PROXY=1 the website’s rate limits also count each visitor separately.']);
  for (const x of (o.server.unclean_exits || []).slice(0, 5)) notes.push(['bad', `${when(x.ts)}: the server stopped without warning`, restartText(x)]);
  if (o.server.photo_archive === false) notes.push(['info', 'Photo archive is off', 'Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET on the server to keep a copy of every uploaded photo.']);
  if (!o.server.image_models.bfl && !o.server.image_models.gemini) notes.push(['', 'No AI image key is set', 'Every picture is a plain layout drawing. Set BFL_API_KEY (and/or Gemini) for real renders.']);
  const catalogue = await api('/admin/catalogue');
  const products = (catalogue.systems || []).flatMap((system) => system.products || []);
  const missing = products.filter((p) => !p.img_key);
  if (missing.length) notes.push(['info', 'Missing swatches', missing.map((p) => `${p.name} (${p.id})`).join(', ')]);
  const suspicious = products.filter((p) => /\d/u.test(String(p.name || '')) || (p.id && String(p.name || '').toLowerCase().includes(String(p.id).toLowerCase())));
  if (suspicious.length) notes.push(['warn', 'Product names need attention', `Names should describe the colour or material without product codes or digits: ${suspicious.map((p) => `${p.name} (${p.id})`).join(', ')}`]);
  if (o.truncated) notes.push(['', 'Very busy period', 'This period holds more than 5,000 pictures; the totals above cover the newest 5,000.']);
  clear($('notices')).append(...notes.map(([cls, title, text]) => h('div', { class: `notice ${cls}`, role: 'status' }, h('strong', {}, title), text)));
}

// ------------------------------------------------------------------ visitors (grouped view)
function picRow(g) {
  const tr = h('div', { class: 'pic', tabindex: '0', role: 'button', 'aria-label': `Open details: ${g.label || KIND[g.kind]}` },
    h('div', {}, h('div', {}, when(g.started_at)), h('div', { class: 'muted small' }, ago(g.started_at))),
    h('div', { class: 'what' }, h('div', { class: 'kind' }, KIND[g.kind] || g.kind), h('div', {}, g.label || '—')),
    h('div', {}, h('strong', {}, g.status === 'running' ? 'drawing…' : dur(g.run_s)), g.wait_s > 0.5 ? h('div', { class: 'muted small' }, `waited ${dur(g.wait_s)}`) : null),
    h('div', {}, resultBadge(g)),
    h('div', {}, viewBadge(g.view), h('div', { class: 'muted small' }, viewDetail(g.view))),
  );
  const open = () => openGeneration(g._id);
  tr.addEventListener('click', open);
  tr.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
  return tr;
}
function visitorCard(u) {
  const w = who(u), ip = ipOf(u), c = u.contact;
  const counted = u.generations - u.running;
  const facts = [
    h('span', {}, 'IP address ', ip ? h('b', { class: 'mono' }, ip) : h('b', {}, 'not recorded')),
    h('span', {}, h('b', {}, device(u.client))),
    h('span', {}, 'Started with ', h('b', {}, doorName(u.door))),
    h('span', {}, 'First seen ', h('b', {}, when(u.created)), ` (${ago(u.created)})`),
    c && c.phone && w.name !== c.phone ? h('span', {}, 'Phone ', h('b', {}, c.phone)) : null,
    c && c.email && w.name !== c.email ? h('span', {}, 'Email ', h('b', {}, c.email)) : null,
  ];
  const summary = u.generations
    ? `${plural(u.generations, 'picture')} drawn · ${counted > 0 ? `${dur(u.run_s / counted)} on average · ` : ''}${u.seen} seen${u.left ? ` · ${u.left} never seen (left)` : ''}${u.failed ? ` · ${u.failed} failed` : ''}${u.preview ? ` · ${u.preview} layout drawing only` : ''}`
    : (u.images_made ? `${plural(u.images_made, 'picture')} made before logging began (timing not recorded)` : 'No pictures drawn yet — they have only looked around so far.');
  return h('article', { class: 'vcard' },
    h('div', { class: 'vhead' },
      h('div', { class: 'vtitle' }, h('span', { class: 'avatar', hue: hue(u.sid) }), h('strong', {}, w.label), c ? h('span', { class: 'tag quote' }, 'Asked for a quotation') : null, h('span', { class: 'when' }, `Last active ${ago(u.last_activity)}`)),
      h('div', { class: 'facts' }, facts),
      h('div', { class: 'vsum' }, h('span', {}, summary), h('button', { class: 'btn', type: 'button', onclick: () => openVisitor(u.sid) }, 'See everything this visitor did →'))),
    u.recent.length ? h('div', { class: 'pics' }, h('div', { class: 'pic head', 'aria-hidden': 'true' }, h('div', {}, 'When'), h('div', {}, 'Picture'), h('div', {}, 'Time to draw'), h('div', {}, 'What happened'), h('div', {}, 'Did they see it?')), u.recent.map(picRow)) : null,
    u.more ? h('div', { class: 'vmore' }, `+ ${plural(u.more, 'older picture')} — open this visitor to see them all.`) : null,
  );
}
async function loadUsers(more) {
  const mySeq = ++state.useq, st = $('userState');
  if (!more && !state.users.items.length) { st.className = 'state'; st.textContent = 'Loading visitors…'; }
  try {
    const r = await api(`/admin/api/users${qs({ hours: state.hours, limit: 20, before: more ? state.users.next : undefined })}`);
    if (mySeq !== state.useq) return;
    state.users.items = more ? state.users.items.concat(r.items) : r.items;
    state.users.next = r.next;
    const list = clear($('userList'));
    state.users.items.forEach((u) => list.append(visitorCard(u)));
    st.className = 'state';
    st.textContent = state.users.items.length ? '' : `Nobody opened the studio in ${PERIOD[state.hours] || 'this period'}. Try a longer period above.`;
    $('userMore').hidden = !state.users.next;
  } catch (e) {
    if (e instanceof AuthError) return;
    st.className = 'state err'; st.textContent = `Could not load visitors: ${e.message}`;
  }
}

// ------------------------------------------------------------------ all pictures (table)
function genRow(g) {
  const u = g.user, w = who(u), ip = ipOf(g);
  const mats = ((g.design || {}).products || []).slice(0, 3).map((p) => p.name || p.code).join(' · ');
  const tr = h('tr', { tabindex: '0', 'aria-label': `Open details: ${g.label || 'picture'}` },
    h('td', {}, h('div', {}, when(g.started_at)), h('div', { class: 'sub', title: full(g.started_at) }, ago(g.started_at))),
    h('td', {}, h('div', { class: 'who' }, h('span', { class: 'avatar', hue: hue(g.sid) }), h('div', {}, h('strong', {}, w.label), h('div', { class: 'sub' }, [ip ? `IP ${ip}` : '', doorName(u.door)].filter(Boolean).join(' · '))))),
    h('td', {}, h('div', { class: 'kind' }, KIND[g.kind] || g.kind), h('div', {}, g.label || '—'), mats ? h('div', { class: 'sub' }, mats) : null),
    h('td', {}, h('div', {}, g.status === 'preview' ? 'Layout drawing' : (g.provider || '—')), g.model && g.status !== 'preview' ? h('div', { class: 'sub mono' }, String(g.model).replace(/^\/v1\//, '')) : null),
    h('td', { class: 'num' }, h('strong', {}, g.status === 'running' ? 'drawing…' : dur(g.run_s)), h('div', { class: 'sub' }, g.wait_s > 0.5 ? `waited ${dur(g.wait_s)} first` : (g.attempts > 1 ? `${g.attempts} tries` : ''))),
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
  return [g.sid, c.name, c.phone, c.email, g.ip, g.label].some((x) => x && String(x).toLowerCase().includes(q));
}
async function loadGenerations(more) {
  const mySeq = ++state.seq;
  const st = $('genState');
  if (!more && !state.gen.items.length) { st.className = 'state'; st.textContent = 'Loading…'; }
  try {
    const r = await api(`/admin/api/generations${qs({ ...filters(), limit: 50, before: more ? state.gen.next : undefined })}`);
    if (mySeq !== state.seq) return;
    state.gen.items = more ? state.gen.items.concat(r.items) : r.items;
    state.gen.next = r.next;
    renderGenerations();
  } catch (e) {
    if (e instanceof AuthError) return;
    st.className = 'state err'; st.textContent = `Could not load the log: ${e.message}`; clear($('genBody'));
  }
}
function renderGenerations() {
  const rows = state.gen.items.filter(matchesSearch);
  const body = clear($('genBody')), st = $('genState');
  rows.forEach((g) => body.append(genRow(g)));
  st.className = 'state';
  const f = filters(), filtered = !!(f.kind || f.status || f.view || $('fSid').value.trim());
  st.textContent = rows.length ? '' : (state.gen.items.length ? 'Nothing loaded so far matches that search. Try “Show older pictures”.'
    : filtered ? 'No pictures match these filters in this period. Try “Everything” and “Anything”, or a longer period.' : `No pictures were drawn in ${PERIOD[state.hours] || 'this period'}. They will appear here as visitors use the studio.`);
  $('genMore').hidden = !state.gen.next;
}

// ------------------------------------------------------------------ side panel (details)
// A stack of panels: opening a picture from a visitor (or the reverse) can go "Back". `build(body, cur)` may be async and must
// check `state.cur === cur` before touching the page again, because the admin may have moved on while it waited.
function openDrawer(title, build, push = true) {
  const d = $('drawer');
  if (d.hidden) { state.opener = document.activeElement; state.stack = []; } else if (push && state.cur) state.stack.push(state.cur);
  const cur = { title, build };
  state.cur = cur;
  $('drawerTitle').textContent = title;
  $('drawerBack').hidden = !state.stack.length;
  state.urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
  d.hidden = false; $('scrim').hidden = false;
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
  const ph = h('div', { class: 'ph' }, key ? 'Loading picture…' : 'Not available');
  figure.append(ph, h('figcaption', {}, caption));
  if (!key) return;
  try {
    const blob = await api(`/admin/media/${key.split('/').map(encodeURIComponent).join('/')}`, { blob: true });
    if (!figure.isConnected) return;
    const url = URL.createObjectURL(blob); state.urls.push(url);
    const img = h('img', { alt: caption, title: 'Click to open full size', src: url });
    img.addEventListener('click', () => window.open(url, '_blank', 'noopener'));
    img.style.cursor = 'zoom-in';
    ph.replaceWith(img);
  } catch (e) { if (!(e instanceof AuthError)) ph.textContent = e.message; }
}

/** The whole story of one picture in plain sentences. */
function story(g, r) {
  const u = g.user, w = who(u), v = g.view, ip = ipOf(r.visitor) || ipOf(g);
  const who_ = `${w.label}${ip ? ` (IP ${ip})` : ''}`;
  const label = g.label || KIND[g.kind] || 'a picture';
  const what = g.kind === 'reel' ? `a first idea, “${label}”` : g.kind === 'final' ? `their ${label.toLowerCase()}` : `an ${label.toLowerCase()}`;
  const p = [h('p', {}, `At ${clock(g.started_at)} on ${day(g.started_at)}, the studio started drawing ${what} for ${who_}.`)];
  if (g.status === 'ready' || g.status === 'preview') {
    p.push(h('p', {}, `It took ${dur(g.run_s)} to draw${g.wait_s > 0.5 ? ` (after waiting ${dur(g.wait_s)} in the queue)` : ''} and was ready at ${clock(g.finished_at)}.${g.status === 'preview' ? ' The AI image service did not return a usable picture, so a plain layout drawing was shown instead.' : ''}`));
    const how = {
      seen_live: `They were on the page when it finished and opened the picture ${dur(v.seen_after_s)} later.`,
      seen_later: `They had already left when it finished. They came back and opened it ${dur(v.seen_after_s)} after it was ready.`,
      delivered: 'Their page was open and received it, but they have not opened the picture yet (usually because they had not reached the step that shows it).',
      returned: 'They had left when it finished and came back later, but the picture has still not been opened.',
      left: 'They had already left when it finished and have not come back, so they never saw it.',
      pending: 'It finished a moment ago, so it is too early to say whether they saw it.',
    }[v.code];
    if (how) p.push(h('p', {}, h('strong', {}, how)));
  } else if (g.status === 'failed') p.push(h('p', {}, `It failed${g.error ? `: ${g.error}` : '.'}`));
  else if (g.status === 'running') p.push(h('p', {}, 'It is still drawing.'));
  else if (g.status === 'dropped') p.push(h('p', {}, `It was cancelled${g.note ? ` (${g.note})` : ''}: the visitor changed something while it was drawing, so it was replaced.`));
  else if (g.status === 'interrupted') p.push(h('p', {}, 'It was cut off because the server restarted while it was drawing.'));
  return h('div', { class: 'story' }, p);
}

const openGeneration = (id) => openDrawer('Picture details', async (body, cur) => {
  body.append(h('p', { class: 'muted' }, 'Loading…'));
  let r;
  try { r = await api(`/admin/api/generations/${id}`); } catch (e) { if (state.cur === cur && !(e instanceof AuthError)) clear(body).append(h('p', { class: 'error' }, e.message)); return; }
  if (state.cur !== cur) return;
  const g = r.generation, v = g.view, u = g.user, d = g.design || {}, vis = r.visitor;
  cur.title = g.label || 'Picture details'; $('drawerTitle').textContent = cur.title;
  clear(body);
  const total = (g.wait_s || 0) + (g.run_s || 0);
  const f1 = h('figure', { class: 'imgbox' }), f2 = h('figure', { class: 'imgbox' });
  showImage(f1, r.image && r.image.key, g.status === 'preview' ? 'What the visitor got (layout drawing)' : 'What the visitor got');
  showImage(f2, r.photo && r.photo.key, 'The photo they uploaded');
  const ip = ipOf(vis) || ipOf(g);
  body.append(
    story(g, r),
    h('div', { class: 'row' }, resultBadge(g), viewBadge(v)),
    ...section('Pictures', h('div', { class: 'imgs' }, f1, f2)),
    ...section('How long it took',
      h('p', {}, h('strong', {}, g.status === 'running' ? 'Still drawing…' : `${dur(g.run_s)} to draw`), g.total_s ? ` · ${dur(g.total_s)} from the moment it was requested to the moment it was ready` : ''),
      total > 0 ? h('div', { class: 'timing', role: 'img', 'aria-label': `Waited ${dur(g.wait_s || 0)}, drawing took ${dur(g.run_s || 0)}` }, g.wait_s > 0 ? h('i', { class: 'wait', w: g.wait_s }) : null, h('i', { class: 'run', w: Math.max(g.run_s || 0.1, 0.1) })) : null,
      h('div', { class: 'legend' }, h('span', { c: 'color-mix(in srgb, var(--warn) 45%, var(--neutral-bg))' }, `Waiting in the queue: ${dur(g.wait_s || 0)}`), h('span', { c: 'var(--accent)' }, `Drawing: ${dur(g.run_s)}`)),
      kv([['Requested', g.queued_at ? full(g.queued_at) : null], ['Started drawing', full(g.started_at)], ['Ready', g.finished_at ? full(g.finished_at) : null]])),
    ...section('Did the visitor see it?',
      kv([
        ['Answer', (VIEW[v.code] || ['Not applicable'])[0] + (VIEW[v.code] ? ` — ${VIEW[v.code][2]}` : '')],
        ['Their page was told', g.delivered_at ? `${full(g.delivered_at)} (${dur(v.delivered_after_s)} after it was ready)` : (v.code === 'none' ? null : 'Never — no page was open to receive it')],
        ['Picture loaded in their browser', g.viewed_at ? `${full(g.viewed_at)} (${dur(v.seen_after_s)} after it was ready)` : (v.code === 'none' ? null : 'Not yet')],
      ]),
      h('p', { class: 'muted small' }, '“Saw it” means the picture was loaded in their browser, which happens as soon as the page shows it. No website can tell whether someone really looked at the screen.')),
    ...section('The visitor',
      kv([
        ['Name / contact', u.contact ? [u.contact.name, u.contact.phone, u.contact.email].filter(Boolean).join(' · ') || u.contact.raw : 'Not given (they have not asked for a quotation)'],
        ['IP address', ip ? h('span', { class: 'mono' }, ip) : 'Not recorded (this visit started before IP addresses were saved)'],
        ['Device', vis ? device(vis.client) : 'unknown (the session has expired)'], ['Started with', doorName(u.door)],
        ['Pictures drawn for them', `${r.visitor_generations} in total`], ['Visitor id', h('span', { class: 'mono' }, g.sid)],
      ]),
      h('button', { class: 'btn', type: 'button', onclick: () => openVisitor(g.sid) }, 'See everything this visitor did →')),
    ...section('What was drawn',
      kv([
        ['Kind', KIND[g.kind] || g.kind], ['Design', d.label ? `${d.label}${d.move_label ? ` · ${d.move_label}` : ''}` : g.label], ['In words', d.summary],
        ['Area covered', g.scope === 'all' ? 'The whole building front' : g.scope], ['Quality setting', g.resolution], ['Picture size', g.size ? `${g.size[0]} × ${g.size[1]} pixels` : null], ['How it was drawn', g.mode],
      ]),
      d.products && d.products.length ? h('table', { class: 'mini' }, h('thead', {}, h('tr', {}, h('th', {}, 'Where on the building'), h('th', {}, 'Material'), h('th', {}, 'Product code'))),
        h('tbody', {}, d.products.map((p) => h('tr', {}, h('td', {}, p.zone || ''), h('td', {}, p.name || ''), h('td', { class: 'mono' }, p.code || ''))))) : null),
    ...section('AI services used',
      g.calls && g.calls.length ? h('table', { class: 'mini' }, h('thead', {}, h('tr', {}, h('th', {}, 'Try'), h('th', {}, 'Service'), h('th', {}, 'Model'), h('th', { class: 'num' }, 'Took'), h('th', {}, 'Result'))),
        h('tbody', {}, g.calls.map((c, i) => {
          const rs = CALL_RESULT[c.outcome] || [String(c.outcome).replace(/_/g, ' '), 'bad'];
          return h('tr', {}, h('td', {}, String(i + 1)), h('td', {}, c.provider === 'bfl' ? 'Black Forest Labs (FLUX)' : c.provider === 'wavespeed' ? 'WaveSpeed (FLUX)' : c.provider === 'gemini' ? 'Google Gemini' : c.provider), h('td', { class: 'mono' }, c.model || ''), h('td', { class: 'num' }, dur(c.seconds)),
            h('td', {}, badge(rs[0], rs[1]), c.note ? h('div', { class: 'muted small' }, c.note) : null));
        }))) : h('p', { class: 'muted' }, g.status === 'running' ? 'In progress.' : 'No AI service was used: the layout drawing is made by the server itself.')),
    ...section('Quality checks and notes',
      kv([['Alignment with the photo', g.alignment], ['Warnings', (g.warnings || []).join(', ')], ['Reasons for retrying', (g.reasons || []).join(', ')], ['Note', g.note], ['Error', g.error], ['Photo id', g.photo_id], ['Design id', g.plan_hash]])),
    ...(r.generation.prompt ? section('The exact instructions sent to the AI', h('details', {}, h('summary', {}, 'Show the instructions'), h('pre', { class: 'prompt' }, r.generation.prompt),
      h('button', { class: 'btn', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(r.generation.prompt); toast('Copied'); } catch { toast('Could not copy'); } } }, 'Copy'))) : []),
  );
});

const mono = (t) => h('span', { class: 'mono' }, t);
const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
const mapLink = (g) => h('a', { href: `https://www.google.com/maps?q=${g.lat},${g.lon}`, target: '_blank', rel: 'noopener noreferrer' }, `${g.lat}, ${g.lon}`);

/** Everything recorded about the visitor's browser and device when they arrived. */
function visitorDevice(c) {
  if (!c) return [];
  const p = c.page || {};
  const dims = (a) => (Array.isArray(a) ? a.join(' × ') : null);
  return section('Browser and device report', kv([
    ['Address came from', c.ip_source ? `${c.ip_source}${c.country ? ` · country ${c.country}` : ''}` : (c.country ? `country ${c.country}` : null)],
    ['Browser', c.browser ? `${c.browser} ${c.browser_version || ''}`.trim() : null], ['System', c.os ? `${c.os} · ${c.device_type || ''}` : null],
    ['Scripted / headless', c.bot ? 'yes, it looks like a bot or automated browser' : (p.webdriver ? 'yes (the browser says it is automated)' : null)],
    ['Languages', (c.langs || []).join(', ') || null], ['Time zone', p.tz ? `${p.tz}${p.tz_offset_min !== undefined ? ` (UTC${-p.tz_offset_min >= 0 ? '+' : '-'}${Math.floor(Math.abs(p.tz_offset_min) / 60)}:${String(Math.abs(p.tz_offset_min) % 60).padStart(2, '0')})` : ''}` : null],
    ['Screen / window', p.screen ? `${dims(p.screen)} screen · ${dims(p.viewport) || '?'} window${p.dpr ? ` · pixel ratio ${p.dpr}` : ''}` : null],
    ['Hardware', [p.cores ? `${p.cores} cores` : null, p.device_memory_gb ? `${p.device_memory_gb} GB memory` : null, p.touch_points ? `touch (${p.touch_points} points)` : null].filter(Boolean).join(' · ') || null],
    ['Connection', p.connection ? [p.connection.type, p.connection.downlink_mbps ? `${p.connection.downlink_mbps} Mbit/s` : null, p.connection.rtt_ms ? `${p.connection.rtt_ms} ms` : null, p.connection.save_data ? 'data saver on' : null].filter(Boolean).join(' · ') : null],
    ['Came from', p.referrer || c.referer || null], ['Landing page', p.landing_path || null],
    ['Campaign', p.utm ? Object.entries(p.utm).map(([k, v]) => `${k}: ${v}`).join(' · ') : null],
    ['Forwarded address chain', c.forwarded_for ? mono(c.forwarded_for) : null],
  ]));
}

/** Every photo this visitor sent: the verdict, what the file was, and where its copy is kept. */
function visitorUploads(activity) {
  const ups = activity.filter((a) => a.kind === 'photo_upload');
  if (!ups.length) return [];
  const archive = (pid) => activity.find((a) => a.kind === 'photo_archive' && a.data && a.data.pid === pid);
  const reads = (pid) => activity.find((a) => a.kind === 'photo_read' && a.data && a.data.photo_id === pid);
  return section(`Photos they sent (${ups.length})`, h('div', { class: 'table-wrap' }, h('table', { class: 'mini' },
    h('thead', {}, h('tr', {}, ['When', 'Result', 'The file', 'Fingerprint (sha256)', 'Camera / location', 'Server work', 'Copy kept'].map((t) => h('th', {}, t)))),
    h('tbody', {}, ups.map((a) => {
      const d = a.data, ex = d.exif || {}, ar = d.photo_id ? archive(d.photo_id) : null, rd = d.photo_id ? reads(d.photo_id) : null;
      const rss = rd && rd.data.steps && rd.data.steps.readFloors ? rd.data.steps.readFloors.rss_mb : null;
      return h('tr', {},
        h('td', {}, when(a.ts)),
        h('td', {}, d.outcome === 'accepted' ? badge('Accepted', 'ok') : badge(`Refused: ${d.reason || '?'}`, 'bad'), rd ? h('div', { class: 'muted small' }, `read: ${rd.data.outcome}${rd.data.floors ? ` · ${rd.data.floors} floors` : ''}`) : null),
        h('td', {}, `${d.name || 'unnamed'}`, h('div', { class: 'muted small' }, [d.real_format, d.w ? `${d.w} × ${d.h} px` : null, d.megapixels ? `${d.megapixels} MP` : null, d.bytes ? kb(d.bytes) : null, d.declared_type && d.declared_type !== `image/${d.real_format}` ? `claimed ${d.declared_type}` : null].filter(Boolean).join(' · '))),
        h('td', {}, d.sha256 ? h('span', { class: 'mono', title: d.sha256 }, d.sha256.slice(0, 16) + '…') : '—'),
        h('td', {}, [ex.make, ex.model].filter(Boolean).join(' ') || '—', ex.taken ? h('div', { class: 'muted small' }, ex.taken.slice(0, 19).replace('T', ' ')) : null, a.gps ? h('div', {}, mapLink(a.gps)) : (d.has_gps ? h('div', { class: 'muted small' }, 'has GPS') : null)),
        h('td', {}, d.total_ms !== undefined ? `${d.total_ms} ms upload` : '—', rd && rd.data.total_ms ? h('div', { class: 'muted small' }, `${(rd.data.total_ms / 1000).toFixed(1)} s read${rss ? ` · ${rss} MB at floor step` : ''}`) : null),
        h('td', {}, ar ? (ar.data.status === 'ok' ? badge('Archived', 'ok', false, 'Cloudinary') : badge('Archive failed', 'bad', false, (ar.data.clean && ar.data.clean.error) || '')) : '—',
          ar && ar.archive && ar.archive.clean ? h('div', {}, h('a', { href: ar.archive.clean.url, target: '_blank', rel: 'noopener noreferrer' }, 'cleaned copy')) : null,
          ar && ar.data.original && ar.data.original.public_id ? h('div', { class: 'muted small mono', title: 'private asset: open it from the Cloudinary console' }, ar.data.original.public_id.split('/').slice(-2).join('/')) : null));
    })))));
}

/** The raw log for this visitor, newest first, for anything the tables above do not show. */
function visitorLog(activity) {
  if (!activity.length) return [];
  return section(`Server log for this visitor (${activity.length})`, h('details', {}, h('summary', {}, 'Show every logged event'),
    h('ul', { class: 'timeline' }, activity.map((a) => h('li', {}, mono(clock(a.ts)), ` ${a.kind.replace(/_/g, ' ')} `, h('span', { class: 'muted small' }, JSON.stringify(a.data).slice(0, 300)))))));
}

const openVisitor = (sid) => openDrawer('Visitor', async (body, cur) => {
  body.append(h('p', { class: 'muted' }, 'Loading…'));
  let r;
  try { r = await api(`/admin/api/users/${sid}`); } catch (e) { if (state.cur === cur && !(e instanceof AuthError)) clear(body).append(h('p', { class: 'error' }, e.message)); return; }
  if (state.cur !== cur) return;
  const vis = r.visitor, t = r.totals;
  const w = who({ sid, contact: r.contact }), ip = ipOf(vis);
  cur.title = w.label; $('drawerTitle').textContent = w.label;
  clear(body);
  const key = new Set(['photo_read', 'final_ready', 'reel_ready', 'estimate_ready', 'hd_ready', 'server_error', 'photo_rejected']);
  const NAMES = { photo_read: 'Photo uploaded and read', photo_rejected: 'Photo rejected', reel_planned: 'First ideas planned', reel_ready: 'First idea ready', reel_failed: 'First idea failed', final_status: 'Final design progress', final_ready: 'Final design ready', estimate_ready: 'Cost estimate ready', hd_ready: 'HD download ready', server_error: 'Something went wrong', reference_read: 'Inspiration photo read' };
  body.append(
    ...section('About this visitor',
      kv([
        ['Name / contact', r.contact ? [r.contact.name, r.contact.phone, r.contact.email, r.contact.city].filter(Boolean).join(' · ') || r.contact.raw : 'Not given (they have not asked for a quotation)'],
        ['Quotations requested', r.contact ? String(r.contact.quotes) : '0'],
        ['IP address', ip ? h('span', { class: 'mono' }, ip) : 'Not recorded (this visit started before IP addresses were saved)'],
        ['Device', vis.expired ? null : device(vis.client)], ['Language', vis.client && vis.client.lang && vis.client.lang !== '*' ? vis.client.lang : null],
        ['Device id', vis.client && vis.client.device ? h('span', { class: 'mono' }, vis.client.device) : null],
        ['Started with', doorName(vis.door)], ['First seen', vis.created ? `${full(vis.created)} (${ago(vis.created)})` : 'longer ago than the session lifetime'],
        ['Building photo', vis.photo ? `${vis.photo.status === 'ready' ? 'uploaded and read' : vis.photo.status || '?'}${vis.photo.w ? ` · ${vis.photo.w} × ${vis.photo.h} px` : ''}${vis.photo.floors ? ` · ${vis.photo.floors} floors` : ''}` : (vis.expired ? null : 'none uploaded yet')],
        ['Visitor id', h('span', { class: 'mono' }, sid)],
      ]),
      vis.expired ? h('p', { class: 'muted small' }, 'The session itself has expired from the database; only its picture log is left.') : null),
    ...visitorDevice(vis.client),
    ...visitorUploads(r.activity || []),
    ...section(`Pictures drawn for them (${r.generations.length})`,
      r.generations.length ? h('p', { class: 'muted' }, `${t.ready} ready · ${t.preview} layout drawing only · ${t.failed} failed · ${t.seen} seen · ${t.left} never seen (left) · ${dur(t.run_s.avg)} on average`) : null,
      !r.generations.length && vis.images_made ? h('p', { class: 'muted' }, `${plural(vis.images_made, 'picture')} ${vis.images_made === 1 ? 'was' : 'were'} made in this session before the log existed, so the timing and viewing were not recorded.`) : null,
      r.generations.length ? h('table', { class: 'mini click' }, h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Picture'), h('th', { class: 'num' }, 'Took'), h('th', {}, 'What happened'), h('th', {}, 'Seen?'))),
        h('tbody', {}, r.generations.map((g) => {
          const tr = h('tr', { tabindex: '0' }, h('td', {}, when(g.started_at)), h('td', {}, `${KIND[g.kind] || g.kind}: ${g.label || ''}`), h('td', { class: 'num' }, dur(g.run_s)), h('td', {}, resultBadge(g)), h('td', {}, viewBadge(g.view)));
          const open = () => openGeneration(g._id); tr.addEventListener('click', open); tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); }); return tr;
        }))) : (vis.images_made ? null : h('p', { class: 'muted' }, 'Nothing drawn yet.'))),
    ...section('What they did, step by step', r.timeline.length ? h('ul', { class: 'timeline' }, r.timeline.map((e) => h('li', { class: key.has(e.name) ? 'key' : '' }, h('span', { class: 'mono' }, clock(e.ts)), ` ${NAMES[e.name] || e.name.replace(/_/g, ' ')}`, e.variant ? ` · ${e.variant}` : '', e.status ? ` · ${e.status}` : ''))) : h('p', { class: 'muted' }, 'No steps recorded (older than the session lifetime).')),
    ...visitorLog(r.activity || []),
    ...(vis.brief ? section('Their answers', h('details', {}, h('summary', {}, 'Show everything they answered'), h('pre', { class: 'prompt' }, JSON.stringify(vis.brief, null, 2)))) : []),
  );
});

// ------------------------------------------------------------------ CSV
function csvCell(x) { const s = x === null || x === undefined ? '' : String(x); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
function exportCsv() {
  const head = ['started', 'ready_at', 'visitor_id', 'visitor_name_or_contact', 'ip_address', 'started_with', 'kind', 'picture', 'style', 'made_with', 'model', 'seconds_to_draw', 'seconds_waited', 'what_happened', 'did_they_see_it', 'seconds_until_opened'];
  const rows = state.gen.items.filter(matchesSearch).map((g) => {
    const c = g.user.contact || {};
    return [new Date(g.started_at * 1000).toISOString(), g.finished_at ? new Date(g.finished_at * 1000).toISOString() : '', g.sid, [c.name, c.phone, c.email].filter(Boolean).join(' '), g.ip || '', doorName(g.user.door), KIND[g.kind] || g.kind, g.label, g.style, g.provider, g.model, g.run_s, g.wait_s, g.status, g.view.code, g.view.seen_after_s];
  });
  const blob = new Blob([[head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n')], { type: 'text/csv' });
  const a = h('a', { href: URL.createObjectURL(blob), download: `facade-studio-pictures-${new Date().toISOString().slice(0, 10)}.csv` });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Downloaded ${plural(rows.length, 'row')}`);
}

// ------------------------------------------------------------------ wiring
function setTab(tab) {
  state.tab = tab;
  for (const t of ['gen', 'users']) { $(`tab-${t}`).setAttribute('aria-selected', String(t === tab)); $(`pane-${t}`).hidden = t !== tab; }
  if (tab === 'gen' && !state.gen.items.length) loadGenerations(false);
  if (tab === 'users' && !state.users.items.length) loadUsers(false);
}
$('tab-gen').addEventListener('click', () => setTab('gen'));
$('tab-users').addEventListener('click', () => setTab('users'));
$('windowSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  state.hours = Number(b.dataset.h);
  for (const x of $('windowSeg').children) x.classList.toggle('on', x === b);
  state.users.items = []; state.gen.items = [];
  refresh();
});
for (const id of ['fKind', 'fStatus', 'fView']) $(id).addEventListener('change', () => loadGenerations(false));
$('fSid').addEventListener('input', () => { renderGenerations(); clearTimeout(state.filterTimer); state.filterTimer = setTimeout(() => { if (/^[0-9a-f]{32}$/.test($('fSid').value.trim()) || !$('fSid').value.trim()) loadGenerations(false); }, 350); });
$('filters').addEventListener('submit', (e) => e.preventDefault());
$('genMore').addEventListener('click', () => loadGenerations(true));
$('userMore').addEventListener('click', () => loadUsers(true));
$('csv').addEventListener('click', exportCsv);
$('reload').addEventListener('click', async () => { await refresh(); toast('Updated'); });

async function refresh() {
  try {
    await Promise.all([loadOverview(), state.tab === 'gen' ? loadGenerations(false) : loadUsers(false)]);
  } catch (e) { if (!(e instanceof AuthError)) clear($('notices')).append(h('div', { class: 'notice bad' }, h('strong', {}, 'Could not reach the server'), e.message)); }
}
function start() {
  $('login').hidden = true; $('app').hidden = false;
  setHelp(localStorage.getItem(HELP_KEY) !== 'hidden', false);
  refresh();
  clearInterval(state.timer);
  state.timer = setInterval(() => { if ($('auto').checked && !document.hidden && $('drawer').hidden) refresh(); }, 15000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && state.token && $('auto').checked && $('drawer').hidden) refresh(); });

if (state.token) start(); else showLogin();
