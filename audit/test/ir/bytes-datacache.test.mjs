import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ByteReader,
  ByteWriter,
  readF32,
  readF64,
  readI32,
  readU16,
  readU32,
  readU8,
  readUtf16Units,
  writeF32,
  writeF64,
  writeI32,
  writeU16,
  writeU32,
  writeU8,
  writeUtf16Units,
} from '../../src/ir/bytes.mjs';

function captureError(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return { name: error.name, isRangeError: error instanceof RangeError, isTypeError: error instanceof TypeError };
  }
}

function assertSameOutcome(actualFn, oracleFn, label) {
  const expected = captureError(oracleFn);
  const actual = captureError(actualFn);
  if (expected === null) {
    assert.equal(actual, null, `${label}: expected success, got ${JSON.stringify(actual)}`);
    return;
  }
  assert.deepEqual(actual, expected, `${label}: error mismatch`);
}

test('cached DataView scalar reads match fresh DataView across byteOffsets 1,2,3 and shared slab subviews', () => {
  const buffer = new ArrayBuffer(512);
  const full = new Uint8Array(buffer);
  for (let i = 0; i < full.length; i += 1) full[i] = (i * 37 + 11) & 0xff;

  for (const offset of [0, 1, 2, 3, 5, 13, 257, 508]) {
    for (const length of [0, 1, 2, 3, 4, 5, 8, 16, 64]) {
      if (offset + length > buffer.byteLength) continue;
      const view = new Uint8Array(buffer, offset, length);
      const oracle = new DataView(buffer, offset, length);
      const positions = [0, 1, 2, Math.max(0, length - 8), Math.max(0, length - 4), Math.max(0, length - 2), length - 1];
      for (const pos of positions) {
        const label = `view(offset=${offset}, len=${length}) read at ${pos}`;
        if (pos >= 0 && pos < length) assert.equal(readU8(view, pos), full[offset + pos], `${label} u8`);
        if (pos >= 0 && pos <= length - 1) {
          assertSameOutcome(() => readU8(view, pos), () => oracle.getUint8(pos), `${label} u8 value`);
          assert.equal(readU8(view, pos), oracle.getUint8(pos), `${label} u8 equal`);
        }
        assertSameOutcome(() => readU16(view, pos), () => oracle.getUint16(pos, true), `${label} readU16 err`);
        assertSameOutcome(() => readU32(view, pos), () => oracle.getUint32(pos, true), `${label} readU32 err`);
        assertSameOutcome(() => readI32(view, pos), () => oracle.getInt32(pos, true), `${label} readI32 err`);
        assertSameOutcome(() => readF32(view, pos), () => oracle.getFloat32(pos, true), `${label} readF32 err`);
        assertSameOutcome(() => readF64(view, pos), () => oracle.getFloat64(pos, true), `${label} readF64 err`);
        if (pos >= 0 && pos + 2 <= length) assert.equal(readU16(view, pos), oracle.getUint16(pos, true), `${label} readU16 equal`);
        if (pos >= 0 && pos + 4 <= length) {
          assert.equal(readU32(view, pos), oracle.getUint32(pos, true), `${label} readU32 equal`);
          assert.equal(readI32(view, pos), oracle.getInt32(pos, true), `${label} readI32 equal`);
          assert.equal(readF32(view, pos), oracle.getFloat32(pos, true), `${label} readF32 equal`);
        }
        if (pos >= 0 && pos + 8 <= length) assert.equal(readF64(view, pos), oracle.getFloat64(pos, true), `${label} readF64 equal`);
      }

      // Also pass raw ArrayBuffer (goes through asUint8Array wrapping).
      if (length >= 4) {
        assert.equal(readU32(view.buffer, 0), new DataView(view.buffer).getUint32(0, true));
      }
    }
  }

  // Float32Array / Uint16Array views passed directly (asUint8Array converts with byteOffset/byteLength).
  const backing = new ArrayBuffer(64);
  const f32View = new Float32Array(backing, 4, 4);
  f32View[0] = 1.25;
  f32View[3] = -42.5;
  assert.equal(readF32(f32View, 0), 1.25);
  assert.equal(readF32(f32View, 12), -42.5);
  assert.throws(() => readU32(f32View, 14), RangeError);

  // Node Buffer subviews sharing a pool slab must never read across sibling views.
  const bufA = Buffer.alloc(16, 0x11);
  const bufB = Buffer.alloc(16, 0x22);
  // Create true adjacent subviews on one shared slab.
  const slab = Buffer.alloc(64, 0x7f);
  const subA = slab.subarray(8, 16); // 8 bytes
  const subB = slab.subarray(16, 32); // immediately adjacent, starts with 0x7f
  subB.fill(0x99);
  for (let i = 0; i < 8; i += 1) subA[i] = i + 1;
  assert.equal(readU32(subA, 4), 0x08070605);
  assert.throws(() => readU32(subA, 5), RangeError, 'reading 4B starting at view offset 5 on 8B view must throw');
  assert.throws(() => readU16(subA, 7), RangeError, 'reading 2B at view offset 7 must throw');
  assert.throws(() => readF64(subA, 1), RangeError);
  // Verify adjacent Buffer contents are untouched by failed reads and not leaked.
  assert.equal(subB[0], 0x99);
  assert.equal(readU32(subB, 0), 0x99999999);
  assert.ok(bufA.length === 16 && bufB.length === 16);
});

test('cached DataView writes on non-zero byteOffset subviews touch only their own bytes', () => {
  for (const viewOffset of [1, 2, 3, 4, 17, 33]) {
    const backing = new Uint8Array(128);
    backing.fill(0x5a);
    const view = new Uint8Array(backing.buffer, viewOffset, 32);
    const before = backing.slice();
    writeU8(view, 0, 0xfe);
    writeU16(view, 3, 0x1234);
    writeU32(view, 5, 0xdeadbeef);
    writeI32(view, 11, -20261225);
    writeF32(view, 17, 123.456);
    writeF64(view, 23, -9876.54321);

    assert.equal(backing[viewOffset - 1], 0x5a, `byte before view (viewOffset=${viewOffset}) untouched`);
    assert.equal(backing[viewOffset + 32], 0x5a, `byte after view (viewOffset=${viewOffset}) untouched`);
    for (let i = 0; i < viewOffset - 1; i += 1) assert.equal(backing[i], before[i]);
    for (let i = viewOffset + 32; i < backing.length; i += 1) assert.equal(backing[i], before[i]);

    const oracle = new DataView(backing.buffer, viewOffset, 32);
    assert.equal(oracle.getUint8(0), 0xfe);
    assert.equal(oracle.getUint16(3, true), 0x1234);
    assert.equal(oracle.getUint32(5, true), 0xdeadbeef);
    assert.equal(oracle.getInt32(11, true), -20261225);
    assert.equal(oracle.getFloat32(17, true), Math.fround(123.456));
    assert.equal(oracle.getFloat64(23, true), -9876.54321);

    // Failed write past view boundary must throw before touching any byte.
    const snapshot = backing.slice();
    assert.throws(() => writeU32(view, 29, 0x11223344), RangeError);
    assert.throws(() => writeF64(view, 25, 1.25), RangeError);
    assert.deepEqual(backing, snapshot, 'out-of-range write must not partially mutate buffer');
  }

  // writeUtf16Units / readUtf16Units at odd non-zero byteOffset on subview.
  const raw = new Uint8Array(64).fill(0xaa);
  const sub = raw.subarray(5, 45);
  const units = [0x0000, 0x4e2d, 0x6587, 0x9b82, 0xffff];
  writeUtf16Units(sub, 1, units);
  assert.deepEqual(Array.from(readUtf16Units(sub, 1, units.length)), units);
  assert.equal(raw[4], 0xaa);
  assert.equal(raw[5], 0xaa);
  assert.equal(raw[5 + 11], 0xaa);
  assert.throws(() => writeUtf16Units(sub, sub.byteLength - 8, units), RangeError);
  assert.throws(() => readUtf16Units(sub, sub.byteLength - 8, units), RangeError);
});

test('DataView cache hits on repeated reads from same ArrayBuffer and creates zero DataView instances after warmup', async () => {
  const sourcePath = new URL('../../src/ir/bytes.mjs', import.meta.url);
  const sourceText = (await import('node:fs')).readFileSync(sourcePath, 'utf8');
  // Import an isolated module instance so its internal WeakMap cache starts empty.
  const isolated = await import(`data:text/javascript;base64,${Buffer.from(sourceText, 'utf8').toString('base64')}`);

  const OriginalDataView = globalThis.DataView;
  const backing = new ArrayBuffer(128);
  const u8 = new Uint8Array(backing, 4, 32);
  const otherU8 = new Uint8Array(backing, 40, 32);
  let constructs = 0;
  globalThis.DataView = new Proxy(OriginalDataView, {
    construct(target, args, newTarget) {
      constructs += 1;
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    isolated.readU32(u8, 0); // triggers exactly 1 DataView creation for this ArrayBuffer
    assert.equal(constructs, 1, 'first read on a fresh ArrayBuffer creates one cached DataView');
    constructs = 0;
    for (let i = 0; i < 2000; i += 1) {
      isolated.readU32(i % 2 === 0 ? u8 : otherU8, 0);
      isolated.readF32(u8, 4);
      isolated.readU16(u8, 12);
      isolated.writeU32(u8, 16, i);
    }
    assert.equal(constructs, 0, 'cached DataView must be reused across subviews of same ArrayBuffer with zero new DataView');
  } finally {
    globalThis.DataView = OriginalDataView;
  }
  assert.equal(new DataView(backing, 4, 32).getUint32(16, true), 1999);
});

test('ByteReader.view and ByteWriter.view preserve window byteOffset/byteLength and absolute-position contract', () => {
  const backing = new Uint8Array(64);
  backing.fill(0xcc);
  const sub = backing.subarray(12, 28);
  const reader = new ByteReader(sub, 2, 8);
  assert.equal(reader.view.byteOffset, 14);
  assert.equal(reader.view.byteLength, 8);
  reader.u8();
  assert.equal(reader.view.getUint8(reader.offset), sub[reader.offset]);

  const fixedWriter = new ByteWriter(backing.subarray(20, 32));
  assert.equal(fixedWriter.view.byteOffset, 20);
  assert.equal(fixedWriter.view.byteLength, 12);
  fixedWriter.u32(0x11223344).u16(0x5566);
  assert.equal(fixedWriter.view.getUint32(0, true), 0x11223344);
  assert.equal(backing[19], 0xcc);
  assert.equal(backing[32], 0xcc);

  // Public view on a subarray reader (offset 0, non-zero byteOffset in underlying ArrayBuffer).
  const readerFullSub = new ByteReader(sub);
  assert.equal(readerFullSub.view.byteOffset, 12);
  assert.equal(readerFullSub.view.byteLength, 16);
});

test('detached ArrayBuffer behavior remains safe (throws native TypeError, never crashes cache)', (t) => {
  if (typeof ArrayBuffer.prototype.transfer !== 'function') {
    t.skip('ArrayBuffer.prototype.transfer not available');
    return;
  }
  const backing = new ArrayBuffer(32);
  const view = new Uint8Array(backing, 8, 16);
  writeU32(view, 0, 0xcafebabe);
  assert.equal(readU32(view, 0), 0xcafebabe);

  backing.transfer();
  assert.equal(backing.byteLength, 0);
  assert.equal(view.byteLength, 0);
  assert.throws(() => readU32(view, 0), RangeError, 'checkRange rejects offset 0 on zero-length view first');
  assert.throws(() => new DataView(backing).getUint32(0), TypeError);
});
