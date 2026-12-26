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
      log.resolveDirty.push(nodes.map((n) => n.nodeId));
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
  assert.deepEqual(h.deps.log.resolveDirty[0].slice().sort((a, b) => a - b), [11, 12, 20]);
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
  assert.equal(snap.drawnTextRuns, 1);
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
  const r2 = h.runtime.handleDirty([h.deps.imgNode]);
  assert.deepEqual(r2, { accepted: 1, dirtyNodes: 1 });
  h.host.flush(3);
  const r3 = h.runtime.handleDirty([{ mask: DIRTY.STYLE }]);
  assert.deepEqual(r3, { accepted: 1, dirtyNodes: 1 });
  const r4 = h.runtime.handleDirty([]);
  assert.equal(r4.accepted, 0);
  h.host.flush(4);
  assert.equal(h.runtime.getDiagnostics().frameCount, 4);
  assert.equal(validateDiagnosticsSnapshot(h.runtime.getDiagnostics()).ok, true);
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
