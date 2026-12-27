import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { layoutText as rawLayoutText, applyTextTransform } from '../../src/air-font/text-layout.mjs';
import { TEXT_TRANSFORM } from '../../src/air-contracts/style-contract.mjs';

const TEXT = 'alpha beta gamma';

function createStubShaper() {
  return {
    openFace() {
      return { faceId: 1 };
    },
    getAdvance(face, codePoint) {
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return (codePoint === 32 ? 0.25 : 0.6) * size;
    },
    getKern() {
      return 0;
    },
    getMetrics(face) {
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return { unitsPerEm: 1000, ascent: size * 0.8, descent: size * 0.2, lineGap: 0 };
    },
  };
}

function createEngine() {
  return createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontFamily: 'TestSans',
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    defaultFontSizePx: 20,
  });
}

function glyphXs(layoutResult) {
  return layoutResult.lines.flatMap((line) => line.glyphs.filter((g) => !g.hidden).map((g) => [g.char, g.x, g.advancePx]));
}

test('M952 measureText forwards wordSpacing=3px: exact multi-word width delta and parity with layoutText paint positions', () => {
  const engine = createEngine();
  try {
    const baseStyle = { fontFamily: 'TestSans', fontSize: 20, lineHeight: 24, letterSpacing: 0, whiteSpace: 'nowrap' };
    const m0 = engine.measureText(TEXT, { ...baseStyle, wordSpacing: 0 });
    const m3 = engine.measureText(TEXT, { ...baseStyle, wordSpacing: 3 });
    const mPx = engine.measureText(TEXT, { ...baseStyle, wordSpacing: '3px' });

    // 14 non-space chars * (0.6 * 20) + 2 spaces * (0.25 * 20) = 168 + 10 = 178.
    const expectedBaseWidth = rawLayoutText({
      text: TEXT,
      font: { family: 'TestSans', sizePx: 20 },
      letterSpacing: 0,
      wordSpacing: 0,
      whiteSpace: 'nowrap',
      lineHeightPx: 24,
      metricsProvider: engine.metricsProvider,
    }).width;
    assert.equal(m0.width, expectedBaseWidth);
    assert.equal(m0.width, 178);
    assert.equal(m3.width - m0.width, 6, 'two U+0020 word separators each gain exactly 3px');
    assert.equal(mPx.width - m0.width, 6, "'3px' string gains the same 6px");

    const paint0 = engine.layoutText({
      text: TEXT,
      font: { family: 'TestSans', sizePx: 20 },
      lineHeightPx: 24,
      letterSpacing: 0,
      wordSpacing: 0,
      whiteSpace: 'nowrap',
    });
    const paint3 = engine.layoutText({
      text: TEXT,
      font: { family: 'TestSans', sizePx: 20 },
      lineHeightPx: 24,
      letterSpacing: 0,
      wordSpacing: 3,
      whiteSpace: 'nowrap',
    });

    assert.equal(paint0.width, m0.width, 'paint layoutText and measureText agree at wordSpacing=0');
    assert.equal(paint3.width, m3.width, 'paint layoutText and measureText agree at wordSpacing=3');
    assert.equal(paint3.width - paint0.width, 6);

    const xs0 = glyphXs(paint0);
    const xs3 = glyphXs(paint3);
    assert.equal(xs0.length, xs3.length);
    let spacesBefore = 0;
    for (let i = 0; i < xs0.length; i += 1) {
      assert.equal(xs0[i][0], xs3[i][0]);
      const expectedShift = spacesBefore * 3;
      assert.equal(xs3[i][1] - xs0[i][1], expectedShift, `glyph ${xs0[i][0]} x shifts by preceding wordSpacing`);
      if (xs0[i][0] === ' ') {
        assert.equal(xs3[i][2] - xs0[i][2], 3, 'space advancePx grows by wordSpacing');
        spacesBefore += 1;
      }
    }
    assert.equal(spacesBefore, 2);
  } finally {
    engine.dispose();
  }
});

test('M952 wordSpacing default/0 unchanged and numeric string / px / em / % / negative / normal forms follow text-layout semantics', () => {
  const engine = createEngine();
  try {
    const style = { fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' };
    const baseline = engine.measureText(TEXT, style);
    assert.equal(baseline.width, 178);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: 0 }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: '0' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: 'normal' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: '' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: null }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: 'garbage' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: Number.NaN }), baseline);

    for (const input of [3, '3', '3px']) {
      assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: input }).width, 184, `wordSpacing=${String(input)} -> +6px`);
    }
    assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: '0.15em' }).width, 184, '0.15em of 20px font = 3px per space');
    assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: '15%' }).width, 184, '15% of 20px font = 3px per space');
    assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: -2 }).width, 174, 'negative wordSpacing -2 narrows each of the 2 spaces by 2px');

    const fromStyle = engine.layoutText({
      text: TEXT,
      style: { fontSize: 20, lineHeight: 24, wordSpacing: '3px', whiteSpace: 'nowrap' },
    });
    assert.equal(fromStyle.width, engine.measureText(TEXT, { fontSize: 20, lineHeight: 24, wordSpacing: '3px', whiteSpace: 'nowrap' }).width);
    const topLevelWins = engine.layoutText({
      text: TEXT,
      font: { sizePx: 20 },
      lineHeightPx: 24,
      whiteSpace: 'nowrap',
      wordSpacing: 0,
      style: { wordSpacing: 99 },
    });
    assert.equal(topLevelWins.width, 178, 'explicit top-level wordSpacing=0 overrides options.style.wordSpacing');
  } finally {
    engine.dispose();
  }
});

test('M952 hostile style records with throwing getters, ownKeys traps, Symbol/valueOf traps never throw in measureText/layoutText', () => {
  const engine = createEngine();
  try {
    const hostileKeys = [
      'fontFamily', 'fontFamilyList', 'familyList', 'fontFamilyCss', 'familyCss', 'family',
      'fontFamilyName', 'fontFamilyStrId', 'fontSize', 'fontSizePx', 'sizePx', 'fontWeight',
      'weight', 'style', 'lineHeight', 'letterSpacing', 'wordSpacing', 'whiteSpace', 'textAlign',
      'textTransform', 'text', 'maxWidth', 'metricsProvider',
    ];
    for (const badKey of hostileKeys) {
      const target = { fontSize: 20, lineHeight: 24, wordSpacing: 3, text: TEXT };
      const hostile = new Proxy(target, {
        get(t, prop) {
          if (prop === badKey) throw new Error(`hostile getter ${String(prop)}`);
          return t[prop];
        },
        ownKeys() {
          throw new Error('hostile ownKeys trap');
        },
        getOwnPropertyDescriptor() {
          throw new Error('hostile getOwnPropertyDescriptor trap');
        },
      });
      assert.doesNotThrow(() => engine.measureText(TEXT, hostile, hostile), `measureText with throwing ${badKey} / ownKeys`);
      assert.doesNotThrow(() => engine.layoutText(hostile), `layoutText with throwing ${badKey} / ownKeys`);
      assert.doesNotThrow(() => engine.layoutText({ text: TEXT, font: hostile, style: hostile }), `layoutText nested font/style ${badKey}`);
    }

    const proxyNoTrapThrow = new Proxy({}, {
      get() {
        throw new Error('every getter throws');
      },
      ownKeys() {
        return ['wordSpacing', 'fontSize', 'lineHeight'];
      },
      getOwnPropertyDescriptor() {
        return { enumerable: true, configurable: true };
      },
    });
    const mFallback = engine.measureText(TEXT, proxyNoTrapThrow, proxyNoTrapThrow);
    assert.equal(mFallback.width, 178, 'all-throwing getters fall back to default wordSpacing=0 width');
    assert.doesNotThrow(() => engine.layoutText(proxyNoTrapThrow));

    const symbolTrap = {
      [Symbol.toPrimitive]() {
        throw new Error('Symbol.toPrimitive trap');
      },
      valueOf() {
        throw new Error('valueOf trap');
      },
      toString() {
        throw new Error('toString trap');
      },
    };
    assert.doesNotThrow(() => engine.measureText(symbolTrap, { fontSize: 20, wordSpacing: symbolTrap, letterSpacing: symbolTrap, lineHeight: symbolTrap }, { maxWidth: symbolTrap }));
    assert.doesNotThrow(() => engine.layoutText({ text: symbolTrap, font: { sizePx: 20 }, wordSpacing: symbolTrap, letterSpacing: symbolTrap, lineHeightPx: symbolTrap }));

    const revocable = Proxy.revocable({ fontSize: 20, wordSpacing: 3 }, {});
    revocable.revoke();
    assert.doesNotThrow(() => engine.measureText(TEXT, revocable.proxy, revocable.proxy));
    assert.doesNotThrow(() => engine.layoutText(revocable.proxy));
  } finally {
    engine.dispose();
  }
});

test('M952 lifecycle guard still wins before hostile getters and disposal behavior is unchanged', () => {
  const gated = createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontFamily: 'TestSans',
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    fontGate() {
      throw new Error('font gate closed');
    },
  });
  try {
    assert.throws(() => gated.measureText('a b', { wordSpacing: 3 }), /font gate closed/);
    assert.throws(() => gated.layoutText({ text: 'a b', wordSpacing: 3 }), /font gate closed/);
  } finally {
    gated.dispose();
  }
  assert.throws(() => gated.measureText('a b', {}), /disposed/);
  assert.throws(() => gated.layoutText({ text: 'a b' }), /disposed/);
});

test('M952 textTransform is applied exactly once inside air-font text-layout and measurement uses the transformed string', () => {
  const engine = createEngine();
  try {
    assert.equal(applyTextTransform('hELLO wORLD nasa', 'capitalize'), 'HELLO WORLD Nasa', 'CSS capitalize uppercases first letter of each word and leaves other letters unchanged');
    const cases = [
      ['hElLo wOrLd', 'uppercase', 'HELLO WORLD', TEXT_TRANSFORM.UPPERCASE],
      ['HELLO World', 'lowercase', 'hello world', TEXT_TRANSFORM.LOWERCASE],
      ['straße élan 中文🚀', 'uppercase', 'STRASSE ÉLAN 中文🚀', TEXT_TRANSFORM.UPPERCASE],
      // Non-idempotent casing input: 'ß' -> uppercase 'SS'; if css-text/font-engine pre-transformed
      // and layoutText transformed a second time, 'ı' (dotless i, uppercase 'I', lowercase 'ı') or
      // length-changing ß chains would diverge. Use Greek with tonos/ypogegrammeni + 'İ' to catch double work:
      // 'ΐ' uppercase is 'Ϊ́' (decomposed). For layoutText single-pass, visualText must equal applyTextTransform(raw, mode).
      ['ΐ ß ﬀ', 'uppercase', applyTextTransform('ΐ ß ﬀ', 'uppercase'), TEXT_TRANSFORM.UPPERCASE],
    ];
    for (const [raw, modeName, expectedVisual, enumValue] of cases) {
      assert.equal(expectedVisual, applyTextTransform(raw, modeName));

      const direct = engine.layoutText({
        text: raw,
        font: { family: 'TestSans', sizePx: 20 },
        textTransform: modeName,
        whiteSpace: 'nowrap',
        letterSpacing: 0,
        wordSpacing: 0,
      });
      assert.equal(direct.text, raw, 'original text preserved');
      assert.equal(direct.originalText, raw);
      assert.equal(direct.visualText, expectedVisual, 'visualText transformed once (not re-transformed)');
      assert.equal(direct.textTransform, modeName);

      const viaEnum = engine.layoutText({
        text: raw,
        font: { family: 'TestSans', sizePx: 20 },
        textTransform: enumValue,
        whiteSpace: 'nowrap',
        letterSpacing: 0,
        wordSpacing: 0,
      });
      assert.equal(viaEnum.visualText, expectedVisual, 'numeric StyleRecord TEXT_TRANSFORM enum supported');

      const measured = engine.measureText(raw, {
        fontFamily: 'TestSans',
        fontSize: 20,
        lineHeight: 24,
        textTransform: modeName,
        whiteSpace: 'nowrap',
      });
      const measuredVisualOnce = engine.layoutText({
        text: expectedVisual,
        font: { family: 'TestSans', sizePx: 20 },
        textTransform: 'none',
        lineHeightPx: 24,
        whiteSpace: 'nowrap',
      });
      assert.equal(measured.width, measuredVisualOnce.width, `measurement for textTransform=${modeName} measures transformed string width`);
    }

    const rawSharpS = engine.measureText('ß', { fontSize: 20, textTransform: 'uppercase', whiteSpace: 'nowrap' });
    const upperOnce = engine.measureText('SS', { fontSize: 20, textTransform: 'none', whiteSpace: 'nowrap' });
    assert.equal(rawSharpS.width, upperOnce.width, 'ß uppercase expands to SS for measurement, measured once');
  } finally {
    engine.dispose();
  }
});
