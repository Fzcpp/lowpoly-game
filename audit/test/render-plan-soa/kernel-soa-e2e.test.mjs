import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_STATUS_OK,
  AUDIT_OUTPUT_STRIDE,
  AUDIT_OUT_COLUMNS,
  createAuditKernelSession,
} from '../../kernel/session.mjs';
import { VEC_STRIDE } from '../../src/render-plan/order-ib.mjs';
import { VEC_OFFSETS, createSceneBuilder } from '../../src/scene-assembler/scene-builder.mjs';
import { createInstanceBufferUploader } from '../../src/gpu-uploader/index.mjs';
import { mergeByteRanges } from '../../src/scene-assembler/dirty-upload.mjs';
import {
  createKernelSoaRenderBridge,
  buildDrawPlanFromSoa,
  writeSoaBoxesToInstancePool,
  buildPackedUploadsFromSoa,
  buildPackedSubmissionsForPlan,
} from '../../src/render-plan/soa/index.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

let cachedWasmBytes = null;
function wasmBytes() {
  if (!cachedWasmBytes) cachedWasmBytes = readFileSync(WASM_PATH);
  return cachedWasmBytes;
}

// Deterministic PRNG for reproducible 30-round layout fuzz (pure test code).
function createLcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// Recording mock WebGL2 with exact buffer backing stores and explicit byte-interval logging.
function createRecordingMockGL() {
  const ARRAY_BUFFER = 0x8892;
  const ELEMENT_ARRAY_BUFFER = 0x8893;
  const buffers = new Map();
  const bound = new Map();
  let nextId = 1;
  const calls = [];
  const subDataEvents = [];

  const slotName = (target) => (target === ELEMENT_ARRAY_BUFFER ? 'element' : `buffer:${target}`);

  const gl = {
    ARRAY_BUFFER,
    ELEMENT_ARRAY_BUFFER,
    DYNAMIC_DRAW: 0x88E8,
    STATIC_DRAW: 0x88E4,
    calls,
    subDataEvents,
    createBuffer() {
      const buf = { id: nextId++, gpuBytes: new Uint8Array(0) };
      buffers.set(buf.id, buf);
      calls.push({ method: 'createBuffer', target: null });
      return buf;
    },
    bindBuffer(target, buf) {
      bound.set(slotName(target), buf);
      calls.push({ method: 'bindBuffer', target, bufferId: buf ? buf.id : null });
    },
    bufferData(target, dataOrSize) {
      const buf = bound.get(slotName(target));
      assert.ok(buf, 'bufferData requires a bound buffer');
      const bytes = typeof dataOrSize === 'number'
        ? new Uint8Array(dataOrSize)
        : (dataOrSize instanceof Uint8Array
          ? dataOrSize
          : new Uint8Array(dataOrSize.buffer, dataOrSize.byteOffset, dataOrSize.byteLength));
      buf.gpuBytes = new Uint8Array(bytes);
      calls.push({ method: 'bufferData', target, byteLength: bytes.byteLength, bufferId: buf.id });
    },
    bufferSubData(target, dstByteOffset, data, srcOffset, length) {
      const buf = bound.get(slotName(target));
      assert.ok(buf, 'bufferSubData requires a bound buffer');
      let view;
      if (typeof data === 'number') {
        view = new Uint8Array(data);
      } else if (ArrayBuffer.isView(data)) {
        const bpe = data.BYTES_PER_ELEMENT || 1;
        const start = data.byteOffset + (srcOffset || 0) * bpe;
        const byteLength = length !== undefined ? length * bpe : data.byteLength - (srcOffset || 0) * bpe;
        view = new Uint8Array(data.buffer, start, byteLength);
      } else {
        view = new Uint8Array(data, srcOffset || 0, length);
      }
      assert.ok(dstByteOffset >= 0 && dstByteOffset + view.byteLength <= buf.gpuBytes.byteLength,
        `bufferSubData [${dstByteOffset}, ${dstByteOffset + view.byteLength}) exceeds buffer size ${buf.gpuBytes.byteLength}`);
      buf.gpuBytes.set(view, dstByteOffset);
      calls.push({ method: 'bufferSubData', target, byteOffset: dstByteOffset, byteLength: view.byteLength, bufferId: buf.id });
      subDataEvents.push({ target, byteOffset: dstByteOffset, byteEnd: dstByteOffset + view.byteLength, byteLength: view.byteLength, buffer: buf });
    },
  };
  return gl;
}

function cardStyle(widthPx, extra = {}) {
  return {
    display: 'block',
    boxSizing: 'border-box',
    justifySelf: 'start',
    alignSelf: 'start',
    width: `${widthPx}px`,
    height: '80px',
    padding: '6px',
    ...extra,
  };
}

function makeHudCardsDescriptor() {
  const tracks = '140px 140px 140px 140px 140px';
  return {
    viewport: { width: 800, height: 600, dpr: 1 },
    nodes: [
      { key: 'app', tag: 'div', style: { display: 'block', boxSizing: 'border-box', width: '800px', height: '600px' } },
      { key: 'hud', parentKey: 'app', tag: 'div', style: { display: 'block', boxSizing: 'border-box', width: '760px', height: '48px', padding: '8px' } },
      {
        key: 'grid',
        parentKey: 'app',
        tag: 'div',
        style: { display: 'grid', boxSizing: 'border-box', width: '760px', gridTemplateColumns: tracks, rowGap: '16px', columnGap: '16px' },
      },
      ...[0, 1, 2, 3, 4].map((i) => ({
        key: `card${i}`,
        parentKey: 'grid',
        tag: 'div',
        style: cardStyle(120),
      })),
    ],
  };
}

// Mappings only for the 5 cards + HUD (6 instances out of the kernel's 8 boxes).
const SIX_BOX_MAPPING = {
  hud: { instanceSlot: 0, programFamily: 'vec-a', textureSet: 0, colorRgba: [0.2, 0.3, 0.5, 1], contentOffset: VEC_OFFSETS.AUX0 },
  card0: { instanceSlot: 1, programFamily: 'vec-a', textureSet: 0, colorRgba: [0.8, 0.2, 0.2, 1], contentOffset: VEC_OFFSETS.AUX0 },
  card1: { instanceSlot: 2, programFamily: 'vec-a', textureSet: 0, colorRgba: [0.2, 0.8, 0.2, 1], contentOffset: VEC_OFFSETS.AUX0 },
  card2: { instanceSlot: 3, programFamily: 'vec-a', textureSet: 0, colorRgba: [0.2, 0.2, 0.8, 1], contentOffset: VEC_OFFSETS.AUX0 },
  card3: { instanceSlot: 4, programFamily: 'vec-a', textureSet: 0, colorRgba: [0.8, 0.8, 0.2, 1], contentOffset: VEC_OFFSETS.AUX0 },
  card4: { instanceSlot: 5, programFamily: 'vec-a', textureSet: 0, colorRgba: [0.7, 0.3, 0.9, 1], contentOffset: VEC_OFFSETS.AUX0 },
};

function assertSoaMatchesGpuPool(soaInput, poolF32, slotSpan, mapping, keysToCheck) {
  const s = soaInput.boxesSoA || soaInput;
  for (const key of keysToCheck) {
    const i = s.nodeKeys.indexOf(key);
    assert.ok(i >= 0, `expected nodeKey ${key} in kernel SoA`);
    const slot = mapping[key].instanceSlot;
    const baseFloat = (slot * slotSpan) / 4;
    const x0 = poolF32[baseFloat + VEC_OFFSETS.RECT / 4];
    const y0 = poolF32[baseFloat + (VEC_OFFSETS.RECT + 4) / 4];
    const x1 = poolF32[baseFloat + (VEC_OFFSETS.RECT + 8) / 4];
    const y1 = poolF32[baseFloat + (VEC_OFFSETS.RECT + 12) / 4];
    assert.ok(Math.abs(x0 - s.x[i]) < 1e-5, `${key} rect x0 ${x0} vs kernel x ${s.x[i]}`);
    assert.ok(Math.abs(y0 - s.y[i]) < 1e-5, `${key} rect y0 ${y0} vs kernel y ${s.y[i]}`);
    assert.ok(Math.abs(x1 - (s.x[i] + s.w[i])) < 1e-5, `${key} rect x1 ${x1} vs kernel x+w ${s.x[i] + s.w[i]}`);
    assert.ok(Math.abs(y1 - (s.y[i] + s.h[i])) < 1e-5, `${key} rect y1 ${y1} vs kernel y+h ${s.y[i] + s.h[i]}`);
  }
}

function readGpuRectEdges(gpuBytes, slot, slotSpan) {
  const view = new DataView(gpuBytes.buffer, gpuBytes.byteOffset + slot * slotSpan, 16);
  return [view.getFloat32(0, true), view.getFloat32(4, true), view.getFloat32(8, true), view.getFloat32(12, true)];
}

test('kernel e2e ③a: M71 session mountTree + updateDelta 5 cards + HUD -> bridge dirty bytes << 25% pool, sibling 0 dirty, mock GL bufferSubData exact match', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('hud-cards', makeHudCardsDescriptor());
  assert.equal(mount.status, AUDIT_STATUS_OK);
  assert.equal(mount.boxesSoA.stride, AUDIT_OUTPUT_STRIDE);
  assert.equal(mount.boxCount, 8);
  assert.equal(mount.boxesSoA.nodeKeys.length, 8);

  const poolSlotCapacity = 32;
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({
    gl,
    capacitySlots: poolSlotCapacity,
    stride: VEC_STRIDE,
    slotSpan: VEC_STRIDE,
    mergeGapBytes: 0,
    uploaderMergeGapBytes: 0,
  });

  // Initial frame upload (full pool initialization once).
  bridge.update(mount.boxesSoA, SIX_BOX_MAPPING);
  bridge.markAllDirty();
  const initialSync = bridge.syncGpu({ boxesSoA: mount.boxesSoA, mapping: SIX_BOX_MAPPING });
  assert.ok(initialSync.bufferSubDataCalls >= 1, 'initial sync issues bufferSubData');

  const instanceBuffer = bridge.uploader.buffer;
  const poolByteLength = poolSlotCapacity * VEC_STRIDE;
  assert.equal(instanceBuffer.gpuBytes.byteLength, poolByteLength);

  // GPU backing-store snapshot before delta.
  const gpuBefore = new Uint8Array(instanceBuffer.gpuBytes);
  gl.subDataEvents.length = 0;

  // 1) Update card2 width 120 -> 135 via kernel updateDelta.
  const delta1 = session.updateDelta('hud-cards', { nodes: [{ key: 'card2', style: cardStyle(135) }] });
  assert.equal(delta1.status, AUDIT_STATUS_OK);
  assert.equal(delta1.kind, 'delta');
  assert.equal(session.stats.deltaCount, 1, 'confirm real L1 delta ran rather than a full re-mount');

  const write1 = bridge.update(delta1.boxesSoA, SIX_BOX_MAPPING);
  // Only card2 (slot 3) has changed fields: rect x1 at [8,12) and content x1 at AUX0+8.
  assert.deepEqual(write1.dirtySlots, [3], 'only card2 slot is dirty; hud and cards 0,1,3,4 have 0 dirty bytes');
  assert.equal(write1.dirtyRangesBySlot.has(0), false);
  for (const other of [1, 2, 4, 5]) {
    assert.equal(write1.dirtyRangesBySlot.has(other), false, `sibling slot ${other} has 0 dirty bytes`);
  }
  assert.deepEqual(write1.dirtyRangesBySlot.get(3), [
    [VEC_OFFSETS.RECT + 8, VEC_OFFSETS.RECT + 12],
    [VEC_OFFSETS.AUX0 + 8, VEC_OFFSETS.AUX0 + 12],
  ]);

  const bridgeDirtyBytes = write1.dirtyBytes;
  const frame1 = bridge.commitFrame({ viewport: [0, 0, 800, 600] });
  assert.equal(frame1.stats.drawCalls, 1, 'all 6 draw items share batchKey and merge into 1 instanced draw call');
  assert.equal(frame1.stats.instanceCount, 6);

  const sync1 = bridge.syncGpu({ mapping: SIX_BOX_MAPPING });
  assert.equal(sync1.bridgeDirtyBytes, bridgeDirtyBytes);
  assert.equal(sync1.uploadBytes, bridgeDirtyBytes, 'bufferSubData total bytes == bridge dirty bytes');
  assert.equal(sync1.fullUploads, 0);

  const instanceSubCalls = gl.subDataEvents.filter((ev) => ev.buffer === instanceBuffer && ev.target === gl.ARRAY_BUFFER);
  const glSubBytes = instanceSubCalls.reduce((acc, ev) => acc + ev.byteLength, 0);
  assert.equal(glSubBytes, bridgeDirtyBytes, 'mock gl.bufferSubData instance bytes == bridge dirty byte count');
  assert.ok(glSubBytes < poolByteLength * 0.25, `${glSubBytes}B uploaded must be <25% of pool ${poolByteLength}B`);
  assert.ok(bridgeDirtyBytes <= 64, `field-granularity dirty bytes (${bridgeDirtyBytes}B) is a tiny fraction of a 208B slot`);

  // Upload intervals contain only changed bytes: compare gpuBefore vs bridge pool after update byte-by-byte.
  const expectedChangedIntervals = [];
  for (let i = 0; i < poolByteLength; i += 4) {
    let wordDiffers = false;
    for (let b = 0; b < 4; b += 1) {
      if (bridge.poolBytes[i + b] !== gpuBefore[i + b]) wordDiffers = true;
    }
    if (wordDiffers) expectedChangedIntervals.push([i, i + 4]);
  }
  const mergedExpected = mergeByteRanges(expectedChangedIntervals, 0);
  assert.deepEqual(sync1.ranges, mergedExpected, 'bridge uploaded exactly the byte ranges that changed in the pool');
  assert.equal(instanceBuffer.gpuBytes.length, poolByteLength);
  assert.deepEqual(Buffer.from(instanceBuffer.gpuBytes), Buffer.from(bridge.poolBytes), 'GPU backing store bytes equal bridge pool bytes after upload');

  // GPU backing store rect matches kernel SoA for all 6 mapped instances.
  const gpuPoolF32 = new Float32Array(instanceBuffer.gpuBytes.buffer, instanceBuffer.gpuBytes.byteOffset, poolByteLength / 4);
  assertSoaMatchesGpuPool(delta1, gpuPoolF32, VEC_STRIDE, SIX_BOX_MAPPING, Object.keys(SIX_BOX_MAPPING));

  // 2) Negative control: change an unmapped node (app container padding / unrelated size) or map 'decor' on a separate node
  // Here change unmapped node 'app' style that doesn't affect grid children geometry:
  const deltaUnrelated = session.updateDelta('hud-cards', {
    nodes: [{ key: 'app', style: { display: 'block', boxSizing: 'border-box', width: '800px', height: '620px' } }],
  });
  const writeUnrelated = bridge.update(deltaUnrelated.boxesSoA, SIX_BOX_MAPPING);
  assert.equal(writeUnrelated.dirtyBytes, 0, 'kernel change on unmapped/unrelated node marks 0 dirty bytes in mapped instances');
  const syncUnrelated = bridge.syncGpu({ boxesSoA: deltaUnrelated.boxesSoA, mapping: SIX_BOX_MAPPING });
  assert.equal(syncUnrelated.bufferSubDataCalls, 0, 'zero dirty bytes -> zero instance bufferSubData calls');
  assert.equal(syncUnrelated.uploadBytes, 0);

  // 3) Second negative control vs whole-pool upload: full pool would be 6656B; our single-card L1 delta uploaded only 8B.
  assert.ok(glSubBytes * 100 < poolByteLength, `L1 upload (${glSubBytes}B) is <1% of full pool (${poolByteLength}B)`);

  session.disposeAll();
});

test('kernel e2e ③a-content+order: absolute position move marks only position bytes and orderIndex upload uses order IB diff', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('pos-test', {
    viewport: { width: 800, height: 600, dpr: 1 },
    nodes: [
      { key: 'root', tag: 'div', style: { position: 'relative', display: 'block', boxSizing: 'border-box', width: '800px', height: '600px' } },
      { key: 'a', parentKey: 'root', tag: 'div', style: { position: 'absolute', left: '40px', top: '50px', boxSizing: 'border-box', width: '100px', height: '60px' } },
      { key: 'b', parentKey: 'root', tag: 'div', style: { position: 'absolute', left: '200px', top: '50px', boxSizing: 'border-box', width: '100px', height: '60px' } },
    ],
  });
  const mapping = {
    a: { instanceSlot: 0, positioned: true, zIndex: 1 },
    b: { instanceSlot: 1, positioned: true, zIndex: 2 },
  };
  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({ gl, capacitySlots: 8, slotSpan: VEC_STRIDE, stride: VEC_STRIDE, mergeGapBytes: 0 });
  bridge.update(mount.boxesSoA, mapping);
  bridge.markAllDirty();
  bridge.syncGpu({ boxesSoA: mount.boxesSoA, mapping });
  gl.subDataEvents.length = 0;

  // Move 'a' left 40 -> 55, top stays 50: only rect [0,4) and [8,12) change -> merged into [0,12) (gap 0 between [0,4) and [8,12)? [0,4) and [8,12) have gap 4 -> with mergeGap 0 separate 2 x 4B).
  const moved = session.updateDelta('pos-test', {
    nodes: [{ key: 'a', style: { position: 'absolute', left: '55px', top: '50px', boxSizing: 'border-box', width: '100px', height: '60px' } }],
  });
  bridge.update(moved.boxesSoA, mapping);
  const dirtyA = bridge.getDirtyByteRanges({ mergeGapBytes: 0 });
  assert.deepEqual(Array.from(dirtyA.dirtyRangesBySlot.keys()), [0], 'only slot a (0) dirty, slot b (1) clean');
  assert.deepEqual(dirtyA.dirtyRangesBySlot.get(0), [[0, 4], [8, 12]], 'only x0 and x1 4-byte floats dirty, y0/y1/width unchanged');

  const syncA = bridge.syncGpu({ mapping });
  assert.equal(syncA.uploadBytes, 8, 'moving one box horizontally uploads only 8 bytes');
  const fA = readGpuRectEdges(bridge.uploader.buffer.gpuBytes, 0, VEC_STRIDE);
  const fB = readGpuRectEdges(bridge.uploader.buffer.gpuBytes, 1, VEC_STRIDE);
  assert.deepEqual(fA, [55, 50, 155, 110]);
  assert.deepEqual(fB, [200, 50, 300, 110]);

  // Swap zIndex order in draw plan -> orderIndex changes -> uploaded to ELEMENT_ARRAY_BUFFER via diffOrderIndex.
  mapping.a.zIndex = 5;
  const planBefore = buildDrawPlanFromSoa(moved.boxesSoA, { a: { instanceSlot: 0, positioned: true, zIndex: 1 }, b: { instanceSlot: 1, positioned: true, zIndex: 2 } }, { capacitySlots: 8 });
  const planAfter = buildDrawPlanFromSoa(moved.boxesSoA, mapping, { capacitySlots: 8 });
  assert.deepEqual(Array.from(planBefore.orderIndex), [0, 1]);
  assert.deepEqual(Array.from(planAfter.orderIndex), [1, 0]);
  const ibUploadResult = bridge.uploader.setOrderIndex(planAfter.orderIndex, undefined);
  assert.ok(ibUploadResult.calls >= 1);
  assert.ok(ibUploadResult.bytesUploaded <= planAfter.orderIndex.byteLength);
  assert.deepEqual(
    Array.from(new Uint32Array(bridge.uploader.orderBuffer.gpuBytes.buffer, 0, planAfter.orderIndex.length)),
    [1, 0],
  );

  // buildPackedSubmissionsForPlan also maps instance-relative dirty spans into packed GPU byte offsets.
  const packedSubs = buildPackedSubmissionsForPlan(planAfter.plan, new Map([[0, [[0, 16]]]]), { slotSpan: VEC_STRIDE, stride: VEC_STRIDE });
  assert.equal(packedSubs.length, 1);
  assert.equal(packedSubs[0].byteLength, 16);

  session.disposeAll();
});

test('kernel e2e ③b: 30 deterministic random layout changes match kernel SoA in instance pool & GPU backing store; batch drawCalls positive/negative controls', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('fuzz', makeHudCardsDescriptor());
  assert.equal(mount.status, AUDIT_STATUS_OK);

  const mapping = {};
  for (let i = 0; i < 5; i += 1) mapping[`card${i}`] = { instanceSlot: i + 1, textureSet: 0 };
  mapping.hud = { instanceSlot: 0, textureSet: 0 };

  const gl = createRecordingMockGL();
  const bridge = createKernelSoaRenderBridge({
    gl,
    capacitySlots: 16,
    slotSpan: VEC_STRIDE,
    stride: VEC_STRIDE,
    mergeGapBytes: 0,
  });
  bridge.update(mount.boxesSoA, mapping);
  bridge.markAllDirty();
  bridge.syncGpu({ boxesSoA: mount.boxesSoA, mapping });

  const rand = createLcg(0x20261224);
  const cardWidths = [120, 120, 120, 120, 120];
  const tracksPx = [140, 140, 140, 140, 140];
  let columnGapPx = 16;
  let maxRoundDirtyBytes = 0;

  for (let round = 0; round < 30; round += 1) {
    const cardIdx = Math.floor(rand() * 5);
    const nextW = 60 + Math.floor(rand() * 70); // 60..129 keeps inside 140px track
    cardWidths[cardIdx] = nextW;
    if (rand() > 0.7) {
      tracksPx[cardIdx] = 130 + Math.floor(rand() * 30);
    }
    if (round % 5 === 4) {
      columnGapPx = 8 + Math.floor(rand() * 20); // vary columnGap on every 5th round
    }
    const permuteOrder = round % 6 === 5;
    const gridTemplateColumns = tracksPx.map((t) => `${t}px`).join(' ');
    const nodesPatch = [
      {
        key: 'grid',
        style: { display: 'grid', boxSizing: 'border-box', width: '760px', gridTemplateColumns, rowGap: '16px', columnGap: `${columnGapPx}px` },
      },
      ...cardWidths.map((w, i) => {
        const node = { key: `card${i}`, style: cardStyle(w) };
        if (permuteOrder) node.order = (5 - i) % 5; // reverse sibling visual order on every 6th round
        return node;
      }),
    ];

    const res = session.updateDelta('fuzz', { nodes: nodesPatch });
    assert.equal(res.status, AUDIT_STATUS_OK);

    bridge.update(res.boxesSoA, mapping);
    const pending = bridge.getDirtyByteRanges({ mergeGapBytes: 0 });
    const expectedDirtyBytes = pending.poolByteRanges.reduce((acc, [s, e]) => acc + (e - s), 0);
    if (expectedDirtyBytes > maxRoundDirtyBytes) maxRoundDirtyBytes = expectedDirtyBytes;

    const planRes = bridge.buildDrawPlan(res.boxesSoA, mapping, { capacitySlots: 16 });
    assert.equal(planRes.drawCalls, 1, `round ${round}: same batchKey merges to 1 draw call`);
    assert.equal(planRes.stats.instanceCount, 6);
    assert.ok(planRes.orderIndex.length === 6);

    const sync = bridge.syncGpu({ mapping, planResult: planRes });
    assert.equal(sync.uploadBytes, expectedDirtyBytes, `round ${round}: GPU bufferSubData bytes equal bridge dirty span bytes`);

    const gpuBytes = bridge.uploader.buffer.gpuBytes;
    const gpuF32 = new Float32Array(gpuBytes.buffer, gpuBytes.byteOffset, gpuBytes.byteLength / 4);
    assertSoaMatchesGpuPool(res, gpuF32, VEC_STRIDE, mapping, ['card0', 'card1', 'card2', 'card3', 'card4', 'hud']);
    // Also verify instance pool rect directly (bridge.poolF32) matches kernel SoA.
    assertSoaMatchesGpuPool(res, bridge.poolF32, VEC_STRIDE, mapping, ['card0', 'card1', 'card2', 'card3', 'card4', 'hud']);
    assert.deepEqual(Buffer.from(gpuBytes.subarray(0, bridge.poolBytes.byteLength)), Buffer.from(bridge.poolBytes));

    if (permuteOrder) {
      // Draw order reflects sibling z/order changes without corrupting fixed slot identity.
      assert.equal(planRes.orderIndex.length, 6);
      assert.ok(planRes.orderIndex.every((slot) => Number.isInteger(slot) && slot >= 0 && slot < 6));
    }

    // Negative control on batching in this round: give 2 cards a different texture -> drawCalls increases.
    const altMapping = { ...mapping };
    altMapping.card0 = { ...mapping.card0, textureSet: 5 };
    altMapping.card2 = { ...mapping.card2, textureSet: 5 };
    const altPlan = buildDrawPlanFromSoa(res.boxesSoA, altMapping, { capacitySlots: 16 });
    assert.ok(altPlan.drawCalls > planRes.drawCalls, `round ${round}: differing texture keys must increase drawCalls (${altPlan.drawCalls} > ${planRes.drawCalls})`);
  }

  // Explicit half-different-texture negative control: 5 cards (3 texture 0, 2 texture 1) + HUD texture 0 -> A,B,A,A,A or A,B,A runs depending on order.
  const halfDifferent = {
    ...mapping,
    card1: { instanceSlot: 2, textureSet: 99 },
    card3: { instanceSlot: 4, textureSet: 99 },
  };
  const baseDrawCalls = buildDrawPlanFromSoa(mount.boxesSoA, mapping, { capacitySlots: 16 }).drawCalls;
  const altDrawCalls = buildDrawPlanFromSoa(mount.boxesSoA, halfDifferent, { capacitySlots: 16 }).drawCalls;
  assert.equal(baseDrawCalls, 1);
  assert.ok(altDrawCalls >= 3, `half cards with different texture must increase drawCalls (got ${altDrawCalls} vs ${baseDrawCalls})`);

  session.disposeAll();
});

test('kernel e2e ③c: unmapped new kernel boxes and pool capacity overflow never corrupt TypedArray; explicit grow policy works', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('grow', makeHudCardsDescriptor());
  assert.equal(mount.status, AUDIT_STATUS_OK);

  // Initial mapping covers only hud + 3 cards (slots 0..3); card3/card4 intentionally unmapped.
  const partialMapping = {
    hud: { instanceSlot: 0 },
    card0: { instanceSlot: 1 },
    card1: { instanceSlot: 2 },
    card2: { instanceSlot: 3 },
  };

  const bridge = createKernelSoaRenderBridge({
    capacitySlots: 4,
    slotSpan: VEC_STRIDE,
    stride: VEC_STRIDE,
    overflowPolicy: 'count',
    mergeGapBytes: 0,
  });
  bridge.update(mount.boxesSoA, partialMapping);
  assert.equal(bridge.poolF32.length, 4 * (VEC_STRIDE / 4));
  // 8 kernel boxes (app, hud, grid, 5 cards) minus 4 mapped keys = 4 unmapped boxes skipped cleanly.
  assert.equal(bridge.lastWrite.overflowCount, 0);
  assert.equal(bridge.lastWrite.unmappedCount, 4);

  // Insert two brand-new nodes into the grid via kernel delta. Map them to explicit slots 10 and 11 (>= capacity 4).
  const inserted = session.updateDelta('grow', {
    ops: [
      { op: 'insertNode', key: 'extra0', parentKey: 'grid', order: 5, style: cardStyle(90) },
      { op: 'insertNode', key: 'extra1', parentKey: 'grid', order: 6, style: cardStyle(70) },
    ],
  });
  assert.equal(inserted.status, AUDIT_STATUS_OK);
  assert.ok(inserted.boxesSoA.nodeKeys.includes('extra0'));
  assert.ok(inserted.boxesSoA.nodeKeys.includes('extra1'));

  const expandedMapping = {
    ...partialMapping,
    extra0: { instanceSlot: 10 },
    extra1: { instanceSlot: 11 },
  };

  // Policy 'count': returns overflowCount=2, pool array unchanged size and existing slots intact.
  const beforePoolSnapshot = bridge.poolF32.slice();
  bridge.update(inserted.boxesSoA, expandedMapping);
  assert.equal(bridge.lastWrite.overflowCount, 2);
  assert.deepEqual(bridge.lastWrite.overflowSlots, [10, 11]);
  assert.equal(bridge.poolF32.length, 4 * (VEC_STRIDE / 4), 'pool TypedArray did not grow or overflow');
  assert.deepEqual(bridge.poolF32, beforePoolSnapshot, 'existing slots completely untouched when overflowing boxes are skipped');

  // Policy 'grow': pre-expands pool TypedArray (and gpu-uploader when attached) cleanly.
  bridge.overflowPolicy = 'grow';
  bridge.update(inserted.boxesSoA, expandedMapping);
  assert.equal(bridge.lastWrite.overflowCount, 0);
  assert.ok(bridge.capacitySlots >= 12);
  assert.ok(bridge.poolF32.length >= 12 * (VEC_STRIDE / 4));
  assertSoaMatchesGpuPool(inserted, bridge.poolF32, VEC_STRIDE, expandedMapping, ['hud', 'card0', 'extra0', 'extra1']);

  // Standalone writeSoaBoxesToInstancePool with overflowPolicy: 'grow' on an externally supplied pool also returns the new array.
  const smallPool = new Float32Array(2 * 52);
  const standaloneGrow = writeSoaBoxesToInstancePool(inserted.boxesSoA, expandedMapping, {
    poolF32: smallPool,
    capacitySlots: 2,
    overflowPolicy: 'grow',
  });
  assert.equal(standaloneGrow.overflowCount, 0);
  assert.ok(standaloneGrow.capacitySlots >= 12);
  assertSoaMatchesGpuPool(inserted, standaloneGrow.poolF32, VEC_STRIDE, expandedMapping, ['hud', 'extra0', 'extra1']);

  // Bridge with real gpu-uploader grows GPU instance buffer and keeps GPU backing store consistent.
  const gl = createRecordingMockGL();
  bridge.attachGpu(gl);
  bridge.markAllDirty();
  bridge.syncGpu({ boxesSoA: inserted.boxesSoA, mapping: expandedMapping });
  const gpuF32 = new Float32Array(bridge.uploader.buffer.gpuBytes.buffer, bridge.uploader.buffer.gpuBytes.byteOffset, bridge.uploader.buffer.gpuBytes.length / 4);
  assertSoaMatchesGpuPool(inserted, gpuF32, VEC_STRIDE, expandedMapping, ['hud', 'card0', 'extra0', 'extra1']);

  session.disposeAll();
});

test('kernel e2e via createSceneBuilder + scene-assembler dirty-upload + gpu-uploader full chain', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  const mount = session.mountTree('sb-chain', makeHudCardsDescriptor());
  assert.equal(mount.status, AUDIT_STATUS_OK);

  const builder = createSceneBuilder({ maxMergeGapBytes: 0 });
  const gl = createRecordingMockGL();
  const uploader = createInstanceBufferUploader(gl, { capacityInstances: 64, strideBytes: 256, mergeGapBytes: 0, alignBytes: 4 });

  const bridge = createKernelSoaRenderBridge({
    mode: 'scene-builder',
    sceneBuilder: builder,
    uploader,
    maxMergeGapBytes: 0,
  });

  bridge.update(mount.boxesSoA, SIX_BOX_MAPPING);
  const frame0 = bridge.commitFrame([0, 0, 800, 600]);
  assert.equal(frame0.stats.drawCalls, 1);
  assert.equal(frame0.stats.instanceCount, 6);

  // Initial upload: upload every dirty batch produced by dirty-upload's consumeUploads to gpu-uploader.
  const initBatches = bridge.sceneBuilder.consumeUploads({ maxMergeGapBytes: 0 });
  assert.ok(initBatches.length > 0);
  const poolBytes = bridge.getPoolBytes();
  const span = builder._poolSpan();
  for (const batch of initBatches) {
    for (let s = 0; s < batch.slotCount; s += 1) {
      const slotIdx = batch.slotStart + s;
      const srcStart = slotIdx * span + batch.byteOffset;
      uploader.writeBytes(srcStart, poolBytes.subarray(srcStart, srcStart + batch.byteLength), batch.byteLength);
    }
  }
  const initFlush = uploader.flushUploads();
  assert.ok(initFlush.bytesUploaded > 0);

  gl.subDataEvents.length = 0;

  // L1 delta: card0 width 120 -> 150 (only card0's V_RECT.x1 4 bytes dirty in SceneBuilder pool).
  const delta = session.updateDelta('sb-chain', { nodes: [{ key: 'card0', style: cardStyle(150) }] });
  assert.equal(delta.kind, 'delta');
  bridge.update(delta.boxesSoA, SIX_BOX_MAPPING);
  const frame1 = bridge.commitFrame([0, 0, 800, 600]);
  assert.equal(frame1.stats.drawCalls, 1);

  // card0's box x1 (offset 8..12) and bound contentRect x1 (AUX0+8..12) both changed; every dirty batch belongs to slot 1.
  const uploads = bridge.sceneBuilder.consumeUploads({ maxMergeGapBytes: 0 });
  assert.equal(uploads.length, 2);
  for (const u of uploads) {
    assert.equal(u.slotStart, 1, 'only card0 slot (index 1) has dirty uploads');
    assert.equal(u.slotCount, 1);
    assert.equal(u.byteLength, 16, 'rect-kind binding uploads its 16B vec4 span');
  }
  assert.deepEqual(uploads.map((u) => u.byteOffset), [VEC_OFFSETS.RECT, VEC_OFFSETS.AUX0]);

  for (const batch of uploads) {
    const srcStart = (batch.slotStart * span) + batch.byteOffset;
    uploader.writeBytes(srcStart, poolBytes.subarray(srcStart, srcStart + batch.byteLength), batch.byteLength);
  }
  const flushed = uploader.flushUploads();
  assert.equal(flushed.calls, 2);
  assert.equal(flushed.bytesUploaded, 32, '2 x 16B vec4 spans (rect + content) uploaded via SceneBuilder -> dirty-upload -> gpu-uploader');
  assert.ok(flushed.bytesUploaded < 32 * 6 * span, 'uploaded bytes << full pool');

  const subEvents = gl.subDataEvents.filter((ev) => ev.target === gl.ARRAY_BUFFER);
  assert.equal(subEvents.length, 2);
  assert.ok(subEvents.every((ev) => ev.byteLength === 16));
  assert.equal(subEvents[0].byteOffset, span + VEC_OFFSETS.RECT);
  assert.equal(subEvents[1].byteOffset, span + VEC_OFFSETS.AUX0);

  // Verify GPU backing store rect matches kernel SoA for card0.
  const sbBytes = bridge.uploader.buffer.gpuBytes;
  const gpuF32 = new Float32Array(sbBytes.buffer, sbBytes.byteOffset, sbBytes.byteLength / 4);
  const baseF = (uploads[0].slotStart * span) / 4;
  const s = delta.boxesSoA;
  const ci = s.nodeKeys.indexOf('card0');
  assert.ok(Math.abs(gpuF32[baseF] - s.x[ci]) < 1e-5);
  assert.ok(Math.abs(gpuF32[baseF + 2] - (s.x[ci] + s.w[ci])) < 1e-5);

  // buildPackedUploadsFromSoa maps pool dirty ranges onto packed draw-order positions (order-ib).
  const orderPlan = buildDrawPlanFromSoa(delta.boxesSoA, SIX_BOX_MAPPING, { capacitySlots: 16 });
  const packedSubs = buildPackedUploadsFromSoa(orderPlan, new Map([[3, [[0, 16]]]]), { coordinateSpace: 'instance' });
  assert.equal(packedSubs.length, 1);
  assert.equal(packedSubs[0].byteLength, 16);
  // slotId 3 is card2 -> find its pack index in orderIndex.
  const packIdx = Array.from(orderPlan.orderIndex).indexOf(3);
  assert.equal(packedSubs[0].byteOffset, orderPlan.runs[0].byteStart + packIdx * VEC_STRIDE);

  session.disposeAll();
});
