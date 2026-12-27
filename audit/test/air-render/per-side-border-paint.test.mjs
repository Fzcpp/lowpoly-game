import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RenderBatcher,
  GradientTableBuilder,
  createInstanceFields,
  expandPerSideBorderSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizePerSideBorderWidths,
  writeInstanceWithPerSideBorders,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  EXTRA_SLOTS,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const OFF = (name) => INSTANCE_ATTRIBS.find((a) => a.name === name).offsetFloats;
const OFF_POS = OFF('aPosSize');
const OFF_RADIUS = OFF('aRadius');
const OFF_COLOR = OFF('aColor');
const OFF_PARAMS = OFF('aParams');
const OFF_EXTRA = OFF('aExtra');
const OFF_BORDER = OFF('aBorderColor');

function inst(data, i) {
  const base = i * INSTANCE_STRIDE_FLOATS;
  const slice = (off) => Array.from(data.slice(base + off, base + off + 4));
  return {
    pos: slice(OFF_POS),
    radius: slice(OFF_RADIUS),
    color: slice(OFF_COLOR),
    params: slice(OFF_PARAMS),
    extra: slice(OFF_EXTRA),
    borderColor: slice(OFF_BORDER),
  };
}

function closeArray(actual, expected, eps = 1e-9, msg = 'array') {
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

function planSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    role: 'background',
    rect: [10, 20, 100, 40],
    radius: [4, 4, 4, 4],
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 1, 1],
    borderWidth: 3,
    borderWidths: [1, 0, 0, 0],
    extra: [3, 0, 0, 0],
    ...extra,
  };
}

test('M996 normalizePerSideBorderWidths: per-side, longhand, broadcast, clamps, null gates', () => {
  assert.deepEqual(normalizePerSideBorderWidths(planSpec()), [1, 0, 0, 0]);
  assert.deepEqual(normalizePerSideBorderWidths(planSpec({ borderWidths: [2, 1, 2, 1] })), [2, 1, 2, 1]);
  assert.deepEqual(normalizePerSideBorderWidths({ borderWidthLeft: 3 }), [0, 0, 0, 3]);
  assert.deepEqual(normalizePerSideBorderWidths({ borderWidthTop: 1, borderWidthBottom: 2 }), [1, 0, 2, 0]);
  // Nested fields carrier resolves like createInstanceFields' pick.
  assert.deepEqual(normalizePerSideBorderWidths({ fields: { borderWidths: [0, 0, 5, 0] } }), [0, 0, 5, 0]);
  // Inherited borderWidth scalar: no per-side payload.
  assert.equal(normalizePerSideBorderWidths({ borderWidth: 2 }), null);
  assert.equal(normalizePerSideBorderWidths(planSpec({ borderWidths: [2, 2, 2, 2] })), null);
  assert.equal(normalizePerSideBorderWidths(planSpec({ borderWidths: 2 })), null);
  assert.equal(normalizePerSideBorderWidths(planSpec({ borderWidths: [0, 0, 0, 0] })), null);
  assert.equal(normalizePerSideBorderWidths(null), null);
  assert.equal(normalizePerSideBorderWidths([1, 2, 3, 4]), null);
  // Negative / non-finite components clamp to 0.
  assert.deepEqual(normalizePerSideBorderWidths({ borderWidths: [-4, NaN, 2, 0] }), [0, 0, 2, 0]);
});

test('M996 expandPerSideBorderSpecs: border-top:1px expands fill + single top strip (no 4-sided outline)', () => {
  const spec = planSpec();
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 2);
  const [fill, strip] = out;
  // Fill keeps the full rect/radius/color; border collapsed width cleared.
  closeArray(fill.rect, [10, 20, 100, 40], 0, 'fill.rect');
  closeArray(fill.radius, [4, 4, 4, 4], 0, 'fill.radius');
  closeArray(fill.color, [1, 0, 0, 1], 0, 'fill.color');
  assert.equal(fill.borderWidth, 0);
  assert.deepEqual(fill.extra, [0, 0, 0, 0]);
  assert.equal(fill.borderWidths, undefined);
  // Top strip owns the full width incl. corners; inner edge on the border boundary.
  assert.equal(strip.role, 'per-side-border');
  closeArray(strip.rect, [10, 20, 100, 1], 0, 'strip.rect');
  closeArray(strip.radius, [4, 4, 0, 0], 0, 'strip.radius');
  closeArray(strip.color, [0, 0, 0, 0], 0, 'strip.color');
  closeArray(strip.borderColor, [0, 0, 1, 1], 0, 'strip.borderColor');
  assert.equal(strip.borderWidth, 1);
  assert.deepEqual(strip.extra, [1, 0, 0, 0]);
  // Idempotent: the strip never re-expands.
  assert.deepEqual(expandPerSideBorderSpecs(strip), [strip]);
});

test('M996 expandPerSideBorderSpecs: border-left accent bar (clash .brand-title shape)', () => {
  const spec = {
    kind: RENDER_KIND.BOX,
    role: 'border',
    rect: [0, 0, 50, 20],
    radius: [0, 0, 0, 0],
    color: [0, 0, 0, 0],
    borderColor: [1, 0.5, 0, 1],
    borderWidth: 3,
    borderWidths: [0, 0, 0, 3],
    extra: [3, 0, 0, 0],
  };
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 2);
  const strip = out[1];
  closeArray(strip.rect, [0, 0, 3, 20], 0, 'left strip rect (inset between zero top/bottom)');
  closeArray(strip.borderColor, [1, 0.5, 0, 1], 0, 'accent color');
  assert.equal(strip.borderWidth, 3);
  assert.deepEqual(strip.extra, [3, 0, 0, 0]);
  assert.equal(out[0].borderWidth, 0);
});

test('M996 expandPerSideBorderSpecs: two-side and four-side non-uniform widths, corner abutment', () => {
  const two = expandPerSideBorderSpecs(planSpec({ borderWidths: [2, 0, 3, 0] }));
  assert.equal(two.length, 3);
  closeArray(two[1].rect, [10, 20, 100, 2], 0, 'top strip');
  closeArray(two[1].radius, [4, 4, 0, 0], 0, 'top radius');
  closeArray(two[2].rect, [10, 57, 100, 3], 0, 'bottom strip');
  closeArray(two[2].radius, [0, 0, 4, 4], 0, 'bottom radius');

  const four = expandPerSideBorderSpecs(planSpec({ borderWidths: [1, 2, 3, 4] }));
  assert.equal(four.length, 5);
  const strips = four.slice(1);
  closeArray(strips[0].rect, [10, 20, 100, 1], 0, 'top full width (owns TL/TR corners)');
  closeArray(strips[0].radius, [4, 4, 0, 0], 0, 'top radius');
  closeArray(strips[1].rect, [10, 57, 100, 3], 0, 'bottom full width (owns BR/BL corners)');
  closeArray(strips[1].radius, [0, 0, 4, 4], 0, 'bottom radius');
  closeArray(strips[2].rect, [10, 21, 4, 36], 0, 'left inset between top/bottom');
  closeArray(strips[2].radius, [0, 0, 0, 0], 0, 'left radius square');
  closeArray(strips[3].rect, [108, 21, 2, 36], 0, 'right inset between top/bottom');
  // Abutment proof: strip interiors are pairwise disjoint (no corner double-blend).
  const rects = strips.map((s) => s.rect);
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const overlapW = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
      const overlapH = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
      assert.ok(!(overlapW > 0 && overlapH > 0), `strips ${i}/${j} overlap`);
    }
  }
  // Each strip ring width equals its own side width, not the collapsed max (3).
  assert.deepEqual(strips.map((s) => s.borderWidth), [1, 3, 4, 2]);
});

test('M996 uniform widths keep the single-instance fast path (identity)', () => {
  const uniform = planSpec({ borderWidths: [2, 2, 2, 2], borderWidth: 2, extra: [2, 0, 0, 0] });
  assert.deepEqual(expandPerSideBorderSpecs(uniform), [uniform]);
  assert.equal(expandShadowSpecs(uniform)[0], uniform);
  const scalarOnly = planSpec({ borderWidths: undefined });
  delete scalarOnly.borderWidths;
  assert.deepEqual(expandPerSideBorderSpecs(scalarOnly), [scalarOnly]);
  assert.equal(expandShadowSpecs(scalarOnly)[0], scalarOnly);
  const zero = planSpec({ borderWidths: [0, 0, 0, 0], borderWidth: 0, extra: [0, 0, 0, 0] });
  assert.deepEqual(expandShadowSpecs(zero), [zero]);
});

test('M996 guardrails: textured kinds, shadow/outline/form-control carriers, per-side colors, prepacked pass through', () => {
  const textured = planSpec({ kind: RENDER_KIND.TEXTURE_QUAD });
  assert.deepEqual(expandPerSideBorderSpecs(textured), [textured]);
  const shadowed = planSpec({ boxShadow: [{ x: 0, y: 0, blur: 4, spread: 0, color: [0, 0, 0, 0.5] }] });
  assert.deepEqual(expandPerSideBorderSpecs(shadowed), [shadowed]);
  const outlined = planSpec({ outline: { width: 2, offset: 0, color: [0, 1, 0, 1] } });
  assert.deepEqual(expandPerSideBorderSpecs(outlined), [outlined]);
  const control = planSpec({ formControl: { kind: 'checkbox' } });
  assert.deepEqual(expandPerSideBorderSpecs(control), [control]);
  const perColor = planSpec({ borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]] });
  assert.deepEqual(expandPerSideBorderSpecs(perColor), [perColor]);
  assert.deepEqual(expandPerSideBorderSpecs(null), [null]);
  const hostile = {};
  Object.defineProperty(hostile, 'borderWidths', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => expandPerSideBorderSpecs(hostile));
  assert.deepEqual(expandPerSideBorderSpecs(hostile), [hostile]);
});

test('M996 packing: fill + strips via RenderBatcher / groupInstances / writeInstanceWithPerSideBorders', () => {
  const spec = planSpec();

  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 4);
  const next = writeInstanceWithPerSideBorders(target, 0, spec);
  assert.equal(next, 2);
  const fill = inst(target, 0);
  const strip = inst(target, 1);
  assert.equal(Math.round(fill.params[0]), RENDER_KIND.BOX);
  closeArray(fill.pos, [10, 20, 100, 40], 0, 'fill pos');
  assert.equal(fill.extra[EXTRA_SLOTS.borderWidth], 0, 'fill border slot cleared');
  assert.equal(Math.round(strip.params[0]), RENDER_KIND.BOX);
  closeArray(strip.pos, [10, 20, 100, 1], 0, 'strip pos');
  closeArray(strip.radius, [4, 4, 0, 0], 0, 'strip radius');
  closeArray(strip.color, [0, 0, 0, 0], 0, 'strip fill transparent');
  closeArray(strip.borderColor, [0, 0, 1, 1], 0, 'strip border color');
  assert.equal(strip.extra[EXTRA_SLOTS.borderWidth], 1, 'strip ring width = top side width');

  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, 2);
  assert.equal(fillIndex, 1, 'returned index is the last written instance (top strip)');
  assert.equal(batcher.build().count, 2);

  const grouped = groupInstances([spec]);
  assert.equal(grouped.count, 2);
  assert.equal(grouped.instances.length, 2 * INSTANCE_STRIDE_FLOATS);
  closeArray(inst(grouped.instances, 1).pos, [10, 20, 100, 1], 0, 'grouped strip pos');

  // Four-side non-uniform: 1 fill + 4 strips, stride untouched.
  const four = groupInstances([planSpec({ borderWidths: [1, 2, 3, 4] })]);
  assert.equal(four.count, 5);
  assert.equal(INSTANCE_STRIDE_BYTES, 160);
  assert.equal(INSTANCE_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT, INSTANCE_STRIDE_BYTES);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((i) => inst(four.instances, i).extra[EXTRA_SLOTS.borderWidth]),
    [0, 1, 3, 4, 2],
  );
});

test('M996 shader contract: strip paint reuses the existing border ring, no new slot/flag (160B stride pinned)', () => {
  assert.equal(INSTANCE_STRIDE_BYTES, 160);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff, 'no new flag bit claimed');
  assert.equal(EXTRA_SLOTS.borderWidth, 0, 'BOX border slot unchanged');
  // The strip instances rely on the pre-existing combineFillAndBorder ring
  // (covOuter - covInner), which is exactly the shader path a uniform
  // border takes — uniform fast path and shader stay byte-identical.
  assert.ok(MAIN_FRAGMENT_SHADER.includes('combineFillAndBorder'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('sdRoundedBox'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vExtra'));
  // M996 documentation rides the BOX slot comment in both layers.
  assert.ok(MAIN_FRAGMENT_SHADER.length > 0);
});

function assertDisjoint(strips, label) {
  const rects = strips.map((s) => s.rect);
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const overlapW = Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]);
      const overlapH = Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]);
      assert.ok(!(overlapW > 0 && overlapH > 0), `${label}: strips ${i}/${j} overlap`);
    }
  }
}

test('M996 fields-nested aPosSize carrier: strip rewrites aPosSize/aRadius (no whole-box ring)', () => {
  // createInstanceFields mirrors: aPosSize wins over rect, aRadius wins
  // over radius — a strip that only rewrote rect/radius would paint the
  // full box. The expansion must rewrite every geometry carrier.
  const spec = {
    kind: RENDER_KIND.BOX,
    fields: {
      aPosSize: [10, 20, 100, 40],
      aRadius: [4, 4, 4, 4],
      aColor: [1, 0, 0, 1],
      aBorderColor: [0, 0, 1, 1],
      aExtra: [3, 0, 0, 0],
      borderWidths: [1, 0, 0, 0],
      borderWidth: 3,
    },
  };
  const out = expandPerSideBorderSpecs(spec);
  assert.equal(out.length, 2);
  const [fill, strip] = out;
  closeArray(strip.fields.aPosSize, [10, 20, 100, 1], 0, 'strip fields.aPosSize');
  closeArray(strip.fields.aRadius, [4, 4, 0, 0], 0, 'strip fields.aRadius');
  const packedStrip = createInstanceFields(strip);
  closeArray(packedStrip.aPosSize, [10, 20, 100, 1], 0, 'packed strip pos (top band only)');
  closeArray(packedStrip.aRadius, [4, 4, 0, 0], 0, 'packed strip radius');
  assert.deepEqual(packedStrip.aExtra, [1, 0, 0, 0]);
  assert.deepEqual(packedStrip.aBorderColor, [0, 0, 1, 1]);
  const packedFill = createInstanceFields(fill);
  closeArray(packedFill.aPosSize, [10, 20, 100, 40], 0, 'packed fill pos (full box)');
  assert.deepEqual(packedFill.aExtra, [0, 0, 0, 0]);
  // Outer aPosSize/aRadius carriers rewrite too.
  const outer = {
    kind: RENDER_KIND.BOX,
    aPosSize: [10, 20, 100, 40],
    aRadius: [4, 4, 4, 4],
    aColor: [1, 0, 0, 1],
    aBorderColor: [0, 0, 1, 1],
    aExtra: [3, 0, 0, 0],
    borderWidths: [0, 0, 0, 3],
    borderWidth: 3,
  };
  const outerOut = expandPerSideBorderSpecs(outer);
  assert.equal(outerOut.length, 2);
  closeArray(outerOut[1].aPosSize, [10, 20, 3, 40], 0, 'outer strip aPosSize (left band)');
  const packedOuter = createInstanceFields(outerOut[1]);
  closeArray(packedOuter.aPosSize, [10, 20, 3, 40], 0, 'packed outer strip pos');
  assert.equal(packedOuter.aExtra[EXTRA_SLOTS.borderWidth], 3);
});

test('M996 gradient kinds keep their slots: fill zeroes only its border slot (LINEAR/RADIAL/CONIC)', () => {
  const stops = [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }];
  // LINEAR gradient-spec carrier: angle/stopBase/stopCount survive, border slot 3 -> 0.
  const lin = {
    kind: RENDER_KIND.LINEAR_GRAD, rect: [10, 20, 100, 40], radius: [4, 4, 4, 4],
    color: [1, 1, 1, 1], borderColor: [0, 0, 1, 1], borderWidth: 3, borderWidths: [1, 0, 0, 0],
    gradient: { kind: 'linear', angle: 45, stops },
  };
  assert.deepEqual(createInstanceFields(lin, new GradientTableBuilder()).aExtra, [45, 0, 2, 3]);
  const linOut = expandPerSideBorderSpecs(lin);
  assert.equal(linOut.length, 2);
  assert.equal(linOut[0].kind, RENDER_KIND.LINEAR_GRAD, 'fill keeps the gradient kind');
  assert.deepEqual(createInstanceFields(linOut[0], new GradientTableBuilder()).aExtra, [45, 0, 2, 0]);
  assert.deepEqual(createInstanceFields(linOut[1], new GradientTableBuilder()).aExtra, [1, 0, 0, 0],
    'strip is a BOX ring instance, not a gradient');
  assert.equal(Math.round(createInstanceFields(linOut[1], new GradientTableBuilder()).aParams[0]), RENDER_KIND.BOX);
  // LINEAR explicit-aExtra carrier: the verbatim-copy path keeps the slots too.
  const linX = { ...lin, gradient: undefined, aExtra: [45, 0, 2, 3] };
  delete linX.gradient;
  const linXOut = expandPerSideBorderSpecs(linX);
  assert.deepEqual(linXOut[0].aExtra, [45, 0, 2, 0]);
  assert.deepEqual(createInstanceFields(linXOut[0], new GradientTableBuilder()).aExtra, [45, 0, 2, 0]);
  // RADIAL: no border slot exists — rx/ry/center pass through untouched.
  const rad = {
    kind: RENDER_KIND.RADIAL_GRAD, rect: [10, 20, 100, 40], radius: [4, 4, 4, 4],
    color: [1, 1, 1, 1], borderColor: [0, 0, 1, 1], borderWidth: 3, borderWidths: [1, 0, 0, 0],
    aExtra: [50, 20, 0, 0], aUVRect: [0, 2, 0, 0],
  };
  assert.deepEqual(createInstanceFields(rad, new GradientTableBuilder()).aExtra, [50, 20, 0, 0]);
  const radOut = expandPerSideBorderSpecs(rad);
  assert.equal(radOut.length, 2);
  assert.deepEqual(radOut[0].aExtra, [50, 20, 0, 0], 'radial fill keeps rx/ry/center');
  assert.deepEqual(createInstanceFields(radOut[0], new GradientTableBuilder()).aExtra, [50, 20, 0, 0]);
  // CONIC: border slot 3 -> 0, fromAngle/center survive.
  const conic = {
    kind: 10, rect: [10, 20, 100, 40], radius: [4, 4, 4, 4],
    color: [1, 1, 1, 1], borderColor: [0, 0, 1, 1], borderWidth: 3, borderWidths: [1, 0, 0, 0],
    aExtra: [0, 50, 20, 3], aUVRect: [0, 2, 0, 0],
  };
  assert.deepEqual(createInstanceFields(conic, new GradientTableBuilder()).aExtra, [0, 50, 20, 3]);
  const conicOut = expandPerSideBorderSpecs(conic);
  assert.equal(conicOut.length, 2);
  assert.deepEqual(conicOut[0].aExtra, [0, 50, 20, 0]);
  assert.deepEqual(createInstanceFields(conicOut[0], new GradientTableBuilder()).aExtra, [0, 50, 20, 0]);
});

test('M996 oversized widths clamp to the box: strips stay pairwise disjoint (no double-blend band)', () => {
  // Top+bottom wider than the box height: legal CSS, and the strips
  // previously overlapped by 20px on a 100x40 box ([30,2,30,2]).
  const vertical = planSpec({ borderWidths: [30, 2, 30, 2], borderWidth: 30, extra: [30, 0, 0, 0] });
  const vOut = expandPerSideBorderSpecs(vertical);
  const vStrips = vOut.slice(1);
  closeArray(vStrips[0].rect, [10, 20, 100, 30], 0, 'top takes min(topW, bh)');
  closeArray(vStrips[1].rect, [10, 50, 100, 10], 0, 'bottom takes the remainder below top');
  assert.equal(vStrips.length, 2, 'no vertical room left for side strips');
  assertDisjoint(vStrips, 'oversized vertical');
  // Left+right wider than the box width: same abutment across the width.
  const horizontal = planSpec({ borderWidths: [1, 120, 1, 120], borderWidth: 120, extra: [120, 0, 0, 0] });
  const hOut = expandPerSideBorderSpecs(horizontal);
  const hStrips = hOut.slice(1);
  closeArray(hStrips[2].rect, [10, 21, 100, 38], 0, 'left takes min(leftW, bw)');
  assert.equal(hStrips.length, 3, 'right strip has no width left');
  assertDisjoint(hStrips, 'oversized horizontal');
  // A single oversized side still reaches its own edge.
  const rightOnly = planSpec({ borderWidths: [0, 150, 0, 0], borderWidth: 150, extra: [150, 0, 0, 0] });
  const rOut = expandPerSideBorderSpecs(rightOnly);
  assert.equal(rOut.length, 2);
  closeArray(rOut[1].rect, [10, 20, 100, 40], 0, 'right-only oversized covers the box');
});

test('M996 non-vacuous: without the expansion the collapsed scalar paints all four sides', () => {
  // The plan item alone carries the collapsed scalar (max width) that the
  // uniform path would pack into extra[0] for every side.
  const spec = planSpec({ borderWidths: [0, 0, 0, 3] });
  const collapsed = Math.max(0, spec.borderWidth);
  assert.equal(collapsed, 3);
  const expanded = expandPerSideBorderSpecs(spec);
  assert.equal(expanded.length, 2, 'accent case must expand, not stay one 4-sided instance');
  assert.equal(expanded[0].extra[0], 0, 'fill no longer carries the 4-sided ring');
  assert.ok(expanded.slice(1).every((s) => s.rect[2] === 3 && s.rect[3] === 40),
    'only the left 3px strip exists — top/right/bottom paint nothing');
});
