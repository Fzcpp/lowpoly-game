# M584 air-svg gap study and localized raster fixes

Scope studied read-only plus fixes inside `audit/src/air-svg/**` and
`audit/test/air-svg/**`. Baseline directed suite before fixes: 144/144
pass, exit 0 (`node --test test/air-svg/*.test.mjs`). No browser, cargo,
or npm install was used; all probes were pure Node against the worktree.

## Confirmed gaps, severity, and disposition

| # | Area | Gap (evidence) | Severity | Fixable in scope |
|---|------|----------------|----------|------------------|
| G1 | Serialization: CSS `url(data:image/*)` dropped while `href`/`src` data URLs kept. `serialize.mjs` `isSafeDataImageUrl` allowed attr values, but `sanitizeCssDeclarationValue`, `isSafeAttrValue`, `serializeStyleElement` required `#fragment` for CSS urls, and the unquoted-url scanner stopped at `;`, truncating `;base64` payloads | Medium: silent paint/background loss for inline SVG patterns | Yes — fixed |
| G2 | Raster cache invalidation: `raster-cache.mjs` `markDirty` only matched the exact svg node object. `markDirty(rect)` and `markDirty(hostAncestor)` returned 0 and left stale entries (probed: size stayed 1) | Medium: stale raster after subtree/host mutation when caller dirties a wrapper or descendant instead of the svg root | Yes — fixed |
| G3 | viewBox sizing / scaling: one-sided explicit size fell back to the raw other dimension. `rasterize(svg24x12,{width:48})` decoded 48x12; registry `ensure({width:48})` reported 48x12. Aspect-distorting letterbox surprises for callers expecting proportional scaling | Medium: wrong logical size and stretched/letterboxed bitmap | Yes — fixed |
| G4 | Serialization: relative authored sizes (`width="100%"`, `2em`, `10vw`) are preserved verbatim by `serializeSvgNode`. As a standalone `<img src=data:...>` payload they have no intrinsic size. Raster/registry correctly fail closed or fall back to viewBox, but direct `svgToDataUrl` consumers get a sizeless payload | Low: documented behavior; raster path always bakes px sizes | No code fix: changing authored output would break existing byte-identity tests; raster/registry already bake device px |
| G5 | Background SVG layers: element CSS `background-image: url(...)` is owned by `air-runtime/render-plan.mjs` `resolveBackgroundImage` and `air-style`, outside this scope. `air-svg` only serializes inline `<svg>` subtrees (plus `url(#fragment)` / now `url(data:image/*)` inside them). No direct callers of `air-svg` exist outside its own tests today (`grep` over `audit/src`) | Low / boundary fact | No: needs a separate render-plan mission if background layering is wanted |
| G6 | Registry invalidation via dirty batches and `refresh()` signatures already covers descendant, ancestor, addition, and removal cases; probed style/viewBox/width mutations bump version correctly | — (healthy) | No fix needed |
| G7 | Raster cache has no size bound of its own (registry caps entries at 256 by default). 300 distinct sizes held 300 entries; perf probe showed linear behavior | Low: only reachable by direct cache users with unbounded size churn | No: adding a bound changes eviction semantics; deferred to follow-up if needed |

## Fixes landed (all inside scope, signatures unchanged)

- G1 `serialize.mjs`: CSS url tokens may carry safe `data:image/*`
  references (same predicate as href/src) in inline declarations, paint
  attributes, generic attributes, and `<style>` elements; the quoted and
  unquoted url scanner accepts `;` inside the token (base64 payloads),
  and structural-character checks mask url tokens so payload `;`/`{}`/`=`
  chars do not false-positive. External, relative-path, and
  `data:text/*` urls stay dropped (fail-closed tests retained).
- G2 `raster-cache.mjs`: `markDirty(node)` now also matches registered
  svg ancestors of the node (via `parentNode`) and registered svg
  descendants of the node (via `childNodes` walk), dropping each affected
  entry once and returning the entry count. Exact-node callers see the
  same counts as before; `null`/primitive/detached inputs stay no-ops.
- G3 `raster-cache.mjs` + `registry.mjs`: when exactly one dimension is
  explicit, the other scales by the viewBox aspect, falling back to the
  authored width/height pair aspect. Two-sided and no-option sizing are
  byte-identical to before.

## Out-of-scope root cause filed for follow-up

Real-vnode inline styles still truncate `;base64` data URLs before
serialization: `src/air-vnode/style.mjs` `parseCssText` splits on every
`;` without paren awareness, so `style="fill: url(data:image/png;base64,...)"`
is stored truncated. That file is outside M584 scope; the serializer
itself now handles intact declarations correctly (duck-typed nodes).
Proposed follow-up mission: paren-aware `;` splitting in
`air-vnode/style.mjs` `parseCssText` plus a regression test there.

## Verification

- Directed suite after fixes: 154 tests / 154 pass / 0 fail, exit 0.
- New tests in `test/air-svg/m584-gaps.test.mjs` (10 tests) cover G1
  keep/drop matrix across inline style, paint attr, and style element;
  G3 both directions, authored-pair fallback, two-sided/no-option
  unchanged; G2 descendant, ancestor, in-flight STALE, null/primitive/
  detached no-ops, idempotent clear; 1200-size linear perf guard.
- Mutation teeth verified by reverting each fix hunk locally and
  confirming the matching new tests turn red.
