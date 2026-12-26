import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_KIND,
  AUDIT_ENGINE_TAG,
  validateDiagnosticsSnapshot,
  DIRTY,
  writeInstance,
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
  BORDER_STYLE,
  VISIBILITY,
} from '../../src/air-contracts/index.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import * as airRuntime from '../../src/air-runtime/index.mjs';

function makeDeps(overrides = {}) {
  const textNode = { nodeType: 3, nodeId: 20, textContent: 'Score 10' };
  const childNode = { nodeId: 11, tagName: 'DIV', childNodes: [textNode] };
  const imgNode = { nodeId: 12, tagName: 'IMG', attributes: new Map([['src', 'logo.png']]), childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [childNode, imgNode] };
  const styles = new Map([
    [root, { bgColor: [0.1, 0.1, 0.2, 1], radius: 4 }],
    [childNode, { bgColor: [0.8, 0.2, 0.2, 1], borderWidth: 1, borderColor: [1, 1, 1, 1], color: [1, 1, 1, 1], overflowX: 'hidden' }],
    [imgNode, {}],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 200, height: 120 }],
    [childNode, { x: 10, y: 10, width: 80, height: 24 }],
    [textNode, { x: 12, y: 14, width: 60, height: 16 }],
    [imgNode, { x: 10, y: 50, width: 32, height: 32 }],
  ]);
  const log = { resolveTree: 0, resolveDirty: [], layoutTree: 0, textLayout: 0, drawPlan: 0, beginFrame: 0, endFrame: 0, upload: 0, composite: 0, published: [] };
  const emptyStats = { instanceCount: 0, drawCalls: 0, textureUploads: 0 };

  const styleResolver = {
    styleOf: (node) => styles.get(node) || null,
    resolveTree(node, ctx) {
      log.resolveTree += 1;
      log.lastResolveTreeCtx = ctx;
      return true;
    },
    resolveDirty(nodes, ctx) {
      log.resolveDirty.push(Array.isArray(nodes) ? nodes.slice() : nodes);
      log.lastResolveDirtyCtx = ctx;
      return true;
    },
  };

  const layoutEngine = {
    layoutTree(node, ctx) {
      log.layoutTree += 1;
      log.lastLayoutCtx = ctx;
      return { layoutOf: (n) => boxes.get(n) || null };
    },
  };

  const fontEngine = {
    layoutTree(node, ctx) {
      log.textLayout += 1;
      log.lastTextLayoutCtx = ctx;
    },
    layoutText(node) {
      if (node.nodeType !== 3) return null;
      return {
        runs: [{
          text: node.textContent,
          rect: [12, 14, 60, 16],
          glyphs: [
            { rect: [12, 14, 8, 16], uvs: [0, 0, 0.1, 1], textureRef: 1 },
            { rect: [20, 14, 8, 16], uvs: [0.1, 0, 0.2, 1], textureRef: 1 },
          ],
        }],
      };
    },
  };

  const renderer = {
    beginFrame(info) {
      log.beginFrame += 1;
      log.lastBeginFrame = info;
    },
    drawPlan(plan, packed) {
      log.drawPlan += 1;
      log.lastDrawPlan = { plan, packed };
      return { drawCalls: 3, textureUploads: 1, drawMs: 0.5, nonBlankAlphaRatio: 0.25 };
    },
    endFrame(info) {
      log.endFrame += 1;
      log.lastEndFrame = info;
    },
  };

  const textureManager = {
    sync(plan, ctx) {
      log.upload += 1;
      log.lastUploadCtx = ctx;
      return { textureUploads: 2, uploadMs: 0.25 };
    },
  };

  const composite = {
    composite(ctx) {
      log.composite += 1;
      log.lastCompositeCtx = ctx;
    },
  };

  const resourceMap = { 'logo.png': { page: 3, uv: [0, 0, 1, 1] } };

  let clock = 1000;
  const advance = (ms) => { clock += ms; };
  const now = () => {
    clock += 1.5;
    return clock;
  };

  const deps = {
    root,
    textNode,
    childNode,
    imgNode,
    styles,
    boxes,
    log,
    styleResolver,
    layoutEngine,
    fontEngine,
    renderer,
    textureManager,
    composite,
    resourceMap,
    now,
    advance,
    publishDiagnostics: (snap) => {
      log.published.push(snap);
    },
    viewport: { width: 320, height: 240, dpr: 2 },
    ...overrides,
  };
  return deps;
}

function makeFakeHost() {
  const requested = [];
  const cancelled = [];
  let next = 1;
  return {
    requested,
    cancelled,
    requestFrame(cb) {
      const handle = next++;
      requested.push({ handle, cb });
      return handle;
    },
    cancelFrame(handle) {
      cancelled.push(handle);
    },
    flush(timestamp) {
      const entry = requested.shift();
      if (!entry) throw new Error('no pending frame');
      entry.cb(timestamp);
      return entry.handle;
    },
  };
}

function createHarness(overrides = {}) {
  const deps = makeDeps(overrides);
  const host = makeFakeHost();
  const dirtyListeners = [];
  const documentShim = overrides.documentShim !== undefined ? overrides.documentShim : {
    onDirtyBatch(cb) {
      dirtyListeners.push(cb);
      return () => {
        const idx = dirtyListeners.indexOf(cb);
        if (idx >= 0) dirtyListeners.splice(idx, 1);
      };
    },
  };
  const runtime = createAirRuntime({
    ...deps,
    requestFrame: overrides.manual ? undefined : (overrides.requestFrame || ((cb) => host.requestFrame(cb))),
    cancelFrame: overrides.manual ? undefined : (overrides.cancelFrame || ((handle) => host.cancelFrame(handle))),
    ...(overrides.runtimeDeps || {}),
  });
  return { deps, host, runtime, dirtyListeners, documentShim };
}

test('runtime end-to-end: mount -> dirty flush -> renderFrame -> diagnostics snapshot validates ok:true', () => {
  const h = createHarness();
  const initResult = h.runtime.init({ root: h.deps.root, document: h.documentShim });
  assert.equal(initResult.mounted, true);
  assert.equal(h.dirtyListeners.length, 1, 'runtime subscribes to dirty batches via the host doc shim');
  assert.equal(h.host.requested.length, 1, 'mount schedules exactly one frame');
  assert.equal(h.deps.log.resolveTree, 0, 'style resolution happens inside the frame');

  h.host.flush(16.7);

  assert.equal(h.deps.log.resolveTree, 1);
  assert.equal(h.deps.log.layoutTree, 1);
  assert.equal(h.deps.log.textLayout, 1);
  assert.equal(h.deps.log.upload, 1);
  assert.equal(h.deps.log.beginFrame, 1);
  assert.equal(h.deps.log.drawPlan, 1);
  assert.equal(h.deps.log.endFrame, 1);
  assert.equal(h.deps.log.composite, 1);

  const plan = h.deps.log.lastDrawPlan.plan;
  assert.equal(plan.items.some((i) => i.kind === RENDER_KIND.BOX), true);
  assert.equal(plan.items.some((i) => i.kind === RENDER_KIND.GLYPH), true);
  assert.equal(plan.items.some((i) => i.kind === RENDER_KIND.TEXTURE_QUAD), true);
  const packed = h.deps.log.lastDrawPlan.packed;
  assert.equal(packed.instanceCount, plan.items.length);
  assert.equal(packed.buffer.length, plan.items.length * INSTANCE_STRIDE_FLOATS);
  assert.equal(h.deps.log.published.length, 1);

  const snap = h.deps.log.published[0];
  const check = validateDiagnosticsSnapshot(snap);
  assert.deepEqual(check, { ok: true, errors: [] });
  assert.equal(snap.engine, AUDIT_ENGINE_TAG);
  assert.equal(snap.ready, true);
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.layoutCount, 1);
  assert.equal(snap.error, null);
  assert.equal(snap.errorCount, 0);
  assert.equal(snap.nonBlankSample.alphaPixelRatio, 0.25);
  assert.equal(snap.drawnBoxes, plan.boxes.length);
  assert.equal(snap.drawnTextRuns, 1);
  assert.equal(snap.drawnGlyphs, 2);
  assert.equal(snap.drawCalls, 3);
  assert.equal(snap.lastFrame.instanceCount, plan.items.length);
  assert.equal(snap.lastFrame.drawCalls, 3);
  assert.equal(snap.lastFrame.textureUploads, 2);
  assert.equal(snap.lastFrame.uploadMs, 0.25);
  assert.equal(snap.lastFrame.drawMs, 0.5);
  for (const key of ['frameMs', 'layoutMs', 'buildMs']) {
    assert.equal(typeof snap.lastFrame[key], 'number', `lastFrame.${key} must be measured`);
    assert.ok(snap.lastFrame[key] >= 0);
  }
  assert.equal(typeof snap.timing.mountMs, 'number');
  assert.equal(typeof snap.timing.firstFrameMs, 'number');
  assert.equal(snap.timing.bootPrewarmMs, null);

  const kinds = snap.renderedRuns.map((r) => r.kind);
  assert.ok(kinds.includes('box'));
  assert.ok(kinds.includes('text'));
  assert.ok(kinds.includes('image'));
  for (const run of snap.renderedRuns) {
    assert.equal('occluded' in run, false);
    assert.ok(Number.isInteger(run.instanceIndex) && run.instanceIndex >= 0);
    const textRun = snap.renderedRuns.find((r) => r.kind === 'text');
    assert.equal(textRun.text, 'Score 10');
    assert.equal(textRun.instanceIndex, plan.textRuns[0].instanceIndex);
  }
  assert.equal(h.runtime.getDiagnostics().frameCount, 1);
  assert.equal(h.runtime.getStats().renderedFrames, 1);
  assert.equal(h.runtime.getStats().scheduler.framesExecuted, 1);
});

test('runtime dirty coalescing: multiple handleDirty calls before a tick issue one requestFrame and one incremental resolve', () => {
  const h = createHarness();
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(10);
  assert.equal(h.deps.log.published.length, 1);

  const before = h.host.requested.length;
  h.dirtyListeners[0]([{ node: h.deps.childNode, mask: DIRTY.STYLE }, { node: h.deps.textNode, mask: DIRTY.TEXT }]);
  h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.CLASS }]);
  h.runtime.handleDirty({ node: h.deps.imgNode, mask: DIRTY.ATTR });
  assert.equal(h.host.requested.length, before + 1, 'coalesced into one scheduled frame');
  assert.equal(h.deps.log.resolveDirty.length, 0, 'style resolve is deferred to frame execution');

  h.host.flush(20);
  assert.equal(h.deps.log.published.length, 2);
  assert.equal(h.deps.log.resolveTree, 1, 'resolveTree only runs on the mount frame');
  assert.equal(h.deps.log.resolveDirty.length, 1);
  const dirtyEntries = h.deps.log.resolveDirty[0];
  assert.deepEqual(
    dirtyEntries.map((entry) => (entry && entry.node ? entry.node.nodeId : entry.nodeId)).slice().sort((a, b) => a - b),
    [11, 12, 20],
  );
  const maskByNode = new Map(dirtyEntries.map((entry) => [entry && entry.node ? entry.node : entry, entry && entry.mask]));
  assert.equal(maskByNode.get(h.deps.childNode), DIRTY.STYLE | DIRTY.CLASS, 'masks are OR-merged per node');
  assert.equal(maskByNode.get(h.deps.textNode), DIRTY.TEXT);
  assert.equal(maskByNode.get(h.deps.imgNode), DIRTY.ATTR);
  assert.equal(h.deps.log.layoutTree, 2);
  const snap = h.deps.log.published[1];
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 2);
  assert.equal(snap.layoutCount, 2);
  assert.equal(h.runtime.getStats().dirtyBatches, 3);
  assert.equal(h.runtime.getStats().dirtyEvents, 4);
  assert.equal(h.runtime.getStats().scheduler.scheduled, 2);
  assert.equal(h.runtime.getStats().scheduler.coalesced, 2);

  const reqAfter = h.host.requested.length;
  const idle = h.runtime.renderFrame(30);
  assert.equal(idle.rendered, false);
  assert.equal(idle.reason, 'clean');
  assert.equal(h.host.requested.length, reqAfter, 'clean frame schedules nothing');
  assert.equal(h.deps.log.published.length, 2, 'clean frame does not publish');
});

test('runtime reports explicit null timing fields when no now() is injected and measures when bootPrewarmMs is given', () => {
  const h = createHarness({ now: undefined, bootPrewarmMs: 42 });
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  const result = h.runtime.renderFrame(5);
  assert.equal(result.rendered, true);
  const snap = h.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true, JSON.stringify(validateDiagnosticsSnapshot(snap).errors));
  assert.equal(snap.lastFrame.frameMs, null);
  assert.equal(snap.lastFrame.layoutMs, null);
  assert.equal(snap.lastFrame.buildMs, null);
  assert.equal(snap.lastFrame.uploadMs, 0.25, 'uploadMs still comes from textureManager stats');
  assert.equal(snap.lastFrame.drawMs, 0.5, 'drawMs still comes from renderer stats');
  assert.equal(snap.timing.bootPrewarmMs, 42);
  assert.equal(snap.timing.mountMs, null);
  assert.equal(snap.timing.firstFrameMs, null);
  assert.equal(snap.lastFrame.instanceCount > 0, true);

  const clean = createHarness();
  clean.runtime.init({ root: clean.deps.root, document: clean.documentShim });
  clean.host.flush(1);
  const timed = clean.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(timed).ok, true);
  assert.equal(typeof timed.timing.mountMs, 'number');
  assert.equal(typeof timed.timing.firstFrameMs, 'number');
  assert.ok(timed.lastFrame.frameMs >= 0);
  assert.ok(timed.lastFrame.layoutMs >= 0);
  assert.ok(timed.lastFrame.buildMs >= 0);
});

test('runtime fail-closed: a throwing dependency records diagnostics.error and keeps the previous frame intact', () => {
  const h = createHarness();
  let explode = false;
  const originalLayout = h.deps.layoutEngine.layoutTree;
  h.deps.layoutEngine.layoutTree = (node, ctx) => {
    if (explode) throw new Error('layout engine crashed');
    return originalLayout(node, ctx);
  };
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  const goodSnap = h.runtime.getDiagnostics();
  const goodPacked = h.deps.log.lastDrawPlan.packed;
  assert.equal(goodSnap.frameCount, 1);

  explode = true;
  h.runtime.handleDirty([{ node: h.deps.root, mask: DIRTY.STYLE }]);
  h.host.flush(2);
  const failedSnap = h.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(failedSnap).ok, true, 'error snapshot still validates');
  assert.equal(failedSnap.error, 'layout engine crashed');
  assert.equal(failedSnap.errorCount, 1);
  assert.equal(failedSnap.errorPhase, 'layout');
  assert.equal(failedSnap.frameCount, 1, 'aborted frame is not counted');
  assert.deepEqual(failedSnap.lastFrame, goodSnap.lastFrame, 'previous lastFrame is preserved');
  assert.equal(failedSnap.ready, true);
  assert.equal(h.deps.log.lastDrawPlan.packed, goodPacked, 'previous packed plan stays in place');
  let stats = h.runtime.getStats();
  assert.equal(stats.failedFrames, 1);
  assert.equal(stats.renderedFrames, 1);
  assert.equal(stats.lastError, 'layout engine crashed');
  assert.equal(stats.dirtyNodes > 0, true, 'dirty state is preserved for retry');

  explode = false;
  const retry = h.runtime.renderFrame(3);
  assert.equal(retry.rendered, true);
  const recoveredSnap = h.runtime.getDiagnostics();
  assert.equal(recoveredSnap.frameCount, 2);
  assert.equal(recoveredSnap.errorCount, 1, 'error history remains visible until cleared');
  assert.equal(h.runtime.getStats().renderedFrames, 2);
  assert.equal(h.runtime.clearError(), true);
  assert.equal(h.runtime.getDiagnostics().error, null);
  stats = h.runtime.getStats();
  assert.equal(stats.lastError, null);
});

test('runtime fail-closed: renderer draw errors and publish errors do not escape renderFrame', () => {
  const h = createHarness();
  let drawBoom = false;
  const originalDraw = h.deps.renderer.drawPlan;
  h.deps.renderer.drawPlan = (plan, packed, ctx) => {
    if (drawBoom) throw new Error('gl context lost');
    return originalDraw(plan, packed, ctx);
  };
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  drawBoom = true;
  h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.STYLE }]);
  const res = h.runtime.renderFrame(2);
  assert.equal(res.rendered, false);
  assert.equal(res.phase, 'draw');
  assert.equal(res.error, 'gl context lost');
  assert.equal(h.runtime.getDiagnostics().frameCount, 1);
  assert.equal(h.runtime.getStats().failedFrames, 1);

  drawBoom = false;
  const throwingHarness = createHarness({ publishDiagnostics: () => { throw new Error('publisher down'); } });
  throwingHarness.runtime.init({ root: throwingHarness.deps.root, document: throwingHarness.documentShim });
  assert.doesNotThrow(() => throwingHarness.host.flush(1));
  const snap = throwingHarness.runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.frameCount, 1);
  assert.equal(snap.ready, true);
});

test('runtime schedules only when dirty, supports direct manual frames, and stop() unsubscribes and cancels', () => {
  const h = createHarness({ manual: true });
  assert.equal(h.host.requested.length, 0);
  const notMounted = h.runtime.renderFrame(1);
  assert.equal(notMounted.rendered, false);
  assert.equal(notMounted.reason, 'not-mounted');

  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  assert.equal(h.host.requested.length, 0, 'manual mode does not call requestFrame');
  const first = h.runtime.renderFrame(1);
  assert.equal(first.rendered, true);
  const second = h.runtime.renderFrame(2);
  assert.equal(second.rendered, false);
  assert.equal(second.reason, 'clean');

  h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.STYLE }]);
  const third = h.runtime.renderFrame(3);
  assert.equal(third.rendered, true);
  assert.equal(h.runtime.getStats().frameCount, 2);
  assert.equal(validateDiagnosticsSnapshot(h.runtime.getDiagnostics()).ok, true);

  assert.throws(() => h.runtime.init({ root: h.deps.root }), /already initialized/);
  assert.throws(() => h.runtime.init({}), TypeError);

  const scheduled = createHarness();
  scheduled.runtime.init({ root: scheduled.deps.root, document: scheduled.documentShim });
  const handle = scheduled.host.requested[0].handle;
  scheduled.runtime.handleDirty([{ node: scheduled.deps.root, mask: DIRTY.STYLE }]);
  assert.equal(scheduled.host.requested.length, 1, 'dirty coalesced behind mount request');
  scheduled.runtime.stop();
  assert.deepEqual(scheduled.host.cancelled, [handle]);
  assert.equal(scheduled.dirtyListeners.length, 0, 'dirty subscription is released on stop');
  assert.equal(scheduled.runtime.getStats().scheduler.scheduled, 1);
});

test('runtime supports injected measureText/textLayout fallback, platform hooks, and direct layoutEngine.layoutOf', () => {
  const h = createHarness({ fontEngine: undefined, textLayout: undefined });
  const calls = [];
  const platform = {
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
    now: () => 50,
  };
  h.deps.platform = platform;
  h.deps.layoutEngine.layoutOf = (node) => h.deps.boxes.get(node) || null;
  h.deps.layoutEngine.layoutTree = (node, ctx) => {
    calls.push(['layout', ctx.viewport.width, ctx.viewport.height]);
    return null;
  };
  h.deps.measureText = (text, style) => {
    calls.push(['measure', text, style.fontSize]);
    return { width: text.length * 8, height: 16 };
  };
  h.deps.textLayout = (root, ctx) => {
    calls.push(['textLayout', ctx.viewport.width, typeof ctx.layoutOf]);
  };
  const runtime = createAirRuntime({
    ...h.deps,
    requestFrame: (cb) => h.host.requestFrame(cb),
    cancelFrame: (handle) => h.host.cancelFrame(handle),
  });
  runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  assert.equal(calls[0][0], 'layout');
  assert.equal(calls[0][1], 400);
  assert.equal(calls[0][2], 300);
  assert.equal(calls[1][0], 'textLayout');
  assert.ok(calls.some((c) => c[0] === 'measure' && c[1] === 'Score 10'));
  const snap = runtime.getDiagnostics();
  assert.equal(validateDiagnosticsSnapshot(snap).ok, true);
  assert.equal(snap.drawnTextRuns, 0, 'measure-only fallback emits no glyph instances, so no visible text run is counted');
  assert.equal(snap.drawnGlyphs, 0, 'measure-only fallback emits no glyph items');
  assert.equal(typeof snap.timing.mountMs, 'number');
});

test('runtime handleDirty tolerates malformed batches, node records, and root fallback', () => {
  const h = createHarness();
  h.runtime.init({ root: h.deps.root, document: h.documentShim });
  h.host.flush(1);
  const r1 = h.runtime.handleDirty([{ node: h.deps.childNode, mask: DIRTY.CLASS }]);
  assert.deepEqual(r1, { accepted: 1, dirtyNodes: 1 });
  h.host.flush(2);
  assert.equal(h.deps.log.resolveDirty[0][0].mask, DIRTY.CLASS);
  assert.equal(h.deps.log.resolveDirty[0][0].node, h.deps.childNode);
  const r2 = h.runtime.handleDirty([h.deps.imgNode]);
  assert.deepEqual(r2, { accepted: 1, dirtyNodes: 1 });
  h.host.flush(3);
  assert.equal(h.deps.log.resolveDirty[1].length, 1);
  assert.equal(h.deps.log.resolveDirty[1][0], h.deps.imgNode, 'bare VNode dirty entries stay bare for resolveDirty');
  const r3 = h.runtime.handleDirty([{ mask: DIRTY.STYLE }]);
  assert.deepEqual(r3, { accepted: 1, dirtyNodes: 1 });
  const r4 = h.runtime.handleDirty([]);
  assert.equal(r4.accepted, 0);
  h.host.flush(4);
  assert.equal(h.runtime.getDiagnostics().frameCount, 4);
  assert.equal(validateDiagnosticsSnapshot(h.runtime.getDiagnostics()).ok, true);
});

// Shapes mirror M513 air-style (StyleResolver returning { styles: Map, sideTables }) and M515 air-layout
// (layoutTree reading getStyleRecord / measureTextRun and returning { nodes: Map, source, stats }).
function createSiblingShapedHarness() {
  const log = { calls: [], resolveTree: 0, resolveDirty: [], resolveNode: 0, measureText: [] };
  const textNode = { nodeType: 3, nodeId: 30, textContent: 'Hello' };
  const hiddenText = { nodeType: 3, nodeId: 31, textContent: 'secret' };
  const hiddenBox = { nodeType: 1, nodeId: 3, tagName: 'DIV', childNodes: [hiddenText] };
  const card = { nodeType: 1, nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeType: 1, nodeId: 1, tagName: 'DIV', childNodes: [card, hiddenBox] };
  textNode.parentNode = card;
  card.parentNode = root;
  hiddenText.parentNode = hiddenBox;
  hiddenBox.parentNode = root;

  const rootRec = createStyleRecord();
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_R, 0.1);
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_G, 0.1);
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_B, 0.2);
  writeStyleF32(rootRec, STYLE_U32.BG_COLOR_A, 1);
  writeStyleU32(rootRec, STYLE_U32.BORDER_STYLE, BORDER_STYLE.SOLID);
  writeStyleF32(rootRec, STYLE_U32.BT, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_A, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_R, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_G, 1);
  writeStyleF32(rootRec, STYLE_U32.BORDER_COLOR_B, 1);
  writeStyleU32(rootRec, STYLE_U32.GRAD_REF, 0);

  const cardRec = createStyleRecord();
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_R, 0.8);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_G, 0.2);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_B, 0.2);
  writeStyleF32(cardRec, STYLE_U32.BG_COLOR_A, 1);
  writeStyleU32(cardRec, STYLE_U32.BORDER_STYLE, BORDER_STYLE.SOLID);
  writeStyleF32(cardRec, STYLE_U32.BT, 2);
  writeStyleF32(cardRec, STYLE_U32.COLOR_R, 1);
  writeStyleF32(cardRec, STYLE_U32.COLOR_G, 1);
  writeStyleF32(cardRec, STYLE_U32.COLOR_B, 1);
  writeStyleU32(cardRec, STYLE_U32.AUX_SHADOW_REF, 0);

  const hiddenRec = createStyleRecord();
  writeStyleU32(hiddenRec, STYLE_U32.VISIBILITY, VISIBILITY.HIDDEN);

  const tables = {
    shadows: [{
      boxShadow: [{ offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: false }],
      textShadow: [],
    }],
    transforms: [],
    gradients: [{
      type: 'linear',
      angle: 90,
      stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: null }, { color: { r: 0, g: 0, b: 1, a: 1 }, position: null }],
    }],
    images: [],
    fontFamilies: [],
  };
  const styles = new Map([[root, rootRec], [card, cardRec], [hiddenBox, hiddenRec]]);
  const sideTablesView = () => ({
    shadows: tables.shadows,
    transforms: tables.transforms,
    gradients: tables.gradients,
    images: tables.images,
    fontFamilies: tables.fontFamilies,
  });

  const initialBoxes = new Map([
    [root, { x: 0, y: 0, w: 200, h: 150 }],
    [card, { x: 10, y: 10, w: 120, h: 40 }],
    [textNode, { x: 14, y: 16, w: 100, h: 16 }],
    [hiddenBox, { x: 10, y: 60, w: 80, h: 20 }],
    [hiddenText, { x: 12, y: 62, w: 60, h: 16 }],
  ]);

  const styleResolver = {
    resolveTree(rootNode, opts) {
      log.resolveTree += 1;
      log.lastResolveTree = { rootNode, opts };
      return { styles, sideTables: sideTablesView(), recomputedCount: 3, cacheHitCount: 0, recomputedNodes: [root, card, hiddenBox] };
    },
    resolveDirty(dirty, opts) {
      log.resolveDirty.push(dirty);
      log.lastResolveDirtyOpts = opts;
      return { styles, sideTables: sideTablesView(), recomputedCount: 1, cacheHitCount: 0, recomputedNodes: [] };
    },
    resolveNode(node, opts) {
      log.resolveNode += 1;
      log.lastResolveNodeOpts = opts;
      return styles.get(node) || null;
    },
  };

  const layoutEngine = {
    layoutTree(rootNode, opts) {
      log.calls.push({ rootNode, opts });
      if (typeof opts.getStyleRecord !== 'function') throw new TypeError('air-layout requires opts.getStyleRecord');
      if (typeof opts.measureTextRun !== 'function') throw new TypeError('air-layout requires opts.measureTextRun');
      if (!opts.getStyleRecord(rootNode)) throw new Error('air-layout: root style record missing');
      const nodes = new Map();
      for (const [node, box] of initialBoxes) {
        nodes.set(node, { ...box, contentX: box.x, contentY: box.y, contentW: box.w, contentH: box.h, lines: [], clipRect: null });
      }
      const textNodes = [textNode, hiddenText];
      for (const tn of textNodes) {
        const record = opts.getStyleRecord(tn);
        const measured = opts.measureTextRun({ text: tn.textContent, style: { fontSize: 16, lineHeight: 19.2 }, record });
        if (!measured || typeof measured.width !== 'number' || typeof measured.height !== 'number') {
          throw new Error('measureTextRun must return { width, height }');
        }
        nodes.get(tn).w = measured.width;
      }
      return { nodes, source: 'js', stats: { nodeCount: nodes.size, measuredTextNodes: textNodes.length, layoutPasses: 1 } };
    },
  };

  const glyphRuns = (node, ctx) => {
    if (node.nodeType !== 3) return null;
    const rect = ctx.rect || { x: 0, y: 0, w: 0, h: 0 };
    const glyphs = [];
    const step = rect.w / Math.max(1, node.textContent.length);
    for (let i = 0; i < node.textContent.length; i++) {
      glyphs.push({ rect: [rect.x + i * step, rect.y, step, rect.h], uvs: [0, 0, 1, 1], textureRef: 2 });
    }
    return { runs: [{ text: node.textContent, rect: [rect.x, rect.y, rect.w, rect.h], glyphs }] };
  };

  return { log, root, card, textNode, hiddenBox, hiddenText, rootRec, cardRec, hiddenRec, styles, tables, sideTablesView, styleResolver, layoutEngine, glyphRuns };
}

test('runtime integrates with M513-shaped style resolver ({styles, sideTables}) and M515-shaped layout ({nodes})', () => {
  const s = createSiblingShapedHarness();
  const frames = [];
  const published = [];
  const runtime = createAirRuntime({
    styleResolver: s.styleResolver,
    layoutEngine: s.layoutEngine,
    fontEngine: {
      measureText: (text, style) => {
        s.log.measureText.push({ text, fontSize: style && style.fontSize });
        return { width: text.length * 10, height: 16 };
      },
    },
    textRunsProvider: s.glyphRuns,
    renderer: {
      drawPlan(plan, packed) {
        frames.push({ plan, packed });
        return { drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 200, height: 150, dpr: 1 },
    publishDiagnostics: (snap) => published.push(snap),
  });
  const init = runtime.init({ root: s.root });
  assert.equal(init.mounted, true);
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'frame failed');
  assert.ok(first.instanceCount > 0, `expected non-zero instanceCount, got ${first.instanceCount}`);
  assert.ok(first.drawnBoxes >= 2, `expected root border box + card box, got ${first.drawnBoxes}`);
  assert.ok(first.drawnTextRuns >= 1, 'visible text run must be drawn');
  assert.ok(first.drawnGlyphs > 0, 'visible glyph instances must be drawn');

  const plan = frames[0].plan;
  const shadowItems = plan.items.filter((i) => i.role === 'shadow');
  assert.equal(shadowItems.length, 1, 'boxShadow group yields one shadow item');
  assert.deepEqual(shadowItems[0].rect, [12, 13, 120, 40]);
  assert.deepEqual(shadowItems[0].shadow, { x: 2, y: 3, blur: 4, spread: 0, color: [0, 0, 0, 0.5] });
  const gradItems = plan.items.filter((i) => i.kind === RENDER_KIND.LINEAR_GRAD);
  assert.equal(gradItems.length, 1);
  assert.equal(gradItems[0].auxHandle, 0);
  assert.deepEqual(gradItems[0].gradient.stops.map((st) => st.offset), [0, 1], 'null gradient stop positions distribute to [0, 1]');
  const glyphItems = plan.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphItems.length, 'Hello'.length, 'only visible text emits glyph instances');
  assert.equal(glyphItems.every((i) => i.nodeId === 30), true);
  assert.equal(plan.textRuns.length, 1);
  assert.equal(plan.textRuns[0].text, 'Hello');
  assert.equal(plan.items.some((i) => i.nodeId === 3 || i.nodeId === 31), false, 'visibility:hidden subtree emits nothing');

  const layoutCall = s.log.calls[0].opts;
  assert.equal(layoutCall.getStyleRecord(s.root), s.styles.get(s.root));
  assert.equal(layoutCall.getStyleRecord(s.card), s.styles.get(s.card));
  assert.equal(layoutCall.styleOf(s.card), s.styles.get(s.card));
  assert.equal(layoutCall.getStyleRecord(s.textNode), null, 'text nodes are not resolved as elements');
  assert.equal(layoutCall.measureTextRun({ text: 'Hi', style: { fontSize: 16 }, record: null }).width, 20);
  assert.ok(s.log.measureText.some((c) => c.text === 'Hello' && c.fontSize === 16));
  assert.equal(s.log.resolveTree, 1);
  assert.equal(s.log.resolveNode, 0, 'resolveTree styles map satisfies lookups without per-node resolveNode');
  assert.equal(validateDiagnosticsSnapshot(published[0]).ok, true);

  s.tables.gradients.push({
    type: 'linear',
    angle: 45,
    stops: [{ color: { r: 0, g: 1, b: 0, a: 1 }, position: null }, { color: { r: 0, g: 0, b: 0, a: 1 }, position: null }],
  });
  writeStyleU32(s.cardRec, STYLE_U32.GRAD_REF, 1);
  runtime.handleDirty([{ node: s.card, mask: DIRTY.STYLE }]);
  const second = runtime.renderFrame(32);
  assert.equal(second.rendered, true, second.error || 'dirty frame failed');
  assert.equal(s.log.resolveTree, 1, 'dirty frame uses incremental resolveDirty');
  assert.equal(s.log.resolveDirty.length, 1);
  assert.equal(s.log.resolveDirty[0].length, 1);
  assert.equal(s.log.resolveDirty[0][0].node, s.card);
  assert.equal(s.log.resolveDirty[0][0].mask, DIRTY.STYLE, 'dirty mask is preserved for resolveDirty');
  assert.equal(s.log.calls[1].opts.dirtyNodes.length, 1);
  assert.equal(s.log.calls[1].opts.dirtyNodes[0], s.card, 'layout receives bare dirty nodes');
  const secondGrad = frames[1].plan.items.filter((i) => i.kind === RENDER_KIND.LINEAR_GRAD);
  assert.equal(secondGrad.length, 2, 'newly interned gradient handle appears on the dirty frame');
  assert.equal(secondGrad[1].auxHandle, 1);
  assert.equal(secondGrad[1].gradient.angle, 45);
  assert.deepEqual(secondGrad[1].gradient.stops.map((st) => st.offset), [0, 1]);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

test('runtime accepts a resolveNode-only style resolver as the per-node lookup', () => {
  const s = createSiblingShapedHarness();
  const calls = [];
  const frames = [];
  const styleResolver = {
    resolveNode(node, opts) {
      calls.push({ node, opts });
      return s.styles.get(node) || null;
    },
  };
  const runtime = createAirRuntime({
    styleResolver,
    layoutEngine: s.layoutEngine,
    fontEngine: { measureText: (text) => ({ width: text.length * 10, height: 16 }) },
    textRunsProvider: s.glyphRuns,
    renderer: {
      drawPlan(plan, packed) {
        frames.push({ plan, packed });
        return { drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 200, height: 150, dpr: 1 },
  });
  runtime.init({ root: s.root });
  const res = runtime.renderFrame(8);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  assert.ok(res.instanceCount > 0, `expected non-zero instanceCount, got ${res.instanceCount}`);
  assert.ok(res.drawnBoxes >= 2);
  assert.ok(res.drawnTextRuns >= 1);
  assert.ok(res.drawnGlyphs > 0);
  assert.ok(calls.length > 0, 'resolveNode is used for per-node style lookup');
  assert.equal(calls[0].opts.viewport.width, 200, 'resolveNode receives frame viewport options');
  assert.equal(calls.some((c) => c.node.nodeType === 3), false, 'text nodes inherit parent style instead of resolveNode');
  assert.equal(frames[0].plan.items.some((i) => i.nodeId === 3 || i.nodeId === 31), false);
  assert.equal(frames[0].plan.textRuns.length, 1);
  assert.equal(validateDiagnosticsSnapshot(runtime.getDiagnostics()).ok, true);
});

test('runtime validates required dependencies and index re-exports the full module surface', () => {
  assert.throws(() => createAirRuntime(null), TypeError);
  assert.throws(() => createAirRuntime({}), TypeError);
  assert.throws(() => createAirRuntime({ styleResolver: {}, layoutEngine: { layoutTree: () => null } }), TypeError);
  assert.throws(() => createAirRuntime({ styleResolver: { styleOf: () => null } }), TypeError);
  for (const name of [
    'createAirRuntime', 'createDiagnosticsCollector', 'createFrameScheduler',
    'buildRenderPlan', 'packRenderPlan', 'renderPlanItemToInstanceFields',
    'normalizeStyle', 'normalizeRect', 'normalizeColor4', 'normalizeViewport',
    'sanitizeRenderedRuns',
  ]) {
    assert.equal(typeof airRuntime[name], 'function', `index must export ${name}`);
  }
  const offsets = INSTANCE_ATTRIBS.map((a) => a.offsetFloats);
  assert.equal(offsets.length, 10);
  const buf = new Float32Array(INSTANCE_STRIDE_FLOATS);
  writeInstance(buf, 0, { aPosSize: [1, 2, 3, 4] });
  assert.deepEqual(Array.from(buf.slice(0, 4)), [1, 2, 3, 4]);
});
