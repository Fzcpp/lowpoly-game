// M1420: CSS backdrop-filter emission order + prepacked clip-path slot support.
//
// Pure Node (mock GL only, no browser). Covers:
//  Task A - BACKDROP_BLUR is emitted before the element's own box shadow /
//    gradient / border / inset shadow / image items (and still after content
//    painted beneath the element), with the exact same item fields, radius,
//    styleExtras (resolvedClipPath) and plan.backdropBlurs itemIndex mirror.
//    Real runtime segment decomposition (planBackdropDrawSegments /
//    createSegmentDrawPlan) on a clash-bar structure puts preceding cards in
//    the pre-backdrop segment and the bar's own background/border/shadow/text
//    in the post-backdrop segment; stacked/nested backdrops conserve every
//    non-backdrop item exactly once.
//  Task B - packRenderPlan interns concrete clip shapes (own resolvedClipPath,
//    cross-slice tree ancestry via nodeParentIds/nodeClipShapes, and the
//    legacy containment fallback) into a ClipShapeTableBuilder descriptor
//    returned as `clipTable`, stamping CLIP_PATH + slot in aParams. Verified
//    through the real WebGL2InstancedRenderer on both the direct/repacked path
//    and the prepacked/cumulative path (where renderer canonical repack is
//    skipped because packed count differs from items length), including
//    shared-options slot consistency across concatenated segment packs.
//    Clip-free plans stay byte-identical with no clipTable field.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  INSTANCE_FLAGS,
  buildRenderPlan,
  createDrawRenderPlan,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import {
  createSegmentDrawPlan,
  createAirRuntime,
  planBackdropDrawSegments,
} from '../../src/air-runtime/runtime.mjs';
import {
  ClipShapeTableBuilder,
  clipShapeCoveragePx,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  CLIP_SHAPE_KIND,
  TEXTURE_UNIT_CLIP,
} from '../../src/air-render/shaders.mjs';
import {
  parseBasicClipPath,
  resolveClipPathForBox,
} from '../../src/air-assembly/clip-path.mjs';
import { parseBackgroundImageLayers } from '../../src/air-style/values.mjs';
import {
  createMockGL2,
  fetchInstancedAttribute,
} from './mock-gl.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 900, scrollX: 0, scrollY: 0, dpr: 1 });
const CLIP_FLAG = INSTANCE_FLAGS.CLIP_PATH;
const LOC_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').location;
const LOC_POS_SIZE = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').location;

function closeArray(actual, expected, eps = 1e-6, label = '') {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      typeof actual[i] === 'number' && Math.abs(actual[i] - expected[i]) <= eps,
      `${label}[${i}]: expected ${actual[i]} ~= ${expected[i]}`,
    );
  }
}

function assertPolygonClose(actual, expected, label = '') {
  assert.equal(actual.length, expected.length, `${label}: vertex count`);
  for (let i = 0; i < expected.length; i += 1) {
    const ax = Array.isArray(actual[i]) ? actual[i][0] : actual[i].x;
    const ay = Array.isArray(actual[i]) ? actual[i][1] : actual[i].y;
    const ex = Array.isArray(expected[i]) ? expected[i][0] : expected[i].x;
    const ey = Array.isArray(expected[i]) ? expected[i][1] : expected[i].y;
    assert.ok(
      Math.abs(ax - ex) <= 1e-4 && Math.abs(ay - ey) <= 1e-4,
      `${label}: vertex ${i} expected (${ex}, ${ey}) got (${ax}, ${ay})`,
    );
  }
}

function clipExtrasFor(css, box) {
  const clipPath = parseBasicClipPath(css);
  const resolvedClipPath = resolveClipPathForBox(clipPath, box, {
    fontSize: 16,
    rootFontSize: 16,
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
  });
  assert.ok(resolvedClipPath && resolvedClipPath.type === 'polygon', `clip-path resolves to polygon: ${css}`);
  return { clipPath, resolvedClipPath, clipBox: { x: box.x, y: box.y, w: box.w, h: box.h } };
}

function el(nodeId, rect, style, children = []) {
  return { nodeId, nodeType: 1, tagName: 'DIV', rect, style, childNodes: children };
}

function textNode(nodeId, rect, style, text = 'TX', childNodes = []) {
  return { nodeId, nodeType: 3, tagName: '#TEXT', rect, style, textContent: text, childNodes };
}

function buildDomPlan(root, extrasByNode = null, textRunsProvider = undefined, sideTables = undefined) {
  return buildRenderPlan({
    root,
    styleOf: (node) => node.style || null,
    layoutOf: (node) => node.rect || null,
    boxExtrasOf: (node) => (extrasByNode && extrasByNode.get(node)) || null,
    sideTables: sideTables || undefined,
    textRunsProvider: textRunsProvider || undefined,
    viewport: VIEWPORT,
  });
}

function paramsOf(buffer, index) {
  const base = index * INSTANCE_STRIDE_FLOATS + INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
  return Array.from(buffer.slice(base, base + 4)).map((v) => Math.round(v));
}

function posSizeOf(buffer, index) {
  const base = index * INSTANCE_STRIDE_FLOATS + INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;
  return Array.from(buffer.slice(base, base + 4));
}

// ---- instrumented mock GL: capture clip uploads + drawn instance params ----
function createClipCaptureGL() {
  const gl = createMockGL2();
  const uploads = [];
  const draws = [];

  const origUpload = gl.texSubImage2D;
  gl.texSubImage2D = function captureUpload(...args) {
    const unit = gl.state.textureUnits.get(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
    const tex = unit ? (unit[gl.TEXTURE_2D] || null) : null;
    const [, , xoffset, yoffset, width, height, , , pixels] = args;
    uploads.push({
      tex,
      xoffset,
      yoffset,
      width,
      height,
      data: pixels instanceof Float32Array ? pixels.slice() : null,
    });
    return origUpload.apply(this, args);
  };

  const origDraw = gl.drawArraysInstanced;
  gl.drawArraysInstanced = function captureDraw(...args) {
    const unit = gl.state.textureUnits.get(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
    const clipTex = unit ? (unit[gl.TEXTURE_2D] || null) : null;
    const result = origDraw.apply(this, args);
    const record = gl.state.draws[gl.state.draws.length - 1];
    const count = args[3];
    const instances = [];
    for (let i = 0; i < count; i += 1) {
      const params = fetchInstancedAttribute(record, LOC_PARAMS, i);
      const posSize = fetchInstancedAttribute(record, LOC_POS_SIZE, i);
      instances.push({
        params: params ? params.map((v) => Math.round(v)) : null,
        posSize: posSize ? Array.from(posSize) : null,
      });
    }
    draws.push({ clipTex, clipDeleted: Boolean(clipTex && clipTex.deleted), instanceCount: count, instances });
    return result;
  };

  return { gl, uploads, draws };
}

function latestUploadFor(env, texture) {
  for (let i = env.uploads.length - 1; i >= 0; i -= 1) {
    if (env.uploads[i].tex === texture && env.uploads[i].data) return env.uploads[i];
  }
  return null;
}

function uploadRowShape(upload, slot) {
  assert.ok(upload && upload.data, 'clip upload captured');
  const width = upload.width;
  const base = slot * width * 4;
  assert.ok(base >= 0 && base + width * 4 <= upload.data.length, `slot ${slot} row within uploaded table`);
  const data = upload.data;
  const kind = Math.round(data[base]);
  const fillRule = Math.round(data[base + 1]);
  const pointCount = Math.round(data[base + 2]);
  const points = [];
  if (kind === CLIP_SHAPE_KIND.POLYGON) {
    for (let i = 0; i < pointCount; i += 1) {
      const p = base + (1 + i * 2) * 4;
      points.push([data[p], data[p + 1]]);
    }
  }
  return { kind, fillRule, pointCount, points };
}

function centerOf(posSize) {
  return [posSize[0] + posSize[2] / 2, posSize[1] + posSize[3] / 2];
}

function drawPlanView(renderer, planView, packed) {
  const input = {
    ...planView,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    packed,
  };
  return renderer.drawPlan(input, packed, {});
}

// ===========================================================================
// Task A - backdrop blur emission order + segment decomposition
// ===========================================================================

const BAR_BOX = Object.freeze({ x: 0, y: 820, w: 1000, h: 80 });
const BAR_CSS = 'polygon(0 0, 100% 0, 100% 60px, 960px 100%, 0 100%)'; // cut bottom-right corner

test('M1420 Task A1: backdrop blur emits BEFORE own gradient/border/shadow and carries exact fields', () => {
  const barText = textNode(4, { x: 24, y: 846, w: 120, h: 24 }, { color: [1, 1, 1, 1], fontSize: 16 }, 'BAR');
  const bar = el(3, BAR_BOX, {
    backgroundLayers: parseBackgroundImageLayers('linear-gradient(90deg, rgba(20,40,60,0.9), rgba(60,30,90,0.9))'),
    borderWidth: 2,
    borderColor: [0.3, 0.5, 0.7, 1],
    shadowRef: 0,
    radius: 6,
    opacity: 0.8,
    position: 'fixed',
  }, [barText]);
  const card = el(2, { x: 40, y: 80, w: 220, h: 140 }, { bgColor: [0.2, 0.3, 0.4, 1] }, []);
  const root = el(1, { x: 0, y: 0, w: 1000, h: 900 }, {}, [card, bar]);
  const extras = new Map([[bar, {
    ...clipExtrasFor(BAR_CSS, BAR_BOX),
    backdropFilter: [{ type: 'blur', value: 12 }],
  }]]);
  const sideTables = {
    shadows: [{
      boxShadow: [{ offsetX: 0, offsetY: 4, blur: 8, spread: 0, color: [0, 0, 0, 0.5], inset: false }],
      textShadow: [],
    }],
  };
  const provider = (node) => {
    if (node !== barText) return null;
    return {
      runs: [{
        text: 'BAR',
        rect: { x: 24, y: 846, w: 120, h: 24 },
        glyphs: [
          { rect: { x: 24, y: 846, w: 20, h: 24 }, uvs: [0, 0, 0.25, 1], textureRef: 0 },
          { rect: { x: 44, y: 846, w: 20, h: 24 }, uvs: [0.25, 0, 0.5, 1], textureRef: 0 },
        ],
      }],
    };
  };
  const plan = buildDomPlan(root, extras, provider, sideTables);

  const cardBgIdx = plan.items.findIndex((it) => it.nodeId === 2 && it.role === 'background');
  const backdropIdx = plan.items.findIndex((it) => it.kind === RENDER_KIND.BACKDROP_BLUR);
  const shadowIdx = plan.items.findIndex((it) => it.nodeId === 3 && it.role === 'shadow');
  const gradientIdx = plan.items.findIndex((it) => it.nodeId === 3 && it.role === 'gradient');
  const borderIdx = plan.items.findIndex((it) => it.nodeId === 3 && it.role === 'border');
  const glyphIdx = plan.items.findIndex((it) => it.nodeId === 4 && it.role === 'glyph');
  assert.ok(cardBgIdx >= 0, 'preceding card background emitted');
  assert.ok(backdropIdx >= 0, 'bar backdrop item emitted');
  assert.ok(shadowIdx >= 0, 'bar outer box-shadow emitted');
  assert.ok(gradientIdx >= 0, 'bar linear-gradient background emitted');
  assert.ok(borderIdx >= 0, 'bar border emitted');
  assert.ok(glyphIdx >= 0, 'bar text glyph emitted');

  // Backdrop snapshot precedes the bar's own paint and children, but follows
  // the content painted beneath it (preceding sibling card).
  assert.ok(cardBgIdx < backdropIdx, 'preceding sibling background is before backdrop');
  assert.ok(backdropIdx < shadowIdx, 'backdrop before own outer box-shadow');
  assert.ok(backdropIdx < gradientIdx, 'backdrop before own gradient background');
  assert.ok(backdropIdx < borderIdx, 'backdrop before own border');
  assert.ok(gradientIdx < borderIdx, 'gradient layer paints before the border box');
  assert.ok(borderIdx < glyphIdx, 'own border before child text glyphs');
  assert.equal(backdropIdx, cardBgIdx + 1, 'no own bar paint leaks before the backdrop item');

  const backdrop = plan.items[backdropIdx];
  const resolvedClip = clipExtrasFor(BAR_CSS, BAR_BOX).resolvedClipPath;
  assert.equal(backdrop.kind, RENDER_KIND.BACKDROP_BLUR);
  assert.equal(backdrop.role, 'backdrop-blur');
  assert.equal(backdrop.nodeId, 3);
  assert.deepEqual(backdrop.rect, [0, 820, 1000, 80]);
  assert.deepEqual(backdrop.bounds, [0, 820, 1000, 80]);
  assert.equal(backdrop.blur, 12);
  assert.equal(backdrop.backdropBlur, 12);
  assert.deepEqual(backdrop.extra, [12, 0, 0, 0]);
  assert.deepEqual(backdrop.uvRect, [0, 0, 1, 1]);
  assert.equal(backdrop.textureRef, null);
  assert.deepEqual(backdrop.radius, [6, 6, 6, 6]);
  assert.equal(backdrop.opacity, 0.8);
  closeArray(backdrop.color, [1, 1, 1, 0.8], 1e-9, 'backdrop color');
  assert.deepEqual(backdrop.backdrop, { blur: 12, radius: [6, 6, 6, 6] });
  assert.deepEqual(backdrop.backdropFilter, [{ type: 'blur', value: 12 }]);
  assert.ok(backdrop.resolvedClipPath, 'backdrop item carries styleExtras resolvedClipPath');
  assertPolygonClose(backdrop.resolvedClipPath.points, resolvedClip.points, 'backdrop resolvedClipPath');
  assert.ok(backdrop.clipPath, 'backdrop item carries symbolic clipPath metadata');

  // plan.backdropBlurs mirror points at the exact emitted item.
  assert.equal(plan.backdropBlurs.length, 1);
  const mirror = plan.backdropBlurs[0];
  assert.equal(mirror.nodeId, 3);
  assert.equal(mirror.itemIndex, backdropIdx);
  assert.equal(plan.items[mirror.itemIndex].kind, RENDER_KIND.BACKDROP_BLUR, 'mirror itemIndex points to BACKDROP_BLUR');
  assert.deepEqual(mirror.bounds, [0, 820, 1000, 80]);
  assert.deepEqual(mirror.rect, [0, 820, 1000, 80]);
  assert.deepEqual(mirror.radius, [6, 6, 6, 6]);
  assert.equal(mirror.blur, 12);
  assert.equal(mirror.opacity, 0.8);
  assert.ok(mirror.resolvedClipPath, 'mirror carries resolvedClipPath');
  assertPolygonClose(mirror.resolvedClipPath.points, resolvedClip.points, 'mirror resolvedClipPath');

  // The element's own items still carry the same style extras metadata.
  assert.deepEqual(plan.items[gradientIdx].backdropFilter, [{ type: 'blur', value: 12 }]);
  assert.deepEqual(plan.items[borderIdx].radius, [6, 6, 6, 6]);
  assert.deepEqual(plan.items[shadowIdx].extra, [8, 0, 0, 4]);
  assert.deepEqual(plan.items[shadowIdx].radius, [6, 6, 6, 6]);

  // Draw view drops the backdrop item and remaps the masks/mirrors.
  const drawPlan = createDrawRenderPlan(plan);
  assert.notEqual(drawPlan, plan);
  assert.equal(drawPlan.items.some((it) => it.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(drawPlan.items.length, plan.items.length - 1);
  assert.equal(drawPlan.backdropBlurs, plan.backdropBlurs, 'full-plan backdrop mirror kept');
  const drawCardBox = drawPlan.boxes.find((b) => b.nodeId === 2);
  assert.equal(drawCardBox.itemIndex, 0);
  assert.equal(drawPlan.items[drawCardBox.itemIndex].nodeId, 2);
});

test('M1420 Task A2: clash-bar segment decomposition draws cards before backdrop snapshot and bar paint after', () => {
  // Cards painted beneath a fixed backdrop bar + the bar's own gradient,
  // border, shadow and text child.
  const barText = textNode(22, { x: 24, y: 846, w: 120, h: 24 }, { color: [1, 1, 1, 1], fontSize: 16 }, 'BAR');
  const bar = el(21, BAR_BOX, {
    backgroundLayers: parseBackgroundImageLayers('linear-gradient(180deg, rgba(10,20,30,0.85), rgba(30,40,60,0.85))'),
    borderWidth: 2,
    borderColor: [0.4, 0.6, 0.8, 1],
    shadowRef: 0,
    radius: 4,
    position: 'fixed',
  }, [barText]);
  const cards = [
    el(11, { x: 40, y: 620, w: 260, h: 150 }, { bgColor: [0.25, 0.35, 0.5, 1] }, []),
    el(12, { x: 320, y: 620, w: 260, h: 150 }, { bgColor: [0.35, 0.3, 0.55, 1] }, []),
    el(13, { x: 600, y: 620, w: 260, h: 150 }, { bgColor: [0.2, 0.45, 0.4, 1] }, []),
  ];
  const root = el(1, { x: 0, y: 0, w: 1000, h: 900 }, { bgColor: [0.04, 0.05, 0.08, 1] }, [...cards, bar]);
  const extras = new Map([[bar, {
    ...clipExtrasFor(BAR_CSS, BAR_BOX),
    backdropFilter: [{ type: 'blur', value: 12 }],
  }]]);
  const sideTables = {
    shadows: [{
      boxShadow: [{ offsetX: 0, offsetY: 6, blur: 16, spread: 0, color: [0, 0, 0, 0.6], inset: false }],
      textShadow: [],
    }],
  };
  const provider = (node) => {
    if (node !== barText) return null;
    return {
      runs: [{
        text: 'BAR',
        rect: { x: 24, y: 846, w: 120, h: 24 },
        glyphs: [{ rect: { x: 24, y: 846, w: 20, h: 24 }, uvs: [0, 0, 0.25, 1], textureRef: 0 }],
      }],
    };
  };
  const plan = buildDomPlan(root, extras, provider, sideTables);
  const drawPlan = createDrawRenderPlan(plan);
  const backdropIdx = plan.items.findIndex((it) => it.kind === RENDER_KIND.BACKDROP_BLUR);
  assert.ok(backdropIdx > 0, 'backdrop item exists after leading cards');

  const segments = planBackdropDrawSegments(plan);
  assert.ok(segments, 'planBackdropDrawSegments returns segments');
  assert.equal(segments.length, 2, 'one backdrop run splits into two segments');
  const [before, after] = segments;

  // Pre-backdrop segment: everything painted beneath the bar.
  assert.equal(before.backdropItems.length, 1);
  assert.equal(before.backdropItems[0].itemIndex, backdropIdx);
  assert.equal(before.backdropItems[0].item.nodeId, 21);
  assert.equal(before.backdropItems[0].item.blur, 12);
  assert.deepEqual(before.drawItems.map((d) => d.fullIndex), plan.items.map((_, i) => i).filter((i) => i < backdropIdx), 'pre-backdrop segment holds every item before the backdrop');
  assert.ok(before.drawItems.some((d) => d.item.nodeId === 1), 'root background is in pre-backdrop segment');
  for (const cardId of [11, 12, 13]) {
    assert.ok(before.drawItems.some((d) => d.item.nodeId === cardId && d.item.role === 'background'), `card ${cardId} background is drawn before the backdrop snapshot`);
  }
  // The bar's own paint and text are NOT in the pre-backdrop segment.
  assert.equal(before.drawItems.some((d) => d.item.nodeId === 21), false, 'bar own shadow/gradient/border not drawn before its backdrop');
  assert.equal(before.drawItems.some((d) => d.item.nodeId === 22), false, 'bar text not drawn before the backdrop snapshot');

  // Post-backdrop segment: bar own shadow/gradient/border + text child, in order.
  const afterItems = after.drawItems.map((d) => d.item);
  assert.equal(after.backdropItems.length, 0);
  const afterRoles = afterItems.filter((it) => it.nodeId === 21).map((it) => it.role);
  assert.ok(afterRoles.indexOf('shadow') >= 0 && afterRoles.indexOf('gradient') >= 0 && afterRoles.indexOf('border') >= 0, `bar own paint roles in post-backdrop segment: ${JSON.stringify(afterRoles)}`);
  assert.ok(afterRoles.indexOf('shadow') < afterRoles.indexOf('gradient'), 'bar shadow before gradient');
  assert.ok(afterRoles.indexOf('gradient') < afterRoles.indexOf('border'), 'bar gradient before border');
  const glyphAfter = afterItems.findIndex((it) => it.nodeId === 22 && it.role === 'glyph');
  const lastBarOwn = afterItems.map((it) => it.nodeId).lastIndexOf(21);
  assert.ok(glyphAfter > lastBarOwn, 'bar text glyphs paint after all bar own paint');

  // M1401 invariant: union of drawItems across segments equals the draw view
  // items exactly once, in order (count conserved, no drop/duplicate).
  const flat = segments.flatMap((s) => s.drawItems.map((d) => d.fullIndex));
  const expectedNonBackdrop = plan.items.map((_, i) => i).filter((i) => i !== backdropIdx);
  assert.deepEqual(flat, expectedNonBackdrop, 'draw items partition plan order exactly once');
  assert.equal(new Set(flat).size, flat.length, 'no duplicate draw item');
  assert.equal(flat.length, drawPlan.items.length, 'draw item count conserved');
  const unionItems = segments.flatMap((s) => s.drawItems.map((d) => d.item));
  for (let i = 0; i < unionItems.length; i += 1) {
    assert.equal(unionItems[i], drawPlan.items[i], `segment item ${i} matches draw view item identity/order`);
  }

  // Real segment draw views: segment-local mirrors, and tree clip maps ride along.
  const segBefore = createSegmentDrawPlan(plan, before, null);
  const segAfter = createSegmentDrawPlan(plan, after, null);
  assert.equal(segBefore.items.length, before.drawItems.length);
  assert.equal(segAfter.items.length, after.drawItems.length);
  assert.equal(segBefore.items.some((it) => it.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(segAfter.items.some((it) => it.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(segBefore.backdropBlurs.length, 1);
  assert.equal(segBefore.backdropBlurs[0].itemIndex, backdropIdx);
  assert.equal(segAfter.backdropBlurs.length, 0);
  assert.ok(segBefore.nodeParentIds && segBefore.nodeClipShapes, 'segment views keep tree clip ancestry maps');
  assert.ok(segAfter.nodeParentIds && segAfter.nodeClipShapes, 'segment views keep tree clip ancestry maps');
  assert.deepEqual(segBefore.items.map((it) => it.role), before.drawItems.map((d) => d.item.role));
  assert.deepEqual(segAfter.items.map((it) => it.nodeId), after.drawItems.map((d) => d.item.nodeId));
});

test('M1420 Task A2 frame-level: runtime snapshots after card draws and before bar own paint/text', () => {
  const barTextNode = { nodeId: 42, tagName: 'DIV', nodeType: 3, textContent: 'BAR', childNodes: [] };
  const barNode = { nodeId: 41, tagName: 'DIV', childNodes: [barTextNode] };
  const cardNode = { nodeId: 31, tagName: 'DIV', childNodes: [] };
  const rootNode = { nodeId: 1, tagName: 'DIV', childNodes: [cardNode, barNode] };
  const styles = new Map([
    [rootNode, { bgColor: [0.05, 0.05, 0.1, 1] }],
    [cardNode, { bgColor: [0.2, 0.4, 0.6, 1] }],
    [barNode, {
      bgColor: [0, 0, 0, 0.4],
      borderWidth: 2,
      borderColor: [0.5, 0.5, 0.5, 1],
      backdropBlur: 12,
      radius: 4,
    }],
    [barTextNode, { color: [1, 1, 1, 1] }],
  ]);
  const boxesMap = new Map([
    [rootNode, { x: 0, y: 0, w: 1000, h: 900 }],
    [cardNode, { x: 40, y: 600, w: 200, h: 120 }],
    [barNode, { x: 0, y: 820, w: 1000, h: 80 }],
    [barTextNode, { x: 24, y: 846, w: 80, h: 24 }],
  ]);
  const events = [];
  let snapshotPlan = null;
  const runtime = createAirRuntime({
    styleResolver: { styleOf: (n) => styles.get(n) || null, resolveTree() { return true; }, resolveDirty() { return true; } },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return {
          runs: [{
            text: node.textContent,
            rect: [24, 846, 80, 24],
            glyphs: [{ rect: [24, 846, 80, 24], uvs: [0, 0, 0.5, 1], textureRef: 1 }],
          }],
        };
      },
    },
    renderer: {
      drawPlan(input) {
        events.push({
          t: 'draw',
          count: input.count,
          kinds: (input.items || []).map((it) => it.kind),
          roles: (input.items || []).map((it) => it.role),
        });
        return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
      },
    },
    composite: {
      snapshot(ctx) {
        snapshotPlan = ctx.plan;
        events.push({
          t: 'snapshot',
          phase: ctx.phase,
          hover: ctx.backdropHover,
          blurs: (ctx.backdropBlurs || []).map((b) => b.blur ?? b.backdropBlur),
          nodes: (ctx.backdropItems || []).map((b) => b.item.nodeId),
        });
        return { ok: true };
      },
      composite(ctx) {
        events.push({ t: 'composite', phase: ctx.phase, hover: ctx.backdropHover });
        return { ok: true };
      },
    },
    viewport: { width: 1000, height: 900 },
    now: () => 1000,
  });
  runtime.init({ root: rootNode });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));

  const drawIdx = events.map((e, i) => (e.t === 'draw' ? i : -1)).filter((i) => i >= 0);
  const snapIdx = events.findIndex((e) => e.t === 'snapshot');
  const presentIdx = events.findIndex((e) => e.t === 'composite');
  assert.ok(snapIdx >= 0 && presentIdx >= 0, 'snapshot + present ran');
  assert.equal(events[snapIdx].hover, 'pre-draw');
  assert.deepEqual(events[snapIdx].blurs, [12]);
  assert.deepEqual(events[snapIdx].nodes, [41]);
  assert.ok(drawIdx.length >= 2, `expected segmented draws, got ${JSON.stringify(events)}`);
  assert.ok(drawIdx[0] < snapIdx && snapIdx < drawIdx[1], 'segment 0 draws before snapshot, subtree segment after');
  assert.ok(snapIdx < presentIdx, 'snapshot precedes composite present');

  // Segment 0's cumulative pack covers only the content beneath the bar
  // (root bg + card bg); the bar's own bg/border and text land in later
  // segments.
  const plan = snapshotPlan;
  assert.ok(plan && Array.isArray(plan.items), 'composite snapshot context carries the full plan');
  const backdropIdx = plan.items.findIndex((it) => it.kind === RENDER_KIND.BACKDROP_BLUR);
  assert.ok(backdropIdx >= 2, 'backdrop follows root + card');
  assert.equal(events[drawIdx[0]].count, backdropIdx, 'first segment packs exactly the items before the backdrop');
  const barOwnIdx = plan.items.map((it, i) => (it.nodeId === 41 && it.kind !== RENDER_KIND.BACKDROP_BLUR ? i : -1)).filter((i) => i >= 0);
  assert.equal(barOwnIdx.length, 1, 'bar own background+border box emitted once');
  assert.equal(plan.items[barOwnIdx[0]].role, 'background');
  assert.ok(barOwnIdx[0] > backdropIdx, 'bar own background/border box is after the backdrop item');
  const glyphIdx = plan.items.findIndex((it) => it.nodeId === 42 && it.role === 'glyph');
  assert.ok(glyphIdx > barOwnIdx[0], 'bar text glyph paints after bar own background/border');
  const lastDraw = events[drawIdx[drawIdx.length - 1]];
  assert.equal(lastDraw.count, plan.items.filter((it) => it.kind !== RENDER_KIND.BACKDROP_BLUR).length, 'final cumulative pack covers every draw item exactly once');
  assert.ok(!lastDraw.kinds.includes(RENDER_KIND.BACKDROP_BLUR), 'backdrop item never reaches renderer draw');
});

test('M1420 Task A3: stacked/nested backdrop elements each form ordered segments and conserve non-backdrop items', () => {
  // #screen-deck (blur 7) > .deck-battle-bar (blur 12) > nested .deck-badge (blur 8)
  // with content before, between and inside each backdrop element.
  const badgeText = textNode(35, { x: 40, y: 830, w: 40, h: 16 }, { color: [1, 1, 1, 1], fontSize: 12 }, 'BD');
  const badge = el(34, { x: 20, y: 826, w: 120, h: 28 }, { bgColor: [0.1, 0.1, 0.15, 0.5], backdropBlur: 8, radius: 4 }, [badgeText]);
  const battleBarText = textNode(33, { x: 200, y: 842, w: 80, h: 20 }, { color: [1, 1, 1, 1], fontSize: 14 }, 'BT');
  const battleBar = el(32, BAR_BOX, { bgColor: [0.05, 0.07, 0.1, 0.55], backdropBlur: 12, radius: 6, borderWidth: 1, borderColor: [0.4, 0.4, 0.5, 1] }, [badge, battleBarText]);
  const deck = el(31, { x: 0, y: 0, w: 1000, h: 900 }, { bgColor: [0.02, 0.04, 0.08, 0.35], backdropBlur: 7 }, [battleBar]);
  const underCard = el(21, { x: 60, y: 600, w: 300, h: 160 }, { bgColor: [0.3, 0.2, 0.4, 1] }, []);
  const root = el(1, { x: 0, y: 0, w: 1000, h: 900 }, { bgColor: [0.03, 0.03, 0.05, 1] }, [underCard, deck, el(50, { x: 900, y: 10, w: 60, h: 30 }, { bgColor: [0.8, 0.2, 0.2, 1] }, [])]);
  const provider = (node) => {
    if (node === badgeText) {
      return { runs: [{ text: 'BD', rect: { x: 40, y: 830, w: 40, h: 16 }, glyphs: [{ rect: { x: 40, y: 830, w: 18, h: 16 }, uvs: [0, 0, 0.5, 1], textureRef: 0 }] }] };
    }
    if (node === battleBarText) {
      return { runs: [{ text: 'BT', rect: { x: 200, y: 842, w: 80, h: 20 }, glyphs: [{ rect: { x: 200, y: 842, w: 20, h: 20 }, uvs: [0, 0, 0.5, 1], textureRef: 0 }] }] };
    }
    return null;
  };
  const plan = buildDomPlan(root, null, provider);
  const drawPlan = createDrawRenderPlan(plan);
  const backdropIndices = plan.items.map((it, i) => (it.kind === RENDER_KIND.BACKDROP_BLUR ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(plan.items.filter((it) => it.kind === RENDER_KIND.BACKDROP_BLUR).map((it) => [it.nodeId, it.blur]), [[31, 7], [32, 12], [34, 8]], 'deck -> battle bar -> nested badge blurs in paint order');

  const segments = planBackdropDrawSegments(plan);
  assert.ok(segments);
  assert.equal(segments.length, 4, 'three backdrop runs produce four segments');
  const flat = segments.flatMap((s) => s.drawItems.map((d) => d.fullIndex));
  const expected = plan.items.map((_, i) => i).filter((i) => !backdropIndices.includes(i));
  assert.deepEqual(flat, expected, 'segments partition every non-backdrop item exactly once in plan order');
  assert.equal(flat.length, drawPlan.items.length, 'draw item count conserved across segments');
  assert.equal(new Set(flat).size, flat.length, 'no item dropped or duplicated');
  assert.deepEqual(segments.flatMap((s) => s.backdropItems.map((b) => b.itemIndex)), backdropIndices, 'each backdrop appears in exactly one segment at its full-plan index');
  assert.equal(segments.reduce((n, s) => n + s.backdropItems.length, 0), 3, 'no backdrop dropped or duplicated');

  // Each backdrop element's own paint/children land strictly after its
  // backdrop item; content preceding a backdrop is in an earlier segment.
  const segOfFullIndex = new Map();
  const segOfBackdrop = new Map();
  segments.forEach((s, si) => {
    for (const d of s.drawItems) segOfFullIndex.set(d.fullIndex, si);
    for (const b of s.backdropItems) segOfBackdrop.set(b.itemIndex, si);
  });
  const deckBgIdx = plan.items.findIndex((it) => it.nodeId === 31 && it.role === 'background');
  const deckBackdropIdx = plan.items.findIndex((it) => it.nodeId === 31 && it.kind === RENDER_KIND.BACKDROP_BLUR);
  const barBackdropIdx = plan.items.findIndex((it) => it.nodeId === 32 && it.kind === RENDER_KIND.BACKDROP_BLUR);
  const barBgIdx = plan.items.findIndex((it) => it.nodeId === 32 && it.role === 'background');
  const badgeBackdropIdx = plan.items.findIndex((it) => it.nodeId === 34 && it.kind === RENDER_KIND.BACKDROP_BLUR);
  const badgeBgIdx = plan.items.findIndex((it) => it.nodeId === 34 && it.role === 'background');
  const redIdx = plan.items.findIndex((it) => it.nodeId === 50 && it.role === 'background');
  assert.ok(segOfFullIndex.get(underCardBgIndex(plan)) < segOfFullIndex.get(deckBgIdx), 'under-card paints before deck own bg');
  assert.ok(deckBackdropIdx < deckBgIdx, 'deck backdrop precedes deck own bg');
  assert.ok(barBackdropIdx < barBgIdx, 'battle-bar backdrop precedes bar own bg');
  assert.ok(badgeBackdropIdx < badgeBgIdx, 'badge backdrop precedes badge own bg');
  assert.ok(deckBgIdx < barBackdropIdx, 'deck own bg precedes nested battle-bar backdrop');
  assert.ok(barBgIdx < badgeBackdropIdx, 'bar own bg precedes nested badge backdrop');
  assert.ok(badgeBgIdx < redIdx, 'nested badge own bg precedes following sibling');
  assert.equal(segOfFullIndex.get(deckBgIdx), segOfBackdrop.get(deckBackdropIdx) + 1, 'deck own bg is in the segment after its backdrop run');
  assert.equal(segOfFullIndex.get(barBgIdx), segOfBackdrop.get(barBackdropIdx) + 1, 'bar own bg is in the segment after its backdrop run');
  assert.equal(segOfFullIndex.get(badgeBgIdx), segOfBackdrop.get(badgeBackdropIdx) + 1, 'badge own bg is in the segment after its backdrop run');
  assert.equal(plan.items[deckBackdropIdx].blur, 7);
  assert.equal(plan.items[barBackdropIdx].blur, 12);
  assert.equal(plan.items[badgeBackdropIdx].blur, 8);
});

function underCardBgIndex(plan) {
  return plan.items.findIndex((it) => it.nodeId === 21 && it.role === 'background');
}

// ===========================================================================
// Task B - prepacked / packRenderPlan clip-path slot support
// ===========================================================================

const LEFT_BOX = Object.freeze({ x: 40, y: 60, w: 300, h: 180 });
const LEFT_CSS = 'polygon(0 0, 100% 0, 100% 140px, 260px 100%, 0 100%)';
const RIGHT_BOX = Object.freeze({ x: 420, y: 380, w: 220, h: 130 });
const RIGHT_CSS = 'polygon(0 0, 100% 0, 100% 90px, 190px 100%, 0 100%)';

function buildClipPairPlan() {
  const root = el(100, { x: 0, y: 0, w: 1000, h: 900 }, {});
  const leftChild = el(102, { x: 60, y: 80, w: 80, h: 50 }, { bgColor: [0.3, 0.6, 0.9, 1] }, []);
  const left = el(101, LEFT_BOX, { bgColor: [0.1, 0.2, 0.8, 1] }, [leftChild]);
  const rightChild = el(202, { x: 440, y: 400, w: 80, h: 40 }, { bgColor: [0.9, 0.5, 0.2, 1] }, []);
  const right = el(201, RIGHT_BOX, { bgColor: [0.8, 0.2, 0.1, 1] }, [rightChild]);
  const plain = el(301, { x: 40, y: 760, w: 120, h: 40 }, { bgColor: [0.2, 0.8, 0.3, 1] }, []);
  root.childNodes.push(left, right, plain);
  const extras = new Map([
    [left, clipExtrasFor(LEFT_CSS, LEFT_BOX)],
    [right, clipExtrasFor(RIGHT_CSS, RIGHT_BOX)],
  ]);
  const plan = buildDomPlan(root, extras);
  const leftShape = clipExtrasFor(LEFT_CSS, LEFT_BOX).resolvedClipPath;
  const rightShape = clipExtrasFor(RIGHT_CSS, RIGHT_BOX).resolvedClipPath;
  return { plan, leftShape, rightShape };
}

test('M1420 Task B1: packRenderPlan stamps CLIP_PATH slots for own + ancestor-inherited shapes', () => {
  const { plan, leftShape, rightShape } = buildClipPairPlan();
  // Item order: left owner (0), left child (1), right owner (2), right child (3), plain (4).
  assert.deepEqual(plan.items.map((it) => [it.nodeId, it.role]), [
    [101, 'background'], [102, 'background'], [201, 'background'], [202, 'background'], [301, 'background'],
  ]);
  assert.ok(plan.nodeParentIds && plan.nodeClipShapes, 'clip-bearing plan publishes ancestry maps');
  assert.ok(plan.items[0].resolvedClipPath, 'left owner carries own resolvedClipPath');
  assert.equal(plan.items[1].resolvedClipPath, undefined, 'left child carries no own clip metadata');
  assert.ok(plan.items[2].resolvedClipPath, 'right owner carries own resolvedClipPath');
  assert.equal(plan.items[3].resolvedClipPath, undefined, 'right child carries no own clip metadata');
  assert.equal(plan.items[4].resolvedClipPath, undefined, 'plain item carries no clip metadata');

  const packed = packRenderPlan(plan);
  assert.ok(packed.clipTable, 'packRenderPlan returns the clip table descriptor');
  assert.equal(packed.clipTable.shapeCount, 2, 'two distinct polygon shapes interned');
  const params = plan.items.map((_, i) => paramsOf(packed.buffer, i));
  for (const i of [0, 1]) {
    assert.equal(params[i][3] & CLIP_FLAG, CLIP_FLAG, `instance ${i} carries CLIP_PATH`);
    assert.equal(params[i][2], 0, `instance ${i} slot 0 for left polygon`);
  }
  for (const i of [2, 3]) {
    assert.equal(params[i][3] & CLIP_FLAG, CLIP_FLAG, `instance ${i} carries CLIP_PATH`);
    assert.equal(params[i][2], 1, `instance ${i} slot 1 for right polygon`);
  }
  assert.equal(params[4][3] & CLIP_FLAG, 0, 'unclipped plain instance stays unclipped');
  assert.equal(params[4][2], -1, 'unclipped plain auxHandle stays -1');
  // Clip table rows match the exact polygons; instance centers are covered by
  // their own slot and not by the sibling polygon slot.
  const builder = new ClipShapeTableBuilder();
  builder.addShape(leftShape);
  builder.addShape(rightShape);
  const expectTable = builder.build();
  assert.deepEqual(Array.from(packed.clipTable.data.slice(0, expectTable.width * 4 * 2)), Array.from(expectTable.data.slice(0, expectTable.width * 4 * 2)), 'packed clipTable rows equal interned polygons');
  assert.equal(clipShapeCoveragePx(leftShape, 100, 105), 1, 'left child center inside left polygon');
  assert.equal(clipShapeCoveragePx(rightShape, 480, 420), 1, 'right child center inside right polygon');
  assert.equal(clipShapeCoveragePx(leftShape, 480, 420), 0, 'right child center outside left polygon');
  assert.equal(clipShapeCoveragePx(rightShape, 100, 105), 0, 'left child center outside right polygon');
});

test('M1420 Task B2: cross-slice inherited clip resolves through nodeParentIds/nodeClipShapes and legacy fallback', () => {
  const { plan, leftShape, rightShape } = buildClipPairPlan();
  const leftChild = plan.items[1];
  const rightChild = plan.items[3];
  const plain = plan.items[4];
  // Slice carries ONLY descendants (no owner items at all) plus the
  // plan-level tree ancestry maps spread from the full plan.
  const slicePlan = { ...plan, items: [leftChild, rightChild, plain] };
  assert.equal(slicePlan.items.some((it) => it.resolvedClipPath), false, 'slice has no own resolvedClipPath items');
  const packed = packRenderPlan(slicePlan);
  assert.ok(packed.clipTable, 'slice pack returns clip table');
  assert.equal(packed.clipTable.shapeCount, 2);
  const p0 = paramsOf(packed.buffer, 0);
  const p1 = paramsOf(packed.buffer, 1);
  const p2 = paramsOf(packed.buffer, 2);
  assert.equal(p0[3] & CLIP_FLAG, CLIP_FLAG, 'leftChild inherits CLIP_PATH from tree ancestry');
  assert.equal(p0[2], 0, 'leftChild slot = left polygon');
  assert.equal(p1[3] & CLIP_FLAG, CLIP_FLAG, 'rightChild inherits CLIP_PATH from tree ancestry');
  assert.equal(p1[2], 1, 'rightChild slot = right polygon');
  assert.equal(p2[3] & CLIP_FLAG, 0, 'overlapping/other unclipped item inherits no clip');
  assert.equal(p2[2], -1);
  const builder = new ClipShapeTableBuilder();
  builder.addShape(leftShape);
  builder.addShape(rightShape);
  const expectTable = builder.build();
  assert.deepEqual(Array.from(packed.clipTable.data.slice(0, expectTable.width * 4 * 2)), Array.from(expectTable.data.slice(0, expectTable.width * 4 * 2)), 'slice table rows match ancestor polygons');

  // Legacy containment fallback (hand-built plan without ancestry maps):
  // owner with own shape followed by contained descendant inherits the slot,
  // a disjoint sibling stays unclipped.
  const legacyOwner = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 1, rect: [40, 60, 300, 180],
    color: [0.1, 0.2, 0.8, 1], extra: [0, 0, 0, 0], flags: 0,
    resolvedClipPath: leftShape, clipBox: { x: 40, y: 60, w: 300, h: 180 },
  };
  const legacyChild = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 2, rect: [60, 80, 80, 50],
    color: [0.3, 0.6, 0.9, 1], extra: [0, 0, 0, 0], flags: 0,
  };
  const legacyPlain = {
    kind: RENDER_KIND.BOX, role: 'background', nodeId: 3, rect: [40, 760, 120, 40],
    color: [0.2, 0.8, 0.3, 1], extra: [0, 0, 0, 0], flags: 0,
  };
  const legacyPacked = packRenderPlan({ items: [legacyOwner, legacyChild, legacyPlain] });
  const lp = [0, 1, 2].map((i) => paramsOf(legacyPacked.buffer, i));
  assert.equal(lp[0][3] & CLIP_FLAG, CLIP_FLAG, 'legacy owner clipped');
  assert.equal(lp[0][2], 0);
  assert.equal(lp[1][3] & CLIP_FLAG, CLIP_FLAG, 'legacy contained descendant inherits slot');
  assert.equal(lp[1][2], 0);
  assert.equal(lp[2][3] & CLIP_FLAG, 0, 'disjoint sibling unclipped');
  assert.equal(lp[2][2], -1);
  assert.ok(legacyPacked.clipTable && legacyPacked.clipTable.shapeCount === 1);
});

test('M1420 Task B3: renderer direct/repacked draw and prepacked path both bind correct clip slots', () => {
  const { plan, leftShape, rightShape } = buildClipPairPlan();
  const packed = packRenderPlan(plan);

  // (a) Direct drawPlan with matching items length: renderer canonicalizes
  // (repack path) and draws clipped instances against ancestor polygons.
  const envDirect = createClipCaptureGL();
  const rendererDirect = createWebGL2Renderer({ gl: envDirect.gl, width: 1000, height: 900, dpr: 1 });
  rendererDirect.beginFrame({ clear: false });
  envDirect.draws.length = 0;
  drawPlanView(rendererDirect, plan, packed);
  rendererDirect.endFrame();
  assert.equal(envDirect.draws.length, 1);
  const directDraw = envDirect.draws[0];
  assert.equal(directDraw.instanceCount, 5);
  assert.equal(directDraw.clipDeleted, false, 'draw samples a live clip texture');
  const directUpload = latestUploadFor(envDirect, directDraw.clipTex);
  assert.ok(directUpload, 'clip table uploaded and bound for direct draw');
  const dSlots = directDraw.instances.map((inst) => inst.params[2]);
  const dFlags = directDraw.instances.map((inst) => inst.params[3] & CLIP_FLAG);
  assert.deepEqual(dFlags, [CLIP_FLAG, CLIP_FLAG, CLIP_FLAG, CLIP_FLAG, 0], 'direct draw clips owners + inherited children only');
  assert.equal(dSlots[0], dSlots[1], 'left owner/child share slot');
  assert.equal(dSlots[2], dSlots[3], 'right owner/child share slot');
  assert.notEqual(dSlots[0], dSlots[2], 'distinct polygons use distinct slots');
  const leftRow = uploadRowShape(directUpload, dSlots[0]);
  const rightRow = uploadRowShape(directUpload, dSlots[2]);
  assert.equal(leftRow.kind, CLIP_SHAPE_KIND.POLYGON);
  assert.equal(rightRow.kind, CLIP_SHAPE_KIND.POLYGON);
  assertPolygonClose(leftRow.points, LEFT_SHAPE_POINTS, 'direct draw left slot row');
  assertPolygonClose(rightRow.points, RIGHT_SHAPE_POINTS, 'direct draw right slot row');
  assertPolygonClose(leftShape.points, LEFT_SHAPE_POINTS, 'left resolved shape points');
  assertPolygonClose(rightShape.points, RIGHT_SHAPE_POINTS, 'right resolved shape points');
  const [lcx, lcy] = centerOf(directDraw.instances[1].posSize);
  const [rcx, rcy] = centerOf(directDraw.instances[3].posSize);
  assert.equal(clipShapeCoveragePx(leftShape, lcx, lcy), 1, 'left child center covered by its slot polygon');
  assert.equal(clipShapeCoveragePx(rightShape, rcx, rcy), 1, 'right child center covered by its slot polygon');

  // (b) Prepacked path: renderer skips canonical repack because packed count
  // differs from the provided items length (runtime cumulative-segment shape);
  // packed slots + packed.clipTable must still drive correct clipped draws.
  const segOpts = {};
  // Segment 0 contains only the unclipped plain item (plan ancestry maps still
  // present in the segment plan, like runtime createSegmentDrawPlan).
  const seg0Pack = packRenderPlan({ ...plan, items: [plan.items[4]] }, segOpts);
  // Segment 1: left owner + child; segment 2: right owner + child. Same
  // options object shares one builder so concatenated slots stay consistent.
  const seg1Pack = packRenderPlan({ ...plan, items: [plan.items[0], plan.items[1]] }, segOpts);
  const seg2Pack = packRenderPlan({ ...plan, items: [plan.items[2], plan.items[3]] }, segOpts);
  assert.ok(seg0Pack.clipTable, 'clip-free segment of a clip-bearing plan still carries the shared clip table descriptor');
  assert.equal(seg0Pack.clipTable, seg1Pack.clipTable, 'shared options object reuses one clip table descriptor');
  assert.equal(seg1Pack.clipTable, seg2Pack.clipTable, 'shared options object reuses one clip table descriptor across segments');
  assert.equal(seg0Pack.clipTable.shapeCount, 2, 'live descriptor now holds both segment shapes');
  assert.equal(seg0Pack.instanceCount, 1);
  assert.equal(seg1Pack.instanceCount, 2);
  assert.equal(seg2Pack.instanceCount, 2);
  assert.equal(paramsOf(seg0Pack.buffer, 0)[3] & CLIP_FLAG, 0, 'segment 0 plain instance unclipped');
  assert.equal(paramsOf(seg1Pack.buffer, 0)[2], 0, 'segment 1 owner uses slot 0');
  assert.equal(paramsOf(seg1Pack.buffer, 1)[2], 0, 'segment 1 child inherits slot 0');
  assert.equal(paramsOf(seg2Pack.buffer, 0)[2], 1, 'segment 2 owner uses slot 1');
  assert.equal(paramsOf(seg2Pack.buffer, 1)[2], 1, 'segment 2 child inherits slot 1');

  const cumulative = new Float32Array(5 * INSTANCE_STRIDE_FLOATS);
  cumulative.set(seg0Pack.buffer.subarray(0, 1 * INSTANCE_STRIDE_FLOATS), 0);
  cumulative.set(seg1Pack.buffer.subarray(0, 2 * INSTANCE_STRIDE_FLOATS), 1 * INSTANCE_STRIDE_FLOATS);
  cumulative.set(seg2Pack.buffer.subarray(0, 2 * INSTANCE_STRIDE_FLOATS), 3 * INSTANCE_STRIDE_FLOATS);
  const cumulativePacked = {
    ...seg0Pack,
    buffer: cumulative,
    instanceCount: 5,
    strideFloats: INSTANCE_STRIDE_FLOATS,
    floatLength: 5 * INSTANCE_STRIDE_FLOATS,
    byteLength: 5 * INSTANCE_STRIDE_FLOATS * 4,
    clipTable: seg0Pack.clipTable,
  };
  const envPre = createClipCaptureGL();
  const rendererPre = createWebGL2Renderer({ gl: envPre.gl, width: 1000, height: 900, dpr: 1 });
  rendererPre.beginFrame({ clear: false });
  envPre.draws.length = 0;
  // items length 4 !== packed count 5 -> renderer skips canonical repack and
  // consumes the prepacked buffer, exactly like runtime cumulative segments.
  const prepackedView = {
    ...plan,
    items: plan.items.slice(0, 4),
    itemCount: 4,
    count: 5,
    instanceCount: 5,
  };
  drawPlanView(rendererPre, prepackedView, cumulativePacked);
  rendererPre.endFrame();
  assert.equal(envPre.draws.length, 1);
  const preDraw = envPre.draws[0];
  assert.equal(preDraw.instanceCount, 5);
  assert.equal(preDraw.clipDeleted, false);
  const preUpload = latestUploadFor(envPre, preDraw.clipTex);
  assert.ok(preUpload, 'prepacked cumulative draw uploads + binds the shared clip table');
  assert.deepEqual(preDraw.instances.map((i) => i.params[3] & CLIP_FLAG), [0, CLIP_FLAG, CLIP_FLAG, CLIP_FLAG, CLIP_FLAG], 'prepacked cumulative instances keep CLIP_PATH flags');
  assert.deepEqual(preDraw.instances.map((i) => i.params[2]), [-1, 0, 0, 1, 1], 'prepacked cumulative slots match their polygons');
  const preLeftRow = uploadRowShape(preUpload, 0);
  const preRightRow = uploadRowShape(preUpload, 1);
  assertPolygonClose(preLeftRow.points, LEFT_SHAPE_POINTS, 'prepacked left slot row');
  assertPolygonClose(preRightRow.points, RIGHT_SHAPE_POINTS, 'prepacked right slot row');
  for (const idx of [1, 2]) {
    const [cx, cy] = centerOf(preDraw.instances[idx].posSize);
    assert.equal(clipShapeCoveragePx(leftShape, cx, cy), 1, `prepacked left instance ${idx} covered by slot 0 polygon`);
  }
  for (const idx of [3, 4]) {
    const [cx, cy] = centerOf(preDraw.instances[idx].posSize);
    assert.equal(clipShapeCoveragePx(rightShape, cx, cy), 1, `prepacked right instance ${idx} covered by slot 1 polygon`);
  }
});

const LEFT_SHAPE_POINTS = Object.freeze([
  [40, 60], [340, 60], [340, 200], [300, 240], [40, 240],
]);
const RIGHT_SHAPE_POINTS = Object.freeze([
  [420, 380], [640, 380], [640, 470], [610, 510], [420, 510],
]);

test('M1420 Task B4: invalid resolvedClipPath fails closed and clip-free pack output stays byte-identical', () => {
  // Invalid shape: present-but-unsupported geometry clears CLIP_PATH and
  // resets auxHandle to -1 (mirrors batch.mjs applyClipSlotToInstance).
  const invalidPlan = {
    items: [{
      kind: RENDER_KIND.BOX,
      role: 'background',
      nodeId: 1,
      rect: [0, 0, 40, 40],
      color: [1, 0, 0, 1],
      extra: [0, 0, 0, 0],
      flags: 0,
      resolvedClipPath: { type: 'path', d: 'M0 0h10v10z' },
    }],
  };
  const invalidPacked = packRenderPlan(invalidPlan);
  const ip = paramsOf(invalidPacked.buffer, 0);
  assert.equal(ip[3] & CLIP_FLAG, 0, 'invalid clip shape fails closed to rect-only');
  assert.equal(ip[2], -1, 'invalid clip shape resets auxHandle');

  // Clip-free plan: packed bytes equal the legacy writeInstance + field
  // mapper contract, no clip flag is set anywhere, and no clipTable field is
  // added to the result.
  const root = el(500, { x: 0, y: 0, w: 300, h: 200 }, {});
  const child = el(501, { x: 10, y: 10, w: 80, h: 40 }, { bgColor: [0.2, 0.5, 0.7, 1] }, []);
  const text = textNode(502, { x: 20, y: 60, w: 60, h: 20 }, { color: [1, 1, 1, 1], fontSize: 14 }, 'OK');
  root.childNodes.push(child, text);
  const provider = (node) => (node === text
    ? { runs: [{ text: 'OK', rect: { x: 20, y: 60, w: 60, h: 20 }, glyphs: [{ rect: { x: 20, y: 60, w: 16, h: 20 }, uvs: [0, 0, 0.5, 1], textureRef: 0 }] }] }
    : null);
  const clipFreePlan = buildDomPlan(root, null, provider);
  assert.equal('nodeParentIds' in clipFreePlan, false, 'clip-free plan publishes no ancestry maps');
  assert.equal(clipFreePlan.items.some((it) => it.resolvedClipPath !== undefined), false);
  const packed = packRenderPlan(clipFreePlan);
  assert.equal('clipTable' in packed, false, 'clip-free pack adds no clipTable field');
  assert.equal(packed.instanceCount, clipFreePlan.items.length);
  const reference = new Float32Array(clipFreePlan.items.length * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < clipFreePlan.items.length; i += 1) {
    writeInstance(reference, i, renderPlanItemToInstanceFields(clipFreePlan.items[i]));
  }
  assert.deepEqual(Array.from(packed.buffer), Array.from(reference), 'clip-free packed buffer byte-identical to legacy writer output');
  for (let i = 0; i < clipFreePlan.items.length; i += 1) {
    assert.equal(paramsOf(packed.buffer, i)[3] & CLIP_FLAG, 0, `clip-free instance ${i} carries no CLIP_PATH`);
  }
  // Passing a clip table builder for a clip-free plan leaves bytes untouched.
  const builder = new ClipShapeTableBuilder();
  const packedWithBuilder = packRenderPlan(clipFreePlan, { clipTableBuilder: builder });
  assert.deepEqual(Array.from(packedWithBuilder.buffer), Array.from(reference), 'clip-free pack with builder stays byte-identical');
  assert.equal(builder.shapeCount, 0, 'clip-free pack never interns shapes');
});
