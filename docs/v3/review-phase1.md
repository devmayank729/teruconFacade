# Phase 1 independent review

The independent review covered Phase 1 at `38eb113`, including the prompt hotfix. The numbered findings below record the disposition on `review/phase1`. Line references in findings 4–8 refer to the review baseline.

## High

1. **BFL slot retention and restart handling fixed.** An accepted task that times out keeps its original slot. The caller receives the failure immediately. The broker checks the task in the background until BFL reports Ready, Error or Failed, or 15 minutes have elapsed since the failure. A lost submit acknowledgement without a usable task handle holds the slot for the full 15 minutes. A definitive rejection frees the slot immediately. On startup the BFL lane uses `BFL_MIN_CONCURRENT` for ten minutes, then resumes its normal adaptive limit and wakes queued jobs. These windows bound local accounting. A provider task can outlive either window.

2. **Concurrent budget reservation fixed.** Commit `ce6894b` reserves the estimate before the asynchronous start hook. A failed or declined hook refunds the reservation. Regression tests overlap two $0.06 jobs under a $0.10 cap and verify a declined hook leaves the full allowance available.

3. **Session spend persistence fixed.** MemoryStore and MongoStore now check and increment `spent_usd` on the session record in one atomic operation before the start hook. Missing spend on an existing record starts at zero. A 429 refunds its reservation before the retry. MongoDB retains spend across process restarts. MemoryStore retains it across broker recreation for the lifetime of the in-memory session. Eviction from the broker’s statistics cache no longer resets a stored session’s allowance. The cap still uses estimates, including the assumed `match_input` tier, and excludes Gemini text calls. A crash after reservation can leave the estimate charged.

## Medium

4. **High-priority traffic or a 429 back-off can starve other work** — `server/src/broker.js:189`, `server/src/broker.js:205`, `server/src/broker.js:211`, `server/src/broker.js:138`. A continuous supply of P0/P1 work can keep a final, more-ideas job or HD job waiting until `lane_timeout`. Even with idle slots, a single P0 in back-off blocks all P1+ jobs for its retry delay; this is the specified strict priority, but it is a real availability trade-off. The 1,200 s clock counts accumulated time in the broker waiting list, including 429 back-off, not total time since the user's request: work can first wait in the 512-worker FIFO, and time in stale/start hooks and provider calls is excluded. A hung stale/start hook or a never-settling provider can occupy a slot indefinitely. No aging or cancellation policy was specified, so changing scheduling here would be a product decision.

5. **Fair sharing is conditional, and requeues can jump ahead** — `server/src/broker.js:178`, `server/src/broker.js:181`, `server/src/broker.js:193`. P0/P1 have no session cap; P2+ cap is intentionally lifted when all waiting sessions are capped. Among equal priorities, a previously 429-requeued job wins before comparing the sessions' in-flight counts, so a session already occupying more slots can win over a newcomer. This follows decision D1.2 but does not provide a hard per-session share. The FIFO before the broker can also hide a later P0 behind 512 dispatched jobs (`server/src/runtime.js:47`).

6. **Stale work can still reach providers** — `server/src/broker.js:249`, `server/src/pipeline/finals.js:215`, `server/src/pipeline/render.js:111`, `server/src/pipeline/reel.js:237`. A failed stale lookup logs and runs the job; an HD rerender and lettering check have no broker stale callback. A text-only reel job with `pid` empty does not detect that a photo was subsequently added. A change after the last check cannot cancel an already submitted BFL task. For example, replace a final while its HD rerender waits: the old HD may still be generated and `finals.<variant>.hd_mediakey` updated for the new plan (`server/src/pipeline/finals.js:225`). Correct cancellation and guarded writes need a coordinated stale-state policy; these are not fixed in this review.

7. **429 recovery is traffic-dependent and floors can be too high** — `server/src/broker.js:310`, `server/src/broker.js:343`, `server/src/broker.js:471`. The first 429 of a burst lowers the effective limit to `max(min, inFlight - 1)`; concurrent answers picked under the old limit do not lower it again. After a 60 s hold, each 10 successful completions raises it by one; time alone does not restore it. If another process occupies more than 16 BFL slots, the default floor of 8 can still exceed remaining capacity and continue retrying. There is no global coordination. BFL and Gemini parse numeric `Retry-After` only (`server/src/providers/bfl.js:142`, `server/src/providers/gemini.js:173`); an HTTP-date hint is ignored. The previous numeric-hint truncation and downward jitter were fixed in `0180593`.

8. **`BROKER=0` is not exactly the old code on exceptional paths** — `server/src/runtime.js:90`, `server/src/pipeline/render.js:73`, `server/src/pipeline/reel.js:296`. It bypasses lanes, budgets and broker 429 handling, and restores the default 64 render workers, but in final rendering the status hook now runs inside a provider `try`: a thrown store/status error can be treated as a provider failure and trigger a fallback, whereas it previously propagated. The text-only reel now catches Gemini errors and can use a synthetic draft where the old code propagated the error. It is a useful rollback switch, not a byte-for-byte behavioral rollback.

## Low

9. **Queue-event throttle reset when the queue cleared** — `server/src/runtime.js:104`, `server/src/runtime.js:116`, `server/src/runtime.js:126`. Previously an empty event deleted the watcher, so a new wait for the same session could emit again 50 ms later, exceeding the documented 3 s limit. Fixed in `a29df97` with a regression test: the watcher retains the last-send time through the throttle window and is then removed. Events remain coalesced and ETAs rounded to 5 s.

10. **A late 429 after shutdown used to strand a job** — `server/src/broker.js:321`. Previously `close()` could run while a provider call was in flight; a later `LaneBusy` would requeue it on a closed broker, leaving its promise unresolved and timers behind. Fixed with a regression test in `a1d6a07`.

11. **429 timestamps depended on monitoring to prune** — `server/src/broker.js:303`. Previously the last-hour history was trimmed only by `stats()`, so a long-lived process with repeated 429s and no health/admin reads retained old timestamps indefinitely. Fixed with a regression test in `f231453`. Session statistics and spend maps are bounded to 2,000 and 5,000 entries respectively. Stored session records now supply the cap check described in finding 3.

12. **Exact budget could be rejected by floating-point rounding** — `server/src/broker.js:254`. A $0.10 call followed by a $0.20 call under a $0.30 limit produced a binary sum slightly above the cap and was incorrectly rejected. Fixed with a regression test in `7727255`, allowing a $0.000000001 rounding tolerance.

## Other review notes and validation

- `LaneBusy` requeues a job without consuming a pipeline attempt and rechecks staleness. Other provider failures propagate to the pipeline, which may retry or use a fallback. The BFL slot hold operates independently of that decision.
- `render_queue` reflects jobs waiting in the broker. The upstream FIFO, session caps, reserve, back-off and changing priorities affect ETA accuracy.
- Regressions exercise each terminal BFL status, lost and malformed acknowledgements, transient and hung polls, the 15-minute deadline, definite rejection, and the ten-minute startup transition with queued work. Both store contracts exercise concurrent reservations, refunds and a fresh broker reopening a session.
- Before the fixes, the full server `npm test` run passed 174 tests and skipped the optional live-MongoDB index check. Test servers and provider fakes used loopback.
- After the fixes, the full server `npm test` run passed 186 tests with zero failures and one optional skip. The offline render self-test now creates its session through MemoryStore.
- A separate run against an isolated MongoDB 8.0.38 on loopback passed both the spend-cap restart regression and the optional index check.
