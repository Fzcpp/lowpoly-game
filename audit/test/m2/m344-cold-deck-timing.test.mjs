// M344: pure-Node toothy tests for the M2 cold-deck timing arm harness.
// Every expected statistic below is hand-computed from the linear-interpolation
// (PERCENTILE.INC) rule; boundary cases sit exactly on 20/25/40/50 and a hair
// past them so a rounding or off-by-one regression turns red.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COLD_DECK_REQUIRED_OUTER_META_FIELDS,
  COLD_DECK_THRESHOLDS,
  summarizeColdDeckMetric,
  classifyColdDeckZone,
  buildColdDeckIntervalRuling,
  resolveColdDeckThresholds,
  expectedColdDeckOrder,
  validateColdDeckAbba,
  partitionColdDeckSamples,
  validateColdDeckOuterMeta,
  buildColdDeckTimingReport,
  buildColdDeckRunPlan,
  createColdDeckBrowserDriver,
} from '../../tools/m2/cold-deck-timing.mjs';

function cleanOuterMeta(overrides = {}) {
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    foreignAccountingConsistent: true,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    probesPass: true,
    preLockProbeRequired: false,
    allLoadsOk: true,
    maxLoadPctObserved: 10,
    functionalPass: true,
    sampleCounts: { 'cold-deck': 16, 'cold-battle': 8, 'steady-deck': 16, 'steady-battle': 16 },
    probes: {
      preWindow: { pass: true, ratioValues: [1, 1.05] },
      postWindow: { pass: true, ratioValues: [0.95, 1] },
      preLock: null,
    },
    inLockPostDriftRatio: 1,
    outerPostDriftRatio: 1,
    windowValid: true,
    ...overrides,
  };
}

function goodSample(arm, pairIndex, runOrder, extra = {}) {
  return {
    arm,
    pairIndex,
    runOrder,
    sampleId: `s${runOrder}`,
    block: 'cold-deck',
    peak: { frameMs: arm === 'audit' ? 12 : 9 },
    syncMs: 3,
    rowT: 80,
    wallToSettled: arm === 'audit' ? 35 : 30,
    assertOk: true,
    targetVisibleEnd: true,
    settled: true,
    cappedOut: false,
    loadPct: 10,
    excluded: false,
    ...extra,
  };
}

function goodSamples(pairs = 8, mutate) {
  const order = expectedColdDeckOrder(pairs * 2);
  const list = order.map((arm, seq) => goodSample(arm, Math.floor(seq / 2), seq));
  if (mutate) mutate(list);
  return list;
}

// --- statistics: exact hand-computed values --------------------------------

test('summarize: exact median/p95/min/max/mean/worst on known arrays', () => {
  // sorted [10..80 step10], median=(40+50)/2=45, p95 pos=6.65 -> 70+0.65*10=76.5
  const s = summarizeColdDeckMetric([10, 20, 30, 40, 50, 60, 70, 80]);
  assert.deepEqual(s, { n: 8, median: 45, p95: 76.5, min: 10, max: 80, mean: 45, worst: 76.5 });

  const one = summarizeColdDeckMetric([7]);
  assert.deepEqual(one, { n: 1, median: 7, p95: 7, min: 7, max: 7, mean: 7, worst: 7 });

  // unsorted input must not be mutated by sorting
  const input = [30, 10, 20];
  const s3 = summarizeColdDeckMetric(input);
  assert.deepEqual(input, [30, 10, 20]);
  assert.equal(s3.median, 20);
  // p95: pos=1.9 -> 20+0.9*10=29
  assert.equal(s3.p95, 29);

  const empty = summarizeColdDeckMetric([]);
  assert.deepEqual(empty, { n: 0, median: null, p95: null, min: null, max: null, mean: null, worst: null });
});

test('summarize: non-finite / non-number / string values throw (no coercion)', () => {
  assert.throws(() => summarizeColdDeckMetric([1, NaN]), TypeError);
  assert.throws(() => summarizeColdDeckMetric([Infinity]), TypeError);
  assert.throws(() => summarizeColdDeckMetric(['12']), TypeError);
  assert.throws(() => summarizeColdDeckMetric([null]), TypeError);
  assert.throws(() => summarizeColdDeckMetric('12'), TypeError);
});

test('summarize: -0 normalizes to +0 and never leaks as data', () => {
  const s = summarizeColdDeckMetric([-0, 0]);
  assert.equal(Object.is(s.median, -0), false);
  assert.equal(s.median, 0);
  assert.equal(s.worst, 0);
});

// --- interval boundaries 20/25/40/50 ----------------------------------------

test('zone boundaries: target inclusive, upper inclusive, past upper is no-go', () => {
  assert.equal(classifyColdDeckZone(19.999, 'frameMs'), 'target-pass');
  assert.equal(classifyColdDeckZone(20, 'frameMs'), 'target-pass');
  assert.equal(classifyColdDeckZone(20.0001, 'frameMs'), 'upper-edge');
  assert.equal(classifyColdDeckZone(25, 'frameMs'), 'upper-edge');
  assert.equal(classifyColdDeckZone(25.0001, 'frameMs'), 'no-go');
  assert.equal(classifyColdDeckZone(40, 'wallToSettled'), 'target-pass');
  assert.equal(classifyColdDeckZone(40.0001, 'wallToSettled'), 'upper-edge');
  assert.equal(classifyColdDeckZone(50, 'wallToSettled'), 'upper-edge');
  assert.equal(classifyColdDeckZone(50.0001, 'wallToSettled'), 'no-go');
  assert.throws(() => classifyColdDeckZone(NaN, 'frameMs'), TypeError);
  assert.throws(() => classifyColdDeckZone(undefined, 'frameMs'), TypeError);
  assert.throws(() => classifyColdDeckZone(10, 'nope'), RangeError);
});

test('interval ruling: worst = max(median, p95) governs, unrounded', () => {
  // median below target but p95 past upper -> no-go (worst rules)
  const r1 = buildColdDeckIntervalRuling({
    frameMs: { median: 18, p95: 25.0004 },
    wallToSettled: { median: 30, p95: 38 },
  });
  assert.equal(r1.frameMs.zone, 'no-go');
  assert.equal(r1.frameMs.accepted, false);
  assert.equal(r1.accepted, false);

  // median exactly at target passes even when p95 sits at target too
  const r2 = buildColdDeckIntervalRuling({
    frameMs: { median: 20, p95: 20 },
    wallToSettled: { median: 40, p95: 40 },
  });
  assert.equal(r2.accepted, true);
  assert.equal(r2.frameMs.upperEdgePass, false);

  // upper-edge without approval rejected; with complete approval accepted
  const dist = { frameMs: { median: 22, p95: 24 }, wallToSettled: { median: 45, p95: 48 } };
  const noAppr = buildColdDeckIntervalRuling(dist);
  assert.equal(noAppr.accepted, false);
  assert.equal(noAppr.frameMs.status, 'upper-edge-not-approved');

  const partial = buildColdDeckIntervalRuling(dist, {
    approvals: { frameMs: { approvedBy: 'chief', decisionRef: 'DECISIONS.md ADR-x' } },
  });
  assert.equal(partial.frameMs.accepted, true);
  assert.equal(partial.wallToSettled.accepted, false, 'wall still lacks approval');
  assert.equal(partial.accepted, false);

  const full = buildColdDeckIntervalRuling(dist, {
    approvals: {
      frameMs: { approvedBy: 'chief', decisionRef: 'DECISIONS.md ADR-x' },
      wallToSettled: { approvedBy: 'user', decisionRef: 'DECISIONS.md ADR-y' },
    },
  });
  assert.equal(full.accepted, true);
  assert.equal(full.frameMs.upperEdgePass, true);

  // blank approver strings do not count as approval
  const blank = buildColdDeckIntervalRuling(dist, {
    approvals: {
      frameMs: { approvedBy: '  ', decisionRef: 'x' },
      wallToSettled: { approvedBy: 'a', decisionRef: '' },
    },
  });
  assert.equal(blank.accepted, false);
});

test('interval ruling: missing/non-finite statistics are invalid, never accepted', () => {
  const r = buildColdDeckIntervalRuling({ frameMs: { median: null, p95: 10 } });
  assert.equal(r.accepted, false);
  assert.equal(r.frameMs.status, 'invalid');
  assert.equal(r.frameMs.worst, null);
  assert.equal(r.wallToSettled.status, 'invalid', 'absent section is invalid, not skipped');
});

test('thresholds: tighten-only, relaxation clamped, collapse falls back', () => {
  const relaxed = resolveColdDeckThresholds({ frameMs: { target: 99, upper: 999 } });
  assert.deepEqual(relaxed.thresholds.frameMs, { target: 20, upper: 25 });
  assert.deepEqual(relaxed.clampedKeys, ['frameMs']);

  const tightened = buildColdDeckIntervalRuling(
    { frameMs: { median: 16, p95: 17 }, wallToSettled: { median: 30, p95: 35 } },
    { thresholds: { frameMs: { target: 15, upper: 25 } } },
  );
  assert.equal(tightened.frameMs.target, 15);
  assert.equal(tightened.frameMs.zone, 'upper-edge', '16 > tightened target 15');
  assert.equal(tightened.frameMs.accepted, false);

  const collapsed = resolveColdDeckThresholds({ frameMs: { target: 30, upper: 10 } });
  assert.deepEqual(collapsed.thresholds.frameMs, { target: 20, upper: 25 });
  assert.deepEqual(COLD_DECK_THRESHOLDS.frameMs, { target: 20, upper: 25 }, 'defaults never mutated');
});

// --- ABBA --------------------------------------------------------------------

test('expectedColdDeckOrder: ABBA superblocks, exact sequence', () => {
  assert.deepEqual(expectedColdDeckOrder(0), []);
  assert.deepEqual(expectedColdDeckOrder(2), ['audit', 'native']);
  assert.deepEqual(expectedColdDeckOrder(4), ['audit', 'native', 'native', 'audit']);
  assert.deepEqual(
    expectedColdDeckOrder(8),
    ['audit', 'native', 'native', 'audit', 'native', 'audit', 'audit', 'native'],
  );
  assert.throws(() => expectedColdDeckOrder(-1), RangeError);
  assert.throws(() => expectedColdDeckOrder(2.5), RangeError);
});

test('validateColdDeckAbba: good plan passes; swapped/imbalanced/gapped rejected', () => {
  const { kept } = partitionColdDeckSamples(goodSamples(8));
  const ok = validateColdDeckAbba(kept);
  assert.equal(ok.ok, true);
  assert.equal(ok.pairs, 8);

  // swap the two runs of pair 0 -> order + adjacency both break
  const swapped = goodSamples(8, (list) => {
    const a = list[0]; const b = list[1];
    list[0] = { ...b, runOrder: 0 }; list[1] = { ...a, runOrder: 1 };
  });
  const bad = validateColdDeckAbba(partitionColdDeckSamples(swapped).kept);
  assert.equal(bad.ok, false);

  // missing native half of a pair
  const incomplete = goodSamples(8).filter((s) => !(s.pairIndex === 3 && s.arm === 'native'));
  const inc = validateColdDeckAbba(partitionColdDeckSamples(incomplete).kept);
  assert.equal(inc.ok, false);
  assert.ok(inc.problems.some((p) => p.includes('incomplete')));

  // pairIndex gap (pairs 0..7 minus pair 5 entirely) with runOrder re-packed
  const gapped = goodSamples(8)
    .filter((s) => s.pairIndex !== 5)
    .map((s, i) => ({ ...s, runOrder: i }));
  const gap = validateColdDeckAbba(partitionColdDeckSamples(gapped).kept);
  assert.equal(gap.ok, false);
  assert.ok(gap.problems.some((p) => p.includes('gap')));

  // duplicate runOrder
  const dup = goodSamples(8, (list) => { list[3] = { ...list[3], runOrder: 2 }; });
  assert.equal(validateColdDeckAbba(partitionColdDeckSamples(dup).kept).ok, false);
});

// --- partitioning: completeness, malformed, adversarial ----------------------

test('partition: good samples kept as fresh copies immune to later mutation', () => {
  const samples = goodSamples(2);
  const { kept, excluded } = partitionColdDeckSamples(samples);
  assert.equal(kept.length, 4);
  assert.equal(excluded.length, 0);
  samples[0].peak.frameMs = 9999;
  samples[0].arm = 'native';
  assert.equal(kept[0].frameMs, 12);
  assert.equal(kept[0].arm, 'audit');
  assert.equal(Object.isFrozen(kept), true, 'returned copies are frozen against mutation');
});

test('partition: unsettled / capped / invisible / unhealthy samples excluded with reasons', () => {
  const cases = [
    [{ settled: false }, 'not-settled'],
    [{ cappedOut: true }, 'capped-out'],
    [{ assertOk: false }, 'assertOk-false'],
    [{ targetVisibleEnd: false }, 'targetVisibleEnd-false'],
    [{ wallToSettled: null }, 'wallToSettled-missing'],
    [{ syncMs: undefined }, 'syncMs-missing'],
    [{ rowT: NaN }, 'rowT-missing'],
    // fixed cap window masquerading as settled wall clock: still excluded
    // because settled !== true even though a number is present
    [{ settled: false, wallToSettled: 2400 }, 'not-settled'],
    [{ loadPct: 60 }, 'loadPct>=60'],
    [{ loadPct: 'high' }, 'loadPct-invalid'],
    [{ excluded: true, excludeReason: 'protocol' }, 'explicit-excluded:protocol'],
    [{ block: 'cold-battle' }, 'unknown-block'],
    [{ arm: 'typora-old' }, 'unknown-arm'],
    [{ peak: { frameMs: '12' } }, 'peak-frameMs-missing'],
    [{ peak: null }, 'peak-frameMs-missing'],
  ];
  for (const [extra, needle] of cases) {
    const { kept, excluded } = partitionColdDeckSamples([goodSample('audit', 0, 0, extra)]);
    assert.equal(kept.length, 0, `expected exclusion for ${needle}`);
    assert.ok(
      excluded[0].reasons.some((r) => r.includes(needle)),
      `reason ${needle} missing in ${JSON.stringify(excluded[0].reasons)}`,
    );
  }
  // load just under the bar is kept; loadPct null/absent is kept (not observed)
  assert.equal(partitionColdDeckSamples([goodSample('audit', 0, 0, { loadPct: 59.9 })]).kept.length, 1);
  assert.equal(partitionColdDeckSamples([goodSample('audit', 0, 0, { loadPct: null })]).kept.length, 1);
});

test('partition: snake_case aliases, inherited fields and throwing getters fail closed', () => {
  // snake_case twin keys are ignored -> camelCase metrics read as missing
  const snake = goodSample('audit', 0, 0);
  delete snake.wallToSettled;
  snake.wall_to_settled = 35;
  const snakeRes = partitionColdDeckSamples([snake]);
  assert.equal(snakeRes.kept.length, 0);
  assert.ok(snakeRes.excluded[0].reasons.some((r) => r.includes('wallToSettled-missing')));

  // inherited (prototype) fields do not count as own evidence
  const proto = { wallToSettled: 35, syncMs: 3, rowT: 80, peak: { frameMs: 12 } };
  const child = Object.create(proto);
  Object.assign(child, {
    arm: 'audit', pairIndex: 0, runOrder: 0, sampleId: 'inh', block: 'cold-deck',
    assertOk: true, targetVisibleEnd: true, settled: true, cappedOut: false, loadPct: 1,
  });
  const inhRes = partitionColdDeckSamples([child]);
  assert.equal(inhRes.kept.length, 0, 'inherited wallToSettled must not be trusted');

  // null-prototype records still work when every field is own
  const nullProto = Object.assign(Object.create(null), goodSample('audit', 0, 0));
  assert.equal(partitionColdDeckSamples([nullProto]).kept.length, 1);

  // a throwing getter marks the record unreadable, excluded, never thrown
  const evil = goodSample('audit', 0, 0);
  Object.defineProperty(evil, 'wallToSettled', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  const evilRes = partitionColdDeckSamples([evil]);
  assert.equal(evilRes.kept.length, 0);
  assert.ok(evilRes.excluded[0].reasons.some((r) => r.includes('unreadable')));

  // getter that changes its answer between reads: single-read snapshot wins
  let wallReads = 0;
  const flaky = goodSample('audit', 0, 0);
  Object.defineProperty(flaky, 'wallToSettled', {
    enumerable: true,
    get() { wallReads += 1; return wallReads === 1 ? 35 : 99999; },
  });
  const flakyRes = partitionColdDeckSamples([flaky]);
  assert.equal(wallReads, 1, 'field must be read exactly once');
  assert.equal(flakyRes.kept[0].wallToSettled, 35);
});

test('partition: non-array input and non-object records fail closed', () => {
  const notArr = partitionColdDeckSamples(null);
  assert.equal(notArr.kept.length, 0);
  assert.ok(notArr.excluded.some((e) => e.reasons.includes('samples-not-an-array')));
  const mixed = partitionColdDeckSamples([null, 42, 'x', goodSample('audit', 0, 0)]);
  assert.equal(mixed.kept.length, 1);
  assert.equal(mixed.excluded.length, 3);
});

// --- outerMeta consumption ---------------------------------------------------

test('outerMeta: clean wrapper output recomputes windowValid=true', () => {
  const v = validateColdDeckOuterMeta(cleanOuterMeta(), { expectedColdSamples: 16 });
  assert.equal(v.structOk, true);
  assert.equal(v.windowValid, true);
  assert.equal(v.exclusiveWindow, true);
  assert.deepEqual(v.missingFields, []);
  assert.equal(COLD_DECK_REQUIRED_OUTER_META_FIELDS.length, 27);
});

test('outerMeta: each missing field, conflict and drift failure is caught', () => {
  for (const field of COLD_DECK_REQUIRED_OUTER_META_FIELDS) {
    const meta = cleanOuterMeta();
    delete meta[field];
    const v = validateColdDeckOuterMeta(meta, { expectedColdSamples: 16 });
    assert.equal(v.windowValid, false, `missing ${field} must fail`);
    assert.ok(v.missingFields.includes(field), `missingFields must name ${field}`);
  }

  // self-reported true contradicted by recomputation -> conflict, false
  const conflict = validateColdDeckOuterMeta(
    cleanOuterMeta({ foreignChromeMax: 2 }),
    { expectedColdSamples: 16 },
  );
  assert.equal(conflict.windowValid, false);
  assert.ok(conflict.problems.some((p) => p.includes('self-report-conflict')));

  // post-window probe drift past 25% -> recomputation fails the window
  const driftMeta = cleanOuterMeta();
  driftMeta.probes = { ...driftMeta.probes, postWindow: { pass: true, ratioValues: [1.4] } };
  const drift = validateColdDeckOuterMeta(driftMeta, { expectedColdSamples: 16 });
  assert.equal(drift.windowValid, false);
  assert.ok(drift.failedChecks.includes('postWindowProbeWithin25Pct'));

  // sampleCounts mismatch against the arms actually kept
  const countBad = validateColdDeckOuterMeta(cleanOuterMeta(), { expectedColdSamples: 15 });
  assert.equal(countBad.structOk, false);
  assert.ok(countBad.problems.some((p) => p.includes('sampleCounts')));

  // non-object / null-prototype handling
  assert.equal(validateColdDeckOuterMeta(null).windowValid, false);
  assert.equal(validateColdDeckOuterMeta('x').windowValid, false);
  const np = Object.assign(Object.create(null), cleanOuterMeta());
  assert.equal(validateColdDeckOuterMeta(np, { expectedColdSamples: 16 }).windowValid, true);
});

test('outerMeta: throwing getter field fails closed without throwing', () => {
  const meta = cleanOuterMeta();
  Object.defineProperty(meta, 'probes', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  const v = validateColdDeckOuterMeta(meta, { expectedColdSamples: 16 });
  assert.equal(v.windowValid, false);
  assert.ok(v.missingFields.includes('probes'));
});

// --- full report -------------------------------------------------------------

test('full report: 8 ABBA pairs + clean outerMeta -> ok with exact stats', () => {
  const r = buildColdDeckTimingReport({
    samples: goodSamples(8),
    outerMeta: cleanOuterMeta(),
    generatedAt: '2026-12-26T00:00:00.000Z',
  });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.accepted, true);
  assert.equal(r.arms.audit.n, 8);
  assert.equal(r.arms.native.n, 8);
  assert.deepEqual(
    { median: r.arms.audit.frameMs.median, p95: r.arms.audit.frameMs.p95, worst: r.arms.audit.frameMs.worst },
    { median: 12, p95: 12, worst: 12 },
  );
  assert.equal(r.arms.audit.wallToSettled.worst, 35);
  assert.equal(r.arms.audit.syncMs.median, 3);
  assert.equal(r.arms.audit.rowT.median, 80);
  assert.equal(r.pairs.frameMs.n, 8);
  assert.equal(r.pairs.frameMs.medianDiff, 3);
  assert.equal(r.pairs.frameMs.winsNative, 8);
  assert.equal(r.pairs.frameMs.winsAudit, 0);
  assert.equal(r.nativeCheck.ok, true);
  assert.equal(r.intervalRuling.frameMs.zone, 'target-pass');
  assert.equal(r.outerMetaCheck.windowValid, true);
});

test('full report: fails closed on every single defect (mutation table)', () => {
  const base = () => ({
    samples: goodSamples(8),
    outerMeta: cleanOuterMeta(),
    generatedAt: '2026-12-26T00:00:00.000Z',
  });
  const defects = [
    ['one excluded sample', (i) => { i.samples[0] = goodSample('audit', 0, 0, { settled: false }); }],
    ['audit arm short by one', (i) => { i.samples = i.samples.filter((s) => s.sampleId !== 's0'); i.outerMeta = cleanOuterMeta({ sampleCounts: { 'cold-deck': 15, 'cold-battle': 8, 'steady-deck': 16, 'steady-battle': 16 } }); }],
    ['frameMs past upper', (i) => { for (const s of i.samples) if (s.arm === 'audit') s.peak = { frameMs: 26 }; }],
    ['wallToSettled past upper', (i) => { for (const s of i.samples) if (s.arm === 'audit') s.wallToSettled = 55; }],
    ['upper-edge without approval', (i) => { for (const s of i.samples) if (s.arm === 'audit') s.peak = { frameMs: 23 }; }],
    ['native single-shot', (i) => { i.samples = i.samples.slice(0, 9); }],
    ['outerMeta missing', (i) => { delete i.outerMeta; }],
    ['outerMeta window invalid', (i) => { i.outerMeta = cleanOuterMeta({ preChromeCount: 1 }); }],
    ['ABBA broken', (i) => { const t = i.samples[1]; i.samples[1] = { ...i.samples[2], runOrder: 1 }; i.samples[2] = { ...t, runOrder: 2 }; }],
    ['no samples', (i) => { i.samples = []; }],
    ['samples not array', (i) => { i.samples = null; }],
  ];
  for (const [label, defect] of defects) {
    const input = base();
    defect(input);
    const r = buildColdDeckTimingReport(input);
    assert.equal(r.ok, false, `${label} must fail closed`);
    assert.ok(r.problems.length > 0, `${label} must carry problems`);
  }
  // the upper-edge defect becomes ok=... still false overall because intervals
  // not accepted, but with approvals it must fully pass (tooth both ways)
  const approved = base();
  for (const s of approved.samples) if (s.arm === 'audit') s.peak = { frameMs: 23 };
  approved.approvals = { frameMs: { approvedBy: 'chief', decisionRef: 'DECISIONS.md ADR-x' } };
  const okReport = buildColdDeckTimingReport(approved);
  assert.equal(okReport.ok, true, JSON.stringify(okReport.problems));
});

test('full report: native minimum scales with pairs (n>=max(8,ceil(pairs/2)))', () => {
  // 20 pairs -> 40 runs; drop 9 native samples (re-packed) -> 11 native left,
  // still >= ceil(20/2)=10 but pairs break; instead verify requiredNative math
  // through a 4-pair window: required = max(8, 2) = 8 > 4 native -> fail.
  const r = buildColdDeckTimingReport({
    samples: goodSamples(4),
    outerMeta: cleanOuterMeta({ sampleCounts: { 'cold-deck': 8, 'cold-battle': 8, 'steady-deck': 16, 'steady-battle': 16 } }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.nativeCheck.requiredNative, 8);
  assert.equal(r.nativeCheck.nNative, 4);
});

test('full report: returned report is frozen and immune to input mutation', () => {
  const samples = goodSamples(8);
  const meta = cleanOuterMeta();
  const r = buildColdDeckTimingReport({ samples, outerMeta: meta });
  samples[0].peak.frameMs = 9999;
  meta.foreignChromeMax = 99;
  assert.equal(r.arms.audit.frameMs.median, 12);
  assert.equal(r.ok, true);
  assert.throws(() => { r.arms.audit.n = 0; }, TypeError);
});

// --- browser driver interface ------------------------------------------------

test('run plan + driver: steps stamped from plan, contexts closed, unwired driver refuses', async () => {
  const plan = buildColdDeckRunPlan({ pairs: 2 });
  assert.equal(plan.steps.length, 4);
  assert.deepEqual(plan.steps.map((s) => s.arm), ['audit', 'native', 'native', 'audit']);
  assert.deepEqual(plan.steps.map((s) => s.pairIndex), [0, 0, 1, 1]);
  assert.ok(plan.steps.every((s) => s.freshContext === true && s.block === 'cold-deck'));
  assert.throws(() => buildColdDeckRunPlan({ pairs: 0 }), RangeError);

  const closed = [];
  const driver = createColdDeckBrowserDriver({
    newContext: async (step) => ({ id: step.seq, close: async () => { closed.push(step.seq); } }),
    measure: async (ctx, step) => ({
      // payload tries to spoof arm/order; the driver must overwrite from plan
      arm: 'spoofed', pairIndex: 99, runOrder: 99, block: 'spoofed',
      peak: { frameMs: 12 }, syncMs: 3, rowT: 80, wallToSettled: 35,
      assertOk: true, targetVisibleEnd: true, settled: true, cappedOut: false, loadPct: 5,
      sampleId: `m${step.seq}`,
    }),
  });
  assert.equal(driver.wired, true);
  const records = await driver.runPlan(plan);
  assert.deepEqual(closed, [0, 1, 2, 3], 'every context closed, in order');
  assert.deepEqual(records.map((r) => r.arm), ['audit', 'native', 'native', 'audit']);
  assert.deepEqual(records.map((r) => r.runOrder), [0, 1, 2, 3]);
  const { kept } = partitionColdDeckSamples(records);
  assert.equal(kept.length, 4, 'driver records feed the partitioner directly');

  const unwired = createColdDeckBrowserDriver({});
  assert.equal(unwired.wired, false);
  await assert.rejects(() => unwired.runPlan(plan), /not wired/);
});
