import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cullByViewport,
  cullItemsByViewport,
  filterVisibleItems,
  isRectVisible,
  normalizeRect,
  normalizeViewport,
  validateCullMargin,
} from '../../src/render-plan/visibility.mjs';
import { buildDrawPlan } from '../../src/render-plan/order.mjs';
import { buildOrderIb } from '../../src/render-plan/order-ib.mjs';

function mkItem(overrides = {}) {
  return {
    id: overrides.id !== undefined ? overrides.id : `i-${overrides.slotId}`,
    slotId: overrides.slotId,
    orderPath: overrides.orderPath !== undefined ? overrides.orderPath : [overrides.slotId],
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

test('isRectVisible uses inclusive closed-edge intersection and configurable cullMargin', () => {
  const viewport = { x: 0, y: 0, width: 100, height: 100 };
  assert.deepEqual(normalizeViewport(viewport), { x0: 0, y0: 0, x1: 100, y1: 100, width: 100, height: 100 });
  assert.deepEqual(normalizeViewport([0, 0, 100, 100]), normalizeViewport({ x0: 0, y0: 0, x1: 100, y1: 100 }));

  assert.equal(isRectVisible([0, 0, 10, 10], viewport), true);
  assert.equal(isRectVisible([-10, 0, 0, 50], viewport), true, 'touching left edge keeps visible');
  assert.equal(isRectVisible([100, 0, 120, 10], viewport), true, 'touching right edge keeps visible');
  assert.equal(isRectVisible([100, 100, 120, 120], viewport), true, 'touching corner keeps visible');
  assert.equal(isRectVisible([100.001, 100.001, 120, 120], viewport), false);
  assert.equal(isRectVisible([100.01, 0, 120, 10], viewport), false);
  assert.equal(isRectVisible([-20, 20, 10, 40], viewport), true, 'half outside is visible');
  assert.equal(isRectVisible([-30, 0, -1, 10], viewport), false);
  assert.equal(isRectVisible([10, -20, 20, 10], viewport), true);
  assert.equal(isRectVisible([0, 0, 0, 0], viewport), true);
  assert.equal(isRectVisible([101, 0, 102, 0], viewport), false);

  assert.equal(isRectVisible([-30, 0, -5, 10], viewport), false);
  assert.equal(isRectVisible([-30, 0, -5, 10], viewport, 4), false);
  assert.equal(isRectVisible([-30, 0, -5, 10], viewport, 5), true, 'cullMargin expands item bounds before intersection');
  assert.equal(isRectVisible([-30, 0, -5, 10], viewport, 20), true);
  assert.equal(isRectVisible({ x0: 105, y0: 5, x1: 110, y1: 8 }, viewport, 5), true);

  const offsetViewport = normalizeViewport({ x: -10, y: -10, w: 20, h: 20 });
  assert.equal(offsetViewport.x0, -10);
  assert.equal(offsetViewport.x1, 10);
  assert.equal(isRectVisible([9, 9, 12, 12], offsetViewport), true);
  assert.equal(isRectVisible([10, 10, 12, 12], offsetViewport), true);
  assert.equal(isRectVisible([10.01, 10.01, 12, 12], offsetViewport), false);

  const normalized = normalizeRect({ x: 10, y: 20, width: 5, height: 6 });
  assert.deepEqual(normalized, { x0: 10, y0: 20, x1: 15, y1: 26, width: 5, height: 6 });
  assert.deepEqual(normalizeRect([30, 40, 10, 20]), { x0: 10, y0: 20, x1: 30, y1: 40, width: 20, height: 20 });

  assert.throws(() => normalizeViewport(null), TypeError);
  assert.throws(() => normalizeViewport({ width: 10 }), RangeError);
  assert.throws(() => normalizeViewport({ width: -1, height: 10 }), RangeError);
  assert.throws(() => validateCullMargin(-1), RangeError);
  assert.throws(() => validateCullMargin(Number.NaN), RangeError);
  assert.throws(() => isRectVisible([0, 0, 1, 1], viewport, -2), RangeError);
  assert.throws(() => normalizeRect('bad'), TypeError);
});

test('cullItemsByViewport partitions visible/culled items, counts them, and keeps culled slot ids', () => {
  const items = [
    { id: 'a', slotId: 1, rect: [10, 10, 20, 20] },
    { id: 'b', slotId: 2, rect: [200, 0, 300, 10] },
    { id: 'c', slotId: 3, rect: [0, 0, 10, 10] },
    { id: 'd', slotId: 4 },
    { id: 'e', slotId: 5, rect: [1, 2, 3, 4], visible: false },
    { id: 'f', slotId: 6, rect: [1, 2] },
    { id: 'g', slotId: 7, geometry: [90, 90, 120, 120] },
    { id: 'h', slotId: 8, geometry: { x: 150, y: 0, width: 10, height: 10 } },
  ];
  const snapshot = JSON.stringify(items);
  const result = cullItemsByViewport(items, [0, 0, 100, 100]);
  assert.equal(JSON.stringify(items), snapshot);
  assert.deepEqual(result.visible.map((item) => item.id), ['a', 'c', 'd', 'f', 'g']);
  assert.deepEqual(result.culled.map((entry) => entry.id), ['b', 'e', 'h']);
  assert.deepEqual(result.culled.map((entry) => entry.reason), ['outside-viewport', 'hidden', 'outside-viewport']);
  assert.deepEqual(result.culled.map((entry) => entry.slotId), [2, 5, 8]);
  assert.deepEqual(result.culledSlotIds, [2, 5, 8]);
  assert.equal(result.visibleCount, 5);
  assert.equal(result.culledCount, 3);
  assert.equal(result.unboundedCount, 2);
  assert.equal(result.cullMargin, 0);
  assert.equal(result.culled[0].item, items[1]);

  const expanded = cullItemsByViewport(items, [0, 0, 100, 100], { cullMargin: 150 });
  assert.equal(expanded.culledCount, 1);
  assert.deepEqual(expanded.culled.map((entry) => entry.id), ['e']);
  assert.equal(expanded.visibleCount, 7);

  const aliased = cullItemsByViewport(items, { width: 100, height: 100 }, { margin: 0 });
  assert.deepEqual(aliased.culled.map((entry) => entry.id), ['b', 'e', 'h']);
  assert.equal(filterVisibleItems, cullItemsByViewport);
  assert.equal(cullByViewport, cullItemsByViewport);
  assert.throws(() => cullItemsByViewport('no', [0, 0, 1, 1]), TypeError);
  assert.throws(() => cullItemsByViewport([null], [0, 0, 1, 1]), TypeError);
});

test('culled items keep their logical slot ids when consumed by draw plan and order IB', () => {
  const items = [
    mkItem({ id: 's5', slotId: 5, orderPath: [0], rect: [10, 10, 20, 20] }),
    mkItem({ id: 's6', slotId: 6, orderPath: [1], rect: [500, 500, 520, 520] }),
    mkItem({ id: 's7', slotId: 7, orderPath: [2], rect: [30, 30, 90, 90] }),
  ];
  const cull = cullItemsByViewport(items, { width: 100, height: 100 });
  assert.deepEqual(cull.culledSlotIds, [6]);
  const plan = buildDrawPlan(cull.visible);
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].kind, 'instanced');
  assert.deepEqual(Array.from(plan.commands[0].instanceIndices), [5, 7]);
  assert.equal(plan.stats.instanceCount, 2);
  const ib = buildOrderIb(plan);
  assert.deepEqual(Array.from(ib.orderIndex), [5, 7]);
  assert.equal(ib.slotRange.has(6), false);
  assert.deepEqual(ib.slotRange.get(7), [1, 7 * 208, 208]);
});
