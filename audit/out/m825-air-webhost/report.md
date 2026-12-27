# M825 — Air webhost follow-ups after ResizeObserver

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, this report.
Predecessors: M767 (`audit/out/m767-air-webhost/report.md`: R3/R4/R5/R7,
incl. the documented `supportsModules:false` narrowness and the
plain-promise TLA note) and M787 (virtual-safe ResizeObserver shim +
disconnect/re-observe re-registration).
Labels: 【代码实证】= executed Node probe/test on this tree;
【估算/推断】= analytical.

## 1. Verdict

Three concrete in-scope gaps were probed, fixed, and locked with focused
tests; two further documented residuals were re-probed and confirmed as
intentional boundaries (documented, no behaviour change).【代码实证】

| Gap | Fix | Test evidence |
|---|---|---|
| `supportsModules:false` still executed `type="module"` (M767 §5 narrowness) | `classifyScript` now skips module scripts in a legacy host; `nomodule` classics run | `m825` legacy-host test (inline+external, fetch never happens) + default-host regression test |
| Virtual `devicePixelContentBoxSize` was unscaled (== CSS px) even at DPR 2 | Scaled by host DPR via `getDevicePixelRatio`, rounded per dimension | `m825` DPR 2 → 1.5 resize test + service default/broken-getter test |
| Overflow ResizeObserver target could never subscribe after a slot freed | Re-`observe` retries virtual subscription (overflow → promoted when `< 64`) | `m825` overflow promotion test (65 targets) |
| Plain-promise TLA (M767 noted residual) | Re-probed: microtask awaits settle; timer awaits in a bare host stay pending (no pump) — matches the bare-host timer capability gate; injected host timer settles. No code change. | `m825` boundary test (both arms) |
| `_deliver` swallowed callback throws when no `onCallbackError` (vs timers, which rethrow to caller) | Now rethrows when no reporter is supplied; host path unchanged (reporter present) | Code-reviewed + suite green; header documents the contract |

Full directed suite: `node --test --test-concurrency=2 test/air-webhost/*.test.mjs`
→ **280/280 pass, exit 0**【代码实证】 (273 pre-existing + 7 new).
An earlier full run hit one wall-clock flake in
`runtime-gaps.test.mjs` (brace-free transform 1850ms); isolated rerun and
the final full rerun are both green.

## 2. `supportsModules:false` is now a full legacy-host emulation

`classifyScript` (`scripts.mjs`) returned `{kind:'module'}` unconditionally,
so the M767 option only un-skipped `nomodule` classics while still fetching
and running module scripts — the exact narrowness M767 §5 documented.
It now returns `unsupported` with reason
`skipped due to type="module" in a host with supportsModules: false`,
so module scripts are skipped before any fetch (loader never called),
matching a pre-module browser. The default (module-capable) path is
unchanged.【代码实证】

## 3. ResizeObserver follow-ups

- **DPR-scaled device pixels.** `virtualEntry` previously shared one box
  object for `contentBoxSize`/`borderBoxSize`/`devicePixelContentBoxSize`.
  `devicePixelContentBoxSize` is now `round(css × dpr)` per dimension,
  with DPR from the new `getDevicePixelRatio(target)` service option;
  `host.mjs` supplies the live viewport DPR, so a DPR-changing host
  resize re-scales subsequent entries. Missing/broken getters fall back
  to 1 (== CSS size), preserving M787 behaviour for direct service users.
  Content/border boxes stay equal (no padding/border model in this host)
  — documented in the module header.【代码实证】
- **Overflow promotion.** Targets past the 64 cap sat in
  `_virtualOverflow` forever: `observe()` early-returned on overflow, so
  even after `unobserve` freed a slot the target never subscribed. It now
  falls through to `_subscribeVirtual` (which clears the overflow mark
  before re-checking the cap), so re-`observe` after a slot frees
  promotes it with exactly one initial entry.【代码实证】
- **Callback-error contract.** `_deliver` silently swallowed callback
  throws when no `onCallbackError` was supplied. It now rethrows in that
  case (host construction always supplies a reporter, so
  `createAirWebHost` behaviour is unchanged); this mirrors the timer
  path, where `createPlatformTimerQueue` rethrows through the pump when
  no `onError` is given. Documented in the header.【代码实证】
- Probed and left as documented boundaries (no change): `takeRecords()`
  (entries are delivered immediately; there is no queue to drain — the
  same immediate-delivery shape as the runner's `VirtualSafeResizeObserver`
  in `tools/air-sample-runner/browser-boot.mjs`), `observe({box})` on
  virtual targets (rect size reported for every box kind; native targets
  forward options verbatim and fail natively on bad values), and
  element-mutation-only resizes (no polling loop; host `resize()` drives
  checks, as M787 designed).【代码实证】

## 4. Plain-promise TLA boundary (M767 residual, re-probed)

M767 §7 noted "an entry module awaiting a plain promise (not a dynamic
import) never resolves `runScripts`". Probes on this tree refine it:
`await Promise.resolve()` settles in both passthrough and transformed
modules (the `isThenable` awaits at `scripts.mjs` `evaluateRecord` /
`evaluateRawCode` cover it); `await` on a virtual `setTimeout` promise
stays pending only in a bare host with no pump — the same capability
gate that hides `window.requestAnimationFrame` there — and settles with
an injected host timer. This is therefore a pump-availability boundary,
not a TLA plumbing gap; no code change, locked by tests on both arms.
【代码实证】

## 5. Files changed

- `audit/src/air-webhost/scripts.mjs` — legacy-host module skip +
  header wording.
- `audit/src/air-webhost/resize-observer.mjs` — DPR-scaled device-pixel
  box, overflow promotion on re-observe, callback-error rethrow,
  header documenting the boundaries above.
- `audit/src/air-webhost/host.mjs` — pass live viewport DPR to the
  ResizeObserver service.
- `audit/test/air-webhost/m825-followups.test.mjs` — 7 focused tests.

No `node:` imports added to `src/`; LF endings preserved
(hygiene-enforced). No `package.json` change (`node --test` auto-discovers).
【代码实证】

## 6. Out-of-scope note

`audit/tools/air-sample-runner/browser-boot.mjs` carries a second
`VirtualSafeResizeObserver` implementation (M762) with the same
unscaled-device-pixel-box and overflow shapes. It is outside this
mission's scope; filed as a finding for its owner rather than edited.
