import test from 'node:test';
import assert from 'node:assert/strict';

import {
  levelToMask,
  maskToLevel,
  levelToSchedulerMask,
  normalizeDirtyToMask,
  normalizeDirtyToLevel,
} from '../../src/contracts/dirty.mjs';
import {
  normalizeRect,
  validateRect,
  isRect,
  rectToBounds,
  boundsToRect,
  unionRects,
  intersectRects,
  mergeByteRanges,
} from '../../src/contracts/geometry.mjs';
import {
  CONTRACT_ERRORS,
  createSlotChangeEvent,
  mapUpstreamErrorCode,
  normalizeContractError,
} from '../../src/contracts/slot-events.mjs';

test('M135-A: null/undefined options are treated as absent options everywhere', () => {
  const rect = { x: 0, y: 0, width: 1, height: 1 };
  assert.deepEqual(normalizeRect(rect, null), { x: 0, y: 0, width: 1, height: 1 });
  assert.deepEqual(normalizeRect(rect, undefined), { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(validateRect(rect, null), true);
  assert.equal(isRect(rect, null), true);
  assert.equal(isRect({ x: 0, y: 0, width: -1, height: 1 }, null), false);
  // A null options value must never surface as a raw TypeError about property reads.
  assert.throws(
    () => normalizeRect({ x: 0, y: 0, width: -1, height: 1 }, null),
    (err) => err instanceof RangeError && /non-negative/.test(err.message),
  );
});

test('M135-B: dirty conversions canonicalize -0 to +0 and never leak negative zero', () => {
  assert.ok(Object.is(normalizeDirtyToMask(-0, { inputKind: 'mask' }), 0));
  assert.ok(!Object.is(normalizeDirtyToMask(-0, { inputKind: 'mask' }), -0));
  assert.ok(Object.is(normalizeDirtyToLevel(-0, { inputKind: 'level' }), 0));
  assert.ok(Object.is(maskToLevel(-0), 0));
  assert.ok(Object.is(levelToMask(-0), 0));
  assert.ok(Object.is(levelToSchedulerMask(-0), 0));
  for (const level of [0, 1, 2, 3]) {
    assert.ok(!Object.is(levelToMask(level), -0), `levelToMask(${level}) must not be -0`);
    assert.ok(!Object.is(levelToSchedulerMask(level), -0), `levelToSchedulerMask(${level}) must not be -0`);
  }
});

test('M135-C: inputKind is read exactly once (getter flip cannot silently remap the level)', () => {
  let reads = 0;
  const flipping = {
    get inputKind() {
      reads += 1;
      return reads === 1 ? 'mask' : 'level';
    },
  };
  // inputKind='mask' must win: 1 as mask -> DIRTY_MASK.LAYOUT (1), never re-read as 'level' (-> 4).
  assert.equal(normalizeDirtyToMask(1, flipping), 1);
  assert.equal(reads, 1, 'inputKind must be read exactly once per call');

  let reads2 = 0;
  const flipping2 = {
    get inputKind() {
      reads2 += 1;
      return reads2 === 1 ? 'level' : 'mask';
    },
  };
  assert.equal(normalizeDirtyToLevel(1, flipping2), 1, 'level 1 stays FIELD level');
  assert.equal(reads2, 1);
});

test('M135-D: rect/bounds arithmetic overflow to Infinity throws instead of returning Infinity', () => {
  assert.throws(() => rectToBounds({ x: 3e38, y: 3e38, width: 3e38, height: 3e38 }), RangeError);
  assert.throws(() => rectToBounds({ x: 0, y: 0, width: 1e308, height: 1 }), RangeError);
  assert.throws(
    () => unionRects({ x: 0, y: 0, width: 1e308, height: 1 }, { x: 1e308, y: 0, width: 1e308, height: 1 }),
    RangeError,
  );
  assert.throws(
    () => intersectRects({ x: 1e308, y: 0, width: 1e308, height: 10 }, { x: 1.2e308, y: 0, width: 1e308, height: 10 }),
    RangeError,
  );
  // Finite results stay finite and f32-rounded on the derived edges.
  const b = rectToBounds({ x: 1e38, y: 0, width: 1e38, height: 1 });
  assert.ok(Number.isFinite(b.x1));
  assert.equal(b.x1, Math.fround(1e38 + 1e38));
});

test('M135-E: mergeByteRanges rejects conflicting maxGap declarations instead of silently ignoring one', () => {
  assert.throws(() => mergeByteRanges([[0, 4], [6, 10]], 0, { maxGap: 5 }), RangeError);
  assert.throws(() => mergeByteRanges([[0, 4], [6, 10]], 1, { maxGap: 5 }), RangeError);
  // Identical duplicate declarations are unambiguous and accepted.
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], 2, { maxGap: 2 }), [[0, 10]]);
  // options-object form via the second argument still works.
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { maxGap: 2, format: 'tuple' }), [[0, 10]]);
  // options.maxGap alone (positional omitted) is honored, never silently dropped.
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], { maxGap: 2 }), [[0, 10]]);
  assert.deepEqual(mergeByteRanges([[0, 4], [6, 10]], undefined, { maxGap: 2 }), [[0, 10]]);
  // -0 byte offsets canonicalize to +0.
  const merged = mergeByteRanges([[-0, 4]]);
  assert.ok(!Object.is(merged[0][0], -0));
});

test('M135-F: offset slot values are snapshotted once (getter flip cannot bypass NaN validation)', () => {
  // A getter that turns NaN on re-read: either creation rejects outright, or the
  // stored snapshot is the single validated read. Storing a second-read NaN fails.
  let reads = 0;
  const hostile = {
    get x() {
      reads += 1;
      return reads === 1 ? 1 : NaN;
    },
    y: 2,
  };
  let hostileEvent = null;
  let hostileErr = null;
  try {
    hostileEvent = createSlotChangeEvent({ instanceId: 1, slotName: 'o', kind: 'offset', newValue: hostile, timestamp: 0 });
  } catch (err) {
    hostileErr = err;
  }
  if (hostileErr) {
    assert.equal(hostileErr.code, CONTRACT_ERRORS.ERR_NAN_VALUE);
  } else {
    assert.deepEqual(hostileEvent.newValue, { x: 1, y: 2 }, 'stored offset must be the validated snapshot, never a re-read');
    assert.equal(reads, 1, 'offset x must be read exactly once');
  }

  let reads2 = 0;
  const shifting = {
    get x() {
      reads2 += 1;
      return reads2 === 1 ? 1 : 999;
    },
    y: 2,
  };
  const event = createSlotChangeEvent({ instanceId: 1, slotName: 'o', kind: 'offset', newValue: shifting, timestamp: 0 });
  assert.deepEqual(event.newValue, { x: 1, y: 2 }, 'stored value must be the validated snapshot');
  assert.equal(reads2, 1, 'each offset component must be read exactly once');
});

test('M135-G: canonical CONTRACT_ERRORS codes pass through mapUpstreamErrorCode and normalizeContractError', () => {
  for (const code of Object.values(CONTRACT_ERRORS)) {
    assert.equal(mapUpstreamErrorCode(code), code, `${code} must map to itself`);
  }
  // An explicit upstream code must win over message-pattern heuristics.
  const err = Object.assign(new Error('unknown slot zzz'), { code: 'ERR_POOL_OUT_OF_BOUNDS' });
  assert.equal(normalizeContractError(err).code, CONTRACT_ERRORS.ERR_POOL_OUT_OF_BOUNDS);
  const rectErr = Object.assign(new Error('bad rect'), { code: 'ERR_INVALID_RECT' });
  assert.equal(normalizeContractError(rectErr).code, CONTRACT_ERRORS.ERR_INVALID_RECT);
  const byteErr = { reason: 'ERR_INVALID_BYTE_RANGE', message: 'm' };
  assert.equal(normalizeContractError(byteErr).code, CONTRACT_ERRORS.ERR_INVALID_BYTE_RANGE);
});

test('M135-H: rect field getters are read exactly once', () => {
  let reads = 0;
  const rect = {
    get x() {
      reads += 1;
      return 5;
    },
    y: 0,
    width: 1,
    height: 1,
  };
  assert.deepEqual(normalizeRect(rect), { x: 5, y: 0, width: 1, height: 1 });
  assert.equal(reads, 1);
});
