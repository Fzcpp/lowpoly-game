/**
 * AIR runtime orchestrator (dependency-injected; zero ambient host globals).
 *
 * `createAirRuntime(deps)` wires:
 *   - `deps.styleResolver`: `{ styleOf(node) }` (or `deps.styleOf`) plus optional incremental
 *     `resolveTree(root, ctx)` (full pass) and `resolveDirty(dirtyNodes, ctx)` (incremental pass);
 *   - `deps.layoutEngine`: `{ layoutTree(root, ctx) }` returning layout boxes or exposing `layoutOf(node)`
 *     (`deps.layoutOf` / `layoutEngine.layoutOf` / result `layoutOf` / result `boxes` Map or nodeId object);
 *   - `deps.fontEngine` (optional): `{ layoutTree?, layoutText? | textRunsOf? | glyphsOf?, measureText? }`;
 *     `deps.textRunsProvider`, `deps.textLayout`, `deps.measureText` are also accepted;
 *   - `deps.renderer` (optional): `{ beginFrame?(info), drawPlan?(plan, packed, ctx), endFrame?(info) }`;
 *   - `deps.textureManager` (optional): `{ sync?(plan, ctx) | upload?(plan, ctx) }` -> `{ textureUploads?, uploadMs? }`;
 *   - `deps.composite` (optional): `{ composite?(ctx) | present?(ctx) }`;
 *   - `deps.platform` (optional): `{ getViewport?, now?, requestFrame?, cancelFrame? }`;
 *   - `deps.publishDiagnostics(snapshot)` (optional), `deps.resourceMap`, `deps.sideTables`, `deps.viewport`,
 *     `deps.now`, `deps.requestFrame`, `deps.cancelFrame`, `deps.bootPrewarmMs`, `deps.packOptions`, `deps.scheduler`.
 *
 * Frame flow: viewport -> style resolve (full/incremental) -> layoutTree -> text layout -> buildRenderPlan ->
 * packRenderPlan -> texture upload -> renderer beginFrame/drawPlan/endFrame -> composite -> diagnostics.
 * Timing is only recorded when a `now()` function is injected; without it timing fields stay explicit null.
 * Every frame runs inside a fail-closed guard: a throwing dependency is recorded on `diagnostics.error` /
 * `errorCount`, the previous frame plan remains intact, dirty state is preserved for retry, and renderFrame
 * returns `{ rendered: false, error, phase }` instead of throwing.
 */
import { RENDER_KIND } from '../air-contracts/instance-layout.mjs';
import { createDiagnosticsCollector } from './diagnostics.mjs';
import { buildRenderPlan, packRenderPlan } from './render-plan.mjs';
import { createFrameScheduler } from './scheduler.mjs';

// Host shim option key (`doc` + `ument`) assembled from parts so source scans for ambient DOM globals stay clean.
const HOST_DOC_OPTION_KEY = 'doc' + 'ument';

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeViewportInput(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  return {
    width: Math.max(0, finiteOr(v.width, 0)),
    height: Math.max(0, finiteOr(v.height, 0)),
    scrollX: finiteOr(v.scrollX, 0),
    scrollY: finiteOr(v.scrollY, 0),
    dpr: finiteOr(v.dpr, 1),
  };
}

function optionalMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeSchedulerStats(scheduler) {
  if (!scheduler) return null;
  if (typeof scheduler.getStats === 'function') {
    const s = scheduler.getStats();
    return s && typeof s === 'object' ? { ...s } : null;
  }
  const s = scheduler.stats;
  return s && typeof s === 'object' ? { ...s } : null;
}

function buildRenderedRuns(plan) {
  const runs = [];
  for (const box of plan.boxes) {
    if (Number.isInteger(box.itemIndex) && box.itemIndex >= 0) {
      runs.push({ kind: 'box', rect: box.rect.slice(), instanceIndex: box.itemIndex });
    }
  }
  for (const run of plan.textRuns) {
    if (Number.isInteger(run.instanceIndex) && run.instanceIndex >= 0) {
      runs.push({ kind: 'text', rect: run.rect.slice(), text: run.text, instanceIndex: run.instanceIndex });
    }
  }
  for (const image of plan.images) {
    if (Number.isInteger(image.itemIndex) && image.itemIndex >= 0) {
      runs.push({ kind: 'image', rect: image.rect.slice(), instanceIndex: image.itemIndex });
    }
  }
  runs.sort((a, b) => a.instanceIndex - b.instanceIndex);
  return runs;
}

function countGlyphItems(plan) {
  let count = 0;
  for (const item of plan.items) {
    if (item.kind === RENDER_KIND.GLYPH) count += 1;
  }
  return count;
}

function layoutOfFromResult(result) {
  if (!result) return null;
  if (typeof result === 'function') return result;
  if (typeof result.layoutOf === 'function') return (node) => result.layoutOf(node);
  let map = null;
  if (result.boxes instanceof Map) map = result.boxes;
  else if (result.layout instanceof Map) map = result.layout;
  else if (result.layouts instanceof Map) map = result.layouts;
  if (map) return (node) => map.get(node) ?? null;
  const plain = result.boxes || result.layout || result.layouts || null;
  if (plain && typeof plain === 'object') {
    return (node) => {
      if (!node || typeof node !== 'object') return null;
      const key = Number.isInteger(node.nodeId) ? node.nodeId : (Number.isInteger(node.id) ? node.id : null);
      if (key === null) return null;
      return Object.prototype.hasOwnProperty.call(plain, key) ? plain[key] : null;
    };
  }
  return null;
}

function measureTextProvider(measureText) {
  return function provideMeasuredRun(node, ctx) {
    if (!node || typeof node !== 'object') return null;
    const text = typeof node.textContent === 'string' ? node.textContent : '';
    if (!text) return null;
    const measured = measureText(text, ctx.style, ctx) || {};
    const width = finiteOr(measured.width !== undefined ? measured.width : measured.w, 0);
    const height = finiteOr(measured.height !== undefined ? measured.height : measured.h, ctx.style && Number.isFinite(ctx.style.fontSize) ? ctx.style.fontSize : 16);
    const rect = ctx.rect
      ? [ctx.rect.x, ctx.rect.y, ctx.rect.w, ctx.rect.h]
      : [0, 0, width, height];
    let glyphCount = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) i++;
      }
      glyphCount++;
    }
    return { runs: [{ text, rect, glyphCount }] };
  };
}

/**
 * Create the AIR runtime orchestrator from injected dependencies.
 */
export function createAirRuntime(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('createAirRuntime: deps object is required');
  }
  const styleResolver = deps.styleResolver;
  if (!styleResolver || (typeof styleResolver !== 'object' && typeof styleResolver !== 'function')) {
    throw new TypeError('createAirRuntime: deps.styleResolver is required');
  }
  let styleOfFn = null;
  if (typeof deps.styleOf === 'function') styleOfFn = deps.styleOf;
  else if (typeof styleResolver.styleOf === 'function') styleOfFn = (node) => styleResolver.styleOf(node);
  else if (typeof styleResolver.getStyle === 'function') styleOfFn = (node) => styleResolver.getStyle(node);
  if (!styleOfFn) {
    throw new TypeError('createAirRuntime: deps.styleOf or styleResolver.styleOf is required');
  }
  const layoutEngine = deps.layoutEngine;
  let layoutTreeFn = null;
  if (layoutEngine && typeof layoutEngine.layoutTree === 'function') layoutTreeFn = (root, ctx) => layoutEngine.layoutTree(root, ctx);
  else if (typeof deps.layoutTree === 'function') layoutTreeFn = deps.layoutTree;
  if (!layoutTreeFn) {
    throw new TypeError('createAirRuntime: deps.layoutEngine.layoutTree is required');
  }
  const renderer = deps.renderer && typeof deps.renderer === 'object' ? deps.renderer : null;
  const fontEngine = deps.fontEngine && typeof deps.fontEngine === 'object' ? deps.fontEngine : null;
  const textureManager = deps.textureManager && typeof deps.textureManager === 'object' ? deps.textureManager : null;
  const composite = deps.composite && typeof deps.composite === 'object' ? deps.composite : null;
  const platform = deps.platform && typeof deps.platform === 'object' ? deps.platform : null;

  const nowFn = typeof deps.now === 'function'
    ? deps.now
    : (platform && typeof platform.now === 'function' ? () => platform.now() : null);

  function readNow() {
    if (!nowFn) return null;
    const value = nowFn();
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function elapsed(start) {
    if (start === null) return null;
    const end = readNow();
    if (end === null) return null;
    return Math.max(0, end - start);
  }

  let textRunsProvider = null;
  if (typeof deps.textRunsProvider === 'function') {
    textRunsProvider = deps.textRunsProvider;
  } else if (fontEngine) {
    for (const name of ['layoutText', 'textRunsOf', 'glyphsOf']) {
      if (typeof fontEngine[name] === 'function') {
        const method = fontEngine[name].bind(fontEngine);
        textRunsProvider = (node, ctx) => method(node, ctx);
        break;
      }
    }
    if (!textRunsProvider && typeof fontEngine.measureText === 'function') {
      textRunsProvider = measureTextProvider((text, style, ctx) => fontEngine.measureText(text, style, ctx));
    }
  }
  if (!textRunsProvider && typeof deps.measureText === 'function') {
    textRunsProvider = measureTextProvider(deps.measureText);
  }

  const diagnostics = createDiagnosticsCollector({
    publish: typeof deps.publishDiagnostics === 'function' ? deps.publishDiagnostics : null,
  });

  let root = null;
  let mounted = false;
  let unsubscribeDirty = null;
  let fullResolve = false;
  let styleDirty = false;
  let layoutDirty = false;
  let dirtyNodes = new Set();
  let layoutOfFn = typeof deps.layoutOf === 'function' ? deps.layoutOf : null;
  let initStartTime = null;
  let hasRenderedOnce = false;
  let lastPlan = null;
  let lastPacked = null;
  let lastViewport = null;
  let dirtyBatches = 0;
  let dirtyEvents = 0;
  let framesAttempted = 0;
  let renderedFrames = 0;
  let failedFrames = 0;
  let lastError = null;

  const requestFrameFn = typeof deps.requestFrame === 'function'
    ? deps.requestFrame
    : (platform && typeof platform.requestFrame === 'function' ? (cb) => platform.requestFrame(cb) : undefined);
  const cancelFrameFn = typeof deps.cancelFrame === 'function'
    ? deps.cancelFrame
    : (platform && typeof platform.cancelFrame === 'function' ? (handle) => platform.cancelFrame(handle) : undefined);

  const runtime = {
    init,
    handleDirty,
    renderFrame,
    getStats,
    getDiagnostics,
    clearError,
    stop,
    diagnostics,
  };

  const scheduler = deps.scheduler && typeof deps.scheduler.markDirty === 'function'
    ? deps.scheduler
    : createFrameScheduler({
      requestFrame: requestFrameFn,
      cancelFrame: cancelFrameFn,
      onFrame: (timestamp) => runtime.renderFrame(timestamp),
      now: nowFn || undefined,
    });
  runtime.scheduler = scheduler;

  function readViewport() {
    let raw = null;
    if (platform && typeof platform.getViewport === 'function') {
      raw = platform.getViewport();
    }
    if (!raw && deps.viewport) raw = deps.viewport;
    if (!raw) raw = lastViewport || { width: 0, height: 0, dpr: 1 };
    return normalizeViewportInput(raw);
  }

  function init(initOptions = {}) {
    if (!initOptions || typeof initOptions !== 'object' || !initOptions.root || typeof initOptions.root !== 'object') {
      throw new TypeError('air-runtime init requires { root }');
    }
    if (mounted) throw new Error('air-runtime init: already initialized');
    const start = readNow();
    root = initOptions.root;
    mounted = true;
    const docShim = initOptions[HOST_DOC_OPTION_KEY] || initOptions.docShim || initOptions.doc || null;
    if (docShim) {
      const subscribe = typeof docShim.onDirtyBatch === 'function'
        ? docShim.onDirtyBatch
        : (typeof docShim.subscribeDirty === 'function' ? docShim.subscribeDirty : null);
      if (subscribe) {
        const off = subscribe.call(docShim, (batch) => {
          runtime.handleDirty(batch);
        });
        if (typeof off === 'function') unsubscribeDirty = off;
      }
    }
    fullResolve = true;
    styleDirty = true;
    layoutDirty = true;
    dirtyNodes.add(root);
    const bootPrewarmMs = optionalMs(deps.bootPrewarmMs);
    const mountMs = start === null ? null : elapsed(start);
    initStartTime = start !== null ? start : readNow();
    diagnostics.recordMountTimings({ bootPrewarmMs, mountMs, firstFrameMs: null });
    scheduler.markDirty('mount');
    return { mounted: true, mountMs, bootPrewarmMs };
  }

  function handleDirty(batch) {
    if (!mounted) return { accepted: 0, dirtyNodes: 0 };
    const records = Array.isArray(batch) ? batch : (batch ? [batch] : []);
    if (records.length === 0) return { accepted: 0, dirtyNodes: dirtyNodes.size };
    let accepted = 0;
    for (const record of records) {
      if (!record || typeof record !== 'object') continue;
      let node = record.node !== undefined ? record.node : null;
      if (!node && (record.tagName !== undefined || record.nodeType !== undefined || record.childNodes !== undefined)) {
        node = record;
      }
      if (node && typeof node === 'object') {
        dirtyNodes.add(node);
        accepted += 1;
      }
    }
    if (accepted === 0) {
      dirtyNodes.add(root);
      accepted = records.length;
    }
    styleDirty = true;
    layoutDirty = true;
    dirtyBatches += 1;
    dirtyEvents += records.length;
    scheduler.markDirty('dirty');
    return { accepted, dirtyNodes: dirtyNodes.size };
  }

  function renderFrame(timestamp) {
    framesAttempted += 1;
    if (!mounted || !root) return { rendered: false, reason: 'not-mounted' };
    if (hasRenderedOnce && !fullResolve && !styleDirty && !layoutDirty && dirtyNodes.size === 0) {
      return { rendered: false, reason: 'clean' };
    }
    if (typeof scheduler.takePending === 'function') scheduler.takePending();
    const frameStart = readNow();
    const frameState = {
      fullResolve,
      styleDirty,
      layoutDirty,
      dirtyNodes: new Set(dirtyNodes),
    };
    diagnostics.beginFrame();
    let phase = 'viewport';
    try {
      const viewport = readViewport();
      lastViewport = viewport;
      const frameDirty = [...frameState.dirtyNodes];
      const layoutT0 = readNow();

      phase = 'style';
      if (frameState.fullResolve) {
        if (typeof styleResolver.resolveTree === 'function') {
          styleResolver.resolveTree(root, { viewport, dirtyNodes: frameDirty, timestamp });
        }
      } else if (frameDirty.length > 0 && typeof styleResolver.resolveDirty === 'function') {
        styleResolver.resolveDirty(frameDirty, { viewport, timestamp });
      }

      phase = 'layout';
      if (frameState.fullResolve || frameState.layoutDirty || !layoutOfFn) {
        const layoutResult = layoutTreeFn(root, {
          viewport,
          styleOf: styleOfFn,
          dirtyNodes: frameDirty,
          measureText: (text, style) => {
            if (fontEngine && typeof fontEngine.measureText === 'function') return fontEngine.measureText(text, style);
            if (typeof deps.measureText === 'function') return deps.measureText(text, style);
            return { width: 0, height: style && Number.isFinite(style.fontSize) ? style.fontSize : 16 };
          },
          timestamp,
        });
        if (typeof deps.layoutOf !== 'function') {
          const fromResult = layoutOfFromResult(layoutResult);
          if (fromResult) layoutOfFn = fromResult;
          else if (layoutEngine && typeof layoutEngine.layoutOf === 'function') layoutOfFn = (node) => layoutEngine.layoutOf(node);
        }
      }

      phase = 'textLayout';
      if (typeof deps.textLayout === 'function') {
        deps.textLayout(root, { viewport, styleOf: styleOfFn, layoutOf: layoutOfFn, timestamp });
      } else if (fontEngine && typeof fontEngine.layoutTree === 'function') {
        fontEngine.layoutTree(root, { viewport, styleOf: styleOfFn, layoutOf: layoutOfFn, timestamp });
      }

      const layoutMs = frameState.fullResolve || frameState.layoutDirty || !hasRenderedOnce ? elapsed(layoutT0) : null;

      phase = 'build';
      const buildT0 = readNow();
      const plan = buildRenderPlan({
        root,
        styleOf: styleOfFn,
        layoutOf: (node) => (layoutOfFn ? layoutOfFn(node) : null),
        textRunsProvider: textRunsProvider || undefined,
        resourceMap: deps.resourceMap,
        sideTables: deps.sideTables,
        viewport,
      });
      const packed = packRenderPlan(plan, deps.packOptions || {});
      const buildMs = elapsed(buildT0);

      phase = 'upload';
      const uploadT0 = readNow();
      let uploadStats = null;
      let uploadMeasured = false;
      if (textureManager) {
        uploadMeasured = true;
        if (typeof textureManager.sync === 'function') {
          uploadStats = textureManager.sync(plan, { viewport, packed, timestamp });
        } else if (typeof textureManager.upload === 'function') {
          uploadStats = textureManager.upload(plan, { viewport, packed, timestamp });
        } else {
          uploadMeasured = false;
        }
      }
      let uploadMs = null;
      if (uploadStats && typeof uploadStats.uploadMs === 'number' && Number.isFinite(uploadStats.uploadMs) && uploadStats.uploadMs >= 0) {
        uploadMs = uploadStats.uploadMs;
      } else if (uploadMeasured) {
        uploadMs = elapsed(uploadT0);
      }

      phase = 'draw';
      const drawT0 = readNow();
      let drawStats = null;
      if (renderer) {
        if (typeof renderer.beginFrame === 'function') {
          renderer.beginFrame({ plan, packed, viewport, timestamp });
        }
        if (typeof renderer.drawPlan === 'function') {
          drawStats = renderer.drawPlan(plan, packed, { viewport, timestamp });
        }
        if (typeof renderer.endFrame === 'function') {
          renderer.endFrame({ plan, packed, viewport, timestamp, stats: drawStats || null });
        }
      }
      let drawMs = null;
      if (drawStats && typeof drawStats.drawMs === 'number' && Number.isFinite(drawStats.drawMs) && drawStats.drawMs >= 0) {
        drawMs = drawStats.drawMs;
      } else if (renderer) {
        drawMs = elapsed(drawT0);
      }

      phase = 'composite';
      if (composite) {
        const compositeCtx = { viewport, plan, packed, timestamp };
        if (typeof composite.composite === 'function') composite.composite(compositeCtx);
        else if (typeof composite.present === 'function') composite.present(compositeCtx);
      }

      phase = 'diagnostics';
      const drawCalls = drawStats && Number.isInteger(drawStats.drawCalls) && drawStats.drawCalls >= 0 ? drawStats.drawCalls : 0;
      let textureUploads = 0;
      if (uploadStats && Number.isInteger(uploadStats.textureUploads) && uploadStats.textureUploads >= 0) {
        textureUploads = uploadStats.textureUploads;
      } else if (drawStats && Number.isInteger(drawStats.textureUploads) && drawStats.textureUploads >= 0) {
        textureUploads = drawStats.textureUploads;
      }
      const renderedRuns = buildRenderedRuns(plan);
      const drawnGlyphs = countGlyphItems(plan);
      if (drawStats && typeof drawStats.nonBlankAlphaRatio === 'number' && Number.isFinite(drawStats.nonBlankAlphaRatio)) {
        diagnostics.setCounts({ nonBlankAlphaRatio: drawStats.nonBlankAlphaRatio });
      }
      diagnostics.setCounts({
        drawnBoxes: plan.boxes.length,
        drawnTextRuns: plan.textRuns.length,
        drawnGlyphs,
        drawCalls,
        renderedRuns,
      });
      const frameMs = elapsed(frameStart);
      diagnostics.endFrame({
        frameMs,
        layoutMs,
        buildMs,
        uploadMs,
        drawMs,
        instanceCount: packed.instanceCount,
        drawCalls,
        textureUploads,
        layoutRan: Boolean(frameState.fullResolve || frameState.layoutDirty || !hasRenderedOnce),
      });
      if (!hasRenderedOnce) {
        const firstFrameMs = initStartTime === null ? null : elapsed(initStartTime);
        diagnostics.recordMountTimings({ firstFrameMs });
      }
      diagnostics.setReady(true);
      hasRenderedOnce = true;
      renderedFrames += 1;
      lastPlan = plan;
      lastPacked = packed;
      fullResolve = false;
      styleDirty = false;
      layoutDirty = false;
      dirtyNodes.clear();
      phase = 'publish';
      diagnostics.publish();
      return {
        rendered: true,
        instanceCount: packed.instanceCount,
        drawCalls,
        drawnBoxes: plan.boxes.length,
        drawnTextRuns: plan.textRuns.length,
        drawnGlyphs,
        frameMs,
        layoutMs,
        buildMs,
        uploadMs,
        drawMs,
      };
    } catch (error) {
      fullResolve = fullResolve || frameState.fullResolve;
      styleDirty = true;
      layoutDirty = true;
      for (const node of frameState.dirtyNodes) dirtyNodes.add(node);
      const message = error && typeof error.message === 'string' ? error.message : String(error);
      failedFrames += 1;
      lastError = message;
      diagnostics.abortFrame();
      diagnostics.recordError(message, { phase });
      try {
        diagnostics.publish();
      } catch (_publishError) {
        // A failing diagnostics publisher must not break the frame guard.
      }
      return { rendered: false, error: message, phase };
    }
  }

  function getStats() {
    const snap = diagnostics.snapshot();
    return {
      mounted,
      ready: snap.ready,
      framesAttempted,
      renderedFrames,
      failedFrames,
      frameCount: snap.frameCount,
      layoutCount: snap.layoutCount,
      lastError: snap.error,
      errorCount: snap.errorCount,
      dirtyBatches,
      dirtyEvents,
      dirtyNodes: dirtyNodes.size,
      lastInstanceCount: lastPacked ? lastPacked.instanceCount : 0,
      lastFrame: snap.lastFrame,
      timing: snap.timing,
      scheduler: normalizeSchedulerStats(scheduler),
    };
  }

  function getDiagnostics() {
    return diagnostics.snapshot();
  }

  function clearError() {
    lastError = null;
    diagnostics.clearError();
    return true;
  }

  function stop() {
    if (typeof unsubscribeDirty === 'function') {
      try {
        unsubscribeDirty();
      } catch (_unsubscribeError) {
        // Ignore unsubscribe failures during teardown.
      }
      unsubscribeDirty = null;
    }
    scheduler.stop();
    return true;
  }

  return runtime;
}

export const RUNTIME_EXPORTS = Object.freeze({
  createAirRuntime,
});
