# Phase 2.1, 3 and 2.4 notes

Work was prepared in the isolated `/private/tmp/tf-phase3-codex` clone because the sandbox does not allow writes to the requested `tf-phase3` worktree or its Git metadata. The clone's `v3/phase3` starts at the requested worktree's `27a45b0`. No push or merge was made.

- Catalogue and swatch sources are warmed at startup, after admin writes, and on a five-minute refresh. Normalized references use an LRU limited by `SWATCH_CACHE_SIZE`; original source bytes stay in memory after eviction so rendering never reads swatch storage. This trades memory proportional to the catalogue's total swatch size for avoiding storage reads. A failed refresh preserves the last catalogue; a failed first read caches the default.
- Uploads produce a 1024-pixel, quality-90 JPEG with image dimensions; optional product metadata passes through the catalogue API. The admin panel lists products missing swatches.
- Photo-based reel and final renders select base, ground, accent and glass references in order, deduplicate products, and cap them at `MAX_SWATCH_REFS` (at most nine, leaving room for the building image). Rows identify the image number. Missing swatches are logged.
- `FINAL_GEMINI_AFTER_CHECK_FAIL=0` prevents a check failure from selecting Gemini; `=1` retains the former retry ladder. `REEL_KLEIN_FALLBACK` controls the Klein fallback after a provider failure.
- No paid calls were made. The real-image quality gate was not attempted.

## Verification and outstanding decisions

The in-process tests cover the reference order and cap, prompt row snapshots, no-swatch v2 snapshots, render-time store counters, LRU eviction, failed initial catalogue read, and both retry settings. The fake HTTP BFL records the reference count for each accepted request, but this sandbox rejects binding `127.0.0.1` with `EPERM`, so its HTTP gate and the HTTP-dependent parts of the full suite cannot run here. The single full-suite attempt was interrupted after it stopped progressing: its partial report showed 65 passing, 42 failing and 22 cancelled; the observed setup failures were loopback EPERM and consequent cleanup errors.

The catalogue can store arbitrary product names. The existing `design.js` design-move wording inserts these names and colours into prompts outside the product rows, and no-swatch rows also preserve the old names exactly. Consequently a catalogue product name containing a brand or product code can still enter a prompt. Enforcing the prohibition for arbitrary catalogue values requires a decision about changing the design-move wording and/or the no-swatch snapshot, both outside this lane's prompt constraints.

The existing public catalogue endpoint passes optional metadata and the admin API round-trips it, but a dedicated admin catalogue editor was not found in this checkout. The main `index.html` is outside this lane, so its editing interface was not changed.
