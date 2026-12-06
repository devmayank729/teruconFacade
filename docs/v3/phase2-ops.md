# Phase 2 Ops Notes (2.2 Vision Pool & 2.3 Modal GPU)

Branch: `v3/phase2-ops` (from `main` `27a45b0`)
Date: 2026-12-06

---

## Phase 2.2: Vision worker pool (`server/src/vision/pool.js`)

### Change
- `VisionPool` now records queue wait and execution time (`performance.now()`) for every task (`readFloors`, `prepareRender`, `finishRender`, `draftRender`, `estimate`, and all other pool/inline tasks) and emits an `INFO` log line per completion:
  `vision <task>: wait=<N>s run=<N>s[ [failed]] (queued=<N>, busy=<N>/<N>)`
- `pool.stats` keeps `{ workers, busy, queued }` and adds a per-task `tasks` summary (`count`, `failed`, `wait_avg_s`, `wait_max_s`, `run_avg_s`, `run_max_s`).

### 10-session load test (`loadtest.mjs --sessions 10 --no-write`)

Run on `TIME_SCALE=1`, `2` vision threads, loopback fake providers (`--bfl-latency-scale 1`), 10 sessions uploading over 5 s, answering the brief, requesting "More ideas" once, and rendering 4 finals each (10/10 sessions complete, 0 failures, event-loop delay p99 12.6 ms / max 38.2 ms):

| Vision task | Calls | Wait avg | Wait p90 | Wait max | Run avg | Run p90 | Run max |
|---|---:|---:|---:|---:|---:|---:|---:|
| `readFloors` | 10 | 2.421 s | 4.209 s | 4.597 s | 1.259 s | 1.315 s | 1.334 s |
| `prepareRender` | 40 | 3.869 s | 5.615 s | 6.620 s | 0.342 s | 0.523 s | 0.787 s |
| `finishRender` | 40 | 0.038 s | 0.000 s | 0.851 s | 1.210 s | 1.375 s | 2.110 s |
| `estimate` | 10 | 3.646 s | 5.287 s | 5.422 s | 1.279 s | 1.397 s | 1.854 s |
| `draftRender` | 0 | — | — | — | — | — | — |

`draftRender` did not execute because all 40 finals succeeded on fake BFL without falling back to layout drafts.

### `TERUCON_VISION_THREADS` recommendation
- **`finishRender` averaged `0.038 s` queue wait** (well under the `> 1 s` trigger), because BFL render completions are staggered over time.
- **Default stays `TERUCON_VISION_THREADS=2`** (~0.9–1.4 GB RAM at 450–700 MB per busy worker), which satisfies the Phase 2.2 `< 1 s` `finishRender` wait target without raising baseline memory.
- **Optional burst tuning:** `prepareRender` (3.869 s avg wait), `estimate` (3.646 s), and `readFloors` (2.421 s) queue in bursts when all 10 sessions finish photo reads or start finals together. On a production host with >= 4 CPU cores and >= 8 GB RAM (at least ~3 GB spare for vision threads), setting `TERUCON_VISION_THREADS=4` (~1.8–2.8 GB worker RAM) roughly halves those burst waits; on a 2–4 GB host, keep `2`.

---

## Phase 2.3: Modal GPU configuration & cost trade-off (`backend/terucon_backend.py`)

### Modal SDK parameter verification (checked 2026-12-06)
Checked against Modal's current docs (`modal.com/docs/reference/modal.App`, `modal.com/docs/guide/cold-start`, `modal.com/docs/guide/memory-snapshot`) and Modal Python SDK `1.6.4`:

| Env setting | Default | Modal parameter | Notes |
|---|---|---|---|
| `MODAL_SCALEDOWN_WINDOW` | `300` | `@app.cls(scaledown_window=...)` | Idle seconds before container shutdown (`2..3600`). |
| `MODAL_MIN_CONTAINERS` | `0` | `@app.cls(min_containers=...)` | Minimum containers kept warm (`>= 0`; replaces older `keep_warm`). |
| `MODAL_MEMORY_SNAPSHOT` | `0` | `@app.cls(enable_memory_snapshot=...)`, `@modal.enter(snap=...)` | `1` enables CPU memory snapshot. `PerceptionEngine.to_cuda()` moves CPU-loaded weights to CUDA in `@modal.enter(snap=False)`. |
| `MODAL_GPU_SNAPSHOT` | `0` | `experimental_options={"enable_gpu_snapshot": True}` | `1` enables experimental GPU VRAM snapshots (implies `enable_memory_snapshot=True`). |

Deploy-time settings are read from shell env first, then `backend/.env` / `backend/terucon.env` (without mutating `os.environ` for local commands), so `./deploy.sh` and `modal deploy terucon_backend.py` both honour `.env`.

### Cost trade-off (L40S warm containers)
Modal L40S base list pricing (`modal.com/pricing`, checked 2026-12-06) is **$0.000542/s ≈ $1.95/hour** (`$1.9512/hr`, excluding regional multipliers).

| Configuration | Idle cost / month | Cold-start experience | Trade-off |
|---|---:|---|---|
| `MODAL_MIN_CONTAINERS=0`, `scaledown_window=300` (default) | **$0.00** (only ~$0.163 per isolated 300 s idle tail) | First upload after > 5 min idle pays cold start (partially masked by `warmPerception()` pings during brief steps) | Lowest cost; best for low or intermittent traffic. |
| `MODAL_MIN_CONTAINERS=0`, `MODAL_MEMORY_SNAPSHOT=1` (or `MODAL_GPU_SNAPSHOT=1`) | **$0.00** idle | Restores pre-initialized container state from snapshot (faster than full model load from volume) | Cuts cold starts with no fixed hourly bill; requires a staging deploy check first (especially `MODAL_GPU_SNAPSHOT=1`, which is an experimental alpha feature). |
| `MODAL_MIN_CONTAINERS=1`, working hours only (10:00–20:00 IST, 10 h/day × 30 days = 300 h) | **≈ $585/month** (or ≈ $429/month for 22 workdays) | Instant warm GPU for the first concurrent user during business hours | Requires an external schedule/cron (or Modal autoscaler update) to set 1 at 10:00 IST and 0 at 20:00 IST. |
| `MODAL_MIN_CONTAINERS=1`, 24/7 (720 h/month) | **≈ $1,405/month** | Always warm for 1 concurrent user at all hours | Expensive unless traffic runs around the clock. |
| `MODAL_SCALEDOWN_WINDOW=600` (10 min instead of 5 min) | ~$0.325 max idle tail per isolated burst | Container stays alive twice as long between sessions | Cheap way to reduce cold starts during daytime traffic without a fixed `min_containers=1` bill. |

### Load test GPU scaling observation & concurrency proposal
- In the 10-session load test (uploads spread over 5 s), the fake GPU endpoint (configured to match Modal's current `@modal.concurrent(max_inputs=2, target_inputs=1)`) started **10 containers** (`peakConcurrent=10`).
- Slowest simulated GPU read (`photo read: GPU endpoint ...s`): **32.0 s** (`min 27.5 s`, `avg 29.7 s`; total `photo_read_s` including scene facts + `readFloors`: p50 `37.4 s`, p90 `41.1 s`, max `41.1 s`). Note that fake Modal cold start (25 s) and warm read (4 s) in `fake-providers.js` are placeholders pending production measurements (`docs/v3/decisions.md` D0.3).
- **Concurrency proposal for decision:** Because inference in `perception_app` is serialized behind `gpu_lock` (~4 s warm read vs ~25+ s cold boot), `target_inputs=1` causes any concurrent upload to trigger a full ~25+ s cold boot instead of waiting ~4 s on a warm container.
  - **If cold start remains >> warm read time (snapshots off):** consider `@modal.concurrent(max_inputs=4, target_inputs=2)` so 1 warm container absorbs a second read in ~4–8 s before scaling out, reducing cold boots and GPU container churn.
  - **If snapshots reduce cold start to < ~4 s:** keep `@modal.concurrent(max_inputs=2, target_inputs=1)` so parallel reads don't queue behind `gpu_lock`.
