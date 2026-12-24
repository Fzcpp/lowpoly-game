import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FontShaperBridgeError,
  buildTextBundleFromShaper,
  createFontMetricsResolver,
  createFontShaperAdvanceProvider,
  createFontShaperGlyphProvider,
  loadFontShaper,
  measureRun,
} from '../../src/font-shaper-rs/l1-bridge.mjs';
import { FontShaper, FontShaperError } from '../../src/font-shaper-rs/index.mjs';
import { readSfntFaceInfo } from '../../src/font-shaper-rs/sfnt-info.mjs';
import { normalizeTextBundle, encodeTextBundle } from '../../src/lk2/frame.mjs';
import { createTextAdvanceProvider, measureSlotText, penRun } from '../../src/text-l1/pen-run.mjs';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';
import { buildCustomTtf, buildHudFixtureFont, buildTtc } from './ttf-builder.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHAPER_WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const KERNEL_WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
const SHAPER_WASM_BYTES = fs.readFileSync(SHAPER_WASM_PATH);
const KERNEL_WASM_BYTES = fs.readFileSync(KERNEL_WASM_PATH);

const closeTo = (actual, expected, eps = 1e-4, msg = '') => {
  assert.ok(Math.abs(actual - expected) < eps, `${msg || 'closeTo'}: expected ${actual} close to ${expected} (eps ${eps})`);
};

function isMissing(value) {
  return typeof value !== 'number' || !Number.isFinite(value) || Number.isNaN(value);
}

test('l1-bridge re-exports FontShaper, FontShaperError and loadFontShaper unchanged', () => {
  assert.equal(FontShaper.name, 'FontShaper');
  assert.equal(FontShaperError.name, 'FontShaperError');
  assert.equal(typeof loadFontShaper, 'function');
});

test('createFontShaperAdvanceProvider self-contained (fixture TTF/TTC) without system fonts or canvas', () => {
  const ttf = buildHudFixtureFont();
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: ttf,
    fontKey: 'hud',
    fontKeyId: 7,
    fontFamily: 'Hud Sans',
    fontSizePx: 16,
  });
  try {
    closeTo(provider('A', { fontSizePx: 16 }), 11.2);
    closeTo(provider('AV', { fontSizePx: 16 }), (11.2 - 1.28) + 12.0);
    closeTo(provider('AV', { fontKey: 'hud', fontSizePx: 16, includeKerning: false }), 11.2 + 12.0);
    closeTo(provider('AV', { fontKeyId: 7, fontFamily: '"Hud Sans"', fontSizePx: 16 }), (11.2 - 1.28) + 12.0);
    closeTo(provider('AV', { fontFamily: 'Hud Sans', faceIndex: 0, fontSizePx: 20 }), ((700 - 80) * 20 / 1000) + (750 * 20 / 1000));
    closeTo(provider('AV', { fontSizePx: 16, letterSpacing: 2 }), (11.2 - 1.28 + 2) + (12.0 + 2));
    closeTo(provider('AV', { fontSizePx: 16, letterSpacing: '0.5em' }), (11.2 - 1.28 + 8) + (12.0 + 8));
    closeTo(provider('AV', { font: '400 20px "Hud Sans", sans-serif' }), ((700 - 80) + 750) * 20 / 1000);

    assert.ok(Number.isNaN(provider('A', { fontFamily: 'Missing Font Family' })), 'unknown fontFamily returns NaN');
    assert.ok(Number.isNaN(provider('A', { fontKey: 'not-registered' })), 'unknown fontKey returns NaN');
    assert.ok(Number.isNaN(provider('A', { fontSizePx: 16, letterSpacing: 'not-a-length' })), 'invalid letterSpacing returns NaN');

    const run = provider.measureRun('AV中文A😀', { fontKey: 'hud', fontSizePx: 16, letterSpacing: 1 });
    assert.ok(run.ok);
    assert.equal(run.advances.length, run.codePointCount);
    assert.equal(run.advances.length, Array.from(run.text).length);
    assert.equal(run.codeUnitOffsets.length, run.codePointCount + 1);
    assert.equal(run.codeUnitOffsets[run.codePointCount], run.text.length);
    assert.equal(run.codePoints[5], 0x1f600, 'non-BMP emoji maps to one code point entry');
    assert.equal(run.advances.length, 6, 'A V 中 文 A 😀 = 6 code points');
    closeTo(run.advances[0], 11.2 - 1.28 + 1);
    closeTo(run.advances[1], 12.0 + 1);
    closeTo(run.width, run.advances.reduce((a, b) => a + b, 0));
    closeTo(run.baseAdvances[0], 11.2);
    closeTo(run.fontMetrics.ascent, 12.8);
    closeTo(run.fontMetrics.descent, 3.2);
    closeTo(run.fontMetrics.lineGap, 1.6);
    closeTo(run.fontMetrics.lineHeight, 17.6);
    closeTo(run.fontMetrics.baseline, 12.8);
  } finally {
    provider.dispose();
  }
});

test('measureRun scales font units to CSS px exactly at arbitrary fontSizePx and handles lineHeight override', () => {
  const ttf = buildHudFixtureFont();
  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontSizePx: 16 });
  try {
    const at20 = provider.measureRun('AV', { fontSizePx: 20 });
    closeTo(at20.advances[0], ((700 - 80) * 20) / 1000, 1e-6);
    closeTo(at20.baseAdvances[0], (700 * 20) / 1000, 1e-6);
    closeTo(at20.fontMetrics.ascent, 16);
    closeTo(at20.fontMetrics.descent, 4);
    closeTo(at20.fontMetrics.lineGap, 2);

    const customLh = provider.measureRun('A', { fontSizePx: 16, lineHeight: 24 });
    assert.equal(customLh.fontMetrics.lineHeight, 24);
    assert.equal(customLh.fontMetrics.lineBoxHeight, 24);
    assert.equal(customLh.fontMetrics.normalLineHeight, Math.fround(17.6));
    closeTo(customLh.fontMetrics.baseline, Math.fround((24 - 17.6) / 2 + 12.8), 1e-5);

    const missing = provider.measureRun('A', { fontKeyId: 9999 });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'font-not-found');
    assert.ok(Number.isNaN(missing.width));
  } finally {
    provider.dispose();
  }
});

test('TTC faceIndex selection: in-memory TTC faces 0 and 1, context.faceIndex override, missing face returns NaN', () => {
  const face0 = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 600 } });
  const face1 = buildCustomTtf({ unitsPerEm: 2000, ascender: 1600, descender: -400, charAdvances: { A: 600 } });
  const ttc = buildTtc([face0, face1]);

  const info0 = readSfntFaceInfo(ttc, 0);
  const info1 = readSfntFaceInfo(ttc, 1);
  assert.equal(info0.unitsPerEm, 1000);
  assert.equal(info1.unitsPerEm, 2000);
  assert.equal(readSfntFaceInfo(ttc, 2), null);

  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    provider.registerFont('ttc-0', ttc, { faceIndex: 0, fontFamily: 'TTC Zero' });
    provider.registerFont('ttc-1', ttc, { faceIndex: 1, fontFamily: 'TTC One' });
    closeTo(provider('A', { fontKey: 'ttc-0', fontSizePx: 16 }), 9.6);
    closeTo(provider('A', { fontKey: 'ttc-1', fontSizePx: 16 }), 4.8);
    closeTo(provider('A', { fontFamily: 'TTC One', fontSizePx: 20 }), 6.0);
    closeTo(provider('A', { fontKey: 'ttc-0', faceIndex: 1, fontSizePx: 16 }), 4.8, 1e-4, 'context.faceIndex selects face 1 on same TTC');
    assert.ok(Number.isNaN(provider('A', { fontKey: 'ttc-0', faceIndex: 5, fontSizePx: 16 })), 'out-of-bounds faceIndex returns NaN');
    assert.equal(provider.measureRun('A', { fontKey: 'ttc-0', faceIndex: 5 }).reason, 'font-not-open');
  } finally {
    provider.dispose();
  }
});

test('createFontShaperAdvanceProvider from pre-opened shaper and from options.shaper', async () => {
  const shaper = await loadFontShaper(SHAPER_WASM_BYTES);
  shaper.openFont(buildMinimalTtf(), { fontSizePx: 16 });
  const provider = createFontShaperAdvanceProvider(shaper);
  try {
    closeTo(provider('A', {}), 9.6);
    const bundle = buildTextBundleFromShaper('AV中', { fontSizePx: 16 }, shaper);
    assert.equal(bundle.advances.length, 3);
    const refBundle = shaper.buildTextBundleAdvances('AV中');
    closeTo(bundle.advances.reduce((a, b) => a + b, 0), refBundle.advances.reduce((a, b) => a + b, 0), 1e-4, 'total kerned width matches FontShaper.buildTextBundleAdvances');
    closeTo(bundle.width, refBundle.advances.reduce((a, b) => a + b, 0), 1e-4);
    const standalone = measureRun('AV', { fontSizePx: 16, fontBytes: buildMinimalTtf(), wasmBytes: SHAPER_WASM_BYTES });
    closeTo(standalone.width, 9.6 + 9.92 - 0.8, 1e-4);
  } finally {
    provider.dispose();
  }
});

test('mock shaper unit test without any wasm or font bytes (clean-clone fallback pattern)', () => {
  const mockShaper = {
    face: { unitsPerEm: 1000, fontHash: 12345, ascenderPx: 12, descenderPx: -3, lineHeightPx: 15, fontSizePx: 16, faceIndex: 0 },
    openFont(bytes, { faceIndex = 0, fontSizePx = 16 } = {}) {
      this.face = { unitsPerEm: 1000, fontHash: 12345, ascenderPx: fontSizePx * 0.75, descenderPx: -fontSizePx * 0.1875, lineHeightPx: fontSizePx * 0.9375, fontSizePx, faceIndex };
      return this.face;
    },
    getAdvance(cp) {
      if (cp === 0x20) return this.face.fontSizePx * 0.25;
      if (cp > 0x7f) return NaN;
      return this.face.fontSizePx * 0.5;
    },
    getKerning(l, r) {
      return l === 65 && r === 86 ? -this.face.fontSizePx * 0.0625 : 0;
    },
  };
  const provider = createFontShaperAdvanceProvider({ shaper: mockShaper, fontSizePx: 16 });
  try {
    closeTo(provider('AV', { fontSizePx: 16 }), (8 - 1) + 8);
    assert.ok(Number.isNaN(provider('中', { fontSizePx: 16 })), 'mock shaper non-finite advance bubbles up as NaN');
  } finally {
    provider.dispose();
  }
});

test('missingGlyphPolicy: glyph0 (default), missing (NaN), and fallback to CJK font entry', () => {
  const latin = buildCustomTtf({ unitsPerEm: 1000, glyph0Advance: 400, charAdvances: { A: 600 } });
  const cjk = buildCustomTtf({ unitsPerEm: 1000, glyph0Advance: 500, charAdvances: { 中: 1000, A: 600 } });
  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: latin, fontKey: 'latin', fontSizePx: 16 });
  try {
    provider.registerFont('cjk', cjk, { fontFamily: 'Fixture CJK' });
    closeTo(provider('A中', { fontKey: 'latin', fontSizePx: 16 }), 9.6 + 6.4, 1e-4, 'default glyph0 policy uses glyph0 advance 400 units');
    assert.ok(Number.isNaN(provider('A中', { fontKey: 'latin', fontSizePx: 16, missingGlyphPolicy: 'missing' })));
    closeTo(provider('中', { fontFamily: 'Fixture CJK', fontSizePx: 16 }), 16);
  } finally {
    provider.dispose();
  }
});

test('buildTextBundleFromShaper produces LK2-compatible TextBundle and 0px-identical wrap layout to manual advances bundle via mountTree', async () => {
  const text = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu, 中文测试换行。第二段 words keep wrapping across lines.';
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontFamily: 'Hud Sans',
    fontKey: 'hud',
    fontSizePx: 16,
    lineHeight: 22,
  });
  const session = await createAuditKernelSession(KERNEL_WASM_BYTES);
  try {
    for (const widthPx of [120, 180, 260]) {
      const bundle = buildTextBundleFromShaper(text, { fontFamily: 'Hud Sans', fontSizePx: 16, lineHeight: 22 }, provider);
      assert.ok(bundle);
      assert.equal(bundle.text, text);
      assert.equal(bundle.advances.length, Array.from(text).length);
      assert.equal(bundle.inline[0].advances.length, Array.from(text).length);
      assert.equal(bundle.fontMetrics.lineBoxHeight, 22);
      assert.ok(bundle.fontMetrics.ascent > 0 && bundle.fontMetrics.descent > 0);
      assert.deepEqual(normalizeTextBundle(bundle), normalizeTextBundle({
        text: bundle.text,
        inline: bundle.inline,
        textMetrics: bundle.textMetrics,
        fontMetrics: bundle.fontMetrics,
        metricsRev: bundle.metricsRev,
      }));
      assert.ok(encodeTextBundle(bundle).byteLength > 0);

      const manualNode = {
        text,
        advances: Array.from(bundle.advances),
        fontMetrics: { ...bundle.fontMetrics },
        textMetrics: { ...bundle.textMetrics },
      };
      const res = session.mountTree(`wrap-${widthPx}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'fromBridgeNode', tag: 'div', style: { display: 'block', width: `${widthPx}px`, fontSize: '16px', lineHeight: '22px' }, ...manualNode },
          { key: 'fromBridgeBundle', tag: 'div', style: { display: 'block', width: `${widthPx}px`, fontSize: '16px', lineHeight: '22px' }, textBundle: bundle },
        ],
      });
      assert.equal(res.status, 0);
      assert.equal(res.boxCount, 2);
      const soa = res.boxesSoA;
      const byKey = new Map(soa.nodeKeys.map((k, i) => [k, {
        x: soa.x[i], y: soa.y[i], w: soa.w[i], h: soa.h[i],
        contentX: soa.contentX[i], contentY: soa.contentY[i], contentW: soa.contentW[i], contentH: soa.contentH[i],
        baselineY: soa.baselineY[i], lineCount: soa.lineCount[i],
      }]));
      const a = byKey.get('fromBridgeNode');
      const b = byKey.get('fromBridgeBundle');
      assert.ok(a.h > 0 && a.w > 0 && a.lineCount >= 2, `expected multi-line wrap at width ${widthPx}, got lineCount=${a.lineCount} h=${a.h}`);
      assert.ok(a.w <= widthPx);
      for (const field of Object.keys(a)) {
        assert.equal(a[field], b[field], `box field ${field} must be exactly 0px difference at width ${widthPx} (${a[field]} vs ${b[field]})`);
      }
    }

    // Non-BMP code point advances alignment check: advances.length === code point count, and kernel indexes advances by code point.
    const bmpText = '一😀二😁三😂';
    const bmpBundle = buildTextBundleFromShaper(bmpText, { fontKey: 'hud', fontSizePx: 16 }, provider);
    assert.equal(bmpBundle.text.length, 9);
    assert.equal(bmpBundle.advances.length, 6);
    const cpLayout = session.mountTree('cp-alignment', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 'manual', tag: 'div', style: { display: 'block', width: '30px', fontSize: '16px', lineHeight: '20px' }, text: bmpText, advances: bmpBundle.advances, fontMetrics: bmpBundle.fontMetrics, textMetrics: bmpBundle.textMetrics },
        { key: 'bridge', tag: 'div', style: { display: 'block', width: '30px', fontSize: '16px', lineHeight: '20px' }, textBundle: bmpBundle },
      ],
    });
    assert.equal(cpLayout.status, 0);
    assert.equal(cpLayout.boxesSoA.w[0], cpLayout.boxesSoA.w[1]);
    assert.equal(cpLayout.boxesSoA.h[0], cpLayout.boxesSoA.h[1]);
    assert.equal(cpLayout.boxesSoA.lineCount[0], cpLayout.boxesSoA.lineCount[1]);
    assert.ok(cpLayout.boxesSoA.lineCount[0] >= 1);
    assert.throws(() => buildTextBundleFromShaper('A', { fontFamily: 'NotLoaded' }, provider), FontShaperBridgeError);
  } finally {
    session.disposeAll();
    provider.dispose();
  }
});

test('M26 text-l1 integration: createTextAdvanceProvider + measureSlotText + penRun with font shaper advance provider', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'hud',
    fontKeyId: 1,
    fontFamily: 'Hud Sans',
    fontSizePx: 16,
  });
  try {
    const expectedDigits = provider.measureRun('1234', { fontKey: 'hud', fontSizePx: 16 }).width;
    closeTo(expectedDigits, 38.4);

    const penSpec = {
      fontKey: 'hud',
      fontKeyId: 1,
      fontSizePx: 16,
      advanceProvider: provider,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (fontKeyId, left, right) => provider.getKerning(fontKeyId, left, right),
      fixedWidth: 200,
      availWidth: 200,
      intrinsicWidthIsolation: true,
      whiteSpace: 'nowrap',
      lineHeight: 20,
      baselineY: 16,
    };

    const viaCreate = createTextAdvanceProvider(penSpec);
    closeTo(viaCreate('1234', {}), expectedDigits);
    assert.ok(Number.isNaN(provider('1234', { fontFamily: 'Completely Missing Font' })), 'whole-text provider with missing fontFamily returns NaN');
    assert.ok(Number.isNaN(createTextAdvanceProvider({ ...penSpec, fontKeyId: 999 })('1234', {})), 'unregistered fontKeyId returns undefined per-char advance -> NaN from createTextAdvanceProvider');

    const slotOk = measureSlotText({ ...penSpec }, '1234', { advanceProvider: provider });
    assert.equal(slotOk.tier, 1);
    assert.equal(slotOk.reason, 'ok');
    assert.equal(slotOk.usedMeasureText, false);
    closeTo(slotOk.width, expectedDigits);

    const slotMissingFont = measureSlotText({ ...penSpec, fontKeyId: 8888 }, '1234', { advanceProvider: provider });
    assert.equal(slotMissingFont.tier, 2);
    assert.equal(slotMissingFont.reason, 'advance-missing');
    assert.equal(slotMissingFont.usedMeasureText, false);

    const slotNonIsolated = measureSlotText({ ...penSpec, intrinsicWidthIsolation: false }, '1234', { advanceProvider: provider });
    assert.equal(slotNonIsolated.tier, 2);
    assert.equal(slotNonIsolated.reason, 'intrinsic-width-not-isolated');
    assert.ok(Number.isNaN(provider('1234', { intrinsicWidthIsolation: false })));

    const missingLetterFallback = provider('1234', { fontFamily: 'Not Installed', fontSizePx: 16 });
    assert.ok(Number.isNaN(missingLetterFallback), 'missing font returns NaN so M20 falls back to L2');

    // Whole-text provider contract with runtime.updateTextSlot (M20): returns numeric width on match, NaN on missing font, zero measureText.
    let measureTextCalls = 0;
    globalThis.measureText = () => { measureTextCalls += 1; throw new Error('measureText must never be called'); };
    globalThis.document = {
      createElement: () => {
        throw new Error('document.createElement must never be called in Node bridge tests');
      },
    };
    try {
      const runtime = createRuntime({
        templates: [{
          templateId: 'hud.font-bridge',
          componentShapeKey: 'shape:hud-font-bridge',
          skeletonElementCount: 1,
          fields: [
            { name: 'textWidth', type: 'f32', default: expectedDigits, byteOffset: 0 },
            { name: 'stateValue', type: 'u32', default: 0, byteOffset: 4 },
            { name: 'orderKey', type: 'u32', default: 0, byteOffset: 8 },
            { name: 'stateBValue', type: 'u32', default: 0, byteOffset: 12 },
          ],
          slots: [
            { name: 'label', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
            { name: 'looseLabel', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: false },
          ],
        }],
        advanceProvider: provider,
        metricsRev: 1,
      });
      const h = runtime.mountInstance('hud.font-bridge', { textWidth: expectedDigits });
      const okRes = runtime.updateTextSlot(h, 'label', '4321');
      assert.equal(okRes.tier, 1);
      assert.equal(okRes.reason, 'ok');
      assert.ok(okRes.changed);

      const missingFontRes = runtime.updateTextSlot(h, 'label', '4321', {
        advanceProvider: (text, ctx) => provider(text, { ...ctx, fontKey: 'unknown-font' }),
      });
      assert.equal(missingFontRes.tier, 2);
      assert.equal(missingFontRes.reason, 'advance-provider-missing');

      const notIsolatedRes = runtime.updateTextSlot(h, 'looseLabel', '4321');
      assert.equal(notIsolatedRes.tier, 2);
      assert.equal(notIsolatedRes.reason, 'text-slot-not-isolated');
      assert.equal(measureTextCalls, 0);

      const measureProbe = measureSlotText(penSpec, '1234', { measureText: () => { measureTextCalls += 1; return { width: 0 }; } });
      assert.equal(measureProbe.tier, 1);
      assert.equal(measureProbe.usedMeasureText, false);
      assert.equal(measureTextCalls, 0);
    } finally {
      delete globalThis.measureText;
      delete globalThis.document;
    }

    // Direct penRun with penRun-compatible advanceRef (base advances + kern resolver, no double kern).
    const pen = penRun({ ...penSpec, text: 'AV' });
    assert.equal(pen.tier, 1);
    closeTo(pen.width, provider.measureRun('AV', { fontKey: 'hud', fontSizePx: 16 }).width, 1e-4);
  } finally {
    provider.dispose();
  }
});

test('L1 text-pack createTextSlotPacker with font shaper glyph provider: digit switches use Rust advances, measureText=0, kernelSteps=0', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'hud',
    fontKeyId: 1,
    fontSizePx: 16,
  });
  let measureTextCalls = 0;
  globalThis.measureText = () => { measureTextCalls += 1; return 0; };
  globalThis.OffscreenCanvas = function ForbiddenCanvas() { throw new Error('canvas must never be constructed'); };
  try {
    const glyphProvider = createFontShaperGlyphProvider(provider, { fontSizePx: 16 });
    const pool = new Float32Array(64 * 32);
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 0,
      fixedWidthPx: 160,
      fixedHeightPx: 24,
      maxGlyphs: 16,
      target: { f32: pool, poolByteOffset: 0 },
      glyphProvider,
      fontKeyId: 1,
      fontSizePx: 16,
      lineHeightPx: 20,
    });

    const runA = packer.update('1234');
    const runB = packer.update('98765');
    const runC = packer.update('1234');

    assert.equal(runA.count, 4);
    assert.equal(runB.count, 5);
    assert.equal(runC.count, 4);
    for (const r of [runA, runB, runC]) {
      assert.equal(r.measureTextCalls, 0);
      assert.equal(r.measureText, 0);
      assert.equal(r.kernelSteps, 0);
      assert.equal(r.kernel_step, 0);
      assert.equal(r.tier, 1);
    }

    // Width of each glyph inside the packed instances comes from Rust shaper getAdvance, not a constant 10px table.
    for (const [text, packed] of [['1234', runA], ['98765', runB]]) {
      for (let i = 0; i < text.length; i += 1) {
        const glyphWidth = Math.fround(packed.pack.pen.widths[i]);
        const expectedAdvance = provider.measureRun(text[i], { fontKey: 'hud', fontSizePx: 16, includeKerning: false }).baseAdvances[0];
        closeTo(glyphWidth, expectedAdvance, 1e-6, `glyph ${text[i]} width from Rust shaper`);
      }
    }
    assert.equal(measureTextCalls, 0);

    // createFontShaperGlyphProvider with an atlas table supplies UV rects while advances come from shaper.
    const atlasLike = {
      getGlyph: (_fk, cp) => ({ u0: cp / 1024, v0: 0, spanU: 0.01, spanV: 0.01, widthPx: 10, heightPx: 14, advance: 999 }),
      sizeBucketOf: () => 0,
    };
    const hybridGlyph = createFontShaperGlyphProvider(provider, { fontSizePx: 16, glyphTable: atlasLike });
    assert.equal(hybridGlyph.getGlyph(1, 65, 0).u0, 65 / 1024);
    assert.notEqual(hybridGlyph.resolveBaseAdvance(1, 65), 999, 'advances are resolved from shaper, not atlas placeholder advance');
  } finally {
    delete globalThis.measureText;
    delete globalThis.OffscreenCanvas;
    provider.dispose();
  }
});

test('createFontMetricsResolver returns kernel fontMetrics object and follows registered fonts and faceIndex', () => {
  const face0 = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, lineGap: 0, charAdvances: { A: 500 } });
  const face1 = buildCustomTtf({ unitsPerEm: 1000, ascender: 1000, descender: -300, lineGap: 0, charAdvances: { A: 500 } });
  const ttc = buildTtc([face0, face1]);
  const resolver = createFontMetricsResolver({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    resolver.registerFont('f0', ttc, { faceIndex: 0 });
    resolver.registerFont('f1', ttc, { faceIndex: 1 });
    const m0 = resolver({ fontKey: 'f0', fontSizePx: 20 });
    const m1 = resolver({ fontKey: 'f1', fontSizePx: 20 });
    closeTo(m0.ascent, 16);
    closeTo(m0.descent, 4);
    closeTo(m0.lineBoxHeight, 20);
    closeTo(m1.ascent, 20);
    closeTo(m1.descent, 6);
    closeTo(m1.lineBoxHeight, 26);
    assert.equal(resolver({ fontKey: 'missing-font' }), null);
  } finally {
    resolver.dispose();
  }
});

test('system fonts (when present) parse and provide advances; tests never skip silently on Windows host', (t) => {
  const candidates = [
    ['C:/Windows/Fonts/arial.ttf', 0],
    ['C:/Windows/Fonts/msyh.ttc', 0],
    ['C:/Windows/Fonts/msyh.ttc', 1],
    ['C:/Windows/Fonts/DejaVuSans.ttf', 0],
  ];
  const present = candidates.filter(([p]) => fs.existsSync(p));
  if (present.length === 0) {
    t.skip('no Windows system font files on this host (fixture tests above already cover full contract)');
    return;
  }
  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  try {
    present.forEach(([p, fi], idx) => {
      provider.registerFont(`sys-${idx}`, fs.readFileSync(p), { faceIndex: fi, fontFamily: `SysFont${idx}` });
    });
    present.forEach(([p, fi], idx) => {
      const w = provider('AV 123', { fontFamily: `SysFont${idx}`, fontSizePx: 16 });
      assert.ok(Number.isFinite(w) && w > 10, `${p} face ${fi} advance width finite and positive`);
      assert.ok(!isMissing(w));
    });
  } finally {
    provider.dispose();
  }
});
