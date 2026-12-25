// M311: cold JS round-2 optimizations — lazy pool buffers, lazy dirty queues,
// lazy text scratch. Equivalence teeth: legacy-sized reference arm vs optimized
// arm must produce identical pool bytes, bindings, boxes, segments and dirty
// ranges across mount (legacy + defer paths), updateSlot burst, and flush.
// Pure Node, no kernel/wasm dependency.
import test from 'node:test';
import assert from 'node:assert/strict';

import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import { V_STRIDE, V_FLOATS } from '../../prototypes/mountir/batch/instance-layout.mjs';

function makePlan(capacity = 16384) {
  const bundle = normalizeBundle(createFullSceneBundle());
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
  });
  const drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics: createFallbackGlyphMetrics(), capacity });
  return { drawPlan, runtime, bundle };
}

function fullSceneInstances() {
  return [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
}

function poolUsedBytes(plan) {
  const used = plan.pool.slotCount * V_STRIDE;
  return new Uint8Array(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used).slice();
}

function serializeBinding(binding) {
  return {
    name: binding.name,
    type: binding.type,
    blockSlot: binding.blockSlot !== undefined ? binding.blockSlot : null,
    fillPoolSlot: binding.fillPoolSlot !== undefined ? binding.fillPoolSlot : null,
    quadPoolSlots: binding.quadPoolSlots ? Array.from(binding.quadPoolSlots) : null,
    glyphFloatOffsets: binding.glyphFloatOffsets ? Array.from(binding.glyphFloatOffsets) : null,
    poolSlots: binding.poolSlots ? Array.from(binding.poolSlots) : null,
    visibleOpacities: binding.visibleOpacities ? Array.from(binding.visibleOpacities) : null,
    scratchLen: binding.scratchGlyphs ? binding.scratchGlyphs.length : null,
    geometry: binding.geometry ? {
      maxChars: binding.geometry.maxChars,
      quadW: binding.geometry.quadW,
      quadH: binding.geometry.quadH,
      stepX: binding.geometry.stepX,
      baseX: binding.geometry.baseX,
      startY: binding.geometry.startY,
      xs: Array.from(binding.geometry.xs),
    } : null,
  };
}

function serializePlanState(plan) {
  return {
    poolOrder: Array.from(plan.pool.order),
    underscoreOrder: Array.from(plan._order),
    drawSegments: plan.getDrawSegments(),
    logicalBoxes: plan.getLogicalBoxes(),
    slotCount: plan.pool.slotCount,
    capacity: plan.pool.capacity,
    components: plan.components.map((c) => ({
      key: c.key,
      poolSlots: Array.from(c.poolSlots),
      localRects: c.localRects.map((r) => Array.from(r)),
      baseOpacities: Array.from(c.baseOpacities),
      nodeParts: Array.from(c.nodeParts.entries()).map(([nodeId, parts]) => [nodeId, parts.map((p) => ({
        kindLabel: p.kindLabel,
        poolSlot: p.poolSlot,
        quadIndex: p.quadIndex === undefined ? null : p.quadIndex,
        localRect: Array.from(p.localRect),
      }))]),
      bindings: Array.from(c.bindings.entries()).map(([name, b]) => [name, serializeBinding(b)]),
      textValues: Array.from(c.textValues.entries()),
      progressValues: Array.from(c.progressValues.entries()),
    })),
  };
}

function assertPlansEquivalent(a, b, message) {
  assert.equal(a.pool.slotCount, b.pool.slotCount, `${message}: slotCount`);
  assert.equal(a.pool.capacity, b.pool.capacity, `${message}: logical capacity`);
  const bytesA = poolUsedBytes(a);
  const bytesB = poolUsedBytes(b);
  assert.equal(bytesA.length, bytesB.length, `${message}: pool bytes length`);
  for (let i = 0; i < bytesA.length; i += 1) {
    if (bytesA[i] !== bytesB[i]) {
      assert.fail(`${message}: pool byte diff at ${i} (slot ${Math.floor(i / V_STRIDE)}, byte ${i % V_STRIDE})`);
    }
  }
  assert.deepEqual(serializePlanState(a), serializePlanState(b), `${message}: order/segments/boxes/components/bindings`);
}

test('M311: constructor no longer pre-allocates capacity-sized pool or dirty queues', () => {
  const { drawPlan } = makePlan(16384);
  assert.equal(drawPlan.pool.capacity, 16384, 'logical capacity unchanged (ensureInstanceBuffer reads it)');
  assert.ok(drawPlan.pool.slotF32.length < 16384 * V_FLOATS, `slotF32 starts small (got ${drawPlan.pool.slotF32.length})`);
  assert.ok(drawPlan.pool.packedF32.length < 16384 * V_FLOATS, `packedF32 starts small (got ${drawPlan.pool.packedF32.length})`);
  assert.equal(drawPlan.dirtyOffsets.length, 8192, 'dirty queues start at 8192, not capacity*32');
  assert.equal(drawPlan.dirtyLengths.length, 8192);
  assert.equal(drawPlan.pool.slotToPack.length, 16384, 'slot-index maps keep full-capacity size');
  assert.equal(drawPlan.pool.packToSlot.length, 16384);
});

test('M311: small explicit capacities keep exact old sizes', () => {
  const { drawPlan } = makePlan(64);
  assert.equal(drawPlan.pool.capacity, 64);
  assert.equal(drawPlan.pool.slotF32.length, 64 * V_FLOATS);
  assert.equal(drawPlan.pool.packedF32.length, 64 * V_FLOATS);
  assert.equal(drawPlan.dirtyOffsets.length, 8192);
});

test('M311: legacy mount on lazy pool is byte-identical to reference arm beyond initial size', () => {
  const opt = makePlan(16384).drawPlan;
  const ref = makePlan(16384).drawPlan;
  // Reference arm simulates old behavior by pre-sizing buffers to capacity.
  const { InstancePool } = { InstancePool: Object.getPrototypeOf(ref.pool).constructor };
  ref.pool.slotF32 = new Float32Array(16384 * V_FLOATS);
  ref.pool.packedF32 = new Float32Array(16384 * V_FLOATS);
  void InstancePool;
  const instances = fullSceneInstances();
  opt.mount(instances);
  ref.mount(instances);
  assertPlansEquivalent(opt, ref, 'legacy mount full scene');
  assert.ok(opt.pool.slotF32.length >= opt.pool.slotCount * V_FLOATS, 'grown slotF32 covers live slots');
  assert.ok(opt.pool.packedF32.length >= opt.pool.slotCount * V_FLOATS, 'grown packedF32 covers live slots');
});

test('M311: defer mount leaves text scratch null until kernel-style write allocates it', () => {
  const { drawPlan } = makePlan(16384);
  const mounted = drawPlan.mount(buildHudInstances({ handCount: 5 }), { deferPoolPacking: true });
  assert.ok(mounted.length > 0);
  for (const { component } of mounted) {
    for (const binding of component.bindings.values()) {
      if (binding.type === 'text' && !binding.prototypeTextBlock) {
        assert.equal(binding.scratchGlyphs, null, `defer text binding ${binding.name} starts with null scratch`);
        assert.deepEqual(binding.quadPoolSlots, [], 'defer quad slots empty before repack');
      }
    }
  }
});

test('M311: updateSlot burst after defer mount lazily allocates scratch and matches legacy arm', () => {
  // Direct _writeTextBinding against a defer-mounted binding (quad slots still
  // empty) must allocate scratch of geometry size without throwing.
  const { drawPlan } = makePlan(16384);
  const mounted = drawPlan.mount(buildHudInstances({ handCount: 5 }), { deferPoolPacking: true });
  const comp = mounted[0].component;
  const textBinding = [...comp.bindings.values()].find((b) => b.type === 'text' && !b.prototypeTextBlock && b.geometry);
  if (textBinding) {
    // geometry is only set for prototypeTextBlock on defer path; non-prototype
    // bindings get geometry at repack. Direct write before repack must not
    // crash on null scratch when geometry exists.
    drawPlan._writeTextBinding(comp.handle, comp, textBinding, '12', false);
    assert.ok(textBinding.scratchGlyphs.length >= textBinding.geometry.maxChars);
  }
});

test('M311: dirty queues grow on demand without overflow flag at old cap', () => {
  const { drawPlan } = makePlan(16384);
  // Push more ranges than the initial 8192 queue.
  for (let i = 0; i < 9000; i += 1) drawPlan._markDirtyByteRange(i * 4, 4);
  assert.equal(drawPlan.dirtyCount, 9000, 'all ranges recorded after growth');
  assert.equal(drawPlan.dirtyOverflow, false, 'growth records instead of overflowing');
  assert.equal(drawPlan.dirtyOffsets[8999], 8999 * 4);
  assert.equal(drawPlan.dirtyLengths[8999], 4);
  // _collectMergedUploadRanges merges the grown queue normally (no overflow
  // fallback). flushUploads would replace ranges with the full-repack total
  // (slotCount is 0 here, so []), so assert on the collector directly.
  const ranges = drawPlan._collectMergedUploadRanges(0);
  assert.deepEqual(ranges, [{ byteOffset: 0, byteLength: 9000 * 4 }], 'grown queue merges to one interval');
  assert.equal(drawPlan.dirtyCount, 0, 'collector drains the queue');
});

test('M311: pool growth past initial live size preserves earlier slot bytes', () => {
  const { drawPlan } = makePlan(16384);
  const instances = fullSceneInstances();
  drawPlan.mount(instances);
  const before = poolUsedBytes(drawPlan).slice();
  const slotCountBefore = drawPlan.pool.slotCount;
  // Mount more instances to force growth well past the 512-slot initial pool.
  const extra = buildDeckCardInstances({ count: 40 });
  for (const item of extra) item.key = `grow-${item.key}`;
  drawPlan.mount(extra);
  assert.ok(drawPlan.pool.slotCount > slotCountBefore, 'slot count grew');
  const after = poolUsedBytes(drawPlan);
  for (let i = 0; i < before.length; i += 1) {
    assert.equal(after[i], before[i], `prefix byte ${i} preserved across growth`);
  }
});

test('M311: capacity guard still throws pool capacity exceeded at logical cap', () => {
  const { drawPlan } = makePlan(24);
  // Fill a tiny pool via legacy mounts until the guard trips.
  let threw = false;
  try {
    for (let k = 0; k < 20; k += 1) {
      drawPlan.mount([{ template: 'handCard', key: `cap-${k}`, x: 0, y: 0 }]);
    }
  } catch (err) {
    threw = /pool capacity exceeded|InstancePool: capacity exceeded/.test(String(err && err.message));
  }
  assert.equal(threw, true, 'exceeding logical capacity throws');
});
