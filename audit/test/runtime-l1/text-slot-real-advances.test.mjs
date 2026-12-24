import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { createRuntime, updateTextSlot } from '../../src/runtime/slots-update.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import { createTextAdvanceProvider } from '../../src/text-l1/pen-run.mjs';
import { buildMinimalTtf } from '../font-shaper-rs/fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const SLOTS_UPDATE_PATH = path.join(AUDIT_DIR, 'src', 'runtime', 'slots-update.mjs');
const FONT_SHAPER_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

function findArialPath() {
  const candidates = [
    'C:/Windows/Fonts/arial.ttf',
    '/Library/Fonts/Arial.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    '/usr/share/fonts/truetype/msttcorefonts/Arial.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

function hudTemplate(overrides = {}) {
  return {
    templateId: overrides.templateId || 'l1.real-hud',
    componentShapeKey: overrides.componentShapeKey || 'shape:l1-real-hud',
    skeletonElementCount: 3,
    fields: [
      { name: 'textWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'frameWidth', type: 'f32', default: 116, byteOffset: 4 },
      { name: 'progress', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'content', type: 'u32', default: 0, byteOffset: 0 },
    ],
    slots: overrides.slots || [
      { name: 'timer', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
      { name: 'framed', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
      { name: 'loose', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: false },
    ],
  };
}

function fieldIndex(template, name) {
  return template.fieldMap.get(name).index;
}

function blockOffset(template, name) {
  return template.fieldMap.get(name).blockOffset;
}

function makeSyntheticAdvanceProvider(map, defaultAdvance = 12) {
  return (text) => {
    let sum = 0;
    const advances = [];
    for (const ch of text) {
      const adv = map.has(ch) ? map.get(ch) : defaultAdvance;
      advances.push(adv);
      sum += adv;
    }
    return { width: Math.fround(sum), advances };
  };
}

function makeSumProvider(shaperProvider) {
  return (text, ctx) => {
    const res = shaperProvider(text, ctx);
    return { width: Math.fround(res.width), advances: res.advances };
  };
}

test('src/runtime/slots-update.mjs stays browser-safe pure LF with no node builtins, codecs or dynamic code', () => {
  const buf = fs.readFileSync(SLOTS_UPDATE_PATH);
  assert.equal(buf.includes(13), false, 'no CR bytes (pure LF)');
  const source = buf.toString('utf8');
  assert.doesNotMatch(source, /(?:from|import)\s*['"]node:/);
  assert.doesNotMatch(source, /TextEncoder|TextDecoder/);
  assert.doesNotMatch(source, /(?:^|[^\w$])eval\s*\(/m);
  assert.doesNotMatch(source, /new\s+Function\b/);
});

test('real M72 FontShaper on committed TTF fixture: tabular advances drive L1 for 2:00->1:59 and L2 for real width changes', async () => {
  const wasm = fs.readFileSync(FONT_SHAPER_WASM_PATH);
  const shaper = await loadFontShaper(wasm);
  shaper.openFont(buildMinimalTtf(), { fontSizePx: 24 });
  const advanceProvider = makeSumProvider(shaper.createRuntimeAdvanceProvider());

  const w200 = advanceProvider('2:00').width;
  const w159 = advanceProvider('1:59').width;
  const wLong = advanceProvider('100:00').width;
  assert.ok(Number.isFinite(w200) && w200 > 0);
  assert.equal(w159, w200, 'fixture FontShaper advances give equal width for 2:00 and 1:59');
  assert.notEqual(wLong, w200);

  const metrics = createMetrics();
  const runtime = createRuntime({
    templates: [hudTemplate()],
    advanceProvider,
    metrics,
  });
  const template = runtime.registry.get('l1.real-hud');
  const textWidthIdx = fieldIndex(template, 'textWidth');
  const contentIdx = fieldIndex(template, 'content');
  const twBlock = blockOffset(template, 'textWidth');
  const contentBlock = blockOffset(template, 'content');

  const h = runtime.mountInstance('l1.real-hud', { textWidth: w200 });
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(r1.reason, 'ok');
  assert.equal(r1.changed, true);
  assert.equal(r1.width, w200);
  assert.equal(view.f32[textWidthIdx], w200);
  assert.equal(view.u32[contentIdx], r1.contentId);
  runtime.takeDirty(h);

  const r2 = runtime.updateTextSlot(h, 'timer', '1:59');
  assert.equal(r2.tier, 1, 'equal advance sum 2:00 -> 1:59 must stay L1');
  assert.equal(r2.changed, true);
  assert.equal(r2.width, w200);
  assert.notEqual(r2.contentId, r1.contentId);
  assert.equal(view.u32[contentIdx], r2.contentId);
  assert.equal(view.f32[textWidthIdx], w200, 'text width field holds current natural text width');
  assert.deepEqual(r2.dirtyRanges, [[twBlock, twBlock + 4], [contentBlock, contentBlock + 4]]);
  const taken = runtime.takeDirty(h);
  assert.equal(taken.field, true);
  assert.equal(taken.layout, false);
  assert.equal(taken.geom, false);

  const r3 = runtime.updateTextSlot(h, 'timer', '100:00');
  assert.equal(r3.tier, 2, '100:00 has a genuinely wider advance sum -> L2');
  assert.equal(r3.reason, 'width-changed');
  assert.equal(r3.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(r3.changed, false);
  assert.equal(r3.currentWidth, w200);
  assert.equal(r3.nextWidth, wLong);
  assert.equal(view.u32[contentIdx], r2.contentId, 'content untouched on L2 fallback');
  assert.equal(view.f32[textWidthIdx], w200);
  assert.deepEqual(r3.dirtyRanges ?? runtime.getDirty(h).dirtyRanges, []);

  const snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l1, 2);
  assert.equal(snap.tierCounts.l2, 1);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('real M72 FontShaper on Arial (or metric-compatible system font): 2:00 / 1:59 / 5:20 real advances', async (t) => {
  const arialPath = findArialPath();
  if (!arialPath) {
    t.skip('no Arial/LiberationSans TTF found on this host; fixture FontShaper test covers portable path');
    return;
  }
  const wasm = fs.readFileSync(FONT_SHAPER_WASM_PATH);
  const shaper = await loadFontShaper(wasm);
  shaper.openFont(fs.readFileSync(arialPath), { fontSizePx: 24 });
  const advanceProvider = shaper.createRuntimeAdvanceProvider();

  const a200 = advanceProvider('2:00');
  const a159 = advanceProvider('1:59');
  const a520 = advanceProvider('5:20');
  assert.equal(Math.fround(a200.width), Math.fround(a159.width), `'2:00' and '1:59' widths equal (${a200.width} vs ${a159.width})`);
  assert.equal(Math.fround(a200.width), Math.fround(a520.width), `'2:00' and '5:20' widths equal (${a200.width} vs ${a520.width})`);
  const initialWidth = Math.fround(a200.width);
  assert.ok(initialWidth < 116, `Arial 24px '2:00' natural width ${initialWidth} < 116px frame`);

  const runtime = createRuntime({ templates: [hudTemplate()], advanceProvider });
  const h = runtime.mountInstance('l1.real-hud', { textWidth: initialWidth });
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('l1.real-hud');
  const textWidthIdx = fieldIndex(template, 'textWidth');

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  const r2 = runtime.updateTextSlot(h, 'timer', '1:59');
  assert.equal(r2.tier, 1);
  assert.equal(r2.contentId !== r1.contentId, true);
  assert.equal(view.f32[textWidthIdx], initialWidth);

  // Unconfigured fixed-frame misuse: caller put frame width 116 into fieldIndex while real advances sum to 46.71.
  const hFrame = runtime.mountInstance('l1.real-hud', { textWidth: 116 });
  const rFrame = runtime.updateTextSlot(hFrame, 'timer', '2:00');
  assert.equal(rFrame.tier, 2);
  assert.equal(rFrame.reason, 'width-changed');
  assert.equal(rFrame.currentWidth, 116);
  assert.equal(rFrame.nextWidth, initialWidth);
  assert.equal(runtime.getInstanceView(hFrame).f32[textWidthIdx], 116, 'default mode never overwrites the field with natural width');

  // Explicit fixed-frame config on that same 116px slot with REAL FontShaper advances:
  // '2:00' -> '5:20' -> '1:59' all stay L1 (0 kernel_step), field stays 116; >116px overflow goes L2.
  const frameDescriptor = hudTemplate({
    templateId: 'l1.real-fixed-116',
    componentShapeKey: 'shape:l1-real-fixed-116',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'textWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: 116,
      },
    ],
  });
  const framedRuntime = createRuntime({ templates: [frameDescriptor], advanceProvider });
  const hf = framedRuntime.mountInstance('l1.real-fixed-116', { textWidth: 116 });
  const vf = framedRuntime.getInstanceView(hf);
  const fIdx = fieldIndex(framedRuntime.registry.get('l1.real-fixed-116'), 'textWidth');
  const cIdx = fieldIndex(framedRuntime.registry.get('l1.real-fixed-116'), 'content');

  const s1 = framedRuntime.updateTextSlot(hf, 'timer', '2:00');
  assert.equal(s1.tier, 1);
  assert.equal(s1.width, initialWidth);
  assert.equal(vf.f32[fIdx], 116);
  const s2 = framedRuntime.updateTextSlot(hf, 'timer', '5:20');
  assert.equal(s2.tier, 1, "real advances '2:00' -> '5:20' inside 116px frame -> L1");
  assert.equal(vf.f32[fIdx], 116);
  assert.equal(vf.u32[cIdx], s2.contentId);
  const s3 = framedRuntime.updateTextSlot(hf, 'timer', '1:59');
  assert.equal(s3.tier, 1, "real advances '5:20' -> '1:59' inside 116px frame -> L1");
  assert.equal(vf.f32[fIdx], 116);
  assert.equal(vf.u32[cIdx], s3.contentId);

  const longW = Math.fround(advanceProvider('2:00:00:00:00').width);
  assert.ok(longW > 116, `long text width ${longW} exceeds 116px`);
  const s4 = framedRuntime.updateTextSlot(hf, 'timer', '2:00:00:00:00');
  assert.equal(s4.tier, 2);
  assert.equal(s4.reason, 'width-exceeds-frame');
  assert.equal(s4.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(s4.nextWidth, longW);
  assert.equal(vf.f32[fIdx], 116);
  assert.equal(vf.u32[cIdx], s3.contentId);
  assert.equal(framedRuntime.snapshotMetrics().kernelStepCalls, 0);

  // Runtime-level fixedFrameWidth option when field holds 116px frame (46.71 natural != 116 field -> mainIsFrameField=false
  // only when field != frameWidth; when field already holds the frame value 116 it is treated as the frame field).
  const rtFrame = createRuntime({ templates: [hudTemplate()], advanceProvider, fixedFrameWidth: 116 });
  const hr = rtFrame.mountInstance('l1.real-hud', { textWidth: 116 });
  assert.equal(rtFrame.updateTextSlot(hr, 'timer', '1:59').tier, 1);
  assert.equal(rtFrame.getInstanceView(hr).f32[textWidthIdx], 116);
});

test('default text-width field semantics: narrow long overflow (or any width delta) falls L2 width-changed without mutating fields', () => {
  const synthetic = makeSyntheticAdvanceProvider(new Map([
    [':', 10],
    ['2', 12],
    ['5', 10],
    ['0', 12],
  ]), 12);
  assert.equal(synthetic('2:00').width, 46);
  assert.equal(synthetic('5:20').width, 44);

  const runtime = createRuntime({ templates: [hudTemplate()], advanceProvider: synthetic });
  const h = runtime.mountInstance('l1.real-hud', { textWidth: 46 });
  const template = runtime.registry.get('l1.real-hud');
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(r1.width, 46);

  const r2 = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(r2.tier, 2, '46 -> 44 changes natural width so text-width-field mode routes L2');
  assert.equal(r2.reason, 'width-changed');
  assert.equal(r2.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(r2.currentWidth, 46);
  assert.equal(r2.nextWidth, 44);
  assert.equal(view.f32[fieldIndex(template, 'textWidth')], 46);
  assert.equal(view.u32[fieldIndex(template, 'content')], r1.contentId);

  const h116 = runtime.mountInstance('l1.real-hud', { textWidth: 116 });
  const rOverflow = runtime.updateTextSlot(h116, 'timer', '2222222222222222');
  assert.equal(rOverflow.tier, 2);
  assert.equal(rOverflow.reason, 'width-changed');
  assert.equal(rOverflow.nextWidth, 16 * 12);
  assert.equal(runtime.getInstanceView(h116).f32[fieldIndex(template, 'textWidth')], 116);
});

test('fixedFrameWidth option on frame-bound text slot: 46px -> 44px L1 keeps frame f32=116, overflow >116 and extra lines fall L2', () => {
  const synthetic = makeSyntheticAdvanceProvider(new Map([
    [':', 10],
    ['2', 12],
    ['5', 10],
    ['0', 12],
  ]), 12);
  const metrics = createMetrics();
  const descriptor = hudTemplate({
    templateId: 'l1.fixed-scalar',
    componentShapeKey: 'shape:l1-fixed-scalar',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'frameWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: 116,
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider: synthetic, metrics });
  const template = runtime.registry.get('l1.fixed-scalar');
  const frameIdx = fieldIndex(template, 'frameWidth');
  const contentIdx = fieldIndex(template, 'content');
  const contentBlock = blockOffset(template, 'content');

  const h = runtime.mountInstance('l1.fixed-scalar', { frameWidth: 116 });
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(r1.reason, 'ok');
  assert.equal(r1.changed, true);
  assert.equal(r1.width, 46);
  assert.equal(r1.frameWidth, 116);
  assert.equal(r1.writes, 1, 'frame field untouched -> only SET_U32 content write');
  assert.equal(view.f32[frameIdx], 116, 'frame width field stays 116');
  assert.equal(view.u32[contentIdx], r1.contentId);
  assert.deepEqual(r1.dirtyRanges, [[contentBlock, contentBlock + 4]], 'only content field range dirtied, frame range not dirtied');
  runtime.takeDirty(h);

  const r2 = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(r2.tier, 1, 'natural width 46 -> 44 inside 116px fixed frame stays L1');
  assert.equal(r2.width, 44, 'response reports real measured natural width, not frame width');
  assert.notEqual(r2.contentId, r1.contentId);
  assert.equal(view.f32[frameIdx], 116);
  assert.equal(view.u32[contentIdx], r2.contentId);
  assert.deepEqual(r2.dirtyRanges, [[contentBlock, contentBlock + 4]]);
  runtime.takeDirty(h);

  const rSame = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(rSame.tier, 1);
  assert.equal(rSame.reason, 'same-value');
  assert.equal(rSame.changed, false);
  assert.equal(rSame.writes, 0);
  assert.deepEqual(rSame.dirtyRanges, []);
  assert.equal(view.f32[frameIdx], 116);

  const hPerCall = runtime.mountInstance('l1.fixed-scalar', { frameWidth: 116 });
  const perCallRes = updateTextSlot(runtime, hPerCall, 'timer', '5:20', { fixedFrameWidth: 116 });
  assert.equal(perCallRes.tier, 1, 'per-call options.fixedFrameWidth also activates fixed-frame mode');
  assert.equal(perCallRes.width, 44);

  // Width between 116 and 116+tolerance boundaries: overflow beyond 116 -> L2 width-exceeds-frame.
  const longText = '2:00:2:00:2:00'; // 13 glyphs * ~12 = ~154 > 116
  const naturalLong = synthetic(longText).width;
  assert.ok(naturalLong > 116, `naturalLong=${naturalLong} > 116`);
  const beforeContent = view.u32[contentIdx];
  const rOver = runtime.updateTextSlot(h, 'timer', longText);
  assert.equal(rOver.tier, 2);
  assert.equal(rOver.reason, 'width-exceeds-frame');
  assert.equal(rOver.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(rOver.changed, false);
  assert.equal(rOver.frameWidth, 116);
  assert.equal(rOver.nextWidth, naturalLong);
  assert.equal(view.f32[frameIdx], 116);
  assert.equal(view.u32[contentIdx], beforeContent, 'contentId unchanged after overflow rejection');
  assert.equal(runtime.getDirty(h).dirtyRanges.length, 0);

  // Recovery back inside frame goes L1 again (0 kernel_step).
  const rBack = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(rBack.tier, 1);
  assert.equal(view.f32[frameIdx], 116);

  // Line count isolation: narrow multi-line text must NOT slip into L1.
  const rNewline = runtime.updateTextSlot(h, 'timer', '5\n2');
  assert.equal(rNewline.tier, 2);
  assert.equal(rNewline.reason, 'line-count-changed');
  assert.equal(rNewline.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(view.u32[contentIdx], rBack.contentId);
  assert.equal(view.f32[frameIdx], 116);

  const rCrLf = runtime.updateTextSlot(h, 'timer', '5\r\n2');
  assert.equal(rCrLf.tier, 2);
  assert.equal(rCrLf.reason, 'line-count-changed');

  const snap = metrics.snapshot();
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('separate frameWidthFieldName + natural text width field: real advances width IS written to textWidth while frame stays 116', () => {
  const synthetic = makeSyntheticAdvanceProvider(new Map([
    [':', 10],
    ['2', 12],
    ['5', 10],
    ['0', 12],
  ]), 12);
  const descriptor = hudTemplate({
    templateId: 'l1.split-width',
    componentShapeKey: 'shape:l1-split-width',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'textWidth',
        contentFieldName: 'content',
        intrinsicWidthIsolation: true,
        frameWidthFieldName: 'frameWidth',
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider: synthetic });
  const template = runtime.registry.get('l1.split-width');
  const textWidthIdx = fieldIndex(template, 'textWidth');
  const frameIdx = fieldIndex(template, 'frameWidth');
  const contentIdx = fieldIndex(template, 'content');
  const twBlock = blockOffset(template, 'textWidth');
  const contentBlock = blockOffset(template, 'content');

  const h = runtime.mountInstance('l1.split-width', { frameWidth: 116, textWidth: 46 });
  const view = runtime.getInstanceView(h);

  const r1 = runtime.updateTextSlot(h, 'timer', '2:00');
  assert.equal(r1.tier, 1);
  assert.equal(view.f32[textWidthIdx], 46);
  assert.equal(view.f32[frameIdx], 116);
  runtime.takeDirty(h);

  const r2 = runtime.updateTextSlot(h, 'timer', '5:20');
  assert.equal(r2.tier, 1, '44px natural width fits inside 116px frame');
  assert.equal(r2.width, 44);
  assert.equal(view.f32[textWidthIdx], 44, 'natural text width field updated to real advances width 44');
  assert.equal(view.f32[frameIdx], 116, 'fixed frame field remains 116');
  assert.deepEqual(r2.dirtyRanges, [[twBlock, twBlock + 4], [contentBlock, contentBlock + 4]]);
  runtime.takeDirty(h);

  const wideInside = '2:00:2'; // '2:00:2' = 12+10+12+12+10+12 = 68px (<= 116)
  const wideWidth = synthetic(wideInside).width;
  assert.equal(wideWidth, 68);
  const r3 = runtime.updateTextSlot(h, 'timer', wideInside);
  assert.equal(r3.tier, 1, 'natural width 44 -> 68 changes, but stays inside fixed frame -> L1');
  assert.equal(view.f32[textWidthIdx], 68, 'real advances width update is NOT dropped');
  assert.equal(view.f32[frameIdx], 116);
  assert.notEqual(view.u32[contentIdx], r2.contentId);

  const overText = '2:00:2:00:2:00';
  const overWidth = synthetic(overText).width;
  assert.ok(overWidth > 116);
  const r4 = runtime.updateTextSlot(h, 'timer', overText);
  assert.equal(r4.tier, 2);
  assert.equal(r4.reason, 'width-exceeds-frame');
  assert.equal(r4.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(r4.nextWidth, overWidth);
  assert.equal(view.f32[textWidthIdx], 68);
  assert.equal(view.f32[frameIdx], 116);

  // Per-call frameWidthFieldName on a plain slot without descriptor config.
  const hPlain = runtime.mountInstance('l1.split-width', { frameWidth: 116, textWidth: 46 });
  const rPlain = runtime.updateTextSlot(hPlain, 'timer', '5:20', { frameWidthFieldName: 'frameWidth' });
  assert.equal(rPlain.tier, 1);
  assert.equal(runtime.getInstanceView(hPlain).f32[frameIdx], 116);
});

test('widthTolerancePx allows bounded tolerance while overflowing tolerance falls L2', () => {
  const advanceProvider = (text) => text.length * 10;
  const descriptor = hudTemplate({
    templateId: 'l1.tolerance',
    componentShapeKey: 'shape:l1-tolerance',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'frameWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: 116,
        widthTolerancePx: 10,
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider });
  const template = runtime.registry.get('l1.tolerance');
  const frameIdx = fieldIndex(template, 'frameWidth');

  const h = runtime.mountInstance('l1.tolerance', { frameWidth: 116 });
  const inside = runtime.updateTextSlot(h, 'timer', '123456789012'); // 120 <= 126
  assert.equal(inside.tier, 1);
  assert.equal(inside.width, 120);
  assert.equal(runtime.getInstanceView(h).f32[frameIdx], 116);

  const outside = runtime.updateTextSlot(h, 'timer', '1234567890123'); // 130 > 126
  assert.equal(outside.tier, 2);
  assert.equal(outside.reason, 'width-exceeds-frame');
  assert.equal(outside.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(outside.maxWidth, 126);
  assert.equal(outside.nextWidth, 130);
});

test('fixedLineCount and provider lineCount admission: wrapping line-count changes fall L2 with explicit reason', () => {
  const advanceProvider = (text) => {
    const lines = text.split('\n');
    let maxW = 0;
    for (const line of lines) maxW = Math.max(maxW, line.length * 8);
    return { width: maxW, lineCount: lines.length };
  };
  const descriptor = hudTemplate({
    templateId: 'l1.line-count',
    componentShapeKey: 'shape:l1-line-count',
    slots: [
      {
        name: 'timer',
        type: 'text',
        fieldName: 'frameWidth',
        intrinsicWidthIsolation: true,
        fixedFrameWidth: 116,
        fixedLineCount: 2,
      },
    ],
  });
  const runtime = createRuntime({ templates: [descriptor], advanceProvider });
  const h = runtime.mountInstance('l1.line-count', { frameWidth: 116 });
  const view = runtime.getInstanceView(h);
  const contentIdx = fieldIndex(runtime.registry.get('l1.line-count'), 'content');

  const twoLines = runtime.updateTextSlot(h, 'timer', '2:00\n1:59');
  assert.equal(twoLines.tier, 1, 'fixedLineCount=2 admits 2-line result when width fits');
  assert.equal(view.u32[contentIdx], twoLines.contentId);

  const threeLines = runtime.updateTextSlot(h, 'timer', '2:00\n1:59\n5:20');
  assert.equal(threeLines.tier, 2);
  assert.equal(threeLines.reason, 'line-count-changed');
  assert.equal(threeLines.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(view.u32[contentIdx], twoLines.contentId);

  // M26 createTextAdvanceProvider returns NaN when whiteSpace wraps into >1 line -> M20 L2 advance-provider-missing.
  const m26Provider = createTextAdvanceProvider({
    fontKeyId: 1,
    advancesRef: { resolveBaseAdvance: () => 30 },
    advanceResolverArg: 'fontKeyId_cp',
    availWidth: 116,
    fixedWidth: 116,
    intrinsicWidthIsolation: true,
    whiteSpace: 'normal',
  }, {});
  const rM26 = runtime.updateTextSlot(h, 'timer', '2:00 1:59 5:20 2:00', { advanceProvider: m26Provider });
  assert.equal(rM26.tier, 2);
  assert.equal(rM26.reason, 'advance-provider-missing');
  assert.equal(rM26.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);
  assert.equal(view.u32[contentIdx], twoLines.contentId);
});

test('fixed-frame mode preserves hard guards: non-isolated, pinned, provider failure, and invalid config', () => {
  const baseSlots = [
    { name: 'okSlot', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true, fixedFrameWidth: 116 },
    { name: 'looseSlot', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: false, fixedFrameWidth: 116 },
  ];
  const descriptor = hudTemplate({ templateId: 'l1.guards', componentShapeKey: 'shape:l1-guards', slots: baseSlots });
  let providerCalls = 0;
  const runtime = createRuntime({
    templates: [descriptor],
    advanceProvider: () => {
      providerCalls += 1;
      return { width: 46.7109375 };
    },
  });

  const hLoose = runtime.mountInstance('l1.guards');
  const loose = runtime.updateTextSlot(hLoose, 'looseSlot', '2:00');
  assert.equal(loose.tier, 2);
  assert.equal(loose.reason, 'text-slot-not-isolated');
  assert.equal(loose.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(providerCalls, 0, 'non-isolated guard runs before advanceProvider');

  const h = runtime.mountInstance('l1.guards', { textWidth: 116 });
  const view = runtime.getInstanceView(h);
  const contentIdx = fieldIndex(runtime.registry.get('l1.guards'), 'content');
  assert.equal(runtime.updateTextSlot(h, 'okSlot', '2:00').tier, 1);

  const miss = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: undefined, fixedFrameWidth: 116 });
  // options.advanceProvider undefined falls back to runtime.advanceProvider; explicit null disables it:
  assert.equal(miss.tier, 1);
  const noProv = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: null, fixedFrameWidth: 116 });
  assert.equal(noProv.tier, 2);
  assert.equal(noProv.reason, 'advance-provider-missing');
  assert.equal(noProv.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);

  const nan = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: () => NaN });
  assert.equal(nan.tier, 2);
  assert.equal(nan.reason, 'advance-provider-missing');
  assert.equal(nan.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);

  const threw = runtime.updateTextSlot(h, 'okSlot', '3:00', { advanceProvider: () => { throw new Error('char miss'); } });
  assert.equal(threw.tier, 2);
  assert.equal(threw.reason, 'advance-provider-error');
  assert.equal(threw.reasonCode, FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS);

  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { frameWidthFieldName: 'missingField' }), /unknown frameWidthFieldName/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { frameWidthFieldName: 'content' }), /must reference an f32 field/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { frameWidthFieldName: '' }), /non-empty string/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { fixedFrameWidth: -5 }), /fixedFrameWidth/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { fixedFrameWidth: NaN }), /fixedFrameWidth/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { widthTolerancePx: -1 }), /widthTolerancePx/);
  assert.throws(() => runtime.updateTextSlot(h, 'okSlot', '3:00', { fixedFrameWidth: 116, fixedLineCount: 0 }), /fixedLineCount/);

  for (const reason of [
    noProv.reason, nan.reason, threw.reason,
  ]) assert.ok(typeof reason === 'string');
  assert.equal(view.f32[fieldIndex(runtime.registry.get('l1.guards'), 'textWidth')], 116);

  for (let i = 0; i < 6; i += 1) runtime.fallbackToL3(h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  const blocked = runtime.updateTextSlot(h, 'okSlot', '3:00');
  assert.equal(blocked.tier, 3);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
});

test('default mode remains 100% unchanged when no fixed-frame config is present', () => {
  const runtime = createRuntime({
    templates: [hudTemplate()],
    advanceProvider: () => ({ width: 46.7109375 }),
  });
  const h = runtime.mountInstance('l1.real-hud', { textWidth: 116 });
  const res = runtime.updateTextSlot(h, 'timer', '2:00', { widthTolerancePx: undefined });
  assert.equal(res.tier, 2);
  assert.equal(res.reason, 'width-changed');
  assert.equal(res.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(res.currentWidth, 116);
  assert.equal(res.nextWidth, Math.fround(46.7109375));

  const equal = runtime.updateTextSlot(h, 'timer', '2:00', { advanceProvider: () => 116 });
  assert.equal(equal.tier, 1);
  assert.equal(equal.writes, 2);
  assert.deepEqual(equal.dirtyRanges, [[0, 4], [blockOffset(runtime.registry.get('l1.real-hud'), 'content'), blockOffset(runtime.registry.get('l1.real-hud'), 'content') + 4]]);
});
