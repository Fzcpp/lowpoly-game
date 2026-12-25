import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import { M1_GATE_IDS, M1_THRESHOLDS } from '../../src/perf-gate/evaluator.mjs';
import {
  evaluateM1FormalGateReport,
  renderM1FormalVerdictMarkdown,
  M1_FORMAL_VERIFIED_FIELDS,
  M1_FORMAL_GATE_FIELDS,
  M1_FORMAL_VERDICT_SCHEMA_VERSION,
} from '../../tools/m1/formal-gate-evaluator.mjs';
import {
  makeGoodReport,
  makeValidOuterMeta,
  cloneReport,
  setPath,
  deletePath,
  peakStats,
  slotJsStats,
  deepFreeze,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));
const TIMING_GATE_IDS = [
  M1_GATE_IDS.coldMountFrameMs,
  M1_GATE_IDS.hudL1SlotJsMs,
  M1_GATE_IDS.scrollDrawMsLiveBackdrop,
  M1_GATE_IDS.scrollDrawMsPrebakedBackdrop,
];

function gateById(verdict, gateId) {
  const gate = verdict.gates.find((g) => g.gateId === gateId);
  assert.ok(gate, `gate ${gateId} 必须存在于裁决结果`);
  return gate;
}

function rejectionCodes(verdict) {
  return verdict.rejectedReasons.map((r) => r.code);
}

test('evaluator: 合成 good 报告通过全部 17 项硬门并返回正式 PASS', () => {
  const verdict = evaluateM1FormalGateReport(makeGoodReport());
  assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
  assert.equal(verdict.accepted, true);
  assert.equal(verdict.verdictSchemaVersion, M1_FORMAL_VERDICT_SCHEMA_VERSION);
  assert.equal(verdict.reportSchemaVersion, 'audit-m1-formal-gate-report/1');
  assert.equal(verdict.schema.ok, true);
  assert.deepEqual(verdict.schema.errors, []);
  assert.equal(verdict.window.windowValid, true);
  assert.equal(verdict.window.exclusiveWindow, true);
  assert.equal(verdict.window.source, 'outerMeta-verified');
  assert.equal(verdict.window.verifiedWindowValid, true);
  assert.equal(verdict.window.verifiedExclusiveWindow, true);
  assert.equal(verdict.window.selfDeclaredWindowValid, true);
  assert.equal(verdict.window.selfDeclaredExclusiveWindow, true);
  assert.equal(verdict.window.conflict, false);
  assert.equal(verdict.window.outerMetaPresent, true);
  assert.deepEqual(verdict.window.failedChecks, []);
  assert.equal(verdict.summary.overallPass, true);
  assert.equal(verdict.summary.gateSubsetPass, true);
  assert.equal(verdict.summary.partial, false);
  assert.equal(verdict.summary.scope, 'full');
  assert.equal(verdict.summary.totalCount, 17);
  assert.equal(verdict.summary.passedCount, 17);
  assert.equal(verdict.summary.failedCount, 0);
  assert.equal(verdict.summary.missingCount, 0);
  assert.equal(verdict.summary.notMeasuredCount, 0);
  assert.equal(verdict.summary.notApplicableCount, 0);
  assert.deepEqual(verdict.rejectedReasons, []);
  assert.equal(verdict.gates.length, 17);
  assert.equal(verdict.warnings.length, 0);

  assert.equal(verdict.thresholds.coldMountFrameMs, 20);
  assert.equal(verdict.thresholds.hudL1.kernelStep, 0);
  assert.equal(verdict.thresholds.hudL1.measureText, 0);
  assert.equal(verdict.thresholds.hudL1.slotJsMs, 0.05);
  assert.equal(verdict.thresholds.box, 0.5);
  assert.equal(verdict.thresholds.vsChrome.paint, 0.005);
  assert.equal(verdict.thresholds.vsChrome.blob, 16);
  assert.equal(verdict.thresholds.vsChrome.inkMass, 0.15);
  assert.equal(verdict.thresholds.vsChrome.ink, 0.5);
  assert.equal(verdict.thresholds.irVsOld.deltaGt4, 0);
  assert.equal(verdict.thresholds.irVsOld.maxDelta, 2);
  assert.equal(verdict.thresholds.glDraw.battleNoBackdrop, 40);
  assert.equal(verdict.thresholds.glDraw.battleTwoBackdrops, 120);
  assert.equal(verdict.thresholds.glDraw.scrollPrebakedBackdrop, 45);
  assert.equal(verdict.thresholds.glDraw.scrollLiveBackdrop, 100);
  assert.equal(verdict.thresholds.scrollDrawMsMean.liveBackdrop, 2.2);
  assert.equal(verdict.thresholds.scrollDrawMsMean.prebakedBackdrop, 1.0);
  assert.deepEqual(verdict.thresholds, M1_THRESHOLDS);

  assert.equal(verdict.disclosure.rowT, 23.4);
  assert.equal(verdict.disclosure.wallToSettled, 45.6);
  assert.equal(verdict.disclosure.syncMs, 5.1);
  assert.equal(verdict.disclosure.gpuMs, 1.1);
  assert.equal(verdict.disclosure.frameIntervalP95, 20.1);
  assert.deepEqual(verdict.disclosure.tierCounts, { slotPatch: 120, componentLocal: 8, domFallback: 0, pinnedL3: 0 });
  assert.deepEqual(verdict.disclosure.dprReadback, {
    1: { devicePixelRatio: 1, renderScale: 1 },
    2: { devicePixelRatio: 2, renderScale: 2 },
  });
  assert.deepEqual(verdict.disclosure.golden, { provenance: 'official-chrome' });
  assert.equal(verdict.disclosure.glCounting.threeExcluded, true);
  assert.equal(verdict.disclosure.evidenceLayers.measured.length, 1);
  assert.equal(verdict.disclosure.evidenceLayers.unverified.length, 1);
});

test('evaluator: M1_FORMAL_GATE_FIELDS 覆盖全部 17 门与官方阈值，VERIFIED_FIELDS 覆盖所有校验维度', () => {
  assert.equal(Object.keys(M1_FORMAL_GATE_FIELDS).length, Object.keys(M1_GATE_IDS).length);
  assert.equal(Object.keys(M1_FORMAL_GATE_FIELDS).length, 17);
  for (const [key, gateId] of Object.entries(M1_GATE_IDS)) {
    const def = M1_FORMAL_GATE_FIELDS[key];
    assert.ok(def, `缺少 ${key} 字段定义`);
    assert.equal(def.gateId, gateId);
    assert.equal(typeof def.path, 'string');
    assert.ok(def.path.length > 0);
  }
  assert.equal(M1_FORMAL_GATE_FIELDS.coldMountFrameMs.path, 'coldMount.frameMs');
  assert.equal(M1_FORMAL_GATE_FIELDS.hudL1KernelStep.path, 'hudL1.kernelStep');
  assert.equal(M1_FORMAL_GATE_FIELDS.hudL1MeasureText.path, 'hudL1.measureText');
  assert.equal(M1_FORMAL_GATE_FIELDS.hudL1SlotJsMs.path, 'hudL1.slotJsMs');
  assert.equal(M1_FORMAL_GATE_FIELDS.maxBoxDelta.path, 'box.maxBoxDelta');
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromePaint.path, 'vsChrome.paint');
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromeBlob.path, 'vsChrome.blob');
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromeInkMass.path, 'vsChrome.inkMass');
  assert.equal(M1_FORMAL_GATE_FIELDS.vsChromeInk.path, 'vsChrome.ink');
  assert.equal(M1_FORMAL_GATE_FIELDS.irVsOldDeltaGt4.path, 'irVsOld.deltaGt4');
  assert.equal(M1_FORMAL_GATE_FIELDS.irVsOldMaxDelta.path, 'irVsOld.maxDelta');
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawBattleNoBackdrop.path, 'glDraw.battleNoBackdrop');
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawBattleTwoBackdrops.path, 'glDraw.battleTwoBackdrops');
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawScrollPrebakedBackdrop.path, 'glDraw.scrollPrebakedBackdrop');
  assert.equal(M1_FORMAL_GATE_FIELDS.glDrawScrollLiveBackdrop.path, 'glDraw.scrollLiveBackdrop');
  assert.equal(M1_FORMAL_GATE_FIELDS.scrollDrawMsLiveBackdrop.path, 'scroll.liveBackdrop.drawMsMean');
  assert.equal(M1_FORMAL_GATE_FIELDS.scrollDrawMsPrebakedBackdrop.path, 'scroll.prebakedBackdrop.drawMsMean');

  const requiredVerified = [
    'schemaVersion',
    'kind',
    'milestone',
    'windowValid',
    'exclusiveWindow',
    'outerMeta',
    'outerMeta.drainTimedOut',
    'outerMeta.scriptExitCode',
    'outerMeta.lockCreatedByWrapper',
    'outerMeta.probes.preWindow',
    'outerMeta.probes.postWindow',
    'outerMeta.probes.preLock',
    'environment',
    'environment.chrome.version',
    'environment.gpu',
    'environment.dprs',
    'evidenceLayers',
    'evidenceLayers.measured',
    'evidenceLayers.estimatedOrInference',
    'evidenceLayers.unverified',
    'disclosure.dprReadback',
    'disclosure.tierCounts',
    'disclosure.golden.provenance',
    'disclosure.glCounting.threeExcluded',
    'coldMount.frameMs',
    'coldMount.rowT',
    'coldMount.wallToSettled',
    'coldMount.syncMs',
    'hudL1.kernelStep',
    'hudL1.measureText',
    'hudL1.slotJsMs',
    'box.maxBoxDelta',
    'box.rectDiffCount',
    'vsChrome.paint',
    'vsChrome.blob',
    'vsChrome.inkMass',
    'vsChrome.ink',
    'irVsOld.deltaGt4',
    'irVsOld.maxDelta',
    'glDraw.battleNoBackdrop',
    'glDraw.battleTwoBackdrops',
    'glDraw.scrollPrebakedBackdrop',
    'glDraw.scrollLiveBackdrop',
    'scroll.liveBackdrop.drawMsMean',
    'scroll.prebakedBackdrop.drawMsMean',
    'scroll.gpuMs',
    'scroll.frameIntervalP95',
  ];
  assert.ok(Array.isArray(M1_FORMAL_VERIFIED_FIELDS));
  for (const path of requiredVerified) {
    assert.ok(M1_FORMAL_VERIFIED_FIELDS.includes(path), `VERIFIED_FIELDS 缺少 ${path}`);
  }
});

test('evaluator: 全部阈值恰好等于硬门上限（含等号）仍通过', () => {
  const boundary = cloneReport((r) => {
    r.coldMount.frameMs = peakStats(20);
    r.hudL1.slotJsMs = slotJsStats(0.05, 0.05);
    r.box.maxBoxDelta = 0.5;
    r.vsChrome = { paint: 0.005, blob: 16, inkMass: 0.15, ink: 0.5 };
    r.irVsOld = { deltaGt4: 0, maxDelta: 2 };
    r.glDraw = {
      battleNoBackdrop: 40,
      battleTwoBackdrops: 120,
      scrollPrebakedBackdrop: 45,
      scrollLiveBackdrop: 100,
    };
    r.scroll.liveBackdrop.drawMsMean = 2.2;
    r.scroll.prebakedBackdrop.drawMsMean = 1.0;
  });
  const verdict = evaluateM1FormalGateReport(boundary);
  assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
  assert.equal(verdict.summary.passedCount, 17);
  assert.equal(gateById(verdict, M1_GATE_IDS.coldMountFrameMs).status, 'pass');
  assert.equal(gateById(verdict, M1_GATE_IDS.hudL1SlotJsMs).status, 'pass');
  assert.equal(gateById(verdict, M1_GATE_IDS.maxBoxDelta).status, 'pass');
});

test('evaluator: 单项超阈值矩阵（20 例）逐项判 fail 并拒绝正式通过', () => {
  const cases = [
    ['coldMount.frameMs', (r) => { r.coldMount.frameMs = peakStats(20.01); }, M1_GATE_IDS.coldMountFrameMs, 'threshold-exceeded'],
    ['hudL1.kernelStep', (r) => { r.hudL1.kernelStep = 1; }, M1_GATE_IDS.hudL1KernelStep, 'nonzero-count'],
    ['hudL1.measureText', (r) => { r.hudL1.measureText = 1; }, M1_GATE_IDS.hudL1MeasureText, 'nonzero-count'],
    ['hudL1.slotJsMs.median', (r) => { r.hudL1.slotJsMs = slotJsStats(0.0501, 0.06); }, M1_GATE_IDS.hudL1SlotJsMs, 'threshold-exceeded'],
    ['hudL1.slotJsMs.max', (r) => { r.hudL1.slotJsMs = slotJsStats(0.02, 0.0501); }, M1_GATE_IDS.hudL1SlotJsMs, 'threshold-exceeded'],
    ['box.maxBoxDelta', (r) => { r.box.maxBoxDelta = 0.5001; }, M1_GATE_IDS.maxBoxDelta, 'threshold-exceeded'],
    ['box.rectDiffCount', (r) => { r.box.rectDiffCount = 1; }, M1_GATE_IDS.maxBoxDelta, 'box-mismatch'],
    ['box.onlyReference', (r) => { r.box.onlyReference = 1; }, M1_GATE_IDS.maxBoxDelta, 'box-mismatch'],
    ['box.onlyAdapted', (r) => { r.box.onlyAdapted = 1; }, M1_GATE_IDS.maxBoxDelta, 'box-mismatch'],
    ['vsChrome.paint', (r) => { r.vsChrome.paint = 0.0051; }, M1_GATE_IDS.vsChromePaint, 'threshold-exceeded'],
    ['vsChrome.blob', (r) => { r.vsChrome.blob = 17; }, M1_GATE_IDS.vsChromeBlob, 'threshold-exceeded'],
    ['vsChrome.inkMass', (r) => { r.vsChrome.inkMass = 0.1501; }, M1_GATE_IDS.vsChromeInkMass, 'threshold-exceeded'],
    ['vsChrome.ink', (r) => { r.vsChrome.ink = 0.5001; }, M1_GATE_IDS.vsChromeInk, 'threshold-exceeded'],
    ['irVsOld.deltaGt4', (r) => { r.irVsOld.deltaGt4 = 1; }, M1_GATE_IDS.irVsOldDeltaGt4, 'nonzero-count'],
    ['irVsOld.maxDelta', (r) => { r.irVsOld.maxDelta = 3; }, M1_GATE_IDS.irVsOldMaxDelta, 'threshold-exceeded'],
    ['glDraw.battleNoBackdrop', (r) => { r.glDraw.battleNoBackdrop = 41; }, M1_GATE_IDS.glDrawBattleNoBackdrop, 'threshold-exceeded'],
    ['glDraw.battleTwoBackdrops', (r) => { r.glDraw.battleTwoBackdrops = 121; }, M1_GATE_IDS.glDrawBattleTwoBackdrops, 'threshold-exceeded'],
    ['glDraw.scrollPrebakedBackdrop', (r) => { r.glDraw.scrollPrebakedBackdrop = 46; }, M1_GATE_IDS.glDrawScrollPrebakedBackdrop, 'threshold-exceeded'],
    ['glDraw.scrollLiveBackdrop', (r) => { r.glDraw.scrollLiveBackdrop = 101; }, M1_GATE_IDS.glDrawScrollLiveBackdrop, 'threshold-exceeded'],
    ['scroll.liveBackdrop.drawMsMean', (r) => { r.scroll.liveBackdrop.drawMsMean = 2.21; }, M1_GATE_IDS.scrollDrawMsLiveBackdrop, 'threshold-exceeded'],
    ['scroll.prebakedBackdrop.drawMsMean', (r) => { r.scroll.prebakedBackdrop.drawMsMean = 1.01; }, M1_GATE_IDS.scrollDrawMsPrebakedBackdrop, 'threshold-exceeded'],
  ];
  for (const [label, mutate, gateId, expectedReason] of cases) {
    const verdict = evaluateM1FormalGateReport(cloneReport(mutate));
    assert.equal(verdict.schema.ok, true, `${label}: 数值类型合法应通过 schema`);
    assert.equal(verdict.formalPass, false, `${label}: 必须拒绝`);
    assert.equal(verdict.summary.overallPass, false, `${label}: gate 总体必须 fail`);
    assert.equal(verdict.summary.failedCount, 1, `${label}: 应恰好 1 门 fail，实际 ${verdict.summary.failedCount}`);
    const gate = gateById(verdict, gateId);
    assert.equal(gate.status, 'fail', `${label}: ${gateId} 应为 fail`);
    assert.equal(gate.reason, expectedReason, `${label}: ${gateId} reason`);
    assert.ok(rejectionCodes(verdict).includes('gate-failed'), `${label}: 拒绝原因应含 gate-failed`);
    const failedReason = verdict.rejectedReasons.find((r) => r.code === 'gate-failed');
    assert.ok(failedReason.failedGateIds.includes(gateId), `${label}: failedGateIds 应含 ${gateId}`);
  }
});

test('evaluator: 缺任一硬门字段/子字段由 schema 层拒绝（不得靠别名或默认值假绿）', () => {
  const paths = [
    'coldMount.frameMs',
    'coldMount.rowT',
    'coldMount.wallToSettled',
    'hudL1.kernelStep',
    'hudL1.measureText',
    'hudL1.slotJsMs',
    'hudL1.slotJsMs.max',
    'hudL1.slotJsMs.samples',
    'box.maxBoxDelta',
    'box.rectDiffCount',
    'box.onlyReference',
    'box.onlyAdapted',
    'vsChrome.paint',
    'vsChrome.blob',
    'vsChrome.inkMass',
    'vsChrome.ink',
    'irVsOld.deltaGt4',
    'irVsOld.maxDelta',
    'glDraw',
    'glDraw.battleNoBackdrop',
    'glDraw.battleTwoBackdrops',
    'glDraw.scrollPrebakedBackdrop',
    'glDraw.scrollLiveBackdrop',
    'scroll.liveBackdrop.drawMsMean',
    'scroll.prebakedBackdrop.drawMsMean',
    'scroll.gpuMs',
    'scroll.frameIntervalP95',
  ];
  for (const path of paths) {
    const report = cloneReport((r) => deletePath(r, path));
    const verdict = evaluateM1FormalGateReport(report);
    assert.equal(verdict.schema.ok, false, `${path}: schema 应拒绝`);
    assert.ok(verdict.schema.errors.some((e) => e.path === path), `${path}: schema 错误路径应为 ${path}`);
    assert.equal(verdict.formalPass, false, `${path}: formalPass 必须 false`);
    assert.ok(rejectionCodes(verdict).includes('schema-invalid'), `${path}: 拒绝原因应含 schema-invalid`);
  }

  // 用 evaluateM1Gates 的别名路径（顶层 frameMs / 顶层 kernelStep）绕开规范路径，schema 也必须拒绝
  const aliasOnly = cloneReport((r) => {
    delete r.coldMount.frameMs;
    r.frameMs = 10;
    delete r.glDraw;
    r.glDrawBattleNoBackdrop = 10;
  });
  const aliasVerdict = evaluateM1FormalGateReport(aliasOnly);
  assert.equal(aliasVerdict.formalPass, false);
  assert.equal(aliasVerdict.schema.ok, false);
  assert.ok(aliasVerdict.schema.errors.some((e) => e.path === 'coldMount.frameMs'));
  assert.ok(aliasVerdict.schema.errors.some((e) => e.path === 'glDraw'));
});

test('evaluator: 自报 windowValid=true 但缺少 outerMeta 必须拒绝（即使门引擎 self-declared 全绿）', () => {
  const report = cloneReport((r) => deletePath(r, 'outerMeta'));
  const verdict = evaluateM1FormalGateReport(report);
  assert.equal(verdict.schema.ok, false);
  assert.ok(verdict.schema.errors.some((e) => e.path === 'outerMeta'));
  assert.equal(verdict.window.source, 'self-declared');
  assert.equal(verdict.window.outerMetaPresent, false);
  assert.equal(verdict.summary.overallPass, true, '门引擎在 self-declared 口径下会全绿（证明 formal 层必须拦截）');
  assert.equal(verdict.formalPass, false);
  assert.equal(verdict.accepted, false);
  const codes = rejectionCodes(verdict);
  assert.ok(codes.includes('schema-invalid'));
  assert.ok(codes.includes('outer-meta-missing'));
  assert.ok(codes.includes('window-not-outer-meta-verified'));

  // 即使调用方在 options 里塞入有效 outerMeta，也不能绕过报告自带 outerMeta 的 schema 要求
  const opted = evaluateM1FormalGateReport(report, { outerMeta: makeValidOuterMeta() });
  assert.equal(opted.formalPass, false);
  assert.equal(opted.schema.ok, false);
  assert.equal(opted.window.source, 'self-declared');
  assert.ok(rejectionCodes(opted).includes('outer-meta-missing'));
});

test('evaluator: 自报窗口字段异形或 false（windowValid / exclusiveWindow）均拒绝', () => {
  const cases = [
    ['windowValid=false', (r) => { r.windowValid = false; }, 'windowValid'],
    ['windowValid="true"', (r) => { r.windowValid = 'true'; }, 'windowValid'],
    ['windowValid=1', (r) => { r.windowValid = 1; }, 'windowValid'],
    ['windowValid=null', (r) => { r.windowValid = null; }, 'windowValid'],
    ['exclusiveWindow=false', (r) => { r.exclusiveWindow = false; }, 'exclusiveWindow'],
    ['exclusiveWindow="true"', (r) => { r.exclusiveWindow = 'true'; }, 'exclusiveWindow'],
    ['outerMeta=null', (r) => { r.outerMeta = null; }, 'outerMeta'],
    ['outerMeta=[]', (r) => { r.outerMeta = []; }, 'outerMeta'],
    ['outerMeta 缺 lockCreatedByWrapper', (r) => deletePath(r, 'outerMeta.lockCreatedByWrapper'), 'outerMeta.lockCreatedByWrapper'],
  ];
  for (const [label, mutate, expectedPath] of cases) {
    const verdict = evaluateM1FormalGateReport(cloneReport(mutate));
    assert.equal(verdict.schema.ok, false, label);
    assert.ok(verdict.schema.errors.some((e) => e.path === expectedPath), `${label} 错误路径 ${expectedPath}`);
    assert.equal(verdict.formalPass, false, label);
    assert.ok(rejectionCodes(verdict).includes('schema-invalid'), label);
    if (expectedPath === 'exclusiveWindow') {
      assert.equal(verdict.window.exclusiveWindow, false, `${label} 独占窗必须无效`);
      assert.ok(rejectionCodes(verdict).includes('exclusive-window-unverified'), label);
    } else {
      assert.equal(verdict.window.windowValid, false, `${label} 窗口必须无效`);
    }
  }
});

test('evaluator: outerMeta 单缺陷注入矩阵（类型全合法，自报 true）全部被窗口复核拦截', () => {
  const cases = [
    ['drainTimedOut=true', (r) => { r.outerMeta.drainTimedOut = true; }, 'drainTimedOutFalse'],
    ['slotsBeforeLock=1', (r) => { r.outerMeta.slotsBeforeLock = 1; }, 'slotsBeforeLockZero'],
    ['preSlotsBeforeLock=1', (r) => { r.outerMeta.preSlotsBeforeLock = 1; }, 'preSlotsBeforeLockZero'],
    ['preChromeCount=1', (r) => { r.outerMeta.preChromeCount = 1; }, 'preChromeCountZero'],
    ['postChromeCount=1', (r) => { r.outerMeta.postChromeCount = 1; }, 'postChromeCountZero'],
    ['foreignChromeMax=1', (r) => { r.outerMeta.foreignChromeMax = 1; }, 'foreignChromeMaxZero'],
    ['lockCreatedByWrapper=false', (r) => { r.outerMeta.lockCreatedByWrapper = false; }, 'lockCreatedByWrapper'],
    ['lockHeldThroughout=false', (r) => { r.outerMeta.lockHeldThroughout = false; }, 'lockHeldThroughout'],
    ['lockMissingDuringRunCount=1', (r) => { r.outerMeta.lockMissingDuringRunCount = 1; }, 'lockMissingDuringRunCountZero'],
    ['lockReleased=false', (r) => { r.outerMeta.lockReleased = false; }, 'lockReleased'],
    ['lockExistsAfterRelease=true', (r) => { r.outerMeta.lockExistsAfterRelease = true; }, 'lockExistsAfterReleaseFalse'],
    ['scriptExitCode=1', (r) => { r.outerMeta.scriptExitCode = 1; }, 'scriptExitCodeZero'],
    ['pageErrorsTotal=1', (r) => { r.outerMeta.pageErrorsTotal = 1; }, 'pageErrorsTotalZero'],
    ['contextsOpenAtEnd=1', (r) => { r.outerMeta.contextsOpenAtEnd = 1; }, 'contextsClosedCleanly'],
    ['openContextsAfterClose=1', (r) => { r.outerMeta.openContextsAfterClose = 1; }, 'contextsClosedCleanly'],
    ['contextLeakMax=1', (r) => { r.outerMeta.contextLeakMax = 1; }, 'contextsClosedCleanly'],
    ['contextTrackingValid=false', (r) => { r.outerMeta.contextTrackingValid = false; }, 'contextsClosedCleanly'],
    ['functionalPass=false', (r) => { r.outerMeta.functionalPass = false; }, 'functionalPass'],
    ['probesPass=false', (r) => { r.outerMeta.probesPass = false; }, 'probesPass'],
    ['preWindow ratio 漂移', (r) => { r.outerMeta.probes.preWindow.ratioValues = [1.0, 1.3]; }, 'preWindowProbeWithin25Pct'],
    ['preWindow pass=false', (r) => { r.outerMeta.probes.preWindow.pass = false; }, 'preWindowProbeWithin25Pct'],
    ['postWindow ratio 漂移', (r) => { r.outerMeta.probes.postWindow.ratioValues = [0.7, 1.0]; }, 'postWindowProbeWithin25Pct'],
    ['postWindow pass=false', (r) => { r.outerMeta.probes.postWindow.pass = false; }, 'postWindowProbeWithin25Pct'],
    ['preLock maxDeviationPct=30', (r) => { r.outerMeta.probes.preLock.maxDeviationPct = 30; }, 'preLockProbeWithinThreshold'],
    ['preLock ratio 漂移', (r) => { r.outerMeta.probes.preLock.ratioValues = [1.3]; }, 'preLockProbeWithinThreshold'],
    ['inLockPostDriftRatio=1.3', (r) => { r.outerMeta.inLockPostDriftRatio = 1.3; }, 'postDriftWithinThreshold'],
    ['outerPostDriftRatio=0.7', (r) => { r.outerMeta.outerPostDriftRatio = 0.7; }, 'postDriftWithinThreshold'],
    ['maxLoadPctObserved=60', (r) => { r.outerMeta.maxLoadPctObserved = 60; }, 'allLoadsOk'],
    ['allLoadsOk=false', (r) => { r.outerMeta.allLoadsOk = false; }, 'allLoadsOk'],
    ['sampleCounts cold-deck=4', (r) => { r.outerMeta.sampleCounts['cold-deck'] = 4; }, 'sampleCountsMeetMinimum'],
    ['sampleCounts steady-battle=8', (r) => { r.outerMeta.sampleCounts['steady-battle'] = 8; }, 'sampleCountsMeetMinimum'],
  ];
  for (const [label, mutate, expectedCheck] of cases) {
    const verdict = evaluateM1FormalGateReport(cloneReport(mutate));
    assert.equal(verdict.schema.ok, true, `${label}: 类型合法应通过 schema`);
    assert.equal(verdict.formalPass, false, `${label}: 必须拒绝`);
    assert.equal(verdict.window.windowValid, false, `${label}: 窗口应无效`);
    assert.equal(verdict.window.source, 'outerMeta-verified', label);
    assert.equal(verdict.window.conflict, true, `${label}: 自报 true 与 outerMeta 冲突`);
    assert.ok(verdict.window.failedChecks.includes(expectedCheck), `${label}: failedChecks 应含 ${expectedCheck}，实际 ${verdict.window.failedChecks.join(',')}`);
    const codes = rejectionCodes(verdict);
    assert.ok(codes.includes('window-invalid'), `${label}: 应含 window-invalid`);
    assert.ok(codes.includes('self-reported-window-conflict'), `${label}: 应含 self-reported-window-conflict`);
    assert.equal(verdict.summary.overallPass, false, label);
    for (const gateId of TIMING_GATE_IDS) {
      const gate = gateById(verdict, gateId);
      assert.equal(gate.status, 'not-measured', `${label}: 计时门 ${gateId} 应 not-measured`);
      assert.equal(gate.reason, 'unverified-window', label);
    }
  }
});

test('evaluator: 证据分层/披露字段缺失或造假由 schema 层拒绝（门引擎虽全绿但 formal 必须 false）', () => {
  const cases = [
    ['evidenceLayers 缺失', (r) => deletePath(r, 'evidenceLayers'), 'evidenceLayers'],
    ['measured 为空', (r) => { r.evidenceLayers.measured = []; }, 'evidenceLayers.measured'],
    ['unverified 非数组', (r) => { r.evidenceLayers.unverified = 'none'; }, 'evidenceLayers.unverified'],
    ['golden 非原版 Chrome', (r) => { r.disclosure.golden.provenance = 'typora'; }, 'disclosure.golden.provenance'],
    ['GL 未剔除 Three', (r) => { r.disclosure.glCounting.threeExcluded = false; }, 'disclosure.glCounting.threeExcluded'],
    ['缺 GL 归属方法', (r) => deletePath(r, 'disclosure.glCounting.method'), 'disclosure.glCounting.method'],
    ['缺 DPR2 回读', (r) => deletePath(r, 'disclosure.dprReadback.2'), 'disclosure.dprReadback.2'],
    ['DPR2 回读值造假', (r) => { r.disclosure.dprReadback[2].devicePixelRatio = 1; }, 'disclosure.dprReadback.2.devicePixelRatio'],
    ['tierCounts 缺 pinnedL3', (r) => deletePath(r, 'disclosure.tierCounts.pinnedL3'), 'disclosure.tierCounts.pinnedL3'],
    ['缺 row.t', (r) => deletePath(r, 'coldMount.rowT'), 'coldMount.rowT'],
    ['缺 wallToSettled', (r) => deletePath(r, 'coldMount.wallToSettled'), 'coldMount.wallToSettled'],
    ['缺 syncMs', (r) => deletePath(r, 'coldMount.syncMs'), 'coldMount.syncMs'],
    ['缺 gpuMs', (r) => deletePath(r, 'scroll.gpuMs'), 'scroll.gpuMs'],
    ['缺 frameIntervalP95', (r) => deletePath(r, 'scroll.frameIntervalP95'), 'scroll.frameIntervalP95'],
    ['仅测 DPR1', (r) => { r.environment.dprs = [1]; }, 'environment.dprs'],
    ['缺 chrome 版本', (r) => deletePath(r, 'environment.chrome.version'), 'environment.chrome.version'],
  ];
  for (const [label, mutate, expectedPath] of cases) {
    const verdict = evaluateM1FormalGateReport(cloneReport(mutate));
    assert.equal(verdict.summary.overallPass, true, `${label}: 门引擎本身应仍为全绿`);
    assert.equal(verdict.schema.ok, false, `${label}: schema 应拒绝`);
    assert.ok(verdict.schema.errors.some((e) => e.path === expectedPath), `${label}: 错误路径 ${expectedPath}`);
    assert.equal(verdict.formalPass, false, `${label}: formal 必须 false`);
    assert.ok(rejectionCodes(verdict).includes('schema-invalid'), label);
  }
});

test('evaluator: 不可通过 options.thresholds / options.outerMeta / requireExclusiveWindow 放宽硬门', () => {
  const report = cloneReport((r) => {
    r.coldMount.frameMs = peakStats(20.01);
    r.vsChrome.ink = 0.9;
  });
  const verdict = evaluateM1FormalGateReport(report, {
    thresholds: { frameMs: 1000, coldMountFrameMs: 1000, vsChrome: { ink: 10, inkMax: 10 } },
    outerMeta: makeValidOuterMeta(),
    requireExclusiveWindow: false,
  });
  assert.equal(verdict.formalPass, false);
  assert.equal(verdict.thresholds.coldMountFrameMs, 20);
  assert.equal(verdict.thresholds.frameMs, 20);
  assert.equal(verdict.thresholds.vsChrome.ink, 0.5);
  assert.equal(gateById(verdict, M1_GATE_IDS.coldMountFrameMs).status, 'fail');
  assert.equal(gateById(verdict, M1_GATE_IDS.vsChromeInk).status, 'fail');
  assert.deepEqual(verdict.thresholds, M1_THRESHOLDS);
});

test('evaluator: 假统计对象（summary 与 samples/count 矛盾）被门引擎拒绝', () => {
  const fakePeak = cloneReport((r) => { r.coldMount.frameMs = { max: 10, samples: [15, 25] }; });
  const peakVerdict = evaluateM1FormalGateReport(fakePeak);
  assert.equal(peakVerdict.schema.ok, true, '类型合法应通过 schema');
  assert.equal(peakVerdict.formalPass, false);
  assert.equal(gateById(peakVerdict, M1_GATE_IDS.coldMountFrameMs).status, 'fail');
  assert.equal(gateById(peakVerdict, M1_GATE_IDS.coldMountFrameMs).reason, 'invalid-samples');

  const fakeSlot = cloneReport((r) => {
    r.hudL1.slotJsMs = { median: 0.01, max: 0.02, samples: [0.01, 0.01, 0.02], count: 5 };
  });
  const slotVerdict = evaluateM1FormalGateReport(fakeSlot);
  assert.equal(slotVerdict.schema.ok, true);
  assert.equal(slotVerdict.formalPass, false);
  assert.equal(gateById(slotVerdict, M1_GATE_IDS.hudL1SlotJsMs).status, 'fail');
  assert.equal(gateById(slotVerdict, M1_GATE_IDS.hudL1SlotJsMs).reason, 'invalid-samples');
});

test('evaluator: 评估过程不修改输入报告（含深冻结对象）', () => {
  const report = deepFreeze(makeGoodReport());
  const snapshot = JSON.stringify(report);
  let verdict;
  assert.doesNotThrow(() => { verdict = evaluateM1FormalGateReport(report); });
  assert.equal(verdict.formalPass, true);
  assert.equal(JSON.stringify(report), snapshot);
});

test('evaluator: 已落盘 batch 原型与 mountir 报告被正式评估器拒绝（不假绿）', () => {
  const batch = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/m1/batch-prototype.json`, 'utf8'));
  const batchVerdict = evaluateM1FormalGateReport(batch);
  assert.equal(batchVerdict.formalPass, false);
  assert.equal(batchVerdict.accepted, false);
  assert.equal(batchVerdict.schema.ok, false);
  assert.ok(rejectionCodes(batchVerdict).includes('schema-invalid'));
  assert.equal(batchVerdict.summary.overallPass, false);

  const mountir = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/mountir/mountir-results.json`, 'utf8'));
  const mountirVerdict = evaluateM1FormalGateReport(mountir);
  assert.equal(mountirVerdict.formalPass, false);
  assert.equal(mountirVerdict.schema.ok, false);
  assert.ok(rejectionCodes(mountirVerdict).includes('schema-invalid'));
});

test('evaluator: renderM1FormalVerdictMarkdown 输出 PASS/REJECT、门表与拒绝原因', () => {
  const goodVerdict = evaluateM1FormalGateReport(makeGoodReport());
  const goodMd = renderM1FormalVerdictMarkdown(goodVerdict);
  assert.equal(typeof goodMd, 'string');
  assert.ok(goodMd.includes('PASS'), 'good markdown 应标明 PASS');
  assert.ok(goodMd.includes('audit-m1-formal-gate-report/1'));
  assert.ok(goodMd.includes('cold-mount-frame-ms'));
  assert.ok(goodMd.includes('gl-draw-scroll-live-backdrop'));
  assert.ok(!goodMd.includes('REJECT'));

  const badVerdict = evaluateM1FormalGateReport(cloneReport((r) => { r.vsChrome.ink = 0.9; }));
  const badMd = renderM1FormalVerdictMarkdown(badVerdict);
  assert.ok(badMd.includes('REJECT'), 'bad markdown 应标明 REJECT');
  assert.ok(badMd.includes('vs-chrome-ink'));
  assert.ok(badMd.includes('gate-failed'));

  const schemaBadVerdict = evaluateM1FormalGateReport(cloneReport((r) => deletePath(r, 'evidenceLayers')));
  const schemaBadMd = renderM1FormalVerdictMarkdown(schemaBadVerdict);
  assert.ok(schemaBadMd.includes('REJECT'));
  assert.ok(schemaBadMd.includes('schema-invalid'));
  assert.doesNotThrow(() => renderM1FormalVerdictMarkdown(null));
});
