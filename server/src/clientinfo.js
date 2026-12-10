// What the server records about a visitor when a session starts (their "login"): who they are as far as the network and the
// browser say, and what the page reports about the device. Technical details only, no fingerprinting tricks, and every
// field the page sends is whitelisted and length-capped here, because it comes from the visitor's browser.
import crypto from 'node:crypto';
import net from 'node:net';

const IP_RE = /^[0-9a-fA-F:.]{3,45}$/;
const cap = (v, n) => String(v ?? '').slice(0, n);
const isIp = (s) => IP_RE.test(s);
const cleanIp = (s) => String(s || '').trim().replace(/^::ffff:/i, '');

// Cloudflare's published edge ranges (https://www.cloudflare.com/ips-v4 and ips-v6, checked 2026-12-10; they change rarely).
// Used only to decide whether the nearest hop really is Cloudflare, so a visitor cannot choose their own logged address.
const CLOUDFLARE = new net.BlockList();
for (const c of ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22']) { const [a, n] = c.split('/'); CLOUDFLARE.addSubnet(a, +n, 'ipv4'); }
for (const c of ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32']) { const [a, n] = c.split('/'); CLOUDFLARE.addSubnet(a, +n, 'ipv6'); }
export const isCloudflare = (ip) => { try { return net.isIP(ip) > 0 && CLOUDFLARE.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4'); } catch { return false; } };

/** The visitor's address, and which header it came from.
 *  - CLIENT_IP_HEADER (`pinnedHeader`) set: that header decides (the operator vouches for it).
 *  - Otherwise Cloudflare's CF-Connecting-IP (or True-Client-IP), but only when the nearest hop, the last X-Forwarded-For entry
 *    (or the socket when there is none), really is a Cloudflare address. Anyone who reaches the server without going through
 *    Cloudflare could send that header themselves, and the log must not believe it.
 *  - Then Express's own answer when TRUST_PROXY is set, then the nearest hop: the last X-Forwarded-For entry (the one proxy in
 *    front of us appended it; the visitor cannot forge it). A header that is present but not an address stores no address at all.
 *  - With no proxy headers, the socket. */
export function visitorIp(req, { trustProxy = false, pinnedHeader = '' } = {}) {
  const header = (name) => cleanIp(String(req.get(name) || '').split(',')[0]);
  const pick = (ip, source) => (isIp(ip) ? { ip, source } : null);
  if (pinnedHeader) { const hit = pick(header(pinnedHeader), pinnedHeader.toLowerCase()); if (hit) return hit; }
  const chain = String(req.get('x-forwarded-for') || '').split(',').map((x) => x.trim()).filter(Boolean);
  const nearest = chain.length ? cleanIp(chain[chain.length - 1]) : cleanIp(req.socket && req.socket.remoteAddress);
  if (isCloudflare(nearest)) {
    const viaCf = pick(header('cf-connecting-ip'), 'cf-connecting-ip');
    if (viaCf) return viaCf;
    const viaTrue = pick(header('true-client-ip'), 'true-client-ip');
    if (viaTrue) return viaTrue;
  }
  if (trustProxy) { const hit = pick(cleanIp(req.ip), 'express-trust-proxy'); if (hit) return hit; }
  if (chain.length) return pick(nearest, 'x-forwarded-for-last') || { ip: '', source: 'x-forwarded-for-invalid' };
  return pick(nearest, 'socket') || { ip: '', source: 'none' };
}

/** Browser, operating system and kind of device from a User-Agent string. Plain rules, in the order that matters
 *  (Edge and Opera say "Chrome" too, Chrome says "Safari" too). `bot` also catches headless and scripted clients. */
export function parseUserAgent(ua) {
  const s = String(ua || '');
  const bot = /bot|crawl|spider|slurp|headless|phantom|puppeteer|playwright|selenium|curl\/|wget|python-requests|httpclient|axios|node-fetch|go-http|java\//i.test(s);
  let browser = 'Other', ver = '';
  const m = (re) => { const r = re.exec(s); return r ? r[1] : ''; };
  if (/Edg(e|A|iOS)?\//.test(s)) { browser = 'Edge'; ver = m(/Edg(?:e|A|iOS)?\/(\d+)/); }
  else if (/OPR\/|Opera/.test(s)) { browser = 'Opera'; ver = m(/OPR\/(\d+)/); }
  else if (/SamsungBrowser\//.test(s)) { browser = 'Samsung Internet'; ver = m(/SamsungBrowser\/(\d+)/); }
  else if (/Firefox\/|FxiOS\//.test(s)) { browser = 'Firefox'; ver = m(/(?:Firefox|FxiOS)\/(\d+)/); }
  else if (/CriOS\/|Chrome\//.test(s)) { browser = 'Chrome'; ver = m(/(?:CriOS|Chrome)\/(\d+)/); }
  else if (/Safari\//.test(s) && /Version\//.test(s)) { browser = 'Safari'; ver = m(/Version\/(\d+)/); }
  let os = 'Other';
  if (/Windows NT/.test(s)) os = 'Windows';
  else if (/iPhone|iPad|iPod/.test(s)) os = 'iOS';
  else if (/Android/.test(s)) os = 'Android';
  else if (/Mac OS X|Macintosh/.test(s)) os = 'macOS';
  else if (/CrOS/.test(s)) os = 'ChromeOS';
  else if (/Linux|X11/.test(s)) os = 'Linux';
  let device = 'desktop';
  if (/iPad|Tablet|PlayBook/.test(s) || (/Android/.test(s) && !/Mobile/.test(s))) device = 'tablet';
  else if (/Mobi|iPhone|iPod|Android/.test(s)) device = 'mobile';
  return { browser, browser_version: ver, os, device_type: device, bot };
}

const int = (v, lo, hi) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const pair = (v, hi) => (Array.isArray(v) && v.length === 2 && v.every((x) => int(x, 0, hi) !== null) ? v.map((x) => int(x, 0, hi)) : null);
const word = (v, n) => { const s = cap(v, n).replace(/[^\w .:/+\-@]/g, '').trim(); return s || null; };

/** What the page said about itself, reduced to a fixed shape. Anything unexpected is dropped, never stored as sent. */
export function cleanPageReport(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const out = {};
  const put = (k, v) => { if (v !== null && v !== undefined && v !== '') out[k] = v; };
  put('tz', /^[A-Za-z0-9_/+\-]{1,40}$/.test(String(r.tz || '')) ? String(r.tz) : null);
  put('tz_offset_min', int(r.tz_offset_min, -900, 900));
  put('screen', pair(r.screen, 20000));
  put('viewport', pair(r.viewport, 20000));
  const dpr = Number(r.dpr); put('dpr', Number.isFinite(dpr) && dpr > 0 && dpr <= 10 ? Math.round(dpr * 100) / 100 : null);
  put('touch_points', int(r.touch_points, 0, 50));
  put('langs', Array.isArray(r.langs) ? r.langs.slice(0, 5).map((x) => word(x, 16)).filter(Boolean) : null);
  put('cores', int(r.cores, 1, 256));
  const mem = Number(r.device_memory_gb); put('device_memory_gb', Number.isFinite(mem) && mem > 0 && mem <= 512 ? mem : null);
  put('webdriver', typeof r.webdriver === 'boolean' ? r.webdriver : null);
  if (r.connection && typeof r.connection === 'object') {
    const c = {};
    const eff = word(r.connection.type, 12); if (eff) c.type = eff;
    const dl = Number(r.connection.downlink_mbps); if (Number.isFinite(dl) && dl >= 0 && dl <= 100000) c.downlink_mbps = dl;
    const rtt = int(r.connection.rtt_ms, 0, 100000); if (rtt !== null) c.rtt_ms = rtt;
    if (typeof r.connection.save_data === 'boolean') c.save_data = r.connection.save_data;
    if (Object.keys(c).length) out.connection = c;
  }
  put('landing_path', typeof r.landing_path === 'string' ? cap(r.landing_path, 200).replace(/[\u0000-\u001f]/g, '') : null);
  put('referrer', typeof r.referrer === 'string' ? cap(r.referrer, 300).replace(/[\u0000-\u001f]/g, '') : null);
  if (r.utm && typeof r.utm === 'object') {
    const u = {};
    for (const k of ['source', 'medium', 'campaign', 'term', 'content']) { const v = word(r.utm[k], 80); if (v) u[k] = v; }
    if (Object.keys(u).length) out.utm = u;
  }
  return Object.keys(out).length ? out : null;
}

/** The record kept on the session: network facts from the request, the parsed browser, and the page's own report. `device` is a
 *  short keyed hash of address + browser, so sessions from the same device can be recognised without comparing them by eye. */
export function buildClientInfo(req, { signingKey, trustProxy = false, pinnedHeader = '', report = null } = {}) {
  const { ip, source } = visitorIp(req, { trustProxy, pinnedHeader });
  const ua = cap(req.get('user-agent'), 240);
  const langs = String(req.get('accept-language') || '').split(',').map((x) => x.split(';')[0].trim()).filter(Boolean);
  const device = ip ? crypto.createHmac('sha256', signingKey).update(`device:${ip}|${ua}`).digest('hex').slice(0, 12) : null;
  const hints = {};
  for (const [k, h] of [['ch_ua', 'sec-ch-ua'], ['ch_platform', 'sec-ch-ua-platform'], ['ch_mobile', 'sec-ch-ua-mobile']]) {
    const v = req.get(h); if (v) hints[k] = cap(v, 160);
  }
  const info = {
    ip: ip || null, ip_source: source, ua, lang: (langs[0] || '').slice(0, 16), device,
    ...parseUserAgent(ua),
    langs: langs.slice(0, 5).map((x) => x.slice(0, 16)),
    country: cap(req.get('cf-ipcountry'), 2).toUpperCase() || null,
    forwarded_for: cap(req.get('x-forwarded-for'), 200) || null, // the raw chain, to check which hop is the visitor
    origin: cap(req.get('origin'), 200) || null, referer: cap(req.get('referer'), 300) || null,
    ...hints,
    started_at: Date.now() / 1000,
    request_id: req.id || null,
  };
  const page = cleanPageReport(report);
  if (page) info.page = page;
  for (const k of Object.keys(info)) if (info[k] === null || info[k] === '' || (Array.isArray(info[k]) && !info[k].length)) delete info[k];
  info.ip = info.ip ?? null; // always present, as before
  return info;
}
