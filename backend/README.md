# Terucon Facade Studio backend

## What goes where

**Your server runs the backend. Modal is only a GPU API.** Every credential stays on your server, including the Vertex AI service-account key. Modal never receives it.

| Part | Runs on | Holds |
|---|---|---|
| API, jobs, store, media, Gemini / Vertex AI, BFL, Mongo, CRM | **Your server** (`python terucon_backend.py serve`) | `.env`: `SIGNING_KEY`, `ADMIN_TOKEN`, `MONGO_URI`, `BFL_API_KEY`, the service-account key file, and the Modal proxy token used to call the GPU |
| GPU photo reader (OneFormer, SAM 3, MoGe, Depth Anything 3, Marigold) | **Modal** (`Perception.web`, proxy-token protected) | Modal secret `terucon-gpu`: `HF_TOKEN` and the model switches only |

Each photo flows like this:
1. The server asks Gemini for scene facts, using the service account on the server.
2. It POSTs the work-size photo plus those facts (plain data) to the Modal endpoint.
3. It gets back masks, geometry and a summary.

Modal sees the photo, the facts and the HF token, nothing else. If the endpoint is down, the server reads the photo itself with heuristics.

| File | What it is |
|---|---|
| `terucon_backend.py` | The whole backend in one file. `serve` runs it on your server; `modal deploy` deploys only its GPU class |
| `deploy.sh` | Builds the `terucon-gpu` Modal secret from an **allowlist** of `.env` keys (`HF_TOKEN`, model switches) and deploys the GPU endpoint |
| `.env.example` | Every setting. Copy to `.env` on your server. Only the bottom "MODAL" block is ever sent to Modal |
| `terucon.env.example` | Short template. `.env.example` supersedes it |
| `requirements-local.txt` | Python packages for your server and for local tests |
| `../docs/INTEGRATION.md` | The frontend integration guide `../index.html` follows |

## Deploy

1. **Modal: GPU photo reader.** Run this from a machine with the Modal CLI (`pip install modal && modal setup`):

   ```bash
   cp .env.example .env    # fill in HF_TOKEN (and GPU_TYPE if not L40S)
   ./deploy.sh
   ```

   `deploy.sh` creates the `terucon-gpu` secret with only the allowlisted keys and prints their names. Then it runs `modal deploy`. Note the URL Modal prints for `Perception.web` (it ends in `.modal.run`).

2. **Modal proxy token.** The endpoint rejects any request without one:

   ```bash
   modal workspace proxy-tokens create
   ```

   A proxy token (`wk-…` / `ws-…`) can only call web endpoints. It cannot deploy, read secrets or manage the workspace.

3. **Your server.** Fill in `.env` on the server:
   - `SIGNING_KEY` and `ADMIN_TOKEN` (`openssl rand -hex 32` each)
   - `MONGO_URI`
   - `BFL_API_KEY`
   - `GOOGLE_SERVICE_ACCOUNT_FILE=/path/to/key.json` (keep it outside the repo, `chmod 600`)
   - `PERCEPTION_URL` (the URL from step 1)
   - `MODAL_PROXY_TOKEN_ID` and `MODAL_PROXY_TOKEN_SECRET`
   - `CORS_ORIGINS` and `PUBLIC_BASE_URL`

   Then:

   ```bash
   pip install -r requirements-local.txt
   python terucon_backend.py serve --host 0.0.0.0 --port 8000
   ```

   `serve` loads `.env` next to the script. Values already set in the shell win. It refuses to start while example placeholders are still in place. Run it behind HTTPS (nginx, Caddy, a load balancer) and under a process manager (systemd, Docker). Keep a single process: jobs run in its thread pool.

4. Open `https://<your-server>/health?deep=1` once. It asks the GPU endpoint which models loaded; the first call downloads weights to the `terucon-models` volume, which takes a few minutes. `perception_mode` should read `modal gpu api`, and `gemini` should read `vertex (<project>, <location>, <service-account email>)`.

5. In `../index.html`, set the backend address to **your server**, not Modal:

   ```html
   <meta name="terucon-api-base" content="https://<your-server>">
   ```

   Empty means mock mode: the page runs on built-in fake events, so designers can demo without a server. `?mock=1` forces mock mode, and `?api=<url>` points one page load at another backend (handy for testing).

### Gemini with a service account (Vertex AI)

Every Gemini call is made from your server. With a service-account key, calls go to Vertex AI (`https://aiplatform.googleapis.com/v1/projects/<project>/locations/global/publishers/google/models/<model>:generateContent`) with a short-lived OAuth token signed from the key on the server. Point the server at the key with `GOOGLE_SERVICE_ACCOUNT_FILE=/path/to/key.json` (or `GOOGLE_APPLICATION_CREDENTIALS`).

The service account needs the **Vertex AI User** role and the Vertex AI API enabled on its project. `VERTEX_LOCATION` defaults to `global`, and `VERTEX_PROJECT` defaults to the key's `project_id`. A `GEMINI_API_KEY` also works instead of a service account.

### Model names

The model ids and BFL paths are defaults in `DEFAULTS` at the top of `terucon_backend.py` (`BFL_FINAL_PATH=/v1/flux-3-image`, `BFL_REEL_PATH=/v1/flux-3-image`, `BFL_REEL_FALLBACK_PATH=/v1/flux-3-image-klein`, `FINAL_RESOLUTION=2k`, …). `GEMINI_TEXT_MODEL` and `GEMINI_IMAGE_MODEL` are comma-separated candidate lists (text: `gemini-3.8-flash,gemini-3.5-flash,gemini-3-flash-preview,gemini-2.5-flash`; image: `gemini-nano-banana-2.1,gemini-3-pro-image,gemini-3-pro-image-preview,gemini-2.5-flash-image`): a model your project or key cannot use is skipped and the first one that works is kept. Any of them can be overridden by uncommenting it in `.env`: restart the server for the Gemini and BFL settings, and re-run `./deploy.sh` for the perception model ids. No code change is needed. Check `/health?deep=1` and the first renders after deploying: if a provider rejects a name, the pipeline falls back to the next renderer and finally to the labelled draft.

## Run and test locally (no GPU, keys or database needed)

```bash
pip install -r requirements-local.txt
python terucon_backend.py selftest      # offline pipeline check on a synthetic facade
python terucon_backend.py apitest       # starts the server, calls every endpoint, reads the event stream
python terucon_backend.py serve --port 8000
```

Then serve the repo root (`python -m http.server 8811` from `..`) and open `http://127.0.0.1:8811/index.html?api=http://127.0.0.1:8000` to run the real frontend against the local backend.

## Admin endpoints (Bearer `ADMIN_TOKEN`)

- `GET /admin/catalogue` and `PUT /admin/catalogue`: read or replace products, rates (INR per sq ft per tier), palettes and the inspiration gallery.
- `POST /admin/swatch/{product_id}`: upload a real swatch photo (multipart field `file`).
- `GET /admin/quotes`: latest quotation requests. Set `CRM_WEBHOOK_URL` to have each one posted to your CRM too.

## Changes made while integrating (Nov 2026)

- **Render alignment fix.** `ecc_align` matched on the full keep mask, but ECC's built-in blur let edited pixels bleed into the mask edge and pulled the warp up to ~20 px off on large edits, so renders could be shifted off the real windows (the bundled `selftest` failed on it). It now matches on an eroded keep mask and never accepts a warp that fits the photo worse than no warp.
- **Owned floors.** Scope floors are numbered from 0 (0 = ground, shown as "G"), matching the frontend. Before, the ground floor was dropped and every floor was off by one.
- **Inspiration gallery.** The catalogue now seeds the four inspiration cards the frontend ships (`glass-fins`, `wood-stone`, `terracotta`, `showroom`) with their read, so picking one gives the right systems and palette instead of an empty read. An admin catalogue without a `gallery` still falls back to these.
- **Transfer traits.** The frontend's "fins, louvers & framing" and "overall vibe" now carry the reference's line direction.
- **Build robustness.** The MoGe install no longer fails the whole GPU image build if that repository changes; geometry falls back as for the other optional models.

- **Faster first images.**
  - The server pings the GPU endpoint (`GET /status`) as soon as a session is created, which is when the user reaches the first question. It pings again on each step change until the photo is read, and at upload. So the Modal cold start overlaps the questions instead of the photo read. Pings run on their own thread, at most one a minute across all users.
  - The four inspiration designs now render with FLUX straight from the uploaded photo (`BFL_REEL_PATH`, Klein by default; set it to `/v1/flux-3-image` for the full model). They run in parallel with the photo read instead of after it. If every image model fails, they wait for the read and render on the compositor as before.
  - The four final designs are unchanged: they follow the full brief on the read photo.
  - `Perception` takes up to two requests per container (`@modal.concurrent(max_inputs=2, target_inputs=1)`, inference behind a lock), so the warm-up ping and the photo share one container, while other users' photos still scale out to their own GPUs. **Re-run `./deploy.sh` to apply this.**
  - `TERUCON_WORKERS` now defaults to 16.

- **Slow finals and basic inspiration images (Nov 29).**
  - *Finals.* The colour-coded material map is no longer sent to FLUX: it was copied into renders (yellow walls where glass belongs, blue bands). At most 3 swatches are sent. The two Gemini checks run in parallel. Only geometry drift and new lettering force a re-render; colour, glazing-grid and material findings are kept as warnings (`metrics.warnings`), so the first good render ships instead of being thrown away.
  - *Inspiration reel.* Planned when the user reaches the last step, from the whole brief (looks, systems, colours, the reference), one idea per style and deliberately different from the four finals; a taste change re-plans it, `avoid`/`notes` do not. It renders on the full FLUX model (klein as fallback) with a prompt that asks for a finished building (scaffolding, fencing and watermarks removed). Photos under 1024 px are upscaled first, and photos under 800 px on the short side get a `low_resolution` notice. "Use this design" on a reel idea now overrides pinned swatches for that variant.
  - *Logs.* Every photo read, render attempt (provider, seconds, check reasons), final and reel image logs its timing, so slow runs can be traced from the `serve` output.
  - If your `.env` sets `BFL_REEL_PATH` explicitly, it still wins: delete that line to use the new default.
- **"Subtle accent upgrade" edited almost nothing (Nov 29).** It only used the detected parapet, entrance, column and balcony zones; on an unfinished frame those were one scaffold bar (0.3% of the photo), so all four designs looked like the photo and the estimate read ~17 sq ft. `accent_mask` now adds a crown band, corner strips and slab fascia bands whenever the detected zones cover under 18% of the wall. Every render logs its edit area and warns below 3% of the building.
- **Results page (Nov 29).** Photos are shown through `blob:` URLs (a `data:` URL inside an inline `url()` is split at its `;`, so the photo pane, thumbnail and "Before" view were black). The main result and thumbnails take the photo's shape instead of a 3:2 crop; the main result has After / Before / Compare (slider); an updating design shows a spinner chip; the reel on the results page has its own heading.
- **Final designs: full resolution, finished look, correct floors (Nov 29, second pass).**
  - *Resolution.* A final is rendered on a canvas made from the original upload at about 4 MP in the photo's own aspect (`FINAL_RESOLUTION=2k`, the new default), using FLUX's `match_input`. Before, every render was shrunk back to the upload's size: a 495 x 619 photo gave 495 x 619 designs. A final at 1800 px or more is also its own HD download, so "Download HD" no longer runs a second render.
  - *Look.* The flat layout draft and generated swatch images are no longer sent to FLUX: it copied their flat colours (the light-blue "minimalist" design). The prompt now follows the inspiration reel's, the one producing the best images. It names what changes, what stays and how it is finished, asks for scaffolding and debris to be removed from the renovated part, and uses BFL's documented box rows (`ref_image_N`, `src_bbox` / `tgt_bbox`). Only real swatch photos uploaded through `/admin/swatch` are attached.
  - *Blending.* The render is no longer cut out along the wall mask, which left old windows, scaffolding fragments and hard edges in place, and there is no per-region colour shift (it made seams). Whole-front designs take the whole render except other buildings. Floor, zone and painted-area designs take the chosen part as one solid region with a soft edge, and everything else keeps the photo's own pixels.
  - *Floors and neighbours.* The design now applies only to the building the photo is about. A neighbour joined to it by a boundary wall was being clad too. Floor bands are measured on that building alone, from its ground line to its roof. A stair room on the roof is not counted, and heights are re-joined across the building's corner. On the test photo the bands had started at a boundary wall's base and jumped a storey at the corner, so "selected floors" edited the wrong floors.
  - *GPU side (needs `./deploy.sh`).* `plane_uv` now measures height along the true vertical (where the two walls meet, or level with the camera's x axis for one wall) from one shared origin. Before, a camera tilted up to fit a tall building sloped every floor band on an oblique wall by up to a metre. The server-side fixes above work without redeploying; this one makes the bands exact.
  - *Speed.* Each render sends one image instead of four or five. The Gemini material check, which only produced warnings, is gone, and the lettering check runs on 1024 px copies. Each render logs its canvas size, scope, the size FLUX returned and its timings.
- **Faster, more varied images (Nov 30).**
  - *Parallel renders.* The four ideas and the four finals were already sent at the same time, one thread each (the CPU work before each request takes 0.07 s alone and 0.17 s for four together). In the Nov 29 session, though, the eight images (four reel, four finals) landed one every few seconds, spread over 48 s (13:57:47 to 13:58:35). The likely cause is BFL queueing or "busy" retries while eight renders compete for the account. Renders now run on their own pool (`TERUCON_RENDER_WORKERS`, default 64), so photo reads and other sessions never queue them. A busy answer (HTTP 429) is retried with jittered back-off for up to `BFL_BUSY_WAIT_S` (90 s), honouring `Retry-After`; before, a render gave up after about 40 s. Every BFL call now logs how long BFL took to accept it, how many busy answers came first, how long the work took and the download, e.g. `BFL /v1/flux-3-image [final 1a2b3c4d modern]: accepted in 0.4s (0 busy), ready 31.2s later, download 0.6s`. If the four lines of one round show very different "ready" times or many "busy" answers, the BFL account's concurrency limit is serialising them. That limit is an account setting with BFL, not a code change.
  - *First ideas at upload.* The reel's first four ideas are planned and rendered the moment the photo is uploaded, from the answers so far (purpose and budget), in parallel with the photo read. They are usually ready long before the finals start. The finals now start on entering the review step (the page used to start them on entering the picks step). That step's notes, avoid chips and reactions all change the renders, so leaving it restarted all four while the first four still ran at BFL. Now the first ideas and the finals no longer render at the same time, unless the user asks for more ideas while the finals are rendering. The cost: a user who skips the picks step quickly gets the finals started a few seconds later than before. Later answers never re-plan the reel. `POST /sessions/{id}/reel/more` adds four more ideas (up to 16) from the whole brief and the reactions. A replaced photo keeps only the first four and redraws them. This adds four renders to every session that uploads a photo, including sessions abandoned afterwards. For faster but plainer first ideas, set `BFL_REEL_PATH=/v1/flux-3-image-klein`.
  - *Variety.* Every design used to be the same building in a different cladding colour. Each design now gets a design move (`DESIGN_MOVES`): vertical fins, floor bands, framed windows, an expressed grid, two-tone massing, a perforated screen, a stone base and portal, terracotta baguettes, monolithic calm or warm timber bays. It is written into the prompt as explicit instructions with the chosen products, and the solver picks a material that can build it. The four designs of a set always use four different moves. The finals only use moves the user's systems can build, favour moves of ideas the user liked, avoid those marked "Not this", and add new moves to the ones already shown. A "More ideas" round avoids the moves already on screen.
  - *The user's words.* The notes ("Anything else?") and the avoid chips never reached any prompt before. Both are now in every reel and final prompt, and changing them re-renders the finals.
- **Serve the repo root when testing the page.** An old copy of `index.html` served from elsewhere will not show any of these changes.

## Before going live

- The catalogue and rates are placeholders seeded from the frontend. Replace them through `/admin/catalogue`.
- Check thresholds (alignment, colour difference, glazing grid) are starting values. Tune them on real photos.
- Without the GPU endpoint (no `PERCEPTION_URL`, or it is down) floors and width come from heuristics and can be off by one floor; the Modal GPU models do this properly.
- Model loaders were not run in the build environment. If `/health?deep=1` shows a model as failed, the pipeline still runs on the others and falls back where needed.
