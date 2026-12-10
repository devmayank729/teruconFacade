// Settings are read from process.env at call time (like the Python `env()`), so tests and `.env` loading can change
// them after import. A variable that is unset or empty falls back to DEFAULTS.
import fs from 'node:fs';

export const DEFAULTS = {
  MONGO_URI: '',
  MONGO_DB: 'terucon_facade',
  SIGNING_KEY: '',
  ADMIN_TOKEN: '',
  CORS_ORIGINS: '*',
  BFL_API_KEY: '',
  BFL_BASE: 'https://api.bfl.ai',
  // FLUX 3.1 Image, Quality mode, for every render: the four designs, the ideas and the HD copy (the user's decision of 2026-12-07,
  // docs/v3/decisions.md D10.1). On 2026-12-06 FLUX 3.1 had failed the user's check on the prompt we ship (2 of 5 inputs for Quality, 0 of 5
  // for Fast: it closes balconies, floors and ground floors that FLUX 3 keeps open, D9.4 and D9.5) and was left off; it is on again by
  // the user's choice, and FLUX 3 stays one setting away: BFL_FINAL_PATH=/v1/flux-3-image BFL_REEL_PATH=/v1/flux-3-image.
  // At list price a 4 MP design costs $0.28 on Quality (FLUX 3: $0.10), so SESSION_MAX_USD binds sooner (D10.1).
  BFL_FINAL_PATH: '/v1/flux-3.1-image',
  BFL_REEL_PATH: '/v1/flux-3.1-image',
  // Klein is the third step of the fallback chain (after fal.ai), on the same BFL account.
  BFL_REEL_FALLBACK_PATH: '/v1/flux-3-image-klein',
  // FLUX 3.1 Image (BFL_*_PATH=/v1/flux-3.1-image): "quality" (BFL's own default and ours; fine detail, consistency across
  // references) or "fast" (volume and latency; 40 to 67% of quality's list price, 67% at our 2k finals). Ignored on the FLUX 3
  // and Klein paths.
  BFL_IMAGE_MODE: 'quality',
  // Sizes (the user's decision of 2026-12-09, docs/v3/decisions.md D11): the ideas, drawn on their own while the visitor answers,
  // are 1K on every provider; the designs made from their answers are BFL's "1.5K" (1.5 MP) on BFL and WaveSpeed's "2K" tier
  // (2 MP, which is also how it is priced) on WaveSpeed, in the photo's own aspect. A design is its own HD download.
  // FINAL_RESOLUTION: every provider of the designs except WaveSpeed. A tier name ("1k", "1.5k" = 2 MP, "2k" = 4 MP) or "<n>MP".
  FINAL_RESOLUTION: '1.5MP',
  WAVESPEED_FINAL_RESOLUTION: '2MP', // the designs when WaveSpeed draws them (set it to FINAL_RESOLUTION's value for one size on every provider)
  REEL_RESOLUTION: '1k',
  HD_RESOLUTION: '2k',
  BFL_SAFETY_TOLERANCE: '2',
  BFL_BUSY_WAIT_S: '90',
  // The fallback chain (docs/v3/decisions.md D10.2, order changed in D11): every render tries WaveSpeed (FLUX 3.1 Quality) first, then
  // BFL (the same model), then BFL Klein, then Gemini. A provider whose key is not set is skipped, and so is a step switched off here.
  // RENDER_CHAIN is the order ("bfl" alone pins one provider; the paid comparison scripts pin their own steps, without WaveSpeed).
  // WaveSpeed first was the user's choice of 2026-12-09 while the BFL balance was nearly empty. With BFL topped up,
  // "bfl,wavespeed,klein,gemini" is the earlier order (BFL drew a design in about 16 s; the one real WaveSpeed design took 31 s).
  // Every visitor photo now goes to WaveSpeed, which keeps uploaded files for 7 days.
  RENDER_CHAIN: 'wavespeed,bfl,klein,gemini',
  KLEIN_FALLBACK: '1',             // 0 = no Klein step in any chain (REEL_KLEIN_FALLBACK=0 also removes it from the ideas)
  // Only when WaveSpeed comes AFTER BFL in RENDER_CHAIN: BFL may answer "too many requests" for this long (waiting in line included)
  // before WaveSpeed takes the render over. 0 = always stay in BFL's line (up to BROKER_MAX_WAIT_S). Otherwise this does nothing:
  // with WaveSpeed first, a busy WaveSpeed is waited for.
  BFL_BUSY_FALLBACK_S: '30',
  // WaveSpeed AI (https://wavespeed.ai/docs/rest-api). Blank key = the step is skipped. Runs FLUX 3.1 Image in BFL_IMAGE_MODE (quality).
  // Written from the documentation and the user's sample; one real design had gone through it by 2026-12-09. Account limits
  // (https://wavespeed.ai/docs/account-levels): a new account may start 5 renders a minute and run 2 at once; any top-up raises that
  // to 500 and 300. Check the account's level before relying on it as the first provider.
  WAVESPEED_API_KEY: '',
  WAVESPEED_BASE: 'https://api.wavespeed.ai',
  WAVESPEED_MODEL: '',             // blank = black-forest-labs/flux-3.1-image
  WAVESPEED_MAX_CONCURRENT: '22',  // WaveSpeed renders in flight (as many as BFL had when it was first); a lower account limit lowers it by its 429s
  // The flow trace: one terminal line per step of every job (photo read on Modal, each provider try, each fallback). 0 = off.
  FLOW_LOG: '1',
  GEMINI_API_KEY: '',
  GEMINI_BASE: 'https://generativelanguage.googleapis.com/v1beta',
  // Comma-separated candidates, tried in order; the first one the key or project can use is kept.
  GEMINI_TEXT_MODEL: 'gemini-3.8-flash,gemini-3.5-flash,gemini-3-flash-preview,gemini-2.5-flash',
  GEMINI_IMAGE_MODEL: 'gemini-nano-banana-2.1,gemini-3-pro-image,gemini-3-pro-image-preview,gemini-2.5-flash-image',
  // Vertex AI (used when a service-account key is present). Project defaults to the key's project_id.
  VERTEX_PROJECT: '',
  VERTEX_LOCATION: 'global',
  VERTEX_BASE: '',
  // GPU photo reader on Modal (an HTTP API guarded by a Modal proxy token). Blank = read photos on this machine.
  PERCEPTION_URL: '',
  MODAL_PROXY_TOKEN_ID: '',
  MODAL_PROXY_TOKEN_SECRET: '',
  PERCEPTION_TIMEOUT: '600',
  CRM_WEBHOOK_URL: '',
  MAX_RETRIES: '2',
  SESSION_TTL_DAYS: '30',
  // How long the generation log (admin panel) keeps its records. It outlives sessions on purpose.
  GENLOG_RETENTION_DAYS: '180',
  PUBLIC_BASE_URL: '',
  DATA_DIR: '',
  TERUCON_WORKERS: '16',
  // Image renders in flight. Blank = 512 with the render broker on (renders then spend their time waiting inside it), 64 with it off.
  TERUCON_RENDER_WORKERS: '',
  // The render broker (v3 plan, Phase 1): one fair priority queue in front of BFL and Gemini. On by default since the Phase 1 gate.
  // 0 = every render calls its provider directly, as before.
  BROKER: '1',
  // Phase 5 (realism, no invented geometry), as the user decided on the vote (docs/v3/decisions.md D5.6, D5.8): designs on v3
  // with the inward edge; ideas stay on v2. Both checks for invented structure are off: on the voted pictures the check caught
  // at most 1 of 5 invented marks and flagged 4-6 of the other 59.
  ALPHA_INWARD: '1',               // 1 = the blend edge lies inside the scope: no generated pixel passes it
  PROMPT_VERSION_FINAL: 'v3',      // the four designs; v3 = "re-clad only the listed parts, keep every window and door where it is"
  PROMPT_VERSION_REEL: 'v2',       // ideas
  PROMPT_VERSION: '',              // v2 or v3 for both kinds, when a kind's own setting is not set
  FINAL_STRUCTURE_CHECK: '0',      // 1 = designs are also rejected for added floors, balconies or windows
  // A finished design is held back until the lettering check answers. After this many seconds it is shown unchecked (marked in the
  // generation log), the user's choice of 2026-12-09 for speed. 0 = wait for the answer however long it takes (up to 60 s a try).
  LETTERING_CHECK_LIMIT_S: '8',
  REEL_CHECK: '0',                 // 1 = ideas are checked for text and added structure; one retry, else the idea fails
  BENCH_MAX_USD: '5',              // a paid script (scripts/compare.mjs) refuses a render that would pass this estimate
  // Phase 4 (design brain v2). The gate was not passed (D4.13), so by the user's rule: STRICT_SYSTEMS and SCOPED_PROMPTS on (render
  // only what the customer picked), the art director off. STRICT_SYSTEMS=0 also makes the page's "windows kept" claims false (D4.12).
  STRICT_SYSTEMS: '1',             // 1 = only the customer's cladding systems (else the niche's likely ones) in every slot; no new glass if they kept the windows
  ART_DIRECTOR: '0',               // 1 = one Gemini call chooses among the solver's candidates for the four designs
  ART_DIRECTOR_REEL: '0',          // 1 = the same for the ideas (planning then runs as a job before the first idea)
  ART_DIRECTOR_TIMEOUT_S: '9.3',   // after this the solver's picks are used (logged as art_director_fallback); measured p90 + 2 s (D4.6)
  SCOPED_PROMPTS: '1',             // 1 = prompts list only the wall parts and glazing in scope, plus what must stay as it is
  BFL_MAX_CONCURRENT: '22',        // BFL allows 24 active tasks per account; two spare for the admin playground and scripts
  BFL_MIN_CONCURRENT: '8',         // a 429 never lowers the limit under this
  BFL_P0_RESERVE: '0',             // slots only a first idea may take (0 = none)
  GEMINI_MAX_CONCURRENT: '16',
  BROKER_SESSION_MAX_INFLIGHT: '4', // slots one session may hold for finals, more ideas and HD
  BROKER_MAX_WAIT_S: '1200',       // a render that waited this long for a slot gives up (lane_timeout); 0 = never
  SESSION_MAX_USD: '3.00',         // estimated render spend per session; above it renders stop (session_budget); 0 = no cap
  GEMINI_IMAGE_USD: '0.05',        // what one Gemini image counts as in that estimate
  TERUCON_INSTANCES: '1',          // API processes behind the load balancer. The render limits are per process.
  TERUCON_SSE_MAX_SECONDS: '900',
  // Added in the Node port (see docs/MIGRATION_BUGS.md)
  TERUCON_VISION_THREADS: '',
  TRUST_PROXY: '',
  RATE_LIMIT: '1',
  // Forensic logging, upload checks and memory safeguards (src/telemetry.js, uploadscan.js, guard.js, cloudinary.js)
  TELEMETRY: '1',                  // 1 = AUDIT lines, the activity log, the heartbeat and the check for a dead predecessor at boot
  HEARTBEAT_BUSY_S: '2',           // how often the run record is saved while photo reads or renders are running
  HEARTBEAT_IDLE_S: '10',          // ... and while nothing is
  CLIENT_IP_HEADER: '',            // pin the header the visitor's address is read from (default: Cloudflare's, then the proxy chain)
  MEMORY_GUARD: '1',               // 1 = turn new photo uploads away (503, retry shortly) when memory is nearly full and work is running
  MEMORY_SHED_AT: '0.85',          // ... "nearly full" = this share of the container's memory
  MEMORY_LIMIT_MB: '',             // the container's memory; blank = read it from the container (cgroup), else the machine's
  UPLOAD_CONCURRENCY: '2',         // photos decoded at the same time; others wait UPLOAD_WAIT_S seconds, then get the 503
  UPLOAD_WAIT_S: '10',
  UPLOAD_MAX_MP_JPEG: '100',       // megapixel caps by format: a JPEG is decoded at reduced size, the others are not
  UPLOAD_MAX_MP_OTHER: '40',
  VISION_WORKER_HEAP_MB: '',       // heap cap of one vision worker; blank = 40% of the container's memory (at least 512)
  CLOUDINARY_CLOUD_NAME: '',       // all three set = every upload is archived on Cloudinary (the cleaned copy, and the original as a private asset)
  CLOUDINARY_API_KEY: '',
  CLOUDINARY_API_SECRET: '',
  CLOUDINARY_FOLDER: 'terucon',
  CLOUDINARY_BASE: 'https://api.cloudinary.com',
  CLOUDINARY_CONCURRENCY: '2',
  CLOUDINARY_TRIES: '4',
  CLOUDINARY_TIMEOUT_S: '90',
  CLOUDINARY_MAX_QUEUE: '200',
  // Phase 2.1 / 2.4 / 3
  SWATCH_CACHE_SIZE: '64',
  MAX_SWATCH_REFS: '4',
  FINAL_GEMINI_AFTER_CHECK_FAIL: '0',
  REEL_KLEIN_FALLBACK: '1',
  // The building-name sign (pipeline/signai.js, docs/v3/decisions.md Phase 14)
  SIGN_MODE: 'ai',                 // ai = the image model draws it (needs Gemini; without it: compose); compose = the 3D compositor; off = no sign
  SIGN_AI_TRIES: '2',              // attempts per design and sign; the second is told why the first was turned down
  SIGN_AI_FALLBACK: 'none',        // when every attempt is turned down: none = no sign on that design, compose = the compositor's sign
  SIGN_AI_MAX_PER_SESSION: '24',   // image calls for signs in one session (each counts GEMINI_IMAGE_USD); 0 = no limit
  GEMINI_SIGN_MODEL: '',           // model list for the sign; blank = GEMINI_IMAGE_MODEL
};

export function env(name, dflt) {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt === undefined ? (DEFAULTS[name] ?? '') : dflt;
  return v;
}

export function envOn(name) {
  return ['1', 'true', 'yes', 'on'].includes(env(name).trim().toLowerCase());
}

export function envNum(name, dflt) {
  const n = Number(env(name));
  return Number.isFinite(n) && env(name) !== '' ? n : dflt;
}

/** KEY=value lines into process.env without overriding what the shell already set. Values are never logged.
 *  Same rules as the Python loader: `export ` prefix, `#` comments, upper-case names, blank values skipped, one pair
 *  of matching quotes stripped. Returns how many settings it added. */
export function loadEnvFile(path) {
  if (!path || !fs.existsSync(path) || !fs.statSync(path).isFile()) return 0;
  let n = 0;
  for (let line of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    line = line.trim();
    if (line.startsWith('export ')) line = line.slice(7).trimStart();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || !v) continue;
    if (v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === "'" || v[0] === '"')) v = v.slice(1, -1);
    if (!(k in process.env)) {
      process.env[k] = v;
      n++;
    }
  }
  return n;
}

export const VARIANTS = ['modern', 'contemporary', 'minimalist', 'premium'];
export const VARIANT_LABEL = { modern: 'Modern', contemporary: 'Contemporary', minimalist: 'Minimalist', premium: 'Premium' };
export const EVENT_NAMES = [
  'photo_read', 'photo_rejected', 'reference_read', 'reel_planned', 'reel_ready', 'reel_failed',
  'final_status', 'final_ready', 'estimate_ready', 'hd_ready', 'server_error', 'render_queue',
];

/** Settings that must be real values before a production start (the Python `serve` checks the same four). */
export function placeholderSettings() {
  return ['SIGNING_KEY', 'ADMIN_TOKEN', 'MONGO_URI', 'CORS_ORIGINS']
    .filter((k) => /replace-with|example\.mongodb\.net|your-frontend-domain/.test(env(k)));
}
