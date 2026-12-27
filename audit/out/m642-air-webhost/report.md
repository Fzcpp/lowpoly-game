# M642 — Air webhost remaining runtime gap study

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, `audit/out/m642-air-webhost/**`.
Base: after M624 (`f33446b5`, dynamic import) and M627 (`1d27ea3d`, static JSON attributes).
Method: read `modules.mjs`/`scripts.mjs`/`host.mjs` + all air-webhost tests; two throwaway
probes (deleted before commit). Baseline before fixes: 181 pass / 0 fail, exit 0 (Node v24.15.0).
**FIXED** = localized fix in scope with tests. Severity: high = common valid code fails/wrong
order; medium = valid edge code fails; low = narrow edge/diagnostics.

## 1. Top-level await — FIXED (was high)

Before: documented unsupported (`modules.mjs:114`, `scripts.mjs:51`); probes showed passthrough,
wrapped-entry and dependency TLA all failed in the evaluator (entry `evaluate`/
`SCRIPT_EVALUATION_ERROR`, dependency `MODULE_EVALUATE_ERROR`).
Fix (`modules.mjs`): `hasTopLevelAwait()` finds `await`/`for await` outside function/class/static
scopes (tokenizer brace `scopeKind`; `.`/`?.` property names, `await using`, template boundaries
excluded). Matches emit `(async function …)` + additive `usesTopLevelAwait` (passthrough: `false`).
Sync-function/class-field awaits stay unwrapped → evaluator syntax error, as native. Expression-
bodied async arrows read as top-level — harmless (wrapper async either way).
Host: `evaluateRecord` already awaits thenable results, so dependents/entries/lifecycle wait.
Hardened: runtime slot cleared only if still this module's (`active === slot`), so a suspended
async wrapper cannot clobber a nested slot; post-suspension `import.meta`/dynamic import use the
captured slot. Tests: transform shape, entry+dep ordering, for-await/computed keys/export default,
dynamic import after suspension, rejection phases, passthrough settling, non-detection cases.

## 2. JSON import attributes

### 2a. Empty `with {}` / `assert {}` — FIXED (medium)
`parseImportAttributes` threw "expected import attribute name" (probe B1). Fix: drop the throw;
empty clause = no explicit type, `.json` inference still applies (`with {}` on `./d.json` →
`json`; on `./d.js` → none). Native accepts empty clauses.

### 2b. Dynamic `import()` options ignored — FIXED (high)
Before (probes B4/B5/B7): options dropped (slot lambda took only specifier/importer);
`import('./data.js', {with:{type:'json'}})` failed as JS; `{type:'css'}` silently succeeded.
Fix (`scripts.mjs`): thread `options` through queue → `loadDynamicModuleNow`; validate like
native (Node 24 checked): `with` beats `assert`; non-object options → "must be an object";
non-object attrs → "'with' option must be an object"; non-string `type` → "must be a string";
unsupported → `Module "<spec>" is not of type "<type>"`. Rejects are `TypeError` with
`code: MODULE_SYNTAX_ERROR` (+specifier/importerUrl/moduleUrl) before any fetch. Explicit
`type:"json"` marks JSON regardless of pathname; `.json` inference only when no explicit type.
Tests: json via with/assert on `.js`, empty-with fallback, six rejection shapes, zero fetches.

### 2c. `__proto__` key loss in JSON clones — FIXED (medium)
`cloneJsonValue` assignment turned `__proto__` into a prototype set (probe B6: key vanished;
no `Object.prototype` pollution — data inert). Fix: `Object.defineProperty` per key. Named
`'__proto__'` imports and nested keys round-trip as own properties; test asserts clean prototype.
Already correct, untouched: trailing commas, static `type:"json"` on `.js`, `constructor`/
`toString` keys, `"default"` dedup, non-object roots, frozen identity-stable clones (M627 suite).
Kept by design: static `.json` inference without attribute (M627 contract, stricter than native).

## 3. Module error propagation — verified, no code change

Probes + suite confirm: cycle-throw and transitive static throws → `MODULE_EVALUATE_ERROR`/
`module-evaluate` naming the thrower; dynamic transitive throws reject with the leaf message;
non-Error throws (`'str-boom'`, `null`, `42`) keep the raw value as `cause` (entry throws keep
`evaluate`/`SCRIPT_EVALUATION_ERROR`). No localized gap worth changing safely.
OPEN follow-ups: (a) cyclic TLA — importer evaluates against placeholder namespace while a cycle
member is suspended (native would wait); needs graph settling, medium. (b) Transitive dynamic
attribution names entry context, not intermediate importer (leaf still named), low.

## 4. Script ordering: `defer` FIXED (high), `async` OPEN

Before: `classifyScript` ignored both attrs; queue classics-then-modules (probe D1 ran deferred
classic in place). Fix (`scripts.mjs`): `deferred` = module, or external classic with `defer`
(`hasBooleanAttribute`); queue = non-deferred then deferred in document order; unsupported types
stay out (caught regression). Inline `defer` no-op per HTML. Meta reports `deferred:true` for
deferred classics; `stopOnError` still stops the deferred tail. `async` stays document-order
(probe D2): true async needs parallel fetch + completion order vs the serial runLoop — scheduler
change, not localized; follow-up `feat/air-webhost-async-scripts`.

## 5. Self-review

1. Mission: report + fixes/tests for TLA, JSON edges, `defer`; propagation verified; tests green; scoped commit.
2. Edge matrix: TLA entry/dep/passthrough/for-await/computed/default/sync-fn/class-field; empty attrs;
   6 dyn-option shapes; nested `__proto__`; defer×module interleave; inline defer; async; stopOnError; cycles.
3. Anti-quadratic: `hasTopLevelAwait` walks to enclosing brace per `await` (local distance only); options O(1).
4. Backward compat: additive `usesTopLevelAwait`; `with {}` throw→accept; dyn options ignored→validated (native).
5. Mutation teeth (each turned suite red, then restored): async wrapper→sync (7 fails); defer queue→split (2);
   json marking→inference-only (1); clone defineProperty→assignment (1).
6. Headers updated in both modules. 7. Hygiene: scope-only, LF, zero `node:` in src (hygiene test), probes deleted.

Directed tests after fixes: 195 pass / 0 fail, exit 0 (`node --test test/air-webhost/*.test.mjs`).

## 6. Follow-ups

`feat/air-webhost-async-scripts` (completion-order async); `feat/air-webhost-cyclic-tla` (cycle settling);
`feat/air-webhost-import-maps` (import maps still unsupported).
