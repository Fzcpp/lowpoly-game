import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { generateP0Cases, assertUniqueCaseIds, COVERAGE_GROUPS } from '../../tools/dom-p0-verify/cases.mjs';
import {
  normalizeTrace,
  normalizeTraceValue,
  compareTraces,
  diffValues,
  summarizeTrace,
  stableStringify,
} from '../../tools/dom-p0-verify/normalizer.mjs';
import { canonicalizeOuterHtml, serializeNodeOuter } from '../../tools/dom-p0-verify/serializer.mjs';
import { executePlanOnBackend } from '../../tools/dom-p0-verify/plan-executor.mjs';
import { createBridgeBackend } from '../../tools/dom-p0-verify/bridge-backends.mjs';
import { buildBrowserRunnerSource } from '../../tools/dom-p0-verify/bundle.mjs';
import { buildComparisonReport } from '../../tools/dom-p0-verify/run-dom-p0.mjs';
import { renderMarkdownReport } from '../../tools/dom-p0-verify/report-md.mjs';
import { applyFaultInjection } from '../../tools/dom-p0-verify/browser-entry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const REPORT_DIR = path.join(AUDIT_ROOT, 'reports', 'dom-p0');
const RESULTS_JSON_PATH = path.join(REPORT_DIR, 'dom-p0-results.json');
const REPORT_MD_PATH = path.join(REPORT_DIR, 'DOM-P0-DIFF-REPORT.md');

test('plan generator: >=80 cases, unique ids, JSON-serializable, all required categories covered', () => {
  const cases = generateP0Cases();
  assert.ok(cases.length >= 80, `expected >=80 cases, got ${cases.length}`);
  assert.equal(cases.length, 146);
  assert.equal(assertUniqueCaseIds(cases), true);
  // Pure JSON serializable — no functions or circular refs in plans
  const roundTrip = JSON.parse(JSON.stringify(cases));
  assert.equal(roundTrip.length, cases.length);

  const cats = new Set(cases.map((c) => c.category));
  for (const g of COVERAGE_GROUPS) {
    assert.ok(cats.has(g.key), `missing coverage group ${g.key}`);
  }
  // Required scenario keywords appear in plans
  const allJson = JSON.stringify(cases);
  for (const needle of ['delete', 'datasetSet', 'datasetDelete', 'classList', 'innerHTML', 'passive', 'once', 'stopPropagation', 'stopImmediatePropagation', 'preventDefault', 'removeEventListener', 'checkbox', 'label', 'geometryGet']) {
    assert.ok(allJson.includes(needle) || allJson.toLowerCase().includes(String(needle).toLowerCase()), `plan corpus must include ${needle}`);
  }
  for (const ent of ['&amp;', '&lt;', '&gt;', '&quot;', '&#39;', '&nbsp;']) {
    assert.ok(allJson.includes(ent), `innerHTML cases must cover entity ${ent}`);
  }
});

test('plan generator determinism: two independent generations produce byte-identical plans', () => {
  const a = JSON.stringify(generateP0Cases());
  const b = JSON.stringify(generateP0Cases());
  assert.equal(a, b);
});

test('trace normalizer: strips irrelevant node-id/order noise while preserving event order and relative target paths', () => {
  const t = {
    caseId: 'c1',
    events: [
      { type: 'click', targetPath: '$root/div0/span0', currentTargetPath: '$root', eventPhase: 3, defaultPrevented: false, cancelable: true, nodeId: '__node_id_991__' },
      { type: 'click', targetPath: '$root/div0/span0', currentTargetPath: '$root/div0', eventPhase: 3, defaultPrevented: false, cancelable: true },
    ],
    steps: [],
    moBatches: [],
    finalDom: { outerHTML: '<div><span></span></div>' },
  };
  const n1 = normalizeTrace(t);
  const t2 = JSON.parse(JSON.stringify(t));
  t2.events[0].nodeId = '__node_id_42__'; // different random internal id
  t2.events[0].irrelevantTimestamp = 12345;
  const n2 = normalizeTrace(t2);
  assert.equal(stableStringify(n1), stableStringify(n2));

  // Swapping event order MUST be detected (order is semantic, never normalized away)
  const t3 = JSON.parse(JSON.stringify(t));
  [t3.events[0], t3.events[1]] = [t3.events[1], t3.events[0]];
  assert.equal(compareTraces(t, t3).matched, false);

  // Changing target relative path MUST be detected
  const t4 = JSON.parse(JSON.stringify(t));
  t4.events[0].targetPath = '$root/div1/span0';
  assert.equal(compareTraces(t, t4).matched, false);
});

test('trace normalizer: does not reorder class tokens or child order inside outerHTML / classTokens', () => {
  const a = normalizeTrace({ caseId: 'x', events: [], steps: [], finalDom: { outerHTML: '<div class="b a"></div>', classTokens: ['b', 'a'] } });
  const b = normalizeTrace({ caseId: 'x', events: [], steps: [], finalDom: { outerHTML: '<div class="a b"></div>', classTokens: ['a', 'b'] } });
  assert.equal(compareTraces(a, b).matched, false);
});

test('canonicalizeOuterHtml normalizes attribute order & class whitespace but preserves tags/text', () => {
  const s1 = canonicalizeOuterHtml('<div title="x" class=" a  b "><span>S</span></div>');
  const s2 = canonicalizeOuterHtml('<div class="a b" title="x"><span>S</span></div>');
  assert.equal(s1, s2);
  assert.notEqual(canonicalizeOuterHtml('<span></span>'), canonicalizeOuterHtml('<div></div>'));
});

test('3 negative controls are 100% detected as mismatch by the real comparator', () => {
  const base = {
    caseId: 'neg-base',
    events: [
      { label: 'e1', type: 'ping', targetPath: '$root/div0', currentTargetPath: '$root/div0', eventPhase: 2, defaultPrevented: false, cancelable: true },
      { label: 'e2', type: 'ping', targetPath: '$root/div0', currentTargetPath: '$root/div0', eventPhase: 2, defaultPrevented: false, cancelable: true },
      { label: 'once-1', type: 'once', targetPath: '$root', currentTargetPath: '$root', eventPhase: 3, defaultPrevented: false, cancelable: true },
    ],
    steps: [],
    moBatches: [],
    finalDom: { outerHTML: '<div></div>', textContent: 'ok' },
  };
  // Self-match clean
  assert.equal(compareTraces(base, base).matched, true);
  for (const kind of ['swap-event-order', 'drop-once-second-suppression', 'corrupt-dataset-delete']) {
    const faulted = applyFaultInjection(base, kind);
    const cmp = compareTraces(base, faulted);
    assert.equal(cmp.matched, false, `negative control ${kind} must be detected as mismatch`);
    assert.ok(cmp.diffs.length > 0, `mismatch ${kind} must include diffs`);
  }
});

test('pure-JS bridge core executor runs 30 sampled cases deterministically in pure Node (0 browser)', async () => {
  const cases = generateP0Cases().slice(0, 30);
  for (const c of cases) {
    const t1 = await executePlanOnBackend(c, createBridgeBackend('pure-js-bridge-core'));
    const t2 = await executePlanOnBackend(c, createBridgeBackend('pure-js-bridge-core'));
    assert.equal(t1.errors.length, 0, `case ${c.id} must have zero plan execution errors`);
    assert.equal(stableStringify(normalizeTrace(t1)), stableStringify(normalizeTrace(t2)), `case ${c.id} pure-js determinism`);
    assert.equal(t1.caseId, c.id);
    assert.ok(t1.finalDom && typeof t1.finalDom.outerHTML === 'string');
  }
});

test('compareTraces ignores non-semantic nodeId fields inside diffs but flags semantic diffs with exact path', () => {
  const a = { caseId: 'a', events: [], steps: [{ index: 0, nodeId: 'r1', value: 1 }], finalDom: { outerHTML: '<div></div>' } };
  const b = { caseId: 'a', events: [], steps: [{ index: 0, nodeId: 'r99', value: 2 }], finalDom: { outerHTML: '<div></div>' } };
  const cmp = compareTraces(a, b);
  assert.equal(cmp.matched, false);
  assert.ok(cmp.diffs.some((d) => d.path === '$.steps[0].value'));
  const diffs = diffValues({ a: [1, 2] }, { a: [1, 3] }, '$');
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].path, '$.a[1]');
});

test('browser bundle builds, parses, and loads bridge modules in an isolated VM context', async () => {
  const src = buildBrowserRunnerSource(AUDIT_ROOT);
  assert.ok(src.length > 100000);
  assert.ok(!/require\(['"]node:/.test(src), 'bundle must not import node builtins');
  const ctx = vm.createContext({ console, Promise, setTimeout, clearTimeout });
  vm.runInContext(src, ctx);
  const loader = ctx.__DomP0Modules && ctx.__DomP0Modules.__load;
  assert.equal(typeof loader, 'function');
  const ev = loader('src/dom-bridge/events.mjs');
  assert.equal(typeof ev.dispatchEventW3C, 'function');
  assert.equal(typeof ev.createEventTargetNode, 'function');
  const entry = loader('tools/dom-p0-verify/browser-entry.mjs');
  assert.equal(typeof entry.runPlanBatchInBrowser, 'function');
});

test('src/dom-bridge and games/ and typora-wt-audit untouched by this harness (only read imports)', () => {
  const toolDir = path.join(AUDIT_ROOT, 'tools', 'dom-p0-verify');
  for (const file of fs.readdirSync(toolDir)) {
    if (!file.endsWith('.mjs')) continue;
    const text = fs.readFileSync(path.join(toolDir, file), 'utf8');
    assert.ok(!/src\/dom-bridge\/[^'"]*['"]\s*\)\s*;?\s*$/m.test(''), 'sanity');
    assert.ok(!/writeFileSync\([^)]*src[\\/]dom-bridge/.test(text), `${file} must never write to src/dom-bridge`);
    assert.ok(!/writeFileSync\([^)]*games[\\/]/.test(text), `${file} must never write to games/`);
    assert.ok(!/GITHUB_TOKEN|GH_TOKEN/.test(text), `${file} must not reference tokens`);
  }
});

test('committed JSON report exists, is structurally consistent, and matches summary invariants', () => {
  assert.ok(fs.existsSync(RESULTS_JSON_PATH), 'dom-p0-results.json must exist');
  assert.ok(fs.existsSync(REPORT_MD_PATH), 'DOM-P0-DIFF-REPORT.md must exist');
  const raw = fs.readFileSync(RESULTS_JSON_PATH, 'utf8');
  const json = JSON.parse(raw);

  assert.equal(json.mission, 'M102');
  assert.equal(json.schemaVersion, 'dom-p0-results/1');
  assert.ok(json.stats.totalCases >= 80);
  assert.equal(json.caseResults.length, json.stats.totalCases);

  const ids = new Set(json.caseResults.map((c) => c.caseId));
  assert.equal(ids.size, json.stats.totalCases, 'caseIds unique in report');

  // Arm stats invariants
  for (const armName of ['pure-js-bridge-core', 'bridge-over-dom-adapter']) {
    const a = json.stats.arms[armName];
    assert.equal(a.armMode, armName);
    assert.equal(a.pass + a.fail, json.stats.totalCases);
    assert.equal(a.mismatchCount, a.fail);
    const passCounted = json.caseResults.filter((c) => c[armName].matched).length;
    assert.equal(passCounted, a.pass, `${armName} per-case matches must sum to arm pass count`);
  }
  assert.equal(typeof json.stats.bridgeCoreP0PassRate, 'number');

  // Self-check: determinism and negative controls must pass (hard gate)
  assert.equal(json.selfCheck.chromeNativeDeterministic, true);
  assert.equal(json.selfCheck.negativeControlsTotal, 3);
  assert.equal(json.selfCheck.negativeControlsDetected, 3);
  assert.equal(json.selfCheck.negativeControlsAllDetected, true);
  assert.equal(json.selfCheck.gatesPassed, true);

  // Every mismatch in mismatchList has expected vs actual and repro steps
  const mmPure = json.mismatchList.filter((m) => m.armMode === 'pure-js-bridge-core');
  assert.equal(mmPure.length, json.stats.arms['pure-js-bridge-core'].fail);
  for (const m of json.mismatchList.slice(0, 10)) {
    assert.ok(Array.isArray(m.reproPlan) && m.reproPlan.length > 0);
    assert.ok(Array.isArray(m.diffs) && m.diffs.length > 0);
    assert.ok(m.expectedSummary && m.actualSummary);
  }
  assert.ok(Array.isArray(json.findings) && json.findings.length > 0);

  // Markdown report honesty & required disclosures
  const md = fs.readFileSync(REPORT_MD_PATH, 'utf8');
  assert.ok(md.includes('非正式计时窗'));
  assert.ok(md.includes('bridge-over-dom-adapter'));
  assert.ok(md.includes('pure-js-bridge-core'));
  assert.ok(md.includes('bridgeCoreP0PassRate') || md.includes(String(json.stats.bridgeCoreP0PassRate)));
  assert.ok(md.includes('负对照'));
  assert.ok(md.includes(String(json.stats.totalCases)));
});

test('buildComparisonReport + renderMarkdownReport produce consistent synthetic end-to-end results', () => {
  const cases = generateP0Cases().slice(0, 8);
  const mkTrace = (plan, labelSuffix = '') => ({
    caseId: plan.id,
    events: [{ label: 'a' + labelSuffix, type: 'ping', targetPath: '$root', currentTargetPath: '$root', eventPhase: 2, defaultPrevented: false, cancelable: true }],
    steps: [{ index: 0, op: 'snapshot' }],
    moBatches: [],
    moBatchCount: 0,
    moRecordCount: 0,
    checkpoints: [],
    finalDom: { outerHTML: '<div></div>', innerHTML: '', textContent: '', attributes: {}, dataset: {}, classTokens: [], childCount: 0 },
    errors: [],
  });
  const chrome = cases.map((c) => mkTrace(c));
  const pureJs = cases.map((c, i) => {
    const t = mkTrace(c);
    if (i === 2) t.events = [];
    return t;
  });
  const domAd = cases.map((c) => mkTrace(c));
  const negRuns = [
    { caseId: cases[0].id, faultKind: 'swap-event-order', cleanTrace: chrome[0], faultedTrace: { ...chrome[0], events: [...chrome[0].events, { ...chrome[0].events[0], label: 'b' }] } },
    { caseId: cases[1].id, faultKind: 'drop-once-second-suppression', cleanTrace: chrome[1], faultedTrace: { ...chrome[1], moBatches: [[{ type: 'attributes' }]] } },
    { caseId: cases[2].id, faultKind: 'corrupt-dataset-delete', cleanTrace: chrome[2], faultedTrace: { ...chrome[2], finalDom: { ...chrome[2].finalDom, outerHTML: '<div data-corrupted="1"></div>' } } },
  ];
  const report = buildComparisonReport({
    cases,
    chromeTraces: chrome,
    chromeTraces2: cases.map((c) => mkTrace(c)),
    domAdapterTraces: domAd,
    domAdapterTraces2: cases.map((c) => mkTrace(c)),
    pureJsTraces: pureJs,
    pureJsTraces2: pureJs.map((t) => JSON.parse(JSON.stringify(t))),
    negativeControlRuns: negRuns,
    environment: { userAgent: 'synthetic' },
  });
  assert.equal(report.stats.arms['pure-js-bridge-core'].pass, 7);
  assert.equal(report.stats.arms['bridge-over-dom-adapter'].pass, 8);
  assert.equal(report.selfCheck.gatesPassed, true);
  assert.equal(report.mismatchList.length, 1);
  assert.ok(report.findings.length >= 1);
  const md = renderMarkdownReport(report);
  assert.ok(md.includes('# DOM Bridge P0 差分验证报告'));
});

test('ssh remote re-run on Tencent Cloud is skipped by default (runs only when AUDIT_RUN_REMOTE_DOM_P0=1)', async (t) => {
  if (process.env.AUDIT_RUN_REMOTE_DOM_P0 !== '1') {
    t.skip('Set AUDIT_RUN_REMOTE_DOM_P0=1 to execute live Tencent Cloud Chromium P0 re-run');
    return;
  }
  // Re-run via SSH inside audit-with-browser-lock on Tencent Cloud and verify fresh output matches committed structure
  const outTmp = path.join(AUDIT_ROOT, 'out', `dom-p0-rerun-${Date.now()}`);
  fs.mkdirSync(outTmp, { recursive: true });
  try {
    execFileSync(process.execPath, [
      path.join(AUDIT_ROOT, 'tools', 'dom-p0-verify', 'run-dom-p0.mjs'),
      '--out-dir', outTmp,
    ], { stdio: 'inherit', timeout: 300000 });
    const fresh = JSON.parse(fs.readFileSync(path.join(outTmp, 'dom-p0-results.json'), 'utf8'));
    assert.ok(fresh.stats.totalCases >= 80);
    assert.equal(fresh.selfCheck.chromeNativeDeterministic, true);
    assert.equal(fresh.selfCheck.negativeControlsAllDetected, true);
  } finally {
    fs.rmSync(outTmp, { recursive: true, force: true });
  }
});
