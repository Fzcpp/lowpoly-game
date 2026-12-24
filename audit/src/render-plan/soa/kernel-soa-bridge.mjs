// Bridge from M71 audit kernel boxesSoA to render-plan instance batches, order-IB,
// scene-assembler draw plans / dirty uploads, and M65 gpu-uploader bufferSubData uploads.
// Pure JS, browser-safe: no Node built-ins, no host globals, no text codecs, no WebGL calls
// (inject a real WebGL2 context or a mock gl object into createInstanceBufferUploader).
//
// GPU submission model (docs/03 §2.1/§2.4, order-ib.mjs header):
// WebGL2 has no baseInstance and drawArraysInstanced does not read element buffers. By default
// ('packed' model), the GPU ARRAY_BUFFER holds a packed instance stream laid out in draw order
// according to the current order-ib runs:
//   - CPU slot pool: slot s's instance record lives at poolBytes[s*slotSpan .. +stride).
//     Hidden/culled slots simply do not appear in ib.runs, so they are never packed.
//   - CPU packed buffer: each instance in draw order is placed at
//     packedBaseByteOffset + run-relative offset (run.byteStart + j * run.runStride).
//   - Diff against the GPU packed mirror (by 4-byte words) -> merged byte intervals -> upload
//     ONLY those intervals to GPU ARRAY_BUFFER at gpuByteOffset + relativeOffset via the real
//     createInstanceBufferUploader. Callers submit runs with gl.drawArraysInstanced(mode, 0, 4,
//     run.count) after setting per-run instance attribute stride/offset (see drawSubmissions).

import {
  VEC_STRIDE,
  TEX_STRIDE,
  DEFAULT_SLOT_SPAN,
  buildOrderIb,
  diffOrderIndex,
} from '../order-ib.mjs';
import {
  createUploadTracker,
  buildUploadBatches,
  mergeByteRanges,
} from '../../scene-assembler/dirty-upload.mjs';
import { createSceneBuilder } from '../../scene-assembler/scene-builder.mjs';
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
  DEFAULT_SLOT_SPAN,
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

// Uploads pool byte ranges (expressed in pool address space, i.e. starting at cpuPoolByteOffset)
// from poolBytes (whose slot data starts at index 0) into a createInstanceBufferUploader.
// Each range [start, end) reads poolBytes[start - cpuPoolByteOffset .. end - cpuPoolByteOffset)
// and writes to GPU offset gpuByteOffset + (start - cpuPoolByteOffset).
export function uploadPoolRangesWithBufferUploader(bufferUploader, poolBytes, ranges, options = {}) {
  if (!bufferUploader || typeof bufferUploader.writeBytes !== 'function' || typeof bufferUploader.flushUploads !== 'function') {
    throw new TypeError('uploadPoolRangesWithBufferUploader: expected a createInstanceBufferUploader instance');
  }
  const cpuPoolByteOffset = options.poolByteOffset !== undefined
    ? requireNonNegativeInt(options.poolByteOffset, 'options.poolByteOffset')
    : 0;
  const gpuByteOffset = options.gpuByteOffset !== undefined
    ? requireNonNegativeInt(options.gpuByteOffset, 'options.gpuByteOffset')
    : cpuPoolByteOffset;

  const mergedInput = mergeByteRanges(
    (ranges || []).map((entry) => {
      const start = Array.isArray(entry) ? entry[0] : entry.byteOffset;
      const end = Array.isArray(entry) ? entry[1] : (entry.byteEnd !== undefined ? entry.byteEnd : entry.byteOffset + entry.byteLength);
      return [start, end];
    }),
    options.mergeGapBytes || 0,
  );

  const uploaded = [];
  for (const [start, end] of mergedInput) {
    if (end <= start) continue;
    const relStart = start - cpuPoolByteOffset;
    const relEnd = end - cpuPoolByteOffset;
    if (relStart < 0 || relEnd > poolBytes.byteLength) {
      throw new RangeError(`uploadPoolRangesWithBufferUploader: range [${start}, ${end}) (relative [${relStart}, ${relEnd})) outside poolBytes (${poolBytes.byteLength})`);
    }
    const length = relEnd - relStart;
    const dstOffset = gpuByteOffset + relStart;
    bufferUploader.writeBytes(dstOffset, poolBytes.subarray(relStart, relEnd), length);
    uploaded.push([dstOffset, dstOffset + length]);
  }
  const flushed = bufferUploader.flushUploads();
  return { ...flushed, ranges: uploaded };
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

    this.programFamily = options.programFamily !== undefined ? options.programFamily
      : (options.defaultProgramFamily !== undefined ? options.defaultProgramFamily : 'vec-a');
    this.defaultProgramFamily = this.programFamily;
    this.defaultStride = options.stride !== undefined
      ? requirePositiveInt(options.stride, 'options.stride')
      : (this.programFamily === 'tex-b' || this.programFamily === 'clip-text-b' || this.programFamily === 1 || this.programFamily === 2
        ? TEX_STRIDE
        : VEC_STRIDE);
    this.stride = this.defaultStride;
    this.slotSpan = options.slotSpan !== undefined
      ? requirePositiveInt(options.slotSpan, 'options.slotSpan')
      : DEFAULT_SLOT_SPAN;
    if (this.slotSpan < VEC_STRIDE && this.defaultStride === VEC_STRIDE) {
      throw new RangeError(`options.slotSpan (${this.slotSpan}) must be >= instance stride (${this.defaultStride})`);
    }
    if (this.slotSpan % 4 !== 0) {
      throw new RangeError(`options.slotSpan must be 4-byte aligned, got ${this.slotSpan}`);
    }

    // poolByteOffset = logical pool base address used for poolByteRanges bookkeeping (default 0).
    // CPU poolBytes always store slot 0 at index 0.
    this.poolByteOffset = options.poolByteOffset !== undefined
      ? requireNonNegativeInt(options.poolByteOffset, 'options.poolByteOffset')
      : 0;
    // gpuByteOffset = byte offset in the GPU ARRAY_BUFFER where packed instance data begins.
    this.gpuByteOffset = options.gpuByteOffset !== undefined
      ? requireNonNegativeInt(options.gpuByteOffset, 'options.gpuByteOffset')
      : this.poolByteOffset;
    this.packedBaseByteOffset = options.packedBaseByteOffset !== undefined
      ? requireNonNegativeInt(options.packedBaseByteOffset, 'options.packedBaseByteOffset')
      : 0;
    this.defaultModel = options.model || 'packed';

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
    this.slotCache = options.slotCache instanceof Map ? options.slotCache : new Map();
    this.slotMap = new Map();
    this.slotIdMap = new Map();
    this.slotToNodeKeyMap = new Map();
    this.slotIdToPoolIndex = new Map();
    this.slotToNodeKeyPoolMode = new Map();

    this.sceneBuilderOptions = options.sceneBuilderOptions || {};
    this.sceneBuilder = options.sceneBuilder && typeof options.sceneBuilder.commitFrame === 'function'
      ? options.sceneBuilder
      : (this.mode === 'scene-builder'
        ? createSceneBuilder({
          stride: this.defaultStride,
          slotSpan: this.slotSpan,
          maxMergeGapBytes: this.maxMergeGapBytes,
          ...(this.sceneBuilderOptions && typeof this.sceneBuilderOptions === 'object' ? this.sceneBuilderOptions : {}),
        })
        : null);
    if (this.sceneBuilder) {
      this.slotSpan = this.sceneBuilder._poolSpan();
    }

    this._sceneComponentCache = new Map();
    this._sceneTemplateCache = new Map();

    this.poolF32 = new Float32Array(Math.ceil((this.capacitySlots * this.slotSpan) / 4));
    this.poolBytes = new Uint8Array(this.poolF32.buffer, this.poolF32.byteOffset, this.poolF32.byteLength);

    // CPU packed stream buffer (indexed relative to packedBaseByteOffset).
    this.packedF32 = new Float32Array(Math.ceil(((this.capacitySlots + 64) * this.slotSpan) / 4));
    this.packedBytes = new Uint8Array(this.packedF32.buffer, this.packedF32.byteOffset, this.packedF32.byteLength);
    this._gpuPackedMirrorU32 = new Uint32Array(this.packedF32.length);

    this.uploadTracker = createUploadTracker(this.stride, {
      slotSpan: this.slotSpan,
      poolBaseByteOffset: this.poolByteOffset,
      maxMergeGapBytes: this.maxMergeGapBytes,
      originByteOffset: this.defaultStride >= 40 ? 32 : 0,
      originByteLength: 8,
    });

    this.gl = options.gl || null;
    this.uploader = options.uploader || null;
    if (!this.uploader && this.gl) {
      this.uploader = createInstanceBufferUploader(this.gl, {
        capacityInstances: Math.max(64, this.capacitySlots * 2),
        strideBytes: this.slotSpan,
        mergeGapBytes: this.uploaderMergeGapBytes,
        alignBytes: options.alignBytes !== undefined ? options.alignBytes : 4,
        growthFactor: options.growthFactor !== undefined ? options.growthFactor : 2,
        ...(options.uploaderOptions || {}),
      });
    }
    this._lastWrite = null;
    this._lastPlanResult = null;
    this._lastOrderIndex = null;
    this._lastUploadStats = null;
    this._lastSoaSource = null;
    this._frameSerial = 0;
    this._sourceRevision = 0;
    this._lastPlanSourceRevision = -1;
    this._packedMirrorValid = false;
  }

  get hasGpuUploader() {
    return Boolean(this.uploader);
  }

  getPoolSlotForKey(key) {
    return this.slotMap.has(key) ? this.slotMap.get(key) : null;
  }

  getSlotIdForKey(key) {
    return this.slotIdMap.has(key) ? this.slotIdMap.get(key) : null;
  }

  attachGpu(glOrUploader, uploaderOptions = {}) {
    if (glOrUploader && typeof glOrUploader.flushUploads === 'function' && typeof glOrUploader.writeBytes === 'function') {
      this.uploader = glOrUploader;
      this.gl = glOrUploader.gl || this.gl;
      this._packedMirrorValid = false;
      return this.uploader;
    }
    if (!glOrUploader || typeof glOrUploader !== 'object') {
      throw new TypeError('attachGpu: expected a WebGL2 context or createInstanceBufferUploader instance');
    }
    this.gl = glOrUploader;
    this.uploader = createInstanceBufferUploader(this.gl, {
      capacityInstances: Math.max(64, this.capacitySlots * 2),
      strideBytes: this.slotSpan,
      mergeGapBytes: this.uploaderMergeGapBytes,
      alignBytes: uploaderOptions.alignBytes !== undefined ? uploaderOptions.alignBytes : 4,
      ...(uploaderOptions || {}),
    });
    this._packedMirrorValid = false;
    return this.uploader;
  }

  _ensureUploaderCapacityForBytes(endByte) {
    if (!this.uploader) return;
    if (!this.uploader.initialized || this.uploader.strideBytes !== this.slotSpan) {
      const capInstances = Math.max(64, Math.ceil((endByte || (this.capacitySlots * this.slotSpan)) / this.slotSpan) + 16);
      this.uploader.init(capInstances, this.slotSpan);
      this._packedMirrorValid = false;
      return;
    }
    const requiredInstances = Math.max(1, Math.ceil(endByte / this.slotSpan));
    if (requiredInstances > this.uploader.capacityInstances) {
      this.uploader.grow(requiredInstances);
      this._packedMirrorValid = false;
    }
  }

  update(boxesSoA, mapping = undefined, updateOptions = {}) {
    this._lastSoaSource = boxesSoA;
    this._sourceRevision += 1;
    const effectiveMapping = mapping !== undefined ? mapping : this.defaultMapping;
    if (mapping !== undefined) this.defaultMapping = mapping;
    const opts = { ...updateOptions };
    const mapUnmapped = opts.mapUnmapped !== undefined
      ? Boolean(opts.mapUnmapped)
      : (this.mapUnmapped !== undefined ? this.mapUnmapped : undefined);

    if (this.mode === 'scene-builder') {
      const committed = commitSceneBuilderFromSoa(boxesSoA, effectiveMapping, this.sceneBuilder, {
        ...opts,
        mapUnmapped,
        capacitySlots: this.overflowPolicy === 'grow' ? null : this.capacitySlots,
        overflowPolicy: this.overflowPolicy,
        programFamily: opts.programFamily || this.defaultProgramFamily,
        defaultProgramFamily: opts.defaultProgramFamily || this.defaultProgramFamily,
        templateCache: this._sceneTemplateCache,
        maxMergeGapBytes: this.maxMergeGapBytes,
        cull: opts.cull === true,
        viewport: opts.viewport !== undefined ? opts.viewport : null,
      });
      this.slotMap = new Map(committed.slotMap);
      this.slotIdMap = new Map(committed.slotIdByNodeKey);
      this.slotIdToPoolIndex = new Map();
      this.slotToNodeKeyPoolMode = new Map();
      for (const [nodeKey, slotIdx] of committed.slotMap) {
        this.slotToNodeKeyPoolMode.set(slotIdx, nodeKey);
      }
      for (const [nodeKey, slotId] of committed.slotIdByNodeKey) {
        this.slotIdToPoolIndex.set(slotId, committed.slotMap.get(nodeKey));
      }
      this._lastWrite = {
        ...committed,
        poolByteLength: committed.poolSlotCount * this.slotSpan,
      };
      this._lastPlanResult = committed;
      return this._lastWrite;
    }

    const result = writeSoaBoxesToInstancePool(boxesSoA, effectiveMapping, {
      poolF32: this.poolF32,
      stride: opts.stride !== undefined ? opts.stride : undefined,
      slotSpan: this.slotSpan,
      poolByteOffset: this.poolByteOffset,
      capacitySlots: this.capacitySlots,
      overflowPolicy: this.overflowPolicy,
      maxMergeGapBytes: this.maxMergeGapBytes,
      mergeGapBytes: this.maxMergeGapBytes,
      alignBytes: opts.alignBytes !== undefined ? opts.alignBytes : 4,
      mapUnmapped,
      slotCache: this.slotCache,
      programFamily: opts.programFamily || this.defaultProgramFamily,
      defaultProgramFamily: opts.defaultProgramFamily || this.defaultProgramFamily,
    });

    if (result.poolF32 !== this.poolF32) {
      this.poolF32 = result.poolF32;
      this.poolBytes = result.poolBytes;
      this.capacitySlots = result.capacitySlots;
    }

    this.slotMap = result.slotMap;
    this.slotIdMap = new Map();
    this.slotIdToPoolIndex = new Map();
    this.slotToNodeKeyPoolMode = result.slotToNodeKey;
    this._slotIndexToNodeKey = new Map(result.slotToNodeKey);
    for (const [nodeKey, slotIndex] of this.slotMap) {
      const entry = result.writtenByNodeKey.get(nodeKey);
      if (entry) {
        this.slotIdMap.set(nodeKey, entry.slotId);
        this.slotIdToPoolIndex.set(entry.slotId, slotIndex);
      }
    }

    for (const [slot, ranges] of result.dirtyRangesBySlot) {
      for (const [s, e] of ranges) {
        this.uploadTracker.markInstanceFieldDirty(slot, s, e - s);
      }
    }

    this._lastWrite = {
      ...result,
      slotMap: this.slotMap,
      getPoolSlotForKey: (k) => this.getPoolSlotForKey(k),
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
    const dirtyLen = Math.min(this.slotSpan, this.stride, this.defaultStride);
    for (let slot = 0; slot < this.capacitySlots; slot += 1) {
      this.uploadTracker.markInstanceFieldDirty(slot, 0, dirtyLen);
    }
    return this;
  }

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

    if (opts.boxesSoA !== undefined) this._lastSoaSource = opts.boxesSoA;
    const source = this._lastSoaSource;
    const mapping = opts.mapping !== undefined ? opts.mapping : this.defaultMapping;

    if (this.mode === 'scene-builder' && this.sceneBuilder) {
      const committed = commitSceneBuilderFromSoa(source, mapping, this.sceneBuilder, {
        mapUnmapped: this.mapUnmapped,
        capacitySlots: this.overflowPolicy === 'grow' ? null : this.capacitySlots,
        programFamily: opts.programFamily || this.defaultProgramFamily,
        defaultProgramFamily: opts.defaultProgramFamily || this.defaultProgramFamily,
        templateCache: this._sceneTemplateCache,
        maxMergeGapBytes: this.maxMergeGapBytes,
        viewport: opts.viewport !== undefined ? opts.viewport : null,
        cull: opts.cull === true,
      });
      this.slotMap = new Map(committed.slotMap);
      this.slotIdMap = new Map(committed.slotIdByNodeKey);
      committed.drawSubmissions = this._buildDrawSubmissions(committed.plan, committed.ib, committed.slotSpan);
      committed.batchGroups = this._batchGroupsOf(committed.plan);
      committed.getPoolSlotForKey = (k) => this.getPoolSlotForKey(k);
      this._lastPlanResult = committed;
      this._lastPlanSourceRevision = this._sourceRevision;
      return committed;
    }

    if (!source) {
      throw new Error('commitFrame: no boxesSoA available; call update(boxesSoA, ...) first or pass { boxesSoA }');
    }
    const mapUnmapped = opts.mapUnmapped !== undefined
      ? Boolean(opts.mapUnmapped)
      : (this.mapUnmapped !== undefined ? this.mapUnmapped : undefined);

    const planOpts = {
      ...this.options,
      ...opts,
      slotSpan: opts.slotSpan !== undefined ? opts.slotSpan : this.slotSpan,
      poolByteOffset: this.poolByteOffset,
      packedBaseByteOffset: this.packedBaseByteOffset,
      capacitySlots: this.capacitySlots,
      overflowPolicy: this.overflowPolicy,
      slotCache: opts.slotCache || this.slotCache,
      programFamily: opts.programFamily || this.defaultProgramFamily,
      defaultProgramFamily: opts.defaultProgramFamily || this.defaultProgramFamily,
      mapUnmapped,
    };
    delete planOpts.stride; // let buildDrawPlanFromSoa resolve 208/128 per command family via order-ib

    const built = buildDrawPlanFromSoa(source, mapping, planOpts);
    built.batchGroups = this._batchGroupsOf(built.plan);
    built.drawSubmissions = this._buildDrawSubmissions(built.plan, built.ib, built.slotSpan);
    built.getPoolSlotForKey = (k) => this.getPoolSlotForKey(k);
    this._lastPlanResult = built;
    this._lastPlanSourceRevision = this._sourceRevision;
    return built;
  }

  buildDrawPlan(boxesSoAOrOptions = undefined, mappingOrOptions = undefined, maybeOptions = undefined) {
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && boxesSoAOrOptions.boxesSoA !== undefined) {
      this._lastSoaSource = boxesSoAOrOptions;
      return this.commitFrame({ boxesSoA: boxesSoAOrOptions, ...(mappingOrOptions && typeof mappingOrOptions === 'object' ? mappingOrOptions : {}) });
    }
    if (boxesSoAOrOptions && typeof boxesSoAOrOptions === 'object' && mappingOrOptions === undefined
      && boxesSoAOrOptions.nodeKeys === undefined && boxesSoAOrOptions.boxCount === undefined
      && boxesSoAOrOptions.raw === undefined && boxesSoAOrOptions.boxRect === undefined
      && boxesSoAOrOptions.x === undefined) {
      return this.commitFrame(boxesSoAOrOptions);
    }
    if (boxesSoAOrOptions !== undefined) this._lastSoaSource = boxesSoAOrOptions;
    const extraOpts = maybeOptions && typeof maybeOptions === 'object' ? maybeOptions : {};
    return this.commitFrame({
      ...extraOpts,
      mapping: mappingOrOptions !== undefined ? mappingOrOptions : this.defaultMapping,
    });
  }

  _buildDrawSubmissions(plan, ib, defaultStride) {
    const submissions = [];
    const drawSubmissions = [];
    for (let ci = 0; ci < plan.commands.length; ci += 1) {
      const cmd = plan.commands[ci];
      if (cmd.kind === 'barrier') {
        submissions.push({
          kind: 'barrier',
          barrierKind: cmd.barrierKind,
          passIslandKind: cmd.passIslandKind,
          passIslandId: cmd.passIslandId,
          targetId: cmd.targetId,
          count: 0,
        });
        continue;
      }
      const run = (ib.runs || []).find((r) => r.commandIndex === ci);
      const runStride = run ? run.runStride : defaultStride;
      const runByteStart = run ? run.byteStart : 0;
      const gpuByteOffset = this.gpuByteOffset + (runByteStart - this.packedBaseByteOffset);
      const sub = {
        kind: cmd.kind,
        mode: 'TRIANGLE_STRIP',
        primitive: 5,
        firstVertex: 0,
        vertexCount: 4,
        count: cmd.count,
        instanceCount: cmd.count,
        firstInstance: run ? run.firstInstance : 0,
        stride: runStride,
        runStride,
        byteOffset: gpuByteOffset,
        byteStart: gpuByteOffset,
        byteEnd: gpuByteOffset + runStride * cmd.count,
        byteLength: runStride * cmd.count,
        batchKeyWords: cmd.batchKeyWords,
        programFamily: cmd.programFamily,
        blendMode: cmd.blendMode,
        textureSet: cmd.textureSet,
        clipSetId: cmd.clipSetId,
        scissorId: cmd.scissorId,
        passIslandId: cmd.passIslandId,
      };
      submissions.push(sub);
      drawSubmissions.push(sub);
    }
    return { all: submissions, draws: drawSubmissions };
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

  // Copies instance bytes of all runs from the CPU slot pool into the CPU packed stream at the
  // exact order-ib run byte addresses. Returns { packedBytes, packedByteLength, packedCount }.
  _buildPackedStreamFromIb(planResult) {
    const ib = planResult.ib || planResult.orderIb;
    const runs = (ib && ib.runs) || [];
    let endByte = 0;
    for (const run of runs) {
      const runEnd = run.byteStart + run.count * run.runStride;
      if (runEnd > endByte) endByte = runEnd;
    }
    const neededFloats = Math.ceil((endByte + this.slotSpan * 4) / 4);
    if (this.packedF32.length < neededFloats) {
      const nextF32 = new Float32Array(Math.ceil(neededFloats * 1.5));
      nextF32.set(this.packedF32);
      this.packedF32 = nextF32;
      this.packedBytes = new Uint8Array(this.packedF32.buffer, this.packedF32.byteOffset, this.packedF32.byteLength);
      this._gpuPackedMirrorU32 = new Uint32Array(this.packedF32.length);
      this._packedMirrorValid = false;
    }

    const prevUsedEnd = this._prevPackedUsedEnd || 0;
    if (endByte < prevUsedEnd) {
      this.packedBytes.fill(0, Math.max(0, endByte - this.packedBaseByteOffset), Math.min(this.packedBytes.length, prevUsedEnd - this.packedBaseByteOffset));
    }

    const isSceneBuilder = this.mode === 'scene-builder' && this.sceneBuilder;
    const slotPoolBytes = isSceneBuilder ? this.sceneBuilder.poolBytes : this.poolBytes;
    const cpuSlotSpan = isSceneBuilder ? this.sceneBuilder._poolSpan() : this.slotSpan;
    const poolRegionBase = isSceneBuilder
      ? this.sceneBuilder.baseByteOffset
      : this.poolByteOffset;

    const orderIndex = ib.orderIndex;
    for (const run of runs) {
      const runStride = run.runStride;
      for (let j = 0; j < run.count; j += 1) {
        const packIndex = run.firstInstance + j;
        const slotId = orderIndex[packIndex];
        const dstRelByte = (run.byteStart - this.packedBaseByteOffset) + j * runStride;

        let srcByteOffset;
        if (!isSceneBuilder) {
          const poolIndex = this.slotIdToPoolIndex.get(slotId);
          if (poolIndex !== undefined) {
            srcByteOffset = poolIndex * cpuSlotSpan;
          } else {
            const tuple = ib.slotRange ? ib.slotRange.get(slotId) : null;
            srcByteOffset = tuple ? tuple[1] - poolRegionBase : slotId * cpuSlotSpan;
          }
        } else {
          const item = this.sceneBuilder.itemsBySlot.get(slotId);
          srcByteOffset = item ? (item.slotId - this.sceneBuilder.firstSlotId) * cpuSlotSpan : -1;
        }

        if (srcByteOffset < 0 || srcByteOffset + runStride > slotPoolBytes.byteLength) {
          throw new RangeError(`packed sync: cannot locate CPU pool bytes for slotId ${slotId} (run ${run.commandIndex}, stride ${runStride}, srcByteOffset ${srcByteOffset})`);
        }
        this.packedBytes.set(slotPoolBytes.subarray(srcByteOffset, srcByteOffset + runStride), dstRelByte);
      }
    }

    this._prevPackedUsedEnd = endByte;
    return {
      packedBytes: this.packedBytes,
      packedByteLength: endByte,
      packedCount: ib.count !== undefined ? ib.count : 0,
    };
  }

  _diffPackedAgainstMirror(packedByteLength, mergeGapBytes) {
    const curU32 = new Uint32Array(this.packedBytes.buffer, this.packedBytes.byteOffset, Math.floor(this.packedBytes.byteLength / 4));
    if (this._gpuPackedMirrorU32.length < curU32.length) {
      this._gpuPackedMirrorU32 = new Uint32Array(curU32.length);
      this._packedMirrorValid = false;
    }
    const effectiveMirror = this._gpuPackedMirrorU32;
    if (!this._packedMirrorValid) {
      const allBytes = packedByteLength > 0 ? [[this.gpuByteOffset, this.gpuByteOffset + packedByteLength]] : [];
      effectiveMirror.set(curU32.subarray(0, Math.floor(packedByteLength / 4)), 0);
      this._packedMirrorValid = true;
      return allBytes;
    }

    const fullWords = Math.floor(packedByteLength / 4);
    const ranges = [];
    let runStartWord = -1;
    for (let w = 0; w <= fullWords; w += 1) {
      const differs = w < fullWords && curU32[w] !== effectiveMirror[w];
      if (differs && runStartWord === -1) {
        runStartWord = w;
      } else if (!differs && runStartWord !== -1) {
        ranges.push([this.gpuByteOffset + runStartWord * 4, this.gpuByteOffset + w * 4]);
        runStartWord = -1;
      }
    }
    const merged = mergeByteRanges(ranges, mergeGapBytes);
    for (const [gs, ge] of merged) {
      const relS = gs - this.gpuByteOffset;
      const relE = ge - this.gpuByteOffset;
      effectiveMirror.set(curU32.subarray(relS / 4, relE / 4), relS / 4);
    }
    return merged;
  }

  // Uploads the current frame to GPU and returns draw submissions + upload stats.
  // Default model is 'packed': GPU ARRAY_BUFFER receives draw-order packed instances from
  // ib.runs, so callers submit runs via gl.drawArraysInstanced (see drawSubmissions.draws).
  syncGpu(syncOptions = {}) {
    if (!this.uploader) {
      throw new Error('syncGpu: no gpu-uploader attached; pass { gl } to createKernelSoaRenderBridge or call attachGpu');
    }
    const model = syncOptions.model || this.defaultModel || 'packed';
    if (model !== 'packed' && model !== 'fixed-slot') {
      throw new RangeError(`syncGpu: model must be 'packed' or 'fixed-slot', got ${String(model)}`);
    }

    if (syncOptions.boxesSoA) {
      this.update(syncOptions.boxesSoA, syncOptions.mapping !== undefined ? syncOptions.mapping : this.defaultMapping, syncOptions);
    }
    let planResult = syncOptions.planResult || syncOptions.drawPlanResult || null;
    if (!planResult) {
      const planIsFresh = this._lastPlanResult
        && this._lastPlanSourceRevision === this._sourceRevision
        && syncOptions.boxesSoA === undefined;
      if (!planIsFresh || syncOptions.forcePlanRebuild === true) {
        planResult = this.commitFrame({
          boxesSoA: this._lastSoaSource,
          mapping: syncOptions.mapping !== undefined ? syncOptions.mapping : this.defaultMapping,
          viewport: syncOptions.viewport,
          cull: syncOptions.cull,
        });
      } else {
        planResult = this._lastPlanResult;
      }
    }

    const plan = planResult.plan || planResult.drawPlan || planResult;
    const ib = planResult.ib || planResult.orderIb;
    const drawSubmissionsObj = this._buildDrawSubmissions(plan, ib, this.stride);
    const drawSubmissions = drawSubmissionsObj.draws;
    const allSubmissions = drawSubmissionsObj.all;

    let instanceUpload;
    let packedInfo = null;
    let dirtySpanBytes = 0;
    let slotDirtyInfo = this.getDirtyByteRanges({ mergeGapBytes: this.maxMergeGapBytes });

    const effectiveMergeGap = syncOptions.mergeGapBytes !== undefined
      ? syncOptions.mergeGapBytes
      : this.uploaderMergeGapBytes;

    if (model === 'packed') {
      packedInfo = this._buildPackedStreamFromIb(planResult);
      const packedChangedRanges = this._diffPackedAgainstMirror(packedInfo.packedByteLength, effectiveMergeGap);
      for (const [s, e] of packedChangedRanges) dirtySpanBytes += e - s;
      const maxEnd = packedChangedRanges.reduce((m, [, e]) => Math.max(m, e), this.gpuByteOffset + packedInfo.packedByteLength);
      this._ensureUploaderCapacityForBytes(maxEnd);
      instanceUpload = uploadPoolRangesWithBufferUploader(
        this.uploader,
        packedInfo.packedBytes,
        packedChangedRanges,
        { poolByteOffset: this.gpuByteOffset, gpuByteOffset: this.gpuByteOffset, mergeGapBytes: 0 },
      );
    } else {
      // Explicit opt-in legacy fixed-slot VBO copy (not compatible with drawArraysInstanced order).
      const ranges = slotDirtyInfo.poolByteRanges;
      for (const [s, e] of ranges) dirtySpanBytes += e - s;
      const maxEnd = ranges.reduce((m, [, e]) => Math.max(m, e), 0);
      this._ensureUploaderCapacityForBytes(maxEnd);
      const poolBytes = this.getPoolBytes();
      instanceUpload = uploadPoolRangesWithBufferUploader(this.uploader, poolBytes, ranges, {
        poolByteOffset: this.poolByteOffset,
        gpuByteOffset: this.gpuByteOffset,
        mergeGapBytes: 0,
      });
      // Flush SceneBuilder tracker if in scene-builder fixed-slot mode.
      if (this.mode === 'scene-builder') {
        this.sceneBuilder.consumeUploads();
      }
    }

    // Consume CPU slot pool dirty queue only after successful GPU upload.
    if (this.mode === 'pool') {
      this.uploadTracker.clear();
    } else if (model === 'packed' && this.mode === 'scene-builder') {
      this.sceneBuilder.consumeUploads();
    }

    this._lastOrderIndex = planResult.orderIndex ? new Uint32Array(planResult.orderIndex) : this._lastOrderIndex;

    let unionSlotDirtyBytes = 0;
    for (const ranges of slotDirtyInfo.dirtyRangesBySlot.values()) {
      for (const [s, e] of ranges) unionSlotDirtyBytes += e - s;
    }

    const poolByteLength = model === 'packed'
      ? (packedInfo ? packedInfo.packedByteLength : 0)
      : (this.capacitySlots * this.slotSpan);

    const stats = {
      model,
      drawCalls: plan.stats ? plan.stats.drawCalls : (planResult.drawCalls || drawSubmissions.length),
      instanceCount: plan.stats ? plan.stats.instanceCount : (planResult.instanceCount || 0),
      drawSubmissions,
      submissions: allSubmissions,
      runs: ib.runs || [],
      orderIndex: planResult.orderIndex,
      dirtyBytes: dirtySpanBytes,
      packedDirtyBytes: dirtySpanBytes,
      slotPoolDirtyBytes: unionSlotDirtyBytes,
      bridgeDirtyBytes: dirtySpanBytes,
      slotDirtyBytes: unionSlotDirtyBytes,
      uploadBytes: instanceUpload.bytesUploaded,
      uploadSpanBytes: instanceUpload.bytesUploaded,
      bufferSubDataCalls: instanceUpload.calls,
      instanceBufferSubDataCalls: instanceUpload.calls,
      instanceBufferSubDataBytes: instanceUpload.bytesUploaded,
      orderBufferSubDataCalls: 0,
      orderBufferSubDataBytes: 0,
      totalBufferSubDataCalls: instanceUpload.calls,
      totalBufferSubDataBytes: instanceUpload.bytesUploaded,
      fullUploads: instanceUpload.fullUploads || 0,
      poolByteLength,
      packedByteLength: packedInfo ? packedInfo.packedByteLength : 0,
      packedByteOffset: this.gpuByteOffset,
      poolReductionRatio: poolByteLength > 0 ? 1 - instanceUpload.bytesUploaded / poolByteLength : 0,
      ranges: instanceUpload.ranges,
      dirtyRangesBySlot: slotDirtyInfo.dirtyRangesBySlot,
      uploadBatches: slotDirtyInfo.uploadBatches,
      overflowCount: planResult.overflowCount !== undefined ? planResult.overflowCount : 0,
      slotMap: this.slotMap,
      getPoolSlotForKey: (k) => this.getPoolSlotForKey(k),
      plan,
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
  }
}

export function createKernelSoaRenderBridge(options = {}) {
  return new KernelSoaRenderBridge(options);
}

export function buildPackedSubmissionsForPlan(plan, dirtyRangesBySlot, opts = {}) {
  const options = { ...(opts || {}) };
  const ibOpts = { ...options };
  // order-ib buildOrderIb names its pool base option baseByteOffset; accept poolByteOffset as an alias
  // so pool-relative dirty ranges align with slotByteOffsetInPool.
  if (ibOpts.baseByteOffset === undefined && options.poolByteOffset !== undefined) {
    ibOpts.baseByteOffset = options.poolByteOffset;
  }
  const ib = buildOrderIb(plan, ibOpts);
  return buildPackedUploadsFromSoa({ ib }, dirtyRangesBySlot, options);
}
