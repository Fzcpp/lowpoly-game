// M575 sample-gate tests: pure evaluator combinations, threshold overrides,
// deterministic reporting, out/ path guards, and hermetic orchestration with
// fake capture/sample drivers (no Chrome is ever launched).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import {
  SAMPLE_GATE_SCHEMA,
  SAMPLE_GATE_CHECK_IDS,
  DEFAULT_SAMPLE_GATE_THRESHOLDS,
  UsageConfigError,
  evaluateSampleGate,
  exitCodeForSampleGateReport,
  resolveSampleGateThresholds,
  readPngDimensions,
  defaultSampleGateOutDir,
  resolveSampleGateOutputPaths,
  assertSampleGatePathsAllowed,
  parseSampleGateArgs,
  formatSampleGateHelp,
  runSampleGate,
} from '../../tools/air-gate/sample-gate.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { computeVisualDiff } from '../../tools/air-visual-diff/diff.mjs';
import { stableStringify } from '../../tools/air-visual-diff/report.mjs';

const MODULE_SCRIPT = fileURLToPath(new URL('../../tools/air-gate/sample-gate.mjs', import.meta.url));

// ---- fixtures (local copies; never edited upstream) ----

function makeImage(width, height, pixelAt) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelAt(x, y);
      const at = (y * width + x) * 4;
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = a === undefined ? 255 : a;
    }
  }
  return { width, height, data };
}

function makeOriginalTiny() {
  return makeImage(8, 8, (x, y) => (
    (x === 1 || x === 2) && (y === 1 || y === 2) ? [255, 255, 255, 255] : [0, 0, 0, 255]
  ));
}

function makeAirTiny() {
  return makeImage(8, 8, (x, y) => {
    if (x === 5 && y === 5) return [255, 255, 255, 255];
    return (x === 1 || x === 2) && (y === 1 || y === 2) ? [255, 255, 255, 255] : [0, 0, 0, 255];
  });
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makePassingSampleReport(overrides = {}) {
  const airBytes = encodePng(makeAirTiny());
  return {
    schema: 'air-sample-runner/1',
    pass: true,
    ok: true,
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:0',
    windowValid: false,
    perfClaim: false,
    diagnostics: {
      present: true,
      mode: 'canvas2d',
      frameCount: 5,
      runtimeErrorCount: 0,
      webhostErrorCount: 0,
      scripts: { executed: 1, failed: 0, skipped: 0 },
      errorCount: 0,
      errors: [],
    },
    runtimeErrors: { count: 0, webhostErrorCount: 0, errors: [] },
    zeroDom: { pass: true, probe: null, reasons: [] },
    console: { consoleErrorCount: 0, pageErrorCount: 0, pass: true },
    screenshot: { present: true, byteLength: airBytes.byteLength },
    failedChecks: [],
    reasons: [],
    ...overrides,
  };
}

function makePassingInput(overrides = {}) {
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  return {
    gameId: 'brick-breaker',
    sampleReport: makePassingSampleReport({
      screenshot: { present: true, byteLength: airBytes.byteLength },
    }),
    sampleExitCode: 0,
    originalBytes,
    airBytes,
    ...overrides,
  };
}

const LOOSE = { maxDiffPixels: 10, maxDiffRatio: 0.5, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 99 };

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

function runSampleGateCli(args) {
  const res = spawnSync(process.execPath, [MODULE_SCRIPT, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error || null };
}

// ---- pure evaluator ----

test('sample-gate: passing input with loose thresholds passes all checks', () => {
  const report = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  assert.equal(report.schema, SAMPLE_GATE_SCHEMA);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.pass, true);
  assert.equal(report.ok, true);
  assert.equal(report.gameId, 'brick-breaker');
  assert.deepEqual(report.failedChecks, []);
  assert.deepEqual(Object.keys(report.checks), [...SAMPLE_GATE_CHECK_IDS]);
  for (const id of SAMPLE_GATE_CHECK_IDS) {
    assert.equal(report.checks[id].pass, true, `${id}: ${report.checks[id].reasons.join('; ')}`);
    assert.equal(report.checks[id].status, id === 'visual' ? 'evaluated' : 'evaluated');
  }
  assert.equal(report.checks.sample.exitCode, 0);
  assert.equal(report.checks.sample.exitCodeInferred, false);
  assert.equal(report.checks.console.consoleErrorCount, 0);
  assert.equal(report.checks.runtime.runtimeErrorCount, 0);
  assert.equal(report.checks.visual.stats.diffPixels, 1);
  assert.equal(report.checks.visual.hotspot.hotspotTiles, 1);
  assert.equal(report.checks.screenshot.original.sha256, sha256Hex(encodePng(makeOriginalTiny())));
  assert.equal(exitCodeForSampleGateReport(report), 0);
});

test('sample-gate: strict defaults fail the visual check on a 1px diff but pass everything else', () => {
  const report = evaluateSampleGate(makePassingInput());
  assert.equal(report.pass, false);
  assert.deepEqual(report.failedChecks, ['visual']);
  assert.equal(exitCodeForSampleGateReport(report), 1);
  assert.ok(report.checks.visual.reasons.some((r) => r.includes('diffPixels')));
  assert.ok(report.reasons.some((r) => r.startsWith('visual:')));
});

test('sample-gate: identical screenshots pass even with strict defaults', () => {
  const originalBytes = encodePng(makeOriginalTiny());
  const report = evaluateSampleGate(makePassingInput({ airBytes: originalBytes, sampleReport: makePassingSampleReport({ screenshot: { present: true, byteLength: originalBytes.byteLength } }) }));
  assert.equal(report.pass, true);
  assert.equal(report.checks.visual.stats.diffPixels, 0);
  assert.equal(report.checks.visual.hotspot.hotspotTiles, 0);
});

test('sample-gate: missing sample report fails closed everywhere except visual computation', () => {
  const input = makePassingInput();
  delete input.sampleReport;
  const report = evaluateSampleGate(input, { thresholds: LOOSE });
  assert.equal(report.pass, false);
  assert.ok(report.failedChecks.includes('sample'));
  assert.ok(report.failedChecks.includes('zero-dom'));
  assert.ok(report.failedChecks.includes('console'));
  assert.ok(report.failedChecks.includes('runtime'));
  assert.ok(report.failedChecks.includes('diagnostics'));
  assert.equal(report.checks.sample.reportPass, null);
  assert.equal(report.checks.visual.pass, true);
});

test('sample-gate: wrong-schema / pass=false / failedChecks reports fail the sample check', () => {
  const wrong = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ schema: 'other/9' }) }), { thresholds: LOOSE });
  assert.equal(wrong.checks.sample.pass, false);
  assert.ok(wrong.checks.sample.reasons.some((r) => r.includes('schema')));

  const failed = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ pass: false, failedChecks: ['zero-dom'] }) }), { thresholds: LOOSE });
  assert.equal(failed.checks.sample.pass, false);
  assert.ok(failed.checks.sample.reasons.some((r) => r.includes('pass')));
  assert.ok(failed.checks.sample.reasons.some((r) => r.includes('failedChecks')));

  const notArray = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ failedChecks: 'oops' }) }), { thresholds: LOOSE });
  assert.equal(notArray.checks.sample.pass, false);
});

test('sample-gate: exit code must be 0 and is inferred (flagged) only when omitted', () => {
  const nonzero = evaluateSampleGate(makePassingInput({ sampleExitCode: 1 }), { thresholds: LOOSE });
  assert.equal(nonzero.checks.sample.pass, false);
  assert.equal(nonzero.checks.sample.exitCode, 1);
  assert.equal(nonzero.checks.sample.exitCodeInferred, false);

  const inferred = evaluateSampleGate(makePassingInput({ sampleExitCode: undefined }), { thresholds: LOOSE });
  assert.equal(inferred.checks.sample.pass, true, inferred.checks.sample.reasons.join('; '));
  assert.equal(inferred.checks.sample.exitCodeInferred, true);
  assert.equal(inferred.checks.sample.exitCode, 0);

  const inferredFail = evaluateSampleGate(
    makePassingInput({ sampleExitCode: undefined, sampleReport: makePassingSampleReport({ pass: false }) }),
    { thresholds: LOOSE },
  );
  assert.equal(inferredFail.checks.sample.exitCode, 1);
  assert.equal(inferredFail.checks.sample.exitCodeInferred, true);

  const badType = evaluateSampleGate(makePassingInput({ sampleExitCode: '0' }), { thresholds: LOOSE });
  assert.equal(badType.checks.sample.pass, false);
});

test('sample-gate: gameId mismatch and invalid input gameId fail the sample check', () => {
  const mismatch = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ gameId: 'fruit-ninja' }) }), { thresholds: LOOSE });
  assert.equal(mismatch.checks.sample.pass, false);
  assert.ok(mismatch.checks.sample.reasons.some((r) => r.includes('mismatch')));

  const invalid = evaluateSampleGate(makePassingInput({ gameId: '../evil' }), { thresholds: LOOSE });
  assert.equal(invalid.checks.sample.pass, false);
  assert.ok(invalid.checks.sample.reasons.some((r) => r.includes('gameId')));

  const missing = evaluateSampleGate(makePassingInput({ sampleReport: makePassingSampleReport({ gameId: undefined }) }), { thresholds: LOOSE });
  assert.equal(missing.checks.sample.pass, false);
});

test('sample-gate: zeroDom override cannot mask a failing report (AND semantics)', () => {
  const report = evaluateSampleGate(
    makePassingInput({ sampleReport: makePassingSampleReport({ zeroDom: { pass: false, reasons: ['visible-dom'] } }), zeroDomPass: true }),
    { thresholds: LOOSE },
  );
  assert.equal(report.checks['zero-dom'].pass, false);
  assert.ok(report.checks['zero-dom'].reasons.some((r) => r.includes('conflicts')));

  const agreeing = evaluateSampleGate(makePassingInput({ zeroDomPass: true }), { thresholds: LOOSE });
  assert.equal(agreeing.checks['zero-dom'].pass, true);

  const badType = evaluateSampleGate(makePassingInput({ zeroDomPass: 'yes' }), { thresholds: LOOSE });
  assert.equal(badType.checks['zero-dom'].pass, false);
});

test('sample-gate: console / page error counts must be measured zeroes; conflicts fail', () => {
  const loud = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ console: { consoleErrorCount: 2, pageErrorCount: 0, pass: false } }),
  }), { thresholds: LOOSE });
  assert.equal(loud.checks.console.pass, false);
  assert.equal(loud.checks.console.consoleErrorCount, 2);

  const pageErr = evaluateSampleGate(makePassingInput({ pageErrorCount: 1 }), { thresholds: LOOSE });
  assert.equal(pageErr.checks.console.pass, false);

  const conflict = evaluateSampleGate(makePassingInput({ consoleErrorCount: 0, sampleReport: makePassingSampleReport({ console: { consoleErrorCount: 3, pageErrorCount: 0, pass: false } }) }), { thresholds: LOOSE });
  assert.equal(conflict.checks.console.pass, false);
  assert.ok(conflict.checks.console.reasons.some((r) => r.includes('conflicts')));

  const missing = makePassingInput();
  missing.sampleReport = makePassingSampleReport({ console: undefined });
  const unmeasured = evaluateSampleGate(missing, { thresholds: LOOSE });
  assert.equal(unmeasured.checks.console.pass, false);
  assert.equal(unmeasured.checks.console.consoleErrorCount, null);

  const negative = evaluateSampleGate(makePassingInput({ consoleErrorCount: -1 }), { thresholds: LOOSE });
  assert.equal(negative.checks.console.pass, false);
});

test('sample-gate: runtime counts must be zero and mirror-consistent with diagnostics', () => {
  const loud = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      runtimeErrors: { count: 1, webhostErrorCount: 0, errors: [{ source: 'game', phase: 'frame', message: 'boom' }] },
      diagnostics: { ...makePassingSampleReport().diagnostics, runtimeErrorCount: 1 },
    }),
  }), { thresholds: LOOSE });
  assert.equal(loud.checks.runtime.pass, false);
  assert.ok(loud.checks.runtime.reasons.some((r) => r.includes('runtimeErrorCount')));

  const conflict = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, runtimeErrorCount: 7 },
    }),
  }), { thresholds: LOOSE });
  assert.equal(conflict.checks.runtime.pass, false);
  assert.ok(conflict.checks.runtime.reasons.some((r) => r.includes('conflicts')));

  const overlisted = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      runtimeErrors: { count: 0, webhostErrorCount: 0, errors: [{ message: 'x' }] },
    }),
  }), { thresholds: LOOSE });
  assert.equal(overlisted.checks.runtime.pass, false);
  assert.ok(overlisted.checks.runtime.reasons.some((r) => r.includes('row')));

  const webhost = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      runtimeErrors: { count: 0, webhostErrorCount: 2, errors: [] },
      diagnostics: { ...makePassingSampleReport().diagnostics, webhostErrorCount: 2 },
    }),
  }), { thresholds: LOOSE });
  assert.equal(webhost.checks.runtime.pass, false);
});

test('sample-gate: diagnostics errors and failed scripts fail closed', () => {
  const withErrors = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, errorCount: 2, errors: ['a', 'b'] },
    }),
  }), { thresholds: LOOSE });
  assert.equal(withErrors.checks.diagnostics.pass, false);
  assert.equal(withErrors.checks.diagnostics.errorCount, 2);

  const failedScripts = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, scripts: { executed: 3, failed: 1 } },
    }),
  }), { thresholds: LOOSE });
  assert.equal(failedScripts.checks.diagnostics.pass, false);
  assert.equal(failedScripts.checks.diagnostics.scriptsFailed, 1);

  const nullScripts = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({
      diagnostics: { ...makePassingSampleReport().diagnostics, scripts: null },
    }),
  }), { thresholds: LOOSE });
  assert.equal(nullScripts.checks.diagnostics.pass, false);

  const noDiag = makePassingInput();
  noDiag.sampleReport = makePassingSampleReport({ diagnostics: undefined });
  const missing = evaluateSampleGate(noDiag, { thresholds: LOOSE });
  assert.equal(missing.checks.diagnostics.pass, false);
});

test('sample-gate: screenshot evidence digests, stale-length and inconsistency guards', () => {
  const staleReport = makePassingSampleReport({ screenshot: { present: true, byteLength: 12345 } });
  const stale = evaluateSampleGate(makePassingInput({ sampleReport: staleReport }), { thresholds: LOOSE });
  assert.equal(stale.checks.screenshot.pass, false);
  assert.ok(stale.checks.screenshot.reasons.some((r) => r.includes('does not match')));

  const absent = evaluateSampleGate(makePassingInput({
    sampleReport: makePassingSampleReport({ screenshot: { present: false, byteLength: 0 } }),
    airBytes: undefined,
  }), { thresholds: LOOSE });
  assert.equal(absent.checks.screenshot.pass, false);

  const badDigest = evaluateSampleGate(makePassingInput({
    originalBytes: undefined,
    originalScreenshot: { present: true, byteLength: 100, sha256: 'not-hex' },
  }), { thresholds: LOOSE });
  assert.equal(badDigest.checks.screenshot.pass, false);
  assert.ok(badDigest.checks.screenshot.reasons.some((r) => r.includes('sha256')));

  const emptyBytes = evaluateSampleGate(makePassingInput({ originalBytes: new Uint8Array(0) }), { thresholds: LOOSE });
  assert.equal(emptyBytes.checks.screenshot.pass, false);

  const summaryOnly = evaluateSampleGate(makePassingInput({
    originalBytes: undefined,
    airBytes: undefined,
    originalScreenshot: { present: true, byteLength: 999, sha256: sha256Hex(encodePng(makeOriginalTiny())) },
    airScreenshot: { present: true, byteLength: 888, sha256: sha256Hex(encodePng(makeAirTiny())) },
  }), { thresholds: LOOSE });
  assert.equal(summaryOnly.checks.screenshot.pass, true, summaryOnly.checks.screenshot.reasons.join('; '));
  assert.equal(summaryOnly.checks.screenshot.original.source, 'summary');
  assert.equal(summaryOnly.checks.visual.status, 'skipped');
});

test('sample-gate: visual check is skipped without pixels, partial bytes fail, requireVisual fails', () => {
  const noPixels = evaluateSampleGate(makePassingInput({ originalBytes: undefined, airBytes: undefined }), { thresholds: LOOSE });
  assert.equal(noPixels.checks.visual.status, 'skipped');
  assert.equal(noPixels.checks.visual.pass, true);
  // No screenshot evidence at all still fails the screenshot check closed;
  // only the visual check is skippable.
  assert.equal(noPixels.pass, false);
  assert.deepEqual(noPixels.failedChecks, ['screenshot']);

  const partial = evaluateSampleGate(makePassingInput({ airBytes: undefined }), { thresholds: LOOSE });
  assert.equal(partial.checks.visual.status, 'evaluated');
  assert.equal(partial.checks.visual.pass, false);
  assert.ok(partial.checks.visual.reasons.some((r) => r.includes('partial')));

  const required = evaluateSampleGate(makePassingInput({ originalBytes: undefined, airBytes: undefined }), { thresholds: LOOSE, requireVisual: true });
  assert.equal(required.checks.visual.pass, false);
  assert.ok(required.checks.visual.reasons.some((r) => r.includes('requireVisual')));
});

test('sample-gate: pixel + hotspot thresholds gate each axis independently', () => {
  const strictHotspot = evaluateSampleGate(makePassingInput(), {
    thresholds: { ...LOOSE, maxHotspotTiles: 0 },
  });
  assert.equal(strictHotspot.checks.visual.pass, false);
  assert.ok(strictHotspot.checks.visual.reasons.some((r) => r.includes('hotspot')));

  const strictDiff = evaluateSampleGate(makePassingInput(), {
    thresholds: { ...LOOSE, maxDiffPixels: 0 },
  });
  assert.equal(strictDiff.checks.visual.pass, false);
  assert.ok(strictDiff.checks.visual.reasons.some((r) => r.includes('diffPixels')));

  const atLimit = evaluateSampleGate(makePassingInput(), {
    thresholds: { maxDiffPixels: 1, maxDiffRatio: 1 / 64, maxChannelDiff: 255, maxInkMass: 1, maxHotspotTiles: 1 },
  });
  assert.equal(atLimit.checks.visual.pass, true, atLimit.checks.visual.reasons.join('; '));

  const toleranceMasks = evaluateSampleGate(makePassingInput(), {
    thresholds: LOOSE,
    tolerance: 255,
  });
  assert.equal(toleranceMasks.checks.visual.stats.diffPixels, 0);
  assert.equal(toleranceMasks.checks.visual.pass, true);
});

test('sample-gate: threshold resolution merges sources, options win, unknown/negative fail closed', () => {
  const merged = resolveSampleGateThresholds(
    { thresholds: { maxDiffPixels: 5 }, maxInkMass: 0.25, tolerance: 3 },
    { pixelThresholds: { maxDiffPixels: 9 } },
  );
  assert.deepEqual(merged.problems, []);
  assert.equal(merged.thresholds.maxDiffPixels, 9);
  assert.equal(merged.thresholds.maxInkMass, 0.25);
  assert.equal(merged.thresholds.tolerance, 3);
  assert.equal(merged.thresholds.maxChannelDiff, DEFAULT_SAMPLE_GATE_THRESHOLDS.maxChannelDiff);

  const unknown = evaluateSampleGate(makePassingInput(), { thresholds: { bogusKey: 1 } });
  assert.equal(unknown.checks.visual.pass, false);
  assert.ok(unknown.checks.visual.reasons.some((r) => r.includes('unknown threshold')));

  const negative = evaluateSampleGate(makePassingInput(), { thresholds: { maxDiffPixels: -1 } });
  assert.equal(negative.checks.visual.pass, false);

  const nan = evaluateSampleGate(makePassingInput(), { thresholds: { maxDiffRatio: Number.NaN } });
  assert.equal(nan.checks.visual.pass, false);

  const badHotspot = evaluateSampleGate(makePassingInput(), { thresholds: { maxHotspotTiles: 1.5 } });
  assert.equal(badHotspot.checks.visual.pass, false);
  assert.ok(badHotspot.checks.visual.reasons.some((r) => r.includes('maxHotspotTiles')));

  const badTolerance = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE, tolerance: 300 });
  assert.equal(badTolerance.checks.visual.pass, false);
  assert.ok(badTolerance.checks.visual.reasons.some((r) => r.includes('tolerance')));
});

test('sample-gate: provided visualDiff is sanitized, capped, and dimension cross-checked', () => {
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  const diff = computeVisualDiff(originalBytes, airBytes, { tileSize: 4, topRegions: 8 });
  const provided = evaluateSampleGate(makePassingInput({ visualDiff: diff }), { thresholds: LOOSE });
  assert.equal(provided.checks.visual.source, 'provided');
  assert.equal(provided.checks.visual.pass, true, provided.checks.visual.reasons.join('; '));
  assert.ok(provided.checks.visual.hotspot.topRegions.length <= 8);

  const wrongSize = evaluateSampleGate(makePassingInput({
    visualDiff: { ...diff, width: 999, height: 999 },
  }), { thresholds: LOOSE });
  assert.equal(wrongSize.checks.visual.pass, false);
  assert.ok(wrongSize.checks.visual.reasons.some((r) => r.includes('do not match')));

  const tampered = evaluateSampleGate(makePassingInput({
    visualDiff: { ...diff, diffPixels: 999999 },
  }), { thresholds: LOOSE });
  assert.equal(tampered.checks.visual.pass, false);

  const many = {
    ...diff,
    tiles: Array.from({ length: 20 }, (_, i) => ({ index: i, diffPixels: i === 0 ? 0 : 1 })),
    topRegions: Array.from({ length: 20 }, (_, i) => ({ index: i, diffPixels: 1, evil: 'x' })),
  };
  const capped = evaluateSampleGate(makePassingInput({ visualDiff: many }), { thresholds: LOOSE });
  assert.equal(capped.checks.visual.hotspot.topRegions.length, 8);
  assert.equal(capped.checks.visual.hotspot.topRegions[0].evil, undefined);
});

test('sample-gate: evaluateSampleGate never throws on junk input and fails closed', () => {
  for (const junk of [undefined, null, 42, 'nope', [], { sampleReport: 7 }, { originalBytes: 'x', airBytes: {} }]) {
    const report = evaluateSampleGate(junk);
    assert.equal(report.schema, SAMPLE_GATE_SCHEMA);
    assert.equal(report.pass, false);
    assert.equal(report.failedChecks.length >= 1, true);
    assert.equal(exitCodeForSampleGateReport(report), 1);
  }
});

test('sample-gate: identical inputs stringify byte-identically (determinism)', () => {
  const a = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  const b = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  assert.equal(stableStringify(a), stableStringify(b));

  const reordered = makePassingInput();
  reordered.thresholds = { maxHotspotTiles: 99, maxInkMass: 1, maxChannelDiff: 255, maxDiffRatio: 0.5, maxDiffPixels: 10 };
  const c = evaluateSampleGate(reordered);
  const d = evaluateSampleGate({ ...makePassingInput(), thresholds: { maxHotspotTiles: 99, maxInkMass: 1, maxChannelDiff: 255, maxDiffRatio: 0.5, maxDiffPixels: 10 } });
  assert.equal(stableStringify(c), stableStringify(d));
});

test('sample-gate: exitCodeForSampleGateReport cross-checks pass/ok/checks', () => {
  const good = evaluateSampleGate(makePassingInput(), { thresholds: LOOSE });
  assert.equal(exitCodeForSampleGateReport(good), 0);
  assert.equal(exitCodeForSampleGateReport({ ...good, ok: false }), 1);
  assert.equal(exitCodeForSampleGateReport({ ...good, pass: false }), 1);
  assert.equal(exitCodeForSampleGateReport({ ...good, failedChecks: ['visual'] }), 1);
  assert.equal(exitCodeForSampleGateReport(null), 1);
  assert.equal(exitCodeForSampleGateReport('x'), 1);
  const missingCheck = { ...good, checks: { ...good.checks } };
  delete missingCheck.checks.console;
  assert.equal(exitCodeForSampleGateReport(missingCheck), 1);
});

test('sample-gate: readPngDimensions validates signature, IHDR and CRC', () => {
  assert.deepEqual(readPngDimensions(encodePng(makeOriginalTiny())), { width: 8, height: 8 });
  assert.throws(() => readPngDimensions(new Uint8Array([1, 2, 3])), /truncated/);
  const corrupted = new Uint8Array(encodePng(makeOriginalTiny()));
  corrupted[20] ^= 0xff;
  assert.throws(() => readPngDimensions(corrupted));
  assert.throws(() => readPngDimensions('nope'), /PNG bytes/);
});

test('sample-gate: linear hotspot accounting on 1600 tiles (anti-quadratic guard)', () => {
  const width = 512;
  const height = 512;
  const original = makeImage(width, height, () => [0, 0, 0, 255]);
  const air = makeImage(width, height, (x, y) => (x === 3 && y === 3 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const diff = computeVisualDiff(original, air, { tileSize: 16, topRegions: 8 });
  assert.equal(diff.tiles.length, 1024);

  const wide = { ...diff, tiles: [...diff.tiles, ...diff.tiles], topRegions: diff.topRegions };
  const start = performance.now();
  const report = evaluateSampleGate(makePassingInput({ visualDiff: wide, originalBytes: undefined, airBytes: undefined }), {
    thresholds: { ...LOOSE, maxHotspotTiles: 100000 },
  });
  const elapsed = performance.now() - start;
  assert.equal(report.checks.visual.hotspot.hotspotTiles, 2);
  assert.ok(elapsed < 250, `evaluation took ${elapsed.toFixed(1)}ms for 2048 tiles`);
});

// ---- paths / args ----

test('sample-gate: default out dir and output resolution live under out/air-sample-gate/<game>', () => {
  assert.ok(defaultSampleGateOutDir({ gameId: 'brick-breaker' }).endsWith(path.join('out', 'air-sample-gate', 'brick-breaker')));
  const paths = resolveSampleGateOutputPaths({ gameId: 'brick-breaker' });
  assert.equal(path.basename(paths.reportPath), 'report.json');
  assert.equal(path.basename(paths.originalOutPath), 'original.png');
  assert.equal(path.basename(paths.airOutPath), 'air.png');
  assert.ok(paths.sampleRunnerReportPath.endsWith(path.join('air-sample-runner', 'brick-breaker', 'report.json')));
  const custom = resolveSampleGateOutputPaths({ gameId: 'brick-breaker', outDir: 'C:/tmp/out/custom' });
  assert.equal(custom.reportPath, path.resolve('C:/tmp/out/custom/report.json'));
});

test('sample-gate: path guard refuses reports/, non-out, collisions and input aliasing', () => {
  assert.throws(
    () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/reports/gate' }),
    /reports/,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/REPORTS/gate' }),
    /reports/,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({ gameId: 'brick-breaker', outDir: 'C:/x/somewhere' }),
    /outside an out\/|\/out\//,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/gate',
      reportPath: 'C:/x/out/gate/original.png',
    }),
    /colliding/,
  );
  const inputPath = 'C:/x/out/gate/original.png';
  assert.throws(
    () => assertSampleGatePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/gate',
      originalPath: inputPath,
      airPath: 'C:/x/out/gate/air.png',
      sampleReportPath: 'C:/x/out/gate/sample.json',
      reportPath: inputPath,
    }),
    /refusing to overwrite/,
  );
  assert.throws(
    () => assertSampleGatePathsAllowed({
      gameId: 'brick-breaker',
      outDir: 'C:/x/out/gate',
      airRunnerReportPath: 'C:/x/reports/runner.json',
    }),
    /reports/,
  );
});

test('sample-gate: parseSampleGateArgs covers flags, = forms, thresholds and rejects unknowns', () => {
  const opts = parseSampleGateArgs([
    '--game', 'fruit-ninja',
    '--out-dir=out/custom',
    '--tolerance', '4',
    '--tile-size', '32',
    '--max-diff-pixels', '10',
    '--max-hotspot-tiles=2',
    '--require-visual',
    '--original', 'a.png',
    '--sample-report', 'r.json',
    '--width', '800',
  ]);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.outDir, 'out/custom');
  assert.equal(opts.tolerance, 4);
  assert.equal(opts.tileSize, 32);
  assert.deepEqual(opts.thresholds, { maxDiffPixels: 10, maxHotspotTiles: 2 });
  assert.equal(opts.requireVisual, true);
  assert.equal(opts.originalPath, 'a.png');
  assert.equal(opts.width, 800);
  assert.throws(() => parseSampleGateArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseSampleGateArgs(['--game']), /missing value/);
  assert.ok(formatSampleGateHelp().includes('--max-hotspot-tiles'));
});

// ---- orchestration (fake drivers, no Chrome) ----

function makeFakeCaptures(overrides = {}) {
  const originalBytes = encodePng(makeOriginalTiny());
  const airBytes = encodePng(makeAirTiny());
  const captureOriginalFn = async () => ({
    ok: true,
    screenshotBytes: originalBytes,
    url: 'http://127.0.0.1:0/',
    entryFile: '/fake/site/index.html',
    chromeVersion: 'Chrome/159.0',
    consoleMessages: [],
    pageErrors: [],
    timedOut: false,
    error: null,
    ...(overrides.original || {}),
  });
  const captureAirFn = async () => ({
    ok: true,
    exitCode: 0,
    screenshotBytes: airBytes,
    screenshotPath: '/fake/out/air-sample-runner/brick-breaker/screenshot.png',
    reportPath: '/fake/out/air-sample-runner/brick-breaker/report.json',
    report: makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }),
    error: null,
    ...(overrides.air || {}),
  });
  return { captureOriginalFn, captureAirFn, originalBytes, airBytes };
}

test('sample-gate: capture mode with fake drivers writes gate report + screenshots under out/', async () => {
  await withTempDir('air-sample-gate-cap-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    const fakes = makeFakeCaptures();
    const result = await runSampleGate(
      { gameId: 'brick-breaker', outDir, thresholds: LOOSE },
      fakes,
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(result.report.checks.sample.exitCodeInferred, false);
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.readFileSync(result.outPaths.originalOutPath).equals(fakes.originalBytes), true);
    assert.equal(fs.readFileSync(result.outPaths.airOutPath).equals(fakes.airBytes), true);
    const written = JSON.parse(fs.readFileSync(result.outPaths.reportPath, 'utf8'));
    assert.equal(written.schema, SAMPLE_GATE_SCHEMA);
    assert.equal(written.checks.visual.stats.diffPixels, 1);
  });
});

test('sample-gate: capture mode fails closed (exit 1, report written, no stale PNGs) on bad captures', async () => {
  await withTempDir('air-sample-gate-fail-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'original.png'), encodePng(makeOriginalTiny()));
    fs.writeFileSync(path.join(outDir, 'air.png'), encodePng(makeAirTiny()));

    const fakes = makeFakeCaptures({
      original: { ok: false, screenshotBytes: null, error: 'boom' },
      air: { ok: false, exitCode: 1, screenshotBytes: null, error: 'runner boom', report: makePassingSampleReport({ pass: false }) },
    });
    const result = await runSampleGate({ gameId: 'brick-breaker', outDir }, fakes);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.pass, false);
    assert.ok(result.report.reasons.some((r) => r.includes('original capture failed')));
    assert.ok(result.report.reasons.some((r) => r.includes('air sample failed')));
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), false);
    assert.equal(fs.existsSync(result.outPaths.airOutPath), false);
  });
});

test('sample-gate: offline mode diffs existing PNGs + sample report and never touches inputs', async () => {
  await withTempDir('air-sample-gate-off-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    const sampleReportPath = path.join(fixturesDir, 'sample.json');
    const originalBytes = encodePng(makeOriginalTiny());
    const airBytes = encodePng(makeAirTiny());
    fs.writeFileSync(originalPath, originalBytes);
    fs.writeFileSync(airPath, airBytes);
    fs.writeFileSync(sampleReportPath, JSON.stringify(makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }), null, 2));

    const outDir = path.join(tmpDir, 'out', 'gate');
    const result = await runSampleGate({
      gameId: 'brick-breaker',
      originalPath,
      airPath,
      sampleReportPath,
      outDir,
      thresholds: LOOSE,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.pass, true);
    assert.equal(fs.existsSync(result.outPaths.reportPath), true);
    assert.equal(fs.existsSync(result.outPaths.originalOutPath), false);
    assert.equal(fs.readFileSync(originalPath).equals(originalBytes), true);
    assert.equal(fs.readFileSync(airPath).equals(airBytes), true);
  });
});

test('sample-gate: incomplete offline trio and unreadable inputs are usage refusals', async () => {
  await withTempDir('air-sample-gate-use-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, originalPath: path.join(tmpDir, 'out', 'a.png') }),
      (err) => err instanceof UsageConfigError && /must be given together/.test(err.message),
    );
    await assert.rejects(
      () => runSampleGate({
        gameId: 'brick-breaker',
        outDir,
        originalPath: path.join(tmpDir, 'out', 'missing.png'),
        airPath: path.join(tmpDir, 'out', 'missing2.png'),
        sampleReportPath: path.join(tmpDir, 'out', 'missing.json'),
      }),
      (err) => err instanceof UsageConfigError && /unreadable/.test(err.message),
    );
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
  });
});

test('sample-gate: invalid CLI thresholds are usage refusals before any capture', async () => {
  await withTempDir('air-sample-gate-thr-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'gate');
    let captureCalled = false;
    const deps = {
      captureOriginalFn: async () => { captureCalled = true; return {}; },
      captureAirFn: async () => { captureCalled = true; return {}; },
    };
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, thresholds: { maxDiffPixels: -1 } }, deps),
      (err) => err instanceof UsageConfigError && /maxDiffPixels/.test(err.message),
    );
    await assert.rejects(
      () => runSampleGate({ gameId: 'brick-breaker', outDir, thresholds: { nope: 1 } }, deps),
      (err) => err instanceof UsageConfigError && /unknown threshold/.test(err.message),
    );
    assert.equal(captureCalled, false);
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
  });
});

// ---- CLI subprocess (exit codes; offline only, no Chrome) ----

test('sample-gate cli: offline pass exits 0 and usage refusals exit 2 with nothing written', async () => {
  await withTempDir('air-sample-gate-cli-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    const sampleReportPath = path.join(fixturesDir, 'sample.json');
    const airBytes = encodePng(makeAirTiny());
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, airBytes);
    fs.writeFileSync(sampleReportPath, JSON.stringify(makePassingSampleReport({ screenshot: { present: true, byteLength: airBytes.byteLength } }), null, 2));
    const outDir = path.join(tmpDir, 'out', 'gate');

    const ok = runSampleGateCli([
      '--original', originalPath, '--air', airPath, '--sample-report', sampleReportPath,
      '--out-dir', outDir,
      '--max-diff-pixels', '10', '--max-diff-ratio', '0.5', '--max-channel-diff', '255',
      '--max-ink-mass', '1', '--max-hotspot-tiles', '99',
    ]);
    assert.equal(ok.status, 0, ok.stderr);
    const summary = JSON.parse(ok.stdout);
    assert.equal(summary.pass, true);
    assert.equal(summary.schema, SAMPLE_GATE_SCHEMA);
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    assert.equal(written.schema, SAMPLE_GATE_SCHEMA);
    assert.equal(written.checks.visual.stats.diffPixels, 1);

    // Strict thresholds -> gate FAIL exit 1, report still written.
    const strictOut = path.join(tmpDir, 'out', 'gate-strict');
    const fail = runSampleGateCli([
      '--original', originalPath, '--air', airPath, '--sample-report', sampleReportPath,
      '--out-dir', strictOut,
    ]);
    assert.equal(fail.status, 1, fail.stderr);
    const failReport = JSON.parse(fs.readFileSync(path.join(strictOut, 'report.json'), 'utf8'));
    assert.equal(failReport.pass, false);
    assert.deepEqual(failReport.failedChecks, ['visual']);

    const refusals = [
      { args: ['--bogus'], stderr: /unknown argument/ },
      { args: ['--out-dir', path.join(tmpDir, 'reports', 'gate')], stderr: /reports/ },
      { args: ['--original', originalPath, '--out-dir', outDir], stderr: /must be given together/ },
      { args: ['--max-diff-pixels', '-5', '--out-dir', outDir], stderr: /maxDiffPixels/ },
      { args: ['--width', '0', '--out-dir', outDir], stderr: /width must be a positive integer/ },
    ];
    for (const c of refusals) {
      const res = runSampleGateCli(c.args);
      assert.equal(res.status, 2, `args ${JSON.stringify(c.args)} -> ${res.status}, stderr=${res.stderr}`);
      assert.match(res.stderr, c.stderr);
    }
  });
});
