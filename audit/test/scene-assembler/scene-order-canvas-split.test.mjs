// M1265: external canvas anchor splitting in scene-builder.
//
// Games render Three.js into an external WebGL canvas embedded in the page
// (above the page background, below the HUD DOM). The canvas anchor is a
// `canvasBarrier` template item; `buildDrawPlan` already emits such items as
// isolated canvas-split draw commands at their canonical sort position but
// never reorders them across the positioned bucket (`order.mjs`
// `makeComparator`: positioned partition first, then canonical sort). These
// tests drive the real `SceneBuilder` (`registerTemplateDrawItems` ->
// `addComponent` -> `commitFrame`) with overlapping rects and assert the
// cross-kind paint order `background < external canvas < HUD` survives:
//  - inside one component that mixes flow items with a positioned anchor,
//  - across components whose compOrder itself places a flow HUD above a
//    positioned background + positioned canvas anchor,
//  - with the anchor first (canvas below everything), where a draw-plan-only
//    check is vacuous because the anchor is invisible under the background --
//    so here the anchor item's visibility/off-screen position is pinned too.
// Same-kind sibling order at equal keys must keep insertion order so the fix
// is not allowed to over-bucket (sorting siblings by slotId/id would be a
// real behavior change).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSceneBuilder } from '../../src/scene-assembler/scene-builder.mjs';
import { planItemIds } from '../../src/render-plan/order.mjs';

function drawKinds(plan) {
  return plan.commands.map((cmd) => cmd.kind);
}

function overlappingRect(x, y, w, h) {
  return [x, y, w, h];
}

// Overlapping rects: every item covers at least [50,50]-[150,150]... except the
// background which covers the whole viewport, so any reordering is visible.
const VP = [0, 0, 800, 600];

test('single component: positioned canvas anchor stays between background and flow HUD in draw order', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true },
    { id: 'hudBtn', localRect: overlappingRect(10, 10, 120, 40), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 2, positioned: false },
    { id: 'hudText', localRect: overlappingRect(10, 60, 200, 24), primitiveKind: 'rect', programFamily: 'vec-a', subOrder: 3, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::canvas', 's1::hudBtn', 's1::hudText']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'canvas', 'instanced']);
  assert.deepEqual(frame.plan.commands.map((c) => c.count), [1, 1, 2]);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2, 3]);
  assert.deepEqual(frame.runs.map((r) => r.kind), ['instanced', 'canvas', 'instanced']);
  assert.equal(frame.stats.canvasBarrierCount, 1);
  assert.equal(frame.stats.instanceCount, 4);
});

test('single component: liveBarrier anchor is split at its subOrder position too', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'live', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, liveBarrier: true },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::live', 's1::hud']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'live', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
  assert.equal(frame.stats.liveBarrierCount, 1);
});

test('cross-component: flow HUD with higher component zIndex does not fall below positioned canvas anchor', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('bg', [
    { id: 'bgq', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true },
  ]);
  builder.registerTemplateDrawItems('cv', [
    { id: 'anchor', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
  ]);
  builder.registerTemplateDrawItems('hud', [
    { id: 'btn', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'deco', localRect: overlappingRect(700, 500, 80, 60), programFamily: 'vec-a', subOrder: 1, positioned: true },
  ]);
  builder.addComponent({ componentId: 'cbg', templateId: 'bg', zIndex: 0 });
  builder.addComponent({ componentId: 'ccv', templateId: 'cv', zIndex: 1 });
  builder.addComponent({ componentId: 'chud', templateId: 'hud', zIndex: 2 });

  const frame = builder.commitFrame(VP);
  // Component order says bg(0) < canvas(1) < hud(2); the HUD's flow button must
  // not be pulled in front of the anchor by the positioned bucket partition.
  // The HUD's positioned decoration (same component, latest z) stays last.
  assert.deepEqual(planItemIds(frame.plan), ['cbg::bgq', 'ccv::anchor', 'chud::btn', 'chud::deco']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2, 3]);
  assert.deepEqual(frame.runs.map((r) => r.kind), ['instanced', 'canvas', 'instanced']);
});

test('canvas-first component (anchor below everything) keeps flow items after the anchor', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 1, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::canvas', 's1::hud']);
  assert.deepEqual(drawKinds(frame.plan), ['canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1]);
  // Vacuity guard: without an anchor-first item the assertion above could pass
  // against a stale canvas that got culled out of the frame entirely.
  const canvasItem = frame.items.find((it) => it.id === 's1::canvas');
  assert.equal(canvasItem.visible, true);
  assert.deepEqual([...canvasItem.rect], [0, 0, 800, 600]);
});

test('mixed buckets: items before and after a positioned anchor keep their relative order, no kind-bucket hoisting', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bgDeep', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false, zClass: 'negative' },
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 2, positioned: true, canvasBarrier: true },
    { id: 'hudPos', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 3, positioned: true, zClass: 'positive' },
    { id: 'hud', localRect: overlappingRect(10, 80, 300, 30), programFamily: 'vec-a', subOrder: 4, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  // Builder two-bucket semantics inside the component, canvas split spliced
  // into the flow segment at its subOrder seam: flow (negative first, then
  // zero by subOrder) -> positioned HUD last. The anchor must not be dragged
  // behind the flow HUD (covering it) nor hoisted ahead of the backgrounds.
  assert.deepEqual(planItemIds(frame.plan), ['s1::bgDeep', 's1::bg', 's1::canvas', 's1::hud', 's1::hudPos']);
});

test('canvas anchor inside a pass island does not escape the island', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false, opacityGroupId: 7 },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true, opacityGroupId: 7 },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false, opacityGroupId: 7 },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::canvas', 's1::hud']);
  assert.deepEqual(drawKinds(frame.plan), ['barrier', 'instanced', 'barrier', 'canvas', 'barrier', 'instanced', 'barrier']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
});

test('canvas anchor with negative zClass after a flow background stays after it', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'canvas', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true, zClass: 'negative' },
    { id: 'hud', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::canvas', 's1::hud']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
});

test('multiple canvas anchors interleave with ordinary items in subOrder order (no global canvas bucket)', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('scene', [
    { id: 'bg', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: false },
    { id: 'cv1', localRect: overlappingRect(0, 0, 400, 600), programFamily: 'vec-a', subOrder: 1, positioned: true, canvasBarrier: true },
    { id: 'hudA', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 2, positioned: false },
    { id: 'cv2', localRect: overlappingRect(400, 0, 400, 600), programFamily: 'vec-a', subOrder: 3, positioned: true, canvasBarrier: true },
    { id: 'hudB', localRect: overlappingRect(10, 80, 300, 30), programFamily: 'vec-a', subOrder: 4, positioned: false },
  ]);
  builder.addComponent({ componentId: 's1', templateId: 'scene' });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['s1::bg', 's1::cv1', 's1::hudA', 's1::cv2', 's1::hudB']);
  assert.deepEqual(drawKinds(frame.plan), ['instanced', 'canvas', 'instanced', 'canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2, 3, 4]);
  assert.equal(frame.stats.canvasBarrierCount, 2);
});

test('two canvas anchors from different components keep component (zIndex) order across the split', () => {
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('ca', [
    { id: 'anchorA', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
  ]);
  builder.registerTemplateDrawItems('cb', [
    { id: 'anchorB', localRect: overlappingRect(0, 0, 800, 600), programFamily: 'vec-a', subOrder: 0, positioned: true, canvasBarrier: true },
  ]);
  builder.registerTemplateDrawItems('hud', [
    { id: 'btn', localRect: overlappingRect(10, 10, 120, 40), programFamily: 'vec-a', subOrder: 0, positioned: false },
  ]);
  builder.addComponent({ componentId: 'ca1', templateId: 'ca', zIndex: 0 });
  builder.addComponent({ componentId: 'cb1', templateId: 'cb', zIndex: 1 });
  builder.addComponent({ componentId: 'hud1', templateId: 'hud', zIndex: 2 });

  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['ca1::anchorA', 'cb1::anchorB', 'hud1::btn']);
  assert.deepEqual(drawKinds(frame.plan), ['canvas', 'canvas', 'instanced']);
  assert.deepEqual(Array.from(frame.orderIndex), [0, 1, 2]);
});

test('non-anchor scenes are unchanged: equal-key siblings keep insertion order (no over-bucketing)', () => {
  // Same-key siblings with equal subOrder: draw-plan comparator ends at
  // compareIds, so scenes were already ordered by insertion. The fix must not
  // reorder these by slotId (which would break e.g. 'b1' inserted before 'a1').
  const builder = createSceneBuilder();
  builder.registerTemplateDrawItems('a', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  builder.registerTemplateDrawItems('b', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  builder.registerTemplateDrawItems('c', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  builder.addComponent({ componentId: 'a1', templateId: 'a' });
  builder.addComponent({ componentId: 'b1', templateId: 'b' });
  builder.addComponent({ componentId: 'c1', templateId: 'c' });
  const frame = builder.commitFrame(VP);
  assert.deepEqual(planItemIds(frame.plan), ['a1::t0', 'b1::t0', 'c1::t0']);

  const b2 = createSceneBuilder();
  b2.registerTemplateDrawItems('a', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b2.registerTemplateDrawItems('b', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b2.registerTemplateDrawItems('c', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b2.addComponent({ componentId: 'c1', templateId: 'c' });
  b2.addComponent({ componentId: 'a1', templateId: 'a' });
  b2.addComponent({ componentId: 'b1', templateId: 'b' });
  const frame2 = b2.commitFrame(VP);
  assert.deepEqual(planItemIds(frame2.plan), ['c1::t0', 'a1::t0', 'b1::t0']);

  const b3 = createSceneBuilder();
  b3.registerTemplateDrawItems('a', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b3.registerTemplateDrawItems('b', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b3.registerTemplateDrawItems('c', [{ localRect: [0, 0, 10, 10], programFamily: 'vec-a' }]);
  b3.addComponent({ componentId: 'b1', templateId: 'b' });
  b3.addComponent({ componentId: 'c1', templateId: 'c' });
  b3.addComponent({ componentId: 'a1', templateId: 'a' });
  const frame3 = b3.commitFrame(VP);
  assert.deepEqual(planItemIds(frame3.plan), ['b1::t0', 'c1::t0', 'a1::t0']);
});
