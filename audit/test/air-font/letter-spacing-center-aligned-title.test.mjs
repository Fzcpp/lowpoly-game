// M1222 regression: letter-spaced, center-aligned title lines (.title-en
// in fruit-ninja / brick-breaker menus) must centre on the extent WITHOUT
// the trailing letter-spacing folded into the last cluster.
//
// Evidence (pure Node, no Chrome):
// - styles.css: FN .title-en { font-size: clamp(9px,1.1vw,12px) (11px at
//   1000px viewport), letter-spacing: .42em, text-indent: .42em } inside
//   .start-inner { width: min(880px,100%), text-align: center };
//   BB .title-en { font-size: clamp(11px,1.2vw,13px) (12px at 1000px),
//   letter-spacing: .34em }.
// - M1213 PNGs (wt-1213 fn orig vs AIR): the original FN title ink bbox is
//   x 394..606 (centre 500.0 = container centre) at an 11.0px glyph pitch;
//   the AIR line runs off the right edge. The per-glyph pitch is right in
//   both arms — only the alignment extent is wrong. Per CSS Text 3 §7.2 the
//   trailing letter-spacing at the end of a line is not part of the line
//   alignment extent, so centre/right must measure the trimmed extent
//   (folded width minus one letterSpacing step) while glyph advances/pens
//   keep the pinned folded-step convention.
//
// All assertions below use a deterministic fake provider (Latin 10px,
// space 4px, CJK 16px) so the expected values are exact.
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

function makeProvider() {
  return {
    getAdvance(face, cp) {
      if (cp === 0x20) return 4;
      if (cp > 0x2e80) return 16;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

function layout(text, options = {}) {
  return layoutText({
    text,
    font: { sizePx: 16 },
    lineHeightPx: 20,
    metricsProvider: makeProvider(),
    ...options,
  });
}

function approx(actual, expected, eps = 1e-9, label = '') {
  assert.ok(Math.abs(actual - expected) <= eps, `${label} expected ${expected}, got ${actual}`);
}

// The repo invariants that must survive the alignment fix: pens advance by
// advancePx, line.width is the folded sum (including the trailing step).
function assertPenInvariants(r, label) {
  for (const line of r.lines) {
    let pen = line.x;
    for (const g of line.glyphs) {
      assert.equal(g.x, pen, `${label}: glyph pen follows advancePx chain`);
      pen += g.advancePx;
    }
    approx(line.width, line.glyphs.reduce((s, g) => s + g.advancePx, 0), 1e-9, `${label}: line.width = folded sum`);
  }
}

test('M1222 center: letter-spaced line centres on the extent without trailing letter-spacing', () => {
  // 'AB' @ ls=2: advances [12,12], folded width 24, alignment extent 22.
  // In a 100px container the first pen must be (100-22)/2 = 39 (not 38),
  // so the ink (width - trailing ls) centres exactly at 50.
  const r = layout('AB', { letterSpacing: 2, textAlign: 'center', width: 100 });
  const line = r.lines[0];
  assert.equal(line.glyphs.length, 2);
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [12, 12], 'folded steps unchanged');
  assert.deepEqual(line.glyphs.map((g) => g.x), [39, 51], 'pens evenly spaced, offset uses trimmed extent');
  assert.equal(line.width, 24, 'line.width keeps the folded trailing step');
  assert.equal(line.x, 39);
  assert.equal(r.rect.width, 100);
  approx(line.glyphs[0].x + (line.width - 2) / 2, 50, 1e-9, 'visual centre = container centre');
  assertPenInvariants(r, 'center ls=2');
});

test('M1222 center: 0.2em / 4px / 8px letter-spacing all drop exactly one trailing step from the alignment extent', () => {
  // fontSize 20 -> 0.2em = 4px; also explicit 4px and 8px.
  for (const [ls, label] of [[4, '4px (0.2em @20px)'], [8, '8px']]) {
    const r = layoutText({
      text: 'ABCD',
      font: { sizePx: 20 },
      lineHeightPx: 24,
      letterSpacing: ls,
      textAlign: 'center',
      width: 200,
      metricsProvider: makeProvider(),
    });
    const line = r.lines[0];
    const folded = 4 * (10 + ls);
    assert.equal(line.width, folded, `${label}: folded width`);
    // Pens increase by exactly advance+ls at every step (advance 10).
    for (let i = 1; i < line.glyphs.length; i += 1) {
      assert.equal(line.glyphs[i].x - line.glyphs[i - 1].x, 10 + ls, `${label}: uniform pitch`);
    }
    approx(line.x, (200 - (folded - ls)) / 2, 1e-9, `${label}: centre offset`);
    approx(line.glyphs[0].x + (folded - ls) / 2, 100, 1e-9, `${label}: ink centre = container centre`);
    assertPenInvariants(r, label);
  }
  // 0.2em string form parses to the same px value at 20px font size.
  const r = layoutText({
    text: 'ABCD',
    font: { sizePx: 20 },
    lineHeightPx: 24,
    letterSpacing: '0.2em',
    textAlign: 'center',
    width: 200,
    metricsProvider: makeProvider(),
  });
  assert.equal(r.letterSpacing, 4);
  approx(r.lines[0].x, (200 - (56 - 4)) / 2, 1e-9, '0.2em centre offset');
});

test('M1222 right/end: alignment uses the trimmed extent (ink right edge flush with container)', () => {
  const r = layout('AB', { letterSpacing: 2, textAlign: 'right', width: 100 });
  const line = r.lines[0];
  assert.deepEqual(line.glyphs.map((g) => g.x), [78, 90], 'right offset = 100 - (24 - 2)');
  // Ink right edge (last glyph end minus trailing ls) is flush at 100.
  const last = line.glyphs[line.glyphs.length - 1];
  approx(last.x + last.advancePx - 2, 100, 1e-9, 'ink right edge flush');
  assertPenInvariants(r, 'right ls=2');
});

test('M1222 center: maxWidth-only alignment box also trims the trailing step', () => {
  const r = layout('AB', { letterSpacing: 2, textAlign: 'center', maxWidth: 100 });
  assert.equal(r.lines[0].x, 39, 'offset against maxWidth uses trimmed extent');
  assert.equal(r.rect.width, 100);
  assertPenInvariants(r, 'center maxWidth ls=2');
});

test('M1222 center: negative letter-spacing raises the alignment extent by one step', () => {
  // 'AB' @ ls=-2: advances [8,8], folded 16, extent 18 -> offset 41.
  const r = layout('AB', { letterSpacing: -2, textAlign: 'center', width: 100 });
  const line = r.lines[0];
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [8, 8]);
  assert.equal(line.width, 16);
  assert.equal(line.x, 41, '(100 - 18) / 2');
  approx(line.glyphs[0].x + (line.width - (-2)) / 2, 50, 1e-9, 'ink centre = container centre');
  assertPenInvariants(r, 'center ls=-2');
});

test('M1222: left alignment and zero letter-spacing are untouched', () => {
  const left = layout('AB', { letterSpacing: 2, textAlign: 'left', width: 100 });
  assert.equal(left.lines[0].x, 0);
  assert.deepEqual(left.lines[0].glyphs.map((g) => g.x), [0, 12]);

  const plain = layout('AB', { textAlign: 'center', width: 100 });
  assert.equal(plain.lines[0].x, 40, 'ls=0 centres on the full width (legacy exact)');
  assert.deepEqual(plain.lines[0].glyphs.map((g) => g.advancePx), [10, 10]);
});

test('M1222 center: multi-line pre text trims per line, empty lines keep offset 0', () => {
  const r = layout('AB\n\nC', {
    letterSpacing: 2,
    textAlign: 'center',
    width: 100,
    whiteSpace: 'pre',
  });
  assert.equal(r.lines.length, 3);
  assert.equal(r.lines[0].x, 39, 'AB: (100-22)/2');
  assert.equal(r.lines[0].width, 24);
  // Empty line: width 0, extent unchanged -> offset 50 (no -ls phantom).
  assert.equal(r.lines[1].width, 0);
  assert.equal(r.lines[1].x, 50);
  assert.equal(r.lines[1].glyphs.length, 0);
  // Single char: folded 12, extent 10 -> offset 45.
  assert.equal(r.lines[2].x, 45);
  assert.equal(r.lines[2].width, 12);
  assertPenInvariants(r, 'multi-line center ls=2');
});

test('M1222 center: wrapped lines trim the trailing step of every soft-wrapped line', () => {
  // 'AB CD' @ ls=5: steps A15 B15 sp9 C15 D15. At maxWidth 39 the line
  // breaks at the space (line1 'AB' folded 30 — 'AB ' trimmed to 30, and
  // 30+9=39 would also fit the space, so the break opportunity is taken
  // greedily at the space); each physical line centres on extent 25.
  const r = layout('AB CD', { letterSpacing: 5, textAlign: 'center', maxWidth: 39 });
  assert.deepEqual(r.lines.map((l) => l.text), ['AB', 'CD']);
  for (const line of r.lines) {
    assert.equal(line.width, 30, 'folded width kept');
    assert.equal(line.x, (39 - (30 - 5)) / 2, 'centre offset uses trimmed extent 25');
  }
  assertPenInvariants(r, 'wrapped center ls=5');
});

test('M1222 center: title-shaped mixed Latin/CJK line (fruit-ninja .title-en) centres its ink', () => {
  // FN shape at 11px: 'FRUIT NINJA · 一刀两断', ls 0.42em = 4.62px, container
  // 880px. Advances: Latin/mid 10, space 4, CJK 16 (fake provider scale).
  // Clusters: 5 Latin + space + 5 Latin + space + mid(U+00B7) + space + 4 CJK
  // = 18 glyphs, of which 3 are spaces.
  // Folded width = 11*10 + 3*4 + 4*16 + 18*4.62 = 110+12+64+83.16 = 269.16;
  // alignment extent = 269.16 - 4.62 = 264.54.
  const ls = 4.62;
  const r = layoutText({
    text: 'FRUIT NINJA · 一刀两断',
    font: { sizePx: 11 },
    lineHeightPx: 13,
    letterSpacing: ls,
    textAlign: 'center',
    width: 880,
    metricsProvider: makeProvider(),
  });
  const line = r.lines[0];
  assert.equal(line.glyphs.length, 18);
  approx(line.width, 269.16, 1e-9, 'folded width');
  approx(line.x, (880 - 264.54) / 2, 1e-9, 'centre offset from trimmed extent');
  approx(line.glyphs[0].x + (line.width - ls) / 2, 440, 1e-9, 'ink centre = container centre (880/2)');
  // Pitch inside the Latin run is advance+ls = 14.62 and across the CJK run 20.62.
  approx(line.glyphs[1].x - line.glyphs[0].x, 10 + ls, 1e-9, 'Latin pitch');
  approx(line.glyphs[17].x - line.glyphs[16].x, 16 + ls, 1e-9, 'CJK pitch');
  assertPenInvariants(r, 'title-en shape');
});

test('M1222 center: hidden Cf glyphs keep pen order and the visible tail trims once', () => {
  // 'A' + ZWSP(hidden, advance 0) + 'B': A carries the letter-spacing step
  // (its cluster tail), the hidden ZWSP sits at B's pen with advance 0, and
  // B (visible last cluster) carries the trailing step. Folded width
  // 12+0+12=24, alignment extent 22, offset 39.
  const r = layout('A\u200BB', { letterSpacing: 2, textAlign: 'center', width: 100 });
  const line = r.lines[0];
  assert.equal(line.width, 24);
  assert.equal(line.x, 39);
  assert.deepEqual(line.glyphs.map((g) => g.x), [39, 51, 51]);
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [12, 0, 12]);
  assertPenInvariants(r, 'hidden Cf mid ls=2');
});

test('M1222 center: combining-mark cluster trims once (not per code point)', () => {
  // 'e\u0301x' @ ls=2 with a provider that gives the combining mark 0
  // advance (as in M659): cluster advances [10, 0+2, 10+2], folded width
  // 24, alignment extent 22 — exactly one step trimmed for the line.
  const provider = {
    getAdvance(face, cp) {
      if (cp === 0x0301) return 0;
      if (cp === 0x20) return 4;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const r = layoutText({
    text: 'e\u0301x',
    font: { sizePx: 16 },
    lineHeightPx: 20,
    letterSpacing: 2,
    textAlign: 'center',
    width: 100,
    metricsProvider: provider,
  });
  const line = r.lines[0];
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [10, 2, 12]);
  assert.equal(line.width, 24);
  assert.equal(line.x, 39, 'one trailing step trimmed for the whole line');
  assertPenInvariants(r, 'combining ls=2 center');
});

test('M1222: justify offsets stay 0 and folded widths are unchanged', () => {
  const r = layout('AB CD', { letterSpacing: 5, textAlign: 'justify', maxWidth: 100 });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].x, 0, 'justify never offsets x');
  assert.equal(r.lines[0].width, 15 + 15 + 9 + 15 + 15);
  assertPenInvariants(r, 'justify ls=5');
});
