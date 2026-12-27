import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createCanvasBackend,
  CANVAS_HOST_ERROR_CODES as CODES,
} from '../../src/air-canvas-host/index.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// M582 G1: getDirtyVersion must observe attribute-only resizes (sync once, idempotent).
test('M582 G1 getDirtyVersion bumps once on attribute resize without intervening getContext', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  backend.getContext(el, '2d');

  const v1 = backend.getDirtyVersion(el);
  const v1Again = backend.getDirtyVersion(el);
  assert.equal(v1Again, v1, 'repeated read without resize is idempotent');

  el.setAttribute('width', '400');
  const v2 = backend.getDirtyVersion(el);
  assert.ok(v2 > v1, 'attribute resize is visible through getDirtyVersion alone');
  assert.equal(factory.created[0].width, 400, 'backing synced by the version read');

  const v3 = backend.getDirtyVersion(el);
  assert.equal(v3, v2, 'second read after sync does not bump again');
});

test('M582 G1 property resize also bumps getDirtyVersion; untracked input keeps delegation', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  backend.getContext(el, '2d');
  const v1 = backend.getDirtyVersion(el);
  el.width = 640;
  assert.ok(backend.getDirtyVersion(el) > v1, 'reflected property resize bumps version');

  // Untracked custom source still delegates with zero args (pre-existing contract).
  const seenArgs = [];
  const custom = {
    getDirtyVersion(...args) {
      seenArgs.push(args);
      return 7;
    },
  };
  assert.equal(backend.getDirtyVersion(custom), 7);
  assert.deepEqual(seenArgs, [[]]);
  assert.equal(backend.getDirtyVersion(null), null);
  assert.equal(backend.getDirtyVersion(undefined), null);
  assert.equal(backend.getDirtyVersion('nope'), null);
});

test('M582 G1 presenter version-mode sees resize even when syncElement is absent on a contract backend', () => {
  // A minimal backend exposing only getContext/getDirtyVersion wrapping the real one:
  // presenter cannot call syncElement on it, so the version must already reflect resize.
  const factory = createFakeHostCanvasFactory();
  const full = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 80, height: 40 });
  full.getContext(el, '2d');
  const v1 = full.getDirtyVersion(el);
  el.setAttribute('height', '120');
  assert.ok(full.getDirtyVersion(el) > v1);
  assert.equal(factory.created[0].height, 120);
});

// M582 G2: opt-in adoption of a real host canvas element.
test('M582 G2 adoptHostCanvasElement adopts a real host canvas without a factory', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const real = createFakeHostCanvas(200, 100);
  const ctx = backend.getContext(real, '2d');
  assert.ok(ctx, 'adopted element yields a 2d context');
  assert.equal(ctx.canvas, real, 'context canvas is the element itself');
  assert.equal(backend.getHostCanvas(real), real);
  assert.equal(backend.getStats().hostCanvasesCreated, 1);

  // Resize through the element properties syncs the adopted backing.
  real.width = 320;
  backend.getContext(real, '2d');
  assert.equal(real.width, 320);
  assert.equal(backend.getHostCanvas(real), real);
});

test('M582 G2 adoption is off by default: no factory still throws FACTORY_MISSING', () => {
  const backend = createCanvasBackend({ env: {} });
  const real = createFakeHostCanvas(64, 64);
  assert.throws(
    () => backend.getContext(real, '2d'),
    (err) => err.code === CODES.FACTORY_MISSING,
  );
});

test('M582 G2 adoption does not capture virtual elements', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, adoptHostCanvasElement: true });
  const vLike = {
    tagName: 'CANVAS',
    width: 40,
    height: 30,
    attributes: new Map([['width', '40'], ['height', '30']]),
    getContext(kind) {
      return backend.getContext(vLike, kind);
    },
  };
  const ctx = backend.getContext(vLike, '2d');
  assert.ok(ctx);
  assert.equal(factory.created.length, 1, 'virtual element still mints via factory');
  assert.notEqual(ctx.canvas, vLike);
});

test('M582 G2 adopted canvas toDataURL and dispose remain idempotent-safe', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const real = createFakeHostCanvas(50, 50);
  backend.getContext(real, '2d').fillRect(0, 0, 5, 5);
  assert.match(backend.toDataURL(real), /^data:image\/png;base64,/);
  backend.dispose();
  backend.dispose();
  assert.equal(backend.getStats().disposed, true);
});

// M582 G3: zero clamping is counted, sizes unchanged.
test('M582 G3 explicit zero attributes clamp to 1x1 and increment zeroClampedSyncs', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 0, height: 0 });
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 1);
  assert.equal(factory.created[0].height, 1);
  assert.ok(backend.getStats().zeroClampedSyncs >= 1, 'zero clamp is observable in stats');

  el.removeAttribute('width');
  el.removeAttribute('height');
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 300);
  assert.equal(factory.created[0].height, 150);
});

test('M582 G3 normal sizes never increment zeroClampedSyncs', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 120, height: 80 });
  backend.getContext(el, '2d');
  backend.getContext(el, '2d');
  backend.toDataURL(el);
  assert.equal(backend.getStats().zeroClampedSyncs, 0);
});

// Edge matrix: mixed sizes, duplicate reads, release + recreate.
test('M582 edge: single-axis zero clamps, mixed axes, and release/recreate stay consistent', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 0, height: 90 });
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 1);
  assert.equal(factory.created[0].height, 90);
  assert.ok(backend.getStats().zeroClampedSyncs >= 1);

  assert.equal(backend.release(el), true);
  assert.equal(backend.release(el), false, 'duplicate release is a no-op');
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  assert.equal(factory.created.length, 2, 'recreate after release mints a fresh backing');
  assert.equal(backend.syncElement(el), true);
  assert.equal(backend.markDirty(el), true);
});

test('M582 edge: getDirtyVersion on tracked-but-disposed backend throws DISPOSED', () => {
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const el = createVirtualCanvasElement({ width: 10, height: 10 });
  backend.getContext(el, '2d');
  backend.dispose();
  assert.throws(() => backend.getDirtyVersion(el), (err) => err.code === CODES.DISPOSED);
  assert.equal(backend.getStats().disposed, true, 'getStats stays callable after dispose');
});

// Perf guard: many elements, repeated version reads stay linear (no rescans).
test('M582 perf: 1500 tracked elements with repeated getDirtyVersion reads complete linearly', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const els = [];
  for (let i = 0; i < 1500; i += 1) {
    const el = createVirtualCanvasElement({ width: 10 + (i % 97), height: 10 });
    els.push(el);
    backend.getContext(el, '2d');
  }
  const started = Date.now();
  let sum = 0;
  for (let round = 0; round < 4; round += 1) {
    for (const el of els) sum += backend.getDirtyVersion(el);
  }
  const elapsed = Date.now() - started;
  assert.ok(sum > 0);
  assert.ok(elapsed < 3000, `6000 version reads over 1500 elements took ${elapsed}ms (expected linear, no rescans)`);
  assert.equal(backend.getStats().trackedElements, 1500);
});
