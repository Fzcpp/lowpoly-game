# M826 — Air composite follow-ups wave20 (from M797/M769/M765/M746)

Scope (worktree `wt-826` only): `audit/src/air-composite/**`, `audit/test/air-composite/**`,
`audit/out/m826-air-composite/**`. Prior reports read: M797 (`ecc0755c`, wave19:
scroll forwarding, algorithm trim, zero-circle, radii dims, opacity clamp),
M769 (`1a45fe7e`/`24087e0f`: polygon/shape masks, scroll-shifted masks, elliptical
inset corners, per-item oversize degrade), M765 (`a89b68b6`/`68b392ce`: segment-aware
snapshot/present, legacy composite surface), M746 (`1f516d3c`: live-canvas snapshot
flush/provenance). Baseline at entry: `node --test test/air-composite/*.test.mjs`
= **243/243 pass, exit 0**. Pure Node only (mock GL, no Chrome). Every gap below
was reproduced with a probe before editing.

## Confirmed gaps and dispositions

| # | Area | Gap (pre-fix) | Sev | Disposition |
|---|------|---------------|-----|-------------|
| G1 | Ctx blur-control forwarding (M769/M797 scroll lineage) | `pass.composite(ctx)` merged scroll/viewport/source keys from ctx but never `tintColor`/`earlyRelease`/`levels`/`algorithm`; `createCompositePipeline` forwarded them only via per-call opts (`BACKDROP_FORWARD_KEYS`). Probe: `composite({ctx tint [255,0,0,0.5], earlyRelease:true, levels:5, algorithm:'gaussian'})` reached the executor as `[0,0,0,0]`/`false`/`2`/`'kawase'` on both layers, while `apply(..., {call tint})` and pipeline per-call opts worked. Same family as the M797 G1 scroll gap, for the remaining ctx fields. | Medium (ctx hosts silently lose tint/early-release/chain choice) | FIXED: `composite()` merges the four keys from ctx (`backdrop-blur-pass.mjs`, explicit call opts keep precedence); pipeline `runBackdrop` copies rawCtx fields into `backdropCtx` only when the call opt is absent (`composite-pipeline.mjs`). |
| G2 | Snapshot present ctx forwarding | `snapshot().present(ctx, opts)` merged only viewport/backdropItems/backdropBlurs/phase from the present ctx, so ctx-level `tintColor`/`levels`/`algorithm`/`targetViewport`/origins/`sourceBounds`/`scroll*`/`clipRect` never reached `apply()`. Probe: present-ctx tint/levels/algorithm arrived as defaults while present-opts values worked. | Low–Medium (segment present tint/chain silently defaulted) | FIXED: `presentSegment` merges those keys from `presentCtx` when the present-opt is absent (`backdrop-blur-pass.mjs`); `earlyRelease` stays forced `false` so the snapshot texture outlives the present pass. |
| G3 | Filter opacity option (M718 follow-up, deferred twice) | `buildFilterState` folded the `opacity` option with `clamp01(Number(x) \|\| 0)`: `opacity: NaN`/`null`/`'garbage'` all produced `alpha: 0` (silently blanked filter) while `filterMatrixFor`/descriptor/step alpha already failed closed. M718 explicitly deferred this options-level fold. Probe: `buildFilterState('brightness(2)', {opacity: NaN}).alpha === 0`. | Medium (garbage opacity blanks the filter instead of failing) | FIXED: missing (`undefined`/`null`) opacity defaults to 1; present non-finite/non-numeric throws `RangeError` (`filters.mjs`); finite out-of-range still clamps. |
| G4 | Public matrix helper | `multiplyColorMatrices` read entries unvalidated: NaN/short/null inputs returned an all-NaN (or crashed with an opaque destructure read) matrix instead of the structured `TypeError`/`RangeError` every sibling (`composeFilterMatrices`, `applyFilterMatrix`, `buildFilterMatrix`) already raises via `finiteStepArray`. | Low (NaN matrix downstream / opaque crash) | FIXED: both operands validated with the shared `finiteStepArray(…, 9, …)` before multiplying (`filters.mjs`); finite behaviour byte-identical. |
| G5 | Reference composite null/non-finite parity (M797 G5 remainder) | `computeBackdropComposite` used `(Number(x) \|\| 0)` per channel: explicit `opacity: null` composited at 0 (default is 1), and NaN bg/tint/coverage channels silently became 0 while the shader path (and `runBackdropPass` opacity check) treat present non-finite as a caller bug. Probe: `opacity:null → [0,0,0,0]`, `bg:[NaN,…] → [0,0,0,1]`. | Low (reference disagrees with shader for null/garbage) | FIXED: missing (`undefined`/`null`) coverage/opacity default to 1, missing tint/bg channels default to 0 (documented), present non-finite throws `RangeError` (`blur.mjs`). Finite behaviour unchanged. |
| G6 | `runBackdropPass` null opacity | Explicit `opacity: null` passed the `!== undefined` check, `Number(null) === 0` is finite, so the composite uploaded `u_opacity = 0` — a silent blank instead of the documented default 1 that `computeBackdropComposite` (post-G5), `itemOpacity`, and `beginGroup` all use. | Low (null blanks the backdrop) | FIXED: `undefined`/`null` keep the default of 1 (`blur.mjs`); present non-finite still throws. |

## Investigated — no code change

- **`premultiplied:false` + `opacity < 1` double-scale** (M693 follow-up #1, carried
  through M706/M718): the group fragment scales premultiplied-stored RGB by
  `u_opacity`, and `premultiplied:false` groups are documented/pinned to normalize
  to premultiplied layer-FBO contents with premult-over composite
  (`group-layer.test.mjs` "composite stays premult-over"). Fixing it needs a
  per-group fragment contract change — programme-level, left as the standing
  follow-up, unchanged.
- **Opacity-0 backdrop items still run the full blur chain** (M693 follow-up #3):
  output is correct (`k<=0` discard); skipping early would alter
  `appliedCount`/`skippedCount` accounting — perf-only, untouched.
- **M650 F-A/F-B/F-C** (interior stencil ownership, shader CSS blend modes,
  backdrop cache/lifecycle policy): design missions, untouched.
- **`applyFilterMatrix` explicit `alpha: null` → 0**: `readMetaAlpha` treats an
  explicit null as "use descriptor alpha" only via `!== undefined`, so null
  reaches `Number(null) === 0`. Left as-is: no in-repo caller passes null alpha,
  and changing the explicit-vs-meta precedence is a contract decision. Noted here
  for the next wave.
- **`multiplyAffine2D` non-finite/short inputs**: pure math helper whose callers
  (`beginGroup` via `normalizeMatrix2D`) already fail closed; same disposition
  as M718. Untouched.
- **`normalizeTintColor` non-finite RGB → 0**, **flat polygon point arrays**,
  **inset zero-size rects**: dispositions carried from M797, unchanged.

## Verification (pure Node, worktree `audit/`)

- New tests: `test/air-composite/m826-gaps.test.mjs` — **7 tests** (G1 pass +
  pipeline ctx forwarding with call-opt precedence; G2 snapshot-present ctx
  forwarding with `earlyRelease` forced off; G3 filter opacity option; G4
  `multiplyColorMatrices` validation; G5 reference-composite null defaults +
  non-finite rejection; G6 `runBackdropPass` null opacity).
- Mutation check: with the four source files stashed back to the pre-fix tree,
  the new file fails (ctx-forwarding assertions see `[0,0,0,0]`/`false`/`2`,
  null-opacity assertions see `0` instead of `1`); restored afterwards and
  re-verified green.
- Directed suite: `node --test "test/air-composite/*.test.mjs"` =
  **250/250 pass, exit 0** (243 baseline + 7 new).
- External caller regression: `node --test "test/air-runtime/*.test.mjs"
  "test/air-assembly/*.test.mjs"` = **684/684 pass, exit 0**.
- Hygiene: `git diff --check` clean, LF endings verified (0 CR in touched
  files), zero `node:` imports in `src/air-composite/` (hygiene test passes),
  no new loops over items/passes (O(1) forwarding/validation only), signatures
  backward compatible (additive forwarding + stricter validation only).
- Real WebGL2 pixel behaviour of the ctx-forwarded tint/chain remains
  【未证实待验】 (no browser launched per mission rules; mock-GL uniform/draw
  records only).
