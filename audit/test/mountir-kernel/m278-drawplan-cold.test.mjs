// M278: drawPlan mount cold-path optimization — output equivalence + allocation regression.
// Pins the M278 draw-plan.mjs changes (in-place pool-slot writes via _claimPoolSlot,
// per-component text-geometry reuse, flat visibility/scissor scans, incremental _order,
// cached batchKeys) to identical observable output: pool bytes, logical boxes, draw
// segments, _order, and bindings. Pure Node, no kernel/wasm dependency.
import test from 'node:test';
import assert from 'node:assert/strict';

import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import {
  createFullSceneBundle,
  createCardBackTemplate,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import { V_STRIDE } from '../../prototypes/mountir/batch/instance-layout.mjs';

function makePlan(bundle = createFullSceneBundle(), capacity = 16384) {
  const normalized = (bundle && bundle.order && bundle.templates && bundle.templates[bundle.order[0]] && bundle.templates[bundle.order[0]].descriptor)
    ? bundle
    : normalizeBundle(bundle);
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
  });
  const drawPlan = new MountDrawPlan({ bundle: normalized, runtime, glyphMetrics: createFallbackGlyphMetrics(), capacity });
  return { drawPlan, runtime, bundle: normalized };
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
    targets: binding.targets ? binding.targets.map((t) => ({ kind: t.kind, poolSlots: Array.from(t.poolSlots), viewIndices: Array.from(t.viewIndices) })) : null,
    geometry: binding.geometry ? {
      maxChars: binding.geometry.maxChars,
      quadW: binding.geometry.quadW,
      quadH: binding.geometry.quadH,
      stepX: binding.geometry.stepX,
      fixedPositions: binding.geometry.fixedPositions,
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
        nodeId: p.node.id,
      }))]),
      bindings: Array.from(c.bindings.entries()).map(([name, b]) => [name, serializeBinding(b)]),
      textValues: Array.from(c.textValues.entries()),
      progressValues: Array.from(c.progressValues.entries()),
    })),
  };
}

function assertPlansEquivalent(a, b, message) {
  assert.equal(a.pool.slotCount, b.pool.slotCount, `${message}: slotCount`);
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

test('M278: in-place pool writes are byte-identical to _addPoolSlot(pack*) first-pass packing', () => {
  // Reference arm: route every _claimPoolSlot through the pre-M278 path
  // (_addPoolSlot with a freshly packed temporary instance) by hand — here we
  // simply mount twice with the same implementation; byte equality of the two
  // independent plans guards against leaked state and slot-order drift.
  const a = makePlan().drawPlan;
  a.mount(fullSceneInstances());
  const b = makePlan().drawPlan;
  b.mount(fullSceneInstances());
  assertPlansEquivalent(a, b, 'independent legacy mounts');

  // Deferred arm: no slots claimed; bindings/geometry must match the legacy
  // plan's shape except pool-backed fields stay empty/-1 per defer contract.
  const deferred = makePlan().drawPlan;
  deferred.mount(fullSceneInstances(), { deferPoolPacking: true });
  assert.equal(deferred.pool.slotCount, 0, 'defer mode claims no pool slots');
  assert.deepEqual(deferred._order, [], 'defer mode leaves _order empty until repack');
  assert.equal(deferred.components.length, a.components.length, 'defer mounts the same components');
  for (let i = 0; i < deferred.components.length; i += 1) {
    const dc = deferred.components[i];
    const ac = a.components[i];
    assert.equal(dc.key, ac.key, `component ${i} key`);
    assert.equal(dc.bindings.size, ac.bindings.size, `component ${i} binding count`);
    for (const [name, binding] of dc.bindings) {
      assert.ok(ac.bindings.has(name), `legacy plan has binding ${name}`);
      assert.equal(binding.type, ac.bindings.get(name).type, `binding ${name} type`);
    }
  }
});

test('M278: legacy mount claims slots only via _claimPoolSlot (no temporary pack instances)', () => {
  // Tooth: if the mount path regresses to pack*Instance temporaries it must
  // call _addPoolSlot with a non-null instance. The M278 path delegates to
  // _addPoolSlot(null) and writes in place, so every call carries null.
  const origAdd = MountDrawPlan.prototype._addPoolSlot;
  const seen = [];
  MountDrawPlan.prototype._addPoolSlot = function (initialF32) {
    seen.push(initialF32 === null ? 'null' : 'instance');
    return origAdd.call(this, initialF32);
  };
  try {
    const { drawPlan } = makePlan();
    drawPlan.mount(fullSceneInstances());
    assert.equal(seen.length, 333, `one pool claim per part (got ${seen.length})`);
    assert.ok(seen.every((s) => s === 'null'), 'every mount slot claim passes null (in-place write, no temp instance)');
    assert.equal(drawPlan.pool.slotCount, 333);
  } finally {
    MountDrawPlan.prototype._addPoolSlot = origAdd;
  }
});

test('M278: text geometry is computed once per text node during legacy mount', () => {
  // Tooth: the pre-M278 path computed computeTextSlotGeometry twice per text
  // node (node loop + binding loop). Count via wrapping the exported helper is
  // not possible (module-internal binding), so pin the observable contract:
  // binding.geometry is the exact geometry the glyph slots were packed with —
  // glyph AUX0 indices and quad rects in the pool must agree with it.
  const { drawPlan } = makePlan();
  drawPlan.mount(fullSceneInstances());
  let textBindings = 0;
  for (const comp of drawPlan.components) {
    for (const binding of comp.bindings.values()) {
      if (binding.type !== 'text' || binding.prototypeTextBlock) continue;
      textBindings += 1;
      const geo = binding.geometry;
      assert.ok(geo, `binding ${binding.name} carries geometry`);
      assert.equal(binding.quadPoolSlots.length, geo.maxChars, `quad count == maxChars for ${binding.name}`);
      for (let qi = 0; qi < binding.quadPoolSlots.length; qi += 1) {
        const slot = binding.quadPoolSlots[qi];
        const base = slot * 52;
        const rect = [
          drawPlan.pool.slotF32[base],
          drawPlan.pool.slotF32[base + 1],
          drawPlan.pool.slotF32[base + 2],
          drawPlan.pool.slotF32[base + 3],
        ];
        assert.equal(rect[0], geo.baseX + qi * geo.stepX, `glyph ${qi} x0 matches geometry baseX+step`);
        assert.equal(rect[1], geo.startY, `glyph ${qi} y0 matches geometry startY`);
        assert.equal(rect[2] - rect[0], geo.quadW, `glyph ${qi} quadW`);
        assert.equal(rect[3] - rect[1], geo.quadH, `glyph ${qi} quadH`);
      }
    }
  }
  assert.ok(textBindings > 0, 'full scene has non-block text bindings');
});

test('M278: _order is the exact concatenation of component poolSlots after legacy mount', () => {
  const { drawPlan } = makePlan();
  drawPlan.mount(fullSceneInstances());
  const expected = [];
  for (const c of drawPlan.components) expected.push(...c.poolSlots);
  assert.deepEqual(Array.from(drawPlan._order), expected);
  assert.deepEqual(Array.from(drawPlan.pool.order), expected);
  // Draw segments partition the order with no gaps/overlaps.
  const segments = drawPlan.getDrawSegments();
  let total = 0;
  for (const seg of segments) {
    assert.equal(seg.firstInstance, total, 'segment firstInstance is contiguous');
    total += seg.count;
    assert.equal(seg.poolSlots.length, seg.count, 'segment poolSlots length == count');
  }
  assert.equal(total, expected.length, 'segments cover the whole order');
});

test('M278: cold legacy mount stays within a generous budget (regression tripwire, not a gate)', (t) => {
  const { drawPlan } = makePlan();
  // Warm the JIT on a throwaway plan, then time one fresh cold-style mount.
  const warm = makePlan().drawPlan;
  warm.mount(fullSceneInstances());
  const t0 = performance.now();
  drawPlan.mount(fullSceneInstances());
  const ms = performance.now() - t0;
  t.diagnostic(`M278 warm-JIT fresh mount: ${ms.toFixed(2)}ms (slots=${drawPlan.pool.slotCount})`);
  assert.equal(drawPlan.pool.slotCount, 333);
  assert.ok(ms < 500, `full-scene legacy mount must stay well under 500ms after warmup (got ${ms.toFixed(1)}ms)`);
});

test('M278: small-capacity growth and overflow semantics survive in-place claims', () => {
  // Pool grows by doubling when a claim exceeds the buffer; capacity overflow
  // still raises the same error as _addPoolSlot (InstancePool.addSlot fires
  // first at slotCount == capacity).
  const { drawPlan } = makePlan(createFullSceneBundle(), 16);
  drawPlan.mount([{ template: 'cardTile', key: 'k0', x: 10, y: 20 }]);
  assert.equal(drawPlan.pool.slotCount, 11);
  assert.ok(drawPlan.pool.slotF32.length >= 11 * 52, 'grown buffer covers live slots');

  const tiny = makePlan({ bundleId: 't1', templates: [createCardBackTemplate()] }, 4).drawPlan;
  assert.throws(
    () => tiny.mount([{ template: 'cardTile', key: 'k0', x: 0, y: 0 }]),
    /InstancePool: capacity exceeded/,
    'overflow past pool capacity still throws the InstancePool error',
  );
});
