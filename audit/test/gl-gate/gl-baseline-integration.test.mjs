// M218 contract tests for tools/gl-gate/baseline-integration.mjs
// (pure Node, zero browser). Pins the reusable baseline-harness integration helpers:
// frozen hard gates, OFF/ON lossless gate, overhead target, window-flag derivation,
// snapshot validation, arm injection spec, and report-ready baseline gate fields.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GL_WRAPPER_LOSSLESS_REQUIREMENTS,
  GL_WRAPPER_OVERHEAD_TARGETS,
  GL_WRAPPER_WINDOW_FLAG_KEYS,
  GL_BASELINE_REPORT_FIELD_CONTRACT,
  compareWrapperPixels,
  compareWrapperBoxes,
  evaluateWrapperLosslessGate,
  evaluateWrapperOverheadGate,
  buildGlGateWindowFlags,
  validateWrapperSnapshot,
  buildGlScenarioRecords,
  buildWrapperArmSpec,
  evaluateBaselineGlGate,
  runBaselineIntegrationSelfCheck,
} from '../../tools/gl-gate/baseline-integration.mjs';
import {
  evaluateGlGates,
  GL_GATE_THRESHOLDS,
  REQUIRED_COUNTER_FIELDS,
} from '../../tools/gl-gate/gl-gate-evaluator.mjs';
import {
  buildAuditGlCounterInitScript,
  AUDIT_GL_GATE_GLOBAL,
} from '../../tools/gl-gate/gl-counter-init.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_MODULE_PATH = path.resolve(TEST_DIR, '../../tools/gl-gate/baseline-integration.mjs');

function makePixelBuffer(width, height, rgb = [10, 20, 30], alpha = 255) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const p = i * 4;
    data[p] = rgb[0];
    data[p + 1] = rgb[1];
    data[p + 2] = rgb[2];
    data[p + 3] = alpha;
  }
  return { width, height, data };
}

function clonePixels(buf) {
  return { width: buf.width, height: buf.height, data: new Uint8Array(buf.data) };
}

function bumpPixel(buf, pixelIndex, channel, delta) {
  buf.data[pixelIndex * 4 + channel] = buf.data[pixelIndex * 4 + channel] + delta;
  return buf;
}

function defaultBoxes() {
  return [
    { id: 'hud-a', x: 10, y: 12, width: 100, height: 24 },
    { id: 'hud-b', x: 0.25, y: 2.5, width: 50, height: 18 },
  ];
}

function defaultTrajectory() {
  return { scrollTop: 320, items: ['c1', 'c2', 'c3'], screen: 'deck', done: true };
}

function makeLosslessInput(overrides = {}) {
  const offPixels = overrides.offPixels || makePixelBuffer(4, 4);
  const onPixels = overrides.onPixels || clonePixels(offPixels);
  const off = {
    pixels: offPixels,
    boxes: overrides.offBoxes || defaultBoxes(),
    pageErrors: overrides.offPageErrors || [],
    trajectoryEndState: overrides.offTrajectory !== undefined ? overrides.offTrajectory : defaultTrajectory(),
  };
  const on = {
    pixels: onPixels,
    boxes: overrides.onBoxes || defaultBoxes(),
    pageErrors: overrides.onPageErrors || [],
    trajectoryEndState: overrides.onTrajectory !== undefined ? overrides.onTrajectory : defaultTrajectory(),
  };
  const input = { off, on };
  if (overrides.vertices !== undefined) input.vertices = overrides.vertices;
  if (overrides.sceneHashes !== undefined) input.sceneHashes = overrides.sceneHashes;
  if (overrides.pixelComparison !== undefined) input.pixelComparison = overrides.pixelComparison;
  if (overrides.omitTrajectories) {
    delete off.trajectoryEndState;
    delete on.trajectoryEndState;
  }
  if (overrides.rawPixelsOnly) {
    delete off.pixels;
    delete on.pixels;
  }
  if (overrides.topLevelPixels) {
    input.pixels = { off: offPixels, on: onPixels };
    delete off.pixels;
    delete on.pixels;
  }
  return input;
}

function goodLossless() {
  const res = evaluateWrapperLosslessGate(makeLosslessInput());
  assert.equal(res.pass, true, JSON.stringify(res));
  return res;
}

function goodOverheadInput(lossless = goodLossless(), overrides = {}) {
  return {
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [10.1, 10.1, 10.1],
    windowFlags: {
      windowValid: true,
      chromeLockHeld: true,
      uiPassDepthBalanced: true,
      wrapperLosslessPass: true,
    },
    losslessGate: lossless,
    ...overrides,
  };
}

function createWrappedSnapshotSeries({ uiDrawsPerFrame = 5, otherDrawsPerFrame = 7, frames = 6 } = {}) {
  const proto = {
    drawArrays() {}, drawElements() {}, drawArraysInstanced() {}, drawElementsInstanced() {},
    bindFramebuffer() {}, useProgram() {}, uniform1f() {},
  };
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sb,
  );
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const gl = Object.create(proto);
  Object.assign(gl, { FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892 });
  api.wrapContext(gl);
  api.resetAllStateForTesting();
  const out = [];
  for (let f = 0; f < frames; f += 1) {
    api.resetCounters();
    for (let i = 0; i < otherDrawsPerFrame; i += 1) gl.drawArrays(4, 0, 3); // Three-like external draws
    api.runInUiPass('batch', () => {
      for (let i = 0; i < uiDrawsPerFrame; i += 1) gl.drawArraysInstanced(4, 0, 3, 4);
    });
    out.push(api.snapshotCounters());
  }
  return out;
}

function fourScenarioSnapshots(uiByScenario = {}) {
  const defaults = {
    battleNoBackdrop: 5,
    battleTwoLiveBackdrop: 5,
    deckScrollPrebaked: 5,
    deckScrollLive: 5,
  };
  const map = {};
  for (const [key, ui] of Object.entries({ ...defaults, ...uiByScenario })) {
    map[key] = key in uiByScenario ? ui : createWrappedSnapshotSeries({ uiDrawsPerFrame: defaults[key] });
  }
  // Replace numeric overrides with generated series for convenience.
  for (const key of Object.keys(map)) {
    if (typeof map[key] === 'number') map[key] = createWrappedSnapshotSeries({ uiDrawsPerFrame: map[key] });
  }
  return map;
}

function goodBaselineInput(overrides = {}) {
  const lossless = overrides.losslessGate !== undefined ? overrides.losslessGate : goodLossless();
  return {
    snapshotsByScenario: overrides.snapshotsByScenario || fourScenarioSnapshots(),
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    losslessGate: lossless,
    overheadSamples: { offSamplesMs: [10, 10, 10], onSamplesMs: [10.1, 10.1, 10.1] },
    realGameRun: true,
    ...overrides,
  };
}

test('M218 contract: official hard gates and lossless/overhead targets are frozen at docs/06 values (no relaxation)', () => {
  assert.deepEqual({ ...GL_GATE_THRESHOLDS }, {
    battleNoBackdrop: 40,
    battleTwoLiveBackdrop: 120,
    deckScrollPrebaked: 45,
    deckScrollLive: 100,
  });
  assert.equal(Object.isFrozen(GL_GATE_THRESHOLDS), true);

  assert.deepEqual({ ...GL_WRAPPER_LOSSLESS_REQUIREMENTS }, {
    deltaGt4PixelsMax: 0,
    maxDeltaMax: 2,
    maxBoxDeltaPx: 0.5,
    maxPageErrors: 0,
    requireTrajectoryEndStateMatch: true,
    rule: GL_WRAPPER_LOSSLESS_REQUIREMENTS.rule,
  });
  assert.equal(Object.isFrozen(GL_WRAPPER_LOSSLESS_REQUIREMENTS), true);
  assert.throws(() => { GL_WRAPPER_LOSSLESS_REQUIREMENTS.maxDeltaMax = 99; }, TypeError);

  assert.deepEqual({ ...GL_WRAPPER_OVERHEAD_TARGETS }, {
    maxExtraPct: 3,
    maxExtraMsPerFrame: 0.2,
    rule: GL_WRAPPER_OVERHEAD_TARGETS.rule,
  });
  assert.equal(Object.isFrozen(GL_WRAPPER_OVERHEAD_TARGETS), true);
  assert.equal(GL_WRAPPER_OVERHEAD_TARGETS.maxExtraPct, 3);
  assert.equal(GL_WRAPPER_OVERHEAD_TARGETS.maxExtraMsPerFrame, 0.2);

  assert.deepEqual([...GL_WRAPPER_WINDOW_FLAG_KEYS], ['windowValid', 'chromeLockHeld', 'uiPassDepthBalanced', 'wrapperLosslessPass']);
  for (const key of [
    'thresholds', 'officialThresholds', 'windowFlags', 'windowValid', 'chromeLockHeld', 'formalWindow',
    'wrapperLosslessPass', 'losslessGate', 'overheadGate', 'glGate', 'fullM1FourScenarioCertificate',
    'formalM1GlGateRunOnRealGames', 'realGameRun', 'readiness', 'reasonCodes',
  ]) {
    assert.ok(GL_BASELINE_REPORT_FIELD_CONTRACT.includes(key), `report contract missing ${key}`);
  }

  const src = fs.readFileSync(BASELINE_MODULE_PATH, 'utf8');
  assert.equal(src.includes('\r'), false, 'must be pure LF');
  assert.equal(/from\s+['"]node:|require\s*\(\s*['"]node:/.test(src), false, 'must stay browser-safe / zero node:* imports');
  assert.equal(/[^a-zA-Z]eval\s*\(|new\s+Function\s*\(/.test(src), false);
  assert.equal(/\bnew\s+Proxy\s*\(|\bProxy\s*\(/.test(src), false);
});

test('M218 compareWrapperPixels enforces delta>4=0 / maxDelta<=2 with fail-closed malformed buffers', () => {
  const off = makePixelBuffer(4, 4);
  const on = clonePixels(off);
  const same = compareWrapperPixels(off, on);
  assert.equal(same.maxDelta, 0);
  assert.equal(same.deltaGt4Pixels, 0);
  assert.equal(same.diffAnyPixels, 0);
  assert.equal(same.deltaGt4Pass, true);
  assert.equal(same.maxDeltaPass, true);

  const at2 = clonePixels(off);
  bumpPixel(at2, 0, 0, 2);
  const r2 = compareWrapperPixels(off, at2);
  assert.equal(r2.maxDelta, 2);
  assert.equal(r2.deltaGt4Pixels, 0);
  assert.equal(r2.maxDeltaPass, true);
  assert.equal(r2.deltaGt4Pass, true);

  const at4 = clonePixels(off);
  bumpPixel(at4, 3, 1, 4);
  const r4 = compareWrapperPixels(off, at4);
  assert.equal(r4.maxDelta, 4);
  assert.equal(r4.deltaGt4Pixels, 0, 'delta == 4 is not > 4');
  assert.equal(r4.deltaGt4Pass, true);
  assert.equal(r4.maxDeltaPass, false, 'maxDelta 4 > 2');

  const at5 = clonePixels(off);
  bumpPixel(at5, 5, 2, 5);
  const r5 = compareWrapperPixels(off, at5);
  assert.equal(r5.deltaGt4Pixels, 1);
  assert.equal(r5.deltaGt4Pass, false);
  assert.equal(r5.maxDeltaPass, false);

  const alpha = clonePixels(off);
  alpha.data[3] = 254;
  const ra = compareWrapperPixels(off, alpha);
  assert.equal(ra.maxDelta, 0, 'RGB maxDelta ignores alpha (matches run-gl-gate rawPixelCompare)');
  assert.equal(ra.alphaDiffPixels, 1);
  assert.equal(ra.diffAnyPixels, 1);

  assert.throws(() => compareWrapperPixels(off, makePixelBuffer(2, 2)), /pixel-dimension-mismatch/);
  assert.throws(() => compareWrapperPixels({ width: 4, height: 4, data: new Uint8Array(3) }, off), /length-mismatch/);
  assert.throws(() => compareWrapperPixels(null, off), /off-pixels-not-object/);
});

test('M218 compareWrapperBoxes enforces <=0.5px with structural mismatch reporting', () => {
  const boxes = defaultBoxes();
  const same = compareWrapperBoxes(boxes, defaultBoxes());
  assert.equal(same.valid, true);
  assert.equal(same.pass, true);
  assert.equal(same.maxBoxDelta, 0);

  const atHalf = defaultBoxes();
  atHalf[0].x += 0.5;
  const rHalf = compareWrapperBoxes(boxes, atHalf);
  assert.equal(rHalf.valid, true);
  assert.equal(rHalf.pass, true);
  assert.equal(rHalf.maxBoxDelta, 0.5);

  const over = defaultBoxes();
  over[1].height += 0.51;
  const rOver = compareWrapperBoxes(boxes, over);
  assert.equal(rOver.valid, true);
  assert.equal(rOver.pass, false);
  assert.ok(rOver.maxBoxDelta > 0.5);

  const missing = defaultBoxes().slice(0, 1);
  const rMiss = compareWrapperBoxes(boxes, missing);
  assert.equal(rMiss.valid, false);
  assert.equal(rMiss.pass, false);
  assert.equal(rMiss.reason, 'box-count-mismatch');

  const extra = [...defaultBoxes(), { id: 'extra', x: 0, y: 0, width: 1, height: 1 }];
  assert.equal(compareWrapperBoxes(boxes, extra).valid, false);

  const dup = [...defaultBoxes(), { id: 'hud-a', x: 0, y: 0, width: 1, height: 1 }];
  assert.equal(compareWrapperBoxes(boxes, dup).valid, false);
  assert.match(compareWrapperBoxes(dup, boxes).reason, /duplicate-id/);

  assert.equal(compareWrapperBoxes('nope', boxes).valid, false);
  assert.equal(compareWrapperBoxes(boxes, [{ id: 'hud-a', x: NaN, y: 0, width: 1, height: 1 }]).valid, false);
});

test('M218 evaluateWrapperLosslessGate: pass only when pixels/boxes/pageErrors/trajectory all clean; violations fail, missing evidence is invalid', () => {
  const ok = goodLossless();
  assert.equal(ok.gateStatus, 'pass');
  assert.equal(ok.wrapperLosslessPass, true);
  assert.equal(ok.pixels.source, 'raw-pixels');
  assert.equal(ok.pixels.deltaGt4Pixels, 0);
  assert.equal(ok.pixels.maxDelta, 0);
  assert.equal(ok.pixels.pass, true);
  assert.equal(ok.boxes.pass, true);
  assert.equal(ok.pageErrors.pass, true);
  assert.deepEqual(ok.trajectoryEndState, { compared: true, equal: true });
  assert.deepEqual(ok.violations, []);
  assert.deepEqual(ok.invalidReasons, []);
  assert.deepEqual(ok.reasonCodes, []);
  assert.equal(ok.formalWindow, false, 'lossless self-check alone is never a formal window');
  assert.equal(ok.formalM1GlGateRunOnRealGames, false);
  assert.deepEqual(ok.windowFlagContribution, { wrapperLosslessPass: true });

  // delta > 4 on a single pixel fails.
  const offPixels = makePixelBuffer(4, 4);
  const delta5 = clonePixels(offPixels);
  bumpPixel(delta5, 0, 0, 5);
  const rDelta = evaluateWrapperLosslessGate(makeLosslessInput({ offPixels, onPixels: delta5 }));
  assert.equal(rDelta.gateStatus, 'fail');
  assert.equal(rDelta.pass, false);
  assert.equal(rDelta.wrapperLosslessPass, false);
  assert.equal(rDelta.pixels.deltaGt4Pixels, 1);
  assert.ok(rDelta.violations.some((v) => v.startsWith('pixels-delta-gt4:')));

  // maxDelta 3 (deltaGt4 still 0) fails maxDelta<=2.
  const delta3 = clonePixels(offPixels);
  bumpPixel(delta3, 2, 1, 3);
  const rMax = evaluateWrapperLosslessGate(makeLosslessInput({ offPixels, onPixels: delta3 }));
  assert.equal(rMax.gateStatus, 'fail');
  assert.equal(rMax.pixels.deltaGt4Pass, true);
  assert.equal(rMax.pixels.maxDeltaPass, false);
  assert.ok(rMax.violations.some((v) => v.startsWith('pixels-max-delta-gt-2:')));

  // Box delta > 0.5px fails.
  const badBoxes = defaultBoxes();
  badBoxes[0].y += 0.6;
  const rBox = evaluateWrapperLosslessGate(makeLosslessInput({ onBoxes: badBoxes }));
  assert.equal(rBox.gateStatus, 'fail');
  assert.ok(rBox.violations.some((v) => v.startsWith('boxes-max-delta-gt-0.5:')));

  // pageErrors on either arm fail; malformed pageErrors is invalid.
  const rPeOff = evaluateWrapperLosslessGate(makeLosslessInput({ offPageErrors: ['boom'] }));
  assert.equal(rPeOff.gateStatus, 'fail');
  assert.equal(rPeOff.pageErrors.pass, false);
  assert.ok(rPeOff.violations.includes('page-errors-off:1'));
  const rPeOn = evaluateWrapperLosslessGate(makeLosslessInput({ onPageErrors: ['x', 'y'] }));
  assert.equal(rPeOn.gateStatus, 'fail');
  assert.ok(rPeOn.violations.includes('page-errors-on:2'));
  const rPeBad = evaluateWrapperLosslessGate(makeLosslessInput({ offPageErrors: 'boom' }));
  assert.equal(rPeBad.gateStatus, 'invalid');
  assert.ok(rPeBad.invalidReasons.includes('page-errors-invalid:off'));

  // Trajectory end state mismatch fails; missing trajectory evidence invalid.
  const rTraj = evaluateWrapperLosslessGate(makeLosslessInput({
    onTrajectory: { scrollTop: 321, items: ['c1', 'c2', 'c3'], screen: 'deck', done: true },
  }));
  assert.equal(rTraj.gateStatus, 'fail');
  assert.ok(rTraj.violations.includes('trajectory-end-state-mismatch'));
  const rTrajMissing = evaluateWrapperLosslessGate(makeLosslessInput({ omitTrajectories: true }));
  assert.equal(rTrajMissing.gateStatus, 'invalid');
  assert.ok(rTrajMissing.invalidReasons.includes('trajectory-end-state-missing'));

  // Optional vertices / sceneHashes when supplied must match (fail-closed).
  const rVert = evaluateWrapperLosslessGate(makeLosslessInput({ vertices: { off: [1, 2, 3], on: [1, 2, 4] } }));
  assert.equal(rVert.gateStatus, 'fail');
  assert.ok(rVert.violations.includes('vertices-mismatch'));
  const rVertOk = evaluateWrapperLosslessGate(makeLosslessInput({ vertices: { off: new Float32Array([1, 2, 3]), on: [1, 2, 3] } }));
  assert.equal(rVertOk.gateStatus, 'pass', JSON.stringify(rVertOk.reasonCodes));
  assert.deepEqual(rVertOk.vertices, { checked: true, equal: true, offCount: 3, onCount: 3 });
  const rHash = evaluateWrapperLosslessGate(makeLosslessInput({ sceneHashes: { off: 'aaaa', on: 'bbbb' } }));
  assert.equal(rHash.gateStatus, 'fail');
  assert.ok(rHash.violations.includes('scene-hash-mismatch'));

  // Precomputed comparison path + invalid shapes / missing evidence are fail-closed invalid (never pass).
  const rPreOk = evaluateWrapperLosslessGate(makeLosslessInput({
    rawPixelsOnly: true,
    pixelComparison: { deltaGt4Pixels: 0, maxDelta: 2, diffAnyPixels: 3 },
  }));
  assert.equal(rPreOk.gateStatus, 'pass', JSON.stringify(rPreOk.reasonCodes));
  assert.equal(rPreOk.pixels.source, 'provided-comparison');
  const rPreFail = evaluateWrapperLosslessGate(makeLosslessInput({
    rawPixelsOnly: true,
    pixelComparison: { deltaGt4Pixels: 2, maxDelta: 9 },
  }));
  assert.equal(rPreFail.gateStatus, 'fail');
  const rPreBad = evaluateWrapperLosslessGate(makeLosslessInput({
    rawPixelsOnly: true,
    pixelComparison: { deltaGt4Pixels: -1, maxDelta: 0 },
  }));
  assert.equal(rPreBad.gateStatus, 'invalid');
  const rNoPixels = evaluateWrapperLosslessGate(makeLosslessInput({ rawPixelsOnly: true }));
  assert.equal(rNoPixels.gateStatus, 'invalid');
  assert.ok(rNoPixels.invalidReasons.includes('pixels-missing'));
  const rEmptyBoxes = evaluateWrapperLosslessGate(makeLosslessInput({ offBoxes: [], onBoxes: [] }));
  assert.equal(rEmptyBoxes.gateStatus, 'invalid');
  assert.ok(rEmptyBoxes.invalidReasons.includes('boxes-empty'));
  const rTopPixels = evaluateWrapperLosslessGate(makeLosslessInput({ topLevelPixels: true }));
  assert.equal(rTopPixels.gateStatus, 'pass', JSON.stringify(rTopPixels.reasonCodes));
  assert.equal(evaluateWrapperLosslessGate(null).gateStatus, 'invalid');
  assert.equal(evaluateWrapperLosslessGate({}).gateStatus, 'invalid');

  // Hostile throwing getter must be caught as invalid, never throw or pass.
  const hostile = makeLosslessInput();
  Object.defineProperty(hostile, 'off', { enumerable: true, get() { throw new Error('boom'); } });
  const rHostile = evaluateWrapperLosslessGate(hostile);
  assert.equal(rHostile.gateStatus, 'invalid');
  assert.ok(rHostile.reasonCodes.some((r) => r.startsWith('input-threw:')));
  assert.equal(rHostile.pass, false);
});

test('M218 evaluateWrapperOverheadGate: strict <3% OR <0.2ms target, formal pass only with window flags + lossless evidence', () => {
  const lossless = goodLossless();
  const pass = evaluateWrapperOverheadGate(goodOverheadInput(lossless));
  assert.equal(pass.gateStatus, 'pass', JSON.stringify(pass.reasonCodes));
  assert.equal(pass.pass, true);
  assert.equal(pass.formalOverheadGatePass, true);
  assert.equal(pass.formalWindow, true);
  assert.equal(pass.referenceOnly, false);
  assert.equal(pass.meetsTarget, true);
  assert.equal(pass.meetsPctCriterion, true);
  assert.equal(pass.meetsMsCriterion, true);
  assert.equal(pass.offMedianMs, 10);
  assert.ok(Math.abs(pass.onMedianMs - 10.1) < 1e-9);
  assert.ok(Math.abs(pass.deltaMs - 0.1) < 1e-9);
  assert.ok(Math.abs(pass.deltaPct - 1) < 1e-9);
  assert.equal(pass.formalM1GlGateRunOnRealGames, false, 'overhead gate alone never claims the real-game M1 GL gate');

  // Boundary: exactly 3% with delta >= 0.2ms fails the strict <3% / <0.2ms target.
  const at3 = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    offSamplesMs: [100, 100, 100],
    onSamplesMs: [103, 103, 103],
  }));
  assert.equal(at3.gateStatus, 'fail');
  assert.equal(at3.pass, false);
  assert.equal(at3.meetsTarget, false);
  assert.equal(at3.deltaPct, 3);
  assert.ok(at3.violations.some((v) => v.startsWith('overhead-delta-pct-not-met:')));
  assert.ok(at3.violations.some((v) => v.startsWith('overhead-delta-ms-not-met:')));

  // Just under 3% passes on pct even though deltaMs >> 0.2ms.
  const under3 = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    offSamplesMs: [100, 100, 100],
    onSamplesMs: [102.9, 102.9, 102.9],
  }));
  assert.equal(under3.gateStatus, 'pass', JSON.stringify(under3.reasonCodes));
  assert.equal(under3.meetsPctCriterion, true);
  assert.equal(under3.meetsMsCriterion, false);

  // Under 0.2ms passes on ms even though pct >= 3%.
  const underMs = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    offSamplesMs: [1, 1, 1],
    onSamplesMs: [1.19, 1.19, 1.19],
  }));
  assert.equal(underMs.gateStatus, 'pass', JSON.stringify(underMs.reasonCodes));
  assert.equal(underMs.meetsMsCriterion, true);
  assert.equal(underMs.meetsPctCriterion, false);

  // Boundary: 0.2ms exact + pct >= 3% fails strict <0.2ms.
  const atMs = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    offSamplesMs: [2.5, 2.5, 2.5],
    onSamplesMs: [2.7, 2.7, 2.7],
  }));
  assert.equal(atMs.gateStatus, 'fail');
  assert.equal(atMs.meetsTarget, false);

  // ON faster than OFF (negative delta) passes.
  const faster = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [9, 9, 9],
  }));
  assert.equal(faster.gateStatus, 'pass');
  assert.ok(faster.deltaMs < 0);

  // Even-length median + paired median: off [100,100], on [102,102] -> pct 2% pass.
  const even = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    offSamplesMs: [100, 100],
    onSamplesMs: [102, 102],
  }));
  assert.equal(even.gateStatus, 'pass');
  assert.equal(even.deltaPct, 2);
  assert.ok(Math.abs(even.pairedDeltaMedianMs - 2) < 1e-9);

  // Non-formal window: meetsTarget still disclosed for reference but formal gate is invalid, never pass.
  const nonFormal = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    windowFlags: { windowValid: false, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true },
  }));
  assert.equal(nonFormal.gateStatus, 'invalid');
  assert.equal(nonFormal.pass, false);
  assert.equal(nonFormal.formalOverheadGatePass, false);
  assert.equal(nonFormal.formalWindow, false);
  assert.equal(nonFormal.referenceOnly, true);
  assert.equal(nonFormal.meetsTarget, true);
  assert.equal(nonFormal.referenceTargetCheck.meetsReferenceTargetInThisNonFormalWindow, true);
  assert.ok(nonFormal.windowFlagFailures.includes('window-flag-not-true:windowValid'));
  assert.equal(nonFormal.formalM1GlGateRunOnRealGames, false);

  // Missing / failing lossless evidence can never be bypassed by a wrapperLosslessPass:true flag.
  const noLossless = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {}));
  delete noLossless.losslessGate;
  const rNoLossless = evaluateWrapperOverheadGate(noLossless);
  assert.equal(rNoLossless.gateStatus, 'invalid');
  assert.ok(rNoLossless.windowFlagFailures.includes('lossless-evidence-missing'));
  assert.equal(rNoLossless.windowFlags.wrapperLosslessPass, false);

  const failedLossless = evaluateWrapperLosslessGate(makeLosslessInput({
    offPageErrors: ['boom'],
  }));
  assert.equal(failedLossless.pass, false);
  const rFailedLossless = evaluateWrapperOverheadGate(goodOverheadInput(failedLossless));
  assert.equal(rFailedLossless.gateStatus, 'invalid');
  assert.ok(rFailedLossless.windowFlagFailures.includes('lossless-gate-not-pass'));
  assert.equal(rFailedLossless.windowFlags.wrapperLosslessPass, false);

  // lock not held -> invalid.
  const noLock = evaluateWrapperOverheadGate(goodOverheadInput(lossless, {
    windowFlags: { windowValid: true, chromeLockHeld: false, uiPassDepthBalanced: true, wrapperLosslessPass: true },
  }));
  assert.equal(noLock.gateStatus, 'invalid');
  assert.ok(noLock.windowFlagFailures.includes('window-flag-not-true:chromeLockHeld'));

  // Malformed sample arrays -> invalid.
  for (const bad of [
    { offSamplesMs: [], onSamplesMs: [1] },
    { offSamplesMs: [1], onSamplesMs: [] },
    { offSamplesMs: [1, NaN], onSamplesMs: [1, 1] },
    { offSamplesMs: [1, -1], onSamplesMs: [1, 1] },
    { offSamplesMs: '1', onSamplesMs: [1] },
    { offSamplesMs: [1], onSamplesMs: [1, Infinity] },
  ]) {
    const r = evaluateWrapperOverheadGate(goodOverheadInput(lossless, bad));
    assert.equal(r.gateStatus, 'invalid', JSON.stringify(bad));
    assert.equal(r.pass, false);
    assert.equal(r.formalOverheadGatePass, false);
  }
  assert.equal(evaluateWrapperOverheadGate(null).gateStatus, 'invalid');
});

test('M218 buildGlGateWindowFlags is strict-literal-true and requires lossless evidence for wrapperLosslessPass', () => {
  const lossless = goodLossless();
  const flags = buildGlGateWindowFlags({
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    losslessGate: lossless,
  });
  assert.equal(Object.isFrozen(flags), true);
  assert.deepEqual({ ...flags }, {
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    wrapperLosslessPass: true,
  });

  // Non-literal truthy values are rejected.
  const loose = buildGlGateWindowFlags({
    windowValid: 'true', chromeLockHeld: 1, uiPassDepthBalanced: {}, wrapperLosslessPass: true, losslessGate: lossless,
  });
  assert.deepEqual({ ...loose }, {
    windowValid: false, chromeLockHeld: false, uiPassDepthBalanced: false, wrapperLosslessPass: true,
  });

  // Missing / failing lossless evidence can never yield wrapperLosslessPass=true.
  assert.equal(buildGlGateWindowFlags({ windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true }).wrapperLosslessPass, false);
  assert.equal(buildGlGateWindowFlags({
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, losslessGate: { gate: 'wrapper-lossless', gateStatus: 'fail', pass: false },
  }).wrapperLosslessPass, false);
  assert.equal(buildGlGateWindowFlags({
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, losslessGate: lossless, wrapperLosslessPass: false,
  }).wrapperLosslessPass, false);
  assert.equal(buildGlGateWindowFlags({
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, losslessGate: lossless, wrapperLosslessPass: 'yes',
  }).wrapperLosslessPass, false);
});

test('M218 validateWrapperSnapshot / buildGlScenarioRecords contract keeps real wrapper snapshots valid and never drops invalid frames', () => {
  const snaps = createWrappedSnapshotSeries({ uiDrawsPerFrame: 4, otherDrawsPerFrame: 7, frames: 3 });
  assert.equal(snaps.length, 3);
  for (const snap of snaps) {
    const v = validateWrapperSnapshot(snap);
    assert.equal(v.ok, true, JSON.stringify(v));
    assert.deepEqual(v.reasonCodes, []);
    assert.equal(snap.glDrawCallsUi, 4);
    assert.equal(snap.otherDrawCalls, 7, 'Three external draws stay in otherDrawCalls and are excluded from glDrawCallsUi');
    assert.equal(snap.allGlDrawCalls, 11);
    assert.equal(snap.irGlDrawCallsBatch, 4);
    assert.equal(snap.uiPassDepth, 0);
    for (const field of REQUIRED_COUNTER_FIELDS) {
      assert.equal(Number.isInteger(snap[field]), true, `wrapper snapshot missing required integer field ${field}`);
    }
  }

  // Tampered identity / missing / negative / depth / underflow must be flagged.
  const tampered = { ...snaps[0], allGlDrawCalls: snaps[0].allGlDrawCalls + 1 };
  assert.equal(validateWrapperSnapshot(tampered).ok, false);
  assert.ok(validateWrapperSnapshot(tampered).reasonCodes.includes('identity-total-draw-mismatch'));

  const missing = { ...snaps[0] };
  delete missing.fboSwitches;
  const vmMiss = validateWrapperSnapshot(missing);
  assert.equal(vmMiss.ok, false);
  assert.deepEqual(vmMiss.missingRequired, ['fboSwitches']);

  const neg = { ...snaps[0], glDrawCallsUi: -1 };
  assert.equal(validateWrapperSnapshot(neg).ok, false);
  assert.deepEqual(validateWrapperSnapshot(neg).badFields, ['glDrawCallsUi']);

  const depth = { ...snaps[0], uiPassDepth: 1 };
  assert.ok(validateWrapperSnapshot(depth).reasonCodes.includes('ui-pass-depth-not-zero'));
  const under = { ...snaps[0], passUnderflowCount: 1 };
  assert.ok(validateWrapperSnapshot(under).reasonCodes.includes('pass-underflow-nonzero'));
  assert.equal(validateWrapperSnapshot(null).ok, false);

  // buildGlScenarioRecords preserves every frame (no silent filtering/dropping) and copies objects.
  const input = [snaps[0], '{broken', null, { ...snaps[0], uiPassDepth: 2 }];
  const records = buildGlScenarioRecords(input);
  assert.equal(records.length, 4);
  assert.equal(records[1], '{broken');
  assert.equal(records[2], null);
  assert.equal(records[3].uiPassDepth, 2);
  assert.notEqual(records[0], input[0]);
  records[0].glDrawCallsUi = 999;
  assert.equal(input[0].glDrawCallsUi, 4, 'record copy must not mutate harness snapshot');
  assert.deepEqual(buildGlScenarioRecords('not-array'), []);
});

test('M218 buildWrapperArmSpec: OFF arm injects no wrapper, ON arm matches the deterministic init script', () => {
  const spec = buildWrapperArmSpec();
  assert.equal(spec.globalName, AUDIT_GL_GATE_GLOBAL);
  assert.equal(spec.counterVersion, 2);
  assert.equal(spec.off.wrapperEnabled, false);
  assert.equal(spec.off.initScript, null);
  assert.deepEqual([...spec.off.pageInitScripts], []);
  assert.equal(spec.on.wrapperEnabled, true);
  assert.equal(spec.on.initScript, buildAuditGlCounterInitScript());
  assert.equal(spec.on.pageInitScripts.length, 1);
  assert.equal(spec.on.pageInitScripts[0], spec.on.initScript);
  assert.equal(Object.isFrozen(spec.off), true);
  assert.equal(Object.isFrozen(spec.on), true);
  assert.equal(Object.isFrozen(spec.off.pageInitScripts), true);
  assert.equal(Object.isFrozen(spec.on.pageInitScripts), true);
  assert.equal(spec.contract.offArmMustNotInjectWrapper, true);
  assert.equal(spec.contract.injectBeforePageScripts, true);

  const custom = buildWrapperArmSpec({ initOptions: { globalName: 'customGlGate', patchPrototype: false } });
  assert.equal(custom.globalName, 'customGlGate');
  assert.equal(custom.on.initScript, buildAuditGlCounterInitScript({ globalName: 'customGlGate', patchPrototype: false }));
  assert.ok(custom.on.initScript.includes('"customGlGate"'));
  const invalidName = buildWrapperArmSpec({ initOptions: { globalName: 'bad name' } });
  assert.equal(invalidName.globalName, AUDIT_GL_GATE_GLOBAL);
  assert.equal(invalidName.on.initScript, buildAuditGlCounterInitScript());
});

test('M218 evaluateBaselineGlGate: full formal pass needs all four scenarios + lossless + overhead + formal window + realGameRun', () => {
  const good = evaluateBaselineGlGate(goodBaselineInput());
  for (const key of GL_BASELINE_REPORT_FIELD_CONTRACT) {
    assert.equal(Object.prototype.hasOwnProperty.call(good, key), true, `baseline report missing field ${key}`);
  }
  assert.equal(good.gate, 'baseline-gl-gate');
  assert.equal(good.fullM1FourScenarioCertificate, true, JSON.stringify(good.reasonCodes));
  assert.equal(good.formalM1GlGateRunOnRealGames, true, JSON.stringify(good.reasonCodes));
  assert.equal(good.formalWindow, true);
  assert.equal(good.wrapperLosslessPass, true);
  assert.equal(good.windowValid, true);
  assert.equal(good.chromeLockHeld, true);
  assert.equal(good.realGameRun, true);
  assert.deepEqual(good.reasonCodes, ['ok']);
  assert.deepEqual({ ...good.thresholds }, { battleNoBackdrop: 40, battleTwoLiveBackdrop: 120, deckScrollPrebaked: 45, deckScrollLive: 100 });
  assert.deepEqual({ ...good.officialThresholds }, { ...GL_GATE_THRESHOLDS });
  assert.equal(good.glGate.fullM1FourScenarioCertificate, true);
  assert.equal(good.glGate.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 5);
  assert.equal(good.glGate.scenarios.battleNoBackdrop.otherDrawCallsDisclosure.mean, 7);
  assert.equal(good.readiness.baselineGlIntegrationReady, true);
  assert.equal(good.readiness.overheadFormalPass, true);
  assert.equal(good.snapshotDepthFailureCount, 0);
  assert.equal(good.losslessGate.pass, true);
  assert.equal(good.overheadGate.gateStatus, 'pass');

  // realGameRun not declared: four-scenario certificate may exist, but never the real-game formal claim.
  const notReal = evaluateBaselineGlGate(goodBaselineInput({ realGameRun: false }));
  assert.equal(notReal.fullM1FourScenarioCertificate, true);
  assert.equal(notReal.formalM1GlGateRunOnRealGames, false);
  assert.equal(notReal.readiness.baselineGlIntegrationReady, false);
  assert.ok(notReal.reasonCodes.includes('real-game-run-not-declared'));

  // windowValid false (e.g. M34 dirty window): evaluator invalid, no certificate, no formal claim.
  const dirtyWindow = evaluateBaselineGlGate(goodBaselineInput({ windowValid: false }));
  assert.equal(dirtyWindow.formalM1GlGateRunOnRealGames, false);
  assert.equal(dirtyWindow.fullM1FourScenarioCertificate, false);
  assert.equal(dirtyWindow.wrapperLosslessPass, true, 'lossless evidence itself passed; window validity is separate');
  assert.equal(dirtyWindow.formalWindow, false);
  assert.equal(dirtyWindow.glGate.gateStatus, 'invalid');
  assert.ok(dirtyWindow.reasonCodes.includes('window-flag-false:windowValid'), JSON.stringify(dirtyWindow.reasonCodes));
  assert.equal(dirtyWindow.readiness.baselineGlIntegrationReady, false);

  // chromeLockHeld false -> invalid.
  const noLock = evaluateBaselineGlGate(goodBaselineInput({ chromeLockHeld: false }));
  assert.equal(noLock.fullM1FourScenarioCertificate, false);
  assert.equal(noLock.formalM1GlGateRunOnRealGames, false);
  assert.equal(noLock.formalWindow, false);
  assert.ok(noLock.reasonCodes.includes('window-flag-false:chromeLockHeld'), JSON.stringify(noLock.reasonCodes));

  // Lossless gate failed -> wrapperLosslessPass false, evaluator invalid, no formal claim.
  const offPixels = makePixelBuffer(4, 4);
  const badPixels = clonePixels(offPixels);
  bumpPixel(badPixels, 0, 0, 5);
  const badLossless = evaluateWrapperLosslessGate(makeLosslessInput({ offPixels, onPixels: badPixels }));
  assert.equal(badLossless.pass, false);
  const failedLossless = evaluateBaselineGlGate(goodBaselineInput({ losslessGate: badLossless }));
  assert.equal(failedLossless.wrapperLosslessPass, false);
  assert.equal(failedLossless.windowFlags.wrapperLosslessPass, false);
  assert.equal(failedLossless.fullM1FourScenarioCertificate, false);
  assert.equal(failedLossless.formalM1GlGateRunOnRealGames, false);
  assert.equal(failedLossless.glGate.gateStatus, 'invalid');
  assert.ok(failedLossless.reasonCodes.includes('wrapper-lossless-not-pass'));
  assert.ok(failedLossless.reasonCodes.some((r) => r.includes('wrapper-lossless-not-pass')));

  // Missing lossless evidence -> invalid, never pass.
  const noLossless = evaluateBaselineGlGate(goodBaselineInput({ losslessGate: undefined }));
  assert.equal(noLossless.wrapperLosslessPass, false);
  assert.equal(noLossless.fullM1FourScenarioCertificate, false);
  assert.equal(noLossless.formalM1GlGateRunOnRealGames, false);
  assert.ok(noLossless.reasonCodes.includes('lossless-evidence-missing'));

  // Overhead target missed -> certificate can still exist, formal claim stays false.
  const slowOverhead = evaluateBaselineGlGate(goodBaselineInput({
    overheadSamples: { offSamplesMs: [100, 100, 100], onSamplesMs: [110, 110, 110] },
  }));
  assert.equal(slowOverhead.fullM1FourScenarioCertificate, true);
  assert.equal(slowOverhead.overheadGate.gateStatus, 'fail');
  assert.equal(slowOverhead.readiness.overheadFormalPass, false);
  assert.equal(slowOverhead.formalM1GlGateRunOnRealGames, false);
  assert.equal(slowOverhead.readiness.baselineGlIntegrationReady, false);
  assert.ok(slowOverhead.reasonCodes.some((r) => r.startsWith('overhead-delta-pct-not-met:')));

  // Missing overhead evidence -> formal claim false.
  const noOverhead = evaluateBaselineGlGate(goodBaselineInput({ overheadSamples: undefined }));
  assert.equal(noOverhead.fullM1FourScenarioCertificate, true);
  assert.equal(noOverhead.readiness.overheadFormalPass, false);
  assert.equal(noOverhead.formalM1GlGateRunOnRealGames, false);
  assert.ok(noOverhead.reasonCodes.includes('overhead-evidence-missing'));

  // Snapshot with uiPassDepth != 0 overrides a caller-claimed balanced flag -> invalid.
  const depthBad = fourScenarioSnapshots();
  depthBad.deckScrollLive = depthBad.deckScrollLive.map((s, i) => (i === 2 ? { ...s, uiPassDepth: 1 } : s));
  const rDepth = evaluateBaselineGlGate(goodBaselineInput({ snapshotsByScenario: depthBad }));
  assert.equal(rDepth.snapshotDepthFailureCount, 1);
  assert.equal(rDepth.windowFlags.uiPassDepthBalanced, false);
  assert.equal(rDepth.fullM1FourScenarioCertificate, false);
  assert.equal(rDepth.formalM1GlGateRunOnRealGames, false);
  assert.ok(rDepth.reasonCodes.includes('window-ui-pass-depth-unbalanced:snapshots'));

  // Threshold exceedance in one scenario fails the four-scenario certificate.
  const over = fourScenarioSnapshots();
  over.battleNoBackdrop = createWrappedSnapshotSeries({ uiDrawsPerFrame: 41 });
  const rOver = evaluateBaselineGlGate(goodBaselineInput({ snapshotsByScenario: over }));
  assert.equal(rOver.glGate.gateStatus, 'fail');
  assert.equal(rOver.fullM1FourScenarioCertificate, false);
  assert.equal(rOver.formalM1GlGateRunOnRealGames, false);
  assert.ok(rOver.reasonCodes.some((r) => r.includes('threshold-exceeded')));

  // Missing scenario -> invalid, never a partial certificate (extra evaluator options are not passed through).
  const partial = { battleNoBackdrop: fourScenarioSnapshots().battleNoBackdrop };
  const rPartial = evaluateBaselineGlGate(goodBaselineInput({ snapshotsByScenario: partial, scenario: 'battleNoBackdrop', requireAllScenarios: false }));
  assert.equal(rPartial.glGate.gateStatus, 'invalid');
  assert.equal(rPartial.fullM1FourScenarioCertificate, false);
  assert.ok(rPartial.reasonCodes.some((r) => r.startsWith('missing-scenario:')));

  // Threshold loosening rejected; stricter override enforced; official thresholds stay disclosed.
  const rLoose = evaluateBaselineGlGate(goodBaselineInput({ thresholds: { battleNoBackdrop: 100 } }));
  assert.equal(rLoose.glGate.gateStatus, 'invalid');
  assert.equal(rLoose.thresholds.battleNoBackdrop, 40, 'loosening clamped back to official 40');
  assert.equal(rLoose.officialThresholds.battleNoBackdrop, 40);
  assert.equal(rLoose.formalM1GlGateRunOnRealGames, false);
  const rStrict = evaluateBaselineGlGate(goodBaselineInput({ thresholds: { battleNoBackdrop: 3 } }));
  assert.equal(rStrict.glGate.gateStatus, 'fail');
  assert.equal(rStrict.thresholds.battleNoBackdrop, 3);
  assert.equal(rStrict.officialThresholds.battleNoBackdrop, 40);
  assert.equal(rStrict.formalM1GlGateRunOnRealGames, false);

  // Alias scenario keys are accepted by the evaluator map path.
  const base = fourScenarioSnapshots();
  const aliasMap = {
    'battle-no-backdrop': base.battleNoBackdrop,
    battleTwoBackdrops: base.battleTwoLiveBackdrop,
    'scroll-prebaked-backdrop': base.deckScrollPrebaked,
    'scroll-live-backdrop': base.deckScrollLive,
  };
  const rAlias = evaluateBaselineGlGate(goodBaselineInput({ snapshotsByScenario: aliasMap }));
  assert.equal(rAlias.fullM1FourScenarioCertificate, true, JSON.stringify(rAlias.reasonCodes));
  assert.equal(rAlias.formalM1GlGateRunOnRealGames, true);

  // Precomputed overheadGate pass-through still must be a formal, wrapper-overhead result.
  const computedOverhead = evaluateWrapperOverheadGate(goodOverheadInput(goodLossless()));
  assert.equal(computedOverhead.gateStatus, 'pass');
  const withGate = evaluateBaselineGlGate(goodBaselineInput({ overheadSamples: undefined, overheadGate: computedOverhead }));
  assert.equal(withGate.formalM1GlGateRunOnRealGames, true, JSON.stringify(withGate.reasonCodes));
  const forgedOverhead = evaluateBaselineGlGate(goodBaselineInput({ overheadSamples: undefined, overheadGate: { gateStatus: 'pass', pass: true, formalWindow: true } }));
  assert.equal(forgedOverhead.readiness.overheadFormalPass, false);
  assert.equal(forgedOverhead.formalM1GlGateRunOnRealGames, false);

  // Malformed / hostile inputs fail closed with the full report contract.
  for (const bad of [null, {}, { snapshotsByScenario: {} }]) {
    const r = evaluateBaselineGlGate(bad);
    for (const key of GL_BASELINE_REPORT_FIELD_CONTRACT) {
      assert.equal(Object.prototype.hasOwnProperty.call(r, key), true, `invalid result missing field ${key}`);
    }
    assert.equal(r.fullM1FourScenarioCertificate, false);
    assert.equal(r.formalM1GlGateRunOnRealGames, false);
    assert.ok(r.reasonCodes.length > 0);
  }
  const hostile = goodBaselineInput();
  Object.defineProperty(hostile, 'snapshotsByScenario', { enumerable: true, get() { throw new Error('kaboom'); } });
  const rHostile = evaluateBaselineGlGate(hostile);
  assert.equal(rHostile.formalM1GlGateRunOnRealGames, false);
  assert.ok(rHostile.reasonCodes.some((r) => r.startsWith('input-threw:')));
  for (const key of GL_BASELINE_REPORT_FIELD_CONTRACT) {
    assert.equal(Object.prototype.hasOwnProperty.call(rHostile, key), true);
  }
});

test('M218 runBaselineIntegrationSelfCheck passes and every named check is true', () => {
  const res = runBaselineIntegrationSelfCheck();
  assert.equal(res.gate, 'baseline-integration-self-check');
  assert.equal(res.syntheticSelfCheck, true);
  assert.equal(res.browserStarted, false);
  assert.equal(res.windowValid, false, 'helper self-check never claims a formal window');
  assert.equal(res.formalWindow, false);
  assert.equal(res.formalM1GlGateRunOnRealGames, false, 'helper self-check never claims a real-game M1 GL pass');
  assert.equal(res.pass, true, JSON.stringify(res.failures));
  assert.deepEqual(res.failures, []);
  assert.ok(Object.keys(res.checks).length >= 16);
  for (const [name, ok] of Object.entries(res.checks)) {
    assert.equal(ok, true, `baseline integration self-check failed: ${name}`);
  }
});

test('M218 end-to-end contract: wrapper snapshots from all four scenarios feed evaluateGlGates directly and honor the same report contract', () => {
  const snaps = fourScenarioSnapshots();
  // Sanity: snapshots are already evaluator-compatible objects (no manual field fabrication).
  const direct = evaluateGlGates(snaps, {
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true,
  });
  assert.equal(direct.fullM1FourScenarioCertificate, true, JSON.stringify(direct.reasonCodes));

  const lossless = goodLossless();
  const overhead = evaluateWrapperOverheadGate(goodOverheadInput(lossless));
  assert.equal(overhead.gateStatus, 'pass');

  const baseline = evaluateBaselineGlGate({
    snapshotsByScenario: snaps,
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    losslessGate: lossless,
    overheadSamples: { offSamplesMs: [10, 10, 10], onSamplesMs: [10.1, 10.1, 10.1] },
    realGameRun: true,
  });
  assert.equal(baseline.fullM1FourScenarioCertificate, true);
  assert.equal(baseline.formalM1GlGateRunOnRealGames, true);
  assert.equal(baseline.readiness.baselineGlIntegrationReady, true);
  assert.deepEqual(baseline.reasonCodes, ['ok']);
});
