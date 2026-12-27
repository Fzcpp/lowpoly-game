# M591 Air Platform Gap Study

Scope: `audit/src/air-platform/**` (7 modules, 1706 lines) + direct callers
(`air-assembly/browser-bootstrap.mjs`, `air-web-boot/boot.mjs`,
`air-canvas-host/canvas-backend.mjs`, `platform/wx/*`) read-only.
Baseline directed tests: 118/118 exit 0 (before fixes).

## Confirmed gaps

| # | Gap | Location | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | `isPlainObject` rejects cross-realm plain objects (vm/iframe `{}` proto is other realm `Object.prototype`); `options`/`contextAttributes` throw TypeError | `browser-host.mjs:50-54` (pre-fix) | Medium | Yes — fixed |
| G2 | `getScreenCanvas` requires `env.document.createElement`; `env.realDocument`-only and wx-style `env.createCanvas()`/`env.wx.createCanvas()` envs fail | `browser-host.mjs:166-180` (pre-fix) | Medium | Yes — fixed |
| G3 | `getContext('webgl2')` throwing is not cached; every retry re-calls host (breaks single-instance, error object differs) | `browser-host.mjs:194` (pre-fix) | Low | Yes — fixed |
| G4 | `fetchBytes` rejects `ok===false` even when bytes are available; wx fetch is non-standard Response (no `ok`, `status=0`) per `wx-wasm-loader.mjs:439` | `browser-host.mjs:322` (pre-fix) | Medium | Yes — fixed |
| G5 | Glyph rasterizer requires `env.realDocument` only; `env.document`-only envs (browser-host shape) fail rasterize + loadFont | `browser-glyph-rasterizer.mjs:72,96` (pre-fix) | Medium | Yes — fixed |
| G6 | Glyph rasterizer has no `env.createCanvas`/`env.wx.createCanvas` fallback (wx offscreen path) | `browser-glyph-rasterizer.mjs:68-83` (pre-fix) | Low | Yes — fixed |
| G7 | Script loader requires `env.document` only; `env.realDocument`-only envs fail | `browser-script-loader.mjs:72` (pre-fix) | Low | Yes — fixed |
| G8 | No wasm loading in air-platform at all; wx wasm path lives in `platform/wx/wx-wasm-loader.mjs` (path instantiate + arrayBuffer byte fallback, `instantiateWxWasm`) — complete, out of scope | grep: zero hits in `src/air-platform/` | Info | No (correct place exists) |
| G9 | No browser/wx capability detection in air-platform; wx detection lives in `platform/wx/wx-entry.mjs` probes + `wx-env.mjs` shim; air-platform is browser-only by design (fail-fast WebGL2) | grep: zero hits | Info | No (by design) |
| G10 | `getContext` accepts any non-null context (no WebGL2 duck-check); contract says fail-fast on non-WebGL2 | `browser-host.mjs:194-200` | Low | No — duck-check risks rejecting valid mocks/wrappers; needs contract decision |
| G11 | No `webglcontextlost`/`webglcontextrestored` handling; lost context stays cached forever | `browser-host.mjs:182-201` | Medium | No — lifecycle policy (restore vs fail) is a caller/contract decision, not localized |
| G12 | `WEBGL2_CONTEXT_ATTRIBUTES` defaults omit `preserveDrawingBuffer`/`failIfMajorPerformanceCaveat` (keys are accepted as overrides); game 3D path overrides via `air-web-boot/boot.mjs:187-191` (`depth/antialias:true`) | `browser-host.mjs:23-31` | Info | No — intentional; defaults are UI-pass oriented, byte-identical preserved |

## Fixes applied (G1-G7, additive only)

- `browser-host.mjs`: `isPlainObject` accepts one-level proto chains (cross-realm
  plain objects) while still rejecting class instances/Date/Map/Set/arrays;
  `resolveHostDocument` (`document` -> `realDocument`) + `resolveHostCreateCanvas`
  (`env.createCanvas` -> `env.wx.createCanvas`) fallbacks in `getScreenCanvas`;
  `getContext` throws cached in `glError`; `fetchBytes` tolerates missing `ok`
  and `ok===false` when bytes exist (still fails when no bytes + `ok===false`).
- `browser-glyph-rasterizer.mjs`: `resolveRealDocument()` (`realDocument` ->
  `document`, realDocument first = existing behavior preserved) for canvas +
  `fonts.add`; `env.createCanvas`/`env.wx.createCanvas` canvas fallbacks.
- `browser-script-loader.mjs`: `env.document` -> `env.realDocument` fallback.

## Verification

- Directed: `node --test test/air-platform/*.test.mjs` 134/134 exit 0
  (118 pre-existing + 16 new M591 tests in `browser-host-capability.test.mjs`,
  `canvas-fallback.test.mjs`).
- Adjacent callers: `test/air-assembly` + `test/air-web-boot` 286/286 exit 0.
- Mutation teeth: reverting `browser-host.mjs` to HEAD turns 6/16 new tests red;
  restored fix returns 16/16 green.
- Edge matrix: undefined/null/empty-string/number/bool/array/object/null-proto
  attrs; Date/Map/Set options throw; class instances throw; `__proto__` key
  rejected; symbol keys ignored. Default attrs JSON byte-identical.
- Perf guard: 1000x `fetchBytes` linear test included.
- Hygiene: LF endings, zero `node:` imports in `src/`, no drive-letter literals
  in tests, no browser/cargo/npm-install used.

## Proposed follow-up missions (not localized)

- F1 (G11): contextlost policy — decide restore vs fail-fast, then wire
  `webglcontextlost`/`restored` listeners in browser-host + tests.
- F2 (G10): WebGL2 duck-check contract — agree minimum surface (e.g.
  `drawingBufferWidth` + `getParameter`) before adding validation.
- F3 (G9): if a unified browser/wx capability probe is wanted, design it in
  `platform/wx` alongside existing probes; do not fork detection into air-platform.
