// Kernel boxesSoA -> render-plan draw items -> buildDrawPlan / createSceneBuilder -> order-IB.
// Pure JS, browser-safe: no Node built-ins, no host globals, no WebGL calls.

import { buildDrawPlan } from '../order.mjs';
import {
  buildOrderIb,
  buildPackedSubmissions,
  diffOrderIndex,
  resolveInstanceStride,
  resolveSlotSpan,
  VEC_STRIDE,
  TEX_STRIDE,
  DEFAULT_SLOT_SPAN,
} from '../order-ib.mjs';
import {
  normalizeBatchKey,
  normalizePassIsland,
  blendModeName,
  programFamilyName,
} from '../batch-key.mjs';
import {
  createNumericClipInterner,
  createSceneBuilder,
} from '../../scene-assembler/scene-builder.mjs';
import { buildUploadBatches, mergeByteRanges } from '../../scene-assembler/dirty-upload.mjs';
import {
  readKernelSoa,
  resolveSoaMapping,
  resolveInstanceFamily,
  resolvePrimMode,
  resolveSpecProgramFamilyInput,
  resolveSpecBlendMode,
  computeSoaFieldPatches,
  requireNonNegativeInt,
  requirePositiveInt,
} from './instance-mapping.mjs';

const PRIMITIVE_KIND_BY_PRIM_MODE = Object.freeze({
  0: 'rect',
  1: 'ring',
  2: 'gradient',
  3: 'dashRing',
});

export { resolveInstanceStride, VEC_STRIDE, TEX_STRIDE, DEFAULT_SLOT_SPAN };

function primitiveKindOf(spec) {
  if (spec.primitiveKind !== undefined) return String(spec.primitiveKind);
  if (spec.primKind !== undefined && typeof spec.primKind === 'string') {
    const lower = spec.primKind.toLowerCase();
    if (lower === 'fill' || lower === 'rect' || lower === 'border' || lower === 'ring'
      || lower === 'gradient' || lower === 'dash' || lower === 'dashring') {
      return spec.primKind;
    }
    if (lower === 'glyph' || lower === 'text') return 'glyph';
    if (lower === 'image' || lower === 'texture') return 'image';
  }
  return PRIMITIVE_KIND_BY_PRIM_MODE[resolvePrimMode(spec)] || 'rect';
}

function normalizeIslandForInput(rawPassIsland) {
  const island = normalizePassIsland(rawPassIsland);
  if (!island) return undefined;
  return { kind: island.kind, id: island.slot };
}

function normalizeBarrierForInput(spec) {
  if (spec.barrier === undefined || spec.barrier === null || spec.barrier === false) return undefined;
  if (spec.barrier === true) return true;
  if (typeof spec.barrier === 'string') {
    return spec.barrier.length > 0 ? spec.barrier : true;
  }
  if (typeof spec.barrier === 'object') return spec.barrier;
  return Boolean(spec.barrier);
}

function buildNormalizedBatchInput(spec, options, clipInterner) {
  const input = spec.batchKeyFields && typeof spec.batchKeyFields === 'object'
    ? { ...spec.batchKeyFields }
    : {};

  const topKeys = [
    'programFamily', 'programKind', 'samplerMode', 'blendMode', 'blendState',
    'textureSet', 'texBinding', 'auxTexId', 'passIsland', 'targetId',
    'clipSetId', 'scissorId', 'fragVariant', 'flags',
  ];
  for (const key of topKeys) {
    if (spec[key] !== undefined && input[key] === undefined) input[key] = spec[key];
  }

  if (input.programFamily === undefined && input.programKind === undefined) {
    input.programFamily = resolveSpecProgramFamilyInput(spec, options);
  }

  // Resolve blend mode consistently (tex-b defaults to premult-over unless specified).
  if (input.blendMode === undefined && input.blendState === undefined) {
    const resolvedBlend = resolveSpecBlendMode(spec, options);
    if (typeof resolvedBlend === 'number') input.blendState = resolvedBlend;
    else input.blendMode = resolvedBlend;
  }

  const clipChain = spec.clipChain !== undefined ? spec.clipChain : spec.clips;
  if (input.clipSetId === undefined) {
    if (clipChain !== undefined && clipChain !== null && clipInterner) {
      input.clipSetId = clipInterner.internClipSet(clipChain);
    } else {
      input.clipSetId = 0;
    }
  }

  return normalizeBatchKey(input);
}

function normalizedKeyToBatchWords(normalizedKey) {
  const word0 = (
    normalizedKey.programKind
    | (normalizedKey.samplerMode << 3)
    | (normalizedKey.targetId << 6)
    | (normalizedKey.blendState << 12)
    | (normalizedKey.scissorId << 14)
    | (normalizedKey.fragVariant << 22)
  ) >>> 0;
  const word1 = normalizedKey.clipSetId >>> 0;
  const word2 = (normalizedKey.texBinding | (normalizedKey.auxTexId << 16)) >>> 0;
  return [word0, word1, word2];
}

function buildDrawItemForEntry(soa, entry, normalizedKey, idAllocator) {
  const i = entry.soaIndex;
  const spec = entry.spec;
  const key = normalizedKey;
  const programFamily = programFamilyName(key.programKind);
  const family = resolveInstanceFamily(programFamily);
  const defaultId = `soa:${typeof entry.nodeKey}:${String(entry.nodeKey)}`;
  const id = idAllocator(spec.id !== undefined ? spec.id : defaultId);

  const item = {
    id,
    slotId: entry.slotId,
    instanceSlot: entry.slotIndexInPool,
    slotIndexInPool: entry.slotIndexInPool,
    nodeKey: entry.nodeKey,
    nodeId: entry.nodeId,
    soaIndex: i,
    primitiveKind: primitiveKindOf(spec),
    programFamily,
    blendMode: blendModeName(key.blendState),
    blendState: key.blendState,
    textureSet: [key.texBinding, key.auxTexId],
    samplerMode: key.samplerMode,
    scissorId: key.scissorId,
    fragVariant: key.fragVariant,
    clipSetId: key.clipSetId,
    targetId: key.targetId,
    positioned: spec.positioned !== undefined
      ? Boolean(spec.positioned)
      : (spec.isOutOfFlow !== undefined ? Boolean(spec.isOutOfFlow) : false),
    subOrder: spec.subOrder !== undefined ? spec.subOrder : (spec.localOrder !== undefined ? spec.localOrder : i),
    visible: spec.visible !== false,
    stride: family === 'vec' ? VEC_STRIDE : (spec.texStride || TEX_STRIDE),
  };

  // Keep blendMode as the single blend key field so packBatchKey sees consistent state.
  delete item.blendState;

  const barrier = normalizeBarrierForInput(spec);
  if (barrier !== undefined) {
    item.barrier = barrier;
    if (spec.barrierKind !== undefined) item.barrierKind = spec.barrierKind;
  } else {
    if (spec.passIsland !== undefined && spec.passIsland !== null) {
      item.passIsland = normalizeIslandForInput(spec.passIsland);
    }
    if (spec.renderGroupChain !== undefined) item.renderGroupChain = spec.renderGroupChain;
    if (spec.dfsIndex !== undefined) item.dfsIndex = spec.dfsIndex;
    if (spec.localOrder !== undefined) item.localOrder = spec.localOrder;
    item.orderPath = spec.orderPath !== undefined ? spec.orderPath : [i];
    if (spec.zIndex !== undefined && spec.zIndex !== null) item.zIndex = spec.zIndex;
    else if (spec.zClass !== undefined && spec.zClass !== null) item.zClass = spec.zClass;
    if (spec.textPass === true) item.textPass = true;
    if (spec.hostId !== undefined) item.hostId = spec.hostId;
    if (spec.hostPath !== undefined) item.hostPath = spec.hostPath;
    if (spec.single !== undefined) item.single = Boolean(spec.single);
    if (spec.unbatchable !== undefined) item.unbatchable = Boolean(spec.unbatchable);
  }

  if (spec.extraItemFields && typeof spec.extraItemFields === 'object') {
    for (const k of Object.keys(spec.extraItemFields)) {
      if (!(k in item) && spec.extraItemFields[k] !== undefined) item[k] = spec.extraItemFields[k];
    }
  }

  const x = soa.x(i);
  const y = soa.y(i);
  const w = soa.w(i);
  const h = soa.h(i);
  const cx = soa.contentX(i);
  const cy = soa.contentY(i);
  item.rect = Object.freeze([x, y, w, h]);
  item.width = w;
  item.height = h;
  item.contentRect = Object.freeze([cx, cy, soa.contentW(i), soa.contentH(i)]);
  item.baselineY = soa.baselineY(i);
  item.lineCount = soa.lineCount(i);
  return item;
}

function summarizeBatchGroups(plan) {
  const groups = [];
  const byKey = new Map();
  for (const cmd of plan.commands) {
    if (cmd.kind === 'barrier') continue;
    const words = cmd.batchKeyWords || [0, 0, 0];
    const keyStr = `${words[0] >>> 0}:${words[1] >>> 0}:${words[2] >>> 0}`;
    let g = byKey.get(keyStr);
    if (!g) {
      g = {
        key: keyStr,
        batchKeyWords: [words[0], words[1], words[2]],
        programFamily: cmd.programFamily,
        drawCalls: 0,
        instanceCount: 0,
        counts: [],
      };
      byKey.set(keyStr, g);
      groups.push(g);
    }
    g.drawCalls += 1;
    g.instanceCount += cmd.count;
    g.counts.push(cmd.count);
  }
  return groups;
}

// Builds draw items and calls order.mjs buildDrawPlan + order-ib buildOrderIb directly.
// Instance stride in ib follows each command's programFamily via resolveInstanceStride
// (208B vec-a, 128B tex-b) unless options.stride is explicitly given; pool slotSpan defaults
// to DEFAULT_SLOT_SPAN (256B), matching fixed-pool slot addressing.
export function buildDrawPlanFromSoa(boxesSoA, mapping, options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('buildDrawPlanFromSoa: options must be an object');
  }
  const clipInterner = options.clipInterner || createNumericClipInterner();
  const defaultProgramFamily = options.programFamily || options.defaultProgramFamily || 'vec-a';
  const mapUnmapped = options.mapUnmapped !== undefined ? Boolean(options.mapUnmapped) : mapping == null;
  const overflowPolicy = options.overflowPolicy || 'count';
  const capacitySlots = options.capacitySlots !== undefined
    ? requirePositiveInt(options.capacitySlots, 'options.capacitySlots')
    : (options.poolSlotCapacity !== undefined ? requirePositiveInt(options.poolSlotCapacity, 'options.poolSlotCapacity') : null);

  const resolved = resolveSoaMapping(boxesSoA, mapping, {
    ...options,
    mapUnmapped,
    capacitySlots: overflowPolicy === 'grow' ? null : capacitySlots,
  });
  const { soa, entries } = resolved;

  const usedIds = new Set();
  const idAllocator = (rawId) => {
    let candidate = (typeof rawId === 'string' || typeof rawId === 'number') ? rawId : String(rawId);
    const base = candidate;
    let suffix = 1;
    while (usedIds.has(candidate)) {
      candidate = `${String(base)}#${suffix}`;
      suffix += 1;
    }
    usedIds.add(candidate);
    return candidate;
  };

  const items = [];
  const slotMeta = new Map();
  const slotIdToPoolIndex = new Map();
  const slotIdToSlotSpan = new Map();
  let overflowCount = 0;
  let unmappedCount = resolved.unmappedCount;
  let maxEntryStride = 0;

  const poolByteOffset = options.poolByteOffset !== undefined ? requireNonNegativeInt(options.poolByteOffset, 'options.poolByteOffset') : 0;

  for (const entry of entries) {
    if (entry.overflow || !Number.isInteger(entry.slotIndexInPool) || entry.slotIndexInPool < 0) {
      overflowCount += 1;
      continue;
    }
    if (capacitySlots !== null && overflowPolicy !== 'grow' && entry.slotIndexInPool >= capacitySlots) {
      overflowCount += 1;
      continue;
    }
    const familyInput = resolveSpecProgramFamilyInput(entry.spec, { defaultProgramFamily });
    const entryStride = resolveInstanceStride(familyInput);
    if (entryStride > maxEntryStride) maxEntryStride = entryStride;

    const batchInput = {
      ...entry.spec,
      programFamily: entry.spec.programFamily !== undefined ? entry.spec.programFamily
        : (entry.spec.programKind !== undefined ? entry.spec.programKind : (typeof familyInput === 'number' ? programFamilyName(familyInput) : familyInput)),
    };
    const normalizedKey = buildNormalizedBatchInput(batchInput, { defaultProgramFamily }, clipInterner);
    const drawItem = buildDrawItemForEntry(soa, entry, normalizedKey, idAllocator);
    items.push(drawItem);
    slotMeta.set(drawItem.id, {
      nodeKey: entry.nodeKey,
      nodeId: entry.nodeId,
      soaIndex: entry.soaIndex,
      slotId: entry.slotId,
      slotIndexInPool: entry.slotIndexInPool,
      batchKeyWords: normalizedKeyToBatchWords(normalizedKey),
      programFamily: drawItem.programFamily,
    });
    slotIdToPoolIndex.set(entry.slotId, entry.slotIndexInPool);
    slotIdToSlotSpan.set(entry.slotId, options.slotSpan !== undefined ? options.slotSpan : DEFAULT_SLOT_SPAN);
  }

  const plan = buildDrawPlan(items, { clipInterner });
  const slotSpan = options.slotSpan !== undefined ? requirePositiveInt(options.slotSpan, 'options.slotSpan') : DEFAULT_SLOT_SPAN;
  const resolvedSlotSpan = options.slotSpan !== undefined
    ? resolveSlotSpan(maxEntryStride, { slotSpan: Math.max(slotSpan, options.stride || 0) })
    : resolveSlotSpan(maxEntryStride);

  const ibOpts = {
    slotSpan: resolvedSlotSpan,
    baseByteOffset: poolByteOffset,
    packedBaseByteOffset: options.packedBaseByteOffset || 0,
    poolSlotIndexResolver: options.poolSlotIndexResolver || ((slotId) => {
      const mapped = slotIdToPoolIndex.get(slotId);
      return mapped !== undefined ? mapped : slotId;
    }),
  };
  if (options.stride !== undefined) ibOpts.stride = requirePositiveInt(options.stride, 'options.stride');
  const ib = buildOrderIb(plan, ibOpts);

  const drawCalls = plan.stats.drawCalls;
  const instancedDrawCalls = plan.stats.instancedDrawCalls;
  const commandCounts = plan.commands.filter((c) => c.kind !== 'barrier').map((c) => c.count);

  const slotIndexInPoolByNodeKey = new Map();
  for (const entry of entries) {
    if (!entry.overflow) slotIndexInPoolByNodeKey.set(entry.nodeKey, entry.slotIndexInPool);
  }

  return {
    plan,
    drawPlan: plan,
    drawItems: items,
    items,
    commands: plan.commands,
    orderIndex: ib.orderIndex,
    ib,
    orderIb: ib,
    slotRange: ib.slotRange,
    slotToPack: ib.slotToPack,
    packToSlot: ib.packToSlot,
    runs: ib.runs,
    slotByteRanges: ib.slotRange,
    slotMeta,
    slotIdToPoolIndex,
    slotIdToSlotSpan,
    slotIndexInPoolByNodeKey,
    slotMap: slotIndexInPoolByNodeKey,
    slotSpan: ib.slotSpan,
    poolByteOffset: ib.poolBaseByteOffset,
    poolByteLength: entries.length > 0 ? Math.max(ib.poolByteLength, capacitySlots !== null ? capacitySlots * ib.slotSpan : 0) : ib.poolByteLength,
    batchGroups: summarizeBatchGroups(plan),
    slotReassignments: resolved.slotReassignments,
    slotConflicts: resolved.slotConflicts,
    stats: {
      ...plan.stats,
      drawCalls,
      instancedDrawCalls,
      mappedCount: items.length,
      unmappedCount,
      overflowCount,
      commandCounts,
    },
    drawCalls,
    instanceCount: plan.stats.instanceCount,
    mappedCount: items.length,
    unmappedCount,
    overflowCount,
  };
}

export function buildPackedUploadsFromSoa(drawPlanResult, dirtyRangesBySlot, options = {}) {
  if (!drawPlanResult || !drawPlanResult.ib) {
    throw new TypeError('buildPackedUploadsFromSoa: expected result from buildDrawPlanFromSoa with ib');
  }
  return buildPackedSubmissions(drawPlanResult.ib, dirtyRangesBySlot, { ...(options || {}) });
}

export { diffOrderIndex };

// ---------------------------------------------------------------------------
// SceneBuilder adapter

function stableComponentIdForKey(nodeKey) {
  return `soa-comp:${typeof nodeKey}:${String(nodeKey)}`;
}

function writePatchesToPoolSlot(builder, slotIdxInSpan, slotSpan, stride, patches, options = {}) {
  const poolBytes = builder.poolBytes;
  const slotByteBase = slotIdxInSpan * slotSpan;
  const dirtyIntervals = [];
  for (const patch of patches) {
    if (patch.byteOffset < 0 || patch.byteOffset + patch.values.length * 4 > stride) continue;
    const tmp = new Float32Array(patch.values.length);
    for (let j = 0; j < patch.values.length; j += 1) tmp[j] = patch.values[j];
    const tmpBytes = new Uint8Array(tmp.buffer);
    const start = slotByteBase + patch.byteOffset;
    for (let b = 0; b < tmpBytes.length; b += 4) {
      if (poolBytes[start + b] !== tmpBytes[b]
        || poolBytes[start + b + 1] !== tmpBytes[b + 1]
        || poolBytes[start + b + 2] !== tmpBytes[b + 2]
        || poolBytes[start + b + 3] !== tmpBytes[b + 3]) {
        dirtyIntervals.push([patch.byteOffset + b, patch.byteOffset + b + 4]);
      }
    }
    poolBytes.set(tmpBytes, start);
  }
  const merged = mergeByteRanges(dirtyIntervals, options.mergeGapBytes || 0);
  for (const [s, e] of merged) {
    builder.uploadTracker.markInstanceFieldDirty(slotIdxInSpan, s, e - s);
  }
  return merged;
}

function computeSpecProfileKey(spec, options, builder) {
  const normalizedKey = buildNormalizedBatchInput(spec, options, builder ? builder.clipInterner : null);
  const familyInput = resolveSpecProgramFamilyInput(spec, options);
  const stride = spec.stride !== undefined ? spec.stride : resolveInstanceStride(familyInput);
  const renderGroupChain = Array.isArray(spec.renderGroupChain) ? spec.renderGroupChain : (spec.renderGroupChain ? [spec.renderGroupChain] : []);
  const barrier = normalizeBarrierForInput(spec);
  const passIsland = barrier !== undefined ? null : (spec.passIsland !== undefined && spec.passIsland !== null ? normalizeIslandForInput(spec.passIsland) : null);
  const positioned = spec.positioned !== undefined ? Boolean(spec.positioned) : (spec.isOutOfFlow === true);
  const single = spec.single === true;
  const unbatchable = spec.unbatchable === true;
  const textPass = spec.textPass === true;
  const zClass = spec.zIndex === undefined || spec.zIndex === null ? (spec.zClass !== undefined ? spec.zClass : 'zero') : null;
  return {
    key: JSON.stringify({
      normalizedKey,
      stride,
      positioned,
      renderGroupChain,
      barrier: barrier !== undefined ? (typeof barrier === 'string' ? barrier : JSON.stringify(barrier)) : null,
      barrierKind: spec.barrierKind || null,
      passIsland,
      single,
      unbatchable,
      textPass,
      zClass,
    }),
    normalizedKey,
    stride,
    positioned,
    renderGroupChain,
    barrier,
    passIsland,
    single,
    unbatchable,
    textPass,
    zClass,
  };
}

function registerProfileTemplate(builder, profile, templateCache) {
  const cached = templateCache.get(profile.key);
  if (cached) return cached;

  const nk = profile.normalizedKey;
  const programFamily = programFamilyName(nk.programKind);
  const templateId = `soa-tpl-${templateCache.size + 1}`;
  const src = profile.sourceSpec || {};
  const item = {
    localRect: [0, 0, 1, 1],
    primitiveKind: src.primKind !== undefined ? String(src.primKind) : primitiveKindOf(src),
    programFamily,
    blendMode: blendModeName(nk.blendState),
    textureSet: [nk.texBinding, nk.auxTexId],
    samplerMode: nk.samplerMode,
    scissorId: nk.scissorId,
    fragVariant: nk.fragVariant,
    clipSetId: nk.clipSetId,
    positioned: profile.positioned,
    subOrder: 0,
    stride: profile.stride,
  };
  if (profile.passIsland !== null) item.passIsland = profile.passIsland;
  if (profile.renderGroupChain.length > 0) item.renderGroupChain = profile.renderGroupChain;
  if (profile.barrier !== undefined) {
    item.barrier = profile.barrier;
    if (src.barrierKind !== undefined) item.barrierKind = src.barrierKind;
  }
  if (profile.single) item.single = true;
  if (profile.unbatchable) item.unbatchable = true;
  if (profile.textPass) item.textPass = true;
  if (src.zClass !== undefined && src.zIndex === undefined) item.zClass = src.zClass;
  if (src.zIndex !== undefined && src.zIndex !== null) item.zIndex = src.zIndex;
  if (src.positioned !== undefined || src.isOutOfFlow !== undefined) {
    item.positioned = src.positioned !== undefined ? Boolean(src.positioned) : Boolean(src.isOutOfFlow);
    item.isOutOfFlow = Boolean(src.isOutOfFlow || src.positioned);
  }

  builder.registerTemplateDrawItems(templateId, [item]);
  const entry = { templateId, item };
  templateCache.set(profile.key, entry);
  return entry;
}

function patchSceneBuilderDrawItemRects(frame, nodeKeyByComponentId, soa, mappingSpecByNodeKey) {
  const itemsOut = [];
  for (const cmd of frame.plan.commands) {
    if (cmd.kind === 'barrier' || !Array.isArray(cmd.items)) continue;
    for (const rawItem of cmd.items) {
      const nodeKey = rawItem.componentId && nodeKeyByComponentId ? findNodeKeyForComp(nodeKeyByComponentId, rawItem.componentId) : undefined;
      if (nodeKey !== undefined && mappingSpecByNodeKey.has(nodeKey)) {
        const idx = mappingSpecByNodeKey.get(nodeKey).soaIndex;
        rawItem.nodeKey = nodeKey;
        rawItem.rect = Object.freeze([soa.x(idx), soa.y(idx), soa.w(idx), soa.h(idx)]);
        rawItem.width = soa.w(idx);
        rawItem.height = soa.h(idx);
      }
      itemsOut.push(rawItem);
    }
  }
  return itemsOut;
}

function findNodeKeyForComp(map, componentId) {
  for (const [k, v] of map) {
    if (v === componentId) return k;
  }
  return undefined;
}

export function commitSceneBuilderFromSoa(boxesSoA, mapping, builderOrOptions = {}, maybeOptions = {}) {
  const builderGiven = builderOrOptions && typeof builderOrOptions.commitFrame === 'function';
  const builder = builderGiven ? builderOrOptions : createSceneBuilder(builderOrOptions && typeof builderOrOptions === 'object' ? builderOrOptions : {});
  const options = (maybeOptions && typeof maybeOptions === 'object') ? maybeOptions : {};

  const soa = readKernelSoa(boxesSoA);
  const mapUnmapped = options.mapUnmapped !== undefined ? Boolean(options.mapUnmapped) : mapping == null;
  const defaultProgramFamily = options.defaultProgramFamily || options.programFamily || 'vec-a';
  const templateCache = options.templateCache instanceof Map ? options.templateCache : new Map();
  const capacitySlots = options.capacitySlots !== undefined && options.capacitySlots !== null
    ? requirePositiveInt(options.capacitySlots, 'options.capacitySlots')
    : null;

  const lookupSpec = (nodeKey, nodeId) => {
    if (mapping == null) return undefined;
    if (typeof mapping === 'function') {
      const r = mapping(nodeKey);
      return r !== undefined ? r : mapping(nodeId);
    }
    if (mapping instanceof Map) {
      if (mapping.has(nodeKey)) return mapping.get(nodeKey);
      if (mapping.has(String(nodeKey))) return mapping.get(String(nodeKey));
      return mapping.get(nodeId);
    }
    if (Array.isArray(mapping)) {
      for (const e of mapping) {
        if (!e || typeof e !== 'object') continue;
        const k = e.nodeKey !== undefined ? e.nodeKey : e.key;
        if (k === nodeKey || String(k) === String(nodeKey)) return e;
      }
      return undefined;
    }
    if (typeof mapping === 'object') {
      if (Object.prototype.hasOwnProperty.call(mapping, nodeKey)) return mapping[nodeKey];
      const sk = String(nodeKey);
      if (Object.prototype.hasOwnProperty.call(mapping, sk)) return mapping[sk];
      if (Object.prototype.hasOwnProperty.call(mapping, nodeId)) return mapping[nodeId];
    }
    return undefined;
  };

  const presentComponentIds = new Set();
  const entriesByComponentId = new Map();
  const componentIdByNodeKey = new Map();
  const slotMap = new Map();
  const slotIdByNodeKey = new Map();
  let unmappedCount = 0;
  let overflowCount = 0;

  const rawCandidates = [];
  for (let i = 0; i < soa.boxCount; i += 1) {
    const nodeKey = soa.nodeKeys[i];
    let spec = lookupSpec(nodeKey, soa.nodeIds[i]);
    if (spec === false || (spec == null && !mapUnmapped)) {
      unmappedCount += 1;
      continue;
    }
    if (typeof spec === 'number') spec = { instanceSlot: spec };
    spec = spec || {};
    if (capacitySlots !== null && rawCandidates.length >= capacitySlots) {
      overflowCount += 1;
      continue;
    }
    rawCandidates.push({ soaIndex: i, nodeKey, spec });
  }

  for (const candidate of rawCandidates) {
    const { soaIndex, nodeKey, spec } = candidate;
    const componentId = stableComponentIdForKey(nodeKey);
    presentComponentIds.add(componentId);
    componentIdByNodeKey.set(nodeKey, componentId);

    const profile = computeSpecProfileKey({ ...spec, defaultProgramFamily }, { defaultProgramFamily }, builder);
    profile.barrierKindValue = spec.barrierKind;
    profile.sourceSpec = spec;
    const tplEntry = registerProfileTemplate(builder, profile, templateCache);

    const existing = builder.components.get(componentId) || null;
    if (existing && existing._soaProfileKey !== profile.key) {
      const oldSlots = existing.items.map((it) => it.slotId - builder.firstSlotId);
      builder.removeComponent(componentId);
      for (const oldSlotIdx of oldSlots) markSlotBytesZeroAndDirty(builder, oldSlotIdx);
    }

    const isBarrierComponent = profile.barrier !== undefined;
    if (!builder.components.has(componentId)) {
      builder.addComponent({
        componentId,
        templateId: tplEntry.templateId,
        originX: 0,
        originY: 0,
        visible: spec.visible !== false,
        zIndex: spec.zIndex !== undefined ? spec.zIndex : (spec.zClass !== undefined && typeof spec.zClass === 'number' ? spec.zClass : 0),
      });
      builder.components.get(componentId)._soaProfileKey = profile.key;
    } else {
      builder.updateComponent(componentId, {
        visible: spec.visible !== false,
        zIndex: spec.zIndex !== undefined ? spec.zIndex : 0,
        originX: 0,
        originY: 0,
      });
    }

    entriesByComponentId.set(componentId, { nodeKey, spec, soaIndex, isBarrierComponent });
    slotMap.set(nodeKey, builder.getInstanceSlot(componentId) - builder.firstSlotId);
    slotIdByNodeKey.set(nodeKey, builder.getInstanceSlot(componentId));
  }

  if (options.removeMissing !== false) {
    for (const comp of Array.from(builder.components.values())) {
      if (comp._soaProfileKey === undefined) continue;
      if (!presentComponentIds.has(comp.componentId)) {
        const oldSlots = comp.items.map((it) => it.slotId - builder.firstSlotId);
        builder.removeComponent(comp.componentId);
        for (const oldSlotIdx of oldSlots) markSlotBytesZeroAndDirty(builder, oldSlotIdx);
      }
    }
  }

  if (options.markInitialUploads === true) {
    builder.markAllInitialUploads();
  }

  const viewport = options.viewport !== undefined ? options.viewport : null;
  const commitOpts = { cull: options.cull === true };
  if (viewport !== null && options.cull !== false) commitOpts.cull = true;
  const frame = builder.commitFrame(viewport, commitOpts);

  // After commitFrame (which runs _syncOriginField), write all authoritative instance bytes
  // directly from computeSoaFieldPatches into SceneBuilder's poolBytes and mark only differing
  // bytes in its UploadTracker. This writes opacity @40 and primParam @44 (which SceneBuilder's
  // own scalar writeAt skips), exact content layout ('edges' or 'xywh'), primMode/subFlags, etc.
  const slotSpan = builder._poolSpan();
  const nodeKeyByComponentId = new Map();
  for (const [nodeKey, compId] of componentIdByNodeKey) nodeKeyByComponentId.set(nodeKey, compId);

  const occupiedSlots = new Set();
  for (const [compId, entry] of entriesByComponentId) {
    const comp = builder.components.get(compId);
    if (!comp) continue;
    const specStride = entry.spec.stride !== undefined ? entry.spec.stride
      : resolveInstanceStride(resolveSpecProgramFamilyInput(entry.spec, { defaultProgramFamily }));
    if (specStride > slotSpan) {
      throw new RangeError(`SceneBuilder pool slotSpan ${slotSpan} is smaller than instance stride ${specStride}`);
    }
    const entryStride = specStride;
    for (const item of comp.items) {
      const slotIdxInSpan = item.slotId - builder.firstSlotId;
      occupiedSlots.add(slotIdxInSpan);
      if (entry.isBarrierComponent) continue;
      const patches = computeSoaFieldPatches(soa, entry.soaIndex, entry.spec, {
        stride: entryStride,
        defaultProgramFamily,
      });
      writePatchesToPoolSlot(builder, slotIdxInSpan, slotSpan, entryStride, patches, {
        mergeGapBytes: options.maxMergeGapBytes !== undefined ? options.maxMergeGapBytes : 0,
      });
    }
  }

  // Zero any pool slots not currently occupied by an active component so removed nodes never
  // leave ghost rectangle bytes in GPU memory.
  for (let slotIdx = 0; slotIdx < builder._poolSlotCount; slotIdx += 1) {
    if (occupiedSlots.has(slotIdx)) continue;
    zeroSlotIfNonZero(builder, slotIdx, slotSpan, builder.slotStride);
  }

  const candidateByNodeKey = new Map();
  for (const c of rawCandidates) candidateByNodeKey.set(c.nodeKey, c);
  const drawItems = patchSceneBuilderDrawItemRects(frame, nodeKeyByComponentId, soa, candidateByNodeKey);

  const dirtyBySlot = builder.uploadTracker.getDirtyRangesBySlot();
  const mergeGap = options.maxMergeGapBytes !== undefined ? options.maxMergeGapBytes : builder.maxMergeGapBytes;
  const poolByteIntervals = [];
  for (const [slotIdx, ranges] of dirtyBySlot) {
    const base = builder.baseByteOffset + slotIdx * slotSpan;
    for (const [s, e] of ranges) poolByteIntervals.push([base + s, base + e]);
  }
  const poolByteRanges = mergeByteRanges(poolByteIntervals, mergeGap);

  const uploadBatches = buildUploadBatches(dirtyBySlot, {
    strideBytes: builder.slotStride,
    slotSpan,
    poolBaseByteOffset: builder.baseByteOffset,
    maxMergeGapBytes: mergeGap,
    poolByteLength: slotSpan * Math.max(1, builder._poolSlotCount),
  });

  return {
    builder,
    frame,
    plan: frame.plan,
    orderIndex: frame.orderIndex,
    ib: frame.ib,
    slotRange: frame.slotRange,
    slotToPack: frame.slotToPack,
    packToSlot: frame.packToSlot,
    runs: frame.runs,
    slotByteRanges: frame.slotByteRanges,
    stats: frame.stats,
    drawCalls: frame.stats.drawCalls,
    drawItems,
    dirtyRangesBySlot: dirtyBySlot,
    dirtyByteRanges: poolByteRanges,
    poolByteRanges,
    dirtyBytes: poolByteRanges.reduce((acc, [s, e]) => acc + (e - s), 0),
    uploadBatches,
    uploadSpanBytes: uploadBatches.uploadBytes,
    poolBytes: builder.getPoolBytes(),
    poolF32: builder.poolF32,
    slotSpan,
    poolByteOffset: builder.baseByteOffset,
    poolSlotCount: builder._poolSlotCount,
    overflowCount,
    unmappedCount,
    slotMap,
    slotIdByNodeKey,
    componentIdByNodeKey,
    getPoolSlotForKey: (key) => (slotMap.has(key) ? slotMap.get(key) : null),
  };
}

function markSlotBytesZeroAndDirty(builder, slotIdxInSpan) {
  zeroSlotIfNonZero(builder, slotIdxInSpan, builder._poolSpan(), builder.slotStride);
}

function zeroSlotIfNonZero(builder, slotIdxInSpan, slotSpan, strideBytes) {
  const poolBytes = builder.poolBytes;
  const start = slotIdxInSpan * slotSpan;
  let hasNonZero = false;
  for (let i = 0; i < strideBytes; i += 1) {
    if (poolBytes[start + i] !== 0) {
      hasNonZero = true;
      break;
    }
  }
  if (hasNonZero) {
    poolBytes.fill(0, start, start + strideBytes);
    builder.uploadTracker.markInstanceFieldDirty(slotIdxInSpan, 0, strideBytes);
  }
}

export function soaColumnSnapshot(soaInput) {
  const soa = readKernelSoa(soaInput);
  const rows = new Array(soa.boxCount);
  for (let i = 0; i < soa.boxCount; i += 1) {
    rows[i] = {
      nodeKey: soa.nodeKeys[i],
      nodeId: soa.nodeIds[i],
      x: soa.x(i),
      y: soa.y(i),
      w: soa.w(i),
      h: soa.h(i),
      contentX: soa.contentX(i),
      contentY: soa.contentY(i),
      contentW: soa.contentW(i),
      contentH: soa.contentH(i),
      baselineY: soa.baselineY(i),
      flags: soa.flags(i),
      lineCount: soa.lineCount(i),
      rect: [soa.x(i), soa.y(i), soa.w(i), soa.h(i)],
    };
  }
  return rows;
}
