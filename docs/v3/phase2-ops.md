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
| `MODAL_APP_NAME` | `terucon-facade` | `modal.App(...)` | Configurable app name so isolated test deployments never touch the live app. |
| `MODAL_SCALEDOWN_WINDOW` | `300` | `@app.cls(scaledown_window=...)` | Idle seconds before container shutdown (`2..3600`). |
| `MODAL_MIN_CONTAINERS` | `0` | `@app.cls(min_containers=...)` | Minimum containers kept warm (`>= 0`; replaces older `keep_warm`). |
| `MODAL_MEMORY_SNAPSHOT` | `1` | `@app.cls(enable_memory_snapshot=...)`, `@modal.enter(snap=...)`, `env=...` | `1` by default (takes effect on next deploy). Propagated into container `env` so `@modal.enter(snap=True)` runs before snapshot capture and `PerceptionEngine.to_cuda()` moves CPU-loaded weights to CUDA in `@modal.enter(snap=False)`. |
| `MODAL_GPU_SNAPSHOT` | `0` | `experimental_options={"enable_gpu_snapshot": True}` | `1` enables experimental GPU VRAM snapshots (implies `enable_memory_snapshot=True`). |

Deploy-time settings are read from shell env first, then `backend/.env` / `backend/terucon.env` (without mutating `os.environ` for local commands), so `./deploy.sh` and `modal deploy terucon_backend.py` both honour `.env`. Notice that `_MODAL_CLS_KWARGS["env"]` passes `MODAL_MEMORY_SNAPSHOT` and `MODAL_GPU_SNAPSHOT` into the container runtime so `@modal.enter(snap=...)` sees the same flag inside Modal as during deploy.

### Memory snapshot benchmark (`terucon-snaptest-off` vs `terucon-snaptest-on`)

Tested on `GPU_TYPE=L40S` with the live app's models (`terucon-gpu` secret, `terucon-models` volume) and `MODAL_SCALEDOWN_WINDOW=10`, invoked directly via the Modal Python client (`modal.Cls.from_name(app, "Perception")().analyze.remote(...)`) on read-only bench photo `ennelise-building-927100_1920.jpg` (`1600x1067` work size, static `facts`), waiting for scale-to-zero (`modal container list --app-id ...` empty, `call_seq=1` on distinct `boot_id`) before each cold read:

| Metric | `terucon-snaptest-off` (`snap=0`) | `terucon-snaptest-on` (`snap=1`) | Change |
|---|---:|---:|---:|
| Init / snapshot build (`n=1`) | `370.719 s` (first cold volume sync + `load=299.4 s`) | `38.684 s` (`load=16.874 s` CPU + `to_gpu=2.767 s` + `read=5.837 s`) | — |
| **Cold reads (`n=5`) — wall median** | **`34.339 s`** (`33.081, 33.178, 34.339, 35.318, 63.423`) | **`16.580 s`** (`16.093, 16.323, 16.580, 17.954, 18.313`) | **−51.7%** (`−17.759 s`) |
| **Cold reads (`n=5`) — wall worst** | **`63.423 s`** | **`18.313 s`** | **−71.1%** |
| Cold `load` median (in container) | `18.500 s` | skipped (`0 s`; captured `16.874 s` once) | skipped at restore |
| Cold `to_gpu` median (CUDA move) | `0.000 s` | `3.859 s` (`3.657–4.047 s`) | `+3.859 s` |
| Cold `read` median (`read_photo`) | `5.802 s` | `5.624 s` | `−0.178 s` |
| Cold boot/restore + RPC wait (implied median) | `~10.0 s` | `~7.1 s` | `−2.9 s` |
| **Warm reads (`n=3`) — wall median / worst** | **`11.490 s`** / **`12.783 s`** (`read` med `6.367 s`) | **`8.697 s`** / **`8.710 s`** (`read` med `3.927 s`) | `−24.3%` |

Output verification (`terucon-snaptest-off` vs `terucon-snaptest-on` on `ennelise-building-927100_1920.jpg`):
- `models` loaded & `used`: identical (`oneformer`, `sam`, `moge`, `marigold`; `da3` skipped on missing `omegaconf` in the shared base image).
- `summary` (`floors`, `windows`, `doors`, `width_m`, `height_m`, `scale`, `zone_area_m2`, `glazing_area_m2`, `bands`): `0` differences.
- `labels` (`uint8`) and `building` (`bool`) masks: **100% pixel-identical** (`diff_frac = 0.0`, `max_abs = 0`); `outline` PNG **byte-identical**.
- `u`, `v`, `area`: `np.allclose(..., rtol=1e-3, atol=1e-3)` true (`mae <= 1e-6`).
- `shading` (`Marigold`): stochastic diffusion differs per run (`mae = 0.062`, mean `1.080` vs `1.080`; baseline `off`-vs-`off` variance was `mae = 0.099`).

**Decision (Task A):** **Enabled `MODAL_MEMORY_SNAPSHOT=1` by default** in `backend/terucon_backend.py` and `backend/.env.example` (effective on the next `./deploy.sh` / `modal deploy`, without modifying the live `terucon-facade` deployment). Memory snapshots cut median cold read time by **51.7%** (well above the 30% rule) and worst-case cold read from `63.423 s` to `18.313 s` with matching deterministic masks, geometry, and summaries. Also keep `@modal.concurrent(max_inputs=2, target_inputs=1)` (unless higher concurrency absorption is later preferred), while noting cold start dropped from ~34 s to ~16.6 s.  
*(Benchmark upper-bound L40S spend across initial verification, snapshot re-test, and cleanup: **~$0.66 estimated** at `$0.000542/s`, well under the `$3.00` cap; both `terucon-snaptest-off` and `terucon-snaptest-on` stopped and verified at 0 running tasks.)*

### Cost trade-off (L40S warm containers)
Modal L40S base list pricing (`modal.com/pricing`, checked 2026-12-06) is **$0.000542/s ≈ $1.95/hour** (`$1.9512/hr`, excluding regional multipliers).

| Configuration | Idle cost / month | Cold-start experience | Trade-off |
|---|---:|---|---|
| `MODAL_MIN_CONTAINERS=0`, `scaledown_window=300`, `MODAL_MEMORY_SNAPSHOT=1` (new default) | **$0.00** (only ~$0.163 per isolated 300 s idle tail) | First upload after > 5 min idle restores from snapshot (`~16.6 s` cold median vs `~34.3 s` without snapshots) | Zero fixed hourly bill with >50% faster cold starts; takes effect on next deploy. |
| `MODAL_MIN_CONTAINERS=0`, `MODAL_MEMORY_SNAPSHOT=0`, `scaledown_window=300` | **$0.00** (only ~$0.163 per isolated 300 s idle tail) | Full boot + model load (`~34.3 s` median, partially masked by `warmPerception()`) | Fallback if snapshots are disabled. |
| `MODAL_MIN_CONTAINERS=1`, working hours only (10:00–20:00 IST, 10 h/day × 30 days = 300 h) | **≈ $585/month** (or ≈ $429/month for 22 workdays) | Instant warm GPU for the first concurrent user during business hours | Requires an external schedule/cron (or Modal autoscaler update) to set 1 at 10:00 IST and 0 at 20:00 IST. |
| `MODAL_MIN_CONTAINERS=1`, 24/7 (720 h/month) | **≈ $1,405/month** | Always warm for 1 concurrent user at all hours | Expensive unless traffic runs around the clock. |
| `MODAL_SCALEDOWN_WINDOW=600` (10 min instead of 5 min) | ~$0.325 max idle tail per isolated burst | Container stays alive twice as long between sessions | Cheap way to reduce cold starts during daytime traffic without a fixed `min_containers=1` bill. |

### Load test GPU scaling observation & concurrency proposal
- In the 10-session load test (uploads spread over 5 s), the fake GPU endpoint (configured to match Modal's current `@modal.concurrent(max_inputs=2, target_inputs=1)`) started **10 containers** (`peakConcurrent=10`).
- Slowest simulated GPU read (`photo read: GPU endpoint ...s`): **32.0 s** (`min 27.5 s`, `avg 29.7 s`; total `photo_read_s` including scene facts + `readFloors`: p50 `37.4 s`, p90 `41.1 s`, max `41.1 s`). Note that fake Modal cold start (25 s) and warm read (4 s) in `fake-providers.js` are placeholders pending production measurements (`docs/v3/decisions.md` D0.3).
- **Concurrency proposal for decision:** With memory snapshots cutting cold restore to `~16.6 s` (`to_gpu ~3.9 s`, `read ~5.6 s`), `@modal.concurrent(max_inputs=2, target_inputs=1)` scales cleanly under burst without queueing reads behind `gpu_lock`. If bursts later cause excessive cold boots, changing to `@modal.concurrent(max_inputs=4, target_inputs=2)` would let one warm container absorb a second queued read in `~5–8 s` before scaling out.

---

## Production Deploy Kit (`deploy/`, `.dockerignore`, `docs/v3/deploy-guide.md`)

- `deploy/Dockerfile`: Multi-layer Node 22 (`node:22-slim`, matching `server/package.json` `>=22.5`), `npm ci --omit=dev`, copies `server/src` plus the static site files served by `server/src/site.js`, runs as non-root `node` user, health-checks `GET /health` on port `8000`, and leaves `NODE_ENV` unset in the image so key-less smoke boots succeed while production deploys set `NODE_ENV=production`.
- `.dockerignore`: Excludes `.git`, `.env*` (keeping `.env.example` templates), `server/terucon_data`, `backend/terucon_data`, `bench`, `bench-out`, `node_modules`, and `server/test`.
- `deploy/ecosystem.config.cjs`: Single-process PM2 config (`instances: 1`, `exec_mode: 'fork'`, `TERUCON_INSTANCES: '1'`, `kill_timeout: 20000` matching `server.js` graceful shutdown).
- `deploy/nginx.conf.example`: HTTPS reverse proxy with `client_max_body_size 20m` (above `MAX_PHOTO = 15 MiB` + multipart overhead), `proxy_buffering off` / `proxy_cache off` / `proxy_read_timeout 1000s` on `^/sessions/[^/]+/events$` (above `TERUCON_SSE_MAX_SECONDS=900`), and server-level forwarding headers so `TRUST_PROXY=1` sees real client IPs on every route.
- `docs/v3/deploy-guide.md`: Single-Ubuntu-VM runbook (Mumbai region recommended, Node 22, MongoDB Atlas or local, `server/.env.example` / `backend/.env.example`, Modal deploy, Certbot HTTPS, health checks, logs, updates, rollbacks, and the single-instance rule).
- **Docker check:** `docker build -f deploy/Dockerfile -t terucon-ops-test .` succeeded (`38.2 s`, `31.0 MB` context); starting the container with no keys runs as non-root `uid=1000(node)`, serves `GET /` (`200 text/html`), and answers `GET /health` with `200 {"ok":true,"store":"memory"}`.
