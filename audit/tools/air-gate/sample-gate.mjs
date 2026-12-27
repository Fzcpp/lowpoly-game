/**
 * AIR sample gate (M575): one fail-closed verdict combining the AIR sample
 * runner report (`air-sample-runner/1`) with an optional original-vs-AIR
 * visual diff, under thresholds from the air-gate pixel gate.
 *
 * Two layers:
 *
 *   - `evaluateSampleGate(input, options)` — pure, deterministic, never
 *     throws. It folds every piece of supplied evidence into a single
 *     `air-sample-gate/1` report. No clocks, no randomness, no host paths:
 *     identical inputs always produce a byte-identical report (the tests pin
 *     this via `stableStringify`).
 *   - `runSampleGate(options, deps)` — orchestration + CLI. Capture mode
 *     (default) captures the original page screenshot and runs the AIR
 *     sample via the importable helpers of `tools/air-visual-diff`
 *     (`captureOriginalScreenshot` / `captureAirSampleScreenshot`,
 *     themselves delegating to `tools/air-sample-runner/run-sample.mjs`);
 *     offline mode diffs existing `--original` / `--air` PNGs against an
 *     existing `--sample-report` JSON. Neither upstream tool is edited —
 *     imported only. `deps.captureOriginalFn` / `deps.captureAirFn` /
 *     `deps.runSampleFn` are injectable so tests run hermetically with fake
 *     drivers and never launch Chrome.
 *
 * Gates (canonical order, `SAMPLE_GATE_CHECK_IDS`):
 *   - `sample`      runner report present, schema `air-sample-runner/1`,
 *                   `pass === true`, exit code 0, `failedChecks` empty, and
 *                   gameId consistent between input and report. When the
 *                   caller omits `sampleExitCode`, it is inferred from
 *                   `report.pass` exactly the way the runner derives its own
 *                   exit code (`pass ? 0 : 1`) and flagged via
 *                   `exitCodeInferred: true`; `runSampleGate` always passes
 *                   the real runner exit code.
 *   - `zero-dom`    `zeroDom.pass === true` (report value, optionally
 *                   overridden by `input.zeroDomPass`; a conflicting override
 *                   fails closed, never masks the report).
 *   - `console`     console-error and page-error counts are measured
 *                   integers equal to 0; conflicting scalar overrides fail.
 *   - `runtime`     post-boot runtime-error and webhost-error counts are 0,
 *                   the diagnostics mirror agrees with `runtimeErrors`, and
 *                   the listed error rows never exceed the reported count.
 *   - `diagnostics` boot diagnostics present with `errorCount === 0` and
 *                   `scripts.failed === 0` (missing/`null` fails closed).
 *   - `screenshot`  original and AIR screenshots are present with matching
 *                   byte lengths and SHA-256 digests. Evidence resolves from
 *                   in-memory bytes first, then caller summaries
 *                   (`originalScreenshot` / `airScreenshot`), then the runner
 *                   report's `screenshot` block (AIR side). When AIR bytes
 *                   are supplied they must match the runner report's
 *                   `screenshot.byteLength` (stale/truncated fail-closed).
 *   - `visual`      optional pixel gate. When both screenshots (or a
 *                   precomputed `computeVisualDiff` result as `visualDiff`)
 *                   are available it evaluates `evaluatePixelGate` stats
 *                   from `tools/air-gate/png-diff.mjs` plus a tile-hotspot
 *                   budget; otherwise it is `skipped` (pass) unless
 *                   `requireVisual` is set. Dimensions of a provided
 *                   `visualDiff` are cross-checked against the PNG IHDRs of
 *                   any supplied bytes. Threshold Problems (unknown keys,
 *                   negative/NaN values, bad tolerance/tile size) always fail
 *                   this check closed.
 *
 * Thresholds (`DEFAULT_SAMPLE_GATE_THRESHOLDS`, strict-by-default):
 *   `maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0,
 *   maxHotspotTiles: 0, tolerance: 0`. Overrides merge (later wins) from
 *   `input.pixelThresholds`, `input.thresholds`, top-level input keys,
 *   then the same slots on `options`, then scalar `tolerance`. `tileSize`
 *   (default 128) and `topRegions` (default 8) are separate options. The
 *   resolved thresholds are echoed in the report.
 *
 * Fail-closed posture: missing, mistyped, conflicting or inconsistent
 * evidence fails the corresponding check; `evaluateSampleGate` never throws
 * (an internal error still yields a structured all-fail report). Hotspot
 * accounting is a single O(tiles) pass and a provided `visualDiff` is never
 * re-sorted — only its first 8 top regions are sanitized into the report —
 * so evaluation stays linear in the evidence size.
 *
 * Outputs (always under an `out/` directory; `reports/`, non-`out/` paths
 * and protected inputs are refused via the visual-diff guard before any
 * capture starts; colliding targets and input aliasing are refused too):
 *   `<outDir>/report.json` (schema `air-sample-gate/1`), plus in capture
 *   mode `<outDir>/original.png` and `<outDir>/air.png`. The sample runner
 *   keeps writing its own report/screenshot under `out/air-sample-runner/`
 *   (or `--air-runner-report` / `--air-out`).
 *
 * Exit codes: 0 = gate passed, 1 = gate FAIL (report still written),
 * 2 = usage/config refusal (unknown args, invalid numerics, refused or
 * colliding output path, incomplete offline trio, unreadable offline
 * inputs; nothing written).
 *
 * Pure Node 20 built-ins only; no third-party dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { crc32, evaluatePixelGate } from './png-diff.mjs';
import { computeVisualDiff } from '../air-visual-diff/diff.mjs';
import {
  captureOriginalScreenshot,
  captureAirSampleScreenshot,
  assertVisualDiffPathAllowed,
  canonicalizePathForGuardNative,
  DEFAULT_VIEWPORT,
} from '../air-visual-diff/capture.mjs';
import {
  evaluateOriginalCapture,
  evaluateAirCapture,
} from '../air-visual-diff/compare.mjs';
import { stableStringify } from '../air-visual-diff/report.mjs';
import { SAMPLE_REPORT_SCHEMA } from '../air-sample-runner/run-sample.mjs';
import { validateGameId, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const SAMPLE_GATE_SCHEMA = 'air-sample-gate/1';
export const SAMPLE_GATE_SCHEMA_VERSION = 1;
export const SAMPLE_GATE_CHECK_IDS = Object.freeze([
  'sample',
  'zero-dom',
  'console',
  'runtime',
  'diagnostics',
  'screenshot',
  'visual',
]);
export const DEFAULT_SAMPLE_GATE_THRESHOLDS = Object.freeze({
  maxDiffPixels: 0,
  maxDiffRatio: 0,
  maxChannelDiff: 0,
  maxInkMass: 0,
  maxHotspotTiles: 0,
  tolerance: 0,
});
export const DEFAULT_SAMPLE_GATE_TILE_SIZE = 128;
export const DEFAULT_SAMPLE_GATE_TOP_REGIONS = 8;

const THRESHOLD_KEYS = Object.freeze(Object.keys(DEFAULT_SAMPLE_GATE_THRESHOLDS));
const PIXEL_THRESHOLD_KEYS = Object.freeze(['maxDiffPixels', 'maxDiffRatio', 'maxChannelDiff', 'maxInkMass']);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_SANITIZED_TOP_REGIONS = 8;

/** Usage/config refusal (CLI exit 2, nothing written). */
export class UsageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageConfigError';
    this.exitCode = 2;
  }
}

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function isPlainObjectLike(v) {
  return isObjectLike(v) && !Array.isArray(v);
}

function own(obj, key) {
  return isObjectLike(obj) && Object.prototype.hasOwnProperty.call(obj, key);
}

function describeValue(value) {
  if (typeof value === 'string') return JSON.stringify(value.length > 120 ? `${value.slice(0, 120)}...` : value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function errorMessage(err) {
  try {
    if (err && typeof err.message === 'string' && err.message.length > 0) return err.message.slice(0, 500);
    return String(err).slice(0, 500);
  } catch {
    return 'unknown error';
  }
}

function numOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function toByteArray(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

/**
 * Read `{ width, height }` from PNG bytes by validating the signature and
 * the IHDR chunk (length, type and CRC) only — no pixel decode. Throws on
 * anything malformed; callers convert that into a fail-closed reason.
 */
export function readPngDimensions(input) {
  const bytes = toByteArray(input);
  if (!bytes) throw new TypeError('PNG dimensions require PNG bytes (Uint8Array / ArrayBuffer)');
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (bytes.byteLength < 8 + 8 + 13 + 4) {
    throw new RangeError(`truncated PNG: ${bytes.byteLength} bytes`);
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== signature[i]) throw new RangeError('bad PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(8, false);
  const type = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
  if (type !== 'IHDR' || length !== 13) throw new RangeError(`first chunk must be a 13-byte IHDR, got ${type} (${length})`);
  const storedCrc = view.getUint32(8 + 8 + 13, false);
  if (crc32(bytes.subarray(12, 12 + 4 + 13)) !== storedCrc) throw new RangeError('IHDR CRC mismatch');
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`invalid PNG dimensions ${width}x${height}`);
  }
  return { width, height };
}

function pickTopLevelThresholds(obj) {
  const out = {};
  if (!isObjectLike(obj)) return out;
  for (const key of THRESHOLD_KEYS) {
    if (own(obj, key) && obj[key] !== undefined) out[key] = obj[key];
  }
  return out;
}

/**
 * Merge threshold sources (later wins) and validate. Sources in order:
 * `input.pixelThresholds`, `input.thresholds`, top-level input keys,
 * `options.pixelThresholds`, `options.thresholds`, top-level option keys;
 * scalar `tolerance` on input/options is applied last. Returns the resolved
 * thresholds (echoed verbatim in the report, even when invalid) plus a
 * `problems` list that fails the visual check closed.
 */
export function resolveSampleGateThresholds(input = {}, options = {}) {
  const src = isPlainObjectLike(input) ? input : {};
  const opts = isPlainObjectLike(options) ? options : {};
  const problems = [];
  const merged = { ...DEFAULT_SAMPLE_GATE_THRESHOLDS };
  const sources = [
    src.pixelThresholds,
    src.thresholds,
    pickTopLevelThresholds(src),
    opts.pixelThresholds,
    opts.thresholds,
    pickTopLevelThresholds(opts),
  ];
  for (const source of sources) {
    if (source === undefined || source === null) continue;
    if (!isPlainObjectLike(source)) {
      problems.push(`thresholds must be a plain object, got ${describeValue(source)}`);
      continue;
    }
    for (const key of Object.keys(source)) {
      if (!THRESHOLD_KEYS.includes(key)) {
        problems.push(`unknown threshold key: ${key}`);
        continue;
      }
      if (source[key] !== undefined) merged[key] = source[key];
    }
  }
  if (src.tolerance !== undefined) merged.tolerance = src.tolerance;
  if (opts.tolerance !== undefined) merged.tolerance = opts.tolerance;

  for (const key of PIXEL_THRESHOLD_KEYS) {
    const value = merged[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      problems.push(`threshold ${key} must be a finite number >= 0, got ${describeValue(value)}`);
    }
  }
  if (!Number.isInteger(merged.maxHotspotTiles) || merged.maxHotspotTiles < 0) {
    problems.push(`threshold maxHotspotTiles must be an integer >= 0, got ${describeValue(merged.maxHotspotTiles)}`);
  }
  const tolerance = merged.tolerance;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    problems.push(`threshold tolerance must be a finite number in [0, 255], got ${describeValue(tolerance)}`);
  }
  return { thresholds: merged, problems };
}

/**
 * Resolve a count that must be a measured integer >= 0. An explicit override
 * (not `undefined`) wins but must agree with the report value when both are
 * present — a conflict fails closed instead of masking the report.
 */
function resolveCount(label, reportValue, overrideValue) {
  const problems = [];
  let value;
  if (overrideValue !== undefined) {
    if (reportValue !== undefined && overrideValue !== reportValue) {
      problems.push(`${label} override ${describeValue(overrideValue)} conflicts with sample report value ${describeValue(reportValue)} (fail-closed)`);
    }
    value = overrideValue;
  } else {
    value = reportValue;
  }
  if (value === undefined || value === null) {
    problems.push(`${label} missing (fail-closed)`);
    return { value: null, problems };
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    problems.push(`${label} must be an integer >= 0, got ${describeValue(value)}`);
    return { value: null, problems };
  }
  return { value, problems };
}

function emptyScreenshotEvidence(source) {
  return { present: false, byteLength: 0, sha256: null, source: source ?? null };
}

/**
 * Resolve one screenshot's `{ present, byteLength, sha256, source }`
 * evidence from bytes, a caller summary, or a runner-report summary.
 * Appends fail-closed problems for malformed/inconsistent evidence.
 */
function resolveScreenshotEvidence({ label, bytesInput, summary, problems }) {
  if (bytesInput !== undefined && bytesInput !== null) {
    const bytes = toByteArray(bytesInput);
    if (!bytes) {
      problems.push(`${label} screenshot bytes must be Uint8Array/ArrayBuffer, got ${describeValue(bytesInput)}`);
      return emptyScreenshotEvidence('bytes');
    }
    if (bytes.byteLength === 0) {
      problems.push(`${label} screenshot bytes are empty (fail-closed)`);
      return emptyScreenshotEvidence('bytes');
    }
    return {
      present: true,
      byteLength: bytes.byteLength,
      sha256: sha256Hex(bytes),
      source: 'bytes',
    };
  }
  if (summary !== undefined && summary !== null) {
    if (!isPlainObjectLike(summary)) {
      problems.push(`${label} screenshot summary must be a plain object, got ${describeValue(summary)}`);
      return emptyScreenshotEvidence('summary');
    }
    let sha256 = null;
    if (summary.sha256 !== undefined && summary.sha256 !== null) {
      if (typeof summary.sha256 === 'string' && SHA256_HEX_RE.test(summary.sha256)) {
        sha256 = summary.sha256.toLowerCase();
      } else {
        problems.push(`${label} screenshot sha256 must be 64 hex characters, got ${describeValue(summary.sha256)}`);
      }
    }
    const present = summary.present;
    const byteLength = summary.byteLength;
    if (present === true) {
      if (!Number.isInteger(byteLength) || byteLength <= 0) {
        problems.push(`${label} screenshot byteLength must be a positive integer when present, got ${describeValue(byteLength)}`);
        return { present: false, byteLength: 0, sha256, source: 'summary' };
      }
      return { present: true, byteLength, sha256, source: 'summary' };
    }
    if (present === false) {
      if (typeof byteLength === 'number' && byteLength > 0) {
        problems.push(`${label} screenshot summary is inconsistent: present=false with byteLength ${byteLength}`);
      }
      return { present: false, byteLength: 0, sha256, source: 'summary' };
    }
    problems.push(`${label} screenshot summary present must be a boolean, got ${describeValue(present)}`);
    return emptyScreenshotEvidence('summary');
  }
  problems.push(`${label} screenshot evidence missing (fail-closed)`);
  return emptyScreenshotEvidence(null);
}

function sanitizeTopRegion(tile) {
  const t = isPlainObjectLike(tile) ? tile : {};
  const num = (key) => numOrNull(t[key]);
  return {
    index: num('index'),
    column: num('column'),
    row: num('row'),
    x: num('x'),
    y: num('y'),
    width: num('width'),
    height: num('height'),
    diffPixels: num('diffPixels'),
    diffRatio: num('diffRatio'),
    maxChannelDiff: num('maxChannelDiff'),
    inkMass: num('inkMass'),
  };
}

function validateViewportLabel(value) {
  if (!isPlainObjectLike(value)) return null;
  return {
    width: numOrNull(value.width),
    height: numOrNull(value.height),
    dpr: numOrNull(value.dpr),
  };
}

function makeCheck(id, pass, reasons, extra = {}) {
  return { id, pass: Boolean(pass), status: 'evaluated', reasons: [...reasons], ...extra };
}

function failClosedSampleGateReport(message) {
  const reason = `sample gate evaluation failed closed: ${message}`;
  const checks = {};
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    checks[id] = makeCheck(id, false, [reason]);
  }
  checks.sample.reportSchema = null;
  checks.sample.reportPass = null;
  checks.sample.exitCode = null;
  checks.sample.exitCodeInferred = false;
  checks.sample.gameId = null;
  checks['zero-dom'].zeroDomPass = null;
  checks.console.consoleErrorCount = null;
  checks.console.pageErrorCount = null;
  checks.runtime.runtimeErrorCount = null;
  checks.runtime.webhostErrorCount = null;
  checks.diagnostics.frameCount = null;
  checks.diagnostics.errorCount = null;
  checks.diagnostics.scriptsFailed = null;
  checks.screenshot.original = emptyScreenshotEvidence(null);
  checks.screenshot.air = emptyScreenshotEvidence(null);
  checks.visual.source = null;
  checks.visual.stats = null;
  checks.visual.hotspot = null;
  return {
    schema: SAMPLE_GATE_SCHEMA,
    schemaVersion: SAMPLE_GATE_SCHEMA_VERSION,
    pass: false,
    ok: false,
    gameId: null,
    viewport: { width: null, height: null, dpr: null },
    requestedViewport: null,
    thresholds: { ...DEFAULT_SAMPLE_GATE_THRESHOLDS },
    checks,
    failedChecks: [...SAMPLE_GATE_CHECK_IDS],
    reasons: SAMPLE_GATE_CHECK_IDS.map((id) => `${id}: ${reason}`),
  };
}

/**
 * Pure sample-gate evaluation. `input`:
 * `{ gameId, sampleReport, sampleExitCode, zeroDomPass, consoleErrorCount,
 * pageErrorCount, runtimeErrorCount, webhostErrorCount, runtimeErrors,
 * originalBytes, airBytes, originalScreenshot, airScreenshot, visualDiff,
 * viewport, requestedViewport, extraReasons, thresholds/pixelThresholds,
 * maxDiffPixels/maxDiffRatio/maxChannelDiff/maxInkMass/maxHotspotTiles,
 * tolerance, tileSize, topRegions, requireVisual }`; `options` accepts the
 * same threshold/tolerance/tileSize/topRegions/requireVisual slots and wins
 * on conflict. Never throws; identical inputs produce identical reports.
 */
export function evaluateSampleGate(input = {}, options = {}) {
  try {
    return evaluateSampleGateInner(input, options);
  } catch (err) {
    return failClosedSampleGateReport(errorMessage(err));
  }
}

function evaluateSampleGateInner(input = {}, options = {}) {
  const src = isPlainObjectLike(input) ? input : {};
  const opts = isPlainObjectLike(options) ? options : {};
  const reportInput = own(src, 'sampleReport') ? src.sampleReport : src.report;

  const { thresholds, problems: thresholdProblems } = resolveSampleGateThresholds(src, opts);
  const tileSizeRaw = opts.tileSize !== undefined ? opts.tileSize
    : (src.tileSize !== undefined ? src.tileSize : DEFAULT_SAMPLE_GATE_TILE_SIZE);
  const tileSizeValid = Number.isInteger(tileSizeRaw) && tileSizeRaw > 0;
  const topRegionsRaw = opts.topRegions !== undefined ? opts.topRegions
    : (src.topRegions !== undefined ? src.topRegions : DEFAULT_SAMPLE_GATE_TOP_REGIONS);
  const topRegionsValid = Number.isInteger(topRegionsRaw) && topRegionsRaw >= 0;
  const requireVisual = opts.requireVisual === true || src.requireVisual === true;

  const visualConfigProblems = [...thresholdProblems];
  if (!tileSizeValid) {
    visualConfigProblems.push(`tileSize must be a positive integer, got ${describeValue(tileSizeRaw)}`);
  }
  if (!topRegionsValid) {
    visualConfigProblems.push(`topRegions must be a non-negative integer, got ${describeValue(topRegionsRaw)}`);
  }

  const report = isPlainObjectLike(reportInput) ? reportInput : null;

  // ---- sample check ----
  const sampleReasons = [];
  let exitCode = null;
  let exitCodeInferred = false;
  let resolvedGameId = null;
  if (reportInput !== undefined && reportInput !== null && !report) {
    sampleReasons.push(`sampleReport must be a plain object, got ${describeValue(reportInput)}`);
  }
  if (!report) {
    sampleReasons.push('sample runner report missing (fail-closed)');
  } else {
    if (report.schema !== SAMPLE_REPORT_SCHEMA) {
      sampleReasons.push(`sample report schema must be ${JSON.stringify(SAMPLE_REPORT_SCHEMA)}, got ${describeValue(report.schema)}`);
    }
    if (report.pass !== true) {
      sampleReasons.push(`sample report pass must be true, got ${describeValue(report.pass)}`);
    }
    const rawExitCode = src.sampleExitCode !== undefined ? src.sampleExitCode : opts.sampleExitCode;
    if (rawExitCode === undefined || rawExitCode === null) {
      exitCodeInferred = true;
      exitCode = report.pass === true ? 0 : 1;
    } else if (typeof rawExitCode === 'number' && Number.isInteger(rawExitCode)) {
      exitCode = rawExitCode;
    } else {
      sampleReasons.push(`sampleExitCode must be an integer, got ${describeValue(rawExitCode)}`);
    }
    if (exitCode !== null && exitCode !== 0) {
      sampleReasons.push(`sample runner exit code must be 0, got ${exitCode}${exitCodeInferred ? ' (inferred from report.pass)' : ''}`);
    }
    if (own(report, 'failedChecks')) {
      if (!Array.isArray(report.failedChecks)) {
        sampleReasons.push(`sample report failedChecks must be an array, got ${describeValue(report.failedChecks)}`);
      } else if (report.failedChecks.length > 0) {
        sampleReasons.push(`sample report failedChecks non-empty: ${report.failedChecks.map((f) => String(f)).join(', ')}`);
      }
    }
  }
  const reportGameId = report && typeof report.gameId === 'string' && report.gameId ? report.gameId : null;
  if (report && !reportGameId) sampleReasons.push('sample report gameId missing (fail-closed)');
  let inputGameId = null;
  const rawInputGameId = src.gameId !== undefined ? src.gameId : opts.gameId;
  if (rawInputGameId !== undefined && rawInputGameId !== null) {
    try {
      inputGameId = validateGameId(String(rawInputGameId));
    } catch (err) {
      sampleReasons.push(`gameId invalid: ${errorMessage(err)}`);
    }
  }
  if (inputGameId && reportGameId && inputGameId !== reportGameId) {
    sampleReasons.push(`gameId mismatch: input ${JSON.stringify(inputGameId)} vs sample report ${JSON.stringify(reportGameId)}`);
  }
  resolvedGameId = inputGameId || reportGameId;
  const sampleCheck = makeCheck('sample', sampleReasons.length === 0, sampleReasons, {
    reportSchema: report && typeof report.schema === 'string' ? report.schema : null,
    reportPass: report ? report.pass === true : null,
    exitCode,
    exitCodeInferred,
    gameId: resolvedGameId,
  });

  // ---- zero-dom check ----
  const zeroDomReasons = [];
  const reportZeroDom = report && isPlainObjectLike(report.zeroDom) ? report.zeroDom : null;
  const reportZeroDomPass = reportZeroDom && own(reportZeroDom, 'pass') ? reportZeroDom.pass : undefined;
  const zeroDomOverride = src.zeroDomPass !== undefined ? src.zeroDomPass : opts.zeroDomPass;
  let effectiveZeroDomPass = null;
  if (zeroDomOverride !== undefined) {
    if (typeof zeroDomOverride !== 'boolean') {
      zeroDomReasons.push(`zeroDomPass override must be a boolean, got ${describeValue(zeroDomOverride)}`);
    } else {
      effectiveZeroDomPass = zeroDomOverride;
      if (reportZeroDomPass !== undefined && zeroDomOverride !== reportZeroDomPass) {
        zeroDomReasons.push(`zeroDomPass override ${zeroDomOverride} conflicts with sample report value ${describeValue(reportZeroDomPass)} (fail-closed)`);
      }
    }
  } else if (reportZeroDomPass !== undefined) {
    effectiveZeroDomPass = reportZeroDomPass === true ? true : (reportZeroDomPass === false ? false : null);
    if (effectiveZeroDomPass === null) {
      zeroDomReasons.push(`zeroDom.pass must be a boolean, got ${describeValue(reportZeroDomPass)}`);
    }
  }
  if (!report) {
    zeroDomReasons.push('sample runner report missing (fail-closed)');
  } else if (effectiveZeroDomPass === null && zeroDomReasons.length === 0) {
    zeroDomReasons.push('zeroDom.pass missing (fail-closed)');
  }
  if (effectiveZeroDomPass !== true && zeroDomReasons.length === 0) {
    zeroDomReasons.push(`zeroDom.pass must be true, got ${describeValue(effectiveZeroDomPass)}`);
  }
  if (reportZeroDom && Array.isArray(reportZeroDom.reasons) && reportZeroDom.reasons.length > 0 && reportZeroDomPass === true) {
    zeroDomReasons.push(`sample report zeroDom.reasons non-empty despite pass=true: ${reportZeroDom.reasons.map((r) => String(r)).slice(0, 3).join('; ')}`);
  }
  const zeroDomCheck = makeCheck('zero-dom', zeroDomReasons.length === 0, zeroDomReasons, {
    zeroDomPass: effectiveZeroDomPass,
  });

  // ---- console check ----
  const consoleReasons = [];
  const reportConsole = report && isPlainObjectLike(report.console) ? report.console : null;
  const consoleCount = resolveCount(
    'consoleErrorCount',
    reportConsole && own(reportConsole, 'consoleErrorCount') ? reportConsole.consoleErrorCount : undefined,
    src.consoleErrorCount !== undefined ? src.consoleErrorCount : opts.consoleErrorCount,
  );
  const pageCount = resolveCount(
    'pageErrorCount',
    reportConsole && own(reportConsole, 'pageErrorCount') ? reportConsole.pageErrorCount : undefined,
    src.pageErrorCount !== undefined ? src.pageErrorCount : opts.pageErrorCount,
  );
  consoleReasons.push(...consoleCount.problems, ...pageCount.problems);
  if (consoleCount.value !== null && consoleCount.value > 0) {
    consoleReasons.push(`consoleErrorCount must be 0, got ${consoleCount.value}`);
  }
  if (pageCount.value !== null && pageCount.value > 0) {
    consoleReasons.push(`pageErrorCount must be 0, got ${pageCount.value}`);
  }
  if (reportConsole && reportConsole.pass === false) {
    consoleReasons.push('sample report console.pass === false');
  }
  const consoleCheck = makeCheck('console', consoleReasons.length === 0, consoleReasons, {
    consoleErrorCount: consoleCount.value,
    pageErrorCount: pageCount.value,
  });

  // ---- runtime check ----
  const runtimeReasons = [];
  const reportRuntime = report && isPlainObjectLike(report.runtimeErrors) ? report.runtimeErrors : null;
  const runtimeOverrideObj = isPlainObjectLike(src.runtimeErrors) ? src.runtimeErrors
    : (isPlainObjectLike(opts.runtimeErrors) ? opts.runtimeErrors : null);
  const runtimeCount = resolveCount(
    'runtimeErrorCount',
    reportRuntime && own(reportRuntime, 'count') ? reportRuntime.count : undefined,
    src.runtimeErrorCount !== undefined ? src.runtimeErrorCount
      : (opts.runtimeErrorCount !== undefined ? opts.runtimeErrorCount
        : (runtimeOverrideObj && own(runtimeOverrideObj, 'count') ? runtimeOverrideObj.count : undefined)),
  );
  const webhostCount = resolveCount(
    'webhostErrorCount',
    reportRuntime && own(reportRuntime, 'webhostErrorCount') ? reportRuntime.webhostErrorCount : undefined,
    src.webhostErrorCount !== undefined ? src.webhostErrorCount
      : (opts.webhostErrorCount !== undefined ? opts.webhostErrorCount
        : (runtimeOverrideObj && own(runtimeOverrideObj, 'webhostErrorCount') ? runtimeOverrideObj.webhostErrorCount : undefined)),
  );
  runtimeReasons.push(...runtimeCount.problems, ...webhostCount.problems);
  if (runtimeCount.value !== null && runtimeCount.value > 0) {
    runtimeReasons.push(`runtimeErrorCount must be 0, got ${runtimeCount.value}`);
  }
  if (webhostCount.value !== null && webhostCount.value > 0) {
    runtimeReasons.push(`webhostErrorCount must be 0, got ${webhostCount.value}`);
  }
  const reportDiagnostics = report && isPlainObjectLike(report.diagnostics) ? report.diagnostics : null;
  if (reportRuntime && own(reportRuntime, 'count')
    && reportDiagnostics && own(reportDiagnostics, 'runtimeErrorCount')
    && reportRuntime.count !== reportDiagnostics.runtimeErrorCount) {
    runtimeReasons.push(`runtime error count conflicts: runtimeErrors.count ${describeValue(reportRuntime.count)} vs diagnostics.runtimeErrorCount ${describeValue(reportDiagnostics.runtimeErrorCount)} (fail-closed)`);
  }
  if (reportRuntime && own(reportRuntime, 'webhostErrorCount')
    && reportDiagnostics && own(reportDiagnostics, 'webhostErrorCount')
    && reportRuntime.webhostErrorCount !== reportDiagnostics.webhostErrorCount) {
    runtimeReasons.push(`webhost error count conflicts: runtimeErrors.webhostErrorCount ${describeValue(reportRuntime.webhostErrorCount)} vs diagnostics.webhostErrorCount ${describeValue(reportDiagnostics.webhostErrorCount)} (fail-closed)`);
  }
  if (reportRuntime && Array.isArray(reportRuntime.errors)
    && typeof reportRuntime.count === 'number' && Number.isInteger(reportRuntime.count)
    && reportRuntime.errors.length > reportRuntime.count) {
    runtimeReasons.push(`runtimeErrors.errors lists ${reportRuntime.errors.length} row(s) but count is ${reportRuntime.count} (fail-closed)`);
  }
  const runtimeCheck = makeCheck('runtime', runtimeReasons.length === 0, runtimeReasons, {
    runtimeErrorCount: runtimeCount.value,
    webhostErrorCount: webhostCount.value,
  });

  // ---- diagnostics check ----
  const diagnosticsReasons = [];
  let frameCount = null;
  let diagnosticsErrorCount = null;
  let scriptsFailed = null;
  if (!reportDiagnostics) {
    diagnosticsReasons.push(report ? 'boot diagnostics missing (fail-closed)' : 'sample runner report missing (fail-closed)');
  } else {
    frameCount = numOrNull(reportDiagnostics.frameCount);
    const errCount = resolveCount(
      'diagnostics.errorCount',
      own(reportDiagnostics, 'errorCount') ? reportDiagnostics.errorCount : undefined,
      undefined,
    );
    diagnosticsReasons.push(...errCount.problems);
    diagnosticsErrorCount = errCount.value;
    if (diagnosticsErrorCount !== null && diagnosticsErrorCount > 0) {
      diagnosticsReasons.push(`diagnostics.errorCount must be 0, got ${diagnosticsErrorCount}`);
    }
    const scripts = isPlainObjectLike(reportDiagnostics.scripts) ? reportDiagnostics.scripts : null;
    const failed = resolveCount(
      'diagnostics.scripts.failed',
      scripts && own(scripts, 'failed') ? scripts.failed : undefined,
      undefined,
    );
    diagnosticsReasons.push(...failed.problems);
    scriptsFailed = failed.value;
    if (scriptsFailed !== null && scriptsFailed > 0) {
      diagnosticsReasons.push(`diagnostics.scripts.failed must be 0, got ${scriptsFailed}`);
    }
  }
  const diagnosticsCheck = makeCheck('diagnostics', diagnosticsReasons.length === 0, diagnosticsReasons, {
    frameCount,
    errorCount: diagnosticsErrorCount,
    scriptsFailed,
  });

  // ---- screenshot check ----
  const screenshotProblems = [];
  const originalEvidence = resolveScreenshotEvidence({
    label: 'original',
    bytesInput: src.originalBytes,
    summary: src.originalScreenshot !== undefined ? src.originalScreenshot : opts.originalScreenshot,
    problems: screenshotProblems,
  });
  const reportScreenshot = report && isPlainObjectLike(report.screenshot) ? report.screenshot : null;
  const airEvidence = resolveScreenshotEvidence({
    label: 'air',
    bytesInput: src.airBytes,
    summary: src.airScreenshot !== undefined ? src.airScreenshot
      : (opts.airScreenshot !== undefined ? opts.airScreenshot : reportScreenshot),
    problems: screenshotProblems,
  });
  const airBytesArr = toByteArray(src.airBytes);
  if (airBytesArr && airBytesArr.byteLength > 0 && reportScreenshot
    && typeof reportScreenshot.byteLength === 'number' && Number.isInteger(reportScreenshot.byteLength)
    && reportScreenshot.byteLength !== airBytesArr.byteLength) {
    screenshotProblems.push(`air screenshot byteLength ${airBytesArr.byteLength} does not match sample report ${reportScreenshot.byteLength} (stale or truncated, fail-closed)`);
  }
  if (reportScreenshot && reportScreenshot.present === false) {
    screenshotProblems.push('sample report screenshot.present === false (fail-closed)');
  }
  const screenshotCheck = makeCheck('screenshot', screenshotProblems.length === 0, screenshotProblems, {
    original: originalEvidence,
    air: airEvidence,
  });

  // ---- visual check ----
  const visualReasons = [...visualConfigProblems];
  let visualStatus = 'skipped';
  let visualSource = null;
  let visualStats = null;
  let hotspot = null;
  let diff = null;
  const providedDiffInput = src.visualDiff !== undefined ? src.visualDiff : opts.visualDiff;
  const providedDiff = isPlainObjectLike(providedDiffInput) ? providedDiffInput : null;
  if (providedDiffInput !== undefined && providedDiffInput !== null && !providedDiff) {
    visualReasons.push(`visualDiff must be a plain object, got ${describeValue(providedDiffInput)}`);
    visualStatus = 'evaluated';
  }
  const originalBytesArr = toByteArray(src.originalBytes);
  const hasOriginalBytes = Boolean(originalBytesArr && originalBytesArr.byteLength > 0);
  const hasAirBytes = Boolean(airBytesArr && airBytesArr.byteLength > 0);

  if (providedDiff) {
    diff = providedDiff;
    visualSource = 'provided';
    visualStatus = 'evaluated';
  } else if (hasOriginalBytes && hasAirBytes) {
    visualStatus = 'evaluated';
    if (visualConfigProblems.length === 0) {
      try {
        diff = computeVisualDiff(originalBytesArr, airBytesArr, {
          tolerance: thresholds.tolerance,
          tileSize: tileSizeRaw,
          topRegions: topRegionsRaw,
        });
        visualSource = 'computed';
      } catch (err) {
        visualReasons.push(`visual diff computation failed: ${errorMessage(err)}`);
      }
    }
  } else if (hasOriginalBytes !== hasAirBytes) {
    visualReasons.push('partial screenshot bytes: visual diff requires both original and air bytes (fail-closed)');
    visualStatus = 'evaluated';
  }

  if (diff) {
    visualStatus = 'evaluated';
    const width = numOrNull(diff.width);
    const height = numOrNull(diff.height);
    const totalPixelsRaw = numOrNull(diff.totalPixels);
    const maskedPixels = numOrNull(diff.maskedPixels) ?? 0;
    const countedPixels = numOrNull(diff.countedPixels) ?? (totalPixelsRaw !== null ? totalPixelsRaw - maskedPixels : null);
    const diffPixels = numOrNull(diff.diffPixels);
    const diffRatio = numOrNull(diff.diffRatio);
    const maxChannelDiff = numOrNull(diff.maxChannelDiff);
    const meanAbsDiff = numOrNull(diff.meanAbsDiff);
    const inkMass = numOrNull(diff.inkMass);
    const numericFields = [
      ['width', width], ['height', height], ['totalPixels', totalPixelsRaw],
      ['countedPixels', countedPixels], ['diffPixels', diffPixels], ['diffRatio', diffRatio],
      ['maxChannelDiff', maxChannelDiff], ['meanAbsDiff', meanAbsDiff], ['inkMass', inkMass],
    ];
    let statsUsable = true;
    for (const [key, value] of numericFields) {
      if (value === null || value < 0) {
        visualReasons.push(`visualDiff.${key} must be a finite number >= 0, got ${describeValue(diff[key])}`);
        statsUsable = false;
      }
    }
    if (statsUsable && (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
      || !Number.isInteger(totalPixelsRaw) || totalPixelsRaw <= 0
      || !Number.isInteger(countedPixels) || countedPixels < 0
      || !Number.isInteger(diffPixels))) {
      visualReasons.push('visualDiff width/height/totalPixels/counting fields must be positive/count integers (fail-closed)');
      statsUsable = false;
    }
    // Cross-check provided-diff dimensions against any supplied PNG bytes.
    if (visualSource === 'provided' && statsUsable) {
      const bytePairs = [
        ['original', originalBytesArr, hasOriginalBytes],
        ['air', airBytesArr, hasAirBytes],
      ];
      for (const [label, bytes, present] of bytePairs) {
        if (!present) continue;
        try {
          const dims = readPngDimensions(bytes);
          if (dims.width !== width || dims.height !== height) {
            visualReasons.push(`visualDiff dimensions ${width}x${height} do not match ${label} screenshot ${dims.width}x${dims.height} (fail-closed)`);
          }
        } catch (err) {
          visualReasons.push(`${label} screenshot PNG header invalid: ${errorMessage(err)}`);
        }
      }
    }
    if (statsUsable) {
      const gateStats = {
        width,
        height,
        totalPixels: countedPixels,
        diffPixels,
        diffRatio,
        maxChannelDiff,
        inkMass,
        meanAbsDiff,
      };
      if (visualConfigProblems.length === 0) {
        const pixelThresholds = {};
        for (const key of PIXEL_THRESHOLD_KEYS) pixelThresholds[key] = thresholds[key];
        let verdict;
        try {
          verdict = evaluatePixelGate(gateStats, pixelThresholds);
        } catch (err) {
          verdict = { pass: false, reasons: [`pixel gate evaluation failed: ${errorMessage(err)}`] };
        }
        for (const reason of verdict.reasons) visualReasons.push(`pixel gate: ${reason}`);
      }
      visualStats = {
        width,
        height,
        totalPixels: totalPixelsRaw,
        countedPixels,
        diffPixels,
        diffRatio,
        maxChannelDiff,
        meanAbsDiff,
        inkMass,
        tolerance: numOrNull(diff.tolerance) ?? thresholds.tolerance,
        tileSize: numOrNull(diff.tileSize) ?? (tileSizeValid ? tileSizeRaw : DEFAULT_SAMPLE_GATE_TILE_SIZE),
        boundingBox: isPlainObjectLike(diff.diffBoundingBox) ? { ...diff.diffBoundingBox } : null,
      };
      // Single linear pass over tiles: count hotspots, never re-sort a
      // provided grid, sanitize at most the first 8 top regions.
      const tiles = Array.isArray(diff.tiles) ? diff.tiles : null;
      let hotspotTiles = 0;
      if (tiles) {
        for (let i = 0; i < tiles.length; i++) {
          const tile = tiles[i];
          if (!isPlainObjectLike(tile)) {
            visualReasons.push(`visualDiff.tiles[${i}] must be a plain object (fail-closed)`);
            continue;
          }
          if (typeof tile.diffPixels === 'number' && tile.diffPixels > 0) hotspotTiles += 1;
        }
      }
      if (hotspotTiles > thresholds.maxHotspotTiles && Number.isInteger(thresholds.maxHotspotTiles)) {
        visualReasons.push(`hotspot tiles ${hotspotTiles} exceeds maxHotspotTiles ${thresholds.maxHotspotTiles}`);
      }
      const providedTop = Array.isArray(diff.topRegions) ? diff.topRegions : [];
      hotspot = {
        tileSize: visualStats.tileSize,
        grid: isPlainObjectLike(diff.grid) ? { ...diff.grid } : null,
        hotspotTiles,
        maxHotspotTiles: thresholds.maxHotspotTiles,
        topRegions: providedTop.slice(0, MAX_SANITIZED_TOP_REGIONS).map(sanitizeTopRegion),
      };
    }
  }

  if (visualConfigProblems.length > 0 && visualStatus === 'skipped') {
    visualStatus = 'evaluated';
  }
  if (visualStatus === 'skipped' && requireVisual) {
    visualReasons.push('visual diff required (requireVisual) but no visual evidence available (fail-closed)');
  }
  const visualPass = visualReasons.length === 0;
  const visualCheck = makeCheck('visual', visualPass, visualReasons, {
    source: visualSource,
    stats: visualStats,
    hotspot,
  });
  visualCheck.status = visualStatus;

  const checks = {
    sample: sampleCheck,
    'zero-dom': zeroDomCheck,
    console: consoleCheck,
    runtime: runtimeCheck,
    diagnostics: diagnosticsCheck,
    screenshot: screenshotCheck,
    visual: visualCheck,
  };
  const failedChecks = SAMPLE_GATE_CHECK_IDS.filter((id) => checks[id].pass !== true);
  const extraReasons = Array.isArray(src.extraReasons)
    ? src.extraReasons.filter((r) => typeof r === 'string' && r.length > 0)
    : [];
  const reasons = SAMPLE_GATE_CHECK_IDS.flatMap((id) => checks[id].reasons.map((r) => `${id}: ${r}`));
  for (const reason of extraReasons) reasons.push(reason);
  const pass = failedChecks.length === 0 && extraReasons.length === 0;

  let viewport = { width: null, height: null, dpr: null };
  const viewportLabel = validateViewportLabel(src.viewport) || validateViewportLabel(opts.viewport);
  if (visualStats) {
    viewport = {
      width: visualStats.width,
      height: visualStats.height,
      dpr: viewportLabel && viewportLabel.dpr !== null ? viewportLabel.dpr
        : numOrNull(report && isPlainObjectLike(report.runnerConfig) ? report.runnerConfig.dpr : null),
    };
  } else if (viewportLabel) {
    viewport = viewportLabel;
  }
  const requestedViewport = validateViewportLabel(src.requestedViewport) || validateViewportLabel(opts.requestedViewport);

  return {
    schema: SAMPLE_GATE_SCHEMA,
    schemaVersion: SAMPLE_GATE_SCHEMA_VERSION,
    pass,
    ok: pass,
    gameId: resolvedGameId,
    viewport,
    requestedViewport,
    thresholds: { ...thresholds },
    checks,
    failedChecks,
    reasons,
  };
}

/**
 * Exit code helper: 0 only when `report.pass === true`, `report.ok === true`
 * and every check is present, well-formed and passing (the report is
 * cross-checked, mirroring `exitCodeForReport` in `browser-gate.mjs`).
 */
export function exitCodeForSampleGateReport(report) {
  if (!isPlainObjectLike(report)) return 1;
  if (report.pass !== true || report.ok !== true) return 1;
  if (!isPlainObjectLike(report.checks)) return 1;
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    const check = report.checks[id];
    if (!isPlainObjectLike(check) || check.id !== id || check.pass !== true || !Array.isArray(check.reasons)) return 1;
  }
  if (!Array.isArray(report.failedChecks) || report.failedChecks.length > 0) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// Orchestration (runSampleGate) + CLI
// ---------------------------------------------------------------------------

function wrapUsage(err) {
  if (err instanceof UsageConfigError) return err;
  return new UsageConfigError(err && err.message ? err.message : String(err));
}

function requirePositiveInt(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isInteger(n) || n <= 0) {
    throw new UsageConfigError(`${label} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function requireNonNegativeInt(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isInteger(n) || n < 0) {
    throw new UsageConfigError(`${label} must be a non-negative integer, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function requirePositiveNumber(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n <= 0) {
    throw new UsageConfigError(`${label} must be a finite number > 0, got ${JSON.stringify(raw)}`);
  }
  return n;
}

function requireNonNegativeNumber(raw, fallback, label) {
  if (raw === undefined || raw === null) return fallback;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n < 0) {
    throw new UsageConfigError(`${label} must be a finite number >= 0, got ${JSON.stringify(raw)}`);
  }
  return n;
}

/**
 * Validate CLI threshold options fail-closed (exit-2 class) before any
 * capture starts: known keys only, finite numbers >= 0, hotspot budget a
 * non-negative integer. Returns the merged options thresholds.
 */
function validateCliThresholdOptions(opts) {
  const merged = {};
  const sources = [opts.thresholds, opts.pixelThresholds];
  for (const source of sources) {
    if (source === undefined || source === null) continue;
    if (!isPlainObjectLike(source)) {
      throw new UsageConfigError(`thresholds must be a plain object, got ${JSON.stringify(source)}`);
    }
    for (const key of Object.keys(source)) {
      if (!THRESHOLD_KEYS.includes(key)) {
        throw new UsageConfigError(`unknown threshold key: ${key}`);
      }
      merged[key] = source[key];
    }
  }
  for (const key of Object.keys(merged)) {
    const label = key;
    if (key === 'maxHotspotTiles') {
      requireNonNegativeInt(merged[key], undefined, label);
    } else if (key === 'tolerance') {
      parseToleranceOption(merged[key]);
    } else {
      requireNonNegativeNumber(merged[key], undefined, label);
    }
  }
  return merged;
}

function parseToleranceOption(raw) {
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n < 0 || n > 255) {
    throw new UsageConfigError(`tolerance must be a finite number in [0, 255], got ${raw}`);
  }
  return n;
}

/**
 * Default output directory: `<audit>/out/air-sample-gate/<game>`
 * (or `options.outRoot` + `air-sample-gate/<game>`).
 */
export function defaultSampleGateOutDir(options = {}) {
  const opts = isPlainObjectLike(options) ? options : {};
  const root = opts.outRoot
    ? path.resolve(String(opts.outRoot))
    : path.resolve(AUDIT_ROOT, 'out', 'air-sample-gate');
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  return path.join(root, gameId);
}

/**
 * Resolve all sample-gate output paths. Defaults live under `outDir`
 * (default `<audit>/out/air-sample-gate/<game>/`, aliases: `options.outDir`,
 * `--out-dir`, positional first argument). `sampleRunnerReportPath` is where
 * the AIR sample runner writes its report in capture mode: the explicit
 * `options.airRunnerReportPath` when given, else the runner's default
 * `<audit>/out/air-sample-runner/<game>/report.json`.
 */
export function resolveSampleGateOutputPaths(options = {}) {
  const opts = isPlainObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const aliasOutDir = Array.isArray(opts.positional) && opts.positional.length > 0 && !opts.outDir
    ? opts.positional[0]
    : null;
  const outDir = path.resolve(opts.outDir || aliasOutDir || defaultSampleGateOutDir({ ...opts, gameId }));
  const reportPath = path.resolve(opts.reportPath || path.join(outDir, 'report.json'));
  const originalOutPath = path.resolve(opts.originalOutPath || path.join(outDir, 'original.png'));
  const airOutPath = path.resolve(opts.airOutPath || path.join(outDir, 'air.png'));
  const sampleRunnerReportPath = opts.airRunnerReportPath
    ? path.resolve(opts.airRunnerReportPath)
    : path.join(path.resolve(AUDIT_ROOT, 'out', 'air-sample-runner'), gameId, 'report.json');
  return {
    outDir,
    reportPath,
    originalOutPath,
    airOutPath,
    airRunnerReportPath: opts.airRunnerReportPath ? path.resolve(opts.airRunnerReportPath) : null,
    sampleRunnerReportPath,
  };
}

function canonicalGuardKey(targetPath) {
  return canonicalizePathForGuardNative(targetPath).toLowerCase();
}

function existingFileIdentity(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (!st.isFile() || st.ino === 0n) return null;
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

function sameExistingFile(a, b) {
  const idA = existingFileIdentity(a);
  if (!idA) return false;
  return idA === existingFileIdentity(b);
}

function isOfflineOptions(opts) {
  return Boolean(opts.originalPath && opts.airPath && opts.sampleReportPath);
}

/**
 * Guard every sample-gate output path before any capture starts. Throws on
 * `reports/` (any case), non-`out/` paths, or protected inputs — the exit-2
 * refusal class. Also refuses duplicate/colliding output targets
 * (canonical, case-insensitive) and any output target aliasing an input
 * file (`--original`, `--air`, `--sample-report`) by path, symlink/junction,
 * 8.3 short name, case variant, or hardlink. In capture mode the runner's
 * report path and both screenshot outputs are guarded targets too.
 */
export function assertSampleGatePathsAllowed(options = {}, outPaths = null) {
  const opts = isPlainObjectLike(options) ? options : {};
  const paths = outPaths || resolveSampleGateOutputPaths(opts);
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const guardOptions = { gameId, gameDir: opts.gameDir, gamesRoot: opts.gamesRoot };
  const offline = isOfflineOptions(opts);
  const targetEntries = [['report', paths.reportPath]];
  if (!offline) {
    targetEntries.push(
      ['original-out', paths.originalOutPath],
      ['air-out', paths.airOutPath],
      ['air-runner-report', paths.sampleRunnerReportPath],
    );
  }
  for (const [, target] of targetEntries) {
    assertVisualDiffPathAllowed(target, guardOptions);
  }
  const seenTargets = new Map();
  for (const [name, target] of targetEntries) {
    const key = canonicalGuardKey(target);
    if (seenTargets.has(key)) {
      const prior = seenTargets.get(key);
      throw new Error(`refusing to write colliding output paths: ${name} (${target}) collides with ${prior.name} (${prior.target})`);
    }
    seenTargets.set(key, { name, target });
  }
  const inputs = [];
  if (typeof opts.originalPath === 'string' && opts.originalPath.trim() !== '') {
    inputs.push({ name: '--original', path: path.resolve(opts.originalPath) });
  }
  if (typeof opts.airPath === 'string' && opts.airPath.trim() !== '') {
    inputs.push({ name: '--air', path: path.resolve(opts.airPath) });
  }
  if (typeof opts.sampleReportPath === 'string' && opts.sampleReportPath.trim() !== '') {
    inputs.push({ name: '--sample-report', path: path.resolve(opts.sampleReportPath) });
  }
  for (const input of inputs) {
    const inputKey = canonicalGuardKey(input.path);
    for (const [, targetPath] of targetEntries) {
      if (canonicalGuardKey(targetPath) === inputKey) {
        throw new Error(`refusing to overwrite input-protected path: ${targetPath} (matches input ${input.name} ${input.path})`);
      }
      if (sameExistingFile(targetPath, input.path)) {
        throw new Error(`refusing to overwrite input-protected path: ${targetPath} (same file as input ${input.name} ${input.path})`);
      }
    }
  }
  return paths;
}

/**
 * Parse sample-gate CLI args. Supports `--flag value` and `--flag=value`.
 * Unknown `--*` flags and missing values throw (exit-2 class).
 */
export function parseSampleGateArgs(argv = process.argv.slice(2)) {
  const options = { thresholds: {} };
  const positional = [];
  let hasThresholds = false;
  for (let i = 0; i < argv.length; i += 1) {
    const rawArg = String(argv[i]);
    const eqIndex = rawArg.indexOf('=');
    const arg = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : rawArg.slice(eqIndex + 1);
    const consume = () => {
      if (inline !== undefined && inline !== '') return inline;
      i += 1;
      const v = argv[i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    const consumeNumber = () => Number(consume());
    const setThreshold = (key) => {
      options.thresholds[key] = consumeNumber();
      hasThresholds = true;
    };
    switch (arg) {
      case '--game': options.gameId = consume(); break;
      case '--game-dir': options.gameDir = consume(); break;
      case '--games-root': options.gamesRoot = consume(); break;
      case '--url': options.url = consume(); break;
      case '--chrome': options.chromePath = consume(); break;
      case '--original': options.originalPath = consume(); break;
      case '--air': options.airPath = consume(); break;
      case '--sample-report': options.sampleReportPath = consume(); break;
      case '--air-runner-report': options.airRunnerReportPath = consume(); break;
      case '--out-dir': options.outDir = consume(); break;
      case '--out': options.reportPath = consume(); break;
      case '--report': options.reportPath = consume(); break;
      case '--original-out': options.originalOutPath = consume(); break;
      case '--air-out': options.airOutPath = consume(); break;
      case '--width': options.width = consumeNumber(); break;
      case '--height': options.height = consumeNumber(); break;
      case '--dpr': options.dpr = consumeNumber(); break;
      case '--tolerance': options.tolerance = consumeNumber(); break;
      case '--tile-size': options.tileSize = consumeNumber(); break;
      case '--top-regions': options.topRegions = consumeNumber(); break;
      case '--timeout-ms': options.timeoutMs = consumeNumber(); break;
      case '--settle-ms': options.settleMs = consumeNumber(); break;
      case '--min-frames': options.minFrames = consumeNumber(); break;
      case '--max-diff-pixels': setThreshold('maxDiffPixels'); break;
      case '--max-diff-ratio': setThreshold('maxDiffRatio'); break;
      case '--max-channel-diff': setThreshold('maxChannelDiff'); break;
      case '--max-ink-mass': setThreshold('maxInkMass'); break;
      case '--max-hotspot-tiles': setThreshold('maxHotspotTiles'); break;
      case '--require-visual': options.requireVisual = true; break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--system-fonts': options.systemFonts = true; break;
      case '--fonts-dir': options.fontsDir = consume(); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(rawArg);
        break;
    }
  }
  if (!hasThresholds) delete options.thresholds;
  if (positional.length > 0) options.positional = positional;
  return options;
}

export function formatSampleGateHelp() {
  return [
    'Usage: node tools/air-gate/sample-gate.mjs [options]',
    '  --game <id>              Game id (default: brick-breaker)',
    '  --game-dir <dir>         Explicit game site directory',
    '  --games-root <dir>       Games root for --game resolution (default: <audit>/../games)',
    '  --url <url>              Explicit original page URL (overrides --game serving)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --original <png>         Existing original screenshot (offline mode; pair with --air and --sample-report)',
    '  --air <png>              Existing AIR screenshot (offline mode)',
    '  --sample-report <json>   Existing air-sample-runner/1 report JSON (offline mode)',
    '  --air-runner-report <f>  Where the sample runner writes its report in capture mode (default: out/air-sample-runner/<game>/report.json)',
    '  --out-dir <dir>          Output directory inside an out/ directory (default: out/air-sample-gate/<game>; reports/ and non-out paths refused)',
    '  --report/--out <file>    Gate report JSON path (default: <out-dir>/report.json)',
    '  --original-out <file>    Original screenshot output in capture mode (default: <out-dir>/original.png)',
    '  --air-out <file>         AIR screenshot output in capture mode (default: <out-dir>/air.png)',
    '  --width <px>             Viewport width (default: 1000)',
    '  --height <px>            Viewport height (default: 900)',
    '  --dpr <n>                Device pixel ratio (default: 1)',
    '  --tolerance <n>          Per-channel tolerance in [0, 255] (default: 0)',
    '  --tile-size <px>         Hotspot tile size (default: 128)',
    '  --top-regions <n>        Number of top diff regions kept (default: 8)',
    '  --max-diff-pixels <n>    Visual threshold: max differing pixels (default: 0)',
    '  --max-diff-ratio <n>     Visual threshold: max diff ratio (default: 0)',
    '  --max-channel-diff <n>   Visual threshold: max channel delta (default: 0)',
    '  --max-ink-mass <n>       Visual threshold: max ink mass (default: 0)',
    '  --max-hotspot-tiles <n>  Visual threshold: max tiles with any diff (default: 0)',
    '  --require-visual         Fail closed when no visual diff evidence is available',
    '  --timeout-ms <ms>        Capture budget (default: 30000)',
    '  --settle-ms <ms>         Post-load settle wait for the original capture (default: 1500)',
    '  --min-frames <n>         AIR sample minimum frames (default: 3)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team/lock/slot guard (testing only)',
    '  --system-fonts           Serve local system fonts for the AIR sample (font-metric parity)',
    '  --fonts-dir <dir>        System fonts directory for --system-fonts',
    'Exit codes: 0 = gate passed, 1 = FAIL (fail-closed, report still written), 2 = usage/config refusal (nothing written).',
  ].join('\n');
}

function readInputPng(filePath, label) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    throw new UsageConfigError(`${label} input unreadable: ${errorMessage(err)}`);
  }
  return new Uint8Array(bytes);
}

function readInputJson(filePath, label) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new UsageConfigError(`${label} input unreadable: ${errorMessage(err)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new UsageConfigError(`${label} input is not valid JSON: ${errorMessage(err)}`);
  }
  return parsed;
}

function writeFileGuarded(filePath, data) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, data);
}

/**
 * Full sample-gate orchestration. Returns
 * `{ report, exitCode, outPaths, originalBytes, airBytes }`.
 *
 * Capture mode (default): captures the original page via headless Chrome
 * and runs the AIR sample runner, then evaluates the combined gate and
 * writes `original.png` / `air.png` (only on successful captures) plus the
 * gate `report.json`. Offline mode (`--original` + `--air` +
 * `--sample-report` together): diffs the existing PNGs against the existing
 * runner report and writes only the gate report; inputs are never modified.
 *
 * Throws only on usage/config refusal (exit-2 class: invalid gameId or
 * numeric options, refused/colliding output paths, input aliasing,
 * incomplete offline trio, unreadable offline inputs) before anything is
 * written. Capture or gate failures fail closed into the report with
 * exitCode 1. `deps.captureOriginalFn` / `deps.captureAirFn` /
 * `deps.runSampleFn` are injectable for hermetic tests (no Chrome launched).
 */
export async function runSampleGate(options = {}, deps = {}) {
  const opts = isPlainObjectLike(options) ? options : {};
  let gameId;
  try {
    gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  } catch (err) {
    throw wrapUsage(err);
  }
  const width = requirePositiveInt(opts.width, DEFAULT_VIEWPORT.width, 'width');
  const height = requirePositiveInt(opts.height, DEFAULT_VIEWPORT.height, 'height');
  const dpr = requirePositiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr, 'dpr');
  const tolerance = parseToleranceOption(opts.tolerance);
  const tileSize = opts.tileSize === undefined || opts.tileSize === null
    ? undefined
    : requirePositiveInt(opts.tileSize, undefined, 'tileSize');
  const topRegions = opts.topRegions === undefined || opts.topRegions === null
    ? undefined
    : requireNonNegativeInt(opts.topRegions, undefined, 'topRegions');
  const timeoutMs = opts.timeoutMs === undefined || opts.timeoutMs === null
    ? undefined
    : requirePositiveInt(opts.timeoutMs, undefined, 'timeoutMs');
  const settleMs = opts.settleMs === undefined || opts.settleMs === null
    ? undefined
    : requireNonNegativeInt(opts.settleMs, undefined, 'settleMs');
  const minFrames = opts.minFrames === undefined || opts.minFrames === null
    ? undefined
    : requirePositiveInt(opts.minFrames, undefined, 'minFrames');
  const cliThresholds = validateCliThresholdOptions(opts);

  const offlineInputs = [opts.originalPath, opts.airPath, opts.sampleReportPath]
    .filter((v) => typeof v === 'string' && v.trim() !== '').length;
  const offline = offlineInputs === 3;
  if (offlineInputs > 0 && !offline) {
    throw new UsageConfigError('--original, --air and --sample-report must be given together (offline mode) or all omitted (capture mode)');
  }

  let outPaths;
  try {
    outPaths = resolveSampleGateOutputPaths({ ...opts, gameId });
    assertSampleGatePathsAllowed({ ...opts, gameId }, outPaths);
  } catch (err) {
    throw wrapUsage(err);
  }

  const requestedViewport = { width, height, dpr };
  const evalOptions = {
    thresholds: Object.keys(cliThresholds).length > 0 ? cliThresholds : undefined,
    tolerance,
    tileSize,
    topRegions,
    requireVisual: opts.requireVisual === true,
    requestedViewport: offline ? null : requestedViewport,
  };

  if (offline) {
    const originalBytes = readInputPng(opts.originalPath, 'original');
    const airBytes = readInputPng(opts.airPath, 'air');
    const sampleReport = readInputJson(opts.sampleReportPath, 'sample report');
    const report = evaluateSampleGate({
      gameId,
      sampleReport,
      originalBytes,
      airBytes,
    }, evalOptions);
    writeFileGuarded(outPaths.reportPath, stableStringify(report) + '\n');
    return { report, exitCode: report.pass ? 0 : 1, outPaths, originalBytes, airBytes };
  }

  // Remove stale screenshot outputs from an earlier run in a reused outDir
  // (after guards), so a failed re-run never leaves stale PNGs beside the
  // new fail-closed report.
  for (const stalePath of [outPaths.originalOutPath, outPaths.airOutPath]) {
    try {
      fs.rmSync(stalePath, { force: true });
    } catch {
      // Best-effort stale cleanup.
    }
  }

  const extraReasons = [];
  let originalBytes = null;
  let airBytes = null;
  let sampleReport = null;
  let sampleExitCode;

  const captureOriginalFn = deps.captureOriginalFn || captureOriginalScreenshot;
  const capturedOriginal = await captureOriginalFn({
    gameId,
    gameDir: opts.gameDir,
    gamesRoot: opts.gamesRoot,
    url: opts.url,
    chromePath: opts.chromePath,
    width,
    height,
    dpr,
    timeoutMs,
    settleMs,
    ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
    env: opts.env,
    existsSync: opts.existsSync,
    statSync: opts.statSync,
    consoleErrorAllowlist: opts.consoleErrorAllowlist,
  }, deps);
  const evaluatedOriginal = evaluateOriginalCapture(capturedOriginal, opts.consoleErrorAllowlist);
  if (evaluatedOriginal.problems.length > 0) {
    extraReasons.push(`original capture failed: ${evaluatedOriginal.problems.join('; ')}`);
  } else {
    originalBytes = evaluatedOriginal.bytes;
  }

  const captureAirFn = deps.captureAirFn || captureAirSampleScreenshot;
  const capturedAir = await captureAirFn({
    gameId,
    gameDir: opts.gameDir,
    gamesRoot: opts.gamesRoot,
    chromePath: opts.chromePath,
    width,
    height,
    dpr,
    timeoutMs,
    minFrames,
    scriptErrors: opts.scriptErrors,
    systemFonts: opts.systemFonts === true,
    fontsDir: opts.fontsDir,
    ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
    env: opts.env,
    existsSync: opts.existsSync,
    statSync: opts.statSync,
    reportPath: outPaths.airRunnerReportPath || undefined,
    screenshotPath: outPaths.airOutPath,
  }, deps);
  const evaluatedAir = evaluateAirCapture(capturedAir);
  sampleReport = isPlainObjectLike(capturedAir) && isPlainObjectLike(capturedAir.report) ? capturedAir.report : null;
  sampleExitCode = isPlainObjectLike(capturedAir) && typeof capturedAir.exitCode === 'number'
    ? capturedAir.exitCode
    : undefined;
  if (evaluatedAir.problems.length > 0) {
    extraReasons.push(`air sample failed: ${evaluatedAir.problems.join('; ')}`);
  } else {
    airBytes = evaluatedAir.bytes;
  }

  const report = evaluateSampleGate({
    gameId,
    sampleReport,
    sampleExitCode,
    originalBytes,
    airBytes,
    extraReasons,
  }, evalOptions);

  if (originalBytes && originalBytes.byteLength > 0) {
    writeFileGuarded(outPaths.originalOutPath, originalBytes);
  }
  if (airBytes && airBytes.byteLength > 0) {
    writeFileGuarded(outPaths.airOutPath, airBytes);
  }
  writeFileGuarded(outPaths.reportPath, stableStringify(report) + '\n');

  return {
    report,
    exitCode: report.pass ? 0 : 1,
    outPaths,
    originalBytes,
    airBytes,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseSampleGateArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatSampleGateHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatSampleGateHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runSampleGate(options);
      console.log(stableStringify({
        pass: result.report.pass,
        ok: result.report.ok,
        exitCode: result.exitCode,
        schema: result.report.schema,
        gameId: result.report.gameId,
        thresholds: result.report.thresholds,
        failedChecks: result.report.failedChecks,
        reasons: result.report.reasons.slice(0, 10),
        visual: result.report.checks.visual.stats
          ? {
            diffPixels: result.report.checks.visual.stats.diffPixels,
            diffRatio: result.report.checks.visual.stats.diffRatio,
            maxChannelDiff: result.report.checks.visual.stats.maxChannelDiff,
            inkMass: result.report.checks.visual.stats.inkMass,
            hotspotTiles: result.report.checks.visual.hotspot.hotspotTiles,
          }
          : null,
        reportPath: result.outPaths.reportPath,
        originalPath: result.outPaths.originalOutPath,
        airPath: result.outPaths.airOutPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (err instanceof UsageConfigError
        || /refusing to write|refusing to overwrite|refusing to write colliding|gameId must|unknown argument|missing value|must be given together|input unreadable|not valid JSON|tolerance must|must be a positive|must be a non-negative|must be a finite/.test(message)) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
