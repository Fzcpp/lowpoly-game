import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, approxEqual, approxArray, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const blurMod = await import(srcModuleUrl('blur.mjs'));
const {
  buildSeparableKernel,
  buildDualKawasePasses,
  backdropFilterPassPlan,
  runBackdropPass,
  shaderSources,
  MAX_GAUSSIAN_KERNEL_TAPS,
} = blurMod;

function sum(arr) {
  return arr.reduce((acc, v) => acc + v, 0);
}

test('blur: buildSeparableKernel returns normalized symmetric weights summing to 1', () => {
  for (const sigma of [0.5, 1, 2, 4.5, 10]) {
    const k = buildSeparableKernel(sigma);
    assert.equal(k.length % 2, 1);
    assert.ok(k.length <= MAX_GAUSSIAN_KERNEL_TAPS);
    approxEqual(sum(k), 1, 1e-12, `sum for sigma=${sigma}`);
    for (let i = 0; i < k.length; i += 1) {
      approxEqual(k[i], k[k.length - 1 - i], 1e-15, `symmetry at ${i} for sigma=${sigma}`);
      assert.ok(k[i] > 0);
    }
    assert.ok(k[(k.length - 1) >> 1] >= k[0], 'center weight >= tail weight');
  }
});

test('blur: buildSeparableKernel radius 0 or sigma <= 0 degenerates to [1]', () => {
  assert.deepEqual(buildSeparableKernel(5, 0), [1]);
  assert.deepEqual(buildSeparableKernel(0), [1]);
  assert.deepEqual(buildSeparableKernel(-3), [1]);
  assert.deepEqual(buildSeparableKernel(0, 0), [1]);
  assert.throws(() => buildSeparableKernel(Number.NaN), RangeError);
  assert.throws(() => buildSeparableKernel(2, -1), RangeError);
  assert.throws(() => buildSeparableKernel(2, 1000), RangeError);
  const r2 = buildSeparableKernel(2, 2);
  assert.equal(r2.length, 5);
  approxEqual(sum(r2), 1, 1e-12);
});

test('blur: buildDualKawasePasses plans levels down then levels up with integer-rounded target sizes', () => {
  const plan = buildDualKawasePasses(16, 3, { width: 201, height: 101 });
  assert.equal(plan.length, 6);
  assert.equal(plan.levels, 3);
  assert.equal(plan.down.length, 3);
  assert.equal(plan.up.length, 3);

  assert.deepEqual(plan.down.map((p) => p.scale), [0.5, 0.25, 0.125]);
  assert.deepEqual(plan.up.map((p) => p.scale), [0.25, 0.5, 1]);
  assert.deepEqual(plan.map((p) => p.width), [
    Math.ceil(201 * 0.5), Math.ceil(201 * 0.25), Math.ceil(201 * 0.125),
    Math.ceil(201 * 0.25), Math.ceil(201 * 0.5), 201,
  ]);
  assert.deepEqual(plan.map((p) => p.height), [
    Math.ceil(101 * 0.5), Math.ceil(101 * 0.25), Math.ceil(101 * 0.125),
    Math.ceil(101 * 0.25), Math.ceil(101 * 0.5), 101,
  ]);
  for (const p of plan) {
    assert.ok(Number.isInteger(p.width) && p.width >= 1);
    assert.ok(Number.isInteger(p.height) && p.height >= 1);
    assert.ok(p.direction === 'down' || p.direction === 'up');
    assert.equal(p.blurPx, 16);
  }
  for (let i = 0; i < plan.length; i += 1) assert.equal(plan[i].index, i);

  assert.deepEqual(buildDualKawasePasses(0, 3), []);
  assert.deepEqual(buildDualKawasePasses(8, 0), []);
  assert.throws(() => buildDualKawasePasses(-1, 2), RangeError);
  assert.throws(() => buildDualKawasePasses(4, -1), RangeError);
  assert.throws(() => buildDualKawasePasses(4, 1.5), RangeError);
});

test('blur: backdropFilterPassPlan computes local expanded window, kClamp and pass target sizes', () => {
  const plan = backdropFilterPassPlan({
    rect: { x: 100, y: 120, width: 200, height: 80 },
    radius: 12,
    blurPx: 8,
    viewportWidth: 800,
    viewportHeight: 600,
    levels: 2,
  });
  assert.equal(plan.clampedRect[0], 100);
  assert.equal(plan.clampedRect[1], 120);
  assert.equal(plan.clampedRect[2], 200);
  assert.equal(plan.clampedRect[3], 80);
  assert.ok(plan.windowRect[0] < 100 && plan.windowRect[1] < 120, 'window expands outside rect for blur kernel');
  assert.ok(plan.windowRect[0] + plan.windowRect[2] > 300, 'window right edge expanded');
  assert.deepEqual(plan.radii, [12, 12, 12, 12]);
  approxEqual(plan.uvClamp[0], 100 / 800);
  approxEqual(plan.uvClamp[1], 120 / 600);
  approxEqual(plan.uvClamp[2], 300 / 800);
  approxEqual(plan.uvClamp[3], 200 / 600);
  assert.equal(plan.passes.length, 4);
  for (const p of plan.passes) {
    assert.ok(Number.isInteger(p.width) && p.width >= 1);
    assert.ok(Number.isInteger(p.height) && p.height >= 1);
    assert.deepEqual(p.targetSize, [p.width, p.height]);
  }
  assert.equal(plan.downPasses.length, 2);
  assert.equal(plan.upPasses.length, 2);

  const offscreen = backdropFilterPassPlan({
    rect: [2000, 2000, 50, 50],
    blurPx: 4,
    viewportWidth: 800,
    viewportHeight: 600,
  });
  assert.equal(offscreen.empty, true);
  assert.deepEqual(offscreen.passes, []);

  const clipped = backdropFilterPassPlan({
    rect: [-50, -40, 200, 100],
    radius: 30,
    blurPx: 0,
    viewportWidth: 800,
    viewportHeight: 600,
  });
  assert.deepEqual(clipped.clampedRect, [0, 0, 150, 60]);
  assert.deepEqual(clipped.radii, [30, 30, 30, 30]);

  const cornerRadii = backdropFilterPassPlan({
    rect: [10, 10, 40, 20],
    radius: [30, 8, 6, 4],
    blurPx: 0,
    viewportWidth: 800,
    viewportHeight: 600,
  });
  assert.deepEqual(cornerRadii.radii, [10, 8, 6, 4], 'corner radii clamp to half of smaller border-box side');
});

function assertStateRestored(env, beforeFb, beforeViewport) {
  assert.equal(env.state.framebuffers.draw, beforeFb, 'framebuffer binding restored');
  assert.deepEqual(env.state.viewport, beforeViewport, 'viewport restored');
}

test('blur: shaderSources export GLSL ES 3.00 shaders for all required stages', () => {
  const requiredKeys = [
    'quadVertex',
    'copyFragment',
    'gaussianHorizontalFragment',
    'gaussianVerticalFragment',
    'dualKawaseDownFragment',
    'dualKawaseUpFragment',
    'backdropCompositeFragment',
    'groupLayerFragment',
  ];
  for (const key of requiredKeys) {
    const src = shaderSources[key];
    assert.equal(typeof src, 'string', key);
    assert.ok(src.startsWith('#version 300 es\n'), `${key} must start with #version 300 es`);
    assert.ok(src.includes('precision highp float;'), `${key} precision`);
    assert.ok(!src.includes('gl_FragColor'), `${key} must not use GLSL1 gl_FragColor`);
    assert.ok(!src.includes('texture2D('), `${key} must use GLSL3 texture()`);
    const opens = (src.match(/\{/g) || []).length;
    const closes = (src.match(/\}/g) || []).length;
    assert.equal(opens, closes, `${key} braces balanced`);
    if (key !== 'quadVertex') {
      assert.ok(src.includes('out vec4'), `${key} declares fragment output`);
      assert.ok(src.includes('texture('), `${key} samples texture`);
    }
  }
  assert.ok(shaderSources.backdropCompositeFragment.includes('u_tintColor'));
  assert.ok(shaderSources.backdropCompositeFragment.includes('u_radius'));
  assert.ok(shaderSources.backdropCompositeFragment.includes('u_uvRect') || shaderSources.backdropCompositeFragment.includes('u_uvClamp'));
});

test('blur: runBackdropPass with sourceTexture executes downsample + dual-kawase + composite and restores state, releasing all FBOs', () => {
  const env = createMockGL();
  env.gl.bindFramebuffer(env.gl.FRAMEBUFFER, { id: 777 });
  env.gl.viewport(5, 6, 800, 600);
  const beforeFb = env.state.framebuffers.draw;
  const beforeVp = env.state.viewport.slice();

  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const sourceTexture = { id: 'bg-tex' };
  env.clearCalls();

  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture,
    region: [100, 100, 200, 100],
    radius: 10,
    blurPx: 12,
    tintColor: [1, 1, 1, 0.25],
  });

  assert.ok(res.passCount >= 5, `expected multi-pass chain, got ${res.passCount}`);
  assert.equal(res.drawCalls, res.passCount);
  assert.equal(res.acquired, res.released, 'every acquired FBO handle released');
  assert.equal(pool.getStats().inUse, 0, 'pool has zero leaked in-use handles');

  const kinds = res.passes.map((p) => p.kind);
  assert.equal(kinds[0], 'copy', 'starts with snapshot downsample copy');
  assert.ok(kinds.includes('down'));
  assert.ok(kinds.includes('up'));
  assert.equal(kinds[kinds.length - 1], 'composite');

  const fbCalls = env.callsTo('bindFramebuffer').map((c) => c.args[1]);
  assert.equal(fbCalls[fbCalls.length - 1], beforeFb, 'last bindFramebuffer restores caller framebuffer');
  assert.equal(env.callsTo('drawArrays').length, res.drawCalls);
  assertStateRestored(env, beforeFb, beforeVp);
});

test('blur: runBackdropPass without sourceTexture copies screen window via copyTexSubImage2D and restores viewport', () => {
  const env = createMockGL();
  env.gl.viewport(0, 0, 640, 480);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: { x: 20, y: 30, width: 160, height: 90 },
    blurPx: 6,
    tintColor: [0.2, 0.4, 0.8, 0.5],
  });
  assert.ok(env.callsTo('copyTexSubImage2D').length >= 1, 'window snapshot copied from default framebuffer');
  assert.equal(res.passCount, res.drawCalls);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.state.viewport, [0, 0, 640, 480]);
  assert.equal(env.state.framebuffers.draw, null);
});

test('blur: runBackdropPass supports separable gaussian algorithm and zero blur composite-only path', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const gRes = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: { id: 1 },
    region: [50, 50, 100, 100],
    blurPx: 4,
    algorithm: 'gaussian',
  });
  const gKinds = gRes.passes.map((p) => p.kind);
  assert.ok(gKinds.includes('gaussianH'));
  assert.ok(gKinds.includes('gaussianV'));
  assert.equal(gRes.passes[gRes.passes.length - 1].kind, 'composite');
  assert.equal(pool.getStats().inUse, 0);

  const zero = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: { id: 2 },
    region: [50, 50, 100, 100],
    blurPx: 0,
  });
  assert.equal(zero.passes[zero.passes.length - 1].kind, 'composite');
  assert.ok(!zero.passes.some((p) => p.kind === 'down' || p.kind === 'up'));
  assert.equal(pool.getStats().inUse, 0);

  const empty = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: { id: 3 },
    region: [-500, -500, 10, 10],
    blurPx: 4,
  });
  assert.equal(empty.skipped, true);
  assert.equal(empty.drawCalls, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('blur: runBackdropPass restores GL state and returns FBOs to pool when drawArrays throws mid-chain', () => {
  const env = createMockGL();
  env.gl.viewport(11, 12, 640, 480);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const origDraw = env.gl.drawArrays;
  let count = 0;
  env.gl.drawArrays = function (...args) {
    count += 1;
    if (count === 3) throw new Error('gpu fault');
    return origDraw.apply(this, args);
  };
  assert.throws(() => runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: { id: 9 },
    region: [40, 40, 120, 120],
    blurPx: 10,
  }), /gpu fault/);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.state.viewport, [11, 12, 640, 480]);
  assert.equal(env.state.framebuffers.draw, null);
});

test('blur: separable kernel two-pass Gaussian approximates known Gaussian impulse response', () => {
  const kernel = buildSeparableKernel(3, 9);
  const n = 65;
  const buf = new Float64Array(n);
  buf[32] = 1;
  const pass = (src, dx, dy) => {
    const out = new Float64Array(n);
    for (let x = 0; x < n; x += 1) {
      let acc = 0;
      for (let i = -9; i <= 9; i += 1) {
        const sx = Math.min(n - 1, Math.max(0, x + i * dx));
        acc += src[sx] * kernel[i + 9];
      }
      out[x] = acc;
    }
    return out;
  };
  const h = pass(buf, 1, 0);
  approxEqual(h[32], 0.1326, 0.002, 'central peak close to discrete Gaussian(3)');
  approxEqual(sum(Array.from(h)), 1, 1e-12);
  approxArray([h[30], h[32], h[34]].map((v) => Math.round(v * 1e4)), [Math.round(h[34] * 1e4), Math.round(h[32] * 1e4), Math.round(h[30] * 1e4)], 0);
});
