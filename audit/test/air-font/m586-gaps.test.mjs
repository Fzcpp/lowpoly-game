import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createFontShaper,
  FONT_SHAPER_ERROR,
} from '../../src/air-font/font-shaper.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { layoutText, isCjkCodePoint } from '../../src/air-font/text-layout.mjs';

const WASM_URL = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);

function readWasmBytes() {
  return new Uint8Array(fs.readFileSync(WASM_URL));
}

// 最小合法 TTF（与 font-shaper.test.mjs 同口径）：A(65)->adv=600*scaleFactor 随 unitsPerEm 变化。
function buildTestTtf({ unitsPerEm = 1000 } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 48); pushU16(b, 0);
    pushU16(b, 8); pushU16(b, 2); pushU16(b, 2); pushU16(b, 0);
    const starts = [65, 86, 0x4e00];
    const deltas = [1 - 65, 2 - 86, 3 - 0x4e00];
    for (const e of [...starts, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [...starts, 0xffff]) pushU16(b, s);
    for (const d of [...deltas, 1]) pushI16(b, d);
    for (let i = 0; i < 4; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, 4);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => {
    for (let i = 0; i <= 4; i += 1) pushU16(b, 0);
  });
  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

// G1: 同 family 多 face 按字重距离/样式偏好选最近，而非注册序首命中。
test('M586 G1: shaper picks nearest weight/style face instead of first registered', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  // upem 1000 的 400 面在前、upem 2000 的 900 面在后；20px 下 A advance 分别为 12 与 6。
  shaper.openFace(buildTestTtf({ unitsPerEm: 1000 }), { family: 'Multi', weight: 400, style: 'normal', fontSizePx: 20 });
  shaper.openFace(buildTestTtf({ unitsPerEm: 2000 }), { family: 'Multi', weight: 900, style: 'normal', fontSizePx: 20 });
  // 请求 700：距 900 为 200、距 400 为 300 → 应选 900 面（advance 6）。旧首命中逻辑会返回 400 面（12）。
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Multi', weight: 700, sizePx: 20 }, 65) - 6) < 1e-4);
  // 精确命中保持不变。
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Multi', weight: 400, sizePx: 20 }, 65) - 12) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Multi', weight: 'bold', sizePx: 20 }, 65) - 6) < 1e-4);
  // 样式偏好：italic 面（upem 2000）在后、normal 面（upem 1000）在前时，italic 请求应选 italic 面。
  const s2 = createFontShaper({ wasmBytes: readWasmBytes() });
  s2.openFace(buildTestTtf({ unitsPerEm: 1000 }), { family: 'Styled', weight: 400, style: 'normal', fontSizePx: 20 });
  s2.openFace(buildTestTtf({ unitsPerEm: 2000 }), { family: 'Styled', weight: 400, style: 'italic', fontSizePx: 20 });
  assert.ok(Math.abs(s2.getAdvance({ family: 'Styled', style: 'italic', sizePx: 20 }, 65) - 6) < 1e-4);
  assert.ok(Math.abs(s2.getAdvance({ family: 'Styled', style: 'normal', sizePx: 20 }, 65) - 12) < 1e-4);
});

// G2: fallbackFamilies 使未注册主 family 回退到已注册回退面；无回退链仍抛 FACE_NOT_FOUND。
test('M586 G2: fallbackFamilies resolves unregistered primary family to fallback face', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf({ unitsPerEm: 1000 }), { family: 'Latin', fontSizePx: 20 });
  assert.throws(
    () => shaper.getAdvance({ family: 'Missing', sizePx: 20 }, 65),
    (err) => err.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Missing', sizePx: 20, fallbackFamilies: ['Latin'] }, 65) - 12) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Missing', sizePx: 20, fallbackFamily: 'Latin' }, 65) - 12) < 1e-4);
  // toMetricsProvider defaults 回退链同样生效。
  const provider = shaper.toMetricsProvider({ family: 'Missing', sizePx: 20, fallbackFamilies: ['Latin'] });
  assert.ok(Math.abs(provider.getAdvance(undefined, 65) - 12) < 1e-4);
  assert.equal(provider.getMetrics(undefined).unitsPerEm, 1000);
  // dispose 幂等：重复 dispose 不抛，后续查询抛 DISPOSED。
  shaper.dispose();
  shaper.dispose();
  assert.throws(() => shaper.getAdvance(65), (err) => err.code === FONT_SHAPER_ERROR.DISPOSED);
});

// G4: atlas 关键字 weight/style 归一化后与数值键对齐；数值路径逐字不变。
test('M586 G4: atlas font keys normalize bold/Italic keywords to numeric keys', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  atlas.addGlyph({ key: 'Sans|700|italic|16|65', codePoint: 65, width: 10, height: 12, baselineY: 10, advancePx: 11 });
  const viaKeyword = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas,
    font: { family: 'Sans', weight: 'bold', style: ' Italic ', sizePx: 16 },
  });
  assert.equal(viaKeyword.length, 1);
  assert.equal(viaKeyword[0].key, 'Sans|700|italic|16|65');
  // 数值 weight 路径保持原行为（旧键逐字一致）。
  const viaNumeric = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas,
    font: { family: 'Sans', weight: 700, style: 'italic', sizePx: 16 },
  });
  assert.equal(viaNumeric.length, 1);
  assert.equal(viaNumeric[0].key, 'Sans|700|italic|16|65');
});

// G2 atlas: fallbackFonts 仅在主 font 未命中时按序尝试，不回退裸 codePoint。
test('M586 G2 atlas: emitGlyphQuads fallbackFonts tried only after exact font miss', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  atlas.addGlyph({ key: 'Cjk|400|normal|16|20013', codePoint: 20013, width: 16, height: 16, baselineY: 14, advancePx: 16 });
  const primary = { family: 'Latin', sizePx: 16 };
  const lines = [{ baselineY: 20, glyphs: [{ codePoint: 20013, x: 0 }] }];
  assert.equal(emitGlyphQuads({ lines, atlas, font: primary }).length, 0);
  const withFallback = emitGlyphQuads({ lines, atlas, font: primary, fallbackFonts: [{ family: 'Cjk', sizePx: 16 }] });
  assert.equal(withFallback.length, 1);
  assert.equal(withFallback[0].key, 'Cjk|400|normal|16|20013');
});

// G5: 同 key 两次 record 不增加 glyphCount；新页新 key 正常计数。
test('M586 G5: replacing a glyph key does not inflate page glyphCount', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, maxPages: 4 });
  atlas.addGlyph({ key: 'a', width: 10, height: 10 });
  atlas.addGlyph({ key: 'b', width: 10, height: 10 });
  const page = atlas.getPages()[0];
  assert.equal(page.glyphCount, 2);
  atlas.loadPresetPage({
    width: 64,
    height: 64,
    glyphs: [{ key: 'a', x: 1, y: 1, width: 8, height: 8 }],
  });
  const presetPage = atlas.getPages()[1];
  assert.equal(presetPage.glyphCount, 1);
  assert.equal(atlas.getStats().glyphCount, 2);
});

// G3: makeMetricReader 备忘使重复 codePoint 只查一次 provider，结果与无缓存逐位一致（含负 kern）。
test('M586 G3: layoutText memoizes advances/kerns per code point without changing output', () => {
  let advanceCalls = 0;
  let kernCalls = 0;
  const counting = {
    getAdvance(face, cp) {
      advanceCalls += 1;
      return cp === 32 ? 4 : (cp > 0x2e80 ? 16 : 10);
    },
    getKern(face, a, b) {
      kernCalls += 1;
      return a === 65 && b === 86 ? -2 : 0;
    },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const text = 'AVAV中中AV';
  const r = layoutText({ text, font: { sizePx: 16 }, lineHeightPx: 20, metricsProvider: counting });
  // 唯一 codePoint 只有 A/V/中 三个；唯一 kern 对只有 (A,V)/(V,A)/(V,中)/(中,中)/(中,A)。
  assert.equal(advanceCalls, 3);
  assert.equal(kernCalls, 5);
  assert.equal(r.lines[0].width, 10 + 8 + 10 + 8 + 16 + 16 + 10 + 8);
  // 1000+ 输入：重复字符的 provider 调用数仍只随唯一 codePoint 增长（O(1) 调用、O(n) 扫描）。
  advanceCalls = 0;
  kernCalls = 0;
  const long = layoutText({
    text: '你好'.repeat(600),
    font: { sizePx: 16 },
    maxWidth: 64,
    lineHeightPx: 20,
    metricsProvider: counting,
  });
  assert.ok(advanceCalls <= 2, `advance calls ${advanceCalls} must collapse to unique code points`);
  assert.ok(kernCalls <= 2, `kern calls ${kernCalls} must collapse to unique pairs`);
  assert.equal(long.lines.map((l) => l.text).join(''), '你好'.repeat(600));
});

// G6: Ext G/H 与 Nushu code point 识别为 CJK，且可断行；拉丁字符不误判。
test('M586 G6: isCjkCodePoint covers Ext G/H and Nushu blocks', () => {
  assert.equal(isCjkCodePoint(0x30000), true);
  assert.equal(isCjkCodePoint(0x31350), true);
  assert.equal(isCjkCodePoint(0x1b170), true);
  assert.equal(isCjkCodePoint(0x1b2fb), true);
  assert.equal(isCjkCodePoint(65), false);
  assert.equal(isCjkCodePoint(0x20), false);
  const provider = {
    getAdvance(face, cp) { return cp >= 0x30000 ? 16 : 10; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  const text = String.fromCodePoint(0x30000, 0x30001, 0x30002, 0x30003);
  const r = layoutText({ text, font: { sizePx: 16 }, maxWidth: 32, lineHeightPx: 20, metricsProvider: provider });
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0].glyphs.length, 2);
});

// 边界矩阵：undefined/null/空/重复/混合类型输入不抛未捕获异常（契约形态）。
test('M586 edge matrix: null/undefined/empty inputs stay graceful', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  assert.equal(atlas.getGlyph(undefined), null);
  assert.equal(atlas.getGlyph(null), null);
  assert.equal(atlas.getGlyph(''), null);
  assert.equal(atlas.hasGlyph(undefined), false);
  assert.deepEqual(emitGlyphQuads({ lines: null, atlas }), []);
  assert.deepEqual(emitGlyphQuads({}), []);
  const provider = {
    getAdvance(face, cp) { return 10; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  const empty = layoutText({ text: null, font: { sizePx: 16 }, metricsProvider: provider });
  assert.equal(empty.lines.length, 1);
  assert.equal(empty.glyphCount, 0);
  const undef = layoutText({ font: { sizePx: 16 }, metricsProvider: provider });
  assert.equal(undef.glyphCount, 0);
});
