// M344: M2 formal-gate cold-deck timing arm harness (pure Node, fail-closed).
//
// Scope: the cold-deck trajectory (title -> deck, clickSel `[data-action="play"]`
// -> `#screen-deck`, see tools/bench-baseline/page-hooks.mjs BLOCK_SPECS) measured
// on two arms -- the audit opt-in arm and the native (original Chrome) arm --
// under the docs/06 caliber:
//   - dual caliber, never mixed: peak frameMs (caliber A) and click-to-settled
//     wall clock wallToSettled (caliber B, >=3 clean rAF + gl.finish checkpoint,
//     click -> settled), plus syncMs / rowT disclosure (SS2.3/SS3 trap #7/#8);
//   - interval ruling on worst = max(median, p95): frameMs target 20 / upper 25,
//     wallToSettled target 40 / upper 50 (SS2.3). worst <= target -> target-pass;
//     target < worst <= upper -> upper-edge (needs explicit upper-edge-pass with
//     approver + decision ref); worst > upper -> no-go, never accepted;
//   - strict ABBA interleaving per SS4.4 (per-pair fresh context on the real
//     driver), native arm n >= max(8, ceil(nPairs / 2)) -- never a single shot;
//   - clean-window outerMeta (SS4.3, 27 required fields) is consumed as raw
//     evidence and recomputed via perf-gate evaluateCleanWindow; a self-reported
//     windowValid===true that the recomputation rejects is a hard conflict.
//
// Honesty boundaries:
//   - This module is pure Node statistics/validation. It never launches a
//     browser; the browser driver below is an interface whose real wiring
//     (Playwright launch + page-hooks install) is supplied by the caller and
//     was NOT exercised here. Numbers produced without a windowValid=true
//     outerMeta are diagnostic only and ok stays false.
//   - Statistics are computed on unrounded values; rounding a boundary value
//     (e.g. 25.0004 -> 25) must never flip a ruling, so no roundTo is applied
//     before classification. Quantiles use linear interpolation
//     (PERCENTILE.INC, same caliber as bench-baseline stats.quantile).
//   - Every input record is snapshotted exactly once (own properties only,
//     camelCase keys only). Inherited properties, snake_case aliases, values
//     behind throwing getters, NaN/Infinity and string numbers are all treated
//     as missing/invalid and fail closed -- never coerced, never trusted.
//   - No wallMs/cap window is ever accepted as wallToSettled; a sample without
//     a settled wallToSettled value is excluded and breaks ok.

import { evaluateCleanWindow } from '../../src/perf-gate/window-validator.mjs';
import { M1_FORMAL_REQUIRED_OUTER_META_FIELDS } from '../m1/formal-gate-schema.mjs';

export const COLD_DECK_SCHEMA_VERSION = 'audit-m2-cold-deck-timing/1';
export const COLD_DECK_BLOCK = 'cold-deck';
export const COLD_DECK_ARMS = Object.freeze(['audit', 'native']);
export const COLD_DECK_MIN_PER_ARM = 8;
export const COLD_DECK_MIN_NATIVE = 8;
export const COLD_DECK_DEFAULT_MAX_LOAD_PCT = 60;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

export const COLD_DECK_THRESHOLDS = deepFreeze({
  frameMs: { target: 20, upper: 25 },
  wallToSettled: { target: 40, upper: 50 },
});

export const COLD_DECK_INTERVAL_ZONES = Object.freeze({
  targetPass: 'target-pass',
  upperEdge: 'upper-edge',
  noGo: 'no-go',
});

// The 27 SS4.3 outerMeta evidence fields, single-sourced from the M1 formal
// schema so the cold-deck arm can never drift from the clean-window wrapper.
export const COLD_DECK_REQUIRED_OUTER_META_FIELDS = Object.freeze([
  ...M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
]);

// Trajectory spec, aligned with bench-baseline page-hooks BLOCK_SPECS.cold-deck.
export const COLD_DECK_TRAJECTORY = deepFreeze({
  block: COLD_DECK_BLOCK,
  clickSel: '[data-action="play"]',
  targetSel: '#screen-deck',
  targetScreen: 'deck',
  capFrames: 60,
  capMs: 2400,
  settle: {
    // SS2.3 settled endpoint: business assertion true + box within 0.5px +
    // >=3 clean rAF with no new layout / re-bake, then one gl.finish().
    minCleanRaf: 3,
    glFinishCheckpoint: true,
  },
  arms: COLD_DECK_ARMS,
});

// ---------------------------------------------------------------------------
// Safe single-read accessors (own properties only; getters read exactly once)
// ---------------------------------------------------------------------------

const READ_FAILED = Symbol('cold-deck-read-failed');

function hasOwn(obj, key) {
  try {
    return Object.prototype.hasOwnProperty.call(obj, key);
  } catch {
    return false;
  }
}

function safeGet(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_FAILED;
  }
}

function ownProp(obj, key) {
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  if (!hasOwn(obj, key)) return undefined;
  return safeGet(obj, key);
}

function isPlainObject(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeFinite(value) {
  return isFiniteNumber(value) && value >= 0;
}

function normZero(value) {
  return value === 0 ? 0 : value;
}

function safeShow(value) {
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

// Deep plain snapshot for outerMeta evidence: copies own enumerable data from
// plain objects/arrays exactly once per key; any throwing getter marks the
// whole subtree unreadable instead of propagating.
function snapshotPlain(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') {
    return { value, ok: true };
  }
  if (seen.has(value)) return { value: null, ok: false };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      let len;
      try {
        len = value.length;
      } catch {
        return { value: null, ok: false };
      }
      if (typeof len !== 'number' || !Number.isInteger(len) || len < 0) return { value: null, ok: false };
      for (let i = 0; i < len; i += 1) {
        const item = safeGet(value, i);
        if (item === READ_FAILED) return { value: null, ok: false };
        const sub = snapshotPlain(item, seen);
        if (!sub.ok) return { value: null, ok: false };
        out.push(sub.value);
      }
      return { value: out, ok: true };
    }
    const out = {};
    let keys;
    try {
      keys = Object.keys(value);
    } catch {
      return { value: null, ok: false };
    }
    for (const key of keys) {
      const item = safeGet(value, key);
      if (item === READ_FAILED) return { value: null, ok: false };
      const sub = snapshotPlain(item, seen);
      if (!sub.ok) return { value: null, ok: false };
      // defineProperty (not assignment) so a '__proto__' key stays inert data.
      Object.defineProperty(out, key, {
        value: sub.value, enumerable: true, writable: true, configurable: true,
      });
    }
    return { value: out, ok: true };
  } finally {
    seen.delete(value);
  }
}

// ---------------------------------------------------------------------------
// Statistics (strict: finite numbers only, no coercion, unrounded results)
// ---------------------------------------------------------------------------

function snapshotFiniteValues(values, name) {
  if (!Array.isArray(values)) throw new TypeError(`${name} must be an array`);
  const out = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = safeGet(values, i);
    if (v === READ_FAILED || !isFiniteNumber(v)) {
      throw new TypeError(`${name}[${i}] must be a finite number, got ${v === READ_FAILED ? '[unreadable]' : safeShow(v)}`);
    }
    out.push(normZero(v));
  }
  return out;
}

function quantileOf(sorted, q) {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * median/p95/min/max/mean/worst for one metric. Empty input yields all-null
 * statistics (never 0-as-data); worst = max(median, p95).
 */
export function summarizeColdDeckMetric(values) {
  const vals = snapshotFiniteValues(values, 'values');
  if (!vals.length) {
    return { n: 0, median: null, p95: null, min: null, max: null, mean: null, worst: null };
  }
  const sorted = vals.slice().sort((a, b) => a - b);
  const median = quantileOf(sorted, 0.5);
  const p95 = quantileOf(sorted, 0.95);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  return {
    n: vals.length,
    median,
    p95,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean,
    worst: Math.max(median, p95),
  };
}

// ---------------------------------------------------------------------------
// Thresholds: tighten-only resolution (custom values may only get stricter)
// ---------------------------------------------------------------------------

function resolveMetricThreshold(metric, raw) {
  const def = COLD_DECK_THRESHOLDS[metric];
  const defaults = { target: def.target, upper: def.upper };
  if (raw === undefined) return { applied: defaults, clamped: false };
  if (!isPlainObject(raw)) return { applied: defaults, clamped: true };
  const rawTarget = ownProp(raw, 'target');
  const rawUpper = ownProp(raw, 'upper');
  let clamped = false;
  let target = def.target;
  let upper = def.upper;
  if (rawTarget !== undefined) {
    if (isFiniteNumber(rawTarget) && rawTarget > 0) {
      target = Math.min(def.target, rawTarget);
      if (target !== rawTarget) clamped = true;
    } else clamped = true;
  }
  if (rawUpper !== undefined) {
    if (isFiniteNumber(rawUpper) && rawUpper > 0) {
      upper = Math.min(def.upper, rawUpper);
      if (upper !== rawUpper) clamped = true;
    } else clamped = true;
  }
  if (!(target > 0 && upper > target)) {
    // A tightening that collapses the interval falls back to the defaults.
    return { applied: defaults, clamped: true };
  }
  return { applied: { target, upper }, clamped };
}

export function resolveColdDeckThresholds(rawInput) {
  const raw = isPlainObject(rawInput) ? rawInput : {};
  const frame = resolveMetricThreshold('frameMs', ownProp(raw, 'frameMs'));
  const wall = resolveMetricThreshold('wallToSettled', ownProp(raw, 'wallToSettled'));
  const clampedKeys = [];
  if (frame.clamped) clampedKeys.push('frameMs');
  if (wall.clamped) clampedKeys.push('wallToSettled');
  return deepFreeze({
    thresholds: { frameMs: frame.applied, wallToSettled: wall.applied },
    clampedKeys,
  });
}

export function classifyColdDeckZone(worst, metric) {
  if (!Object.prototype.hasOwnProperty.call(COLD_DECK_THRESHOLDS, metric)) {
    throw new RangeError(`unknown cold-deck metric: ${safeShow(metric)}`);
  }
  if (!isFiniteNumber(worst)) {
    throw new TypeError(`worst must be a finite number, got ${safeShow(worst)}`);
  }
  const { target, upper } = COLD_DECK_THRESHOLDS[metric];
  if (worst <= target) return COLD_DECK_INTERVAL_ZONES.targetPass;
  if (worst <= upper) return COLD_DECK_INTERVAL_ZONES.upperEdge;
  return COLD_DECK_INTERVAL_ZONES.noGo;
}

function validApproval(section) {
  if (!isPlainObject(section)) return { ok: false, approvedBy: null, decisionRef: null };
  const approvedBy = ownProp(section, 'approvedBy');
  const decisionRef = ownProp(section, 'decisionRef');
  const ok = typeof approvedBy === 'string' && approvedBy.trim().length > 0
    && typeof decisionRef === 'string' && decisionRef.trim().length > 0;
  return {
    ok,
    approvedBy: typeof approvedBy === 'string' ? approvedBy : null,
    decisionRef: typeof decisionRef === 'string' ? decisionRef : null,
  };
}

/**
 * Build the SS2.3 interval ruling input for one arm's distributions.
 * distributions: { frameMs: {median, p95}, wallToSettled: {median, p95} }
 * options: { approvals: {frameMs:{approvedBy,decisionRef}, wallToSettled:{...}},
 *            thresholds: tighten-only override }
 * Pure and fail-closed: missing/non-finite statistics rule 'invalid' and are
 * never accepted; an upper-edge zone without a complete approval is rejected.
 */
export function buildColdDeckIntervalRuling(distributions, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const { thresholds, clampedKeys } = resolveColdDeckThresholds(ownProp(opts, 'thresholds'));
  const approvals = ownProp(opts, 'approvals');
  const dist = isPlainObject(distributions) ? distributions : {};
  const ruling = {};
  let acceptedAll = true;
  const problems = [];
  for (const metric of ['frameMs', 'wallToSettled']) {
    const { target, upper } = thresholds[metric];
    const section = ownProp(dist, metric);
    const median = isPlainObject(section) ? ownProp(section, 'median') : undefined;
    const p95 = isPlainObject(section) ? ownProp(section, 'p95') : undefined;
    const approval = validApproval(isPlainObject(approvals) ? ownProp(approvals, metric) : undefined);
    let entry;
    if (!isFiniteNumber(median) || !isFiniteNumber(p95)) {
      entry = {
        zone: null, status: 'invalid', worst: null, median: null, p95: null,
        target, upper, upperEdgePass: false,
        approvedBy: approval.approvedBy, decisionRef: approval.decisionRef,
        accepted: false,
        reason: 'missing-or-nonfinite-statistics',
      };
      problems.push(`${metric}: missing-or-nonfinite-statistics`);
    } else {
      const worst = Math.max(median, p95);
      const zone = worst <= target
        ? COLD_DECK_INTERVAL_ZONES.targetPass
        : worst <= upper
          ? COLD_DECK_INTERVAL_ZONES.upperEdge
          : COLD_DECK_INTERVAL_ZONES.noGo;
      const accepted = zone === COLD_DECK_INTERVAL_ZONES.targetPass
        ? true
        : zone === COLD_DECK_INTERVAL_ZONES.upperEdge
          ? approval.ok
          : false;
      entry = {
        zone,
        status: accepted ? 'pass' : zone === COLD_DECK_INTERVAL_ZONES.upperEdge ? 'upper-edge-not-approved' : 'no-go',
        worst, median, p95, target, upper,
        upperEdgePass: zone === COLD_DECK_INTERVAL_ZONES.upperEdge && approval.ok,
        approvedBy: approval.approvedBy, decisionRef: approval.decisionRef,
        accepted,
        reason: accepted ? 'ok' : zone === COLD_DECK_INTERVAL_ZONES.upperEdge ? 'upper-edge-not-approved' : 'no-go',
      };
      if (!accepted) problems.push(`${metric}: ${entry.reason} (worst=${worst}, zone=${zone})`);
    }
    if (!entry.accepted) acceptedAll = false;
    ruling[metric] = entry;
  }
  return deepFreeze({
    thresholds,
    clampedThresholdKeys: clampedKeys.slice(),
    frameMs: ruling.frameMs,
    wallToSettled: ruling.wallToSettled,
    accepted: acceptedAll,
    problems,
  });
}

// ---------------------------------------------------------------------------
// ABBA sequence (SS4.4): per 4-run superblock ABBA then BAAB (A=audit, B=native)
// ---------------------------------------------------------------------------

export function expectedColdDeckOrder(runCount) {
  const n = Number.isInteger(runCount) && runCount >= 0 ? runCount : -1;
  if (n < 0) throw new RangeError(`runCount must be a non-negative integer, got ${safeShow(runCount)}`);
  const out = [];
  for (let base = 0; base < n; base += 4) {
    const pattern = ((base / 4) % 2 === 0)
      ? ['audit', 'native', 'native', 'audit']
      : ['native', 'audit', 'audit', 'native'];
    for (let i = 0; i < 4 && base + i < n; i += 1) out.push(pattern[i]);
  }
  return out;
}

/**
 * Validate kept samples against the strict ABBA order + pair completeness.
 * Samples carry {arm, pairIndex, runOrder}; pair k must occupy runOrder
 * positions 2k and 2k+1 (adjacent, fresh context per run on the driver).
 */
export function validateColdDeckAbba(samples, options = {}) {
  const list = Array.isArray(samples) ? samples : [];
  const requireRunOrder = !isPlainObject(options) || ownProp(options, 'requireRunOrder') !== false;
  const problems = [];
  const byPair = new Map();
  const seenOrder = new Set();
  let pairs = 0;
  for (const s of list) {
    const arm = isPlainObject(s) ? ownProp(s, 'arm') : undefined;
    const pairIndex = isPlainObject(s) ? ownProp(s, 'pairIndex') : undefined;
    const runOrder = isPlainObject(s) ? ownProp(s, 'runOrder') : undefined;
    if (!COLD_DECK_ARMS.includes(arm)) { problems.push(`invalid-arm:${safeShow(arm)}`); continue; }
    if (!Number.isInteger(pairIndex) || pairIndex < 0) { problems.push(`invalid-pairIndex:${safeShow(pairIndex)}`); continue; }
    if (!byPair.has(pairIndex)) byPair.set(pairIndex, {});
    const slot = byPair.get(pairIndex);
    if (slot[arm] !== undefined) problems.push(`pair ${pairIndex}: duplicate arm ${arm}`);
    slot[arm] = s;
    if (requireRunOrder) {
      if (!Number.isInteger(runOrder) || runOrder < 0) {
        problems.push(`missing-runOrder arm=${arm} pair=${pairIndex}`);
      } else if (seenOrder.has(runOrder)) {
        problems.push(`duplicate-runOrder:${runOrder}`);
      } else {
        seenOrder.add(runOrder);
      }
    }
  }
  const pairKeys = [...byPair.keys()].sort((a, b) => a - b);
  pairs = pairKeys.length;
  for (let i = 0; i < pairKeys.length; i += 1) {
    if (pairKeys[i] !== i) problems.push(`pairIndex gap: expected ${i}, got ${pairKeys[i]}`);
    const slot = byPair.get(pairKeys[i]);
    if (slot.audit === undefined || slot.native === undefined) {
      problems.push(`pair ${pairKeys[i]} incomplete (audit=${slot.audit !== undefined}, native=${slot.native !== undefined})`);
    }
  }
  let orderOk = true;
  let actualOrder = null;
  if (requireRunOrder && list.length > 0) {
    const sorted = list.slice().sort((a, b) => {
      const ra = ownProp(a, 'runOrder');
      const rb = ownProp(b, 'runOrder');
      return (Number.isInteger(ra) ? ra : 0) - (Number.isInteger(rb) ? rb : 0);
    });
    actualOrder = sorted.map((s) => ownProp(s, 'arm'));
    const expected = expectedColdDeckOrder(sorted.length);
    for (let i = 0; i < expected.length; i += 1) {
      if (actualOrder[i] !== expected[i]) {
        orderOk = false;
        problems.push(`abba order mismatch at seq ${i}: got ${safeShow(actualOrder[i])}, expected ${expected[i]}`);
        break;
      }
    }
    // Pair adjacency: the two runs of pair k sit at seq 2k and 2k+1.
    sorted.forEach((s, seq) => {
      const pairIndex = ownProp(s, 'pairIndex');
      if (Number.isInteger(pairIndex) && Math.floor(seq / 2) !== pairIndex) {
        orderOk = false;
        problems.push(`pair ${pairIndex} not adjacent at seq ${seq}`);
      }
    });
  } else if (requireRunOrder) {
    orderOk = false;
    problems.push('no samples to validate ABBA order against');
  }
  return deepFreeze({
    ok: problems.length === 0 && orderOk,
    orderOk,
    pairs,
    actualOrder,
    expectedOrder: actualOrder ? expectedColdDeckOrder(actualOrder.length) : null,
    problems,
  });
}

// ---------------------------------------------------------------------------
// Sample partitioning (mirrors bench-baseline aggregate.partitionSamples rules,
// plus settled/wall/sync/rowT completeness for the cold-deck arm)
// ---------------------------------------------------------------------------

function resolveMaxLoadPct(raw) {
  if (isNonNegativeFinite(raw)) return Math.min(raw, COLD_DECK_DEFAULT_MAX_LOAD_PCT);
  return COLD_DECK_DEFAULT_MAX_LOAD_PCT;
}

function snapshotSample(record) {
  // Returns {snap} with every field read exactly once, or {unreadable:[keys]}.
  const unreadable = [];
  const read = (key) => {
    const v = ownProp(record, key);
    if (v === READ_FAILED) unreadable.push(key);
    return v;
  };
  const peakRaw = read('peak');
  const peak = isPlainObject(peakRaw) ? {
    frameMs: (() => { const v = safeGet(peakRaw, 'frameMs'); if (v === READ_FAILED) unreadable.push('peak.frameMs'); return v; })(),
  } : { frameMs: undefined };
  const snap = {
    arm: read('arm'),
    pairIndex: read('pairIndex'),
    runOrder: read('runOrder'),
    sampleId: read('sampleId'),
    block: read('block'),
    syncMs: read('syncMs'),
    rowT: read('rowT'),
    wallToSettled: read('wallToSettled'),
    assertOk: read('assertOk'),
    targetVisibleEnd: read('targetVisibleEnd'),
    settled: read('settled'),
    cappedOut: read('cappedOut'),
    excluded: read('excluded'),
    excludeReason: read('excludeReason'),
    loadPct: read('loadPct'),
    frameMs: peak.frameMs,
  };
  return unreadable.length ? { unreadable } : { snap };
}

/**
 * Split raw trajectory records into kept sanitized copies and excluded entries
 * with machine-readable reasons. Kept copies are fresh plain objects holding
 * only the snapshotted primitives, so later mutation of the input (or a
 * getter that changes its answer) cannot alter a computed report.
 */
export function partitionColdDeckSamples(samples, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const maxLoadPct = resolveMaxLoadPct(ownProp(opts, 'maxLoadPct'));
  const list = Array.isArray(samples) ? samples : null;
  const kept = [];
  const excluded = [];
  if (!list) {
    return deepFreeze({ kept, excluded: [{ index: -1, sampleId: null, arm: null, reasons: ['samples-not-an-array'] }], maxLoadPct });
  }
  for (let index = 0; index < list.length; index += 1) {
    const record = safeGet(list, index);
    const reasons = [];
    let sampleId = null;
    let armLabel = null;
    if (record === READ_FAILED || !isPlainObject(record)) {
      excluded.push({ index, sampleId: null, arm: null, reasons: ['record-not-object-or-unreadable'] });
      continue;
    }
    const { snap, unreadable } = snapshotSample(record);
    if (unreadable) {
      excluded.push({ index, sampleId: null, arm: null, reasons: [`unreadable:${unreadable.join(',')}`] });
      continue;
    }
    sampleId = typeof snap.sampleId === 'string' ? snap.sampleId : null;
    armLabel = COLD_DECK_ARMS.includes(snap.arm) ? snap.arm : null;
    if (snap.block !== COLD_DECK_BLOCK) reasons.push(`unknown-block:${safeShow(snap.block)}`);
    if (!armLabel) reasons.push(`unknown-arm:${safeShow(snap.arm)}`);
    if (snap.excluded === true) reasons.push(`explicit-excluded:${typeof snap.excludeReason === 'string' ? snap.excludeReason : 'unspecified'}`);
    if (snap.assertOk !== true) reasons.push('assertOk-false');
    if (snap.targetVisibleEnd !== true) reasons.push('targetVisibleEnd-false');
    if (snap.settled !== true) reasons.push('not-settled');
    if (snap.cappedOut === true) reasons.push('capped-out');
    if (!isNonNegativeFinite(snap.frameMs)) reasons.push('peak-frameMs-missing-or-invalid');
    if (!isNonNegativeFinite(snap.wallToSettled)) reasons.push('wallToSettled-missing-or-invalid');
    if (!isNonNegativeFinite(snap.syncMs)) reasons.push('syncMs-missing-or-invalid');
    if (!isNonNegativeFinite(snap.rowT)) reasons.push('rowT-missing-or-invalid');
    const loadPct = snap.loadPct;
    if (loadPct !== null && loadPct !== undefined) {
      if (!isNonNegativeFinite(loadPct)) reasons.push('loadPct-invalid');
      else if (loadPct >= maxLoadPct) reasons.push(`loadPct>=${maxLoadPct}`);
    }
    if (reasons.length) {
      excluded.push({ index, sampleId, arm: armLabel, reasons });
    } else {
      kept.push({
        index,
        arm: snap.arm,
        pairIndex: snap.pairIndex,
        runOrder: snap.runOrder,
        sampleId,
        block: COLD_DECK_BLOCK,
        frameMs: normZero(snap.frameMs),
        syncMs: normZero(snap.syncMs),
        rowT: normZero(snap.rowT),
        wallToSettled: normZero(snap.wallToSettled),
        loadPct: isNonNegativeFinite(loadPct) ? normZero(loadPct) : null,
      });
    }
  }
  return deepFreeze({ kept, excluded, maxLoadPct });
}

function pairedStats(kept, valueOf) {
  const byPair = new Map();
  for (const s of kept) {
    if (!Number.isInteger(s.pairIndex) || s.pairIndex < 0) continue;
    if (!byPair.has(s.pairIndex)) byPair.set(s.pairIndex, {});
    byPair.get(s.pairIndex)[s.arm] = s;
  }
  const diffs = [];
  const ratios = [];
  let winsAudit = 0;
  let winsNative = 0;
  let ties = 0;
  for (const slot of byPair.values()) {
    if (!slot.audit || !slot.native) continue;
    const a = valueOf(slot.audit);
    const b = valueOf(slot.native);
    diffs.push(a - b);
    if (b !== 0) ratios.push(a / b);
    if (a < b) winsAudit += 1;
    else if (a > b) winsNative += 1;
    else ties += 1;
  }
  return {
    n: diffs.length,
    medianDiff: diffs.length ? summarizeColdDeckMetric(diffs).median : null,
    medianRatio: ratios.length ? summarizeColdDeckMetric(ratios).median : null,
    winsAudit,
    winsNative,
    ties,
  };
}

// ---------------------------------------------------------------------------
// outerMeta consumption (SS4.3): structure + recomputation, never self-trust
// ---------------------------------------------------------------------------

/**
 * Validate a clean-window outerMeta for the cold-deck arm.
 * - All 27 required fields must be present as own properties (single-read
 *   snapshot; a throwing getter or a cycle is a structural failure).
 * - sampleCounts['cold-deck'] must be a finite count and, when
 *   options.expectedColdSamples is given, must equal it exactly.
 * - windowValid / exclusiveWindow are recomputed with evaluateCleanWindow on
 *   the snapshot and ANDed with structural validity; a self-reported
 *   windowValid===true contradicted by recomputation is reported as a
 *   'self-report-conflict' problem.
 */
export function validateColdDeckOuterMeta(outerMeta, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const problems = [];
  const missingFields = [];
  if (!isPlainObject(outerMeta)) {
    return deepFreeze({
      structOk: false, windowValid: false, exclusiveWindow: false,
      failedChecks: ['outerMeta-not-object'], checks: {},
      missingFields: COLD_DECK_REQUIRED_OUTER_META_FIELDS.slice(),
      problems: ['outerMeta-not-object'],
    });
  }
  const snapshot = {};
  let unreadable = false;
  // Drift ratios are not among the 27 required evidence fields, but the
  // recomputation reads them; carry them (when present) into the snapshot or
  // SS4.3 post-drift checks would fail every well-formed wrapper output.
  const DRIFT_FIELDS = ['inLockPostDriftRatio', 'outerPostDriftRatio', 'postDriftRatio'];
  for (const field of [...COLD_DECK_REQUIRED_OUTER_META_FIELDS, ...DRIFT_FIELDS]) {
    if (!hasOwn(outerMeta, field)) {
      if (!DRIFT_FIELDS.includes(field)) missingFields.push(field);
      continue;
    }
    const raw = safeGet(outerMeta, field);
    if (raw === READ_FAILED) { missingFields.push(field); unreadable = true; continue; }
    const sub = snapshotPlain(raw);
    if (!sub.ok) { missingFields.push(field); unreadable = true; continue; }
    Object.defineProperty(snapshot, field, {
      value: sub.value, enumerable: true, writable: true, configurable: true,
    });
  }
  if (missingFields.length) problems.push(`missing-fields:${missingFields.join(',')}`);
  if (unreadable) problems.push('unreadable-fields');

  const expected = ownProp(opts, 'expectedColdSamples');
  const sampleCounts = isPlainObject(snapshot.sampleCounts) ? snapshot.sampleCounts : null;
  const coldCount = sampleCounts && hasOwn(sampleCounts, 'cold-deck') ? snapshot.sampleCounts['cold-deck'] : undefined;
  if (!isNonNegativeFinite(coldCount)) {
    problems.push('sampleCounts.cold-deck missing-or-invalid');
  } else if (expected !== undefined && coldCount !== expected) {
    problems.push(`sampleCounts.cold-deck=${coldCount} != expectedColdSamples=${safeShow(expected)}`);
  }

  let recomputed = { windowValid: false, exclusiveWindow: false, failedChecks: ['recomputation-failed'], checks: {} };
  try {
    const res = evaluateCleanWindow({ outerMeta: snapshot });
    recomputed = {
      windowValid: res.windowValid === true,
      exclusiveWindow: res.exclusiveWindow === true,
      failedChecks: Array.isArray(res.failedChecks) ? res.failedChecks.slice() : [],
      checks: isPlainObject(res.checks) ? { ...res.checks } : {},
    };
  } catch {
    problems.push('recomputation-threw');
  }
  const selfReported = hasOwn(outerMeta, 'windowValid') ? safeGet(outerMeta, 'windowValid') : undefined;
  if (selfReported === true && !recomputed.windowValid) {
    problems.push('self-report-conflict: windowValid=true contradicted by outerMeta recomputation');
  }
  const structOk = missingFields.length === 0 && problems.every((p) => !p.startsWith('sampleCounts'));
  return deepFreeze({
    structOk,
    windowValid: structOk && recomputed.windowValid,
    exclusiveWindow: structOk && recomputed.exclusiveWindow,
    failedChecks: recomputed.failedChecks,
    checks: recomputed.checks,
    missingFields,
    problems,
  });
}

// ---------------------------------------------------------------------------
// Top-level report builder
// ---------------------------------------------------------------------------

function armSummary(kept, arm) {
  const list = kept.filter((s) => s.arm === arm);
  const dist = (key) => summarizeColdDeckMetric(list.map((s) => s[key]));
  return {
    n: list.length,
    sampleIds: list.map((s) => s.sampleId),
    frameMs: dist('frameMs'),
    wallToSettled: dist('wallToSettled'),
    syncMs: dist('syncMs'),
    rowT: dist('rowT'),
  };
}

/**
 * Build the cold-deck timing report for the audit + native arms.
 * input: { samples, outerMeta?, approvals?, thresholds?, maxLoadPct?,
 *          requireOuterMeta? (default true), requireRunOrder? (default true),
 *          generatedAt? }
 * ok is true only when: no sample was excluded, both arms reach
 * COLD_DECK_MIN_PER_ARM, native reaches max(8, ceil(nPairs/2)), ABBA order and
 * pair completeness hold, the interval ruling accepts the audit arm, and
 * (when required) outerMeta recomputes to windowValid=true. The returned
 * report is deep-frozen and built entirely from single-read snapshots.
 */
export function buildColdDeckTimingReport(input = {}) {
  const spec = isPlainObject(input) ? input : {};
  const samples = ownProp(spec, 'samples');
  const outerMeta = ownProp(spec, 'outerMeta');
  const requireOuterMeta = ownProp(spec, 'requireOuterMeta') !== false;
  const requireRunOrder = ownProp(spec, 'requireRunOrder') !== false;
  const problems = [];

  const { kept, excluded, maxLoadPct } = partitionColdDeckSamples(samples, {
    maxLoadPct: ownProp(spec, 'maxLoadPct'),
  });
  if (!Array.isArray(samples)) problems.push('samples-not-an-array');
  if (excluded.length) problems.push(`excluded-samples-present:${excluded.length}`);

  const arms = {
    audit: armSummary(kept, 'audit'),
    native: armSummary(kept, 'native'),
  };
  for (const arm of COLD_DECK_ARMS) {
    if (arms[arm].n < COLD_DECK_MIN_PER_ARM) {
      problems.push(`arm ${arm} n=${arms[arm].n} < minimum ${COLD_DECK_MIN_PER_ARM}`);
    }
  }

  const abba = validateColdDeckAbba(kept, { requireRunOrder });
  for (const p of abba.problems) problems.push(`abba: ${p}`);

  const nPairs = abba.pairs;
  const requiredNative = Math.max(COLD_DECK_MIN_NATIVE, Math.ceil(nPairs / 2));
  const nativeCheck = {
    nNative: arms.native.n,
    requiredNative,
    nPairs,
    ok: arms.native.n >= requiredNative,
  };
  if (!nativeCheck.ok) {
    problems.push(`native n=${arms.native.n} < required ${requiredNative} (SS4.4)`);
  }

  const pairs = {
    frameMs: pairedStats(kept, (s) => s.frameMs),
    wallToSettled: pairedStats(kept, (s) => s.wallToSettled),
  };
  if (pairs.frameMs.n !== nPairs) {
    problems.push(`paired frameMs n=${pairs.frameMs.n} != nPairs=${nPairs}`);
  }

  const intervalRuling = buildColdDeckIntervalRuling(
    { frameMs: arms.audit.frameMs, wallToSettled: arms.audit.wallToSettled },
    { approvals: ownProp(spec, 'approvals'), thresholds: ownProp(spec, 'thresholds') },
  );
  for (const p of intervalRuling.problems) problems.push(`interval: ${p}`);

  let outerMetaCheck = null;
  if (outerMeta !== undefined && outerMeta !== null) {
    outerMetaCheck = validateColdDeckOuterMeta(outerMeta, {
      expectedColdSamples: kept.length,
    });
    for (const p of outerMetaCheck.problems) problems.push(`outerMeta: ${p}`);
    if (!outerMetaCheck.windowValid) {
      problems.push(`outerMeta windowValid=false (failedChecks=${outerMetaCheck.failedChecks.join(',') || 'unknown'})`);
    }
  } else if (requireOuterMeta) {
    problems.push('outerMeta-missing: formal cold-deck timing requires clean-window evidence');
  }

  const generatedAt = ownProp(spec, 'generatedAt');
  const ok = problems.length === 0;
  return deepFreeze({
    schemaVersion: COLD_DECK_SCHEMA_VERSION,
    block: COLD_DECK_BLOCK,
    generatedAt: typeof generatedAt === 'string' && generatedAt.length > 0 ? generatedAt : null,
    maxLoadPct,
    totalRecordsInput: Array.isArray(samples) ? samples.length : 0,
    keptSamples: kept.length,
    excludedCount: excluded.length,
    excludedSamples: excluded,
    arms,
    pairs,
    abba,
    nativeCheck,
    intervalRuling,
    outerMetaCheck,
    ok,
    accepted: ok && intervalRuling.accepted,
    problems,
  });
}

// ---------------------------------------------------------------------------
// Browser driver interface (NOT exercised against a real browser here).
// The caller supplies Playwright wiring: newContext() must return a fresh
// context per run (SS4.4) and measure(ctx, step) must return one cold-deck
// trajectory record (page-hooks buildResult shape). Arm/pairIndex/runOrder
// are stamped from the plan, never trusted from the measurement payload.
// ---------------------------------------------------------------------------

export function buildColdDeckRunPlan(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const pairs = ownProp(opts, 'pairs');
  if (!Number.isInteger(pairs) || pairs < 1) {
    throw new RangeError(`pairs must be a positive integer, got ${safeShow(pairs)}`);
  }
  const order = expectedColdDeckOrder(pairs * 2);
  const steps = order.map((arm, seq) => ({
    seq,
    arm,
    pairIndex: Math.floor(seq / 2),
    block: COLD_DECK_BLOCK,
    clickSel: COLD_DECK_TRAJECTORY.clickSel,
    targetSel: COLD_DECK_TRAJECTORY.targetSel,
    freshContext: true,
  }));
  return deepFreeze({ block: COLD_DECK_BLOCK, pairs, steps });
}

export function createColdDeckBrowserDriver(deps) {
  const d = isPlainObject(deps) ? deps : {};
  const newContext = ownProp(d, 'newContext');
  const measure = ownProp(d, 'measure');
  const wired = typeof newContext === 'function' && typeof measure === 'function';
  return Object.freeze({
    wired,
    async runPlan(plan) {
      if (!wired) {
        throw new Error('cold-deck browser driver not wired: supply { newContext, measure } (real browser execution is caller-provided and unverified in pure-Node tests)');
      }
      if (!isPlainObject(plan) || !Array.isArray(plan.steps)) {
        throw new TypeError('plan must be a cold-deck run plan from buildColdDeckRunPlan');
      }
      const records = [];
      for (const step of plan.steps) {
        const ctx = await newContext(step);
        try {
          const raw = await measure(ctx, step);
          records.push({
            ...(isPlainObject(raw) ? raw : {}),
            arm: step.arm,
            pairIndex: step.pairIndex,
            runOrder: step.seq,
            block: COLD_DECK_BLOCK,
          });
        } finally {
          if (ctx && typeof ctx.close === 'function') await ctx.close();
        }
      }
      return records;
    },
  });
}
