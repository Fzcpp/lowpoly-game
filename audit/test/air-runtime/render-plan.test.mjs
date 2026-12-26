import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_KIND,
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  writeInstance,
  createStyleRecord,
  writeStyleDefaults,
  writeStyleF32,
  writeStyleU32,
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  STYLE_U32,
  NODE_FLAGS,
} from '../../src/air-contracts/index.mjs';
import {
  buildRenderPlan,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  normalizeStyle,
  normalizeRect,
  normalizeColor4,
  normalizeViewport,
} from '../../src/air-runtime/render-plan.mjs';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) close(actual[i], expected[i], eps, `index ${i}: ${actual[i]} ~= ${expected[i]}`);
}

function fieldOffset(name) {
  const attrib = INSTANCE_ATTRIBS.find((a) => a.name === name);
  assert.ok(attrib, `missing attrib ${name}`);
  return attrib.offsetFloats;
}

function makeBasicScene() {
  const textNode = { nodeType: 3, nodeId: 10, textContent: 'Hi' };
  const a = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const b = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [a, b] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [a, { x: 10, y: 10, width: 40, height: 20 }],
    [b, { x: 10, y: 40, width: 40, height: 20 }],
    [textNode, { x: 12, y: 12, width: 20, height: 16 }],
  ]);
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1], radius: [4, 3, 2, 1], borderWidth: 2, borderColor: [0, 1, 0, 1] }],
    [a, { bgColor: [0, 0, 1, 1], color: [1, 1, 0, 1] }],
    [b, { bgColor: [0, 0.5, 0, 1] }],
  ]);
  const styleOf = (node) => styles.get(node) || null;
  const layoutOf = (node) => rects.get(node) || null;
  const textRunsProvider = (node) => {
    if (node.nodeType !== 3) return null;
    return {
      runs: [{
        text: 'Hi',
        rect: [12, 12, 20, 16],
        glyphs: [
          { rect: [12, 12, 10, 16], uvs: [0, 0, 0.5, 1], textureRef: 3 },
          { rect: [22, 12, 10, 16], uvs: [0.5, 0, 1, 1], textureRef: 3 },
        ],
      }],
    };
  };
  return { root, styleOf, layoutOf, textRunsProvider, nodes: { root, a, b, textNode } };
}

test('buildRenderPlan emits items in DOM paint order: own background/border, child subtrees, text glyphs', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120 },
  });
  assert.deepEqual(plan.items.map((i) => i.kind), [
    RENDER_KIND.BOX, RENDER_KIND.BOX, RENDER_KIND.GLYPH, RENDER_KIND.GLYPH, RENDER_KIND.BOX,
  ]);
  assert.deepEqual(plan.items.map((i) => i.nodeId), [1, 2, 10, 10, 3]);
  assert.deepEqual(plan.items.map((i) => i.role), ['background', 'background', 'glyph', 'glyph', 'background']);
  assert.equal(plan.itemCount, 5);

  const rootBox = plan.items[0];
  assert.deepEqual(rootBox.rect, [0, 0, 100, 80]);
  assert.deepEqual(rootBox.radius, [4, 3, 2, 1]);
  assert.deepEqual(rootBox.color, [1, 0, 0, 1]);
  assert.deepEqual(rootBox.borderColor, [0, 1, 0, 1]);
  assert.equal(rootBox.borderWidth, 2);
  assert.deepEqual(rootBox.matrix, [1, 0, 0, 1, 0, 0]);
  assert.equal(rootBox.clipRect, null);
  assert.equal(rootBox.textureRef, null);
  assert.equal(rootBox.glyphUvs, null);
  assert.equal(rootBox.auxHandle, -1);
  assert.deepEqual(rootBox.extra.slice(0, 2), [2, 1]);

  assert.equal(plan.boxes.length, 3);
  assert.deepEqual(plan.boxes.map((b) => [b.nodeId, b.itemIndex, b.role]), [[1, 0, 'background'], [2, 1, 'background'], [3, 4, 'background']]);
  assert.equal(plan.boxes[0].borderWidth, 2);

  const glyph0 = plan.items[2];
  assert.deepEqual(glyph0.rect, [12, 12, 10, 16]);
  assert.deepEqual(glyph0.color, [1, 1, 0, 1]);
  assert.deepEqual(glyph0.glyphUvs, [0, 0, 0.5, 1]);
  assert.equal(glyph0.textureRef, 3);
  assert.equal(glyph0.texOrAtlasPage, 3);
  assert.equal(glyph0.role, 'glyph');
  assert.deepEqual(glyph0.extra.slice(0, 2), [16, 1]);
  assert.equal(plan.items[3].textureRef, 3);

  assert.equal(plan.textRuns.length, 1);
  assert.deepEqual(plan.textRuns[0], {
    text: 'Hi',
    rect: [12, 12, 20, 16],
    glyphCount: 2,
    source: 'air',
    instanceIndex: 2,
  });
  assert.deepEqual(plan.texturePages, [0, 3]);
  assert.equal(plan.images.length, 0);
});

test('buildRenderPlan converts layout coords to screen logical pixels using viewport scroll offsets', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120, scrollX: 5, scrollY: 7, dpr: 2 },
  });
  assert.deepEqual(plan.items[0].rect, [-5, -7, 100, 80]);
  assert.deepEqual(plan.items[1].rect, [5, 3, 40, 20]);
  assert.deepEqual(plan.items[2].rect, [7, 5, 10, 16]);
  assert.deepEqual(plan.textRuns[0].rect, [7, 5, 20, 16]);
  assert.deepEqual(plan.viewport, { width: 200, height: 120, scrollX: 5, scrollY: 7, dpr: 2 });
});

test('buildRenderPlan resolves shadow/transform/gradient side-table handles (array, Map, function, inline)', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const styleOf = () => ({
    gradRef: 2,
    transformRef: 1,
    shadowRef: 0,
    bgColor: [0, 0, 0, 0],
  });
  const layoutOf = () => ({ x: 0, y: 0, width: 100, height: 50 });
  const sideTables = {
    gradient: [null, null, { kind: 'radial', stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]], radius: 12 }],
    transform: [null, [1, 0, 0, 1, 5, 6]],
    shadow: [{ x: 1, y: 2, blur: 4, spread: 3, color: [0, 0, 0, 0.5] }],
  };
  const plan = buildRenderPlan({ root: node, styleOf, layoutOf, sideTables, viewport: { width: 200, height: 200 } });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role]), [
    [RENDER_KIND.BOX, 'shadow'],
    [RENDER_KIND.RADIAL_GRAD, 'gradient'],
  ]);
  const shadow = plan.items[0];
  assert.deepEqual(shadow.rect, [-2, -1, 106, 56]);
  assert.deepEqual(shadow.color, [0, 0, 0, 0.5]);
  assert.equal(shadow.auxHandle, 0);
  assert.deepEqual(shadow.shadow, { x: 1, y: 2, blur: 4, spread: 3, color: [0, 0, 0, 0.5] });
  assert.deepEqual(shadow.extra, [0, 1, 4, 3]);
  assert.deepEqual(shadow.matrix, [1, 0, 0, 1, 5, 6]);
  assert.equal(plan.boxes.length, 0, 'shadow boxes are not element boxes');

  const grad = plan.items[1];
  assert.equal(grad.auxHandle, 2);
  assert.deepEqual(grad.color, [1, 0, 0, 1]);
  assert.equal(grad.gradient.kind, 'radial');
  assert.equal(grad.gradient.stops.length, 2);
  assert.deepEqual(grad.extra, [2, 1, 0, 12]);
  assert.deepEqual(grad.matrix, [1, 0, 0, 1, 5, 6]);

  const mapTables = {
    gradient: new Map([[4, { kind: 'linear', stops: [[0, [0, 1, 0, 1]]], angle: 90 }]]),
    transform: (handle) => (handle === 9 ? [2, 0, 0, 2, 1, 2] : null),
    shadow: { 3: { x: -1, y: -2, blur: 2, spread: 0, color: [0, 0, 0, 0.25] } },
  };
  const plan2 = buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 4, transformRef: 9, shadowRef: 3 }),
    layoutOf,
    sideTables: mapTables,
    viewport: { width: 200, height: 200 },
  });
  assert.deepEqual(plan2.items.map((i) => i.kind), [RENDER_KIND.BOX, RENDER_KIND.LINEAR_GRAD]);
  assert.equal(plan2.items[0].auxHandle, 3);
  assert.equal(plan2.items[1].auxHandle, 4);
  assert.deepEqual(plan2.items[1].matrix, [2, 0, 0, 2, 1, 2]);
  assert.deepEqual(plan2.items[1].extra, [1, 1, 90, 0]);

  const inlinePlan = buildRenderPlan({
    root: node,
    styleOf: () => ({
      shadow: { x: 0, y: 4, blur: 8, spread: 1, color: [0, 0, 0, 0.4] },
      gradient: { kind: 'linear', stops: [[0, [1, 1, 1, 1]], [1, [0, 0, 0, 1]]] },
      transform: [1, 0, 0.5, 1, 0, 0],
    }),
    layoutOf,
    viewport: { width: 200, height: 200 },
  });
  assert.deepEqual(inlinePlan.items.map((i) => i.kind), [RENDER_KIND.BOX, RENDER_KIND.LINEAR_GRAD]);
  assert.equal(inlinePlan.items[0].auxHandle, -1);
  assert.equal(inlinePlan.items[1].auxHandle, -1);
  assert.deepEqual(inlinePlan.items[1].matrix, [1, 0, 0.5, 1, 0, 0]);

  const noTablePlan = buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 5, transformRef: 2, shadowRef: 1, bgColor: [0.2, 0.3, 0.4, 1] }),
    layoutOf,
    viewport: { width: 200, height: 200 },
  });
  assert.deepEqual(noTablePlan.items.map((i) => i.kind), [RENDER_KIND.BOX]);
  assert.deepEqual(noTablePlan.items[0].matrix, [1, 0, 0, 1, 0, 0]);
});

test('buildRenderPlan orders children by zIndex: negative ascending, zero in tree order, positive ascending (stable)', () => {
  const mk = (id, z) => ({ nodeId: id, tagName: 'DIV', childNodes: [], __z: z });
  const children = [mk(10, 2), mk(11, -1), mk(12, 0), mk(13, 2), mk(14, 1), mk(15, -3), mk(16, undefined)];
  const root = { nodeId: 1, tagName: 'DIV', childNodes: children };
  const styleOf = (n) => (n === root ? {} : { bgColor: [0.1, 0.1, 0.1, 1], zIndex: n.__z === undefined ? 0 : n.__z });
  const layoutOf = (n) => ({ x: 0, y: 0, width: 10, height: 10 });
  const plan = buildRenderPlan({ root, styleOf, layoutOf, viewport: { width: 50, height: 50 } });
  // root has no background; children sorted: -3 (15), -1 (11), 0 (12, 16 in tree order), 1 (14), 2 (10, 13 in tree order)
  assert.deepEqual(plan.items.map((i) => i.nodeId), [15, 11, 12, 16, 14, 10, 13]);
});

test('buildRenderPlan clips overflow-hidden descendants to the padding box and culls fully clipped items', () => {
  const grandKept = { nodeId: 21, tagName: 'DIV', childNodes: [] };
  const grandCulled = { nodeId: 22, tagName: 'DIV', childNodes: [] };
  const inside = { nodeId: 11, tagName: 'DIV', childNodes: [grandKept, grandCulled] };
  const partial = { nodeId: 12, tagName: 'DIV', childNodes: [] };
  const outside = { nodeId: 13, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [inside, partial, outside] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [inside, { x: 10, y: 10, width: 20, height: 20 }],
    [grandKept, { x: 25, y: 10, width: 15, height: 10 }],
    [grandCulled, { x: 30, y: 12, width: 10, height: 10 }],
    [partial, { x: 90, y: 10, width: 40, height: 20 }],
    [outside, { x: 120, y: 10, width: 20, height: 20 }],
  ]);
  const styles = new Map([
    [root, { overflowX: OVERFLOW.HIDDEN, bgColor: [0, 0, 0, 1] }],
    [inside, { bgColor: [1, 0, 0, 1], overflowX: OVERFLOW.SCROLL, borderWidth: 2, borderColor: [0, 0, 1, 1] }],
    [grandKept, { bgColor: [0, 1, 0, 1] }],
    [grandCulled, { bgColor: [0, 1, 0, 1] }],
    [partial, { bgColor: [0, 0, 1, 1] }],
    [outside, { bgColor: [0, 0, 1, 1] }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => i.nodeId), [1, 11, 21, 12]);
  assert.equal(plan.items[0].clipRect, null, 'root owns parent (unclipped) region');
  assert.deepEqual(plan.items[1].clipRect, [0, 0, 100, 100], 'inside is clipped by root overflow');
  assert.deepEqual(plan.items[2].clipRect, [12, 12, 16, 16], 'grandchild clipped to inside padding box (border inset)');
  assert.deepEqual(plan.items[3].clipRect, [0, 0, 100, 100]);
  assert.deepEqual(plan.items[3].rect, [90, 10, 40, 20], 'partial overflow keeps full rect with clip');

  const scrolled = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    viewport: { width: 100, height: 100, scrollX: 4, scrollY: 6 },
  });
  assert.deepEqual(scrolled.items[2].clipRect, [8, 6, 16, 16]);
  assert.deepEqual(scrolled.items[2].rect, [21, 4, 15, 10]);
});

test('buildRenderPlan normalizes fontGlyphsOf array output and skips text nodes without a provider', () => {
  const textNode = { nodeType: 3, nodeId: 30, textContent: 'OK' };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [textNode] };
  const styleOf = (n) => (n === root ? { color: [0.5, 0.5, 0.5, 1], opacity: 0.5 } : null);
  const layoutOf = (n) => (n === root ? { x: 0, y: 0, width: 50, height: 30 } : null);
  const fontGlyphsOf = (node) => {
    if (node !== textNode) return null;
    return [
      { rect: [2, 3, 8, 10], uvs: [0, 0, 0.25, 0.5], page: 1 },
      { rect: [10, 3, 8, 10], uvs: [0.25, 0, 0.5, 0.5], page: 1 },
    ];
  };
  const plan = buildRenderPlan({ root, styleOf, layoutOf, fontGlyphsOf, viewport: { width: 100, height: 100 } });
  assert.equal(plan.items.length, 2);
  assert.deepEqual(plan.items.map((i) => i.kind), [RENDER_KIND.GLYPH, RENDER_KIND.GLYPH]);
  assert.equal(plan.textRuns.length, 1);
  assert.equal(plan.textRuns[0].text, 'OK');
  assert.deepEqual(plan.textRuns[0].rect, [2, 3, 16, 10]);
  assert.equal(plan.textRuns[0].glyphCount, 2);
  assert.equal(plan.textRuns[0].source, 'air');
  assert.equal(plan.textRuns[0].instanceIndex, 0);
  assert.deepEqual(plan.items[0].color, [0.5, 0.5, 0.5, 0.5], 'text color inherits parent with accumulated opacity');
  assert.deepEqual(plan.items[0].glyphUvs, [0, 0, 0.25, 0.5]);
  assert.equal(plan.items[0].textureRef, 1);

  const noProvider = buildRenderPlan({ root, styleOf, layoutOf, viewport: { width: 100, height: 100 } });
  assert.equal(noProvider.items.length, 0, 'no provider -> text nodes emit nothing');
  assert.equal(noProvider.textRuns.length, 0);
});

test('buildRenderPlan emits texture quads and image records for IMG nodes and background images', () => {
  const img = { nodeId: 5, tagName: 'IMG', flags: NODE_FLAGS.IS_IMAGE, attributes: new Map([['src', 'hero.png']]), childNodes: [] };
  const bgDiv = { nodeId: 6, tagName: 'DIV', childNodes: [] };
  const missing = { nodeId: 7, tagName: 'IMG', attributes: { src: 'missing.png' }, childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [img, bgDiv, missing] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [img, { x: 0, y: 0, width: 32, height: 32 }],
    [bgDiv, { x: 0, y: 40, width: 50, height: 30 }],
    [missing, { x: 0, y: 80, width: 10, height: 10 }],
  ]);
  const styles = new Map([
    [root, {}],
    [img, {}],
    [bgDiv, { bgImageResId: 'bg.png', borderWidth: 1, borderColor: [0.5, 0.5, 0.5, 1] }],
    [missing, {}],
  ]);
  const resourceMap = {
    'hero.png': { page: 2, uv: [0, 0, 1, 1], width: 32, height: 32 },
    'bg.png': { textureRef: 4, uvRect: [0, 0, 0.5, 0.5] },
  };
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    resourceMap,
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.nodeId]), [
    [RENDER_KIND.TEXTURE_QUAD, 'image', 5],
    [RENDER_KIND.TEXTURE_QUAD, 'background-image', 6],
    [RENDER_KIND.BOX, 'border', 6],
  ]);
  const imgItem = plan.items[0];
  assert.deepEqual(imgItem.rect, [0, 0, 32, 32]);
  assert.equal(imgItem.textureRef, 2);
  assert.equal(imgItem.texOrAtlasPage, 2);
  assert.deepEqual(imgItem.uvRect, [0, 0, 1, 1]);
  assert.deepEqual(imgItem.color, [1, 1, 1, 1]);
  const bgItem = plan.items[1];
  assert.equal(bgItem.textureRef, 4);
  assert.equal(bgItem.texOrAtlasPage, 4);
  assert.deepEqual(bgItem.uvRect, [0, 0, 0.5, 0.5]);
  assert.equal(plan.items[2].borderWidth, 1);
  assert.equal(plan.boxes.length, 1);
  assert.equal(plan.boxes[0].role, 'border');
  assert.equal(plan.images.length, 2);
  assert.deepEqual(plan.images.map((i) => [i.nodeId, i.itemIndex, i.resourceId]), [[5, 0, 'hero.png'], [6, 1, 'bg.png']]);
  assert.deepEqual(plan.texturePages, [0, 2, 4]);
});

test('buildRenderPlan reads style contract records and honors display/visibility semantics', () => {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.BG_COLOR_R, 0.25);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_G, 0.5);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_B, 0.75);
  writeStyleF32(rec, STYLE_U32.BG_COLOR_A, 1);
  writeStyleF32(rec, STYLE_U32.RADIUS_TL, 3);
  writeStyleU32(rec, STYLE_U32.BORDER_STYLE, BORDER_STYLE.SOLID);
  writeStyleF32(rec, STYLE_U32.BT, 1.5);
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const hiddenChild = { nodeId: 3, tagName: 'DIV', childNodes: [child] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [hiddenChild] };
  const styleOf = (n) => {
    if (n === root) return rec;
    if (n === hiddenChild) {
      const v = createStyleRecord();
      writeStyleU32(v, STYLE_U32.VISIBILITY, 1);
      return v;
    }
    return { bgColor: [0, 1, 0, 1] };
  };
  const layoutOf = () => ({ x: 0, y: 0, width: 20, height: 20 });
  const plan = buildRenderPlan({ root, styleOf, layoutOf, viewport: { width: 50, height: 50 } });
  assert.deepEqual(plan.items.map((i) => i.nodeId), [1, 2], 'visibility hidden hides own box but keeps visible descendants');
  closeArray(plan.items[0].color, [0.25, 0.5, 0.75, 1]);
  closeArray(plan.items[0].radius, [3, 0, 0, 0]);
  close(plan.items[0].borderWidth, 1.5);
  assert.equal(plan.items[0].borderStyle, undefined);
  assert.deepEqual(plan.items[0].borderColor, [0, 0, 0, 1]);

  const noneRec = createStyleRecord();
  writeStyleU32(noneRec, STYLE_U32.DISPLAY, DISPLAY.NONE);
  writeStyleF32(noneRec, STYLE_U32.BG_COLOR_R, 1);
  writeStyleF32(noneRec, STYLE_U32.BG_COLOR_A, 1);
  const hiddenRoot = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const nonePlan = buildRenderPlan({
    root: hiddenRoot,
    styleOf: (n) => (n === hiddenRoot ? noneRec : { bgColor: [1, 0, 0, 1] }),
    layoutOf,
    viewport: { width: 50, height: 50 },
  });
  assert.equal(nonePlan.items.length, 0, 'display:none removes whole subtree');

  const norm = normalizeStyle(createStyleRecord());
  assert.deepEqual(norm.bgColor, [0, 0, 0, 0]);
  assert.deepEqual(norm.color, [0, 0, 0, 1]);
  assert.equal(norm.opacity, 1);
  assert.equal(norm.display, DISPLAY.BLOCK);
  assert.equal(norm.overflowX, OVERFLOW.VISIBLE);
  assert.equal(norm.fontSize, 16);

  const defaults = createStyleRecord();
  writeStyleDefaults(defaults);
  assert.deepEqual(normalizeStyle(defaults).radius, [0, 0, 0, 0]);
});

test('buildRenderPlan applies accumulated opacity and emits border box after gradient background', () => {
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const styles = new Map([
    [root, { opacity: 0.5, gradRef: 0, borderWidth: 2, borderColor: [0, 0, 1, 1], bgColor: [1, 0, 0, 1] }],
    [child, { opacity: 0.5, bgColor: [1, 1, 1, 1] }],
  ]);
  const sideTables = {
    gradient: [{ kind: 'linear', stops: [[0, [1, 0, 0, 1]], [1, [0, 1, 0, 1]]] }],
  };
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: () => ({ x: 0, y: 0, width: 30, height: 30 }),
    sideTables,
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.nodeId]), [
    [RENDER_KIND.LINEAR_GRAD, 'gradient', 1],
    [RENDER_KIND.BOX, 'border', 1],
    [RENDER_KIND.BOX, 'background', 2],
  ]);
  close(plan.items[0].color[3], 0.5, 1e-6, 'gradient color alpha scaled by opacity');
  close(plan.items[1].borderColor[3], 0.5, 1e-6, 'border alpha scaled by opacity');
  close(plan.items[2].color[3], 0.25, 1e-6, 'child opacity accumulates with parent opacity');
  assert.equal(plan.boxes.length, 2);
  assert.deepEqual(plan.boxes.map((b) => b.role), ['border', 'background']);
});

test('packRenderPlan aligns every item to 40-float instances at contract attribute offsets', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120 },
  });
  const packed = packRenderPlan(plan);
  assert.ok(packed.buffer instanceof Float32Array);
  assert.equal(packed.instanceCount, plan.items.length);
  assert.equal(packed.strideFloats, INSTANCE_STRIDE_FLOATS);
  assert.equal(packed.buffer.length, plan.items.length * INSTANCE_STRIDE_FLOATS);
  assert.equal(packed.byteLength, packed.buffer.length * 4);

  const buf = packed.buffer;
  const base0 = 0;
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aPosSize'), base0 + fieldOffset('aPosSize') + 4)), [0, 0, 100, 80]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aMatLoc1'), base0 + fieldOffset('aMatLoc1') + 4)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aMatLoc2'), base0 + fieldOffset('aMatLoc2') + 4)), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aRadius'), base0 + fieldOffset('aRadius') + 4)), [4, 3, 2, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aColor'), base0 + fieldOffset('aColor') + 4)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aParams'), base0 + fieldOffset('aParams') + 4)), [RENDER_KIND.BOX, 0, -1, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aExtra'), base0 + fieldOffset('aExtra') + 4)), [2, 1, 0, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aBorderColor'), base0 + fieldOffset('aBorderColor') + 4)), [0, 1, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aClipRect'), base0 + fieldOffset('aClipRect') + 4)), [0, 0, -1, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aUVRect'), base0 + fieldOffset('aUVRect') + 4)), [0, 0, 1, 1]);

  const glyphIdx = 2;
  const gBase = glyphIdx * INSTANCE_STRIDE_FLOATS;
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aPosSize'), gBase + fieldOffset('aPosSize') + 4)), [12, 12, 10, 16]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aColor'), gBase + fieldOffset('aColor') + 4)), [1, 1, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aParams'), gBase + fieldOffset('aParams') + 4)), [RENDER_KIND.GLYPH, 3, -1, 0]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aUVRect'), gBase + fieldOffset('aUVRect') + 4)), [0, 0, 0.5, 1]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aExtra'), gBase + fieldOffset('aExtra') + 4)), [16, 1, 0, 0]);

  for (let i = 0; i < plan.items.length; i++) {
    const ref = new Float32Array(INSTANCE_STRIDE_FLOATS);
    writeInstance(ref, 0, renderPlanItemToInstanceFields(plan.items[i]));
    for (let k = 0; k < INSTANCE_STRIDE_FLOATS; k++) {
      close(buf[i * INSTANCE_STRIDE_FLOATS + k], ref[k], 0, `instance ${i} float ${k}`);
    }
  }
});

test('packRenderPlan honors custom writeInstance, reuses target buffers, and rejects undersized targets', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120 },
  });
  const calls = [];
  const packed = packRenderPlan(plan, {
    writeInstance: (target, index, fields) => {
      calls.push({ index, fields });
      writeInstance(target, index, fields);
      return target;
    },
  });
  assert.equal(calls.length, 5);
  assert.equal(calls[0].index, 0);
  assert.equal(calls[2].fields.aParams[0], RENDER_KIND.GLYPH);
  assert.deepEqual(calls[2].fields.aUVRect, [0, 0, 0.5, 1]);
  assert.equal(packed.instanceCount, 5);

  const target = new Float32Array(5 * INSTANCE_STRIDE_FLOATS);
  const reused = packRenderPlan(plan, { target });
  assert.equal(reused.buffer, target);
  assert.equal(reused.instanceCount, 5);

  assert.throws(() => packRenderPlan(plan, { target: new Float32Array(10) }), RangeError);

  const empty = packRenderPlan({ items: [] });
  assert.equal(empty.instanceCount, 0);
  assert.equal(empty.buffer.length, 0);
  assert.equal(empty.byteLength, 0);
});

test('buildRenderPlan normalizers and input guards behave deterministically', () => {
  assert.throws(() => buildRenderPlan({}), TypeError);
  assert.throws(() => buildRenderPlan({ root: { nodeId: 1 }, styleOf: null }), TypeError);
  assert.deepEqual(normalizeRect([1, 2, 3, 4]), { x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(normalizeRect({ left: 5, top: 6, width: 7, height: 8 }), { x: 5, y: 6, w: 7, h: 8 });
  assert.equal(normalizeRect([1, 2, 3]), null);
  assert.equal(normalizeRect(null), null);
  assert.deepEqual(normalizeColor4([2, -1, 0.5, 1.5]), [1, 0, 0.5, 1]);
  assert.deepEqual(normalizeColor4({ r: 0, g: 0.25, b: 0.5, a: 0.75 }), [0, 0.25, 0.5, 0.75]);
  assert.equal(normalizeColor4(null), null);
  assert.deepEqual(normalizeViewport(null), { width: 0, height: 0, scrollX: 0, scrollY: 0, dpr: 1 });

  const flat = { nodeId: 1, tagName: 'DIV', childNodes: [{ nodeId: 2, tagName: 'DIV', childNodes: [] }] };
  const plan = buildRenderPlan({
    root: flat,
    styleOf: () => ({ bgColor: [0.2, 0.2, 0.2, 1], borderStyle: 'solid', borderWidth: [1, 2, 3, 4] }),
    layoutOf: () => [0, 0, 10, 10],
    viewport: undefined,
  });
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].borderWidth, 4);
  assert.equal(normalizeStyle({ borderWidth: 2 }).borderWidth, 2);
  assert.equal(normalizeStyle({ borderWidth: 2 }).borderStyle, BORDER_STYLE.SOLID);
  assert.equal(normalizeStyle(null).borderStyle, BORDER_STYLE.NONE);
});
