# M716 — Air webhost remaining follow-ups from M702

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, `audit/out/m716-air-webhost/**`.
Baseline: M688 report (`audit/out/m688-air-webhost/report.md`), M702 report
(`audit/out/m702-air-webhost/report.md`), `modules.mjs`, `scripts.mjs`, `host.mjs`, `location.mjs`,
`history.mjs`, `url.mjs`, `storage.mjs`, `headers` of remaining suites; native oracle Node v24.15.0
(`URL`, `URLSearchParams`, `vm.Script` dynamic-import probes, throwaway host probes). Labels:
【代码实证】 = executed probe/test (no browser); 【估算/推断】 = analytical.

## 1. Overview

| Item (M688/M702 residual or newly probed gap) | M702 status | M716 verdict | Severity | In scope |
| --- | --- | --- | --- | --- |
| A8 dynamic-import unknown attribute keys ignored | documented | unchanged (browsers ignore unknown keys) | low | no change |
| T2 dynamic self-import during TLA suspension | documented benign | unchanged | low | no change |
| T3 cyclic TLA snapshot reads | tracked `feat/air-webhost-cyclic-tla` | unchanged (needs graph settling) | medium | tracked elsewhere |
| Completion-order `async` scripts | tracked `feat/air-webhost-async-scripts` | unchanged | low | tracked elsewhere |
| E10 evaluator must call bridge (`vm.SyntheticModule` adapter) | contract bridge added | unchanged (evaluator outside this module) | medium | cross-scope |
| `location.hash/search/pathname` get-only (setter throws TypeError) | new gap found | FIXED: component setters navigate + sync history; fragment-only changes dispatch `hashchange` | medium | yes |
| `history.pushState/replaceState` accept cross-origin URLs | new gap found | FIXED: synchronous `SecurityError`, stack/location untouched | medium | yes |
| `VURLSearchParams.delete/has(name, value)` ignore value; `forEach` snapshot | new gap found | FIXED: value-aware delete/has; live-index `forEach` (native match) | low–medium | yes |
| `window.postMessage(msg, {targetOrigin})` stringifies options object | new gap found | FIXED: options-object `targetOrigin` unwrapped | low | yes |
| `document.currentScript` never set | new gap found | unchanged (needs `air-vnode` document surface) | medium | cross-scope |
| `<script nomodule>` executes in module-capable host | new gap found | unchanged | low | deferred |
| `localStorage` named properties (`storage.foo`) | new gap found | unchanged (Map-backed store; spec uses named getter) | low | deferred |
| Inline classic `meta.url` = page href vs document base | probed, matches bridge base | unchanged (documented `meta.url` is page href; bridge resolves vs base) | low | no change |

## 2. Fixed gaps

### L1 — Location component setters + `hashchange` (FIXED)

`createLocation` defined `hash`/`search`/`pathname` as getter-only, so strict-mode scripts doing
`location.hash = '#x'` threw `TypeError: Cannot set property hash ... which has only a getter`
【代码实证】(probe P4/P8). Real Location setters accept a component string (with or without the
leading `#`/`?`), rewrite only that component, clear it on empty string, and navigate. Fix in
`location.mjs`: `withComponent` rebuilds the URL from the current parsed components
(`protocol + authority + pathname + search + hash` in spec order, so `hash` lands after `search`),
and the three setters navigate through the existing `assign` path (history `_recordPush` stays in
sync). A fragment-only href change (same URL minus fragment, different fragment) now dispatches a
`hashchange` `VEvent` (`oldURL`/`newURL`) on the window plus `onhashchange`, in `host.mjs`
(`noteNavigation` for assign/replace paths, and the popstate path re-checks the previous href so
traversal across fragment-only entries fires `popstate` then `hashchange`). Non-fragment-only
navigations do not fire it. Covered by 3 tests in `location-history-wiring.test.mjs`.

### L2 — `pushState`/`replaceState` same-origin guard (FIXED)

Previous code resolved any URL and mutated the stack/location, so
`pushState({}, '', 'https://other.example/x')` and `pushState({}, '', 'about:blank')` silently
moved the virtual document cross-origin【代码实证】(probe P7). Real `History.pushState` throws a
`SecurityError` synchronously for cross-origin state objects. Fix in `history.mjs`:
`resolvePushUrl` compares the resolved URL's origin (`parseUrl(...).origin`, `'null'` for opaque
schemes) against the current location origin and throws `SecurityError` (code 18) before touching
entries, index, or location; same-origin/ws/wss/http/https/ftp URLs and relative references keep
working. Covered by 1 test.

### L3 — `VURLSearchParams` value-aware `delete`/`has` + live `forEach` (FIXED)

Native probe (Node v24.15.0)【代码实证】: `delete('x','1')` removes only matching pairs,
`has('x','2')` is value-sensitive, and `forEach` iterates the live entry list (an `append` during
iteration is visited). Host previously ignored the value argument on both (`delete` removed all
pairs for the name, `has('x','9')` returned true) and iterated a `slice()` snapshot. Fix in
`url.mjs`: `delete(name, value)` / `has(name, value)` filter/match on the value when provided
(single-arg behavior unchanged), `forEach` walks `this._entries` by live index. Covered by 1 test.

### L4 — `postMessage` options-object targetOrigin (FIXED)

`window.postMessage(msg, { targetOrigin: 'https://example.com' })` recorded/stamped the origin as
`"[object Object]"` instead of unwrapping the options object【代码实证】(probe P9). Fix in
`host.mjs`: `resolvePostMessageTarget` unwraps `{targetOrigin}` objects (missing/null → `'*'`),
leaving string/`undefined` behavior unchanged. Covered by 1 test (vm evaluator, listener receives
the unwrapped origin; `selfMessages` records it too).

## 3. Verified-benign or tracked items (no change)

- **A8** (`dynamic import` unknown keys): host still ignores unknown keys
  (`{with:{type:"json", other:"x"}}` resolves) while Node rejects【代码实证】(probe P10). Browser
  forward-compat behavior; unchanged, as in M702.
- **T2/T3/async completion-order**: unchanged; T3 and async scripts keep their tracked follow-up
  branches, T2 remains the documented benign serialization divergence.
- **E10 evaluator bridge**: the runner-side contract is still `meta.importModuleDynamically`; a
  `node:vm` evaluator still needs a `vm.SyntheticModule` adapter in the caller's evaluator
  (outside `air-webhost`)【代码实证】(native vm probe: no-callback `import()` returns a promise that
  rejects asynchronously with `ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING`, it does not throw
  synchronously or kill the process).
- **`document.currentScript`**: probed `undefined` for both classic and module scripts (probe P2).
  Setting it belongs to the `air-vnode` document surface (`audit/src/air-vnode/**`, outside this
  mission's scope), so it is documented here as a cross-scope follow-up rather than half-fixed in
  the runner.
- **`<script nomodule>`**: the host executes it (probe P3: ran once, `executed=2, skipped=0`).
  Browsers with module support skip `nomodule` classic scripts. Fixing it means changing
  `classifyScript`/plan metadata semantics in `scripts.mjs`; deferred as a low-severity follow-up
  (no current game depends on it, and the runner's `type`/`skipped` reporting would need a
  deliberate contract decision).
- **`localStorage` named properties**: `storage.foo` is `undefined` after `setItem('foo','bar')`
  (probe P6; `__proto__` keys stay Map-safe, no pollution). The named getter is a low-severity
  convenience surface; the method API is complete. Deferred.
- **Inline `meta.url`**: inline classic meta carries the page href while the dynamic-import bridge
  already resolves against the document `<base>`【代码实证】(probe P1a); consistent with the
  documented contract, unchanged.

## 4. Verification (Node v24.15.0, no browser)

- New focused tests: `node --test test/air-webhost/location-history-wiring.test.mjs` → 6/6 pass,
  exit 0【代码实证】.
- Full air-webhost suite: `node --test --test-concurrency=2 test/air-webhost/*.test.mjs` →
  250 tests / 250 pass / 0 fail, exit 0 (244 pre-existing + 6 new)【代码实证】. Baseline before this
  diff at `--test-concurrency=2` was 244/244 exit 0 (wall-clock `runtime-gaps` assertion is
  load-sensitive at default concurrency, as recorded in M702 §6).
- Hygiene: `hygiene.test.mjs` green (12 src files, zero `node:` imports, LF endings, exports
  unchanged)【代码实证】.
- Probes (`audit/out/m716-air-webhost/probes/`, deleted before commit): `native-oracle.mjs`
  (URLSearchParams/vm import semantics) and `host-gaps.mjs` (P1–P12 above); after the fix P4/P5/P7/
  P8/P9 match native/documented behavior and P1/P2/P3/P6/P10/P11/P12 are unchanged as documented in
  §3.

## 5. Self-review

1. Mission mapping: fixed the concrete localized gaps found while re-checking M688/M702 residuals
   (location setters + `hashchange`, history same-origin guard, `URLSearchParams` value semantics,
   `postMessage` options object) with focused tests; A8/T2/T3/async/E10 residuals documented with
   their owners; no cross-scope file touched.
2. Backward compatibility: valid inputs keep identical behavior — single-arg `delete`/`has`,
   same-origin `pushState`, string `targetOrigin`, and non-fragment-only navigations are
   unchanged; only previously-throwing (getter-only setters), previously-silent-wrong
   (cross-origin pushState, ignored value args, `"[object Object]"` origin) behaviors change.
3. Anti-quadratic: origin compare is O(1) per pushState call (`parseUrl` on two short strings);
   component setters rebuild one URL string; `forEach` is a single indexed pass. No new scans.
4. Docs: `location.mjs`, `history.mjs`, and `host.mjs` headers/comments updated for the setter,
   same-origin, and `hashchange` semantics.
5. Cleanliness: probe scripts deleted; only source, tests and this report are committed.
