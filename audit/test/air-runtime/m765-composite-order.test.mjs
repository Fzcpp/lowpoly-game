// M765 — Composite ordering RC2 pre-draw snapshot split.
//
// The bug (M758 RC2): `runtime` drew the whole plan (including an overlay's
// own descendants) before `deps.composite` ran the backdrop blur, so the blur
// snapshot captured the overlay's own text/content instead of only what was
// painted beneath the backdrop element. The fix splits the draw at each
// BACKDROP_BLUR item: earlier segments draw first, then the composite hook
// snapshots/presents that backdrop, then later segments (the subtree) draw.

import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import {
  createSegmentDrawPlan,
  createAirRuntime,
  planBackdropDrawSegments,
} from '../../src/air-runtime/runtime.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';

// ---- pure segment planning ------------------------------------------------

function box(role) { return { kind: RENDER_KIND.BOX, role }; }
function blur() { return { kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', backdropBlur: 8 }; }

test('planBackdropDrawSegments splits content / blur / subtree into segments', () => {
  const plan = { items: [box('background'), box('background'), blur(), box('background'), box('text')] };
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].drawItems.length, 2);
  assert.equal(segs[0].backdropItems.length, 1);
  assert.equal(segs[0].backdropItems[0].itemIndex, 2);
  assert.equal(segs[1].drawItems.length, 2);
  assert.equal(segs[1].backdropItems.length, 0);
});

test('planBackdropDrawSegments returns null without backdrop items', () => {
  assert.equal(planBackdropDrawSegments({ items: [box('background')] }), null);
  assert.equal(planBackdropDrawSegments({ items: [] }), null);
  assert.equal(planBackdropDrawSegments(null), null);
  assert.equal(planBackdropDrawSegments({}), null);
});

test('planBackdropDrawSegments groups adjacent backdrops in one segment', () => {
  const plan = { items: [box('background'), blur(), blur(), box('background')] };
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].backdropItems.length, 2);
  assert.equal(segs[1].drawItems.length, 1);
});

test('planBackdropDrawSegments keeps a leading backdrop segment drawable (empty draw)', () => {
  const plan = { items: [blur(), box('background')] };
  const segs = planBackdropDrawSegments(plan);
  assert.equal(segs.length, 2);
  assert.equal(segs[0].drawItems.length, 0);
  assert.equal(segs[0].backdropItems.length, 1);
  assert.equal(segs[1].drawItems.length, 1);
});

function planWithBoxes() {
  return {
    items: [box('background'), blur(), box('background')],
    boxes: [
      { nodeId: 1, itemIndex: 0 },
      { nodeId: 2, itemIndex: 1 },
      { nodeId: 3, itemIndex: 2 },
    ],
    textRuns: [],
    images: [],
    backgroundLayers: [],
    backdropBlurs: [{ nodeId: 2, itemIndex: 1, blur: 8 }],
    texturePages: [0],
    gradTable: null,
    itemCount: 3,
  };
}

test('createSegmentDrawPlan remaps box indices to global draw ordinals', () => {
  const plan = planWithBoxes();
  const segs = planBackdropDrawSegments(plan);
  const map = new Int32Array(3).fill(-1);
  let ord = 0;
  for (const seg of segs) for (const d of seg.drawItems) { map[d.fullIndex] = ord; ord += 1; }
  const seg0 = createSegmentDrawPlan(plan, segs[0], map);
  assert.equal(seg0.items.length, 1);
  assert.deepEqual(seg0.boxes.map((b) => b.itemIndex), [0, -1, 1].map((v) => (v === -1 ? 1 : v)));
  // Box pointing at the backdrop item itself keeps its index (not a draw item).
  assert.equal(seg0.boxes[1].itemIndex, 1);
  const seg1 = createSegmentDrawPlan(plan, segs[1], map);
  assert.equal(seg1.items.length, 1);
  assert.equal(seg1.boxes[2].itemIndex, 1);
  assert.deepEqual(seg1.texturePages, [0]);
  assert.deepEqual(seg1.backdropBlurs, plan.backdropBlurs);
});

// ---- frame-level ordering (recording fakes) -------------------------------

function makeTree() {
  const bgChild = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const textNode = { nodeId: 4, nodeType: 3, textContent: 'HELLO', childNodes: [] };
  const overlayText = { nodeId: 5, nodeType: 3, textContent: 'OVERLAY', childNodes: [] };
  const overlay = { nodeId: 3, tagName: 'DIV', childNodes: [overlayText] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [bgChild, overlay] };
  const styles = new Map([
    [root, { bgColor: [0.1, 0.1, 0.1, 1] }],
    [bgChild, { bgColor: [0.2, 0.2, 0.8, 1] }],
    [textNode, { color: [1, 1, 1, 1] }],
    [overlay, { bgColor: [0, 0, 0, 0.4], backdropBlur: 8 }],
    [overlayText, { color: [1, 1, 1, 1] }],
  ]);
  const boxesMap = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [bgChild, { x: 10, y: 10, width: 80, height: 24 }],
    [textNode, { x: 12, y: 14, width: 60, height: 16 }],
    [overlay, { x: 0, y: 0, width: 200, height: 120 }],
    [overlayText, { x: 20, y: 20, width: 60, height: 16 }],
  ]);
  return { root, styles, boxesMap };
}

function makeRuntime({ withSnapshot = true, withComposite = true } = {}) {
  const { root, styles, boxesMap } = makeTree();
  const events = [];
  const styleResolver = {
    styleOf: (n) => styles.get(n) || null,
    resolveTree() { return true; },
    resolveDirty() { return true; },
  };
  const layoutEngine = {
    layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; },
  };
  const fontEngine = {
    layoutTree() {},
    layoutText(node) {
      if (node.nodeType !== 3) return null;
      return {
        runs: [{
          text: node.textContent,
          rect: [20, 20, 60, 16],
          glyphs: [{ rect: [20, 20, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 }],
        }],
      };
    },
  };
  const renderer = {
    beginFrame(info) { events.push({ t: 'begin', seg: info.segmentIndex }); },
    drawPlan(input) {
      const kinds = (input.items || []).map((i) => i.kind);
      events.push({ t: 'draw', kinds, roles: (input.items || []).map((i) => i.role) });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame(info) { events.push({ t: 'end', seg: info.segmentIndex }); },
  };
  const composite = withComposite ? {
    composite(ctx) { events.push({ t: 'composite', phase: ctx.phase, hover: ctx.backdropHover, items: (ctx.backdropItems || []).length }); },
    ...(withSnapshot ? { snapshot(ctx) { events.push({ t: 'snapshot', phase: ctx.phase, hover: ctx.backdropHover, items: (ctx.backdropItems || []).length, blurs: (ctx.backdropBlurs || []).length }); } } : {}),
  } : undefined;
  const runtime = createAirRuntime({
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    composite,
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  return { runtime, events };
}

function planKinds(runtime) {
  const plan = runtime.getPlan ? runtime.getPlan() : runtime.lastPlan;
  return plan;
}

test('pre-draw split: backdrop present runs before the overlay subtree draws', () => {
  const { runtime, events } = makeRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const seq = events.map((e) => e.t);
  const drawIdx = events.map((e, i) => (e.t === 'draw' ? i : -1)).filter((i) => i >= 0);
  const presentIdx = events.findIndex((e) => e.t === 'composite');
  const snapIdx = events.findIndex((e) => e.t === 'snapshot');
  assert.ok(snapIdx >= 0, 'snapshot hook ran');
  assert.equal(events[snapIdx].hover, 'pre-draw');
  assert.equal(events[presentIdx].hover, 'pre-draw');
  // First draw segment (background) precedes snapshot/present...
  assert.ok(drawIdx[0] < snapIdx && drawIdx[0] < presentIdx);
  // ...and the subtree draw (after the backdrop) follows the present.
  assert.ok(drawIdx.length >= 2, `expected >=2 draw calls, got ${JSON.stringify(events)}`);
  assert.ok(drawIdx[1] > presentIdx);
  // The blur is presented exactly once for the single backdrop item.
  assert.equal(events.filter((e) => e.t === 'composite').length, 1);
  assert.equal(events[snapIdx].items, 1);
  assert.equal(events[snapIdx].blurs, 1);
});

test('legacy fallback: composite without snapshot keeps single draw + post composite', () => {
  const { runtime, events } = makeRuntime({ withSnapshot: false });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.equal(events.filter((e) => e.t === 'draw').length, 1);
  assert.equal(events.filter((e) => e.t === 'composite').length, 1);
  assert.equal(events.find((e) => e.t === 'composite').hover, undefined);
});

test('legacy fallback: no composite still renders the backdrop plan', () => {
  const { runtime, events } = makeRuntime({ withComposite: false });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.equal(events.filter((e) => e.t === 'draw').length, 1);
});

test('draw segments cover exactly the non-backdrop items', () => {
  const { runtime, events } = makeRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true);
  const drawnKinds = events.filter((e) => e.t === 'draw').flatMap((e) => e.kinds);
  assert.ok(!drawnKinds.includes(RENDER_KIND.BACKDROP_BLUR), 'renderer never draws backdrop items');
  assert.ok(drawnKinds.length > 0);
});

// ---- integration with the real air-composite pipeline ---------------------

test('integrates with createCompositePipeline: legacy fallback until the pipeline exposes snapshot()', async () => {
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const { createFboPool } = await import('../../src/air-composite/fbo-pool.mjs');
  const { createMockGL } = await import('../air-composite/helpers.mjs');
  const seen = [];
  const { root, styles, boxesMap } = makeTree();
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    viewport: { width: 400, height: 300 },
    layers: [{
      name: 'probe',
      phase: 'before-blur',
      run(ctx) { seen.push({ phase: ctx.phase, called: true }); },
    }],
  });
  // Wrap: the pipeline has no snapshot() hook today, so runtime falls back to
  // legacy single-draw + post composite. Assert that contract holds and the
  // blur still applies.
  const events = [];
  const runtime = createAirRuntime({
    styleResolver: { styleOf: (n) => styles.get(n) || null, resolveTree() { return true; }, resolveDirty() { return true; } },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return { runs: [{ text: node.textContent, rect: [20, 20, 60, 16], glyphs: [{ rect: [20, 20, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
      },
    },
    renderer: {
      drawPlan(input) { events.push(['draw', input.count]); return { drawCalls: 1, instanceCount: input.count, drawMs: 0.1 }; },
    },
    composite: pipeline,
    viewport: { width: 400, height: 300 },
    now: () => 1000,
  });
  runtime.init({ root });
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  assert.equal(events.filter((e) => e[0] === 'draw').length, 1, 'pipeline without snapshot() uses legacy single draw');
  pipeline.dispose();
});
