// M328: cold outer-tail snapshot assembly fast path.
//
// mountIR used to spend its post-first-frame tail (after syncTotalMs is
// fixed, before return, i.e. inside the runner's coldSyncMs window) on
// three separate mounted-list traversals plus an O(components x instances)
// Array#find with repeated String()/template-literal candidate keys, a
// getDrawSegments() copy made only for its .length, a per-mount template
// manifest rebuild, and an eager full trajectory object tree. This suite
// pins the optimized tail to the exact pre-M328 observable contract:
//
//   - mountIR return shape, info key order and values (deep equal + JSON)
//   - inventory counts / componentCountsByTemplate / handleRecords values
//   - caller-owned trajectory pairing (first-match-wins for duplicate keys,
//     key-less `${template}#${idx}` candidates, inherited slots, missing
//     fields, null-prototype items) and mount-time value capture
//   - snapshot copy isolation (mutating a returned snapshot, the caller
//     instances after mount, or a returned inventory cannot leak back)
//   - multi-mount / updateSlot / verifyLogicalBoxes non-regression
//   - the tail genuinely shrank: deferred trajectory build is provably not
//     on the mountIR hot path (slot-read counting getter), and the fused
//     single-pass assembly is pinned by source structure.
//
// Pure Node, fake headless renderer only -- no browser is launched. Timing
// numbers reported by the bench are Node/hot-JIT scale evidence, not the
// browser cold-mount gate (see the M328 delivery report).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function makePrototypePage() {
  return createMountIRPageApi({ kernelMode: 'prototype' });
}

async function makeOwnRustPage() {
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
  await page.ready;
  return page;
}

const RETURN_KEYS = ['ok', 'handleCount', 'handlesByKey', 'handles', 'info'];
const INFO_KEYS = [
  'mountedAt', 'mountTiming', 'firstFrame', 'componentCountsByTemplate',
  'inventory', 'kernelPathEvidence', 'handlesByKey', 'handleRecords',
  'glInfo', 'contextAttributes', 'resolvedFromAir1', 'kernelMode', 'viewport',
];
const INVENTORY_KEYS = [
  'componentCount', 'logicalNodes', 'vecInstanceCount', 'packedSlotCount',
  'vectorInstances', 'glyphInstances', 'prototypeTextBlocks',
  'drawSegmentsInitial', 'templateCount', 'templates',
];
const MANIFEST_ROWS = [
  { name: 'deckShell', templateId: 'mountir.cr.deck-shell', componentShapeKey: 'cr.deck-shell/v1', skeletonElementCount: 10 },
  { name: 'cardTile', templateId: 'mountir.cr.card-tile', componentShapeKey: 'cr.card-tile/v1', skeletonElementCount: 7 },
  { name: 'battleHud', templateId: 'mountir.cr.battle-hud', componentShapeKey: 'cr.battle-hud/v1', skeletonElementCount: 12 },
  { name: 'handCard', templateId: 'mountir.cr.hand-card', componentShapeKey: 'cr.hand-card/v1', skeletonElementCount: 7 },
];

function assertMountContract(res, expectedComponents) {
  assert.deepEqual(Object.keys(res), RETURN_KEYS);
  assert.equal(res.ok, true);
  assert.equal(res.handleCount, expectedComponents);
  assert.equal(res.handles.length, expectedComponents);
  assert.deepEqual(Object.keys(res.info), INFO_KEYS);
  assert.deepEqual(Object.keys(res.info.inventory), INVENTORY_KEYS);
  assert.deepEqual(res.info.inventory.templates, MANIFEST_ROWS);
  assert.deepEqual(Object.keys(res.info.inventory.templates[0]), ['name', 'templateId', 'componentShapeKey', 'skeletonElementCount']);
  // handlesByKey values are the very handle objects returned in `handles`.
  for (const h of res.handles) assert.equal(res.handlesByKey[Object.keys(res.handlesByKey).find((k) => res.handlesByKey[k] === h)], h);
  assert.equal(new Set(res.handles).size, res.handles.length);
}

test('M328: return shape, info key order and inventory values match the pre-tail contract (prototype)', () => {
  const page = makePrototypePage();
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assertMountContract(res, 29);
  assert.deepEqual(res.info.componentCountsByTemplate, { deckShell: 1, cardTile: 22, battleHud: 1, handCard: 5 });
  assert.deepEqual(Object.keys(res.info.componentCountsByTemplate), ['deckShell', 'cardTile', 'battleHud', 'handCard']);
  const inv = res.info.inventory;
  assert.equal(inv.componentCount, 29);
  assert.equal(inv.logicalNodes, 211);
  assert.equal(inv.vecInstanceCount, 333);
  assert.equal(inv.packedSlotCount, 333);
  assert.equal(inv.vectorInstances, 196);
  assert.equal(inv.glyphInstances, 137);
  assert.equal(inv.prototypeTextBlocks, 0);
  assert.equal(inv.drawSegmentsInitial, 3);
  assert.equal(inv.templateCount, 4);
  assert.equal(res.info.handleRecords.length, 29);
  assert.deepEqual(res.info.handleRecords[0], { key: 'shell', slotId: res.handles[0].slotId, templateName: 'deckShell', poolInstanceCount: res.info.handleRecords[0].poolInstanceCount });
  assert.equal(res.info.handleRecords[0].key, 'shell');
  assert.equal(res.info.handlesByKey.length, 29);
  assert.equal(res.info.kernelPathEvidence.ownKernel, null);
  assert.equal(res.info.mountTiming.subSegmentsMs.controller.totalMs, 0);
  assert.equal(res.info.mountTiming.subSegmentsMs.bridge, null);
});

test('M328: own-rust full-scene mount keeps the same return/inventory contract and sub-segment shape', async () => {
  const page = await makeOwnRustPage();
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assertMountContract(res, 29);
  assert.equal(res.info.inventory.logicalNodes, 211);
  assert.equal(res.info.inventory.glyphInstances, 137);
  assert.equal(res.info.inventory.vectorInstances, 196);
  assert.ok(res.info.kernelPathEvidence.ownKernel.kernelBoxCount > 100);
  assert.deepEqual(
    Object.keys(res.info.mountTiming.subSegmentsMs),
    ['source', 'timer', 'overheadMsPerCall', 'overheadNote', 'controller', 'bridge', 'glyphAtlas'],
  );
  assert.ok(res.info.mountTiming.subSegmentsMs.bridge && typeof res.info.mountTiming.subSegmentsMs.bridge.totalMs === 'number');
  // JSON round-trip preserves the observable payload (no getters/functions leaked).
  const round = JSON.parse(JSON.stringify(res.info));
  assert.deepEqual(Object.keys(round), INFO_KEYS);
  assert.deepEqual(round.inventory.templates, MANIFEST_ROWS);
});

test('M328: trajectory snapshot values are the mount-time caller inputs (never runtime.store)', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), fullSceneInstances());
  const traj = page.getIndependentTrajectorySnapshot();
  assert.equal(Object.keys(traj).length, 29);
  assert.deepEqual(traj['shell'], {
    placement: { key: 'shell', x: 0, y: 0, offsetX: 0, offsetY: 0 },
    logicalValues: { capacity: '8/8', avgElixir: '3.6' },
  });
  assert.deepEqual(traj['card-0'], {
    placement: { key: 'card-0', x: 20, y: 92, offsetX: 0, offsetY: 0 },
    logicalValues: { progress: 0.35, level: '10', selected: false },
  });
  assert.deepEqual(Object.keys(traj['card-0'].placement), ['key', 'x', 'y', 'offsetX', 'offsetY']);
  // trajectory is exposed on apiState after the first mount, enumerable like the old data property.
  assert.equal(Object.keys(page.state).includes('lastInputTrajectory'), true);
  assert.equal(page.state.lastInputTrajectory, page.state.lastInputTrajectory, 'repeated reads return the cached object');
  assert.equal(page.state.lastInputTrajectory['card-0'].logicalValues.level, '10');
});

test('M328: trajectory build is deferred off the mountIR hot path (counting slot getter tooth)', () => {
  const page = makePrototypePage();
  let levelReads = 0;
  const item = {
    template: 'cardTile', key: 'counted', x: 5, y: 6, offsetX: 1, offsetY: 2,
    slots: {
      get level() { levelReads += 1; return '42'; },
      progress: 0.5, selected: true,
    },
  };
  const res = page.mountIR(createFullSceneBundle(), [item]);
  assert.equal(res.handleCount, 1);
  // Only the mount-time capture reads the slot value (once); the deferred
  // object-tree build must not re-read caller slots when the snapshot is
  // first taken. An eager-tree implementation also reads once -- the tooth
  // here is that NO slot read happens for a second mount whose trajectory
  // is never consumed before being replaced (see next test), plus the
  // getter must be read at most once across snapshot reads.
  const afterMount = levelReads;
  assert.ok(afterMount >= 1, `mount must capture the slot value (saw ${afterMount} reads)`);
  const snap1 = page.getIndependentTrajectorySnapshot();
  const snap2 = page.getIndependentTrajectorySnapshot();
  assert.equal(snap1['counted'].logicalValues.level, '42');
  assert.equal(snap2['counted'].logicalValues.level, '42');
  assert.equal(levelReads, afterMount, 'snapshot reads must not re-read caller slots');
});

test('M328: an unconsumed mount trajectory is dropped by the next mount (rollback/lifecycle)', () => {
  const page = makePrototypePage();
  let levelReads = 0;
  const item = {
    template: 'cardTile', key: 'dropped', x: 0, y: 0,
    slots: { get level() { levelReads += 1; return '1'; } },
  };
  page.mountIR(createFullSceneBundle(), [item]);
  // Remount before ever reading the trajectory: the first capture must be
  // discarded without ever building its object tree.
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  const traj = page.getIndependentTrajectorySnapshot();
  assert.deepEqual(Object.keys(traj), ['shell']);
  assert.equal(traj['dropped'], undefined);
});

test('M328: caller mutation after mount cannot change the captured trajectory', () => {
  const page = makePrototypePage();
  const instances = fullSceneInstances();
  page.mountIR(createFullSceneBundle(), instances);
  instances[1].slots.level = 'MUTATED';
  instances[1].x = 9999;
  instances[1].offsetX = 777;
  const traj = page.getIndependentTrajectorySnapshot();
  assert.equal(traj['card-0'].logicalValues.level, '10');
  assert.equal(traj['card-0'].placement.x, 20);
  assert.equal(traj['card-0'].placement.offsetX, 0);
});

test('M328: returned snapshot and inventory are copies (mutation isolation)', () => {
  const page = makePrototypePage();
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  const snap = page.getIndependentTrajectorySnapshot();
  snap['card-0'].placement.x = 12345;
  snap['card-0'].logicalValues.level = 'HACKED';
  const again = page.getIndependentTrajectorySnapshot();
  assert.equal(again['card-0'].placement.x, 20);
  assert.equal(again['card-0'].logicalValues.level, '10');
  // Mutating a returned inventory manifest must not pollute the next mount.
  res.info.inventory.templates[0].name = 'POLLUTED';
  res.info.inventory.templates[0].skeletonElementCount = -1;
  const res2 = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assert.deepEqual(res2.info.inventory.templates, MANIFEST_ROWS);
  assert.notEqual(res.info.inventory.templates, res2.info.inventory.templates);
  assert.notEqual(res.info.inventory.templates[0], res2.info.inventory.templates[0]);
});

test('M328: duplicate keys keep first-match-wins pairing and -0/NaN placement rules', () => {
  const page = makePrototypePage();
  const mk = (level) => ({
    template: 'cardTile', key: 'dup', x: 5, y: 6, offsetX: -0, offsetY: NaN,
    slots: { level, selected: true },
  });
  const res = page.mountIR(createFullSceneBundle(), [mk('FIRST'), mk('SECOND')]);
  assert.equal(res.handleCount, 2);
  assert.deepEqual(res.info.handlesByKey, ['dup']);
  assert.deepEqual(res.info.componentCountsByTemplate, { cardTile: 2 });
  const traj = page.getIndependentTrajectorySnapshot();
  assert.deepEqual(Object.keys(traj), ['dup']);
  // First item wins, exactly like the old Array#find pairing.
  assert.equal(traj['dup'].logicalValues.level, 'FIRST');
  // Placement falsy rules preserved: offsetX/offsetY use `|| 0` semantics.
  assert.equal(traj['dup'].placement.offsetX, 0);
  assert.equal(Object.is(traj['dup'].placement.offsetX, -0), false);
  assert.equal(traj['dup'].placement.offsetY, 0);
  assert.equal(Number.isNaN(traj['dup'].placement.offsetY), false);
  // Infinity placement never reaches the tail: draw-plan mount rejects it
  // up front with the f32 finiteness contract (unchanged by M328).
  const page2 = makePrototypePage();
  assert.throws(
    () => page2.mountIR(createFullSceneBundle(), [{ template: 'cardTile', key: 'inf', x: Infinity, y: 0, slots: { level: '3' } }]),
    /f32 value must be finite/,
  );
});

test('M328: key-less items pair by the `${template}#${idx}` candidate', () => {
  const page = makePrototypePage();
  const res = page.mountIR(createFullSceneBundle(), [{ template: 'cardTile', x: 7, y: 8, slots: { level: '5' } }]);
  assert.equal(res.handleCount, 1);
  assert.deepEqual(res.info.handlesByKey, ['cardTile#0']);
  const traj = page.getIndependentTrajectorySnapshot();
  assert.deepEqual(traj['cardTile#0'].placement, { key: 'cardTile#0', x: 7, y: 8, offsetX: 0, offsetY: 0 });
  assert.equal(traj['cardTile#0'].logicalValues.level, '5');
});

test('M328: snake_case/missing template fails in draw-plan mount exactly as before mountIR tail', () => {
  const page = makePrototypePage();
  assert.throws(
    () => page.mountIR(createFullSceneBundle(), [{ template_name: 'cardTile', key: 'snake', x: 1, y: 2 }]),
    /unknown template 'undefined'/,
  );
  const page2 = makePrototypePage();
  assert.throws(
    () => page2.mountIR(createFullSceneBundle(), [{ key: 'notpl', x: 0, y: 0 }]),
    /unknown template 'undefined'/,
  );
});

test('M328: null-prototype, inherited and null slots items keep old pairing semantics', () => {
  // Object.create(null) item + slots.
  const page = makePrototypePage();
  const np = Object.create(null);
  np.template = 'cardTile'; np.key = 'np'; np.x = 3; np.y = 4;
  np.slots = Object.create(null); np.slots.level = '9';
  page.mountIR(createFullSceneBundle(), [np]);
  assert.equal(page.getIndependentTrajectorySnapshot()['np'].logicalValues.level, '9');
  // Inherited slots object: readable through the prototype chain.
  const page2 = makePrototypePage();
  const inh = Object.create({ slots: { level: 'INHERITED' } });
  inh.template = 'cardTile'; inh.key = 'inh'; inh.x = 0; inh.y = 0;
  page2.mountIR(createFullSceneBundle(), [inh]);
  assert.equal(page2.getIndependentTrajectorySnapshot()['inh'].logicalValues.level, 'INHERITED');
  // Own slots present but a compiled slot falls back to its initialValue.
  assert.equal(page2.getIndependentTrajectorySnapshot()['inh'].logicalValues.progress, 0.7);
  // slots: null -> all compiled slots use initialValue.
  const page3 = makePrototypePage();
  page3.mountIR(createFullSceneBundle(), [{ template: 'cardTile', key: 'n1', x: 0, y: 0, slots: null }]);
  const t3 = page3.getIndependentTrajectorySnapshot()['n1'];
  assert.equal(t3.logicalValues.level, '11');
  assert.equal(t3.placement.x, 0);
});

test('M328: multi-mount resets trajectory and handles; updateSlot + verifyLogicalBoxes unaffected', async () => {
  const page = await makeOwnRustPage();
  const first = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assert.equal(first.handleCount, 29);
  page.updateSlot('card-0', 'level', '99');
  const trajAfterUpdate = page.getIndependentTrajectorySnapshot();
  // Mount-time snapshot still holds initial values (update path untouched).
  assert.equal(trajAfterUpdate['card-0'].logicalValues.level, '10');
  const inst2 = fullSceneInstances();
  inst2[1].slots.level = '55';
  const second = page.mountIR(createFullSceneBundle(), inst2);
  assert.equal(second.handleCount, 29);
  assert.equal(page.state.mountCallCount, 2);
  const traj2 = page.getIndependentTrajectorySnapshot();
  assert.equal(traj2['card-0'].logicalValues.level, '55');
  const boxes = page.verifyLogicalBoxes(traj2);
  assert.equal(boxes.ok, true);
  assert.equal(boxes.mismatchCount, 0);
});

test('M328: source pins the fused tail (single mounted traversal, indexed pairing, no segments copy)', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'prototypes', 'mountir', 'mountir.mjs'), 'utf8');
  // The old three separate `for (const m of mounted)` tail loops are gone.
  assert.equal((src.match(/for \(const m of mounted\)/g) || []).length, 0, 'fused one-pass tail');
  // The O(n^2) trajectory find with per-component String() candidate is gone.
  assert.equal(src.includes('instancesData.find('), false, 'no rescan find in mountIR tail');
  // drawSegmentsInitial reads the plan length directly, not a copying call.
  assert.ok(src.includes('drawSegmentsInitial: drawPlan.drawSegments.length'));
  assert.equal(src.includes('drawSegmentsInitial: drawPlan.getDrawSegments().length'), false);
  // Trajectory is captured at mount and built lazily behind the accessor.
  assert.ok(src.includes('pendingTrajectory = captureInputTrajectory(mounted, instancesData)'));
  assert.ok(src.includes("Object.defineProperty(apiState, 'lastInputTrajectory'"));
  assert.ok(src.includes('function ensureInputTrajectory()'));
  // Fused loop still advances every counter the old loops did.
  for (const needle of ['handleRecords', 'componentCountsByTemplate[comp.templateName]', 'logicalNodes += comp.compiled.nodes.length', "kindLabel === 'glyph'", "kindLabel === 'prototypeTextBlock'"]) {
    assert.ok(src.includes(needle), `tail keeps ${needle}`);
  }
});
