import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const {
  createLayerCompositor,
  computeGroupPaintBounds,
  shadowOutsetFor,
  filterBlurOutset,
  parseShadowOutsetInput,
  GROUP_LAYER_MAX_DIMENSION,
} = await import(srcModuleUrl('group-layer.mjs'));

const PARENT = { x: 100, y: 50, width: 80, height: 40 };

function setup(options = {}) {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, viewport: [0, 0, 800, 600], ...options });
  const acquireSizes = [];
  const origAcquire = pool.acquire.bind(pool);
  pool.acquire = (req) => {
    acquireSizes.push([req.width, req.height]);
    return origAcquire(req);
  };
  return { env, pool, comp, acquireSizes };
}

test('m1045: shadow outset formula covers offset + 3*sigma for drop-shadow 0 10px blur 30', () => {
  // sigma = blur/2 = 15 -> 3*sigma = 45; plus hypot(0,10) = 10 -> 55.
  const outset = shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 });
  assert.equal(outset, 55);
  assert.ok(outset >= 10 + 3 * 15, 'outset >= offset + 3*sigma');
  assert.equal(filterBlurOutset(30), 45);
  assert.equal(filterBlurOutset(0), 0);
  assert.equal(filterBlurOutset(-5), 0);
  assert.equal(shadowOutsetFor({ offsetX: 3, offsetY: 4, blur: 0, spread: 2 }), 7);
  assert.equal(shadowOutsetFor({}), 0);
});

test('m1045: CSS shadow parsing handles color-first order, spread and structured objects', () => {
  assert.deepEqual(parseShadowOutsetInput('0 10px 30px red'),
    { offsetX: 0, offsetY: 10, blur: 30, spread: 0 });
  assert.deepEqual(parseShadowOutsetInput('#000 2px 3px 4px 5px'),
    { offsetX: 2, offsetY: 3, blur: 4, spread: 5 });
  assert.deepEqual(parseShadowOutsetInput('inset 1px -2px'),
    { offsetX: 1, offsetY: -2, blur: 0, spread: 0 });
  assert.deepEqual(parseShadowOutsetInput({ dx: 5, dy: -5, blurRadius: 10, spread: 1 }),
    { offsetX: 5, offsetY: -5, blur: 10, spread: 1 });
  assert.equal(parseShadowOutsetInput('none'), null);
  assert.equal(parseShadowOutsetInput('10px'), null);
  assert.equal(parseShadowOutsetInput(42), null);
  assert.equal(parseShadowOutsetInput(null), null);
});

test('m1045: union includes child drop-shadow halo outside the parent box (>= offset + 3*sigma)', () => {
  const child = { bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px rgba(0,0,0,0.5))' };
  const bounds = computeGroupPaintBounds(PARENT, [child]);
  const outset = shadowOutsetFor({ offsetX: 0, offsetY: 10, blur: 30 }); // 55
  assert.deepEqual(bounds, {
    x: 100 - outset, y: 50 - outset,
    width: 80 + outset * 2, height: 40 + outset * 2,
  });
  // The halo spills past every parent edge: no hard clip at the border-box.
  assert.ok(bounds.x < PARENT.x && bounds.y < PARENT.y);
  assert.ok(bounds.x + bounds.width > PARENT.x + PARENT.width);
  assert.ok(bounds.y + bounds.height > PARENT.y + PARENT.height);
  // Bottom reach specifically covers offsetY (10) + 3*sigma (45).
  assert.ok(bounds.y + bounds.height - (PARENT.y + PARENT.height) >= 10 + 45);
});

test('m1045: box-shadow / text-shadow / blur() children expand the union; descriptor forms agree', () => {
  const viaString = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }]);
  const viaObject = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: 0, offsetY: 10, blur: 30 } }]);
  const viaDropShadow = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }]);
  assert.deepEqual(viaObject, viaString);
  assert.deepEqual(viaDropShadow, viaString);

  const text = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], textShadow: '0 10px 30px red' }]);
  assert.deepEqual(text, viaString);

  const blur = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], filter: 'blur(20px)' }]);
  assert.deepEqual(blur, { x: 70, y: 20, width: 140, height: 100 });

  // functions[] descriptor form parses the same drop-shadow value.
  const viaFns = computeGroupPaintBounds(PARENT, [{
    bounds: [100, 50, 80, 40],
    filter: { functions: [{ name: 'drop-shadow', value: '0 10px 30px red' }] },
  }]);
  assert.deepEqual(viaFns, viaString);

  // A nested child rect outside the parent still unions in.
  const nested = computeGroupPaintBounds(PARENT,
    [{ bounds: [150, 70, 60, 50], filter: 'blur(10px)' }]);
  assert.ok(nested.x + nested.width >= 150 + 60 + 15);
  assert.ok(nested.y + nested.height >= 70 + 50 + 15);
});

test('m1045: NaN/Infinity/huge shadow geometry is guarded by the texture-dimension cap', () => {
  const huge = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: 0, offsetY: 0, blur: 1e9 } }]);
  assert.equal(huge.width, GROUP_LAYER_MAX_DIMENSION * 2);
  assert.equal(huge.height, GROUP_LAYER_MAX_DIMENSION * 2);
  assert.ok([huge.x, huge.y, huge.width, huge.height].every(Number.isFinite));

  const nanChild = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], boxShadow: { offsetX: Number.NaN, offsetY: 0, blur: 10 } }]);
  assert.deepEqual(nanChild, PARENT, 'unreadable shadow contributes only the base rect');

  const infBlur = computeGroupPaintBounds(PARENT,
    [{ bounds: [100, 50, 80, 40], filter: { functions: [{ name: 'blur', value: Infinity }] } }]);
  // Infinity blur fails the px parse -> no outset -> parent rect only.
  assert.deepEqual(infBlur, PARENT);

  assert.equal(computeGroupPaintBounds(null, []), null);
  assert.deepEqual(computeGroupPaintBounds(PARENT, []), PARENT);
  assert.deepEqual(computeGroupPaintBounds(PARENT), PARENT);
});

test('m1045: beginGroup auto-expands the layer FBO for child outsets (no extent passed)', () => {
  const { env, pool, comp, acquireSizes } = setup();
  const h = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
  });
  assert.deepEqual(h.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  assert.deepEqual(h.contentOffsetPx, [55, 55]);
  assert.deepEqual(h.quadSizePx, [190, 150]);
  assert.deepEqual(acquireSizes[0], [190, 150], 'FBO allocated at the expanded size, not the parent box');
  assert.equal(h.rect.width, 80, 'content rect stays the parent border-box');
  const snap = comp.getStackSnapshot();
  assert.deepEqual(snap[0].layerRect, { x: 45, y: -5, width: 190, height: 150 });
  const params = comp.endGroup(h);
  assert.deepEqual(params.layerSize, [190, 150]);
  assert.deepEqual(params.contentOffsetPx, [55, 55]);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: overflow:hidden clipRect bounds the expanded layer to the clip (contrast case)', () => {
  const { env, pool, comp } = setup();
  const clipped = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
    clipRect: [100, 50, 80, 40],
  });
  assert.deepEqual(clipped.layerRect, { x: 100, y: 50, width: 80, height: 40 },
    'halo is clipped back to the overflow clip; the backing store never exceeds it');
  assert.deepEqual(clipped.clipRect, { x: 100, y: 50, width: 80, height: 40 });
  comp.endGroup(clipped);

  // Partial clip: keeps the in-clip part of the halo, drops the rest.
  const partial = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'drop-shadow(0 10px 30px red)' }],
    clipRect: [80, 30, 140, 100],
  });
  assert.deepEqual(partial.layerRect, { x: 80, y: 30, width: 140, height: 100 });
  assert.deepEqual(partial.contentOffsetPx, [20, 20]);
  comp.endGroup(partial);

  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: explicit extent wins over auto-expansion; clip-only group stays legacy-sized', () => {
  const { env, pool, comp } = setup();
  const withExtent = comp.beginGroup({
    opacity: 1,
    bounds: [10, 20, 100, 60],
    extent: [0, 10, 130, 90],
    children: [{ bounds: [10, 20, 100, 60], filter: 'drop-shadow(0 10px 30px red)' }],
  });
  assert.deepEqual(withExtent.layerRect, { x: 0, y: 10, width: 130, height: 90 });
  assert.deepEqual(withExtent.contentOffsetPx, [10, 10]);
  comp.endGroup(withExtent);

  const clipOnly = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    clipRect: [0, 0, 800, 600],
  });
  assert.deepEqual(clipOnly.layerRect, { x: 100, y: 50, width: 80, height: 40 });
  assert.equal(clipOnly.quadSizePx, null, 'no outset sources -> legacy single-rect layer');
  comp.endGroup(clipOnly);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: group own filter blur/drop-shadow expands without children; identity stays legacy', () => {
  const { env, pool, comp } = setup();
  const blurred = comp.beginGroup({
    opacity: 1,
    bounds: [100, 50, 80, 40],
    filter: 'blur(20px)',
  });
  assert.deepEqual(blurred.layerRect, { x: 70, y: 20, width: 140, height: 100 });
  comp.endGroup(blurred);

  const shadowed = comp.beginGroup({
    opacity: 1,
    bounds: [100, 50, 80, 40],
    filter: 'drop-shadow(0 10px 30px red)',
  });
  assert.deepEqual(shadowed.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  comp.endGroup(shadowed);

  const identity = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    filter: 'brightness(1)',
  });
  assert.deepEqual(identity.layerRect, { x: 100, y: 50, width: 80, height: 40 });
  assert.equal(identity.quadSizePx, null);
  comp.endGroup(identity);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: malformed clipRect and disjoint clip fail closed before acquire', () => {
  const { env, pool, comp, acquireSizes } = setup();
  assert.throws(() => comp.beginGroup({
    opacity: 0.5, bounds: [100, 50, 80, 40], clipRect: [Number.NaN, 0, 10, 10],
  }), RangeError);
  assert.throws(() => comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], filter: 'blur(10px)' }],
    clipRect: [400, 400, 50, 50],
  }), /does not intersect/);
  assert.equal(acquireSizes.length, 0, 'no FBO acquired on failure');
  assert.equal(comp.getStackDepth(), 0);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});

test('m1045: nested overflow:hidden contrast — inner expanded layer clipped by its own clipRect', () => {
  const { env, pool, comp } = setup();
  const outer = comp.beginGroup({ opacity: 1, bounds: [0, 0, 400, 300] });
  const innerPlain = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }],
  });
  assert.deepEqual(innerPlain.layerRect, { x: 45, y: -5, width: 190, height: 150 });
  comp.endGroup(innerPlain);

  const innerClipped = comp.beginGroup({
    opacity: 0.5,
    bounds: [100, 50, 80, 40],
    children: [{ bounds: [100, 50, 80, 40], boxShadow: '0 10px 30px red' }],
    clipRect: [100, 50, 80, 40],
  });
  assert.deepEqual(innerClipped.layerRect, { x: 100, y: 50, width: 80, height: 40 });
  comp.endGroup(innerClipped);
  comp.endGroup(outer);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
});
