import test from 'node:test';
import assert from 'node:assert/strict';
import { createInstanceBufferUploader, mergeByteRanges } from '../../src/gpu-uploader/buffer-uploader.mjs';
import { createMockGL } from './helpers.mjs';

function gpuWords(uploader, count) {
  const bytes = uploader.orderBuffer.gpuBytes;
  return Array.from(new Uint32Array(bytes.buffer, bytes.byteOffset, count));
}

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.byteLength, expected.byteLength, `${label} byteLength`);
  assert.deepEqual(Array.from(actual), Array.from(expected), label);
}

test('M199-1: instance grow is transactional — bufferData throw keeps staging/capacity/flags and retry succeeds', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.flushUploads();
  const stagingBefore = uploader.staging;
  const bufferBefore = uploader.buffer;
  uploader.writeBytes(32, Uint8Array.of(5, 6, 7, 8)); // unflushed dirty range

  const original = gl.bufferData;
  let armed = true;
  gl.bufferData = (...args) => {
    if (armed) { armed = false; throw new Error('context lost'); }
    return original(...args);
  };
  assert.throws(() => uploader.grow(64), /context lost/);
  gl.bufferData = original;

  assert.equal(uploader.capacityInstances, 4, 'failed grow must not advance CPU capacity ahead of the GPU buffer');
  assert.equal(uploader.staging, stagingBefore, 'failed grow must not swap the staging mirror');
  assert.equal(uploader.buffer, bufferBefore);
  assert.equal(uploader.initialized, true);
  assert.equal(uploader.strideBytes, 16);
  assert.equal(uploader.bufferDataCalls, 1, 'failed bufferData is not counted as a completed upload');
  assert.equal(uploader.growthEvents, 0);
  assert.equal(uploader.pendingDirtyCount, 1, 'unflushed dirty range survives the failed grow');

  const cap = uploader.grow(64);
  assert.ok(cap >= 64);
  assert.equal(uploader.growthEvents, 1);
  assert.equal(uploader.buffer, bufferBefore, 'retry reuses the same WebGLBuffer handle');
  uploader.flushUploads();
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'pre-grow bytes preserved');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(32, 36), Uint8Array.of(5, 6, 7, 8), 'pre-grow dirty bytes preserved');
});

test('M199-2: order growth is transactional — bufferData throw keeps mirror/capacity/prevLength and retry diffs correctly', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  const capBefore = uploader.orderCapacityIndices;
  const mirrorBefore = uploader.orderIndices;

  const original = gl.bufferData;
  let armed = true;
  gl.bufferData = (...args) => {
    if (armed) { armed = false; throw new Error('context lost'); }
    return original(...args);
  };
  assert.throws(() => uploader.setOrderIndex(new Uint32Array(40).fill(7)), /context lost/);
  gl.bufferData = original;

  assert.equal(uploader.orderCapacityIndices, capBefore, 'failed order growth must not advance capacity');
  assert.equal(uploader.orderIndices, mirrorBefore, 'failed order growth must not swap the mirror');
  assert.deepEqual(gpuWords(uploader, 4), [1, 2, 3, 4], 'GPU order bytes untouched by the failed call');

  // prevLength was rolled back: an identical call is a true no-op, not a phantom diff.
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4])), { calls: 0, bytesUploaded: 0 });
  const grown = new Uint32Array(40).fill(7);
  grown.set([1, 2, 3, 4], 0);
  uploader.setOrderIndex(grown);
  assert.deepEqual(gpuWords(uploader, 40), Array.from(grown), 'retry uploads the grown order');
});

test('M199-3: order capacity rounding past the Int32 byte limit is rejected before allocation', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  // 536870911 * 4 fits Int32, but the power-of-two growth rounds it to 2^29
  // indices = 2^31 bytes, which must be rejected instead of allocated.
  assert.throws(() => uploader.initOrder(536870911), RangeError);
  assert.equal(uploader.orderCapacityIndices, 16, 'rejected growth keeps prior capacity');
  assert.equal(uploader.orderBufferDataCalls, 1, 'no order bufferData issued for the rejected growth');

  assert.throws(() => uploader.initOrder(536870912), RangeError, '2^29 indices * 4 = 2^31 bytes also rejected');
  assert.equal(uploader.orderCapacityIndices, 16);
});

test('M199-4: markDirtyRanges snapshots ranges once — hostile getters cannot bypass source-length validation or partially commit', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 64, strideBytes: 64 });
  const src = new Uint8Array(8).fill(0xee);

  // First read answers a short range, second read answers an enormous one.
  let reads = 0;
  const evil = {};
  Object.defineProperty(evil, 'byteStart', { get() { reads += 1; return 0; } });
  Object.defineProperty(evil, 'byteEnd', { get() { reads += 1; return reads <= 2 ? 8 : 0x7ffff000; } });
  assert.throws(() => uploader.markDirtyRanges([evil], src), RangeError);
  assert.equal(uploader.pendingDirtyCount, 0, 'rejected range queues no dirty pair');
  assert.equal(uploader.staging[0], 0, 'rejected range copies nothing into staging');

  // A getter that throws on the second pass must not leave earlier copies committed.
  let reads2 = 0;
  const evil2 = {};
  Object.defineProperty(evil2, 'byteStart', { get() { reads2 += 1; return 32; }, enumerable: true });
  Object.defineProperty(evil2, 'byteEnd', {
    // normalizeBoundsInto probes byteStart with !== undefined before reading
    // the values, so an object-form range reads start,start,end; throw on the
    // end read (reads2 reaches 3) after the first range was already validated.
    get() { reads2 += 1; if (reads2 >= 3) throw new Error('getter boom'); return 40; },
    enumerable: true,
  });
  const src2 = new Uint8Array(64).fill(0x22);
  assert.throws(() => uploader.markDirtyRanges([[0, 8], evil2], src2), /getter boom/);
  assert.equal(uploader.pendingDirtyCount, 0, 'throwing read leaves no partial dirty pairs');
  assert.equal(uploader.staging[0], 0, 'valid first range is not copied when a later range read throws');
});

test('M199-5: reentrant flush inside bufferSubData cannot corrupt the outer flush scratch or lastUploads', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));
  uploader.writeBytes(896, Uint8Array.of(9, 10, 11, 12));

  const original = gl.bufferSubData;
  let done = false;
  let innerResult;
  let innerLast;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!done) {
      done = true;
      uploader.writeBytes(256, Uint8Array.of(21, 22, 23, 24));
      innerResult = uploader.flushUploads();
      innerLast = uploader.lastUploads;
    }
    return r;
  };
  const outer = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(innerResult, { calls: 1, bytesUploaded: 4, fullUploads: 0 }, 'nested flush uploads only the reentrant write');
  assert.deepEqual(outer, { calls: 3, bytesUploaded: 12, fullUploads: 0 }, 'outer flush result describes the outer upload');
  // The nested flush observes the outermost report mid-flight: the outer call
  // has written its first range but not yet the later ones, so the not-yet-
  // written slots read as { byteOffset: 0, byteLength: 0 } placeholders.
  assert.deepEqual(innerLast, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 0, byteLength: 0 },
    { byteOffset: 0, byteLength: 0 },
  ], 'nested flush sees only the outer ranges written so far, never its own');
  assert.deepEqual(uploader.lastUploads, [
    { byteOffset: 0, byteLength: 4 },
    { byteOffset: 512, byteLength: 4 },
    { byteOffset: 896, byteLength: 4 },
  ], 'after the outer flush the report holds exactly the outer ranges');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4), 'range 0 landed once');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), Uint8Array.of(21, 22, 23, 24), 'reentrant range landed');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8), 'outer range 512 landed after nested flush');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(896, 900), Uint8Array.of(9, 10, 11, 12), 'outer range 896 landed after nested flush');
  assert.equal(uploader.pendingDirtyCount, 0);
});

test('M199-6: reentrant setOrderIndex inside bufferSubData keeps outer ranges, mirror and lastOrderUpload consistent', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 7, 8]));

  const original = gl.bufferSubData;
  let done = false;
  let innerResult;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!done) {
      done = true;
      innerResult = uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4, 5, 6, 77, 88]));
    }
    return r;
  };
  const outer = uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 7, 8]));
  gl.bufferSubData = original;

  assert.deepEqual(innerResult, { calls: 1, bytesUploaded: 8 });
  assert.deepEqual(outer, { calls: 1, bytesUploaded: 4 }, 'outer result describes the outer upload');
  assert.deepEqual(uploader.lastOrderUpload, { calls: 1, bytesUploaded: 4 }, 'report stays with the outermost call');
  // Inner completes first with [.., 77, 88]; the outer call's single range is
  // word 2 only, so the inner words 6..7 survive untouched.
  assert.deepEqual(gpuWords(uploader, 8), [1, 2, 99, 4, 5, 6, 77, 88]);
  assert.deepEqual(Array.from(uploader.orderIndices.subarray(0, 8)), [1, 2, 99, 4, 5, 6, 77, 88], 'mirror matches GPU');
  // Converges: re-submitting the final logical order is a no-op.
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([1, 2, 99, 4, 5, 6, 77, 88])), { calls: 0, bytesUploaded: 0 });
});

test('M199-7: capacity growth reentered during an upload is rejected honestly, writes still work', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 16 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));

  const original = gl.bufferSubData;
  let caught = null;
  let done = false;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!done) {
      done = true;
      try { uploader.grow(1024); } catch (error) { caught = error; }
      try { uploader.initOrder(1024); } catch (error) { caught = caught || error; }
    }
    return r;
  };
  const res = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.ok(caught instanceof Error && /reentrant/.test(caught.message), 'reentrant growth is rejected with a clear error');
  assert.deepEqual(res, { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  assert.equal(uploader.capacityInstances, 4, 'rejected reentrant grow changes no capacity');
  assert.equal(uploader.orderCapacityIndices, 0);
  uploader.grow(64);
  assert.ok(uploader.capacityInstances >= 64, 'growth works again after the upload completes');
});

test('M199-8: init stride change without force is rejected at every capacity; force re-init still works and preserves prefix', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  uploader.writeBytes(0, Uint8Array.of(9, 9, 9, 9));

  assert.throws(() => uploader.init(16, 32), RangeError, 'stride change at equal capacity rejected');
  assert.throws(() => uploader.init(8, 32), RangeError, 'stride change at smaller capacity rejected');
  assert.throws(() => uploader.init(20, 32), RangeError, 'stride change at larger capacity (no force) rejected');
  assert.equal(uploader.strideBytes, 64, 'rejected init keeps the live stride');
  assert.equal(uploader.capacityInstances, 16);
  assert.equal(uploader.bufferDataCalls, 1, 'rejected init issues no bufferData');

  uploader.init(16, 32, { force: true });
  assert.equal(uploader.strideBytes, 32);
  assert.equal(uploader.capacityInstances, 16);
  assert.equal(uploader.bufferDataCalls, 2);
  // Prefix copied with copyStride = min(32, 64): slot 0 keeps its first 32 bytes.
  assertBytesEqual(uploader.staging.subarray(0, 4), Uint8Array.of(9, 9, 9, 9), 'force stride change preserves slot prefix');
});

test('M199-9: grow at or below current capacity is a no-op (no bufferData churn); repeated grow converges', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  const dataCallsBefore = gl.callsTo('bufferData').length;

  assert.equal(uploader.grow(16), 16);
  assert.equal(uploader.grow(1), 16);
  assert.equal(gl.callsTo('bufferData').length, dataCallsBefore, 'grow within capacity issues no bufferData');
  assert.equal(uploader.growthEvents, 0);

  assert.ok(uploader.grow(17) >= 17);
  assert.equal(uploader.growthEvents, 1);
  const capAfter = uploader.capacityInstances;
  assert.equal(uploader.grow(17), capAfter, 'repeated grow to an already-covered size is stable');
  assert.equal(uploader.growthEvents, 1);
});

test('M199-10: steady-state zero-alloc pins — staging/handle/mirror identities and no new buffers across flushes and order updates', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 16, strideBytes: 64 });
  uploader.setOrderIndex(new Uint32Array([1, 2, 3, 4]));
  const stagingRef = uploader.staging;
  const f32Ref = uploader.f32;
  const bufferRef = uploader.buffer;
  const orderBufferRef = uploader.orderBuffer;
  const mirrorRef = uploader.orderIndices;
  const createBufferCalls = gl.callsTo('createBuffer').length;

  for (let frame = 0; frame < 20; frame += 1) {
    uploader.writeInstance(frame % 16, new Float32Array([frame]), 0, 4);
    uploader.flushUploads();
    uploader.setOrderIndex(new Uint32Array([frame, 2, 3, 4]));
    uploader.grow(4); // below capacity: must stay a no-op, never realloc
  }

  assert.equal(uploader.staging, stagingRef);
  assert.equal(uploader.f32, f32Ref);
  assert.equal(uploader.buffer, bufferRef);
  assert.equal(uploader.orderBuffer, orderBufferRef);
  assert.equal(uploader.orderIndices, mirrorRef);
  assert.equal(gl.callsTo('createBuffer').length, createBufferCalls);
  assert.equal(uploader.bufferDataCalls, 1);
  assert.equal(uploader.orderBufferDataCalls, 1);
  assert.equal(uploader.growthEvents, 0);
});

test('M199-11: first-range flush failure re-queues every range; retry uploads all (no silent drop)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));

  const original = gl.bufferSubData;
  let seen = 0;
  gl.bufferSubData = (...args) => {
    seen += 1;
    if (seen === 1) throw new Error('boom');
    return original(...args);
  };
  assert.throws(() => uploader.flushUploads(), /boom/);
  gl.bufferSubData = original;

  assert.equal(uploader.pendingDirtyCount, 2, 'both ranges re-queued after first-range failure');
  assert.deepEqual(uploader.lastUploads, []);
  assert.deepEqual(uploader.flushUploads(), { calls: 2, bytesUploaded: 8, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8));
});

test('M199-12: duplicate submissions and repeated identical calls are idempotent', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(16, Uint8Array.of(1, 2, 3, 4));
  assert.equal(uploader.markDirtyRanges([[16, 20], [16, 20], [17, 19]]), 3, 'duplicate ranges accepted as submitted');
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 }, 'duplicates merge into one upload');
  assert.deepEqual(uploader.flushUploads(), { calls: 0, bytesUploaded: 0, fullUploads: 0 }, 'second flush with no writes is a no-op');

  uploader.setOrderIndex(new Uint32Array([5, 6, 7]));
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([5, 6, 7])), { calls: 0, bytesUploaded: 0 }, 'identical order resubmission is a no-op');
  assert.equal(uploader.grow(16), 16);
  assert.equal(uploader.grow(16), 16);
  assert.equal(uploader.bufferDataCalls, 1, 'repeated grow within capacity never reallocates');
});

test('M199-13: empty and zero-capacity edges stay consistent (init 0, empty order, shrink without phantom uploads)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl);
  uploader.init(0, 64);
  assert.equal(uploader.initialized, true);
  assert.equal(uploader.capacityInstances, 0);
  assert.equal(uploader.byteLength, 0);
  uploader.writeBytes(0, Uint8Array.of(7, 7, 7, 7)); // auto-grows from zero capacity
  assert.ok(uploader.capacityInstances >= 1);
  uploader.flushUploads();
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(7, 7, 7, 7));

  assert.deepEqual(uploader.setOrderIndex([]), { calls: 0, bytesUploaded: 0 });
  assert.deepEqual(uploader.setOrderIndex([5, 6]), { calls: 1, bytesUploaded: 8 });
  // Shrink with an explicit range extending past the new length: clamped, no phantom bytes.
  uploader.setOrderIndex(new Uint32Array([5, 6, 7, 8]));
  assert.deepEqual(uploader.setOrderIndex(new Uint32Array([5, 66]), [[0, 100]]), { calls: 1, bytesUploaded: 8 });
  assert.deepEqual(gpuWords(uploader, 4), [5, 66, 7, 8], 'shrunk tail words untouched on GPU');
  // Regrow by diff: the clamped-away tail must be re-uploaded correctly.
  uploader.setOrderIndex(new Uint32Array([5, 66, 70, 80]));
  assert.deepEqual(gpuWords(uploader, 4), [5, 66, 70, 80]);
});

test('M199-14: mergeByteRanges hostile inputs never throw and never emit out-of-bounds ranges', () => {
  assert.deepEqual(mergeByteRanges([[5]]), [], 'short tuple dropped');
  assert.deepEqual(mergeByteRanges([7]), [], 'scalar entry dropped');
  assert.deepEqual(mergeByteRanges([[NaN, 10], [0, 5]]), [[0, 5]], 'NaN start dropped');
  assert.deepEqual(mergeByteRanges([undefined, [0, 5]]), [[0, 5]], 'undefined entry dropped');
  assert.deepEqual(mergeByteRanges([[20, 10], [0, 4]]), [[0, 4]], 'inverted range dropped');
  assert.deepEqual(mergeByteRanges([[-30, -5], [2, 6]]), [[2, 6]], 'fully-negative range dropped');
  assert.deepEqual(
    mergeByteRanges([[-30, 6], [2, 6]], { maxByteLength: 4 }),
    [[0, 4]],
    'negative start clamped to 0 and end clamped to maxByteLength',
  );
});

test('M199-16: getDirtyRanges reentered during a flush cannot corrupt the outer upload ranges', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.writeBytes(512, Uint8Array.of(5, 6, 7, 8));
  uploader.writeBytes(896, Uint8Array.of(9, 10, 11, 12));

  const original = gl.bufferSubData;
  let done = false;
  let preview;
  gl.bufferSubData = (...args) => {
    const r = original(...args);
    if (!done) {
      done = true;
      uploader.writeBytes(256, Uint8Array.of(21, 22, 23, 24));
      preview = uploader.getDirtyRanges();
    }
    return r;
  };
  const outer = uploader.flushUploads();
  gl.bufferSubData = original;

  assert.deepEqual(preview, [{ byteOffset: 256, byteLength: 4 }], 'reentrant preview sees only the pending reentrant write');
  assert.deepEqual(outer, { calls: 3, bytesUploaded: 12, fullUploads: 0 }, 'outer upload unaffected by the preview');
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(512, 516), Uint8Array.of(5, 6, 7, 8));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(896, 900), Uint8Array.of(9, 10, 11, 12));
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), Uint8Array.of(0, 0, 0, 0), 'preview alone does not upload the reentrant write');
  assert.equal(uploader.pendingDirtyCount, 1, 'reentrant range stays pending for the next flush');
  assert.deepEqual(uploader.flushUploads(), { calls: 1, bytesUploaded: 4, fullUploads: 0 });
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(256, 260), Uint8Array.of(21, 22, 23, 24));
});

test('M199-17: steady-state markDirtyRanges/flush perform no typed-array copies (snapshot buffer reused, no per-call snapshot churn)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, {
    capacityInstances: 16, strideBytes: 64, mergeGapBytes: 0, alignBytes: 1,
  });
  // Warm up scratch/snapshot growth once.
  uploader.markDirtyRanges([[0, 4]]);
  uploader.flushUploads();
  uploader.grow(32); // settle capacity so per-frame marks never trigger a real growth
  uploader.flushUploads();
  const stagingRef = uploader.staging;

  let setCalls = 0;
  const originalSet = Int32Array.prototype.set;
  Int32Array.prototype.set = function (...args) { setCalls += 1; return originalSet.call(this, ...args); };
  try {
    for (let frame = 0; frame < 10; frame += 1) {
      uploader.markDirtyRanges([[frame * 64, frame * 64 + 4], [512 + frame * 64, 516 + frame * 64]]);
      const res = uploader.flushUploads();
      assert.equal(res.calls, 2);
    }
  } finally {
    Int32Array.prototype.set = originalSet;
  }
  assert.equal(setCalls, 0, 'no Int32Array.set copies on the steady-state dirty/flush path');
  assert.equal(uploader.staging, stagingRef);
});

test('M199-15: extreme coordinates fail fast with prior state intact (no allocation, no dirty, no GPU change)', () => {
  const gl = createMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 4, strideBytes: 64 });
  uploader.writeBytes(0, Uint8Array.of(1, 2, 3, 4));
  uploader.flushUploads();

  assert.throws(() => uploader.writeBytes(0x7ffffff0, new Uint8Array(32)), RangeError);
  assert.throws(() => uploader.writeInstance(Number.MAX_SAFE_INTEGER - 1, new Uint8Array(4), 0, 4), RangeError);
  assert.throws(() => uploader.grow(33554432), RangeError);
  assert.equal(uploader.capacityInstances, 4);
  assert.equal(uploader.pendingDirtyCount, 0);
  assert.equal(uploader.growthEvents, 0);
  assertBytesEqual(uploader.buffer.gpuBytes.subarray(0, 4), Uint8Array.of(1, 2, 3, 4));
});
