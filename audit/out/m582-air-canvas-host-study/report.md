# M582: Air canvas host gap study and localized sizing fixes

Scope read: `audit/src/air-canvas-host/{canvas-backend,texture-presenter,errors,index}.mjs`
(895 + 2108 + 43 + 13 lines), all 8 test files in `audit/test/air-canvas-host/`,
direct callers `audit/src/air-web-boot/boot.mjs` (backend at :1671-:1681,
presenter upload at :1084-:1093) and `audit/src/air-vnode/nodes.mjs`
(canvas surface :456-:499). Baseline directed run before any change:
139 pass / 0 fail / exit 0 (`node --test test/air-canvas-host/*.test.mjs`).

## Already-covered behavior (no gap)

- Backing size sync on `getContext`: `canvas-backend.mjs:482-489` reads
  element dims and `ensureHostCanvas` -> `syncHostCanvasSize`
  (`:414-446`) writes host `width/height`, bumps dirty version, counts
  `sizeSyncs`/`resizeClears`. Attribute and property mutations both seen.
- `toDataURL` syncs size before encode (`:637-640`, regression-tested).
- OffscreenCanvas without sync `toDataURL`: real-canvas-first factory
  order (`:238-244`) plus pixel-copy fallback via `getImageData`/`drawImage`
  (`:684-736`); structured `TO_DATA_URL_UNSUPPORTED` otherwise.
- Presenter resize: `texture-presenter.mjs:793-797` calls
  `backend.syncElement` before resolving the backing, and `:922-923`
  forces reallocate on size change even with an unchanged `frameId`;
  failed resize keeps the old texture (`:945-960`). Zero-size releases
  GPU storage and marks not-ready (`:891-905`).
- `1x1` degeneration from layout timing is handled one layer up in
  `air-web-boot/boot.mjs:2031-2046` (initial layout + resize notify),
  out of this mission scope; the host itself recovers on the next
  `getContext`/`syncElement` because sync always re-reads attributes.

## Confirmed gaps (pure-Node probes, this worktree)

| # | Gap | Evidence | Severity | Fixable in scope |
|---|-----|----------|----------|------------------|
| G1 | `getDirtyVersion` returns the stale version after an attribute-only resize until something syncs. Probe: version `2` before and after `setAttribute('width','400')`. Presenter masks it via `syncElement` (`texture-presenter.mjs:793-797`), but any direct `getDirtyVersion` consumer sees "unchanged" across a resize. `canvas-backend.mjs:773-800`. | probe G, code | medium | yes (localized) |
| G2 | A real host canvas passed as the element cannot be adopted: with no factory, `getContext(real,'2d')` throws `FACTORY_MISSING` (`canvas-backend.mjs:365-373`); with a factory, a second canvas is minted and the caller's element is ignored as backing (probe J). `ensureHostCanvas` never adopts `rec.element` itself. | probe B, J, code | medium | yes (localized, opt-in) |
| G3 | Explicit `width="0"` degenerates to a silent 1x1 backing (`readDimension` `:116-141` accepts 0, `syncHostCanvasSize` `:416-417` clamps to 1) and the presenter uploads 1x1 as ready (`texture-presenter.mjs:891` only treats `<=0` as zero-size). Probe A/N: `uploaded=true, 1x1, drawReady=true`. No stat or error distinguishes it from a real 1x1 canvas. | probe A, N, code | low-medium | yes (observability only) |
| G4 | `readDimension` uses `Number()` parsing, so `"1e3"`->1000, `"0x20"`->32, `" 42 "`->42 (probe H) where HTML unsigned-long parsing would fall back to the 300/150 default. No existing test pins this; games writing hex/scientific attrs are unrealistic. | probe H, code | low | yes, but behavior-changing; deferred (see below) |
| G5 | Backing size follows attributes/properties only, never CSS layout size (`clientWidth`, `getBoundingClientRect`): probe C shows layout 800x600 ignored while attr stays 300x150. This matches the HTML canvas contract (backing = width/height attrs); games size attrs from layout themselves (boot does). | probe C, code | info | no (contract-correct) |
| G6 | Presenter `upload` propagates a disposed backend's `DISPOSED` error verbatim from `syncElement` (`texture-presenter.mjs:793-797`, probe S). Acceptable fail-closed behavior; only the missing wrap is cosmetic. | probe S, code | low | no (documented) |
| G7 | `wrapContexts:false` makes drawing invisible to `getDirtyVersion` (probe Q: version stays 2 after `fillRect`). Undocumented in the module header; presenter version-mode callers must not disable wrapping. | probe Q, code | low | yes (docs only) |
| G8 | Huge attributes (100000x100000, probe M) sync unchecked in the backend; the presenter caps at `maxSize`/`SIZE_EXCEEDED` (`texture-presenter.mjs:907-917`). Backend-only consumers can request absurd allocations. | probe M, code | low | partial (needs a cap policy decision) |

## Fixes implemented (localized, backward compatible)

- G1: `getDirtyVersion` now syncs the tracked record's size from the
  element before returning (same `syncHostCanvasSize` path as
  `syncElement`), so an attribute resize bumps the version exactly once
  and repeated reads are idempotent. Untracked inputs keep the existing
  zero-arg `getDirtyVersion()` delegation unchanged.
- G2: new opt-in `options.adoptHostCanvasElement === true`. When set and
  the element itself is host-canvas-like (native-coded or no
  `getAttribute`), `ensureHostCanvas` adopts it as the backing instead of
  minting. Default off: factory-minted behavior and the `FACTORY_MISSING`
  error for virtual elements are byte-identical when unused.
- G3: new `zeroClampedSyncs` stat counting syncs where width or height
  was clamped from 0 to 1, so 1x1 degeneration is observable without
  changing any size result. Existing stat fields untouched.
- G7: header contract now states the `wrapContexts:false` version caveat.

Deferred: G4 (parsing strictness is a behavior change needing a pinned
contract decision), G8 (cap value is a policy decision; presenter already
guards the GL path). G5/G6 need no change.

## Verification

- New tests: `test/air-canvas-host/sizing-gaps.test.mjs` (G1/G2/G3 + edge
  matrix + 1500-element perf guard). Reverting the G1 sync makes the new
  version test red (mutation teeth checked before submit).
- Directed: `node --test test/air-canvas-host/*.test.mjs` from `audit/`.
