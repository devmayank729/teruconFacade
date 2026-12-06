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
  // FLUX 3 Image. FLUX 3.1 Image is supported and OFF: set both paths to /v1/flux-3.1-image to use it (BFL_IMAGE_MODE then picks quality
  // or fast). On 2026-12-06 it failed the user's check on the prompt we ship, 2 of 5 inputs for Quality and 0 of 5 for Fast, because it
  // closes balconies, floors and ground floors that FLUX 3 keeps open (docs/v3/decisions.md D9.4 and D9.5).
  BFL_FINAL_PATH: '/v1/flux-3-image',
  // The inspiration reel renders on the full model (it redesigns, not just recolours); klein is the fallback.
  BFL_REEL_PATH: '/v1/flux-3-image',
  BFL_REEL_FALLBACK_PATH: '/v1/flux-3-image-klein',
  // FLUX 3.1 Image (BFL_*_PATH=/v1/flux-3.1-image): "quality" (BFL's own default and ours; fine detail, consistency across
  // references) or "fast" (volume and latency; 40 to 67% of quality's list price, 67% at our 2k finals). Ignored on the FLUX 3
  // and Klein paths.
  BFL_IMAGE_MODE: 'quality',
  // Finals render at this tier (about 4 MP for "2k") in the photo's own aspect; "2k" finals are their own HD file.
  FINAL_RESOLUTION: '2k',
  REEL_RESOLUTION: '1k',
  HD_RESOLUTION: '2k',
  BFL_SAFETY_TOLERANCE: '2',
  BFL_BUSY_WAIT_S: '90',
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
  // Phase 2.1 / 2.4 / 3
  SWATCH_CACHE_SIZE: '64',
  MAX_SWATCH_REFS: '4',
  FINAL_GEMINI_AFTER_CHECK_FAIL: '0',
  REEL_KLEIN_FALLBACK: '1',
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
