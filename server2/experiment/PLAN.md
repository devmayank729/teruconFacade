# server2: implementation plan (awaiting approval)

Written 2026-12-09. An advisor model challenged the draft. It judged the shape sound and changed these points:
design plans and render settings are pinned for a fair A/B; the mask is built from policy, selections and perception together
(railings protected, open spaces asked of Gemini); drift is measured on the raw output before compositing; the vision check
causes no automatic retry until it is scored. Its concern that BFL fallbacks would bill at 4 MP was checked and does not apply
(the canvas is already built at the billed size).

## 1. Prepared so far (no experimental behaviour yet)

- `server2/` is a copy of `server/` as it stood on 2026-12-09 03:46 IST (HEAD `4f244cd` **plus the uncommitted work in the tree**),
  checked identical and stable during the copy. Other sessions are editing the original; their later changes are not in server2.
- `server2/site/` is its own copy of the page. Dependencies installed with `npm ci`.
- Isolation edits (the only code changes): port 8010 (apitest 8766, voting page 8767), page and data folders inside server2,
  script outputs inside server2, and a startup guard (`src/isolation.js`) that refuses port 8000, storage or page folders outside
  server2, a Mongo database not named `*_server2`, and a non-local CRM address. No `.env` was copied.
- `experiment/baseline-manifest.json`: SHA-256 of 238 files of the original plus setting NAMES. `node experiment/manifest.mjs compare`.
- Focused tests (19 files): 175 run, 168 pass, 7 fail. The same 7 (compare/review scripts) fail on an unedited copy of the
  original: they expect 4 MP final prices, the working tree defaults to 1.5MP (`FINAL_RESOLUTION`, committed value `2k`).
  Not run yet: the other test files. At 04:03 IST another session updated four test files in the original for that default
  (including those two); server2 still has the old ones.
- Smoke start: `cd server2 && npm start` serves http://localhost:8010 (memory store, no providers configured).
- **Your zip held three source files only** (`bfl.js`, `analyze.js`, `gemini.js`; the `gemini.js` is one change older than the
  working tree). No investigation or guardrail documents arrived, so the findings below are from reading the code.

## 2. Findings

Confirmed:

| # | Defect | Where |
|---|---|---|
| 1 | Modal read waits for the Gemini scene-facts call | `pipeline/analyze.js` |
| 2 | Prompts and style captions ask for entrances, a glazed lobby, stone that nobody selected | `prompts.js`, `design.js` |
| 3 | Fins or battens are ordered as panels. Compiled for an aluminium-only choice: "Graphite powder-coat fins (aluminium fins and louvers), as large-format panels". Same for wood battens | `design.js` move "monolith" |
| 4 | The composite covers the whole building: windows, doors and open bays are replaceable | `vision/render.js` |
| 5 | Unclassified pixels inside the building become WALL, so open bays can look like wall | `backend/terucon_backend.py:1629` |
| 6 | Idea images are shown with no mask or composite | `pipeline/reel.js` |
| 7 | No native mask is sent to BFL or WaveSpeed | `providers/` |
| 8 | Structure check off; a lettering check with no answer in 8 s shows the image anyway; the checker allows "completing" an open shell | `config.js`, `pipeline/render.js`, `providers/gemini.js` |
| 9 | Drift is measured on the surroundings only, so facade changes do not count | `vision/render.js` |
| 10 | An unconfirmed floor value overrides the detected one | `vision/render.js` buildCtx |
| 11 | A replaced photo's late read can mark the new photo "ready" with the old analysis (narrow window, not reproduced) | `pipeline/photo.js:50` to `:102` |
| 12 | A user mask is not bound to its photo or size; no analysis cache by image content | `app.js` |

Likely contributors, not proven by an A/B: the invented entrance (prompt wording); low-resolution uploads enlarged before editing;
no product swatches in the default catalogue; the model's own tendency to close open floors.
Unknown: what your live Mongo catalogue holds (not read); the Modal queue / cold start / inference split (the HTTP route returns no timings).
Already fine: the page uploads as soon as a photo is chosen. The delay is server-side.
The structure check was switched off on evidence (it caught at most 1 of 5 invented marks and wrongly flagged 4 to 6), so
turning it back on is not a fix by itself.

## 3. Critical path

```
today     upload -> work image -> [Gemini facts 23.8 s] -> [Modal 37.8 s] -> floors -> ready          median 72.7 s measured
server2   upload -> work image -+-> [Modal, facts={}]  ----+-> reconcile in Node -> floors -> ready   median about 41.8 s ESTIMATE
                                +-> [Gemini facts] --------+
```
16 logged reads, 5-6 Dec; step times are medians. The estimate assumes the GPU time does not change.

## 4. Work, in order

0. **Catch up and baseline.** Bring in what other sessions have finished in the original since the snapshot (four test files so
   far), then run the full suite in server2 to record what already fails.
1. **Photo lifecycle.** Dispatch Modal as soon as the work image exists, outside the shared job queue. Gemini facts in parallel;
   Node redoes only what Modal derived from facts (storey-height scale source, fallback scale, floor bands, floor confidence),
   proved against the sequential path offline first. Cache and in-flight dedupe by image hash + preprocessing + model version.
   Revision and hashes on every artifact; late results dropped under the session lock. States uploading, analyzing, ready,
   needs_review, failed, canceled, superseded. Timings recorded, cache hits labelled.
   Modal: the existing endpoint is reused unchanged (shared capacity). Warm-up stays as it is (a `/status` ping on session
   activity, 300 s scaledown, no always-on container). A ping that starts a container can leave it idle up to 300 s, which Modal
   bills: about $0.17 of L40S time at $0.000553/s, plus CPU and memory.
2. **Permissions and masks.** One permission object (defaults: create no openings, move none, close no bays, add no floors,
   balconies or portals). Editable mask = eligible surfaces from perception, minus sky, neighbours, doors, railings, windows
   (unless the user chose to replace them; "frame" allows a ring), minus open spaces reported by the facts call (new field).
   Drawn at the exact canvas size, hard or 1-2 px edge, bound to the photo hash. Sent as `mask` (BFL) and `mask_image`
   (WaveSpeed); the app composite stays on for every provider, and each render records whether the provider took the mask.
   Unconfirmed floor values never override detection. Uncertain geometry gives `needs_review`.
3. **Prompt composition.** Four typed parts: app policy, validated design plan, user choices, catalogue facts. Gemini fills only
   plan fields (enums and IDs, validated; unknown IDs and incompatible installs rejected before any paid call). Product form gates
   design moves and wording. Architectural claims leave the style captions. Incompatible choices return a short conflict.
4. **Acceptance.** `pass` / `fail` / `unverified`; a timeout or bad answer is `unverified`, never a pass. Local signals first:
   change in locked areas and outer sky on the RAW output, before compositing. One vision call for structure, form and lettering.
   At most one repair, from the source photo. The vision check triggers repair only after it is scored on your labelled pictures.
5. **Ideas** follow decision A.
6. **Comparison harness.** Same photo and selections to both. The baseline's chosen move and products per design are read back
   and pinned in server2 (otherwise different session IDs give different designs). A plan server2 must refuse shows as a conflict.
   Both are started with the same explicit settings (resolution, mode, provider chain, concurrency), recorded in each report.
   Both use the built-in catalogue (no database), so neither has swatches. Their photo reads are not run at the same time.
   The harness goes through the isolation guard. Report: source, selections, mask, raw and final images, model, versions,
   status, timings, attempts, cost.
7. **Tests and eval set.** Your listed cases with fake providers; a small labelled set (open terraces, stilt parking, scaffolding,
   low-res, finished building) with a separate holdout.

## 5. What code can and cannot guarantee

| Enforced by code | Depends on perception or model judgement |
|---|---|
| Nothing changes outside the editable mask | Whether a bay, terrace or window was detected at all |
| Detected sky, neighbours, doors, railings and protected windows keep their pixels, verified on the decoded canvas before JPEG, outside the 1-2 px feather | Geometry hidden by scaffolding |
| No unchecked image is labelled verified | What is drawn inside editable wall; material form and orientation |
| Unknown product IDs never reach a provider | Whether a finish matches the real product (no swatches: never claimed) |

## 6. Trade-offs

- Parallel read: a non-building photo may pay for a GPU read before Gemini rejects it.
- Tight masks can leave scaffolding or unfinished parts visible. That is intended until you authorise completion.
- Klein and Gemini fallbacks take no mask; their results rely on the composite alone.
- BFL documents locked pixels as kept; WaveSpeed does not promise it. The app composite is the guarantee.
- No seed, strength or depth/edge control exists in the FLUX 3.1 API, so none is used.

## 7. Live test proposal (nothing paid happens without your approval)

- 3 photos (open terraces, stilt parking, scaffolding), both backends, 4 ideas + 4 designs each.
- List-price ESTIMATE per photo per backend: $0.36 without retries; with retries up to $0.84 (original), $0.72 (server2).
  The canvas is the billed size (2 MP on WaveSpeed, 1.5 MP on a BFL fallback).
- Cap: **$6** image generation, plus **$1** Gemini to re-score the labelled pictures. Modal GPU time is extra, on your account.
- The cap counts BFL's reported charge. WaveSpeed reports none to this client, so it counts list price: please check the
  WaveSpeed dashboard after the first call (that client is barely tested live). BFL balance checked first; low concurrency,
  because the provider accounts are shared with the original.
- A Fast / Quality / FLUX 3 benchmark is **not** in this cap. It comes later with its own budget if you want it.
- Credentials: server2 reads an allowlist of provider keys from `server/.env` at start; nothing is copied or printed.
  The original is started for comparison with its own temporary data folder and `MONGO_URI` blank.

## 8. Decisions for you

**A. When should ideas appear?** Times are ESTIMATES (read about 42 s median; a FLUX 3.1 call took 12 to 17 s on 4 MP edits;
ideas are now 1k, not measured).

| Option | First idea | Protection |
|---|---|---|
| A1 show at once, labelled "unverified" | about 12-17 s | none until the read arrives |
| **A2 render alongside the read, show after composite and check (recommended)** | about 42-50 s | composite only: the mask did not exist at render time |
| A3 wait for the read, render with the native mask | about 55-65 s | native mask and composite |

Designs and repairs always get the native mask where the provider takes one.

**B. Live tests:** approve the cap in section 7, or offline only for now.

**C. Investigation documents:** if you meant to send write-ups with fixes and guardrails, please send them. The rest can start
without them.

Also: `server2/` shows as untracked to every session on this branch, so a `git add -A` elsewhere would commit it (about 230
files). I can add a local `.git/info/exclude` entry if you want. I have not.
