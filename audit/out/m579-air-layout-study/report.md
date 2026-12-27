# M579 air-layout gap study

Scope read (read-only): `audit/src/air-layout/{index,engine,js-layout}.mjs`
(3,9xx lines) + `audit/test/air-layout/*` (319 pre-existing tests).
Evidence: Node probes P1-P12/Q1-Q6/R1-R12 (`probe.mjs`, `probe2.mjs` in this
dir) before/after each fix, plus the directed suites. No browser/cargo run.

## Confirmed gaps (fixed, localized)

| # | Gap | Before -> after | Fix location | Sev | In scope |
|---|---|---|---|---|---|
| F1 | Non-replaced inline `width` leaked into shrink-to-fit intrinsic size: `inline-block{span{width:999}}` sized 999/800 (P1), inline `%` width likewise; `min/max-width` clamped inline boxes (P4/P5/R12). CSS2 10.3.1: width/min/max do not apply. | 999/flagged -> 50 | `preferredBorderWCore` + `minContentBorderWCore` (skip specW + final clamp for INLINE), `computeInlineItemBorderW`, `layoutElement` width clamp (guarded by `ignoreBoxProps`) | medium | yes |
| F2 | Intrinsic inline sum ran across block boundaries: text-run/block/text gave 120 (spec 60), ib/block/ib gave 130 (spec 70), min-content grid track 120 (P2/P2b/P10). | sum -> widest run | both cores: flush `inlineSum` into `maxBlock` + reset at each `block` token | medium | yes |
| F3 | Percentage widths resolved against the containing block during intrinsic sizing: `50%` block child inside shrink-to-fit gave 400 (P3). CSS Sizing 5.2 cyclic % = auto (already the grid-item rule). | 400 -> 100 | both cores: `pctWidth` treated as auto for specW only; placement resolution unchanged | medium | yes |
| F4 | Inline vertical margin/padding affected line height/placement: marginTop 30 pushed box + inflated line to 67 (P8/R4), paddingTop 30+25 inflated to 67 (P9/R3). CSS2 9.4.2/8.3: no effect on line box (paint only). | 67/offset -> content 12/0 | `layoutInlineRun` (mt/mb=0 for INLINE), `layoutElement` contentY/auto-height/contentH (guarded by `ignoreBoxProps`) | medium | yes |

All four are additive/localized: `ignoreWidth` callers, flex/grid/abs/block
placement and every exported signature are unchanged. Blockified contexts
(flex/grid items, abs/fixed) keep honoring width/min/max (R6-R10 verified).

## Checked, already correct (no change)

| Area | Evidence |
|---|---|
| Percent height, indefinite container -> auto (P6, Q4, flex col) | correct |
| Percent height definite chain root 50% -> child 50% (Q1/R1: 100 -> 50), px definite (R2) | correct (modern definiteness) |
| Percent min-height indefinite in column flex (P11) | correct |
| Flex gaps: gapX between items, gapY between wrapped lines (P12) | correct |
| Grid gaps + percent item width vs area (R9), grid pct intrinsics (existing tests) | correct |
| Inline-block vertical margins (Q2/R5: 27, y=10), inline horizontal margins (Q3) | correct |
| Text-run wrapping: host multi-line anchoring, tall inline-block push-down, fallback wrap, nowrap/pre (existing suite) | correct |

## Not localized / follow-up missions (no code)

| Gap | Why not here | Sev |
|---|---|---|
| Flex/grid items with `display:inline` still honor `width` (blockified per CSS Flex/Grid, but engine has no blockification step; width 999 in flex row R6, grid R8). Needs a blockification pass across flex/grid preparation. | cross-cutting | low |
| Inline box `x/y/w/h` still include horizontal padding/border in `w` (R3 w=60) and vertical padding is dropped from the reported box rather than painting overflow; a faithful inline-box model needs fragmented inline boxes (CSS2 9.4.2 visual overflow), not a clamp tweak. | redesign | low |
| `LayoutBox` is still a single border-box; multi-fragment inline boxes, `vertical-align` beyond flow-top, baseline alignment, and margin collapsing remain engine-level approximations (documented in header). | engine scope | medium |
| Min-content of text = measured full width (no soft-wrap opportunities); intrinsic text sizing needs break-opportunity data from the host measurer. | API | low |

## Directed tests

- New: `audit/test/air-layout/m579-inline-intrinsic.test.mjs` - 18 tests
  (F1-F4 pins, parity, guards, edge, perf guards). 18/18 pass, exit 0.
- Full dir: `node --test test/air-layout/*.test.mjs` - 319 pre-existing +
  18 new = 337 tests, all pass, exit 0 (baseline before fix: 319/319).
- Mutation: reverting the src diff turns the F1/F2/F3/F4 pins red
  (verified locally; see commit notes).

Honest gaps: horizontal padding still counts in inline `w`; vertical padding
paint overflow is not modeled; flex/grid blockification deferred above.
