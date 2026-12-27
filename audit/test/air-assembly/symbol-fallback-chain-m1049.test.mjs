import test from 'node:test';
import assert from 'node:assert/strict';

import { fontHasCodePoint } from '../../src/air-font-stack/index.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { buildTestTtf } from './helpers.mjs';

// M1049: wire the symbol/icon fallback chain for non-Latin icon glyphs (music notes U+266A/U+266B,
// gear, hearts, geometric shapes, dingbats and the emoji planes) to a loaded Segoe UI Symbol face,
// extending the M979 heart rescue. Primary Latin/CJK coverage must never be stolen by the symbol
// face, and CJK priority stays ahead of the rescue stage.

const MUSIC_NOTE = 0x266a; // ♪
const BEAMED_NOTES = 0x266b; // ♫
const GEAR = 0x2699; // ⚙
const BLACK_HEART = 0x2665; // ♥
const WHITE_HEART = 0x2661; // ♡
const BLACK_SQUARE = 0x25a0; // ■
const EMOJI_PLANE = 0x1f600; // 😀 (outside any BMP cmap format-4 fixture; coverage negative)
const LATIN_A = 65;
const CJK_DIAN = 0x70b9; // 点

// Primary covers Latin only, NOT CJK and NOT the music/symbol code points, so the CJK chain face
// genuinely owns the Chinese characters (a primary that also covered CJK would win by chain order,
// as in the M979 fixture shape). Note the format-4 fixture cmap cannot encode astral code points
// (>0xFFFF round-trips as a negative glyph id), so the emoji plane is exercised only as a negative.
const PRIMARY_BYTES = buildTestTtf({
  codePoints: [LATIN_A, 0x4e00],
  advances: [600, 1000],
});
const SYMBOL_BYTES = buildTestTtf({
  codePoints: [MUSIC_NOTE, BEAMED_NOTES, GEAR, BLACK_HEART, WHITE_HEART, BLACK_SQUARE],
  advances: [800, 800, 800, 800, 800, 800],
});
const EMOJI_BYTES = buildTestTtf({
  codePoints: [MUSIC_NOTE, GEAR, BLACK_SQUARE],
  advances: [900, 900, 900],
});

function stubShaper() {
  return {
    openFace() {
      return {};
    },
    getAdvance(face) {
      const byFamily = {
        PrimarySans: 11,
        CjkFace: 22,
        'Segoe UI Symbol': 33,
        'Segoe UI Emoji': 44,
        SEGOE_UI_SYMBOL_LOWER: 55,
        'IconCoverFace': 66,
      };
      const family = face && face.family;
      if (family === 'segoe ui symbol') return 55;
      return byFamily[family] ?? 5;
    },
    getKern() {
      return 0;
    },
    getMetrics() {
      return { unitsPerEm: 1000, ascent: 16, descent: 4, lineGap: 0 };
    },
  };
}

function createMusicEngine(extraFaces = []) {
  return createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: buildTestTtf({ codePoints: [CJK_DIAN, 0x4e00], advances: [1000, 1000] }) },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES },
      ...extraFaces,
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
}

test('M1049 fixtures genuinely cover the music/symbol code points (non-vacuous)', () => {
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, MUSIC_NOTE), false, 'primary lacks U+266A');
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, BEAMED_NOTES), false);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, GEAR), false);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, BLACK_HEART), false);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, LATIN_A), true);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, CJK_DIAN), false, 'primary lacks the CJK char too (CjkFace owns it)');
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, MUSIC_NOTE), true, 'symbol face covers U+266A');
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, BEAMED_NOTES), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, GEAR), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, BLACK_HEART), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, BLACK_SQUARE), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, LATIN_A), false, 'symbol face must not cover Latin A');
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, CJK_DIAN), false, 'symbol face must not cover CJK');
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, EMOJI_PLANE), false);
});

test('M1049 U+266A selects the Segoe UI Symbol face while Latin and CJK keep their faces', () => {
  const engine = createMusicEngine();
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };

    for (const cp of [MUSIC_NOTE, BEAMED_NOTES, GEAR, BLACK_HEART, WHITE_HEART, BLACK_SQUARE]) {
      const picked = engine.metricsProvider.getAdvanceForCodePoint(style, cp);
      assert.equal(picked.face, 'Segoe UI Symbol', `U+${cp.toString(16).toUpperCase()} routes to the symbol face`);
      assert.equal(picked.covered, true);
      assert.equal(picked.advance, 33);
      assert.equal(engine.metricsProvider.getAdvance(style, cp), 33);
      assert.equal(
        engine.metricsProvider.getFontId(style, cp),
        'Segoe UI Symbol|400|normal|0',
      );
      assert.equal(
        engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, cp).family,
        'Segoe UI Symbol',
        `rasterization routes U+${cp.toString(16).toUpperCase()} to the symbol family`,
      );
    }

    // Latin stays on the primary face, CJK on its chain face: the symbol face never steals them.
    assert.equal(engine.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, LATIN_A).face, 'PrimarySans');
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, LATIN_A).family,
      'PrimarySans',
    );
    assert.equal(engine.metricsProvider.getAdvance(style, CJK_DIAN), 22);
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, CJK_DIAN).face, 'CjkFace');
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, CJK_DIAN).family,
      'CjkFace',
      'CJK priority is unchanged: symbol rescue runs after the chain CJK pick',
    );
  } finally {
    engine.dispose();
  }
});

test('M1049 symbol face already inside the configured chain is the chain pick (no rescue needed)', () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: buildTestTtf({ codePoints: [CJK_DIAN], advances: [1000] }) },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace', 'Segoe UI Symbol'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face, 'Segoe UI Symbol');
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).covered, true);
    assert.equal(engine.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(engine.metricsProvider.getAdvance(style, CJK_DIAN), 22);
  } finally {
    engine.dispose();
  }
});

test('M1049 loaded symbol face family matches ASCII case-insensitively (manifest wiring)', () => {
  // The M1042 manifest may register the family in any case; a lowercase registration must still
  // be found as the symbol face and its weight-400 normal face selected.
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'segoe ui symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'segoe ui symbol');
    assert.equal(picked.covered, true);
    assert.equal(picked.advance, 55);
    assert.equal(
      engine.metricsProvider.getFontId(style, MUSIC_NOTE),
      'segoe ui symbol|400|normal|0',
    );
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, MUSIC_NOTE).family,
      'segoe ui symbol',
    );
    assert.equal(engine.metricsProvider.getAdvance(style, LATIN_A), 11, 'Latin A stays primary');
  } finally {
    engine.dispose();
  }
});

test('M1049 Segoe UI Symbol beats later-declared emoji/icon coverers; emoji wins when Symbol absent', () => {
  const withBoth = createMusicEngine([
    { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES },
    { family: 'IconCoverFace', bytes: EMOJI_BYTES },
  ]);
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(
      withBoth.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face,
      'Segoe UI Symbol',
      'well-known symbol family preferred over emoji/icon coverers',
    );
    assert.equal(withBoth.metricsProvider.getAdvance(style, MUSIC_NOTE), 33);
  } finally {
    withBoth.dispose();
  }

  const emojiOnly = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: buildTestTtf({ codePoints: [CJK_DIAN], advances: [1000] }) },
      { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(emojiOnly.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face, 'Segoe UI Emoji');
    assert.equal(emojiOnly.metricsProvider.getAdvance(style, GEAR), 44);
    assert.equal(emojiOnly.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(emojiOnly.metricsProvider.getAdvance(style, CJK_DIAN), 22);
  } finally {
    emojiOnly.dispose();
  }
});

test('M1049 normal-style symbol face beats an italic one for a normal request (style rank)', () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'italic' },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'Segoe UI Symbol');
    assert.equal(picked.fontId, 'Segoe UI Symbol|400|normal|0', 'normal face wins over the italic twin');
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, MUSIC_NOTE).style,
      'normal',
    );
  } finally {
    engine.dispose();
  }
});

test('M1049 uncovered symbol code point keeps the chain head with covered=false', () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: buildTestTtf({ codePoints: [CJK_DIAN], advances: [1000] }) },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'PrimarySans');
    assert.equal(picked.covered, false);
    assert.equal(engine.metricsProvider.getAdvance(style, MUSIC_NOTE), 11, 'legacy chain-head behavior');
    // Astral emoji-plane code points are outside the rescue gate's BMP fixture coverage and must
    // not crash or spuriously claim coverage.
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, EMOJI_PLANE).covered, false);
  } finally {
    engine.dispose();
  }
});

test('M1049 CJK ideographs never route to the symbol face even when it incidentally covers one', () => {
  // A symbol face that (hypothetically) covers a CJK code point must still lose to the chain CJK
  // face: the rescue gate excludes CJK ranges and the chain pick runs first.
  const greedySymbol = buildTestTtf({
    codePoints: [CJK_DIAN, MUSIC_NOTE],
    advances: [800, 800],
  });
  assert.equal(fontHasCodePoint(greedySymbol, CJK_DIAN), true, 'fixture genuinely covers the CJK char');
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: buildTestTtf({ codePoints: [CJK_DIAN], advances: [1000] }) },
      { family: 'Segoe UI Symbol', bytes: greedySymbol },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(engine.metricsProvider.getAdvance(style, CJK_DIAN), 22, 'CJK char stays on the CJK face');
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, CJK_DIAN).face, 'CjkFace');
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, CJK_DIAN).family,
      'CjkFace',
    );
    assert.equal(engine.metricsProvider.getAdvance(style, MUSIC_NOTE), 33, 'music note still rescues');
  } finally {
    engine.dispose();
  }
});
