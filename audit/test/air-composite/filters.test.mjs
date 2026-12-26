import test from 'node:test';
import assert from 'node:assert/strict';
import { approxEqual, approxArray, srcModuleUrl } from './helpers.mjs';

const {
  parseCssFilter,
  buildFilterMatrix,
  buildFilterState,
  filterMatrixFor,
  composeFilterMatrices,
  applyFilterMatrix,
  multiplyColorMatrices,
  FILTER_LUMA_WEIGHTS,
} = await import(srcModuleUrl('filters.mjs'));

test('filters: parseCssFilter parses chained brightness/grayscale/blur/contrast/saturate', () => {
  const r = parseCssFilter('brightness(0.8) grayscale(1) blur(4px) contrast(1.2) saturate(1.5)');
  assert.equal(r.brightness, 0.8);
  assert.equal(r.grayscale, 1);
  assert.equal(r.contrast, 1.2);
  assert.equal(r.saturate, 1.5);
  assert.equal(r.blurPx, 4);
  assert.equal(r.supported, true);
  assert.deepEqual(r.unsupported, []);
  assert.equal(r.functions.length, 5);
});

test('filters: parseCssFilter handles none, empty, whitespace, defaults and percentage arguments', () => {
  for (const s of ['none', 'NONE', '', '   ']) {
    const r = parseCssFilter(s);
    assert.equal(r.supported, true);
    assert.equal(r.brightness, 1);
    assert.equal(r.grayscale, 0);
    assert.equal(r.contrast, 1);
    assert.equal(r.saturate, 1);
    assert.equal(r.blurPx, 0);
  }
  const r = parseCssFilter('brightness(80%) grayscale(50%) contrast(1.1) saturate(0%) invert(100%) opacity(0.5) hue-rotate(90deg)');
  assert.equal(r.brightness, 0.8);
  assert.equal(r.grayscale, 0.5);
  assert.equal(r.contrast, 1.1);
  assert.equal(r.saturate, 0);
  assert.equal(r.invert, 1);
  assert.equal(r.opacity, 0.5);
  assert.equal(r.hueRotateDeg, 90);
  assert.equal(r.supported, true);

  const defaults = parseCssFilter('grayscale() brightness() blur(0)');
  assert.equal(defaults.grayscale, 1);
  assert.equal(defaults.brightness, 1);
  assert.equal(defaults.blurPx, 0);
  assert.equal(defaults.supported, true);
});

test('filters: parseCssFilter records unsupported functions and rejects invalid or nested arguments', () => {
  const ds = parseCssFilter('drop-shadow(0 5px 6px rgba(0,0,0,0.35))');
  assert.equal(ds.supported, false);
  assert.ok(ds.unsupported.includes('drop-shadow'));

  const u = parseCssFilter('url("filter.svg#blur")');
  assert.equal(u.supported, false);
  assert.ok(u.unsupported.includes('url'));

  const unknown = parseCssFilter('bloom(2) brightness(1.1)');
  assert.equal(unknown.supported, false);
  assert.ok(unknown.unsupported.includes('bloom'));
  assert.equal(unknown.brightness, 1.1, 'supported sibling functions still parse');

  for (const bad of [
    'brightness(-0.2)',
    'contrast(-1)',
    'saturate(-0.5)',
    'blur(-4px)',
    'blur(4em)',
    'blur(calc(2px))',
    'brightness(abc)',
    'grayscale(0.5) garbage',
    'brightness(0.5',
    'nested(blur(4px))',
    '1px solid red',
  ]) {
    const r = parseCssFilter(bad);
    assert.equal(r.supported, false, `expected unsupported for ${bad}`);
    assert.ok(r.unsupported.length > 0, `unsupported list populated for ${bad}`);
  }
});

test('filters: blur() sums multiple radii and keeps functions in order while numeric fields summarize', () => {
  const r = parseCssFilter('blur(2px) brightness(1.5) blur(3px) brightness(0.5)');
  assert.equal(r.blurPx, 5);
  approxEqual(r.brightness, 0.75);
  assert.equal(r.functions[0].name, 'blur');
  assert.equal(r.functions[1].name, 'brightness');
  assert.equal(r.functions[2].name, 'blur');
});

test('filters: grayscale matrix uses CSS luma weights 0.2126 / 0.7152 / 0.0722 and preserves luminance for grey input', () => {
  approxArray(Array.from(FILTER_LUMA_WEIGHTS), [0.2126, 0.7152, 0.0722], 1e-15);
  const g1 = filterMatrixFor('grayscale', 1);
  const [r, gg, b] = [1, 0.4, 0.2];
  const out = applyFilterMatrix(g1.matrix, [r, gg, b], g1.offset);
  const expectedY = 0.2126 * r + 0.7152 * gg + 0.0722 * b;
  approxEqual(out[0], expectedY, 1e-12, 'grayscale red out');
  approxEqual(out[1], expectedY, 1e-12, 'grayscale green out');
  approxEqual(out[2], expectedY, 1e-12, 'grayscale blue out');
  approxEqual(g1.matrix[0] + g1.matrix[1] + g1.matrix[2], 1, 1e-12, 'rows sum to 1 at full grayscale');

  const half = filterMatrixFor('grayscale', 0.5);
  const outHalf = applyFilterMatrix(half.matrix, [r, gg, b], half.offset);
  approxEqual(outHalf[0], (r + expectedY) / 2, 1e-12);
});

test('filters: brightness/contrast/saturate/invert/opacity formulas match CSS filter spec', () => {
  const br = filterMatrixFor('brightness', 0.8);
  approxArray(br.matrix, [0.8, 0, 0, 0, 0.8, 0, 0, 0, 0.8]);
  const brOut = applyFilterMatrix(br.matrix, [1, 0.5, 0.25], br.offset);
  approxArray(brOut.slice(0, 3), [0.8, 0.4, 0.2], 1e-12);

  const ct = filterMatrixFor('contrast', 1.5);
  const ctOut = applyFilterMatrix(ct.matrix, [0.5, 0.5, 0.5], ct.offset);
  approxArray(ctOut.slice(0, 3), [0.5, 0.5, 0.5], 1e-12, 'mid-grey fixed point under contrast');
  const ctBlackRaw = ct.matrix[0] * 0 + ct.offset[0];
  approxEqual(ctBlackRaw, -0.25, 1e-12, 'contrast(1.5) black offset = 0.5 - 0.5*c = -0.25');
  const ctBlack = applyFilterMatrix(ct.matrix, [0, 0, 0], ct.offset);
  approxArray(ctBlack.slice(0, 3), [0, 0, 0], 1e-12, 'clamped black stays 0');
  const ctLower = filterMatrixFor('contrast', 0.5);
  approxArray(applyFilterMatrix(ctLower.matrix, [0, 0, 0], ctLower.offset).slice(0, 3), [0.25, 0.25, 0.25], 1e-12, 'contrast(0.5) black lifts to 0.25');

  const sat0 = filterMatrixFor('saturate', 0);
  const sat1 = filterMatrixFor('saturate', 1);
  const satGray = applyFilterMatrix(sat0.matrix, [0.9, 0.2, 0.1], sat0.offset);
  const y = 0.2126 * 0.9 + 0.7152 * 0.2 + 0.0722 * 0.1;
  approxArray(satGray.slice(0, 3), [y, y, y], 1e-12);
  approxArray(applyFilterMatrix(sat1.matrix, [0.9, 0.2, 0.1]).slice(0, 3), [0.9, 0.2, 0.1], 1e-12);

  const inv = filterMatrixFor('invert', 0.5);
  approxArray(inv.offset, [0.5, 0.5, 0.5]);
  approxArray(applyFilterMatrix(inv.matrix, [1, 1, 1], inv.offset).slice(0, 3), [0.5, 0.5, 0.5], 1e-12);

  const op = filterMatrixFor('opacity', 0.25);
  assert.equal(op.alpha, 0.25);
  approxArray(op.matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1]);

  const hue0 = filterMatrixFor('hue-rotate', 0);
  approxArray(applyFilterMatrix(hue0.matrix, [0.3, 0.6, 0.9], hue0.offset).slice(0, 3), [0.3, 0.6, 0.9], 1e-12);
  const hueFull = filterMatrixFor('hue-rotate', 360);
  approxArray(applyFilterMatrix(hueFull.matrix, [0.3, 0.6, 0.9]).slice(0, 3), [0.3, 0.6, 0.9], 1e-12);
  const hueSum = filterMatrixFor('hue-rotate', 37);
  for (let row = 0; row < 3; row += 1) {
    approxEqual(hueSum.matrix[row * 3] + hueSum.matrix[row * 3 + 1] + hueSum.matrix[row * 3 + 2], 1, 1e-12, `hue row ${row} sum`);
  }
});

test('filters: buildFilterMatrix returns 9-element array with matrix/offset/alpha meta for functions or chains', () => {
  const m = buildFilterMatrix('grayscale', 1);
  assert.equal(m.length, 9);
  assert.ok(Array.isArray(m.matrix));
  approxEqual(m[1], 0.7152, 1e-12);

  const chain = buildFilterMatrix('brightness(2) grayscale(1)');
  assert.equal(chain.length, 9);
  approxEqual(chain[0] + chain[1] + chain[2], 2, 1e-12, 'grayscale(1) then brightness(2) gives 2*luma');

  const state = buildFilterMatrix('opacity(0.5) contrast(2)');
  assert.equal(state.alpha, 0.5);
});

test('filters: buildFilterState tracks per-step matrices (preserving clamp semantics), combined matrix and alpha', () => {
  const st = buildFilterState('brightness(1.5) contrast(1.2) opacity(0.6) blur(3px)');
  assert.equal(st.brightness, 1.5);
  assert.equal(st.contrast, 1.2);
  assert.equal(st.blurPx, 3);
  assert.equal(st.opacity, 0.6);
  approxEqual(st.alpha, 0.6);
  assert.equal(st.needsOffscreenPass, true);
  assert.equal(st.steps.filter((s) => s.name !== 'opacity').length, 2, 'opacity is tracked via filterAlpha rather than rgb matrix');
  assert.equal(st.matrix.length, 9);
  assert.equal(st.offset.length, 3);
});

test('filters: composeFilterMatrices multiplies affine steps in order (M2*M1, o2 + M2*o1) and preserves alpha', () => {
  const a = filterMatrixFor('brightness', 2);
  const b = filterMatrixFor('contrast', 1.5);
  const c = composeFilterMatrices([a, b]);
  const v = [0.3, 0.4, 0.5];
  const seq = applyFilterMatrix(b.matrix, applyFilterMatrix(a.matrix, v, a.offset).slice(0, 3), b.offset).slice(0, 3);
  const combined = applyFilterMatrix(c.matrix, v, c.offset).slice(0, 3);
  approxArray(combined, seq, 1e-12);

  const ab = multiplyColorMatrices([1, 2, 0, 0, 1, 0, 0, 0, 1], [1, 0, 3, 0, 1, 0, 0, 0, 1]);
  approxArray(ab, [1, 2, 3, 0, 1, 0, 0, 0, 1]);
});

test('filters: invalid filterMatrixFor arguments throw RangeError; out-of-range amounts clamp per CSS rules', () => {
  assert.throws(() => filterMatrixFor('brightness', -1), RangeError);
  assert.throws(() => filterMatrixFor('contrast', Number.NaN), RangeError);
  assert.throws(() => filterMatrixFor('nonexistent', 1), RangeError);
  const g = filterMatrixFor('grayscale', 2);
  assert.deepEqual(g.matrix, filterMatrixFor('grayscale', 1).matrix);
  const inv = filterMatrixFor('invert', -0.5);
  assert.equal(inv.offset[0], 0);
});
