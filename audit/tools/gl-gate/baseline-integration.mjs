// M218 pure-Node integration helpers for wiring the M101 GL counter wrapper into the
// formal M0b-② baseline window harness (docs/06 §5.4 + §4 window conditions).
//
// Design constraints:
// - Pure ESM, zero node:* imports, no DOM access, no external dependencies: safe to import
//   from tools/bench-baseline/* or any Node harness, and from a browser context if needed.
// - Every hard threshold is frozen and identical to docs/06 §5.4:
//   * lossless: delta>4 == 0, maxDelta <= 2, maxBoxDelta <= 0.5px, pageErrors == 0,
//     trajectory end state equal;
//   * overhead target: median delta < 3% OR < 0.2ms/frame (strict less-than);
//   * M1 GL draws stay <= 40 / <= 120 / <= 45 / <= 100 (re-exported from gl-gate-evaluator.mjs).
// - Fail-closed honesty: missing/malformed evidence yields gateStatus 'invalid' (never pass);
//   a non-formal window can never issue formalWindow/formalM1GlGateRunOnRealGames=true;
//   self-check PASS is never interpreted as a real-game M1 GL gate pass.
import {
  buildAuditGlCounterInitScript,
  AUDIT_GL_GATE_GLOBAL,
  AUDIT_GL_COUNTER_VERSION,
} from './gl-counter-init.mjs';
import {
  evaluateGlGates,
  GL_GATE_THRESHOLDS,
  REQUIRED_COUNTER_FIELDS,
} from './gl-gate-evaluator.mjs';

export const GL_WRAPPER_LOSSLESS_REQUIREMENTS = Object.freeze({
  deltaGt4PixelsMax: 0,
  maxDeltaMax: 2,
  maxBoxDeltaPx: 0.5,
  maxPageErrors: 0,
  requireTrajectoryEndStateMatch: true,
  rule: 'delta>4 == 0 && maxDelta <= 2 && maxBoxDelta <= 0.5px && pageErrors == 0 && trajectoryEndState equal (docs/06 §5.4)',
});

export const GL_WRAPPER_OVERHEAD_TARGETS = Object.freeze({
  maxExtraPct: 3,
  maxExtraMsPerFrame: 0.2,
  rule: 'deltaPct < 3 || deltaMs < 0.2 (docs/06 §5.4; strict less-than on median ON - OFF)',
});

export const GL_WRAPPER_WINDOW_FLAG_KEYS = Object.freeze([
  'windowValid',
  'chromeLockHeld',
  'uiPassDepthBalanced',
  'wrapperLosslessPass',
]);

export const GL_BASELINE_REPORT_FIELD_CONTRACT = Object.freeze([
  'schemaVersion',
  'gate',
  'thresholds',
  'officialThresholds',
  'windowFlags',
  'window',
  'windowValid',
  'chromeLockHeld',
  'formalWindow',
  'wrapperLosslessPass',
  'losslessGate',
  'overheadGate',
  'glGate',
  'fullM1FourScenarioCertificate',
  'formalM1GlGateRunOnRealGames',
  'realGameRun',
  'readiness',
  'reasonCodes',
  'snapshotDepthFailureCount',
]);

const LOSS = GL_WRAPPER_LOSSLESS_REQUIREMENTS;
const OVERHEAD = GL_WRAPPER_OVERHEAD_TARGETS;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value));
}

function isNonNegativeFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function safeErrorLabel(err) {
  try {
    const raw = err && err.message ? err.message : err;
    const text = typeof raw === 'string' ? raw : String(raw);
    return text ? text.slice(0, 200) : 'unknown-error';
  } catch {
    return 'unreadable-error';
  }
}

function dedupeStrings(arr) {
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function medianOfNumbers(values) {
  const n = values.length;
  if (n === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = n >> 1;
  return (n & 1) === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isArrayLike(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return true;
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value)) return true;
  return false;
}

function readArrayLike(value) {
  const len = value.length;
  if (!Number.isInteger(len) || len < 0) return null;
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) out[i] = value[i];
  return out;
}

function deepEqualJson(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return (Number.isNaN(a) && Number.isNaN(b)) || a === b;
  }
  if (isArrayLike(a)) {
    if (!isArrayLike(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (isArrayLike(b)) return false;
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    for (const k of ak) {
      if (!hasOwn(b, k)) return false;
      if (!deepEqualJson(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function numbersExactlyEqual(a, b) {
  const A = readArrayLike(a);
  const B = readArrayLike(b);
  if (!A || !B || A.length !== B.length) return false;
  for (let i = 0; i < A.length; i += 1) {
    if (typeof A[i] !== 'number' || typeof B[i] !== 'number') return false;
    if (Number.isNaN(A[i]) || Number.isNaN(B[i])) return false;
    if (A[i] !== B[i]) return false;
  }
  return true;
}

function validatePixelBuffer(buffer, label) {
  if (!buffer || typeof buffer !== 'object') throw new Error(label + '-pixels-not-object');
  const { width, height } = buffer;
  if (!Number.isInteger(width) || width <= 0) throw new Error(label + '-pixels-invalid-width');
  if (!Number.isInteger(height) || height <= 0) throw new Error(label + '-pixels-invalid-height');
  const data = buffer.data;
  if (!isArrayLike(data)) throw new Error(label + '-pixels-data-not-array-like');
  const expected = width * height * 4;
  if (data.length !== expected) {
    throw new Error(`${label}-pixels-length-mismatch:${data.length}!=${expected}`);
  }
  return { width, height, data, totalPixels: width * height };
}

/**
 * Pure RGB(A) pixel comparator with the docs/06 §5.4 lossless thresholds.
 * Returns max channel delta over RGB, count of pixels with delta > 4 and the pass flags.
 * Throws on malformed buffers / dimension mismatch (callers fail closed).
 */
export function compareWrapperPixels(off, on) {
  const a = validatePixelBuffer(off, 'off');
  const b = validatePixelBuffer(on, 'on');
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`pixel-dimension-mismatch:${a.width}x${a.height}!=${b.width}x${b.height}`);
  }
  const totalPixels = a.totalPixels;
  let maxDelta = 0;
  let deltaGt4Pixels = 0;
  let diffAnyPixels = 0;
  let alphaDiffPixels = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    const p = i * 4;
    const r0 = a.data[p]; const g0 = a.data[p + 1]; const b0 = a.data[p + 2]; const a0 = a.data[p + 3];
    const r1 = b.data[p]; const g1 = b.data[p + 1]; const b1 = b.data[p + 2]; const a1 = b.data[p + 3];
    if (![r0, g0, b0, a0, r1, g1, b1, a1].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new Error('pixel-data-non-numeric@' + i);
    }
    const dr = Math.abs(r0 - r1);
    const dg = Math.abs(g0 - g1);
    const db = Math.abs(b0 - b1);
    const d = Math.max(dr, dg, db);
    const alphaDiff = a0 !== a1;
    if (d > 0 || alphaDiff) diffAnyPixels += 1;
    if (alphaDiff) alphaDiffPixels += 1;
    if (d > 4) deltaGt4Pixels += 1;
    if (d > maxDelta) maxDelta = d;
  }
  return {
    width: a.width,
    height: a.height,
    totalPixels,
    maxDelta,
    deltaGt4Pixels,
    diffAnyPixels,
    alphaDiffPixels,
    deltaGt4Pass: deltaGt4Pixels === LOSS.deltaGt4PixelsMax,
    maxDeltaPass: maxDelta <= LOSS.maxDeltaMax,
  };
}

function normalizeBoxEntry(box) {
  if (!isPlainObject(box)) return null;
  const id = box.id;
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const nums = [box.x, box.y, box.width, box.height];
  if (!nums.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return { id, x: box.x, y: box.y, width: box.width, height: box.height };
}

/**
 * Pure box comparator (same semantics as run-gl-gate-verify compareBoxLists):
 * matching ids on both arms, max |delta| over x/y/width/height <= 0.5px.
 * Structural mismatches return { valid:false, pass:false, maxBoxDelta:Infinity }.
 */
export function compareWrapperBoxes(boxesOff, boxesOn) {
  if (!Array.isArray(boxesOff) || !Array.isArray(boxesOn)) {
    return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'boxes-not-array' };
  }
  const mapOff = new Map();
  for (const raw of boxesOff) {
    const b = normalizeBoxEntry(raw);
    if (!b) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-off-invalid' };
    if (mapOff.has(b.id)) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-off-duplicate-id:' + b.id };
    mapOff.set(b.id, b);
  }
  const seenOn = new Set();
  const perBox = [];
  let maxBoxDelta = 0;
  for (const raw of boxesOn) {
    const b = normalizeBoxEntry(raw);
    if (!b) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-on-invalid' };
    if (seenOn.has(b.id)) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-on-duplicate-id:' + b.id };
    seenOn.add(b.id);
    const ref = mapOff.get(b.id);
    if (!ref) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'missing-box-off:' + b.id };
    const delta = Math.max(
      Math.abs(ref.x - b.x),
      Math.abs(ref.y - b.y),
      Math.abs(ref.width - b.width),
      Math.abs(ref.height - b.height),
    );
    if (delta > maxBoxDelta) maxBoxDelta = delta;
    perBox.push({ id: b.id, maxDelta: delta });
  }
  if (mapOff.size !== boxesOn.length) {
    return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-count-mismatch' };
  }
  return {
    valid: true,
    pass: maxBoxDelta <= LOSS.maxBoxDeltaPx,
    maxBoxDelta,
    perBox,
    reason: null,
  };
}

function losslessResult({ gateStatus, pass, pixels, boxes, pageErrors, trajectoryEndState, vertices, sceneHashes, violations, invalidReasons }) {
  return {
    gate: 'wrapper-lossless',
    gateStatus,
    pass,
    wrapperLosslessPass: pass === true,
    requirements: { ...GL_WRAPPER_LOSSLESS_REQUIREMENTS },
    pixels,
    boxes,
    pageErrors,
    trajectoryEndState,
    vertices,
    sceneHashes,
    violations: dedupeStrings(violations),
    invalidReasons: dedupeStrings(invalidReasons),
    reasonCodes: dedupeStrings([...invalidReasons, ...violations]),
    formalWindow: false,
    formalM1GlGateRunOnRealGames: false,
    windowFlagContribution: { wrapperLosslessPass: pass === true },
  };
}

function losslessInvalid(reasons, partial = {}) {
  return losslessResult({
    gateStatus: 'invalid',
    pass: false,
    pixels: partial.pixels || null,
    boxes: partial.boxes || null,
    pageErrors: partial.pageErrors || null,
    trajectoryEndState: partial.trajectoryEndState || { compared: false, equal: false },
    vertices: partial.vertices || null,
    sceneHashes: partial.sceneHashes || null,
    violations: partial.violations || [],
    invalidReasons: reasons,
  });
}

/**
 * Evaluate the docs/06 §5.4 wrapper-OFF vs wrapper-ON lossless gate.
 *
 * Input:
 *   {
 *     off: { pixels, boxes, pageErrors, trajectoryEndState },
 *     on:  { pixels, boxes, pageErrors, trajectoryEndState },
 *     // Optional extra equality evidence: if supplied it must match (fail-closed), never loosens core gate.
 *     vertices?: { off: number[], on: number[] },
 *     sceneHashes?: { off: string, on: string },
 *     // Optional precomputed pixel comparison (only when raw pixels are unavailable):
 *     // { deltaGt4Pixels, maxDelta } produced by compareWrapperPixels / pixelmatch raw diff.
 *     pixelComparison?: { deltaGt4Pixels, maxDelta, diffAnyPixels? },
 *   }
 *
 * pixels: { width, height, data } RGBA bytes (or pixelComparison).
 * trajectoryEndState is REQUIRED by docs/06 §5.4 ("轨迹终态一致"): missing evidence => invalid.
 */
export function evaluateWrapperLosslessGate(input) {
  try {
    return evaluateWrapperLosslessGateUnchecked(input);
  } catch (err) {
    return losslessInvalid(['input-threw:' + safeErrorLabel(err)]);
  }
}

function evaluateWrapperLosslessGateUnchecked(input) {
  if (!isPlainObject(input)) return losslessInvalid(['input-not-object']);
  const invalidReasons = [];
  const violations = [];

  const off = isPlainObject(input.off) ? input.off : null;
  const on = isPlainObject(input.on) ? input.on : null;
  if (!off) invalidReasons.push('arm-off-missing');
  if (!on) invalidReasons.push('arm-on-missing');

  // --- Pixels ---
  let pixels = null;
  if (off && on) {
    const offPixels = off.pixels !== undefined ? off.pixels : (isPlainObject(input.pixels) ? input.pixels.off : undefined);
    const onPixels = on.pixels !== undefined ? on.pixels : (isPlainObject(input.pixels) ? input.pixels.on : undefined);
    if (offPixels !== undefined || onPixels !== undefined) {
      try {
        const cmp = compareWrapperPixels(offPixels, onPixels);
        pixels = { source: 'raw-pixels', ...cmp, pass: cmp.deltaGt4Pass && cmp.maxDeltaPass };
      } catch (err) {
        invalidReasons.push('pixels-invalid:' + safeErrorLabel(err));
      }
    } else if (isPlainObject(input.pixelComparison)) {
      const pc = input.pixelComparison;
      const dgt4 = pc.deltaGt4Pixels;
      const md = pc.maxDelta;
      if (!isNonNegativeInt(dgt4)) invalidReasons.push('pixel-comparison-invalid:deltaGt4Pixels');
      if (!isNonNegativeFiniteNumber(md)) invalidReasons.push('pixel-comparison-invalid:maxDelta');
      if (isNonNegativeInt(dgt4) && isNonNegativeFiniteNumber(md)) {
        if (hasOwn(pc, 'diffAnyPixels') && !isNonNegativeInt(pc.diffAnyPixels)) {
          invalidReasons.push('pixel-comparison-invalid:diffAnyPixels');
        }
        pixels = {
          source: 'provided-comparison',
          maxDelta: md,
          deltaGt4Pixels: dgt4,
          diffAnyPixels: hasOwn(pc, 'diffAnyPixels') && isNonNegativeInt(pc.diffAnyPixels) ? pc.diffAnyPixels : null,
          alphaDiffPixels: null,
          deltaGt4Pass: dgt4 === LOSS.deltaGt4PixelsMax,
          maxDeltaPass: md <= LOSS.maxDeltaMax,
          pass: dgt4 === LOSS.deltaGt4PixelsMax && md <= LOSS.maxDeltaMax,
        };
      }
    } else {
      invalidReasons.push('pixels-missing');
    }
  }

  // --- Boxes ---
  let boxes = null;
  if (off && on) {
    if (!Array.isArray(off.boxes) || !Array.isArray(on.boxes)) {
      invalidReasons.push('boxes-missing');
    } else {
      const cmp = compareWrapperBoxes(off.boxes, on.boxes);
      if (!cmp.valid) {
        invalidReasons.push('boxes-invalid:' + (cmp.reason || 'unknown'));
      } else if (off.boxes.length === 0) {
        invalidReasons.push('boxes-empty');
      } else {
        boxes = cmp;
      }
    }
  }

  // --- pageErrors ---
  let pageErrors = null;
  if (off && on) {
    const offPe = off.pageErrors;
    const onPe = on.pageErrors;
    const peInvalid = [];
    if (!Array.isArray(offPe)) peInvalid.push('page-errors-invalid:off');
    if (!Array.isArray(onPe)) peInvalid.push('page-errors-invalid:on');
    // Optional total counters: any non-zero value is a violation, malformed shape invalid.
    for (const [label, arm] of [['off', off], ['on', on]]) {
      if (hasOwn(arm, 'pageErrorsTotal') && arm.pageErrorsTotal !== undefined) {
        if (typeof arm.pageErrorsTotal !== 'number' || !Number.isFinite(arm.pageErrorsTotal) || arm.pageErrorsTotal < 0) {
          peInvalid.push('page-errors-total-invalid:' + label);
        } else if (arm.pageErrorsTotal > LOSS.maxPageErrors) {
          violations.push('page-errors-total-nonzero:' + label + ':' + arm.pageErrorsTotal);
        }
      }
    }
    if (peInvalid.length > 0) {
      invalidReasons.push(...peInvalid);
    } else {
      if (offPe.length > LOSS.maxPageErrors) violations.push('page-errors-off:' + offPe.length);
      if (onPe.length > LOSS.maxPageErrors) violations.push('page-errors-on:' + onPe.length);
      pageErrors = { off: offPe.slice(), on: onPe.slice(), pass: offPe.length === 0 && onPe.length === 0 };
    }
  }

  // --- Trajectory end state (mandatory per docs/06 §5.4) ---
  let trajectoryEndState = { compared: false, equal: false };
  if (off && on) {
    const topTraj = isPlainObject(input.trajectoryEndState) ? input.trajectoryEndState : null;
    const offTraj = hasOwn(off, 'trajectoryEndState') ? off.trajectoryEndState : (topTraj ? topTraj.off : undefined);
    const onTraj = hasOwn(on, 'trajectoryEndState') ? on.trajectoryEndState : (topTraj ? topTraj.on : undefined);
    if (offTraj === undefined || onTraj === undefined) {
      invalidReasons.push('trajectory-end-state-missing');
    } else {
      const equal = deepEqualJson(offTraj, onTraj);
      trajectoryEndState = { compared: true, equal };
      if (!equal) violations.push('trajectory-end-state-mismatch');
    }
  }

  // --- Optional vertices exact equality ---
  let vertices = null;
  if (input.vertices !== undefined) {
    const v = input.vertices;
    if (!isPlainObject(v) || !isArrayLike(v.off) || !isArrayLike(v.on)) {
      invalidReasons.push('vertices-invalid');
    } else {
      const equal = numbersExactlyEqual(v.off, v.on);
      vertices = { checked: true, equal, offCount: v.off.length, onCount: v.on.length };
      if (!equal) violations.push('vertices-mismatch');
    }
  }

  // --- Optional scene hash equality ---
  let sceneHashes = null;
  if (input.sceneHashes !== undefined) {
    const h = input.sceneHashes;
    if (!isPlainObject(h) || h.off === undefined || h.on === undefined || (typeof h.off !== 'string' && typeof h.off !== 'number') || (typeof h.on !== 'string' && typeof h.on !== 'number')) {
      invalidReasons.push('scene-hashes-invalid');
    } else {
      const equal = h.off === h.on;
      sceneHashes = { checked: true, equal, off: h.off, on: h.on };
      if (!equal) violations.push('scene-hash-mismatch');
    }
  }

  // Pixel threshold violations (only when comparison itself is structurally valid).
  if (pixels) {
    if (!pixels.deltaGt4Pass) violations.push('pixels-delta-gt4:' + pixels.deltaGt4Pixels);
    if (!pixels.maxDeltaPass) violations.push('pixels-max-delta-gt-' + LOSS.maxDeltaMax + ':' + pixels.maxDelta);
  }
  if (boxes && boxes.valid && !boxes.pass) {
    violations.push('boxes-max-delta-gt-' + LOSS.maxBoxDeltaPx + ':' + boxes.maxBoxDelta);
  }
  if (pageErrors && !pageErrors.pass) {
    if (pageErrors.off.length > 0) violations.push('page-errors-off:' + pageErrors.off.length);
    if (pageErrors.on.length > 0) violations.push('page-errors-on:' + pageErrors.on.length);
  }

  const invalid = dedupeStrings(invalidReasons);
  if (invalid.length > 0) {
    return losslessInvalid(invalid, { pixels, boxes, pageErrors, trajectoryEndState, vertices, sceneHashes, violations });
  }
  const vio = dedupeStrings(violations);
  const pass = vio.length === 0;
  return losslessResult({
    gateStatus: pass ? 'pass' : 'fail',
    pass,
    pixels,
    boxes,
    pageErrors,
    trajectoryEndState,
    vertices,
    sceneHashes,
    violations: vio,
    invalidReasons: [],
  });
}

function invalidOverheadResult(reasons) {
  const flags = { windowValid: false, chromeLockHeld: false, uiPassDepthBalanced: false, wrapperLosslessPass: false };
  return {
    gate: 'wrapper-overhead',
    gateStatus: 'invalid',
    pass: false,
    formalOverheadGatePass: false,
    formalWindow: false,
    referenceOnly: true,
    windowValid: false,
    chromeLockHeld: false,
    meetsTarget: false,
    referenceTargetCheck: { meetsReferenceTargetInThisNonFormalWindow: false, target: { ...GL_WRAPPER_OVERHEAD_TARGETS }, rule: GL_WRAPPER_OVERHEAD_TARGETS.rule },
    targets: { ...GL_WRAPPER_OVERHEAD_TARGETS },
    offSamplesMs: [],
    onSamplesMs: [],
    offSampleCount: 0,
    onSampleCount: 0,
    offMedianMs: null,
    onMedianMs: null,
    deltaMs: null,
    deltaPct: null,
    pairedDeltaMedianMs: null,
    meetsMsCriterion: false,
    meetsPctCriterion: false,
    windowFlags: flags,
    windowFlagFailures: dedupeStrings(reasons),
    violations: [],
    invalidReasons: dedupeStrings(reasons),
    reasonCodes: dedupeStrings(reasons),
    formalWindowHonesty: { formalWindow: false, formalM1GlGateRunOnRealGames: false },
    formalM1GlGateRunOnRealGames: false,
  };
}

/**
 * Evaluate the docs/06 §5.4 wrapper overhead target (median ON - OFF < 3% OR < 0.2ms/frame).
 *
 * Formal gate semantics: gateStatus is 'pass' ONLY when every formal window flag is literally true,
 * explicit lossless evidence is supplied AND passed, and the measured median delta meets the target
 * (strict <3% or <0.2ms). Otherwise:
 *   - malformed samples / missing window/lossless evidence => gateStatus 'invalid' (referenceOnly=true);
 *   - formal window but target missed => gateStatus 'fail'.
 * meetsTarget is always disclosed so a non-formal reference run can record the coarse measurement
 * without being misread as a formal gate pass.
 */
export function evaluateWrapperOverheadGate(input) {
  try {
    return evaluateWrapperOverheadGateUnchecked(input);
  } catch (err) {
    return invalidOverheadResult(['input-threw:' + safeErrorLabel(err)]);
  }
}

function evaluateWrapperOverheadGateUnchecked(input) {
  if (!isPlainObject(input)) return invalidOverheadResult(['input-not-object']);
  const invalidReasons = [];

  const offSamples = input.offSamplesMs;
  const onSamples = input.onSamplesMs;
  let offOk = Array.isArray(offSamples) && offSamples.length > 0 && offSamples.every(isNonNegativeFiniteNumber);
  let onOk = Array.isArray(onSamples) && onSamples.length > 0 && onSamples.every(isNonNegativeFiniteNumber);
  if (!offOk) invalidReasons.push('off-samples-invalid');
  if (!onOk) invalidReasons.push('on-samples-invalid');
  if (!offOk || !onOk) {
    return invalidOverheadResult(invalidReasons);
  }

  const windowFlagsSrc = isPlainObject(input.windowFlags) ? input.windowFlags : {};
  const hasLossless = hasOwn(input, 'losslessGate');
  const losslessGate = hasLossless && isPlainObject(input.losslessGate) ? input.losslessGate : null;
  const losslessPass = Boolean(
    losslessGate
    && losslessGate.gate === 'wrapper-lossless'
    && losslessGate.pass === true
    && (losslessGate.gateStatus === undefined || losslessGate.gateStatus === 'pass'),
  );
  const windowFlagFailures = [];
  if (!isPlainObject(input.windowFlags)) windowFlagFailures.push('window-flags-missing');
  if (!hasLossless) windowFlagFailures.push('lossless-evidence-missing');
  else if (!losslessPass) windowFlagFailures.push('lossless-gate-not-pass');

  const effectiveFlags = {
    windowValid: windowFlagsSrc.windowValid === true,
    chromeLockHeld: windowFlagsSrc.chromeLockHeld === true,
    uiPassDepthBalanced: windowFlagsSrc.uiPassDepthBalanced === true,
    wrapperLosslessPass: windowFlagsSrc.wrapperLosslessPass === true && losslessPass,
  };
  for (const k of GL_WRAPPER_WINDOW_FLAG_KEYS) {
    if (effectiveFlags[k] !== true) windowFlagFailures.push('window-flag-not-true:' + k);
  }
  const formalWindow = effectiveFlags.windowValid === true
    && effectiveFlags.chromeLockHeld === true
    && effectiveFlags.uiPassDepthBalanced === true
    && effectiveFlags.wrapperLosslessPass === true;

  const offMedianMs = medianOfNumbers(offSamples);
  const onMedianMs = medianOfNumbers(onSamples);
  const deltaMs = onMedianMs - offMedianMs;
  const deltaPct = offMedianMs > 0 ? (deltaMs / offMedianMs) * 100 : null;
  const meetsMsCriterion = deltaMs < OVERHEAD.maxExtraMsPerFrame;
  const meetsPctCriterion = deltaPct !== null && deltaPct < OVERHEAD.maxExtraPct;
  const meetsTarget = meetsPctCriterion || meetsMsCriterion;
  let pairedDeltaMedianMs = null;
  if (offSamples.length === onSamples.length) {
    pairedDeltaMedianMs = medianOfNumbers(offSamples.map((v, i) => onSamples[i] - v));
  }

  const violations = [];
  if (!meetsTarget) {
    if (!meetsMsCriterion) violations.push('overhead-delta-ms-not-met:' + deltaMs);
    if (deltaPct === null) violations.push('overhead-delta-pct-undefined');
    else if (!meetsPctCriterion) violations.push('overhead-delta-pct-not-met:' + deltaPct);
  }

  const invalidFinal = dedupeStrings(formalWindow ? invalidReasons : [...invalidReasons, ...windowFlagFailures]);
  let gateStatus;
  if (invalidFinal.length > 0) gateStatus = 'invalid';
  else if (meetsTarget) gateStatus = 'pass';
  else gateStatus = 'fail';
  const pass = gateStatus === 'pass';

  return {
    gate: 'wrapper-overhead',
    gateStatus,
    pass,
    formalOverheadGatePass: pass,
    formalWindow,
    referenceOnly: !formalWindow,
    windowValid: effectiveFlags.windowValid,
    chromeLockHeld: effectiveFlags.chromeLockHeld,
    meetsTarget,
    referenceTargetCheck: {
      meetsReferenceTargetInThisNonFormalWindow: meetsTarget,
      target: { ...GL_WRAPPER_OVERHEAD_TARGETS },
      rule: GL_WRAPPER_OVERHEAD_TARGETS.rule,
    },
    targets: { ...GL_WRAPPER_OVERHEAD_TARGETS },
    offSamplesMs: offSamples.slice(),
    onSamplesMs: onSamples.slice(),
    offSampleCount: offSamples.length,
    onSampleCount: onSamples.length,
    offMedianMs,
    onMedianMs,
    deltaMs,
    deltaPct,
    pairedDeltaMedianMs,
    meetsMsCriterion,
    meetsPctCriterion,
    windowFlags: effectiveFlags,
    windowFlagFailures: dedupeStrings(windowFlagFailures),
    violations: dedupeStrings(violations),
    invalidReasons: invalidFinal,
    reasonCodes: dedupeStrings([...invalidFinal, ...violations]),
    formalWindowHonesty: { formalWindow, formalM1GlGateRunOnRealGames: false },
    formalM1GlGateRunOnRealGames: false,
  };
}

/**
 * Strictly normalize the four evaluator window flags.
 * Only literal `true` is accepted. `wrapperLosslessPass` is derived from explicit lossless evidence:
 * a missing or failing losslessGate can never be upgraded to true by a flag.
 */
export function buildGlGateWindowFlags(input = {}) {
  const src = isPlainObject(input) ? input : {};
  const hasLossless = hasOwn(src, 'losslessGate');
  const losslessGate = hasLossless && isPlainObject(src.losslessGate) ? src.losslessGate : null;
  const losslessPass = Boolean(
    losslessGate
    && losslessGate.gate === 'wrapper-lossless'
    && losslessGate.pass === true
    && (losslessGate.gateStatus === undefined || losslessGate.gateStatus === 'pass'),
  );
  return Object.freeze({
    windowValid: src.windowValid === true,
    chromeLockHeld: src.chromeLockHeld === true,
    uiPassDepthBalanced: src.uiPassDepthBalanced === true,
    wrapperLosslessPass: hasLossless && losslessPass
      && (src.wrapperLosslessPass === undefined || src.wrapperLosslessPass === true),
  });
}

/**
 * Validate one wrapper snapshotCounters() frame against the evaluator's required-field and
 * accounting-identity contract before it is shipped to evaluateGlGates. Does not drop frames.
 */
export function validateWrapperSnapshot(snapshot) {
  const missingRequired = [];
  const badFields = [];
  const reasonCodes = [];
  try {
    if (!isPlainObject(snapshot)) {
      return {
        ok: false,
        missingRequired: REQUIRED_COUNTER_FIELDS.slice(),
        badFields: [],
        reasonCodes: ['snapshot-not-object'],
      };
    }
    const rec = {};
    for (const k of Object.keys(snapshot)) rec[k] = snapshot[k];
    for (const field of REQUIRED_COUNTER_FIELDS) {
      if (!hasOwn(rec, field) || rec[field] === undefined || rec[field] === null) {
        missingRequired.push(field);
        reasonCodes.push('missing-field:' + field);
      } else if (!isNonNegativeInt(rec[field])) {
        badFields.push(field);
        reasonCodes.push('non-integer-or-negative-field:' + field);
      }
    }
    if (missingRequired.length === 0 && badFields.length === 0) {
      if (rec.allGlDrawCalls !== rec.glDrawCallsUi + rec.otherDrawCalls) reasonCodes.push('identity-total-draw-mismatch');
      if (rec.glDrawCallsUi !== rec.glDrawCallsDirect + rec.glDrawCallsBuildRun + rec.otherUiBucket) reasonCodes.push('identity-ui-subbuckets-mismatch');
      if (rec.irGlDrawCallsUi !== rec.irGlDrawCallsBatch + rec.irGlDrawCallsSlot + rec.irGlDrawCallsBackdrop + rec.irGlDrawCallsText + rec.otherIrPass) {
        reasonCodes.push('identity-ir-subbuckets-mismatch');
      }
      if (rec.irGlDrawCallsUi > rec.glDrawCallsUi) reasonCodes.push('identity-ir-ui-exceeds-total-ui');
      const invalidTarget = hasOwn(rec, 'invalidTargetFboBinds') && rec.invalidTargetFboBinds !== undefined ? rec.invalidTargetFboBinds : 0;
      if (!isNonNegativeInt(invalidTarget) || rec.fboBindCalls !== rec.fboSwitches + rec.redundantFboBinds + invalidTarget) {
        reasonCodes.push('fbo-bind-partition-mismatch');
      }
      if (hasOwn(rec, 'validFboBindCalls') && rec.validFboBindCalls !== undefined && rec.validFboBindCalls !== rec.fboSwitches + rec.redundantFboBinds) {
        reasonCodes.push('fbo-valid-bind-calls-mismatch');
      }
      if (rec.programSwitches > rec.useProgramCalls) reasonCodes.push('program-switches-exceed-calls');
      if (hasOwn(rec, 'zeroInstanceDrawCallsUi') && rec.zeroInstanceDrawCallsUi !== undefined
        && rec.instanceDrawCalls + rec.nonInstancedDrawCallsUi + rec.zeroInstanceDrawCallsUi !== rec.glDrawCallsUi) {
        reasonCodes.push('ui-draw-kind-partition-mismatch');
      }
      if (rec.uiPassDepth !== 0) reasonCodes.push('ui-pass-depth-not-zero');
      if (hasOwn(rec, 'passUnderflowCount') && rec.passUnderflowCount !== undefined && rec.passUnderflowCount > 0) reasonCodes.push('pass-underflow-nonzero');
      if (rec.uiPassDepthBalanced === false) reasonCodes.push('ui-pass-depth-unbalanced');
    }
  } catch (err) {
    return {
      ok: false,
      missingRequired,
      badFields,
      reasonCodes: ['snapshot-unreadable:' + safeErrorLabel(err)],
    };
  }
  const codes = dedupeStrings(reasonCodes);
  return { ok: codes.length === 0, missingRequired, badFields, reasonCodes: codes };
}

/**
 * Copy wrapper snapshots into plain evaluator records. Every input element is preserved in order
 * (no filtering/dropping): invalid frames must reach evaluateGlGates so the gate rejects them.
 */
export function buildGlScenarioRecords(snapshots) {
  if (!Array.isArray(snapshots)) return [];
  return snapshots.map((snap) => {
    try {
      return JSON.parse(JSON.stringify(snap));
    } catch {
      return snap;
    }
  });
}

/**
 * Build the OFF/ON wrapper arm injection spec for an A/B lossless run.
 * OFF arm injects no wrapper; ON arm injects the generated init script before page scripts.
 */
export function buildWrapperArmSpec(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const initOptions = isPlainObject(opts.initOptions) ? { ...opts.initOptions } : {};
  const candidate = initOptions.globalName;
  const globalName = typeof candidate === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(candidate)
    ? candidate
    : AUDIT_GL_GATE_GLOBAL;
  const initScript = buildAuditGlCounterInitScript({ ...initOptions, globalName });
  return {
    counterVersion: AUDIT_GL_COUNTER_VERSION,
    globalName,
    off: Object.freeze({
      arm: 'wrapper-off',
      wrapperEnabled: false,
      initScript: null,
      pageInitScripts: Object.freeze([]),
      globalName,
    }),
    on: Object.freeze({
      arm: 'wrapper-on',
      wrapperEnabled: true,
      initScript,
      pageInitScripts: Object.freeze([initScript]),
      globalName,
    }),
    contract: Object.freeze({
      injectBeforePageScripts: true,
      offArmMustNotInjectWrapper: true,
      sameFixtureAndScenarioRequired: true,
      teardown: 'api.unwrap() full teardown; verify api.verifyUnwrapped(gl).pass === true',
    }),
  };
}

function snapshotDepthInfo(snapshotsByScenario) {
  let failures = 0;
  if (!isPlainObject(snapshotsByScenario)) return { checked: false, failures: 0 };
  for (const key of Object.keys(snapshotsByScenario)) {
    const arr = snapshotsByScenario[key];
    if (!Array.isArray(arr)) continue;
    for (const frame of arr) {
      let obj = null;
      if (isPlainObject(frame)) obj = frame;
      else if (typeof frame === 'string') {
        try {
          const parsed = JSON.parse(frame);
          if (isPlainObject(parsed)) obj = parsed;
        } catch { obj = null; }
      }
      if (!obj) continue;
      const inner = isPlainObject(obj.gl) ? obj.gl : null;
      const depth = obj.uiPassDepth !== undefined ? obj.uiPassDepth : (inner ? inner.uiPassDepth : undefined);
      const underflow = obj.passUnderflowCount !== undefined ? obj.passUnderflowCount : (inner ? inner.passUnderflowCount : undefined);
      const balanced = obj.uiPassDepthBalanced !== undefined ? obj.uiPassDepthBalanced : (inner ? inner.uiPassDepthBalanced : undefined);
      if (depth !== 0) failures += 1;
      if (underflow !== undefined && underflow !== 0) failures += 1;
      if (balanced === false) failures += 1;
    }
  }
  return { checked: true, failures };
}

function buildBaselineResult(fields) {
  const out = {};
  for (const key of GL_BASELINE_REPORT_FIELD_CONTRACT) {
    out[key] = hasOwn(fields, key) ? fields[key] : null;
  }
  for (const key of Object.keys(fields)) {
    if (!hasOwn(out, key)) out[key] = fields[key];
  }
  return out;
}

function buildInvalidBaselineResult(reasons, base = {}) {
  const flags = {
    windowValid: false,
    chromeLockHeld: false,
    uiPassDepthBalanced: false,
    wrapperLosslessPass: false,
  };
  const evaluation = base.evaluation || evaluateGlGates(null, flags);
  const reasonList = dedupeStrings(reasons);
  return buildBaselineResult({
    schemaVersion: 1,
    gate: 'baseline-gl-gate',
    thresholds: { ...GL_GATE_THRESHOLDS },
    officialThresholds: { ...GL_GATE_THRESHOLDS },
    windowFlags: flags,
    window: { ...evaluation.window },
    windowValid: false,
    chromeLockHeld: false,
    formalWindow: false,
    wrapperLosslessPass: false,
    losslessGate: base.losslessGate !== undefined ? base.losslessGate : null,
    overheadGate: base.overheadGate !== undefined ? base.overheadGate : invalidOverheadResult(['overhead-gate-missing']),
    glGate: evaluation,
    fullM1FourScenarioCertificate: false,
    formalM1GlGateRunOnRealGames: false,
    realGameRun: false,
    readiness: {
      realGameRun: false,
      windowValid: false,
      chromeLockHeld: false,
      uiPassDepthBalanced: false,
      wrapperLosslessPass: false,
      fourScenariosEvaluated: false,
      fourScenarioCertificate: false,
      overheadFormalPass: false,
      formalWindow: false,
      baselineGlIntegrationReady: false,
    },
    reasonCodes: reasonList.length > 0 ? reasonList : ['invalid-input'],
    snapshotDepthFailureCount: 0,
  });
}

/**
 * Baseline harness entry point: assemble the report-ready GL gate section from the wrapper
 * snapshots of the four M1 scenarios, the lossless gate evidence and the overhead evidence.
 *
 * Input:
 *   {
 *     snapshotsByScenario: { battleNoBackdrop: snapshot[], battleTwoLiveBackdrop: ..., deckScrollPrebaked: ..., deckScrollLive: ... },
 *     windowValid: boolean,            // from outerMeta (formal clean window only)
 *     chromeLockHeld: boolean,         // from outerMeta (exclusive chrome.lock held throughout)
 *     uiPassDepthBalanced: boolean,    // caller's assertion; AND-ed with per-snapshot uiPassDepth checks
 *     losslessGate: evaluateWrapperLosslessGate(...) result,
 *     overheadSamples?: { offSamplesMs: number[], onSamplesMs: number[] },
 *     overheadGate?: evaluateWrapperOverheadGate(...) result (used when overheadSamples is absent),
 *     thresholds?: stricter-only overrides passed through to evaluateGlGates,
 *     statRule?: 'mean-and-median' (anything else invalid),
 *     realGameRun: boolean,            // true only for a real-game run (mock/self-check must never set)
 *   }
 *
 * Formal honesty: formalM1GlGateRunOnRealGames is true ONLY when realGameRun=true, the evaluator
 * issues the four-scenario certificate (all 4 scenarios pass, all window flags true, mean+median
 * within official thresholds) AND the formal overhead gate passed with lossless evidence.
 */
export function evaluateBaselineGlGate(input) {
  try {
    return evaluateBaselineGlGateUnchecked(input);
  } catch (err) {
    return buildInvalidBaselineResult(['input-threw:' + safeErrorLabel(err)]);
  }
}

function evaluateBaselineGlGateUnchecked(input) {
  if (!isPlainObject(input)) return buildInvalidBaselineResult(['input-not-object']);
  const invalidReasons = [];

  const losslessGate = isPlainObject(input.losslessGate) ? input.losslessGate : null;
  const losslessPass = Boolean(
    losslessGate
    && losslessGate.gate === 'wrapper-lossless'
    && losslessGate.pass === true
    && (losslessGate.gateStatus === undefined || losslessGate.gateStatus === 'pass'),
  );
  if (!losslessGate) invalidReasons.push('lossless-evidence-missing');
  else if (!losslessPass) invalidReasons.push('wrapper-lossless-not-pass');

  const snapshotsByScenario = input.snapshotsByScenario;
  const depthInfo = snapshotDepthInfo(snapshotsByScenario);
  if (!depthInfo.checked) invalidReasons.push('scenarios-missing');
  if (depthInfo.failures > 0) invalidReasons.push('window-ui-pass-depth-unbalanced:snapshots');

  const flags = buildGlGateWindowFlags({
    windowValid: input.windowValid,
    chromeLockHeld: input.chromeLockHeld,
    uiPassDepthBalanced: input.uiPassDepthBalanced === true && depthInfo.checked && depthInfo.failures === 0,
    wrapperLosslessPass: input.wrapperLosslessPass,
    losslessGate: losslessGate || undefined,
  });

  const recordsInput = isPlainObject(snapshotsByScenario) ? snapshotsByScenario : null;
  const evalOptions = {
    windowValid: flags.windowValid,
    chromeLockHeld: flags.chromeLockHeld,
    uiPassDepthBalanced: flags.uiPassDepthBalanced,
    wrapperLosslessPass: flags.wrapperLosslessPass,
  };
  if (input.thresholds !== undefined) evalOptions.thresholds = input.thresholds;
  if (input.statRule !== undefined) evalOptions.statRule = input.statRule;
  const evaluation = evaluateGlGates(recordsInput, evalOptions);

  // Overhead evidence: recompute from samples when supplied, else use provided evaluated gate.
  let overheadGate;
  if (isPlainObject(input.overheadSamples)) {
    overheadGate = evaluateWrapperOverheadGate({
      offSamplesMs: input.overheadSamples.offSamplesMs,
      onSamplesMs: input.overheadSamples.onSamplesMs,
      windowFlags: {
        windowValid: flags.windowValid,
        chromeLockHeld: flags.chromeLockHeld,
        uiPassDepthBalanced: flags.uiPassDepthBalanced,
        wrapperLosslessPass: flags.wrapperLosslessPass,
      },
      losslessGate: losslessGate || undefined,
    });
  } else if (isPlainObject(input.overheadGate)) {
    overheadGate = input.overheadGate;
  } else {
    overheadGate = invalidOverheadResult(['overhead-evidence-missing']);
  }
  const overheadFormalPass = Boolean(
    overheadGate
    && overheadGate.gate === 'wrapper-overhead'
    && overheadGate.gateStatus === 'pass'
    && overheadGate.pass === true
    && overheadGate.formalWindow === true,
  );

  const realGameRun = input.realGameRun === true;
  const certificate = evaluation.fullM1FourScenarioCertificate === true;
  const formalWindow = flags.windowValid === true
    && flags.chromeLockHeld === true
    && flags.uiPassDepthBalanced === true
    && flags.wrapperLosslessPass === true;
  const formalM1GlGateRunOnRealGames = Boolean(realGameRun && certificate && overheadFormalPass && formalWindow);

  const extraReasons = [];
  if (depthInfo.failures > 0) extraReasons.push('window-ui-pass-depth-unbalanced:snapshots');
  if (!realGameRun) extraReasons.push('real-game-run-not-declared');
  if (!overheadFormalPass) {
    const orc = Array.isArray(overheadGate && overheadGate.reasonCodes) ? overheadGate.reasonCodes : [];
    extraReasons.push(...(orc.length > 0 ? orc : ['overhead-gate-not-pass']));
  }
  const evalReasons = Array.isArray(evaluation.reasonCodes) ? evaluation.reasonCodes : [];
  const reasonCodes = formalM1GlGateRunOnRealGames
    ? ['ok']
    : dedupeStrings([...evalReasons, ...invalidReasons, ...extraReasons]).filter((r) => r !== 'ok');

  const readiness = {
    realGameRun,
    windowValid: flags.windowValid === true,
    chromeLockHeld: flags.chromeLockHeld === true,
    uiPassDepthBalanced: flags.uiPassDepthBalanced === true,
    wrapperLosslessPass: flags.wrapperLosslessPass === true,
    fourScenariosEvaluated: evaluation.allFourScenariosEvaluated === true,
    fourScenarioCertificate: certificate,
    overheadFormalPass,
    formalWindow,
    baselineGlIntegrationReady: formalM1GlGateRunOnRealGames,
  };

  return buildBaselineResult({
    schemaVersion: 1,
    gate: 'baseline-gl-gate',
    thresholds: { ...evaluation.thresholds },
    officialThresholds: { ...GL_GATE_THRESHOLDS },
    windowFlags: { ...flags },
    window: { ...evaluation.window },
    windowValid: flags.windowValid === true,
    chromeLockHeld: flags.chromeLockHeld === true,
    formalWindow,
    wrapperLosslessPass: flags.wrapperLosslessPass === true,
    losslessGate: losslessGate || null,
    overheadGate,
    glGate: evaluation,
    fullM1FourScenarioCertificate: certificate,
    formalM1GlGateRunOnRealGames,
    realGameRun,
    readiness,
    reasonCodes: reasonCodes.length > 0 ? reasonCodes : ['invalid-input'],
    snapshotDepthFailureCount: depthInfo.failures,
  });
}

function makeSyntheticSnapshot(uiDraws) {
  return {
    glDrawCallsUi: uiDraws,
    glDrawCallsDirect: 0,
    glDrawCallsBuildRun: 0,
    otherUiBucket: uiDraws,
    irGlDrawCallsBatch: 0,
    irGlDrawCallsSlot: 0,
    irGlDrawCallsBackdrop: 0,
    irGlDrawCallsText: uiDraws,
    otherIrPass: 0,
    irGlDrawCallsUi: uiDraws,
    otherDrawCalls: 7,
    allGlDrawCalls: uiDraws + 7,
    fboBindCalls: 0,
    fboSwitches: 0,
    redundantFboBinds: 0,
    invalidTargetFboBinds: 0,
    programSwitches: 0,
    useProgramCalls: 0,
    uniformCalls: 0,
    instancesDrawnTotal: 0,
    uiInstancesDrawnTotal: 0,
    instanceDrawCalls: 0,
    nonInstancedDrawCallsUi: uiDraws,
    zeroInstanceDrawCallsUi: 0,
    uiPassDepth: 0,
    passUnderflowCount: 0,
    uiPassDepthBalanced: true,
  };
}

function makeSyntheticPixels() {
  const data = new Uint8Array(2 * 2 * 4);
  for (let i = 0; i < 4; i += 1) {
    data[i * 4] = 10;
    data[i * 4 + 1] = 20;
    data[i * 4 + 2] = 30;
    data[i * 4 + 3] = 255;
  }
  return { width: 2, height: 2, data };
}

function makeSyntheticLosslessInput({ badPixels = false, includeTrajectory = true } = {}) {
  const offPixels = makeSyntheticPixels();
  const onPixels = makeSyntheticPixels();
  if (badPixels) onPixels.data[0] = 15;
  const off = {
    pixels: offPixels,
    boxes: [{ id: 'hud', x: 1, y: 2, width: 10, height: 12 }],
    pageErrors: [],
  };
  const on = {
    pixels: onPixels,
    boxes: [{ id: 'hud', x: 1, y: 2, width: 10, height: 12 }],
    pageErrors: [],
  };
  if (includeTrajectory) {
    off.trajectoryEndState = { scrollTop: 10, screen: 'deck' };
    on.trajectoryEndState = { scrollTop: 10, screen: 'deck' };
  }
  return { off, on };
}

/**
 * Pure-Node self-check for the baseline integration helper contract itself.
 * A baseline harness (and the M101 --local-mock self-check) can call this at startup to prove
 * the frozen thresholds, OFF/ON lossless/overhead gates and formal honesty labels behave.
 */
export function runBaselineIntegrationSelfCheck() {
  const checks = {};
  const llGood = evaluateWrapperLosslessGate(makeSyntheticLosslessInput());
  const llBadPixel = evaluateWrapperLosslessGate(makeSyntheticLosslessInput({ badPixels: true }));
  const llNoTraj = evaluateWrapperLosslessGate(makeSyntheticLosslessInput({ includeTrajectory: false }));
  const windowFlagsAll = {
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true,
  };
  const ohGood = evaluateWrapperOverheadGate({
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [10.1, 10.1, 10.1],
    windowFlags: windowFlagsAll,
    losslessGate: llGood,
  });
  const ohBoundary = evaluateWrapperOverheadGate({
    offSamplesMs: [100, 100, 100],
    onSamplesMs: [103, 103, 103],
    windowFlags: windowFlagsAll,
    losslessGate: llGood,
  });
  const ohNonFormal = evaluateWrapperOverheadGate({
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [10.1, 10.1, 10.1],
    windowFlags: { ...windowFlagsAll, windowValid: false },
    losslessGate: llGood,
  });
  const ohNoLossless = evaluateWrapperOverheadGate({
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [10.1, 10.1, 10.1],
    windowFlags: windowFlagsAll,
  });
  const flagsNoLossless = buildGlGateWindowFlags({
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true,
  });
  const armSpec = buildWrapperArmSpec();

  const snapsFour = () => ({
    battleNoBackdrop: [makeSyntheticSnapshot(5)],
    battleTwoLiveBackdrop: [makeSyntheticSnapshot(5)],
    deckScrollPrebaked: [makeSyntheticSnapshot(5)],
    deckScrollLive: [makeSyntheticSnapshot(5)],
  });
  const baselineInput = (over = {}) => ({
    snapshotsByScenario: snapsFour(),
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    losslessGate: llGood,
    overheadSamples: { offSamplesMs: [10, 10, 10], onSamplesMs: [10.1, 10.1, 10.1] },
    realGameRun: true,
    ...over,
  });
  const baseGood = evaluateBaselineGlGate(baselineInput());
  const baseDirty = evaluateBaselineGlGate(baselineInput({ windowValid: false }));
  const baseLoosen = evaluateBaselineGlGate(baselineInput({ thresholds: { battleNoBackdrop: 100 } }));
  const baseNoOverhead = evaluateBaselineGlGate(baselineInput({ overheadSamples: undefined }));
  const tamperedSnap = { ...makeSyntheticSnapshot(5) };
  tamperedSnap.allGlDrawCalls += 1;

  checks.thresholdsFrozenExact = GL_GATE_THRESHOLDS.battleNoBackdrop === 40
    && GL_GATE_THRESHOLDS.battleTwoLiveBackdrop === 120
    && GL_GATE_THRESHOLDS.deckScrollPrebaked === 45
    && GL_GATE_THRESHOLDS.deckScrollLive === 100
    && LOSS.deltaGt4PixelsMax === 0 && LOSS.maxDeltaMax === 2
    && LOSS.maxBoxDeltaPx === 0.5 && LOSS.maxPageErrors === 0
    && OVERHEAD.maxExtraPct === 3 && OVERHEAD.maxExtraMsPerFrame === 0.2;
  checks.losslessPassesCleanEvidence = llGood.pass === true && llGood.gateStatus === 'pass'
    && llGood.trajectoryEndState.compared === true && llGood.trajectoryEndState.equal === true;
  checks.losslessRejectsDeltaGt4 = llBadPixel.pass === false && llBadPixel.gateStatus === 'fail'
    && llBadPixel.violations.some((v) => v.startsWith('pixels-delta-gt4:'));
  checks.losslessRejectsMissingTrajectory = llNoTraj.pass === false && llNoTraj.gateStatus === 'invalid';
  checks.overheadFormalPassBelowTarget = ohGood.pass === true && ohGood.gateStatus === 'pass'
    && ohGood.formalWindow === true && ohGood.formalOverheadGatePass === true;
  checks.overheadBoundaryFails = ohBoundary.pass === false && ohBoundary.gateStatus === 'fail'
    && ohBoundary.meetsTarget === false;
  checks.overheadNonFormalWindowInvalid = ohNonFormal.pass === false && ohNonFormal.gateStatus === 'invalid'
    && ohNonFormal.referenceOnly === true && ohNonFormal.meetsTarget === true
    && ohNonFormal.formalM1GlGateRunOnRealGames === false;
  checks.overheadMissingLosslessInvalid = ohNoLossless.pass === false && ohNoLossless.gateStatus === 'invalid'
    && ohNoLossless.windowFlags.wrapperLosslessPass === false
    && ohNoLossless.windowFlagFailures.includes('lossless-evidence-missing');
  checks.windowFlagsRequireLosslessEvidence = flagsNoLossless.wrapperLosslessPass === false;
  checks.wrapperArmSpecOffOnSwitching = armSpec.off.initScript === null
    && armSpec.off.pageInitScripts.length === 0
    && armSpec.on.initScript === buildAuditGlCounterInitScript()
    && armSpec.on.pageInitScripts.length === 1;
  let allContractFields = true;
  for (const key of GL_BASELINE_REPORT_FIELD_CONTRACT) {
    if (!hasOwn(baseGood, key)) allContractFields = false;
  }
  checks.reportContractFieldsPresent = allContractFields;
  checks.baselineGateFormalPassRequiresAllEvidence = baseGood.fullM1FourScenarioCertificate === true
    && baseGood.formalM1GlGateRunOnRealGames === true
    && baseGood.readiness.baselineGlIntegrationReady === true;
  checks.baselineGateRejectsDirtyWindow = baseDirty.formalM1GlGateRunOnRealGames === false
    && baseDirty.fullM1FourScenarioCertificate === false
    && baseDirty.glGate.gateStatus === 'invalid';
  checks.baselineGateRejectsThresholdLoosening = baseLoosen.formalM1GlGateRunOnRealGames === false
    && baseLoosen.thresholds.battleNoBackdrop === 40
    && baseLoosen.glGate.gateStatus === 'invalid';
  checks.baselineGateRejectsMissingOverhead = baseNoOverhead.formalM1GlGateRunOnRealGames === false
    && baseNoOverhead.readiness.overheadFormalPass === false;
  checks.snapshotValidationFlagsTampering = validateWrapperSnapshot(makeSyntheticSnapshot(5)).ok === true
    && validateWrapperSnapshot(tamperedSnap).ok === false;

  const failures = Object.keys(checks).filter((k) => checks[k] !== true);
  return {
    gate: 'baseline-integration-self-check',
    syntheticSelfCheck: true,
    browserStarted: false,
    windowValid: false,
    formalWindow: false,
    formalM1GlGateRunOnRealGames: false,
    pass: failures.length === 0,
    checks,
    failures,
  };
}
