import test from 'node:test';
import assert from 'node:assert/strict';

import { UNIT } from '../../src/air-contracts/style-contract.mjs';
import {
  evaluateCalc,
  lengthUnitToEnum,
  parseClipPath,
  parseFilterList,
  parseLength,
  resolveLength,
} from '../../src/air-style/values.mjs';

const VP = { width: 1000, height: 800 };

function closeColor(actual, expected, eps = 1e-9) {
  assert.ok(actual, 'color present');
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Math.abs(actual[k] - expected[k]) < eps, `${k}: ${actual[k]} != ${expected[k]}`);
  }
}

// ---------------------------------------------------------------------------
// drop-shadow / blur lengths without lengthCtx (M920 #3, M925)
// ---------------------------------------------------------------------------

test('m925 drop-shadow resolves rem lengths with the 16px default when lengthCtx is omitted', () => {
  assert.deepEqual(parseFilterList('drop-shadow(1rem 2rem 0.5rem red)'), [{
    type: 'drop-shadow', offsetX: 16, offsetY: 32, blur: 8, color: { r: 1, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('blur(1rem)'), [{ type: 'blur', value: 16 }]);
  assert.deepEqual(parseFilterList('drop-shadow(1em 2em)'), [{
    type: 'drop-shadow', offsetX: 16, offsetY: 32, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
});

test('m925 drop-shadow em uses a distinct parentFontSize without lengthCtx defaults interfering (P2-5)', () => {
  // With a lengthCtx, em follows parentFontSize (20), rem follows
  // rootFontSize (10) — the two bases stay distinct.
  const out = parseFilterList('drop-shadow(1em 1rem)', {
    lengthCtx: { rootFontSize: 10, parentFontSize: 20, viewport: VP },
  });
  assert.ok(out);
  assert.equal(out[0].offsetX, 20);
  assert.equal(out[0].offsetY, 10);
  // Without a lengthCtx both em and rem use the 16px defaults.
  const bare = parseFilterList('drop-shadow(1em 1rem)');
  assert.ok(bare);
  assert.equal(bare[0].offsetX, 16);
  assert.equal(bare[0].offsetY, 16);
});

test('m925 drop-shadow rem honors a supplied rootFontSize (including 0) and falls back on NaN', () => {
  const ctx20 = { lengthCtx: { rootFontSize: 20, parentFontSize: 16, viewport: VP } };
  assert.deepEqual(parseFilterList('drop-shadow(1rem 2rem)', ctx20), [{
    type: 'drop-shadow', offsetX: 20, offsetY: 40, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('blur(2rem)', ctx20), [{ type: 'blur', value: 40 }]);
  assert.deepEqual(
    parseFilterList('drop-shadow(1rem 2rem)', { lengthCtx: { rootFontSize: 0 } }),
    [{ type: 'drop-shadow', offsetX: 0, offsetY: 0, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
  );
  assert.deepEqual(
    parseFilterList('drop-shadow(1rem 2rem)', { lengthCtx: { rootFontSize: NaN } }),
    [{ type: 'drop-shadow', offsetX: 16, offsetY: 32, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
  );
});

test('m925 drop-shadow mixes px/rem/vw when a viewport context is supplied', () => {
  const out = parseFilterList('drop-shadow(1rem 1vw 2px red)', {
    lengthCtx: { rootFontSize: 20, parentFontSize: 16, viewport: VP },
  });
  assert.ok(out);
  assert.equal(out[0].offsetX, 20);
  assert.equal(out[0].offsetY, 10);
  assert.equal(out[0].blur, 2);
  closeColor(out[0].color, { r: 1, g: 0, b: 0, a: 1 });
});

test('m925 viewport lengths and viewport calc stay fail-closed without a usable viewport', () => {
  assert.equal(parseFilterList('drop-shadow(1vw 2px)'), null);
  assert.equal(parseFilterList('blur(1vw)'), null);
  assert.equal(parseFilterList('drop-shadow(calc(1vw + 2px) 2px)'), null);
  assert.equal(parseFilterList('drop-shadow(1vw 2px)', { lengthCtx: { rootFontSize: 16 } }), null);
  // P2-2: calc viewport terms gate on hasUsableViewport even when a
  // lengthCtx is present without a viewport (literal blur(1vw) parity).
  assert.equal(parseFilterList('drop-shadow(calc(1vw + 2px) 2px)', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.equal(parseFilterList('blur(calc(1vh + 2px))', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.equal(parseFilterList('blur(1vw)', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.equal(parseFilterList('drop-shadow(1rem 1vw 2px)'), null);
  assert.deepEqual(
    parseFilterList('drop-shadow(calc(1vw + 2px) 2px)', { lengthCtx: { viewport: VP } }),
    [{ type: 'drop-shadow', offsetX: 12, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 } }],
  );
});

test('m925 font-only calc resolves without lengthCtx, negative blur still fails', () => {
  assert.deepEqual(parseFilterList('drop-shadow(calc(1rem + 2px) 2px)'), [{
    type: 'drop-shadow', offsetX: 18, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('blur(calc(0.5rem))'), [{ type: 'blur', value: 8 }]);
  assert.equal(parseFilterList('drop-shadow(1px 2px -1rem)'), null);
  assert.equal(parseFilterList('drop-shadow(1px 2px -1rem)', { lengthCtx: { rootFontSize: 16 } }), null);
  assert.deepEqual(parseFilterList('drop-shadow(-1rem -2px)'), [{
    type: 'drop-shadow', offsetX: -16, offsetY: -2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
});

// ---------------------------------------------------------------------------
// color-mix in the drop-shadow color slot (M920 #3, M925)
// ---------------------------------------------------------------------------

test('m925 drop-shadow resolves color-mix in trailing and leading color positions', () => {
  const trailing = parseFilterList('drop-shadow(0 0 6px color-mix(in srgb, red 60%, transparent))');
  assert.ok(trailing);
  closeColor(trailing[0].color, { r: 1, g: 0, b: 0, a: 0.6 });
  const leading = parseFilterList('drop-shadow(color-mix(in srgb, red, blue) 1px 2px)');
  assert.ok(leading);
  closeColor(leading[0].color, { r: 0.5, g: 0, b: 0.5, a: 1 });
  assert.equal(leading[0].offsetX, 1);
  assert.equal(leading[0].offsetY, 2);
  const linear = parseFilterList('drop-shadow(1px 2px color-mix(in srgb-linear, red 60%, transparent))');
  assert.ok(linear);
  assert.ok(Number.isFinite(linear[0].color.r));
  closeColor(linear[0].color, { r: 1, g: 0, b: 0, a: 0.6 });
  const nested = parseFilterList('drop-shadow(1px 2px color-mix(in srgb, color-mix(in srgb, red, blue), blue))');
  assert.ok(nested);
  closeColor(nested[0].color, { r: 0.25, g: 0, b: 0.75, a: 1 });
});

test('m925 malformed color-mix in drop-shadow fails closed without throwing', () => {
  for (const bad of [
    'drop-shadow(1px 2px color-mix(in hsl, red, blue))',
    'drop-shadow(1px 2px color-mix(in srgb, red))',
    'drop-shadow(1px 2px color-mix(in srgb, red -10%, blue))',
    'drop-shadow(1px 2px color-mix(red, blue))',
    'drop-shadow(1px 2px color-mix(in srgb, red, blue) color-mix(in srgb, red, blue))',
  ]) {
    let out;
    assert.doesNotThrow(() => { out = parseFilterList(bad); });
    assert.equal(out, null, bad);
  }
});

// ---------------------------------------------------------------------------
// ch unit: distinct parse, stable enum, measured resolution (M920 #16, M925)
// ---------------------------------------------------------------------------

test('m925 ch roundtrips through parseLength and keeps every existing UNIT index', () => {
  assert.deepEqual(parseLength('12ch'), { value: 12, unit: 'ch' });
  assert.deepEqual(parseLength('2CH'), { value: 2, unit: 'ch' });
  // Frozen 80-word ABI: existing indices must not renumber; ch has no slot.
  assert.equal(lengthUnitToEnum('px'), UNIT.PX);
  assert.equal(UNIT.PX, 0);
  assert.equal(lengthUnitToEnum('%'), UNIT.PCT);
  assert.equal(UNIT.PCT, 1);
  assert.equal(lengthUnitToEnum('auto'), UNIT.AUTO);
  assert.equal(UNIT.AUTO, 2);
  assert.equal(lengthUnitToEnum('em'), UNIT.EM);
  assert.equal(UNIT.EM, 3);
  assert.equal(lengthUnitToEnum('rem'), UNIT.REM);
  assert.equal(UNIT.REM, 4);
  assert.equal(lengthUnitToEnum('vw'), UNIT.VW);
  assert.equal(UNIT.VW, 5);
  assert.equal(lengthUnitToEnum('vh'), UNIT.VH);
  assert.equal(UNIT.VH, 6);
  assert.equal(lengthUnitToEnum('none'), UNIT.NONE);
  assert.equal(UNIT.NONE, 7);
  assert.equal(lengthUnitToEnum('ch'), null);
  assert.equal(lengthUnitToEnum('CH'), null);
  // P2-5(a): case-insensitive units (mirrors parseLength lowercasing).
  assert.equal(lengthUnitToEnum('PX'), UNIT.PX);
  assert.equal(lengthUnitToEnum('Rem'), UNIT.REM);
  assert.equal(lengthUnitToEnum('VW'), UNIT.VW);
  assert.equal(lengthUnitToEnum('NONE'), UNIT.NONE);
  assert.equal(lengthUnitToEnum('pt'), null);
  assert.equal(lengthUnitToEnum(''), null);
  assert.equal(lengthUnitToEnum(null), null);
  assert.equal(lengthUnitToEnum(undefined), null);
});

test('m925 ch resolution uses the measured advance and otherwise falls back to 0.5em', () => {
  const len = parseLength('2ch');
  assert.equal(resolveLength(len, { parentFontSize: 20, chAdvancePx: 9 }), 18);
  assert.equal(resolveLength(len, { parentFontSize: 20, glyphAdvance: () => 7 }), 14);
  assert.equal(resolveLength(len, { parentFontSize: 20 }), 20);
  assert.equal(resolveLength(len, {}), 16);
  assert.deepEqual(evaluateCalc('calc(2ch + 10px)', { parentFontSize: 20, chAdvancePx: 9 }), { value: 28, unit: 'px' });
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)', { lengthCtx: { chAdvancePx: 9, parentFontSize: 20 } }), [{
    type: 'drop-shadow', offsetX: 18, offsetY: 9, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('drop-shadow(2ch 1ch)'), [{
    type: 'drop-shadow', offsetX: 16, offsetY: 8, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
});

test('m925 ch resolution never yields NaN or a negative base on hostile contexts', () => {
  const len = parseLength('2ch');
  for (const ctx of [
    { parentFontSize: NaN },
    { parentFontSize: Infinity },
    { parentFontSize: -10 },
    { parentFontSize: 'bogus' },
    { chAdvancePx: NaN, parentFontSize: 20 },
    { chAdvancePx: -3, parentFontSize: 20 },
    { chAdvance: () => NaN, parentFontSize: 20 },
    { chAdvance: () => { throw new Error('no metrics'); }, parentFontSize: 20 },
  ]) {
    let out;
    assert.doesNotThrow(() => { out = resolveLength(len, ctx); });
    assert.ok(Number.isFinite(out) && out >= 0, `${JSON.stringify(ctx)} -> ${out}`);
  }
  assert.equal(resolveLength(len, { parentFontSize: NaN }), 16);
  assert.equal(resolveLength(len, { parentFontSize: -10 }), 16);
  assert.equal(resolveLength({ value: NaN, unit: 'ch' }, { parentFontSize: 20 }), null);
});

test('m925 negative font-size bases fall back to 16 for em/rem (P2-4)', () => {
  const em = parseLength('2em');
  const rem = parseLength('2rem');
  assert.equal(resolveLength(em, { parentFontSize: -10 }), 32);
  assert.equal(resolveLength(rem, { rootFontSize: -10 }), 32);
  assert.equal(resolveLength(em, { parentFontSize: 0 }), 0);
  // Zero length x negative base is still 0, never -0 weirdness.
  assert.equal(resolveLength(parseLength('0em'), { parentFontSize: -10 }), 0);
  // calc() paths share the same base handling.
  assert.deepEqual(evaluateCalc('calc(2rem + 2px)', { rootFontSize: -10 }), { value: 34, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(2em + 2px)', { parentFontSize: -10 }), { value: 34, unit: 'px' });
});

test('m925 self-referential ch context resolves via fallback without stack churn (P2-3)', () => {
  const len = parseLength('2ch');
  const selfCtx = { parentFontSize: 20 };
  selfCtx.font = selfCtx;
  selfCtx.metrics = selfCtx;
  const t0 = Date.now();
  let out;
  assert.doesNotThrow(() => { out = resolveLength(len, selfCtx); });
  const elapsed = Date.now() - t0;
  assert.equal(out, 20);
  assert.ok(elapsed < 50, `self-referential probe took ${elapsed}ms`);
  // A long chain of distinct nested objects is also bounded by the depth cap.
  let chain = { parentFontSize: 20 };
  const head = chain;
  for (let i = 0; i < 200; i += 1) {
    const next = { font: chain };
    chain = next;
  }
  assert.doesNotThrow(() => { out = resolveLength(len, chain); });
  // The depth cap stops the probe before the deep parentFontSize, so the
  // top-level 16px default applies.
  assert.equal(out, 16);
  void head;
});

// ---------------------------------------------------------------------------
// Scientific notation lengths (M925 clip-path / parseLength)
// ---------------------------------------------------------------------------

test('m925 parseLength accepts scientific notation without breaking unit-led tokens', () => {
  assert.deepEqual(parseLength('1e2px'), { value: 100, unit: 'px' });
  assert.deepEqual(parseLength('1.5e-1rem'), { value: 0.15, unit: 'rem' });
  assert.deepEqual(parseLength('1e2%'), { value: 100, unit: '%' });
  assert.deepEqual(parseLength('-2.5E2ch'), { value: -250, unit: 'ch' });
  assert.deepEqual(parseLength('1em'), { value: 1, unit: 'em' });
  assert.deepEqual(parseLength('0e0'), { value: 0, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(1e2px + 1px)', {}), { value: 101, unit: 'px' });
  assert.equal(parseLength('1e'), null);
  assert.equal(parseLength('1epx'), null);
  assert.equal(parseLength('1e+px'), null);
  assert.equal(parseLength('1e2'), null);
  assert.equal(parseLength('1e999px'), null);
  const under = parseLength('1e-999px');
  assert.ok(under && Number.isFinite(under.value) && under.value === 0);
});

// ---------------------------------------------------------------------------
// parseClipPath: whitespace, commas, scientific notation, calc, var (M920 #4)
// ---------------------------------------------------------------------------

const L = (value, unit) => ({ type: 'length', value, unit });

test('m925 parseClipPath handles whitespace and comma variations', () => {
  const expected = {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: L(0, 'px'), y: L(0, 'px') },
      { x: L(100, '%'), y: L(0, 'px') },
      { x: L(0, 'px'), y: L(100, '%') },
    ],
  };
  assert.deepEqual(parseClipPath('polygon(0 0, 100% 0, 0 100%)'), expected);
  assert.deepEqual(parseClipPath('polygon(  0\t0 ,\n100%   0 ,  0 100%  )'), expected);
  assert.deepEqual(parseClipPath('polygon(0 0,100% 0,0 100%)'), expected);
});

test('m925 parseClipPath accepts scientific notation and negative coordinates', () => {
  assert.deepEqual(parseClipPath('polygon(0 0, 1e2% 0, 0 5e1%)'), {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: L(0, 'px'), y: L(0, 'px') },
      { x: L(100, '%'), y: L(0, 'px') },
      { x: L(0, 'px'), y: L(50, '%') },
    ],
  });
  assert.deepEqual(parseClipPath('inset(1e2%)'), {
    type: 'inset', top: L(100, '%'), right: L(100, '%'), bottom: L(100, '%'), left: L(100, '%'), round: null,
  });
  const neg = parseClipPath('polygon(-10px -5%, 2e1px 30px, 40% 50%)');
  assert.ok(neg);
  assert.deepEqual(neg.points[0], { x: L(-10, 'px'), y: L(-5, '%') });
  assert.deepEqual(neg.points[1], { x: L(20, 'px'), y: L(30, 'px') });
});

test('m925 parseClipPath keeps calc coordinates symbolic and rejects malformed lists', () => {
  const calc = parseClipPath('polygon(calc(100% - 10px) 0, calc(1e2% - 10px) 100%, 0 100%)');
  assert.ok(calc);
  assert.deepEqual(calc.points[0].x, { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 10px)' });
  assert.deepEqual(calc.points[1].x, { type: 'length', value: 0, unit: 'calc', expression: 'calc(1e2% - 10px)' });
  for (const bad of [
    'polygon(0 0, 100% 0, 0 100%,)',
    'polygon(0 0,, 100% 0, 0 100%)',
    'polygon(0 0 100% 0 0 100%)',
    'polygon(0 0, 100% 0)',
    'polygon(var(--x) 0, 100% 0, 0 100%)',
    'polygon(calc(var(--x) + 10px) 0, 100% 0, 0 100%)',
    'polygon(1e999% 0, 100% 0, 0 100%)',
  ]) {
    let out;
    assert.doesNotThrow(() => { out = parseClipPath(bad); });
    assert.equal(out, null, bad);
  }
});

// ---------------------------------------------------------------------------
// Hostile inputs: never throw, fail closed (module never-throws contract)
// ---------------------------------------------------------------------------

test('m925 hostile length contexts and huge strings never throw', () => {
  const evilCtx = {};
  Object.defineProperty(evilCtx, 'parentFontSize', { get() { throw new Error('boom'); } });
  let out;
  assert.doesNotThrow(() => { out = resolveLength(parseLength('2ch'), evilCtx); });
  assert.equal(out, 16);

  const evilValueOf = { parentFontSize: { valueOf() { throw new Error('vo'); } } };
  assert.doesNotThrow(() => { out = resolveLength(parseLength('2ch'), evilValueOf); });
  assert.equal(out, 16);

  const evilOpts = {};
  Object.defineProperty(evilOpts, 'lengthCtx', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => { out = parseFilterList('blur(1rem)', evilOpts); });
  assert.deepEqual(out, [{ type: 'blur', value: 16 }]);

  const evilColor = { currentColor: {} };
  Object.defineProperty(evilColor.currentColor, 'r', { get() { throw new Error('no'); } });
  assert.doesNotThrow(() => { out = parseFilterList('drop-shadow(1px 2px)', evilColor); });
  assert.deepEqual(out, [{
    type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: { r: 0, g: 0, b: 0, a: 1 },
  }]);

  assert.doesNotThrow(() => { out = parseFilterList(`blur(${'1'.repeat(100000)}px)`); });
  assert.equal(out, null);
  assert.doesNotThrow(() => { out = parseClipPath(`polygon(${'0 0,'.repeat(5000)} 1px 1px)`); });
  assert.ok(out === null || out.type === 'polygon');
  if (out) assert.ok(out.points.every((p) => Number.isFinite(p.x.value) && Number.isFinite(p.y.value)));
});

test('m925 non-string and malformed inputs fail closed without throwing', () => {
  for (const bad of [null, undefined, 42, {}, [], '', '   ']) {
    assert.doesNotThrow(() => {
      assert.equal(parseFilterList(bad), null);
      assert.equal(parseClipPath(bad), null);
      assert.equal(parseLength(bad), null);
    });
  }
  for (const bad of [
    'blur(',
    'blur)',
    'blur()extra',
    'drop-shadow()',
    'drop-shadow(1px)',
    'drop-shadow(1px 2px 3px 4px 5px)',
    'drop-shadow(var(--x) 2px)',
    'blur(NaNpx)',
    'blur(Infinitypx)',
    'blur(1e999px)',
    'bogus(1px)',
    'polygon(',
    'inset(1e999%)',
    'circle(NaN%)',
  ]) {
    let out;
    assert.doesNotThrow(() => { out = parseFilterList(bad); });
    if (bad.startsWith('polygon') || bad.startsWith('inset') || bad.startsWith('circle')) {
      assert.doesNotThrow(() => { out = parseClipPath(bad); });
    }
    assert.equal(out, null, bad);
  }
});
