// M270: mount sub-segment instrumentation — field existence, finite/non-negative
// values, hierarchy sanity, and gate-unchanged behaviour (pure Node).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import {
  emptyBridgeLayoutFullSegments,
  timeKernelFullSubSegments,
  estimatePerfNowOverheadMsPerCall,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { emptyControllerMountSegments } from '../../prototypes/mountir/own-kernel-session.mjs';
import {
  ATLAS_GLYPH_COUNT,
  bakeGlyphsIntoAtlas,
  emptyGlyphAtlasBuildSegments,
} from '../../prototypes/mountir/text-atlas.mjs';
import { buildMountirMeasurementBundle, renderMeasurementBundleMarkdown, summarizeMountSubSegments } from '../../tools/mountir/mountir-bundle.mjs';
import { findSystemFontPath, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

function assertFiniteNonNegative(obj, keys, label) {
  for (const k of keys) {
    assert.equal(typeof obj[k], 'number', `${label}.${k} must be a number`);
    assert.ok(Number.isFinite(obj[k]), `${label}.${k} must be finite`);
    assert.ok(obj[k] >= 0, `${label}.${k} must be >= 0 (got ${obj[k]})`);
  }
}

const BRIDGE_KEYS = ['totalMs', 'toLayoutModelMs', 'describeMs', 'mountTreeMs', 'buildModelMs', 'runCanonicalFullMs', 'buildFullRecordsMs', 'writeStyleBufferMs', 'writeBuffersToWasmMs', 'auditStepMs', 'commitMs', 'sessionOtherMs', 'wrapMs', 'cloneMs'];
const CTRL_KEYS = ['totalMs', 'drawPlanMountMs', 'expandComponentListMs', 'bridgeLayoutFullMs', 'mirrorSyncMs', 'poolSyncMs', 'applyKernelDrawListMs', 'poolSyncExcludingApplyMs', 'otherMs'];
const ATLAS_KEYS = ['totalMs', 'canvasInitMs', 'contextInitMs', 'bakeMs', 'measureTextMs', 'fillTextMs', 'getImageDataMs', 'glyphCount'];

test('M270: empty segment factories expose finite non-negative fields', () => {
  assertFiniteNonNegative(emptyBridgeLayoutFullSegments(), BRIDGE_KEYS, 'bridge');
  assertFiniteNonNegative(emptyControllerMountSegments(), CTRL_KEYS, 'controller');
  assertFiniteNonNegative(emptyGlyphAtlasBuildSegments(), ATLAS_KEYS, 'atlas');
  const overhead = estimatePerfNowOverheadMsPerCall();
  assert.ok(typeof overhead === 'number' && Number.isFinite(overhead) && overhead >= 0, `timer overhead estimate finite >= 0 (got ${overhead})`);
});

test('M270: bakeGlyphsIntoAtlas timed segments sum within bake total and count glyphs', () => {
  const ctx = {
    font: '', fillStyle: '', textBaseline: '', textAlign: '',
    measureText() { return { width: 12 }; },
    fillText() {},
  };
  const metrics = { advances: new Float64Array(ATLAS_GLYPH_COUNT), bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT), measureTextCallsAtBuild: 0 };
  const seg = emptyGlyphAtlasBuildSegments();
  const r = bakeGlyphsIntoAtlas(ctx, metrics, [0x41, 0x41, 0x42, 0x20], seg);
  assert.equal(r.measureTextCalls, 3);
  assert.equal(r.bakedSlots.length, 3);
  assertFiniteNonNegative(seg, ATLAS_KEYS, 'atlasSeg');
  assert.equal(seg.glyphCount, 3);
  assert.ok(seg.measureTextMs + seg.fillTextMs <= seg.bakeMs + 1, `measure+fill (${seg.measureTextMs + seg.fillTextMs}) <= bake (${seg.bakeMs}) + jitter`);
  // Backward compat: no segmentsOut still returns the same shape.
  const metrics2 = { advances: new Float64Array(ATLAS_GLYPH_COUNT), bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT), measureTextCallsAtBuild: 0 };
  const r2 = bakeGlyphsIntoAtlas(ctx, metrics2, [0x43]);
  assert.deepEqual(r2.bakedSlots, [0x43 - 0x20]);
  assert.equal(r2.measureTextCalls, 1);
});

test('M270: timeKernelFullSubSegments wraps, times, restores, and rethrows identically', () => {
  const fake = {
    exports: { audit_step() { return 0; } },
    _buildModelFromDescriptor() { return { ok: true }; },
    _runCanonicalFull() {
      this._buildFullRecords();
      this._writeStyleBuffer();
      this._writeBuffersToWasm();
      return this.exports.audit_step();
    },
    _buildFullRecords() { return [1, 2, 3]; },
    _writeStyleBuffer() { return 42; },
    _writeBuffersToWasm() { return 7; },
  };
  const origBuild = fake._buildFullRecords;
  const origStep = fake.exports.audit_step;
  const origCanonical = fake._runCanonicalFull;
  const { result, segments } = timeKernelFullSubSegments(fake, () => {
    fake._buildModelFromDescriptor();
    return fake._runCanonicalFull();
  });
  assert.equal(result, 0);
  assertFiniteNonNegative(segments, BRIDGE_KEYS, 'wrapped');
  assert.ok(segments.runCanonicalFullMs >= segments.buildFullRecordsMs, 'canonical >= records');
  assert.ok(segments.runCanonicalFullMs >= segments.auditStepMs, 'canonical >= audit_step');
  assert.equal(fake._buildFullRecords, origBuild, 'session method restored');
  assert.equal(fake._runCanonicalFull, origCanonical, 'canonical method restored');
  assert.equal(fake.exports.audit_step, origStep, 'exports.audit_step restored');
  // Error path: segments still finite and session restored.
  assert.throws(() => timeKernelFullSubSegments(fake, () => { throw new Error('boom'); }), /boom/);
  assert.equal(fake._buildFullRecords, origBuild, 'session method restored after throw');
  // Foreign session without internals: still returns result with zeroed segments.
  const plain = timeKernelFullSubSegments({}, () => 123);
  assert.equal(plain.result, 123);
  assertFiniteNonNegative(plain.segments, BRIDGE_KEYS, 'plain');
});

async function makeOwnRustHarness() {
  const sysFont = findSystemFontPath();
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
    : createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  return h;
}

test('M270: own-rust mountIR exposes nested subSegmentsMs with hierarchy sanity and unchanged syncTotalMs semantics', async () => {
  const h = await makeOwnRustHarness();
  const res = h.mountIR(createFullSceneBundle(), [...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })]);
  assert.equal(res.ok, true);
  const mt = res.info.mountTiming;
  assert.ok(mt && typeof mt === 'object', 'mountTiming present');
  for (const k of ['syncTotalMs', 'normalizeMs', 'runtimeAndTemplatePrepMs', 'mountInstancesMs', 'gpuParamUploadMs', 'glyphAtlasBuildMs']) {
    assert.ok(typeof mt[k] === 'number' && Number.isFinite(mt[k]) && mt[k] >= 0, `legacy field ${k} intact (got ${mt[k]})`);
  }
  const sub = mt.subSegmentsMs;
  assert.ok(sub && typeof sub === 'object', 'subSegmentsMs present');
  assert.equal(sub.source, 'mountir.m270-sub-segments');
  assert.equal(sub.timer, 'performance.now()');
  assert.ok(typeof sub.overheadMsPerCall === 'number' && Number.isFinite(sub.overheadMsPerCall) && sub.overheadMsPerCall >= 0, 'overhead disclosed');

  const ctrl = sub.controller;
  assert.ok(ctrl && typeof ctrl === 'object', 'controller segments present');
  assertFiniteNonNegative(ctrl, CTRL_KEYS, 'controller');
  assert.ok(ctrl.bridgeLayoutFullMs > 0, 'bridge layoutFull exercised');
  assert.ok(ctrl.totalMs >= ctrl.bridgeLayoutFullMs, 'controller total >= bridge');
  assert.ok(ctrl.poolSyncMs >= ctrl.applyKernelDrawListMs, 'poolSync >= applyKernelDrawList');
  const partsSum = ctrl.drawPlanMountMs + ctrl.expandComponentListMs + ctrl.bridgeLayoutFullMs + ctrl.mirrorSyncMs + ctrl.poolSyncMs + ctrl.otherMs;
  assert.ok(Math.abs(partsSum - ctrl.totalMs) <= 1, `controller parts sum ${partsSum} ~= total ${ctrl.totalMs}`);

  const bridge = ctrl.bridge;
  assert.ok(bridge && typeof bridge === 'object', 'bridge segments nested under controller');
  assertFiniteNonNegative(bridge, BRIDGE_KEYS, 'bridge');
  assert.ok(bridge.mountTreeMs > 0, 'mountTree exercised');
  assert.ok(bridge.runCanonicalFullMs >= bridge.buildFullRecordsMs, 'canonical >= records');
  assert.ok(bridge.runCanonicalFullMs >= bridge.auditStepMs, 'canonical >= audit_step');
  assert.ok(bridge.mountTreeMs >= 0 && bridge.totalMs >= bridge.mountTreeMs - 1, 'bridge total covers mountTree');

  const atlas = sub.glyphAtlas;
  assert.ok(atlas && typeof atlas === 'object', 'glyph atlas segments present');
  assertFiniteNonNegative(atlas, ATLAS_KEYS, 'atlas');
  assert.ok(atlas.measureTextMs + atlas.fillTextMs <= atlas.bakeMs + 1, 'atlas measure+fill <= bake + jitter');

  // Gate inputs unchanged: syncTotalMs still the sum of legacy top-level segments
  // (normalize + prep + mountInstances + gpu) within rounding, and mountInstancesMs
  // still equals the ownController.mount wall time recorded by the controller total.
  const legacySum = mt.normalizeMs + mt.runtimeAndTemplatePrepMs + mt.mountInstancesMs + mt.gpuParamUploadMs;
  assert.ok(Math.abs(legacySum - mt.syncTotalMs) <= 1.5, `legacy sum ${legacySum} ~= syncTotalMs ${mt.syncTotalMs}`);
  assert.ok(Math.abs(ctrl.totalMs - mt.mountInstancesMs) <= 1.5, `controller total ${ctrl.totalMs} ~= mountInstancesMs ${mt.mountInstancesMs}`);
});

test('M270: bundle passes subSegments through and markdown renders them; legacy results without subSegments stay valid', () => {
  assert.equal(summarizeMountSubSegments(null), null);
  assert.equal(summarizeMountSubSegments({}), null);
  const fakeSub = {
    overheadMsPerCall: 0.001,
    controller: { totalMs: 10, drawPlanMountMs: 2, expandComponentListMs: 1, bridgeLayoutFullMs: 5, mirrorSyncMs: 0.5, poolSyncMs: 1.5, applyKernelDrawListMs: 1 },
    bridge: { totalMs: 5, toLayoutModelMs: 1, describeMs: 0.5, mountTreeMs: 3.5, buildModelMs: 1, runCanonicalFullMs: 2.5, buildFullRecordsMs: 0.5, writeStyleBufferMs: 0.5, writeBuffersToWasmMs: 0.5, auditStepMs: 1, sessionOtherMs: 0, commitMs: 0, wrapMs: 0.1, cloneMs: 0 },
    glyphAtlas: { totalMs: 2, canvasInitMs: 0.2, contextInitMs: 0.3, bakeMs: 1.5, measureTextMs: 0.7, fillTextMs: 0.8, getImageDataMs: 0.01, glyphCount: 11 },
  };
  const summary = summarizeMountSubSegments(fakeSub);
  assert.ok(summary.includes('poolSync=1.5ms'), 'summary includes pool sync');
  assert.ok(summary.includes('audit_step=1ms'), 'summary includes audit_step');
  assert.ok(summary.includes('glyphs=11'), 'summary includes glyph count');
});

function makeMinimalResults(subSegmentsMs) {
  // Legacy results without bootPrewarm records: buildMountirMeasurementBundle
  // accepts them (measured=false disclosure) as long as mountTiming has no
  // timingStart='mountIR-invocation' marker. Keep this fixture legacy-shaped so
  // the M270 passthrough is tested without forging a full boot-prewarm record.
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    dprEvidence[dpr] = {
      coldMount: {
        peakFrameMsWindow: 1,
        frameMsSamplesWithFirstFrame: [1],
        rowT: 10,
        wallToSettled: 20,
        coldSyncMs: 15,
        mountTiming: { syncTotalMs: 15, ...(subSegmentsMs ? { subSegmentsMs } : {}) },
        kernelPathEvidence: { ownKernel: { kernelBoxCount: 10, kernelCounters: {} } },
      },
      viewportActual: { devicePixelRatio: d, canvasCssWidth: 390, canvasCssHeight: 844, canvasBackingWidth: 390 * d, canvasBackingHeight: 844 * d },
      gpuInfo: { unmaskedRenderer: 'ANGLE test' },
      kernelModeLive: 'own-rust',
      pageErrors: [],
    };
    hudBurst[dpr] = {
      kernelPathEvidence: { canvasMeasureTextCallsTotalDuringScenario: 0, kernelStepWrappedCallsTotal: 0 },
      batchAmortizedK100: { runs: [{ amortizedPerSlotMs: 0.01 }] },
      burst600TierCountsDelta: { l1: 100, l2: 0, l3: 0, patchSlots: 100, kernelSteps: 0, measureTextCalls: 0, pinnedComponents: 0, circuitOpened: 0, fullTreeScans: 0 },
      ownKernelEvidence: { kernelLoaded: true, totalCallsDuring600Burst: 0, maxPerFrameCallsDelta: 0 },
      pageBoot: { kernelModeLive: 'own-rust', ownRustBoot: { textProviderKind: 'font-shaper-rs' } },
    };
  }
  return {
    browserVersion: '159.0.0.0',
    kernelMode: 'own-rust',
    dprEvidence,
    hudBurst,
    ownRust: { kernelWasm: null, fontShaperWasm: null, font: null, textProviderKind: 'font-shaper-rs' },
    environment: {},
    slot: {},
    generatedAt: '2026-12-25T00:00:00.000Z',
    windowDeclaration: 'test',
  };
}

test('M270: buildMountirMeasurementBundle carries subSegments per DPR without changing frameMs.max gate', () => {
  const fakeSub = {
    source: 'mountir.m270-sub-segments',
    overheadMsPerCall: 0.001,
    controller: { totalMs: 9, drawPlanMountMs: 2, expandComponentListMs: 1, bridgeLayoutFullMs: 5, mirrorSyncMs: 0, poolSyncMs: 1, applyKernelDrawListMs: 0.5, poolSyncExcludingApplyMs: 0.5, otherMs: 0, bridge: null },
    bridge: null,
    glyphAtlas: { totalMs: 1, canvasInitMs: 0, contextInitMs: 0, bakeMs: 1, measureTextMs: 0.5, fillTextMs: 0.5, getImageDataMs: 0, glyphCount: 3 },
  };
  const withSub = buildMountirMeasurementBundle(makeMinimalResults(fakeSub));
  assert.deepEqual(withSub.coldMount.perDpr['1'].subSegments, fakeSub);
  assert.equal(withSub.coldMount.frameMs.max, 15, 'gate max unchanged by sub-segments');
  assert.equal(withSub.coldMount.syncMs, 15);
  const md = renderMeasurementBundleMarkdown(withSub);
  assert.ok(md.includes('subSegments (M270)'), 'markdown renders M270 rows');

  const legacy = buildMountirMeasurementBundle(makeMinimalResults(null));
  assert.equal(legacy.coldMount.perDpr['1'].subSegments, null);
  assert.equal(legacy.coldMount.frameMs.max, 15, 'legacy bundle gate unchanged');
});
