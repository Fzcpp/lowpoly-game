import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_RESYNC,
  AUDIT_STATUS_PROTOCOL_ERROR,
} from '../../kernel/session.mjs';
import { LK2_OPCODES } from '../lk2/frame.mjs';
import { createLayoutScheduler } from '../layout-scheduler/scheduler.mjs';
import { buildTemplatePlan } from '../layout-l2/descriptor.mjs';
import { buildGeometryStore, makeRect, syncGeometryTableFromSoA } from '../layout-l2/geometry-sync.mjs';
import {
  applyLk2OpsToModel,
  applyRawPatchToModel,
  applySlotChangesToModel,
  buildAuditDeltaPatch,
  buildModelFromInput,
  extractDirectNodeChange,
  cloneModel,
  isLk2OpsList,
  isPlainObject,
  normalizeViewportInput,
  serializeModelToDescriptor,
} from './descriptor.mjs';
import {
  isLayoutStyleProp,
  isPaintOnlyStyleProp,
  normalizeCssPropName,
} from './style.mjs';
export { buildLk2FullForOracle } from './descriptor.mjs';

export { AUDIT_STATUS_OK, AUDIT_STATUS_RESYNC, AUDIT_STATUS_PROTOCOL_ERROR };

export const DEFAULT_OWN_TREE_KEY_PREFIX = 'own:l2:';
export const DEFAULT_VIEWPORT = Object.freeze({ width: 800, height: 600, dpr: 1 });

function isRuntimeHandle(value) {
  return Boolean(value && typeof value === 'object' && value.store && Number.isInteger(value.slotId));
}

function isAuditPatchShape(value) {
  if (!isPlainObject(value)) return false;
  if (value.nodes !== undefined || value.remove !== undefined || value.removeKeys !== undefined || value.node !== undefined) return true;
  if (Array.isArray(value.ops) && !isLk2OpsList(value.ops)) return true;
  if (value.forceFull === true || value.needsFull === true || value.full !== undefined || value.descriptor !== undefined) return true;
  if (value.viewport !== undefined && value.changedSlots === undefined && value.slots === undefined) return true;
  return false;
}

function looksLikeSlotChangeList(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (isLk2OpsList(value)) return false;
  return value.some((item) => item == null || typeof item === 'string' || isPlainObject(item));
}

function looksLikeSlotChangeObject(value) {
  if (!isPlainObject(value)) return false;
  if (value.changedSlots !== undefined || value.slots !== undefined || value.stylePatches !== undefined) return true;
  if (isAuditPatchShape(value) || value.ops !== undefined) return false;
  return true;
}

function isFieldPropOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  return ops.every((op) => isPlainObject(op) && (typeof op.prop === 'string' || typeof op.property === 'string') && !op.op);
}

function fieldPropOpsToSlotItems(ops) {
  return ops.map((op) => ({
    name: op.prop || op.property,
    value: op.value !== undefined ? op.value : op.newValue,
    hasExplicitValue: true,
    ...(op.nodeLocalIndex !== undefined ? { nodeLocalIndex: op.nodeLocalIndex } : {}),
    ...(op.localNodeIndex !== undefined ? { localNodeIndex: op.localNodeIndex } : {}),
    ...(op.targetLocalIndex !== undefined ? { targetLocalIndex: op.targetLocalIndex } : {}),
    ...(op.nodeId !== undefined && op.nodeLocalIndex === undefined && op.localNodeIndex === undefined ? { nodeId: op.nodeId } : {}),
  }));
}

function onlyPaintPropOps(ops) {
  if (!Array.isArray(ops) || ops.length === 0) return false;
  return ops.every((op) => isPlainObject(op) && typeof (op.prop || op.property) === 'string' && isPaintOnlyStyleProp(op.prop || op.property));
}

function createBridgeSoa(capacity = 64) {
  const cap = Math.max(16, capacity | 0);
  return {
    capacity: cap,
    boxCount: 0,
    stride: 4,
    boxIds: new Uint32Array(cap),
    boxRect: new Float32Array(cap * 4),
    boxFlags: new Uint8Array(cap),
    boxDirtyStamp: new Uint32Array(cap),
    boxContent: new Float32Array(cap * 4),
    removedIds: new Uint32Array(cap),
    removedCount: 0,
    frameStamp: 0,
    fullSnapshot: true,
    flags: 1,
    status: 0,
    nodeIds: new Uint32Array(cap),
    nodeKeys: [],
    x: new Float32Array(cap),
    y: new Float32Array(cap),
    w: new Float32Array(cap),
    h: new Float32Array(cap),
    contentX: new Float32Array(cap),
    contentY: new Float32Array(cap),
    contentW: new Float32Array(cap),
    contentH: new Float32Array(cap),
    baselineY: new Float32Array(cap),
    lineCount: new Uint32Array(cap),
    flagsPerBox: new Uint32Array(cap),
    raw: new Float32Array(cap * 12),
  };
}

function ensureBridgeSoaCapacity(soa, needed) {
  if (needed <= soa.capacity) return;
  let nextCap = soa.capacity;
  while (nextCap < needed) nextCap *= 2;
  const grow = (arr, scale = 1) => {
    const next = new arr.constructor(nextCap * scale);
    next.set(arr);
    return next;
  };
  soa.boxIds = grow(soa.boxIds);
  soa.boxRect = grow(soa.boxRect, 4);
  soa.boxFlags = grow(soa.boxFlags);
  soa.boxDirtyStamp = grow(soa.boxDirtyStamp);
  soa.boxContent = grow(soa.boxContent, 4);
  soa.removedIds = grow(soa.removedIds);
  soa.nodeIds = grow(soa.nodeIds);
  soa.x = grow(soa.x);
  soa.y = grow(soa.y);
  soa.w = grow(soa.w);
  soa.h = grow(soa.h);
  soa.contentX = grow(soa.contentX);
  soa.contentY = grow(soa.contentY);
  soa.contentW = grow(soa.contentW);
  soa.contentH = grow(soa.contentH);
  soa.baselineY = grow(soa.baselineY);
  soa.lineCount = grow(soa.lineCount);
  soa.flagsPerBox = grow(soa.flagsPerBox);
  soa.raw = grow(soa.raw, 12);
  soa.capacity = nextCap;
}

function getSessionStatsSafe(session) {
  try {
    if (session && session.stats && typeof session.stats === 'object') return session.stats;
  } catch {}
  return null;
}

function sessionInfoSafe(session, treeKey) {
  try {
    if (session && typeof session.sessionInfo === 'function') return session.sessionInfo(treeKey);
  } catch {}
  return null;
}

function sessionHasTreeSafe(session, treeKey) {
  try {
    if (session && typeof session.hasTree === 'function') return Boolean(session.hasTree(treeKey));
  } catch {}
  return true;
}

function countInputNodes(input) {
  if (!input) return 1;
  if (Array.isArray(input)) return Math.max(1, input.length);
  if (input.nodes && Array.isArray(input.nodes) && input.nodes.length > 0) return input.nodes.length;
  for (const key of ['skeleton', 'root', 'tree']) {
    if (input[key]) return countTreeNodes(Array.isArray(input[key]) ? input[key] : [input[key]]);
  }
  if (input.tag || input.tagName || input.children) return countTreeNodes([input]);
  return 1;
}

function countTreeNodes(list) {
  let n = 0;
  for (const item of list || []) {
    n += 1;
    const kids = item && (item.children || item.childNodes);
    if (Array.isArray(kids)) n += countTreeNodes(kids);
  }
  return n;
}

export function createOwnKernelLayoutBridge(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const session = opts.session || opts.kernelSession || opts.auditSession;
  if (!session || typeof session.mountTree !== 'function' || typeof session.updateDelta !== 'function') {
    throw new TypeError('createOwnKernelLayoutBridge: options.session (AuditKernelSession with mountTree and updateDelta) is required');
  }

  const defaultViewport = normalizeViewportInput(opts.viewport || DEFAULT_VIEWPORT);
  const defaultRootPx = opts.rootPx !== undefined ? Number(opts.rootPx) : 16;
  const metricsRevSource = opts.metricsRev;
  const fontMetricsProvider = opts.fontMetricsProvider || null;
  const onFallback = typeof opts.onFallback === 'function' ? opts.onFallback : null;
  const strictErrors = opts.strictErrors === true;
  const treeKeyPrefix = typeof opts.treeKeyPrefix === 'string' && opts.treeKeyPrefix.length > 0
    ? opts.treeKeyPrefix
    : DEFAULT_OWN_TREE_KEY_PREFIX;
  const ownsSession = opts.ownsSession === true;
  let logicalClock = 0;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => { logicalClock += 1; return logicalClock; };

  const instances = new Map();
  const treeKeyToInstanceId = new Map();
  const templatePlanCache = new Map();
  const dirtyMetadata = new Map();
  let treeSeq = 0;

  const metrics = {
    mountCalls: 0,
    attachFullCalls: 0,
    deltaRequests: 0,
    deltaApplied: 0,
    deltaKernelCalls: 0,
    kernelDeltaCalls: 0,
    kernelFullCalls: 0,
    fullFallbacks: 0,
    localFullCalls: 0,
    fullFailures: 0,
    resyncCount: 0,
    resyncRecoveredCount: 0,
    skippedKernelCount: 0,
    g0Translations: 0,
    detachCalls: 0,
  };

  function getMetricsRev() {
    if (typeof metricsRevSource === 'function') return Number(metricsRevSource()) || 0;
    if (metricsRevSource !== undefined) return Number(metricsRevSource) || 0;
    return 0;
  }

  function getSlotDefsFor(templateInput, explicitSlots) {
    if (Array.isArray(explicitSlots) && explicitSlots.length > 0) return explicitSlots;
    if (!templateInput || typeof templateInput !== 'object') return [];
    try {
      if (templatePlanCache.has(templateInput)) return templatePlanCache.get(templateInput).slotList || [];
      const plan = buildTemplatePlan(templateInput);
      templatePlanCache.set(templateInput, plan);
      return plan.slotList || [];
    } catch {
      return Array.isArray(explicitSlots) ? explicitSlots : [];
    }
  }

  function resolveTemplateInput(ref) {
    if (ref === undefined || ref === null) return null;
    if (typeof ref === 'string') {
      if (opts.registry) {
        const reg = opts.registry;
        if (typeof reg.get === 'function') { const r = reg.get(ref); if (r) return r; }
        if (typeof reg.getTemplate === 'function') { const r = reg.getTemplate(ref); if (r) return r; }
      }
      if (Array.isArray(opts.templates)) {
        const found = opts.templates.find((t) => t && (t.templateId === ref || t.id === ref));
        if (found) return found;
      }
      return null;
    }
    return ref;
  }

  function templateToBuildInput(templateInput) {
    if (templateInput == null || typeof templateInput === 'string') return { nodes: [{ tag: 'div' }] };
    return templateInput;
  }

  function isTreeKeyUsedByOther(entry, key) {
    for (const other of instances.values()) {
      if (other !== entry && !other.detached && other.treeKey === key) return true;
    }
    return false;
  }

  function allocateTreeKey(entry, preferredKey) {
    if (opts.treeKeyPool && typeof opts.treeKeyPool.acquire === 'function') {
      const key = opts.treeKeyPool.acquire(preferredKey);
      entry.treeKey = key;
      entry.poolOwned = true;
      return key;
    }
    if (preferredKey !== undefined && preferredKey !== null && preferredKey !== '') {
      if (isTreeKeyUsedByOther(entry, preferredKey)) {
        const err = new Error(`own-l2 bridge: treeKey '${String(preferredKey)}' already owned by another live bridge instance`);
        err.code = 'TREE_KEY_IN_USE';
        throw err;
      }
      entry.treeKey = preferredKey;
      entry.poolOwned = false;
      return entry.treeKey;
    }
    const idPart = String(entry.instanceId).replace(/[^\w.-]/g, '_');
    let candidate = `${treeKeyPrefix}${idPart}`;
    while (isTreeKeyUsedByOther(entry, candidate) || sessionHasTreeSafe(session, candidate)) {
      treeSeq += 1;
      candidate = `${treeKeyPrefix}${idPart}:${treeSeq}`;
    }
    entry.treeKey = candidate;
    entry.poolOwned = false;
    return candidate;
  }

  function releaseTreeKey(entry) {
    if (opts.treeKeyPool && entry.poolOwned && typeof opts.treeKeyPool.release === 'function') {
      try { opts.treeKeyPool.release(entry.treeKey); } catch {}
    }
    entry.poolOwned = false;
    if (entry.treeKey !== null && entry.treeKey !== undefined && treeKeyToInstanceId.get(entry.treeKey) === entry.instanceId) {
      treeKeyToInstanceId.delete(entry.treeKey);
    }
  }

  function resolveEntry(ref) {
    if (ref === undefined || ref === null) return null;
    let key = ref;
    if (typeof ref === 'object') {
      if (ref.instanceId !== undefined) key = ref.instanceId;
      else if (ref.treeKey !== undefined) key = ref.treeKey;
      else if (ref.id !== undefined) key = ref.id;
    }
    if (instances.has(key) && !instances.get(key).detached) return instances.get(key);
    if (treeKeyToInstanceId.has(key)) {
      const id = treeKeyToInstanceId.get(key);
      if (instances.has(id) && !instances.get(id).detached) return instances.get(id);
    }
    for (const entry of instances.values()) {
      if (!entry.detached && entry.treeKey === key) return entry;
    }
    return null;
  }

  function requireEntry(ref) {
    const entry = resolveEntry(ref);
    if (!entry || entry.detached) {
      const id = ref && typeof ref === 'object' ? (ref.instanceId ?? ref.treeKey ?? ref.id) : ref;
      throw new Error(`own-l2 bridge: unknown or detached instanceId/treeKey ${String(id)}`);
    }
    return entry;
  }

  function firstLiveEntry() {
    for (const entry of instances.values()) if (!entry.detached) return entry;
    return null;
  }

  function writeSchedulerAbsolute(entry) {
    const rec = entry.schedulerRecord;
    if (!rec || !rec.absoluteRects) return;
    entry.originX = rec.originX;
    entry.originY = rec.originY;
    const ox = Math.fround(entry.originX - entry.scrollX);
    const oy = Math.fround(entry.originY - entry.scrollY);
    const rel = entry.geometryTable.relativeRects;
    for (let i = 0; i + 3 < rel.length && i + 3 < rec.absoluteRects.length; i += 4) {
      rec.absoluteRects[i] = Math.fround(rel[i] + ox);
      rec.absoluteRects[i + 1] = Math.fround(rel[i + 1] + oy);
      rec.absoluteRects[i + 2] = rel[i + 2];
      rec.absoluteRects[i + 3] = rel[i + 3];
    }
  }

  function buildBridgeSoaFromKernel(entry, res, isFullKind, removedLocalIndices = []) {
    const kSoa = res && res.boxesSoA;
    const needed = Math.max(64, entry.nodeIds.length + 16);
    if (!entry.soa) entry.soa = createBridgeSoa(needed);
    const soa = entry.soa;
    ensureBridgeSoaCapacity(soa, needed);

    const count = kSoa && typeof kSoa.boxCount === 'number' ? kSoa.boxCount : (res && res.boxCount) || 0;
    soa.frameStamp += 1;
    soa.fullSnapshot = Boolean(isFullKind);
    soa.flags = isFullKind ? 1 : 0;
    soa.status = res && res.status !== undefined ? res.status : 0;
    soa.boxCount = count;
    soa.removedCount = removedLocalIndices.length;
    soa.nodeKeys = new Array(Math.max(count, entry.nodeIds.length));

    const ordered = entry.orderedKeys || [];
    const indexByKey = new Map(ordered.map((k, i) => [k, i]));
    const rootX = kSoa && count > 0 ? (Number(kSoa.x[0]) || 0) : (soa._kernelRootX || 0);
    const rootY = kSoa && count > 0 ? (Number(kSoa.y[0]) || 0) : (soa._kernelRootY || 0);
    if (count > 0) { soa._kernelRootX = rootX; soa._kernelRootY = rootY; }

    soa.boxIds.fill(0);
    soa.nodeIds.fill(0);
    soa.boxDirtyStamp.fill(0);

    for (let b = 0; b < count; b += 1) {
      const key = kSoa && kSoa.nodeKeys ? kSoa.nodeKeys[b] : undefined;
      let localIdx = indexByKey.get(key);
      if (localIdx === undefined) {
        const kId = kSoa && kSoa.nodeIds ? kSoa.nodeIds[b] : undefined;
        if (kId !== undefined) localIdx = ordered.indexOf(kId);
      }
      if (localIdx === undefined || localIdx < 0 || localIdx >= entry.nodeIds.length) localIdx = b < entry.nodeIds.length ? b : -1;
      if (localIdx < 0) continue;

      const slot = localIdx;
      const id = entry.nodeIds[localIdx] >>> 0;
      const x = kSoa ? Number(kSoa.x[b]) || 0 : 0;
      const y = kSoa ? Number(kSoa.y[b]) || 0 : 0;
      const w = kSoa ? Number(kSoa.w[b]) || 0 : 0;
      const h = kSoa ? Number(kSoa.h[b]) || 0 : 0;
      const rx = Math.fround(x - rootX);
      const ry = Math.fround(y - rootY);
      const cx = kSoa ? Math.fround((Number(kSoa.contentX[b]) || 0) - rootX) : rx;
      const cy = kSoa ? Math.fround((Number(kSoa.contentY[b]) || 0) - rootY) : ry;
      const cw = kSoa ? Number(kSoa.contentW[b]) || 0 : w;
      const ch = kSoa ? Number(kSoa.contentH[b]) || 0 : h;

      soa.boxIds[slot] = id;
      soa.nodeIds[slot] = id;
      soa.boxRect[slot * 4] = rx;
      soa.boxRect[slot * 4 + 1] = ry;
      soa.boxRect[slot * 4 + 2] = w;
      soa.boxRect[slot * 4 + 3] = h;
      soa.boxContent[slot * 4] = cx;
      soa.boxContent[slot * 4 + 1] = cy;
      soa.boxContent[slot * 4 + 2] = cw;
      soa.boxContent[slot * 4 + 3] = ch;
      soa.boxFlags[slot] = isFullKind ? 3 : 1;
      soa.boxDirtyStamp[slot] = soa.frameStamp;
      soa.x[slot] = x;
      soa.y[slot] = y;
      soa.w[slot] = w;
      soa.h[slot] = h;
      soa.contentX[slot] = kSoa ? Number(kSoa.contentX[b]) || 0 : 0;
      soa.contentY[slot] = kSoa ? Number(kSoa.contentY[b]) || 0 : 0;
      soa.contentW[slot] = cw;
      soa.contentH[slot] = ch;
      soa.baselineY[slot] = kSoa ? Number(kSoa.baselineY[b]) || 0 : 0;
      soa.lineCount[slot] = kSoa ? Number(kSoa.lineCount[b]) || 0 : 0;
      soa.flagsPerBox[slot] = kSoa && kSoa.flags ? Number(kSoa.flags[b]) || 0 : 0;
      soa.nodeKeys[slot] = key !== undefined ? key : ordered[localIdx];
      const rawBase = slot * 12;
      soa.raw[rawBase] = id;
      soa.raw[rawBase + 1] = x;
      soa.raw[rawBase + 2] = y;
      soa.raw[rawBase + 3] = w;
      soa.raw[rawBase + 4] = h;
      soa.raw[rawBase + 5] = cx;
      soa.raw[rawBase + 6] = cy;
      soa.raw[rawBase + 7] = cw;
      soa.raw[rawBase + 8] = ch;
      soa.raw[rawBase + 9] = soa.baselineY[slot];
      soa.raw[rawBase + 10] = soa.flagsPerBox[slot];
      soa.raw[rawBase + 11] = soa.lineCount[slot];
    }

    // Assign slot entries for remaining nodeIds so full-snapshot consumers never read stale ids.
    for (let slot = 0; slot < entry.nodeIds.length; slot += 1) {
      if (soa.boxIds[slot] === 0) {
        soa.boxIds[slot] = entry.nodeIds[slot] >>> 0;
        soa.nodeIds[slot] = entry.nodeIds[slot] >>> 0;
        soa.boxDirtyStamp[slot] = soa.frameStamp;
        if (soa.nodeKeys[slot] === undefined) soa.nodeKeys[slot] = ordered[slot];
      }
    }

    soa.removedCount = 0;
    if (!isFullKind) {
      for (const idx of removedLocalIndices) {
        if (idx >= 0 && idx < entry.nodeIds.length && soa.removedCount < soa.removedIds.length) {
          soa.removedIds[soa.removedCount++] = entry.nodeIds[idx];
        }
      }
    }

    return soa;
  }

  function rebuildEntryIndexMaps(entry, model, preferredNodeIds = null) {
    const ordered = (model.orderedKeys || model.order).slice();
    const nextNodeIds = [];
    const nextKeyToId = new Map();
    for (let i = 0; i < ordered.length; i += 1) {
      const key = ordered[i];
      let id = preferredNodeIds && preferredNodeIds[i] !== undefined ? preferredNodeIds[i] : undefined;
      if (id === undefined) id = entry.keyToNodeId.get(key);
      if (id === undefined) {
        id = entry.nextLocalNodeId++;
        while (nextNodeIds.includes(id)) id = entry.nextLocalNodeId++;
      }
      nextKeyToId.set(key, id);
      nextNodeIds.push(id);
    }
    entry.orderedKeys = ordered;
    entry.keyToNodeId = nextKeyToId;
    entry.nodeIds = nextNodeIds;
    entry.nodeCount = nextNodeIds.length;
    entry.geometryTable.nodeIds = nextNodeIds.slice();
    entry.geometryTable.localIndicesByKernelId = new Map(nextNodeIds.map((id, idx) => [id, idx]));
    entry.kernelToLocal = new Map(nextNodeIds.map((id, idx) => [id, idx]));
    entry.localToKernel = new Map(nextNodeIds.map((id, idx) => [idx, id]));
    entry.nodeIdMapping = entry.localToKernel;
    entry.nodeBaseId = nextNodeIds.length > 0 ? nextNodeIds[0] : null;
  }

  function refreshEntryNodeListFromModel(entry, model) {
    if (!entry.keyToNodeId) entry.keyToNodeId = new Map();
    const ordered = (model.orderedKeys || model.order).slice();
    const nextNodeIds = [];
    const nextKeyToId = new Map();
    for (const key of ordered) {
      let id;
      if (model._lk2Mode && model.idByKey && model.idByKey.get(key) !== undefined) {
        id = model.idByKey.get(key);
      } else {
        id = entry.keyToNodeId.get(key);
        if (id === undefined) id = entry.nextLocalNodeId++;
      }
      entry.nextLocalNodeId = Math.max(entry.nextLocalNodeId, id + 1);
      nextKeyToId.set(key, id);
      nextNodeIds.push(id);
    }
    entry.orderedKeys = ordered;
    entry.keyToNodeId = nextKeyToId;
    entry.nodeIds = nextNodeIds;
    entry.nodeCount = nextNodeIds.length;
    entry.geometryTable.nodeIds = nextNodeIds.slice();
    entry.geometryTable.localIndicesByKernelId = new Map(nextNodeIds.map((id, i) => [id, i]));
    entry.kernelToLocal = new Map(nextNodeIds.map((id, i) => [id, i]));
    entry.localToKernel = new Map(nextNodeIds.map((id, i) => [i, id]));
    entry.nodeIdMapping = entry.localToKernel;
    entry.nodeBaseId = nextNodeIds.length > 0 ? nextNodeIds[0] : null;
  }

  function syncEntryGeometry(entry, soa, isFullKind) {
    const n4 = Math.max(4, entry.nodeIds.length * 4);
    if (entry.geometryTable.localRects.length < n4) {
      entry.geometryTable.localRects = new Float32Array(n4);
      entry.geometryTable.relativeRects = new Float32Array(n4);
      entry.geometryTable.screenRects = new Float32Array(n4);
    }
    syncGeometryTableFromSoA(entry.geometryTable, soa, {
      kind: isFullKind ? 'full' : 'delta',
      fullSnapshot: isFullKind,
      nodeIds: entry.nodeIds,
      originX: entry.originX,
      originY: entry.originY,
      scrollX: entry.scrollX,
      scrollY: entry.scrollY,
      transforms: entry.transforms,
    });
    if (entry.schedulerRecord) {
      const rel = new Float32Array(entry.geometryTable.relativeRects);
      entry.schedulerRecord.relativeRects = rel;
      entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
      if (!entry.schedulerRecord.absoluteRects || entry.schedulerRecord.absoluteRects.length !== rel.length) {
        entry.schedulerRecord.absoluteRects = new Float32Array(rel.length);
      }
      entry.schedulerRecord.hasLayoutBaseline = true;
      entry.schedulerRecord.g0Valid = true;
      writeSchedulerAbsolute(entry);
    }
    bridge.syncGeometryStore(entry);
    if (bridge.geometryStore) {
      bridge.geometryStore.register(entry.instanceId, {
        nodeIds: entry.nodeIds,
        table: entry.geometryTable,
        transforms: entry.transforms,
        record: entry.schedulerRecord || undefined,
      });
    }
  }

  function baseResultFields(entry, deltaSteps = 0, fullSteps = 0) {
    const info = sessionInfoSafe(session, entry.treeKey);
    return {
      treeKey: entry.treeKey,
      instanceId: entry.instanceId,
      sessionId: info && info.sessionId !== undefined ? info.sessionId : entry.sessionId,
      kernelDeltaCalls: metrics.kernelDeltaCalls,
      kernelFullCalls: metrics.kernelFullCalls,
      fullFallbacks: metrics.fullFallbacks,
      deltaCallsThisOp: deltaSteps,
      fullCallsThisOp: fullSteps,
    };
  }

  function geometryArrays(entry) {
    return {
      rects: new Float32Array(entry.geometryTable.relativeRects),
      relativeRects: new Float32Array(entry.geometryTable.relativeRects),
      screenRects: new Float32Array(entry.geometryTable.screenRects),
    };
  }

  function runKernelFull(entry, model, viewport, cause, isFallback, options2 = {}) {
    metrics.localFullCalls += 1;
    if (isFallback) metrics.fullFallbacks += 1;
    const vp = normalizeViewportInput(viewport || model.viewport || entry.viewport, entry.viewport);
    model.viewport = vp;
    const descriptor = serializeModelToDescriptor(model, { viewport: vp });

    const stats0 = getSessionStatsSafe(session);
    const full0 = stats0 ? stats0.fullCount : 0;
    const delta0 = stats0 ? stats0.deltaCount : 0;

    let res = null;
    let error = null;
    try {
      res = session.mountTree(entry.treeKey, descriptor);
    } catch (err) {
      error = err;
    }

    const stats1 = getSessionStatsSafe(session);
    const fullMade = stats1 ? Math.max(0, stats1.fullCount - full0) : (error ? 0 : 1);
    const deltaMade = stats1 ? Math.max(0, stats1.deltaCount - delta0) : 0;
    metrics.kernelFullCalls += fullMade;
    metrics.kernelDeltaCalls += deltaMade;
    metrics.deltaKernelCalls = metrics.kernelDeltaCalls;

    const status = error
      ? (error.status !== undefined ? error.status : (error.code === 'PROTOCOL_ERROR' ? 2 : 1))
      : (res && res.status !== undefined ? res.status : 0);
    const info = sessionInfoSafe(session, entry.treeKey);
    const live = info && typeof info.live === 'boolean' ? info.live : status === AUDIT_STATUS_OK;
    const ok = !error && status === AUDIT_STATUS_OK && live;

    if (ok) {
      if (info && info.sessionId !== undefined) entry.sessionId = info.sessionId;
      const prevModel = entry.model;
      entry.committedModel = cloneModel(model);
      entry.model = cloneModel(model);
      entry.pendingModel = null;
      entry._stagedNextModel = null;
      entry.committedViewport = vp;
      entry.viewport = vp;
      entry.needsFullPending = false;
      entry.faulted = false;
      entry.lastFullError = null;
      entry.lastFullCause = cause;

      refreshEntryNodeListFromModel(entry, model);
      if (!isFallback) metrics.attachFullCalls += 1;

      const soa = buildBridgeSoaFromKernel(entry, res, true);
      syncEntryGeometry(entry, soa, true);
      const base = baseResultFields(entry, deltaMade, fullMade);
      return {
        ...base,
        ok: true,
        status: 0,
        kind: 'full',
        full: true,
        delta: false,
        fullSnapshot: true,
        fallback: Boolean(isFallback),
        healed: Boolean(isFallback),
        resyncRecovered: Boolean(isFallback),
        needsFull: false,
        cause,
        reason: cause,
        kernelSteps: fullMade + deltaMade || 1,
        boxCount: soa.boxCount,
        nodeCount: entry.nodeIds.length,
        nodeIds: entry.nodeIds.slice(),
        soa,
        boxesSoA: soa,
        kernelSoA: res ? res.boxesSoA : undefined,
        response: res || undefined,
        previousModel: prevModel || null,
        ...geometryArrays(entry),
      };
    }

    metrics.fullFailures += 1;
    entry.needsFullPending = true;
    entry.g0Valid = false;
    entry.model = cloneModel(model);
    entry.pendingModel = cloneModel(model);
    if (entry.schedulerRecord) entry.schedulerRecord.g0Valid = false;

    const lastErr = error || new Error(`own-l2 bridge: mountTree full failed with status=${status} on treeKey ${String(entry.treeKey)}`);
    if (!lastErr.code) lastErr.code = status === AUDIT_STATUS_PROTOCOL_ERROR ? 'PROTOCOL_ERROR' : 'RESYNC';
    lastErr.status = status;
    entry.lastFullError = lastErr;
    entry.lastFallbackReason = cause;

    const soa = entry.soa || createBridgeSoa(64);
    const failResult = {
      ...baseResultFields(entry, deltaMade, fullMade),
      ok: false,
      status: status || 1,
      kind: 'full',
      full: true,
      delta: false,
      fullSnapshot: false,
      fallback: true,
      failed: true,
      healed: false,
      needsFull: true,
      fallbackFailed: true,
      code: lastErr.code,
      message: lastErr.message || String(lastErr),
      error: lastErr,
      cause,
      reason: cause,
      kernelSteps: fullMade + deltaMade,
      boxCount: soa.boxCount || 0,
      soa,
      boxesSoA: null,
      response: res || undefined,
      ...geometryArrays(entry),
    };
    if (onFallback) {
      try { onFallback(entry.instanceId, cause, failResult, entry); } catch {}
    }
    if (strictErrors && !options2.suppressThrow) throw lastErr;
    return failResult;
  }

  function isSessionAwaitingFull(entry) {
    if (!sessionHasTreeSafe(session, entry.treeKey)) return true;
    const info = sessionInfoSafe(session, entry.treeKey);
    if (info && info.live === false) return true;
    return false;
  }

  function notifyFallback(entry, reason, res) {
    if (!onFallback) return;
    try { onFallback(entry.instanceId, reason, res, entry); } catch {}
  }

  function runDeltaWithSelfHeal(entry, kernelPatch, nextModel, viewport, meta = {}) {
    const vp = normalizeViewportInput(viewport || nextModel.viewport || entry.viewport, entry.viewport);
    nextModel.viewport = vp;

    if (meta.forceFull || isSessionAwaitingFull(entry)) {
      const cause = meta.cause || (isSessionAwaitingFull(entry) ? 'session-awaiting-full' : (meta.reason || 'force-full'));
      entry.pendingModel = cloneModel(nextModel);
      const fullRes = runKernelFull(entry, nextModel, vp, cause, true);
      if (fullRes.ok) notifyFallback(entry, cause, fullRes);
      return fullRes;
    }

    const stats0 = getSessionStatsSafe(session);
    const delta0 = stats0 ? stats0.deltaCount : 0;
    const full0 = stats0 ? stats0.fullCount : 0;

    let res = null;
    let error = null;
    try {
      res = session.updateDelta(entry.treeKey, kernelPatch, { autoResync: false });
    } catch (err) {
      error = err;
    }

    const stats1 = getSessionStatsSafe(session);
    const deltaMade = stats1 ? Math.max(0, stats1.deltaCount - delta0) : (res || error ? 1 : 0);
    const fullMade1 = stats1 ? Math.max(0, stats1.fullCount - full0) : (res && res.kind === 'full' ? 1 : 0);
    metrics.kernelDeltaCalls += deltaMade;
    metrics.kernelFullCalls += fullMade1;
    metrics.deltaKernelCalls = metrics.kernelDeltaCalls;

    const status1 = error
      ? (error.status !== undefined ? error.status : (error.code === 'PROTOCOL_ERROR' ? 2 : (error.code === 'RESYNC' ? 1 : 1)))
      : (res && res.status !== undefined ? res.status : 0);
    const needsFull1 = Boolean(res && (res.needsFull === true || res.needFull === true || res.needs_full === true));
    const infoAfter = sessionInfoSafe(session, entry.treeKey);
    const liveAfter = !infoAfter || infoAfter.live !== false;

    const deltaOk = !error && status1 === AUDIT_STATUS_OK && !needsFull1 && liveAfter;

    if (deltaOk) {
      refreshEntryNodeListFromModel(entry, nextModel);
      entry.committedModel = cloneModel(nextModel);
      entry.model = cloneModel(nextModel);
      entry.pendingModel = null;
      entry._stagedNextModel = null;
      entry.committedViewport = vp;
      entry.viewport = vp;
      entry.needsFullPending = false;
      metrics.deltaApplied += 1;
      const kind = res && res.kind === 'full' ? 'full' : 'delta';
      const soa = buildBridgeSoaFromKernel(entry, res, kind === 'full');
      syncEntryGeometry(entry, soa, kind === 'full');
      return {
        ...baseResultFields(entry, deltaMade, fullMade1),
        ok: true,
        status: 0,
        kind,
        delta: kind === 'delta',
        full: kind === 'full',
        fullSnapshot: kind === 'full',
        fallback: false,
        healed: Boolean(res && res.resyncRecovered) || kind === 'full',
        resyncRecovered: Boolean(res && res.resyncRecovered),
        needsFull: false,
        kernelSteps: deltaMade + fullMade1 || 1,
        boxCount: soa.boxCount,
        nodeCount: entry.nodeIds.length,
        nodeIds: entry.nodeIds.slice(),
        soa,
        boxesSoA: soa,
        kernelSoA: res ? res.boxesSoA : undefined,
        response: res || undefined,
        ...geometryArrays(entry),
      };
    }

    if (status1 === AUDIT_STATUS_RESYNC || status1 === AUDIT_STATUS_PROTOCOL_ERROR || needsFull1) metrics.resyncCount += 1;
    entry.model = cloneModel(nextModel);
    entry.pendingModel = cloneModel(nextModel);
    entry.needsFullPending = true;

    const cause = meta.cause || `delta-${meta.reason || 'bridge-delta'}-failed:${error ? (error.code || status1) : (needsFull1 ? 'needsFull' : status1)}`;
    const fullRes = runKernelFull(entry, nextModel, vp, cause, true);
    if (fullRes.ok) {
      metrics.resyncRecoveredCount += 1;
      fullRes.resyncRecovered = Boolean(status1 === AUDIT_STATUS_RESYNC || needsFull1 || meta.reason === 'session-awaiting-full' || isSessionAwaitingFull(entry));
      fullRes.healed = true;
      fullRes.fallback = true;
      fullRes.fullSnapshot = true;
      fullRes.failedDeltaStatus = status1;
      fullRes.failedDeltaError = error || undefined;
      fullRes.failedDeltaResponse = res || undefined;
      fullRes.kernelSteps = (fullRes.kernelSteps || 1) + deltaMade + fullMade1;
      fullRes.kernelDeltaCalls = metrics.kernelDeltaCalls;
      fullRes.kernelFullCalls = metrics.kernelFullCalls;
      fullRes.fullFallbacks = metrics.fullFallbacks;
      fullRes.attempts = [{ kind: 'delta', status: status1 }, { kind: 'full', status: 0 }];
      notifyFallback(entry, cause, fullRes);
      return fullRes;
    }

    fullRes.deltaAttempts = 1;
    fullRes.failedDeltaStatus = status1;
    fullRes.failedDeltaError = error || undefined;
    fullRes.failedDeltaResponse = res || undefined;
    fullRes.kernelSteps = (fullRes.kernelSteps || 0) + deltaMade + fullMade1;
    return fullRes;
  }

  function runBridgeUpdate(entry, input, options2 = {}) {
    metrics.deltaRequests += 1;
    const prevModel = entry.model || entry.computedModel || entry.committedModel;
    if (!prevModel) {
      return {
        ...baseResultFields(entry, 0, 0),
        ok: false, status: 1, kind: 'full', needsFull: true, fallback: true, failed: true, code: 'NO_BASELINE',
        kernelSteps: 0, soa: entry.soa || createBridgeSoa(64), boxesSoA: null, ...geometryArrays(entry),
      };
    }

    const vp = normalizeViewportInput(options2.viewport || prevModel.viewport || entry.viewport, prevModel.viewport);
    const sharedOpts = {
      rootPx: entry.rootPx,
      metricsRev: getMetricsRev(),
      fontMetricsProvider,
      viewport: vp,
      slotDefs: entry.slotDefs || [],
      instance: options2.instance || entry.handle || entry.instance || null,
      slotValues: options2.slotValues || entry.slotValues || undefined,
      stylesMap: entry.lk2Styles,
      textsMap: entry.lk2Texts,
    };

    let nextModel;
    let forceFull = Boolean(options2.forceFull);
    let nonLayoutOnly = false;
    let explicitChangedKeys = null;
    let removedKeys = null;
    let needsFullReason = options2.needsFullReason || null;
    let explicitInvalidate = Boolean(options2.invalidate);
    let directKernelPatch = options2._precomputed ? options2._precomputed.kernelPatch : null;

    if (options2._precomputed) {
      nextModel = options2._precomputed.nextModel;
      explicitChangedKeys = options2._precomputed.changedKeys || null;
      removedKeys = options2._precomputed.removedKeys || null;
      nonLayoutOnly = Boolean(options2._precomputed.nonLayoutOnly);
      forceFull = forceFull || Boolean(options2._precomputed.forceFull);
      if (options2._precomputed.needsFullReason) needsFullReason = options2._precomputed.needsFullReason;
      if (options2._precomputed.kernelPatch) {
        const kPatch = options2._precomputed.kernelPatch;
        const res = runDeltaWithSelfHeal(entry, kPatch, nextModel, vp, { reason: options2.reason || 'bridge-delta', cause: options2.cause });
        return res;
      }
    }

    const directChange = isPlainObject(input) ? extractDirectNodeChange(input, { model: prevModel, defaultLocalIndex: options2.defaultLocalIndex !== undefined ? options2.defaultLocalIndex : 0 }) : null;
    if (directChange) {
      input = { nodes: [Object.assign({}, directChange.targetRef, directChange.style ? { style: directChange.style } : {}, directChange.text !== undefined ? { text: directChange.text } : {}, directChange.advances !== undefined ? { advances: directChange.advances } : {})] };
    }

    const inputIsLk2Ops = (Array.isArray(input) && isLk2OpsList(input))
      || (isPlainObject(input) && Array.isArray(input.ops) && isLk2OpsList(input.ops));

    if (options2.ops !== undefined && options2._inputConsumed !== true && input === null) {
      input = { ops: options2.ops, ...(options2.viewport ? { viewport: options2.viewport } : {}) };
    }

    if (input === null || input === undefined) {
      entry.model = cloneModel(prevModel);
      entry.committedModel = cloneModel(prevModel);
      return makeReusedResult(entry, 'noop');
    }

    if (inputIsLk2Ops) {
      const opsList = Array.isArray(input) ? input : input.ops;
      const r = applyLk2OpsToModel(prevModel, opsList, sharedOpts);
      nextModel = r.model;
      if (!Array.isArray(input) && input.viewport) nextModel.viewport = normalizeViewportInput(input.viewport, nextModel.viewport);
      forceFull = forceFull || r.forceFull;
      nonLayoutOnly = r.nonLayoutOnly;
      if (opsList.some((o) => (typeof o.op === 'number' ? o.op : null) === LK2_OPCODES.SET_VIEWPORT)) nonLayoutOnly = false;
      explicitChangedKeys = r.changedKeys;
      removedKeys = r.removedKeys;
      entry.lk2Styles = r.lk2Styles;
      entry.lk2Texts = r.lk2Texts;
      if (r.kernelPatch) directKernelPatch = r.kernelPatch;
      if (opsList.some((o) => (typeof o.op === 'number' ? o.op : (String(o.op || '').toLowerCase() === 'invalidate' ? LK2_OPCODES.INVALIDATE : 0))) === LK2_OPCODES.INVALIDATE) {
        explicitInvalidate = true;
      }
    } else if (isAuditPatchShape(input)) {
      if (input.descriptor && (input.forceFull || input.full || input.needsFull)) {
        nextModel = buildModelFromInput(input.descriptor, { ...sharedOpts, viewport: input.viewport || prevModel.viewport });
        forceFull = true;
        needsFullReason = needsFullReason || input.reason || 'descriptor-full';
      } else if (input.full && isPlainObject(input.full)) {
        nextModel = buildModelFromInput(input.full, { ...sharedOpts, viewport: input.viewport || prevModel.viewport });
        forceFull = true;
        needsFullReason = needsFullReason || input.reason || 'full-snapshot';
      } else if (input.forceFull && !input.nodes && !input.ops && !input.remove) {
        nextModel = cloneModel(prevModel);
        nextModel.viewport = vp;
        forceFull = true;
        needsFullReason = needsFullReason || input.reason || options2.reason || 'force-full';
      } else {
        const r = applyRawPatchToModel(prevModel, input, sharedOpts);
        nextModel = r.model;
        forceFull = forceFull || r.forceFull;
        nonLayoutOnly = r.nonLayoutOnly;
        if (r.lk2Styles) entry.lk2Styles = r.lk2Styles;
        if (r.lk2Texts) entry.lk2Texts = r.lk2Texts;
        explicitChangedKeys = r.changedKeys;
        removedKeys = r.removedKeys;
        if (input.needsFull) {
          forceFull = true;
          needsFullReason = needsFullReason || input.reason || 'patch-needs-full';
        }
        if (!input.nodes && !input.remove && input.style && !isOnlyLayoutKeys(input.style)) {
          nonLayoutOnly = true;
        }
      }
      if (input.invalidate) explicitInvalidate = true;
    } else {
      const slotsInput = options2.changedSlots !== undefined ? options2.changedSlots
        : (isPlainObject(input) && input.changedSlots !== undefined ? input.changedSlots
          : (isPlainObject(input) && input.slots !== undefined ? input.slots
            : (isPlainObject(input) && input.stylePatches !== undefined ? input.stylePatches : input)));

      const unwrapped = isPlainObject(slotsInput) && Array.isArray(slotsInput.changedSlots) ? slotsInput.changedSlots : slotsInput;
      const r = applySlotChangesToModel(prevModel, unwrapped, {
        ...sharedOpts,
        instance: sharedOpts.instance,
        slotValues: sharedOpts.slotValues,
      });
      nextModel = r.model;
      if (r.needsFull) {
        forceFull = true;
        needsFullReason = r.reason || 'slot-change-needs-full';
      }
      nonLayoutOnly = r.nonLayoutOnly && !options2.forceLayout;
      explicitChangedKeys = r.changedKeys;
      if (Array.isArray(unwrapped)) commitSlotValues(entry, unwrapped);
      else if (isPlainObject(unwrapped)) {
        for (const item of r.changedKeys || []) void item;
      }
    }

    nextModel.viewport = nextModel.viewport || vp;
    entry.pendingModel = cloneModel(nextModel);

    const kernelBaseModel = entry.committedModel || prevModel;
    const effectiveChangedKeys = kernelBaseModel === prevModel ? explicitChangedKeys : null;
    const diff = directKernelPatch
      ? { patch: directKernelPatch, hasOps: Object.keys(directKernelPatch).length > 0 }
      : buildAuditDeltaPatch(kernelBaseModel, nextModel, effectiveChangedKeys, removedKeys, { viewport: nextModel.viewport });
    if (nonLayoutOnly && !forceFull && !options2.forceLayout && diff.hasOps && !explicitInvalidate) {
      // Pure paint-only property changes: update retained model locally without kernel steps.
      entry.model = cloneModel(nextModel);
      entry.committedModel = cloneModel(nextModel);
      entry.pendingModel = null;
      metrics.skippedKernelCount += 1;
      return makeReusedResult(entry, 'paint-only-non-layout');
    }

    if (forceFull) {
      const cause = needsFullReason || options2.reason || 'bridge-needs-full';
      const fullRes = runKernelFull(entry, nextModel, nextModel.viewport, cause, true);
      if (fullRes.ok) notifyFallback(entry, cause, fullRes);
      return fullRes;
    }

    if (!diff.hasOps && !explicitInvalidate) {
      entry.model = cloneModel(nextModel);
      if (entry.committedModel) entry.committedModel = cloneModel(nextModel);
      entry.pendingModel = null;
      metrics.skippedKernelCount += 1;
      return makeReusedResult(entry, 'no-effective-delta');
    }

    const kernelPatch = directKernelPatch ? diff.patch : Object.assign({}, diff.patch);
    if (explicitInvalidate) {
      const ordered = nextModel.orderedKeys || nextModel.order;
      const targetKeys = explicitChangedKeys && explicitChangedKeys.length > 0 ? explicitChangedKeys : (ordered.length > 0 ? [ordered[0]] : []);
      if (targetKeys.length > 0) {
        kernelPatch.ops = targetKeys.map((k) => ({ op: 'invalidate', key: k }));
      }
    }

    return runDeltaWithSelfHeal(entry, kernelPatch, nextModel, nextModel.viewport, {
      reason: options2.reason || 'bridge-delta',
      cause: options2.cause,
    });
  }

  function makeReusedResult(entry, reason) {
    const soa = entry.soa || createBridgeSoa(64);
    return {
      ...baseResultFields(entry, 0, 0),
      ok: true,
      status: 0,
      kind: 'reused',
      delta: false,
      full: false,
      fullSnapshot: false,
      reused: true,
      skippedKernel: true,
      fallback: false,
      needsFull: false,
      reason,
      kernelSteps: 0,
      boxCount: soa.boxCount || 0,
      nodeCount: entry.nodeIds.length,
      nodeIds: entry.nodeIds.slice(),
      soa,
      boxesSoA: soa,
      ...geometryArrays(entry),
    };
  }

  function commitSlotValues(entry, changedSlots) {
    if (!entry.slotValues) entry.slotValues = {};
    for (const item of changedSlots) {
      if (!item || typeof item !== 'object') continue;
      const name = item.name || item.slotName;
      if (!name) continue;
      if ('value' in item && item.value !== undefined) entry.slotValues[name] = item.value;
      else if ('newValue' in item) entry.slotValues[name] = item.newValue;
    }
  }

  function ensureRegisteredInScheduler(entry, spec = {}, schedulerArg = null) {
    const scheduler = schedulerArg || bridge.scheduler;
    if (!scheduler) return null;
    bridge.scheduler = scheduler;
    if (scheduler.records && scheduler.records.has(entry.instanceId)) {
      entry.schedulerRecord = scheduler.records.get(entry.instanceId);
      entry.schedulerRecord.treeKey = entry.treeKey;
      entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
      writeSchedulerAbsolute(entry);
      return entry.schedulerRecord;
    }
    const record = scheduler.registerInstance({
      instanceId: entry.instanceId,
      templateId: entry.templateId,
      relativeRects: new Float32Array(entry.geometryTable.relativeRects),
      nodeIds: entry.nodeIds.slice(),
      originX: entry.originX,
      originY: entry.originY,
      cbW: spec.cbW !== undefined ? Number(spec.cbW) : entry.cbW,
      cbH: spec.cbH !== undefined ? Number(spec.cbH) : entry.cbH,
      metricsRev: getMetricsRev(),
      rootPx: entry.rootPx,
      treeKey: entry.treeKey,
      boxCoordSpace: 'component-relative',
      hasLayoutBaseline: true,
      g0Valid: true,
      dependsOnViewport: spec.dependsOnViewport !== undefined ? Boolean(spec.dependsOnViewport) : false,
      dependsOnRootPx: spec.dependsOnRootPx !== undefined ? Boolean(spec.dependsOnRootPx) : false,
      dependsOnAdvances: spec.dependsOnAdvances !== undefined ? Boolean(spec.dependsOnAdvances) : false,
      dependsOnMetricsRev: spec.dependsOnMetricsRev !== undefined ? Boolean(spec.dependsOnMetricsRev) : false,
      supportsLocalLayout: spec.supportsLocalLayout !== undefined ? Boolean(spec.supportsLocalLayout) : true,
      buildDeltaFn: (rec, info) => bridge.schedulerBuildDeltaFn(rec, info),
      buildFullFn: (rec, info) => bridge.schedulerBuildFullFn(rec, info),
      ...(spec.schedulerSpec || {}),
    });
    record.treeKey = entry.treeKey;
    record.nodeIds = entry.nodeIds.slice();
    entry.schedulerRecord = record;
    writeSchedulerAbsolute(entry);
    if (bridge.geometryStore) {
      bridge.geometryStore.register(entry.instanceId, {
        nodeIds: entry.nodeIds,
        table: entry.geometryTable,
        transforms: entry.transforms,
        record,
      });
    }
    return record;
  }

  const bridge = {
    kind: 'own-kernel-layout-bridge',
    session,
    auditSession: session,
    registry: opts.registry || null,
    fontMetricsProvider,
    instances,
    instanceById: instances,
    geometryStore: null,
    scheduler: opts.scheduler || null,
    now: nowFn,
    metrics,
    LK2_OPCODES,
    AUDIT_STATUS_OK,
    AUDIT_STATUS_RESYNC,
    AUDIT_STATUS_PROTOCOL_ERROR,
    get kernelDeltaCalls() { return metrics.kernelDeltaCalls; },
    get kernelFullCalls() { return metrics.kernelFullCalls; },

    resolveInstanceKey(ref) {
      const entry = resolveEntry(ref);
      return entry ? entry.instanceId : undefined;
    },

    getTreeKey(instanceId) {
      const entry = resolveEntry(instanceId);
      return entry ? entry.treeKey : undefined;
    },

    resolveTemplatePlan(templateRef) {
      return buildTemplatePlan(templateToBuildInput(resolveTemplateInput(templateRef)));
    },

    mount(instanceIdOrSpec, templateRef, mountOptions = {}) {
      let spec = {};
      if (isPlainObject(instanceIdOrSpec)) {
        spec = { ...instanceIdOrSpec };
        if (templateRef !== undefined && templateRef !== null) {
          if (isPlainObject(templateRef) || Array.isArray(templateRef)) spec.template = templateRef;
          else if (typeof templateRef === 'string' && spec.templateId === undefined) spec.templateId = templateRef;
        }
        if (isPlainObject(mountOptions)) spec = { ...spec, ...mountOptions };
      } else {
        spec = { ...(isPlainObject(mountOptions) ? mountOptions : {}), instanceId: instanceIdOrSpec };
        if (templateRef !== undefined && templateRef !== null) {
          if (isPlainObject(templateRef) || Array.isArray(templateRef)) {
            if (isPlainObject(templateRef) && !templateRef.tag && !templateRef.tagName && !templateRef.nodes && !templateRef.skeleton && !templateRef.root && !templateRef.tree && !templateRef.children && (templateRef.treeKey || templateRef.originX !== undefined || templateRef.viewport)) {
              spec = { ...templateRef, ...spec };
            } else {
              spec.template = templateRef;
            }
          } else {
            spec.templateId = templateRef;
          }
        }
      }

      const instanceId = spec.instanceId !== undefined ? spec.instanceId : (spec.id !== undefined ? spec.id : spec.key);
      if (instanceId === undefined || instanceId === null) throw new TypeError('own-l2 bridge.mount: instanceId is required');
      if (instances.has(instanceId) && !instances.get(instanceId).detached) {
        if (spec.remount === true || spec.allowReplace === true) bridge.detach(instanceId);
        else {
          const existing = instances.get(instanceId);
          return {
            ...existing.lastMountSummary,
            reused: true,
            kind: 'reused',
            ok: true,
            instanceId,
            treeKey: existing.treeKey,
            sessionId: existing.sessionId,
          };
        }
      }

      metrics.mountCalls += 1;
      const templateInput = resolveTemplateInput(
        spec.descriptor || spec.model || spec.template || spec.templateDescriptor || spec.skeleton || spec.templateId || null,
      );
      const buildInput = templateToBuildInput(templateInput);
      const rootPx = spec.rootPx !== undefined ? Number(spec.rootPx) : defaultRootPx;
      const vp = normalizeViewportInput(spec.viewport || opts.viewport || defaultViewport, defaultViewport);
      const originObj = isPlainObject(spec.origin) ? spec.origin : {};
      const originX = Number(spec.originX !== undefined ? spec.originX : (originObj.x ?? 0));
      const originY = Number(spec.originY !== undefined ? spec.originY : (originObj.y ?? 0));
      const initialCount = Math.max(1, countInputNodes(buildInput));
      const slotDefs = getSlotDefsFor(templateInput && typeof templateInput === 'object' ? templateInput : null, spec.slots);

      const entry = {
        instanceId,
        templateId: spec.templateId !== undefined ? spec.templateId : (buildInput && buildInput.templateId) || (buildInput && buildInput.id),
        template: spec.template || spec.templateDescriptor || (templateInput && typeof templateInput === 'object' ? templateInput : null),
        templateInput: buildInput,
        slotDefs,
        slotValues: Object.assign({}, spec.slotValues || spec.initialSlotValues || {}),
        handle: spec.handle || (spec.instance && spec.instance.store ? spec.instance : null),
        instance: spec.instance || null,
        rootPx: Number.isFinite(rootPx) && rootPx > 0 ? rootPx : 16,
        treeKey: null,
        preferredTreeKey: spec.treeKey !== undefined ? spec.treeKey : spec.preferredTreeKey,
        sessionId: null,
        model: null,
        committedModel: null,
        pendingModel: null,
        _stagedNextModel: null,
        _stagedKernelPatch: null,
        orderedKeys: [],
        nodeIds: spec.nodeIds ? Array.from(spec.nodeIds) : [],
        keyToNodeId: new Map(),
        nextLocalNodeId: 1,
        localToKernel: new Map(),
        kernelToLocal: new Map(),
        nodeIdMapping: new Map(),
        nodeBaseId: null,
        soa: null,
        viewport: vp,
        committedViewport: vp,
        originX: Number.isFinite(originX) ? Math.fround(originX) : 0,
        originY: Number.isFinite(originY) ? Math.fround(originY) : 0,
        scrollX: Math.fround(Number(spec.scrollX ?? originObj.scrollX ?? 0) || 0),
        scrollY: Math.fround(Number(spec.scrollY ?? originObj.scrollY ?? 0) || 0),
        cbW: spec.cbW !== undefined ? Number(spec.cbW) : vp.width,
        cbH: spec.cbH !== undefined ? Number(spec.cbH) : vp.height,
        transforms: spec.transforms || null,
        schedulerRecord: null,
        detached: false,
        needsFullPending: false,
        geometryTable: {
          nodeIds: [],
          localIndicesByKernelId: new Map(),
          localRects: new Float32Array(initialCount * 4),
          relativeRects: new Float32Array(initialCount * 4),
          screenRects: new Float32Array(initialCount * 4),
          originX: Number.isFinite(originX) ? Math.fround(originX) : 0,
          originY: Number.isFinite(originY) ? Math.fround(originY) : 0,
          scrollX: Math.fround(Number(spec.scrollX ?? originObj.scrollX ?? 0) || 0),
          scrollY: Math.fround(Number(spec.scrollY ?? originObj.scrollY ?? 0) || 0),
          transformMode: 'none',
          nonAxisAlignedNodes: [],
          frameStamp: 0,
        },
      };
      entry.nextLocalNodeId = entry.nodeIds.length > 0
        ? (entry.nodeIds.reduce((m, v) => Math.max(m, Number(v) || 0), 0) + 1)
        : 1;
      if (spec.nodeIds && spec.nodeIds.length > 0) entry.preferredInitialNodeIds = Array.from(spec.nodeIds);

      instances.set(instanceId, entry);
      const weakToken = typeof entry.treeKey === 'object' && entry.treeKey !== null ? entry.treeKey : {};
      treeKeyTokenByInstance.set(instanceId, weakToken);
      try {
        allocateTreeKey(entry, entry.preferredTreeKey);
        treeBindingWeakMap.set(weakToken, entry);
        treeKeyToInstanceId.set(entry.treeKey, instanceId);

        const sharedOpts = { rootPx: entry.rootPx, metricsRev: getMetricsRev(), fontMetricsProvider, viewport: vp };
        let model = buildModelFromInput(buildInput, sharedOpts);
        if (model.nodes.size === 0) {
          throw new Error(`own-l2 bridge.mount: template/descriptor for '${String(instanceId)}' has zero nodes`);
        }
        const sv = entry.slotValues || {};
        if (Object.keys(sv).length > 0 && slotDefs.length > 0) {
          const explicitItems = Object.entries(sv).map(([name, value]) => ({ name, value, hasExplicitValue: true }));
          const sr = applySlotChangesToModel(model, explicitItems, { ...sharedOpts, slotDefs, slotValues: sv });
          model = sr.model;
        }
        if (isPlainObject(spec.computed)) {
          for (const [k, style] of Object.entries(spec.computed)) {
            if (model.nodes.has(k)) model.nodes.get(k).style = Object.assign({}, model.nodes.get(k).style, style);
          }
        }

        entry.model = cloneModel(model);
        entry.committedModel = cloneModel(model);
        const initIds = entry.preferredInitialNodeIds || (spec.nodeIds && spec.nodeIds.length === model.nodes.size ? spec.nodeIds : null);
        entry.nodeIds = [];
        rebuildEntryIndexMaps(entry, model, initIds);
        if (model._lk2Mode && model.idByKey) {
          entry.keyToNodeId = new Map(entry.orderedKeys.map((k) => [k, model.idByKey.get(k)]));
          entry.nodeIds = entry.orderedKeys.map((k) => model.idByKey.get(k));
          entry.geometryTable.nodeIds = entry.nodeIds.slice();
          entry.geometryTable.localIndicesByKernelId = new Map(entry.nodeIds.map((id, i) => [id, i]));
          entry.localToKernel = new Map(entry.nodeIds.map((id, i) => [i, id]));
          entry.kernelToLocal = new Map(entry.nodeIds.map((id, i) => [id, i]));
          entry.nodeBaseId = entry.nodeIds[0] || null;
        } else if (!initIds) {
          // Fill nodeIds 1..N for clean 1-based mapping by default.
          const ids = Array.from({ length: model.nodes.size }, (_, i) => i + 1);
          entry.keyToNodeId = new Map(entry.orderedKeys.map((k, i) => [k, ids[i]]));
          entry.nodeIds = ids;
          entry.geometryTable.nodeIds = ids.slice();
          entry.geometryTable.localIndicesByKernelId = new Map(ids.map((id, i) => [id, i]));
          entry.localToKernel = new Map(ids.map((id, i) => [i, id]));
          entry.kernelToLocal = new Map(ids.map((id, i) => [id, i]));
          entry.nodeBaseId = ids[0];
        }
        entry.soa = createBridgeSoa(Math.max(64, model.nodes.size + 16));

        const summary = runKernelFull(entry, model, vp, spec.reason || 'mount-initial-full', false, { preserveNodeIds: true });
        summary.fallback = false;
        summary.healed = false;
        summary.resyncRecovered = false;
        entry.lastMountSummary = summary;
        if (!summary.ok && strictErrors) {
          bridge.detach(instanceId);
          throw summary.error || new Error(`own-l2 bridge.mount: initial Full failed for ${String(instanceId)}`);
        }

        if (bridge.scheduler && spec.registerInScheduler !== false) {
          ensureRegisteredInScheduler(entry, spec);
        } else if (bridge.scheduler && bridge.scheduler.records && bridge.scheduler.records.has(instanceId)) {
          entry.schedulerRecord = bridge.scheduler.records.get(instanceId);
          entry.schedulerRecord.nodeIds = entry.nodeIds.slice();
          writeSchedulerAbsolute(entry);
        }

        if (bridge.geometryStore) {
          bridge.geometryStore.register(instanceId, {
            nodeIds: entry.nodeIds,
            table: entry.geometryTable,
            transforms: entry.transforms,
            record: entry.schedulerRecord || undefined,
          });
        }
        bridge.syncGeometryStore(entry);
        return summary;
      } catch (err) {
        bridge.detach(instanceId);
        throw err;
      }
    },

    mountInstance(...args) {
      return bridge.mount(...args);
    },

    attach(instanceOrHandle, templateRef, options2 = {}) {
      if (isRuntimeHandle(instanceOrHandle)) {
        const id = options2.instanceId !== undefined ? options2.instanceId : (instanceOrHandle.instanceId !== undefined ? instanceOrHandle.instanceId : instanceOrHandle.slotId);
        return bridge.mount(id, templateRef, { ...options2, handle: instanceOrHandle, instance: instanceOrHandle });
      }
      return bridge.mount(instanceOrHandle, templateRef, options2);
    },

    attachTemplate(templateOrInstance, instanceOrTemplate, maybeOptions = {}) {
      if (isPlainObject(templateOrInstance) || Array.isArray(templateOrInstance)) {
        return bridge.mount(instanceOrTemplate, templateOrInstance, maybeOptions);
      }
      return bridge.mount(templateOrInstance, instanceOrTemplate, maybeOptions);
    },

    buildDeltaPatch(instanceId, changedSlotsOrPatch = null, options2 = {}) {
      const entry = requireEntry(instanceId);
      const sharedOpts = { rootPx: entry.rootPx, slotDefs: entry.slotDefs || [], metricsRev: getMetricsRev(), instance: entry.handle || entry.instance, slotValues: entry.slotValues };
      const r = (Array.isArray(changedSlotsOrPatch) && isLk2OpsList(changedSlotsOrPatch)) || isAuditPatchShape(changedSlotsOrPatch)
        ? applyRawPatchToModel(entry.model, changedSlotsOrPatch, sharedOpts)
        : applySlotChangesToModel(entry.model, changedSlotsOrPatch, sharedOpts);
      const diff = buildAuditDeltaPatch(entry.model, r.model, r.changedKeys, r.removedKeys);
      return { needsFull: Boolean(r.needsFull || r.forceFull), reason: r.reason || options2.reason, patch: diff.patch, model: r.model, ops: diff.patch };
    },

    applyDelta(instanceId, changedSlots = null, options2 = {}) {
      const entry = requireEntry(instanceId);
      if (options2._precomputed) return runBridgeUpdate(entry, null, options2);
      if (changedSlots === null && options2.ops !== undefined) {
        return runBridgeUpdate(entry, options2.ops, { ...options2, _inputConsumed: true });
      }
      if (options2.changedSlots !== undefined && changedSlots === null) {
        return runBridgeUpdate(entry, options2.changedSlots, options2);
      }
      if (isPlainObject(changedSlots) && changedSlots.changedSlots !== undefined) {
        return runBridgeUpdate(entry, changedSlots.changedSlots, options2);
      }
      if (isFieldPropOps(changedSlots)) {
        if (onlyPaintPropOps(changedSlots) && options2.forceLayout !== true) {
          return makeReusedResult(entry, 'paint-only-non-layout');
        }
        return runBridgeUpdate(entry, fieldPropOpsToSlotItems(changedSlots), options2);
      }
      return runBridgeUpdate(entry, changedSlots, options2);
    },

    updateInstance(instanceId, patchOrChangedSlots = null, options2 = {}) {
      return bridge.applyDelta(instanceId, patchOrChangedSlots, options2);
    },

    update(instanceIdOrTreeKey, patchOrChangedSlots = null, options2 = {}) {
      return bridge.applyDelta(instanceIdOrTreeKey, patchOrChangedSlots, options2);
    },

    updateSlots(instanceId, changedSlots, options2) {
      return bridge.applyDelta(instanceId, changedSlots, options2);
    },

    sendRawDelta(instanceId, opsOrPatch, options2 = {}) {
      return bridge.applyDelta(instanceId, opsOrPatch, options2);
    },

    sendFull(payload, maybePayload) {
      if (typeof payload === 'string' || typeof payload === 'number') {
        const entry = resolveEntry(payload);
        const override = isPlainObject(maybePayload) ? maybePayload : {};
        if (entry) {
          let model;
          const descSrc = override.descriptor || (override.nodes || override.skeleton || override.root || override.tree ? override : null);
          if (descSrc) model = buildModelFromInput(descSrc, { rootPx: entry.rootPx, viewport: override.viewport || entry.viewport, metricsRev: getMetricsRev(), fontMetricsProvider });
          else model = entry.pendingModel || entry._stagedNextModel || entry.model;
          if (override.viewport) model = Object.assign(cloneModel(model), { viewport: normalizeViewportInput(override.viewport, model.viewport) });
          entry.pendingModel = cloneModel(model);
          const res = runKernelFull(entry, model, model.viewport, override.reason || override.cause || 'bridge-sendFull', Boolean(override.fallback || override.isFallback));
          bridge.syncGeometryStore(entry);
          return res;
        }

        const treeKey = payload;
        if (sessionHasTreeSafe(session, treeKey) && !override.nodes && !override.descriptor && !override.skeleton) {
          const info = sessionInfoSafe(session, treeKey);
          const boxCount = session.exports && typeof session.exports.audit_box_count === 'function' ? session.exports.audit_box_count() : 0;
          return {
            ok: true, status: 0, kind: 'reused', reused: true, treeKey, sessionId: info ? info.sessionId : undefined,
            boxCount, soa: null, boxesSoA: null, kernelDeltaCalls: metrics.kernelDeltaCalls, fullFallbacks: metrics.fullFallbacks,
          };
        }
        const model = buildModelFromInput(override.descriptor || override, { viewport: override.viewport || defaultViewport, rootPx: defaultRootPx });
        const tempEntry = makeDirectTreeEntry(treeKey, model);
        if (model._initialLk2Styles) model._lk2Styles = model._initialLk2Styles;
        if (model._initialLk2Texts) model._lk2Texts = model._initialLk2Texts;
        const res = runKernelFull(tempEntry, model, model.viewport, override.reason || 'direct-sendFull', Boolean(override.fallback));
        if (model._initialLk2Styles) tempEntry.model._lk2Styles = model._initialLk2Styles;
        if (model._initialLk2Texts) tempEntry.model._lk2Texts = model._initialLk2Texts;
        tempEntry.soa = res.soa;
        directTreeEntries.set(treeKey, tempEntry);
        return res;
      }

      if (isPlainObject(payload)) {
        const ctx = isPlainObject(maybePayload) ? maybePayload : {};
        const record = ctx.record || (payload.record && payload.relativeRects ? payload : null);
        const entry = (record && record.instanceId !== undefined ? resolveEntry(record.instanceId) : null)
          || (payload.instanceId !== undefined ? resolveEntry(payload.instanceId) : null)
          || (payload.treeKey !== undefined ? resolveEntry(payload.treeKey) : null)
          || (ctx.treeKey !== undefined ? resolveEntry(ctx.treeKey) : null)
          || (ctx.instanceId !== undefined ? resolveEntry(ctx.instanceId) : null);

        if (entry) {
          const vp = normalizeViewportInput(payload.viewport || ctx.viewport || entry.viewport, entry.viewport);
          const descSrc = payload.descriptor
            ? payload.descriptor
            : (payload.nodes || payload.skeleton || payload.root || payload.tree ? payload : null);
          let model = descSrc
            ? buildModelFromInput(descSrc, { rootPx: entry.rootPx, viewport: vp, metricsRev: getMetricsRev(), fontMetricsProvider })
            : cloneModel(entry._stagedNextModel || entry.pendingModel || entry.model);
          model.viewport = vp;
          if (record && Array.isArray(record.nodeIds) && record.nodeIds.length === model.nodes.size) {
            rebuildEntryIndexMaps(entry, model, record.nodeIds);
            if (entry.model) entry.nodeIds = Array.from(record.nodeIds);
          }
          entry.pendingModel = cloneModel(model);
          const hasExplicitCause = Boolean(ctx.cause || payload.cause || payload.fallback || ctx.fallback);
          const cause = ctx.cause || payload.cause || ctx.reason || payload.reason || 'sendFull';
          const res = runKernelFull(entry, model, vp, cause, hasExplicitCause || Boolean(payload.isFallback));
          entry.lastMountSummary = entry.lastMountSummary || res;
          bridge.syncGeometryStore(entry);
          return res;
        }

        const treeKey = payload.treeKey !== undefined ? payload.treeKey : `${treeKeyPrefix}direct:${++treeSeq}`;
        const model = buildModelFromInput(payload, { viewport: payload.viewport || defaultViewport, rootPx: defaultRootPx });
        const tempEntry = makeDirectTreeEntry(treeKey, model);
        if (model._initialLk2Styles) {
          model._lk2Styles = model._initialLk2Styles;
          tempEntry.model._lk2Styles = model._initialLk2Styles;
        }
        if (model._initialLk2Texts) {
          model._lk2Texts = model._initialLk2Texts;
          tempEntry.model._lk2Texts = model._initialLk2Texts;
        }
        const res = runKernelFull(tempEntry, model, model.viewport, payload.reason || 'direct-sendFull', false);
        directTreeEntries.set(treeKey, tempEntry);
        return res;
      }

      throw new TypeError('bridge.sendFull: expected treeKey string or descriptor object');
    },

    sendDelta(payload, maybePayload, maybeOptions) {
      const directTrees = directTreeEntries;
      if (Array.isArray(payload)) {
        const ctx = isPlainObject(maybePayload) ? maybePayload : {};
        const entry = (ctx.record && resolveEntry(ctx.record.instanceId))
          || (ctx.instanceId !== undefined && resolveEntry(ctx.instanceId))
          || (ctx.treeKey !== undefined && resolveEntry(ctx.treeKey))
          || (opts.defaultInstanceId !== undefined && resolveEntry(opts.defaultInstanceId))
          || (instances.size === 1 ? firstLiveEntry() : null)
          || firstLiveEntry();
        if (!entry) {
          return { ok: false, status: 1, needsFull: true, kind: 'delta', soa: null, boxesSoA: null, kernelSteps: 0, kernelDeltaCalls: metrics.kernelDeltaCalls, fullFallbacks: metrics.fullFallbacks, error: new Error('bridge.sendDelta: no mounted entry to route delta ops to') };
        }
        return bridge.applyDelta(entry.instanceId, payload, { ...ctx, viewport: ctx.viewport || entry.viewport });
      }

      if (isPlainObject(payload)) {
        const ctx = isPlainObject(maybePayload) ? maybePayload : (isPlainObject(maybeOptions) ? maybeOptions : {});
        const record = ctx.record || null;
        const entry = (record && record.instanceId !== undefined && resolveEntry(record.instanceId))
          || (payload.instanceId !== undefined && resolveEntry(payload.instanceId))
          || (payload.treeKey !== undefined && resolveEntry(payload.treeKey))
          || (ctx.treeKey !== undefined && resolveEntry(ctx.treeKey))
          || (ctx.instanceId !== undefined && resolveEntry(ctx.instanceId))
          || (opts.defaultInstanceId !== undefined && resolveEntry(opts.defaultInstanceId))
          || (instances.size === 1 ? firstLiveEntry() : null);

        if (entry) {
          if (payload.changedSlots !== undefined || payload.slots !== undefined) {
            return bridge.applyDelta(entry.instanceId, payload.changedSlots !== undefined ? payload.changedSlots : payload.slots, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          if (payload.patch !== undefined) {
            return bridge.applyDelta(entry.instanceId, payload.patch, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          if (payload.ops !== undefined) {
            const ops = payload.ops;
            if (isFieldPropOps(ops)) {
              if (onlyPaintPropOps(ops) && !payload.forceLayout) return makeReusedResult(entry, 'paint-only-non-layout');
              return runBridgeUpdate(entry, fieldPropOpsToSlotItems(ops), { ...ctx, viewport: payload.viewport || ctx.viewport });
            }
            return runBridgeUpdate(entry, ops, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          if (payload.nodes !== undefined || payload.remove !== undefined || payload.forceFull || payload.needsFull || payload.descriptor || payload.full) {
            return runBridgeUpdate(entry, payload, { ...ctx, viewport: payload.viewport || ctx.viewport });
          }
          return bridge.applyDelta(entry.instanceId, null, { ...ctx, viewport: payload.viewport || ctx.viewport });
        }

        const rawTreeKey = payload.treeKey !== undefined ? payload.treeKey : (ctx.treeKey !== undefined ? ctx.treeKey : null);
        if (rawTreeKey !== null && directTrees.has(rawTreeKey)) {
          const tempEntry = directTrees.get(rawTreeKey);
          if (payload.nodes || payload.ops || payload.remove) {
            const prevModel = tempEntry.model;
            const isOps = Array.isArray(payload.ops) && payload.ops.some((o) => o && (typeof o.op === 'number' || o.styleId !== undefined || o.textId !== undefined || ['UpsertStyle', 'SetStyle', 'UpsertText', 'SetText', 'InsertNode', 'RemoveSubtree', 'MoveNode', 'SetChildrenOrder'].includes(String(o.op))));
            const r = isOps
              ? applyLk2OpsToModel(prevModel, payload.ops, { viewport: payload.viewport || tempEntry.viewport, stylesMap: tempEntry.model._lk2Styles, textsMap: tempEntry.model._lk2Texts })
              : (payload.ops || payload.nodes || payload.remove ? applyRawPatchToModel(prevModel, payload, { viewport: payload.viewport || tempEntry.viewport }) : { model: prevModel });
            const model = r.model || prevModel;
            if (model && prevModel._lk2Styles) model._lk2Styles = model._lk2Styles || prevModel._lk2Styles;
            if (model && prevModel._lk2Texts) model._lk2Texts = model._lk2Texts || prevModel._lk2Texts;
            const diff = isOps && r.kernelPatch
              ? { patch: r.kernelPatch, hasOps: true }
              : buildAuditDeltaPatch(prevModel, model, r.changedKeys, r.removedKeys);
            const vp = normalizeViewportInput(payload.viewport || model.viewport, tempEntry.viewport);
            const res = runDeltaWithSelfHeal(tempEntry, diff.patch, model, vp, { reason: 'direct-sendDelta' });
            directTrees.set(rawTreeKey, tempEntry);
            return res;
          }
        }

        if (rawTreeKey !== null && sessionHasTreeSafe(session, rawTreeKey)) {
          const auditPatch = toDirectAuditPatch(payload);
          const res = session.updateDelta(rawTreeKey, auditPatch, { autoResync: false });
          const info = sessionInfoSafe(session, rawTreeKey);
          const soa = buildDirectSoaFromKernel(res);
          return {
            ok: res.status === AUDIT_STATUS_OK,
            status: res.status,
            kind: res.kind || 'delta',
            soa,
            boxesSoA: soa,
            treeKey: rawTreeKey,
            sessionId: info ? info.sessionId : undefined,
            boxCount: res.boxCount || 0,
            kernelDeltaCalls: metrics.kernelDeltaCalls,
            fullFallbacks: metrics.fullFallbacks,
            kernelSteps: 1,
            needsFull: Boolean(res.needsFull),
            response: res,
          };
        }

        return { ok: false, status: 1, needsFull: true, kind: 'delta', soa: null, boxesSoA: null, kernelSteps: 0, kernelDeltaCalls: metrics.kernelDeltaCalls, fullFallbacks: metrics.fullFallbacks, error: new Error('bridge.sendDelta: unable to resolve target instance/tree') };
      }

      throw new TypeError('bridge.sendDelta: expected ops array or payload object');
    },

    markStyleChange(instanceId, change = {}) {
      const entry = requireEntry(instanceId);
      const kind = change.kind || 'layout';
      const incomingSlots = change.changedSlots !== undefined ? change.changedSlots : (change.slots !== undefined ? change.slots : change.fields);

      if (kind === 'layout' && incomingSlots !== undefined && incomingSlots !== null) {
        const prev = dirtyMetadata.get(entry.instanceId);
        const prevList = prev && Array.isArray(prev.items) ? prev.items : [];
        dirtyMetadata.set(entry.instanceId, { items: prevList.concat(normalizeItemsList(incomingSlots)) });
      }

      if (bridge.scheduler && bridge.scheduler.records.has(entry.instanceId)) {
        return bridge.scheduler.markStyleChange(entry.instanceId, change);
      }
      if (kind === 'field' || kind === 'geom' || kind === 'offset' || kind === 'paint' || kind === 'paint-only') return kind;
      if (incomingSlots !== undefined && incomingSlots !== null) {
        dirtyMetadata.delete(entry.instanceId);
        return bridge.applyDelta(entry.instanceId, incomingSlots).status || 0;
      }
      return bridge.sendDelta({ instanceId: entry.instanceId, ops: change.ops || [] }).status || 0;
    },

    markLayout(instanceId, ops = null, extra = {}) {
      if (bridge.scheduler && bridge.scheduler.records.has(instanceId)) {
        return bridge.scheduler.markLayout(instanceId, ops, extra);
      }
      const entry = requireEntry(instanceId);
      if (ops != null) return bridge.applyDelta(entry.instanceId, ops, extra);
      const dirty = dirtyMetadata.get(entry.instanceId);
      dirtyMetadata.delete(entry.instanceId);
      return bridge.applyDelta(entry.instanceId, dirty ? dirty.items : (extra.changedSlots || null), extra);
    },

    schedulerBuildDeltaFn(record, info = {}) {
      const entry = instances.get(record && record.instanceId);
      if (!entry) return info.ops || [];
      entry.schedulerRecord = record;
      const dirtyMeta = dirtyMetadata.get(record.instanceId);
      dirtyMetadata.delete(record.instanceId);
      const consumedOps = Array.isArray(info.ops) ? info.ops : [];

      entry._stagedNextModel = null;
      entry._stagedKernelPatch = null;

      if (dirtyMeta && Array.isArray(dirtyMeta.items) && dirtyMeta.items.length > 0) {
        const prevModel = entry.model || entry.committedModel;
        const kernelBaseModel = entry.committedModel || prevModel;
        const itemsAllSlots = dirtyMeta.items.every((it) => it == null || typeof it === 'string' || (isPlainObject(it) && !it.op));
        if (consumedOps.length > 0 && !itemsAllSlots) {
          const prev = dirtyMetadata.get(record.instanceId) || { items: [] };
          dirtyMetadata.set(record.instanceId, { items: prev.items.concat(dirtyMeta.items) });
          return consumedOps;
        }
        const applied = applySlotChangesToModel(prevModel, dirtyMeta.items, {
          rootPx: entry.rootPx,
          slotDefs: entry.slotDefs || [],
          instance: entry.handle || entry.instance || null,
          slotValues: entry.slotValues,
          metricsRev: getMetricsRev(),
        });
        if (applied.needsFull) {
          entry._stagedNextModel = applied.model;
          return { needsFull: true };
        }
        const diff = buildAuditDeltaPatch(kernelBaseModel, applied.model, kernelBaseModel === prevModel ? applied.changedKeys : null, null);
        const commitList = dirtyMeta.items.filter((it) => it && typeof it === 'object' && (it.name || it.slotName));
        if (!diff.hasOps) {
          entry.model = cloneModel(applied.model);
          if (entry.committedModel) entry.committedModel = cloneModel(applied.model);
          commitSlotValues(entry, commitList);
          return null;
        }
        entry._stagedNextModel = applied.model;
        entry._stagedKernelPatch = diff.patch;
        entry._stagedSlotCommit = commitList;
        if (consumedOps.length > 0 && !onlyPaintPropOps(consumedOps)) return consumedOps;
        return [{ op: LK2_OPCODES.INVALIDATE, kind: 0, nodeId: entry.nodeIds[0] || 1, __ownBridgeStaged: true }];
      }

      if (consumedOps.length > 0) {
        if (onlyPaintPropOps(consumedOps)) return null;
        const prevModel = entry.model || entry.computedModel || entry.committedModel;
        const kernelBaseModel = entry.committedModel || prevModel;
        if (prevModel && isLk2OpsList(consumedOps)) {
          const appliedOps = applyLk2OpsToModel(prevModel, consumedOps, { rootPx: entry.rootPx, metricsRev: getMetricsRev(), viewport: info.viewport, stylesMap: entry.lk2Styles, textsMap: entry.lk2Texts });
          if (appliedOps.lk2Styles) entry.lk2Styles = appliedOps.lk2Styles;
          if (appliedOps.lk2Texts) entry.lk2Texts = appliedOps.lk2Texts;
          if (appliedOps.forceFull) {
            entry._stagedNextModel = appliedOps.model;
            return { needsFull: true };
          }
          entry._stagedNextModel = appliedOps.model;
          entry._stagedKernelPatch = appliedOps.kernelPatch || buildAuditDeltaPatch(kernelBaseModel, appliedOps.model, appliedOps.changedKeys).patch;
          return [{ op: LK2_OPCODES.INVALIDATE, kind: 0, nodeId: entry.nodeIds[0] || 1, __ownBridgeStaged: true }];
        }
        if (prevModel) {
          const r = applyRawPatchToModel(prevModel, { ops: consumedOps }, { rootPx: entry.rootPx, slotDefs: entry.slotDefs, metricsRev: getMetricsRev() });
          if (!r.forceFull) {
            const diff = buildAuditDeltaPatch(prevModel, r.model, r.changedKeys, r.removedKeys);
            if (diff.hasOps) {
              entry._stagedNextModel = r.model;
              entry._stagedKernelPatch = diff.patch;
              return [{ op: LK2_OPCODES.INVALIDATE, kind: 0, nodeId: entry.nodeIds[0] || 1, __ownBridgeStaged: true }];
            }
            return null;
          }
        }
        return consumedOps;
      }

      if (info.invalidation) {
        return [{ op: LK2_OPCODES.INVALIDATE, kind: 0, nodeId: entry.nodeIds[0] || 1, __ownBridgeInvalidate: true, invalidation: info.invalidation }];
      }

      if (entry.handle && entry.handle.store && entry.slotDefs && entry.slotDefs.length > 0) {
        const prevModel = entry.model || entry.committedModel;
        const applied = applySlotChangesToModel(prevModel, entry.slotDefs.map((s) => ({ name: s.name })), {
          rootPx: entry.rootPx,
          slotDefs: entry.slotDefs,
          instance: entry.handle,
          metricsRev: getMetricsRev(),
        });
        const diff = buildAuditDeltaPatch(prevModel, applied.model, applied.changedKeys, null);
        if (applied.needsFull) {
          entry._stagedNextModel = applied.model;
          return { needsFull: true };
        }
        if (!diff.hasOps) return null;
        entry._stagedNextModel = applied.model;
        entry._stagedKernelPatch = diff.patch;
        return [{ op: LK2_OPCODES.INVALIDATE, kind: 0, nodeId: entry.nodeIds[0] || 1, __ownBridgeStaged: true }];
      }

      return null;
    },

    schedulerBuildFullFn(record) {
      const entry = record ? instances.get(record.instanceId) : null;
      if (!entry) return record ? (record.treeDescriptor || {}) : {};
      const model = entry._stagedNextModel || entry.pendingModel || entry.model;
      return model ? serializeModelToDescriptor(model, { viewport: model.viewport }) : {};
    },

    createScheduler(deps = {}) {
      const adapters = createSchedulerOwnKernelAdapters(bridge, deps.adapterOptions || {});
      const s = createLayoutScheduler(Object.assign({ clock: nowFn }, deps, {
        session: deps.session || bridge,
        sessionAdapter: deps.sessionAdapter || adapters.sessionAdapter,
        geometryStore: deps.geometryStore || bridge.geometryStore,
        buildDeltaFn: deps.buildDeltaFn || ((rec, info) => bridge.schedulerBuildDeltaFn(rec, info)),
        buildFullFn: deps.buildFullFn || ((rec, info) => bridge.schedulerBuildFullFn(rec, info)),
      }));
      bridge.scheduler = s;
      return s;
    },

    createSchedulerAdapters(options2 = {}) {
      return createSchedulerOwnKernelAdapters(bridge, options2);
    },

    registerInScheduler(instanceId, schedulerOrOptions = {}, maybeOptions = {}) {
      let scheduler = bridge.scheduler;
      let opts2 = maybeOptions || {};
      if (schedulerOrOptions && typeof schedulerOrOptions.registerInstance === 'function') {
        scheduler = schedulerOrOptions;
      } else if (isPlainObject(schedulerOrOptions)) {
        opts2 = schedulerOrOptions;
      }
      if (!scheduler) scheduler = bridge.createScheduler(opts.schedulerDeps || {});
      bridge.scheduler = scheduler;
      if (!opts2.keepExternalSessionAdapter && scheduler.sessionAdapter !== undefined) {
        const existing = scheduler.sessionAdapter;
        if (!existing || existing.__isOwnKernelLayoutBridgeAdapter !== true) {
          scheduler.sessionAdapter = bridge.createSchedulerAdapters().sessionAdapter;
          scheduler.session = bridge;
          scheduler.sessionMode = scheduler.sessionAdapter.mode;
        }
      }
      const entry = requireEntry(instanceId);
      return ensureRegisteredInScheduler(entry, opts2, scheduler);
    },

    flush(reason = 'bridge-flush') {
      if (bridge.scheduler) return bridge.scheduler.flush(reason);
      const results = [];
      for (const [id, meta] of dirtyMetadata) {
        if (instances.has(id)) results.push(bridge.applyDelta(id, meta.items, { reason }));
      }
      dirtyMetadata.clear();
      return { reason, results, kernelDeltaCalls: metrics.kernelDeltaCalls, fullFallbacks: metrics.fullFallbacks };
    },

    setOrigin(instanceId, x, y, options2 = {}) {
      const entry = requireEntry(instanceId);
      const nextX = Math.fround(Number(x));
      const nextY = Math.fround(Number(y));
      if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) throw new TypeError('bridge.setOrigin: x, y must be finite');
      entry.originX = nextX;
      entry.originY = nextY;
      if (options2.scrollX !== undefined) entry.scrollX = Math.fround(Number(options2.scrollX));
      if (options2.scrollY !== undefined) entry.scrollY = Math.fround(Number(options2.scrollY));
      metrics.g0Translations += 1;
      if (bridge.scheduler && bridge.scheduler.records.has(entry.instanceId) && !options2.skipScheduler) {
        bridge.scheduler.setOrigin(entry.instanceId, nextX, nextY);
        if (options2.flush !== false) bridge.scheduler.flush('origin-change');
      }
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore) bridge.geometryStore.updateOrigin(entry.instanceId, nextX, nextY, entry.scrollX, entry.scrollY);
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      return bridge.getRect(entry.instanceId, 0);
    },

    setOrigin2(instanceId, x, y, scrollX, scrollY) {
      return bridge.setOrigin(instanceId, x, y, { scrollX, scrollY });
    },

    setScrollOffset(instanceId, scrollX, scrollY) {
      const entry = requireEntry(instanceId);
      entry.scrollX = Math.fround(Number(scrollX) || 0);
      entry.scrollY = Math.fround(Number(scrollY) || 0);
      bridge.syncGeometryStore(entry);
      if (bridge.geometryStore) bridge.geometryStore.updateOrigin(entry.instanceId, entry.originX, entry.originY, entry.scrollX, entry.scrollY);
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
      return bridge.getRect(entry.instanceId, 0);
    },

    getRelativeRect(instanceId, localIndex = 0) {
      const entry = requireEntry(instanceId);
      bridge.syncGeometryStore(entry);
      const rel = entry.geometryTable.relativeRects;
      const b = localIndex * 4;
      if (b + 3 >= rel.length) throw new RangeError(`getRelativeRect: localIndex ${localIndex} out of range`);
      return makeRect(rel[b], rel[b + 1], rel[b + 2], rel[b + 3]);
    },

    getRect(instanceId, localIndex = 0) {
      const entry = requireEntry(instanceId);
      if (bridge.scheduler && bridge.scheduler.records.has(entry.instanceId)) {
        if (entry.schedulerRecord && (entry.scrollX !== 0 || entry.scrollY !== 0)) {
          bridge.syncGeometryStore(entry);
          writeSchedulerAbsolute(entry);
        }
        return bridge.scheduler.getRect(entry.instanceId, localIndex);
      }
      bridge.syncGeometryStore(entry);
      return bridge.geometryStore.getAbsoluteRect(entry.instanceId, localIndex);
    },

    getAbsoluteRect(instanceId, localIndex = 0) {
      return bridge.getRect(instanceId, localIndex);
    },

    clientRect(instanceId, localIndex) {
      return bridge.getRect(instanceId, localIndex || 0);
    },

    getClientRects(instanceId) {
      const entry = requireEntry(instanceId);
      bridge.syncGeometryStore(entry);
      const count = entry.geometryTable.relativeRects.length >>> 2;
      const out = [];
      for (let i = 0; i < count; i += 1) out.push(bridge.getRect(entry.instanceId, i));
      return out;
    },

    getKernelNodeId(instanceId, localNodeIndex) {
      const entry = requireEntry(instanceId);
      return entry.localToKernel.get(localNodeIndex);
    },

    getLocalNodeIndex(instanceId, kernelNodeId) {
      const entry = requireEntry(instanceId);
      return entry.kernelToLocal.get(kernelNodeId);
    },

    getInstanceState(instanceId) {
      return instances.get(instanceId) || null;
    },

    hasInstance(instanceId) {
      return instances.has(instanceId) && !instances.get(instanceId).detached;
    },

    hasTree(treeKey) {
      return Boolean(resolveEntry(treeKey)) || directTreeEntries.has(treeKey) || sessionHasTreeSafe(session, treeKey);
    },

    sessionInfo(ref) {
      const entry = resolveEntry(ref);
      return sessionInfoSafe(session, entry ? entry.treeKey : ref);
    },

    syncGeometryStore(entryOrId) {
      const entry = entryOrId && entryOrId.geometryTable ? entryOrId : instances.get(entryOrId);
      if (!entry || !entry.geometryTable) return;
      if (entry.schedulerRecord) {
        entry.originX = entry.schedulerRecord.originX;
        entry.originY = entry.schedulerRecord.originY;
      }
      const t = entry.geometryTable;
      t.originX = entry.originX;
      t.originY = entry.originY;
      t.scrollX = entry.scrollX;
      t.scrollY = entry.scrollY;
      const ox = Math.fround(entry.originX - entry.scrollX);
      const oy = Math.fround(entry.originY - entry.scrollY);
      for (let i = 0; i + 3 < t.relativeRects.length; i += 4) {
        t.screenRects[i] = Math.fround(t.relativeRects[i] + ox);
        t.screenRects[i + 1] = Math.fround(t.relativeRects[i + 1] + oy);
        t.screenRects[i + 2] = t.relativeRects[i + 2];
        t.screenRects[i + 3] = t.relativeRects[i + 3];
      }
      if (entry.schedulerRecord) writeSchedulerAbsolute(entry);
    },

    detach(instanceId) {
      const entry = resolveEntry(instanceId);
      if (entry) {
        entry.detached = true;
        if (entry.treeKey && sessionHasTreeSafe(session, entry.treeKey) && typeof session.dispose === 'function') {
          try { session.dispose(entry.treeKey); } catch {}
        }
        releaseTreeKey(entry);
        dirtyMetadata.delete(entry.instanceId);
        if (bridge.scheduler && bridge.scheduler.records && bridge.scheduler.records.has(entry.instanceId)) {
          try { bridge.scheduler.unregisterInstance(entry.instanceId); } catch {}
        }
        if (bridge.geometryStore) bridge.geometryStore.delete(entry.instanceId);
        entry.nodeIds = [];
        entry.orderedKeys = [];
        if (entry.keyToNodeId) entry.keyToNodeId.clear();
        entry.localToKernel.clear();
        entry.kernelToLocal.clear();
        entry._stagedNextModel = null;
        entry._stagedKernelPatch = null;
        if (entry.model) entry.model.nodes.clear();
        if (entry.committedModel) entry.committedModel.nodes.clear();
        entry.model = null;
        entry.committedModel = null;
        entry.pendingModel = null;
        entry.soa = null;
        entry.geometryTable.nodeIds = [];
        entry.geometryTable.localIndicesByKernelId.clear();
        entry.geometryTable.localRects.fill(0);
        entry.geometryTable.relativeRects.fill(0);
        entry.geometryTable.screenRects.fill(0);
        instances.delete(entry.instanceId);
        metrics.detachCalls += 1;
        return true;
      }
      if (typeof instanceId === 'string' || typeof instanceId === 'number') {
        if (directTreeEntries.has(instanceId)) {
          directTreeEntries.delete(instanceId);
          if (sessionHasTreeSafe(session, instanceId) && typeof session.dispose === 'function') {
            try { session.dispose(instanceId); } catch {}
          }
          metrics.detachCalls += 1;
          return true;
        }
        if (sessionHasTreeSafe(session, instanceId) && typeof session.dispose === 'function') {
          try {
            const ok = session.dispose(instanceId);
            if (ok) { metrics.detachCalls += 1; return true; }
          } catch {}
        }
      }
      return false;
    },

    dispose(ref) {
      if (ref === undefined) { bridge.disposeAll(); return true; }
      return bridge.detach(ref);
    },

    detachAll() {
      for (const id of Array.from(instances.keys())) bridge.detach(id);
      for (const key of Array.from(directTreeEntries.keys())) bridge.detach(key);
    },

    disposeAll(options2 = {}) {
      bridge.detachAll();
      if (ownsSession || options2.disposeSession === true) {
        if (typeof session.disposeAll === 'function') session.disposeAll();
        else if (typeof session.dispose === 'function') session.dispose();
      }
    },
  };

  const directTreeEntries = new Map();
  const treeBindingWeakMap = new WeakMap();
  const treeKeyTokenByInstance = new Map();
  bridge.treeKeyTokens = treeKeyTokenByInstance;
  bridge.getTreeKeyWeakToken = (ref) => {
    const entry = resolveEntry(ref) || instances.get(ref);
    return entry ? (treeKeyTokenByInstance.get(entry.instanceId) || null) : null;
  };
  bridge.isTreeKeyWeaklyBound = (token) => Boolean(token && treeBindingWeakMap.has(token));
  bridge.getLiveWeakBindingCount = () => treeKeyTokenByInstance.size;

  const origDetachImpl = bridge.detach;
  bridge.detach = (instanceId) => {
    const entryBefore = resolveEntry(instanceId);
    const token = entryBefore ? treeKeyTokenByInstance.get(entryBefore.instanceId) : null;
    const ok = origDetachImpl(instanceId);
    if (entryBefore) {
      if (token) treeBindingWeakMap.delete(token);
      treeKeyTokenByInstance.delete(entryBefore.instanceId);
    }
    return ok;
  };

  const origDisposeAll = bridge.disposeAll;
  bridge.disposeAll = (options2 = {}) => {
    for (const entry of instances.values()) {
      const token = treeKeyTokenByInstance.get(entry.instanceId);
      if (token) treeBindingWeakMap.delete(token);
    }
    treeKeyTokenByInstance.clear();
    origDisposeAll(options2);
  };

  bridge.geometryStore = opts.geometryStore || buildGeometryStore({
    originFor: (instanceId) => {
      const entry = instances.get(instanceId);
      return entry ? { x: entry.originX, y: entry.originY, scrollX: entry.scrollX, scrollY: entry.scrollY } : undefined;
    },
  });

  function makeDirectTreeEntry(treeKey, model) {
    const keys = (model.orderedKeys || model.order).slice();
    const ids = keys.map((k, i) => (model.idByKey && model.idByKey.get(k)) || (i + 1));
    const geometryTable = {
      nodeIds: ids,
      localIndicesByKernelId: new Map(ids.map((id, i) => [id, i])),
      localRects: new Float32Array(Math.max(1, ids.length) * 4),
      relativeRects: new Float32Array(Math.max(1, ids.length) * 4),
      screenRects: new Float32Array(Math.max(1, ids.length) * 4),
      originX: 0,
      originY: 0,
      scrollX: 0,
      scrollY: 0,
      transformMode: 'none',
      nonAxisAlignedNodes: [],
      frameStamp: 0,
    };
    return {
      instanceId: treeKey,
      treeKey,
      sessionId: null,
      model: cloneModelSafe(model),
      committedModel: cloneModelSafe(model),
      pendingModel: null,
      orderedKeys: keys,
      nodeIds: ids,
      keyToNodeId: new Map(keys.map((k, i) => [k, ids[i]])),
      nextLocalNodeId: Math.max(ids.length, ids.reduce((m, v) => Math.max(m, v), 0)) + 1,
      originX: 0,
      originY: 0,
      scrollX: 0,
      scrollY: 0,
      viewport: normalizeViewportInput(model.viewport),
      soa: null,
      geometryTable,
      schedulerRecord: null,
      detached: false,
    };
  }

  return bridge;
}

function isOnlyLayoutKeys(styleObj) {
  if (!styleObj || typeof styleObj !== 'object') return true;
  return Object.keys(styleObj).every((k) => isLayoutStyleProp(k));
}

function cloneModelSafe(model) {
  try {
    const c = cloneModel(model);
    if (model._lk2Styles) c._lk2Styles = new Map(model._lk2Styles);
    else if (model._initialLk2Styles) c._lk2Styles = new Map(model._initialLk2Styles);
    if (model._lk2Texts) c._lk2Texts = new Map(model._lk2Texts);
    else if (model._initialLk2Texts) c._lk2Texts = new Map(model._initialLk2Texts);
    return c;
  } catch { return model; }
}

function normalizeItemsList(incoming) {
  if (Array.isArray(incoming)) return incoming.slice();
  return [incoming];
}

function toDirectAuditPatch(payload) {
  if (Array.isArray(payload.ops)) return payload;
  if (Array.isArray(payload.nodes)) {
    return {
      nodes: payload.nodes.map((n) => ({
        key: n.key !== undefined ? n.key : n.id,
        ...(n.style ? { style: n.style } : {}),
        ...(n.text !== undefined ? { text: n.text } : {}),
      })),
      ...(payload.remove ? { remove: payload.remove } : {}),
      ...(payload.viewport ? { viewport: payload.viewport } : {}),
    };
  }
  return payload;
}

function buildDirectSoaFromKernel(res) {
  const k = res && res.boxesSoA;
  const count = k ? k.boxCount : 0;
  const boxIds = new Uint32Array(count);
  const boxRect = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    boxIds[i] = k.nodeIds[i] || 0;
    boxRect[i * 4] = k.x[i];
    boxRect[i * 4 + 1] = k.y[i];
    boxRect[i * 4 + 2] = k.w[i];
    boxRect[i * 4 + 3] = k.h[i];
  }
  return {
    boxCount: count,
    boxIds,
    boxRect,
    fullSnapshot: true,
    nodeIds: k ? k.nodeIds : new Uint32Array(0),
    x: k ? k.x : new Float32Array(0),
    y: k ? k.y : new Float32Array(0),
    w: k ? k.w : new Float32Array(0),
    h: k ? k.h : new Float32Array(0),
    nodeKeys: k ? k.nodeKeys : [],
  };
}

export function createSchedulerOwnKernelAdapters(bridge, options = {}) {
  if (!bridge || typeof bridge.sendFull !== 'function' || typeof bridge.sendDelta !== 'function') {
    throw new TypeError('createSchedulerOwnKernelAdapters: bridge must provide sendFull and sendDelta');
  }
  const opts = isPlainObject(options) ? options : {};
  const boxCoordSpace = opts.boxCoordSpace || 'component-relative';
  const ownsBridgeInstances = opts.ownsBridgeInstances === true;
  let logicalClock = 0;
  const nowFn = typeof opts.now === 'function' ? opts.now : (typeof bridge.now === 'function' ? bridge.now : () => { logicalClock += 1; return logicalClock; });

  function findEntry(context, payload) {
    const ctx = isPlainObject(context) ? context : {};
    const rec = ctx.record || (isPlainObject(payload) && payload.instanceId !== undefined && payload.relativeRects ? payload : null);
    const candidates = [];
    if (rec && rec.instanceId !== undefined) candidates.push(rec.instanceId);
    if (ctx.instanceId !== undefined) candidates.push(ctx.instanceId);
    if (isPlainObject(payload) && payload.instanceId !== undefined) candidates.push(payload.instanceId);
    if (isPlainObject(payload) && payload.treeKey !== undefined) candidates.push(payload.treeKey);
    if (ctx.treeKey !== undefined) candidates.push(ctx.treeKey);
    if (opts.instanceId !== undefined) candidates.push(opts.instanceId);
    if (opts.treeKey !== undefined) candidates.push(opts.treeKey);

    for (const c of candidates) {
      if (bridge.instances.has(c)) return bridge.instances.get(c);
      for (const entry of bridge.instances.values()) {
        if (entry.treeKey === c) return entry;
      }
    }

    const opList = Array.isArray(payload) ? payload : (isPlainObject(payload) && Array.isArray(payload.ops) ? payload.ops : null);
    if (opList && opList.length > 0) {
      const idSet = new Set();
      for (const op of opList) {
        if (!op || typeof op !== 'object') continue;
        if (typeof op.nodeId === 'number') idSet.add(op.nodeId);
        if (op.record && typeof op.record.id === 'number') idSet.add(op.record.id);
        if (Array.isArray(op.childIds)) for (const id of op.childIds) if (typeof id === 'number') idSet.add(id);
      }
      if (idSet.size > 0) {
        for (const entry of bridge.instances.values()) {
          if (entry.nodeIds && entry.nodeIds.some((id) => idSet.has(id))) return entry;
        }
      }
    }

    if (bridge.instances.size === 1) {
      for (const entry of bridge.instances.values()) return entry;
    }
    return null;
  }

  function viewportFor(record, scheduler, context) {
    if (context && context.viewport) return normalizeViewportInput(context.viewport, { width: 800, height: 600, dpr: 1 });
    if (opts.viewport) return normalizeViewportInput(typeof opts.viewport === 'function' ? opts.viewport(record) : opts.viewport);
    const svp = scheduler && scheduler.viewport;
    const entry = record ? findEntry({ record }, null) : null;
    const fallback = entry ? entry.viewport : { width: 800, height: 600, dpr: 1 };
    const w = svp && svp.initialized && svp.width > 0 ? svp.width : (record && record.cbW > 0 ? record.cbW : fallback.width);
    const h = svp && svp.initialized && svp.height > 0 ? svp.height : (record && record.cbH > 0 ? record.cbH : fallback.height);
    const dpr = svp && svp.dpr > 0 ? svp.dpr : (fallback.dpr || 1);
    return { width: w, height: h, dpr };
  }

  function toM28Response(res, responseKind) {
    if (!res || typeof res !== 'object') {
      return { status: 2, needsFull: true, healed: false, kind: responseKind || 'full', kernelSteps: 0 };
    }
    const healed = Boolean(res.healed || (res.ok && res.kind === 'full' && res.fallback));
    const isFullSnapshot = Boolean(res.fullSnapshot || healed || res.kind === 'full');
    const soa = res.boxesSoA || res.soa || null;
    const kernelSteps = typeof res.kernelSteps === 'number' ? res.kernelSteps : 1;
    const attempts = Array.isArray(res.attempts) && res.attempts.length > 0
      ? res.attempts
      : (kernelSteps >= 2
        ? [{ kind: 'delta', status: res.failedDeltaStatus || 1 }, { kind: 'full', status: res.status || 0 }]
        : [{ kind: isFullSnapshot ? 'full' : 'delta', status: res.status || 0 }]);

    const out = {
      status: res.ok ? 0 : (res.status !== undefined ? res.status : 1),
      ok: Boolean(res.ok),
      kind: responseKind || res.kind || 'delta',
      bridgeKind: res.kind,
      healed,
      fallback: Boolean(res.fallback),
      fullSnapshot: isFullSnapshot,
      needsFull: !res.ok && Boolean(res.needsFull),
      kernelSteps,
      attempts,
      treeKey: res.treeKey,
      sessionId: res.sessionId,
      instanceId: res.instanceId,
      kernelDeltaCalls: res.kernelDeltaCalls,
      fullFallbacks: res.fullFallbacks,
      boxCount: res.boxCount !== undefined ? res.boxCount : (soa ? soa.boxCount : 0),
      frameStamp: soa ? soa.frameStamp : undefined,
      boxCoordSpace,
    };
    if (soa) {
      soa.fullSnapshot = isFullSnapshot;
      soa.flags = isFullSnapshot ? 1 : 0;
      out.boxesSoA = soa;
      out.soa = soa;
    }
    if (res.relativeRects) out.relativeRects = res.relativeRects;
    if (res.rects) out.rects = res.rects;
    if (!res.ok) {
      out.error = res.error;
      out.code = res.code;
    }
    return out;
  }

  function sendDelta(ops, context) {
    const ctx = isPlainObject(context) ? context : {};
    const entry = findEntry(ctx, ops);
    const viewport = viewportFor(entry, ctx.scheduler, ctx);

    if (!entry) {
      return bridge.sendDelta(ops, { ...ctx, viewport });
    }

    if (entry._stagedKernelPatch || (entry._stagedNextModel && entry.model !== entry._stagedNextModel)) {
      const nextModel = entry._stagedNextModel || entry.model;
      const kernelPatch = entry._stagedKernelPatch || buildAuditDeltaPatch(entry.model, nextModel, null).patch;
      const commitList = entry._stagedSlotCommit;
      entry._stagedKernelPatch = null;
      entry._stagedNextModel = null;
      entry._stagedSlotCommit = null;
      if (commitList) {
        if (!entry.slotValues) entry.slotValues = {};
        for (const item of commitList) {
          const name = item.name || item.slotName;
          if (!name) continue;
          if ('value' in item && item.value !== undefined) entry.slotValues[name] = item.value;
        }
      }
      const res = bridge.applyDelta(entry.instanceId, null, {
        _precomputed: { nextModel, kernelPatch },
        viewport,
        reason: ctx.reason || 'm28-delta',
        cause: ctx.cause,
      });
      return toM28Response(res, res.kind === 'full' ? 'delta' : (res.kind || 'delta'));
    }

    if (isPlainObject(ops) && ops.__ownBridgeInvalidate) {
      const res = bridge.applyDelta(entry.instanceId, { ops: [{ op: 'invalidate', key: entry.orderedKeys[0] }] }, { viewport, reason: ctx.reason || 'm28-invalidate' });
      return toM28Response(res, 'delta');
    }

    if (Array.isArray(ops)) {
      const onlyMarker = ops.length > 0 && ops.every((o) => o && o.__ownBridgeStaged);
      const onlyInvalidateMarker = ops.length > 0 && ops.every((o) => o && o.__ownBridgeInvalidate);
      if (onlyMarker || onlyInvalidateMarker) {
        const res = bridge.applyDelta(entry.instanceId, onlyInvalidateMarker ? { ops: [{ op: 'invalidate', key: entry.orderedKeys[0] }] } : null, { viewport, reason: ctx.reason || 'm28-delta', forceLayout: true });
        return toM28Response(res, 'delta');
      }
    }

    if (isFieldPropOps(ops)) {
      const res = bridge.applyDelta(entry.instanceId, ops, { viewport, reason: ctx.reason || 'm28-delta' });
      return toM28Response(res, 'delta');
    }

    const res = bridge.applyDelta(entry.instanceId, ops, { viewport, reason: ctx.reason || 'm28-delta' });
    if (res.kind === 'reused' && res.skippedKernel) {
      return {
        status: 0,
        ok: true,
        kind: 'delta',
        healed: false,
        fullSnapshot: false,
        needsFull: false,
        kernelSteps: 0,
        skippedKernel: true,
        treeKey: res.treeKey,
        instanceId: res.instanceId,
        boxesSoA: null,
        soa: null,
        boxCount: 0,
      };
    }
    return toM28Response(res, 'delta');
  }

  function sendFull(descriptor, context) {
    let desc = descriptor;
    let ctx = context;
    if (ctx === undefined && isPlainObject(descriptor) && descriptor.relativeRects !== undefined && descriptor.record === undefined) {
      ctx = { record: descriptor, viewport: descriptor.viewport, cause: descriptor.cause, reason: descriptor.reason };
      desc = descriptor.treeDescriptor || {};
    }
    ctx = isPlainObject(ctx) ? ctx : {};
    const entry = findEntry(ctx, desc);
    const vpInput = (desc && desc.viewport) || ctx.viewport;
    const viewport = viewportFor(entry, ctx.scheduler, vpInput ? { viewport: vpInput } : null);

    if (entry) {
      entry._stagedKernelPatch = null;
      entry._stagedSlotCommit = null;
      const descModel = entry._stagedNextModel || entry.pendingModel || entry.model;
      entry._stagedNextModel = null;
      const hasDescNodes = desc && (desc.nodes || desc.skeleton || desc.root || desc.tree || desc.descriptor);
      const modelDesc = !hasDescNodes && descModel ? serializeModelToDescriptor(descModel, { viewport: descModel.viewport }) : null;
      const payload = hasDescNodes
        ? { ...(desc.descriptor || desc), viewport, instanceId: entry.instanceId }
        : { ...(modelDesc || {}), viewport, instanceId: entry.instanceId, ...(ctx.cause ? { cause: ctx.cause } : {}) };
      entry.model = cloneModel(descModel);
      const res = bridge.sendFull(payload, { ...ctx, viewport, record: ctx.record || { instanceId: entry.instanceId, nodeIds: entry.nodeIds } });
      return toM28Response(res, 'full');
    }

    const res = bridge.sendFull(desc || {}, { ...ctx, viewport });
    return toM28Response(res, 'full');
  }

  const sessionAdapter = {
    __isOwnKernelLayoutBridgeAdapter: true,
    __isOwnKernelBridgeAdapter: true,
    mode: opts.mode || 'own-kernel-l2',
    session: bridge,
    boxCoordSpace,
    resolveTreeKey(record) {
      const entry = record ? findEntry({ record }, null) : null;
      return entry ? entry.treeKey : (record ? record.treeKey : opts.treeKey);
    },
    viewportFor(record, scheduler) {
      return viewportFor(record, scheduler, null);
    },
    sendDelta,
    sendFull,
    countSteps(response, error) {
      if (error) {
        if (Array.isArray(error.attempts)) return error.attempts.length;
        return 0;
      }
      if (response && typeof response.kernelSteps === 'number') return response.kernelSteps;
      if (response && Array.isArray(response.attempts)) return response.attempts.length;
      return response ? 1 : 0;
    },
    releaseTreeKeyFor(record) {
      if (ownsBridgeInstances && record && record.instanceId !== undefined && typeof bridge.detach === 'function') {
        try { bridge.detach(record.instanceId); } catch {}
      }
    },
  };

  const directSessionFns = {
    sendFull(descriptor, context) { return sendFull(descriptor, context); },
    sendDelta(ops, context) { return sendDelta(ops, context); },
  };

  return {
    sendFull,
    sendDelta,
    session: directSessionFns,
    sessionAdapter,
    adapters: sessionAdapter,
    bridge,
    mode: sessionAdapter.mode,
    now: nowFn,
    boxCoordSpace,
    buildDeltaFn: (record, info) => bridge.schedulerBuildDeltaFn(record, info),
    buildFullFn: (record, info) => bridge.schedulerBuildFullFn(record, info),
    resolveTreeKey: sessionAdapter.resolveTreeKey,
    countSteps: sessionAdapter.countSteps,
  };
}

export { isLayoutStyleProp, isPaintOnlyStyleProp, normalizeCssPropName };
export default createOwnKernelLayoutBridge;
