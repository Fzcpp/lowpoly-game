// M318: native-size glyph atlas pages. The M315 DPR2 vsChrome ink residual
// (0.517 > 0.5 hard gate, worst hud:leftCrownText 22px) came from sampling the
// single 48px atlas cell through the supersampled M315 quad (shape/AA mismatch
// vs Chrome's native hinted raster at fontSize*dpr device px). M318 bakes one
// atlas page per (fontPx = fontSize*dpr) for even integer DPRs and samples it
// 1:1: quad = (cellW-1)/dpr x (cellH-1)/dpr CSS, quad origin on a half-integer
// device pixel, cell center 16 / baseline 53 mapped onto the M315 design glyph
// center and integer baselineY. These tests pin the plan, the parity math, the
// page bake, the glyph-index page encoding, and the legacy fallback.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_BASE_ROWS,
  ATLAS_COLS,
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_FONT_SIZE,
  ATLAS_GLYPH_COUNT,
  ATLAS_HEIGHT,
  ATLAS_NATIVE_PAGE_MAX,
  ATLAS_PAGE_SLOTS,
  ATLAS_RASTER_BASELINE,
  ATLAS_ROWS,
  ATLAS_WIDTH,
  NATIVE_GLYPH_MAX_FONT_PX,
  bakeGlyphsIntoAtlas,
  collectTextFontSizes,
  collectUsedGlyphCodePoints,
  createFallbackGlyphMetrics,
  decodeAtlasGlyphIndex,
  encodeAtlasGlyphIndex,
  ensureNativeGlyphPages,
  glyphCellOrigin,
  glyphSlotIndex,
  isNativeGlyphPxEligible,
  nativeAtlasFont,
  nativeGlyphPageForFontSize,
  resolveNativeGlyphPlan,
} from '../../prototypes/mountir/text-atlas.mjs';
import {
  computeTextQuadsLocal,
  computeTextSlotGeometry,
  snapKernelGlyphItem,
} from '../../prototypes/mountir/draw-plan.mjs';
import {
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';

function presetTextNodes() {
  const bundle = createFullSceneBundle();
  const out = [];
  const templates = Array.isArray(bundle.templates) ? bundle.templates : Object.values(bundle.templates || {});
  for (const tpl of templates) {
    for (const node of tpl.nodes || []) {
      if (node.kind === 'text' && !node.prototypeTextBlock) out.push({ template: tpl.name, node });
    }
  }
  return out;
}

function makeRecordingCtx() {
  const calls = { fillText: [], measureText: [] };
  const ctx = {
    font: '',
    fillStyle: '',
    textBaseline: '',
    textAlign: '',
    clearRect() {},
    measureText(ch) { calls.measureText.push({ ch, font: ctx.font }); return { width: 10 }; },
    fillText(ch, x, y) { calls.fillText.push({ ch, x, y, font: ctx.font }); },
  };
  return { ctx, calls };
}

test('M318: atlas layout stacks full-charset pages without changing the shader grid', () => {
  assert.equal(ATLAS_COLS, 16);
  assert.equal(ATLAS_BASE_ROWS, 6);
  assert.equal(ATLAS_PAGE_SLOTS, 96);
  assert.equal(ATLAS_NATIVE_PAGE_MAX, 4);
  assert.equal(ATLAS_ROWS, ATLAS_BASE_ROWS + ATLAS_NATIVE_PAGE_MAX * ATLAS_BASE_ROWS);
  assert.equal(ATLAS_WIDTH, ATLAS_COLS * ATLAS_CELL_W);
  assert.equal(ATLAS_HEIGHT, ATLAS_ROWS * ATLAS_CELL_H);
  // shader: col = g % 16, row = floor(g / 16). Page p slot s must land on the
  // page's own rows p*6 + floor(s/16).
  for (let p = 0; p <= ATLAS_NATIVE_PAGE_MAX; p += 1) {
    for (const slot of [0, 1, 15, 16, 26, 58, 94]) {
      const g = p * ATLAS_PAGE_SLOTS + slot;
      assert.equal(g % ATLAS_COLS, slot % ATLAS_COLS);
      assert.equal(Math.floor(g / ATLAS_COLS), p * ATLAS_BASE_ROWS + Math.floor(slot / ATLAS_COLS));
      const origin = glyphCellOrigin(g);
      assert.equal(origin.x, (slot % ATLAS_COLS) * ATLAS_CELL_W);
      assert.equal(origin.y, (p * ATLAS_BASE_ROWS + Math.floor(slot / ATLAS_COLS)) * ATLAS_CELL_H);
    }
  }
  assert.equal(encodeAtlasGlyphIndex(0, 16), 16);
  assert.equal(encodeAtlasGlyphIndex(384, 17), 401);
  assert.equal(encodeAtlasGlyphIndex(384, -1), -1);
  assert.equal(decodeAtlasGlyphIndex(401), 17);
  assert.equal(decodeAtlasGlyphIndex(16), 16);
  assert.equal(decodeAtlasGlyphIndex(-1), -1);
});

test('M318: native page plan is deterministic, ascending, capped at 4 pages, even-DPR only', () => {
  const plan = resolveNativeGlyphPlan({ fontSizes: [24, 16, 18, 20, 22], dpr: 2 });
  assert.equal(plan.ok, true);
  assert.deepEqual([...plan.nativePxSet].sort((a, b) => a - b), [32, 36, 40, 44, 48]);
  // 48px reuses the base page (pageIndex 0 / slotBase 0); the rest get pages 1..4 in ascending fontPx order.
  assert.deepEqual(plan.pageByPx.get(48), { P: 48, pageIndex: 0, slotBase: 0 });
  assert.deepEqual(plan.pageByPx.get(32), { P: 32, pageIndex: 1, slotBase: 96 });
  assert.deepEqual(plan.pageByPx.get(36), { P: 36, pageIndex: 2, slotBase: 192 });
  assert.deepEqual(plan.pageByPx.get(40), { P: 40, pageIndex: 3, slotBase: 288 });
  assert.deepEqual(plan.pageByPx.get(44), { P: 44, pageIndex: 4, slotBase: 384 });
  assert.equal(nativeGlyphPageForFontSize(plan, 16).slotBase, 96);
  assert.equal(nativeGlyphPageForFontSize(plan, 24).slotBase, 0);
  assert.equal(nativeGlyphPageForFontSize(plan, 17), null);

  // Odd / non-integer DPRs cannot land the quad origin on a half device pixel.
  for (const dpr of [1, 1.5, 3, 0, -2, NaN]) {
    const p = resolveNativeGlyphPlan({ fontSizes: [16, 22], dpr });
    assert.equal(p.ok, false, `dpr ${dpr} must stay legacy`);
    assert.equal(p.nativePxSet.size, 0);
  }
  assert.equal(isNativeGlyphPxEligible(32, 2), true);
  assert.equal(isNativeGlyphPxEligible(50, 2), true);
  assert.equal(isNativeGlyphPxEligible(52, 2), false, 'fontPx above NATIVE_GLYPH_MAX_FONT_PX overflows the 32x72 cell');
  assert.equal(NATIVE_GLYPH_MAX_FONT_PX, 50);

  // More than 4 non-48 sizes: the first 4 ascending get pages; later sizes fall back to legacy.
  const capped = resolveNativeGlyphPlan({ fontSizes: [10, 12, 14, 16, 18, 20], dpr: 2 });
  assert.deepEqual([...capped.nativePxSet].sort((a, b) => a - b), [20, 24, 28, 32, 48]);
  assert.equal(nativeGlyphPageForFontSize(capped, 18), null);
  assert.equal(collectTextFontSizes(createFullSceneBundle()).size, 5);
});

test('M318: native slot geometry is 1:1 at even DPR and preserves M315 design centers/baselines', () => {
  const bundle = createFullSceneBundle();
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr: 2 });
  const legacyMetrics = createFallbackGlyphMetrics();
  const nativeMetrics = { ...legacyMetrics, nativePlan: plan };
  const rasterBaseline = Math.round(ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35);
  assert.equal(rasterBaseline, ATLAS_RASTER_BASELINE);
  const nodes = presetTextNodes();
  assert.ok(nodes.length >= 9);
  const frac = (v) => v - Math.floor(v);
  for (const { node } of nodes) {
    const legacy = computeTextSlotGeometry(node, legacyMetrics);
    const native = computeTextSlotGeometry(node, nativeMetrics);
    assert.equal(native.native, true, `${node.id} ${node.fontSize}px native`);
    assert.equal(native.nativeDpr, 2);
    assert.equal(native.quadW, (ATLAS_CELL_W - 1) / 2);
    assert.equal(native.quadH, (ATLAS_CELL_H - 1) / 2);
    assert.equal(native.quadW * 2, ATLAS_CELL_W - 1, 'quad covers cellW-1 device px');
    assert.equal(native.quadH * 2, ATLAS_CELL_H - 1, 'quad covers cellH-1 device px');
    // Design center/baseline preserved exactly (the DOM mirror golden stays identical).
    assert.ok(Math.abs(native.baselineY - legacy.baselineY) < 1e-12, `${node.id} baselineY`);
    assert.ok(Math.abs((native.startY + (rasterBaseline - 0.5) / 2) - legacy.baselineY) < 1e-9, `${node.id} native baseline offset`);
    assert.ok(Math.abs((native.baseX + native.quadW / 2) - (legacy.baseX + legacy.quadW / 2)) < 1e-9, `${node.id} center`);
    for (let i = 0; i < legacy.maxChars; i += 1) {
      assert.ok(Math.abs((native.xs[i] + native.quadW / 2) - (legacy.xs[i] + legacy.quadW / 2)) < 1e-9, `${node.id} slot ${i} center`);
      // Half-integer device origin: exact texel-center sampling through the shader.
      assert.equal(frac(native.xs[i] * 2), 0.5, `${node.id} slot ${i} X0 half-integer`);
    }
    assert.equal(frac(native.startY * 2), 0.5, `${node.id} startY*2 half-integer`);
    assert.equal(native.atlasSlotBase, plan.pageByPx.get(node.fontSize * 2).slotBase);
    // Rendered glyph indexes carry the page slot base.
    const text = node.text || '0';
    const quads = computeTextQuadsLocal(text, native);
    const baseCodes = [];
    for (let ci = 0; ci < text.length && baseCodes.length < legacy.maxChars; ci += 1) {
      const gi = glyphSlotIndex(text.charCodeAt(ci));
      if (gi >= 0) baseCodes.push(gi);
    }
    for (let q = 0; q < quads.quads.length; q += 1) {
      const qu = quads.quads[q];
      assert.ok(Math.abs(qu.rect[1] + (rasterBaseline - 0.5) / 2 - native.baselineY) < 1e-9);
      if (qu.active) assert.equal(qu.glyphIndex, native.atlasSlotBase + baseCodes[q]);
    }
  }
  // 24px at DPR2 reuses the 48px base page (slotBase 0, plain slot index).
  const timer = nodes.find((n) => n.node.id === 'timerText').node;
  const timerGeo = computeTextSlotGeometry(timer, nativeMetrics);
  assert.equal(timerGeo.atlasSlotBase, 0);
  const timerQuads = computeTextQuadsLocal('2:00', timerGeo);
  assert.equal(timerQuads.quads[0].glyphIndex, 0x32 - 0x20);
  // No nativePlan / odd DPR keeps the M315 geometry untouched.
  assert.equal(computeTextSlotGeometry(timer, legacyMetrics).native, undefined);
  const oddPlan = resolveNativeGlyphPlan({ fontSizes: [16, 22], dpr: 1 });
  assert.equal(computeTextSlotGeometry(timer, { ...legacyMetrics, nativePlan: oddPlan }).native, undefined);
});

test('M318: snapKernelGlyphItem reproduces the prototype native quads and page index', () => {
  const bundle = createFullSceneBundle();
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr: 2 });
  const gm = { ...createFallbackGlyphMetrics(), nativePlan: plan };
  let checked = 0;
  for (const { node } of presetTextNodes()) {
    const legacy = computeTextSlotGeometry(node, createFallbackGlyphMetrics());
    const native = computeTextSlotGeometry(node, gm);
    const text = node.text || '11';
    const quads = computeTextQuadsLocal(text, native).quads;
    const baseCodes = [];
    for (let ci = 0; ci < text.length && baseCodes.length < legacy.maxChars; ci += 1) {
      const gi = glyphSlotIndex(text.charCodeAt(ci));
      if (gi >= 0) baseCodes.push(gi);
    }
    for (let q = 0; q < legacy.maxChars; q += 1) {
      const legacyRect = [legacy.baseX + q * legacy.stepX, legacy.designStartY, legacy.baseX + q * legacy.stepX + legacy.quadW, legacy.designStartY + legacy.designQuadH];
      const active = quads[q].active;
      const baseSlot = active ? baseCodes[q] : -1;
      const item = { kindLabel: 'glyph', node, localRect: legacyRect.slice(), rect: legacyRect.slice(), glyphIndex: baseSlot, active };
      const snapped = snapKernelGlyphItem(item, gm);
      assert.equal(snapped.localRect[0], quads[q].rect[0], `${node.id} slot ${q} x0`);
      assert.equal(snapped.localRect[1], quads[q].rect[1], `${node.id} slot ${q} y0`);
      assert.equal(snapped.localRect[2], Math.fround(quads[q].rect[2]), `${node.id} slot ${q} x1`);
      assert.equal(snapped.localRect[3], Math.fround(quads[q].rect[3]), `${node.id} slot ${q} y1`);
      assert.equal(snapped.glyphIndex, active ? quads[q].glyphIndex : -1, `${node.id} slot ${q} glyphIndex`);
      if (active) assert.equal(snapped.glyphIndex, native.atlasSlotBase + baseSlot);
      checked += 1;
    }
  }
  assert.ok(checked >= 25, `checked ${checked} native kernel glyph items`);
  // Legacy path (no nativePlan) still uses the M315 baseline snap.
  const legacyGm = createFallbackGlyphMetrics();
  const node = presetTextNodes().find((n) => n.node.id === 'leftCrownText').node;
  const legacyGeo = computeTextSlotGeometry(node, legacyGm);
  const legacyItem = { kindLabel: 'glyph', node, localRect: [legacyGeo.baseX, legacyGeo.designStartY, legacyGeo.baseX + legacyGeo.quadW, legacyGeo.designStartY + legacyGeo.designQuadH], glyphIndex: 16, active: true };
  const legacySnap = snapKernelGlyphItem(legacyItem, legacyGm);
  assert.equal(legacySnap.localRect[1], legacyGeo.startY);
  assert.equal(legacySnap.glyphIndex, 16);
});

test('M318: ensureNativeGlyphPages bakes native pages at the device font and lazy bake uploads page cells', () => {
  const bundle = createFullSceneBundle();
  const norm = normalizeBundle(bundle);
  const instances = [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
  const used = [...collectUsedGlyphCodePoints(norm, instances)];
  assert.equal(used.length, 11, 'preset subset is the 11 digits/punctuation glyphs');
  const { ctx, calls } = makeRecordingCtx();
  const metrics = {
    ...createFallbackGlyphMetrics(),
    nativeDpr: 2,
    atlasCtx: ctx,
    atlasCanvas: {},
  };
  const plan = ensureNativeGlyphPages(metrics, { bundle: norm, instancesData: instances });
  assert.equal(plan.ok, true);
  assert.equal(metrics.nativePagesState.pages.size, 4, '16/18/20/22px get pages; 24px reuses the 48px base page');
  // 4 pages x 11 used glyphs, zero measureText (advances stay on the 48px base bake),
  // each fillText at its page cell center (col*32+16, row*72+53) with `bold Ppx`.
  assert.equal(calls.measureText.length, 0, 'native page bake must not re-measure advances');
  assert.equal(calls.fillText.length, 4 * used.length);
  const pageByFont = new Map(calls.fillText.map((c) => [c.font, c]));
  assert.ok(pageByFont.has(nativeAtlasFont(32)));
  assert.ok(pageByFont.has(nativeAtlasFont(36)));
  assert.ok(pageByFont.has(nativeAtlasFont(40)));
  assert.ok(pageByFont.has(nativeAtlasFont(44)));
  assert.ok(!pageByFont.has(nativeAtlasFont(48)), 'base 48px page is not re-baked');
  for (const page of metrics.nativePagesState.pages.values()) {
    const font = nativeAtlasFont(page.P);
    const pageCalls = calls.fillText.filter((c) => c.font === font);
    assert.equal(pageCalls.length, used.length, `page P=${page.P} baked every used glyph`);
    for (const call of pageCalls) {
      const slot = glyphSlotIndex(call.ch.charCodeAt(0));
      const col = slot % ATLAS_COLS;
      const row = page.pageIndex * ATLAS_BASE_ROWS + Math.floor(slot / ATLAS_COLS);
      assert.equal(call.x, col * ATLAS_CELL_W + ATLAS_CELL_W / 2);
      assert.equal(call.y, row * ATLAS_CELL_H + ATLAS_RASTER_BASELINE);
      assert.equal(page.baked[slot], 1);
    }
  }
  // Idempotent second call: nothing new to fill.
  const before = calls.fillText.length;
  ensureNativeGlyphPages(metrics, { bundle: norm, instancesData: instances });
  assert.equal(calls.fillText.length, before, 'second ensureNativeGlyphPages bakes nothing');
  assert.equal(metrics.nativePagesState.nativeFillTextCalls, 4 * used.length);

  // Lazy bake (updateSlot -> bakeGlyphsIntoAtlas) fills the new glyph on the base
  // page AND every native page; returned bakedSlots include the page cells so
  // mountir's cell sub-upload (glyphCellOrigin(slot)) covers them.
  calls.fillText.length = 0;
  const lazy = bakeGlyphsIntoAtlas(ctx, metrics, [0x5a]); // 'Z', not in the preset subset
  const baseSlot = 0x5a - 0x20;
  assert.deepEqual(
    lazy.bakedSlots.slice().sort((a, b) => a - b),
    [baseSlot, 96 + baseSlot, 192 + baseSlot, 288 + baseSlot, 384 + baseSlot].sort((a, b) => a - b),
  );
  for (const page of metrics.nativePagesState.pages.values()) {
    assert.equal(page.baked[baseSlot], 1, `lazy glyph marked baked on page P=${page.P}`);
  }
  const lazyNativeCalls = calls.fillText.filter((c) => c.font !== null && /^bold (32|36|40|44)px/.test(c.font));
  assert.equal(lazyNativeCalls.length, 4, 'one native fillText per page for the lazy glyph');
  // Without a native state the bake path returns only the base slot (legacy contract).
  const plain = makeRecordingCtx();
  const plainMetrics = createFallbackGlyphMetrics();
  const r = bakeGlyphsIntoAtlas(plain.ctx, plainMetrics, [0x5a]);
  assert.deepEqual(r.bakedSlots, [baseSlot]);
});

test('M318: prototype mount at DPR2 writes page-addressed AUX0 while logical boxes keep code-point slots', async () => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  let lastCtx = null;
  class FakeCtx {
    constructor() {
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
      lastCtx = this;
    }
    measureText() { return { width: 12 }; }
    fillText() {}
    clearRect() {}
  }
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext(kind) { return kind === '2d' ? (lastCtx || new FakeCtx()) : null; },
  });
  globalThis.CanvasRenderingContext2D = FakeCtx;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = 2;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  try {
    const page = createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: makeCanvas() });
    const instances = [
      ...buildDeckShellInstances(),
      ...buildDeckCardInstances({ count: 22 }),
      ...buildHudInstances({ handCount: 5 }),
    ];
    const res = page.mountIR(createFullSceneBundle(), instances);
    assert.equal(res.ok, true);
    const plan = page.drawPlan.glyphMetrics.nativePlan;
    assert.equal(plan.ok, true);
    assert.equal(page.drawPlan.glyphMetrics.nativePagesState.pages.size, 4);
    assert.equal(plan.pageByPx.get(24 * 2).slotBase, 0, '24px reuses the 48px base page');
    assert.equal(plan.pageByPx.get(22 * 2).slotBase, 384, '22px is native page 4');
    assert.equal(plan.pageByPx.get(16 * 2).slotBase, 96, '16px is native page 1');

    const findBinding = (key, name) => {
      const comp = page.drawPlan.components.find((c) => c.key === key);
      assert.ok(comp, `component ${key}`);
      return { comp, binding: comp.bindings.get(name) };
    };
    // Read AUX0 via the binding's precomputed float offsets (glyphFloatOffsets[i] is the
    // absolute float index of slot i's AUX0 field).
    const aux0Of = (binding, i) => page.drawPlan.pool.slotF32[binding.glyphFloatOffsets[i]];
    const { binding: crown } = findBinding('hud', 'leftCrowns');
    const crownSlot0 = glyphSlotIndex('0'.charCodeAt(0));
    assert.equal(crown.geometry.native, true);
    assert.equal(crown.geometry.atlasSlotBase, 384);
    assert.equal(aux0Of(crown, 0), 384 + crownSlot0, 'pool AUX0 carries page-encoded glyph index');
    const crownBox = page.drawPlan.getLogicalBoxes('hud').find((b) => b.poolSlot === crown.quadPoolSlots[0]);
    assert.equal(crownBox.glyphIndex, crownSlot0, 'logical box reports the code-point slot');
    assert.equal(crownBox.atlasGlyphIndex, 384 + crownSlot0);
    assert.ok(Math.abs(crownBox.rect[2] - crownBox.rect[0] - 15.5) < 1e-4, 'native quad width 15.5 CSS px');
    assert.ok(Math.abs(crownBox.rect[3] - crownBox.rect[1] - 35.5) < 1e-4, 'native quad height 35.5 CSS px');

    const { binding: timer } = findBinding('hud', 'timer');
    assert.equal(timer.geometry.atlasSlotBase, 0);
    assert.equal(aux0Of(timer, 0), glyphSlotIndex('2'.charCodeAt(0)), '48px base page uses the plain slot index');
    const timerBox = page.drawPlan.getLogicalBoxes('hud').find((b) => b.poolSlot === timer.quadPoolSlots[0]);
    assert.equal(timerBox.glyphIndex, glyphSlotIndex('2'.charCodeAt(0)));
    assert.equal(timerBox.atlasGlyphIndex, undefined, 'base-page boxes disclose no separate atlas index');

    const { binding: level } = findBinding('hand-0', 'level');
    assert.equal(level.geometry.atlasSlotBase, 96);
    const levelSlot0 = glyphSlotIndex('1'.charCodeAt(0));
    assert.equal(aux0Of(level, 0), 96 + levelSlot0);
    const levelBox = page.drawPlan.getLogicalBoxes('hand-0').find((b) => b.poolSlot === level.quadPoolSlots[0]);
    assert.equal(levelBox.glyphIndex, levelSlot0);
    assert.equal(levelBox.atlasGlyphIndex, 96 + levelSlot0);

    // Expected-box oracle stays consistent with the decoded logical boxes.
    for (const comp of page.drawPlan.components) {
      const slotBoxes = page.drawPlan.getLogicalBoxes(comp.key).filter((b) => b.kind === 'glyph');
      for (const b of slotBoxes) {
        assert.ok(b.glyphIndex >= -1 && b.glyphIndex < ATLAS_GLYPH_COUNT);
        if (b.atlasGlyphIndex !== undefined) {
          assert.equal(decodeAtlasGlyphIndex(b.atlasGlyphIndex), b.glyphIndex);
        }
      }
    }
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe;
    else globalThis.__mountIRMeasureTextProbe = prev.probe;
  }
});
