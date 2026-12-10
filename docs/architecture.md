# Terucon Facade Studio: architecture and the journey of a photo

> **The API server is now Node.js (`server/`).** This document describes the pipeline as it was written for the Python
> backend; the journey of a photo, the models, the fallback ladder and the API are unchanged, but the *server* parts now live
> in `server/src/` (`pipeline/`, `vision/`, `design.js`, `prompts.js`, `providers/`; see `server/README.md` for the map) and
> `terucon_backend.py` line numbers below refer to the original Python file. Only the GPU class (section 3a and 4) is still
> Python. Every difference and every bug fixed in the move is in `MIGRATION_BUGS.md`. Run on one machine: `python3` is no
> longer needed for the API, only for deploying the GPU endpoint.

Everything below was read from `backend/terucon_backend.py` (the whole backend is that one file), `backend/deploy.sh`, `backend/.env.example` and `backend/README.md`. Function names and line numbers point into `terucon_backend.py` as of 2026-11-29. Where the code and the README disagree, the code is followed and the difference is listed in section 11.

> **Scope of this document.** It describes what the code does. It was not verified against a live deployment: no photo was run through the real providers while writing it. Model ids are the *defaults in the code*; which ones actually answer for your accounts is shown by `/health?deep=1` and the server logs (section 9).

---

## 1. The one-paragraph version

A user uploads a photo of a building. Your **API server** keeps it, asks **Gemini** (Google Vertex AI) what is in it, then sends a 1600 px copy to a **GPU endpoint on Modal** that reads the photo with five open-source vision models (OneFormer, SAM 3, MoGe-2, Depth Anything 3, Marigold) and returns masks, metric geometry, floor bands and areas. A rule-based "design brain" (no AI model) picks materials from the catalogue. Then **FLUX 3.1 (Black Forest Labs)** repaints the user's own photo with that design. The result is checked, blended so only the chosen part of the building changes, and shown to the user. If BFL fails the chain falls back to **WaveSpeed** (the same FLUX 3.1 model), then **BFL Klein**, then **Gemini image ("Nano Banana")** and finally to a labelled, painted-in-code layout draft (`server/src/chain.js`; `server/README.md`, "The fallback chain and the flow trace").

**FLUX never sees the Modal outputs.** It is sent only the photo (plus up to 4 product reference images, Phase 3) and a text prompt. The Modal read is used to decide *where* the render is allowed to replace the photo, to align and check the render, to measure areas for the estimate, and to build the fallback draft.

---

## 2. Where everything runs

```
                         ┌──────────────────────────────────────────────┐
  Browser                │  YOUR API SERVER   (python terucon_backend.py │
  index.html  ─HTTPS────►│                      serve --host 0.0.0.0)   │
  (no keys)   ◄─SSE──────│  Starlette + uvicorn, ONE process            │
                         │  thread pools: jobs(16) + renders(64)        │
                         │  holds ALL secrets                           │
                         └───┬──────────┬───────────┬─────────┬─────────┘
                             │          │           │         │
              proxy-token    │          │ x-key     │ OAuth   │ MONGO_URI
              HTTPS          ▼          ▼           ▼         ▼
                   ┌────────────┐ ┌───────────┐ ┌──────────────────┐ ┌──────────┐
                   │ MODAL      │ │ Black     │ │ Google Vertex AI │ │ MongoDB  │
                   │ GPU only   │ │ Forest    │ │ (Gemini text +   │ │ (Atlas)  │
                   │ L40S       │ │ Labs API  │ │  Gemini image)   │ │ sessions │
                   │ 5 vision   │ │ FLUX 3    │ │ global endpoint  │ │ events   │
                   │ models     │ │ + klein   │ └──────────────────┘ │ quotes   │
                   └────────────┘ └───────────┘                      └──────────┘
                                                      media (photos, renders): DATA_DIR on the server's disk
```

| Part | Runs on | Hosted where | Secrets it holds |
|---|---|---|---|
| API, jobs, SSE, media, prompt building, checks, blending, estimate | **Your server** (`serve`) | **Not defined in the repo**: wherever you run the command (today a local machine, per `backend/terucon_data/`). README says to put it behind HTTPS and a process manager, one process only | Everything: `SIGNING_KEY`, `ADMIN_TOKEN`, `MONGO_URI`, `BFL_API_KEY`, Google service-account key, Modal proxy token |
| Photo reader (class `Perception`) | **Modal**, app `terucon-facade` | Modal's cloud, GPU `L40S` by default (`GPU_TYPE`). The URL in `.env.example` is `https://xceedjs--terucon-facade-perception-web.us-east.modal.run` (region `us-east`) | Modal secret `terucon-gpu`: `HF_TOKEN` + model switches only |
| FLUX 3 renders | **Black Forest Labs** | `https://api.bfl.ai` (their cloud; you only call their API) | `BFL_API_KEY` lives on your server |
| Gemini (facts, reference read, lettering check, fallback renderer) | **Google Vertex AI** (or AI Studio with an API key) | `https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/publishers/google/models/<model>:generateContent` | Service-account JSON on your server; the server mints short-lived OAuth tokens |
| Sessions, briefs, events, quotes, catalogue | **MongoDB** if `MONGO_URI` is set, else process memory | Atlas or any Mongo | `MONGO_URI` |
| Photos, masks, renders, arrays | Directory `DATA_DIR` (default `terucon_data/` next to the script), served at `/media/...` with signed 48 h links | Your server's disk | n/a |
| Frontend | static `index.html` | anywhere; only setting is `<meta name="terucon-api-base">` | none |

**Trust boundary.** Modal receives exactly: the work-size photo (base64 JPEG) and the Gemini scene-facts JSON. It runs no provider client and never sees the service account, `BFL_API_KEY`, `MONGO_URI`, `SIGNING_KEY` or `ADMIN_TOKEN`. `deploy.sh` builds the Modal secret from an allowlist (`HF_TOKEN ENABLE_SAM ENABLE_DA3 ENABLE_MARIGOLD ONEFORMER_MODEL SAM_MODEL MOGE_MODEL DA3_MODEL MARIGOLD_MODEL`) and nothing else.

---

## 3. Every model, what it does, where it runs

### 3a. Perception models (Modal GPU, loaded by `PerceptionEngine`, line ~840)

| # | Model | Hugging Face id (default, overridable) | Loaded by | Job in the pipeline | If it fails to load |
|---|---|---|---|---|---|
| 1 | **OneFormer** (Swin-L, ADE20K) | `shi-labs/oneformer_ade20k_swin_large` (`ONEFORMER_MODEL`) | `transformers` `OneFormerForUniversalSegmentation` | Semantic segmentation of the whole photo; ADE20K class names are mapped to 12 labels: other, sky, wall, window, door, railing, column, tree, car, person, sign, ground (`map_ade_label`). This is the base `labels` map | Classical OpenCV heuristic segmentation (`heuristic_semantic`) |
| 2 | **SAM 3** | `facebook/sam3` (`SAM_MODEL`, needs `HF_TOKEN`; weights are gated) | `Sam3Model` / `Sam3Processor` | Text-prompted instance masks for `window`, `door`, `balcony railing`, `column`, `window grille` (threshold 0.45). Refines OneFormer's labels where a mask lies mostly inside the building. Switch: `ENABLE_SAM` | OneFormer-only masks |
| 3 | **MoGe-2** | `Ruicheng/moge-2-vitl-normal` (`MOGE_MODEL`) | `moge.model.v2` (falls back to v1) | Metric-ish 3D point map + camera intrinsics + normals from one photo. Used to fit wall planes and get the `u,v` (width, height) coordinates of every pixel | "Flat wall" estimate from a storey-height prior (`fallback_uv`) |
| 4 | **Depth Anything 3 Metric** | `depth-anything/DA3METRIC-LARGE` (`DA3_MODEL`) | `depth_anything_3.api.DepthAnything3` | A *second opinion* on scale only: `metric = focal * output / 300`, compared with MoGe depth on wall pixels. Weight 0.6 in the scale vote. Switch: `ENABLE_DA3` | Skipped |
| 5 | **Marigold Intrinsics (lighting)** | `prs-eth/marigold-iid-lighting-v1-1` (`MARIGOLD_MODEL`) | `diffusers` `MarigoldIntrinsicsPipeline` | Albedo + shading of the photo. Shading is normalised and used only to light the **fallback layout draft** (`compose`). Switch: `ENABLE_MARIGOLD` | A blur-based shading estimate (`wall_light`) |

Every model is optional and wrapped in `_try`: a failure is logged and recorded in `engine.status`, and the pipeline continues with what loaded. Load order in `load_all`: OneFormer, SAM 3, MoGe, DA3, Marigold.

### 3b. Gemini (your server calls Google; never Modal)

Two candidate lists, comma-separated, tried in order; the first one your project or key can use is remembered (`Gemini._resolved`). A 404, or a 400 saying "not found / not supported / unknown model", moves to the next name.

| Setting | Candidates, in order (code defaults) |
|---|---|
| `GEMINI_TEXT_MODEL` | `gemini-3.8-flash`, `gemini-3.5-flash`, `gemini-3-flash-preview`, `gemini-2.5-flash` |
| `GEMINI_IMAGE_MODEL` | `gemini-nano-banana-2.1`, `gemini-3-pro-image`, `gemini-3-pro-image-preview`, `gemini-2.5-flash-image` |

| Gemini call | Model list used | Input | Output | Where it matters |
|---|---|---|---|---|
| `scene_facts` | text | 1600 px work copy | JSON (schema-enforced, temperature 0): `is_building_exterior`, `storeys[]` (bottom up: `kind`, `counted`, `box_2d`), `floors`, `floors_confidence`, `top_cut_off`, `bottom_hidden`, `materials`, `issues[]` | Runs **before** Modal. Can reject the photo early. Its storey list and count are checked against the slab lines in the photo by the floor reader on the server (`server/src/vision/floors.js`) |
| `read_reference` | text | the user's reference image (1024 px) | JSON: palette, style, systems, finish, pattern, has_glass | Turns a reference photo into design preferences. Heuristic k-means fallback (`heuristic_reference`) |
| `new_lettering` | text | original and render, both shrunk to 1024 px | JSON `{new_text: bool}` | The only Gemini check on a render. `true` forces a re-render |
| `edit_image` | image ("Nano Banana") | photo + prompt | an image | **Fallback renderer** when FLUX fails |
| `material_check` | text | | | Defined but no longer called (the README says it was removed because it only produced warnings) |

Transport: with a service-account key (`GOOGLE_SERVICE_ACCOUNT_FILE`, `GOOGLE_APPLICATION_CREDENTIALS`, `VERTEX_AI_SA_JSON` or `GOOGLE_SERVICE_ACCOUNT_JSON`) calls go to **Vertex AI** (`VERTEX_LOCATION` default `global`, project defaults to the key's `project_id`); otherwise to Google AI Studio with `GEMINI_API_KEY`. Vertex wins if both are set. The service account needs the *Vertex AI User* role. Retries: 3 attempts on 429/5xx, with a forced token refresh on 401.

### 3c. Black Forest Labs FLUX (your server calls `api.bfl.ai`)

| Role | Endpoint (code default) | Resolution | Used for |
|---|---|---|---|
| Final designs | `BFL_FINAL_PATH=/v1/flux-3.1-image` | `FINAL_RESOLUTION=1.5MP` canvas, sent as `match_first_image` (WaveSpeed: `WAVESPEED_FINAL_RESOLUTION=2MP`, D11) | The four final designs, and the optional HD re-render |
| Inspiration reel | `BFL_REEL_PATH=/v1/flux-3.1-image` | `REEL_RESOLUTION=1k` | The "first ideas" cards |
| Klein fallback | `BFL_REEL_FALLBACK_PATH=/v1/flux-3-image-klein` | the render's own size | Third step of the fallback chain, after WaveSpeed and BFL (the default order since D11) |

Request shape (`BFL.generate`): `POST https://api.bfl.ai<path>` with header `x-key`, body `prompt`, `aspect_ratio`, `resolution`, `safety_tolerance` (`BFL_SAFETY_TOLERANCE=2`), `images` (base64, max 10). Fields an endpoint refuses (`output_format` on flux-3-image, `grounding` on klein) are dropped up front and again on a 422. HTTP 429/5xx are retried with jittered back-off for up to `BFL_BUSY_WAIT_S=90` s, honouring `Retry-After`. The job is then polled (`polling_url`, 0.5 s growing to 1.5 s) until `Ready`, and the result `sample` URL is downloaded. Timeout 300 s per job.

**FLUX 3.1 Image (the default since 2026-12-07, D10.1).** `BFL_IMAGE_MODE` (`quality` by default, or `fast`) then picks the mode. The request differs in four ways (`BFL.requestBody`): `mode`; `grounding` is the string `"off"` (FLUX 3 takes a boolean); an edit asks for `match_first_image` for both `aspect_ratio` and `resolution` (FLUX 3: `match_input`; on 3.1 an `auto` aspect ratio is chosen from the prompt, not from the photo); `output_format` is `jpeg`. The submit answer carries BFL's own `cost` in credits (1 credit = $0.01), logged and counted (`reported_cost` in `/health?deep=1`) beside our list-price estimate. Measured 2026-12-06 on 4 MP edits: BFL renders in 3 to 8 s on FLUX 3.1 (12 to 17 s a call) against 35 to 47 s (48 to 59 s) on FLUX 3; BFL billed 14 credits (Quality) and 5.5 (Fast) against 10 for FLUX 3, half the list price while its promotion runs until 17 December. **Known risk:** on 2026-12-06 it failed the user's check on the prompt we ship: on five design inputs Quality passed 2 and Fast 0 (4 needed), closing balconies, floors and ground floors that FLUX 3 keeps open and inventing guard rails (`docs/v3/decisions.md` D9.4 and D9.5). It is on by the user's later decision. Back to FLUX 3: set both paths to `/v1/flux-3-image` (that request is unchanged whatever the 3.1 settings; a test pins it).

### 3d. Not AI (worth knowing, because it decides *what* gets rendered)

| Piece | What it is |
|---|---|
| Design brain: `niche_for`, `STYLE_PRESETS`, `choose_moves`, `solve_variant`, `plan_finals`, `plan_reel` | Rules and an exact solver over the catalogue. Picks products for 4 styles (modern, contemporary, minimalist, premium), each on a different "design move" (fins, floor bands, stone base, etc.). Pure Python |
| Prompt compilers: `compile_final_prompt`, `compile_reel_photo_prompt`, `compile_reel_prompt` | String templates filled from the chosen spec, scope and the user's notes |
| Compositor: `compose` | Paints materials onto the photo at true scale with NumPy/OpenCV. Used for the **estimate** and as the **last-resort draft** |
| Alignment `ecc_align`, blending `blend`, `soft_alpha` | OpenCV ECC affine alignment, then a feathered blend |
| Estimate `variant_cost`, `combine_estimate` | Measured m² × catalogue rate (INR/sq ft per tier) × access factor, plus 18% GST |

**Phase 4 (design brain v2: `server/src/requirements.js`, `design.js`, `pipeline/director.js`).** The brief becomes a list of what a design may use. With `STRICT_SYSTEMS=1` (the default) every slot of every design and idea takes products only from the cladding systems the customer picked, or the niche's likely ones when they picked none; if glass is the only system the walls stay and only the glazing changes; if they kept their windows no new glass is drawn. With `SCOPED_PROMPTS=1` (the default) the prompt lists only the wall parts and glazing in scope plus what must stay as it is. `ART_DIRECTOR=1` (off) lets one Gemini call choose among the solver's candidates for the four designs and `ART_DIRECTOR_REEL=1` (off) for the ideas; its picks are saved on the session so a later brief save does not re-render paid designs, and after `ART_DIRECTOR_TIMEOUT_S` (9.3 s) the solver's own picks stand (logged `art_director_fallback`). The gate was not passed (B better on 5 of 10 buildings, 3 of 40 B images ticked invented), so by your rule the first two are on and the director is off (`docs/v3/decisions.md` D4.13).

---

## 4. How the Modal GPU "turns on"

This is the part with a cold start, so it is built to be woken before it is needed.

**Deploy (once, or after code changes to the perception part):**
1. `./deploy.sh` reads `.env`, copies only the allowlisted keys into a temp file and runs `modal secret create terucon-gpu --from-dotenv … --force`.
2. It runs `modal deploy terucon_backend.py`. Only the `if modal is not None:` block (line ~5480) matters to Modal:
   - App `terucon-facade`; volume `terucon-models` mounted at `/models` (`HF_HOME=/models/hf`, `TORCH_HOME=/models/torch`, so weights download once).
   - Image: `debian_slim` Python 3.11 + `libgl1 libglib2.0-0 git`, numpy<2.3, opencv-headless, pillow, scipy, requests, starlette, torch≥2.4, torchvision, transformers≥4.57, diffusers≥0.33, accelerate, timm, huggingface_hub, sentencepiece, safetensors, einops, MoGe (`pip install git+https://github.com/microsoft/MoGe.git`), Depth Anything 3 (`git+https://github.com/ByteDance-Seed/Depth-Anything-3.git`, `--no-deps`). MoGe and DA3 installs are allowed to fail without breaking the build.
   - `@app.cls(gpu=GPU_TYPE or "L40S", secrets=[terucon-gpu], scaledown_window=300, timeout=900)`, `@modal.concurrent(max_inputs=2, target_inputs=1)`.
3. Modal prints the URL of `Perception.web`. It goes into the server's `.env` as `PERCEPTION_URL`.
4. `modal workspace proxy-tokens create` gives `wk-…` / `ws-…`. They go into the server's `.env` as `MODAL_PROXY_TOKEN_ID` / `MODAL_PROXY_TOKEN_SECRET`. The endpoint is declared `@modal.asgi_app(requires_proxy_auth=True)`, so Modal rejects any request without those headers (`Modal-Key`, `Modal-Secret`) before the code runs. The token can call web endpoints only.

**Boot (on demand):**
- No container runs while idle. A request starts one. `@modal.enter() load()` builds `PerceptionEngine(load=True)`, which loads the five models onto the GPU (first ever boot also downloads weights into the volume: minutes; later boots read from the volume), then commits the volume.
- The container then stays up for `scaledown_window=300` s after its last request.
- The routes are `POST /analyze` (image + facts → arrays) and `GET /status` (model load status). Inference runs behind a `threading.Lock`, one photo at a time per container. `max_inputs=2, target_inputs=1` lets the warm-up ping and a photo share one container, while a third concurrent request scales out to another GPU instead of queueing.

**Settings and memory snapshots (Phase 2.3; measurements in `docs/v3/phase2-ops.md`).** `backend/terucon_backend.py` reads these at deploy time from the shell, then from `backend/.env`: `MODAL_APP_NAME` (`terucon-facade`), `MODAL_SCALEDOWN_WINDOW` (300 s), `MODAL_MIN_CONTAINERS` (0), `MODAL_MEMORY_SNAPSHOT` (**1**) and `MODAL_GPU_SNAPSHOT` (0, experimental); the numbers above are their defaults. With the memory snapshot on, `@modal.enter(snap=True)` loads the models onto the CPU before the snapshot is taken and `@modal.enter(snap=False)` moves them to CUDA when a container restores. Measured on the live app's models (L40S, five cold reads each): median cold read **34.3 s without it, 16.6 s with it (-51.7%)**, worst 63.4 s against 18.3 s, warm read 11.5 against 8.7 s; masks, geometry and the summary came out identical. **It takes effect at the next `./deploy.sh` or `modal deploy`; the live app is unchanged until then.** A warm L40S costs about $0.000542/s ($1.95 an hour), so `MODAL_MIN_CONTAINERS` stays 0 (one container from 10:00 to 20:00 IST would cost about $585 a month). `@modal.concurrent(max_inputs=2, target_inputs=1)` stays; `(4, 2)` is the proposal if bursts cause too many cold boots.

**Warm-up (`warm_perception`, line ~3973):** the server pings `GET /status` so the cold start overlaps with the user answering questions. Modal holds that request until `@modal.enter` has finished loading, which is the point. Pings fire on: the front page opening (`POST /warm`, sent by the page, no session; a visit that finds the GPU asleep is billed for a boot plus an idle tail, the tail alone about $0.16 (`docs/v3/phase2-ops.md`), even if the visitor leaves), session creation, session resume (`GET /sessions/{id}`), every brief save (step change) until the photo is read, and photo upload. They run on a daemon thread, at most once per 60 s across all users, and are skipped once that session's photo is `ready`. A failed or timed-out ping is ignored.

**If Modal is unreachable or `PERCEPTION_URL` is blank:** `analyze()` catches the error and reads the photo on the API server instead, with classical heuristics (or the real models when `LOCAL_MODELS=1` and the server has a GPU and torch). The README warns floors and width can be off by one floor in that mode.

---

## 5. Turning on the API server

```
cp .env.example .env          # fill in SIGNING_KEY, ADMIN_TOKEN, MONGO_URI, BFL_API_KEY,
                              # GOOGLE_SERVICE_ACCOUNT_FILE, PERCEPTION_URL, MODAL_PROXY_TOKEN_*,
                              # CORS_ORIGINS, PUBLIC_BASE_URL
pip install -r requirements-local.txt
python terucon_backend.py serve --host 0.0.0.0 --port 8000
```

`serve` (`main`, line ~5922): loads `.env` next to the script (shell values win), **refuses to start** while `SIGNING_KEY`, `ADMIN_TOKEN`, `MONGO_URI` or `CORS_ORIGINS` still hold example placeholders, then `uvicorn.run(build_app())`. `Runtime` is created once: it picks `MongoStore` if `MONGO_URI` is set (else `MemoryStore`, lost on restart), creates `Media(DATA_DIR)`, `Gemini()`, `BFL()`, and two thread pools:

| Pool | Env | Default | Runs |
|---|---|---|---|
| `pool` | `TERUCON_WORKERS` | 16 | `photo`, `reference`, `estimate`, `crm` jobs |
| `render_pool` | `TERUCON_RENDER_WORKERS` | 512 (64 with `BROKER=0`) | `reel`, `final`, `hd` jobs (each waits for its whole provider call, 30-100 s) |

**The render broker** (`server/src/broker.js`; v3 plan, Phase 1; on by default, `BROKER=0` turns it off). With it on, a render job no longer calls BFL or Gemini directly: every provider call is `rt.viaBroker({ lane, sid, priority, ... }, fn)`, one fair priority queue per lane (`bfl`: `BFL_MAX_CONCURRENT` 22 of BFL's 24 active tasks, `gemini`: `GEMINI_MAX_CONCURRENT` 16). A slot is held for the whole provider call. Order: strictly by priority (0 first idea of a session, 1 other ideas of round 1 and every retry attempt, 2 finals, 3 "More ideas", 4 HD), then the session with the fewest calls in flight, then the longest waiting; one session holds at most `BROKER_SESSION_MAX_INFLIGHT` slots for priority 2 and above. A 429 (`busyMode: 'throw'` makes the adapter hand it back as `LaneBusy`) puts the job back at the head of its priority and lowers the lane's limit for 60 s; it is never a failed attempt, so `bfl_busy` and the Klein fallback no longer happen because of load. The one exception (D10.2): with WaveSpeed configured, a job BFL has refused for `BFL_BUSY_FALLBACK_S` is rejected with `lane_busy` and WaveSpeed draws it; there is also a `wavespeed` lane (`WAVESPEED_MAX_CONCURRENT`). `SESSION_MAX_USD` stops a session's renders (`session_budget`) and `BROKER_MAX_WAIT_S` a render that waited too long (`lane_timeout`); both end as the labelled layout draft. With the broker on `TERUCON_RENDER_WORKERS` defaults to 512 (the jobs wait inside the broker, which orders them). The page is told "In line, about N s" by the throttled `render_queue` event; `/health?deep=1` and the admin overview show `broker.stats()`. The limits are per process: keep **one** API process (`TERUCON_INSTANCES>1` logs an error). `BROKER=0` means every render calls its provider directly, as before the broker. Decisions and the gate numbers: `docs/v3/decisions.md` (D1.x) and `docs/v3/results.md`.

**Image workers** (`server/src/vision/pool.js`). `TERUCON_VISION_THREADS` (default 2; a busy thread uses 450 to 700 MB) runs the OpenCV work: `readFloors`, `estimate`, `prepareRender`, `finishRender`, `draftRender`. Every task logs `vision <task>: wait=<N>s run=<N>s (queued=..., busy=.../...)`, and `/health?deep=1` shows the averages per task. In the 10-visitor load test `finishRender` waited 0.34 s on average (p90 1.6 s; 0.51 s with 20 visitors; the figure moves with how the BFL answers line up: 0.07 s in an earlier run), under the plan's trigger of 1 s, so two threads stay the default; `prepareRender`, `estimate` and `readFloors` queue for 1.2 to 2.6 s on average when all ten visitors arrive together. Four threads (2 to 3 GB) are optional on a larger machine: 2 and 4 gave the same end-to-end load-test numbers (`docs/v3/results.md`).

**Catalogue and swatch cache** (`server/src/runtime.js`; Phase 2.1). `rt.catalogue()` is loaded at start, reloaded after `PUT /admin/catalogue` and `POST /admin/swatch/:pid`, and refreshed every five minutes; `rt.swatch(pid)` keeps the normalized 1024 px JPEG of up to `SWATCH_CACHE_SIZE` (64) products in an LRU, warmed at start and after admin writes. A failed refresh keeps the last good data. Renders call only these two lookups (`test/phase3-cache.test.js`: ten lookups, one store read, one media read).

**Deploy kit.** `deploy/` (Dockerfile, PM2 config for the single process, nginx example with the SSE settings) and the runbook `docs/v3/deploy-guide.md`; the release checks are in `docs/v3/deploy-checklist.md`.

Keep **one process**: jobs live in its thread pools. Check `GET /health` (and `/health?deep=1`, which asks Modal which models loaded).

Without keys it still runs: no `BFL_API_KEY` and no Gemini means every image is the labelled layout draft ("Preview"); no `MONGO_URI` means in-memory.

---

## 6. The journey of a photo, step by step

### Step 0. Session and warm-up
`POST /sessions {door}` creates a session, returns `session_id` and an HMAC `token` (`SIGNING_KEY`). The server immediately calls `warm_perception()`. The browser then opens `GET /sessions/{id}/events` (SSE) and receives `photo_read`, `reel_planned`, `reel_ready`, `final_status`, `final_ready`, `estimate_ready`, `hd_ready`, `photo_rejected`, `reference_read`, `reel_failed`, `server_error` as they happen.

### Step 1. Upload (`POST /sessions/{id}/photo`, `upload_photo`)
1. Up to 15 MB. Decoded with Pillow, EXIF-rotated, long side capped at 2400 px. Unreadable → 415. Short side under 320 px → 422.
2. Saved as `s/<sid>/photo/<pid>/orig.jpg` (JPEG q93). Session `photo.status = "reading"`.
3. Warm-up ping, then **two things start in parallel**: the photo-read job (`photo` pool) and the first four inspiration images (`render_pool`, section 8). Responds `202 {photo_id}`.

### Step 2. Photo read job (`job_photo`)
```
orig.jpg ──► work.jpg  (long side 1600 px = WORK_SIDE, JPEG q92)
                │
                ▼  (server)  Gemini TEXT model: scene_facts          ~ a few seconds
                │      not a building exterior / interior? ──► reject now (photo_rejected), no GPU spent
                ▼
          POST {PERCEPTION_URL}/analyze  {image: b64, facts: {...}}  (headers Modal-Key / Modal-Secret)
                │
                ▼  (Modal GPU, read_photo)
```
**Inside Modal (`read_photo`, line ~1566), in order:**

| # | Step | Model / method | Output |
|---|---|---|---|
| 1 | Semantic labels | OneFormer (else heuristic) | 12-class label map |
| 2 | Instance refinement | SAM 3 with prompts `window`, `door`, `balcony railing`, `column`, `window grille` | corrected window/door/railing/column labels |
| 3 | Building region | classical (`building_region`) | `building` mask |
| 4 | Geometry | MoGe-2 | 3D points, intrinsics (focal), valid mask |
| 5 | Depth cross-check | Depth Anything 3 Metric | second scale estimate |
| 6 | Light | Marigold (else blur) | `shading` map |
| 7 | Measure (`measure`) | classical, weighted vote | metres-per-unit scale from sources: MoGe (1.0), storey prior fallback (0.5), DA3 (0.6), door height = 2.1 m (1.0), storey height = 3.0 m (0.8), user width (5.0). Weighted median; "confident" when sources agree within 15% |
| 8 | Zones | classical (`build_zones`) | upper, ground, parapet, balcony, columns, entrance masks |
| 9 | Package | | `arrays.npz` (labels, building, u, v, area, shading), `summary` JSON (floors, width_m, height_m, bands, planes, zone areas, glazing area, issues, `models` load status), `outline.png` |

The npz and outline are returned to the server as base64.

**Back on the server:** the floor reader (`server/src/vision/floors.js`) counts the main building's storeys from the slab lines in the photo, fuses the count with Gemini's storey list, measures each floor line (stored as `summary.floor_levels`, used by renders instead of an even split) and redraws the outline with the floor lines. Then the server rejects if Gemini or the read says it is not a building front (or the building is under 4% of the frame). Adds issues (`low_resolution` under 800 px, `width_unsure`, and `floors_unsure` / `partial` from the floor reader). Stores `arrays.npz`, `outline.png`, sets `photo.status = "ready"`, emits `photo_read` (floors, width, issues, outline). Then it renders reel images that were waiting, and if the finals already started, queues them.

### Step 3. Brief and finals trigger
The page saves the brief with `PATCH /sessions/{id}/brief` on every step. When it sends `start_finals` (entering the review step), `queue_finals` runs: `plan_finals` (design brain) produces four specs; each gets a `plan_hash`; only variants whose plan changed are queued. One `final` job per variant is dispatched to the `render_pool`, plus one `estimate` job.

### Step 4. One final design (`job_final` → `render_on_photo`)
1. **Load context** (`load_photo_ctx`): work photo + npz arrays. Applies the user's corrections (entered width rescales all metric arrays; confirmed floors re-cut the bands) and `fix_building_geometry`, which narrows to the **main building only** (a neighbour joined by a wall is excluded) and re-cuts floor bands from its ground line to its roof.
2. **Render zone** (`render_zone`): computes the pixels the render may replace.
   - Whole front: everything except other buildings.
   - Floors / zones / painted mask: only the selected part of the main building (closed, with a small spill into open air), never into unselected floors.
   - Also computes an `align` region (pixels expected to stay unchanged) and 0-1000 grid boxes for the prompt.
3. **Canvas**: the *original upload* (not the 1600 px copy) resampled with Lanczos to the provider's size in the photo's own aspect, sides a multiple of 16 (`canvasSize`): 2 MP when WaveSpeed draws (`WAVESPEED_FINAL_RESOLUTION`), 1.5 MP otherwise (`FINAL_RESOLUTION`). A step of the chain that needs another size gets its own canvas (D11).
4. **References sent to FLUX**: `[canvas photo as JPEG q93]` + up to `MAX_SWATCH_REFS` (4) **real** product reference images (Phase 3: only products with a swatch uploaded through `POST /admin/swatch/:pid`), taken in the order base wall, ground floor, accent, glass, each product once, the ground one left out when the ground floor is not in scope. Each is the product's 1024 px JPEG from `rt.swatch(pid)` (section 5), so a render never reads the store or the media for it; the prompt rows name the image numbers. A product without a swatch is logged once (`missing swatch`) and is described by its colour and name only. With `SCOPED_PROMPTS=1` no sample is sent for a wall that stays (`keep_walls`) or for a slot or glazing the design leaves out. Generated swatches and the colour-coded map are not sent (FLUX copied their flat colours).
5. **Prompt** (`compile_final_prompt`): "ref_image_0 is a photograph of a real building. Show the same photograph after a professionally designed facade renovation…", then scope sentence (whole facade / only floors X / only zones / only the masked part), makeover mode (replace / overclad / accent only), the design move, mood caption, JSON rows of materials with exact colours, window handling, the user's notes and "avoid" chips, "remove scaffolding, bamboo poles, nets, debris", keep-from-photo rules, "no text, letters, numbers, logos or signage", and a box table on a 0-1000 grid. Attempt ≥1 appends a strictness line.
6. **Provider chain** for one design (`src/chain.js`, `RENDER_CHAIN`; default since 2026-12-09, D11): **WaveSpeed** FLUX 3.1 Quality → **BFL** FLUX 3.1 Quality → **BFL Klein** → **Gemini image** → the **layout draft** from `compose`, labelled preview. A step without its key is skipped. A provider's own failure (error, timeout, moderation) moves on to the next step at once; a picture the check turns down gets the strict line on the same provider (`MAX_RETRIES + 1 = 3` pictures at most; Gemini after a failed check only with `FINAL_GEMINI_AFTER_CHECK_FAIL=1`).
7. **After each generation**: load the result, Lanczos-fit to the canvas, `ecc_align` (OpenCV ECC affine, matched on the eroded keep mask, a warp that fits worse than no warp is rejected), `blend` it into the photo with a soft feathered alpha of the render zone, so everything outside the chosen area is the user's original pixels.
8. **Checks** (`run_checks`): alignment score (NCC) below 0.35 → `geometry_drift`; the Gemini `new_lettering` check on 1024 px copies → `lettering`. The check has `LETTERING_CHECK_LIMIT_S` = 8 s, waiting for a Gemini slot included; with no answer the picture is shown and marked `unchecked` (D11). **Only these two force another attempt.** Colour and glazing-grid findings exist but are kept as warnings in `metrics.warnings`.
9. **Save**: display copy (long side 1600, JPEG q88) at `s/<sid>/final/<variant>-<hash>.jpg`; the full canvas (JPEG q93) at `s/<sid>/hd/<variant>-<hash>.jpg` if it is at least 1200 px on its long side (every design at 1.5 MP or more is); a mask PNG. Emits `final_status` and `final_ready`.

### Step 5. Estimate (`job_estimate`)
No image model. For each variant the compositor paints the spec on the measured arrays to get per-element areas in m², multiplies by catalogue rates by tier, adds an access factor (×1.08 above 15 m, ×1.15 above 30 m) and 18% GST. Emits `estimate_ready`.

### Step 6. HD download (`POST /sessions/{id}/hd`, `job_hd`)
If the final already has a full-resolution file (every design drawn since D11 does: 1.5 or 2 MP), that file is the HD download: no second render. Otherwise (previews): upscale the display copy to the original size, and for non-preview designs try one more FLUX pass with the prompt "Reproduce image 1 at higher resolution… Change nothing", align it, copy-back the surroundings from the original, and accept it only if the colour shift (ΔE2000) is under 8; else keep the plain upscale.

### Step 7. Quotation
`POST /sessions/{id}/quote` stores the quote with the spec, products, estimate and measurements, and posts it to `CRM_WEBHOOK_URL` if set.

---

## 7. Where the photo's pixels and files live

```
terucon_data/media/s/<session>/
  photo/<pid>/orig.jpg        the upload (long side ≤ 2400, q93)
  photo/<pid>/work.jpg        1600 px copy sent to Gemini and Modal
  photo/<pid>/arrays.npz      returned by Modal: labels, building, u, v, area, shading
  photo/<pid>/outline.png     zone outlines overlay
  mask/<mid>.png              user-painted scope mask
  ref/<rid>.jpg               reference photo
  reel/<reel_id>-<pid>.jpg    inspiration images
  final/<variant>-<hash>.jpg  display copy (+ -mask.png)
  hd/<variant>-<hash>.jpg     full-resolution render
```

Browser links are signed (`exp` + HMAC from `SIGNING_KEY`, 48 h). Mongo collections: `sessions`, `events`, `briefs`, `quotes`, `meta`, with a TTL of `SESSION_TTL_DAYS=30` on sessions and events. Changing `SIGNING_KEY` ends all open sessions and expires every image link.

---

## 8. The inspiration reel ("first ideas"), a shorter path

The reel does **not** wait for the photo read and does not use Modal's output.

1. At upload, `ensure_reel` → `add_reel_round` plans **4 ideas** (one per style, each on a different design move) from the answers so far. Emits `reel_planned`. Later rounds via `POST /sessions/{id}/reel/more`, 4 at a time, max 16.
2. Each idea is its own `reel` job on the render pool, all four in parallel, straight from the uploaded photo:
   - Photo upscaled to at least 1024 px long side, JPEG q92.
   - Prompt: `compile_reel_photo_prompt`. It asks for a finished building, with scaffolding, fencing and overlaid watermarks removed.
   - Chain: **FLUX 3** `flux-3-image` @ `1k` → **FLUX klein** `flux-3-image-klein` → **Gemini image** → if all fail, the item is parked as `waiting`, and when the photo read finishes it renders through `render_on_photo` (with the zone lock, `strict_checks=False`) → if there is no photo at all, a text-only prompt on FLUX / Gemini → synthetic building draft.
3. Result is saved, `reel_ready` is emitted. If the photo is replaced, only the first round is kept and redrawn on the new photo; if the read later rejects the photo, those images are withdrawn.

---

## 9. How to see what actually ran

- `GET /health` → `store` (mongo/memory), `bfl` (key present), `gemini` (e.g. `vertex (<project>, global, <service-account email>)`), `perception_mode` (`modal gpu api`, `local models`, or `local heuristics`), last model load status.
- `GET /health?deep=1` → calls Modal `GET /status`; this also boots the GPU and shows each model as `ok (Ns)` or `failed: <error>`. The first call after a fresh deploy downloads weights (minutes).
- Server log lines worth grepping:
  - `photo read: scene facts …s`, `photo read: GPU endpoint …s (total …s)`, or `GPU perception endpoint failed …, reading the photo on this server instead`
  - `GPU endpoint warm (…s)`
  - `BFL /v1/flux-3-image [final <sid> <variant>]: accepted in …s (N busy), ready …s later, download …s`
  - `render <tag> attempt N (bfl|gemini, …): generate …s, checks …s, ok|retry [reasons]`
  - `render <tag>: no attempt passed … showing the layout draft`
  - `gemini model <name> not available here … trying the next one` (tells you which candidate in each list was skipped)
- Each design's result carries `preview: true` when it is the draft, plus `metrics` (alignment, warnings) and `reasons`.

### 9.1 The black box: who did what, and why the server stopped

Added after three out-of-memory restarts that left no trace (the host's kill is SIGKILL, so the process cannot log its own death). The idea: write down what is happening **while the process is alive**, and read it back at the next start.

- **Heartbeat** (`src/telemetry.js`): one record per server process in the `server_runs` collection (`HEARTBEAT_BUSY_S` 2 s while photo reads or renders run, `HEARTBEAT_IDLE_S` 10 s otherwise): memory, the highest memory seen, the jobs in flight (job, visitor), the step it is in (`photo:readFloors`...), the vision workers. On a deploy or Ctrl-C the record is marked `clean_exit`.
- **Boot check**: the next process reads the previous record. No `clean_exit` = it died on its own. It logs `previous process (…) died unexpectedly … suspected cause: out_of_memory|killed_or_crashed|uncaught_exception` with the last step and memory, and writes an `unclean_exit` row. "Out of memory" is a judgement from the numbers (peak at 85% or more of the container, or 70% with heavy work running), not a certainty.
- **Activity log** (`activity` collection, kept `GENLOG_RETENTION_DAYS`): one row per event, also printed as a greppable `AUDIT {json}` line. Kinds: `session_start`, `photo_upload` (accepted or refused, with the file's sha256, size, real format, EXIF, timings), `photo_read` (steps with memory), `photo_archive`, `brief_change` (the floors and width as typed next to the numbers the server uses), `upload_shed`, `memory_pressure`, `job_failed`, `server_boot`, `unclean_exit`. Photo GPS coordinates and the Cloudinary links are only in the database row (admin panel), never in the log lines or in anything the visitor's page receives.
- **Request log**: one `request …` line for every write, slow (>1.5 s), failed or cut-off request, with the visitor's address, session and memory.
- **Admin panel**: the visitor drawer shows the browser/device report, every photo they sent (verdict, fingerprint, camera, GPS, where the archive copy is) and their server log; the overview has a "Server memory" card, an "Unexpected restarts" card with what was running, and `GET /admin/api/server` lists the recent runs. `GET /health?deep=1` (admin) includes `black_box`.
- **Visitor address**: `CF-Connecting-IP` first (the site is behind Cloudflare, so the proxy chain alone shows Cloudflare's own address), then `True-Client-IP`, then the proxy chain. `CLIENT_IP_HEADER` pins another header; the record keeps which one was used (`ip_source`) and the raw chain.

### 9.2 Uploads: checked, archived, limited

`POST /sessions/:sid/photo` (and `/reference`): admission first (`MemoryGuard`: when the container is above `MEMORY_SHED_AT` (85%) **and** photo work is already running, the upload is refused with `503 server_busy` + `Retry-After`; an idle server never refuses), then at most `UPLOAD_CONCURRENCY` (2) photos are decoded at once (others wait `UPLOAD_WAIT_S`, then 503), then `src/uploadscan.js` checks what the file really is (magic bytes, not the name or declared type; allow-list JPEG/PNG/WebP/TIFF/HEIF/AVIF/GIF; no multi-frame; pixel caps by format, `UPLOAD_MAX_MP_JPEG` 100 / `UPLOAD_MAX_MP_OTHER` 40) and the existing decode makes the clean JPEG (re-encoding drops metadata and anything appended to the file). Every refusal is logged with the file's fingerprint.

With `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` set, a background queue (`src/cloudinary.js`; native fetch, signed upload, no SDK) archives each accepted photo: the clean copy as a normal asset, the visitor's original (it may carry GPS) as an `authenticated` asset that is not publicly deliverable. A Cloudinary outage never fails or slows the visitor's upload; the result (and any error) is on `session.photo.cloud` and in the activity log. The original is kept on the server's disk only until it is archived (if the archive fails or is skipped it stays until the normal media sweep, `MEDIA_RETENTION_DAYS`, removes the session folder).

Memory limits: the vision worker's heap is capped (`VISION_WORKER_HEAP_MB`, default 40% of the container, at least 512 MB), so a runaway worker fails its own job instead of taking the whole server with it. The container's size is read from the cgroup (`MEMORY_LIMIT_MB` overrides). Typed floors and widths are reduced to the numbers the server really uses (1-13 floors, a width of 2-300 m) *before* they go into the cache key or the plan hash, so typing 69 or 1000 no longer rebuilds the photo context or re-renders the four designs.

---

## 10. Fallback ladder at a glance

| Stage | Preferred | Fallback 1 | Fallback 2 | Last resort |
|---|---|---|---|---|
| Scene facts | Gemini text | none (read continues without facts) | | |
| Photo read | Modal GPU, 5 models | models on the API server (`LOCAL_MODELS=1`) | classical heuristics on the API server | |
| Segmentation | OneFormer + SAM 3 | OneFormer only | OpenCV heuristic | |
| Geometry / scale | MoGe-2 (+DA3, doors, storeys) | storey prior | | |
| Final design | FLUX 3 | FLUX 3 retry (strict prompt) | Gemini image, after a provider failure only (`FINAL_GEMINI_AFTER_CHECK_FAIL=0`) | labelled layout draft |
| Reel image | FLUX 3 | FLUX klein, after a provider error only (`REEL_KLEIN_FALLBACK=1`) | Gemini image | compositor draft after photo read |
| Reference read | Gemini text | k-means heuristic | | |
| HD | the final's own full-resolution file | FLUX 3 re-render | plain upscale | |

---

## 11. Known gaps and mismatches (so nobody is surprised)

1. **Server hosting is not recorded anywhere in the repo.** Only Modal and the third-party APIs are pinned down. Where `serve` runs in production is outside what the code states.
2. **README vs code on the reel model.** README's "Faster first images" note says the reel uses Klein by default; the later notes and the code (`DEFAULTS["BFL_REEL_PATH"] = "/v1/flux-3-image"`) use the full model, with klein as fallback. The code is authoritative. An explicit `BFL_REEL_PATH` in `.env` overrides either.
3. **Model ids are config, not guarantees.** `gemini-3.8-flash`, `gemini-nano-banana-2.1`, `/v1/flux-3-image`, `/v1/flux-3-image-klein` and the Hugging Face ids are the code's defaults. The Gemini lists exist precisely so an unavailable name is skipped, and the BFL client drops fields an endpoint rejects. If a provider rejects a name, the pipeline degrades down the ladder in section 10 instead of failing.
4. **Perception models were never run in the environment the code was written in** (README: "Model loaders were not run in the build environment"). They follow each project's published API; a loader that fails is skipped and logged.
5. **Check thresholds** (`ncc_min 0.35`, `delta_e_max 10`, `grid_overlap_min 0.3`) are starting values to tune on real photos.
6. **Catalogue and rates** are placeholders seeded from the frontend until replaced through `/admin/catalogue`.
7. **Single process only.** Jobs, the warm-up throttle and Gemini's resolved-model cache are in-process.
8. **Cost note.** Every upload starts 4 reel renders, even if the session is abandoned. Finals are 4 renders (up to 3 attempts each), plus Gemini calls for the facts and the lettering checks.
