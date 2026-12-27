import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { layoutText, tabularNumericAdvancePx } from '../../src/air-font/text-layout.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { createFontStack } from '../../src/air-font-stack/index.mjs';

// M1001: wire `font-variant-numeric: tabular-nums` / font-feature-settings `"tnum"`
// into layoutText's actual glyph advances.
//
// Before this change `tabularNumericAdvancePx` was only exported for the style
// layer (M855) and `grep tabularNumericAdvancePx src/` found zero call sites in
// shaping: a provider returning raw hmtx advances (Rust FontShaper) therefore
// never equalized digit widths, so timers/scores kept proportional steps even
// when the caller requested tabular-nums. layoutText now resolves the effective
// request (featureSettings tnum last-declared > fontVariantNumeric >
// font-variant shorthand; illegal/conflicting declarations never trigger) and,
// only when requested, replaces ASCII digit baseAdvance with the common
// (maximum, per resolved face) digit advance already measured for the digits
// present. Kern and letterSpacing/wordSpacing are still added exactly once by
// the existing formula, and replacement (not addition) means a provider that
// already applies tnum keeps its advances unchanged — no double application.
// Glyph selection is untouched: contours still come from the provider face.

// Proportional-digit face (like the M855 fixture): digits are 4..8px wide.
const DIGIT_PROP = {
  0x30: 8, 0x31: 4, 0x32: 6, 0x33: 6, 0x34: 7,
  0x35: 6, 0x36: 7, 0x37: 7, 0x38: 8, 0x39: 7,
};

function proportionalProvider() {
  return {
    getAdvance(_face, cp) {
      if (cp === 0x20) return 4;
      return DIGIT_PROP[cp] !== undefined ? DIGIT_PROP[cp] : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

function layout(text, font = {}, options = {}, provider = proportionalProvider()) {
  return layoutText({
    text,
    font: { family: 'Prop', sizePx: 16, ...font },
    metricsProvider: provider,
    ...options,
  });
}

function advances(result) {
  return result.lines.flatMap((line) => line.glyphs.map((g) => g.advancePx));
}

function assertLineInvariants(result, label) {
  for (const line of result.lines) {
    let pen = line.x;
    for (const glyph of line.glyphs) {
      assert.equal(glyph.x, pen, `${label}: glyph x follows pen`);
      assert.equal(glyph.char, String.fromCodePoint(glyph.codePoint), `${label}: char matches cp`);
      pen += glyph.advancePx;
    }
    assert.ok(Math.abs(line.width - pen + line.x) < 1e-9, `${label}: line width = sum(advancePx)`);
  }
}

test('M1001: tabular-nums equalizes digit advances in layoutText', () => {
  const r = layout('19:11', { fontVariantNumeric: ['tabular-nums'] });
  // Present digits are 1 (4px) and 9 (7px): common advance is the max, 7.
  // The colon keeps its provider advance (10px).
  assert.deepEqual(advances(r), [7, 7, 10, 7, 7]);
  assertLineInvariants(r, 'tabular digits');
  // Same through the OpenType alias and the string form.
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['tnum'] })), [7, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: 'tabular-nums slashed-zero' })), [7, 7]);
  // Full sweep of present digits equalizes to the widest present digit (8).
  assert.deepEqual(
    advances(layout('0123456789', { fontVariantNumeric: ['tabular-nums'] })),
    [8, 8, 8, 8, 8, 8, 8, 8, 8, 8],
  );
  // Non-digit glyphs are untouched by the wiring.
  assert.deepEqual(advances(layout('a1b9', { fontVariantNumeric: ['tabular-nums'] })), [10, 7, 10, 7]);
});

test('M1001: without a tabular request, advances stay exactly as the provider gives', () => {
  assert.deepEqual(advances(layout('19:11')), [4, 7, 10, 4, 4]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['normal'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['proportional-nums'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['lining-nums', 'slashed-zero'] })), [4, 7]);
  // Illegal/conflicting declarations never trigger (conservative rule).
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['tabular-nums', 'proportional-nums'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['bogus-nums'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: 'tabular-nums, slashed-zero' })), [4, 7]);
});

test('M1001: font-feature-settings "tnum" last declaration governs, then fontVariantNumeric', () => {
  // tnum on via feature settings alone.
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 1' })), [7, 7]);
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"liga" 0, "tnum" on' })), [7, 7]);
  // tnum off overrides a tabular fontVariantNumeric (last feature declaration wins).
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"tnum" 0' })),
    [4, 7],
  );
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"tnum" off' })),
    [4, 7],
  );
  // Repeated tnum entries: the last one decides.
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 0, "tnum" 1' })), [7, 7]);
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 1, "tnum" 0' })), [4, 7]);
  // feature settings without a tnum entry defer to fontVariantNumeric.
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"liga" 0' })),
    [7, 7],
  );
  // A bare "normal" feature value (host default shape) carries no opinion.
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: 'normal' })),
    [7, 7],
  );
  // pnum off-state does not cancel a tabular fontVariantNumeric (only tnum entries govern).
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"pnum" 1' })),
    [7, 7],
  );
});

test('M1001: font-variant shorthand tabular-nums triggers when longhands are absent', () => {
  assert.deepEqual(advances(layout('19', { fontVariant: 'tabular-nums small-caps' })), [7, 7]);
  // fontVariantNumeric (even proportional) takes precedence over the shorthand.
  assert.deepEqual(
    advances(layout('19', { fontVariant: 'tabular-nums', fontVariantNumeric: ['proportional-nums'] })),
    [4, 7],
  );
  // Within the shorthand the last of tabular/proportional wins.
  assert.deepEqual(advances(layout('19', { fontVariant: 'tabular-nums proportional-nums' })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariant: 'proportional-nums tabular-nums' })), [7, 7]);
});

test('M1001: letterSpacing and kern are added exactly once on top of the common advance', () => {
  const spaced = layout('19', { fontVariantNumeric: ['tabular-nums'] }, { letterSpacing: 2 });
  assert.deepEqual(advances(spaced), [9, 9], 'common 7 + letterSpacing 2, once');

  const kernProvider = {
    getAdvance(_face, cp) {
      if (cp === 0x20) return 4;
      return DIGIT_PROP[cp] !== undefined ? DIGIT_PROP[cp] : 10;
    },
    getKern(_face, a, b) {
      return a >= 0x30 && a <= 0x39 && b >= 0x30 && b <= 0x39 ? -2 : 0;
    },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const kerned = layout('19', { fontVariantNumeric: ['tabular-nums'] }, {}, kernProvider);
  // First digit: common 7 (no leading kern); second: common 7 + kern -2.
  assert.deepEqual(advances(kerned), [7, 5]);
  assert.equal(kerned.lines[0].width, 12);
  assertLineInvariants(kerned, 'tabular kern');
  // Without tabular the provider advances are untouched (kern still applies).
  assert.deepEqual(advances(layout('19', {}, {}, kernProvider)), [4, 5]);
});

test('M1001: a provider that already applies tnum is not double-adjusted', () => {
  // Provider honors the face's tabular declaration itself: every digit 9px.
  // Replacement semantics must keep 9 (not 9 + max, not max-of-present widening).
  const alreadyTabular = {
    getAdvance(face, cp) {
      if (cp >= 0x30 && cp <= 0x39) {
        const declared = face && face.fontVariantNumeric;
        const tabular = Array.isArray(declared) && declared.includes('tabular-nums');
        return tabular ? 9 : DIGIT_PROP[cp];
      }
      return cp === 0x20 ? 4 : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'] }, {}, alreadyTabular)),
    [9, 9],
  );
  // And without the request the provider's proportional advances pass through.
  assert.deepEqual(advances(layout('19', {}, {}, alreadyTabular)), [4, 7]);
});

test('M1001: mixed fallback faces equalize per face, never across faces', () => {
  // Digits resolve to three faces: '1' -> LAT2 (4px), other digits -> LAT (8px),
  // CJK -> CJK. The common width must be computed inside each face: LAT2 '1'
  // stays 4 (its own face has no wider present digit), it must not inflate to
  // the LAT maximum 8, and LAT digits must not shrink to the LAT2 width.
  const provider = {
    getAdvance(_face, cp) {
      if (cp >= 0x30 && cp <= 0x39) return cp === 0x31 ? 4 : 8;
      if (cp >= 0x4e00 && cp <= 0x9fff) return 16;
      return cp === 0x20 ? 4 : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
    getFontId(_face, cp) {
      if (cp >= 0x4e00 && cp <= 0x9fff) return 'CJK|400|normal|0';
      return cp === 0x31 ? 'LAT2|400|normal|0' : 'LAT|400|normal|0';
    },
  };
  const tabular = layout('19最19', { fontVariantNumeric: ['tabular-nums'] }, {}, provider);
  assert.deepEqual(advances(tabular), [4, 8, 16, 4, 8]);
  assertLineInvariants(tabular, 'fallback tabular');
  assert.deepEqual(advances(layout('19最19', {}, {}, provider)), [4, 8, 16, 4, 8]);
});

test('M1001: tabular advances feed line breaking (wrap width uses equalized steps)', () => {
  const r = layout('19 19', { fontVariantNumeric: ['tabular-nums'] }, { maxWidth: 24 });
  // Each token is 7 + 7 = 14px tabular (proportional would be 11px and both
  // tokens would fit in 24px + space on one line at 4 + 11 + 4 + 11 = 30 > 24
  // either way; the wrap proves the equalized width drives the break).
  assert.deepEqual(r.lines.map((l) => l.text), ['19', '19']);
  assert.deepEqual(r.lines.map((l) => l.width), [14, 14]);
  assertLineInvariants(r, 'tabular wrap');
});

test('M1001: tabularNumericAdvancePx helper still reports the provider max (M855 contract)', () => {
  assert.equal(tabularNumericAdvancePx(proportionalProvider(), { sizePx: 16 }), 8);
  // The wiring's common advance for a present subset never exceeds that max.
  const subset = advances(layout('19', { fontVariantNumeric: ['tabular-nums'] }));
  assert.ok(subset.every((v) => v <= 8));
});

// --- real system font (guarded, no Chrome) -----------------------------------
// Segoe UI digits are already tabular in hmtx (all 8.625px at 16px), so the
// wiring must be a no-op there: equal widths with and without the request, and
// both equal the provider's own advances. The test pins that the real
// FontShaper provider path (getFontId grouping included) stays consistent.

const SEG_PATH = 'C:/Windows/Fonts/segoeui.ttf';
const hasRealFont = existsSync(SEG_PATH);

function wasmBytes() {
  return new Uint8Array(readFileSync(new URL(
    '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url,
  )));
}

test('M1001 real Segoe UI (skipped without the font): tabular wiring is consistent with hmtx', { skip: !hasRealFont }, () => {
  const bytes = new Uint8Array(readFileSync(SEG_PATH));
  const stack = createFontStack({
    faces: [{ family: 'Segoe UI', bytes, weight: 400, style: 'normal', faceIndex: 0 }],
  });
  const shaper = createFontShaper({ wasmBytes: wasmBytes() });
  try {
    shaper.openFace(bytes, { family: 'Segoe UI', fontSizePx: 16, weight: 400, faceIndex: 0 });
    const provider = shaper.toFallbackMetricsProvider({
      coverage: {
        hasCodePoint(face, cp) {
          return stack.hasCodePoint({ family: 'Segoe UI', bytes, weight: 400, style: 'normal', faceIndex: 0 }, cp);
        },
      },
    });
    const font = { family: 'Segoe UI', familyList: ['Segoe UI'], sizePx: 16 };
    const plain = layoutText({ text: '0123456789', font, metricsProvider: provider });
    const tabular = layoutText({
      text: '0123456789',
      font: { ...font, fontVariantNumeric: ['tabular-nums'] },
      metricsProvider: provider,
    });
    const plainAdv = advances(plain);
    const tabularAdv = advances(tabular);
    // Whatever the face's hmtx widths are, tabular equalizes within the face.
    assert.ok(tabularAdv.every((v) => v === tabularAdv[0]), 'tabular digits share one advance');
    assert.equal(tabularAdv[0], Math.max(...plainAdv), 'common advance is the widest hmtx digit');
    // Per-glyph fontId grouping survives the wiring.
    for (const glyph of tabular.lines[0].glyphs) {
      assert.equal(glyph.fontId, 'Segoe UI|400|normal|0');
    }
    assertLineInvariants(tabular, 'real tabular');
    assertLineInvariants(plain, 'real plain');
  } finally {
    shaper.dispose();
  }
});
