# Phase 1 production deploy checklist

**Release status (updated 2026-12-06):** the three high-severity findings of the independent review (`docs/v3/review-phase1.md`) are fixed in `ce6894b` and `29bbada`; the budget reservation is committed. One fault in the new slot retention was found when the fixes were merged, and is fixed in `5c32b5f`: a BFL refusal held its slot for 15 minutes. Findings 4–8 remain open product decisions; 9–12 are fixed. `npm test` on `main` with all of it (Phase 5 included): 232 passed, 0 failed, 1 skipped (needs a real MongoDB), of 233. No deploy or production data access was performed.

## Configuration

- [ ] Keep the existing production secrets and provider settings (`SIGNING_KEY`, `ADMIN_TOKEN`, `MONGO_URI`, `BFL_API_KEY`, one Gemini credential option, and deployment-specific proxy, media and CORS settings). Never copy filled secrets into source control or logs.
- [ ] Explicitly set `BROKER=1` for a broker-on release. It already defaults to 1; remove any existing `BROKER=0` override when enabling it. Environment variables supplied by the service manager override `.env`.
- [ ] Start with `BFL_MAX_CONCURRENT=22`, `BFL_MIN_CONCURRENT=8`, `BFL_P0_RESERVE=0`, `GEMINI_MAX_CONCURRENT=16`, `BROKER_SESSION_MAX_INFLIGHT=4`, `BROKER_MAX_WAIT_S=1200`, `SESSION_MAX_USD=3.00`, `GEMINI_IMAGE_USD=0.05`, and `TERUCON_INSTANCES=1`, unless the operator has chosen different values based on the account and desired trade-offs. These are the code defaults; adding them explicitly makes the deployment auditable. `SESSION_MAX_USD=0` disables the guard and `BROKER_MAX_WAIT_S=0` disables that waiting timeout.
- [ ] Remove a stale `TERUCON_RENDER_WORKERS` override so the broker-on default is 512 and broker-off default is 64. A deliberately chosen lower override places a FIFO in front of the priority broker. Leave `BFL_BUSY_WAIT_S` at the established value if present: it still applies to direct calls, including the broker-off rollback and scripts.
- [ ] Confirm BFL account limits and the billing assumptions with the provider independently. The session cap is kept on the session record (`spent_usd`; MongoDB keeps it across restarts). It counts estimates and excludes Gemini text; it is not a billing guarantee. `BFL_MIN_CONCURRENT` must not exceed capacity available to this process if the account is shared.

## Process and restart

- [ ] Run exactly **one** API process using the BFL account: one replica, one worker, no Node cluster or process-manager multi-instance mode. Set `TERUCON_INSTANCES=1`, but verify the actual replica and worker counts: the setting only emits a warning when above one and does not enforce it. Coordinate any other scripts, playgrounds or services sharing the account.
- [ ] Avoid overlapping old and new processes during rollout. Even after the old process exits, BFL may still be running accepted tasks; the new broker does not recover those tasks. If outstanding tasks cannot be confirmed complete, postpone traffic or monitor 429s; no fixed wait proves completion.
- [ ] Expect slower renders for ten minutes after every start: the BFL lane runs at `BFL_MIN_CONCURRENT` (8 by default) and then returns to its normal limit.
- [ ] Confirm persistent Mongo and media are reachable in the deployment's normal operational procedure. Startup marks interrupted generation records and unfinished session work as interrupted/failed rather than replaying it; visitors may need to retry. In-memory store contents, spend included, are lost on restart.

## First hour

- [ ] Watch the authenticated admin overview's queue card and protected `/health?deep=1`: BFL/Gemini in-flight and queued counts by priority, effective limit, busy 429s in the last hour, average wait/run, and priority violations. The admin card shows the BFL lane; detailed health contains both lanes. Compare BFL `http429` with submissions and investigate persistent 429s, queues that only grow, `lane_timeout`, or `session_budget` rejections. A zero priority-violation count does not demonstrate fairness or prevent starvation.
- [ ] Watch server logs for `broker ... start`, `provider busy`, `limit ... -> ...`, `limit back up`, `PRIORITY VIOLATION`, `stale check failed`, `lane_timeout`, `session_budget`, `bfl_timeout`, `bfl_unreachable`, `bfl_unavailable`, and recovery messages. Check successful completions after the hold: the limit rises only after ten successes per step, not automatically after 60 seconds. Escalate sustained 429s or ambiguous submit/poll failures; avoid increasing concurrency to mask them.
- [ ] In the admin generation log, inspect failures, interrupted records, layout drafts, provider fallback, wait and provider times, and `usd_est` per session. Compare estimates with provider billing when available; price and `match_input` assumptions are unverified. In `bfl_stats`, compare `unsplit_s.n` with `queued_s.n` and inspect `reported_cost` if BFL supplies it. Check that queue messages clear on the page and that users receive first ideas, finals and downloads.
- [ ] Keep manual observation lightweight; do not run a load test against production as part of this checklist.

## Rollback

- [ ] For the fastest configuration rollback, set `BROKER=0` in the actual service environment, restart the **single** process without overlap, and verify the broker is off. This restores direct provider calls and the default 64 render workers, but is not exactly the prior code on all error paths; it removes the broker's concurrency control and session cost guard and restores the old BFL busy/fallback behavior. Existing accepted BFL tasks may still be active across the restart.
- [ ] For a code rollback, use the normal release process to revert the appropriate Phase 1 commits in reverse dependency order, review the resulting diff, test it, and deploy it as a new revision. The review fix commits, newest first: `5c32b5f` (refusals), `29bbada`, `ce6894b`, `a29df97`, `7727255`, `f231453`, `a1d6a07` and `0180593`. Reverting only those fixes does **not** remove Phase 1. Preserve the separate prompt hotfix if it is still wanted, and account for any later commits (Phase 5 is on `main` too) when preparing the rollback.

## FLUX 3.1 Image (supported, off; `docs/v3/decisions.md` D9)

FLUX 3.1 Image is in the code and **not** the default. On the prompt we ship it passed 2 of 5 design inputs in Quality and 0 of 5 in Fast (4 were needed): it glazes in balconies, flattens balcony bands and adds guard rails that FLUX 3 does not (D9.4 and D9.5). The release runs on FLUX 3.

- [ ] Leave `BFL_FINAL_PATH` and `BFL_REEL_PATH` unset, or set to `/v1/flux-3-image`. Leave `BFL_IMAGE_MODE` unset: it only matters when the paths name FLUX 3.1.
- [ ] **If you switch FLUX 3.1 on** (both paths `/v1/flux-3.1-image`, then restart the single process without overlap):
  - **Cost.** BFL billed a 4 MP edit at 14 credits ($0.14) in Quality and 5.5 ($0.055) in Fast on 2026-12-06, half the list price (Quality $0.28, Fast $0.11) because of its 50% promotion until **17 December**; FLUX 3 costs $0.10. After the promotion a session (8 ideas and 4 designs) is about $1.46 at list on Quality, against about $0.78 on FLUX 3. The estimate in the generation log (`usd_est`), `SESSION_MAX_USD` and the scripts' caps use list prices; BFL's own cost is logged beside it (`BFL reported cost N` in the server log, `reported_cost` in `/health?deep=1` under `bfl_stats`).
  - **Speed.** BFL rendered a 4 MP edit in 3 to 8 s (a call took 12 to 17 s) against 35 to 47 s (48 to 59 s) on FLUX 3.
  - **Concurrency.** BFL's integration guide says 24 concurrent requests for most endpoints and does not name FLUX 3.1 as an exception, so `BFL_MAX_CONCURRENT=22` stands. Not confirmed with BFL.
  - **Watch** the share of renders showing a glazed-in balcony or open floor, added guard rails or entrances, and a rise in `bfl_rejected` with HTTP 422 (BFL changed the schema: `additionalProperties` is false, `grounding` is a string).
  - **Back to FLUX 3** is the same two settings in reverse; nothing else changes (the FLUX 3 request is unchanged whatever the 3.1 settings, and a test pins it).
- [ ] **Credits.** A 402 (credits used up) ends a render as `bfl_rejected` and the usual fallbacks run (ideas on Klein, designs on Gemini, then a layout draft); nothing in the server polls the balance. Keep an eye on it in the BFL dashboard, or turn on BFL's auto top-up (https://docs.bfl.ai/account_management/credits_billing).
