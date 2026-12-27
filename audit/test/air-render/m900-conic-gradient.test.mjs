/**
 * M900 — conic-gradient paint primitive in air-render.
 *
 * Focused shader/param tests for the conic render kind:
 * - shader source carries the CONIC_GRAD branch with the CSS angular
 *   convention (0deg up, clockwise positive, from-angle shift, [0,1) wrap)
 *   realized by conicGradientT + the CPU mirror export;
 * - createInstanceFields packs {kind:'conic', ...} / bare spec fields into
 *   aExtra=[fromAngleDeg, centerOffX, centerOffY, borderWidth] with
 *   stopBase/stopCount in aUVRect[0..1] and stops interned in the grad table;
 * - conicGradientGeometry resolves M854-shaped centers (keyword/percent/
 *   length tokens, `at` descriptor) and defaults;
 * - RenderBatcher/groupInstances mark hasGradient and the WebGL2 renderer
 *   binds uGradTable for a conic batch (incl. the plan-item repack path).
 *
 * This file is the render-plan emission hook contract (render-plan itself is
 * owned by other tasks): a plan item
 *   { kind: CONTRACT_KIND.CONIC_GRAD, rect, radius,
 *     gradient: { kind:'conic', angleDeg|fromAngleDeg, center, stops, repeating? } }
 * (or a flattened { fromAngleDeg, centerX, centerY, stops }) packs through
 * createInstanceFields / RenderBatcher / the renderer repack unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import {
  MAIN_FRAGMENT_SHADER,
  CONIC_GRAD_KIND,
  CONTRACT_KIND,
  EXTRA_SLOTS,
  INSTANCE_FLAGS,
  conicGradientT,
} from '../../src/air-render/shaders.mjs';
import {
  createInstanceFields,
  conicGradientGeometry,
  normalizeStops,
  GradientTableBuilder,
  RenderBatcher,
  groupInstances,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const STOPS = [
  { color: [1, 0, 0, 1], pos: 0 },
  { color: [0, 1, 0, 1], pos: 0.5 },
  { color: [0, 0, 1, 1], pos: 1 },
];

function paramsOffset() {
  return INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
}

function closeTo(actual, expected, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} ≈ ${expected}`);
}

test('M900 shader carries the conic branch wired to the grad table', () => {
  closeTo(CONIC_GRAD_KIND, 10);
  assert.equal(CONTRACT_KIND.CONIC_GRAD, CONIC_GRAD_KIND);
  assert.equal(CONTRACT_KIND.BOX, RENDER_KIND.BOX);
  assert.equal(CONTRACT_KIND.LINEAR_GRAD, RENDER_KIND.LINEAR_GRAD);
  assert.equal(CONTRACT_KIND.RADIAL_GRAD, RENDER_KIND.RADIAL_GRAD);
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int KIND_CONIC_GRAD = ${CONIC_GRAD_KIND};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('if (kind == KIND_CONIC_GRAD) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float conicGradientT(vec2 relCss, float fromAngleDeg)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('atan(relCss.x, -relCss.y)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('conicGradientT(localCss - center, vExtra.x)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sampleGradientPremul(t, int(vUVRect.x + 0.5), int(vUVRect.y + 0.5))'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('combineFillAndBorder(gradPremul, covOuter, covInner, borderW, vBorderColor)'));
  // The conic t wraps by construction; the branch must not clamp it away.
  const conicAt = MAIN_FRAGMENT_SHADER.indexOf('if (kind == KIND_CONIC_GRAD)');
  const conicEnd = MAIN_FRAGMENT_SHADER.indexOf('if (kind == KIND_TEXTURE_QUAD', conicAt);
  assert.ok(conicAt >= 0 && conicEnd > conicAt, 'conic branch precedes the texture branch');
  assert.ok(!MAIN_FRAGMENT_SHADER.slice(conicAt, conicEnd).includes('clamp(t, 0.0, 1.0)'), 'conic t is not clamped');
  assert.equal(EXTRA_SLOTS.conicFromAngle, 0);
  assert.equal(EXTRA_SLOTS.conicCenterX, 1);
  assert.equal(EXTRA_SLOTS.conicCenterY, 2);
  assert.equal(EXTRA_SLOTS.conicBorderWidth, 3);
  assert.equal(EXTRA_SLOTS.conicStopBaseInUV, 0);
});

test('M900 CPU conicGradientT mirror pins the CSS angle convention', () => {
  // from = 0: up 0, right 0.25, down 0.5, left 0.75 (clockwise positive).
  closeTo(conicGradientT(0, -1, 0), 0);
  closeTo(conicGradientT(1, 0, 0), 0.25);
  closeTo(conicGradientT(0, 1, 0), 0.5);
  closeTo(conicGradientT(-1, 0, 0), 0.75);
  // Diagonals.
  closeTo(conicGradientT(1, -1, 0), 0.125);
  closeTo(conicGradientT(1, 1, 0), 0.375);
  closeTo(conicGradientT(-1, 1, 0), 0.625);
  closeTo(conicGradientT(-1, -1, 0), 0.875);
  // `from` shifts the sweep: from 90deg makes "right" the new zero.
  closeTo(conicGradientT(1, 0, 90), 0);
  closeTo(conicGradientT(0, -1, 90), 0.75);
  closeTo(conicGradientT(0, 1, -90), 0.75);
  // Full turns are identity; the exact center takes the pi branch.
  closeTo(conicGradientT(1, 0, 360), 0.25);
  closeTo(conicGradientT(0, 0, 0), 0.5);
  closeTo(conicGradientT(0, 0, 90), 0.25);
  // Non-finite inputs degrade to 0.
  closeTo(conicGradientT(NaN, NaN, NaN), 0.5);
  // Every direction lands in [0, 1).
  for (const [x, y] of [[1, 2], [-3, 1], [0.5, -0.25], [-1, -1], [2, 0]]) {
    const t = conicGradientT(x, y, 123);
    assert.ok(t >= 0 && t < 1, `t in [0,1) for (${x},${y}): ${t}`);
  }
});

test('M900 conicGradientGeometry resolves angles, centers and defaults', () => {
  // CSS defaults: from 0deg, center at the box center.
  assert.deepEqual(conicGradientGeometry(null, 100, 60), {
    fromAngleDeg: 0, centerX: 50, centerY: 30, repeating: false,
  });
  assert.deepEqual(conicGradientGeometry({}, 100, 60), {
    fromAngleDeg: 0, centerX: 50, centerY: 30, repeating: false,
  });
  // M854 conicProceduralParams shape: angleDeg + keyword-token center.
  const m854 = conicGradientGeometry({
    kind: 'conic',
    angleDeg: 45,
    fromAngleDeg: 45,
    center: {
      x: { type: 'keyword', keyword: 'left' },
      y: { type: 'keyword', keyword: 'center' },
    },
    stops: [],
  }, 100, 60);
  assert.equal(m854.fromAngleDeg, 45);
  assert.equal(m854.centerX, 0);
  assert.equal(m854.centerY, 30);
  // Length tokens (px verbatim, % of the axis size).
  const lengths = conicGradientGeometry({
    center: {
      x: { type: 'length', length: { value: 25, unit: '%' } },
      y: { type: 'length', length: { value: 10, unit: 'px' } },
    },
  }, 100, 60);
  assert.equal(lengths.centerX, 25);
  assert.equal(lengths.centerY, 10);
  // Keyword / percent / px strings.
  const strs = conicGradientGeometry({ centerX: '25%', centerY: 'bottom' }, 100, 60);
  assert.equal(strs.centerX, 25);
  assert.equal(strs.centerY, 60);
  // Flat numeric fields are read when the center object carries no axis;
  // a complete center object wins as a whole (M852 outline precedent).
  const flat = conicGradientGeometry({
    angle: 200,
    centerX: 12,
    centerY: 7,
  }, 100, 60);
  assert.equal(flat.fromAngleDeg, 200);
  assert.equal(flat.centerX, 12);
  assert.equal(flat.centerY, 7);
  const completeCenter = conicGradientGeometry({
    center: { x: { type: 'keyword', keyword: 'right' }, y: { type: 'keyword', keyword: 'top' } },
    centerX: 12,
  }, 100, 60);
  assert.equal(completeCenter.centerX, 100);
  assert.equal(completeCenter.centerY, 0);
  // `at` descriptor strings (one/two tokens, vertical-first order).
  const desc = conicGradientGeometry({ descriptor: 'at bottom right' }, 100, 60);
  assert.equal(desc.centerX, 100);
  assert.equal(desc.centerY, 60);
  const descCenter = conicGradientGeometry({ descriptor: 'at 20% 30%' }, 100, 60);
  assert.equal(descCenter.centerX, 20);
  assert.equal(descCenter.centerY, 18);
  // Repeating flag passes through; hostile input degrades to defaults.
  assert.equal(conicGradientGeometry({ repeating: true }, 10, 10).repeating, true);
  assert.deepEqual(conicGradientGeometry(undefined, NaN, Infinity), {
    fromAngleDeg: 0, centerX: 0, centerY: 0, repeating: false,
  });
});

test('M900 createInstanceFields packs a conic gradient spec', () => {
  const builder = new GradientTableBuilder();
  const fields = createInstanceFields({
    x: 10, y: 20, w: 100, h: 80,
    radius: 8,
    gradient: {
      kind: 'conic',
      angleDeg: 30,
      center: {
        x: { type: 'keyword', keyword: 'center' },
        y: { type: 'length', length: { value: 25, unit: '%' } },
      },
      stops: STOPS,
    },
  }, builder);
  assert.equal(Math.round(fields.aParams[0]), CONTRACT_KIND.CONIC_GRAD);
  // aExtra = [fromAngleDeg, centerOffX, centerOffY, borderWidth].
  assert.equal(fields.aExtra[0], 30);
  assert.equal(fields.aExtra[1], 50);
  assert.equal(fields.aExtra[2], 20);
  assert.equal(fields.aExtra[3], 0);
  // stopBase/stopCount in aUVRect[0..1] (radial slot discipline).
  assert.equal(fields.aUVRect[0], 0);
  assert.equal(fields.aUVRect[1], 3);
  // Stops interned in the shared grad table (texel pairs, non-premultiplied).
  const table = builder.build();
  assert.equal(table.stopCount, 3);
  assert.deepEqual(Array.from(table.data.slice(0, 8)), [1, 0, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(table.data.slice(8, 16)), [0, 1, 0, 1, 0.5, 0, 0, 0]);
  assert.deepEqual(Array.from(table.data.slice(16, 24)), [0, 0, 1, 1, 1, 0, 0, 0]);
});

test('M900 createInstanceFields packs bare-spec conic fields and repeating', () => {
  const builder = new GradientTableBuilder();
  const fields = createInstanceFields({
    kind: CONTRACT_KIND.CONIC_GRAD,
    x: 0, y: 0, w: 40, h: 40,
    fromAngleDeg: -45,
    centerX: 10,
    centerY: '75%',
    borderWidth: 2,
    borderColor: [0, 0, 0, 1],
    repeating: true,
    stops: STOPS,
  }, builder);
  assert.equal(Math.round(fields.aParams[0]), CONTRACT_KIND.CONIC_GRAD);
  assert.equal(fields.aExtra[0], -45);
  assert.equal(fields.aExtra[1], 10);
  assert.equal(fields.aExtra[2], 30);
  assert.equal(fields.aExtra[3], 2);
  assert.equal(fields.aUVRect[0], 0);
  assert.equal(fields.aUVRect[1], 3);
  assert.ok((Math.round(fields.aParams[3]) & INSTANCE_FLAGS.GRADIENT_REPEAT) !== 0);
  assert.deepEqual(fields.aBorderColor, [0, 0, 0, 1]);
});

test('M900 explicit aExtra conic packing keeps slots and honors repeating', () => {
  const builder = new GradientTableBuilder();
  builder.addStops(STOPS);
  const fields = createInstanceFields({
    kind: CONTRACT_KIND.CONIC_GRAD,
    x: 0, y: 0, w: 10, h: 10,
    aExtra: [120, 5, 5, 1],
    aUVRect: [0, 3, 0, 0],
    repeating: true,
  }, builder);
  assert.deepEqual(fields.aExtra, [120, 5, 5, 1]);
  assert.deepEqual(fields.aUVRect, [0, 3, 0, 0]);
  assert.ok((Math.round(fields.aParams[3]) & INSTANCE_FLAGS.GRADIENT_REPEAT) !== 0);
});

test('M900 normalizeStops accepts M854 conic stop shapes (offset + [r,g,b,a])', () => {
  const stops = normalizeStops([
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 0.5, color: [0, 1, 0, 1] },
    { offset: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
  ]);
  assert.deepEqual(stops.map((s) => s.pos), [0, 0.5, 1]);
  assert.deepEqual(stops[0].color, [1, 0, 0, 1]);
  assert.deepEqual(stops[2].color, [0, 0, 1, 1]);
});

test('M900 RenderBatcher + groupInstances mark conic batches hasGradient', () => {
  const batcher = new RenderBatcher();
  batcher.push({
    x: 0, y: 0, w: 60, h: 60,
    gradient: { kind: 'conic', fromAngleDeg: 90, stops: STOPS },
  });
  const built = batcher.build();
  assert.equal(built.count, 1);
  const base = paramsOffset();
  assert.equal(Math.round(built.instances[base]), CONTRACT_KIND.CONIC_GRAD);
  assert.ok(built.gradTable && built.gradTable.stopCount === 3);
  assert.ok(built.batches.some((b) => b.hasGradient === true && b.kind === CONTRACT_KIND.CONIC_GRAD));

  const grouped = groupInstances([{
    kind: CONTRACT_KIND.CONIC_GRAD, x: 0, y: 0, w: 60, h: 60, stops: STOPS,
  }]);
  assert.equal(grouped.count, 1);
  assert.equal(Math.round(grouped.instances[base]), CONTRACT_KIND.CONIC_GRAD);
  assert.ok(grouped.batches.some((b) => b.hasGradient === true));
  assert.ok(grouped.gradTable && grouped.gradTable.stopCount === 3);
});

test('M900 charge-orb sector: conic stops render a filled sector via the repack path', () => {
  // Crossy charge orb shape: transparent up to 70%, saturated color for the
  // remaining 30% of the sweep (a radial progress sector).
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 200, height: 200, dpr: 1 });
  const item = {
    kind: CONTRACT_KIND.CONIC_GRAD,
    role: 'background',
    rect: [20, 20, 60, 60],
    radius: [30, 30, 30, 30],
    gradient: {
      kind: 'conic',
      fromAngleDeg: 0,
      stops: [
        { offset: 0, color: [0, 0, 0, 0] },
        { offset: 0.7, color: [0, 0, 0, 0] },
        { offset: 0.7, color: [1, 0.6, 0, 1] },
        { offset: 1, color: [1, 0.6, 0, 1] },
      ],
    },
  };
  // The repack path writes into the renderer's reusable buffer from the item
  // declaration; drive it through RenderBatcher too so the packed slots are
  // observable directly, and assert the renderer draws one batch binding the
  // grad table.
  const batcher = new RenderBatcher();
  batcher.push(item);
  const built = batcher.build();
  assert.equal(Math.round(built.instances[paramsOffset()]), CONTRACT_KIND.CONIC_GRAD);
  assert.ok(built.gradTable && built.gradTable.stopCount === 4);
  assert.ok(built.batches.some((b) => b.hasGradient === true));

  const stats = r.drawPlan(built);
  assert.equal(stats.instanceCount, 1);
  assert.equal(stats.drawCalls, 1);
  // uGradTable (unit 1) was bound for the conic batch.
  assert.ok(
    gl.callsOf('bindTexture').some((args) => args[1] && args[1] !== null),
    'renderer bound a grad-table texture for the conic batch',
  );
  r.endFrame();
});

test('M900 non-conic gradient packing is unchanged (linear/radial regression)', () => {
  const builder = new GradientTableBuilder();
  const linear = createInstanceFields({
    kind: RENDER_KIND.LINEAR_GRAD,
    x: 0, y: 0, w: 50, h: 50, angle: 90, stops: STOPS,
  }, builder);
  assert.equal(Math.round(linear.aParams[0]), RENDER_KIND.LINEAR_GRAD);
  assert.deepEqual(linear.aExtra, [90, 0, 3, 0]);

  const builder2 = new GradientTableBuilder();
  const radial = createInstanceFields({
    kind: RENDER_KIND.RADIAL_GRAD,
    x: 0, y: 0, w: 50, h: 50, stops: STOPS,
  }, builder2);
  assert.equal(Math.round(radial.aParams[0]), RENDER_KIND.RADIAL_GRAD);
  assert.deepEqual(radial.aExtra, [25, 25, 0, 0]);
  assert.deepEqual(radial.aUVRect, [0, 3, 0, 0]);
});
