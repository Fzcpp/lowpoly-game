import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';
import {
  L4_PROBE_LOG_PREFIX,
  L4_PROBE_SECTIONS,
  runL4Probe,
  summarizeForLog,
} from '../../tools/m3/l4-probe.mjs';

function makeWx(extra = {}) {
  return createWxEnv({
    systemInfo: { windowWidth: 390, windowHeight: 844 },
    files: { 'fonts/ui.ttf': Uint8Array.from([0, 1, 2]) },
    ...extra,
  }).wx;
}

test('探针在 wx-env shim 下输出结构合法：7 节齐全且 system/capsule/gl/text 落地', () => {
  const wx = makeWx();
  const res = runL4Probe(wx, { log: null });
  assert.equal(res.schemaVersion, 'audit-wx-l4-probe/1');
  assert.deepEqual(Object.keys(res.sections).sort(), [...L4_PROBE_SECTIONS].sort());
  assert.equal(res.lines.length, L4_PROBE_SECTIONS.length);
  for (const line of res.lines) {
    assert.ok(line.startsWith(`${L4_PROBE_LOG_PREFIX} probe=`), line);
    assert.match(line, / status=(ok|unavailable|error) /);
  }
  assert.equal(res.sections.system.status, 'ok');
  assert.equal(res.sections.system.data.windowWidth, 390);
  assert.equal(res.sections.system.data.pixelRatio, 2);
  assert.equal(res.sections.capsule.status, 'ok');
  assert.equal(res.sections.capsule.data.right, res.sections.capsule.data.left + res.sections.capsule.data.width);
  assert.equal(res.sections.text.status, 'ok');
  assert.equal(res.sections.text.data.samples.length, 3);
  assert.equal(res.sections.text.data.font, '40px sans-serif');
  assert.equal(res.sections.text.data.samples[0].width, 2 * 40 * 0.6);
  assert.equal(res.sections.text.data.lineHeight, 48);
  assert.equal(res.sections.gl.status, 'ok');
  assert.equal(res.sections.gl.data.webgl2.ok, true);
  assert.equal(res.sections.gl.data.webgl1.ok, true);
  // shim 的 getContext('webgl') 与 'webgl2' 共用同一 shim 上下文工厂：
  // webgl1 行的 version 字符串应与 webgl2 同族（shim 占位），只断言非空。
  assert.ok(res.sections.gl.data.webgl1.version);
  assert.equal(res.sections.jsvm.status, 'ok');
  assert.equal(res.sections.image.status, 'ok');
  // texture 节在 shim 下：shim GL 占位上下文无 createTexture →
  // 探针如实记 unavailable 而非冒称 ok（fail-closed 的证据行）。
  assert.equal(res.sections.texture.status, 'unavailable');
  assert.equal(res.sections.texture.data.readback, undefined);
});

test('探针纹理条带在完整 GL stub 下：局部更新回读正确才记 ok', () => {
  const pixels = new Uint8Array(64 * 64 * 4);
  const gl = {
    TEXTURE_2D: 0x0de1, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401, VERSION: 0x1f02,
    createTexture: () => ({}),
    bindTexture: () => undefined,
    texImage2D: (target, level, internal, w, h, border, format, type, data) => { pixels.set(data); },
    texSubImage2D: (target, level, x, y, w, h, format, type, data) => {
      for (let row = 0; row < h; row += 1) {
        const srcOff = row * w * 4;
        const dstOff = ((y + row) * 64 + x) * 4;
        pixels.set(data.subarray(srcOff, srcOff + w * 4), dstOff);
      }
    },
    readPixels: (x, y, w, h, format, type, out) => {
      const off = (y * 64 + x) * 4;
      out.set(pixels.subarray(off, off + 4));
    },
    getParameter: () => 'WebGL 2.0 (stub)',
  };
  const wx = {
    createOffscreenCanvas: () => ({ getContext: (type) => (type === 'webgl2' || type === 'webgl' ? gl : null) }),
  };
  const res = runL4Probe(wx, { log: null, sections: ['texture'] });
  assert.equal(res.sections.texture.status, 'ok');
  assert.equal(res.sections.texture.data.readback.topLeftIsRed, true);
  assert.equal(res.sections.texture.data.readback.offsetIsBlue, true);
});

test('缺能力 fail-closed：空 wx / 无 canvas / 无 getSystemInfoSync 只记 unavailable 不抛错', () => {
  const empty = runL4Probe({}, { log: null });
  for (const name of L4_PROBE_SECTIONS) {
    if (name === 'jsvm') continue; // jsvm 探针读宿主全局，不依赖 wx 对象
    assert.equal(empty.sections[name].status, 'unavailable', name);
  }
  assert.equal(empty.sections.jsvm.status, 'ok');

  const noWx = runL4Probe(null, { log: null });
  assert.equal(noWx.sections.system.status, 'unavailable');
  assert.equal(noWx.lines.length, L4_PROBE_SECTIONS.length);

  const partial = runL4Probe({
    getSystemInfoSync: () => { throw new Error('boom'); },
    createImage: () => { throw new Error('no image'); },
  }, { log: null });
  assert.equal(partial.sections.system.status, 'error');
  assert.equal(partial.sections.image.status, 'error');
  assert.match(partial.lines.find((l) => l.includes('probe=system')), /boom/);
});

test('探针 sections 子集与未知节：只跑请求节，未知节记 unavailable', () => {
  const wx = makeWx();
  const res = runL4Probe(wx, { log: null, sections: ['system', 'bogus'] });
  assert.deepEqual(Object.keys(res.sections).sort(), ['bogus', 'system']);
  assert.equal(res.sections.system.status, 'ok');
  assert.equal(res.sections.bogus.status, 'unavailable');
  assert.equal(res.lines.length, 2);
});

test('探针日志回调收到与 lines 一致的结构化行；回调抛错不中断探针', () => {
  const seen = [];
  const wx = makeWx();
  const res = runL4Probe(wx, { log: (line) => { seen.push(line); } });
  assert.deepEqual(seen, res.lines);
  const res2 = runL4Probe(wx, { log: () => { throw new Error('logger down'); } });
  assert.equal(res2.lines.length, L4_PROBE_SECTIONS.length);
});

test('summarizeForLog 收敛不可序列化值：函数/undefined/循环深度', () => {
  assert.equal(summarizeForLog(undefined), null);
  assert.equal(summarizeForLog(() => 1), '() => 1');
  assert.equal(summarizeForLog('x'.repeat(200)).length, 123);
  const nested = { a: { b: { c: { d: 1 } } } };
  const out = summarizeForLog(nested);
  assert.equal(out.a.b.c, '[depth-limit-object]');
  assert.deepEqual(summarizeForLog([1, 'a', null]), [1, 'a', null]);
});
