// SoA column reading, VecInstance/TexInstance field patch construction, and byte-exact pool diffing.
// Pure JS, browser-safe: no Node built-ins, no host globals, no text codecs.
//
// Coordinate conventions:
// - Kernel boxesSoA x/y/w/h and contentX/contentY/contentW/contentH are [x, y, w, h] (top-left + size).
// - Instance V_RECT / T_RECT stores edge form [x0, y0, x1, y1] (docs/02 §5.1), computed as
//   [x + dx - tx, y + dy - ty, x + dx + w - tx, y + dy + h - ty]. Default tx = ty = 0 (screen/absolute
//   space, C_x = C_y = 0, identity MAT_LINEAR). When spec.originX / spec.originY are supplied (or
//   spec.localRect === true with spec.originX/originY), V_RECT holds origin-relative local edges and
//   MAT_T holds [tx, ty] so the shader transform p' = A * p + C lands on the exact kernel rect.

import {
  VEC_STRIDE,
  TEX_STRIDE,
} from '../order-ib.mjs';
import {
  normalizeProgramKind,
} from '../batch-key.mjs';
import {
  VEC_OFFSETS,
  TEX_OFFSETS,
  normalizeColorValue,
  packRadiiFlat,
} from '../../scene-assembler/scene-builder.mjs';
import { mergeByteRanges } from '../../scene-assembler/dirty-upload.mjs';

export const DEFAULT_KERNEL_SOA_STRIDE = 12;

// Column indices in interleaved raw kernel output rows (matches kernel/session.mjs AUDIT_OUT_COLUMNS).
export const DEFAULT_KERNEL_SOA_COLUMNS = Object.freeze({
  nodeId: 0,
  x: 1,
  y: 2,
  w: 3,
  h: 4,
  contentX: 5,
  contentY: 6,
  contentW: 7,
  contentH: 8,
  baselineY: 9,
  flags: 10,
  lineCount: 11,
});

export const PRIM_KIND_TO_MODE = Object.freeze({
  rect: 0,
  fill: 0,
  ring: 1,
  border: 1,
  gradient: 2,
  dash: 3,
  dashRing: 3,
  dashring: 3,
  shadow: 4,
  shadowTexture: 4,
});

// Byte offsets re-exported as one lookup so callers never hardcode float indices.
export const INSTANCE_FIELD_BYTE_OFFSETS = Object.freeze({
  vec: Object.freeze({
    rect: VEC_OFFSETS.RECT,
    matLinear: VEC_OFFSETS.MAT_LINEAR,
    matT: VEC_OFFSETS.MAT_T,
    opacity: VEC_OFFSETS.OPACITY,
    primParam: VEC_OFFSETS.PRIM_PARAM,
    color: VEC_OFFSETS.COLOR,
    r01: VEC_OFFSETS.R01,
    r23: VEC_OFFSETS.R23,
    insets: VEC_OFFSETS.INSETS,
    aux0: VEC_OFFSETS.AUX0,
    aux1: VEC_OFFSETS.AUX1,
    aux2: VEC_OFFSETS.AUX2,
  }),
  tex: Object.freeze({
    rect: TEX_OFFSETS.RECT,
    uvRect: TEX_OFFSETS.UV_RECT,
    clamp: TEX_OFFSETS.CLAMP,
    color: TEX_OFFSETS.TINT,
    tint: TEX_OFFSETS.TINT,
    matLinear: TEX_OFFSETS.MAT_LINEAR,
    matT: TEX_OFFSETS.MAT_T_OP,
    opacity: TEX_OFFSETS.OPACITY,
    texModeParam: TEX_OFFSETS.MAT_T_OP + 12,
    param: TEX_OFFSETS.PARAM,
    auxUv: TEX_OFFSETS.AUX_UV,
  }),
});

export function isArrayLikeSequence(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.length === 'number'
    && (Array.isArray(value) || ArrayBuffer.isView(value));
}

export function requireNonNegativeInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label}: expected non-negative integer, got ${String(value)}`);
  }
  return value;
}

export function requirePositiveInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label}: expected positive integer, got ${String(value)}`);
  }
  return value;
}

export function requireFiniteNumber(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return n;
}

function cleanF32(value, label) {
  const f = Math.fround(requireFiniteNumber(value, label));
  return f === 0 ? 0 : f;
}

export function resolveInstanceFamily(programFamily) {
  const kind = normalizeProgramKind(programFamily === undefined || programFamily === null ? 'vec-a' : programFamily);
  return kind === 0 || kind === 3 ? 'vec' : 'tex';
}



export function resolvePrimMode(spec = {}) {
  if (spec.primMode !== undefined && spec.primMode !== null) {
    const mode = requireNonNegativeInt(spec.primMode, 'spec.primMode');
    if (mode > 15) throw new RangeError(`spec.primMode: expected 0..15, got ${mode}`);
    return mode;
  }
  const kind = spec.primKind !== undefined ? spec.primKind : spec.primitiveKind;
  if (kind === undefined || kind === null) return 0;
  if (typeof kind === 'number') {
    const mode = requireNonNegativeInt(kind, 'spec.primKind');
    if (mode > 15) throw new RangeError(`spec.primKind: expected 0..15, got ${mode}`);
    return mode;
  }
  const key = String(kind).trim();
  if (Object.prototype.hasOwnProperty.call(PRIM_KIND_TO_MODE, key)) return PRIM_KIND_TO_MODE[key];
  const lower = key.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(PRIM_KIND_TO_MODE, lower)) return PRIM_KIND_TO_MODE[lower];
  throw new RangeError(`spec.primKind: unsupported primitive kind ${String(kind)}`);
}

function soaLengthHint(soa) {
  const candidates = [
    soa.nodeKeys,
    soa.keys,
    soa.nodeIds,
    soa.boxIds,
    soa.x,
    soa.w,
  ];
  for (const col of candidates) {
    if (isArrayLikeSequence(col)) return col.length;
  }
  if (isArrayLikeSequence(soa.boxRect)) return Math.floor(soa.boxRect.length / 4);
  if (isArrayLikeSequence(soa.raw)) {
    const stride = soa.stride !== undefined ? requirePositiveInt(soa.stride, 'soa.stride') : DEFAULT_KERNEL_SOA_STRIDE;
    return Math.floor(soa.raw.length / stride);
  }
  return 0;
}

export function unwrapBoxesSoA(source) {
  if (!source || typeof source !== 'object') {
    throw new TypeError('boxesSoA source must be an object (SoA columns or { boxesSoA } session result)');
  }
  if (source.boxesSoA !== undefined && source.boxesSoA !== null) return source.boxesSoA;
  if (source.soa !== undefined && source.soa !== null && typeof source.soa === 'object'
    && (source.soa.x !== undefined || source.soa.boxRect !== undefined || source.soa.raw !== undefined)) {
    return source.soa;
  }
  return source;
}

// Normalizes kernel boxesSoA (from M71 session mountTree/updateDelta result or any compatible SoA)
// into column views accessible by box index. Supports named columns, boxRect/boxContent, or raw + stride.
export function readKernelSoa(source, options = {}) {
  const soa = unwrapBoxesSoA(source);
  const columns = {
    ...DEFAULT_KERNEL_SOA_STRIDE_COLUMNS(options.columns || soa.columns),
  };
  const stride = soa.stride !== undefined
    ? requirePositiveInt(soa.stride, 'soa.stride')
    : DEFAULT_KERNEL_SOA_STRIDE;
  const boxCountRaw = soa.boxCount !== undefined ? soa.boxCount : soaLengthHint(soa);
  const boxCount = requireNonNegativeInt(boxCountRaw, 'soa.boxCount');

  const raw = isArrayLikeSequence(soa.rawFloat32) ? soa.rawFloat32 : (isArrayLikeSequence(soa.raw) ? soa.raw : null);
  const boxRect = isArrayLikeSequence(soa.boxRect) ? soa.boxRect : null;
  const boxContent = isArrayLikeSequence(soa.boxContent) ? soa.boxContent : null;

  const columnReader = (name, vec4Array, vec4Index, fallbackValue = 0) => {
    const direct = soa[name];
    if (isArrayLikeSequence(direct)) {
      if (direct.length < boxCount) {
        throw new RangeError(`readKernelSoa: column ${name} length ${direct.length} < boxCount ${boxCount}`);
      }
      return (i) => direct[i];
    }
    if (vec4Array && vec4Array.length >= boxCount * 4) {
      return (i) => vec4Array[i * 4 + vec4Index];
    }
    if (raw && raw.length >= boxCount * stride && columns[name] !== undefined) {
      const colIdx = columns[name];
      return (i) => raw[i * stride + colIdx];
    }
    return () => fallbackValue;
  };

  const nodeKeysCol = isArrayLikeSequence(soa.nodeKeys) ? soa.nodeKeys
    : (isArrayLikeSequence(soa.keys) ? soa.keys : null);
  const nodeIdsCol = isArrayLikeSequence(soa.nodeIds) ? soa.nodeIds
    : (isArrayLikeSequence(soa.boxIds) ? soa.boxIds : null);

  const x = columnReader('x', boxRect, 0);
  const y = columnReader('y', boxRect, 1);
  const w = columnReader('w', boxRect, 2);
  const h = columnReader('h', boxRect, 3);
  const contentX = columnReader('contentX', boxContent, 0);
  const contentY = columnReader('contentY', boxContent, 1);
  const contentW = columnReader('contentW', boxContent, 2);
  const contentH = columnReader('contentH', boxContent, 3);
  const baselineY = columnReader('baselineY', null, 0, 0);
  const flags = columnReader('flags', null, 0, 0);
  const lineCount = columnReader('lineCount', null, 0, 0);
  const nodeIdReader = nodeIdsCol && nodeIdsCol.length >= boxCount
    ? (i) => nodeIdsCol[i] >>> 0
    : columnReader('nodeId', null, 0, 0);

  const nodeKeys = new Array(boxCount);
  const nodeIds = new Array(boxCount);
  for (let i = 0; i < boxCount; i += 1) {
    nodeIds[i] = Number(nodeIdReader(i)) >>> 0;
    nodeKeys[i] = nodeKeysCol ? nodeKeysCol[i] : nodeIds[i];
  }

  const reader = (fn) => (i) => requireFiniteNumber(fn(i), 'boxesSoA value');
  return {
    boxCount,
    stride,
    soa,
    nodeKeys,
    nodeIds,
    x: reader(x),
    y: reader(y),
    w: reader(w),
    h: reader(h),
    contentX: reader(contentX),
    contentY: reader(contentY),
    contentW: reader(contentW),
    contentH: reader(contentH),
    baselineY: reader(baselineY),
    flags: (i) => Number(flags(i)) >>> 0,
    lineCount: (i) => Number(lineCount(i)) >>> 0,
  };
}

function DEFAULT_KERNEL_SOA_STRIDE_COLUMNS(override) {
  return override ? { ...override } : DEFAULT_KERNEL_SOA_COLUMNS;
}

function readMappingEntry(mapping, key) {
  if (mapping == null) return undefined;
  if (typeof mapping === 'function') return mapping(key);
  if (mapping instanceof Map) {
    if (mapping.has(key)) return mapping.get(key);
    if (typeof key !== 'string' && mapping.has(String(key))) return mapping.get(String(key));
    return undefined;
  }
  if (Array.isArray(mapping)) return undefined;
  if (typeof mapping === 'object') {
    if (Object.prototype.hasOwnProperty.call(mapping, key)) return mapping[key];
    const strKey = String(key);
    if (Object.prototype.hasOwnProperty.call(mapping, strKey)) return mapping[strKey];
    return undefined;
  }
  throw new TypeError('mapping must be a plain object, Map, array of { nodeKey, ... }, or resolver function');
}

function normalizeMappingContainer(mapping) {
  if (!Array.isArray(mapping)) return mapping;
  const out = new Map();
  for (let i = 0; i < mapping.length; i += 1) {
    const entry = mapping[i];
    if (!entry || typeof entry !== 'object') {
      throw new TypeError(`mapping[${i}] must be an object with nodeKey/key`);
    }
    const key = entry.nodeKey !== undefined ? entry.nodeKey
      : (entry.key !== undefined ? entry.key : entry.externalKey);
    if (key === undefined || key === null) {
      throw new TypeError(`mapping[${i}] is missing nodeKey/key`);
    }
    out.set(key, entry);
  }
  return out;
}

function explicitSlotOf(spec) {
  if (!spec || typeof spec !== 'object') return undefined;
  if (spec.instanceSlot !== undefined && spec.instanceSlot !== null) return spec.instanceSlot;
  if (spec.slotIndexInPool !== undefined && spec.slotIndexInPool !== null) return spec.slotIndexInPool;
  if (spec.slotIndex !== undefined && spec.slotIndex !== null) return spec.slotIndex;
  if (spec.slot !== undefined && spec.slot !== null) return spec.slot;
  return undefined;
}

// Resolves which SoA boxes map to which pool slot index and logical slotId.
// Supports stable auto-slot assignment per nodeKey across calls when slotCache is supplied.
export function resolveSoaMapping(source, mappingInput, options = {}) {
  const soa = options.normalizedSoa || readKernelSoa(source, options);
  const mapping = normalizeMappingContainer(mappingInput);
  const defaultSpec = options.defaultSpec && typeof options.defaultSpec === 'object' ? options.defaultSpec : {};
  const mapUnmapped = options.mapUnmapped !== undefined ? Boolean(options.mapUnmapped) : mapping == null;
  const slotCache = options.slotCache instanceof Map ? options.slotCache : null;
  const reservedSlots = new Set();

  for (let i = 0; i < soa.boxCount; i += 1) {
    const spec = readMappingEntry(mapping, soa.nodeKeys[i]) ?? readMappingEntry(mapping, soa.nodeIds[i]);
    const explicit = explicitSlotOf(spec);
    if (explicit !== undefined) reservedSlots.add(explicit);
  }

  let nextAutoSlot = options.firstSlotIndex !== undefined
    ? requireNonNegativeInt(options.firstSlotIndex, 'firstSlotIndex')
    : 0;
  const assignedPoolSlots = new Map();
  const resolved = [];
  let unmappedCount = 0;

  const claimAutoSlot = (key) => {
    if (slotCache && slotCache.has(key)) return slotCache.get(key);
    while (reservedSlots.has(nextAutoSlot) || assignedPoolSlots.has(nextAutoSlot)) {
      nextAutoSlot += 1;
    }
    const chosen = nextAutoSlot;
    assignedPoolSlots.set(chosen, key);
    if (slotCache) slotCache.set(key, chosen);
    return chosen;
  };

  for (let i = 0; i < soa.boxCount; i += 1) {
    const nodeKey = soa.nodeKeys[i];
    let spec = readMappingEntry(mapping, nodeKey);
    if (spec === undefined || spec === null) spec = readMappingEntry(mapping, soa.nodeIds[i]);
    if (spec === false || (spec == null && !mapUnmapped)) {
      unmappedCount += 1;
      continue;
    }
    if (spec !== undefined && spec !== null && typeof spec !== 'object') {
      if (typeof spec === 'number') spec = { instanceSlot: spec };
      else throw new TypeError(`mapping spec for key ${String(nodeKey)} must be an object, slot number, or false`);
    }
    const mergedSpec = Object.keys(defaultSpec).length > 0 ? { ...defaultSpec, ...(spec || {}) } : (spec || {});
    let slotIndexInPool = explicitSlotOf(mergedSpec);
    if (slotIndexInPool === undefined) slotIndexInPool = claimAutoSlot(nodeKey);

    const slotId = mergedSpec.slotId !== undefined && mergedSpec.slotId !== null
      ? requireNonNegativeInt(mergedSpec.slotId, `mapping[${String(nodeKey)}].slotId`)
      : (typeof slotIndexInPool === 'number' && Number.isInteger(slotIndexInPool) && slotIndexInPool >= 0 ? slotIndexInPool : 0);

    resolved.push({
      soaIndex: i,
      nodeKey,
      nodeId: soa.nodeIds[i],
      spec: mergedSpec,
      slotIndexInPool,
      slotId,
    });
  }

  return { soa, entries: resolved, unmappedCount };
}

function pushF32Patch(patches, byteOffset, values, stride, label) {
  requireNonNegativeInt(byteOffset, `${label}.byteOffset`);
  if (byteOffset % 4 !== 0) throw new RangeError(`${label}.byteOffset must be 4-byte aligned, got ${byteOffset}`);
  if (!isArrayLikeSequence(values) || values.length === 0) {
    throw new TypeError(`${label}.values must be a non-empty numeric array`);
  }
  const byteLength = values.length * 4;
  if (byteOffset + byteLength > stride) {
    throw new RangeError(`${label}: patch [${byteOffset}, ${byteOffset + byteLength}) exceeds instance stride ${stride}`);
  }
  const f32Values = new Array(values.length);
  for (let j = 0; j < values.length; j += 1) f32Values[j] = cleanF32(values[j], `${label}.values[${j}]`);
  patches.push({ byteOffset, values: f32Values });
}

function soaSourceValue(sourceName, soa, i) {
  switch (sourceName) {
    case 'x': return soa.x(i);
    case 'y': return soa.y(i);
    case 'w': return soa.w(i);
    case 'h': return soa.h(i);
    case 'contentX': return soa.contentX(i);
    case 'contentY': return soa.contentY(i);
    case 'contentW': return soa.contentW(i);
    case 'contentH': return soa.contentH(i);
    case 'baselineY': return soa.baselineY(i);
    case 'lineCount': return soa.lineCount(i);
    case 'flags': return soa.flags(i);
    case 'nodeId': return soa.nodeIds[i];
    case 'rect': {
      const x = soa.x(i);
      const y = soa.y(i);
      const w = soa.w(i);
      const h = soa.h(i);
      return [x, y, x + w, y + h];
    }
    case 'content': {
      const cx = soa.contentX(i);
      const cy = soa.contentY(i);
      return [cx, cy, cx + soa.contentW(i), cy + soa.contentH(i)];
    }
    case 'rectXYWH': return [soa.x(i), soa.y(i), soa.w(i), soa.h(i)];
    case 'contentXYWH': return [soa.contentX(i), soa.contentY(i), soa.contentW(i), soa.contentH(i)];
    case 'rectX1': return soa.x(i) + soa.w(i);
    case 'rectY1': return soa.y(i) + soa.h(i);
    case 'contentX1': return soa.contentX(i) + soa.contentW(i);
    case 'contentY1': return soa.contentY(i) + soa.contentH(i);
    default:
      throw new RangeError(`unknown SoA field source '${String(sourceName)}'`);
  }
}

function buildContentPatches(patches, contentCfg, contentByteOffsetAlias, soa, i, stride, familyOffsets) {
  let cfg = contentCfg;
  if (cfg === undefined || cfg === null) {
    if (contentByteOffsetAlias === undefined || contentByteOffsetAlias === null) return;
    cfg = { byteOffset: contentByteOffsetAlias };
  } else if (typeof cfg === 'number') {
    cfg = { byteOffset: cfg };
  }
  if (typeof cfg !== 'object') throw new TypeError('spec.content must be a byte offset number or an object');

  const byteOffset = cfg.byteOffset !== undefined ? cfg.byteOffset : cfg.offset;
  if (byteOffset !== undefined && byteOffset !== null && cfg.enabled !== false) {
    const cx = soa.contentX(i);
    const cy = soa.contentY(i);
    const cw = soa.contentW(i);
    const ch = soa.contentH(i);
    const values = cfg.layout === 'xywh' ? [cx, cy, cw, ch] : [cx, cy, cx + cw, cy + ch];
    pushF32Patch(patches, byteOffset, values, stride, 'content rect');
  }
  if (cfg.baselineByteOffset !== undefined && cfg.baselineByteOffset !== null) {
    pushF32Patch(patches, cfg.baselineByteOffset, [soa.baselineY(i)], stride, 'content.baselineY');
  }
  if (cfg.lineCountByteOffset !== undefined && cfg.lineCountByteOffset !== null) {
    pushF32Patch(patches, cfg.lineCountByteOffset, [soa.lineCount(i)], stride, 'content.lineCount');
  }
  if (cfg.contentWByteOffset !== undefined && cfg.contentWByteOffset !== null) {
    pushF32Patch(patches, cfg.contentWByteOffset, [soa.contentW(i)], stride, 'content.contentW');
  }
  if (cfg.contentHByteOffset !== undefined && cfg.contentHByteOffset !== null) {
    pushF32Patch(patches, cfg.contentHByteOffset, [soa.contentH(i)], stride, 'content.contentH');
  }
}

// Computes desired instance-relative f32 field patches for one SoA box + its mapping spec.
export function computeSoaFieldPatches(soa, i, spec, options = {}) {
  const programFamily = spec.programFamily !== undefined ? spec.programFamily
    : (spec.programKind !== undefined ? spec.programKind : 'vec-a');
  const family = resolveInstanceFamily(programFamily);
  const defaultStride = family === 'vec' ? VEC_STRIDE : TEX_STRIDE;
  const stride = options.stride !== undefined
    ? requirePositiveInt(options.stride, 'stride')
    : defaultStride;
  const familyOffsets = family === 'vec' ? INSTANCE_FIELD_BYTE_OFFSETS.vec : INSTANCE_FIELD_BYTE_OFFSETS.tex;
  const patches = [];

  const hasExplicitOrigin = spec.originX !== undefined || spec.originY !== undefined
    || spec.translateX !== undefined || spec.translateY !== undefined;
  const localMode = spec.localRect === true || (hasExplicitOrigin && spec.localRect !== false && spec.screenSpace !== true);
  const tx = localMode ? requireFiniteNumber(spec.originX !== undefined ? spec.originX : (spec.translateX || 0), 'spec.originX') : 0;
  const ty = localMode ? requireFiniteNumber(spec.originY !== undefined ? spec.originY : (spec.translateY || 0), 'spec.originY') : 0;

  const x = soa.x(i);
  const y = soa.y(i);
  const w = soa.w(i);
  const h = soa.h(i);
  const dx = spec.rectOffsetX !== undefined ? requireFiniteNumber(spec.rectOffsetX, 'spec.rectOffsetX') : 0;
  const dy = spec.rectOffsetY !== undefined ? requireFiniteNumber(spec.rectOffsetY, 'spec.rectOffsetY') : 0;
  const dw = spec.rectWidthDelta !== undefined ? requireFiniteNumber(spec.rectWidthDelta, 'spec.rectWidthDelta') : 0;
  const dh = spec.rectHeightDelta !== undefined ? requireFiniteNumber(spec.rectHeightDelta, 'spec.rectHeightDelta') : 0;

  let rectValues;
  if (spec.rectLayout === 'xywh') {
    rectValues = [x + dx - tx, y + dy - ty, w + dw, h + dh];
  } else {
    const x0 = x + dx - tx;
    const y0 = y + dy - ty;
    rectValues = [x0, y0, x0 + w + dw, y0 + h + dh];
  }
  if (spec.writeRect !== false) {
    pushF32Patch(patches, familyOffsets.rect, rectValues, stride, 'rect');
  }

  if (spec.writeMatrix !== false) {
    const matLinear = spec.matrixLinear !== undefined ? spec.matrixLinear : [1, 0, 0, 1];
    pushF32Patch(patches, familyOffsets.matLinear, matLinear, stride, 'matrixLinear');
  }
  if (spec.writeTranslation !== false) {
    pushF32Patch(patches, familyOffsets.matT, [tx, ty], stride, 'translation');
  }
  if (family === 'vec') {
    if (spec.writeOpacity !== false) {
      pushF32Patch(patches, familyOffsets.opacity, [spec.opacity !== undefined ? spec.opacity : 1], stride, 'opacity');
    }
    if (spec.writePrimParam !== false) {
      const primMode = resolvePrimMode(spec);
      const subFlags = spec.subFlags !== undefined ? requireNonNegativeInt(spec.subFlags, 'spec.subFlags') : 0;
      pushF32Patch(patches, familyOffsets.primParam, [primMode + subFlags * 256], stride, 'primParam');
    }
    if (spec.writeColor !== false) {
      const color = spec.colorRgba !== undefined ? spec.colorRgba : (spec.color !== undefined ? spec.color : [1, 1, 1, 1]);
      pushF32Patch(patches, familyOffsets.color, normalizeColorValue(color, 'spec.color'), stride, 'color');
    }
    if (spec.radii !== undefined || spec.borderRadius !== undefined) {
      const flat = packRadiiFlat(spec.radii !== undefined ? spec.radii : spec.borderRadius);
      pushF32Patch(patches, familyOffsets.r01, flat.slice(0, 4), stride, 'radii.r01');
      pushF32Patch(patches, familyOffsets.r23, flat.slice(4, 8), stride, 'radii.r23');
    }
    if (spec.insets !== undefined) {
      const insets = isArrayLikeSequence(spec.insets) && spec.insets.length === 4
        ? Array.from(spec.insets)
        : [spec.insets, spec.insets, spec.insets, spec.insets];
      pushF32Patch(patches, familyOffsets.insets, insets, stride, 'insets');
    }
  } else {
    if (spec.uvRect !== undefined || spec.writeUvRect !== false) {
      pushF32Patch(patches, familyOffsets.uvRect, spec.uvRect !== undefined ? spec.uvRect : [0, 0, 1, 1], stride, 'uvRect');
    }
    if (spec.writeOpacity !== false) {
      pushF32Patch(patches, familyOffsets.opacity, [spec.opacity !== undefined ? spec.opacity : 1], stride, 'opacity');
    }
    if (spec.colorRgba !== undefined || spec.color !== undefined || spec.writeColor !== false) {
      const color = spec.colorRgba !== undefined ? spec.colorRgba : (spec.color !== undefined ? spec.color : [1, 1, 1, 1]);
      pushF32Patch(patches, familyOffsets.tint, normalizeColorValue(color, 'spec.color'), stride, 'tint');
    }
    if (spec.writePrimParam !== false) {
      const texMode = spec.texMode !== undefined ? requireNonNegativeInt(spec.texMode, 'spec.texMode') : 0;
      const subFlags = spec.subFlags !== undefined ? requireNonNegativeInt(spec.subFlags, 'spec.subFlags') : 0;
      pushF32Patch(patches, familyOffsets.texModeParam, [texMode + subFlags * 256], stride, 'texModeParam');
    }
  }

  buildContentPatches(
    patches,
    spec.content,
    spec.contentOffset !== undefined ? spec.contentOffset : spec.contentByteOffset,
    soa,
    i,
    stride,
    familyOffsets,
  );
  if (spec.baselineByteOffset !== undefined && spec.baselineByteOffset !== null) {
    pushF32Patch(patches, spec.baselineByteOffset, [soa.baselineY(i)], stride, 'baselineByteOffset');
  }
  if (spec.lineCountByteOffset !== undefined && spec.lineCountByteOffset !== null) {
    pushF32Patch(patches, spec.lineCountByteOffset, [soa.lineCount(i)], stride, 'lineCountByteOffset');
  }

  const extra = [];
  if (Array.isArray(spec.contentFields)) extra.push(...spec.contentFields);
  if (Array.isArray(spec.fields)) extra.push(...spec.fields);
  for (let k = 0; k < extra.length; k += 1) {
    const f = extra[k];
    if (!f || typeof f !== 'object') throw new TypeError(`fields[${k}] must be an object`);
    const sourceName = f.source !== undefined ? f.source : (f.column !== undefined ? f.column : f.name);
    const val = soaSourceValue(sourceName, soa, i);
    const values = isArrayLikeSequence(val) ? Array.from(val) : [val];
    pushF32Patch(patches, f.byteOffset !== undefined ? f.byteOffset : f.offset, values, stride, `fields[${k}]`);
  }

  return patches;
}

function mergeSlotDirtyIntervals(perSlotLocalRanges, maxMergeGapBytes) {
  const out = new Map();
  for (const [slot, ranges] of perSlotLocalRanges) {
    if (ranges.length === 0) continue;
    out.set(slot, mergeByteRanges(ranges, maxMergeGapBytes));
  }
  return out;
}

function sumRangeBytes(ranges) {
  let sum = 0;
  for (const [s, e] of ranges) sum += e - s;
  return sum;
}

export function buildPoolByteRangesFromSlotRanges(bySlotRanges, options = {}) {
  const slotSpan = requirePositiveInt(options.slotSpan !== undefined ? options.slotSpan : VEC_STRIDE, 'slotSpan');
  const poolByteOffset = options.poolByteOffset !== undefined
    ? requireNonNegativeInt(options.poolByteOffset, 'poolByteOffset')
    : 0;
  const mergeGapBytes = options.mergeGapBytes !== undefined
    ? requireNonNegativeInt(options.mergeGapBytes, 'mergeGapBytes')
    : 0;
  const alignBytes = options.alignBytes !== undefined ? requirePositiveInt(options.alignBytes, 'alignBytes') : 4;

  const absolute = [];
  for (const [slot, ranges] of bySlotRanges) {
    const base = poolByteOffset + slot * slotSpan;
    for (const [s, e] of ranges) {
      if (e > s) absolute.push([base + s, base + e]);
    }
  }
  if (absolute.length === 0) return [];

  absolute.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const aligned = absolute.map(([s, e]) => [
    Math.floor(s / alignBytes) * alignBytes,
    Math.ceil(e / alignBytes) * alignBytes,
  ]);
  return mergeByteRanges(aligned, mergeGapBytes);
}

// Standalone incremental SoA -> preallocated instance pool writer.
// Only differing 4-byte f32 words are written; dirty intervals are instance-relative [start, end)
// per slot plus merged absolute pool byte intervals [byteStart, byteEnd).
export function writeSoaBoxesToInstancePool(boxesSoA, mapping, options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('writeSoaBoxesToInstancePool: options must be an object');
  }
  const resolved = resolveSoaMapping(boxesSoA, mapping, options);
  const { soa, entries, unmappedCount } = resolved;

  const stride = options.stride !== undefined ? requirePositiveInt(options.stride, 'stride') : VEC_STRIDE;
  const slotSpan = options.slotSpan !== undefined ? requirePositiveInt(options.slotSpan, 'slotSpan') : stride;
  if (slotSpan < stride) throw new RangeError(`slotSpan ${slotSpan} must be >= stride ${stride}`);
  const poolByteOffset = options.poolByteOffset !== undefined
    ? requireNonNegativeInt(options.poolByteOffset, 'poolByteOffset')
    : (options.baseByteOffset !== undefined ? requireNonNegativeInt(options.baseByteOffset, 'baseByteOffset') : 0);

  let poolF32 = options.poolF32 || null;
  if (poolF32 !== null && !(poolF32 instanceof Float32Array)) {
    throw new TypeError('options.poolF32 must be a Float32Array');
  }
  if (!poolF32 && options.poolBytes) {
    const pb = options.poolBytes;
    if (!ArrayBuffer.isView(pb)) throw new TypeError('options.poolBytes must be a typed array view');
    poolF32 = new Float32Array(pb.buffer, pb.byteOffset, Math.floor(pb.byteLength / 4));
  }

  let capacitySlots = options.capacitySlots !== undefined
    ? requirePositiveInt(options.capacitySlots, 'capacitySlots')
    : (options.poolSlotCapacity !== undefined ? requirePositiveInt(options.poolSlotCapacity, 'poolSlotCapacity') : null);
  if (poolF32 && capacitySlots === null) {
    capacitySlots = Math.floor((poolF32.length * 4) / slotSpan);
  }
  if (capacitySlots === null) capacitySlots = 64;

  const maxMergeGapBytes = options.maxMergeGapBytes !== undefined
    ? requireNonNegativeInt(options.maxMergeGapBytes, 'maxMergeGapBytes')
    : 0;

  let requiredCapacity = capacitySlots;
  let overflowCount = 0;
  const overflowSlots = [];
  const overflowKeys = [];
  const skippedInvalid = [];
  const overflowPolicy = options.overflowPolicy || 'count';
  if (overflowPolicy !== 'count' && overflowPolicy !== 'grow') {
    throw new RangeError(`overflowPolicy must be 'count' or 'grow', got ${String(overflowPolicy)}`);
  }

  if (overflowPolicy === 'grow') {
    for (const entry of entries) {
      const s = entry.slotIndexInPool;
      if (Number.isInteger(s) && s >= 0 && s + 1 > requiredCapacity) requiredCapacity = s + 1;
    }
    if (requiredCapacity > capacitySlots) {
      const nextFloatCount = Math.ceil((requiredCapacity * slotSpan) / 4);
      const nextF32 = new Float32Array(nextFloatCount);
      if (poolF32) nextF32.set(poolF32.subarray(0, Math.min(poolF32.length, nextF32.length)));
      poolF32 = nextF32;
      capacitySlots = requiredCapacity;
    }
  }

  if (!poolF32 || Math.floor((poolF32.length * 4) / slotSpan) < capacitySlots) {
    const neededFloats = Math.ceil((capacitySlots * slotSpan) / 4);
    const nextF32 = new Float32Array(Math.max(neededFloats, Math.ceil(capacitySlots * slotSpan / 4)));
    if (poolF32) nextF32.set(poolF32.subarray(0, Math.min(poolF32.length, nextF32.length)));
    poolF32 = nextF32;
  }
  const poolU32 = new Uint32Array(poolF32.buffer, poolF32.byteOffset, poolF32.length);
  const poolBytes = new Uint8Array(poolF32.buffer, poolF32.byteOffset, poolF32.byteLength);

  const perSlotDirty = new Map();
  let writtenBoxes = 0;
  let changedBoxes = 0;
  let writtenFieldValues = 0;
  let changedFieldValues = 0;
  const scratchF32 = new Float32Array(16);
  const scratchU32 = new Uint32Array(scratchF32.buffer);

  const writtenByNodeKey = new Map();
  const slotToNodeKey = new Map();

  for (const entry of entries) {
    const slot = entry.slotIndexInPool;
    if (!Number.isInteger(slot) || slot < 0) {
      skippedInvalid.push({ nodeKey: entry.nodeKey, slotIndexInPool: slot, reason: 'invalid-slot' });
      overflowCount += 1;
      overflowKeys.push(entry.nodeKey);
      continue;
    }
    if (slot >= capacitySlots) {
      overflowCount += 1;
      overflowSlots.push(slot);
      overflowKeys.push(entry.nodeKey);
      continue;
    }

    writtenByNodeKey.set(entry.nodeKey, entry);
    slotToNodeKey.set(slot, entry.nodeKey);

    const entryFamily = resolveInstanceFamily(
      entry.spec.programFamily !== undefined ? entry.spec.programFamily : (entry.spec.programKind !== undefined ? entry.spec.programKind : 'vec-a'),
    );
    const entryStride = entry.spec.stride !== undefined
      ? requirePositiveInt(entry.spec.stride, 'spec.stride')
      : (options.stride !== undefined || options.slotSpan !== undefined
        ? (entryFamily === 'vec' ? VEC_STRIDE : Math.min(stride, TEX_STRIDE))
        : (entryFamily === 'vec' ? VEC_STRIDE : TEX_STRIDE));
    if (entryStride > slotSpan) {
      throw new RangeError(`instance stride ${entryStride} exceeds pool slotSpan ${slotSpan}`);
    }
    const patches = computeSoaFieldPatches(soa, entry.soaIndex, entry.spec, { stride: entryStride });
    const slotByteBase = slot * slotSpan;
    let slotDirty = perSlotDirty.get(slot) || null;
    let slotChangedNow = false;
    writtenBoxes += 1;

    for (const patch of patches) {
      const values = patch.values;
      scratchF32.set(values, 0);
      for (let j = 0; j < values.length; j += 1) {
        const floatIndex = (slotByteBase + patch.byteOffset) / 4 + j;
        if (floatIndex < 0 || floatIndex >= poolF32.length) {
          throw new RangeError(`pool write out of bounds at float index ${floatIndex} for slot ${slot}`);
        }
        writtenFieldValues += 1;
        if (poolU32[floatIndex] !== scratchU32[j]) {
          poolF32[floatIndex] = values[j];
          changedFieldValues += 1;
          if (!slotDirty) {
            slotDirty = [];
            perSlotDirty.set(slot, slotDirty);
          }
          slotDirty.push([patch.byteOffset + j * 4, patch.byteOffset + j * 4 + 4]);
          slotChangedNow = true;
        }
      }
    }
    if (slotChangedNow) changedBoxes += 1;
  }

  const dirtyRangesBySlot = mergeSlotDirtyIntervals(perSlotDirty, maxMergeGapBytes);
  const poolByteRanges = buildPoolByteRangesFromSlotRanges(dirtyRangesBySlot, {
    slotSpan,
    poolByteOffset,
    mergeGapBytes: options.mergeGapBytes !== undefined ? options.mergeGapBytes : 0,
    alignBytes: options.alignBytes !== undefined ? options.alignBytes : 4,
  });

  let dirtyBytes = 0;
  for (const ranges of dirtyRangesBySlot.values()) dirtyBytes += sumRangeBytes(ranges);
  let uploadSpanBytes = 0;
  for (const [s, e] of poolByteRanges) uploadSpanBytes += e - s;

  return {
    poolF32,
    poolU32,
    poolBytes,
    stride,
    slotSpan,
    poolByteOffset,
    capacitySlots,
    poolSlotCapacity: capacitySlots,
    poolByteLength: capacitySlots * slotSpan,
    boxCount: soa.boxCount,
    mappedCount: entries.length,
    writtenBoxes,
    writtenCount: writtenBoxes,
    unmappedCount,
    changedBoxes,
    changedSlotCount: dirtyRangesBySlot.size,
    dirtySlotCount: dirtyRangesBySlot.size,
    dirtySlots: Array.from(dirtyRangesBySlot.keys()).sort((a, b) => a - b),
    dirtyRangesBySlot,
    dirtyByteRanges: poolByteRanges,
    poolByteRanges,
    dirtyBytes,
    uploadBytes: uploadSpanBytes,
    uploadSpanBytes,
    mergeGapExtraBytes: Math.max(0, uploadSpanBytes - dirtyBytes),
    writtenFieldValues,
    changedFieldValues,
    overflowCount,
    overflowSlots,
    overflowKeys,
    overflowPolicy,
    skippedInvalid,
    writtenByNodeKey,
    slotToNodeKey,
  };
}
