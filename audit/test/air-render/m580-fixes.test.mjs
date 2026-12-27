import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import {
  RenderBatcher,
  GradientTableBuilder,
  groupInstances,
  createInstanceFields,
  parseColor,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { GRADIENT_TABLE_LAYOUT } from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

function makeRenderer(opts = {}) {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, ...opts });
  return { gl, r };
}

function packedInstances(specs) {
  const b = new RenderBatcher();
  const out = b.batch(specs);
  return { data: out.instances, count: out.count, batches: out.batches };
}

// --- G2: parseColor functional forms ---

test('M580 G2: mixed percent/number rgb channels scale per token', () => {
  assert.deepEqual(parseColor('rgb(255, 50%, 0)'), [1, 0.5, 0, 1]);
  assert.deepEqual(parseColor('rgb(255 50% 0)'), [1, 0.5, 0, 1]);
  assert.deepEqual(parseColor('rgb(128, 0%, 0)'), [128 / 255, 0, 0, 1]);
  // uniform forms unchanged
  assert.deepEqual(parseColor('rgb(0, 128, 255)'), [0, 128 / 255, 1, 1]);
  assert.deepEqual(parseColor('rgb(100% 0% 0% / 0.5)'), [1, 0, 0, 0.5]);
  assert.deepEqual(parseColor('rgb(255 0 0 / 50%)'), [1, 0, 0, 0.5]);
  assert.deepEqual(parseColor('rgba(255,0,0,50%)'), [1, 0, 0, 0.5]);
  assert.deepEqual(parseColor('rgba(255, 0, 0, 0.25)'), [1, 0, 0, 0.25]);
});

test('M580 G2: non-numeric functional tokens fail closed instead of uploading NaN', () => {
  assert.throws(() => parseColor('rgb(blah, 0, 0)'), RangeError);
  assert.throws(() => parseColor('rgb(255 0 0 / blah)'), RangeError);
  assert.throws(() => parseColor('rgb(255, %, 0)'), RangeError);
  assert.throws(() => parseColor('rgb(255, 0)'), RangeError);
  // finite output for every accepted form
  for (const v of ['rgb(255, 50%, 0)', 'rgb(10 20 30)', '#336699', '#3698']) {
    assert.ok(parseColor(v).every((c) => Number.isFinite(c)), v);
  }
});

// --- G3: gradient stop cap ---

test('M580 G3: interning a >MAX_STOPS gradient keeps only the first 64 stops', () => {
  const stops = Array.from({ length: 65 }, (_, i) => ({ color: [i / 64, 0, 0, 1], pos: i / 64 }));
  const builder = new GradientTableBuilder();
  const base = builder.addStops(stops);
  assert.equal(base, 0);
  assert.equal(builder.stopCount, GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  // last kept stop (index 63) is red 63/64; the 65th stop never reaches the table
  const data = builder.data;
  const lastBase = 63 * GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP;
  assert.equal(data[lastBase], 63 / 64);
  assert.equal(data[lastBase + 4], 63 / 64);
});

test('M580 G3: createInstanceFields writes clamped stopCount for linear and radial kinds', () => {
  const stops65 = Array.from({ length: 65 }, (_, i) => ({ color: [i / 64, 0, 0, 1], pos: i / 64 }));
  const lin = createInstanceFields({ kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 10, 10], stops: stops65 }, new GradientTableBuilder());
  assert.equal(lin.aExtra[2], GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  const rad = createInstanceFields({ kind: RENDER_KIND.RADIAL_GRAD, rect: [0, 0, 10, 10], stops: stops65 }, new GradientTableBuilder());
  assert.equal(rad.aUVRect[1], GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  // explicit over-cap count is clamped too, and <=cap counts pass through unchanged
  const explicit = createInstanceFields({ kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 10, 10], stopBase: 0, stopCount: 99 }, null);
  assert.equal(explicit.aExtra[2], GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  const small = createInstanceFields({ kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 10, 10], stops: [['#f00', 0], ['#00f', 1]] }, new GradientTableBuilder());
  assert.equal(small.aExtra[2], 2);
});

test('M580 G3: groupInstances over 65 stops reports a 64-stop gradTable segment', () => {
  const stops65 = Array.from({ length: 65 }, (_, i) => ({ color: [i / 64, 0, 0, 1], pos: i / 64 }));
  const res = groupInstances([{ kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 10, 10], stops: stops65 }], 1, {});
  const extra = res.instances.subarray(24, 28);
  assert.equal(extra[2], GRADIENT_TABLE_LAYOUT.MAX_STOPS);
  assert.equal(res.gradTable.stopCount, GRADIENT_TABLE_LAYOUT.MAX_STOPS);
});

// --- G1: BACKDROP_BLUR skipping ---

test('M580 G1: a pure BACKDROP_BLUR batch is skipped and counted under the default program', () => {
  const { gl, r } = makeRenderer();
  const { data } = packedInstances([
    { kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 100, 100], color: [1, 1, 1, 1], texOrAtlasPage: 0 },
  ]);
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  const end = r.endFrame();
  assert.equal(end.drawCalls, 0);
  assert.equal(end.instanceCount, 0);
  assert.equal(end.skippedBatches, 1);
  assert.equal(end.skippedInstances, 1);
  assert.equal(end.missingTextures, 0);
  assert.equal(gl.callsOf('drawArraysInstanced').length, 0);
  assert.deepEqual(Object.keys(end).sort(), Object.keys(s).sort());
});

test('M580 G1: backdrop instances inside a mixed batch are skipped; the non-backdrop run draws with its own offset', () => {
  const { gl, r } = makeRenderer();
  const tex = gl.createTexture();
  const { data } = packedInstances([
    { kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 100, 100], color: [1, 1, 1, 1], texOrAtlasPage: 0 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 5, y: 6, w: 10, h: 10, texturePage: 0 },
  ]);
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 2, textures: [tex], batchesInfo: [{ firstInstance: 0, count: 2 }] });
  r.endFrame();
  assert.equal(s.drawCalls, 1);
  assert.equal(s.instanceCount, 1);
  assert.equal(s.skippedInstances, 1);
  assert.equal(s.skippedBatches, 0);
  const draws = gl.callsOf('drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0][3], 1);
  const recDraws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(recDraws.length, 1);
  assert.equal(recDraws[0].instances, 1);
  const paramsAttrib = recDraws[0].vaoAttribs.find((a) => a.location === 6);
  // run starts at instance 1: base 1*160 + aParams offset 20 floats * 4B = 240
  assert.equal(paramsAttrib.offset, INSTANCE_STRIDE_BYTES + 80);
});

test('M580 G1: texture resolution ignores backdrop pages but still requires non-backdrop page textures', () => {
  const { gl, r } = makeRenderer();
  const { data } = packedInstances([
    { kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 100, 100], color: [1, 1, 1, 1], texOrAtlasPage: 7 },
    { kind: RENDER_KIND.TEXTURE_QUAD, x: 0, y: 0, w: 10, h: 10, texturePage: 0 },
  ]);
  r.beginFrame();
  assert.throws(
    () => r.drawPlan({ instances: data, count: 2, batchesInfo: [{ firstInstance: 0, count: 2 }] }),
    (err) => err.code === 'ERR_AIR_RENDER_TEXTURE_MISSING' && err.page === 0,
  );
  r.endFrame();
});

test('M580 G1: an explicit per-batch program opts back into drawing backdrop instances', () => {
  const { gl, r } = makeRenderer();
  const tex = gl.createTexture();
  const pAlt = gl.createProgram();
  const { data } = packedInstances([
    { kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 100, 100], color: [1, 1, 1, 1], texOrAtlasPage: 0 },
  ]);
  r.beginFrame();
  const s = r.drawPlan({
    instances: data,
    count: 1,
    textures: [tex],
    batchesInfo: [{ firstInstance: 0, count: 1, program: pAlt }],
  });
  r.endFrame();
  assert.equal(s.drawCalls, 1);
  assert.equal(s.skippedInstances, 0);
  assert.equal(s.skippedBatches, 0);
  const draws = gl.callsOf('drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(draws[0][3], 1);
  assert.ok(gl.callsOf('useProgram').some(([p]) => p.id === pAlt.id));
});

test('M580 G1: no-backdrop frames keep byte-identical stats shape (skippedInstances stays 0)', () => {
  const { gl, r } = makeRenderer();
  const data = new Float32Array(INSTANCE_STRIDE_FLOATS);
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  r.endFrame();
  assert.equal(s.instanceCount, 1);
  assert.equal(s.skippedInstances, 0);
  assert.equal(s.skippedBatches, 0);
  assert.ok(Object.prototype.hasOwnProperty.call(s, 'skippedInstances'));
});

// --- edge matrix / perf guard / lifecycle ---

test('M580 edge: null/undefined/empty specs and stop inputs fail closed without partial uploads', () => {
  assert.throws(() => parseColor(null), TypeError);
  assert.throws(() => parseColor(undefined), TypeError);
  assert.throws(() => parseColor(''), TypeError);
  const builder = new GradientTableBuilder();
  assert.throws(() => builder.addStops([]), RangeError);
  assert.throws(() => builder.addStops(null), RangeError);
  assert.equal(builder.stopCount, 0);
  // degenerate instance specs still produce finite fields
  for (const spec of [null, undefined, {}, { kind: RENDER_KIND.BOX }]) {
    const f = createInstanceFields(spec, null);
    assert.ok(Object.values(f).flat().every((v) => Number.isFinite(v)), JSON.stringify(spec));
  }
});

test('M580 perf: 4000-instance backdrop/box mix batches in linear time with correct accounting', () => {
  const specs = [];
  for (let i = 0; i < 4000; i += 1) {
    specs.push(i % 2 === 0
      ? { kind: RENDER_KIND.BACKDROP_BLUR, rect: [i, 0, 10, 10], color: [1, 1, 1, 1], texOrAtlasPage: 0 }
      : { kind: RENDER_KIND.BOX, rect: [i, 0, 10, 10], color: [1, 0, 0, 1] });
  }
  const t0 = Date.now();
  const { data, batches } = packedInstances(specs);
  const { gl, r } = makeRenderer();
  const tex = gl.createTexture();
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 4000, textures: [tex], batchesInfo: batches });
  r.endFrame();
  const elapsed = Date.now() - t0;
  assert.equal(s.instanceCount, 2000);
  assert.equal(s.skippedInstances, 2000);
  assert.equal(gl.callsOf('drawArraysInstanced').length, 2000);
  assert.ok(elapsed < 4000, `linear pass took ${elapsed}ms (quadratic suspected)`);
});

test('M580 lifecycle: dispose stays idempotent after backdrop-skipping frames', () => {
  const { gl, r } = makeRenderer();
  const { data } = packedInstances([
    { kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], texOrAtlasPage: 0 },
  ]);
  r.beginFrame();
  r.drawPlan({ instances: data, count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  r.endFrame();
  r.dispose();
  r.dispose();
  assert.equal(r._disposed, true);
  assert.ok(gl.byMethod.deleteBuffer.length >= 2);
  assert.throws(() => r.beginFrame(), /disposed/);
  assert.throws(() => r.drawPlan({ instances: data, count: 1 }), /disposed/);
});

test('M580 byte-compat: stride constants unchanged for mixed-kind inputs', () => {
  assert.equal(INSTANCE_STRIDE_FLOATS, 40);
  assert.equal(INSTANCE_STRIDE_BYTES, 160);
  const res = groupInstances([
    { kind: RENDER_KIND.BOX, rect: [1, 2, 3, 4], color: [1, 0, 0, 1] },
  ], 1, {});
  assert.equal(res.instances.length, INSTANCE_STRIDE_FLOATS);
  assert.equal(res.batches[0].byteLength, INSTANCE_STRIDE_BYTES);
});
