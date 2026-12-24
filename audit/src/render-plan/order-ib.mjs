// Order index buffer + fixed-slot range map + dirty field submission helpers.
// Pure JS; imports only the pure slots.mjs range merger. No Node built-ins.

import { mergeDirtyRanges } from '../ir/slots.mjs';
import { normalizeProgramKind } from './batch-key.mjs';

export const VEC_STRIDE = 208;
export const TEX_STRIDE = 128;
export const STRIDE_ALIGNMENT = 4;
export const MAX_INSTANCE_STRIDE = 4096;
export const MAX_INSTANCE_BUFFER_BYTES = 256 * 1024 * 1024;

const DRAW_KINDS = new Set(['instanced', 'single', 'canvas', 'live']);

function requireU32(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${String(value)}`);
  }
  return value;
}

function isArrayLikeSequence(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.length === 'number'
    && (Array.isArray(value) || ArrayBuffer.isView(value));
}

export function validateStride(stride, opts = {}) {
  const maxStride = opts.maxStride !== undefined ? opts.maxStride : MAX_INSTANCE_STRIDE;
  if (typeof stride !== 'number' || !Number.isInteger(stride) || stride < STRIDE_ALIGNMENT) {
    throw new RangeError(`stride: expected integer >= ${STRIDE_ALIGNMENT}, got ${String(stride)}`);
  }
  if (stride % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`stride: ${stride} is not ${STRIDE_ALIGNMENT}-byte aligned`);
  }
  if (!Number.isInteger(maxStride) || maxStride < STRIDE_ALIGNMENT) {
    throw new RangeError(`stride: invalid maxStride ${String(maxStride)}`);
  }
  if (stride > maxStride) throw new RangeError(`stride: ${stride} exceeds limit ${maxStride}`);
  return stride;
}

export function resolveInstanceStride(programFamily, opts = {}) {
  const kind = normalizeProgramKind(programFamily);
  let stride;
  if (kind === 0 || kind === 3) stride = opts.vecStride !== undefined ? opts.vecStride : VEC_STRIDE;
  else if (kind === 1 || kind === 2) stride = opts.texStride !== undefined ? opts.texStride : TEX_STRIDE;
  else if (opts.reservedStride !== undefined) stride = opts.reservedStride;
  else throw new RangeError(`resolveInstanceStride: no stride configured for programKind ${kind}`);
  return validateStride(stride, opts);
}

function validateByteOffset(byteOffset, stride, opts, label) {
  const maxBytes = opts.maxBufferBytes !== undefined ? opts.maxBufferBytes : MAX_INSTANCE_BUFFER_BYTES;
  if (!Number.isInteger(maxBytes) || maxBytes < STRIDE_ALIGNMENT) {
    throw new RangeError(`${label}: invalid maxBufferBytes ${String(maxBytes)}`);
  }
  if (typeof byteOffset !== 'number' || !Number.isInteger(byteOffset) || byteOffset < 0) {
    throw new RangeError(`${label}: byte offset must be a non-negative integer, got ${String(byteOffset)}`);
  }
  if (byteOffset % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`${label}: byte offset ${byteOffset} is not ${STRIDE_ALIGNMENT}-byte aligned`);
  }
  if (!Number.isSafeInteger(byteOffset + stride)) {
    throw new RangeError(`${label}: byte offset ${byteOffset} overflows safe integer range`);
  }
  if (byteOffset + stride > maxBytes) {
    throw new RangeError(`${label}: range [${byteOffset}, ${byteOffset + stride}) exceeds buffer limit ${maxBytes}`);
  }
  return byteOffset;
}

export function computeFixedSlotByteOffset(slotId, stride, opts = {}) {
  const slot = requireU32(slotId, 'slotId');
  const strideBytes = validateStride(stride, opts);
  const base = opts.baseByteOffset !== undefined ? opts.baseByteOffset : 0;
  if (typeof base !== 'number' || !Number.isInteger(base) || base < 0 || base % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`computeFixedSlotByteOffset: baseByteOffset must be a ${STRIDE_ALIGNMENT}-byte aligned non-negative integer`);
  }
  const byteOffset = base + slot * strideBytes;
  return validateByteOffset(byteOffset, strideBytes, opts, `fixed slot ${slot}`);
}

export function computePackedByteOffset(instanceOffset, stride, opts = {}) {
  const index = requireU32(instanceOffset, 'instanceOffset');
  const strideBytes = validateStride(stride, opts);
  const base = opts.baseByteOffset !== undefined ? opts.baseByteOffset : 0;
  if (typeof base !== 'number' || !Number.isInteger(base) || base < 0 || base % STRIDE_ALIGNMENT !== 0) {
    throw new RangeError(`computePackedByteOffset: baseByteOffset must be a ${STRIDE_ALIGNMENT}-byte aligned non-negative integer`);
  }
  const byteOffset = base + index * strideBytes;
  return validateByteOffset(byteOffset, strideBytes, opts, `packed instance ${index}`);
}

function resolveCommandStride(cmd, ci, opts) {
  if (typeof opts.strideResolver === 'function') {
    return validateStride(opts.strideResolver(cmd, ci), opts);
  }
  if (opts.stride !== undefined) return validateStride(opts.stride, opts);
  const family = cmd.programFamily !== undefined
    ? cmd.programFamily
    : (cmd.batchKey && cmd.batchKey.programFamily !== undefined
      ? cmd.batchKey.programFamily
      : (cmd.batchKey && cmd.batchKey.programKind));
  if (family === undefined) throw new TypeError(`buildOrderIb: command[${ci}] missing programFamily`);
  return resolveInstanceStride(family, opts);
}

export function buildOrderIb(plan, opts = {}) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.commands)) {
    throw new TypeError('buildOrderIb: plan must have a commands array');
  }
  if (opts === null || typeof opts !== 'object') throw new TypeError('buildOrderIb: opts must be an object');

  const slots = [];
  const slotRange = new Map();
  const seen = new Map();
  const runs = [];

  for (let ci = 0; ci < plan.commands.length; ci += 1) {
    const cmd = plan.commands[ci];
    if (!cmd || typeof cmd !== 'object') throw new TypeError(`buildOrderIb: command[${ci}] must be an object`);
    if (cmd.kind === 'barrier') continue;
    if (!DRAW_KINDS.has(cmd.kind)) throw new RangeError(`buildOrderIb: unsupported command kind ${String(cmd.kind)}`);
    const indices = cmd.instanceIndices;
    if (!isArrayLikeSequence(indices)) {
      throw new TypeError(`buildOrderIb: command[${ci}].instanceIndices must be an array or Uint32Array`);
    }
    if (cmd.count !== undefined && cmd.count !== indices.length) {
      throw new RangeError(`buildOrderIb: command[${ci}] count ${cmd.count} != instanceIndices.length ${indices.length}`);
    }
    if (indices.length === 0) throw new RangeError(`buildOrderIb: command[${ci}] has no instances`);

    const stride = resolveCommandStride(cmd, ci, opts);
    const firstInstance = slots.length;
    for (let j = 0; j < indices.length; j += 1) {
      const slotId = requireU32(indices[j], `command[${ci}].instanceIndices[${j}]`);
      if (seen.has(slotId)) {
        throw new RangeError(`buildOrderIb: duplicate slotId ${slotId} in command[${seen.get(slotId)}] and command[${ci}]`);
      }
      const floatByteOffset = computeFixedSlotByteOffset(slotId, stride, opts);
      const instanceOffset = slots.length;
      slots.push(slotId);
      slotRange.set(slotId, Object.freeze([instanceOffset, floatByteOffset, stride]));
      seen.set(slotId, ci);
    }
    runs.push({
      commandIndex: ci,
      kind: cmd.kind,
      firstInstance,
      count: indices.length,
      stride,
      programFamily: cmd.programFamily !== undefined ? cmd.programFamily : (cmd.batchKey ? cmd.batchKey.programFamily : null),
      batchKeyWords: Array.isArray(cmd.batchKeyWords) ? cmd.batchKeyWords.slice(0, 3) : null,
    });
  }

  const orderIndex = new Uint32Array(slots);
  return {
    orderIndex,
    count: orderIndex.length,
    slotRange,
    runs,
  };
}

function normalizeSequenceForDiff(value, label) {
  if (value === undefined || value === null) return [];
  if (!isArrayLikeSequence(value)) throw new TypeError(`${label}: expected array or typed array`);
  return value;
}

export function diffOrderIndex(prev, next, opts = {}) {
  const a = normalizeSequenceForDiff(prev, 'diffOrderIndex(prev)');
  const b = normalizeSequenceForDiff(next, 'diffOrderIndex(next)');
  const lenA = a.length;
  const lenB = b.length;
  const maxLen = Math.max(lenA, lenB);
  const ranges = [];
  let openStart = -1;
  for (let i = 0; i < maxLen; i += 1) {
    const hasA = i < lenA;
    const hasB = i < lenB;
    if (hasA) {
      const va = a[i];
      if (typeof va !== 'number' || !Number.isInteger(va) || va < 0 || va > 0xffffffff) {
        throw new RangeError(`diffOrderIndex(prev)[${i}]: expected u32 integer, got ${String(va)}`);
      }
    }
    if (hasB) {
      const vb = b[i];
      if (typeof vb !== 'number' || !Number.isInteger(vb) || vb < 0 || vb > 0xffffffff) {
        throw new RangeError(`diffOrderIndex(next)[${i}]: expected u32 integer, got ${String(vb)}`);
      }
    }
    const changed = !hasA || !hasB || a[i] !== b[i];
    if (changed) {
      if (openStart === -1) openStart = i;
    } else if (openStart !== -1) {
      ranges.push({
        start: openStart,
        end: i,
        byteStart: openStart * 4,
        byteEnd: i * 4,
      });
      openStart = -1;
    }
  }
  if (openStart !== -1) {
    ranges.push({
      start: openStart,
      end: maxLen,
      byteStart: openStart * 4,
      byteEnd: maxLen * 4,
    });
  }
  if (opts && opts.bytesOnly === true) {
    return ranges.map((range) => ({ start: range.byteStart, end: range.byteEnd }));
  }
  return ranges;
}

function parseInstanceSlot(instanceSlot, opts) {
  let instanceOffset = null;
  let slotId = null;
  let floatByteOffset;
  let stride;
  if (typeof instanceSlot === 'number') {
    slotId = requireU32(instanceSlot, 'instanceSlot');
    if (opts.stride === undefined) throw new TypeError('buildFieldSubmissions: numeric instanceSlot requires opts.stride');
    stride = validateStride(opts.stride, opts);
    floatByteOffset = computeFixedSlotByteOffset(slotId, stride, opts);
    instanceOffset = slotId;
  } else if (Array.isArray(instanceSlot) || ArrayBuffer.isView(instanceSlot)) {
    if (instanceSlot.length < 3) throw new RangeError('buildFieldSubmissions: instanceSlot tuple must be [instanceOffset, floatByteOffset, stride]');
    instanceOffset = instanceSlot[0];
    floatByteOffset = instanceSlot[1];
    stride = instanceSlot[2];
  } else if (instanceSlot && typeof instanceSlot === 'object') {
    instanceOffset = instanceSlot.instanceOffset !== undefined ? instanceSlot.instanceOffset : null;
    slotId = instanceSlot.slotId !== undefined ? instanceSlot.slotId : null;
    stride = instanceSlot.stride;
    floatByteOffset = instanceSlot.floatByteOffset !== undefined ? instanceSlot.floatByteOffset
      : (instanceSlot.byteOffset !== undefined ? instanceSlot.byteOffset : undefined);
  } else {
    throw new TypeError('buildFieldSubmissions: instanceSlot must be a slotRange tuple or object');
  }
  if (instanceOffset !== null) requireU32(instanceOffset, 'instanceSlot.instanceOffset');
  if (slotId !== null) requireU32(slotId, 'instanceSlot.slotId');
  const strideBytes = validateStride(stride, opts);
  validateByteOffset(floatByteOffset, strideBytes, opts, 'instanceSlot.floatByteOffset');
  return { instanceOffset, slotId, floatByteOffset, stride: strideBytes };
}

function parseDirtyRange(entry, stride, index) {
  let start;
  let end;
  if (Array.isArray(entry) || ArrayBuffer.isView(entry)) {
    if (entry.length < 2) throw new RangeError(`dirtyRanges[${index}]: tuple must be [start, end]`);
    start = entry[0];
    end = entry[1];
  } else if (entry && typeof entry === 'object') {
    if (entry.start !== undefined || entry.end !== undefined) {
      start = entry.start;
      end = entry.end;
    } else if (entry.byteOffset !== undefined || entry.byteLength !== undefined) {
      start = entry.byteOffset;
      end = entry.byteOffset + entry.byteLength;
    } else if (entry.offset !== undefined || entry.length !== undefined) {
      start = entry.offset;
      end = entry.offset + entry.length;
    }
  }
  if (typeof start !== 'number' || typeof end !== 'number') {
    throw new TypeError(`dirtyRanges[${index}]: expected integer [start, end] byte range`);
  }
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    throw new RangeError(`dirtyRanges[${index}]: byte range bounds must be integers, got [${start}, ${end}]`);
  }
  if (start < 0 || end < start) throw new RangeError(`dirtyRanges[${index}]: invalid range [${start}, ${end})`);
  if (end > stride) throw new RangeError(`dirtyRanges[${index}]: range [${start}, ${end}) exceeds instance stride ${stride}`);
  return [start, end];
}

export function buildFieldSubmissions(instanceSlot, dirtyRanges, opts = {}) {
  const slot = parseInstanceSlot(instanceSlot, opts);
  if (dirtyRanges === undefined || dirtyRanges === null) return [];
  if (typeof dirtyRanges[Symbol.iterator] !== 'function' && typeof dirtyRanges.length !== 'number') {
    throw new TypeError('buildFieldSubmissions: dirtyRanges must be iterable');
  }
  const rawList = typeof dirtyRanges.length === 'number' && !dirtyRanges[Symbol.iterator]
    ? Array.from({ length: dirtyRanges.length }, (_, i) => dirtyRanges[i])
    : Array.from(dirtyRanges);
  const tuples = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const parsed = parseDirtyRange(rawList[i], slot.stride, i);
    if (parsed[1] > parsed[0]) tuples.push(parsed);
  }
  if (tuples.length === 0) return [];
  const merged = mergeDirtyRanges(tuples);
  const maxBytes = opts.maxBufferBytes !== undefined ? opts.maxBufferBytes : MAX_INSTANCE_BUFFER_BYTES;
  return merged.map(([start, end]) => {
    const byteOffset = slot.floatByteOffset + start;
    const endByte = slot.floatByteOffset + end;
    if (!Number.isInteger(byteOffset) || !Number.isSafeInteger(endByte) || byteOffset < 0 || endByte > maxBytes) {
      throw new RangeError(`field submission: range [${byteOffset}, ${endByte}) exceeds buffer limit ${maxBytes}`);
    }
    return {
      byteOffset,
      byteLength: end - start,
      start: byteOffset,
      end: endByte,
      instanceOffset: slot.instanceOffset,
      slotId: slot.slotId,
      stride: slot.stride,
    };
  });
}
