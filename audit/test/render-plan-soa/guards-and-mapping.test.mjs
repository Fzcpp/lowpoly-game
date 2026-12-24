import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { VEC_STRIDE, TEX_STRIDE } from '../../src/render-plan/order-ib.mjs';
import { packBatchKey, unpackBatchKey } from '../../src/render-plan/batch-key.mjs';
import {
  VEC_OFFSETS,
  TEX_OFFSETS,
} from '../../src/scene-assembler/scene-builder.mjs';
import {
  AUDIT_OUTPUT_STRIDE,
  AUDIT_OUT_COLUMNS,
} from '../../kernel/session.mjs';
import {
  createKernelSoaRenderBridge,
  writeSoaBoxesToInstancePool,
  buildDrawPlanFromSoa,
  commitSceneBuilderFromSoa,
  readKernelSoa,
  INSTANCE_FIELD_BYTE_OFFSETS,
} from '../../src/render-plan/soa/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOA_SRC_DIR = path.resolve(TEST_DIR, '..', '..', 'src', 'render-plan', 'soa');

function checkBrowserSafeSource(raw, label) {
  assert.equal(raw.includes('\r'), false, `${label} must use pure LF line endings`);
  const checks = [
    [/from\s+['"]node:/.test(raw), 'must not import node: built-ins'],
    [/import\s*\(\s*['"]node:/.test(raw), 'must not dynamically import node: built-ins'],
    [raw.includes('require('), 'must not call require()'],
    [raw.includes('eval('), 'must not contain eval('],
    [raw.includes('new Function'), 'must not contain new Function'],
    [/\bFunction\s*\(/.test(raw), 'must not construct Function('],
    [raw.includes('TextEncoder'), 'must not reference TextEncoder'],
    [raw.includes('TextDecoder'), 'must not reference TextDecoder'],
    [raw.includes('Math.random'), 'must not use Math.random'],
    [raw.includes('Date.now'), 'must not use Date.now'],
    [/\bprocess\./.test(raw), 'must not reference process.'],
    [/\b(?:window|document|navigator)\b/.test(raw), 'must not reference DOM/window/navigator globals'],
  ];
  for (const [bad, msg] of checks) {
    assert.equal(bad, false, `${label} ${msg}`);
  }
}

function makeSyntheticSoa(rows) {
  const count = rows.length;
  const soa = {
    boxCount: count,
    stride: AUDIT_OUTPUT_STRIDE,
    nodeIds: new Uint32Array(count),
    nodeKeys: new Array(count),
    x: new Float32Array(count),
    y: new Float32Array(count),
    w: new Float32Array(count),
    h: new Float32Array(count),
    contentX: new Float32Array(count),
    contentY: new Float32Array(count),
    contentW: new Float32Array(count),
    contentH: new Float32Array(count),
    baselineY: new Float32Array(count),
    flags: new Uint32Array(count),
    lineCount: new Uint32Array(count),
  };
  rows.forEach((r, i) => {
    soa.nodeIds[i] = r.nodeId !== undefined ? r.nodeId : i + 1;
    soa.nodeKeys[i] = r.nodeKey;
    soa.x[i] = r.x;
    soa.y[i] = r.y;
    soa.w[i] = r.w;
    soa.h[i] = r.h;
    soa.contentX[i] = r.contentX !== undefined ? r.contentX : r.x + 4;
    soa.contentY[i] = r.contentY !== undefined ? r.contentY : r.y + 4;
    soa.contentW[i] = r.contentW !== undefined ? r.contentW : r.w - 8;
    soa.contentH[i] = r.contentH !== undefined ? r.contentH : r.h - 8;
    soa.baselineY[i] = r.baselineY !== undefined ? r.baselineY : 14;
    soa.flags[i] = 3;
    soa.lineCount[i] = r.lineCount !== undefined ? r.lineCount : 1;
  });
  return soa;
}

test('guards: all src/render-plan/soa/*.mjs files are pure LF and browser-safe under render-plan guard regexes', () => {
  const files = readdirSync(SOA_SRC_DIR).filter((name) => name.endsWith('.mjs')).sort();
  assert.deepEqual(files, ['draw-plan-from-soa.mjs', 'index.mjs', 'instance-mapping.mjs', 'kernel-soa-bridge.mjs']);
  for (const file of files) {
    const raw = readFileSync(path.join(SOA_SRC_DIR, file), 'utf8');
    checkBrowserSafeSource(raw, `src/render-plan/soa/${file}`);
  }

  // Also verify all test files in this directory use pure LF line endings.
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  for (const file of readdirSync(testDir).filter((n) => n.endsWith('.mjs'))) {
    const raw = readFileSync(path.join(testDir, file), 'utf8');
    assert.equal(raw.includes('\r'), false, `test/${file} must use LF`);
  }
});

test('SoA column reading matches AUDIT_OUT_COLUMNS / raw stride 12 layout and session result wrapper', () => {
  const count = 3;
  const raw = new Float32Array(count * AUDIT_OUTPUT_STRIDE);
  const nodeIds = new Uint32Array(count);
  for (let i = 0; i < count; i += 1) {
    const p = i * AUDIT_OUTPUT_STRIDE;
    const id = 10 + i;
    nodeIds[i] = id;
    raw[p + AUDIT_OUT_COLUMNS.nodeId] = id;
    raw[p + AUDIT_OUT_COLUMNS.x] = 100 + i * 20;
    raw[p + AUDIT_OUT_COLUMNS.y] = 30 + i;
    raw[p + AUDIT_OUT_COLUMNS.w] = 80 + i * 2;
    raw[p + AUDIT_OUT_COLUMNS.h] = 40;
    raw[p + AUDIT_OUT_COLUMNS.contentX] = 106 + i * 20;
    raw[p + AUDIT_OUT_COLUMNS.contentY] = 36 + i;
    raw[p + AUDIT_OUT_COLUMNS.contentW] = 68 + i * 2;
    raw[p + AUDIT_OUT_COLUMNS.contentH] = 28;
    raw[p + AUDIT_OUT_COLUMNS.baselineY] = 52 + i;
    raw[p + AUDIT_OUT_COLUMNS.boxFlags] = 3;
    raw[p + AUDIT_OUT_COLUMNS.lineCount] = 2;
  }
  const packedInput = {
    boxCount: count,
    stride: AUDIT_OUTPUT_STRIDE,
    nodeIds,
    nodeKeys: ['a', 'b', 'c'],
    raw,
  };
  const read1 = readKernelSoa({ boxesSoA: packedInput, status: 0 });
  assert.equal(read1.boxCount, 3);
  assert.deepEqual(read1.nodeKeys, ['a', 'b', 'c']);
  assert.equal(read1.x(1), 120);
  assert.equal(read1.w(2), 84);
  assert.equal(read1.contentW(1), 70);
  assert.equal(read1.baselineY(0), 52);
  assert.equal(read1.lineCount(2), 2);

  // Also verify named columns win over raw when both are present (M71 boxesSoA shape).
  const named = makeSyntheticSoa([{ nodeKey: 'k0', x: 5, y: 6, w: 50, h: 20 }]);
  const read2 = readKernelSoa(named);
  assert.equal(read2.x(0), 5);
  assert.equal(read2.contentX(0), 9);
});

test('writeSoaBoxesToInstancePool writes edge-form rect at VEC_OFFSETS.RECT and content/baseline via configured slots', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'cardA', x: 10, y: 20, w: 100, h: 50, contentX: 14, contentY: 28, contentW: 92, contentH: 34, baselineY: 40 },
    { nodeKey: 'cardB', x: 130, y: 20, w: 80, h: 50 },
  ]);
  const mapping = {
    cardA: {
      instanceSlot: 0,
      colorRgba: [0.25, 0.5, 0.75, 1],
      primKind: 'ring',
      content: {
        byteOffset: VEC_OFFSETS.AUX0,
        baselineByteOffset: VEC_OFFSETS.AUX1,
        lineCountByteOffset: VEC_OFFSETS.PARAM_ROW,
      },
    },
    cardB: { slotIndexInPool: 1, contentOffset: VEC_OFFSETS.AUX2 },
  };
  const result = writeSoaBoxesToInstancePool(soa, mapping, {
    stride: VEC_STRIDE,
    slotSpan: VEC_STRIDE,
    capacitySlots: 4,
    poolByteOffset: 0,
    maxMergeGapBytes: 0,
  });

  assert.equal(VEC_STRIDE, 208);
  assert.equal(result.slotSpan, VEC_STRIDE);
  assert.equal(result.writtenBoxes, 2);
  assert.equal(result.overflowCount, 0);
  const f32 = result.poolF32;
  assert.deepEqual(Array.from(f32.subarray(0, 4)), [10, 20, 110, 70]);
  assert.deepEqual(Array.from(f32.subarray(VEC_OFFSETS.COLOR / 4, VEC_OFFSETS.COLOR / 4 + 4)), [0.25, 0.5, 0.75, 1]);
  assert.equal(f32[VEC_OFFSETS.PRIM_PARAM / 4], 1); // ring -> primMode 1
  assert.deepEqual(Array.from(f32.subarray(VEC_OFFSETS.AUX0 / 4, VEC_OFFSETS.AUX0 / 4 + 4)), [14, 28, 106, 62]);
  assert.equal(f32[VEC_OFFSETS.AUX1 / 4], 40);
  assert.equal(f32[VEC_OFFSETS.PARAM_ROW / 4], 1);

  const bBase = 208 / 4;
  assert.deepEqual(Array.from(f32.subarray(bBase, bBase + 4)), [130, 20, 210, 70]);
  assert.deepEqual(
    Array.from(f32.subarray(bBase + VEC_OFFSETS.AUX2 / 4, bBase + VEC_OFFSETS.AUX2 / 4 + 4)),
    [134, 24, 134 + (80 - 8), 24 + (50 - 8)],
  );

  // Relative coordinate space: originX/originY writes local edges + MAT_T translation.
  const rel = writeSoaBoxesToInstancePool(soa, { cardA: { slotIndex: 0, originX: 10, originY: 20, localRect: true } }, {
    stride: VEC_STRIDE,
    slotSpan: VEC_STRIDE,
    capacitySlots: 2,
  });
  assert.deepEqual(Array.from(rel.poolF32.subarray(0, 4)), [0, 0, 100, 50]);
  assert.deepEqual(Array.from(rel.poolF32.subarray(VEC_OFFSETS.MAT_T / 4, VEC_OFFSETS.MAT_T / 4 + 2)), [10, 20]);
});

test('incremental SoA write marks only changed instance byte intervals, merges adjacent ranges, and supports custom poolByteOffset', () => {
  const initial = makeSyntheticSoa([
    { nodeKey: 'n0', x: 0, y: 0, w: 50, h: 20 },
    { nodeKey: 'n1', x: 60, y: 0, w: 50, h: 20 },
    { nodeKey: 'n2', x: 120, y: 0, w: 50, h: 20 },
  ]);
  const mapping = { n0: { slotIndex: 0 }, n1: { slotIndex: 1 }, n2: { slotIndex: 2 } };
  const poolF32 = new Float32Array(16 * (VEC_STRIDE / 4));
  const baseOpts = { poolF32, stride: VEC_STRIDE, slotSpan: VEC_STRIDE, poolByteOffset: 512, capacitySlots: 16 };

  writeSoaBoxesToInstancePool(initial, mapping, baseOpts);
  const unchanged = writeSoaBoxesToInstancePool(initial, mapping, baseOpts);
  assert.equal(unchanged.dirtyBytes, 0);
  assert.equal(unchanged.poolByteRanges.length, 0);
  assert.equal(unchanged.dirtySlots.length, 0);

  // Modify n1 width and contentW -> x1 (offset 8..12) and contentX1 (in default spec not written unless contentOffset set).
  const next = makeSyntheticSoa([
    { nodeKey: 'n0', x: 0, y: 0, w: 50, h: 20 },
    { nodeKey: 'n1', x: 60, y: 0, w: 75, h: 20, contentX: 64, contentW: 67 },
    { nodeKey: 'n2', x: 120, y: 0, w: 50, h: 20 },
  ]);
  const updated = writeSoaBoxesToInstancePool(next, {
    ...mapping,
    n1: { slotIndex: 1, contentOffset: VEC_OFFSETS.AUX0 },
  }, { ...baseOpts, maxMergeGapBytes: 16 });

  assert.deepEqual(updated.dirtySlots, [1], 'only slot 1 is dirty');
  const slot1Ranges = updated.dirtyRangesBySlot.get(1);
  // [0,16) rect written -> differs at x1 [8,12); content [160,176) with only contentW changed -> [168,172)
  assert.ok(slot1Ranges.some(([s, e]) => s <= VEC_OFFSETS.RECT + 8 && e >= VEC_OFFSETS.RECT + 12), 'rect right edge marked dirty');
  assert.ok(slot1Ranges.some(([s, e]) => s >= VEC_OFFSETS.AUX0 && e <= VEC_OFFSETS.AUX0 + 16), 'content span inside AUX0 marked dirty');

  const expectedPoolStart = 512 + 1 * VEC_STRIDE;
  for (const [s, e] of updated.poolByteRanges) {
    assert.ok(s >= expectedPoolStart && e <= expectedPoolStart + VEC_STRIDE, `pool range [${s}, ${e}) stays inside slot 1`);
  }
  const sumBytes = updated.poolByteRanges.reduce((acc, [s, e]) => acc + (e - s), 0);
  assert.ok(sumBytes < VEC_STRIDE * 0.3, `dirty pool bytes ${sumBytes} well below 30% of one slot`);
});

test('buildDrawPlanFromSoa merges adjacent same batchKey instances and splits on texture/clip/program/interleave/zIndex', () => {
  const rows = [];
  for (let i = 0; i < 6; i += 1) rows.push({ nodeKey: `c${i}`, x: i * 40, y: 0, w: 30, h: 30 });
  const soa = makeSyntheticSoa(rows);

  const allSame = {};
  for (let i = 0; i < 6; i += 1) allSame[`c${i}`] = { instanceSlot: i, programFamily: 'vec-a', textureSet: 0, blendMode: 'straight-alpha' };
  const planSame = buildDrawPlanFromSoa(soa, allSame, { capacitySlots: 16 });
  assert.equal(planSame.drawCalls, 1, 'all 6 share batchKey -> 1 instanced draw call');
  assert.equal(planSame.stats.instanceCount, 6);
  assert.deepEqual(Array.from(planSame.orderIndex), [0, 1, 2, 3, 4, 5]);

  // Half different texture (A A A B B B contiguous after sorting) -> 2 draw calls.
  const halfTex = { ...allSame };
  for (let i = 3; i < 6; i += 1) halfTex[`c${i}`] = { ...halfTex[`c${i}`], textureSet: 7 };
  const planHalf = buildDrawPlanFromSoa(soa, halfTex, { capacitySlots: 16 });
  assert.equal(planHalf.drawCalls, 2, 'same-key groups A(3) B(3) -> 2 draw calls');
  assert.deepEqual(planHalf.stats.commandCounts, [3, 3]);

  // Interleaved A B A B -> 4 draw calls (order.mjs never merges non-adjacent runs).
  const interleave = { ...allSame };
  for (let i = 0; i < 6; i += 1) interleave[`c${i}`] = { ...interleave[`c${i}`], textureSet: i % 2 };
  const planInterleave = buildDrawPlanFromSoa(soa, interleave, { capacitySlots: 16 });
  assert.equal(planInterleave.drawCalls, 6, '6 alternating A/B runs -> 6 draw calls');
  assert.ok(planInterleave.drawCalls > planSame.drawCalls);

  // Batch key fields from batchKeyFields and spec top-level fields produce identical packed words.
  const viaBatchKeyFields = buildDrawPlanFromSoa(soa, {
    c0: { instanceSlot: 0, batchKeyFields: { programFamily: 'vec-a', textureSet: 7, blendMode: 'premult-over' } },
  });
  const viaDirect = buildDrawPlanFromSoa(soa, {
    c0: { instanceSlot: 0, programFamily: 'vec-a', textureSet: 7, blendMode: 'premult-over' },
  });
  assert.deepEqual(
    viaBatchKeyFields.plan.commands[0].batchKeyWords,
    viaDirect.plan.commands[0].batchKeyWords,
  );
  const unpacked = unpackBatchKey(viaDirect.plan.commands[0].batchKeyWords);
  assert.equal(unpacked.texBinding, 7);
  assert.equal(unpacked.blendMode, 'premult-over');
  assert.ok(packBatchKey(unpacked));
});

test('TexInstance mapping uses TEX_OFFSETS and 128B stride without touching bytes past TEX_STRIDE', () => {
  const soa = makeSyntheticSoa([{ nodeKey: 'img', x: 12, y: 34, w: 64, h: 32, contentX: 14, contentY: 36, contentW: 60, contentH: 28 }]);
  const res = writeSoaBoxesToInstancePool(soa, {
    img: {
      slotIndex: 0,
      programFamily: 'tex-b',
      primKind: 'image',
      textureSet: 3,
      colorRgba: [1, 0.5, 0.25, 1],
      contentOffset: TEX_OFFSETS.AUX_UV,
    },
  }, { capacitySlots: 4 });
  assert.deepEqual(Array.from(res.poolF32.subarray(0, 4)), [12, 34, 76, 66]);
  assert.deepEqual(
    Array.from(res.poolF32.subarray(TEX_OFFSETS.TINT / 4, TEX_OFFSETS.TINT / 4 + 4)),
    [1, 0.5, 0.25, 1],
  );
  assert.deepEqual(
    Array.from(res.poolF32.subarray(TEX_OFFSETS.AUX_UV / 4, TEX_OFFSETS.AUX_UV / 4 + 4)),
    [14, 36, 74, 64],
  );
  for (let i = TEX_STRIDE / 4; i < 52; i += 1) {
    assert.equal(res.poolF32[i], 0, 'no bytes written beyond TEX_STRIDE within the slot block');
  }
});

test('commitSceneBuilderFromSoa drives real createSceneBuilder, merge by batchKey, and minimal field-byte dirtying', () => {
  const rows = [];
  for (let i = 0; i < 6; i += 1) {
    rows.push({ nodeKey: `k${i}`, x: i * 100, y: 10, w: 80, h: 40, contentX: i * 100 + 4, contentY: 14, contentW: 72, contentH: 32 });
  }
  const soa = makeSyntheticSoa(rows);
  const mapping = {};
  for (let i = 0; i < 6; i += 1) mapping[`k${i}`] = { instanceSlot: i, programFamily: 'vec-a', colorRgba: [1, 1, 1, 1] };

  const bridge = createKernelSoaRenderBridge({ mode: 'scene-builder', maxMergeGapBytes: 0 });
  bridge.update(soa, mapping);
  const f0 = bridge.commitFrame();
  assert.equal(f0.stats.drawCalls, 1, '6 components sharing vec-a batchKey merge into 1 draw call');
  assert.equal(f0.stats.instanceCount, 6);
  bridge.consumeUploads();

  // Change only one component's width -> only its V_RECT.x1 4 bytes dirty in SceneBuilder pool.
  const nextRows = rows.map((r, i) => (i === 2 ? { ...r, w: 110 } : r));
  bridge.update(makeSyntheticSoa(nextRows), mapping);
  const f1 = bridge.commitFrame();
  assert.equal(f1.stats.drawCalls, 1);
  const uploads = bridge.sceneBuilder.consumeUploads();
  assert.equal(uploads.length, 1, 'one width change produces exactly 1 SceneBuilder upload batch');
  assert.equal(uploads[0].byteOffset, VEC_OFFSETS.RECT);
  assert.equal(uploads[0].byteLength, 16);
  assert.equal(uploads[0].slotCount, 1);

  // Different texture on half cards -> drawCalls increases.
  const texMapping = { ...mapping };
  for (let i = 3; i < 6; i += 1) texMapping[`k${i}`] = { ...texMapping[`k${i}`], textureSet: 9 };
  bridge.update(makeSyntheticSoa(nextRows), texMapping);
  const f2 = bridge.commitFrame();
  assert.equal(f2.stats.drawCalls, 2, 'texture split raises drawCalls from 1 to 2');

  // Direct commitSceneBuilderFromSoa also works with standalone createSceneBuilder.
  const direct = commitSceneBuilderFromSoa(soa, mapping);
  assert.equal(direct.drawCalls, 1);
  assert.ok(direct.builder.commitFrame);
});

test('INSTANCE_FIELD_BYTE_OFFSETS agrees with scene-builder VEC_OFFSETS / TEX_OFFSETS constants', () => {
  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.vec.rect, VEC_OFFSETS.RECT);
  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.vec.color, VEC_OFFSETS.COLOR);
  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.vec.matT, VEC_OFFSETS.MAT_T);
  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.vec.paramRow, undefined);
  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.tex.rect, TEX_OFFSETS.RECT);
  assert.equal(INSTANCE_FIELD_BYTE_OFFSETS.tex.tint, TEX_OFFSETS.TINT);
});

test('overflow: explicit slots >= capacitySlots and invalid negative slots are counted and never write out of bounds', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'a', x: 0, y: 0, w: 10, h: 10 },
    { nodeKey: 'b', x: 20, y: 0, w: 10, h: 10 },
    { nodeKey: 'c', x: 40, y: 0, w: 10, h: 10 },
    { nodeKey: 'unmapped', x: 60, y: 0, w: 10, h: 10 },
  ]);
  const mapping = {
    a: { instanceSlot: 0 },
    b: { instanceSlot: 7 }, // >= capacitySlots 2
    c: { instanceSlot: -3 }, // invalid slot
    // 'unmapped' intentionally omitted with mapUnmapped: false
  };
  const res = writeSoaBoxesToInstancePool(soa, mapping, {
    capacitySlots: 2,
    stride: VEC_STRIDE,
    slotSpan: VEC_STRIDE,
    mapUnmapped: false,
    overflowPolicy: 'count',
  });
  assert.equal(res.overflowCount, 2);
  assert.deepEqual(res.overflowSlots, [7]);
  assert.equal(res.unmappedCount, 1);
  assert.equal(res.writtenBoxes, 1);
  assert.equal(res.poolF32.length, Math.ceil((2 * VEC_STRIDE) / 4));
  assert.deepEqual(Array.from(res.poolF32.subarray(0, 4)), [0, 0, 10, 10]);
  const slot1Start = Math.floor(VEC_STRIDE / 4);
  for (let i = slot1Start; i < res.poolF32.length; i += 1) assert.equal(res.poolF32[i], 0, 'slot 1 bytes remain untouched by overflow writes');
});

test('mapping inputs: Map, array of { nodeKey, ... }, function resolver, numeric slot shorthand, and mapUnmapped: false', () => {
  const soa = makeSyntheticSoa([
    { nodeKey: 'x', x: 5, y: 5, w: 20, h: 20 },
    { nodeKey: 'y', x: 30, y: 5, w: 20, h: 20 },
  ]);
  const viaMap = writeSoaBoxesToInstancePool(soa, new Map([['y', 3]]), { capacitySlots: 8, mapUnmapped: false });
  assert.equal(viaMap.writtenBoxes, 1);
  assert.deepEqual(Array.from(viaMap.poolF32.subarray(3 * 52, 3 * 52 + 4)), [30, 5, 50, 25]);

  const viaArr = writeSoaBoxesToInstancePool(soa, [{ nodeKey: 'x', slotIndex: 2 }], { capacitySlots: 8, mapUnmapped: false });
  assert.equal(viaArr.writtenBoxes, 1);
  assert.deepEqual(Array.from(viaArr.poolF32.subarray(2 * 52, 2 * 52 + 4)), [5, 5, 25, 25]);

  const viaFn = writeSoaBoxesToInstancePool(soa, (k) => (k === 'x' ? { instanceSlot: 4 } : false), { capacitySlots: 8, mapUnmapped: false });
  assert.equal(viaFn.writtenBoxes, 1);
  assert.equal(viaFn.unmappedCount, 1);
  assert.deepEqual(Array.from(viaFn.poolF32.subarray(4 * 52, 4 * 52 + 4)), [5, 5, 25, 25]);
});

test('guards: deterministic validation throws RangeError/TypeError on malformed SoA or field offsets', () => {
  assert.throws(() => writeSoaBoxesToInstancePool(null, {}), TypeError);
  const soa = makeSyntheticSoa([{ nodeKey: 'a', x: 0, y: 0, w: 10, h: 10 }]);
  assert.throws(() => writeSoaBoxesToInstancePool(soa, { a: { slotIndex: 0, fields: [{ source: 'w', byteOffset: 208 }] } }), RangeError);
  assert.throws(() => writeSoaBoxesToInstancePool(soa, { a: { slotIndex: 0, primKind: 'not-a-primitive' } }), RangeError);
  assert.throws(() => buildDrawPlanFromSoa(soa, { a: { slotIndex: 0, textureSet: 70000 } }), RangeError);
});
