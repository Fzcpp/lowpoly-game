# M581 air-input gap study — research report

Scope reviewed: `audit/src/air-input/**` (bridge, hit-test, transform, geometry,
focus) plus read-only callers (`air-web-boot/boot.mjs`, `air-web-boot/layout.mjs`,
`air-web-boot/doc-sync.mjs`, `air-vnode/events.mjs`, `air-vnode/nodes.mjs`,
`air-runtime/render-plan.mjs`, `air-style/resolver.mjs`, `air-platform/browser-host.mjs`).
Baseline directed tests: `node --test test/air-input/*.test.mjs` = 130 pass / 0 fail.

## Fixed in this mission (localized, additive)

### F1 — Doc-level transform side-table fallback (geometry bridge)
- Gap: places that resolve `TRANSFORM_REF` need side tables, but
  `hitTestDocument` / the bridge only read tables from explicit options.
  Probe P3 confirmed `doc._transformSideTables` was ignored.
- Fix: when no explicit tables are supplied, read `doc._transformSideTables`
  (object, or function returning one in the bridge). Explicit options keep
  priority; throwing providers stay isolated. Files: `hit-test.mjs`,
  `bridge.mjs` (`resolveSideTables`).
- Severity: medium (boot wiring gap). In-scope: yes. Tests: m581-gaps ×3.

### F2 — Zero `getBoundingClientRect()` stub falls through to layout provider
- Gap: `defaultGetLayoutOf` returned the node's zero-area gBCR stub before
  consulting `doc._layoutProvider`, so a stubbed node could never hit even
  when the provider had a real box (probe P8).
- Fix: a zero-area gBCR result now falls through to the provider; a real
  provider box wins, otherwise the zero box is returned unchanged.
  `_layoutRect()` (air-vnode geometry entry) still short-circuits first.
  File: `hit-test.mjs` (`defaultGetLayoutOf`).
- Severity: low-medium. In-scope: yes. Tests: zero-stub fallthrough + inert case.

### F3 — `focusout`/`focusin` bubbling pairs for bridge and external focus changes
- Gap: bridge focus changes emitted only non-bubbling `blur`/`focus`
  (`bridge.mjs` `dispatchFocusEvent`); air-vnode `node.focus()/blur()` likewise
  emit no bubbling pair (probe P4), so ancestor `focusin`/`focusout`
  delegation (and `:focus-within`-adjacent listeners) never fired.
- Fix: every bridge focus change now emits its bubbling pair after the
  non-bubbling event (guarded against re-entrant re-focus). External
  `focus()`/`blur()` observed at the doc capture observer are queued and
  flushed from a one-time target listener registered during capture, so
  order stays `blur → focusout`, `focus → focusin` synchronously, exactly
  once (depth guard + disposed/pending cleanup). The observer now also stays
  attached while pairs are pending and tracks externally focused elements,
  so `blur()` clearing the tracked set cannot orphan the following `focus()`.
  Files: `bridge.mjs` (focus section + header contract).
- Severity: medium (event delegation correctness). In-scope: yes.
  Tests: pointer/Tab order, external pair, re-entrancy, preventDefault inertness.

## Confirmed gaps — NOT fixed (not localized / unsafe alone)

### G1 — Ancestor transform accumulation in hit testing (high, cross-module)
Probes P1/P1b: parent `translate(100,0)` with child `translate(0,50)` —
accumulated child region `(150,75)` misses (returns null), child hits at
un-accumulated `(25,75)`. Current model transforms only each node's own box
(documented in `hit-test.mjs`). The renderer (`render-plan.mjs` `visit`)
likewise keeps per-node local matrices with no ancestor accumulation and no
`transformOrigin` handling, so changing hit-test alone would diverge hit
geometry from paint geometry. Fix requires a joint renderer + hit-test
accumulation change plus layout-box origin reconciliation (layout is
`transformMode: 'none'`). Follow-up mission, out of this scope.

### G2 — Boot never wires transform side tables into the bridge (medium, out of scope)
`air-web-boot/boot.mjs:1876-1892` builds bridge options without
`sideTables`/`getSideTables`, although the resolver keeps a live
`transforms` table (`air-style/resolver.mjs` `sideTablesView`,
`air-assembly/assembly.mjs:579` `deps.getSideTables`). F1 provides the
doc-level hook; boot (outside scope) should attach
`doc._transformSideTables = () => resolverSideTablesView(...)` or pass
`getSideTables`. Until then boot hit-testing still ignores CSS transforms.

### G3 — `transform-origin` never reaches StyleRecords (medium, out of scope)
Resolver has no `transform-origin` handling; `TRANSFORM_REF` records carry
no origin field, so `readStyleTransform` always defaults to 50% 50% for
record-based styles. Object styles (tests) work; CSS-origin fidelity needs
resolver + contract changes outside this scope.

### G4 — Wheel never scrolls; no scroll containers in input path (medium, out of scope)
Probe P6: `wheel` over a scroller leaves `scrollTop` unchanged and fires no
`scroll` events (bridge only dispatches `wheel`). A standalone
`scroll-controller` module exists but nothing in `air-input`/`air-web-boot`
wires it. Needs a scroll-model decision (who owns offsets: layout boxes are
document-space) — follow-up mission.

### G5 — `contextmenu` never synthesized (low, deferred)
Probe P7: right-button `pointerdown` produces no `contextmenu`. Browsers
fire it on right-button down (context-dependent timing/platform). Additive
candidate, but timing semantics need a product decision; left out to keep
this mission's diff to verified gaps.

### G6 — Multi-rect (`getClientRects`) hit testing (low, deferred)
Probe P2: a provider returning an array of rects is normalized as a
non-rect, so later fragment rects never hit. air-vnode exposes
`_layoutRects()` but hit-test consumes a single box. Needs a multi-box
containment + clip rule decision (fragment union vs first rect).

### G7 — No shadow-DOM retargeting (info, N/A today)
No `composedPath`/retargeting and no shadow roots in air-vnode dispatch
(`events.mjs` `dispatchTo`); target propagation is plain capture → target →
bubble (verified by pointer tests). Nothing to fix until shadow support exists.

## Notes
- Target propagation / capture-bubble order, pointer capture, click
  synthesis, touch→pointer mapping, hover/active/focus pseudo sync, and
  Tab order were verified against existing tests (all green before and
  after this mission) — no gaps found there within the stated model.
- All fixes are additive: explicit options keep priority, zero-area and
  no-table paths return byte-identical results when the feature is unused,
  and the new tests fail if any fix is reverted (5 red on full revert).
