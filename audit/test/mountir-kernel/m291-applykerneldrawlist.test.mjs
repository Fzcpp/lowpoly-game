// M291: applyKernelDrawList cold-path optimization must keep the packed pool
// bytes, logical boxes, slot/count/drawItem semantics and dirty-upload ranges
// identical to the pre-optimization path. Pins: (1) scalar fast writers are
// byte-identical to the exported pack* builders across every kindLabel and to
// the original object-form writers on non-scalar shapes, (2) the flat
// per-component grouping preserves slot order even for interleaved drawItems,
// (3) the direct dirty-range scan expands differing runs to 16-byte vec4
// blocks exactly like the old mergeDirtyRanges path (grow/shrink/equal),
// (4) cold + warm mounts and repeated direct applies keep pool/box hashes and
// stay kernel-clean.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import {
  V_FLOATS,
  V_STRIDE,
  V_OFFSETS,
  packFillInstance,
  packRingInstance,
  packGradientInstance,
} from '../../prototypes/mountir/batch/instance-layout.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
}

async function makePage() {
  const page = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: syntheticProvider() });
  await page.ready;
  return page;
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function poolHash(plan) {
  const used = plan.pool.slotCount * V_STRIDE;
  return crypto.createHash('sha256').update(Buffer.from(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used)).digest('hex');
}

function boxHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(plan.getLogicalBoxes())).digest('hex');
}

const TRANS_FLOAT = V_OFFSETS.MAT_T_OPACITY_PRIM / 4;
const OPACITY_FLOAT = TRANS_FLOAT + 2;

// Post-pack writers inside applyKernelDrawList rewrite the translation floats
// (_applyComponentTranslation), the opacity float (visibility bindings) and —
// for progress fills — the rect floats. Compare the remaining floats against
// the pack* builders and pin those rewritten floats separately.
function assertPackedEquals(plan, comp, part, expected, label) {
  assert.equal(expected.length, V_FLOATS, `${label}: expected is ${V_FLOATS} floats`);
  const base = part.poolSlot * V_FLOATS;
  for (let f = 0; f < V_FLOATS; f += 1) {
    if (f >= TRANS_FLOAT && f <= TRANS_FLOAT + 3) continue;
    assert.equal(plan.pool.slotF32[base + f], expected[f], `${label}: float ${f} (slot ${part.poolSlot})`);
  }
  const tx = plan.pool.slotF32[base + TRANS_FLOAT];
  const ty = plan.pool.slotF32[base + TRANS_FLOAT + 1];
  assert.equal(tx, (comp.placement.x || 0) + (comp.placement.offsetX || 0), `${label}: tx from placement`);
  assert.equal(ty, (comp.placement.y || 0) + (comp.placement.offsetY || 0), `${label}: ty from placement`);
  assert.equal(plan.pool.slotF32[base + TRANS_FLOAT + 3], expected[TRANS_FLOAT + 3], `${label}: prim param unchanged`);
}

function assertSlotEquals(plan, slot, expected, label) {
  assert.equal(expected.length, V_FLOATS, `${label}: expected is ${V_FLOATS} floats`);
  for (let f = 0; f < V_FLOATS; f += 1) {
    assert.equal(plan.pool.slotF32[slot * V_FLOATS + f], expected[f], `${label}: float ${f} (slot ${slot})`);
  }
}

test('M291: scalar kernel writers are byte-identical to pack* across every kind', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const primOf = (slot) => {
      const base = slot * V_FLOATS;
      return plan.pool.slotF32[base + V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 3] % 256;
    };
    let checked = { fill: 0, ring: 0, gradient: 0, glyph: 0 };
    for (const comp of plan.components) {
      for (const [nodeId, parts] of comp.nodeParts) {
        for (const part of parts) {
          const node = part.node;
          const x0 = part.localRect[0];
          const y0 = part.localRect[1];
          const x1 = part.localRect[2];
          const y1 = part.localRect[3];
          const rectArg = [x0, y0, x1 - x0, y1 - y0];
          // Visibility bindings may rewrite opacity after packing; compare the
          // geometry/color/radii floats and keep opacity as the stored base.
          const baseOpacity = comp.baseOpacities[comp.poolSlots.indexOf(part.poolSlot)];
          if (part.kindLabel === 'glyph') {
            assert.equal(primOf(part.poolSlot), 5, `${comp.key}::${nodeId} glyph prim`);
            checked.glyph += 1;
            continue;
          }
          if (part.kindLabel === 'ring') {
            assertPackedEquals(plan, comp, part, packRingInstance({
              rect: rectArg, radii: node.radii, color: node.color, insets: node.insets, opacity: baseOpacity,
            }), `${comp.key}::${nodeId} ring`);
            checked.ring += 1;
          } else if (part.kindLabel === 'gradient') {
            assertPackedEquals(plan, comp, part, packGradientInstance({
              rect: rectArg, radii: node.radii, paramRow: node.gradientRow, opacity: baseOpacity, color: node.color,
            }), `${comp.key}::${nodeId} gradient`);
            checked.gradient += 1;
          } else {
            const color = part.kindLabel === 'track' ? node.trackColor
              : part.kindLabel === 'fill' ? node.fillColor
                : part.kindLabel === 'prototypeTextBlock' ? node.textColor
                  : node.color;
            const packed = packFillInstance({
              rect: rectArg, radii: node.radii, color, opacity: baseOpacity, axisAligned: false,
            });
            if (part.kindLabel === 'fill') {
              // Progress-fill rect floats are rewritten from progressValues by
              // the progress rebind; pin them against computeProgressBox-free
              // observable state instead (stored localRect equals the rect).
              const base = part.poolSlot * V_FLOATS;
              assert.deepEqual(
                [plan.pool.slotF32[base], plan.pool.slotF32[base + 1], plan.pool.slotF32[base + 2], plan.pool.slotF32[base + 3]],
                [part.localRect[0], part.localRect[1], part.localRect[2], part.localRect[3]].map((v) => Math.fround(v)),
                `${comp.key}::${nodeId} fill rect`);
              assertPackedEquals(plan, comp, part, packed, `${comp.key}::${nodeId} fill`);
            } else {
              assertPackedEquals(plan, comp, part, packed, `${comp.key}::${nodeId} ${part.kindLabel}`);
            }
            checked.fill += 1;
          }
        }
      }
    }
    assert.ok(checked.fill > 0 && checked.ring > 0 && checked.gradient > 0 && checked.glyph > 0,
      `all kinds compared: ${JSON.stringify(checked)}`);
    assert.equal(plan.pool.slotCount, 333);
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

test('M291: non-scalar shapes still route through the original writers (fallback teeth)', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const comp = plan.components.find((c) => c.key === 'hud');
    assert.ok(comp, 'hud component mounted');
    const node = comp.compiled.nodes.find((n) => n.kind === 'rect');
    assert.ok(node, 'hud has a rect node');
    // Snapshot current state so the fallback probe restores identical bytes.
    const savedNode = {
      radii: node.radii,
      color: node.color,
      insets: node.insets,
    };
    const savedSlots = comp.poolSlots.slice();
    const savedRects = comp.localRects.map((r) => r.slice());
    const savedParts = new Map(Array.from(comp.nodeParts.entries()).map(([k, v]) => [k, v.map((p) => ({ ...p }))]));
    const savedHash = poolHash(plan);
    try {
      // Array radii [4 corners] + object insets: not the scalar fast shape, so
      // applyKernelDrawList must fall back to writeRingInstanceAt/normalize*.
      node.radii = [3, [4, 5], 6, [7, 8]];
      node.insets = { left: 1, top: 2, right: 3, bottom: 4 };
      node.color = [0.11, 0.22, 0.33, 0.9];
      const rect = comp.localRects[comp.poolSlots.indexOf(savedSlots.find((s) => {
        const part = Array.from(comp.nodeParts.values()).flat().find((p) => p.poolSlot === s);
        return part && part.node === node && part.kindLabel === 'rect';
      }))];
      assert.ok(Array.isArray(rect), 'rect node local rect found');
      const items = [{
        compKey: comp.key,
        nodeId: node.id,
        node,
        kindLabel: 'ring',
        kind: 'ring',
        quadIndex: undefined,
        glyphIndex: undefined,
        active: undefined,
        localRect: rect.slice(),
        rect: rect.slice(),
        opacity: node.opacity,
        baseOpacity: node.opacity,
        kernelBox: rect.slice(),
      }];
      // Reference: the exported packer on the same non-scalar inputs.
      const expected = packRingInstance({
        rect: [rect[0], rect[1], rect[2] - rect[0], rect[3] - rect[1]],
        radii: node.radii,
        color: node.color,
        insets: node.insets,
        opacity: node.opacity,
      });
      plan.applyKernelDrawList(items, {});
      assertSlotEquals(plan, 0, expected, 'fallback ring matches packRingInstance');
      // Invalid radii on the fallback path still throws (old validation kept).
      node.radii = 'not-a-radii';
      assert.throws(() => plan.applyKernelDrawList(items, {}), TypeError, 'invalid radii still throws');
    } finally {
      node.radii = savedNode.radii;
      node.color = savedNode.color;
      node.insets = savedNode.insets;
      comp.poolSlots = savedSlots;
      comp.localRects = savedRects;
      comp.baseOpacities = comp.baseOpacities;
      comp.nodeParts = savedParts;
    }
    // Restore the real scene bytes via a full re-sync and prove identity.
    ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    assert.equal(poolHash(plan), savedHash, 'pool bytes restored after fallback probe');
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

test('M291: grouped, interleaved and reversed drawItems pack identical slots in component order', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const coldHash = poolHash(plan);
    const coldBoxHash = boxHash(plan);
    let captured = null;
    const origApply = plan.applyKernelDrawList.bind(plan);
    plan.applyKernelDrawList = (items, opts) => { captured = items; return origApply(items, opts); };
    try {
      ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    } finally {
      plan.applyKernelDrawList = origApply;
    }
    assert.ok(Array.isArray(captured) && captured.length === 333, 'captured 333 drawItems');
    assert.equal(poolHash(plan), coldHash);
    assert.equal(boxHash(plan), coldBoxHash);

    // Component-block rotation: move the first component's items to the end.
    // Grouping must still pack component-major slot order byte-identical.
    const firstKey = captured[0].compKey;
    const rotated = [...captured.filter((it) => it.compKey !== firstKey), ...captured.filter((it) => it.compKey === firstKey)];
    assert.notEqual(rotated[0].compKey, firstKey, 'rotation actually reorders components');
    plan.applyKernelDrawList(rotated, { fullUpload: true });
    assert.equal(poolHash(plan), coldHash, 'rotated items pack byte-identical pool');
    assert.equal(boxHash(plan), coldBoxHash, 'rotated items keep logical boxes');
    assert.equal(plan.pool.slotCount, 333);

    // Round-robin interleave that preserves each component's relative item
    // order (stable bucket order): grouping must restore the same packing.
    const buckets = new Map();
    for (const it of captured) {
      if (!buckets.has(it.compKey)) buckets.set(it.compKey, []);
      buckets.get(it.compKey).push(it);
    }
    const bucketLists = [...buckets.values()];
    const interleaved = [];
    for (let round = 0; ; round += 1) {
      let added = false;
      for (const list of bucketLists) {
        if (round < list.length) { interleaved.push(list[round]); added = true; }
      }
      if (!added) break;
    }
    assert.equal(interleaved.length, captured.length);
    assert.notEqual(interleaved[1].compKey, captured[1].compKey, 'interleave actually mixes components');
    plan.applyKernelDrawList(interleaved, { fullUpload: true });
    assert.equal(poolHash(plan), coldHash, 'interleaved items pack byte-identical pool');
    assert.equal(boxHash(plan), coldBoxHash, 'interleaved items keep logical boxes');

    // Warm mounts stay byte-identical and kernel-clean.
    const bundle = createFullSceneBundle();
    const instances = fullSceneInstances();
    for (let i = 0; i < 2; i += 1) {
      page.mountIR(bundle, instances);
      assert.equal(poolHash(plan), coldHash, `warm mount ${i} pool bytes identical`);
      assert.equal(boxHash(plan), coldBoxHash, `warm mount ${i} boxes identical`);
      assert.equal(ctrl.computeKernelBoxReport().ok, true, `warm mount ${i} kernel-clean`);
    }
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

function expandedDirtyRanges(plan) {
  // Expand the queued dirty byte ranges to the set of vec4 block starts, for
  // comparison against an independently computed differing-run expansion.
  const blocks = new Set();
  for (let i = 0; i < plan.dirtyCount; i += 1) {
    const start = plan.dirtyOffsets[i];
    const end = start + plan.dirtyLengths[i];
    for (let b = start; b < end; b += 16) blocks.add(b);
  }
  return blocks;
}

function expectedDirtyBlocks(prevF32, nextF32, oldSlotCount, newSlotCount) {
  // Independent re-implementation of the old scan: differing floats form runs,
  // each run expands to [floor(a/4)*16, ceil(b/4)*16), floats at/past the new
  // count always differ, floats past the old count compare against 0.
  const oldFloats = oldSlotCount * V_FLOATS;
  const newFloats = newSlotCount * V_FLOATS;
  const scanLimit = Math.max(oldSlotCount, newSlotCount) * V_FLOATS;
  const differs = (i) => {
    if (i >= newFloats) return true;
    const prev = i < oldFloats ? prevF32[i] : 0;
    return !Object.is(prev, nextF32[i]);
  };
  const blocks = new Set();
  let runStart = -1;
  for (let i = 0; i <= scanLimit; i += 1) {
    const d = i < scanLimit && differs(i);
    if (d && runStart < 0) runStart = i;
    if (!d && runStart >= 0) {
      const byteStart = Math.floor(runStart / 4) * 16;
      const byteEnd = Math.ceil(i / 4) * 16;
      for (let b = byteStart; b < byteEnd; b += 16) blocks.add(b);
      runStart = -1;
    }
  }
  return blocks;
}

test('M291: dirty-range expansion matches the old scan on grow, shrink and equal re-applies', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    let captured = null;
    const origApply = plan.applyKernelDrawList.bind(plan);
    plan.applyKernelDrawList = (items, opts) => { captured = items; return origApply(items, opts); };
    try {
      ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    } finally {
      plan.applyKernelDrawList = origApply;
    }
    assert.ok(Array.isArray(captured) && captured.length === 333);

    const checkApply = (items, label) => {
      const prevF32 = plan.pool.slotF32.slice();
      const prevCount = plan.pool.slotCount;
      plan.applyKernelDrawList(items, {});
      const actual = expandedDirtyRanges(plan);
      const expected = expectedDirtyBlocks(prevF32, plan.pool.slotF32, prevCount, plan.pool.slotCount);
      assert.deepEqual([...actual].sort((a, b) => a - b), [...expected].sort((a, b) => a - b), `${label}: dirty vec4 blocks equal`);
      return plan.pool.slotCount;
    };

    // Equal-size re-apply (identical items): previous pool equals next pool,
    // so the expected dirty set is empty.
    const countAfterEqual = checkApply(captured, 'equal re-apply');
    assert.equal(countAfterEqual, 333);
    assert.equal(plan.dirtyCount, 0, 'identical re-apply queues no dirty ranges');

    // Grow: shift every rect by a tiny epsilon so many floats differ, and add
    // one extra glyph item to a text node (slot count grows by 1).
    const grown = captured.map((it) => ({
      ...it,
      localRect: [it.localRect[0] + 0.5, it.localRect[1], it.localRect[2] + 0.5, it.localRect[3]],
    }));
    const extraItem = { ...grown[0], localRect: grown[0].localRect.slice() };
    const grownCount = checkApply([...grown, extraItem], 'grow re-apply');
    assert.equal(grownCount, 334);
    assert.ok(plan.dirtyCount > 0, 'grown re-apply queues dirty ranges past the old count');

    // Shrink: drop the last component's items entirely (count from `grown`,
    // which carries the extra appended item under the first component).
    const lastCompKey = captured[captured.length - 1].compKey;
    const shrunk = grown.filter((it) => it.compKey !== lastCompKey);
    const shrunkCount = checkApply(shrunk, 'shrink re-apply');
    const dropped = grown.filter((it) => it.compKey === lastCompKey).length;
    // `grown` dropped the extra appended item (it belongs to the first
    // component, not the dropped last one), so the previous count is 334
    // but the shrunk list holds 333 - dropped items.
    assert.equal(shrunkCount, 333 - dropped);
    // The shrunk tail (floats at/past the new count) must be fully dirty:
    // every vec4 block from the new count onward is queued, merged or not.
    const tailBlocks = expandedDirtyRanges(plan);
    const firstTailByte = shrunkCount * V_STRIDE;
    for (let b = firstTailByte; b < 334 * V_STRIDE; b += 16) {
      assert.ok(tailBlocks.has(b), `shrunk tail block ${b} queued dirty`);
    }
    // flushUploads coalesces the queued tail into the expected ranges.
    const ranges = plan.flushUploads();
    assert.ok(ranges.length >= 1, 'flush returns ranges after shrink');
    const covered = ranges.reduce((n, r) => n + r.byteLength, 0);
    assert.ok(covered >= (333 - shrunkCount) * V_STRIDE, 'flush covers the shrunk tail bytes');
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});
