import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  auditWxStubCompleteness,
  enumerateWxApiSurface,
  maskStringsAndComments,
  scanWxApiUsages,
  scanWxStubDefinitions,
  WX_SMOKE_MOCK_APIS,
} from '../../tools/wx-evidence-prep/wx-env-audit.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeTempTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-evidence-enum-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return root;
}

test('掩码：字符串与注释里的 wx. 提及不计作调用点，模板字面量整体掩码', () => {
  const src = [
    "// wx.createCanvas() in line comment",
    "/* wx.createImage() in block comment */",
    "const a = 'wx.loadFont() in string';",
    'const b = `wx.getSystemInfoSync() in template`;',
    'const c = `prefix ${1 + 2} wx.request({}) suffix`;',
    'wx.createCanvas();',
  ].join('\n');
  const masked = maskStringsAndComments(src);
  assert.equal(/\bwx\./.test(masked.replace(/^wx\.createCanvas\(\);$/m, '')), false, '掩码后除真实调用行外不应残留 wx.');
  const hits = scanWxApiUsages(src, 'fixture.mjs');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].api, 'createCanvas');
  assert.equal(hits[0].line, 6);
});

test('守卫识别：typeof / ?. / || 回退形态标 guarded，裸调用不标', () => {
  const src = [
    "if (typeof wx !== 'undefined' && typeof wx.loadFont === 'function') { wx.loadFont('a.ttf'); }",
    'var WXA = g.WXWebAssembly || (typeof WXWebAssembly !== \'undefined\' ? WXWebAssembly : null);',
    'wx.createCanvas();',
    'wx?.getSystemInfoSync?.();',
  ].join('\n');
  const hits = scanWxApiUsages(src, 'fixture.mjs');
  const byApi = new Map();
  for (const h of hits) {
    if (!byApi.has(h.api)) byApi.set(h.api, []);
    byApi.get(h.api).push(h.guarded);
  }
  assert.deepEqual(byApi.get('loadFont'), [true, true]);
  assert.deepEqual(byApi.get('WXWebAssembly'), [true, true, true]);
  assert.deepEqual(byApi.get('createCanvas'), [false]);
  assert.deepEqual(byApi.get('getSystemInfoSync'), [true]);
});

test('成员访问误报排除：obj.wx.foo 不计，globalThis.wx.foo 计，g.WXWebAssembly 与裸 WXWebAssembly 计', () => {
  const src = [
    'obj.wx.foo();',
    'globalThis.wx.getSystemInfoSync();',
    'var A = g.WXWebAssembly;',
    'var B = WXWebAssembly.instantiate("x.wasm", {});',
    'other.WXWebAssembly;',
  ].join('\n');
  const hits = scanWxApiUsages(src, 'fixture.mjs');
  const apis = [...new Set(hits.map((h) => h.api))].sort();
  assert.deepEqual(apis, ['WXWebAssembly', 'getSystemInfoSync']);
  // g.WXWebAssembly（别名成员）+ 裸 WXWebAssembly 各 1 次；other.WXWebAssembly 不计
  assert.equal(hits.filter((h) => h.api === 'WXWebAssembly').length, 2);
});

test('枚举确定性：同一输入两次枚举结果逐字节一致，apis 按字典序、callSites 按 (api,file,line,col) 排序', () => {
  const root = makeTempTree({
    'src/b.mjs': "wx.request({ url: 'x' });\nwx.createCanvas();\n",
    'src/a.mjs': "wx.createImage();\nwx.createCanvas();\nif (typeof WXWebAssembly !== 'undefined') { WXWebAssembly.instantiate('k.wasm', {}); }\n",
  });
  try {
    const roots = [{ label: 'audit/src-fixture', dir: path.join(root, 'src') }];
    const first = enumerateWxApiSurface(roots);
    const second = enumerateWxApiSurface(roots);
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    const apiNames = first.apis.map((a) => a.api);
    assert.deepEqual(apiNames, [...apiNames].sort());
    for (const entry of first.apis) {
      const sites = entry.callSites;
      const sorted = [...sites].sort((x, y) =>
        x.file < y.file ? -1 : x.file > y.file ? 1 : x.line - y.line || x.column - y.column);
      assert.deepEqual(sites, sorted, `callSites of ${entry.api} must be stably sorted`);
    }
    assert.equal(first.scannedFileCount, 2);
    assert.deepEqual(first.apis.find((a) => a.api === 'createCanvas').classification, 'mock-only');
    assert.deepEqual(first.apis.find((a) => a.api === 'WXWebAssembly').classification, 'mock-only');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('桩定义扫描：assignment 式真 stub 命中，方法名仅在 wx 对象字面量上下文才计', () => {
  const stubSrc = [
    'globalThis.wx = {',
    "  createCanvas() { return {}; },",
    "  getSystemInfoSync() { return { windowWidth: 1 }; },",
    '};',
  ].join('\n');
  const defs = scanWxStubDefinitions(stubSrc, 'shim.mjs');
  assert.ok(defs.some((d) => d.kind === 'assignment'));
  assert.deepEqual(defs.filter((d) => d.kind === 'object-method').map((d) => d.api).sort(), ['createCanvas', 'getSystemInfoSync']);

  const plainSrc = 'const util = { createCanvas() { return 1; } };\nwx.request({});';
  const plainDefs = scanWxStubDefinitions(plainSrc, 'plain.mjs');
  assert.equal(plainDefs.filter((d) => d.kind === 'object-method').length, 0, '普通对象同名方法不应误判为 wx stub');
});

test('桩完整性审计：未 stub API 报告非空，分类与原因齐全', () => {
  const root = makeTempTree({
    'src/game.mjs': [
      'wx.createCanvas();',
      'wx.customUnstubbedApi();',
      "if (typeof wx.loadFont === 'function') { wx.loadFont('a.ttf'); }",
      'WXWebAssembly.instantiate("kernel.wasm", {});',
    ].join('\n'),
  });
  try {
    const en = enumerateWxApiSurface([{ label: 'audit/src-fixture', dir: path.join(root, 'src') }]);
    const comp = auditWxStubCompleteness(en);
    assert.ok(comp.missingCount >= 3, `expected >=3 missing entries, got ${comp.missingCount}`);
    assert.ok(comp.unstubbedApis.includes('customUnstubbedApi'));
    assert.ok(comp.mockOnlyApis.includes('createCanvas'));
    assert.ok(comp.guardedRefApis.includes('loadFont'));
    assert.ok(comp.mockOnlyApis.includes('WXWebAssembly'));
    assert.equal(comp.hasAnyStubAssignment, false);
    assert.equal(comp.complete, false);
    for (const m of comp.missing) {
      assert.ok(m.reason && m.reason.length > 10, `missing entry ${m.api} must carry a reason`);
      assert.ok(/L[134]/.test(m.evidenceLayer), `missing entry ${m.api} must carry an evidence layer`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('桩完整性审计：有真 stub 时相关 API 归 stubbed 且完整审计不再误报该 API', () => {
  const root = makeTempTree({
    'src/shim.mjs': 'globalThis.wx = { createCanvas() { return {}; } };\n',
    'src/game.mjs': 'wx.createCanvas();\n',
  });
  try {
    const en = enumerateWxApiSurface([{ label: 'audit/src-fixture', dir: path.join(root, 'src') }]);
    const comp = auditWxStubCompleteness(en);
    assert.ok(comp.stubbedApis.includes('createCanvas'));
    assert.equal(comp.hasAnyStubAssignment, true);
    assert.equal(comp.missing.some((m) => m.api === 'createCanvas'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WX_SMOKE_MOCK_APIS 名单与 wx-smoke mock 抄录一致（18 项，含 wx 键的来源说明）', () => {
  assert.equal(WX_SMOKE_MOCK_APIS.length, 18);
  assert.ok(WX_SMOKE_MOCK_APIS.includes('createCanvas'));
  assert.ok(WX_SMOKE_MOCK_APIS.includes('getSystemInfoSync'));
  assert.ok(!WX_SMOKE_MOCK_APIS.includes('loadFont'), 'mock 无 wx.loadFont（docs/07:449）');
  assert.ok(!WX_SMOKE_MOCK_APIS.includes('WXWebAssembly'), 'mock 无 WXWebAssembly 全局');
  assert.ok(!WX_SMOKE_MOCK_APIS.includes('loadSubpackage'), 'mock 无 wx.loadSubpackage');
});
