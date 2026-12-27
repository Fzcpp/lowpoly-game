# M802 — Field-mapper follow-ups wave19 (calc/var positions)

Context: M778 (`audit/out/m778-field-mapper/report.md`) closed the
color-mix srgb-linear/nesting/object-currentColor/structured-box-shadow
gaps and left gradient stop positions with `var()`/`calc()` as follow-up
2. Since then air-style M770
(`test/air-style/m770-color-mix-clip-followups.test.mjs`) taught its
`parseColorMix` to accept `calc()`/`clamp()`/`min()`/`max()` percentage
operands. Probing field-mapper against that oracle (this session, pure
Node) found three concrete in-scope gaps; all are fixed here. Scope:
`audit/src/field-mapper/**` + `audit/test/field-mapper/**` only.

## Fixes (【代码实证】)

1. **`evaluateCalc` + color-mix math percentages** (`values.mjs`).
   Field-mapper now carries its own `evaluateCalc` with air-style
   semantics (kind-tracked `+ - * /`, `calc/clamp/min/max`, px/em/rem/
   vw/vh/% bases; duplicated rather than imported because field-mapper
   is a standalone pure module whose only cross-module imports are
   `ir/slots` and the batch param table, and the air-style evaluator
   takes an air-shaped ctx while field-mapper contexts carry
   `fontSizePx`/`rootPx`/`percentBasePx`/`viewport*Px` — both ctx shapes
   are accepted). `parseColorMix` side percentages now go through
   `parseColorMixPercentToken`: bare `N%` literals (incl. exponent
   forms) plus percentage-dimensioned math, exactly matching air-style
   `parseColorMixPercentToken` (incl. its `hasOnlyPercentageMathTerms`
   guard: `calc(30px)`, `calc(30% + 5px)`, `calc(30)`, `calc(-30%)`
   reject). Percent-first order (`calc(30%) red`) and `var()` inside
   calc (resolved via ctx before tokenizing) work. `calc()` inside
   rgb/hsl/hwb/lab/oklch/color() channels rejects in **both** parsers
   and stays rejected — pinned by test, deliberately not "fixed".
2. **Gradient stop `var()`/`calc()` positions** (`gradient-params.mjs`,
   `style-to-slots.mjs`). `parseStopPositionToken` keeps var()/math
   tokens symbolic (`posKind: 'calc'`, `posRaw` preserved on entries and
   frozen stops) and `buildGradientSpecFromParsed` resolves them
   against the gradient-line length (the % base), with em/rem/vw/vh
   terms from ctx bases; resolved entries flow through the existing
   px interpolation/clamp/repeat path unchanged (double-position,
   monotonic clamp, repeating span all pinned). Bare non-px lengths
   (`1em` literal) keep the historical parse-time rejection; bare-number
   math (`calc(30)`) rejects at resolve time. Separately,
   `packLinearGradientRow`/`linearGradientSpec` now thread the caller's
   ctx (resolver-object or `options.ctx`) into the parse step — before,
   they parsed with no ctx so `var()` color stops threw before the
   spec-build ctx could apply — and `compileStyleDelta` forwards its
   `valueCtx` the same way. `parseLengthPx` gains opt-in calc
   evaluation: it evaluates only when the caller supplied an explicit
   resolution base (`percentBasePx`/`fontSizePx`/`rootPx`/viewport…),
   so bare calls keep the historical "requires pre-resolved computed
   px" contract; the one pre-existing assertion that pinned
   calc-throws-with-base was updated to the new contract.
3. **`box-shadow` calc() lengths** (`vec-layout.mjs`). Math tokens
   (`calc/clamp/min/max`) evaluate against ctx bases instead of falling
   through to `parseColor`; bare-number math rejects. Values match
   air-style `parseShadowList` with an equivalent `lengthCtx`
   (e.g. `calc(1em)` → 16 at 16px, `calc(5% + 2px)` → 12 at base 200).
   Percent lengths without a base keep throwing `percentBasePx`
   (air-style returns null without a `lengthCtx`).

Probed and deliberately left as-is: `opacity: calc(50%)` (no air-style
`parseOpacity` oracle; field-mapper keeps throwing), gradient angle
`calc(90deg)` (rejects in both), bare `1em` stop literals (parse-time
rejection preserved), opacity/transform quad surfaces (out of this
mission's focused scope).

## Verification (Node v24.15.0, this worktree)

- `node --test test/field-mapper/*.test.mjs` — **75/75 pass, exit 0**
  (64 before + 11 new `m802-calc-var-positions.test.mjs` tests; the
  updated `parseLengthPx` calc assertion in `style-to-slots.test.mjs`
  included).
- Neighbours sharing the oracle/consumers:
  `test/browser-adapter/*.test.mjs` +
  `test/air-style/m739-color-mix-clip-path.test.mjs` +
  `test/air-style/m770-color-mix-clip-followups.test.mjs` +
  `test/air-render/m700-color-and-text-shadow.test.mjs` +
  `test/transition/*.test.mjs` — **124/124 pass**;
  `test/air-render/*.test.mjs` — **190/190 pass, exit 0**.
- Mutation teeth checked while developing: relaxing the
  percentage-dimension guard (`unit !== '' -> return false` flipped to
  `true`) turned the new M802 reject test red at `calc(30px)`; restored
  and re-verified 75/75.

## Follow-ups (out of scope, for tower to route)

1. air-render `batch.mjs` `parseColor` still has no `color-mix()` branch
   (M749 follow-up 2 / M778 follow-up 1, unchanged).
2. `opacity` (and other numeric-transform surfaces: transform-origin,
   quad lengths) could adopt the same opt-in calc evaluation now that
   `evaluateCalc` exists in-module; needs its own parity decision.
3. `box-shadow` paint consumption (shadow sub-instances / param rows)
   remains the render-plan/air-render side; here only the parse
   contract changed (calc layers now reach `shadowWriter`).

No Chrome/browser run (pure Node parse contracts, matching
M725/M739/M749/M770/M778 evidence layer); no performance claim.
