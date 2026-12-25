import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  M1_FORMAL_SCHEMA_VERSION,
  M1_FORMAL_REPORT_KIND,
  M1_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M1_FORMAL_EVIDENCE_LAYER_KEYS,
  validateM1ReportSchema,
} from '../../tools/m1/formal-gate-schema.mjs';
import {
  makeGoodReport,
  makeValidOuterMeta,
  cloneReport,
  setPath,
  deletePath,
} from './helpers.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));

function errorsOf(result) {
  assert.ok(Array.isArray(result.errors), 'schema result exposes errors array');
  return result.errors;
}

function assertRejected(result, path, label = '') {
  assert.equal(result.ok, false, `${label} schema 必须拒绝`);
  const errors = errorsOf(result);
  assert.ok(errors.length > 0, `${label} 必须有错误条目`);
  if (path) {
    assert.ok(
      errors.some((e) => e.path === path),
      `${label} 应报告路径 ${path}，实际 ${JSON.stringify(errors.map((e) => e.path))}`,
    );
  }
}

function assertHasPath(result, path, label = '') {
  assert.equal(result.ok, false, `${label} schema 必须拒绝`);
  assert.ok(
    errorsOf(result).some((e) => e.path === path),
    `${label} 应报告路径 ${path}，实际 ${JSON.stringify(errorsOf(result).map((e) => e.path))}`,
  );
}

test('schema: 合成 good 报告通过校验且返回稳定字段', () => {
  const report = makeGoodReport();
  const result = validateM1ReportSchema(report);
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.errorCount, 0);
  assert.deepEqual(result.errors, []);
  assert.equal(result.schemaVersion, M1_FORMAL_SCHEMA_VERSION);
  assert.equal(M1_FORMAL_SCHEMA_VERSION, 'audit-m1-formal-gate-report/1');
  assert.equal(M1_FORMAL_REPORT_KIND, 'audit-m1-formal-gate-report');
  assert.deepEqual([...M1_FORMAL_EVIDENCE_LAYER_KEYS], ['measured', 'estimatedOrInference', 'unverified']);
  assert.ok(Array.isArray(M1_FORMAL_REQUIRED_OUTER_META_FIELDS));
  assert.ok(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.includes('lockCreatedByWrapper'));
  assert.ok(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.includes('scriptExitCode'));
});

test('schema: 缺任一顶层必需段/字段均以 missing-field 拒绝', () => {
  const topLevel = [
    'schemaVersion',
    'kind',
    'milestone',
    'generatedAt',
    'windowValid',
    'exclusiveWindow',
    'outerMeta',
    'environment',
    'evidenceLayers',
    'disclosure',
    'coldMount',
    'hudL1',
    'box',
    'vsChrome',
    'irVsOld',
    'glDraw',
    'scroll',
  ];
  for (const key of topLevel) {
    const report = cloneReport((r) => deletePath(r, key));
    const result = validateM1ReportSchema(report);
    assertHasPath(result, key, `删除 ${key}`);
    const err = result.errors.find((e) => e.path === key);
    assert.equal(err.code, 'missing-field', `删除 ${key} 应为 missing-field，实际 ${err.code}`);
  }
});

test('schema: 报告身份字段拒绝非 M1 正式报告（版本/kind/milestone/generatedAt）', () => {
  const cases = [
    ['schemaVersion', 1, 'audit-batch-prototype-report 旧报告版本'],
    ['schemaVersion', 'audit-m1-formal-gate-report/2', '未知版本'],
    ['kind', 'audit-batch-prototype-report', 'batch 原型报告 kind'],
    ['kind', '', '空 kind'],
    ['milestone', 'M2', '错误里程碑'],
    ['generatedAt', '', '空生成时间'],
    ['generatedAt', 'not-a-date', '不可解析时间'],
  ];
  for (const [path, value, label] of cases) {
    const report = cloneReport((r) => setPath(r, path, value));
    const result = validateM1ReportSchema(report);
    assertRejected(result, path, label);
  }
});

test('schema: windowValid/exclusiveWindow 必须是严格布尔 true（拒绝 false/字符串/1/null）', () => {
  for (const field of ['windowValid', 'exclusiveWindow']) {
    for (const value of [false, 'true', 1, 0, null, undefined, {}]) {
      const report = cloneReport((r) => {
        if (value === undefined) delete r[field];
        else r[field] = value;
      });
      const result = validateM1ReportSchema(report);
      assertHasPath(result, field, `${field}=${JSON.stringify(value)}`);
    }
  }
});

test('schema: 硬门指标字段拒绝字符串/NaN/Infinity/负数/非整数/缺子字段', () => {
  const mutations = [
    ['coldMount.frameMs', '18'],
    ['coldMount.frameMs', -1],
    ['coldMount.frameMs', Number.NaN],
    ['coldMount.frameMs', Number.POSITIVE_INFINITY],
    ['coldMount.frameMs.max', { samples: [1, 2] }],
    ['coldMount.frameMs.max', { max: '18', samples: [18] }],
    ['coldMount.rowT', -0.1],
    ['coldMount.wallToSettled', '45'],
    ['coldMount.syncMs', Number.NaN],

    ['hudL1.kernelStep', '0'],
    ['hudL1.kernelStep', 0.5],
    ['hudL1.kernelStep', -1],
    ['hudL1.measureText', 0.1],
    ['hudL1.measureText', Number.POSITIVE_INFINITY],
    ['hudL1.slotJsMs.samples', { median: 0.01, max: 0.02 }],
    ['hudL1.slotJsMs.samples', []],
    ['hudL1.slotJsMs.samples', [0.01, '0.02']],
    ['hudL1.slotJsMs.median', -0.01],

    ['box.maxBoxDelta', Number.NaN],
    ['box.rectDiffCount', -1],
    ['box.rectDiffCount', 0.5],
    ['box.onlyReference', '0'],
    ['box.onlyAdapted', undefined],

    ['vsChrome.paint', -0.001],
    ['vsChrome.paint', '0.001'],
    ['vsChrome.blob', 16.5],
    ['vsChrome.blob', Number.POSITIVE_INFINITY],
    ['vsChrome.inkMass', undefined],
    ['vsChrome.ink', '0.1'],

    ['irVsOld.deltaGt4', 0.5],
    ['irVsOld.deltaGt4', '0'],
    ['irVsOld.maxDelta', -1],

    ['glDraw.battleNoBackdrop', '40'],
    ['glDraw.battleTwoBackdrops', -5],
    ['glDraw.scrollPrebakedBackdrop', Number.NaN],
    ['glDraw.scrollLiveBackdrop', undefined],

    ['scroll.liveBackdrop.drawMsMean', '2.2'],
    ['scroll.prebakedBackdrop.drawMsMean', -0.2],
    ['scroll.gpuMs', undefined],
    ['scroll.frameIntervalP95', '20.1'],
  ];
  for (const [path, value] of mutations) {
    const report = cloneReport((r) => {
      if (value === undefined) deletePath(r, path);
      else setPath(r, path, value);
    });
    const result = validateM1ReportSchema(report);
    assertHasPath(result, path, `${path}=${String(value)}`);
  }
});

test('schema: 必需门子字段逐项缺失均被拒绝', () => {
  const gatePaths = [
    'coldMount.frameMs',
    'hudL1.kernelStep',
    'hudL1.measureText',
    'hudL1.slotJsMs.median',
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
    'glDraw.battleNoBackdrop',
    'glDraw.battleTwoBackdrops',
    'glDraw.scrollPrebakedBackdrop',
    'glDraw.scrollLiveBackdrop',
    'scroll.liveBackdrop.drawMsMean',
    'scroll.prebakedBackdrop.drawMsMean',
  ];
  for (const path of gatePaths) {
    const report = cloneReport((r) => deletePath(r, path));
    const result = validateM1ReportSchema(report);
    assertHasPath(result, path, `删除 ${path}`);
    const err = result.errors.find((e) => e.path === path);
    assert.equal(err.code, 'missing-field', `删除 ${path} 应为 missing-field，实际 ${err.code}`);
  }
});

test('schema: 证据分层 evidenceLayers 三档必须为字符串数组且 measured 非空', () => {
  for (const key of ['measured', 'estimatedOrInference', 'unverified']) {
    const report = cloneReport((r) => deletePath(r, `evidenceLayers.${key}`));
    assertHasPath(validateM1ReportSchema(report), `evidenceLayers.${key}`, `删除 ${key}`);
  }
  const badLayers = [
    ['evidenceLayers', []],
    ['evidenceLayers', null],
    ['evidenceLayers.measured', 'measured'],
    ['evidenceLayers.measured', []],
    ['evidenceLayers.unverified', 'none'],
    ['evidenceLayers.estimatedOrInference', [1, 2]],
    ['evidenceLayers.unverified', ['ok', '']],
  ];
  for (const [path, value] of badLayers) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
  const emptyUnverified = cloneReport((r) => { r.evidenceLayers.unverified = []; r.evidenceLayers.estimatedOrInference = []; });
  assert.equal(validateM1ReportSchema(emptyUnverified).ok, true, '未验证档可为空数组，但 measured 必须非空');
});

test('schema: disclosure 强制 DPR 双测回读、golden 原版 Chrome 溯源、GL 剔除 Three、tierCounts', () => {
  const deleteCases = [
    'disclosure.dprReadback.1',
    'disclosure.dprReadback.2',
    'disclosure.golden',
    'disclosure.golden.provenance',
    'disclosure.glCounting',
    'disclosure.glCounting.source',
    'disclosure.glCounting.threeExcluded',
    'disclosure.glCounting.method',
    'disclosure.tierCounts',
    'disclosure.tierCounts.slotPatch',
    'disclosure.tierCounts.componentLocal',
    'disclosure.tierCounts.domFallback',
    'disclosure.tierCounts.pinnedL3',
  ];
  for (const path of deleteCases) {
    const report = cloneReport((r) => deletePath(r, path));
    assertHasPath(validateM1ReportSchema(report), path, `删除 ${path}`);
  }
  const badValues = [
    ['disclosure.dprReadback.2.devicePixelRatio', 1],
    ['disclosure.dprReadback.1.devicePixelRatio', '1'],
    ['disclosure.dprReadback.2.renderScale', 0],
    ['disclosure.dprReadback.2.renderScale', '2'],
    ['disclosure.dprReadback', []],
    ['disclosure.golden.provenance', 'typora'],
    ['disclosure.golden.provenance', ''],
    ['disclosure.glCounting.threeExcluded', false],
    ['disclosure.glCounting.threeExcluded', 'true'],
    ['disclosure.glCounting.source', ''],
    ['disclosure.glCounting.method', ''],
    ['disclosure.tierCounts.domFallback', -1],
    ['disclosure.tierCounts.pinnedL3', 0.5],
    ['disclosure.tierCounts.pinnedL3', '0'],
  ];
  for (const [path, value] of badValues) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
});

test('schema: environment 强制 chrome/gpu/viewport 与 DPR=1/2 双测声明', () => {
  const deleteCases = [
    'environment.chrome',
    'environment.chrome.version',
    'environment.gpu',
    'environment.viewport',
    'environment.viewport.width',
    'environment.viewport.height',
    'environment.dprs',
  ];
  for (const path of deleteCases) {
    const report = cloneReport((r) => deletePath(r, path));
    assertHasPath(validateM1ReportSchema(report), path, `删除 ${path}`);
  }
  const badValues = [
    ['environment.chrome.version', ''],
    ['environment.gpu', { vendor: 'x' }],
    ['environment.gpu', { renderer: '', unmaskedRenderer: '' }],
    ['environment.viewport.width', 0],
    ['environment.viewport.height', -844],
    ['environment.dprs', [1]],
    ['environment.dprs', [2, 2]],
    ['environment.dprs', '1,2'],
  ];
  for (const [path, value] of badValues) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
  const rendererOnly = cloneReport((r) => { r.environment.gpu = { renderer: 'ANGLE (AMD)' }; });
  assert.equal(validateM1ReportSchema(rendererOnly).ok, true, '仅 renderer 也可作为 GPU 指纹');
});

test('schema: outerMeta 清洁窗原始字段逐项必需', () => {
  const required = [
    'drainTimedOut',
    'slotsBeforeLock',
    'preSlotsBeforeLock',
    'preChromeCount',
    'postChromeCount',
    'foreignChromeMax',
    'lockCreatedByWrapper',
    'lockHeldThroughout',
    'lockMissingDuringRunCount',
    'lockReleased',
    'lockExistsAfterRelease',
    'scriptExitCode',
    'pageErrorsTotal',
    'contextsOpenAtEnd',
    'openContextsAfterClose',
    'contextLeakMax',
    'contextTrackingValid',
    'probesPass',
    'allLoadsOk',
    'maxLoadPctObserved',
    'functionalPass',
    'sampleCounts',
    'probes',
  ];
  for (const key of required) {
    const report = cloneReport((r) => deletePath(r, `outerMeta.${key}`));
    assertHasPath(validateM1ReportSchema(report), `outerMeta.${key}`, `删除 outerMeta.${key}`);
    assert.ok(M1_FORMAL_REQUIRED_OUTER_META_FIELDS.includes(key), `${key} 应列入导出必需字段`);
  }
});

test('schema: outerMeta 探针/样本计数/drift/context 子结构缺失或类型错误均拒绝', () => {
  const deleteCases = [
    'outerMeta.probes.preWindow',
    'outerMeta.probes.postWindow',
    'outerMeta.probes.preWindow.ratioValues',
    'outerMeta.probes.postWindow.pass',
    'outerMeta.probes.preLock',
    'outerMeta.probes.preLock.maxDeviationPct',
    'outerMeta.sampleCounts.cold-deck',
    'outerMeta.sampleCounts.cold-battle',
    'outerMeta.sampleCounts.steady-deck',
    'outerMeta.sampleCounts.steady-battle',
  ];
  for (const path of deleteCases) {
    const report = cloneReport((r) => deletePath(r, path));
    assertHasPath(validateM1ReportSchema(report), path, `删除 ${path}`);
  }
  const badValues = [
    ['outerMeta.preChromeCount', '0'],
    ['outerMeta.lockCreatedByWrapper', 'yes'],
    ['outerMeta.probes.preWindow.ratioValues', []],
    ['outerMeta.probes.postWindow.ratioValues', [1.0, '1.1']],
    ['outerMeta.probes.preLock.maxDeviationPct', '6.2'],
    ['outerMeta.probes.preLock.ratioValues', []],
    ['outerMeta.sampleCounts.cold-deck', '16'],
    ['outerMeta.sampleCounts.cold-deck', 16.5],
    ['outerMeta.maxLoadPctObserved', '8.5'],
    ['outerMeta.inLockPostDriftRatio', '1.05'],
  ];
  for (const [path, value] of badValues) {
    const report = cloneReport((r) => setPath(r, path, value));
    assertHasPath(validateM1ReportSchema(report), path, `${path}=${JSON.stringify(value)}`);
  }
  // 允许用 postDriftRatio 代替 inLock/outer 两字段，也允许 lockHeldThroughoutOuterRun 别名
  const aliasMeta = cloneReport((r) => {
    delete r.outerMeta.inLockPostDriftRatio;
    delete r.outerMeta.outerPostDriftRatio;
    delete r.outerMeta.lockHeldThroughout;
    r.outerMeta.lockHeldThroughoutOuterRun = true;
  });
  delete aliasMeta.outerMeta.postDriftRatio;
  assertHasPath(validateM1ReportSchema(aliasMeta), 'outerMeta.inLockPostDriftRatio', '缺少全部 drift 字段');
  const aliasMetaOk = cloneReport((r) => {
    delete r.outerMeta.inLockPostDriftRatio;
    delete r.outerMeta.outerPostDriftRatio;
    delete r.outerMeta.lockHeldThroughout;
    r.outerMeta.lockHeldThroughoutOuterRun = true;
  });
  assert.equal(validateM1ReportSchema(aliasMetaOk).ok, true, 'postDriftRatio + lockHeldThroughoutOuterRun 结构合法');
});

test('schema: 非对象、数组与抛错 getter 报告安全拒绝且不抛异常', () => {
  for (const bad of [null, undefined, [], 'report', 42, true]) {
    const result = validateM1ReportSchema(bad);
    assert.equal(result.ok, false);
    assert.equal(result.errorCount > 0, true);
    assert.equal(result.errors[0].code, 'invalid-report');
  }
  const hostile = makeGoodReport();
  Object.defineProperty(hostile, 'windowValid', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  let result;
  assert.doesNotThrow(() => { result = validateM1ReportSchema(hostile); });
  assert.equal(result.ok, false);
  assertHasPath(result, 'windowValid', 'getter 抛错');
  const nestedHostile = makeGoodReport();
  Object.defineProperty(nestedHostile.vsChrome, 'ink', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boom'); },
  });
  assert.doesNotThrow(() => { result = validateM1ReportSchema(nestedHostile); });
  assert.equal(result.ok, false);
  assertHasPath(result, 'vsChrome.ink', '嵌套 getter 抛错');
  const proxyHostile = makeGoodReport();
  proxyHostile.evidenceLayers.measured = new Proxy([], {
    get(target, prop) {
      if (prop === 'length') throw new Error('boom');
      return Reflect.get(target, prop);
    },
  });
  assert.doesNotThrow(() => { result = validateM1ReportSchema(proxyHostile); });
  assert.equal(result.ok, false);
  assertHasPath(result, 'evidenceLayers.measured', '抛错数组 length');
});

test('schema: 已落盘非正式报告（batch 原型 / mountir 参考结果）被拒绝', () => {
  const batchRaw = fs.readFileSync(`${AUDIT_DIR}/reports/m1/batch-prototype.json`, 'utf8');
  const batch = JSON.parse(batchRaw);
  const batchResult = validateM1ReportSchema(batch);
  assert.equal(batchResult.ok, false);
  assert.ok(batchResult.errors.some((e) => e.path === 'schemaVersion' || e.path === 'kind'));
  assert.ok(batchResult.errors.some((e) => e.path === 'outerMeta'));
  assert.ok(batchResult.errors.some((e) => e.path === 'windowValid'));

  const mountir = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/mountir/mountir-results.json`, 'utf8'));
  const mountirResult = validateM1ReportSchema(mountir);
  assert.equal(mountirResult.ok, false);
  assert.ok(mountirResult.errors.some((e) => e.path === 'outerMeta'));
});
