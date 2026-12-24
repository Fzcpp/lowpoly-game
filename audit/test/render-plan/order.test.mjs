import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDrawPlan,
  compareDrawItems,
  planItemIds,
} from '../../src/render-plan/order.mjs';
import { createClipSetInterner } from '../../src/render-plan/batch-key.mjs';

let implicitSlot = 100;

function mk(overrides = {}) {
  const slotId = overrides.slotId !== undefined ? overrides.slotId : implicitSlot++;
  const item = {
    id: overrides.id !== undefined ? overrides.id : `item-${slotId}`,
    slotId,
    orderPath: overrides.orderPath !== undefined ? overrides.orderPath : [slotId],
    positioned: false,
    zClass: 'zero',
    subOrder: 0,
    renderGroupChain: [],
    passIsland: null,
    liveBarrier: false,
    canvasBarrier: false,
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
  if (overrides.clipChain !== undefined && overrides.clipSetId === undefined) item.clipSetId = undefined;
  return item;
}

function flattenIds(plan) {
  const ids = [];
  for (const cmd of plan.commands) {
    if (!cmd.items) continue;
    for (const item of cmd.items) ids.push(item.id);
  }
  return ids;
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value)) return value;
  if (Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

function serializePlan(plan) {
  return JSON.stringify(plan, (key, value) => {
    if (ArrayBuffer.isView(value)) return Array.from(value);
    if (value instanceof Map) return Array.from(value.entries());
    return value;
  });
}

test('two-bucket DFS order places non-positioned items first, then negative-z / textPass / nativeControl phases', () => {
  const items = [
    mk({ id: 'pos-badge', slotId: 7, orderPath: [0, 0], positioned: true, zClass: 'positive' }),
    mk({ id: 'text-pass', slotId: 6, orderPath: [0, 0], positioned: true, textPass: true }),
    mk({ id: 'root-2', slotId: 8, orderPath: [1], positioned: false }),
    mk({ id: 'host-box', slotId: 3, orderPath: [0], positioned: true, subOrder: 0 }),
    mk({ id: 'neg-fill', slotId: 5, orderPath: [0, 0], positioned: true, zClass: 'negative' }),
    mk({ id: 'host-parts', slotId: 4, orderPath: [0], positioned: true, subOrder: 1, primitiveKind: 'nativeControl' }),
    mk({ id: 'flow-child', slotId: 2, orderPath: [0, 0], positioned: false }),
  ];
  const snapshot = JSON.stringify(items);
  const plan = buildDrawPlan(items);
  assert.deepEqual(flattenIds(plan), [
    'flow-child',
    'root-2',
    'host-box',
    'host-parts',
    'neg-fill',
    'text-pass',
    'pos-badge',
  ]);
  assert.equal(JSON.stringify(items), snapshot);
  assert.equal(plan.stats.instanceCount, 7);
  assert.equal(plan.stats.barrierCount, 0);

  assert.equal(compareDrawItems(
    { id: 'same', orderPath: 0, positioned: false, zClass: 'zero', subOrder: 0 },
    { id: 'same', orderPath: [0], positioned: false, zClass: 'zero', subOrder: 0 },
  ), 0);
  assert.ok(compareDrawItems(
    { id: 'a', orderPath: [0], positioned: false, zClass: 'negative', subOrder: 0 },
    { id: 'b', orderPath: [0], positioned: false, zClass: 'zero', subOrder: 0 },
  ) < 0);
});

test('N=113 adjacent same-batchKey items merge into one instanced command carrying 113 slot indices', () => {
  const expectedSlots = [];
  const items = [];
  for (let i = 0; i < 113; i += 1) {
    const slotId = 500 + ((i * 37) % 113);
    expectedSlots.push(slotId);
    items.push(mk({ id: `n-${i}`, slotId, orderPath: [i] }));
  }
  const scrambled = items.slice().reverse();
  const plan = buildDrawPlan(scrambled);
  assert.equal(plan.commands.length, 1);
  const cmd = plan.commands[0];
  assert.equal(cmd.kind, 'instanced');
  assert.equal(cmd.count, 113);
  assert.ok(cmd.instanceIndices instanceof Uint32Array);
  assert.equal(cmd.instanceIndices.length, 113);
  assert.deepEqual(Array.from(cmd.instanceIndices), expectedSlots);
  assert.deepEqual(cmd.items.map((entry) => entry.id), items.map((entry) => entry.id));
  assert.equal(cmd.batchKeyWords.length, 3);
  assert.equal(cmd.clipSetId, 0);
  assert.equal(cmd.scissorId, 0);
  assert.equal(cmd.passIslandId, 0);
  assert.equal(cmd.primMode, 0);
  assert.deepEqual(plan.stats, {
    drawCalls: 1,
    instancedDrawCalls: 1,
    instanceCount: 113,
    batches: 1,
    barrierCount: 0,
    singleDrawCalls: 0,
    canvasDrawCalls: 0,
    liveDrawCalls: 0,
    hiddenCount: 0,
  });

  const arrayPlan = buildDrawPlan(items.slice(0, 3), { instanceIndices: 'array' });
  assert.ok(Array.isArray(arrayPlan.commands[0].instanceIndices));
  assert.deepEqual(arrayPlan.commands[0].instanceIndices, expectedSlots.slice(0, 3));
});

test('per-instance primMode stays out of batchKey and merges under the same program family', () => {
  const items = [
    mk({ id: 'p0', slotId: 1, orderPath: [0], primMode: 0 }),
    mk({ id: 'p1', slotId: 2, orderPath: [1], primMode: 1 }),
    mk({ id: 'p2', slotId: 3, orderPath: [2], primMode: 2 }),
    mk({ id: 'q1', slotId: 4, orderPath: [3], primMode: 1, clipSetId: 4 }),
    mk({ id: 'q2', slotId: 5, orderPath: [4], primMode: 1, clipSetId: 4 }),
  ];
  const plan = buildDrawPlan(items);
  assert.equal(plan.commands.length, 2);
  assert.equal(plan.commands[0].count, 3);
  assert.equal(plan.commands[0].primMode, null, 'mixed primMode reports null while still batching');
  assert.equal(plan.commands[1].count, 2);
  assert.equal(plan.commands[1].primMode, 1);
  assert.equal(plan.stats.instancedDrawCalls, 2);
});

test('interleaved clipSetId / textureSet / program / blend changes split runs without cross-boundary merging', () => {
  const items = [
    mk({ id: 'c1', slotId: 14, orderPath: [4], programFamily: 'tex-b', textureSet: [1, 0], clipSetId: 1 }),
    mk({ id: 'a1', slotId: 10, orderPath: [0], clipSetId: 1, textureSet: [1, 0] }),
    mk({ id: 'a2', slotId: 11, orderPath: [1], clipSetId: 1, textureSet: [1, 0] }),
    mk({ id: 'b1', slotId: 12, orderPath: [2], clipSetId: 1, textureSet: [2, 7] }),
    mk({ id: 'a3', slotId: 13, orderPath: [3], clipSetId: 1, textureSet: [1, 0] }),
    mk({ id: 'c2', slotId: 15, orderPath: [5], programFamily: 'tex-b', textureSet: [1, 0], clipSetId: 1 }),
    mk({ id: 'd1', slotId: 16, orderPath: [6], programFamily: 'tex-b', textureSet: [1, 0], clipSetId: 1, blendMode: 'premult-accumulate' }),
    mk({ id: 'a4', slotId: 17, orderPath: [7], clipSetId: 1, textureSet: [1, 0] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'instanced', 'instanced', 'instanced', 'instanced', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [2, 1, 1, 2, 1, 1]);
  assert.deepEqual(plan.commands.map((cmd) => Array.from(cmd.instanceIndices)), [
    [10, 11],
    [12],
    [13],
    [14, 15],
    [16],
    [17],
  ]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.clipSetId), [1, 1, 1, 1, 1, 1]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.textureSet), [
    [1, 0], [2, 7], [1, 0], [1, 0], [1, 0], [1, 0],
  ]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.programFamily), [
    'vec-a', 'vec-a', 'vec-a', 'tex-b', 'tex-b', 'vec-a',
  ]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.blendMode), [
    'straight-alpha', 'straight-alpha', 'straight-alpha', 'straight-alpha', 'premult-accumulate', 'straight-alpha',
  ]);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[2].batchKeyWords);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[5].batchKeyWords);
  assert.notDeepEqual(plan.commands[0].batchKeyWords, plan.commands[1].batchKeyWords);
  assert.notDeepEqual(plan.commands[0].batchKeyWords, plan.commands[3].batchKeyWords);
  assert.notDeepEqual(plan.commands[3].batchKeyWords, plan.commands[4].batchKeyWords);
  assert.equal(plan.commands[1].batchKey.auxTexId, 7);
  assert.equal(plan.commands[1].batchKey.samplerMode, 2);
  assert.deepEqual(plan.stats, {
    drawCalls: 6,
    instancedDrawCalls: 6,
    instanceCount: 8,
    batches: 6,
    barrierCount: 0,
    singleDrawCalls: 0,
    canvasDrawCalls: 0,
    liveDrawCalls: 0,
    hiddenCount: 0,
  });

  const aliasPlan = buildDrawPlan([
    mk({ id: 'clip', slotId: 20, orderPath: [0], programFamily: 'clip:text', textureSet: [3, 4] }),
  ]);
  assert.equal(aliasPlan.commands[0].programFamily, 'clip-text-b');
  assert.equal(aliasPlan.commands[0].batchKey.programKind, 2);
  assert.deepEqual(aliasPlan.commands[0].textureSet, [3, 4]);
});

test('single-flagged items stay isolated while same-key neighbors still batch', () => {
  const items = [
    mk({ id: 's1', slotId: 1, orderPath: [0] }),
    mk({ id: 's2', slotId: 2, orderPath: [1], single: true }),
    mk({ id: 's3', slotId: 3, orderPath: [2] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'single', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [1, 1, 1]);
  assert.deepEqual(plan.stats, {
    drawCalls: 3,
    instancedDrawCalls: 2,
    instanceCount: 3,
    batches: 3,
    barrierCount: 0,
    singleDrawCalls: 1,
    canvasDrawCalls: 0,
    liveDrawCalls: 0,
    hiddenCount: 0,
  });
});

test('pass-island boundaries emit open/close barriers and never batch across distinct islands', () => {
  const items = [
    mk({ id: 'a1', slotId: 1, orderPath: [0], passIsland: { kind: 'opacity', id: 1 } }),
    mk({ id: 'a2', slotId: 2, orderPath: [1], passIsland: { kind: 'group', id: 1 } }),
    mk({ id: 'b1', slotId: 3, orderPath: [2], passIsland: { kind: 'mask', id: 1 } }),
    mk({ id: 'b2', slotId: 4, orderPath: [3], passIsland: { kind: 'mask', id: 1 } }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), [
    'barrier', 'instanced', 'barrier', 'barrier', 'instanced', 'barrier',
  ]);
  assert.deepEqual(plan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.barrierKind), [
    'pass-island-open', 'pass-island-close', 'pass-island-open', 'pass-island-close',
  ]);
  const runA = plan.commands[1];
  const runB = plan.commands[4];
  assert.deepEqual(Array.from(runA.instanceIndices), [1, 2]);
  assert.deepEqual(Array.from(runB.instanceIndices), [3, 4]);
  assert.deepEqual(plan.commands[0].passIslandId, 1 * 64 + 1);
  assert.equal(plan.commands[0].passIslandKind, 'group');
  assert.equal(runA.passIslandId, 1 * 64 + 1);
  assert.equal(runB.passIslandId, 2 * 64 + 1, 'mask island on same target slot is a distinct passIslandId');
  assert.deepEqual(runA.batchKeyWords, runB.batchKeyWords, 'same targetId keeps batchKey equal but island barrier still splits');
  assert.deepEqual(plan.stats, {
    drawCalls: 2,
    instancedDrawCalls: 2,
    instanceCount: 4,
    batches: 2,
    barrierCount: 4,
    singleDrawCalls: 0,
    canvasDrawCalls: 0,
    liveDrawCalls: 0,
    hiddenCount: 0,
  });
  assert.equal(plan.barrierCount, 4);
});

test('explicit barrier items and backdrop pass islands split adjacent same-key runs', () => {
  const explicit = buildDrawPlan([
    mk({ id: 'r1', slotId: 1, orderPath: [0] }),
    { id: 'bd', orderPath: [1], barrier: 'backdrop' },
    mk({ id: 'r2', slotId: 2, orderPath: [2] }),
  ]);
  assert.deepEqual(explicit.commands.map((cmd) => cmd.kind), ['instanced', 'barrier', 'instanced']);
  assert.equal(explicit.commands[1].barrierKind, 'backdrop');
  assert.equal(explicit.commands[1].itemId, 'bd');
  assert.equal(explicit.commands[1].count, 0);
  assert.deepEqual(Array.from(explicit.commands[1].instanceIndices), []);
  assert.equal(explicit.stats.instancedDrawCalls, 2);
  assert.equal(explicit.stats.instanceCount, 2);
  assert.equal(explicit.stats.barrierCount, 1);

  const backdropIsland = buildDrawPlan([
    mk({ id: 'x1', slotId: 10, orderPath: [0] }),
    mk({ id: 'x2', slotId: 11, orderPath: [1], passIsland: { kind: 'backdrop', id: 5 } }),
    mk({ id: 'x3', slotId: 12, orderPath: [2] }),
  ]);
  assert.deepEqual(backdropIsland.commands.map((cmd) => cmd.kind), [
    'instanced', 'barrier', 'instanced', 'barrier', 'instanced',
  ]);
  assert.deepEqual(backdropIsland.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.barrierKind), [
    'pass-island-open', 'pass-island-close',
  ]);
  assert.equal(backdropIsland.commands[1].passIslandId, 4 * 64 + 5);
  assert.equal(backdropIsland.commands[1].passIslandKind, 'backdrop');
  assert.deepEqual(Array.from(backdropIsland.commands[0].instanceIndices), [10]);
  assert.deepEqual(Array.from(backdropIsland.commands[2].instanceIndices), [11]);
  assert.deepEqual(Array.from(backdropIsland.commands[4].instanceIndices), [12]);
  assert.equal(backdropIsland.stats.instancedDrawCalls, 3);
  assert.equal(backdropIsland.stats.barrierCount, 2);
});

test('canvas and live barrier items isolate neighbors and are never merged into instanced runs', () => {
  const items = [
    mk({ id: 'c1', slotId: 1, orderPath: [0] }),
    mk({ id: 'cv', slotId: 2, orderPath: [1], canvasBarrier: true, primitiveKind: 'canvas' }),
    mk({ id: 'c2', slotId: 3, orderPath: [2] }),
    mk({ id: 'lv', slotId: 4, orderPath: [3], liveBarrier: true, primitiveKind: 'live' }),
    mk({ id: 'c3', slotId: 5, orderPath: [4] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'canvas', 'instanced', 'live', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => Array.from(cmd.instanceIndices)), [[1], [2], [3], [4], [5]]);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [1, 1, 1, 1, 1]);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[2].batchKeyWords);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[4].batchKeyWords);
  assert.deepEqual(plan.stats, {
    drawCalls: 5,
    instancedDrawCalls: 3,
    instanceCount: 5,
    batches: 3,
    barrierCount: 2,
    singleDrawCalls: 0,
    canvasDrawCalls: 1,
    liveDrawCalls: 1,
    hiddenCount: 0,
  });
  assert.equal(plan.barrierCount, 2);
});

test('renderGroupChain changes split runs even when batchKey and pass island are identical', () => {
  const items = [
    mk({ id: 'g1', slotId: 1, orderPath: [0], renderGroupChain: ['g1'] }),
    mk({ id: 'g2', slotId: 2, orderPath: [1], renderGroupChain: ['g1'] }),
    mk({ id: 'g3', slotId: 3, orderPath: [2], renderGroupChain: ['g1', 'child'] }),
    mk({ id: 'g4', slotId: 4, orderPath: [3], renderGroupChain: ['g1'] }),
  ];
  const plan = buildDrawPlan(items);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), [
    'instanced', 'barrier', 'instanced', 'barrier', 'instanced',
  ]);
  assert.deepEqual(plan.commands[0].items.map((item) => item.id), ['g1', 'g2']);
  assert.deepEqual(plan.commands[2].items.map((item) => item.id), ['g3']);
  assert.deepEqual(plan.commands[4].items.map((item) => item.id), ['g4']);
  assert.deepEqual(plan.commands.filter((cmd) => cmd.kind === 'barrier').map((cmd) => cmd.barrierKind), [
    'group-chain', 'group-chain',
  ]);
  assert.deepEqual(plan.commands[1].fromGroup, ['g1']);
  assert.deepEqual(plan.commands[1].toGroup, ['g1', 'child']);
  assert.equal(plan.stats.instancedDrawCalls, 3);
  assert.equal(plan.stats.instanceCount, 4);
  assert.equal(plan.stats.barrierCount, 2);
});

test('equal clip chains with different array references intern to the same clipSetId and merge; changed values do not', () => {
  const entry = deepFreeze({
    flags: 1,
    rect: deepFreeze([10, 20, 110, 220]),
    radii: deepFreeze([6, 6, 6, 6, 6, 6, 6, 6]),
    world: deepFreeze([1, 0, 0, 1, 0, 0]),
  });
  const cloneEntry = {
    flags: 1,
    rect: [10, 20, 110, 220],
    radii: [6, 6, 6, 6, 6, 6, 6, 6],
    world: [1, 0, 0, 1, 0, 0],
  };
  const changedEntry = {
    flags: 1,
    rect: [10, 20, 110, 220],
    radii: [6, 6, 6, 6, 6, 6, 6, 6.01],
    world: [1, 0, 0, 1, 0, 0],
  };
  const items = [
    mk({ id: 'i1', slotId: 1, orderPath: [0], clipChain: deepFreeze([entry]) }),
    mk({ id: 'i2', slotId: 2, orderPath: [1], clipChain: deepFreeze([cloneEntry]) }),
    mk({ id: 'i3', slotId: 3, orderPath: [2], clipChain: deepFreeze([changedEntry]) }),
    mk({ id: 'i4', slotId: 4, orderPath: [3], clipChain: deepFreeze([cloneEntry]) }),
  ];
  const snapshot = JSON.stringify(items);
  const interner = createClipSetInterner();
  const plan = buildDrawPlan(items, { clipInterner: interner });
  assert.equal(JSON.stringify(items), snapshot);
  assert.equal(interner.size, 2);
  assert.equal(plan.commands.length, 3);
  assert.deepEqual(plan.commands.map((cmd) => cmd.kind), ['instanced', 'instanced', 'instanced']);
  assert.deepEqual(plan.commands.map((cmd) => cmd.count), [2, 1, 1]);
  assert.deepEqual(Array.from(plan.commands[0].instanceIndices), [1, 2]);
  assert.deepEqual(Array.from(plan.commands[1].instanceIndices), [3]);
  assert.deepEqual(Array.from(plan.commands[2].instanceIndices), [4]);
  const idA = plan.commands[0].clipSetId;
  const idB = plan.commands[1].clipSetId;
  assert.ok(idA > 0 && idB > 0 && idA !== idB);
  assert.equal(plan.commands[0].batchKeyWords[1], idA);
  assert.notDeepEqual(plan.commands[0].batchKeyWords, plan.commands[1].batchKeyWords);
  assert.deepEqual(plan.commands[0].batchKeyWords, plan.commands[2].batchKeyWords);

  assert.throws(
    () => buildDrawPlan([mk({ id: 'no-interner', slotId: 20, orderPath: [0], clipChain: [cloneEntry] })]),
    /clipInterner/,
  );
});

test('buildDrawPlan is immutable, deterministic across calls and input permutations, and skips hidden items', () => {
  const makeFixture = () => [
    deepFreeze(mk({
      id: 'a', slotId: 5, orderPath: [0], positioned: false,
      clipChain: [deepFreeze({ flags: 1, rect: [0, 0, 50, 50], radii: [4, 4, 4, 4, 4, 4, 4, 4] })],
    })),
    deepFreeze(mk({ id: 'b', slotId: 2, orderPath: [1], positioned: true, zClass: 'negative', primMode: 1, passIsland: { kind: 'group', id: 3 } })),
    deepFreeze(mk({ id: 'c', slotId: 9, orderPath: [1], positioned: true, textPass: true, passIsland: { kind: 'group', id: 3 }, primMode: 2 })),
    deepFreeze(mk({ id: 'd', slotId: 4, orderPath: [2], textureSet: [2, 9], blendMode: 'premult-accumulate', scissorId: 3 })),
    deepFreeze({ id: 'bar', orderPath: [2], barrier: 'backdrop' }),
    deepFreeze(mk({ id: 'e', slotId: 1, orderPath: [3], canvasBarrier: true })),
    deepFreeze(mk({ id: 'f', slotId: 8, orderPath: [4], liveBarrier: true, passIsland: { kind: 'backdrop', id: 4 } })),
  ];
  const items = makeFixture();
  const snapshotBefore = JSON.stringify(items);
  const plan1 = buildDrawPlan(items, { clipInterner: createClipSetInterner() });
  const plan2 = buildDrawPlan(items, { clipInterner: createClipSetInterner() });
  assert.equal(JSON.stringify(items), snapshotBefore);
  assert.deepEqual(plan1, plan2);
  assert.equal(serializePlan(plan1), serializePlan(plan2));

  const permuted = items.slice().sort((x, y) => String(y.id).localeCompare(String(x.id)));
  const plan3 = buildDrawPlan(permuted, { clipInterner: createClipSetInterner() });
  assert.equal(serializePlan(plan3), serializePlan(plan1));
  assert.deepEqual(plan3.stats, plan1.stats);

  const hiddenPlan = buildDrawPlan([
    mk({ id: 'v1', slotId: 1, orderPath: [0] }),
    mk({ id: 'v2', slotId: 2, orderPath: [1], visible: false }),
    mk({ id: 'v3', slotId: 3, orderPath: [2] }),
  ]);
  assert.deepEqual(flattenIds(hiddenPlan), ['v1', 'v3']);
  assert.deepEqual(Array.from(hiddenPlan.commands[0].instanceIndices), [1, 3]);
  assert.equal(hiddenPlan.stats.instanceCount, 2);
  assert.equal(hiddenPlan.stats.hiddenCount, 1);

  assert.throws(() => buildDrawPlan([
    mk({ id: 'dup', slotId: 1, orderPath: [0] }),
    mk({ id: 'dup', slotId: 2, orderPath: [1] }),
  ]), /duplicate item id/);
  assert.throws(() => buildDrawPlan([
    mk({ id: 's1', slotId: 1, orderPath: [0] }),
    mk({ id: 's2', slotId: 1, orderPath: [1] }),
  ]), /duplicate slotId/);
  assert.throws(() => buildDrawPlan([mk({ id: 'bad-visible', slotId: 1, orderPath: [0], visible: 'yes' })]), TypeError);
  assert.throws(() => buildDrawPlan('not-an-array'), TypeError);
  assert.equal(planItemIds(plan1).length, 6);
});
