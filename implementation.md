# Terucon Façade Studio: implementation plan v3

Speed, 10+ users at once, catalogue-led design, realism.

- Written: 4 December 2026
- Target code: `main` at `466ecb9` (the restored working version)
- Owner: AI engineer intern, Terucon India

---

## How to start (for the human)

1. Keep this file at the repo root as `implementation.md`.
2. Open Claude Code (or Codex) in the repo and paste:

```text
Read implementation.md completely, then server/README.md and docs/architecture.md.
Do Phase 0 only. Start in plan mode: list the files you will change or add, the flags, the tests,
and the evidence you will produce for the Phase 0 gate. Wait for my approval before writing code.
When the phase is done, stop and report using the template at the end of implementation.md.
```

3. For each later phase, use the same prompt with the next phase number. Check each gate yourself before starting the next phase.

---

## 0. Rules for Claude Code

**What matters, in order:** quality of the photoreal output, then speed, then cost.

The team is happy with how today's renders look. They come from **FLUX 3 Image (full model) on BFL** (`/v1/flux-3-image`). This plan keeps that model and fixes everything around it.

**How to work**

1. Do one phase at a time, in order. Begin each phase in plan mode and wait for approval.
2. At each gate, stop and report (template at the end). Do not start the next phase on your own.
3. Keep working notes in `docs/v3/`: `baseline.md`, `decisions.md`, `results.md`, `load-*.json`.

**Ground rules**

- **Flags.**
  - Every behaviour change goes behind a setting in `server/src/config.js` (`DEFAULTS`).
  - The old behaviour stays reachable until its gate passes.
  - A default flips only after the gate, in its own small commit.
- **The model stays.**
  - Do not change the model for customer-visible images.
  - `BFL_REEL_PATH` and `BFL_FINAL_PATH` stay `/v1/flux-3-image` unless the user approves a change after a blind comparison.
- **No paid calls in tests.**
  - Tests use fake HTTP providers; follow the pattern in `server/test/e2e-providers.test.js`.
  - Paid runs happen only from scripts that take `--yes` and stop at a dollar cap.
- **BFL limit.**
  - Never try to get around BFL's concurrency limit with extra accounts or key rotation. BFL's API service terms forbid circumventing rate limits.
  - The user asks BFL support for a higher limit; you make `BFL_MAX_CONCURRENT` follow it.
- **Stores.** Both stores must keep working: `MemoryStore` (tests, local) and `MongoStore` (production).
- **Code style.**
  - Keep the existing style: a short comment above each function, small pure functions with tests.
  - Keep the log line shapes, such as `render %s attempt %d ...` and `BFL %s ...`. The README's grep patterns depend on them.
- **Test suite.**
  - Keep `cd server && npm test` green.
  - If a test encodes old behaviour you are deliberately changing, update it and say why in the commit message.
- **Frontend.** The frontend is one file (`index.html`). Change it only where a phase says so, and keep each change small.
- **Never commit:** `server/.env`, API keys, customer photos, `server/terucon_data/`, `bench-out/`.
- **Git.** Ask before any git command that rewrites history or deletes files.
- **Verify, don't guess.** For any external API parameter (BFL, Gemini, Modal, diffusers), check the provider's current docs and write what you found, with the link and the date, in `docs/v3/decisions.md`.

---

## 1. Goals and how they are measured

| Goal | Measured by | Target |
|---|---|---|
| Quality at least as good as today | Blind side-by-side on 20 photos, judged by the user and a Terucon designer | New version wins or ties on ≥ 80% of pairs. No published image with invented floors, balconies or openings. |
| Ten users at once | Load test (Phase 0 harness): 10 sessions upload within 5 s, answer the brief, start finals, ask for "More ideas" once | 0 renders fail with `bfl_busy`. Every session gets 4 ideas and 4 finals. |
| Fast first image | Upload → first `reel_ready` | Under 10 sessions: at most one render time + 10 s slower than the single-user time |
| No rate-limit storms | BFL 429 answers ÷ BFL submissions | ≤ 1% |
| Designs follow the customer and the catalogue | Spec audit over 50 generated briefs | All products come from the catalogue. None from a system the customer excluded. Only the selected floors and zones change. |
| Cost under control | Estimated $ per session, in the generation log | Logged per session, with a hard cap (`SESSION_MAX_USD`) |

---

## 2. What the current code does, and why it's slow

### Flow today

1. **Upload:** `POST /sessions/:sid/photo` (`server/src/app.js`) does three things:
   - stores the photo and dispatches the `photo` job (`pipeline/photo.js` → `analyze.js`: Gemini scene facts, then the Modal GPU read via `PERCEPTION_URL`, then floors);
   - calls `ensureReel()` (`pipeline/reel.js`), which plans 4 ideas (`design.js → planReel`) and dispatches 4 `reel` jobs at once;
   - each reel job calls `renderReelFromPhoto()`: BFL `/v1/flux-3-image` at `1k` with the photo only. On any error it falls back to `/v1/flux-3-image-klein`, then Gemini.
2. **Brief done:** `PATCH /sessions/:sid/brief` with `start_finals` → `queueFinalsLocked()` (`pipeline/finals.js`).
   - It plans 4 finals (`design.js → planFinals`) and dispatches 4 `final` jobs.
   - Each final runs `renderOnPhoto()` (`pipeline/render.js`) on a ~4 MP canvas (`FINAL_RESOLUTION=2k`, sent as `match_input`).
   - Each final is aligned (`ncc`), composited inside the scope (`vision/tasks.js → finishRender`) and checked for new lettering.
   - Up to 3 attempts run one after another: BFL, then BFL with a stricter prompt, then Gemini.
3. **HD:** `hdJob` reuses the full-size final when it exists. Otherwise it re-renders on BFL.

### Root causes

1. **No shared limit in front of BFL.**
   - `Runtime.renders` (`runtime.js`) runs up to 64 render jobs at once (`TERUCON_RENDER_WORKERS`), and each calls BFL directly.
   - BFL allows **24 active tasks per account** and answers HTTP 429 above that.
   - `BFL.generate()` (`providers/bfl.js`) then sleeps and retries for up to `BFL_BUSY_WAIT_S` (90 s), and finally fails with `bfl_busy`.
   - That failure pushes reel ideas onto Klein or Gemini (a different look) and finals onto their next attempt.
   - 10 sessions × (4 ideas + 4 finals) = 80 tasks against 24 slots, so most of the time goes to waiting, and some renders fail.
2. **No priorities.**
   - The 64-slot `renders` queue is first in, first out.
   - One session's fourth final competes equally with another session's first idea.
3. **Products are text only.**
   - All 33 seeded products in `catalogue.js` have `img_key: ''`.
   - `MAX_SWATCHES = 2` (`pipeline/common.js`), and reel renders send no swatch at all.
   - FLUX invents the texture from a name and a hex code.
4. **The customer's chosen systems are only partly enforced.**
   - In `solveVariant()` (`design.js`), `brief.systems` is a hard filter only for the base slot, and only in strict mode.
   - For ground and accent slots, and for every reel idea (`soft=true`), it's just a score (+1.4 / −0.8).
   - So materials the customer didn't ask for can appear.
5. **Fixed style presets.**
   - Every building gets the same four presets (`STYLE_PRESETS`: modern, contemporary, minimalist, premium).
   - Each slot takes the top candidate from a scoring function that never looks at the photo.
6. **Prompts invite invention.**
   - `compileReelPhotoPrompt()` (`prompts.js`) asks for "a complete, professionally designed facade renovation".
   - Reel images have no checks at all.
   - Finals check alignment and lettering, but not added floors, balconies or windows.
7. **The edge feather spills outside the scope.** `softAlpha()` (`vision/render.js`) blurs the zone mask both ways, so a thin band just outside the selected area also takes generated pixels.

---

## 3. Target flow

```text
upload ─► photo job (Gemini facts ► Modal GPU read ► floors)                 [jobs queue, unchanged]
   │
   └─► plan 4 ideas: requirements ► valid catalogue candidates ► art director (1 Gemini call, optional)
            │
            ▼
       4 reel jobs ─┐
                    │
brief done ─► plan 4 finals (same planning steps) ─► 4 final jobs ─┐
                                                                    ▼
                         RenderBroker (one per API process)
                         lanes: bfl ≤ 22 in flight · gemini ≤ 16 · (modal, Phase 7)
                         priority: first idea ► other ideas & retries ► finals ► more ideas ► HD
                         fair across sessions · HTTP 429 = requeue, never a failure · cost cap per session
                                                                    │
                         provider call: photo + real product swatches + short prompt
                                                                    ▼
                         align ► composite inside the scope (edge feathered inward only)
                         ► check: alignment, lettering, added structure
                                                                    ▼
                         publish the moment it passes (reel_ready / final_ready)
```

---

## 4. Decisions in this plan

Change these in `docs/v3/decisions.md` if the user says otherwise.

1. **Renderer.** FLUX 3 Image (full) on BFL stays the renderer for ideas and finals.
2. **Overflow.**
   - There is no overflow provider by default. When BFL is full, jobs wait in our own ordered queue, which keeps the look consistent.
   - Gemini stays a fallback for provider failures only, as today.
3. **Self-hosted Klein on Modal.**
   - This is Phase 7, off by default, and starts only after a licence answer and a blind comparison.
   - Phase 1 builds the provider/lane interface it will plug into, with automatic fallback to BFL.
4. **One set of four designs.** Merging ideas and finals into one set is Phase 6, off by default (`FLOW=classic`).
5. **One API process.** The broker's limit is per process. Running more than one API process later means moving the lane counters to Redis. Don't build that now.

---

## Phase 0: Baseline, safety net, load harness

**Goal:** measure before changing anything, and build the fake-BFL load test that later gates use. No behaviour change.

### Tasks

1. **Branch.** Create `v3/perf-design` from `main` (466ecb9) and tag `v2-baseline`.
2. **Tests.** Run `cd server && npm test` and record the result in `docs/v3/baseline.md`.
3. **Generation-log report.** Write `server/scripts/genlog-report.mjs`.
   - It reads records through `rt.store.listGenerations()`, which works with Mongo and memory, for a date range.
   - Per kind (`reel`, `final`, `hd`), it prints: count, status mix, p50/p90 of `wait_s` and `total_s`, provider seconds per model (from `calls[]`), and outcome counts (`bfl_busy`, `geometry_drift`, `lettering`, `gemini_empty`, …).
   - Run it on production data if the user gives read access to `MONGO_URI`. Otherwise note why not.
4. **BFL counters.**
   - Add counters to `BFL`: submissions, 429s, 5xx, seconds until accepted, seconds queued at BFL, seconds rendering.
   - Show them read-only in the admin-protected part of `/health?deep=1`.
5. **Fake providers for load tests:** `server/test/helpers/fake-providers.js`.
   - **BFL behaviour:** enforces an account limit of **24 active tasks**. A task is active from submit until its result is `Ready`. A submit while 24 are active → `429` with `retry-after: 1`.
   - **Latency:** set per endpoint and resolution (defaults: full 1k 12 ± 4 s, full 2k 25 ± 8 s, Klein 1k 4 ± 1 s), scaled by `TIME_SCALE` (e.g. 0.05) so tests run fast.
   - **Output:** returns the first reference lightly modified, like the existing e2e fake, so the vision steps run for real.
   - **Other fakes:** also fakes Gemini (scene facts, lettering/edit check, the Phase 4 art director) and the Modal `/analyze` endpoint, reusing the shapes in `e2e-providers.test.js`.
6. **Load test:** `server/scripts/loadtest.mjs --sessions 10`.
   - It starts the app in-process with `MemoryStore` and the fake providers.
   - Each simulated session:
     1. creates a session;
     2. PATCHes purpose and budget;
     3. uploads a fixture photo (start times spread over 0–5 s);
     4. waits for `photo_read`;
     5. PATCHes the rest of the brief with `start_finals: true`;
     6. asks for "More ideas" once.
   - It records per session: time to first `reel_ready`, to all 4 ideas, to all 4 `final_ready`; failures; 429 count.
   - It prints a table and writes JSON to `docs/v3/load-<date>-<label>.json`.
7. **Baseline run.** Run the load test on the unchanged code at 1, 5 and 10 sessions and record the numbers. This reproduces the rate-limit problem in the lab.

### Gate

- `docs/v3/baseline.md` holds:
  - the unit test result;
  - the generation-log numbers (or why they're missing);
  - load-test numbers at 1/5/10 sessions that show today's failures and waits.
- The only change in `server/src/` is the BFL counters.

---

## Phase 1: RenderBroker, one fair priority queue in front of every provider

**Goal:** with 10 sessions, no render fails or loops on 429s, and every user's first idea is served first.

### 1.1 New module `server/src/broker.js`

```js
// One per API process. A lane is a provider account; its limit matches that account's concurrency limit.
export class RenderBroker {
  constructor({ lanes }) {}                 // { bfl: { limit: 22, min: 8 }, gemini: { limit: 16, min: 4 } }
  /** Run fn(signal) when its lane has a free slot; resolves or rejects with fn's result. */
  run(opts, fn) {}                          // opts: { lane, sid, priority, kind, item, stale = () => false, estUsd = 0 }
  /** This session's waiting jobs: [{ kind, item, ahead, etaS }]. */
  position(sid) {}
  /** Per lane: limit, effectiveLimit, inFlight, queued by priority, 429s (last hour), avg wait, avg run. */
  stats() {}
}
/** Thrown by a provider adapter when the provider answered "too many requests". */
export class LaneBusy extends Error { constructor(retryAfterS = 1) { super('lane busy'); this.retryAfterS = retryAfterS; } }
```

#### Priorities (lower runs first)

| P | Job | Set in |
|---|---|---|
| 0 | First idea of a session (reel round 1, first in order); the first final when the session has no reel | `reel.js`, `finals.js` |
| 1 | Other ideas of round 1; every retry attempt, so a retry doesn't go to the back of the line | `reel.js`, `render.js` |
| 2 | Finals | `finals.js` |
| 3 | "More ideas" rounds | `reel.js` |
| 4 | HD re-render | `finals.js` |
| 9 | Bench and maintenance scripts | scripts |

#### Rules

- **Ordering.** While a P0 job is waiting, no job of a higher number starts. Inside one priority, run the session with the fewest jobs in flight first; on a tie, the job that has waited longest.
- **Per-session cap.** `BROKER_SESSION_MAX_INFLIGHT` (default 4) applies to P ≥ 2, so one session can't hold every slot.
- **Stale jobs.** Before starting a queued job, call `opts.stale()`. If it returns true, reject with `{ stale: true }` without calling the provider; callers already handle a changed plan.
- **429 = requeue.**
  - The adapter throws `LaneBusy(retryAfterS)`.
  - The broker puts the job back at the head of its priority and waits `retryAfterS` (at least 1 s, jittered).
  - It lowers the lane's effective limit to `max(min, inFlight − 1)` for 60 s, because something else is using the account (the admin playground, a script, a second process). After every 10 successes it raises the limit by 1, up to `limit`.
  - A 429 is never a failed attempt.
- **Hold the slot for the whole provider call.** BFL counts a task as active until its result is ready.
- **Cost cap.**
  - When a job starts, its `estUsd` is added to the session's total.
  - If that would pass `SESSION_MAX_USD`, reject with code `session_budget`.
  - The caller treats that like "no provider" (a failed idea, or the labelled layout draft) and logs it.
- **ETA.** Keep a moving average of run time per lane and kind: `etaS = ceil((ahead + 1) / effectiveLimit) × avgRun`.
- **Process scope.**
  - The limit is per process. If a new setting `TERUCON_INSTANCES` is above 1, log an error at start: "the render limit is per process: run one API process, or move the lane counters to Redis".
  - Don't build Redis now.

### 1.2 Wire it in

- **`runtime.js`**
  - Create `this.broker` from settings: `BFL_MAX_CONCURRENT` (default 22), `BFL_MIN_CONCURRENT` (8), `GEMINI_MAX_CONCURRENT` (16).
  - Raise `TERUCON_RENDER_WORKERS` default from 64 to 512. Render jobs now spend their time waiting inside the broker, which orders them; the old 64-slot first-in-first-out queue would otherwise decide the order first.
- **`providers/bfl.js`**
  - Add an option `busyMode`. Through the broker (`busyMode: 'throw'`), a 429 throws `LaneBusy` at once instead of sleeping in its own loop.
  - Keep the short retries for 5xx and connect errors, and the 422 field-drop logic.
  - Direct callers (selftest, scripts) keep today's behaviour.
  - If BFL's submit response carries a cost field, log it with the job.
- **`providers/gemini.js`**
  - Run `editImage`, the lettering/edit check, `sceneFacts` and (Phase 4) the art director through the `gemini` lane.
  - On 429 / `RESOURCE_EXHAUSTED`, throw `LaneBusy`.
- **`pipeline/reel.js → renderReelFromPhoto()`**
  - Run each provider call through the broker: P0 for the first item of round 1, P1 for the rest of round 1, P3 for later rounds.
  - Set `stale = () => !photoCurrent(session, pid)`; read the session fresh.
  - Move on to Klein or Gemini only after a provider error that isn't a busy answer. Busy answers no longer reach this code.
- **`pipeline/render.js → renderOnPhoto()`**
  - Provider calls go through the broker. Attempt 0 uses the caller's priority; later attempts use P1.
  - `stale` uses the existing plan-hash check (the `hook`).
- **`pipeline/finals.js`**
  - Finals use P2, or P0 for the first final when the session has no reel items.
  - The HD re-render in `renderHd()` uses P4.
- **New `server/src/pricing.js`**
  - Price per image by path and tier, from BFL's price list:
    - FLUX 3 Image: 1k $0.048 · 1.5k $0.07 · 2k $0.10
    - Klein: 1k $0.009 · 1.5k $0.011 · 2k $0.014
  - Requests with `match_input` are billed at the smallest tier with at least as many pixels.
  - Re-check https://bfl.ai/pricing before coding and put the check date in a comment.
  - Used for `estUsd` and the generation log.
- **`genlog.js`**
  - Each call records `broker_wait_s` and `provider_s` separately.
  - Each record gets `usd_est`.

### 1.3 Queue position on the page

- Add an event `render_queue` to `EVENT_NAMES`: `{ items: [{ kind, item, ahead, eta_s }] }`. Emit it for a session when its waiting jobs move, at most once every 3 s.
- `index.html`: where an idea or design card shows its spinner, show "In line · about N s" from this event. Nothing else changes.

### 1.4 Admin and health

`/health?deep=1` (admin part) and the admin overview show `broker.stats()`: in flight, queued per priority, effective limit, 429s in the last hour, average wait.

### 1.5 Tests

- **Unit tests** (`test/broker.test.js`):
  - P0 blocks higher numbers;
  - fairness by in-flight count;
  - per-session cap;
  - `stale()` drops a job without calling `fn`;
  - `LaneBusy` requeues, then lowers and recovers the limit;
  - the cost cap rejects;
  - position/ETA math.
- **Integration test:** e2e-style; the fake answers 429 several times, and the job still completes with no `bfl_busy`.
- **Load test:** at 10 and 20 sessions.

### Gate

Run `server/scripts/loadtest.mjs` at **10 and 20 sessions**, at **both latency settings**: the standard fake render times, and `--bfl-latency-scale 2.5`. The 2.5 setting is the **main** one, because `docs/architecture.md` puts real renders at 30-100 s. That makes four runs, all at `TIME_SCALE=1`, each with the broker on. Every run must show:

- all sessions complete (4 ideas, 4 more ideas, 4 finals);
- 0 `bfl_busy`, and 0 ideas moved to Klein or Gemini because BFL was busy;
- BFL 429s ≤ 1% of submissions;
- no P1+ job started while a P0 job was waiting (checked in the log, and by the broker's own violation counter);
- at **10 sessions**, first-idea p90 at most one render time + 10 s above the 1-session run at the same setting. "One render time" is the fake's mean full-model 1k render time at that setting: 12 s at the standard setting, 30 s at 2.5. At **20 sessions** there is no first-idea limit: the run has to finish without failures (its first-idea times are still recorded).

Also record **429s per session** (the broker counts them per session; the load test prints and saves them).

- **Tests:** `npm test` is green.
- **Flag:** `BROKER=1` is on by default after the gate; `BROKER=0` restores today's direct calls.

---

## Phase 2: Remove the other waits

**Goal:** cut time that isn't the model generating.

### 2.1 Catalogue and swatch cache

- `rt.catalogue()` reads the store every 30 s today. Instead:
  - load it at start;
  - reload it after `PUT /admin/catalogue` and `POST /admin/swatch/:pid`;
  - keep a 5-minute safety refresh.
- Add `rt.swatch(pid)`: an in-memory LRU cache (default 64 entries) of each product's reference JPEG at 1024 px on the long side.
  - It's built once from `img_key` with `sharp`, warmed at start and after admin uploads.
  - `render.js` and `reel.js` use it instead of calling `rt.media.get(p.img_key)` on every render.

### 2.2 Vision worker pool

- Log queue wait and run time for every `rt.vision.run(task)`: `prepareRender`, `finishRender`, `draftRender`, `estimate`, `readFloors`.
- If `finishRender` waits on average more than 1 s for a worker in the 10-session load test:
  - raise `TERUCON_VISION_THREADS` (the README says each busy worker uses 450–700 MB);
  - write the recommended value for the production machine in `decisions.md`.

### 2.3 Photo read on the Modal GPU

- Keep `warmPerception()`. Measure cold and warm read times from the logs.
- In `backend/terucon_backend.py`, make these Modal options settable from `.env`, keeping today's values as defaults:
  - the scale-down window (`scaledown_window=300` today);
  - a minimum number of warm containers (0 today);
  - container memory snapshots to cut model-load time.
- Check Modal's current docs for the exact parameter names; do not guess.
- A warm L40S costs about $0.000542/s (≈ $1.95/hour), so leave the minimum at 0 by default and write the trade-off in `decisions.md` for the user (for example, 1 container from 10:00 to 20:00 IST).
- In the load test, record how many containers start for 10 uploads within 5 s and how long the slowest read takes. The current setting is `@modal.concurrent(max_inputs=2, target_inputs=1)`. Propose a value.

### 2.4 Retry policy

- Busy answers are never attempts (Phase 1).
- In `renderOnPhoto()`, the Gemini attempt runs only after a provider failure (error, timeout, moderation), not after a failed check. A failed check needs the stricter BFL prompt (`firm=1`), not a different model. Flag: `FINAL_GEMINI_AFTER_CHECK_FAIL=0`.
- Reel: fall back to Klein only after a provider error. Flag: `REEL_KLEIN_FALLBACK=1`.

### 2.5 Show each image the moment it's ready

`reel_ready` and `final_ready` are already sent per image. Check that `index.html` shows each card as its event arrives and never waits for all four. Fix it if it does.

### Gate

- Compared with the Phase 1 numbers, the 10-session load test shows a lower median time to first idea and to all finals. Record both.
- `finishRender` worker wait averages under 1 s.
- Renders no longer read the catalogue or swatches from the store; prove it with a store-call counter in the test.

---

## Phase 3: Real products in every render

**Goal:** the model sees the actual Terucon product, not a hex code.

### 3.1 Swatch data

- The admin swatch upload already exists (`POST /admin/swatch/:pid`). On upload, also:
  - store a reference copy (1024 px long side, JPEG quality 90, sRGB, EXIF stripped);
  - record `img_w` and `img_h`.
- New optional product fields in the catalogue, all backward compatible:

| Field | Meaning |
|---|---|
| `img_key` | flat swatch photo (exists) |
| `installed_img_key` | photo of the product on a building |
| `module_mm` | panel size, `[w, h]` |
| `repeat_mm` | pattern repeat |
| `gloss` | `matte` / `satin` / `gloss` / `metallic` |
| `grain` | `vertical` / `horizontal` / `none` |

- `publicCatalogue()` and the admin catalogue editor pass the new fields through.
- Admin panel: add a "Missing swatches" list (products with no `img_key`) so Terucon knows what to photograph.

### 3.2 Use them

- **Cap.** `common.js`: read `MAX_SWATCHES` from a new setting `MAX_SWATCH_REFS` (default 4). FLUX 3 takes up to 10 images; image 1 is the photo.
- **Finals.** `render.js` collects swatches for base, ground, accent and glass (in that order, without duplicates) up to the cap.
- **Reel.** `renderReelFromPhoto()` sends `[photo, ...swatches]` instead of the photo alone.
- **Prompt rows.**
  - When a product has a swatch, its row says "as in image N" and drops the hex code.
  - Without a swatch, keep today's text and hex, and log `swatch_missing` with the product id.
- **No codes in prompts.** Keep product codes and brand names out of prompts; models tend to print them as text.

### 3.3 Tests

- Prompt snapshot tests, with and without swatches.
- The reference count never exceeds the cap.
- The no-swatch path is unchanged.

### Gate

- With fake swatches, every reel and final request carries the expected references (the fake BFL records the counts), and the prompts point at the right image numbers.
- **Real check** (needs the user's go-ahead, about $2): 5 photos × 2 designs, before/after, side by side in `docs/v3/results.md`.

---

## Phase 4: Design brain v2 (customer requirements + catalogue + an art director)

**Goal:** four designs that suit this building and this customer. They use only catalogue products the customer allows, and change only the elements the customer asked for.

### 4.1 Requirements: new `server/src/requirements.js`

`requirementsFrom(brief, photoSummary, cat)` returns:

```js
{
  allowedSystems,  // keys from brief.systems when the customer picked any; else the niche's systems with weight >= 0.5
  glazing,         // 'replace' | 'keep' | 'none', from brief.existing_windows, brief.glass, brief.systems
  slots,           // slots that may change: subset of ['base', 'ground', 'accent'], from brief.scope and brief.makeover
  tier,            // budgetTier(brief)
  niche, avoid, looks, colours, notes,  // from the brief, as today
  liked, disliked, // products from reel reactions (designContext already collects likes / nots)
  keep,            // plain-language list of what must not change: other floors, kept windows, neighbours, street
}
```

**Rules**

- When the customer picked systems, products from other systems are not allowed in **any** slot. Today this applies only to the base slot in strict mode. Glass is the exception, allowed only when glazing is in scope. Flag: `STRICT_SYSTEMS=1`.
- `makeover: 'accent'` means only the accent slot changes.
- When the selected floors exclude the ground floor, there is no ground slot (today's `groundIn` logic stays).
- "Use this design" (`adopted`) is an explicit customer pick and always wins.

**Tests:** cover every brief shape in `test/golden/design.json`, plus edge cases (no systems picked, glass only, accent only, upper floors only).

### 4.2 Candidates (in `design.js`)

- New `candidatePool(brief, cat, ctx, req)`.
  - For each slot key in `VARIANTS`, it calls `solveVariant(v, brief, cat, ctx, taken, 6, soft, move)` with the requirement filter applied inside `allowed()`.
  - It drops any candidate that breaks a rule:
    - more than 3 materials;
    - more than one bold pattern (fins, battens, baguettes and perforated screens count as patterns);
    - a product tier above the budget tier;
    - a product from a disallowed system.
- `planFinals()` and `planReel()` keep their signatures. They take each slot's design from this pool, through the art director (4.3) when it's on, or the top score as today when it's off.

### 4.3 Art director: one Gemini call

- New `rt.gemini.pickDesigns({ photo, facts, requirements, pool })` in `providers/gemini.js`, run through the broker's `gemini` lane.
- **Inputs**
  - The customer's photo at 1024 px.
  - Photo facts when the read is done: building type, floors, width, existing materials, open bays. For reel round 1, which starts before the read, send just the photo.
  - The requirements.
  - The pool per slot, as rows: `{ id, move_label, summary, materials: [{ where, product_name, system, finish, colour_name }] }`. Use short ids such as `m3`.
- **Prompt** (keep it short and factual):

```text
You are a senior façade designer at Terucon. Image 1 is the customer's building.
For each slot, choose one design from that slot's candidates. Never invent products or materials.
Choose what suits this building: its proportions (tall narrow fronts suit vertical rhythm, long low
fronts suit horizontal lines), its use, its surroundings, the customer's budget, likes and dislikes.
The four choices must look clearly different from each other.
For each choice give a title of at most 4 words and a reason of at most 20 words that a customer understands.
Customer requirements:
{requirements as short lines}
Photo facts:
{facts as short lines, or "not read yet"}
Candidates by slot:
{JSON}
```

- **Response schema:** `{ picks: { modern: { id, title, why }, contemporary: {…}, minimalist: {…}, premium: {…} } }`. Make `id` an `enum` of that slot's candidate ids, so the model can't return an unknown id. Check how Gemini's `responseSchema` expresses enums before writing it.
- **Validation in code.** Every id exists, the picks are distinct, and all 4.2 rules still hold. Otherwise use the solver's top pick for that slot.
- **Speed.**
  - Timeout `ART_DIRECTOR_TIMEOUT_S` (default 4). On a timeout or error, use the solver's picks and log `art_director_fallback`.
  - Cache by a hash of `(photo_id, requirements, pool ids)`.
- **Output.**
  - `title` and `why` go into the spec (`spec.title`, `spec.why`) and into the design summary in the generation log.
  - `index.html` shows `title` and `why` on each card when present, and today's label otherwise.
- **Flags.** `ART_DIRECTOR=1`, `ART_DIRECTOR_REEL=1`. Measure how much time the call adds before the first idea; switch the reel one off if the user finds it too slow.

### 4.4 Prompts change only what was asked

- `reelRows()` and `finalRows()` (`prompts.js`) include rows only for the requirement slots and the glazing mode.
- Add one line built from `requirements.keep`: "Keep exactly as in image 1: …".
- No change to which model renders.

### 4.5 Tests

- Unit tests:
  - requirements;
  - pool filters;
  - art-director validation, with a fake Gemini that returns unknown ids, duplicates and timeouts;
  - prompt snapshots per brief type.
- A spec audit as a test: `server/test/spec-audit.test.js`.
  - Generate 50 briefs, varying purpose, systems, budget, scope and makeover.
  - Plan the reel and the finals for each.
  - Assert that every product is in the catalogue, from an allowed system and within the budget tier, and that prompts mention only in-scope elements.

### Gate

- The spec audit passes 100%.
- The user and a Terucon designer review the four designs (specs and renders) for 10 real photos and rate "suits the building" higher than the baseline on most of them.
- The time added before the first idea with `ART_DIRECTOR_REEL=1` is recorded and the user accepts it.

---

## Phase 5: Realism and no invented geometry

### 5.1 Prompt v3

Flag `PROMPT_VERSION=v3`; `v2` is today's text.

- **Reel.** Replace "a complete, professionally designed facade renovation" with:

  > Re-clad only the parts listed below with the products shown. Keep the building's shape, its floors, and every window, door and balcony exactly where they are.

  Keep the scaffolding/debris removal line, the realism line and the rules line.
- **Finals.** Make the same change to the opening sentence, and keep the scope wording as it is.
- **Reference names.** In both, refer to references by position ("image 1", "image 2"), as BFL's editing guide does.
- **Log it.** Store `prompt_version` in the generation log.

### 5.2 One check call, covering lettering and structure

- Replace `newLettering()` with `checkEdit(photo, final, allowedChanges)`. It's still one Gemini call, as today, and returns:

```json
{ "new_text": false, "added_floors_or_balconies": false, "added_or_moved_openings": false,
  "changed_outside_area": false, "looks_photographic": 4 }
```

- **Finals** (`render.js`): the hard reasons become `geometry_drift`, `lettering` and `structure_added` (added floors or balconies, or added/moved openings). `looks_photographic` is logged only.
- **Reel ideas** (unchecked today): run the same check, behind the flag `REEL_CHECK=1`.
  - On a hard fail, retry once through the broker at P1 with the stricter prompt.
  - If that also fails, mark the idea failed; the page already handles `reel_failed`.
  - Never show an image with invented structure.

### 5.3 Lock with an inward-only edge

- In `vision/render.js softAlpha()`, erode the zone mask by the feather radius before blurring, so alpha is exactly 0 outside the zone. Flag: `ALPHA_INWARD=1`.
- Test: after `blend()`, no pixel outside the zone differs from the photo.

### 5.4 Blind comparison script

`server/scripts/compare.mjs` (paid; needs `--yes`; stops at `BENCH_MAX_USD`, default $5):

- renders the same 10 photos × 2 designs with two configurations, for example `PROMPT_VERSION=v2` vs `v3`;
- writes a shuffled side-by-side HTML page with the labels hidden;
- saves the user's votes to JSON in `docs/v3/`.

### Gate

- v3 wins or ties on ≥ 80% of pairs in the user's blind vote.
- None of the published images in the comparison set has `structure_added`.
- Tests are green.
- Then make `PROMPT_VERSION=v3`, `REEL_CHECK=1` and `ALPHA_INWARD=1` the defaults.

---

## Phase 6 (optional): one set of four instead of ideas + finals

Off by default (`FLOW=classic`). Plan the frontend part with the user before starting.

With `FLOW=single_set`:

- At upload, plan the 4 finals (not reel ideas) from the brief answered so far, and render them right away at `FINAL_RESOLUTION`: P0 for the first, P1 for the rest.
- The page asks the scope questions (which floors and zones, which systems) on the upload step, so the first render already knows them.
- Later answers re-plan. Only designs whose plan hash changed re-render; `queueFinalsLocked()` already works this way.
- "More ideas" keeps working as today.

**Why:** it halves paid renders per session (8 → 4) and the load on BFL. Today a session costs about 4 × $0.048 + 4 × $0.10 ≈ $0.59 before retries; this makes it ≈ $0.40.

### Gate

- The user approves the flow on a staging link.
- The 10-session load test passes.
- Cost per session in the generation log drops by about half.

---

## Phase 7 (optional): self-hosted Klein on Modal, with automatic BFL fallback

**Start only after the user confirms both:**

1. **The licence.**
   - BFL's Klein page says running Klein in a commercial product needs a commercial licence.
   - The community licence allows free commercial use only below $5M annual revenue.
2. **The quality.** A blind comparison (`compare.mjs`) shows Klein ideas are acceptable next to full-model ideas.
   - Run it with Klein through BFL's `/v1/flux-3-image-klein` first. That's the same checkpoint, so no hosting work is needed to test it.

**Build**

- **Modal app:** `backend/klein_modal.py`, separate from the photo reader.
  - Weights live in a Modal Volume; the Hugging Face token is a Modal secret.
  - `@modal.enter` loads the pipeline once.
  - Endpoint: `POST /edit { prompt, images: [base64], megapixels, seed }` → JPEG, guarded by a proxy token like the photo reader.
- **Serving.** Follow the current official serving recipe for `black-forest-labs/flux-3-image-klein` (diffusers, SGLang or vLLM-Omni). Check class and parameter names in those docs; do not guess.
- **GPU.** Set it with `KLEIN_GPU`, default H100.
  - Klein's published timing is about 3.9 s for a 1024 px edit with one reference on an H100, and Modal bills an H100 at $0.001097/s, so ≈ $0.004 per 1K edit.
  - Measure L40S too, and write both results in `decisions.md`.
- **Node adapter:** `providers/modalKlein.js`, with the same interface as `BFL.generate()`. Add a broker lane `modal` whose limit equals the maximum container count.
- **Routing:** `REEL_PROVIDERS=modal-klein,bfl-full,bfl-klein,gemini`.
  - If the Modal endpoint is unhealthy, or the `modal` lane's queue wait passes `MODAL_MAX_WAIT_S` (default 8), the job moves to the next provider, so users never see an interruption.
  - With no Modal URL set, routing is exactly today's.

**Show the user before enabling**

- One GPU renders one image at a time: 40 ideas back to back take about 155 s on one H100.
- So ten users at once need several warm containers.
- One H100 kept warm 10 hours a day costs about $1,185 a month.
- BFL's Klein API costs $0.009 per 1K image, with no fixed cost.

### Gate

The user signs off on the licence, the blind comparison, and a cost estimate based on real traffic.

---

## Phase 8: Release check

- Load test at 10 and 20 sessions, with every default on.
- One staging run with real providers: 5 people upload at the same time (budget cap set). Compare the generation-log report against the baseline.
- Blind quality review (`compare.mjs`) on 20 photos: v2 baseline vs v3.
- Update `server/README.md` (new settings, broker, scripts) and `docs/architecture.md`.

### Gate

All targets in section 1 are met, and the user signs off.

---

## Reference

### New and changed settings (`server/src/config.js` → `DEFAULTS`)

| Setting | Default | Phase | Meaning |
|---|---|---|---|
| `BROKER` | `1` after gate | 1 | `0` = call providers directly, as today |
| `BFL_MAX_CONCURRENT` | `22` | 1 | BFL account limit minus 2; raise it when BFL raises the limit |
| `BFL_MIN_CONCURRENT` | `8` | 1 | Floor when 429s lower the limit |
| `GEMINI_MAX_CONCURRENT` | `16` | 1 | Gemini lane limit |
| `BROKER_SESSION_MAX_INFLIGHT` | `4` | 1 | Per-session cap for priorities ≥ 2 |
| `SESSION_MAX_USD` | `3.00` | 1 | Runaway guard per session (today's normal session ≈ $0.59 plus retries and more ideas) |
| `TERUCON_RENDER_WORKERS` | `512` (was 64) | 1 | Orchestration only; the broker limits provider calls |
| `TERUCON_INSTANCES` | `1` | 1 | Warns when the per-process limit is unsafe |
| `MAX_SWATCH_REFS` | `4` | 3 | Product references per render (FLUX takes up to 10 images in total) |
| `FINAL_GEMINI_AFTER_CHECK_FAIL` | `0` | 2 | Gemini attempt only after provider failures |
| `REEL_KLEIN_FALLBACK` | `1` | 2 | Klein only after a provider error |
| `STRICT_SYSTEMS` | `1` | 4 | Customer's systems are a hard filter in every slot |
| `ART_DIRECTOR` / `ART_DIRECTOR_REEL` | `1` / `1` | 4 | Gemini picks among valid candidates |
| `ART_DIRECTOR_TIMEOUT_S` | `4` | 4 | Fall back to the solver after this |
| `PROMPT_VERSION` | `v3` after gate | 5 | `v2` = today's prompts |
| `REEL_CHECK` | `1` after gate | 5 | Check reel ideas for text and invented structure |
| `ALPHA_INWARD` | `1` after gate | 5 | Generated pixels never pass the scope edge |
| `BENCH_MAX_USD` | `5` | 5 | Stops paid scripts |
| `FLOW` | `classic` | 6 | `single_set` = one set of four designs at upload |
| `REEL_PROVIDERS`, `MODAL_KLEIN_URL`, `MODAL_MAX_WAIT_S`, `KLEIN_GPU` | today's order / empty / `8` / `H100` | 7 | Self-hosted Klein routing |

### File map

| File | Change | Phase |
|---|---|---|
| `server/src/broker.js` | new: lanes, priorities, fairness, 429 requeue, cost cap, stats | 1 |
| `server/src/pricing.js` | new: per-image prices | 1 |
| `server/src/runtime.js` | create the broker; render workers to 512; catalogue and swatch caches | 1, 2 |
| `server/src/providers/bfl.js` | `busyMode: 'throw'`, counters, cost logging | 0, 1 |
| `server/src/providers/gemini.js` | lane, `LaneBusy`, `pickDesigns()`, `checkEdit()` | 1, 4, 5 |
| `server/src/pipeline/reel.js` | broker priorities, swatches, fallback rule, reel check | 1, 2, 3, 5 |
| `server/src/pipeline/render.js` | broker, retry policy, swatches, structure reason | 1, 2, 3, 5 |
| `server/src/pipeline/finals.js` | priorities, HD at P4, art director in planning | 1, 4 |
| `server/src/pipeline/common.js` | `MAX_SWATCHES` from settings | 3 |
| `server/src/requirements.js` | new | 4 |
| `server/src/design.js` | requirement filter, `candidatePool()`, plan from pool | 4 |
| `server/src/prompts.js` | in-scope rows, keep line, v3 wording, image numbers | 3, 4, 5 |
| `server/src/vision/render.js` | inward-only `softAlpha()` | 5 |
| `server/src/genlog.js` | `broker_wait_s`, `provider_s`, `usd_est`, `prompt_version` | 1, 5 |
| `server/src/config.js` | settings above; `render_queue` event | all |
| `server/src/app.js` and admin | stats in health and admin; missing-swatch list | 1, 3 |
| `index.html` | queue position text; card title and reason; (Phase 6 flow) | 1, 4, 6 |
| `backend/terucon_backend.py` | Modal options from `.env` | 2 |
| `backend/klein_modal.py`, `server/src/providers/modalKlein.js` | new, optional | 7 |
| `server/scripts/genlog-report.mjs`, `loadtest.mjs`, `compare.mjs` | new | 0, 5 |
| `server/test/helpers/fake-providers.js`, `broker.test.js`, `spec-audit.test.js` | new | 0, 1, 4 |

### What the user provides

1. Approval of each phase plan, and a check of each gate.
2. An email to BFL support asking for a higher concurrency limit (ask for 60). Tell Claude Code the new number.
3. Read access to production generation records (`MONGO_URI` read-only), or an export, for the baseline.
4. 20 test photos: finished and under-construction buildings, straight-on and corner views, narrow shopfronts and full fronts, some with trees, poles or scaffolding in front. Put them in a gitignored folder, `bench/photos/`.
5. Swatch photos, uploaded through the admin swatch upload:
   - flat sample, even light, camera square to it, at least 2000 px;
   - plus Terucon's real product list with panel sizes.
6. A Terucon designer's time for the Phase 4, 5 and 8 reviews.
7. Budget approval for the paid scripts: about $2 (Phase 3), up to $5 (Phase 5), about $10 (Phase 8).
8. A decision on keeping a Modal GPU warm during working hours (Phase 2).
9. For Phase 7 only: the licence answer (revenue under $5M, or a quote from BFL).
10. Confirmation that production runs one API process.

### Sources checked (December 2026)

- BFL rate limit (24 active tasks, HTTP 429): https://docs.bfl.ai/quick_start/generating_images and https://docs.bfl.ai/api_integration/integration_guidelines
- Raising the BFL limit: https://help.bfl.ai/articles/2598016542-what-is-the-concurrency-limit-for-the-api
- BFL API terms on rate limits: https://bfl.ai/legal/flux-api-service-terms
- BFL prices: https://bfl.ai/pricing?category=flux+tools and https://docs.bfl.ai/quick_start/pricing
- BFL editing guide (images by position, no mask): https://docs.bfl.ai/guides/prompting_editing_overview
- Klein licence: https://bfl.ai/models/flux-3-image-klein
- Klein timing on an H100: https://magica.com/news/black-forest-labs-flux-3-image-klein-open-weights
- Modal GPU prices: https://modal.com/pricing

### Report template at each gate

```text
Phase N: done | blocked
Changed:        <files and one line each>
Flags added:    <names and defaults>
Tests:          npm test → <passed>/<total>
Gate evidence:  <numbers, log lines, files in docs/v3/>
Cost spent:     <$ on paid scripts, if any>
Open questions: <what you need from the user>
```
