// Bridge from M71 audit kernel boxesSoA to render-plan instance batches, order-IB,
// scene-assembler draw plans / dirty uploads, and M65 gpu-uploader bufferSubData uploads.
// Pure JS, browser-safe: no Node built-ins, no host globals, no text codecs, no WebGL calls
// (inject a real WebGL2 context or a mock gl object into createInstanceBufferUploader).

import {
  VEC_STRIDE,
  TEX_STRIDE,
  buildOrderIb,
  diffOrderIndex,
} from '../order-ib.mjs';
import {
  createUploadTracker,
  buildUploadBatches,
  mergeByteRanges,
} from '../../scene-assembler/dirty-upload.mjs';
import {
  createSceneBuilder,
} from '../../scene-assembler/scene-builder.mjs';
import { createInstanceBufferUploader } from '../../gpu-uploader/index.mjs';
import {
  readKernelSoa,
  writeSoaBoxesToInstancePool,
  computeSoaFieldPatches,
  resolveSoaMapping,
  INSTANCE_FIELD_BYTE_OFFSETS,
  DEFAULT_KERNEL_SOA_COLUMNS,
  DEFAULT_KERNEL_SOA_STRIDE,
  PRIM_KIND_TO_MODE,
} from './instance-mapping.mjs';
import {
  buildDrawPlanFromSoa,
  buildPackedUploadsFromSoa,
  commitSceneBuilderFromSoa,
  soaColumnSnapshot,
} from './draw-plan-from-soa.mjs';

export {
  VEC_STRIDE,
  TEX_STRIDE,
  INSTANCE_FIELD_BYTE_OFFSETS,
  DEFAULT_KERNEL_SOA_COLUMNS,
  DEFAULT_KERNEL_SOA_STRIDE,
  PRIM_KIND_TO_MODE,
  readKernelSoa,
  writeSoaBoxesToInstancePool,
  computeSoaFieldPatches,
  resolveSoaMapping,
  buildDrawPlanFromSoa,
  buildPackedUploadsFromSoa,
  commitSceneBuilderFromSoa,
  soaColumnSnapshot,
};

export const PRIM_MODE = Object.freeze({
  FILL: 0,
  RING: 1,
  GRADIENT: 2,
  DASH_RING: 3,
  SHADOW_TEXTURE: 4,
});

function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(value)}`);
  }
  return value;
}

function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${String(value)}`);
  }
  return value;
}

// Uploads precomputed pool byte intervals [start, end) into a createInstanceBufferUploader
// backed by poolBytes and flushes them via gl.bufferSubData.
export function uploadPoolRangesWithBufferUploader(bufferUploader, poolBytes, ranges) {
  if (!bufferUploader || typeof bufferUploader.writeBytes !== 'function' || typeof bufferUploader.flushUploads !== 'function') {
    throw new TypeError('uploadPoolRangesWithBufferUploader: expected a createInstanceBufferUploader instance');
  }
  const normalized = [];
  for (const entry of ranges || []) {
    const start = Array.isArray(entry) ? entry[0] : entry.byteOffset;
    const end = Array.isArray(entry) ? entry[1] : (entry.byteEnd !== undefined ? entry.byteEnd : entry.byteOffset + entry.byteLength);
    if (end > start) normalized.push([start, end]);
  }
  if (normalized.length === 0) {
    return { calls: 0, bytesUploaded: 0, fullUploads: 0, ranges: [] };
  }
  for (const [start, end] of normalized) {
    const length = end - start;
    if (start < 0 || end > poolBytes.byteLength) {
      throw new RangeError(`uploadPoolRangesWithBufferUploader: range [${start}, ${end}) outside poolBytes (${poolBytes.byteLength})`);
    }
    bufferUploader.writeBytes(start, poolBytes.subarray(start, end), length);
  }
  const flushed = bufferUploader.flushUploads();
  return { ...flushed, ranges: normalized.map(([s, e]) => [s, e]) };
}

export class KernelSoaRenderBridge {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('createKernelSoaRenderBridge: options must be an object');
    }
    this.options = options;
    this.mode = options.mode || 'pool';
    if (this.mode !== 'pool' && this.mode !== 'scene-builder') {
      throw new RangeError(`createKernelSoaRenderBridge: mode must be 'pool' or 'scene-builder', got ${String(this.mode)}`);
    }

    this.stride = options.stride !== undefined ? requirePositiveInt(options.stride, 'options.stride') : VEC_STRIDE;
    this.slotSpan = options.slotSpan !== undefined
      ? requirePositiveInt(options.slotSpan, 'options.slotSpan')
      : (this.mode === 'scene-builder' ? Math.max(256, this.stride) : this.stride);
    if (this.slotSpan < this.stride) {
      throw new RangeError(`options.slotSpan (${this.slotSpan}) must be >= stride (${this.stride})`);
    }
    this.poolByteOffset = options.poolByteOffset !== undefined
      ? requireNonNegativeInt(options.poolByteOffset, 'options.poolByteOffset')
      : (options.baseByteOffset !== undefined ? requireNonNegativeInt(options.baseByteOffset, 'options.baseByteOffset') : 0);
    this.capacitySlots = options.capacitySlots !== undefined
      ? requirePositiveInt(options.capacitySlots, 'options.capacitySlots')
      : (options.poolSlotCapacity !== undefined
        ? requirePositiveInt(options.poolSlotCapacity, 'options.poolSlotCapacity')
        : (options.capacity !== undefined ? requirePositiveInt(options.capacity, 'options.capacity') : 64));
    this.overflowPolicy = options.overflowPolicy || 'count';
    if (this.overflowPolicy !== 'count' && this.overflowPolicy !== 'grow') {
      throw new RangeError(`overflowPolicy must be 'count' or 'grow', got ${String(this.overflowPolicy)}`);
    }
    this.maxMergeGapBytes = options.maxMergeGapBytes !== undefined
      ? requireNonNegativeInt(options.maxMergeGapBytes, 'options.maxMergeGapBytes')
      : (options.mergeGapBytes !== undefined ? requireNonNegativeInt(options.mergeGapBytes, 'options.mergeGapBytes') : 0);
    this.uploaderMergeGapBytes = options.uploaderMergeGapBytes !== undefined
      ? requireNonNegativeInt(options.uploaderMergeGapBytes, 'options.uploaderMergeGapBytes')
      : this.maxMergeGapBytes;
    this.mapUnmapped = options.mapUnmapped !== undefined ? Boolean(options.mapUnmapped) : undefined;
    this.defaultMapping = options.mapping || null;
    this.defaultProgramFamily = options.programFamily || 'vec-a';
    this.slotCache = options.slotCache instanceof Map ? options.slotCache : new Map();
    this.sceneBuilderOptions = options.sceneBuilder || {};

    this.sceneBuilder = options.sceneBuilder && typeof options.sceneBuilder.commitFrame === 'function'
      ? options.sceneBuilder
      : (this.mode === 'scene-builder'
        ? createSceneBuilder({
          stride: this.stride,
          slotSpan: this.slotSpan,
          maxMergeGapBytes: this.maxMergeGapBytes,
          ...this.sceneBuilderOptions,
        })
        : null);
    if (this.sceneBuilder) {
      this.slotSpan = this.sceneBuilder._poolSpan();
    }

    this._sceneSlotCache = new Map();
    this._sceneComponentCache = new Map();
    this._sceneTemplateCache = new Map();

    this.poolF32 = new Float32Array(Math.ceil((this.capacitySlots * this.slotSpan) / 4));
    this.poolBytes = new Uint8Array(this.poolF32.buffer, this.poolF32.byteOffset, this.poolF32.byteLength);
    this.uploadTracker = createUploadTracker(this.stride, {
      slotSpan: this.slotSpan,
      poolBaseByteOffset: this.poolByteOffset,
      maxMergeGapBytes: this.maxMergeGapBytes,
      originByteOffset: this.stride >= 40 ? 32 : 0,
      originByteLength: 8,
    });

    this.gl = options.gl || null;
    this.uploader = options.uploader || null;
    if (!this.uploader && this.gl) {
      this.uploader = createInstanceBufferUploader(this.gl, {
        capacityInstances: this.capacitySlots,
        strideBytes: this.slotSpan,
        mergeGapBytes: this.uploaderMergeGapBytes,
        alignBytes: options.alignBytes !== undefined ? options.alignBytes : 4,
        growthFactor: options.growthFactor !== undefined ? options.growthFactor : 2,
        ...(options.uploaderOptions || {}),
      });
    }
    this._uploaderInitialized = Boolean(this.uploader && this.uploader.initialized);
    this._lastWrite = null;
    this._lastPlanResult = null;
    this._lastOrderIndex = null;
    this._lastUploadStats = null;
    this._frameSerial = 0;
  }

  get hasGpuUploader() {
    return Boolean(this.uploader);
  }

  attachGpu(glOrUploader, uploaderOptions = {}) {
    if (glOrUploader && typeof glOrUploader.flushUploads === 'function' && typeof glOrUploader.writeBytes === 'function') {
      this.uploader = glOrUploader;
      this.gl = glOrUploader.gl || this.gl;
      this._uploaderInitialized = Boolean(this.uploader.initialized);
      return this.uploader;
    }
    if (!glOrUploader || typeof glOrUploader !== 'object') {
      throw new TypeError('attachGpu: expected a WebGL2 context or createInstanceBufferUploader instance');
    }
    this.gl = glOrUploader;
    this.uploader = createInstanceBufferUploader(this.gl, {
      capacityInstances: this.capacitySlots,
      strideBytes: this.slotSpan,
      mergeGapBytes: this.uploaderMergeGapBytes,
      alignBytes: uploaderOptions.alignBytes !== undefined ? uploaderOptions.alignBytes : 4,
      ...(uploaderOptions || {}),
    });
    this._uploaderInitialized = Boolean(this.uploader.initialized);
    return this.uploader;
  }

  _ensureUploaderCapacity(requiredSlots) {
    if (!this.uploader) return;
    if (!this.uploader.initialized || this.uploader.strideBytes !== this.slotSpan) {
      this.uploader.init(Math.max(this.capacitySlots, requiredSlots), this.slotSpan);
      this._uploaderInitialized = true;
      return;
    }
    if (requiredSlots > this.uploader.capacityInstances) {
      this.uploader.grow(requiredSlots);
    }
  }

  _allocPoolArrays(capacitySlots) {
    this.capacitySlots = capacitySlots;
    this.poolF32 = new Float32Array(Math.ceil((capacitySlots * this.slotSpan) / 4));
    this.poolBytes = new Uint8Array(this.poolF32.buffer, this.poolF32.byteOffset, this.poolF32.byteLength);
  }

  // Writes SoA boxes into the pool and marks differing bytes in uploadTracker without touching GL.
  update(boxesSoA, mapping = undefined, updateOptions = {}) {
    this._lastSoaSource = boxesSoA;
    const effectiveMapping = mapping !== undefined ? mapping : this.defaultMapping;
    if (mapping !== undefined) this.defaultMapping = mapping;
    const opts = { ...this.options, ...updateOptions };

    if (this.mode === 'scene-builder') {
      const committed = commitSceneBuilderFromSoa(boxesSoA, effectiveMapping, this.sceneBuilder, {
        ...opts,
        mapUnmapped: this.mapUnmapped,
        slotCache: this._sceneSlotCache,
        componentCache: this._sceneComponentCache,
        componentTemplateCache: this._sceneComponentTemplateCache || (this._sceneComponentTemplateCache = new Map()),
        templateCache: this._sceneTemplateCache,
        programFamily: opts.programFamily || this.defaultProgramFamily,
        maxMergeGapBytes: this.maxMergeGapBytes,
      });
      this._lastWrite = {
        ...committed,
        dirtyBytes: committed.dirtyBytes,
        uploadSpanBytes: committed.uploadSpanBytes,
        overflowCount: 0,
        poolBytes: this.sceneBuilder.getPoolBytes(),
        poolByteLength: committed.poolSlotCount * this.slotSpan,
      };
      this._lastPlanResult = committed;
      return this._lastWrite;
    }

    const result = writeSoaBoxesToInstancePool(boxesSoA, effectiveMapping, {
      poolF32: this.poolF32,
      stride: this.stride,
      slotSpan: this.slotSpan,
      poolByteOffset: this.poolByteOffset,
      capacitySlots: this.capacitySlots,
      overflowPolicy: this.overflowPolicy,
      maxMergeGapBytes: this.maxMergeGapBytes,
      mergeGapBytes: this.maxMergeGapBytes,
      alignBytes: opts.alignBytes !== undefined ? opts.alignBytes : 4,
      mapUnmapped: this.mapUnmapped,
      slotCache: this.slotCache,
      defaultProgramFamily: this.defaultProgramFamily,
    });

    if (result.poolF32 !== this.poolF32) {
      this.poolF32 = result.poolF32;
      this.poolBytes = result.poolBytes;
      this.capacitySlots = result.capacitySlots;
    }

    for (const [slot, ranges] of result.dirtyRangesBySlot) {
      for (const [s, e] of ranges) {
        this.uploadTracker.markInstanceFieldDirty(slot, s, e - s);
      }
    }

    this._lastWrite = {
      ...result,
      poolByteLength: this.capacitySlots * this.slotSpan,
    };
    return this._lastWrite;
  }

  write(boxesSoA, mapping = undefined, options = {}) {
    return this.update(boxesSoA, mapping, options);
  }

  markAllDirty() {
    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      this.sceneBuilder.uploadTracker.clear();
      this.sceneBuilder.markAllInitialUploads();
      return this;
    }
    this.uploadTracker.clear();
    for (let slot = 0; slot < this.capacitySlots; slot += 1) {
      this.uploadTracker.markInstanceFieldDirty(slot, 0, this.stride);
    }
    return this;
  }

  // Builds the render-plan draw plan + order-IB for the current SoA frame (does not clear dirty state).
  commitFrame(viewportOrOptions = undefined, maybeOptions = {}) {
    let opts = {};
    if (viewportOrOptions !== undefined && viewportOrOptions !== null) {
      if (Array.isArray(viewportOrOptions) || ArrayBuffer.isView(viewportOrOptions)
        || (viewportOrOptions.width !== undefined && viewportOrOptions.height !== undefined && viewportOrOptions.viewport === undefined)) {
        opts.viewport = viewportOrOptions;
      } else {
        opts = { ...viewportOrOptions };
      }
    }
    if (maybeOptions && typeof maybeOptions === 'object') opts = { ...opts, ...maybeOptions };
    this._frameSerial += 1;

    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      const frame = this.sceneBuilder.commitFrame(opts.viewport !== undefined ? opts.viewport : null, {
        cull: Boolean(opts.cull),
      });
      this._lastPlanResult = {
        plan: frame.plan,
        drawPlan: frame.plan,
        ib: frame.ib,
        orderIndex: frame.orderIndex,
        slotByteRanges: frame.slotByteRanges,
        slotRange: frame.slotRange,
        stats: frame.stats,
        drawCalls: frame.stats.drawCalls,
        batchGroups: this._batchGroupsOf(frame.plan),
        ...frame,
      };
      return this._lastPlanResult;
    }

    const planOpts = {
      ...this.options,
      ...opts,
      stride: this.stride,
      slotSpan: this.slotSpan,
      poolByteOffset: this.poolByteOffset,
      capacitySlots: this.capacitySlots,
      slotCache: opts.slotCache || this.slotCache,
      programFamily: opts.programFamily || this.defaultProgramFamily,
      mapUnmapped: opts.mapUnmapped !== undefined ? opts.mapUnmapped : this.mapUnmapped,
    };
    const mapped = opts.mapping !== undefined ? opts.mapping : this.defaultMapping;
    const source = opts.boxesSoA || this._lastSoaSource;
    if (!source) {
      throw new Error('commitFrame: no boxesSoA available; call update(boxesSoA, ...) first or pass { boxesSoA }');
    }
    const built = buildDrawPlanFromSoa(source, mapped, planOpts);
    built.batchGroups = this._batchGroupsOf(built.plan);
    this._lastPlanResult = built;
    return built;
  }

  _batchGroupsOf(plan) {
    const groups = new Map();
    for (const cmd of plan.commands) {
      if (cmd.kind === 'barrier') continue;
      const w = cmd.batchKeyWords || [0, 0, 0];
      const key = `${w[0] >>> 0}:${w[1] >>> 0}:${w[2] >>> 0}`;
      let g = groups.get(key);
      if (!g) {
        g = { key, batchKeyWords: [w[0], w[1], w[2]], programFamily: cmd.programFamily, drawCalls: 0, instanceCount: 0, counts: [] };
        groups.set(key, g);
      }
      g.drawCalls += 1;
      g.instanceCount += cmd.count;
      g.counts.push(cmd.count);
    }
    return Array.from(groups.values());
  }

  buildDrawPlan(boxesSoAOrOptions = undefined, mappingOrOptions = undefined, maybeOptions = undefined) {
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && boxesSoAOrOptions.boxesSoA !== undefined) {
      this._lastSoaSource = boxesSoAOrOptions;
      return this.commitFrame({ boxesSoA: boxesSoAOrOptions, ...(mappingOrOptions || {}) });
    }
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && mappingOrOptions === undefined
      && boxesSoAOrOptions.nodeKeys === undefined && boxesSoAOrOptions.boxCount === undefined
      && boxesSoAOrOptions.raw === undefined && boxesSoAOrOptions.boxRect === undefined) {
      return this.commitFrame(boxesSoAOrOptions);
    }
    if (boxesSoAOrOptions !== undefined) this._lastSoaSource = boxesSoAOrOptions;
    return this.commitFrame({
      ...(maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {}),
      mapping: mappingOrOptions !== undefined ? mappingOrOptions : this.defaultMapping,
      ...(maybeOptions === undefined ? {} : {}),
    });
  }

  // Peeks current dirty pool ranges (no state cleared) and merged absolute pool byte intervals.
  getDirtyByteRanges(options = {}) {
    const mergeGap = options.mergeGapBytes !== undefined ? options.mergeGapBytes : this.maxMergeGapBytes;
    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      const dirtyBySlot = this.sceneBuilder.uploadTracker.getDirtyRangesBySlot();
      const span = this.sceneBuilder._poolSpan();
      const intervals = [];
      for (const [slotIdx, ranges] of dirtyBySlot) {
        const base = this.sceneBuilder.baseByteOffset + slotIdx * span;
        for (const [s, e] of ranges) intervals.push([base + s, base + e]);
      }
      return {
        dirtyRangesBySlot: dirtyBySlot,
        poolByteRanges: mergeByteRanges(intervals, mergeGap),
        uploadBatches: buildUploadBatches(dirtyBySlot, {
          strideBytes: this.sceneBuilder.slotStride,
          slotSpan: span,
          poolBaseByteOffset: this.sceneBuilder.baseByteOffset,
          maxMergeGapBytes: mergeGap,
        }),
      };
    }
    const dirtyBySlot = this.uploadTracker.getDirtyRangesBySlot();
    const intervals = [];
    for (const [slot, ranges] of dirtyBySlot) {
      const base = this.poolByteOffset + slot * this.slotSpan;
      for (const [s, e] of ranges) intervals.push([base + s, base + e]);
    }
    const merged = mergeByteRanges(intervals, mergeGap);
    const uploadBatches = this.uploadTracker.peekUploads({
      maxMergeGapBytes: mergeGap,
      poolByteLength: this.capacitySlots * this.slotSpan,
    });
    return { dirtyRangesBySlot: dirtyBySlot, poolByteRanges: merged, uploadBatches };
  }

  consumeUploads(options = {}) {
    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      return this.sceneBuilder.consumeUploads(options);
    }
    return this.uploadTracker.consumeUploads(options);
  }

  getPoolBytes() {
    if (this.mode === 'scene-builder' && this.sceneBuilder) return this.sceneBuilder.getPoolBytes();
    return this.poolBytes;
  }

  getPoolF32() {
    if (this.mode === 'scene-builder' && this.sceneBuilder) return this.sceneBuilder.poolF32;
    return this.poolF32;
  }

  // Uploads pending dirty bytes via gpu-uploader -> gl.bufferSubData and clears dirty state
  // only after the GL upload succeeds. Also uploads changed orderIndex bytes when a draw plan exists.
  syncGpu(syncOptions = {}) {
    if (!this.uploader) {
      throw new Error('syncGpu: no gpu-uploader attached; pass { gl } to createKernelSoaRenderBridge or call attachGpu');
    }
    if (syncOptions.boxesSoA) {
      this._lastSoaSource = syncOptions.boxesSoA;
      this.update(syncOptions.boxesSoA, syncOptions.mapping !== undefined ? syncOptions.mapping : this.defaultMapping, syncOptions);
    }
    let planResult = syncOptions.planResult || this._lastPlanResult;
    if (!planResult && this._lastSoaSource && syncOptions.withPlan !== false) {
      planResult = this.commitFrame({
        boxesSoA: this._lastSoaSource,
        mapping: syncOptions.mapping !== undefined ? syncOptions.mapping : this.defaultMapping,
      });
    }

    const effectiveMergeGap = syncOptions.mergeGapBytes !== undefined
      ? syncOptions.mergeGapBytes
      : this.uploaderMergeGapBytes;
    const dirty = this.getDirtyByteRanges({
      mergeGapBytes: effectiveMergeGap,
    });
    const poolBytes = this.getPoolBytes();
    let dirtyBytes = 0;
    for (const [s, e] of dirty.poolByteRanges) dirtyBytes += e - s;
    let dirtyUnionBytes = 0;
    for (const ranges of dirty.dirtyRangesBySlot.values()) {
      for (const [s, e] of mergeByteRanges(ranges, 0)) dirtyUnionBytes += e - s;
    }

    const requiredEnd = dirty.poolByteRanges.reduce((m, [, e]) => Math.max(m, e), 0);
    const requiredSlots = Math.max(this.capacitySlots, Math.ceil(requiredEnd / this.slotSpan));
    this._ensureUploaderCapacity(requiredSlots);

    const instanceUpload = uploadPoolRangesWithBufferUploader(this.uploader, poolBytes, dirty.poolByteRanges);

    let orderUpload = { calls: 0, bytesUploaded: 0 };
    const shouldUploadOrder = syncOptions.uploadOrderIndex !== false && planResult && planResult.orderIndex;
    if (shouldUploadOrder) {
      const nextOrder = planResult.orderIndex;
      orderUpload = this.uploader.setOrderIndex(nextOrder, undefined);
    }

    // Only clear the dirty queue after GPU uploads have completed without throwing.
    if (dirty.dirtyRangesBySlot.size > 0 || dirty.poolByteRanges.length > 0) {
      this.consumeUploads({ maxMergeGapBytes: effectiveMergeGap });
    }

    this._lastOrderIndex = planResult && planResult.orderIndex ? new Uint32Array(planResult.orderIndex) : this._lastOrderIndex;
    const poolByteLength = this.mode === 'scene-builder' && this.sceneBuilder
      ? this.sceneBuilder._poolSlotCount * this.slotSpan
      : this.capacitySlots * this.slotSpan;

    const stats = {
      drawCalls: planResult ? (planResult.stats ? planResult.stats.drawCalls : planResult.drawCalls) : 0,
      instanceCount: planResult ? (planResult.stats ? planResult.stats.instanceCount : planResult.instanceCount || 0) : 0,
      dirtyBytes,
      dirtyUnionBytes,
      bridgeDirtyBytes: dirtyBytes,
      uploadBytes: instanceUpload.bytesUploaded,
      uploadSpanBytes: instanceUpload.bytesUploaded,
      bufferSubDataCalls: instanceUpload.calls,
      instanceBufferSubDataCalls: instanceUpload.calls,
      instanceBufferSubDataBytes: instanceUpload.bytesUploaded,
      orderBufferSubDataCalls: orderUpload.calls,
      orderBufferSubDataBytes: orderUpload.bytesUploaded,
      totalBufferSubDataCalls: instanceUpload.calls + orderUpload.calls,
      totalBufferSubDataBytes: instanceUpload.bytesUploaded + orderUpload.bytesUploaded,
      fullUploads: instanceUpload.fullUploads || 0,
      poolByteLength,
      poolReductionRatio: poolByteLength > 0 ? 1 - instanceUpload.bytesUploaded / poolByteLength : 0,
      ranges: instanceUpload.ranges,
      dirtyRangesBySlot: dirty.dirtyRangesBySlot,
      uploadBatches: dirty.uploadBatches,
      plan: planResult ? (planResult.plan || planResult) : null,
      planResult,
    };
    this._lastUploadStats = stats;
    return stats;
  }

  flushUploads(syncOptions = {}) {
    return this.syncGpu(syncOptions);
  }

  uploadDirty(syncOptions = {}) {
    return this.syncGpu(syncOptions);
  }

  get lastUploadStats() {
    return this._lastUploadStats;
  }

  get lastWrite() {
    return this._lastWrite;
  }

  get lastDrawPlan() {
    return this._lastPlanResult;
  }

  diffOrder(prev, next) {
    return diffOrderIndex(prev, next);
  }

  resetSlotCache() {
    this.slotCache.clear();
    this._sceneSlotCache.clear();
  }
}

export function createKernelSoaRenderBridge(options = {}) {
  return new KernelSoaRenderBridge(options);
}

export function buildPackedSubmissionsForPlan(plan, dirtyRangesBySlot, opts = {}) {
  const { ...ibOpts } = opts;
  const ib = buildOrderIb(plan, ibOpts);
  return buildPackedUploadsFromSoa({ ib }, dirtyRangesBySlot, {});
}
