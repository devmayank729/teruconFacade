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
npm test                    # 102 tests (101 run here, 1 needs a real MongoDB), about 130 s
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
