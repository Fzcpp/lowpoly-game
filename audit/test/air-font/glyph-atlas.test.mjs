import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphAtlas, emitGlyphQuads, ATLAS_ADD_ERROR } from '../../src/air-font/glyph-atlas.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';

function rectsOverlap(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function assertNoPairwiseOverlap(infos) {
  for (let i = 0; i < infos.length; i += 1) {
    for (let j = i + 1; j < infos.length; j += 1) {
      if (infos[i].pageIndex !== infos[j].pageIndex) continue;
      assert.equal(rectsOverlap(infos[i], infos[j]), false, `overlap between ${infos[i].key} and ${infos[j].key}`);
    }
  }
}

test('createGlyphAtlas defaults and custom configuration are exposed', () => {
  const def = createGlyphAtlas();
  assert.equal(def.maxWidth, 1024);
  assert.equal(def.maxHeight, 2048);
  assert.equal(def.padding, 2);
  assert.equal(def.format, 'r8');
  assert.equal(def.maxPages, 16);
  const custom = createGlyphAtlas({ maxWidth: 64, maxHeight: 128, padding: 4, format: 'rgba8', maxPages: 3 });
  assert.equal(custom.maxWidth, 64);
  assert.equal(custom.maxHeight, 128);
  assert.equal(custom.padding, 4);
  assert.equal(custom.format, 'rgba8');
  assert.equal(custom.maxPages, 3);
});

test('shelf packing places glyphs on shelves with exact pixel padding and no overlap', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2 });
  const a = atlas.addGlyph({ key: 'a', width: 20, height: 10, bearingX: 1, baselineY: 8, advancePx: 22 });
  const b = atlas.addGlyph({ key: 'b', width: 20, height: 14, bearingX: 0, baselineY: 10, advancePx: 20 });
  const c = atlas.addGlyph({ key: 'c', width: 20, height: 12, bearingX: 2, baselineY: 11, advancePx: 23 });
  assert.equal(a.x, 2);
  assert.equal(a.y, 2);
  assert.equal(b.x, 2 + 20 + 2); // 24（a 后留 padding=2）
  assert.equal(b.y, 2);
  // a + b 占 2..42，再加 c (20px) 需要 24+20+2 = 46，c 在 x=46..66 超过 64-padding=62 → 换行
  assert.equal(c.x, 2);
  assert.equal(c.y, 2 + 14 + 2); // 18（上一行最高 14 + padding 2）
  assertNoPairwiseOverlap([a, b, c]);
});

test('all packed glyph rectangles respect page boundaries and pairwise non-overlap across shelves', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 2, maxPages: 16 });
  const infos = [];
  for (let i = 0; i < 60; i += 1) {
    const w = 12 + (i % 5) * 4;
    const h = 14 + (i % 3) * 3;
    const info = atlas.addGlyph({ key: `g${i}`, width: w, height: h, data: new Uint8Array(w * h).fill(i) });
    assert.ok(info, `glyph ${i} should fit`);
    infos.push(info);
  }
  assertNoPairwiseOverlap(infos);
  for (const g of infos) {
    assert.ok(g.x >= atlas.padding);
    assert.ok(g.y >= atlas.padding);
    assert.ok(g.x + g.width <= atlas.maxWidth - atlas.padding + 1e-9);
    assert.ok(g.y + g.height <= atlas.maxHeight - atlas.padding + 1e-9);
  }
});

test('UV coordinates are normalized to page width/height and exclude padding', () => {
  const atlas = createGlyphAtlas({ maxWidth: 200, maxHeight: 100, padding: 4 });
  const g = atlas.addGlyph({ key: 'k', width: 50, height: 20, bearingX: 3, baselineY: 15, advancePx: 52 });
  assert.equal(g.u0, g.x / 200);
  assert.equal(g.v0, g.y / 100);
  assert.equal(g.u1, (g.x + 50) / 200);
  assert.equal(g.v1, (g.y + 20) / 100);
  assert.ok(g.u0 > 0 && g.v0 > 0 && g.u1 < 1 && g.v1 < 1);
  assert.ok(g.u1 > g.u0 && g.v1 > g.v0);
});

test('glyph metadata bearingX / baselineY / advancePx are preserved in getGlyph', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  atlas.addGlyph({ key: 65, width: 10, height: 12, bearingX: -1, baselineY: 11, advancePx: 11.5, codePoint: 65 });
  const got = atlas.getGlyph(65);
  assert.equal(got.bearingX, -1);
  assert.equal(got.baselineY, 11);
  assert.equal(got.advancePx, 11.5);
  assert.equal(got.key, 65);
  assert.equal(atlas.getGlyph('missing'), null);
});

test('adding the same key twice is idempotent and returns the existing placement', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const a = atlas.addGlyph({ key: 'dup', width: 10, height: 10 });
  const b = atlas.addGlyph({ key: 'dup', width: 10, height: 10 });
  assert.deepEqual(b, a);
  assert.equal(atlas.getPages().length, 1);
});

test('raw R8 pixel data is copied into the page pixel buffer at (x, y)', () => {
  const atlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1 });
  const data = new Uint8Array([1, 2, 3, 4, 5, 6]); // 3x2
  const g = atlas.addGlyph({ key: 'px', width: 3, height: 2, data });
  const page = atlas.getPages()[g.pageIndex];
  const at = (x, y) => page.data[y * page.width + x];
  assert.equal(at(g.x, g.y), 1);
  assert.equal(at(g.x + 2, g.y), 3);
  assert.equal(at(g.x, g.y + 1), 4);
  assert.equal(at(g.x + 2, g.y + 1), 6);
  // padding 边界未被污染
  assert.equal(at(g.x - 1, g.y), 0);
});

test('a full page triggers a new page with sequential pageIndex', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 4 });
  // 每个 15x15：一行放 (32 - 2) / 16 = 1 个；一行高 15，最多放 (32 - 2) / 16 = 1 行 → 每页只能放 1 个
  const g0 = atlas.addGlyph({ key: 'g0', width: 15, height: 15 });
  const g1 = atlas.addGlyph({ key: 'g1', width: 15, height: 15 });
  const g2 = atlas.addGlyph({ key: 'g2', width: 15, height: 15 });
  assert.equal(g0.pageIndex, 0);
  assert.equal(g1.pageIndex, 1);
  assert.equal(g2.pageIndex, 2);
  assert.equal(atlas.getPages().length, 3);
  assertNoPairwiseOverlap([g0, g1, g2]);
});

test('exceeding maxPages under default fail policy returns null and sets lastError without evicting', () => {
  const atlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 2 });
  const a = atlas.addGlyph({ key: 'p0', width: 14, height: 14 });
  const b = atlas.addGlyph({ key: 'p1', width: 14, height: 14 });
  assert.ok(a && b);
  const c = atlas.addGlyph({ key: 'overflow', width: 14, height: 14 });
  assert.equal(c, null);
  assert.ok(atlas.lastError);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.MAX_PAGES);
  // 原有字形完好保留
  assert.ok(atlas.getGlyph('p0'));
  assert.ok(atlas.getGlyph('p1'));
  assert.equal(atlas.getGlyph('overflow'), null);
  assert.equal(atlas.getPages().length, 2);
});

test('glyph larger than a single page returns null with glyph-too-large error code', () => {
  const atlas = createGlyphAtlas({ maxWidth: 20, maxHeight: 20, padding: 2 });
  const info = atlas.addGlyph({ key: 'huge', width: 30, height: 10 });
  assert.equal(info, null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.GLYPH_TOO_LARGE);
});

test('evict-lru overflow policy clears an older non-preset page instead of returning failure', () => {
  const atlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 1, overflowPolicy: 'evict-lru' });
  atlas.addGlyph({ key: 'old', width: 14, height: 14 });
  const newer = atlas.addGlyph({ key: 'new', width: 14, height: 14 });
  assert.ok(newer);
  assert.equal(atlas.getPages().length, 1);
  // 旧 key 已失效，绝不返回重叠旧坐标
  assert.equal(atlas.getGlyph('old'), null);
  assert.ok(atlas.getGlyph('new'));
});

test('zero-size glyphs (e.g. space) succeed without consuming shelf width', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 2 });
  const space = atlas.addGlyph({ key: ' ', width: 0, height: 0, advancePx: 6 });
  assert.ok(space);
  assert.equal(space.width, 0);
  assert.equal(space.height, 0);
  assert.equal(atlas.getGlyph(' ').advancePx, 6);
});

test('invalid glyph descriptors fail cleanly without corrupting the shelf', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32 });
  assert.equal(atlas.addGlyph(null), null);
  assert.equal(atlas.addGlyph({ width: 4, height: 4 }), null); // missing key
  assert.equal(atlas.addGlyph({ key: 'neg', width: -1, height: 4 }), null);
  assert.equal(atlas.getPages().length, 0);
});

test('loadPresetPage imports pre-baked page with normalized UVs and glyph lookup', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, maxPages: 4 });
  const pixels = new Uint8Array(128 * 64).fill(128);
  const res = atlas.loadPresetPage({
    width: 128,
    height: 64,
    format: 'r8',
    data: pixels,
    glyphs: [
      { key: 'presetA', x: 10, y: 8, width: 20, height: 24, bearingX: 1, baselineY: 20, advancePx: 21 },
      { key: 'presetB', x: 40, y: 4, width: 16, height: 22, bearingX: 0, baselineY: 18, advancePx: 17 },
    ],
  });
  assert.ok(res);
  assert.equal(res.pageIndex, 0);
  assert.equal(res.glyphs.length, 2);
  const ga = atlas.getGlyph('presetA');
  assert.equal(ga.pageIndex, 0);
  assert.equal(ga.x, 10);
  assert.equal(ga.y, 8);
  assert.equal(ga.u0, 10 / 128);
  assert.equal(ga.v0, 8 / 64);
  assert.equal(ga.u1, 30 / 128);
  assert.equal(ga.v1, 32 / 64);
  assert.equal(ga.baselineY, 20);
  assert.equal(ga.advancePx, 21);

  // 预烘焙页上的字形不会被动态 addGlyph 覆盖（动态分配应新建页）
  const dyn = atlas.addGlyph({ key: 'dyn1', width: 30, height: 30 });
  assert.ok(dyn);
  assert.equal(dyn.pageIndex, 1, 'dynamic glyph must be packed on a non-preset page');
  assert.equal(atlas.getGlyph('presetA').x, 10);
  assert.equal(atlas.getGlyph('presetB').x, 40);

  // 预烘焙页像素缓冲被保留
  assert.equal(atlas.getPages()[0].data, pixels);
});

test('loadPresetPage accepts object or Map glyph tables and normalized u0..v1 entries', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, maxPages: 4 });
  atlas.loadPresetPage({
    width: 100,
    height: 50,
    format: 'r8',
    glyphs: {
      k1: { x: 5, y: 5, width: 10, height: 10, bearingX: 0, baselineY: 8, advancePx: 12 },
    },
  });
  const g = atlas.getGlyph('k1');
  assert.equal(g.u0, 0.05);
  assert.equal(g.v1, 15 / 50);
});

test('emitGlyphQuads places quads at baselineScreenY - baselineY and penX + bearingX with normalized UVs', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const ga = atlas.addGlyph({ key: 'A', width: 10, height: 12, bearingX: 2, baselineY: 10, advancePx: 11 });
  atlas.addGlyph({ key: 'B', width: 10, height: 12, bearingX: 1, baselineY: 11, advancePx: 12 });

  const lines = [
    {
      text: 'AB',
      width: 23,
      height: 20,
      baselineY: 16,
      glyphs: [
        { codePoint: 65, key: 'A', advancePx: 11, x: 0, lineIndex: 0 },
        { codePoint: 66, key: 'B', advancePx: 12, x: 11, lineIndex: 0 },
      ],
    },
  ];
  const color = [0.2, 0.4, 0.6, 1];
  const clip = [0, 0, 200, 200];
  const quads = emitGlyphQuads({ lines, atlas, originX: 100, originY: 50, color, clipRect: clip });
  assert.equal(quads.length, 2);
  // baselineScreenY = originY + line.baselineY = 50 + 16 = 66
  // A: quadLeft = 100 + 0 + bearingX(2) = 102, quadTop = 66 - 10 = 56
  assert.equal(quads[0].x, 102);
  assert.equal(quads[0].y, 56);
  assert.equal(quads[0].w, 10);
  assert.equal(quads[0].h, 12);
  assert.equal(quads[0].u0, ga.u0);
  assert.equal(quads[0].v1, ga.v1);
  assert.deepEqual(quads[0].color, color);
  assert.deepEqual(quads[0].clipRect, clip);
  // B: quadLeft = 100 + 11 + 1 = 112, quadTop = 66 - 11 = 55
  assert.equal(quads[1].x, 112);
  assert.equal(quads[1].y, 55);
});

test('emitGlyphQuads integrates directly with layoutText output and block-relative glyph.x', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  const provider = {
    getAdvance: (face, cp) => (cp === 32 ? 4 : 10),
    getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 0 }),
  };
  for (const cp of [97, 98]) {
    atlas.addGlyph({
      key: `${cp}`,
      codePoint: cp,
      width: 10,
      height: 12,
      bearingX: 1,
      baselineY: 10,
      advancePx: 10,
    });
  }
  const layout = layoutText({
    text: 'ab\nab',
    maxWidth: 24,
    lineHeightPx: 20,
    whiteSpace: 'pre',
    font: { sizePx: 16 },
    metricsProvider: provider,
  });
  const quads = emitGlyphQuads({ lines: layout.lines, atlas, originX: 5, originY: 100, color: [1, 1, 1, 1] });
  assert.equal(quads.length, 4);
  assert.equal(quads[0].y, 100 + layout.lines[0].baselineY - 10);
  assert.equal(quads[2].y, 100 + layout.lines[1].baselineY - 10);
  assert.equal(quads[2].y - quads[0].y, 20);
  // 第二行第一个字形 x = originX(5) + glyph.x(0) + bearingX(1) = 6
  assert.equal(quads[2].x, 6);
});

test('emitGlyphQuads skips missing glyphs by default and supports clipRect passthrough', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const quads = emitGlyphQuads({
    lines: [{ text: 'x', width: 10, height: 20, baselineY: 15, glyphs: [{ codePoint: 120, advancePx: 10, x: 0, lineIndex: 0 }] }],
    atlas,
    clipRect: { x: 0, y: 0, w: 50, h: 50 },
  });
  assert.equal(quads.length, 0);
});

test('addGlyphFromPlatform uses injected rasterizeGlyph (AirHostPlatform contract) and caches result', () => {
  const calls = [];
  const fakePlatform = {
    rasterizeGlyph(codePoint, font) {
      calls.push([codePoint, font]);
      return { width: 8, height: 9, bearingX: 1, baselineY: 8, source: { tag: 'alpha-source' } };
    },
  };
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const font = { family: 'Sans', weight: 400, style: 'normal', sizePx: 16 };
  const a = atlas.addGlyphFromPlatform(fakePlatform, '中', font, { key: 'zhong' });
  assert.ok(a);
  assert.equal(a.width, 8);
  assert.equal(a.baselineY, 8);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '中'.codePointAt(0));
  const b = atlas.addGlyphFromPlatform(fakePlatform, '中', font, { key: 'zhong' });
  assert.deepEqual(b, a);
  assert.equal(calls.length, 1, 'cached glyph must not rasterize a second time');
});

test('clear resets pages and glyph table so keys can be re-added cleanly', () => {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 1 });
  atlas.addGlyph({ key: 'x', width: 10, height: 10 });
  atlas.clear();
  assert.equal(atlas.getPages().length, 0);
  assert.equal(atlas.getGlyph('x'), null);
  const again = atlas.addGlyph({ key: 'x', width: 10, height: 10 });
  assert.equal(again.pageIndex, 0);
  assert.equal(again.x, 1);
});

test('getGlyph and emitGlyphQuads resolve glyphs keyed by character string or bare codePoint number', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  atlas.addGlyph({ key: '中', width: 16, height: 16, bearingX: 0, baselineY: 14, advancePx: 16 });
  assert.ok(atlas.getGlyph('中'));
  assert.equal(atlas.getGlyph(0x4e2d).key, '中');

  const quads = emitGlyphQuads({
    lines: [{ text: '中', width: 16, height: 20, baselineY: 15, glyphs: [{ codePoint: 0x4e2d, advancePx: 16, x: 0 }] }],
    atlas,
  });
  assert.equal(quads.length, 1);
  assert.equal(quads[0].key, '中');
});

test('loadPresetPage supports UV-only glyph entries and emitGlyphQuads preserves explicit block-relative pen', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  atlas.loadPresetPage({
    width: 100,
    height: 200,
    format: 'r8',
    glyphs: [{ key: 65, u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.5, bearingX: 1, baselineY: 10, advancePx: 20 }],
  });
  const g = atlas.getGlyph(65);
  assert.equal(g.x, 10);
  assert.equal(g.y, 40);
  assert.equal(g.width, 20);
  assert.equal(g.height, 60);

  const q = emitGlyphQuads({
    lines: [{ baselineY: 30, glyphs: [{ codePoint: 65, key: 65, x: 99, advancePx: 20 }] }],
    atlas,
    originX: 5,
    originY: 7,
  });
  assert.equal(q[0].x, 5 + 99 + 1); // block-relative glyph.x
  assert.equal(q[0].y, 7 + 30 - 10); // originY + baselineY - atlas baselineY
});

test('addGlyph and emitGlyphQuads expose exact contract enumerable field sets', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const info = atlas.addGlyph({ key: 'A', width: 10, height: 12, bearingX: 1, baselineY: 10, advancePx: 11 });
  assert.deepEqual(Object.keys(info).sort(), ['height', 'pageIndex', 'u0', 'u1', 'v0', 'v1', 'width', 'x', 'y'].sort());
  assert.equal(info.bearingX, 1);
  assert.equal(info.baselineY, 10);
  assert.equal(info.advancePx, 11);

  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, key: 'A', advancePx: 11, x: 3 }] }],
    atlas,
    originX: 10,
    originY: 5,
    color: [1, 0, 0, 1],
    clipRect: [0, 0, 100, 100],
  });
  assert.equal(quads.length, 1);
  assert.deepEqual(Object.keys(quads[0]).sort(), ['clipRect', 'color', 'h', 'u0', 'u1', 'v0', 'v1', 'w', 'x', 'y'].sort());
  assert.equal(quads[0].pageIndex, info.pageIndex);
});
