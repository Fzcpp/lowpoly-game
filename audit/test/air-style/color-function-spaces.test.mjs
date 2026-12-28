// M1467: CSS Color 4 color() spaces srgb-linear and display-p3 in the
// canonical air-style owner (values.mjs parseColor).
//
// Reference values below are re-derived from the CSS Color 4 sample
// conversion code with an independent in-test implementation (extended
// sRGB companding + the reference linear-P3 -> XYZ-D65 -> linear-sRGB
// matrices), then cross-checked against hand-computed literals; module
// output must match within the stated tolerances. No expected value is
// produced by calling the module under test.
//
// Out-of-gamut policy (module convention, pinned here): every channel is
// clamped to [0,1] by rgba()/clamp01 — the same policy lab()/oklab()
// already use. srgb-linear therefore clamps AFTER the extended
// companding curve, and display-p3 clamps the companded sRGB result.

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseColor } from '../../src/air-style/values.mjs';

function clampRef(n) {
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

// CSS Color 4 extended sRGB companding, sign-preserving (sample code).
function refEncode(c) {
  const abs = Math.abs(c);
  const mag = abs <= 0.0031308 ? 12.92 * abs : 1.055 * Math.pow(abs, 1 / 2.4) - 0.055;
  return c < 0 ? -mag : mag;
}

// CSS Color 4 reference matrices (row-major).
const REF_P3_TO_XYZ = [
  [0.4865709486482162, 0.26566769316909306, 0.1982172852343625],
  [0.2289745640697488, 0.6917385218365064, 0.079286914093745],
  [0.0, 0.04511338185890264, 1.043944368900976],
];
const REF_XYZ_TO_LINEAR_SRGB = [
  [3.240969941904521, -1.537383177570093, -0.498610760293],
  [-0.96924363628087, 1.87596750150772, 0.041555057407175],
  [0.055630079696993, -0.20397695888897, 1.056971514242878],
];

function refMul(m, v) {
  return m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
}

function refP3ToGammaSrgb(r, g, b) {
  const lin = refMul(REF_XYZ_TO_LINEAR_SRGB, refMul(REF_P3_TO_XYZ, [r, g, b]));
  return lin.map((c) => clampRef(refEncode(c)));
}

// sRGB gamma -> linear decode used by the color-mix(in srgb-linear)
// reference expectations (mirrors the module's documented blend).
function refDecode(c) {
  const x = clampRef(c);
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

function refMixLinearHalf(a, b) {
  return [0, 1, 2].map((i) => clampRef(refEncode(refDecode(a[i]) * 0.5 + refDecode(b[i]) * 0.5)));
}

function assertColorNear(css, expected, eps) {
  const actual = parseColor(css);
  assert.ok(actual, `parses ${css}`);
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Number.isFinite(actual[k]), `${css}: ${k} finite, got ${actual[k]}`);
    assert.ok(actual[k] >= 0 && actual[k] <= 1, `${css}: ${k} in [0,1], got ${actual[k]}`);
    assert.ok(
      Math.abs(actual[k] - expected[k]) <= eps,
      `${css}: ${k} expected ${expected[k]}, got ${actual[k]} (eps ${eps})`,
    );
  }
  return actual;
}

test('M1467 color(srgb-linear) black/white/alpha endpoints', () => {
  assert.deepEqual(parseColor('color(srgb-linear 0 0 0)'), { r: 0, g: 0, b: 0, a: 1 });
  assertColorNear('color(srgb-linear 1 1 1 / 0.5)', { r: 1, g: 1, b: 1, a: 0.5 }, 1e-12);
  assertColorNear('color(srgb-linear 1 1 1)', { r: 1, g: 1, b: 1, a: 1 }, 1e-12);
});

test('M1467 color(srgb-linear) threshold: linear segment at 0.0031308, power segment above', () => {
  // At the breakpoint the linear segment gives 12.92 * 0.0031308.
  const at = assertColorNear(
    'color(srgb-linear 0.0031308 0 0)',
    { r: 0.040449936, g: 0, b: 0, a: 1 },
    1e-7,
  );
  assert.ok(Math.abs(at.r - refEncode(0.0031308)) <= 1e-12, `threshold vs refEncode: ${at.r}`);
  // Just above the breakpoint the power segment applies (they differ by
  // ~1.2e-6 there, so a 1e-9 check against the power branch pins it).
  const above = assertColorNear(
    'color(srgb-linear 0.0031309 0 0)',
    { r: 1.055 * Math.pow(0.0031309, 1 / 2.4) - 0.055, g: 0, b: 0, a: 1 },
    1e-9,
  );
  assert.ok(Math.abs(above.r - 0.04045117777859802) <= 1e-12, `above-threshold literal: ${above.r}`);
});

test('M1467 color(srgb-linear) exact companded mid-tones', () => {
  const expected = {
    r: 1.055 * Math.pow(0.25, 1 / 2.4) - 0.055,
    g: 1.055 * Math.pow(0.5, 1 / 2.4) - 0.055,
    b: 1,
    a: 1,
  };
  // Hand-verified literals for the same values.
  assert.ok(Math.abs(expected.r - 0.5370987304831942) <= 1e-15);
  assert.ok(Math.abs(expected.g - 0.7353569830524495) <= 1e-15);
  assertColorNear('color(srgb-linear 0.25 0.5 1)', expected, 1e-12);
  // 0.5 linear must reproduce the familiar gamma value (and round-trip
  // against color(srgb ...) of the companded channel).
  assertColorNear('color(srgb-linear 0.5 0 0)', { r: 0.7353569830524495, g: 0, b: 0, a: 1 }, 1e-12);
});

test('M1467 color(srgb-linear) negative/out-of-range inputs clamp after companding', () => {
  // Extended curve is sign-symmetric (enc(-0.04) < 0); the canonical
  // owner clamps channels to [0,1] last, exactly like lab()/oklab().
  assert.ok(refEncode(-0.04) < 0, 'reference extended curve goes negative');
  assert.ok(Math.abs(refEncode(-0.04) - -0.22091636254849623) <= 1e-12);
  assert.deepEqual(parseColor('color(srgb-linear -0.04 0 0)'), { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(parseColor('color(srgb-linear -1 -1 -1)'), { r: 0, g: 0, b: 0, a: 1 });
  // Over-range linear light compands above 1, then clamps to 1.
  assert.ok(refEncode(2) > 1, 'reference extended curve exceeds 1 for input 2');
  assert.deepEqual(parseColor('color(srgb-linear 2 0 0)'), { r: 1, g: 0, b: 0, a: 1 });
});

test('M1467 color(srgb-linear) percentage components map 0%..100% to 0..1 linear', () => {
  const pct = assertColorNear('color(srgb-linear 50% 0% 0%)', { r: 0.7353569830524495, g: 0, b: 0, a: 1 }, 1e-9);
  const num = parseColor('color(srgb-linear 0.5 0 0)');
  assert.ok(Math.abs(pct.r - num.r) <= 1e-9, `50% == 0.5: ${pct.r} vs ${num.r}`);
  assertColorNear('color(srgb-linear 100% 100% 100%)', { r: 1, g: 1, b: 1, a: 1 }, 1e-12);
  assert.deepEqual(parseColor('color(srgb-linear 0% 0% 0%)'), { r: 0, g: 0, b: 0, a: 1 });
});

test('M1467 color(srgb-linear) alpha and none handling matches color(srgb)', () => {
  assert.equal(parseColor('color(srgb-linear 0.5 0 0 / 50%)').a, 0.5);
  assert.equal(parseColor('color(srgb-linear 0.5 0 0 / 0.25)').a, 0.25);
  assert.equal(parseColor('color(srgb-linear 0.5 0 0 / none)').a, 1);
  assert.deepEqual(parseColor('color(srgb-linear none none none)'), { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(parseColor('color(srgb-linear none none none / none)'), { r: 0, g: 0, b: 0, a: 1 });
  const mixed = parseColor('color(srgb-linear none 0.5 1 / none)');
  assert.deepEqual(mixed, { r: 0, g: 0.7353569830524495, b: 1 * 0 + mixed.b, a: 1 });
  assert.ok(Math.abs(mixed.b - 1) <= 1e-12, `blue at linear 1: ${mixed.b}`);
  // Case-insensitive space keyword, like color(srgb ...).
  assertColorNear('COLOR(SRGB-LINEAR 0.5 0 0)', { r: 0.7353569830524495, g: 0, b: 0, a: 1 }, 1e-12);
  // Existing srgb behavior unchanged.
  assert.deepEqual(parseColor('color(srgb 1 0 0)'), { r: 1, g: 0, b: 0, a: 1 });
  assert.deepEqual(parseColor('color(srgb none none none)'), { r: 0, g: 0, b: 0, a: 1 });
});

test('M1467 color(display-p3) white maps through D65 XYZ to sRGB white', () => {
  // Orientation self-check on the reference matrices themselves:
  // linear P3 white -> XYZ D65 white -> linear sRGB (1,1,1).
  const xyz = refMul(REF_P3_TO_XYZ, [1, 1, 1]);
  assert.ok(Math.abs(xyz[0] - 0.9504559270516717) <= 1e-12, `XYZ white x: ${xyz[0]}`);
  assert.ok(Math.abs(xyz[1] - 1) <= 1e-12, `XYZ white y: ${xyz[1]}`);
  assert.ok(Math.abs(xyz[2] - 1.0890577507598787) <= 1e-12, `XYZ white z: ${xyz[2]}`);
  const lin = refMul(REF_XYZ_TO_LINEAR_SRGB, xyz);
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(lin[i] - 1) <= 1e-6, `linear sRGB white[${i}]: ${lin[i]}`);
  }
  assertColorNear('color(display-p3 1 1 1)', { r: 1, g: 1, b: 1, a: 1 }, 1e-5);
  assert.deepEqual(parseColor('color(display-p3 0 0 0)'), { r: 0, g: 0, b: 0, a: 1 });
});

test('M1467 color(display-p3) primaries convert and clamp to the sRGB gamut', () => {
  for (const [css, v] of [
    ['color(display-p3 1 0 0)', [1, 0, 0]],
    ['color(display-p3 0 1 0)', [0, 1, 0]],
    ['color(display-p3 0 0 1)', [0, 0, 1]],
  ]) {
    const [r, g, b] = refP3ToGammaSrgb(v[0], v[1], v[2]);
    assertColorNear(css, { r, g, b, a: 1 }, 1e-6);
  }
  // P3 primaries lie outside sRGB: the companded result clamps to the
  // exact gamut corner (1,0,0) / (0,1,0) / (0,0,1).
  assertColorNear('color(display-p3 1 0 0)', { r: 1, g: 0, b: 0, a: 1 }, 1e-6);
  assertColorNear('color(display-p3 0 1 0)', { r: 0, g: 1, b: 0, a: 1 }, 1e-6);
  assertColorNear('color(display-p3 0 0 1)', { r: 0, g: 0, b: 1, a: 1 }, 1e-6);
});

test('M1467 color(display-p3) in-gamut color matches reference matrix output exactly', () => {
  const [r, g, b] = refP3ToGammaSrgb(0.2, 0.4, 0.6);
  // Hand-verified literals from the CSS Color 4 matrices.
  assert.ok(Math.abs(r - 0.4301819492927318) <= 1e-12, `ref r: ${r}`);
  assert.ok(Math.abs(g - 0.6714569711362696) <= 1e-12, `ref g: ${g}`);
  assert.ok(Math.abs(b - 0.8115457855146261) <= 1e-12, `ref b: ${b}`);
  assertColorNear('color(display-p3 0.2 0.4 0.6)', { r, g, b, a: 1 }, 1e-6);
  // Percentage components are linear P3 fractions, same parser as srgb.
  assertColorNear('color(display-p3 100% 0% 0% / 50%)', { r: 1, g: 0, b: 0, a: 0.5 }, 1e-6);
  const pct = parseColor('color(display-p3 20% 40% 60%)');
  assert.ok(pct, 'percentage display-p3 parses');
  assert.ok(Math.abs(pct.r - r) <= 1e-9 && Math.abs(pct.g - g) <= 1e-9 && Math.abs(pct.b - b) <= 1e-9,
    `20%/40%/60% == 0.2/0.4/0.6: ${JSON.stringify(pct)}`);
  assert.equal(parseColor('color(display-p3 0.2 0.4 0.6 / 50%)').a, 0.5);
  assert.deepEqual(parseColor('color(display-p3 none none none)'), { r: 0, g: 0, b: 0, a: 1 });
  assert.equal(parseColor('color(display-p3 0.2 0.4 0.6 / none)').a, 1);
  assertColorNear('COLOR(DISPLAY-P3 1 1 1)', { r: 1, g: 1, b: 1, a: 1 }, 1e-5);
});

test('M1467 color() invalid forms return null and never throw', () => {
  const bad = [
    'color(srgb-linear 0.1 0.2)', // missing channel
    'color(srgb-linear a 0 0)', // non-numeric channel
    'color(srgb-linear 0.1 0.2 0.3 0.4)', // extra channel without slash
    'color(display-p3)', // no arguments at all
    'color(display-p3 1 0)', // missing channel
    'color(display-p3 a 0 0)', // non-numeric channel
    'color(srgb-linear 1 0 0', // unclosed paren
    'color(display-p3 1 0 0', // unclosed paren
    'color(foo 1 0 0)', // unknown space
    'color(display-p3-linear 1 0 0)', // not a CSS Color 4 keyword (display-p3 is already linear)
    'color(srgb-linear 0.1, 0.2, 0.3)', // comma form is invalid for color()
    'color(display-p3 1, 0, 0)', // comma form is invalid for color()
    'color(srgb-linear / 0.5)', // alpha without channels
    'color()',
    'color( )',
    'color(srgb 1 0)',
  ];
  for (const css of bad) {
    let out;
    assert.doesNotThrow(() => { out = parseColor(css); }, `no throw for ${css}`);
    assert.equal(out, null, `null for ${css}`);
  }
  // Hostile non-string inputs: null, never a throw.
  for (const hostile of [null, undefined, 123, {}, [], true, NaN]) {
    let out;
    assert.doesNotThrow(() => { out = parseColor(hostile); }, `no throw for ${String(hostile)}`);
    assert.equal(out, null, `null for non-string ${String(hostile)}`);
  }
});

test('M1467 color-mix accepts the new color() inputs in srgb and srgb-linear', () => {
  // In srgb: plain premultiplied gamma blend of the companded endpoint.
  const inSrgb = assertColorNear(
    'color-mix(in srgb, color(srgb-linear 0.25 0 0), blue)',
    { r: 0.5370987304831942 / 2, g: 0, b: 0.5, a: 1 },
    1e-9,
  );
  assert.ok(inSrgb, 'srgb mix with srgb-linear color parses');
  // In srgb-linear: decodes the gamma endpoint back to linear 0.25,
  // blends with blue's linear 1, re-compands: enc(0.125) / enc(0.5).
  const [lr, , lb] = refMixLinearHalf([refEncode(0.25), 0, 0], [0, 0, 1]);
  assertColorNear(
    'color-mix(in srgb-linear, color(srgb-linear 0.25 0 0), blue)',
    { r: lr, g: 0, b: lb, a: 1 },
    1e-9,
  );
  assert.ok(Math.abs(lr - 0.38857285904633443) <= 1e-12, `ref linear-mix r: ${lr}`);
  assert.ok(Math.abs(lb - 0.7353569830524495) <= 1e-12, `ref linear-mix b: ${lb}`);
  // display-p3 endpoint converted to sRGB first, then blended in srgb.
  assertColorNear(
    'color-mix(in srgb, color(display-p3 1 0 0), blue)',
    { r: 0.5, g: 0, b: 0.5, a: 1 },
    1e-6,
  );
  // Both new spaces as mix operands (in-gamut P3 golden stays exact).
  const [pr, pg, pb] = refP3ToGammaSrgb(0.2, 0.4, 0.6);
  const [mr, mg, mb] = refMixLinearHalf([pr, pg, pb], [refEncode(0.25), 0, 0]);
  assertColorNear(
    'color-mix(in srgb-linear, color(display-p3 0.2 0.4 0.6), color(srgb-linear 0.25 0 0))',
    { r: mr, g: mg, b: mb, a: 1 },
    1e-9,
  );
  // Nested mix: inner srgb-linear blend (0.5 linear red + gamma red),
  // then the outer srgb blend with blue halves both channels.
  const inner = refMixLinearHalf([refEncode(0.5), 0, 0], [1, 0, 0]);
  assertColorNear(
    'color-mix(in srgb, color-mix(in srgb-linear, color(srgb-linear 0.5 0 0), red), blue)',
    { r: inner[0] / 2, g: 0, b: 0.5, a: 1 },
    1e-9,
  );
  // Unknown interpolation spaces keep the existing fail-safe null.
  assert.equal(parseColor('color-mix(in display-p3, red, blue)'), null);
  assert.equal(parseColor('color-mix(in foo, red, blue)'), null);
});
