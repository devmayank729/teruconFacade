# Phase 2.1, 3 and 2.4 notes

- The catalogue and up to `SWATCH_CACHE_SIZE` normalized 1024-pixel JPEG references (64 by default) are warmed at startup, after admin writes, and on a five-minute refresh. Original source bytes are not retained. A cache miss reads the image from storage once, normalizes it and adds it to the LRU; an evicted reference can therefore cause a later storage read. A failed refresh preserves the last catalogue; a failed initial read caches the default.
- Uploads produce a 1024-pixel, quality-90 JPEG with image dimensions; optional product metadata passes through the catalogue API. The admin overview lists products missing swatches and warns about names containing their product ID or digits. There is no product form in the admin panel.
- Photo-based reel and final renders select base, ground, accent and glass references in order, deduplicate products, and cap them at `MAX_SWATCH_REFS` (at most nine, leaving room for the building image). Rows identify the image number. Missing swatches are logged.
- `FINAL_GEMINI_AFTER_CHECK_FAIL=0` prevents a check failure from selecting Gemini; `=1` retains the former retry ladder. `REEL_KLEIN_FALLBACK` controls the Klein fallback after a provider failure.
- No paid calls were made. The real-image quality gate was not attempted.

## Verification and scope

The fake-provider HTTP gate verifies reference count, order and image numbers on reel and final requests. The HTTP upload test verifies normalization, stored dimensions and the warmed reference. Product names and `design.js` remain unchanged. The real-image quality gate has not been attempted; no paid calls were made.

On 2026-12-06 the fake-provider reference gate and the HTTP upload test passed on loopback. One full `npm test` run completed with 244 tests: 243 passed, none failed and one live MongoDB test skipped. The suite used a clean environment and a temporary loopback-only connection guard.

## Review decisions

- Catalogue writes reject blank names and names containing any product ID, case-insensitively. A final guard removes IDs from generated prompt text for legacy or malformed catalogue data, with one `prompt_id_stripped` log per render across retries and checks. Visitor-provided lines are deliberately untouched, including any IDs the visitor types.
- For floor scope, selection uses the resolved render scope and omits the ground slot when ground is excluded, before deduplication and the reference cap. Other slot and glazing selection follows the existing prompt rows.
- Both prompt versions explain sample numbering when swatch rows exist. A photo mapping is stated only when a row actually refers to `ref_image_0`. The old no-swatch v2 snapshots remain unchanged; the swatch case gains the requested bridge.
- Missing swatches are logged once per product per process and not logged or read when references are disabled. Products beyond the cap are not checked for missing photos during that render.
- Admin writes invalidate cached swatches before the write and use a strict refresh afterwards. A failed refresh returns 503, explicitly says the write was saved, and disables swatch lookups until a successful refresh; this avoids restoring a stale key. Concurrent older refreshes cannot reinstall invalidated data. Upload keys use 128-bit random suffixes.
- Merge local `main` into the phase branch and retain its v3 open-terrace and railing wording. No push or merge into main.

Post-review verification: after merging local `main`, the full `npm test` run passed 251 of 252 tests with no failures; the one skipped test requires live MongoDB. The focused prompt, cache and fake-provider checks passed 18 tests, and the focused HTTP admin checks passed three tests. The full run used a clean environment and a temporary loopback-only connection guard; no real provider or internet calls were made.
