import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEVICE_MATRIX_SCHEMA_VERSION,
  L4_CHECK_IDS,
  buildL4DeviceMatrix,
  summarizeL4DeviceMatrix,
  validateL4DeviceMatrix,
} from '../../tools/m3/device-matrix.mjs';

test('矩阵模板：设备×微信×基础库笛卡尔积 × 7 项全部 pending/unverified、不填假结论', () => {
  const m = buildL4DeviceMatrix({
    devices: ['Pixel', 'iPhone'],
    wechatVersions: ['8.0.28'],
    sdkVersions: ['3.4.9', '3.8.0'],
  });
  assert.equal(m.schemaVersion, DEVICE_MATRIX_SCHEMA_VERSION);
  assert.equal(m.overallVerdict, 'pending');
  assert.equal(m.summary.combos, 4);
  assert.equal(m.summary.cells, 28);
  assert.equal(m.summary.pending, 28);
  assert.equal(m.summary.verified, 0);
  assert.deepEqual(m.checks.map((c) => c.id), [...L4_CHECK_IDS]);
  assert.deepEqual([...L4_CHECK_IDS], [
    'EV-SYS-01', 'EV-CAP-01', 'EV-WEBGL2-01', 'EV-TEXT-01',
    'EV-JSVM-01', 'EV-IMG-01', 'EV-GLSTATE-01',
  ]);
  for (const cell of m.cells) {
    assert.equal(cell.status, 'unverified');
    assert.equal(cell.verdict, 'pending');
    assert.equal(cell.evidence, null);
    assert.ok(L4_CHECK_IDS.includes(cell.checkId));
  }
  const byCombo = new Map();
  for (const cell of m.cells) {
    const key = `${cell.device}/${cell.wechatVersion}/${cell.sdkVersion}`;
    byCombo.set(key, (byCombo.get(key) || 0) + 1);
  }
  assert.equal(byCombo.size, 4);
  for (const n of byCombo.values()) assert.equal(n, 7);
  assert.deepEqual(validateL4DeviceMatrix(m), { ok: true, errors: [] });
  assert.deepEqual(summarizeL4DeviceMatrix(m), { cells: 28, verified: 0, failed: 0, pending: 28, overallVerdict: 'pending' });
});

test('矩阵模板缺省维度：单点占位保持三维结构恒在', () => {
  const m = buildL4DeviceMatrix({});
  assert.deepEqual(m.dimensions.devices, ['unfilled-device']);
  assert.deepEqual(m.dimensions.wechatVersions, ['unfilled-wechat']);
  assert.deepEqual(m.dimensions.sdkVersions, ['unfilled-sdk']);
  assert.equal(m.summary.cells, 7);
  assert.equal(validateL4DeviceMatrix(m).ok, true);
});

test('矩阵模板非法输入 fail-closed：空数组/重复/空白项抛错', () => {
  assert.throws(() => buildL4DeviceMatrix({ devices: [] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix({ devices: ['a', 'a'] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix({ devices: ['  '] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix({ devices: [42] }), TypeError);
  assert.throws(() => buildL4DeviceMatrix(null), TypeError);
});

test('验收表校验：回填 verified 无证据必红；伪造 checkId/节名必红', () => {
  const m = buildL4DeviceMatrix({ devices: ['Pixel'], wechatVersions: ['8.0.28'], sdkVersions: ['3.4.9'] });
  const tampered = structuredClone(m);
  tampered.cells[0].status = 'verified';
  tampered.cells[0].verdict = 'pass';
  const bad = validateL4DeviceMatrix(tampered);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /no evidence|evidence/.test(e)));

  const forged = structuredClone(m);
  forged.cells[0].checkId = 'EV-FAKE-99';
  forged.cells[1].probeSection = 'camera';
  const forgedBad = validateL4DeviceMatrix(forged);
  assert.equal(forgedBad.ok, false);
  assert.ok(forgedBad.errors.some((e) => /checkId/.test(e)));
  assert.ok(forgedBad.errors.some((e) => /probeSection/.test(e)));

  const wrongSchema = structuredClone(m);
  wrongSchema.schemaVersion = 'other/9';
  wrongSchema.cells = [];
  const schemaBad = validateL4DeviceMatrix(wrongSchema);
  assert.equal(schemaBad.ok, false);

  const good = structuredClone(m);
  good.cells[0].status = 'verified';
  good.cells[0].verdict = 'pass';
  good.cells[0].evidence = '[audit-wx-l4] probe=system status=ok (device=Pixel)';
  assert.deepEqual(validateL4DeviceMatrix(good), { ok: true, errors: [] });
  assert.deepEqual(summarizeL4DeviceMatrix(good), { cells: 7, verified: 1, failed: 0, pending: 6, overallVerdict: 'pending' });
});
