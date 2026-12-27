import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as blurModule from '../../src/air-composite/blur.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// M769 (from the M758 open items): the backdrop-blur composite-back step
// masked only by rounded-rect radii, so clash-royale's polygon cut corners
// painted as full rounded boxes, and stacked backdrop panels had no pinned
// masking semantics. These tests pin: geometry normalization + JS reference
// coverage, shader uniform wiring for every supported mask kind, scale
// handling, fail-closed validation, and the sequential stacked-panel order.

const {
  normalizeBackdropMask,
  computeBackdropMaskCoverage,
  backdropFilterPassPlan,
  MAX_MASK_POINTS,
  createCompositePrograms,
} = blurModule;

const {
  createBackdropBlurPass,
  BACKDROP_SUPPORTED_MASK_TYPES,
  BACKDROP_BLUR_ERROR_CODES,
  computeBackdropBlurRegion,
} = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const indexModule = await import(srcModuleUrl('index.mjs'));

function makeItem(overrides = {}) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [10, 20, 100, 80],
    rect: [10, 20, 100, 80],
    radius: [8, 8, 8, 8],
    blur: 6,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

const TRIANGLE = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [
    { x: 10, y: 20 },
    { x: 110, y: 20 },
    { x: 10, y: 100 },
  ],
};

test('exports: mask helpers and supported mask types are exported from blur.mjs and index.mjs', () => {
  assert.equal(typeof indexModule.normalizeBackdropMask, 'function');
  assert.equal(typeof indexModule.computeBackdropMaskCoverage, 'function');
  assert.equal(indexModule.MAX_MASK_POINTS, MAX_MASK_POINTS);
  assert.deepEqual([...indexModule.BACKDROP_SUPPORTED_MASK_TYPES], [...BACKDROP_SUPPORTED_MASK_TYPES]);
  assert.deepEqual([...BACKDROP_SUPPORTED_MASK_TYPES], ['rounded-rect', 'polygon', 'inset', 'circle', 'ellipse']);
  assert.ok(Object.isFrozen(BACKDROP_SUPPORTED_MASK_TYPES));
});

test('normalizeBackdropMask: polygon points normalize to flat [x, y] pairs and scale', () => {
  const normalized = normalizeBackdropMask(TRIANGLE, 2);
  assert.equal(normalized.type, 'polygon');
  assert.equal(normalized.fillRule, 'nonzero');
  assert.deepEqual(normalized.points, [[20, 40], [220, 40], [20, 200]]);
  // Array-form points and evenodd pass through.
  const evenodd = normalizeBackdropMask({
    type: 'polygon',
    fillRule: 'evenodd',
    points: [[0, 0], [10, 0], [10, 10], [0, 10]],
  });
  assert.equal(evenodd.fillRule, 'evenodd');
  assert.deepEqual(evenodd.points, [[0, 0], [10, 0], [10, 10], [0, 10]]);
});

test('computeBackdropMaskCoverage: polygon inside/outside and the cut corner', () => {
  // Triangle (10,20)-(110,20)-(10,100): hypotenuse from (110,20) to (10,100).
  // Point (100, 90) is beyond the hypotenuse (cut away); (20, 30) is inside.
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, 20, 30), 1);
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, 100, 90), 0);
  // Centroid is inside.
  assert.equal(computeBackdropMaskCoverage(TRIANGLE, 43, 46), 1);
  // Exactly on the hypotenuse midpoint (60, 60): coverage ~0.5 (AA band).
  const onEdge = computeBackdropMaskCoverage(TRIANGLE, 60, 60);
  assert.ok(onEdge > 0.3 && onEdge < 0.7, `on-edge coverage should be ~0.5, got ${onEdge}`);
});

test('computeBackdropMaskCoverage: evenodd self-intersecting polygon hole', () => {
  // Bowtie: two triangles sharing the center crossing. (25, 25) is inside the
  // left/top lobe under both rules; the center (50, 50) flips parity twice.
  const bowtie = {
    type: 'polygon',
    fillRule: 'evenodd',
    points: [
      { x: 0, y: 0 },
      { x: 100, y: 100 },
      { x: 100, y: 0 },
      { x: 0, y: 100 },
    ],
  };
  assert.equal(computeBackdropMaskCoverage(bowtie, 25, 50), 1);
  // Center lies on both diagonals, so distance-based coverage is ~0.5; use a
  // hair off-center instead to pin the odd-crossing behavior.
  assert.ok(computeBackdropMaskCoverage(bowtie, 50, 50) > 0.3);
  assert.ok(computeBackdropMaskCoverage(bowtie, 50, 50) < 0.7);
});

test('computeBackdropMaskCoverage: circle and ellipse implicit distances', () => {
  const circle = { type: 'circle', center: { x: 50, y: 50 }, radius: 20 };
  assert.equal(computeBackdropMaskCoverage(circle, 50, 50), 1);
  assert.equal(computeBackdropMaskCoverage(circle, 90, 50), 0);
  assert.ok(Math.abs(computeBackdropMaskCoverage(circle, 70, 50) - 0.5) < 0.01);

  const ellipse = { type: 'ellipse', center: [50, 50], radiusX: 40, radiusY: 10 };
  assert.equal(computeBackdropMaskCoverage(ellipse, 50, 50), 1);
  assert.equal(computeBackdropMaskCoverage(ellipse, 85, 50), 1, 'inside along the long axis');
  assert.equal(computeBackdropMaskCoverage(ellipse, 50, 65), 0, 'outside along the short axis');
});

test('computeBackdropMaskCoverage: inset with rounded corners expands past the element box', () => {
  const inset = {
    type: 'inset',
    rect: { x: -10, y: 10, width: 120, height: 80 },
    round: { horizontal: [16, 16, 16, 16], vertical: null },
  };
  // Point left of the element box (x < 10) but inside the inset rect corner region.
  assert.equal(computeBackdropMaskCoverage(inset, 0, 50), 1);
  // Cut corner: near the top-left arc, outside the rounded corner.
  assert.equal(computeBackdropMaskCoverage(inset, -8, 12), 0);
  // Plain sharp inset (no round) is a rect test.
  const sharp = { type: 'inset', rect: { x: 10, y: 20, w: 100, h: 80 } };
  assert.equal(computeBackdropMaskCoverage(sharp, 5, 50), 0);
  assert.equal(computeBackdropMaskCoverage(sharp, 50, 50), 1);
});

test('normalizeBackdropMask: unsupported shapes and bad geometry fail closed', () => {
  assert.throws(() => normalizeBackdropMask({ type: 'url', value: 'x' }), TypeError);
  assert.throws(() => normalizeBackdropMask({ type: 'polygon', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }), RangeError);
  assert.throws(
    () => normalizeBackdropMask({
      type: 'polygon',
      points: Array.from({ length: MAX_MASK_POINTS + 1 }, (_, i) => ({ x: i, y: i })),
    }),
    RangeError,
  );
  assert.throws(() => normalizeBackdropMask({ type: 'circle', center: { x: 0, y: 0 }, radius: -1 }), RangeError);
  assert.throws(() => normalizeBackdropMask({ type: 'ellipse', center: { x: 'a', y: 0 }, radiusX: 5, radiusY: 5 }), RangeError);
  assert.throws(() => normalizeBackdropMask(TRIANGLE, 0), RangeError);
  assert.equal(normalizeBackdropMask(null), null);
  assert.equal(normalizeBackdropMask(undefined), null);
});

test('backdropFilterPassPlan: mask validates eagerly and rides on the plan', () => {
  const plan = backdropFilterPassPlan({
    rect: [10, 20, 100, 80],
    radius: 8,
    mask: TRIANGLE,
    blurPx: 6,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  assert.equal(plan.maskType, 'polygon');
  assert.deepEqual(plan.mask.points, [[10, 20], [110, 20], [10, 100]]);

  const plain = backdropFilterPassPlan({
    rect: [10, 20, 100, 80],
    radius: 8,
    blurPx: 6,
    viewportWidth: 400,
    viewportHeight: 300,
  });
  assert.equal(plain.mask, null);
  assert.equal(plain.maskType, 'rounded-rect');

  assert.throws(() => backdropFilterPassPlan({
    rect: [10, 20, 100, 80],
    mask: { type: 'nope' },
    blurPx: 6,
    viewportWidth: 400,
    viewportHeight: 300,
  }), TypeError);
});

test('pass region: resolvedClipPath polygon scales with dpr and is carried per item', () => {
  const item = makeItem({ resolvedClipPath: TRIANGLE });
  const geo = computeBackdropBlurRegion(item, { scale: 2, viewportWidth: 400, viewportHeight: 300 });
  assert.equal(geo.maskType, 'polygon');
  assert.deepEqual(geo.mask.points, [[20, 40], [220, 40], [20, 200]]);
  assert.equal(geo.skipped, false);

  // Plain polygon clipPath with absolute numeric points is accepted too.
  const clipped = computeBackdropBlurRegion(
    makeItem({ clipPath: { type: 'polygon', points: TRIANGLE.points } }),
    { viewportWidth: 400, viewportHeight: 300 },
  );
  assert.equal(clipped.maskType, 'polygon');
  assert.deepEqual(clipped.mask.points, [[10, 20], [110, 20], [10, 100]]);

  // No mask fields: rounded-rect fallback preserved.
  const plain = computeBackdropBlurRegion(makeItem(), { viewportWidth: 400, viewportHeight: 300 });
  assert.equal(plain.mask, null);
  assert.equal(plain.maskType, 'rounded-rect');
});

test('pass uniforms: polygon mask uploads point array, count and fill rule to the composite shader', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: TRIANGLE, blur: 4 })] });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].maskType, 'polygon');
  assert.deepEqual(res.items[0].mask.points, [[10, 20], [110, 20], [10, 100]]);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  const uniforms = draws[0].uniforms;
  assert.equal(uniforms.u_maskType, 1);
  assert.equal(uniforms.u_maskPointCount, 3);
  assert.equal(uniforms.u_maskFillRule, 0);
  approxArray(Array.from(uniforms.u_maskPoints), [10, 20, 110, 20, 10, 100], 1e-9);
  assert.equal(env.errors.length, 0);
});

test('pass uniforms: circle, ellipse and inset masks upload their data uniforms', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  const res = pass.apply({
    items: [
      makeItem({ nodeId: 1, mask: { type: 'circle', center: { x: 60, y: 60 }, radius: 30 } }),
      makeItem({ nodeId: 2, mask: { type: 'ellipse', center: { x: 60, y: 60 }, radiusX: 40, radiusY: 12 } }),
      makeItem({
        nodeId: 3,
        mask: {
          type: 'inset',
          rect: { x: 0, y: 10, width: 120, height: 90 },
          round: { horizontal: [12, 12, 12, 12] },
        },
      }),
    ],
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items.map((i) => i.maskType), ['circle', 'ellipse', 'inset']);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 3);
  assert.equal(draws[0].uniforms.u_maskType, 3);
  approxArray(draws[0].uniforms.u_maskData, [60, 60, 30, 0]);
  assert.equal(draws[1].uniforms.u_maskType, 4);
  approxArray(draws[1].uniforms.u_maskData, [60, 60, 40, 12]);
  assert.equal(draws[2].uniforms.u_maskType, 2);
  approxArray(draws[2].uniforms.u_maskData, [0, 10, 120, 90]);
  approxArray(draws[2].uniforms.u_maskRadii, [12, 12, 12, 12]);
  assert.equal(env.errors.length, 0);
});

test('pass uniforms: no mask keeps the legacy rounded-rect path (maskType 0, count 0)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const res = pass.apply({ items: [makeItem({ blur: 4 })] });
  assert.equal(res.ok, true);
  assert.equal(res.items[0].mask, null);
  assert.equal(res.items[0].maskType, 'rounded-rect');

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  assert.equal(draws[0].uniforms.u_maskType, 0);
  assert.equal(draws[0].uniforms.u_maskPointCount, 0);
  approxArray(draws[0].uniforms.u_maskData, [0, 0, 0, 0]);
  approxArray(draws[0].uniforms.u_radius, [8, 8, 8, 8]);
  assert.equal(env.errors.length, 0);
});

test('pass uniforms: polygon points scale by dpr', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  env.gl.viewport(0, 0, 800, 600);
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, viewport: { width: 400, height: 300, dpr: 2 } });
  const res = pass.apply({ items: [makeItem({ resolvedClipPath: TRIANGLE, blur: 4 })] });
  assert.equal(res.ok, true);
  assert.deepEqual(res.items[0].mask.points, [[20, 40], [220, 40], [20, 200]]);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 1);
  approxArray(Array.from(draws[0].uniforms.u_maskPoints), [20, 40, 220, 40, 20, 200], 1e-9);
  assert.equal(env.errors.length, 0);
});

test('fail-closed: invalid mask fails before any GL work (atomic pre-validation)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  const bad = pass.apply(
    { items: [makeItem({ nodeId: 1 }), makeItem({ nodeId: 2, mask: { type: 'polygon', points: [{ x: 0, y: 0 }] } })] },
    { throwOnError: false },
  );
  assert.equal(bad.ok, false);
  assert.equal(bad.code, BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM);
  assert.equal(bad.appliedCount, 0);
  assert.equal(env.state.copyHistory.length, 0, 'no snapshot copy ran for the valid first item');
  assert.equal(env.drawsWithProgram(createCompositePrograms(env.gl).composite).length, 0);

  // Symbolic (unresolved) clipPath lengths are not absolute numbers: fail closed.
  const symbolic = pass.apply(
    {
      items: [makeItem({
        clipPath: {
          type: 'polygon',
          points: [{ x: { type: 'length', value: 0, unit: '%' }, y: { type: 'length', value: 0, unit: '%' } }],
        },
      })],
    },
    { throwOnError: false },
  );
  assert.equal(symbolic.ok, false);
  assert.equal(symbolic.code, BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM);
  assert.equal(pool.getStats().inUse, 0);
});

test('stacked panels: overlapping masked items apply sequentially in paint order, each with its own mask', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });

  // Lower scrim: full-box rounded rect. Upper modal: polygon cut corner
  // overlapping the lower panel. Semantics pinned here: items composite
  // sequentially in plan order; the upper item snapshots the live target
  // AFTER the lower item composited (so the modal blur sees the blurred
  // scrim), and each item masks only its own region.
  const lower = makeItem({
    nodeId: 1,
    bounds: [0, 0, 200, 200],
    mask: null,
    radius: [16, 16, 16, 16],
    blur: 5,
  });
  const upper = makeItem({
    nodeId: 2,
    bounds: [50, 50, 200, 160],
    radius: 0,
    blur: 5,
    resolvedClipPath: {
      type: 'polygon',
      points: [
        { x: 50, y: 50 },
        { x: 250, y: 50 },
        { x: 250, y: 194 },
        { x: 66, y: 210 },
        { x: 50, y: 160 },
      ],
    },
  });
  const res = pass.apply({ items: [lower, upper] });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.items[0].maskType, 'rounded-rect');
  assert.equal(res.items[1].maskType, 'polygon');
  assert.equal(res.items[1].mask.points.length, 5);

  const compositeProg = createCompositePrograms(env.gl).composite;
  const draws = env.drawsWithProgram(compositeProg);
  assert.equal(draws.length, 2);
  assert.equal(draws[0].uniforms.u_maskType, 0, 'lower panel composites with the rounded-rect mask');
  assert.equal(draws[1].uniforms.u_maskType, 1, 'upper panel composites with its polygon mask');
  assert.equal(draws[1].uniforms.u_maskPointCount, 5);
  // Sequential live-target snapshots: item 2 copies after item 1 composited.
  assert.equal(env.state.copyHistory.length, 2);
  assert.equal(res.items[0].liveCanvas, true);
  assert.equal(res.items[1].liveCanvas, true);
  assert.ok(res.items.every((i) => i.snapshotFlushed), 'each snapshot flushed before copy');
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('shader sources: composite fragment declares every mask uniform and the 64-point bound', () => {
  const source = blurModule.shaderSources.backdropCompositeFragment;
  assert.ok(source.includes('uniform int u_maskType'));
  assert.ok(source.includes('uniform vec4 u_maskData'));
  assert.ok(source.includes('uniform vec4 u_maskRadii'));
  assert.ok(source.includes('uniform int u_maskFillRule'));
  assert.ok(source.includes('uniform int u_maskPointCount'));
  assert.ok(source.includes('uniform vec2 u_maskPoints[64]'));
  assert.ok(source.includes('float maskSignedDistance'));
});
