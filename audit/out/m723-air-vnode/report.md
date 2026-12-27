# M723 air-vnode remaining follow-ups from M697 report

Scope read (wt-723, base tower-base-20261224 @ 48459b56): audit/src/air-vnode/{nodes,style,style-grammar,query,document}.mjs,
test/air-vnode/*.test.mjs incl. m689/m697 gap-fixes, out/m689-air-vnode/report.md (M697 commits
3383ae1c/88917ff1 carry no out/ report; the m697-gap-fixes header + commit bodies were the M697 record).
Baseline (pure Node, no Chrome/cargo/npm install): `node --test test/air-vnode/*.test.mjs` before fixes = 286 pass / 0 fail.
Evidence tags: [code] static, [probe] executed pre/post-fix, [spec] HTML Living Standard
(HTMLFormControlsCollection / RadioNodeList / HTMLOptionsCollection / ValidityState / week value sanitization).

## Confirmed gaps (pre-fix probes) and disposition

| # | Gap (file) | Probe evidence | Sev | Fix |
|---|---|---|---|---|
| F1 | `form.elements` fresh snapshot per read, no retained identity [code+probe]: VElement.elements returned formElementsOf(this) (nodes.mjs), so a held collection never reflected DOM/form=/id changes; namedItem returned the first name match (radio groups collapsed to one input, wrong `.value`). | `f.elements === f.elements` false; held coll length stayed 1 after appendChild; radio namedItem returned r1 with value '1' regardless of checked state. | med | YES localized: createLiveFormElements mirrors the M697 live-options shape (stable identity, length/index/item/array methods re-derive per read, index/length writes no-op). namedItem applies HTMLFormControlsCollection rules [spec]: unique match → element; multiple matches → stable RadioNodeList view (live length/index/item; value = first checked member's value, else first member; setter checks only the value-matching input member). |
| F2 | HTMLOptionsCollection mutators missing [code+probe]: live options proxy exposed neither add nor remove and treated length writes as no-ops, although select.add/remove/length already existed. | `typeof opts.add`/`opts.remove` undefined; opts.add(c) threw TypeError; opts.length=99 no-op (M697 test even asserted it). | med | YES localized: options.add/remove delegate to the select surface (add throws TypeError for non option/optgroup; remove(index) detaches; no-arg remove() throws TypeError per WebIDL required arg [spec]); options.length forwards to select.length (truncate/pad). selectedOptions stays read-only. M697 assertion updated (see below). |
| F3 | duplicate-id form= resolution [code+probe]: collectFormsById keeps the tree-order first <form>; already consistent across .form, form.elements and validation (M697). Residual edges were untested: removal of the first form rebinds to the next same-id form; detached forms root their own subtree. | Probes 2a–2e all spec-consistent pre-fix; new tests lock the behavior (incl. validation owner). | low | NO code; focused tests in m723-gap-fixes.test.mjs ('duplicate-id form= resolution...'). |
| F4 | week value sanitization rejects all W53 years [code+probe]: sanitizeInputValue week regex capped at 5[0-2]. | `2020-W53`, `2015-W53`, `2004-W53` all read '' pre-fix. | low | YES localized: W53 accepted iff isoYearHas53Weeks(year) (Jan 1 Thu, or leap year Jan 1 Wed) [spec]. |
| F5 | validity snapshot identity [code+probe]: computeValidity returned a fresh object per read; held references never reflected mutations (M689 deferred note). | `i.validity === i.validity` false; held v.valid stayed false after value set. | low | YES localized: createValidityState — one stable object per control with per-flag live getters (valid = negation); writes ignored. computeValidity unchanged as the single derivation source. |

Not fixed (documented, out of this mission's named gaps): badInput stays false (date/number
unparseable-entry modelling, M689 deferred); fieldset/legend disabled inheritance; validity
flag set stays the M689 ten-flag subset. No change to formElementsOf's owner algorithm
(M697), style grammar (M697 C1), or the input sanitization set beyond week W53.

## Fixes landed (Phase 2, additive/localized, in scope)

- F1 (nodes.mjs): createLiveFormElements + createRadioNodeList/radioNodeListFor; VElement.elements
  now returns a per-form cached live collection (undefined on non-forms, unchanged).
  formElementsOf itself is untouched (fresh NodeList per call, still used internally by
  validation/reset with identical semantics).
- F2 (nodes.mjs): createLiveOptionCollection gains add/remove mutators (options only) and a
  length-write forward to select.length; selectedOptions unchanged (read-only).
- F4 (nodes.mjs): isoYearHas53Weeks helper; week branch accepts 53 only in 53-week years.
- F5 (nodes.mjs): createValidityState live getters; installValidationSurface caches one per control.
- Header comment in nodes.mjs updated (M723 bullet). RadioNodeList is array-backed like the
  live collections (Array.isArray true) — discriminated from form.elements entries by its
  length/value/item surface; a name-matched view also cannot be confused with a single element
  because namedItem returns the element itself when the match is unique.

## Tests

- New audit/test/air-vnode/m723-gap-fixes.test.mjs (7 tests): live form.elements identity +
  DOM/form=/id liveness; RadioNodeList (identity, length/index/item, value derivation + setter,
  membership liveness); HTMLOptionsCollection mutators (add/before/optgroup/TypeError,
  remove/index/no-arg-throw, length truncate/pad, selectedOptions read-only); duplicate-id
  resolution (first-wins, removal rebind, id rename, validation owner); week W53 matrix
  (2015/2020/2004 vs 2019/2021/2005 + range rejects); live ValidityState; perf guard.
- Updated one M697 assertion that encoded the old never-mutate contract:
  m697-gap-fixes.test.mjs 'options collection is live...' — dropped `opts.length = 99`
  (now forwards to select.length per spec; covered in the M723 test instead).

## Self-review

1. Mission mapped: report (this file) + four localized fixes with focused tests + duplicate-id
   lock-in tests; one pre-existing assertion updated with an explanatory comment (M697 contract
   superseded by F2). Reviewer note: the first RadioNodeList cut threw 'Cannot redefine property:
   length' (Array length is non-configurable) — fixed by serving length via the proxy get trap;
   caught by the new test before any claim.
2. Edge matrix in tests: held-reference liveness across append/remove/form= reassign/id+name
   rename; unique vs group namedItem; checked-member fallback to first member; no-arg
   options.remove() TypeError; truncate/pad lengths; 53-week year table incl. leap-year Wed
   rule; live validity across value/custom/range mutations; non-form/undefined surfaces kept.
3. Anti-quadratic: live reads re-walk the same trees formElementsOf/selectOptionList already
   walk per read (M697 precedent); perf guard reads a 300-control form 100x + full iteration.
4. Backward compat: air-vnode 293/293 (286 baseline + 7 new), air-input 217/217,
   air-style 350/350, air-layout 425/425, air-web-boot 238/238, air-canvas-host 240/240,
   air-render 168/168, air-webhost 244/244, air-sample-runner 120/120 — all exit 0.
5. Mutation teeth: reverting createLiveFormElements turns F1 tests red (identity false);
   reverting options mutators turns F2 red (add undefined); reverting the week rule turns F4
   red ('2020-W53' → ''); reverting createValidityState turns F5 red (identity false).
6. Headers accurate: nodes.mjs header states the M723 contracts; m697 test comment updated.
7. Hygiene: only scope files touched (audit/src/air-vnode/nodes.mjs,
   audit/test/air-vnode/{m723-gap-fixes.test.mjs,m697-gap-fixes.test.mjs},
   audit/out/m723-air-vnode/report.md); LF; src zero node: imports (hygiene test green).

## Verification

- Directed (this worktree, pure Node): `node --test test/air-vnode/*.test.mjs` — 293 pass / 0 fail exit 0;
  `node --test test/air-input/*.test.mjs` — 217/217 exit 0; `node --test test/air-style/*.test.mjs` — 350/350 exit 0;
  `node --test test/air-layout/*.test.mjs` — 425/425 exit 0; `node --test test/air-web-boot/*.test.mjs` — 238/238 exit 0;
  `node --test test/air-canvas-host/*.test.mjs` — 240/240 exit 0; `node --test test/air-render/*.test.mjs` — 168/168 exit 0;
  `node --test test/air-webhost/*.test.mjs` — 244/244 exit 0; `node --test test/air-sample-runner/*.test.mjs` — 120/120 exit 0.
  No Chrome/cargo/npm install used. Full `npm test` not run (directed module suites per mission scope;
  the known wall-clock flake in review-round1 can flip under full-suite load).
