// Kernel boxesSoA -> render-plan draw items -> buildDrawPlan / createSceneBuilder -> order-IB.
// Pure JS, browser-safe: no Node built-ins, no host globals, no WebGL calls.

import { buildDrawPlan } from '../order.mjs';
import {
  buildOrderIb,
  buildPackedSubmissions,
  diffOrderIndex,
  VEC_STRIDE,
  TEX_STRIDE,
} from '../order-ib.mjs';
import {
  normalizeBatchKey,
  normalizeProgramKind,
  programFamilyName,
  blendModeName,
} from '../batch-key.mjs';
import {
  createNumericClipInterner,
  createSceneBuilder,
  VEC_OFFSETS,
  TEX_OFFSETS,
} from '../../scene-assembler/scene-builder.mjs';
import { buildUploadBatches } from '../../scene-assembler/dirty-upload.mjs';
import {
  readKernelSoa,
  resolveSoaMapping,
  resolveInstanceFamily,
  resolvePrimMode,
  requireNonNegativeInt,
  requirePositiveInt,
} from './instance-mapping.mjs';

const PRIMITIVE_KIND_BY_PRIM_MODE = Object.freeze({
  0: 'rect',
  1: 'ring',
  2: 'gradient',
  3: 'dashRing',
});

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
  const mode = resolvePrimMode(spec);
  return PRIMITIVE_KIND_BY_PRIM_MODE[mode] || 'rect';
}

function buildBatchKeyInput(spec, defaultProgramFamily, defaultClipInterner) {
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
    if (spec.primKind === 'glyph' || spec.primKind === 'image' || spec.primKind === 'text') {
      input.programFamily = 'tex-b';
    } else {
      input.programFamily = defaultProgramFamily || 'vec-a';
    }
  } else if (input.programFamily === undefined && input.programKind !== undefined) {
    input.programFamily = programFamilyName(normalizeProgramKind(input.programKind));
  }

  if (input.textureSet === undefined && (input.texBinding !== undefined || input.auxTexId !== undefined)) {
    input.textureSet = [input.texBinding || 0, input.auxTexId || 0];
    delete input.texBinding;
    delete input.auxTexId;
  }

  if (input.blendMode !== undefined && input.blendState !== undefined) {
    // normalizeBatchKey validates that they agree; leave both for validation.
  } else if (input.blendMode === undefined && input.blendState === undefined) {
    input.blendMode = 'straight-alpha';
  }

  const clipChain = spec.clipChain !== undefined ? spec.clipChain : spec.clips;
  if (input.clipSetId === undefined) {
    if (clipChain !== undefined && clipChain !== null) {
      input.clipSetId = defaultClipInterner.internClipSet(clipChain);
    } else {
      input.clipSetId = 0;
    }
  }
  return normalizeBatchKey(input);
}

function buildDrawItemForEntry(soa, entry, normalizedKey, idAllocator) {
  const i = entry.soaIndex;
  const spec = entry.spec;
  const key = normalizedKey;
  const programFamily = programFamilyName(key.programKind);
  const family = resolveInstanceFamily(programFamily);
  const id = idAllocator(spec.id !== undefined ? spec.id : `soa-${String(entry.nodeKey)}`);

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

  if (key.targetId !== 0) {
    const island = spec.passIsland !== undefined ? spec.passIsland : null;
    if (island && typeof island === 'object' && island.kind) {
      item.passIsland = island;
      delete item.targetId;
    }
  }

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
  if (spec.renderGroupChain !== undefined) item.renderGroupChain = spec.renderGroupChain;
  if (spec.barrier !== undefined) item.barrier = spec.barrier;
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
// Items sharing program/blend/texture/clip/island in the same sorted run merge into one instanced command.
export function buildDrawPlanFromSoa(boxesSoA, mapping, options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('buildDrawPlanFromSoa: options must be an object');
  }
  const clipInterner = options.clipInterner || createNumericClipInterner();
  const defaultProgramFamily = options.programFamily || 'vec-a';
  const capacitySlots = options.capacitySlots !== undefined
    ? requirePositiveInt(options.capacitySlots, 'options.capacitySlots')
    : (options.poolSlotCapacity !== undefined ? requirePositiveInt(options.poolSlotCapacity, 'options.poolSlotCapacity') : null);

  const resolved = resolveSoaMapping(boxesSoA, mapping, {
    ...options,
    defaultSpec: options.defaultSpec || {},
  });
  const { soa, entries } = resolved;
  let unmappedCount = resolved.unmappedCount;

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
  let overflowCount = 0;
  let keptInPoolCount = 0;

  for (const entry of entries) {
    if (!Number.isInteger(entry.slotIndexInPool) || entry.slotIndexInPool < 0) {
      unmappedCount += 1;
      continue;
    }
    if (capacitySlots !== null && entry.slotIndexInPool >= capacitySlots) {
      overflowCount += 1;
      continue;
    }
    const normalizedKey = buildBatchKeyInput(entry.spec, defaultProgramFamily, clipInterner);
    const drawItem = buildDrawItemForEntry(soa, entry, normalizedKey, idAllocator);
    items.push(drawItem);
    slotMeta.set(drawItem.id, {
      nodeKey: entry.nodeKey,
      nodeId: entry.nodeId,
      soaIndex: entry.soaIndex,
      slotId: entry.slotId,
      slotIndexInPool: entry.slotIndexInPool,
      batchKeyWords: normalizedKey ? normalizedKeyWords(normalizedKey) : null,
      programFamily: drawItem.programFamily,
    });
    slotIdToPoolIndex.set(entry.slotId, entry.slotIndexInPool);
    keptInPoolCount += 1;
  }

  const plan = buildDrawPlan(items, { clipInterner });
  const stride = options.stride !== undefined ? requirePositiveInt(options.stride, 'options.stride') : VEC_STRIDE;
  const slotSpan = options.slotSpan !== undefined ? requirePositiveInt(options.slotSpan, 'options.slotSpan') : stride;
  const ibOpts = {
    stride,
    slotSpan: Math.max(slotSpan, stride),
    baseByteOffset: options.poolByteOffset !== undefined ? options.poolByteOffset : (options.baseByteOffset || 0),
    packedBaseByteOffset: options.packedBaseByteOffset || 0,
    poolSlotIndexResolver: options.poolSlotIndexResolver || ((slotId) => {
      const mapped = slotIdToPoolIndex.get(slotId);
      return mapped !== undefined ? mapped : slotId;
    }),
  };
  const ib = buildOrderIb(plan, ibOpts);

  const drawCalls = plan.stats.drawCalls;
  const instancedDrawCalls = plan.stats.instancedDrawCalls;
  const commandCounts = plan.commands.filter((c) => c.kind !== 'barrier').map((c) => c.count);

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
    slotIndexInPoolByNodeKey: resolved.entries.reduce((map, entry) => {
      map.set(entry.nodeKey, entry.slotIndexInPool);
      return map;
    }, new Map()),
    batchGroups: summarizeBatchGroups(plan),
    stats: {
      ...plan.stats,
      drawCalls,
      instancedDrawCalls,
      mappedCount: keptInPoolCount,
      unmappedCount,
      overflowCount,
      commandCounts,
    },
    drawCalls,
    instanceCount: plan.stats.instanceCount,
    mappedCount: keptInPoolCount,
    unmappedCount,
    overflowCount,
  };
}

function normalizedKeyWords(normalizedKey) {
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

export function buildPackedUploadsFromSoa(drawPlanResult, dirtyRangesBySlot, options = {}) {
  if (!drawPlanResult || !drawPlanResult.ib) {
    throw new TypeError('buildPackedUploadsFromSoa: expected result from buildDrawPlanFromSoa with ib');
  }
  const opts = { coordinateSpace: 'instance', ...options };
  return buildPackedSubmissions(drawPlanResult.ib, dirtyRangesBySlot, opts);
}

export { diffOrderIndex };

function writeScalarPoolFieldIfChanged(builder, compId, byteOffset, value, requireInteger) {
  const comp = builder.components.get(compId);
  if (!comp || comp.items.length === 0) return false;
  const f32 = new Float32Array(1);
  f32[0] = requireInteger ? Math.round(value) : value;
  const bytes = new Uint8Array(f32.buffer);
  const span = builder._poolSpan();
  const poolBytes = builder.poolBytes;
  let changedAny = false;
  for (const item of comp.items) {
    if (item.template.barrier) continue;
    const slotIdxInSpan = item.slotId - builder.firstSlotId;
    const start = slotIdxInSpan * span + byteOffset;
    let differs = false;
    for (let i = 0; i < 4; i += 1) {
      if (poolBytes[start + i] !== bytes[i]) {
        differs = true;
        break;
      }
    }
    if (differs) {
      poolBytes.set(bytes, start);
      builder.uploadTracker.markInstanceFieldDirty(slotIdxInSpan, byteOffset, 4);
      changedAny = true;
    }
  }
  return changedAny;
}

function mergeAbsoluteIntervals(intervals, maxGapBytes = 0) {
  if (intervals.length === 0) return [];
  intervals.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const out = [];
  for (const [s, e] of intervals) {
    if (e <= s) continue;
    const last = out[out.length - 1];
    if (last && s - last[1] <= maxGapBytes) {
      if (e > last[1]) last[1] = e;
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

// Feeds SoA boxes into a real createSceneBuilder instance using 'rect' field bindings so
// SceneBuilder owns draw batching, order-ib, pool bytes, and dirty-upload UploadTracker batches.
// Never consumes/clears the tracker's dirty state; caller calls consumeUploads() after GPU upload.
export function commitSceneBuilderFromSoa(boxesSoA, mapping, builderOrOptions = {}, maybeOptions = {}) {
  const builderGiven = builderOrOptions && typeof builderOrOptions.commitFrame === 'function';
  const builder = builderGiven ? builderOrOptions : createSceneBuilder(builderOrOptions);
  const options = builderGiven
    ? (maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {})
    : (maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {});

  const soa = readKernelSoa(boxesSoA);
  const mapUnmapped = options.mapUnmapped !== undefined ? Boolean(options.mapUnmapped) : mapping == null;
  const defaultProgramFamily = options.programFamily || 'vec-a';
  const slotCache = options.slotCache instanceof Map ? options.slotCache : new Map();
  const componentByKey = options.componentCache instanceof Map ? options.componentCache : new Map();
  const componentTemplateIdByKey = options.componentTemplateCache instanceof Map ? options.componentTemplateCache : new Map();
  const templateCache = options.templateCache instanceof Map ? options.templateCache : new Map();

  const profileForSpec = (spec) => {
    const programFamily = resolveProgramFamilyFromSpec(spec, defaultProgramFamily);
    const family = resolveInstanceFamily(programFamily);
    const stride = family === 'vec' ? VEC_STRIDE : (spec.stride || TEX_STRIDE);
    const rectOffset = family === 'vec' ? VEC_OFFSETS.RECT : TEX_OFFSETS.RECT;
    const contentOffset = resolveContentByteOffset(spec);
    const baselineByteOffset = spec.baselineByteOffset !== undefined && spec.baselineByteOffset !== null
      ? spec.baselineByteOffset
      : (spec.content && typeof spec.content === 'object' && spec.content.baselineByteOffset !== undefined
        ? spec.content.baselineByteOffset : null);
    const lineCountByteOffset = spec.lineCountByteOffset !== undefined && spec.lineCountByteOffset !== null
      ? spec.lineCountByteOffset
      : null;

    const key = JSON.stringify({
      programFamily,
      blendMode: spec.blendMode || 'straight-alpha',
      textureSet: spec.textureSet !== undefined ? spec.textureSet : (spec.texBinding || 0),
      primKind: spec.primKind || spec.primitiveKind || 'rect',
      subFlags: spec.subFlags || 0,
      color: spec.colorRgba || spec.color || null,
      radii: spec.radii || spec.borderRadius || null,
      opacity: spec.opacity !== undefined ? spec.opacity : 1,
      contentOffset,
      baselineByteOffset,
      lineCountByteOffset,
      positioned: spec.positioned === true,
      zIndex: spec.zIndex || 0,
      stride,
      single: spec.single === true,
    });
    const cached = templateCache.get(key);
    if (cached) return cached;

    const limits = [rectOffset + 16];
    if (contentOffset !== null) limits.push(contentOffset + 16);
    if (baselineByteOffset !== null) limits.push(baselineByteOffset + 4);
    if (lineCountByteOffset !== null) limits.push(lineCountByteOffset + 4);
    if (Math.max(...limits) > stride) {
      throw new RangeError(`SceneBuilder SoA template field offsets exceed stride ${stride}`);
    }

    const fieldBindings = [
      { slotName: 'boxRect', kind: 'rect', fieldByteOffset: rectOffset },
    ];
    if (contentOffset !== null) {
      fieldBindings.push({ slotName: 'contentRect', kind: 'rect', fieldByteOffset: contentOffset });
    }

    const templateId = `soa-tpl-${templateCache.size + 1}`;
    const templateItem = {
      localRect: [0, 0, 1, 1],
      primitiveKind: spec.primKind || spec.primitiveKind || 'rect',
      programFamily,
      blendMode: spec.blendMode || 'straight-alpha',
      textureSet: spec.textureSet !== undefined ? spec.textureSet : (spec.texBinding || 0),
      positioned: spec.positioned === true,
      subOrder: 0,
      zIndex: spec.zIndex || 0,
      fieldBindings,
    };
    if (spec.radii !== undefined || spec.borderRadius !== undefined) {
      templateItem.radii = spec.radii !== undefined ? spec.radii : spec.borderRadius;
    }
    if (spec.colorRgba !== undefined || spec.color !== undefined) {
      templateItem.color = spec.colorRgba !== undefined ? spec.colorRgba : spec.color;
    }
    if (spec.single === true) templateItem.single = true;
    builder.registerTemplateDrawItems(templateId, [templateItem]);
    const entry = { templateId, contentOffset, baselineByteOffset, lineCountByteOffset, rectOffset };
    templateCache.set(key, entry);
    return entry;
  };

  let nextFallbackSlot = options.firstSlotIndex !== undefined ? options.firstSlotIndex : 0;
  const claimComponentKey = (nodeKey, spec) => {
    if (spec.instanceSlot !== undefined) return `explicit-${spec.instanceSlot}`;
    if (!slotCache.has(nodeKey)) {
      while (Array.from(componentByKey.keys()).some((k) => slotCache.get(k) === nextFallbackSlot)) nextFallbackSlot += 1;
      slotCache.set(nodeKey, nextFallbackSlot);
      nextFallbackSlot += 1;
    }
    return `slot-${slotCache.get(nodeKey)}`;
  };

  let unmappedCount = 0;
  const presentComponentIds = new Set();
  for (let i = 0; i < soa.boxCount; i += 1) {
    const nodeKey = soa.nodeKeys[i];
    let spec = lookupMappingSpec(mapping, nodeKey, soa.nodeIds[i]);
    if (spec === false || (spec == null && !mapUnmapped)) {
      unmappedCount += 1;
      continue;
    }
    if (typeof spec === 'number') spec = { instanceSlot: spec };
    spec = spec || {};
    const profile = profileForSpec(spec);
    const componentId = `soa-comp-${claimComponentKey(nodeKey, spec)}`;
    presentComponentIds.add(componentId);

    const x = soa.x(i);
    const y = soa.y(i);
    const w = soa.w(i);
    const h = soa.h(i);
    const cx = soa.contentX(i);
    const cy = soa.contentY(i);
    const cw = soa.contentW(i);
    const ch = soa.contentH(i);
    const edges = { x0: x, y0: y, x1: x + w, y1: y + h };
    const contentEdges = { x0: cx, y0: cy, x1: cx + cw, y1: cy + ch };

    const boxEdges = { x0: edges.x0, y0: edges.y0, x1: edges.x1, y1: edges.y1 };
    const contentEdgesObj = { x0: contentEdges.x0, y0: contentEdges.y0, x1: contentEdges.x1, y1: contentEdges.y1 };
    const previousTemplateId = componentTemplateIdByKey.get(nodeKey);
    const existingComp = componentByKey.has(nodeKey) ? builder.components.get(componentByKey.get(nodeKey)) : null;
    const effectiveTemplateId = previousTemplateId !== undefined ? previousTemplateId : (existingComp ? existingComp.templateId : undefined);
    if (existingComp && (effectiveTemplateId !== profile.templateId || existingComp.componentId !== componentId)) {
      builder.removeComponent(existingComp.componentId);
      componentByKey.delete(nodeKey);
      componentTemplateIdByKey.delete(nodeKey);
    }
    if (!componentByKey.has(nodeKey)) {
      const slotsInit = { boxRect: boxEdges };
      if (profile.contentOffset !== null) {
        slotsInit.contentRect = contentEdgesObj;
      }
      builder.addComponent({
        componentId,
        templateId: profile.templateId,
        originX: 0,
        originY: 0,
        visible: spec.visible !== false,
        zIndex: spec.zIndex || 0,
        slots: slotsInit,
      });
      componentByKey.set(nodeKey, componentId);
      componentTemplateIdByKey.set(nodeKey, profile.templateId);
      for (const item of builder.components.get(componentId).items) {
        if (!item.template.barrier) {
          builder.uploadTracker.markInstanceFieldDirty(item.slotId - builder.firstSlotId, 0, item.stride);
        }
      }
      if (profile.baselineByteOffset !== null) {
        writeScalarPoolFieldIfChanged(builder, componentId, profile.baselineByteOffset, soa.baselineY(i), false);
      }
      if (profile.lineCountByteOffset !== null) {
        writeScalarPoolFieldIfChanged(builder, componentId, profile.lineCountByteOffset, soa.lineCount(i), true);
      }
    } else {
      const compId = componentByKey.get(nodeKey);
      builder.updateComponent(compId, { visible: spec.visible !== false, zIndex: spec.zIndex || 0 });
      builder.updateSlot(compId, 'boxRect', boxEdges);
      if (profile.contentOffset !== null) {
        builder.updateSlot(compId, 'contentRect', contentEdgesObj);
      }
      if (profile.baselineByteOffset !== null) {
        writeScalarPoolFieldIfChanged(builder, compId, profile.baselineByteOffset, soa.baselineY(i), false);
      }
      if (profile.lineCountByteOffset !== null) {
        writeScalarPoolFieldIfChanged(builder, compId, profile.lineCountByteOffset, soa.lineCount(i), true);
      }
    }
  }

  if (options.removeMissing !== false) {
    for (const [nodeKey, compId] of Array.from(componentByKey.entries())) {
      if (!presentComponentIds.has(compId)) {
        builder.removeComponent(compId);
        componentByKey.delete(nodeKey);
        componentTemplateIdByKey.delete(nodeKey);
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

  const slotSpan = builder._poolSpan();
  const dirtyBySlot = builder.uploadTracker.getDirtyRangesBySlot();
  const mergeGap = options.maxMergeGapBytes !== undefined ? options.maxMergeGapBytes : builder.maxMergeGapBytes;
  const poolByteIntervals = [];
  for (const [slotIdx, ranges] of dirtyBySlot) {
    const base = builder.baseByteOffset + slotIdx * slotSpan;
    for (const [s, e] of ranges) poolByteIntervals.push([base + s, base + e]);
  }
  const poolByteRanges = mergeAbsoluteIntervals(poolByteIntervals, mergeGap);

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
    stats: frame.stats,
    drawCalls: frame.stats.drawCalls,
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
    unmappedCount,
    componentByKey,
    componentTemplateCache: componentTemplateIdByKey,
    consumeUploads: (consumeOptions) => builder.consumeUploads(consumeOptions),
  };
}

function lookupMappingSpec(mapping, key, numericId) {
  if (mapping == null) return undefined;
  if (typeof mapping === 'function') {
    const byKey = mapping(key);
    return byKey !== undefined ? byKey : mapping(numericId);
  }
  if (mapping instanceof Map) {
    if (mapping.has(key)) return mapping.get(key);
    if (mapping.has(String(key))) return mapping.get(String(key));
    return mapping.get(numericId);
  }
  if (Array.isArray(mapping)) {
    for (const entry of mapping) {
      if (!entry || typeof entry !== 'object') continue;
      const k = entry.nodeKey !== undefined ? entry.nodeKey : (entry.key !== undefined ? entry.key : entry.externalKey);
      if (k === key || (typeof k === 'string' && k === String(key))) return entry;
    }
    return undefined;
  }
  if (typeof mapping === 'object') {
    if (Object.prototype.hasOwnProperty.call(mapping, key)) return mapping[key];
    const sk = String(key);
    if (Object.prototype.hasOwnProperty.call(mapping, sk)) return mapping[sk];
    if (Object.prototype.hasOwnProperty.call(mapping, numericId)) return mapping[numericId];
  }
  return undefined;
}

function resolveProgramFamilyFromSpec(spec, defaultProgramFamily) {
  if (spec.programFamily !== undefined && spec.programFamily !== null) return spec.programFamily;
  if (spec.programKind !== undefined && spec.programKind !== null) return spec.programKind;
  if (spec.primKind === 'glyph' || spec.primKind === 'image' || spec.primKind === 'text') return 'tex-b';
  return defaultProgramFamily;
}

function resolveContentByteOffset(spec) {
  if (spec.contentOffset !== undefined && spec.contentOffset !== null) return spec.contentOffset;
  if (spec.contentByteOffset !== undefined && spec.contentByteOffset !== null) return spec.contentByteOffset;
  if (typeof spec.content === 'number') return spec.content;
  if (spec.content && typeof spec.content === 'object' && spec.content.byteOffset !== undefined) {
    return spec.content.byteOffset;
  }
  return null;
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
