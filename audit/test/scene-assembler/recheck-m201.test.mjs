import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSceneBuilder,
  createNumericClipInterner,
  packRadiiFlat,
  VEC_OFFSETS,
} from '../../src/scene-assembler/scene-builder.mjs';
import { createUploadTracker } from '../../src/scene-assembler/dirty-upload.mjs';

test('M201 recheck: failed grow re-registration leaks no pool slots', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c', templateId: 't' });
  b.commitFrame([0, 0, 800, 600]);
  assert.throws(() => b.registerTemplateDrawItems('t', [
    { localRect: [0, 0, 10, 10], programFamily: 'vec-a' },
    { localRect: [20, 0, 10, 10], programFamily: 'vec-a', color: 'bogus-color' },
  ]), RangeError);
  assert.equal(b.getComponentInfo('c').instanceSlots.length, 1, 'old template still live after rollback');
  b.registerTemplateDrawItems('u', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c2', templateId: 'u' });
  const f = b.commitFrame([0, 0, 800, 600]);
  const c2Slot = f.items.find((it) => it.id === 'c2::t0').slotId;
  assert.equal(c2Slot, 1, 'rolled-back allocation must be reused, not leaked');
  assert.equal(f.stats.totalSlotCount, 2);
});

test('M201 recheck: rect binding without defaultValue assembles and keeps static rect', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{
    localRect: [0, 0, 10, 10],
    programFamily: 'vec-a',
    fieldBindings: [{ slotName: 'r', kind: 'rect', fieldByteOffset: 0 }],
  }]);
  b.addComponent({ componentId: 'c', templateId: 't' });
  const f = b.commitFrame([0, 0, 800, 600]);
  assert.equal(f.items.length, 1);
  const poolF32 = new Float32Array(b.poolBytes.buffer, b.poolBytes.byteOffset, 4);
  assert.deepEqual([...poolF32], [0, 0, 10, 10], 'unset rect binding leaves the static local rect in the pool');
  b.updateSlot('c', 'r', [5, 5, 20, 20]);
  const poolF32b = new Float32Array(b.poolBytes.buffer, b.poolBytes.byteOffset, 4);
  assert.deepEqual([...poolF32b], [5, 5, 25, 25], 'explicit rect value still writes edges');
});

test('M201 recheck: clearing a progress slot restores full track in plan and pool',
  () => {
    const b = createSceneBuilder();
    b.registerTemplateDrawItems('t', [{
      localRect: [0, 0, 100, 10],
      programFamily: 'vec-a',
      fieldBindings: [{ slotName: 'p', kind: 'progressWidth', fieldByteOffset: VEC_OFFSETS.RECT + 8, trackWidth: 100 }],
    }]);
    b.addComponent({ componentId: 'c', templateId: 't', slots: { p: 0.5 } });
    b.commitFrame([0, 0, 800, 600]);
    b.consumeUploads();
    const cleared = b.updateSlot('c', 'p', undefined);
    assert.equal(cleared.changed, true);
    const f = b.commitFrame([0, 0, 800, 600]);
    assert.deepEqual([...f.items[0].rect], [0, 0, 100, 10], 'plan rect returns to full track width');
    const poolX1 = new Float32Array(b.poolBytes.buffer, b.poolBytes.byteOffset, 4)[2];
    assert.equal(poolX1, 100, 'pool x1 returns to full track width');
    assert.deepEqual([...b.uploadTracker.getDirtyRangesBySlot().entries()]
      .map(([slot, ranges]) => [slot, ranges]), [[0, [[8, 12]]]], 'only the x1 field is dirty');
  });

test('M201 recheck: renderGroupChain patch rejects non-array values atomically', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c', templateId: 't', originX: 7, originY: 8 });
  assert.throws(() => b.updateComponent('c', { renderGroupChain: 'abc' }), TypeError);
  assert.throws(() => b.updateComponent('c', { renderGroupChain: 7 }), TypeError);
  assert.equal(b.getComponentInfo('c').originX, 7, 'rejected patch leaves the component untouched');
  b.updateComponent('c', { renderGroupChain: [{ kind: 'opacity', key: 1 }] });
  const f = b.commitFrame([0, 0, 800, 600]);
  assert.deepEqual(f.items[0].renderGroupChain, [{ kind: 'opacity', key: 1 }]);
});

test('M201 recheck: extreme coordinates that overflow to Infinity are rejected', () => {
  const b = createSceneBuilder();
  assert.throws(() => b.registerTemplateDrawItems('bad', [
    { localRect: [1e308, 0, 1e308, 10], programFamily: 'vec-a' },
  ]), RangeError);
  const interner = createNumericClipInterner();
  assert.throws(() => interner.internClipSet([{ rect: [1e308, 0, 1e308, 10] }]), RangeError);
  assert.throws(() => interner.internClipSet([{ rect: { x: 1e308, y: 0, width: 1e308, height: 10 } }]), RangeError);
});

test('M201 recheck: markOriginDirty rejects unknown slots; batch marks are atomic', () => {
  const b = createSceneBuilder();
  b.registerTemplateDrawItems('t', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b.addComponent({ componentId: 'c', templateId: 't' });
  b.commitFrame([0, 0, 800, 600]);
  b.consumeUploads();
  assert.throws(() => b.markOriginDirty(999), RangeError);
  assert.equal(b.uploadTracker.hasDirty, false, 'rejected mark leaves no dirty state');
  assert.throws(() => b.markOriginDirty('nope'), RangeError);
  b.markOriginDirty(0);
  assert.deepEqual([...b.uploadTracker.getDirtyRangesBySlot().keys()], [0], 'known raw slot still marks');

  const tracker = createUploadTracker(208);
  assert.throws(() => tracker.markOriginDirty([0, -1, 2]), RangeError);
  assert.deepEqual([...tracker.getDirtyRangesBySlot().keys()], [], 'invalid batch entry marks nothing');
  tracker.markOriginDirty([0, 2]);
  assert.deepEqual([...tracker.getDirtyRangesBySlot().keys()], [0, 2]);
});

test('M201 recheck: packRadiiFlat clamps negative radii to zero like clip canonicalization', () => {
  assert.deepEqual(packRadiiFlat(-5), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(packRadiiFlat([4, -2]), [4, 0, 4, 0, 4, 0, 4, 0]);
  assert.deepEqual(packRadiiFlat([-1, 2, 3, 4]), [0, 0, 2, 2, 3, 3, 4, 4]);
  const interner = createNumericClipInterner();
  const idNeg = interner.internClipSet([{ rect: [0, 0, 10, 10], radii: -5 }]);
  const idZero = interner.internClipSet([{ rect: [0, 0, 10, 10], radii: 0 }]);
  assert.equal(idNeg, idZero, 'clip and pack radii agree on negative clamping');
});
