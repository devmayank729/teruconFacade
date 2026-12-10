# Terucon Facade Studio API server (Node.js / Express)

The API behind `index.html`: sessions, the four inspiration ideas, four final designs, the measured estimate, HD download,
quotation, and the event stream. It replaces `python terucon_backend.py serve` with the **same HTTP contract**
(`../docs/INTEGRATION.md`), so the page needs no change beyond its `terucon-api-base` address.

## What runs where

| Part | Runs on | Language |
|---|---|---|
| API, jobs, store, media, prompts, design brain, compositor, estimate, Gemini / Vertex AI, BFL, Mongo, CRM | **this server** (`npm start`) | Node.js 22+ |
| GPU photo reader (OneFormer, SAM 3, MoGe, Depth Anything 3, Marigold) | **Modal** | Python (PyTorch cannot run in Node) |

The GPU endpoint is unchanged: this server calls it as `POST {PERCEPTION_URL}/analyze` with the Modal proxy token, exactly as
the Python server did, so **you do not need to redeploy it**. If it is unreachable (or `PERCEPTION_URL` is empty) the server
reads the photo itself with the classical heuristic reader, the same fallback the Python server had.

```
src/
  server.js, cli.js          bootstrap, graceful shutdown, serve / selftest / apitest
  app.js                     every route (Express 5), SSE, uploads, rate limits, error handling
  config.js, auth.js         settings; session tokens and signed image links (byte-compatible with Python)
  store/                     MemoryStore and MongoStore (same collections and indexes as Python)
  media.js, npz.js           files on disk (atomic writes, retention); NumPy .npz reader / writer
  genlog.js, admin/          the generation log and the admin panel (page + API): see "Admin panel" below
  catalogue.js, design.js    seed catalogue; style presets, design moves, the exact product solver
  prompts.js, estimate.js    prompt compiler; area x rate x access x GST
  providers/                 Gemini (Vertex AI or API key), Black Forest Labs
  pipeline/                  jobs: photo, reference, reel, finals, estimate, HD, CRM; startup recovery
  vision/                    OpenCV (WASM) wrapper, perception, floor reading (floors.js), compositor, render geometry,
                             worker-thread pool
test/                        102 tests (see below)
```

## Run it

```bash
cd server
npm install
cp .env.example .env        # fill in SIGNING_KEY, ADMIN_TOKEN, and the rest (see the file)
npm start                   # node src/cli.js serve --host 127.0.0.1 --port 8000
```

Then open **http://localhost:8000**. This server also serves the page (`../index.html` and its scripts and images), so the
page and the API share **one address**: no second web server (Live Server, `python -m http.server`), no CORS setting, and
nothing to fill into `terucon-api-base` (the server sends the page with it set to `same-origin`). Run **one** server: if
port 8000 is taken (a second `npm start`, or the old `python terucon_backend.py serve`) it stops with a message saying so.
Only the page's own files are served (`index.html`, `support.js`, `three.module.js`, `facade3d*.js`, `studio-images.json`,
`img/`); `.env`, `backend/`, `server/` and stored media are never reachable. `SERVE_SITE=0` turns the page off when it is
hosted elsewhere; then set `terucon-api-base` in `index.html` to this server's address and list the page's origin in
`CORS_ORIGINS`.

`node src/cli.js serve --host 0.0.0.0 --port 8000 --env-file /path/to/.env` for a server. Run it behind HTTPS (nginx, Caddy, a
load balancer) with `TRUST_PROXY=1`, and under a process manager (systemd, Docker, pm2). **One process only**: sessions are
locked, and the warm-up throttled, in memory. SIGTERM / SIGINT shut it down gracefully.

Without keys it still runs: no `BFL_API_KEY` and no Gemini means every image is the labelled layout draft ("Preview"); no
`MONGO_URI` means an in-memory store. Point the page at it: `<meta name="terucon-api-base" content="https://your-server">`.

## Moving over from the Python backend

Do this on a copy of production first, or in a quiet hour. The Python backend stays where it is, so rolling back is pointing
the page's `terucon-api-base` (or your proxy) back at it.

1. **Settings.** `cp ../backend/.env .env`. It works unchanged. Keep the **same `SIGNING_KEY`** so session tokens and image links
   already in browsers keep working (they are byte-identical). Then add what is new:
   - `DATA_DIR=../backend/terucon_data` (or wherever the Python server kept its media) so existing photos and renders resolve;
   - **`TRUST_PROXY=1`** if the server sits behind nginx, Caddy or a load balancer. The Python backend had no rate limits, so your
     old file has no such line. Without it every customer shares one allowance, and the server logs a warning the first time it
     sees a proxied request.
   Placeholders, and a missing `SIGNING_KEY` in production, stop the start-up with a message.
2. **Install and start.** `npm install`, then `npm start` (or `node src/cli.js serve --host 0.0.0.0 --port 8000`). Stop the
   Python server first if it uses the same port.
3. **Database.** Use the same `MONGO_URI` / `MONGO_DB`: collections, fields and indexes are the same. Designs already rendered
   stay as they are: the planner keeps the product a session already holds whenever another scores exactly the same, and plan
   hashes (including the float joint widths) are computed as the Python server computed them, so a returning customer's next
   step does not re-render (and re-bill) anything they did not change (240 of 240 designs in the test corpus).
4. **Modal.** Nothing to do. Keep the Python deployment (`backend/deploy.sh`); only its GPU class is used.
5. **Check it.**
   - `curl -H "Authorization: Bearer $ADMIN_TOKEN" "https://your-server/health?deep=1"` shows the Gemini mode, the queues and
     the worker pool, and wakes the GPU to list which models loaded.
   - With a session the Python server created: `node test/cutover/check.mjs https://your-server <session id> <token>` verifies
     it loads, its image links resolve, the event stream resumes, and a no-op step re-renders nothing.
   - Optional, against your real MongoDB: `TEST_MONGO_URI=mongodb://... npm run test:mongo` (throw-away databases).
6. **Frontend.** Open the server's own address (it serves the page), or, with the page hosted elsewhere, point
   `terucon-api-base` at this server. Send **one photo through the page** and watch the log for the
   `photo read: GPU endpoint` and `BFL ... accepted in` lines before sending real traffic.

What changed in behaviour, and every bug fixed on the way, is in `../docs/MIGRATION_BUGS.md`. The short list: the admin-only
`/health` detail, query-string tokens only on the event stream, rate limits (`429 rate_limited`), stricter admin catalogue
validation, failed jobs end in a visible state instead of a spinner, and design picks are deterministic.

## Tests

```bash
npm test                    # 272 tests (271 run here, 1 needs a real MongoDB), about 10 minutes
npm run selftest            # offline pipeline check on a synthetic facade
npm run apitest             # start the server in-process and walk the whole API + event stream
BASE=http://127.0.0.1:8000 node test/contract/run.mjs      # the contract test against any running server
```

`test/golden/*` holds values produced by the original Python code (with the scripts that made them), so the tests compare the
port with the code it replaces: tokens, colour maths, the 60-brief design brain, pixel-exact photo reading. `test/e2e-providers`
runs the real code paths against fake Gemini / Modal / FLUX / CRM servers; `test/robustness` covers the races and recovery.

## Admin panel (generation log)

Open **`https://your-server/admin`** and enter `ADMIN_TOKEN`. It is written in plain language and has a built-in "How to read this page" guide (the **Help** button). The **Visitors** tab shows one box per visitor with every picture drawn for them; **All pictures** is the full log with filters and a CSV download. It answers four questions about every render:

| Question | Where it shows |
|---|---|
| **Which generation?** | One row per render job: an inspiration idea (`reel`), a final design (`final`) or an HD download (`hd`), with the design's name, style, design move, the exact materials per zone, the provider and model, every model call (with how long and how it ended), the check results and the exact prompt. |
| **For which user?** | The visitor's session (there are no accounts): a short id, door, device (browser, OS, phone or desktop) and, once they asked for a quotation, their name, phone and email. The **Visitors** tab lists every session with how many generations it made; click one for everything it did, in order. |
| **How long?** | Seconds to generate, seconds waited in the queue before it started, and the total from queued to finished; slowest / median in the overview. |
| **Did they see it?** | *Seen live* (their page was open when it finished and loaded the image), *Seen later* (they had left and came back), *Page open, not opened*, *Came back, not opened*, *Left, not seen*. |

How "seen" is measured, so you know what it can and cannot say. Two facts are stored on the record, the first time each happens:
`delivered_at` (the "image ready" event was written to the visitor's open event stream) and `viewed_at` (their browser downloaded the
image from `/media`). A page that was open when the render finished receives the event within seconds, so "delivered within 15 s of
finishing" means the visitor was there; "never delivered" means nobody was listening (the tab was closed). *Seen* means the image
was downloaded to their browser, not that they looked at the screen. Opening an image in the admin panel does **not** count: the
panel loads images through `/admin/media/*` with your token.

Setup: nothing new to configure. It needs `ADMIN_TOKEN` (without it `/admin/api/*` answers 503 `admin_disabled` and the page says
so), `MONGO_URI` (without it the log is in memory and is lost at every restart: the panel shows a red "Memory only" badge) and
`TRUST_PROXY=1` behind a proxy or load balancer such as Google Cloud's (recommended; the panel still records addresses without it,
but the website's rate limits then treat every visitor as one). Records are kept `GENLOG_RETENTION_DAYS` days (default 180), longer than sessions
(`SESSION_TTL_DAYS`, 30), and the collection `generations` and its indexes are created at start-up. Only generations that run
after this version is deployed are in the log: earlier renders were never recorded. For each visitor the panel shows their **IP
address** (with `TRUST_PROXY` set, Express's own answer; without it, the address the nearest proxy appended to `X-Forwarded-For`,
which a visitor cannot choose; with no proxy, the connection's address), their browser and device, and a short `device` hash of
address + browser that tells sessions from the same device apart. The address is stored on the session and copied onto each
generation record, so it is kept as long as they are (sessions: `SESSION_TTL_DAYS`, the log: `GENLOG_RETENTION_DAYS`). It is
personal data: your privacy notice should say that visitors' addresses are recorded, and you can shorten both periods.

API (all read-only, `Authorization: Bearer <ADMIN_TOKEN>`): `GET /admin/api/overview?hours=24`,
`/admin/api/generations?kind=&status=&view=&sid=&hours=&limit=&before=`, `/admin/api/generations/:id`, `/admin/api/users`,
`/admin/api/users/:sid`, `/admin/media/<media key>`. The page keeps the token in the browser tab only (sessionStorage) and never in a URL.

## Floor count and floor lines

`src/vision/floors.js` runs after either photo read (the GPU endpoint or this server's own reader), so the GPU endpoint
needs no change. It counts the main building's storeys and finds where each one starts:

- **Gemini** lists the storeys one by one, bottom up, each with a kind and a box (`sceneFacts`), before giving the count.
  The rule: every storey with a slab above it counts, finished or not (an open concrete frame counts); an open stilt
  level is the ground floor `G`; rebar, scaffolding, a stair room (mumty), tanks, parapets, a plinth and a basement never count.
- **The photo itself:** a profile over height of the image edges that run across most of the facade (slab edges, floor
  bands, balcony fronts) and of the rows of windows, split into storeys by dynamic programming (neighbouring storeys
  alike, one row of windows per storey, no line through a window). Without metric geometry (the on-server reader) the
  height field is first rebuilt along the slab lines, so floor lines follow the slope on a corner view.
- **Fusion:** agreement gives `floors_confidence` about 0.9; a disagreement keeps Gemini's count unless the slab lines
  clearly show another, and is flagged (`floors_unsure`, confidence under 0.6) so the page asks the user to check. The
  floor lines are drawn into the outline with `G / 1 / 2 ...` labels, the measured lines are stored
  (`summary.floor_levels`) and renders use them instead of an even split, and a count the user enters is re-fitted to
  the same photo's lines.

The log line `photo read: floors N (gemini A, geometry B, read C; source, confidence c), storeys [...] m` shows both counts.

## Editing one floor: the zone, the edge and the poles

When the visitor edits some floors and not the whole building, only the strip of the chosen floor is replaced by the render; every
other pixel is the photo. Four things keep that clean (all in `src/vision/` except the prompts):

- **`floorzone.js`**: a floor is the strip of the building between its slab lines, read per column. Poles and props that stand in front
  of the wall are inside the strip, so the render replaces them (the old cut gave each pixel its own height, so a pole fell into another
  floor and was pasted back in front of the new glazing). `FLOOR_ZONE=bands` brings the old cut back.
- **`render.js` `facadeOnly`**: for a floor scope the strip keeps to facade pixels (wall, window, door, railing, column, sign), stays a
  rim clear of foliage, drops pieces cut off from the main strip (a neighbour), and gives end columns back to the photo where sky, tree,
  ground or "no depth on the facade plane" (scaffold frames over open sky) takes a quarter or more of them. No margin of open air is
  added, so nothing is drawn over the sky, a tree or a neighbour. `FLOOR_EDGE=off` brings the old zone back.
- **`poles.js`**: a pole mask and a clean-up for the floors that are *not* edited. A pixel is a pole only when two witnesses agree: a thin
  near-vertical bar in the colours, and a thin ridge in the photo read's depth channel (so window mullions, pilasters and columns,
  which sit on the wall plane, are not poles). The clean-up fills each masked run row by row with the real wall beside it (the same
  row, seam-matched), so nothing is drawn: no picture of what is behind a pole is invented. It leaves as photographed: the building's
  edge band (1.2% of the width), the neighbourhood of a gap in the facade plane (2%), windows, doors, railings, columns, signs, people,
  cars and trees, a pole whose two sides are unlike on most of its rows (an edge or a gap lies behind it, and the photo does not say where),
  runs wider than 2.2% of the width (a cluster of poles), and the whole photo when the building is an open frame (the poles are the
  structure) or is seen through (more than 6% of it has no depth). It runs only for floor, zone and painted-area scopes: with the
  whole building in scope the photo is untouched. The render is shown the same cleaned picture it must match, and the pixels kept
  outside the zone come from it. `POLE_CLEAN=off` turns it off; `POLE_EXTEND=on` grows the mask through weaker bars (measured: a
  fatter mask and more marks than poles found).
- **`prompts.js`** (v3 only): a glass-only pick (systems chosen, none of them a wall system) says "design concept: ... glazing" and
  "nothing else changes: add no fins, battens, louvres, screens, timber or stone". The style captions name materials, and a model
  draws what a caption names. The v2 text is byte for byte what it was.

What it does not do: it finds some poles, not all (diagonal braces, ledgers, ties, rope knots and clusters stay). A pole found only in
parts is cleaned only in those parts, so a patch or a short dash can stand in its line (seen in the live renders at a dark window);
faint ghost bands can remain where a blue prop was taken out; and the HD "layout draft" fallback copies its surroundings from the
original, not from the cleaned photo. Write-up with numbers: `docs/v3/decisions.md` Phase 13.

## The building-name sign

The design render never draws the name the visitor types (its prompts still say "no text"). Each finished design gets it
afterwards, on a copy of the design (the plate), in one of two ways (`SIGN_MODE`):

- **`ai` (the default when Gemini is set up, since 2026-12-10).** Gemini's image model adds the sign to the design
  (`src/pipeline/signai.js`). A second Gemini call (`gemini.signCheck`) reads the letters back and must match the name exactly. It
  also turns the sign down if it does not follow the wall, floats off the building, covers or removes a window or door, or brings other
  text. Then only the sign's region is blended into the full-size design (`src/vision/signblend.js`: aligned, colour-matched, limited to
  the sign's slanted outline); the rest of the design keeps its own pixels. Up to `SIGN_AI_TRIES` attempts (2), the second told why the
  first was turned down. About 30 to 60 s per attempt and one image call each (`GEMINI_IMAGE_USD`), so the design is shown at once and
  its sign follows with a second `final_ready` (`sign` job, in the render queue). A design whose sign failed keeps no sign and the page
  offers “Try the sign again” (`signage.retry`; `SIGN_AI_FALLBACK=compose` uses the compositor instead). The HD download blends the same picture again at its size; nothing is redrawn.
- **`compose` (and `ai` without Gemini).** A measured 3D object: `src/vision/sign.js` (the wall plane from the photo read's u/v, the
  placement, the lit letters; about 0.3 to 0.45 s, before the first `final_ready`). The lettering is shaped with HarfBuzz (`harfbuzzjs`,
  WebAssembly) from the bundled fonts in `assets/fonts` (OFL licences beside them). No sign is drawn where the wall cannot be measured
  (`imprecise_wall`: a wall-fit residual above 2.5 px).

Either way the sign is outside the design's plan hash (`src/pipeline/sign.js`: the job, the brief's `signage` choices, the sign's own
hash), so a change redraws the sign and never re-renders the design. Not drawn on the uploaded photo or on the ideas. Decisions and the
page's questions: `docs/v3/decisions.md` Phase 12 (D12.1 to D12.4) and Phase 14.

## v3: the render broker, FLUX 3.1 and the release scripts

The v3 plan (`implementation.md`, notes and numbers in `docs/v3/`) put one fair queue in front of BFL and Gemini, added FLUX 3.1 Image (the default since 2026-12-07 by your decision, `docs/v3/decisions.md` D10.1; it had failed the check on the prompt we ship, D9.5), and added the scripts that measure it. Every behaviour change is a setting in `src/config.js` (`DEFAULTS`; `.env.example` lists the ones you may want to change). Settings that differ from the Python port:

| Setting | Default | What it does |
|---|---|---|
| `BROKER` | `1` | The render broker (`src/broker.js`): every BFL and Gemini call waits in one priority queue (first ideas, then designs, then more ideas), a 429 puts the job back in line instead of failing it, and BFL's concurrency limit is respected. `0` = every render calls its provider directly, as the Python server did |
| `BFL_MAX_CONCURRENT` / `BFL_MIN_CONCURRENT` | `22` / `8` | BFL allows 24 active tasks per account (its docs: "24 concurrent requests for most endpoints"; the staging run of 2026-12-06 did not bear that out for FLUX 3, `docs/v3/results.md`); two are left for the playground and scripts. A 429 lowers the limit for a minute, never under the minimum; **a new process holds the lane at the minimum for its first 10 minutes** (tasks BFL accepted before a restart are not recovered), so renders are slower for ten minutes after every start |
| `GEMINI_MAX_CONCURRENT`, `BFL_P0_RESERVE` | `16`, `0` | Gemini lane limit; BFL slots only a first idea may take (0 = none) |
| `BROKER_SESSION_MAX_INFLIGHT`, `BROKER_MAX_WAIT_S` | `4`, `1200` | Slots one session may hold for designs, more ideas and HD; how long a render waits in line before it gives up (`lane_timeout`) |
| `SESSION_MAX_USD`, `GEMINI_IMAGE_USD` | `3.00`, `0.05` | A runaway guard: estimated render spend per session (list prices; `0` = no cap), and what one Gemini image counts as |
| `TERUCON_RENDER_WORKERS` | blank | Blank = 512 with the broker on, 64 with it off. Renders only orchestrate; the broker limits provider calls |
| `TERUCON_INSTANCES` | `1` | Run exactly one API process per BFL account: the limits are per process. A value above 1 only warns |
| `BFL_FINAL_PATH`, `BFL_REEL_PATH` | `/v1/flux-3.1-image` | The render model: FLUX 3.1 Image, for designs, ideas and HD. **Back to FLUX 3:** set both to `/v1/flux-3-image` |
| `BFL_IMAGE_MODE` | `quality` | FLUX 3.1 on BFL and on WaveSpeed: `quality`, or `fast` (about 40% of Quality's price). Ignored on the FLUX 3 and Klein paths |
| `PROMPT_VERSION_FINAL`, `PROMPT_VERSION_REEL` | `v3`, `v2` | The wording of the four designs ("re-clad only the listed parts, keep every window and door where it is") and of the ideas. `PROMPT_VERSION` sets both when a kind's own setting is empty |
| `ALPHA_INWARD` | `1` | The blend edge lies inside the scope: no generated pixel passes it, and a tight edge where the building meets something that is not building |
| `FINAL_STRUCTURE_CHECK`, `REEL_CHECK` | `0`, `0` | `1` = designs / ideas are also checked for added floors, balconies or windows (off: on the 64 voted pictures the check caught at most 1 of 5 invented marks and wrongly flagged 4 to 6) |
| `SWATCH_CACHE_SIZE`, `MAX_SWATCH_REFS` | `64`, `4` | Product reference images: how many 1024 px references stay in memory, and how many go into one render (FLUX takes 10 images in all) |
| `FINAL_GEMINI_AFTER_CHECK_FAIL`, `REEL_KLEIN_FALLBACK` | `0`, `1` | After a failed check the same provider gets the strict prompt (Gemini only if the first is `1`); `REEL_KLEIN_FALLBACK=0` keeps Klein out of the ideas |
| `BENCH_MAX_USD` | `5` | A paid script (`compare.mjs`) refuses a render that would pass this estimate |
| `TERUCON_VISION_THREADS` | blank (2 on a machine with 3 or more cores) | Image workers (about 450 to 700 MB each when busy). Every image task logs `vision <task>: wait=<N>s run=<N>s`, and `/health?deep=1` shows the averages. `finishRender` waited 0.34 s on average with ten visitors at once and 0.51 s with twenty (the plan's trigger for more threads is 1 s), so 2 stays; 4 only on a host with 4 cores and 3 GB spare |
| `STRICT_SYSTEMS` | `1` | Phase 4. Every slot of every design and idea takes products only from the cladding systems the customer picked (else the niche's likely ones); glass as the only system leaves the walls as they are; kept windows get no new glass. `0` = the old planning, **and it makes the page's "windows kept" wording false** (`docs/v3/decisions.md` D4.12) |
| `SCOPED_PROMPTS` | `1` | Phase 4. The prompt lists only the wall parts and glazing in scope, plus what must stay as it is, and no reference sample is sent for a wall that stays or a slot the design leaves out |
| `ART_DIRECTOR`, `ART_DIRECTOR_REEL` | `0`, `0` | Phase 4, **off** (its gate was not passed, D4.13). `1` = one Gemini call chooses among the solver's candidates for the four designs / for the ideas (that one adds its time before the first idea). Picks are saved on the session, so a later brief save does not re-render paid designs |
| `ART_DIRECTOR_TIMEOUT_S` | `9.3` | After this the solver's own picks are used (logged `art_director_fallback`) |

The Modal reader has its own settings in `backend/.env`, read when you run `./deploy.sh` or `modal deploy`: `MODAL_APP_NAME` (`terucon-facade`), `MODAL_SCALEDOWN_WINDOW` (`300` s), `MODAL_MIN_CONTAINERS` (`0`; a warm L40S costs about $1.95 an hour), `MODAL_MEMORY_SNAPSHOT` (`1` since 2026-12-06: median cold read 34.3 s to 16.6 s, **on the next deploy**) and `MODAL_GPU_SNAPSHOT` (`0`, experimental). Measurements and costs: `docs/v3/phase2-ops.md`. To deploy the server itself: `deploy/` (Dockerfile, PM2, nginx) and `docs/v3/deploy-guide.md`.

Scripts (`server/scripts/`; the paid ones need `--yes` and stop at a dollar cap):

| Script | What it does |
|---|---|
| `loadtest.mjs` | The app in this process against fake providers, N simulated visitors; prints first idea, four ideas, four designs and 429s, writes `docs/v3/load-<date>-<label>.json`. `--bfl-latency-scale 2.5` stretches BFL's render times. No paid calls |
| `staging.mjs` | **Paid.** The same visitors against the real providers (BFL, Gemini, the Modal reader) with bench photos. The cap is counted on BFL's *reported* cost; it stops on a price surprise. `node scripts/staging.mjs --photos ../bench/photos --yes` |
| `genlog-report.mjs` | Reads the generation log (read-only; `--env-file` or `--from-json`) and prints times, models, 429s and fallbacks |
| `compare.mjs` | **Paid.** The blind comparison of today's renders and the new ones (A against B) with a vote page; `--review` is the Phase 4 form. Tests use fakes only |
| `review.mjs`, `director-smoke.mjs` | **Paid.** `review.mjs` is the Phase 4 form of `compare.mjs --review` (four designs as today against four with Phase 4 on, per photo). `director-smoke.mjs` asks the real Gemini the art director's question without rendering anything (Gemini text only; `--max-usd 0.4`). Both print what they would do and cost first |
| `check-votes.mjs`, `gate-phase1.mjs` | Check a saved vote file; print the Phase 1 gate verdict from the load-test files |

Tests: `npm test` runs 417 tests in about 17 minutes (the live-MongoDB test is skipped). **9 of them fail here and did before the
floor-edit and signage work**: they still expect the old ~4 MP sizes and prices, while the code and config use the 1.5 MP default of
`docs/v3/decisions.md` D11; `server/`'s copies of those tests already expect the new sizes. The
API contract test (`test/selftest.test.js`) also fails often with "more ideas repeat the moves already shown" (measured on
2026-12-09: 3 of 10 runs on the tree from before the floor-edit and signage work, 5 of 10 on `server/` now): the idea moves are jittered
by the random session id and that code is unchanged; run it again. Do not run it, or a load test, while another agent's paid script is running on this machine: they share the CPU and the BFL account.

## The fallback chain and the flow trace

Every render (designs, ideas, HD download) tries the providers in `RENDER_CHAIN` order, and a provider that fails hands the picture to the next one. The default order since 2026-12-09 (`docs/v3/decisions.md` D11):

1. **WaveSpeed**, FLUX 3.1 Image, Quality (`WAVESPEED_API_KEY`)
2. **BFL**, the same FLUX 3.1 Quality model (`BFL_API_KEY`)
3. **BFL Klein** (same account as step 2, so it is skipped when that account is out of credits, refused, unreachable or busy)
4. **Gemini image** (not used for HD downloads, which must reproduce the design they are the download of)

then the labelled layout draft. A step with no key is skipped. A "too many requests" is not a failure: the job waits in line. Only a BFL step placed **before** WaveSpeed hands a throttled job over, after `BFL_BUSY_FALLBACK_S` (30 s); **a busy WaveSpeed in first place has no such hand-over**: the job waits in its line up to `BROKER_MAX_WAIT_S` (20 min), then becomes the layout draft without BFL being tried. So check your WaveSpeed account level (their Bronze level allows 5 predictions a minute and 2 at once, which one visitor's 8 renders exceed). `RENDER_CHAIN=bfl,wavespeed,klein,gemini` is the earlier order. The limits of the fallback: a task that hangs is only given up after 300 s, and BFL 5xx answers are retried for up to `BFL_BUSY_WAIT_S` (90 s) before the next step.

**Sizes** (D11). Ideas are 1K everywhere (`REEL_RESOLUTION`). Designs are `WAVESPEED_FINAL_RESOLUTION=2MP` on WaveSpeed (billed as its "2k", $0.06 list) and `FINAL_RESOLUTION=1.5MP` on every other provider (BFL's "1.5K", $0.042 list), in the photo's own aspect. A design is its own HD download. A finished design waits `LETTERING_CHECK_LIMIT_S` (8 s) at most for the lettering check and is then shown unchecked (`unchecked` in the generation log).

The server prints what is happening, one line per step (`src/flow.js`): the Modal warm-up (and whether it was a cold start), the photo sent to Modal and its answer, each provider sent to, received or failed with the reason, each fallback, and a closing line with the whole road. `LOG_LEVEL=CRITICAL npm run dev` prints only that trace. `FLOW_LOG=0` turns it off.

    npm run demo:flow                    # fake providers, no keys, no cost: BFL out of credits, WaveSpeed draws
    npm run demo:flow -- every-step      # BFL, WaveSpeed and Klein fail, Gemini draws
    npm run demo:flow -- busy            # BFL throttled, WaveSpeed takes over
    npm run demo:flow -- no-wavespeed    # no WaveSpeed key: the step is skipped
    npm run demo:flow -- healthy

## Operations

- **Memory.** Each image worker thread uses about 450-700 MB when busy (OpenCV's WASM heap does not shrink); the default is 2.
  Raise `TERUCON_VISION_THREADS` only on a machine with the memory and cores. Photo reads and renders wait on providers far
  longer than they compute, so two is enough for dozens of sessions.
- **Disk.** Session media older than `MEDIA_RETENTION_DAYS` is deleted (first sweep a minute after start, then every 6 h).
- **Logs.** Same line shape as the Python server, so the `README`'s grep patterns work (`BFL /v1/flux-3-image [final …]: accepted in …`).
- **Restarts.** Jobs run in this process. On start-up, sessions a previous process left mid-job are marked failed so the page
  stops waiting (Mongo-backed sessions).
- **Limits.** 15 MB per photo, 6 MB per mask or swatch, JSON bodies 64 KB (brief), 32 KB (quote), 4 MB (admin catalogue).
- **Not supported:** `LOCAL_MODELS=1` (running the deep models on the API server). Use the Modal endpoint.
