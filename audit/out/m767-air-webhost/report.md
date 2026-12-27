# M767 — Air webhost TLA async and bridge residuals

Scope: `audit/src/air-webhost/**`, `audit/test/air-webhost/**`, this report.
Source survey: `audit/out/m759-webhost-survey/report.md` §3 (R3/R4/R5/R7).
Labels: 【代码实证】= executed Node probe/test on this tree; 【估算/推断】= analytical.

## 1. Verdict

All four M759 residuals were implementable in-scope and are fixed with
focused tests; no residual is left as a documented-only limitation among
R3/R4/R5/R7.【代码实证】

| Item | Fix | Test evidence |
|---|---|---|
| R3 cyclic TLA snapshot after `await` | Importer snapshots refresh when a module dynamic import settles | `m767-residuals` R3 test passes (was `'initial'`, now `'changed'`) |
| R4 async completion order | External `async` classics race the serial queue in fetch-completion order | `m767-residuals` R4 ×3 pass; one legacy expectation updated |
| R5 SyntheticModule bridge | `createSyntheticModuleForNamespace` + classic-meta/slot `createSyntheticModule` | `m767-residuals` R5 ×2 pass; real `vm.SyntheticModule` probe passes |
| R7 `nomodule` | Classic `nomodule` skipped in module-capable host; `supportsModules:false` opts out | `m767-residuals` R7 ×3 pass |

Full suite: `node --test --test-concurrency=2 test/air-webhost/*.test.mjs`
→ **263/263 pass, exit 0**【代码实证】 (254 pre-existing + 9 new).

## 2. R3 — cyclic TLA snapshot refresh (partial live-binding fidelity)

The snapshot limitation (`modules.mjs` header) is unchanged for top-level
synchronous reads during a cycle — a partner that has not finished
evaluating still yields `undefined`, and native ESM would throw a TDZ
`ReferenceError` for `let`/`const` in that position【代码实证】(Node oracle
probe). What changed is the post-`await` read: when a module's dynamic
import settles, the host now refreshes the importer's imported-binding
snapshots before resolving, so a binding read after `await import(...)`
observes settled values.

Mechanics【代码实证】:

- `modules.mjs` assigns `refreshImports` in the wrapper **prologue** (not
  only the epilogue), closing over the import pre-bindings, so the
  function exists while the module is suspended at a top-level `await`.
- `scripts.mjs` captures `record.slot` before evaluation and, in
  `loadDynamicModuleNow`, calls `refreshRecordImports(importerRecord)`
  (falling back to `record.slot.refreshImports`) after the target
  settles and before returning its namespace.

Remaining divergence (documented, unchanged): synchronous top-level
reads of an unfinished cyclic exporter still observe `undefined` (native
TDZ-throws for lexical bindings); mutations performed by other code
while a module is suspended, without an intervening dynamic import by
that module, are only picked up at graph-settle refresh or the next
dynamic-import settle.【代码实证】

## 3. R4 — async script completion ordering

External classic scripts with `async` (which takes precedence over
`defer`) now execute in fetch-completion order: every async plan starts
loading immediately and races the serial document-order queue, settling
and reporting independently; `finishRun` waits for both the serial queue
and all started async plans. Module scripts and inline scripts are
unaffected (`async` is ignored for modules, as in HTML).

Semantics locked by tests【代码实证】: a slow async script does not block a
fast async script or later inline scripts; an async load failure reports
`SCRIPT_LOAD_ERROR` without blocking later scripts or lifecycle events;
with `stopOnError`, a serial failure halts evaluating still-in-flight
async scripts (their entries end `stopped`) while the summary still
resolves after lifecycle dispatch.

One pre-existing expectation (`runtime-gaps.test.mjs`, async+defer
precedence) was updated: with an immediately-resolving loader the exact
interleaving of the async script against inline scripts is no longer
document-order deterministic, so the test now locks the stable parts
(deferred queue last; async + inlines as a set).

## 4. R5 — SyntheticModule bridge wiring

New export `createSyntheticModuleForNamespace(namespace, SyntheticModuleClass)`
in `scripts.mjs` (re-exported from `index.mjs`): builds a real
`vm.SyntheticModule`-shaped adapter whose evaluate function calls
`setExport` per namespace key, or returns the namespace unchanged when
no constructor is supplied. Classic-script meta and module runtime slots
now carry `createSyntheticModule(namespace, SyntheticModuleClass)`, so a
`node:vm` evaluator can return a genuine `vm.Module` from its
`importModuleDynamically` callback instead of the host's null-prototype
namespace (which vm rejects with `ERR_VM_MODULE_NOT_MODULE`).

Verified against a real `vm.SyntheticModule` under
`--experimental-vm-modules`: the adapter must be linked and evaluated by
the caller before vm exposes its export values (same as any
SyntheticModule); eager value capture is the documented tradeoff —
mutations of a `let` export after the bridge call are visible through
the host namespace but not through the synthetic copy.【代码实证】

## 5. R7 — `nomodule` handling

`classifyScript` now returns `unsupported` (summary entry `skipped` with
reason `skipped due to nomodule attribute in module-capable host`) for
classic scripts carrying `nomodule`, inline and external, matching a
module-capable browser. `type="module"` ignores `nomodule` natively
(verified). Passing `supportsModules: false` to `runScripts` emulates a
legacy host that executes `nomodule` classics.【代码实证】

## 6. Files changed

- `audit/src/air-webhost/scripts.mjs` — nomodule classification + async
  completion-order run loop + stopOnError halt + dynamic-settle snapshot
  refresh + `createSyntheticModuleForNamespace` + JSDoc placement fix.
- `audit/src/air-webhost/modules.mjs` — prologue `refreshImports`
  assignment.
- `audit/src/air-webhost/index.mjs` — export the new helper.
- `audit/test/air-webhost/m767-residuals.test.mjs` — 9 focused tests.
- `audit/test/air-webhost/hygiene.test.mjs` — expected export added.
- `audit/test/air-webhost/runtime-gaps.test.mjs` — async precedence
  expectation updated to the completion-order contract.

No `node:` imports added to `src/`; LF line endings preserved
(hygiene-enforced).【代码实证】
