import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SNAPSHOT_PARAMS,
  createGlStateGuard,
} from '../../src/air-platform/gl-state-guard.mjs';
import { MOCK_GL_CONSTANTS as C, createMockGl } from './helpers.mjs';

function opsSince(gl, startIndex) {
  return gl.calls.slice(startIndex).filter((c) => c[0] !== 'getParameter');
}

test('SNAPSHOT_PARAMS is frozen and lists the state parameters restored after a UI pass', () => {
  assert.equal(Object.isFrozen(SNAPSHOT_PARAMS), true);
  for (const name of ['VIEWPORT', 'BLEND', 'COLOR_WRITEMASK', 'DEPTH_WRITEMASK', 'DEPTH_TEST', 'CULL_FACE', 'STENCIL_TEST', 'FRAMEBUFFER_BINDING']) {
    assert.ok(SNAPSHOT_PARAMS.includes(name), `expected ${name} in SNAPSHOT_PARAMS`);
  }
});

test('beforeUiPass applies UI state in the required order', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [] });
  guard.beforeUiPass();
  assert.deepEqual(gl.calls, [
    ['viewport', 0, 0, 1280, 720],
    ['disable', C.DEPTH_TEST],
    ['disable', C.CULL_FACE],
    ['disable', C.STENCIL_TEST],
    ['enable', C.BLEND],
    ['blendFuncSeparate', C.ONE, C.ONE_MINUS_SRC_ALPHA, C.ONE, C.ONE_MINUS_SRC_ALPHA],
    ['colorMask', true, true, true, true],
    ['depthMask', false],
    ['bindFramebuffer', C.FRAMEBUFFER, null],
  ]);
});

test('stencil:false leaves STENCIL_TEST untouched during the UI pass', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: [], stencil: false });
  guard.beforeUiPass();
  const ops = gl.calls;
  assert.equal(ops.some((c) => c[0] === 'disable' && c[1] === C.STENCIL_TEST), false);
  assert.equal(ops.filter((c) => c[0] === 'disable').length, 2);
  assert.deepEqual(ops.filter((c) => c[0] === 'disable').map((c) => c[1]), [C.DEPTH_TEST, C.CULL_FACE]);
});

test('explicit width/height override viewport dimensions; canvas size is the fallback', () => {
  const gl1 = createMockGl();
  const guard1 = createGlStateGuard({ gl: gl1, snapshotKeys: [], width: 320, height: 240 });
  guard1.beforeUiPass();
  assert.deepEqual(gl1.calls[0], ['viewport', 0, 0, 320, 240]);

  const gl2 = createMockGl({ drawingBufferWidth: undefined, drawingBufferHeight: undefined, canvasWidth: 640, canvasHeight: 360 });
  delete gl2.drawingBufferWidth;
  delete gl2.drawingBufferHeight;
  const guard2 = createGlStateGuard({ gl: gl2, snapshotKeys: [] });
  guard2.beforeUiPass();
  assert.deepEqual(gl2.calls[0], ['viewport', 0, 0, 640, 360]);
});

test('default snapshot captures every SNAPSHOT_PARAMS value via getParameter and restores on afterUiPass', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl });
  guard.beforeUiPass();

  const gets = gl.calls.filter((c) => c[0] === 'getParameter').map((c) => c[1]);
  assert.equal(gets.length, SNAPSHOT_PARAMS.length);
  assert.deepEqual(gets, SNAPSHOT_PARAMS.map((name) => C[name]));

  const beforeAfter = gl.calls.length;
  guard.afterUiPass();
  const restoreCalls = gl.calls.slice(beforeAfter);

  assert.deepEqual(restoreCalls, [
    ['bindFramebuffer', C.FRAMEBUFFER, { id: 'initial-fbo' }],
    ['setParameter', C.STENCIL_TEST, false],
    ['setParameter', C.CULL_FACE, true],
    ['setParameter', C.DEPTH_TEST, true],
    ['depthMask', true],
    ['colorMask', true, true, true, true],
    ['setParameter', C.BLEND_DST_ALPHA, 0],
    ['setParameter', C.BLEND_SRC_ALPHA, C.ONE],
    ['setParameter', C.BLEND_DST_RGB, 0],
    ['setParameter', C.BLEND_SRC_RGB, C.ONE],
    ['setParameter', C.BLEND, false],
    ['setParameter', C.SCISSOR_TEST, false],
    ['viewport', 0, 0, 1280, 720],
  ]);
});

test('custom snapshotKeys limits capture and restore to listed parameters', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['SCISSOR_TEST', 'BLEND'] });
  guard.beforeUiPass();
  assert.deepEqual(
    gl.calls.filter((c) => c[0] === 'getParameter').map((c) => c[1]),
    [C.SCISSOR_TEST, C.BLEND],
  );
  const mark = gl.calls.length;
  guard.afterUiPass();
  assert.deepEqual(gl.calls.slice(mark), [
    ['setParameter', C.BLEND, false],
    ['setParameter', C.SCISSOR_TEST, false],
  ]);
});

test('snapshotKeys: false disables snapshot capture and restore entirely', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: false });
  guard.beforeUiPass();
  assert.equal(gl.calls.some((c) => c[0] === 'getParameter'), false);
  const mark = gl.calls.length;
  guard.afterUiPass();
  assert.equal(gl.calls.length, mark);
  assert.equal(guard.getStats().snapshotCaptures, 0);
  assert.equal(guard.getStats().snapshotRestores, 1);
});

test('runUiPass runs callback with gl, restores state afterwards and returns callback result', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl });
  let observedDuringPass = null;
  const result = guard.runUiPass((g) => {
    observedDuringPass = opsSince(g, 0).length;
    return 'ui-done';
  });
  assert.equal(result, 'ui-done');
  assert.ok(observedDuringPass >= 9);
  const lastCall = gl.calls[gl.calls.length - 1];
  assert.deepEqual(lastCall, ['viewport', 0, 0, 1280, 720]);
  const stats = guard.getStats();
  assert.equal(stats.uiPassCount, 1);
  assert.equal(stats.beforeCount, 1);
  assert.equal(stats.afterCount, 1);
  assert.equal(stats.snapshotCaptures, 1);
  assert.equal(stats.snapshotRestores, 1);
  assert.equal(stats.failures, 0);
  assert.equal(stats.activeDepth, 0);
});

test('runUiPass restores state and rethrows the exact callback error', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl });
  const boom = new Error('ui draw exploded');
  let thrown = null;
  try {
    guard.runUiPass(() => {
      throw boom;
    });
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown, boom);
  const stats = guard.getStats();
  assert.equal(stats.failures, 1);
  assert.equal(stats.snapshotRestores, 1);
  assert.equal(stats.activeDepth, 0);
  assert.deepEqual(gl.calls[gl.calls.length - 1], ['viewport', 0, 0, 1280, 720]);
});

test('runUiPass rejects non-function callbacks without touching GL state', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl });
  assert.throws(() => guard.runUiPass(null), TypeError);
  assert.equal(gl.calls.length, 0);
  assert.equal(guard.getStats().uiPassCount, 0);
});

test('nested before/after passes restore snapshots LIFO', () => {
  const gl = createMockGl();
  const guard = createGlStateGuard({ gl, snapshotKeys: ['BLEND'] });
  const outer = guard.beforeUiPass();
  assert.equal(guard.isActive(), true);
  const inner = guard.beforeUiPass();
  assert.equal(guard.getStats().activeDepth, 2);
  gl.state.set(C.BLEND, 'inner-saved');
  const mark = gl.calls.length;
  guard.afterUiPass(); // pops inner
  assert.deepEqual(gl.calls.slice(mark), [['setParameter', C.BLEND, false]]);
  assert.equal(guard.getStats().activeDepth, 1);
  guard.afterUiPass(outer);
  assert.equal(guard.getStats().activeDepth, 0);
  assert.equal(guard.isActive(), false);
  assert.ok(inner);
});

test('timing stats use the injected clock and resetStats clears counters', () => {
  const gl = createMockGl();
  let t = 100;
  const guard = createGlStateGuard({ gl, snapshotKeys: [], now: () => t });
  guard.runUiPass(() => {
    t += 5;
  });
  guard.runUiPass(() => {
    t += 12;
  });
  let stats = guard.getStats();
  assert.equal(stats.lastRunMs, 12);
  assert.equal(stats.totalRunMs, 17);
  assert.equal(stats.maxRunMs, 12);
  assert.equal(stats.uiPassCount, 2);
  guard.resetStats();
  stats = guard.getStats();
  assert.equal(stats.uiPassCount, 0);
  assert.equal(stats.lastRunMs, null);
  assert.equal(stats.totalRunMs, 0);
});

test('guard validates gl option', () => {
  assert.throws(() => createGlStateGuard({ gl: null }), TypeError);
  assert.throws(() => createGlStateGuard(null), TypeError);
  assert.throws(() => createGlStateGuard({}), TypeError);
});
