import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { createLayerCompositor, multiplyAffine2D } = await import(srcModuleUrl('group-layer.mjs'));

function setup(options = {}) {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...options });
  return { env, pool, comp };
}

test('group-layer: beginGroup binds layer FBO, sets viewport and premult-accumulate blend; endGroup composites premult-over', () => {
  const { env, pool, comp } = setup();
  assert.equal(comp.getStackDepth(), 0);
  const h = comp.beginGroup({ opacity: 0.5, bounds: { x: 10, y: 20, width: 100, height: 60 } });
  assert.equal(comp.getStackDepth(), 1);
  assert.equal(pool.getStats().inUse, 1);
  assert.equal(env.state.framebuffers.draw, h.framebuffer);
  assert.deepEqual(env.state.viewport, [0, 0, h.rect.width, h.rect.height]);
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'srcA² fix: alpha accumulates with ONE');

  env.clearCalls();
  const params = comp.endGroup(h);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, null, 'restored to default framebuffer');
  assert.ok(env.callsTo('drawArrays').length >= 1, 'composite quad drawn');

  const blendCalls = env.callsTo('blendFuncSeparate');
  const compositeBlend = blendCalls.map((c) => c.args).find((a) => a[0] === GL.ONE && a[1] === GL.ONE_MINUS_SRC_ALPHA);
  assert.ok(compositeBlend, 'compositing uses (ONE, ONE_MINUS_SRC_ALPHA)');
  assert.ok(params.opacity === 0.5);
  approxArray(params.matrix, [1, 0, 0, 1, 0, 0]);
});

test('group-layer: nested groups LIFO composite back to parent layer FBO and stack depth tracks nesting', () => {
  const { env, pool, comp } = setup();
  const outer = comp.beginGroup({ opacity: 0.8, bounds: [0, 0, 400, 300], matrix: [1, 0, 0, 1, 20, 10] });
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [50, 40, 120, 90], matrix: [2, 0, 0, 2, 5, 6] });
  assert.equal(comp.getStackDepth(), 2);
  assert.equal(outer.parentGroupId, null);
  assert.equal(inner.parentGroupId, outer.groupId);
  assert.deepEqual(inner.matrix, [2, 0, 0, 2, 25, 16], 'child matrix premultiplied by parent matrix (1*5+20, 1*6+10)');

  env.clearCalls();
  comp.endGroup(inner);
  assert.equal(comp.getStackDepth(), 1);
  assert.equal(env.state.framebuffers.draw, outer.framebuffer, 'inner composites into outer layer FBO');
  assert.deepEqual(env.state.viewport, [0, 0, outer.rect.width, outer.rect.height]);
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'parent layer returns to premult-accumulate after inner composite');

  comp.endGroup(outer);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, null);
  const s = comp.getStats();
  assert.equal(s.opened, 2);
  assert.equal(s.closed, 2);
  assert.equal(s.compositeDraws, 2);
  assert.equal(s.acquireCount, 2);
  assert.equal(s.releaseCount, 2);
  assert.equal(s.leaked, 0);
});

test('group-layer: three-level nested groups acquire/release symmetrically and leave pool inUse=0', () => {
  const { pool, comp } = setup();
  const a = comp.beginGroup({ opacity: 0.9, bounds: [0, 0, 500, 500] });
  const b = comp.beginGroup({ opacity: 0.7, bounds: [20, 20, 300, 300] });
  const c = comp.beginGroup({ opacity: 0.5, bounds: [30, 30, 100, 100] });
  assert.equal(comp.getStackDepth(), 3);
  assert.equal(pool.getStats().inUse, 3);

  comp.endGroup(c);
  comp.endGroup(b);
  comp.endGroup(a);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStats().acquireCount, comp.getStats().releaseCount);

  const next = comp.beginGroup({ opacity: 0.25, bounds: [10, 10, 100, 100] });
  assert.equal(next.depth, 1);
  comp.endGroup(next);
  assert.equal(pool.getStats().inUse, 0);
  assert.ok(pool.getStats().reuseCount >= 1, 'sequential groups reuse pooled FBO');
});

test('group-layer: parent framebuffer and viewport restore when groups open inside an existing non-default target', () => {
  const { env, comp } = setup();
  const hostFb = { id: 'host-fbo' };
  env.gl.bindFramebuffer(env.gl.FRAMEBUFFER, hostFb);
  env.gl.viewport(0, 0, 1024, 768);

  const outer = comp.beginGroup({ opacity: 0.6, bounds: [100, 100, 200, 150] });
  assert.equal(outer.parentFramebuffer, hostFb);
  assert.deepEqual(outer.parentViewport, [0, 0, 1024, 768]);
  comp.endGroup(outer);

  assert.equal(env.state.framebuffers.draw, hostFb);
  assert.deepEqual(env.state.viewport, [0, 0, 1024, 768]);
});

test('group-layer: unpaired endGroup and out-of-order handles throw without popping or leaking FBOs', () => {
  const { pool, comp } = setup();
  assert.throws(() => comp.endGroup(), /no open group/i);
  assert.equal(comp.getStackDepth(), 0);

  const outer = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 100, 100] });
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 50, 50] });
  assert.throws(() => comp.endGroup(outer), /mismatch/i);
  assert.equal(comp.getStackDepth(), 2, 'failed endGroup must not mutate stack');
  assert.equal(pool.getStats().inUse, 2);
  assert.throws(() => comp.endGroup({ groupId: 9999 }), /mismatch/i);
  assert.equal(comp.getStackDepth(), 2);

  comp.endGroup(inner);
  assert.throws(() => comp.endGroup(inner), /no open group|mismatch/i);
  comp.endGroup(outer);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('group-layer: endGroup without handle closes top group for implicit-stack callers', () => {
  const { pool, comp } = setup();
  comp.beginGroup({ opacity: 0.4, bounds: [0, 0, 80, 80] });
  comp.beginGroup({ opacity: 0.6, bounds: [5, 5, 40, 40] });
  comp.endGroup();
  assert.equal(comp.getStackDepth(), 1);
  comp.endGroup();
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('group-layer: bounds are clamped to viewport and rounded to integers', () => {
  const { comp } = setup();
  const envVp = [0, 0, 1280, 800];
  const h = comp.beginGroup({ opacity: 1, bounds: { x: -15.4, y: 10.2, width: 100.7, height: 30.6 } });
  assert.deepEqual([h.rect.x, h.rect.y, h.rect.width, h.rect.height], [0, 10, 86, 31]);
  assert.ok(h.width >= 86 && h.height >= 31);
  void envVp;
  comp.endGroup(h);
  assert.equal(comp.getStackDepth(), 0);

  assert.throws(() => comp.beginGroup({ opacity: 1, bounds: [0, 0, 0, 10] }), RangeError);
  assert.throws(() => comp.beginGroup({ opacity: Number.NaN }), RangeError);
  assert.equal(comp.getStackDepth(), 0);
});

test('group-layer: opacity clamps to [0, 1] and opacity 0 skips composite draw without leaking FBO', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 5, bounds: [0, 0, 50, 50] });
  assert.equal(h.opacity, 1);
  comp.endGroup(h);

  const h0 = comp.beginGroup({ opacity: -2, bounds: [0, 0, 50, 50] });
  assert.equal(h0.opacity, 0);
  env.clearCalls();
  comp.endGroup(h0);
  assert.equal(env.callsTo('drawArrays').length, 0, 'zero opacity emits no composite draw');
  assert.equal(pool.getStats().inUse, 0);
});

test('group-layer: blendMode mapping controls composite blend factors', () => {
  const { env, comp } = setup();
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'straight-alpha' });
  env.clearCalls();
  const params = comp.endGroup(h);
  assert.equal(params.blendMode, 'straight-alpha');
  assert.ok(env.state.blendFunc[0] === GL.ONE || env.state.blendFunc[0] === GL.SRC_ALPHA);

  const h2 = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'normal' });
  const p2 = comp.endGroup(h2);
  assert.equal(p2.blendMode, 'premult-over');
});

test('group-layer: renderer.compositeLayer hook is invoked with composed parameters', () => {
  const received = [];
  const renderer = {
    compositeLayer(params) {
      received.push(params);
    },
  };
  const { env, pool, comp } = setup({ renderer });
  const h = comp.beginGroup({ opacity: 0.33, bounds: [10, 10, 64, 32], matrix: [1, 0, 0, 1, 4, 5] });
  comp.endGroup(h);
  assert.equal(received.length, 1);
  assert.equal(received[0].texture, h.texture);
  assert.equal(received[0].opacity, 0.33);
  assert.deepEqual(received[0].matrix, [1, 0, 0, 1, 4, 5]);
  assert.equal(env.callsTo('drawArrays').length, 0, 'custom renderer handles draw');
  assert.equal(pool.getStats().inUse, 0);
});

test('group-layer: unwind closes and releases every open group and multiplyAffine2D composes transforms', () => {
  const { pool, comp } = setup();
  comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 100, 100] });
  comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 80, 80] });
  const released = comp.unwind('barrier');
  assert.equal(released.length, 2);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.throws(() => comp.endGroup(), /no open group/i);

  const m = multiplyAffine2D([2, 0, 0, 2, 10, 20], [1, 0, 0, 1, 3, 4]);
  approxArray(m, [2, 0, 0, 2, 16, 28]);
});
