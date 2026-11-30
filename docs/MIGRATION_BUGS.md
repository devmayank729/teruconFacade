# Node.js migration: bugs found, risks and fixes

The Python backend (`backend/terucon_backend.py`, 5,955 lines) was ported to Node.js / Express in `server/`. The port was not
mechanical: each part was read, checked against its documented behaviour and against the Python code actually running, and
problems were fixed in the port instead of being copied. This file lists every one of them, then what was and was not verified.

**How to read it.** Line numbers point into `backend/terucon_backend.py` (left untouched). "Frontend-visible" says whether the
page (`index.html`) can notice the change. The Modal GPU side stays Python (PyTorch models cannot run in Node), so none of
the fixes below change what the GPU endpoint accepts or returns.

**Baseline.** Before porting, the original was run unchanged: `pyflakes` (3 lint notes: unused `colorsys` import, unused `cv2`
import at 3807, `Perception` defined twice at 5478/5504), `selftest` (passes) and `apitest` (passes, 70 events). The Node
server passes the same API contract script (`server/test/contract/run.mjs`), which was first proven against the Python server.

Severity: **High** = security, money or availability; **Medium** = wrong behaviour users can hit; **Low** = robustness or polish.

---

## A. Bugs in the original, fixed in the port

### Security

| # | Where | Problem | Fix in Node | Frontend-visible |
|---|---|---|---|---|
| A1 **High** | 307-318, 5939-5944 | With no `SIGNING_KEY` the server signs tokens and image links with a **fixed, public development key**. `serve` only rejects example placeholders, so an *empty* `SIGNING_KEY` starts fine and anyone can forge a session token for any session id. | No fixed key: an unset key becomes a random per-process key (with a warning). The server **refuses to start** in production (`NODE_ENV=production`, or `MONGO_URI` set) without a `SIGNING_KEY` of 16+ characters. | No |
| A2 **High** | 5093-5105 | `GET /health?deep=1` is public. It boots the paid GPU container (anyone can keep it warm: cost), and `/health` prints the Vertex project and the **service-account email**. | Public `/health` returns only `{ok, store}`. The detail and `deep=1` need `Authorization: Bearer <ADMIN_TOKEN>`. | No (the page never calls `/health`) |
| A3 **Medium** | 329-344, 5335 | `hmac.compare_digest(str, str)` raises `TypeError` for non-ASCII text, so a token, signature or admin bearer with an accent in it returns **500** and logs a traceback. | `safeEqual()` compares bytes and checks length first (`timingSafeEqual` throws on unequal lengths too). | No |
| A4 **Medium** | 5048 | `?token=` is accepted on **every** authenticated route. Tokens in URLs end up in proxy and access logs. Only the SSE stream needs it (`EventSource` cannot set headers). | Query token accepted on `GET /sessions/{id}/events` only. | No |
| A5 **Medium** | 5241-5256 | `reel_id` is spliced into a store path (`reel.items.{rid}`). A `reel_id` such as `<real id>.status` passes the existence check, then `$set reel.items.<id>.status.reaction` overwrites the item's `status` with an object (memory store) or fails (Mongo). A client can corrupt its own session. `adopt` can also crash on a non-dict item. | `reel_id` must match `^[A-Za-z0-9_-]{1,64}$` and be an *own key* of `reel.items`; `__proto__`/`constructor` paths are refused everywhere (`setPath`). | No |
| A6 **Medium** | 5072-5078 | `request.form(max_part_size=limit)` limits only *non-file* parts. A multi-hundred-MB "photo" is spooled and `await f.read()` loads it all into memory **before** the size check. | `multer` with a hard `fileSize` limit aborts the upload early with `413 too_large`; JSON bodies are capped while streaming. | No |
| A7 **Low** | none | No rate limiting anywhere: every photo upload starts four paid FLUX renders, so one script can burn the BFL budget, and the admin token can be brute-forced. | `express-rate-limit` on session creation, uploads, quotes and failed admin attempts (`RATE_LIMIT=0` disables; per-limit env overrides). | Only if a limit is hit (`429 rate_limited`) |
| A8 **Low** | 5042-5044 | Prototype-pollution class: client JSON is copied into objects and store paths without screening `__proto__`, `constructor`. | `cleanClientJson`, `setPath` and `jsonable` drop those keys. | No |
| A9 **Medium** | 4084 | The painted scope mask is read from `s/<sid>/mask/{brief.scope.mask_id}.png`, where `mask_id` is free text from the client's brief. | Only `mk_` + 12 hex characters is ever used in that path. | No |
| A10 **Low** | 262-269 | Photos are decoded by Pillow with no guard against decompression bombs; nothing restricts the decoded format. | Input capped at 100 megapixels; only JPEG/PNG/WebP/TIFF/GIF/HEIF/AVIF accepted (SVG and PDF are refused with `415`). | No |
| A11 **Medium** | 2020-2040 | The BFL key is sent to whatever host `polling_url` names in a response body; a result download has no size cap; an unreachable BFL fails the render with no retry. | The key goes only to `*.bfl.ai` or the configured base; results are capped at 80 MB; connect failures (never an ambiguous timeout, which could bill twice) are retried. | No |

### Correctness and data integrity

| # | Where | Problem | Fix in Node | Frontend-visible |
|---|---|---|---|---|
| A12 **Medium** | 3918-3927 | A job that throws only emits `server_error`. The session keeps `photo.status="reading"` or `finals.<v>.status="rendering"` forever; `queue_finals` treats those as busy and never re-queues, and the page spinner never stops. The `crm` job also "emits" to a quote id as if it were a session id. | A failed job marks its own state first: photo -> `failed` + `photo_rejected {code: read_failed}`, final -> `failed` (re-queueable), reel item -> `failed` + `reel_failed`, reference -> an empty `reference_read`. `crm` failures are only logged. A startup pass settles work a restart interrupted (C3). | Yes: spinners end and can be retried |
| A13 **Medium** | 5139-5152 | `PATCH /brief` is read-modify-write across threads. If brief *v6* finishes between *v5*'s version check and its `store.set(brief)`, *v5* overwrites the newer brief and the finals render from stale answers. | The check, the write and queueing the finals run under a per-session lock. | Yes: fewer stale renders |
| A14 **Medium** | 615-623, 5307-5312 | `MongoStore.add_event` increments `seq` and *then* inserts the event. A poller can read seq 6 before seq 5 exists, advance past 5 and **never deliver event 5**. With four parallel renders each emitting events this is reachable. | The stream only advances over the *next* number; a missing one is waited for up to 3 s, then skipped. | Yes: no lost `reel_ready` / `final_ready` |
| A15 **Medium** | 4810-4843 | `queue_finals` is a read-modify-write run concurrently by `PATCH /brief`, `job_photo` and `job_reference`. Two callers that both see `waiting` dispatch the same design twice, so **BFL bills two renders** for one design. | `queueFinals` runs under the session lock; the second caller sees `queued` and does nothing. Test: five racing callers dispatch four jobs. | No |
| A16 **Medium** | 4304-4325, 4343-4353 | `add_reel_round` claims `flags.reel_round.<hash of existing ids>` and never releases it. After a photo replacement trims the reel to four ideas, the same key is already claimed, so **"Show me 4 more ideas" returns an empty 202 and does nothing, forever** (the code comment says the opposite is intended). | Trimming clears the claims; a failed plan releases its claim. Test: more -> replace photo -> more yields 4 new ideas (and fails without the fix). | Yes |
| A17 **High** | 4059-4078 | `brief.floors.value` and `brief.width_m` are used unbounded. `floors = 100000` makes `floor_bands`/`floor_masks` allocate 100,000 full-frame masks (about 190 GB); `width_m = 1e12` rescales every array to nonsense. Python's own JSON parser also accepts `Infinity`/`NaN`. | Floors are clamped to 1-60, a user width outside 2-300 m is ignored. | No |
| A18 **Medium** | 4622 | `load_rgb(raw, 8192)` on a provider's image sits outside the provider `try`. An unreadable image aborts the whole final instead of trying the next provider. | The undecodable image becomes reason `bad_image` and the next attempt runs. | No |
| A19 **Low** | 4903-4905 | The final's status is set to `ready`/`preview` and its `alpha_key` stored *before* the mask file is written. | Files first, state after. | No |
| A20 **Medium** | 2411-2417 | The solver picks the best of a score tensor with `np.argsort(...)[::-1]`. Ties are common (the colour-contrast terms saturate, so many ACP shades score identically) and numpy leaves their order to the build and the CPU, so **the same brief could produce a different design on a different machine**. The port found it: the Python picked the lowest index in one case and the highest in another. | Scores within 1e-9 are ties; among exact ties the product a session **already holds** stays, otherwise the earlier catalogue entry wins (admins can steer priority by ordering the catalogue). 60 randomised briefs match the original exactly. **This matters for the switch**, see section D: without the "keep what the session holds" rule, 31 of 240 designs (13%) in the test corpus got a different product after the move, which re-renders and re-bills them. | Stable choices; no change for sessions already rendered |
| A21 **Low** | 3367-3396 | `words[0]` raises `IndexError` if a zone scope names only unknown zones. | Falls back to the whole facade. | No |
| A22 **Low** | 532, 630 | `int(brief.get("client_rev") or 0)` raises on `"abc"`, a list or a dict: 500 instead of "no revision". | `Store.rev()` coerces to a safe integer. | No |
| A23 **Low** | 506-512 vs 611-613 | `claim()` means "falsy" in the memory store and "not exactly `true`" in Mongo. | Both mean "not exactly `true`". | No |
| A24 **Low** | 5343-5382 | `/admin/swatch` calls `load_rgb` unguarded (non-image = 500). The catalogue `PUT` crashes on `products` that is not a list, never validates `rates_inr_sqft` or system keys (one bad rate later breaks every estimate; one unknown system key raises `KeyError` in the solver), allows a catalogue with only glass (`plan_finals` then raises `IndexError`), and swatch upload races with `PUT`. | Full validation (systems, rates per tier, hex, unique ids, tier 0-3, at least one cladding product); 415 for non-images; one admin lock. | No (the admin tool sees clearer 400s) |
| A25 **Low** | 584-586 | Changing `SESSION_TTL_DAYS` makes `create_index` fail with `IndexOptionsConflict`; the warning is swallowed and the old TTL silently stays. | Falls back to `collMod`. | No |

### Operations

| # | Where | Problem | Fix in Node |
|---|---|---|---|
| A26 **Medium** | whole file | **Media is never deleted.** Sessions expire from Mongo after 30 days; their photos, 4 MP renders and masks stay on disk forever. | Retention sweep (`MEDIA_RETENTION_DAYS`, default `SESSION_TTL_DAYS`) over `media/s/<session>` only; swatches are never touched. |
| A27 **Low** | 5300-5319 | Every SSE client queries the store twice a second for its whole life. | In-process wake-up on each event, 2 s poll as a safety net. |
| A28 **Medium** | 3952-3960 | The GPU call has no retry, and `requests`' `timeout=` is per read, not total. One transient 502/503 from Modal silently downgrades that photo to the heuristic reader. | Total deadline (`PERCEPTION_TIMEOUT`) and up to 3 tries on connection errors and 429/502/503/504. |
| A29 **Low** | 4989-4996 | The CRM webhook is tried once. | Three tries with back-off on 5xx / 429 / network errors. |

### Dead code in the original (not ported)

`colour_pull`, `e_rgb_from_lab`, `swatch_bytes`, `keep_rows_for`, `element_rows`, `material_check`, `GLASS_SYSTEMS`, the compositor's `idmap` / `ID_COLOURS` output, the unused `colorsys` and `cv2` imports, and the duplicate `Perception = None` at 5478. The README already says the generated swatches, the colour-coded map and the Gemini material check were removed from the render path.

---

## B. Python-to-JavaScript hazards, handled on purpose

| Hazard | Where it bites | Handling |
|---|---|---|
| `[]` and `{}` are falsy in Python, truthy in JS | `if brief.get("zones")`, `x or default`, `order or keys` | `truthy()` and explicit length checks (the reel `order` fallback is tested) |
| `round()` is half-to-even, `Math.round` is half-up | `_r1000`, estimates, prompt numbers | `pyRound()` (tested against 40 Python values) |
| `%` and `//` on negatives | hue maths, texture lines | `pyMod()`, `floorDiv()` |
| `json.dumps` separators / `ensure_ascii` / key order | prompts embed dumped JSON; `stable_hash` | `pyJson()` / `pyDumps()`; the HMAC token and media signatures are byte-identical to Python (tested) |
| `np.argsort` tie order, float32 vs float64, libm differences in `hypot`/`exp`/`atan2` | the design solver | scores quantised to 1e-9, deterministic ties (A20) |
| NumPy 2 converts a Python float to the array's dtype before comparing | `V <= band` on float32 arrays | `Math.fround` on the thresholds |
| `AbortSignal.timeout()` needs an integer | the GPU call | integers everywhere (an e2e test caught one that silently fell back to the heuristic reader) |
| `req.on('close')` fires when the request body is read, not on disconnect | SSE cleanup | `res.on('close')` |
| Express 5 wildcard params are arrays | `/media/*key` | joined and re-checked for traversal |
| helmet's default `Cross-Origin-Resource-Policy` blocks images on another origin | the page loads `/media` from its own domain | `cross-origin` |
| OpenCV.js has no SIMD: a large elliptical dilation took 1.9 s on a 2 MP mask | `render_zone` | distance-transform disk (12 ms; differs from the rasterised ellipse in 0.02% of dilated pixels) |
| Integer-valued floats (`4.0` vs `4`) | `stable_hash` over data with floats; "12.0 mm" in a prompt | The only float the plan hash holds is the joint width Python builds with `float(...)` (`specs.<system>.groove`); it is carried as a `PyFloat` that prints `10.0`, so all 240 plan hashes of the test corpus equal the Python server's. In prompts the number reads "12 mm" where Python said "12.0 mm". |

## C. Added in the Node version (robustness, not bug fixes)

- **C1.** CPU-heavy image work (photo read, compositor, ECC alignment, blend, estimate) runs in `worker_threads` (`TERUCON_VISION_THREADS`, default 2), so a render never stalls the event loop or the SSE streams. Each worker holds its own OpenCV instance (about 450-700 MB resident); memory was checked flat over 60 renders and 30 photo reads (no leak).
- **C2.** Graceful shutdown on SIGTERM/SIGINT: stop accepting, let SSE clients reconnect, let running jobs finish (8 s), close Mongo.
- **C3.** Startup recovery of work a restart interrupted (Mongo-backed sessions).
- **C4.** Request ids, JSON error bodies for every failure (404, malformed JSON), security headers, `nosniff` and conditional requests on media.
- **C5.** Rate limits and an admin brute-force limiter. They count clients by address, so **behind a proxy `TRUST_PROXY=1` is required** (otherwise the whole site shares one allowance). The server warns once when it sees proxied requests without it; `.env.example` lists it among the production settings.
- **C6.** Structured config checks at start (placeholders, short secrets, missing signing key in production).

## D. Switching from the Python server: what is, and is not, safe

Measured on the 60-session test corpus (`server/test/golden/hashes_original.json`, planned by the **original** code with its own numpy tie order, then planned again by the Node server for a returning customer):

| Question | Result |
|---|---|
| Does a returning customer's next step re-render (and re-bill) designs they did not change? | **No: 240 of 240 designs keep their plan hash.** |
| Same test **without** the "keep what the session holds" tie rule | 45 of 60 sessions kept all four designs; **31 variants (13%) got a different product** and would have re-rendered, plus 9 more from the groove float in the hash. (My first draft of this document claimed "re-renders once"; that was wrong, and it was the tie rule, not float hashing, that made it expensive.) |
| Plan hashes for brand-new sessions | Equal to the Python server's for all 240 designs when both use the same tie rule. |

Other differences:
- **Local model inference is not ported.** `LOCAL_MODELS=1` (PyTorch on the API server) cannot run in Node. Photo reading is the Modal GPU endpoint, or the classical heuristic reader when it is unreachable (identical to the Python fallback, verified pixel for pixel).
- **`DATA_DIR` defaults to `server/terucon_data`.** Python's default was `backend/terucon_data`. To keep serving existing media, set `DATA_DIR=../backend/terucon_data`.
- **`.env` is read from `server/.env`**: copy your existing `backend/.env`, and add `TRUST_PROXY=1` if a proxy is in front.
- Arrays the Node reader writes (`arrays.npz`) store `u`, `v`, `shading` as float32 instead of float16; Python reads either.
- The procedural texture noise in the layout *draft* differs in the last digit (float32 vs float64 maths); areas, masks, boxes and estimates are the same.
- Run `node server/test/cutover/check.mjs <base> <session id> <token>` with a session the Python server created: it checks that the session loads, every image link resolves, the event stream resumes, and that a step that changes nothing re-renders nothing.

## E. What was verified, and what was not

**Verified (all in `server/test`, `npm test`, 73 tests, 72 run here and the live-MongoDB one skips without `TEST_MONGO_URI`):**
- Python parity on golden data produced by the original code: tokens and media signatures (byte-identical), Lab / CIEDE2000, rounding, JSON dumping, the default catalogue, 60 randomised briefs through `plan_finals` / `plan_reel` / `choose_moves`, plan hashes, three synthetic facades through the whole photo read (pixel-exact labels and building mask over 480k pixels, scale, floors, bands, zones, outline, main building, `level_heights`).
- Real data: six Modal-produced `arrays.npz` sessions from `backend/terucon_data` give **the same estimate to the rupee and to 0.1 m²** as the original code.
- The black-box API contract passes on **both** servers (Python first, to prove the test), plus Node-only hardening checks.
- CORS compared header by header on both servers with `CORS_ORIGINS` set (preflight, simple requests, media, SSE, error responses, a disallowed origin): same `Access-Control-Allow-Origin`, `Vary`, `max-age`, exposed `ETag`; a disallowed origin gets no allow header on either (Python answers its preflight 400, Node 204; the browser blocks both). Node also exposes `X-Request-Id`.
- End to end through fake HTTP providers: Gemini facts, the GPU endpoint (503 then success, proxy headers), FLUX (busy answer, polling, download) at ~4 MP with `match_input`, the lettering retry, HD without a second render, the CRM webhook, a Gemini rejection that spends no GPU.
- Store behaviour on the in-memory store and on a Mongo driver stand-in; races (A13, A14, A15), reel regrowth (A16, with a mutation check that the test fails without the fix), failure marking (A12), startup recovery, absurd floors and widths (A17), SSE gap handling and `Last-Event-ID`, rate limits with and without `TRUST_PROXY`.
- Start-up refusals (no `SIGNING_KEY` in production, placeholders) and a clean SIGTERM exit with an SSE client attached.

**Not verified here (needs your environment):**
- **A real MongoDB.** No `mongod` was installed, and the attempt to download and run one was refused by this environment, so the Mongo store was exercised only against a driver stand-in written to the same assumptions. `TEST_MONGO_URI=mongodb://localhost:27017 npm run test:mongo` runs the full store contract plus an index check (names, uniqueness, TTL) against a real server, in throw-away databases.
- **The cutover on real data.** `server/test/cutover/check.mjs` rehearses it against a session your Python server created (see section D).
- Live Black Forest Labs, Vertex AI / Gemini and Modal calls (the Vertex JWT exchange ran against a fake token endpoint with a real RSA signature); the Modal GPU image and deploy; the page in a browser against the new server; behaviour under real concurrent load.

## F. Observations (not changed)

- A real stored session (`ph_a7b5a0fcc54e`, a 370 x 500 photo) yields a 6,815 m² / Rs 22-55 million estimate in **both** implementations when given only a floor count. The estimate has no plausibility bound; a sanity check on width and area (and a "low confidence" cap) would stop an absurd number reaching a customer.
- Sessions, locks and the warm-up throttle live in one process, as before. Run one instance (or sticky routing); a second instance would not see the first's locks.
- BFL's account-level concurrency limit, not this server, decides how fast eight parallel renders finish (see the `accepted in … (N busy)` log lines).

## G. Found running the port locally (2026-11-29)

| # | Problem | Fix | Frontend-visible |
|---|---|---|---|
| G1 **High** | The page could not use the server at all. `index.html` ships with `terucon-api-base` empty, so opened on its own it ran in **mock mode** (fake images, no server calls). Hosted on a second local address (Live Server, `http.server`) with `?api=`, every call was blocked by CORS: `CORS_ORIGINS` names the production site, so no local origin was allowed. | The server serves the page itself (`src/site.js`, an explicit allowlist: `index.html`, `support.js`, `three.module.js`, `facade3d*.js`, `studio-images.json`, `img/`) and sends it with `terucon-api-base` = `same-origin`; the page resolves that to `location.origin`. One address (`http://localhost:8000`), no CORS, no setting. The file on disk is unchanged in behaviour (empty = mock). The page routes skip the API's CSP, which would block React/Babel from unpkg and `support.js`'s `new Function`. `.env`, `backend/`, `server/` and stored media stay unreachable (tested, including encoded `..`). `SERVE_SITE=0` turns it off. | Yes: open http://localhost:8000 |
| G2 **Low** | A second server on a taken port (a second `npm start`, or the Python `serve` still running) died with a bare `listen EADDRINUSE` line. | A plain message naming the likely culprit and the `lsof` command; start-up logs the one URL to open. | No |
| G3 **Low** | The four first ideas reached the renderer only after about 13 sequential store calls in the upload request (every claim one at a time, the session re-read three times); each is a network hop to a hosted MongoDB. | The four render claims run at once and the planner reuses the session it already read (the `reel_planned` event still goes first, so the page never drops an image for a card it has not been told about). | Faster first images |
