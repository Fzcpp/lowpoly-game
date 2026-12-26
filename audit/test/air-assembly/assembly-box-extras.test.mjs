import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { STYLE_U32 } from '../../src/air-contracts/style-contract.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  firstFontFamilyName,
  fontDescriptorFromStyle,
  normalizeFontFamily,
  parseFamilyListInput,
} from '../../src/air-assembly/font-engine.mjs';
import { parseFontFamilyList, parseFontFamilyName } from '../../src/air-runtime/render-plan.mjs';
import {
  assertClose,
  buildTestTtf,
  createFakePlatform,
  createMockGL2,
  decodeDrawInstances,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const LATIN = buildTestTtf({ codePoints: [65, 86], advances: [600, 620] });
const CJK = buildTestTtf({ codePoints: [0x4e00], advances: [1000] });
const MIXED_TEXT = 'A\u4e00';

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) assertClose(assert, actual[i], expected[i], eps, `index ${i}`);
}

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 800, height: 600, dpr: 1 },
    decodeImage: options.decodeImage,
  });
  const assemblyOptions = { ...(options.assembly || {}) };
  if (options.backdropTexture === true && assemblyOptions.externalTextures === undefined) {
    assemblyOptions.externalTextures = { 0: gl.createTexture() };
  }
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    ...assemblyOptions,
  });
  return { gl, platform, handle };
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function patchedDrawPlan(input, packed, ctx) {
    plans.push(input);
    return original.call(handle.renderer, input, packed, ctx);
  };
  return plans;
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

test('assembly bridges clip-path, filter chain, font-variant-numeric and backdrop-filter blur through real resolver', async () => {
  const { gl, handle } = build({
    backdropTexture: true,
    html: '<div class="glass" style="background:#102030;clip-path:polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%);filter:blur(2px) brightness(1.1);font-variant-numeric:tabular-nums;backdrop-filter:blur(3px) blur(4px);width:60px;height:40px"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const plan = plans[0];
    assert.ok(plan, 'drawPlan received the render plan');
    const background = plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background');
    assert.ok(background, 'background box item emitted');
    assert.equal(background.clipPath.type, 'polygon');
    assert.equal(background.clipPath.points.length, 4);
    assert.deepEqual(background.filter, [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1.1 }]);
    assert.deepEqual(background.fontVariantNumeric, ['tabular-nums']);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 3 }, { type: 'blur', value: 4 }]);

    const blurItem = plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'BACKDROP_BLUR item emitted from resolver extras');
    assert.equal(blurItem.blur, 5);
    assert.equal(blurItem.backdropBlur, 5);
    assert.deepEqual(blurItem.extra, [5, 0, 0, 0]);
    assert.deepEqual(blurItem.backdropFilter, [{ type: 'blur', value: 3 }, { type: 'blur', value: 4 }]);
    assert.equal(plan.backdropBlurs.length, 1);
    assert.equal(plan.backdropBlurs[0].blur, 5);
    const backdropInstance = decodeDrawInstances(gl).find((instance) => instance.params[0] === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(backdropInstance, 'packed BACKDROP_BLUR instance drawn');
    assertClose(assert, backdropInstance.extra[0], 5, 1e-6, 'aExtra carries the composed blur radius');

    const el = handle.doc.querySelector('.glass');
    const extras = handle.styleResolver.getBoxExtras(el);
    assert.notEqual(blurItem.clipPath, extras.clipPath, 'plan item clipPath is cloned metadata');
    assert.notEqual(blurItem.backdropFilter, extras.backdropFilter, 'plan item backdropFilter is cloned metadata');
  } finally {
    closeHandle(handle);
  }
});

test('assembly IMG object-fit contain + object-position from resolver extras drives M544 sizing', async () => {
  const { gl, handle } = build({
    html: '<img class="hero" src="hero.png" style="display:block;width:100px;height:100px">',
    cssTexts: ['.hero { object-fit: contain; object-position: left top; }'],
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 400, height: 100 }),
    assembly: { images: ['hero.png'] },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const imageItem = plans[0].items.find((item) => item.role === 'image');
    assert.ok(imageItem, 'image item emitted');
    assert.equal(imageItem.objectFit, 'contain');
    assert.equal(imageItem.objectPosition, 'left top');
    assertClose(assert, imageItem.rect[2], 100);
    assertClose(assert, imageItem.rect[3], 25, 1e-4, 'contain fits 400x100 into 100x100');
    assertClose(assert, imageItem.contentRect[2], 100);
    assertClose(assert, imageItem.contentRect[3], 100);
    assertClose(assert, imageItem.rect[0], imageItem.contentRect[0], 1e-4, 'left aligns with content box start');
    assertClose(assert, imageItem.rect[1], imageItem.contentRect[1], 1e-4, 'top aligns with content box start');
    closeArray(imageItem.uvRect, [0, 0, 1, 1]);
    assert.equal(plans[0].images[0].objectFit, 'contain');
    const quad = decodeDrawInstances(gl).find((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD);
    assert.ok(quad);
    assertClose(assert, quad.posSize[2], 100);
    assertClose(assert, quad.posSize[3], 25, 1e-4);
    closeArray(quad.uv, [0, 0, 1, 1]);
  } finally {
    closeHandle(handle);
  }
});

test('assembly IMG cover + right-bottom position from resolver extras crops the UV window', async () => {
  const { handle } = build({
    html: '<img class="hero" src="hero.png" style="display:block;width:100px;height:100px">',
    cssTexts: ['.hero { object-fit: cover; object-position: right bottom; }'],
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 400, height: 100 }),
    assembly: { images: ['hero.png'] },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const imageItem = plans[0].items.find((item) => item.role === 'image');
    assert.equal(imageItem.objectFit, 'cover');
    assert.equal(imageItem.objectPosition, 'right bottom');
    assertClose(assert, imageItem.rect[2], 100);
    assertClose(assert, imageItem.rect[3], 100);
    closeArray(imageItem.uvRect, [0.75, 0, 1, 1]);
    assert.equal(plans[0].images[0].objectFit, 'cover');
  } finally {
    closeHandle(handle);
  }
});

test('assembly IMG with only clip-path gets resolver default fill geometry plus structured clipPath metadata', async () => {
  const { handle } = build({
    html: '<img class="clipped" src="hero.png" style="display:block;width:100px;height:100px">',
    cssTexts: ['.clipped { clip-path: polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%); }'],
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 400, height: 100 }),
    assembly: { images: ['hero.png'] },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const imageItem = plans[0].items.find((item) => item.role === 'image');
    assert.equal(imageItem.objectFit, 'fill', 'resolver extras default object-fit fill applies explicit M544 geometry');
    assertClose(assert, imageItem.rect[2], 100);
    assertClose(assert, imageItem.rect[3], 100);
    assert.deepEqual(imageItem.contentRect, imageItem.rect, 'fill concrete size equals the content box');
    assert.equal(imageItem.clipPath.type, 'polygon');
    assert.equal(imageItem.clipPath.points.length, 4);
    assert.equal(plans[0].images[0].objectFit, 'fill');
  } finally {
    closeHandle(handle);
  }
});

test('assembly backdrop-filter without blur emits no BACKDROP_BLUR item and keeps metadata only', async () => {
  const { gl, handle } = build({
    html: '<div class="tint" style="background:#223344;backdrop-filter:grayscale(1);width:60px;height:40px"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const plan = plans[0];
    assert.equal(plan.items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false);
    assert.deepEqual(plan.backdropBlurs, []);
    const background = plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background');
    assert.deepEqual(background.backdropFilter, [{ type: 'grayscale', value: 1 }]);
    assert.equal('backdropBlur' in background, false);
    assert.equal(decodeDrawInstances(gl).some((instance) => instance.params[0] === RENDER_KIND.BACKDROP_BLUR), false);
  } finally {
    closeHandle(handle);
  }
});

test('assembly nodes without box-extras declarations keep legacy item shapes and null getBoxExtras', async () => {
  const { handle } = build({
    html: '<div class="plain" style="width:40px;height:20px;background:#ff0000"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const item = plans[0].items.find((entry) => entry.kind === RENDER_KIND.BOX);
    for (const key of ['clipPath', 'filter', 'backdropFilter', 'fontVariantNumeric', 'objectFit', 'objectPosition']) {
      assert.equal(Object.prototype.hasOwnProperty.call(item, key), false, `plain node item must not expose ${key}`);
    }
    assert.equal(handle.styleResolver.getBoxExtras(handle.doc.querySelector('.plain')), null);
  } finally {
    closeHandle(handle);
  }
});

test('assembly consults resolver getBoxExtras once per node per frame and refreshes the cache next frame', async () => {
  const { handle } = build({
    backdropTexture: true,
    html: '<div class="glass" style="background:#102030;backdrop-filter:blur(4px);width:40px;height:20px"></div><div class="plain" style="width:20px;height:20px;background:#00ff00"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const resolver = handle.styleResolver;
    const originalGet = resolver.getBoxExtras.bind(resolver);
    const counts = new Map();
    resolver.getBoxExtras = (node, pseudo) => {
      counts.set(node, (counts.get(node) || 0) + 1);
      return originalGet(node, pseudo);
    };
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true, first.error || 'first frame failed');
    assert.ok(counts.size > 0, 'resolver getBoxExtras was consulted');
    assert.equal([...counts.values()].every((count) => count === 1), true, 'each visited node consults getBoxExtras once per frame');
    assert.equal(plans[0].items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), true);

    const clean = handle.renderFrame(20);
    assert.equal(clean.rendered, false);
    assert.equal(clean.reason, 'clean');
    assert.equal([...counts.values()].every((count) => count === 1), true, 'clean frame does not rebuild the plan');

    const glass = handle.doc.querySelector('.glass');
    handle.runtime.handleDirty([{ node: glass, mask: DIRTY.STYLE }]);
    const second = handle.renderFrame(30);
    assert.equal(second.rendered, true, second.error || 'second frame failed');
    assert.equal([...counts.values()].every((count) => count === 2), true, 'per-frame cache resets on the next built frame');
  } finally {
    closeHandle(handle);
  }
});

test('assembly preserves quoted multi-family CSS lists natively without re-encoding the resolver side table', async () => {
  const { platform, handle } = build({
    html: `<div style='font-family: "LatinFace", "CjkFace"; font-size: 20px; color: #fff; width: 200px; height: 40px'>${MIXED_TEXT}</div>`,
    assembly: {
      fontFaces: [
        { family: 'LatinFace', bytes: LATIN },
        { family: 'CjkFace', bytes: CJK },
      ],
    },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    assert.equal(result.drawnGlyphs, 2);
    assert.deepEqual(
      platform.__state.rasterizeCalls.map((call) => [call.codePoint, call.font.family]),
      [[65, 'LatinFace'], [0x4e00, 'CjkFace']],
    );
    assert.equal(handle.diagnostics().renderedRuns[0].rect[2], 32, 'runtime layout measured the full CSS family chain');
    const el = handle.doc.querySelector('div');
    const record = handle.styleResolver.resolveNode(el, { viewport: { width: 800, height: 600 } });
    const strId = record.u32[STYLE_U32.FONT_FAMILY_STR_ID];
    const resolved = handle.styleResolver.resolveTree(handle.root, { viewport: { width: 800, height: 600 } });
    assert.equal(resolved.sideTables.fontFamilies[strId], '"LatinFace", "CjkFace"', 'resolver side table stays raw, not re-encoded');
  } finally {
    closeHandle(handle);
  }
});

test('assembly font engine measures full family lists from fontFamilyCss / fontFamilyList / family list strings', async () => {
  const { handle } = build({
    html: '<div></div>',
    assembly: {
      fontFaces: [
        { family: 'LatinFace', bytes: LATIN },
        { family: 'CjkFace', bytes: CJK },
      ],
      fontFamilies: ['LatinFace'],
    },
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const engine = handle.fontEngine;
    assert.equal(engine.measureText(MIXED_TEXT, { fontFamily: 'LatinFace', fontSize: 20 }).width, 22);
    assert.equal(
      engine.measureText(MIXED_TEXT, { fontFamilyCss: '"LatinFace", "CjkFace"', fontSize: 20 }).width,
      32,
      'fontFamilyCss full list reaches multi-face metrics',
    );
    assert.equal(
      engine.measureText(MIXED_TEXT, { fontFamilyList: ['LatinFace', 'CjkFace'], fontSize: 20 }).width,
      32,
      'fontFamilyList name array reaches multi-face metrics',
    );
    assert.equal(
      engine.measureText(MIXED_TEXT, { fontFamily: 'LatinFace, CjkFace', fontSize: 20 }).width,
      32,
      'comma-separated family list string reaches multi-face metrics',
    );
    assert.equal(
      engine.measureText(MIXED_TEXT, { family: 'LatinFace', familyCss: '"LatinFace", "CjkFace"', fontSize: 20 }).width,
      32,
      'descriptor familyCss alias is accepted too',
    );
    const layout = engine.layoutText({
      text: MIXED_TEXT,
      font: { fontFamilyList: ['LatinFace', 'CjkFace'], sizePx: 20 },
    });
    const layoutList = engine.layoutText({
      text: MIXED_TEXT,
      font: { fontFamily: 'LatinFace, CjkFace', sizePx: 20 },
    });
    assertClose(assert, layout.width, layoutList.width, 1e-6, 'layoutText accepts both full-list descriptor shapes');
    assert.ok(layout.width > 0);
  } finally {
    closeHandle(handle);
  }
});

test('font-engine full-list helpers preserve single-name compatibility and canonical descriptor fields', () => {
  assert.equal(firstFontFamilyName('"Latin Face", CjkFace'), 'Latin Face');
  assert.equal(firstFontFamilyName(['Alpha', 'Beta']), 'Alpha');
  assert.equal(normalizeFontFamily('"Times New Roman", serif', 'font'), 'Times New Roman');
  assert.equal(normalizeFontFamily('', 'fallback'), 'fallback');
  assert.equal(parseFontFamilyName('"Latin Face", CjkFace'), 'Latin Face');

  assert.deepEqual(parseFamilyListInput(['LatinFace', 'CjkFace']), {
    names: ['LatinFace', 'CjkFace'],
    css: 'LatinFace, CjkFace',
  });
  assert.deepEqual(parseFamilyListInput('"Foo, Bar", serif'), {
    names: ['Foo, Bar', 'serif'],
    css: '"Foo, Bar", serif',
  });
  assert.equal(parseFamilyListInput(''), null);
  assert.equal(parseFamilyListInput(null), null);

  const fromList = fontDescriptorFromStyle({ fontFamilyList: ['LatinFace', 'CjkFace'], fontSize: 20 }, 'font', 16);
  assert.equal(fromList.family, 'LatinFace', 'primary family stays single-name for compat');
  assert.deepEqual(fromList.familyList, ['LatinFace', 'CjkFace']);
  assert.equal(fromList.familyCss, 'LatinFace, CjkFace');
  assert.equal(fromList.sizePx, 20);
  assert.equal(fromList.weight, 400);
  assert.equal(fromList.style, 'normal');

  const fromCss = fontDescriptorFromStyle({ fontFamilyCss: '"A B", serif', fontWeight: 700, fontSize: 18 });
  assert.equal(fromCss.family, 'A B');
  assert.deepEqual(fromCss.familyList, ['A B', 'serif']);
  assert.equal(fromCss.familyCss, 'A B, serif');
  assert.equal(fromCss.weight, 700);
  assert.equal(fromCss.sizePx, 18);

  const fromPlain = fontDescriptorFromStyle({ fontFamily: '"Segoe UI", sans-serif', fontSize: 16 });
  assert.equal(fromPlain.family, 'Segoe UI');
  assert.deepEqual(fromPlain.familyList, ['Segoe UI', 'sans-serif']);
  assert.equal(fromPlain.familyCss, 'Segoe UI, sans-serif');
  assert.equal(fontDescriptorFromStyle(null, 'fallback', 22).family, 'fallback');
  assert.equal(fontDescriptorFromStyle(null, 'fallback', 22).familyList, null);
  assert.deepEqual(parseFontFamilyList('LatinFace, CjkFace'), ['LatinFace', 'CjkFace']);
});

test('assembly combines resolver side tables (gradient) with box extras in one frame', async () => {
  const { gl, handle } = build({
    backdropTexture: true,
    html: '<div class="panel" style="width:80px;height:60px;background:linear-gradient(90deg, #ff0000, #0000ff);backdrop-filter:blur(2px);object-fit:cover"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame failed');
    const plan = plans[0];
    assert.ok(plan.items.some((item) => item.kind === RENDER_KIND.LINEAR_GRAD), 'resolver gradient side table still drives gradient emission');
    const blurItem = plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'box extras backdrop blur drives BACKDROP_BLUR alongside the gradient');
    assert.equal(blurItem.blur, 2);
    assert.equal(blurItem.backdropFilter.length, 1);
    const gradientItem = plan.items.find((item) => item.kind === RENDER_KIND.LINEAR_GRAD);
    assert.equal(gradientItem.backdropFilter.length, 1, 'element metadata is mirrored on element paint items');
    assert.equal(decodeDrawInstances(gl).some((instance) => instance.params[0] === RENDER_KIND.LINEAR_GRAD), true);
  } finally {
    closeHandle(handle);
  }
});
