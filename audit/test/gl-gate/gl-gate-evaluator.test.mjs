import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateGlGates,
  GL_GATE_THRESHOLDS,
  REQUIRED_COUNTER_FIELDS,
  GL_GATE_SCENARIO_ALIASES,
} from '../../tools/gl-gate/gl-gate-evaluator.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVALUATOR_PATH = path.resolve(TEST_DIR, '../../tools/gl-gate/gl-gate-evaluator.mjs');

const VALID_WINDOW = Object.freeze({
  windowValid: true,
  chromeLockHeld: true,
  uiPassDepthBalanced: true,
  wrapperLosslessPass: true,
});

function makeFrame(ui, other = 5, extra = {}) {
  const inst = ui >= 2 ? 1 : 0; // 1 instanced draw inside UI when ui>=2
  return {
    glDrawCallsUi: ui,
    glDrawCallsDirect: 0,
    glDrawCallsBuildRun: 0,
    otherUiBucket: ui,
    irGlDrawCallsBatch: inst,
    irGlDrawCallsSlot: 0,
    irGlDrawCallsBackdrop: ui > inst ? 1 : 0,
    irGlDrawCallsText: Math.max(0, ui - inst - (ui > inst ? 1 : 0)),
    otherIrPass: 0,
    irGlDrawCallsUi: ui,
    otherDrawCalls: other,
    allGlDrawCalls: ui + other,
    fboBindCalls: 4,
    fboSwitches: 3,
    redundantFboBinds: 1,
    programSwitches: 2,
    useProgramCalls: 4,
    uniformCalls: 6,
    instancesDrawnTotal: inst > 0 ? 8 : 0,
    instanceDrawCalls: inst,
    uiPassDepth: 0,
    ...extra,
  };
}

function makeRecords(ui, other = 5, n = 10) {
  return Array.from({ length: n }, () => JSON.stringify(makeFrame(ui, other)));
}

test('official M1 GL thresholds are locked and deep structure is immutable', () => {
  assert.deepEqual({ ...GL_GATE_THRESHOLDS }, {
    battleNoBackdrop: 40,
    battleTwoLiveBackdrop: 120,
    deckScrollPrebaked: 45,
    deckScrollLive: 100,
  });
  assert.equal(Object.isFrozen(GL_GATE_THRESHOLDS), true);
  assert.throws(() => { GL_GATE_THRESHOLDS.battleNoBackdrop = 999; }, TypeError);
  assert.equal(GL_GATE_THRESHOLDS.battleNoBackdrop, 40);

  // evaluator has no node:* imports (browser-safe shared module)
  const src = fs.readFileSync(EVALUATOR_PATH, 'utf8');
  assert.equal(/from\s+['"]node:/.test(src) || /require\s*\(\s*['"]node:/.test(src), false);
});

test('evaluates all four scenarios over UI-drawing frames (glDrawCallsUi > 0) and computes mean/median/max', () => {
  // Include non-UI frames (ui=0, external Three draws only): they must be EXCLUDED from the UI-draw stat
  // (never allowed to drag down the mean/median with 0-UI-draw frames), and also excluded from UI stats in max.
  const mixed = [
    ...Array.from({ length: 10 }, () => JSON.stringify(makeFrame(20, 12))), // 10 UI-drawing frames with ui=20
    ...Array.from({ length: 40 }, () => JSON.stringify(makeFrame(0, 150))), // 40 non-UI frames with huge Three draw
  ];
  const res = evaluateGlGates({ battleNoBackdrop: mixed }, VALID_WINDOW);
  const g = res.scenarios.battleNoBackdrop;
  assert.equal(res.gateStatus, 'pass');
  assert.equal(res.pass, true);
  assert.equal(g.gateStatus, 'pass');
  assert.equal(g.pass, true);
  assert.equal(g.threshold, 40);
  assert.equal(g.samplingWindow.totalFramesInWindow, 50);
  assert.equal(g.samplingWindow.uiDrawingFrameCount, 10);
  assert.equal(g.samplingWindow.nonUiDrawingFrameCount, 40);
  assert.equal(g.glDrawCallsUi.mean, 20);
  assert.equal(g.glDrawCallsUi.median, 20);
  assert.equal(g.glDrawCallsUi.max, 20);

  // Mix 36, 38, 39, 40 -> mean 38.25, median 38.5, max 40, all <= 40 -> pass
  const varied = [36, 38, 39, 40].map((u) => JSON.stringify(makeFrame(u, 50)));
  const r2 = evaluateGlGates(varied, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
  assert.equal(r2.pass, true);
  assert.equal(r2.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 38.25);
  assert.equal(r2.scenarios.battleNoBackdrop.glDrawCallsUi.median, 38.5);
  assert.equal(r2.scenarios.battleNoBackdrop.glDrawCallsUi.max, 40);
  assert.equal(r2.scenarios.battleNoBackdrop.otherDrawCallsDisclosure.max, 50, 'Three draw is disclosed separately, never deleted');

  // Mean or median exceeding limit fails even when max alone could be ambiguous.
  // mean=40.5, median=40.5 -> fails
  const overMean = [40, 40, 41, 41].map((u) => JSON.stringify(makeFrame(u, 3)));
  const r3 = evaluateGlGates(overMean, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
  assert.equal(r3.gateStatus, 'fail');
  assert.equal(r3.pass, false);
  assert.equal(r3.scenarios.battleNoBackdrop.gateStatus, 'fail');
  assert.ok(r3.reasonCodes.some((c) => c.includes('threshold-exceeded')));

  // Exact boundary at official limits passes on all 4 scenarios.
  const boundary = evaluateGlGates({
    battleNoBackdrop: makeRecords(40, 100),
    battleTwoLiveBackdrop: makeRecords(120, 100),
    deckScrollPrebaked: makeRecords(45, 100),
    deckScrollLive: makeRecords(100, 100),
  }, VALID_WINDOW);
  assert.equal(boundary.gateStatus, 'pass');
  assert.equal(boundary.pass, true);
  assert.equal(Object.keys(boundary.scenarios).length, 4);
});

test('accepts JSON-stringified record lists, JSON-stringified individual frames, and window flags on envelope', () => {
  const framesJson = makeRecords(10, 30, 8); // array of JSON strings
  const listJson = JSON.stringify(framesJson); // JSON string of array of JSON strings
  const r1 = evaluateGlGates(listJson, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
  assert.equal(r1.pass, true);

  const envelope = JSON.stringify({
    records: framesJson,
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    wrapperLosslessPass: true,
  });
  const r2 = evaluateGlGates(envelope, { scenario: 'battleNoBackdrop' });
  assert.equal(r2.gateStatus, 'pass');

  // Alias scenario keys accepted in map form
  const r3 = evaluateGlGates({
    'battle-two-live-backdrop': makeRecords(60),
    scrollPrebakedBackdrop: makeRecords(20),
    scrollLiveBackdrop: makeRecords(60),
  }, VALID_WINDOW);
  assert.equal(r3.scenarios.battleTwoLiveBackdrop.gateStatus, 'pass');
  assert.equal(r3.scenarios.deckScrollPrebaked.gateStatus, 'pass');
  assert.equal(r3.scenarios.deckScrollLive.gateStatus, 'pass');
  assert.equal(r3.scenarios.battleNoBackdrop, undefined); // unevaluated scenario is disclosed via missingScenarios
  assert.ok(r3.missingScenarios.includes('battleNoBackdrop'));
  assert.equal(r3.allFourScenariosEvaluated, false);
  assert.equal(r3.fullM1FourScenarioCertificate, false);
  // Single-scenario partial pass never yields a 4-scenario certificate when requireAllScenarios=true.
  const rReqAll = evaluateGlGates({ battleNoBackdrop: makeRecords(10) }, { ...VALID_WINDOW, requireAllScenarios: true });
  assert.equal(rReqAll.gateStatus, 'invalid');
  assert.equal(rReqAll.fullM1FourScenarioCertificate, false);

  assert.ok(Object.keys(GL_GATE_SCENARIO_ALIASES).length === 4);
});

test('rejects invalid window states with gateStatus=invalid and never passes them', () => {
  const recs = makeRecords(10, 5, 12);
  const windowVariants = [
    {},
    { ...VALID_WINDOW, windowValid: false },
    { ...VALID_WINDOW, windowValid: 'true' },
    { ...VALID_WINDOW, windowValid: 1 },
    { windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true }, // missing wrapperLosslessPass
    { ...VALID_WINDOW, chromeLockHeld: false },
    { ...VALID_WINDOW, chromeLockHeld: undefined },
    { ...VALID_WINDOW, uiPassDepthBalanced: false },
    { ...VALID_WINDOW, wrapperLosslessPass: false },
    { ...VALID_WINDOW, wrapperLosslessPass: 'true' },
  ];
  for (const [i, w] of windowVariants.entries()) {
    const r = evaluateGlGates(recs, { ...w, scenario: 'battleNoBackdrop' });
    assert.equal(r.pass, false, `variant ${i} must not pass`);
    assert.equal(r.gateStatus, 'invalid', `variant ${i} must be invalid, got ${r.gateStatus}`);
    assert.ok(r.reasonCodes.length > 0 && !r.reasonCodes.includes('ok'));
    assert.equal(r.scenarios.battleNoBackdrop.pass, false);
  }

  // Frame-level uiPassDepth non-zero rejects even when window-level flags all say true.
  const dirty = recs.slice();
  const f = JSON.parse(dirty[5]);
  f.uiPassDepth = 1;
  dirty[5] = JSON.stringify(f);
  const rDirty = evaluateGlGates(dirty, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
  assert.equal(rDirty.gateStatus, 'invalid');
  assert.equal(rDirty.pass, false);
  assert.ok(rDirty.reasonCodes.includes('ui-pass-depth-not-zero'));
});

test('rejects missing fields, non-integers, negatives, NaN and strings (no JS coercion)', () => {
  // Missing one required field
  for (const field of ['glDrawCallsUi', 'otherDrawCalls', 'allGlDrawCalls', 'fboSwitches', 'instancesDrawnTotal', 'irGlDrawCallsBatch']) {
    const arr = makeRecords(10, 5, 8);
    const obj = JSON.parse(arr[2]);
    delete obj[field];
    arr[2] = JSON.stringify(obj);
    const r = evaluateGlGates(arr, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
    assert.equal(r.gateStatus, 'invalid', `missing ${field} must be invalid`);
    assert.equal(r.pass, false);
  }

  // Coercion attempts & bad numeric types on every required field
  for (const field of REQUIRED_COUNTER_FIELDS) {
    for (const badVal of [null, '10', '', '  ', NaN, Infinity, -1, 1.5, true, {}]) {
      const arr = makeRecords(10, 5, 6);
      const obj = JSON.parse(arr[1]);
      obj[field] = badVal;
      // Keep JSON valid: NaN/Infinity stringify to null (also rejected by our validator as null/non-integer).
      arr[1] = JSON.stringify(obj);
      const r = evaluateGlGates(arr, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
      assert.equal(r.gateStatus, 'invalid', `${field}=${String(badVal)} must be invalid`);
      assert.equal(r.pass, false);
    }
  }

  // Flat record list without explicit scenario cannot be blindly applied to 4 different thresholds.
  const rNoScenario = evaluateGlGates(makeRecords(10), VALID_WINDOW);
  assert.equal(rNoScenario.pass, false);
  assert.equal(rNoScenario.gateStatus, 'invalid');
  assert.ok(rNoScenario.reasonCodes.includes('scenario-required-for-flat-records'));

  // Malformed JSON and non-array input rejected
  assert.equal(evaluateGlGates('{not valid json', VALID_WINDOW).gateStatus, 'invalid');
  assert.equal(evaluateGlGates(null, VALID_WINDOW).gateStatus, 'invalid');
  assert.equal(evaluateGlGates(undefined, VALID_WINDOW).gateStatus, 'invalid');
  assert.equal(evaluateGlGates([], { ...VALID_WINDOW, scenario: 'battleNoBackdrop' }).gateStatus, 'invalid');

  // Zero UI-drawing frames (all idle) cannot pass (no samples).
  const idleOnly = makeRecords(0, 20, 10);
  const rIdle = evaluateGlGates(idleOnly, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
  assert.equal(rIdle.pass, false);
  assert.equal(rIdle.gateStatus, 'invalid');
});

test('rejects accounting identities & instance count contradictions', () => {
  const mutations = [
    ['allGlDrawCalls-total-mismatch', (o) => { o.allGlDrawCalls += 1; }],
    ['ui-subbucket-mismatch', (o) => { o.glDrawCallsDirect += 1; }],
    ['otherUiBucket-mismatch', (o) => { o.otherUiBucket += 1; }],
    ['ir-subbucket-mismatch', (o) => { o.irGlDrawCallsBatch += 1; }],
    ['instances-without-instanced-draws', (o) => { o.instancesDrawnTotal = 64; o.instanceDrawCalls = 0; }],
    ['instanced-draws-with-zero-instances', (o) => { o.instanceDrawCalls = 2; o.instancesDrawnTotal = 0; }],
    ['instanced-draws-exceed-total-draws', (o) => { o.instanceDrawCalls = o.allGlDrawCalls + 1; o.instancesDrawnTotal = o.instanceDrawCalls * 4; }],
    ['program-switches-exceed-useProgram-calls', (o) => { o.programSwitches = o.useProgramCalls + 1; }],
    ['fbo-binds-not-equal-switch-plus-redundant', (o) => { o.fboBindCalls += 3; }],
  ];
  for (const [name, mut] of mutations) {
    const arr = makeRecords(20, 7, 10);
    const o = JSON.parse(arr[3]);
    mut(o);
    arr[3] = JSON.stringify(o);
    const r = evaluateGlGates(arr, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
    assert.equal(r.pass, false, `${name} must fail`);
    assert.equal(r.gateStatus, 'invalid', `${name} must produce invalid gateStatus`);
    assert.equal(r.scenarios.battleNoBackdrop.gateStatus, 'invalid');
    assert.ok(r.scenarios.battleNoBackdrop.reasonCodes.length > 0);
  }
});

test('thresholds can only be made stricter via options; loosening is rejected and clamped to official limit', () => {
  // Stricter override works: 15 draw with threshold 10 -> fail; with threshold 20 -> pass.
  const rStricterFail = evaluateGlGates(makeRecords(15), { ...VALID_WINDOW, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: 10 } });
  assert.equal(rStricterFail.gateStatus, 'fail');
  assert.equal(rStricterFail.pass, false);
  assert.equal(rStricterFail.scenarios.battleNoBackdrop.threshold, 10);
  assert.equal(rStricterFail.scenarios.battleNoBackdrop.thresholdSource, 'stricter-override');

  const rStricterPass = evaluateGlGates(makeRecords(15), { ...VALID_WINDOW, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: 20 } });
  assert.equal(rStricterPass.gateStatus, 'pass');
  assert.equal(rStricterPass.pass, true);

  // Loosening override: 50 draws vs limit 40 with override 100 -> must NOT pass; must be invalid + clamped.
  const rLoosen = evaluateGlGates(makeRecords(50), { ...VALID_WINDOW, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: 100 } });
  assert.equal(rLoosen.pass, false);
  assert.equal(rLoosen.gateStatus, 'invalid');
  assert.ok(rLoosen.reasonCodes.includes('threshold-loosening-attempt:battleNoBackdrop'));
  assert.equal(rLoosen.scenarios.battleNoBackdrop.threshold, 40, 'threshold must be clamped back to official 40');

  // Negative or NaN threshold override is also invalid.
  const rBadThreshold = evaluateGlGates(makeRecords(5), { ...VALID_WINDOW, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: -5 } });
  assert.equal(rBadThreshold.pass, false);
  assert.equal(rBadThreshold.gateStatus, 'invalid');

  // Attempting to mutate global GL_GATE_THRESHOLDS via options doesn't alter other calls.
  evaluateGlGates(makeRecords(50), { ...VALID_WINDOW, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: 999 } });
  assert.equal(GL_GATE_THRESHOLDS.battleNoBackdrop, 40);
});

test('statRule options remain bounded by official thresholds (cannot bypass via median-only tricks)', () => {
  // Default rule (mean-and-median) catches a single spike? No: mean catches spikes too; verify spikes reflected.
  const spike = [10, 10, 10, 10, 10, 10, 10, 10, 10, 60].map((u) => makeFrame(u));
  // mean = 17, median = 10, max = 60 -> default passes mean/median <= 40 and reports max=60 transparently
  const r = evaluateGlGates(spike, { ...VALID_WINDOW, scenario: 'battleNoBackdrop' });
  assert.equal(r.pass, true);
  assert.equal(r.scenarios.battleNoBackdrop.glDrawCallsUi.max, 60);
  assert.equal(r.scenarios.battleNoBackdrop.glDrawCallsUi.median, 10);
  assert.equal(r.scenarios.battleNoBackdrop.statRule, 'mean-and-median');

  // Invalid statRule string rejected (fail-closed)
  const rBadRule = evaluateGlGates(makeRecords(10), { ...VALID_WINDOW, scenario: 'battleNoBackdrop', statRule: 'min-only-cheat' });
  assert.equal(rBadRule.pass, false);
  assert.equal(rBadRule.gateStatus, 'invalid');
});

test('evaluator runs identically inside a browser-like VM without Node globals', () => {
  const src = fs.readFileSync(EVALUATOR_PATH, 'utf8')
    .replace('export default evaluateGlGates;', '')
    .replace(/export\s+/g, '');
  const ctx = vm.createContext({});
  vm.runInContext(src + '\nthis.evaluateGlGates = evaluateGlGates;', ctx);
  const winAndScenario = { ...VALID_WINDOW, scenario: 'battleNoBackdrop' };
  const res = vm.runInContext(`evaluateGlGates(${JSON.stringify(makeRecords(40))}, ${JSON.stringify(winAndScenario)})`, ctx);
  assert.equal(res.gateStatus, 'pass');
  assert.equal(res.pass, true);
  assert.equal(res.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 40);

  const bad = vm.runInContext(`evaluateGlGates(${JSON.stringify(makeRecords(41))}, ${JSON.stringify(winAndScenario)})`, ctx);
  assert.equal(bad.pass, false);
  assert.equal(bad.gateStatus, 'fail');
});
