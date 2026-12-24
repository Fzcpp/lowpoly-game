import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDrawPlan } from '../../src/render-plan/order.mjs';
import {
  MAX_INSTANCE_BUFFER_BYTES,
  MAX_INSTANCE_STRIDE,
  TEX_STRIDE,
  VEC_STRIDE,
  buildFieldSubmissions,
  buildOrderIb,
  computeFixedSlotByteOffset,
  computePackedByteOffset,
  diffOrderIndex,
  resolveInstanceStride,
  validateStride,
} from '../../src/render-plan/order-ib.mjs';

function mk(overrides = {}) {
  return {
    id: overrides.id !== undefined ? overrides.id : `i-${overrides.slotId}`,
    orderPath: [overrides.slotId],
    positioned: false,
    zClass: 'zero',
    programFamily: 'vec-a',
    blendMode: 'straight-alpha',
    textureSet: 0,
    clipSetId: 0,
    scissorId: 0,
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...overrides,
  };
}

test('buildOrderIb derives orderIndex and slotRange from shuffled slot ids in draw order', () => {
  const items = [
    mk({ id: 'slot30', slotId: 30, orderPath: [3], programFamily: 'tex-b' }),
    mk({ id: 'slot10', slotId: 10, orderPath: [0], programFamily: 'vec-a' }),
    mk({ id: 'slot50-hidden', slotId: 50, orderPath: [5], visible: false }),
    mk({ id: 'slot20', slotId: 20, orderPath: [1], programFamily: 'vec-a' }),
    mk({ id: 'slot40', slotId: 40, orderPath: [4], programFamily: 'tex-b' }),
    mk({ id: 'slot25', slotId: 25, orderPath: [2], programFamily: 'vec-a' }),
  ];
  const plan = buildDrawPlan(items);
  const ib = buildOrderIb(plan);
  assert.ok(ib.orderIndex instanceof Uint32Array);
  assert.equal(ib.count, 5);
  assert.deepEqual(Array.from(ib.orderIndex), [10, 20, 25, 30, 40]);

  assert.equal(ib.slotRange.size, 5);
  assert.equal(ib.slotRange.has(50), false);
  assert.deepEqual(ib.slotRange.get(10), [0, 10 * VEC_STRIDE, VEC_STRIDE]);
  assert.deepEqual(ib.slotRange.get(20), [1, 20 * VEC_STRIDE, VEC_STRIDE]);
  assert.deepEqual(ib.slotRange.get(25), [2, 25 * VEC_STRIDE, VEC_STRIDE]);
  assert.deepEqual(ib.slotRange.get(30), [3, 30 * TEX_STRIDE, TEX_STRIDE]);
  assert.deepEqual(ib.slotRange.get(40), [4, 40 * TEX_STRIDE, TEX_STRIDE]);
  assert.deepEqual(ib.slotRange.get(10)[1], computeFixedSlotByteOffset(10, VEC_STRIDE));

  assert.equal(ib.runs.length, 2);
  assert.deepEqual(ib.runs[0], {
    commandIndex: 0,
    kind: 'instanced',
    firstInstance: 0,
    count: 3,
    stride: VEC_STRIDE,
    programFamily: 'vec-a',
    batchKeyWords: plan.commands[0].batchKeyWords,
  });
  assert.equal(ib.runs[1].firstInstance, 3);
  assert.equal(ib.runs[1].count, 2);
  assert.equal(ib.runs[1].stride, TEX_STRIDE);
  assert.equal(ib.runs[1].programFamily, 'tex-b');

  const shifted = buildOrderIb(plan, { baseByteOffset: 64 });
  assert.deepEqual(shifted.slotRange.get(10), [0, 64 + 10 * VEC_STRIDE, VEC_STRIDE]);

  const opaque = {
    commands: [
      { kind: 'barrier', barrierKind: 'pass-island-open', count: 0, instanceIndices: new Uint32Array(0) },
      { kind: 'instanced', programFamily: 'vec-a', count: 2, instanceIndices: [7, 2], batchKeyWords: [1, 2, 3] },
      { kind: 'canvas', programFamily: 'tex-b', count: 1, instanceIndices: [9], batchKeyWords: [4, 5, 6] },
      { kind: 'live', programFamily: 'vec-a', count: 1, instanceIndices: new Uint32Array([4]), batchKeyWords: [7, 8, 9] },
    ],
  };
  const built = buildOrderIb(opaque);
  assert.deepEqual(Array.from(built.orderIndex), [7, 2, 9, 4]);
  assert.deepEqual(built.runs.map((run) => run.kind), ['instanced', 'canvas', 'live']);
  assert.deepEqual(built.runs.map((run) => run.firstInstance), [0, 2, 3]);
  assert.deepEqual(built.slotRange.get(9), [2, 9 * TEX_STRIDE, TEX_STRIDE]);
});

test('stride and fixed/packed offset helpers validate alignment and buffer limits', () => {
  assert.equal(VEC_STRIDE, 208);
  assert.equal(TEX_STRIDE, 128);
  assert.equal(MAX_INSTANCE_STRIDE, 4096);
  assert.equal(MAX_INSTANCE_BUFFER_BYTES, 256 * 1024 * 1024);

  assert.equal(validateStride(208), 208);
  assert.equal(validateStride(128), 128);
  assert.throws(() => validateStride(209), RangeError);
  assert.throws(() => validateStride(0), RangeError);
  assert.throws(() => validateStride(4100), RangeError);
  assert.throws(() => validateStride(16, { maxStride: 12 }), RangeError);

  assert.equal(resolveInstanceStride('vec-a'), VEC_STRIDE);
  assert.equal(resolveInstanceStride('vec-filter-a'), VEC_STRIDE);
  assert.equal(resolveInstanceStride('tex-b'), TEX_STRIDE);
  assert.equal(resolveInstanceStride('clip:text'), TEX_STRIDE);
  assert.throws(() => resolveInstanceStride('kind-4'), RangeError);
  assert.equal(resolveInstanceStride(4, { reservedStride: 64 }), 64);

  assert.equal(computeFixedSlotByteOffset(0, 208), 0);
  assert.equal(computeFixedSlotByteOffset(3, 208), 624);
  assert.equal(computeFixedSlotByteOffset(3, 208, { baseByteOffset: 16 }), 640);
  assert.equal(computePackedByteOffset(2, 128), 256);
  assert.equal(computePackedByteOffset(2, 128, { baseByteOffset: 32 }), 288);
  assert.throws(() => computeFixedSlotByteOffset(-1, 208), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(1.5, 208), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(1, 208, { baseByteOffset: 2 }), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(1, 210), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(0xffffffff, 208), RangeError);
  assert.throws(() => computeFixedSlotByteOffset(100, 208, { maxBufferBytes: 1000 }), RangeError);
  assert.throws(() => computePackedByteOffset(0xffffffff, 128), RangeError);
});

test('buildOrderIb rejects malformed plans and duplicate slot ids', () => {
  assert.throws(() => buildOrderIb(null), TypeError);
  assert.throws(() => buildOrderIb({ commands: 'nope' }), TypeError);
  assert.throws(() => buildOrderIb({ commands: [{ kind: 'bogus', count: 1, instanceIndices: [1] }] }), RangeError);
  assert.throws(() => buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 2, instanceIndices: [1] }] }), RangeError);
  assert.throws(() => buildOrderIb({ commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 0, instanceIndices: [] }] }), RangeError);
  assert.throws(() => buildOrderIb({
    commands: [
      { kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [5] },
      { kind: 'single', programFamily: 'vec-a', count: 1, instanceIndices: [5] },
    ],
  }), /duplicate slotId/);
  assert.throws(() => buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { stride: 100, maxBufferBytes: 150 }), RangeError);
  assert.throws(() => buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { strideResolver: () => 209 }), RangeError);

  const resolved = buildOrderIb({
    commands: [{ kind: 'instanced', programFamily: 'vec-a', count: 1, instanceIndices: [1] }],
  }, { strideResolver: () => 256 });
  assert.equal(resolved.slotRange.get(1)[2], 256);
  assert.equal(resolved.slotRange.get(1)[1], 256);
});

test('diffOrderIndex returns minimal changed ranges with index and byte offsets', () => {
  const base = [1, 2, 3, 4, 5, 6];
  assert.deepEqual(diffOrderIndex(base, base.slice()), []);
  assert.deepEqual(diffOrderIndex(base, [1, 9, 3, 4, 5, 6]), [
    { start: 1, end: 2, byteStart: 4, byteEnd: 8 },
  ]);
  assert.deepEqual(diffOrderIndex(base, [1, 9, 8, 4, 5, 7]), [
    { start: 1, end: 3, byteStart: 4, byteEnd: 12 },
    { start: 5, end: 6, byteStart: 20, byteEnd: 24 },
  ]);
  assert.deepEqual(diffOrderIndex([1, 2, 3, 4], [9, 2, 3, 8]), [
    { start: 0, end: 1, byteStart: 0, byteEnd: 4 },
    { start: 3, end: 4, byteStart: 12, byteEnd: 16 },
  ]);
  assert.deepEqual(diffOrderIndex([1, 2], [1, 2, 3, 4]), [
    { start: 2, end: 4, byteStart: 8, byteEnd: 16 },
  ]);
  assert.deepEqual(diffOrderIndex([1, 2, 3, 4], [1, 2]), [
    { start: 2, end: 4, byteStart: 8, byteEnd: 16 },
  ]);
  assert.deepEqual(diffOrderIndex([], [7]), [
    { start: 0, end: 1, byteStart: 0, byteEnd: 4 },
  ]);
  assert.deepEqual(diffOrderIndex(null, undefined), []);
  assert.deepEqual(diffOrderIndex([1, 2, 3], [1, 2, 4]), [
    { start: 2, end: 3, byteStart: 8, byteEnd: 12 },
  ]);

  const a = new Uint32Array([10, 20, 30, 40]);
  const b = new Uint32Array([10, 21, 30, 40, 50]);
  const beforeA = Array.from(a);
  assert.deepEqual(diffOrderIndex(a, b), [
    { start: 1, end: 2, byteStart: 4, byteEnd: 8 },
    { start: 4, end: 5, byteStart: 16, byteEnd: 20 },
  ]);
  assert.deepEqual(Array.from(a), beforeA);
  assert.deepEqual(diffOrderIndex(a, b, { bytesOnly: true }), [
    { start: 4, end: 8 },
    { start: 16, end: 20 },
  ]);

  assert.throws(() => diffOrderIndex([1, -1], [1, 2]), RangeError);
  assert.throws(() => diffOrderIndex([1, 2.5], [1, 2]), RangeError);
  assert.throws(() => diffOrderIndex('123', []), TypeError);
});

test('buildFieldSubmissions merges dirty field ranges through a fixed slot into bufferSubData submissions', () => {
  const slot = [0, computeFixedSlotByteOffset(10, VEC_STRIDE), VEC_STRIDE];
  const dirty = [
    [0, 4],
    { start: 4, end: 16 },
    [40, 44],
    { byteOffset: 52, byteLength: 4 },
    [48, 52],
    [60, 64],
    { offset: 64, length: 4 },
    [100, 104],
  ];
  const submissions = buildFieldSubmissions(slot, dirty);
  assert.deepEqual(submissions, [
    { byteOffset: 2080, byteLength: 16, start: 2080, end: 2096, instanceOffset: 0, slotId: null, stride: VEC_STRIDE },
    { byteOffset: 2120, byteLength: 4, start: 2120, end: 2124, instanceOffset: 0, slotId: null, stride: VEC_STRIDE },
    { byteOffset: 2128, byteLength: 8, start: 2128, end: 2136, instanceOffset: 0, slotId: null, stride: VEC_STRIDE },
    { byteOffset: 2140, byteLength: 8, start: 2140, end: 2148, instanceOffset: 0, slotId: null, stride: VEC_STRIDE },
    { byteOffset: 2180, byteLength: 4, start: 2180, end: 2184, instanceOffset: 0, slotId: null, stride: VEC_STRIDE },
  ]);

  const mergedOverlap = buildFieldSubmissions([2, 0, 208], [[24, 40], [32, 48], [16, 24]]);
  assert.deepEqual(mergedOverlap, [
    { byteOffset: 16, byteLength: 32, start: 16, end: 48, instanceOffset: 2, slotId: null, stride: 208 },
  ]);

  const full = buildFieldSubmissions(slot, [[0, 208]]);
  assert.equal(full.length, 1);
  assert.equal(full[0].byteOffset, 2080);
  assert.equal(full[0].byteLength, 208);

  const unalignedField = buildFieldSubmissions([0, 0, 208], [[2, 4]]);
  assert.equal(unalignedField[0].byteOffset, 2);
  assert.equal(unalignedField[0].byteLength, 2);

  const objectSlot = buildFieldSubmissions(
    { slotId: 10, instanceOffset: 0, floatByteOffset: 2080, stride: 208 },
    [[48, 56]],
  );
  assert.deepEqual(objectSlot, [
    { byteOffset: 2128, byteLength: 8, start: 2128, end: 2136, instanceOffset: 0, slotId: 10, stride: 208 },
  ]);

  const numericSlot = buildFieldSubmissions(3, [[0, 4]], { stride: TEX_STRIDE });
  assert.equal(numericSlot[0].byteOffset, 3 * TEX_STRIDE);
  assert.equal(numericSlot[0].stride, TEX_STRIDE);

  assert.deepEqual(buildFieldSubmissions(slot, []), []);
  assert.deepEqual(buildFieldSubmissions(slot, undefined), []);
  assert.deepEqual(buildFieldSubmissions(slot, [[10, 10]]), [], 'empty range is a no-op');

  assert.throws(() => buildFieldSubmissions([0, 2080, 208], [[0, 209]]), RangeError);
  assert.throws(() => buildFieldSubmissions([0, 2080, 208], [[5, 3]]), RangeError);
  assert.throws(() => buildFieldSubmissions([0, 2080, 208], [[-4, 4]]), RangeError);
  assert.throws(() => buildFieldSubmissions([0, 2080, 208], [[0, 2.5]]), RangeError);
  assert.throws(() => buildFieldSubmissions([0, 2081, 208], [[0, 4]]), RangeError);
  assert.throws(() => buildFieldSubmissions([0, 2080, 207], [[0, 4]]), RangeError);
  assert.throws(() => buildFieldSubmissions(null, [[0, 4]]), TypeError);
  assert.throws(() => buildFieldSubmissions(3, [[0, 4]]), /opts.stride/);
  assert.throws(() => buildFieldSubmissions([0, 2080, 208], [{ start: 0 }]), TypeError);
  assert.throws(() => buildFieldSubmissions([0, 0, 208], [[0, 4]], { maxBufferBytes: 2 }), RangeError);
});
