export const DIRTY_CLEAN = 0;
export const DIRTY_FIELD = 1;
export const DIRTY_GEOM = 2;
export const DIRTY_LAYOUT = 3;

export const DIRTY_LEVEL = Object.freeze({
  CLEAN: DIRTY_CLEAN,
  FIELD: DIRTY_FIELD,
  GEOM: DIRTY_GEOM,
  LAYOUT: DIRTY_LAYOUT,
});

export const DEFAULT_MAX_FLUSH_ITERATIONS = 8;
export const DEFAULT_L3_WINDOW_MS = 1000;
export const DEFAULT_L3_MAX_FALLBACKS = 5;

const PAINT_ONLY_PROPS = new Set([
  'opacity', 'visibility', 'zindex', 'z-index',
  'color', 'background', 'backgroundcolor', 'background-color',
  'bordercolor', 'border-color', 'box-shadow', 'boxshadow',
  'transform', 'translate', 'rotate', 'scale', 'filter',
]);

const OP_SET_VIEWPORT = 0x01;
const OP_INVALIDATE = 0x08;

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isPlainObject(value) {
  return isObject(value) && !Array.isArray(value) && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer);
}

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function pick(obj, keys, fallback = undefined) {
  if (!isObject(obj)) return fallback;
  for (const key of keys) {
    if (hasOwn(obj, key) && obj[key] !== undefined) return obj[key];
  }
  return fallback;
}

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

function sameValue(a, b) {
  return Object.is(a, b) || a === b;
}

function toF32Array(value, label = 'rects') {
  if (value == null) return new Float32Array(0);
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Float32Array.from(value);
  if (isObject(value) && Array.isArray(value.rect)) {
    const out = new Float32Array(value.rect.length * 4);
    value.rect.forEach((r, i) => {
      out[i * 4] = r[0] !== undefined ? r[0] : r.x;
      out[i * 4 + 1] = r[1] !== undefined ? r[1] : r.y;
      out[i * 4 + 2] = r[2] !== undefined ? r[2] : (r.w !== undefined ? r.w : r.width);
      out[i * 4 + 3] = r[3] !== undefined ? r[3] : (r.h !== undefined ? r.h : r.height);
    });
    return out;
  }
  throw new TypeError(`${label}: expected array or TypedArray of x,y,w,h values`);
}

function makeRect(x, y, w, h) {
  const rect = { x, y, w, h };
  Object.defineProperties(rect, {
    left: { get() { return this.x; }, enumerable: false },
    top: { get() { return this.y; }, enumerable: false },
    width: { get() { return this.w; }, enumerable: false },
    height: { get() { return this.h; }, enumerable: false },
    right: { get() { return this.x + this.w; }, enumerable: false },
    bottom: { get() { return this.y + this.h; }, enumerable: false },
  });
  return rect;
}

function normalizeKind(kind) {
  if (typeof kind !== 'string') throw new TypeError(`markStyleChange: unsupported kind ${String(kind)}`);
  const k = kind.trim().toLowerCase();
  if (k === 'field' || k === 'paint' || k === 'paint-only') return 'field';
  if (k === 'geom' || k === 'geometry') return 'geom';
  if (k === 'layout') return 'layout';
  throw new TypeError(`markStyleChange: unsupported kind ${kind}`);
}

function allPaintOnlyProps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  for (const op of ops) {
    if (!isObject(op)) return false;
    const prop = pick(op, ['prop', 'property', 'key', 'name', 'styleKey']);
    if (typeof prop !== 'string' || !PAINT_ONLY_PROPS.has(prop.toLowerCase())) return false;
  }
  return true;
}

function compareByDepthThenInsertion(a, b) {
  if (a.depth !== b.depth) return a.depth - b.depth;
  return a.insertionOrder - b.insertionOrder;
}

function createRecordStore() {
  const map = new Map();
  return {
    map,
    get: (id) => map.get(id),
    set: (id, value) => { map.set(id, value); return value; },
    delete: (id) => map.delete(id),
    has: (id) => map.has(id),
    clear: () => map.clear(),
    keys: () => map.keys(),
    values: () => map.values(),
    entries: () => map.entries(),
    [Symbol.iterator]: () => map[Symbol.iterator](),
  };
}

export function compareRects(prevRects, nextRects) {
  if (prevRects == null || nextRects == null
    || typeof prevRects.length !== 'number' || typeof nextRects.length !== 'number') {
    throw new TypeError('compareRects: prevRects and nextRects must be array-like');
  }
  if (prevRects.length !== nextRects.length || prevRects.length % 4 !== 0) {
    throw new RangeError(`compareRects: expected equal lengths in multiples of 4, got ${prevRects.length} and ${nextRects.length}`);
  }

  const changedBoxIndices = [];
  let changedF32Count = 0;
  let maxAbsDiff = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let i = 0; i < prevRects.length; i += 4) {
    let boxChanged = false;
    for (let k = 0; k < 4; k += 1) {
      const a = Math.fround(prevRects[i + k]);
      const b = Math.fround(nextRects[i + k]);
      if (!sameValue(a, b)) {
        changedF32Count += 1;
        boxChanged = true;
        const diff = Math.abs(b - a);
        if (diff > maxAbsDiff) maxAbsDiff = diff;
      }
    }
    if (boxChanged) {
      changedBoxIndices.push(i >>> 2);
      const x = nextRects[i];
      const y = nextRects[i + 1];
      const r = x + nextRects[i + 2];
      const b = y + nextRects[i + 3];
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (r > maxX) maxX = r;
      if (b > maxY) maxY = b;
    }
  }

  const changedBoxCount = changedBoxIndices.length;
  const unionRect = changedBoxCount === 0
    ? null
    : makeRect(minX, minY, maxX - minX, maxY - minY);

  return {
    changed: changedBoxCount > 0,
    changedBoxCount,
    changedCount: changedBoxCount,
    changedF32Count,
    f32DiffCount: changedF32Count,
    diffCount: changedF32Count,
    maxAbsDiff,
    changedBoxIndices,
    unionRect,
  };
}

export function canUseG0(instance, context = {}, viewport = null) {
  if (!instance || instance.hasLayoutBaseline !== true || instance.g0Valid === false) return false;
  if (!instance.relativeRects || instance.relativeRects.length < 4) return false;
  if (instance.supportsLocalLayout === false || instance.pinnedL3 === true) return false;

  if (context.geometryChanged === true || context.sizeChanged === true || context.boxGeometryChanged === true
    || context.widthChanged === true || context.cbWChanged === true || context.cbHChanged === true
    || context.advancesChanged === true || context.metricsRevChanged === true
    || context.rootPxChanged === true || context.viewportChanged === true) {
    return false;
  }
  if (instance.geometryVersion !== instance.committedGeometryVersion) return false;

  const cbW = context.cbW !== undefined ? Number(context.cbW) : instance.cbW;
  const cbH = context.cbH !== undefined ? Number(context.cbH) : instance.cbH;
  const advancesKey = context.textAdvancesKey !== undefined
    ? context.textAdvancesKey
    : (context.advancesKey !== undefined ? context.advancesKey : instance.textAdvancesKey);
  const metricsRev = context.metricsRev !== undefined ? context.metricsRev : instance.metricsRev;
  const rootPx = context.rootPx !== undefined ? Number(context.rootPx) : instance.rootPx;
  const currentVpKey = viewport && viewport.initialized
    ? (context.viewportKey !== undefined ? context.viewportKey : viewport.key)
    : (context.viewportKey !== undefined ? context.viewportKey : instance.viewportKey);

  if (instance.committedCbW !== undefined && !sameValue(Number(cbW), Number(instance.committedCbW))) return false;
  if (instance.committedCbH !== undefined && !sameValue(Number(cbH), Number(instance.committedCbH))) return false;
  if (instance.committedTextAdvancesKey !== undefined && !sameValue(advancesKey, instance.committedTextAdvancesKey)) return false;
  if (instance.committedMetricsRev !== undefined && !sameValue(metricsRev, instance.committedMetricsRev)) return false;
  if (instance.committedRootPx !== undefined && !sameValue(rootPx, Number(instance.committedRootPx))) return false;

  if (instance.dependsOnViewport !== false && viewport && viewport.initialized) {
    if (!sameValue(currentVpKey, instance.committedViewportKey)) return false;
  } else if (context.viewportKey !== undefined && instance.committedViewportKey !== undefined
    && !sameValue(context.viewportKey, instance.committedViewportKey)) {
    return false;
  }

  return true;
}

function normalizeKernelStatus(result) {
  if (!isObject(result)) return { status: 0, needsFull: false };
  const status = result.status === undefined ? 0 : result.status;
  const needsFull = result.needsFull === true || result.needFull === true || result.needs_full === true;
  return { status, needsFull };
}

function extractBoxesFromResponse(response) {
  if (!isObject(response)) return null;
  let source = response;
  let explicitRelative = response.relative === true || response.coordinateSpace === 'local' || response.coordinateSpace === 'relative';
  let explicitAbsolute = response.absolute === true || response.coordinateSpace === 'absolute';

  if (response.boxesSoA !== undefined) {
    source = response.boxesSoA;
    if (isObject(response.boxesSoA) && response.boxesSoA.relative === true) explicitRelative = true;
    if (isObject(response.boxesSoA) && response.boxesSoA.absolute === true) explicitAbsolute = true;
  } else if (response.boxes !== undefined) {
    source = response.boxes;
  } else if (response.relativeRects !== undefined) {
    const flat = toF32Array(response.relativeRects);
    return { flat, nodeIds: response.boxIds || response.nodeIds || null, boxCount: flat.length >>> 2, explicitRelative: true, explicitAbsolute: false };
  } else if (response.rects !== undefined) {
    const flat = toF32Array(response.rects);
    return { flat, nodeIds: response.boxIds || response.nodeIds || null, boxCount: flat.length >>> 2, explicitRelative, explicitAbsolute };
  } else {
    return null;
  }

  if (Array.isArray(source) || ArrayBuffer.isView(source)) {
    if (source.length < 4 || source.length % 4 !== 0) return null;
    const ids = response.boxIds || response.nodeIds || null;
    return { flat: source instanceof Float32Array ? source : toF32Array(source), nodeIds: ids, boxCount: source.length >>> 2, explicitRelative, explicitAbsolute };
  }

  if (isObject(source)) {
    if (source.rects !== undefined) {
      const flat = toF32Array(source.rects);
      return { flat, nodeIds: source.boxIds || source.nodeIds || null, boxCount: source.boxCount !== undefined ? source.boxCount : (flat.length >>> 2), explicitRelative, explicitAbsolute };
    }
    if (source.boxRect !== undefined) {
      const count = source.boxCount !== undefined ? source.boxCount : 0;
      return { flat: source.boxRect, nodeIds: source.boxIds || null, boxCount: count, explicitRelative, explicitAbsolute };
    }
    if (Array.isArray(source.boxes)) {
      const boxes = source.boxes;
      const flat = new Float32Array(boxes.length * 4);
      for (let i = 0; i < boxes.length; i += 1) {
        const b = boxes[i];
        const r = b.rect || b;
        flat[i * 4] = r[0] !== undefined ? r[0] : r.x;
        flat[i * 4 + 1] = r[1] !== undefined ? r[1] : r.y;
        flat[i * 4 + 2] = r[2] !== undefined ? r[2] : (r.w !== undefined ? r.w : r.width);
        flat[i * 4 + 3] = r[3] !== undefined ? r[3] : (r.h !== undefined ? r.h : r.height);
      }
      return { flat, nodeIds: null, boxCount: boxes.length, explicitRelative, explicitAbsolute: true };
    }
  }
  return null;
}

export class LayoutScheduler {
  constructor(deps = {}) {
    if (!isObject(deps) || !isObject(deps.session)) {
      throw new TypeError('LayoutScheduler: deps.session is required');
    }
    const { session } = deps;
    if (typeof session.sendFull !== 'function' || typeof session.sendDelta !== 'function') {
      throw new TypeError('LayoutScheduler: session must provide sendFull(treeDescriptor) and sendDelta(ops)');
    }

    this.session = session;
    this.geometryStore = deps.geometryStore || createRecordStore();
    this.clock = typeof deps.clock === 'function' ? deps.clock : () => Date.now();
    this.buildDeltaFn = typeof deps.buildDeltaFn === 'function' ? deps.buildDeltaFn : null;
    this.buildFullFn = typeof deps.buildFullFn === 'function' ? deps.buildFullFn : null;
    this.canUseG0Fn = typeof deps.canUseG0 === 'function' ? deps.canUseG0 : canUseG0;
    this.onBoxesCommitted = typeof deps.onBoxesCommitted === 'function' ? deps.onBoxesCommitted : null;

    this.maxFlushIterations = Number.isInteger(deps.maxFlushIterations) && deps.maxFlushIterations > 0
      ? deps.maxFlushIterations
      : DEFAULT_MAX_FLUSH_ITERATIONS;
    this.l3WindowMs = deps.l3WindowMs !== undefined ? assertFiniteNumber(deps.l3WindowMs, 'l3WindowMs') : DEFAULT_L3_WINDOW_MS;
    this.l3MaxFallbacks = Number.isInteger(deps.l3MaxFallbacks) && deps.l3MaxFallbacks >= 1
      ? deps.l3MaxFallbacks
      : DEFAULT_L3_MAX_FALLBACKS;

    this.viewport = {
      width: 0,
      height: 0,
      dpr: 1,
      rootPx: 16,
      key: '0x0@1',
      generation: 0,
      initialized: false,
    };
    this.globalMetricsRev = undefined;
    this.generation = 0;
    this.lastCommitGeneration = 0;

    this.records = new Map();
    this.layoutQueue = new Map();
    this.originQueue = new Set();
    this.fieldQueue = new Set();

    this.batchDepth = 0;
    this.flushing = false;
    this.flushCount = 0;
    this.flushCalls = 0;
    this.failedRetryIds = new Set();
    this._lastSessionKernelStepCount = typeof session.kernelStepCount === 'number' ? session.kernelStepCount : undefined;

    this.metrics = {
      kernelSteps: 0,
      kernelDeltaCalls: 0,
      kernelFullCalls: 0,
      deltaBatches: 0,
      fullFallbacks: 0,
      fullCalls: 0,
      fieldOnlySkips: 0,
      geomOnlySkips: 0,
      originOnlyFlushes: 0,
      g0Hits: 0,
      g0Misses: 0,
      localLayouts: 0,
      instancesFlushed: 0,
      flushCount: 0,
      flushCalls: 0,
      syncFlushCount: 0,
      syncFlushReason: 0,
      lastSyncFlushReason: null,
      lastSyncFlushApi: null,
      syncFlushReasonCounts: Object.create(null),
      syncFlushReasonByCaller: Object.create(null),
      dedupedMarks: 0,
      reentrantFlushSkips: 0,
      marksDuringFlush: 0,
      flushLoopLimitHits: 0,
      loopLimitHits: 0,
      queueBatches: 0,
      batchCount: 0,
      needsFullFallbacks: 0,
      fullFailures: 0,
      l3Escalations: 0,
      circuitOpened: 0,
      buildDeltaCalls: 0,
      coalescedWrites: 0,
      uncommittedOriginReads: 0,
      ancestorDirtyReads: 0,
    };

    this.tierCounts = {
      l1: 0,
      l2: 0,
      l3: 0,
      l1ToL2: 0,
      l2ToL3: 0,
      l3Entries: 0,
      kernelSteps: 0,
      fullTreeScans: 0,
    };

    this.circuits = new Map();
  }

  get kernelStepCount() {
    if (typeof this.session.kernelStepCount === 'number' && Number.isFinite(this.session.kernelStepCount)) {
      return this.session.kernelStepCount;
    }
    return this.metrics.kernelSteps;
  }

  registerInstance(spec) {
    if (!isObject(spec)) throw new TypeError('registerInstance: expected instance descriptor object');
    const instanceId = pick(spec, ['instanceId', 'id']);
    if (instanceId === undefined || instanceId === null) {
      throw new TypeError('registerInstance: instanceId is required');
    }
    if (this.records.has(instanceId) && spec.allowReplace !== true) {
      throw new Error(`registerInstance: duplicate instanceId ${String(instanceId)}`);
    }

    const templateId = pick(spec, ['templateId'], undefined);
    let relativeRects = spec.relativeRects !== undefined
      ? toF32Array(spec.relativeRects, 'relativeRects')
      : (spec.rects !== undefined ? toF32Array(spec.rects, 'rects') : new Float32Array(4));
    if (relativeRects.length === 0) relativeRects = new Float32Array(4);

    const originX = Math.fround(assertFiniteNumber(pick(spec, ['originX'], 0), 'originX'));
    const originY = Math.fround(assertFiniteNumber(pick(spec, ['originY'], 0), 'originY'));
    const width = spec.width !== undefined ? assertFiniteNumber(spec.width, 'width') : relativeRects[2];
    const height = spec.height !== undefined ? assertFiniteNumber(spec.height, 'height') : relativeRects[3];

    const parentInstanceId = pick(spec, ['parentInstanceId', 'parentId'], null);
    const cbW = spec.cbW !== undefined ? Number(spec.cbW) : (spec.cbWidth !== undefined ? Number(spec.cbWidth) : (this.viewport.initialized ? this.viewport.width : width));
    const cbH = spec.cbH !== undefined ? Number(spec.cbH) : (spec.cbHeight !== undefined ? Number(spec.cbHeight) : (this.viewport.initialized ? this.viewport.height : height));
    const textAdvancesKey = pick(spec, ['textAdvancesKey', 'advancesKey'], '');
    const metricsRev = spec.metricsRev !== undefined ? spec.metricsRev : (this.globalMetricsRev !== undefined ? this.globalMetricsRev : 0);
    const rootPx = spec.rootPx !== undefined ? Number(spec.rootPx) : this.viewport.rootPx;
    const viewportKey = spec.viewportKey !== undefined ? spec.viewportKey : this.viewport.key;

    let supportsLocalLayout = spec.supportsLocalLayout;
    if (supportsLocalLayout === undefined) supportsLocalLayout = spec.canLocalLayout;
    if (supportsLocalLayout === undefined) supportsLocalLayout = spec.localLayout;
    if (supportsLocalLayout === undefined) supportsLocalLayout = true;
    supportsLocalLayout = Boolean(supportsLocalLayout);

    const hasLayoutBaseline = spec.hasLayoutBaseline !== undefined
      ? Boolean(spec.hasLayoutBaseline)
      : spec.initialized !== false;

    const record = {
      instanceId,
      templateId,
      relativeRects,
      originX,
      originY,
      committedOriginX: originX,
      committedOriginY: originY,
      originDirty: false,
      width,
      height,
      cbW,
      cbH,
      textAdvancesKey,
      advancesKey: textAdvancesKey,
      metricsRev,
      rootPx,
      viewportKey,
      committedCbW: cbW,
      committedCbH: cbH,
      committedTextAdvancesKey: textAdvancesKey,
      committedMetricsRev: metricsRev,
      committedRootPx: rootPx,
      committedViewportKey: viewportKey,
      dirtyLevel: DIRTY_CLEAN,
      pendingDeltaOps: [],
      pendingInvalidation: null,
      generation: 1,
      dirtyEpoch: 0,
      geometryVersion: 0,
      committedGeometryVersion: 0,
      hasLayoutBaseline,
      g0Valid: spec.g0Valid !== undefined ? Boolean(spec.g0Valid) : hasLayoutBaseline,
      supportsLocalLayout,
      canLocalLayout: supportsLocalLayout,
      localLayout: supportsLocalLayout,
      parentInstanceId: parentInstanceId === undefined ? null : parentInstanceId,
      parentId: parentInstanceId === undefined ? null : parentInstanceId,
      depth: 0,
      insertionOrder: this.records.size,
      dependsOn: new Set(Array.isArray(spec.dependsOn) ? spec.dependsOn : []),
      viewportDependencies: spec.viewportDependencies ? new Set(spec.viewportDependencies) : null,
      dependsOnViewport: spec.dependsOnViewport !== undefined ? Boolean(spec.dependsOnViewport) : true,
      dependsOnRootPx: spec.dependsOnRootPx !== undefined ? Boolean(spec.dependsOnRootPx) : true,
      dependsOnAdvances: spec.dependsOnAdvances !== undefined ? Boolean(spec.dependsOnAdvances) : true,
      dependsOnMetricsRev: spec.dependsOnMetricsRev !== undefined ? Boolean(spec.dependsOnMetricsRev) : true,
      cbFollowsViewport: spec.cbFollowsViewport === true || spec.cbMode === 'viewport',
      buildDeltaFn: typeof spec.buildDeltaFn === 'function' ? spec.buildDeltaFn : null,
      buildFullFn: typeof spec.buildFullFn === 'function' ? spec.buildFullFn : null,
      treeDescriptor: spec.treeDescriptor !== undefined ? spec.treeDescriptor : null,
      treeKey: spec.treeKey !== undefined ? spec.treeKey : undefined,
      fullDescriptor: spec.fullDescriptor !== undefined ? spec.fullDescriptor : undefined,
      nodeIds: spec.nodeIds ? Array.from(spec.nodeIds) : null,
      localRectIndex: Number.isInteger(spec.localRectIndex) ? spec.localRectIndex : 0,
      boxesAreAbsolute: spec.boxesAreAbsolute === true,
      absoluteRects: new Float32Array(relativeRects.length),
      lastCommittedAbsRects: new Float32Array(relativeRects.length),
      lastCompare: null,
      lastResult: null,
      lastFlushReason: null,
      tier: 'L1',
      pinnedL3: false,
      l3Timestamps: [],
      lastL3Reason: null,
      fallbackCount: 0,
      _extraG0Context: null,
    };

    this.records.set(instanceId, record);
    this._recomputeDepths();
    this.geometryStore.set(instanceId, record);
    this._writeAbsoluteInto(record);
    record.lastCommittedAbsRects.set(record.absoluteRects);
    return record;
  }

  registerInstances(list) {
    return list.map((spec) => this.registerInstance(spec));
  }

  unregisterInstance(instanceId) {
    this._requireInstance(instanceId);
    this.records.delete(instanceId);
    this.layoutQueue.delete(instanceId);
    this.originQueue.delete(instanceId);
    this.fieldQueue.delete(instanceId);
    this.circuits.delete(instanceId);
    if (this.geometryStore && typeof this.geometryStore.delete === 'function') {
      this.geometryStore.delete(instanceId);
    }
    this._recomputeDepths();
  }

  setParent(instanceId, parentInstanceId) {
    const record = this._requireInstance(instanceId);
    const nextParent = parentInstanceId === undefined ? null : parentInstanceId;
    const prevParent = record.parentInstanceId;
    const prevParentId = record.parentId;
    record.parentInstanceId = nextParent;
    record.parentId = nextParent;
    try {
      this._recomputeDepths();
    } catch (err) {
      record.parentInstanceId = prevParent;
      record.parentId = prevParentId;
      this._recomputeDepths();
      throw err;
    }
    this._writeAbsoluteInto(record);
    return record;
  }

  getInstance(instanceId) {
    return this._requireInstance(instanceId);
  }

  getInstanceRecord(instanceId) {
    return this._requireInstance(instanceId);
  }

  _requireInstance(instanceId) {
    const record = this.records.get(instanceId);
    if (!record) throw new Error(`LayoutScheduler: unknown instanceId ${String(instanceId)}`);
    return record;
  }

  _recomputeDepths() {
    for (const record of this.records.values()) {
      let depth = 0;
      let current = record;
      const seen = new Set([record.instanceId]);
      while (current && current.parentInstanceId != null && this.records.has(current.parentInstanceId)) {
        depth += 1;
        if (seen.has(current.parentInstanceId) || depth > 10000) {
          throw new Error(`LayoutScheduler: parent cycle detected at instance ${String(record.instanceId)}`);
        }
        seen.add(current.parentInstanceId);
        current = this.records.get(current.parentInstanceId);
      }
      record.depth = depth;
      record.treeDepth = depth;
    }
  }

  _computeEffectiveOrigin(record) {
    let ox = record.originX;
    let oy = record.originY;
    let current = record;
    const seen = new Set([record.instanceId]);
    while (current.parentInstanceId != null && this.records.has(current.parentInstanceId)) {
      if (seen.has(current.parentInstanceId)) break;
      seen.add(current.parentInstanceId);
      const parent = this.records.get(current.parentInstanceId);
      ox = Math.fround(ox + parent.originX);
      oy = Math.fround(oy + parent.originY);
      current = parent;
    }
    return { x: ox, y: oy };
  }

  _hasUncommittedOriginChain(record, includeSelf = true) {
    let current = includeSelf ? record : (record.parentInstanceId != null ? this.records.get(record.parentInstanceId) : null);
    const seen = new Set();
    while (current) {
      if (seen.has(current.instanceId)) return false;
      seen.add(current.instanceId);
      if (current.originDirty) return true;
      current = current.parentInstanceId != null ? this.records.get(current.parentInstanceId) : null;
    }
    return false;
  }

  _hasDirtyChainAtLeast(record, minLevel, includeSelf = true) {
    let current = includeSelf ? record : (record.parentInstanceId != null ? this.records.get(record.parentInstanceId) : null);
    const seen = new Set();
    while (current) {
      if (seen.has(current.instanceId)) return false;
      seen.add(current.instanceId);
      if (current.dirtyLevel >= minLevel) return true;
      current = current.parentInstanceId != null ? this.records.get(current.parentInstanceId) : null;
    }
    return false;
  }

  markStyleChange(instanceId, change = {}) {
    if (!isObject(change)) throw new TypeError('markStyleChange: change must be an object');
    const record = this._requireInstance(instanceId);
    let kind = normalizeKind(change.kind === undefined ? 'layout' : change.kind);
    const ops = change.ops === undefined ? null : change.ops;

    if (kind === 'layout' && change.forceLayout !== true && allPaintOnlyProps(ops)) {
      kind = 'field';
    }

    this._applyContextFields(record, change);
    if (isPlainObject(change.context)) this._applyContextFields(record, change.context);
    if (isPlainObject(change.patch)) this._applyContextFields(record, change.patch);
    if (isPlainObject(change.g0Context)) {
      record._extraG0Context = Object.assign({}, record._extraG0Context || {}, change.g0Context);
    }

    if (kind === 'field') {
      if (record.dirtyLevel === DIRTY_CLEAN) {
        record.dirtyLevel = DIRTY_FIELD;
        this.fieldQueue.add(record.instanceId);
        record.dirtyEpoch += 1;
      } else if (record.dirtyLevel === DIRTY_FIELD && !this.fieldQueue.has(record.instanceId)) {
        this.fieldQueue.add(record.instanceId);
        record.dirtyEpoch += 1;
      } else {
        this.metrics.dedupedMarks += 1;
        record.dirtyEpoch += 1;
      }
      return record.dirtyLevel;
    }

    if (kind === 'geom') {
      if (record.dirtyLevel < DIRTY_GEOM) {
        record.dirtyLevel = DIRTY_GEOM;
        this.fieldQueue.delete(record.instanceId);
      } else {
        this.metrics.dedupedMarks += 1;
      }
      record.dirtyEpoch += 1;
      return record.dirtyLevel;
    }

    const alreadyQueued = record.dirtyLevel >= DIRTY_LAYOUT && this.layoutQueue.has(record.instanceId);
    if (alreadyQueued) {
      this.metrics.dedupedMarks += 1;
      this.metrics.coalescedWrites += 1;
    } else {
      record.dirtyLevel = DIRTY_LAYOUT;
      this.fieldQueue.delete(record.instanceId);
      this.layoutQueue.set(record.instanceId, true);
    }

    if (this.flushing) this.metrics.marksDuringFlush += 1;
    record.dirtyEpoch += 1;

    if (ops != null) {
      if (Array.isArray(ops)) record.pendingDeltaOps.push(...ops);
      else if (isObject(ops) && Array.isArray(ops.ops)) record.pendingDeltaOps.push(...ops.ops);
      else record.pendingDeltaOps.push(ops);
    }
    return record.dirtyLevel;
  }

  markLayout(instanceId, ops = null) {
    return this.markStyleChange(instanceId, { kind: 'layout', ops });
  }

  markField(instanceId) {
    return this.markStyleChange(instanceId, { kind: 'field' });
  }

  markGeomChange(instanceId) {
    return this.markStyleChange(instanceId, { kind: 'geom' });
  }

  setDependencies(instanceId, context = {}) {
    const record = this._requireInstance(instanceId);
    this._applyContextFields(record, context);
    return record;
  }

  updateInstanceContext(instanceId, context = {}) {
    return this.setDependencies(instanceId, context);
  }

  _applyContextFields(record, patch) {
    if (hasOwn(patch, 'cbW') || hasOwn(patch, 'cbWidth')) {
      const val = Number(pick(patch, ['cbW', 'cbWidth']));
      if (!sameValue(record.cbW, val)) {
        record.cbW = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'cbH') || hasOwn(patch, 'cbHeight')) {
      const val = Number(pick(patch, ['cbH', 'cbHeight']));
      if (!sameValue(record.cbH, val)) {
        record.cbH = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'textAdvancesKey') || hasOwn(patch, 'advancesKey')) {
      const val = pick(patch, ['textAdvancesKey', 'advancesKey']);
      if (!sameValue(record.textAdvancesKey, val)) {
        record.textAdvancesKey = val;
        record.advancesKey = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'metricsRev')) {
      if (!sameValue(record.metricsRev, patch.metricsRev)) {
        record.metricsRev = patch.metricsRev;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'rootPx')) {
      const val = Number(patch.rootPx);
      if (!sameValue(record.rootPx, val)) {
        record.rootPx = val;
        record.generation += 1;
      }
    }
    if (hasOwn(patch, 'supportsLocalLayout')) {
      record.supportsLocalLayout = Boolean(patch.supportsLocalLayout);
      record.canLocalLayout = record.supportsLocalLayout;
      record.localLayout = record.supportsLocalLayout;
    }
    if (hasOwn(patch, 'dependsOnViewport')) record.dependsOnViewport = Boolean(patch.dependsOnViewport);
    if (hasOwn(patch, 'cbFollowsViewport')) record.cbFollowsViewport = Boolean(patch.cbFollowsViewport);
  }

  invalidateG0(instanceId) {
    const record = this._requireInstance(instanceId);
    record.g0Valid = false;
    record.geometryVersion += 1;
    return record;
  }

  markDirty(instanceId, level = DIRTY_LAYOUT, ops = null) {
    if (level === 'field' || level === DIRTY_FIELD) return this.markStyleChange(instanceId, { kind: 'field' });
    if (level === 'geom' || level === DIRTY_GEOM) return this.markStyleChange(instanceId, { kind: 'geom' });
    return this.markStyleChange(instanceId, { kind: 'layout', ops });
  }

  setOrigin(instanceId, x, y) {
    const record = this._requireInstance(instanceId);
    assertFiniteNumber(x, 'setOrigin.x');
    assertFiniteNumber(y, 'setOrigin.y');
    const nextX = Math.fround(x);
    const nextY = Math.fround(y);
    if (Object.is(record.originX, nextX) && Object.is(record.originY, nextY)) return false;
    record.originX = nextX;
    record.originY = nextY;
    record.originDirty = true;
    record.dirtyEpoch += 1;
    this.originQueue.add(record.instanceId);
    return true;
  }

  setViewport(viewportW, viewportH, rootPx = this.viewport.rootPx, options = {}) {
    if (isObject(viewportW)) {
      const obj = viewportW;
      options = isPlainObject(viewportH) ? viewportH : (isPlainObject(rootPx) ? rootPx : {});
      viewportW = pick(obj, ['width', 'w', 'viewportW']);
      viewportH = pick(obj, ['height', 'h', 'viewportH']);
      rootPx = options.rootPx !== undefined ? options.rootPx : (obj.rootPx !== undefined ? obj.rootPx : this.viewport.rootPx);
      options = Object.assign({}, obj, options);
    }
    assertFiniteNumber(viewportW, 'setViewport.viewportW');
    assertFiniteNumber(viewportH, 'setViewport.viewportH');
    assertFiniteNumber(rootPx, 'setViewport.rootPx');

    const dpr = options.dpr !== undefined ? assertFiniteNumber(options.dpr, 'setViewport.dpr') : this.viewport.dpr;
    const nextKey = options.viewportKey !== undefined ? options.viewportKey : `${viewportW}x${viewportH}@${dpr}`;
    const metricsRevChanged = options.metricsRev !== undefined && !sameValue(options.metricsRev, this.globalMetricsRev);
    if (options.metricsRev !== undefined) this.globalMetricsRev = options.metricsRev;

    const changed = !this.viewport.initialized
      || this.viewport.width !== viewportW
      || this.viewport.height !== viewportH
      || this.viewport.dpr !== dpr
      || this.viewport.rootPx !== rootPx
      || !sameValue(this.viewport.key, nextKey)
      || metricsRevChanged;

    if (!changed) {
      return { changed: false, generation: this.viewport.generation, viewportKey: this.viewport.key, invalidated: 0 };
    }

    const prevRootPx = this.viewport.rootPx;
    this.viewport.width = viewportW;
    this.viewport.height = viewportH;
    this.viewport.dpr = dpr;
    this.viewport.rootPx = rootPx;
    this.viewport.key = nextKey;
    this.viewport.generation += 1;
    this.viewport.initialized = true;
    this.generation += 1;

    const queueInvalidations = options.deferInvalidation !== true;
    let invalidated = 0;

    for (const record of this.records.values()) {
      record.viewportKey = nextKey;
      record.generation += 1;
      if (record.dependsOnRootPx) record.rootPx = rootPx;
      if (record.cbFollowsViewport) {
        record.cbW = viewportW;
        record.cbH = viewportH;
      }
      if (metricsRevChanged && record.dependsOnMetricsRev) record.metricsRev = options.metricsRev;

      const vpDeps = record.viewportDependencies;
      const dependsOnVp = record.dependsOnViewport && (!vpDeps || vpDeps.has('viewport'));
      const dependsOnRoot = record.dependsOnRootPx && !sameValue(rootPx, prevRootPx) && (!vpDeps || vpDeps.has('rem') || vpDeps.has('rootPx'));
      const dependsOnCb = record.cbFollowsViewport || (vpDeps && (vpDeps.has('cbW') || vpDeps.has('cbH')));
      const mustInvalidate = !record.pinnedL3 && (options.invalidateAll === true || dependsOnVp || dependsOnRoot || dependsOnCb || (metricsRevChanged && record.dependsOnMetricsRev));

      if (mustInvalidate) {
        if (record.dirtyLevel < DIRTY_LAYOUT) {
          this.fieldQueue.delete(record.instanceId);
          record.dirtyLevel = DIRTY_LAYOUT;
        }
        if (queueInvalidations) {
          this.layoutQueue.set(record.instanceId, true);
          record.pendingInvalidation = record.pendingInvalidation || 'viewport';
          invalidated += 1;
        }
      } else if (!record.originDirty && record.dirtyLevel === DIRTY_CLEAN) {
        this._writeAbsoluteInto(record);
        record.committedViewportKey = record.dependsOnViewport ? record.committedViewportKey : nextKey;
      }
    }

    return {
      changed: true,
      generation: this.viewport.generation,
      globalGeneration: this.generation,
      viewportKey: nextKey,
      invalidated,
    };
  }

  setRootPx(rootPx) {
    return this.setViewport(this.viewport.width, this.viewport.height, rootPx);
  }

  setMetricsRev(metricsRev) {
    if (sameValue(metricsRev, this.globalMetricsRev)) return false;
    this.globalMetricsRev = metricsRev;
    this.generation += 1;
    for (const record of this.records.values()) {
      if (!record.dependsOnMetricsRev || record.pinnedL3) continue;
      record.metricsRev = metricsRev;
      record.generation += 1;
      if (record.dirtyLevel < DIRTY_LAYOUT) {
        this.fieldQueue.delete(record.instanceId);
        record.dirtyLevel = DIRTY_LAYOUT;
      }
      this.layoutQueue.set(record.instanceId, true);
      record.pendingInvalidation = record.pendingInvalidation || 'metricsRev';
    }
    return true;
  }

  canUseG0(instanceOrId, context = {}) {
    const record = isObject(instanceOrId) && instanceOrId.relativeRects
      ? instanceOrId
      : this._requireInstance(instanceOrId);
    if (!record) return false;
    if (record.pinnedL3 || !record.supportsLocalLayout) return false;
    if (!record.hasLayoutBaseline || record.g0Valid === false) return false;
    if (this._hasDirtyChainAtLeast(record, DIRTY_LAYOUT, false)) return false;
    if (this._hasUncommittedOriginChain(record, false) && context.allowAncestorOriginOffset !== true) return false;
    const extra = Object.assign({}, record._extraG0Context || {}, context);
    return this.canUseG0Fn(record, extra, this.viewport);
  }

  beginBatch() {
    this.batchDepth += 1;
    return this.flushInhibitTokenAfterBegin();
  }

  flushInhibitTokenAfterBegin() {
    let active = true;
    return {
      end: (options = {}) => {
        if (!active) return this.batchDepth;
        active = false;
        return this.endBatch(options);
      },
      release: (options = {}) => {
        if (!active) return this.batchDepth;
        active = false;
        return this.endBatch(options);
      },
      dispose: () => {
        if (!active) return this.batchDepth;
        active = false;
        return this.endBatch({ flush: true });
      },
      get active() { return active; },
    };
  }

  endBatch(options = {}) {
    if (this.batchDepth <= 0) throw new Error('LayoutScheduler.endBatch: no matching beginBatch');
    this.batchDepth -= 1;
    if (this.batchDepth === 0) {
      this.metrics.queueBatches += 1;
      this.metrics.batchCount = this.metrics.queueBatches;
      if (options.flush !== false) this.flush(options.reason || 'batch-end');
    }
    return this.batchDepth;
  }

  batch(fn, options = {}) {
    if (typeof fn !== 'function') throw new TypeError('LayoutScheduler.batch: fn must be a function');
    this.beginBatch();
    let result;
    let failed = false;
    let error;
    try {
      result = fn();
    } catch (err) {
      failed = true;
      error = err;
    }
    if (failed) {
      this.endBatch({ flush: false });
      throw error;
    }
    this.endBatch({ flush: options.flush !== false, reason: options.reason || 'batch-end' });
    return result;
  }

  flushInhibitToken() {
    return this.beginBatch();
  }

  queueTransaction(tokenOrOptions = {}, maybeOptions = {}) {
    if (typeof tokenOrOptions === 'function') return this.batch(tokenOrOptions, maybeOptions);
    if (isObject(tokenOrOptions) && typeof tokenOrOptions.end === 'function') {
      tokenOrOptions.end(maybeOptions);
      return undefined;
    }
    return this.flushInhibitToken();
  }

  beginTransaction() {
    return this.flushInhibitToken();
  }

  endTransaction(options = {}) {
    return this.endBatch(options);
  }

  flush(reason = 'explicit') {
    if (typeof reason !== 'string') reason = String(reason);
    if (this.flushing) {
      this.metrics.reentrantFlushSkips += 1;
      return this._flushSummary(reason, 0, 0, true, false, 0, 0);
    }

    this.flushing = true;
    this.flushCalls += 1;
    this.metrics.flushCalls = this.flushCalls;
    if (this.failedRetryIds.size > 0) {
      for (const id of this.failedRetryIds) {
        const record = this.records.get(id);
        if (record && record.dirtyLevel >= DIRTY_LAYOUT && !record.pinnedL3) {
          this.layoutQueue.set(id, true);
        } else if (record && record.pinnedL3 && record.dirtyLevel >= DIRTY_LAYOUT) {
          this.layoutQueue.set(id, true);
        }
      }
      this.failedRetryIds.clear();
    }
    let iterations = 0;
    let processed = 0;
    let loopLimitReached = false;
    const deltaBefore = this.metrics.kernelDeltaCalls;
    const fullBefore = this.metrics.fullCalls;

    try {
      while (true) {
        const layoutItems = this._drainLayoutQueue();
        const originItems = this._drainOriginQueue(layoutItems);
        const fieldItems = this._drainFieldQueue(layoutItems, originItems);
        const geomItems = this._drainStandaloneGeom(layoutItems, originItems, fieldItems);

        if (layoutItems.length === 0 && originItems.length === 0 && fieldItems.length === 0 && geomItems.length === 0) {
          break;
        }

        if (iterations >= this.maxFlushIterations) {
          this._requeueUnprocessed(layoutItems, originItems, fieldItems, geomItems);
          loopLimitReached = true;
          this.metrics.flushLoopLimitHits += 1;
          this.metrics.loopLimitHits = this.metrics.flushLoopLimitHits;
          break;
        }
        iterations += 1;

        for (const record of fieldItems) {
          this._processFieldOnly(record, reason);
          processed += 1;
        }
        for (const record of geomItems) {
          this._processGeomOnly(record, reason);
          processed += 1;
        }
        for (const record of originItems) {
          this._processOriginOnly(record, reason);
          processed += 1;
        }
        for (const record of layoutItems) {
          this._processLayoutRecord(record, reason);
          processed += 1;
        }

        this._refreshCleanAbsoluteRects();
      }

      if (iterations > 0) {
        this.lastCommitGeneration = ++this.generation;
        this.flushCount += 1;
        this.metrics.flushCount = this.flushCount;
      }
    } finally {
      this.flushing = false;
    }

    return this._flushSummary(
      reason,
      iterations,
      processed,
      false,
      loopLimitReached,
      this.metrics.kernelDeltaCalls - deltaBefore,
      this.metrics.fullCalls - fullBefore,
    );
  }

  _flushSummary(reason, iterations, processed, reentrant, loopLimitReached, deltaCalls = 0, fullCalls = 0) {
    return {
      reason,
      reentrant,
      iterations,
      processed,
      loopLimitReached,
      kernelCalls: deltaCalls + fullCalls,
      kernelDeltaCalls: this.metrics.kernelDeltaCalls,
      kernelSteps: this.metrics.kernelSteps,
      deltaBatches: this.metrics.deltaBatches,
      fullFallbacks: this.metrics.fullFallbacks,
      syncFlushCount: this.metrics.syncFlushCount,
      metrics: this.getMetricsSnapshot(),
    };
  }

  _drainLayoutQueue() {
    const items = [];
    for (const id of this.layoutQueue.keys()) {
      const record = this.records.get(id);
      if (record) items.push(record);
    }
    this.layoutQueue.clear();
    items.sort(compareByDepthThenInsertion);
    return items;
  }

  _drainOriginQueue(layoutItems) {
    const inLayout = new Set(layoutItems.map((r) => r.instanceId));
    const items = [];
    for (const id of this.originQueue) {
      const record = this.records.get(id);
      if (!record) {
        this.originQueue.delete(id);
        continue;
      }
      if (inLayout.has(id) || record.dirtyLevel >= DIRTY_LAYOUT) {
        this.originQueue.delete(id);
        if (!inLayout.has(id)) this.layoutQueue.set(id, true);
        continue;
      }
      items.push(record);
    }
    for (const r of items) this.originQueue.delete(r.instanceId);
    items.sort(compareByDepthThenInsertion);
    return items;
  }

  _drainFieldQueue(layoutItems, originItems) {
    const busy = new Set();
    for (const r of layoutItems) busy.add(r.instanceId);
    for (const r of originItems) busy.add(r.instanceId);
    const items = [];
    const ids = Array.from(this.fieldQueue);
    this.fieldQueue.clear();
    for (const id of ids) {
      const record = this.records.get(id);
      if (!record || busy.has(id)) continue;
      if (record.dirtyLevel > DIRTY_FIELD) continue;
      items.push(record);
    }
    items.sort(compareByDepthThenInsertion);
    return items;
  }

  _drainStandaloneGeom(layoutItems, originItems, fieldItems) {
    const busy = new Set();
    for (const r of layoutItems) busy.add(r.instanceId);
    for (const r of originItems) busy.add(r.instanceId);
    for (const r of fieldItems) busy.add(r.instanceId);
    const items = [];
    for (const record of this.records.values()) {
      if (busy.has(record.instanceId)) continue;
      if (record.dirtyLevel !== DIRTY_GEOM || record.originDirty) continue;
      items.push(record);
    }
    items.sort(compareByDepthThenInsertion);
    return items;
  }

  _requeueUnprocessed(layoutItems, originItems, fieldItems, geomItems) {
    for (const r of fieldItems) this.fieldQueue.add(r.instanceId);
    for (const r of originItems) this.originQueue.add(r.instanceId);
    for (const r of layoutItems) {
      this.layoutQueue.set(r.instanceId, true);
      r.dirtyLevel = Math.max(r.dirtyLevel, DIRTY_LAYOUT);
    }
  }

  _refreshCleanAbsoluteRects() {
    for (const record of this.records.values()) {
      if (record.dirtyLevel === DIRTY_CLEAN && !record.originDirty && !this.layoutQueue.has(record.instanceId)) {
        this._writeAbsoluteInto(record);
        record.committedOriginX = record.originX;
        record.committedOriginY = record.originY;
        record.lastCommittedAbsRects.set(record.absoluteRects);
      }
    }
  }

  _processFieldOnly(record, reason) {
    record.dirtyLevel = DIRTY_CLEAN;
    this.metrics.fieldOnlySkips += 1;
    this.tierCounts.l1 += 1;
    this._writeAbsoluteInto(record);
    record.lastFlushReason = reason;
  }

  _processGeomOnly(record, reason) {
    const startEpoch = record.dirtyEpoch;
    record.dirtyLevel = DIRTY_CLEAN;
    this.metrics.geomOnlySkips += 1;
    this.tierCounts.l1 += 1;
    this._writeAbsoluteInto(record);
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;
    this._finalizeOrRequeue(record, startEpoch, false);
    this._emitCommit(record, {
      kind: 'geom',
      tier: 'GEOM',
      reason,
      kernelSteps: 0,
    });
  }

  _processOriginOnly(record, reason) {
    const startEpoch = record.dirtyEpoch;
    const prevAbs = new Float32Array(record.absoluteRects);
    record.originDirty = false;
    record.committedOriginX = record.originX;
    record.committedOriginY = record.originY;
    this.originQueue.delete(record.instanceId);

    record.dirtyLevel = DIRTY_CLEAN;
    this.metrics.originOnlyFlushes += 1;
    this.tierCounts.l1 += 1;
    this._writeAbsoluteInto(record);
    const diff = compareRects(prevAbs, record.absoluteRects);
    record.lastCompare = diff;
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;

    this._finalizeOrRequeue(record, startEpoch, false);
    this._emitCommit(record, {
      kind: 'origin',
      tier: 'G0',
      reason,
      kernelSteps: 0,
      diff,
    });
  }

  _finalizeOrRequeue(record, startEpoch, clearQueues = true) {
    if (record.dirtyEpoch === startEpoch) {
      record.dirtyLevel = DIRTY_CLEAN;
      if (clearQueues) {
        this.layoutQueue.delete(record.instanceId);
        this.fieldQueue.delete(record.instanceId);
        this.originQueue.delete(record.instanceId);
        record.originDirty = false;
      }
      return true;
    }
    if (record.dirtyLevel < DIRTY_GEOM && this.layoutQueue.has(record.instanceId)) {
      record.dirtyLevel = DIRTY_LAYOUT;
    }
    return false;
  }

  _writeAbsoluteInto(record) {
    const eff = this._computeEffectiveOrigin(record);
    const n = record.relativeRects.length;
    if (record.absoluteRects.length !== n) record.absoluteRects = new Float32Array(n);
    for (let i = 0; i < n; i += 4) {
      record.absoluteRects[i] = Math.fround(record.relativeRects[i] + eff.x);
      record.absoluteRects[i + 1] = Math.fround(record.relativeRects[i + 1] + eff.y);
      record.absoluteRects[i + 2] = record.relativeRects[i + 2];
      record.absoluteRects[i + 3] = record.relativeRects[i + 3];
    }
  }

  _processLayoutRecord(record, reason) {
    if (record.dirtyLevel < DIRTY_LAYOUT) {
      record.dirtyLevel = DIRTY_LAYOUT;
    }
    const startEpoch = record.dirtyEpoch;
    const consumedOps = record.pendingDeltaOps;
    record.pendingDeltaOps = [];

    const consumedInvalidation = record.pendingInvalidation;
    record.pendingInvalidation = null;

    const context = Object.assign({}, record._extraG0Context || {}, {
      cbW: record.cbW,
      cbH: record.cbH,
      textAdvancesKey: record.textAdvancesKey,
      advancesKey: record.textAdvancesKey,
      metricsRev: record.metricsRev,
      rootPx: record.rootPx,
      viewportKey: this.viewport.key,
    });
    record._extraG0Context = null;

    try {
      if (!record.pinnedL3 && record.supportsLocalLayout && consumedOps.length === 0
        && (consumedInvalidation === null || context.allowInvalidationG0 === true)
        && this.canUseG0(record, context)) {
        this.metrics.g0Hits += 1;
        this._commitG0(record, reason, startEpoch, consumedOps);
        return;
      }

      if (record.pinnedL3 || !record.supportsLocalLayout) {
        this.metrics.g0Misses += 1;
        this._runLocalFull(record, reason, record.pinnedL3 ? 'pinned-l3' : 'local-layout-unsupported', false, startEpoch, consumedOps, consumedInvalidation);
        return;
      }

      this.metrics.g0Misses += 1;
      let deltaPayload = consumedOps.slice();

      if (deltaPayload.length === 0 && consumedInvalidation) {
        deltaPayload = this._defaultInvalidationOps(record, consumedInvalidation);
      }

      const deltaFn = record.buildDeltaFn || this.buildDeltaFn;
      if (deltaFn) {
        this.metrics.buildDeltaCalls += 1;
        const built = deltaFn(record, {
          ops: deltaPayload.slice(),
          reason,
          context,
          viewport: Object.assign({}, this.viewport),
          invalidation: consumedInvalidation,
          scheduler: this,
        });
        if (isPlainObject(built) && built.needsFull === true) {
          this.metrics.needsFullFallbacks += 1;
          this._runLocalFull(record, reason, 'build-delta-needs-full', true, startEpoch, consumedOps, consumedInvalidation);
          return;
        }
        if (built !== undefined && built !== null) {
          deltaPayload = built;
        }
      }

      this.metrics.deltaBatches += 1;
      this.metrics.kernelDeltaCalls += 1;
      const response = this.session.sendDelta(deltaPayload);
      this._accountKernelSteps(response, 'delta');
      record.lastResult = response;

      const statusInfo = normalizeKernelStatus(response);
      if (statusInfo.status !== 0 || statusInfo.needsFull) {
        if (statusInfo.needsFull) this.metrics.needsFullFallbacks += 1;
        this._runLocalFull(record, reason, statusInfo.needsFull ? 'delta-needs-full' : `delta-status-${statusInfo.status}`, true, startEpoch, consumedOps, consumedInvalidation);
        return;
      }

      this._applyKernelBoxes(record, response, context);
      record.hasLayoutBaseline = true;
      record.g0Valid = true;
      this._commitBaselineKeys(record, context);
      record.dirtyLevel = DIRTY_CLEAN;
      this._finalizeOrRequeue(record, startEpoch, true);
      record.lastCommittedAbsRects.set(record.absoluteRects);
      record.lastFlushReason = reason;
      this.metrics.localLayouts += 1;
      this.metrics.instancesFlushed += 1;
      record.tier = 'L2';
      this.tierCounts.l2 += 1;

      this._emitCommit(record, {
        kind: 'delta',
        tier: 'L2',
        reason,
        kernelSteps: 1,
      });
    } catch (err) {
      record.pendingDeltaOps = consumedOps.concat(record.pendingDeltaOps);
      if (!this.layoutQueue.has(record.instanceId)) this.layoutQueue.set(record.instanceId, true);
      throw err;
    }
  }

  _defaultInvalidationOps(record, invalidation = record.pendingInvalidation) {
    const rootId = record.nodeIds && record.nodeIds.length > 0 ? record.nodeIds[0] : undefined;
    const ops = [];
    if (invalidation === 'viewport') {
      ops.push({ op: OP_SET_VIEWPORT, viewport: { width: this.viewport.width, height: this.viewport.height, dpr: this.viewport.dpr } });
    }
    ops.push(rootId !== undefined && Number.isInteger(rootId) && rootId > 0
      ? { op: OP_INVALIDATE, kind: 0, nodeId: rootId }
      : { op: OP_INVALIDATE, kind: 0 });
    return ops;
  }

  _commitG0(record, reason, startEpoch = record.dirtyEpoch) {
    const prevAbs = new Float32Array(record.absoluteRects);
    record.originDirty = false;
    record.committedOriginX = record.originX;
    record.committedOriginY = record.originY;
    record.dirtyLevel = DIRTY_CLEAN;
    this._writeAbsoluteInto(record);
    this._finalizeOrRequeue(record, startEpoch, true);
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;
    this.tierCounts.l1 += 1;
    this.metrics.instancesFlushed += 1;
    record.lastCompare = compareRects(prevAbs, record.absoluteRects);

    this._emitCommit(record, {
      kind: 'g0',
      tier: 'G0',
      reason,
      kernelSteps: 0,
      diff: record.lastCompare,
    });
  }

  _commitBaselineKeys(record, context) {
    record.committedCbW = context.cbW;
    record.committedCbH = context.cbH;
    record.committedTextAdvancesKey = context.textAdvancesKey;
    record.committedMetricsRev = context.metricsRev;
    record.committedRootPx = context.rootPx;
    record.committedViewportKey = context.viewportKey !== undefined ? context.viewportKey : this.viewport.key;
    record.geometryVersion += 1;
    record.committedGeometryVersion = record.geometryVersion;
  }

  _runLocalFull(record, reason, cause, isFallback = true, startEpoch = record.dirtyEpoch, consumedOps = [], consumedInvalidation = null) {
    if (isFallback) this.metrics.fullFallbacks += 1;
    this.metrics.kernelFullCalls += 1;
    this.metrics.fullCalls += 1;

    const descriptor = this._buildFullDescriptor(record, reason, cause);
    let response;
    try {
      response = this.session.sendFull(descriptor);
    } catch (err) {
      this.metrics.fullFailures += 1;
      this._recordL3Fallback(record, cause || 'full-throw');
      record.pendingDeltaOps = consumedOps.concat(record.pendingDeltaOps);
      if (record.pendingInvalidation === null) record.pendingInvalidation = consumedInvalidation;
      record.dirtyLevel = DIRTY_LAYOUT;
      this.failedRetryIds.add(record.instanceId);
      throw err;
    }

    this._accountKernelSteps(response, 'full');
    record.lastResult = response;

    const statusInfo = normalizeKernelStatus(response);
    if (statusInfo.status !== 0 || statusInfo.needsFull) {
      this.metrics.fullFailures += 1;
      record.g0Valid = false;
      this._recordL3Fallback(record, `full-status-${statusInfo.status}`);
      record.pendingDeltaOps = consumedOps.concat(record.pendingDeltaOps);
      if (record.pendingInvalidation === null) record.pendingInvalidation = consumedInvalidation;
      record.dirtyLevel = DIRTY_LAYOUT;
      this.failedRetryIds.add(record.instanceId);
      this._writeAbsoluteInto(record);
      return { ok: false, status: statusInfo.status };
    }

    const context = {
      cbW: record.cbW,
      cbH: record.cbH,
      textAdvancesKey: record.textAdvancesKey,
      advancesKey: record.textAdvancesKey,
      metricsRev: record.metricsRev,
      rootPx: record.rootPx,
      viewportKey: record.viewportKey !== undefined ? record.viewportKey : this.viewport.key,
    };
    this._applyKernelBoxes(record, response, context);
    record.hasLayoutBaseline = true;
    record.g0Valid = !record.pinnedL3;
    this._commitBaselineKeys(record, context);
    record.dirtyLevel = DIRTY_CLEAN;
    this._finalizeOrRequeue(record, startEpoch, true);
    record.lastCommittedAbsRects.set(record.absoluteRects);
    record.lastFlushReason = reason;

    if (record.pinnedL3) {
      record.tier = 'L3';
      this.tierCounts.l3 += 1;
    } else {
      record.tier = 'L2';
      this.metrics.localLayouts += 1;
      this.tierCounts.l2 += 1;
    }
    this.metrics.instancesFlushed += 1;

    this._emitCommit(record, {
      kind: 'full',
      tier: record.tier,
      reason,
      cause,
      kernelSteps: 1,
    });
    return { ok: true, status: 0 };
  }

  _buildFullDescriptor(record, reason, cause) {
    if (record.fullDescriptor !== undefined) {
      return typeof record.fullDescriptor === 'function'
        ? record.fullDescriptor(record, { reason, cause, viewport: this.viewport, scheduler: this })
        : record.fullDescriptor;
    }
    const buildFn = record.buildFullFn || this.buildFullFn;
    if (buildFn) return buildFn(record, { reason, cause, viewport: this.viewport, scheduler: this });
    if (record.treeDescriptor !== null && record.treeDescriptor !== undefined) {
      if (!isPlainObject(record.treeDescriptor) || record.treeDescriptor.instanceId !== undefined) {
        return record.treeDescriptor;
      }
      return Object.assign({}, record.treeDescriptor, {
        instanceId: record.instanceId,
        templateId: record.templateId,
        scope: 'component',
        reason,
        cause,
      });
    }
    return {
      instanceId: record.instanceId,
      templateId: record.templateId,
      treeKey: record.treeKey !== undefined ? record.treeKey : `audit-ir:${String(record.instanceId)}`,
      scope: 'component',
      kind: 'full',
      reason,
      cause,
      viewport: { width: this.viewport.width, height: this.viewport.height, dpr: this.viewport.dpr },
      rootPx: record.rootPx,
      metricsRev: record.metricsRev,
    };
  }

  _applyKernelBoxes(record, response) {
    const prevAbs = new Float32Array(record.absoluteRects);
    const extracted = extractBoxesFromResponse(response);
    if (!extracted || extracted.boxCount <= 0) {
      this._writeAbsoluteInto(record);
      record.lastCompare = compareRects(prevAbs, record.absoluteRects);
      return;
    }

    const eff = this._computeEffectiveOrigin(record);
    const isAbsolute = extracted.explicitRelative === true
      ? false
      : (extracted.explicitAbsolute === true || record.boxesAreAbsolute === true);

    let nextRelative;
    if (isAbsolute) {
      nextRelative = new Float32Array(extracted.boxCount * 4);
      for (let i = 0; i < extracted.boxCount; i += 1) {
        nextRelative[i * 4] = Math.fround(extracted.flat[i * 4] - eff.x);
        nextRelative[i * 4 + 1] = Math.fround(extracted.flat[i * 4 + 1] - eff.y);
        nextRelative[i * 4 + 2] = extracted.flat[i * 4 + 2];
        nextRelative[i * 4 + 3] = extracted.flat[i * 4 + 3];
      }
    } else {
      nextRelative = new Float32Array(extracted.boxCount * 4);
      for (let i = 0; i < nextRelative.length; i += 1) nextRelative[i] = extracted.flat[i];
    }

    if (extracted.nodeIds && record.nodeIds && record.nodeIds.length > 0) {
      nextRelative = this._remapByNodeIds(extracted, record, isAbsolute, eff);
    }

    if (record.localRectIndex > 0 && record.relativeRects.length > nextRelative.length) {
      const merged = new Float32Array(record.relativeRects);
      for (let i = 0; i < nextRelative.length && record.localRectIndex * 4 + i < merged.length; i += 1) {
        merged[record.localRectIndex * 4 + i] = nextRelative[i];
      }
      nextRelative = merged;
    }

    record.relativeRects = nextRelative;
    this._writeAbsoluteInto(record);
    record.lastCompare = compareRects(prevAbs, record.absoluteRects);
  }

  _remapByNodeIds(extracted, record, isAbsolute, eff) {
    const byId = new Map();
    for (let i = 0; i < extracted.boxCount; i += 1) {
      const id = extracted.nodeIds[i];
      if (id !== undefined) byId.set(id, i);
    }
    const out = new Float32Array(record.relativeRects);
    out.set(record.relativeRects);
    for (let localIdx = 0; localIdx < record.nodeIds.length && localIdx * 4 + 3 < out.length; localIdx += 1) {
      const src = byId.get(record.nodeIds[localIdx]);
      if (src === undefined) continue;
      const r = src * 4;
      out[localIdx * 4] = isAbsolute ? Math.fround(extracted.flat[r] - eff.x) : extracted.flat[r];
      out[localIdx * 4 + 1] = isAbsolute ? Math.fround(extracted.flat[r + 1] - eff.y) : extracted.flat[r + 1];
      out[localIdx * 4 + 2] = extracted.flat[r + 2];
      out[localIdx * 4 + 3] = extracted.flat[r + 3];
    }
    return out;
  }

  _accountKernelSteps(response) {
    let steps = response && typeof response.kernelSteps === 'number' ? response.kernelSteps : 1;
    if (response && typeof response.kernelCalls === 'number' && response.kernelSteps === undefined) steps = response.kernelCalls;

    const sessionCount = this.session.kernelStepCount;
    if (typeof sessionCount === 'number' && Number.isFinite(sessionCount)) {
      if (this._lastSessionKernelStepCount !== undefined) {
        const diff = sessionCount - this._lastSessionKernelStepCount;
        if (diff >= 0) steps = diff;
      }
      this._lastSessionKernelStepCount = sessionCount;
    }

    this.metrics.kernelSteps += steps;
    this.tierCounts.kernelSteps = this.metrics.kernelSteps;
  }

  _emitCommit(record, info) {
    const event = Object.assign({
      instanceId: record.instanceId,
      templateId: record.templateId,
      rects: new Float32Array(record.absoluteRects),
      relativeRects: new Float32Array(record.relativeRects),
      changedBoxIndices: record.lastCompare ? record.lastCompare.changedBoxIndices : [],
      unionRect: record.lastCompare ? record.lastCompare.unionRect : null,
      boxesChanged: record.lastCompare ? record.lastCompare.changed : false,
    }, info);
    if (this.onBoxesCommitted) this.onBoxesCommitted(event, record);
    if (this.geometryStore && typeof this.geometryStore.onCommit === 'function') {
      this.geometryStore.onCommit(event, record);
    }
  }

  _recordL3Fallback(record, cause) {
    record.fallbackCount += 1;
    record.lastL3Reason = cause;
    this.metrics.l3Escalations += 1;
    if (record.pinnedL3) return;

    const now = Number(this.clock());
    record.l3Timestamps.push(now);
    const cutoff = now - this.l3WindowMs;
    while (record.l3Timestamps.length > 0 && record.l3Timestamps[0] < cutoff) {
      record.l3Timestamps.shift();
    }
    if (record.l3Timestamps.length > this.l3MaxFallbacks) {
      this.tripCircuit(record.instanceId, cause);
    }
  }

  tripCircuit(instanceId, cause = 'manual') {
    const record = this._requireInstance(instanceId);
    if (!record.pinnedL3) {
      record.pinnedL3 = true;
      record.tier = 'L3';
      this.metrics.circuitOpened += 1;
      this.tierCounts.l2ToL3 += 1;
      this.tierCounts.l3Entries += 1;
      this.circuits.set(instanceId, { openedAt: Number(this.clock()), cause });
    }
    return record.pinnedL3;
  }

  unpinInstance(instanceId) {
    const record = this._requireInstance(instanceId);
    if (!record.pinnedL3) return false;
    record.pinnedL3 = false;
    record.l3Timestamps = [];
    record.tier = 'L1';
    record.g0Valid = false;
    record.dirtyLevel = DIRTY_LAYOUT;
    this.layoutQueue.set(record.instanceId, true);
    this.circuits.delete(instanceId);
    return true;
  }

  _geometryFlushCheck(record) {
    if (record.dirtyLevel >= DIRTY_GEOM) return 'dirty-geom-or-layout';
    if (record.originDirty) return 'uncommitted-origin';
    if (this._hasUncommittedOriginChain(record, false)) return 'uncommitted-ancestor-origin';
    if (this._hasDirtyChainAtLeast(record, DIRTY_GEOM, false)) return 'ancestor-dirty';
    return null;
  }

  _ensureGeometryReady(instanceId, callerName) {
    const record = this._requireInstance(instanceId);
    const reasonKey = this._geometryFlushCheck(record);
    if (!reasonKey) return record;

    if (this.flushing) {
      throw new Error(`LayoutScheduler.${callerName}: synchronous geometry read during active flush (instance ${String(instanceId)})`);
    }

    this.metrics.syncFlushCount += 1;
    this.metrics.syncFlushReason += 1;
    this.metrics.lastSyncFlushReason = 'geometry-read';
    this.metrics.lastSyncFlushApi = callerName;
    this.metrics.syncFlushReasonCounts['geometry-read'] = (this.metrics.syncFlushReasonCounts['geometry-read'] || 0) + 1;
    this.metrics.syncFlushReasonCounts[reasonKey] = (this.metrics.syncFlushReasonCounts[reasonKey] || 0) + 1;
    this.metrics.syncFlushReasonByCaller[callerName] = (this.metrics.syncFlushReasonByCaller[callerName] || 0) + 1;

    if (reasonKey.indexOf('origin') !== -1) this.metrics.uncommittedOriginReads += 1;
    if (reasonKey === 'ancestor-dirty') this.metrics.ancestorDirtyReads += 1;

    this.flush('geometry-read');
    return this._requireInstance(instanceId);
  }

  getRect(instanceId, localRectIndex = 0) {
    if (isObject(instanceId) && instanceId.instanceId !== undefined) {
      const arg = instanceId;
      instanceId = arg.instanceId;
      if (arg.localRectIndex !== undefined && localRectIndex === 0) localRectIndex = arg.localRectIndex;
    }
    const index = localRectIndex === undefined ? 0 : localRectIndex;
    if (!Number.isInteger(index) || index < 0) {
      throw new RangeError(`getRect: localRectIndex must be a non-negative integer, got ${String(localRectIndex)}`);
    }
    const record = this._ensureGeometryReady(instanceId, 'getRect');
    const offset = index * 4;
    if (offset + 3 >= record.absoluteRects.length) {
      throw new RangeError(`getRect: localRectIndex ${index} out of range for instance ${String(instanceId)} (${record.absoluteRects.length >>> 2} rects)`);
    }
    return makeRect(
      record.absoluteRects[offset],
      record.absoluteRects[offset + 1],
      record.absoluteRects[offset + 2],
      record.absoluteRects[offset + 3],
    );
  }

  clientRect(instanceId, localRectIndex = undefined) {
    if (isObject(instanceId) && instanceId.instanceId !== undefined) {
      const arg = instanceId;
      instanceId = arg.instanceId;
      if (arg.localRectIndex !== undefined && localRectIndex === undefined) localRectIndex = arg.localRectIndex;
    }
    const record = this._ensureGeometryReady(instanceId, 'clientRect');
    if (localRectIndex !== undefined) {
      if (!Number.isInteger(localRectIndex) || localRectIndex < 0 || localRectIndex * 4 + 3 >= record.absoluteRects.length) {
        throw new RangeError(`clientRect: localRectIndex ${localRectIndex} out of range`);
      }
      const o = localRectIndex * 4;
      return makeRect(record.absoluteRects[o], record.absoluteRects[o + 1], record.absoluteRects[o + 2], record.absoluteRects[o + 3]);
    }
    const offset = (record.localRectIndex || 0) * 4;
    const rect = makeRect(
      record.absoluteRects[offset],
      record.absoluteRects[offset + 1],
      record.absoluteRects[offset + 2],
      record.absoluteRects[offset + 3],
    );
    const list = [];
    for (let i = 0; i < record.absoluteRects.length; i += 4) {
      list.push(makeRect(record.absoluteRects[i], record.absoluteRects[i + 1], record.absoluteRects[i + 2], record.absoluteRects[i + 3]));
    }
    Object.defineProperties(rect, {
      rects: { value: list, enumerable: false },
      items: { value: list, enumerable: false },
      length: { value: list.length, enumerable: false },
    });
    for (let i = 0; i < list.length; i += 1) {
      Object.defineProperty(rect, i, { get() { return this.rects[i]; }, enumerable: false });
    }
    return rect;
  }

  getClientRects(instanceId) {
    const record = this._ensureGeometryReady(instanceId, 'getClientRects');
    const out = [];
    for (let i = 0; i < record.absoluteRects.length; i += 4) {
      out.push(makeRect(
        record.absoluteRects[i],
        record.absoluteRects[i + 1],
        record.absoluteRects[i + 2],
        record.absoluteRects[i + 3],
      ));
    }
    return out;
  }

  getAbsoluteRects(instanceId) {
    const record = this._ensureGeometryReady(instanceId, 'getAbsoluteRects');
    return new Float32Array(record.absoluteRects);
  }

  getRelativeRect(instanceId, localRectIndex = 0) {
    const record = this._ensureGeometryReady(instanceId, 'getRelativeRect');
    const offset = localRectIndex * 4;
    if (offset + 3 >= record.relativeRects.length) {
      throw new RangeError(`getRelativeRect: localRectIndex ${localRectIndex} out of range`);
    }
    return makeRect(
      record.relativeRects[offset],
      record.relativeRects[offset + 1],
      record.relativeRects[offset + 2],
      record.relativeRects[offset + 3],
    );
  }

  absoluteRect(instanceId, localRectIndex = 0) {
    return this.getRect(instanceId, localRectIndex);
  }

  getMetricsSnapshot() {
    const pinnedInstanceIds = [];
    for (const record of this.records.values()) {
      if (record.pinnedL3) pinnedInstanceIds.push(record.instanceId);
    }
    return Object.assign({}, this.metrics, {
      kernelStepCount: this.kernelStepCount,
      kernelStepsTotal: this.metrics.kernelSteps,
      syncFlushReasonCounts: Object.assign({}, this.metrics.syncFlushReasonCounts),
      syncFlushReasonByCaller: Object.assign({}, this.metrics.syncFlushReasonByCaller),
      pinnedComponents: pinnedInstanceIds.length,
      pinnedInstanceIds,
      circuitOpened: this.metrics.circuitOpened,
      tierCounts: Object.assign({}, this.tierCounts, { kernelSteps: this.metrics.kernelSteps }),
      g0: { hits: this.metrics.g0Hits, misses: this.metrics.g0Misses, boxFallback: 0 },
      pendingCounts: {
        layout: this.layoutQueue.size,
        origin: this.originQueue.size,
        field: this.fieldQueue.size,
      },
    });
  }

  resetMetrics() {
    this.metrics.kernelSteps = 0;
    this.metrics.kernelDeltaCalls = 0;
    this.metrics.kernelFullCalls = 0;
    this.metrics.deltaBatches = 0;
    this.metrics.fullFallbacks = 0;
    this.metrics.fullCalls = 0;
    this.metrics.fieldOnlySkips = 0;
    this.metrics.geomOnlySkips = 0;
    this.metrics.originOnlyFlushes = 0;
    this.metrics.g0Hits = 0;
    this.metrics.g0Misses = 0;
    this.metrics.localLayouts = 0;
    this.metrics.instancesFlushed = 0;
    this.metrics.syncFlushCount = 0;
    this.metrics.syncFlushReason = 0;
    this.metrics.lastSyncFlushReason = null;
    this.metrics.lastSyncFlushApi = null;
    this.metrics.syncFlushReasonCounts = Object.create(null);
    this.metrics.syncFlushReasonByCaller = Object.create(null);
    this.metrics.dedupedMarks = 0;
    this.metrics.reentrantFlushSkips = 0;
    this.metrics.marksDuringFlush = 0;
    this.metrics.flushLoopLimitHits = 0;
    this.metrics.loopLimitHits = 0;
    this.metrics.needsFullFallbacks = 0;
    this.metrics.fullFailures = 0;
    this.metrics.l3Escalations = 0;
    this.metrics.circuitOpened = 0;
    this.metrics.buildDeltaCalls = 0;
    this.metrics.coalescedWrites = 0;
    this.metrics.uncommittedOriginReads = 0;
    this.metrics.ancestorDirtyReads = 0;
    this._lastSessionKernelStepCount = typeof this.session.kernelStepCount === 'number' ? this.session.kernelStepCount : undefined;
  }
}

export function createLayoutScheduler(deps) {
  return new LayoutScheduler(deps);
}

export default LayoutScheduler;
