import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';

// ---------------------------------------------------------------------------
// M940 (M927 option a): trailing letter-spacing is an alignment-only trim.
// `measured.width` (intrinsic sizes, flex bases, wrap limits) must stay
// untrimmed — the M710 subtraction (64.80 -> 63.60 for `开始斩击`) fed back
// as the span's own wrap limit and forced a CJK soft wrap. Chrome keeps the
// folded extent in the inline box (span rect 64.8125) and trims trailing ls
// only at line end when aligning (CSS Text 3 §7.2).
// ---------------------------------------------------------------------------

function setAlign(node, align) {
  const map = { center: TEXT_ALIGN.CENTER, right: TEXT_ALIGN.RIGHT, end: TEXT_ALIGN.END, left: TEXT_ALIGN.LEFT };
  writeStyleU32(node.record, STYLE_U32.TEXT_ALIGN, map[align]);
}

// Host measurer over the real text-layout engine: CJK/full-width advance =
// fontSize (face form: advance = face.sizePx), ls folded into every cluster
// advance (incl. the last), so `开始斩击` @15px ls1.2 = 4 * 16.2 = 64.80.
const MP = {
  getAdvance: (face) => (face && typeof face === 'object' ? face.sizePx : 16),
  getMetrics: () => ({ ascentPx: 90, descentPx: 20, lineGapPx: 0 }),
  getKern: () => 0,
};
function realMeasurer(input) {
  const { text: t, style, maxWidth } = input;
  const r = layoutText({
    text: t,
    font: { sizePx: style?.fontSize || 16 },
    letterSpacing: style?.letterSpacing || 0,
    lineHeightPx: style?.lineHeight || 20,
    whiteSpace: typeof style?.whiteSpace === 'string' ? style.whiteSpace : 'normal',
    ...(Number.isFinite(maxWidth) ? { maxWidth } : {}),
    metricsProvider: MP,
  });
  return {
    width: r.rect.width,
    height: r.rect.height,
    lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
  };
}

const approx = (actual, expected, eps = 1e-6) => Math.abs(actual - expected) <= eps;

test('M940: fruit-ninja button shape — CJK span keeps one line at its flex base', () => {
  // <button inline-flex gap:10> <span>开始斩击</span> <kbd>Enter</kbd> </button>
  // fontSize 15, letterSpacing 1.2 -> run 64.80 (4 * (15 + 1.2)); trimmed
  // M710 width was 63.60, which then wrapped the span at its own base.
  const FS = { fontSize: 15, lineHeight: 18, letterSpacing: 1.2 };
  const label = text('开始斩击', FS);
  const span = el({ display: 'inline', ...FS }, [label]);
  const kbdText = text('Enter', { fontSize: 12, lineHeight: 18 });
  const kbd = el({ display: 'inline-flex', paddingLeft: 5, paddingRight: 5 }, [kbdText]);
  const button = el(
    { display: 'inline-flex', gapX: 10, ...FS },
    [span, kbd],
  );
  setAlign(button, 'center');
  const res = layout(button, { measureTextRun: realMeasurer, viewport: { width: 1000, height: 900 } });

  const spanBox = res.nodes.get(span);
  const labelBox = res.nodes.get(label);
  assert.ok(spanBox && labelBox, 'span and label boxes exist');
  assert.equal(labelBox.lines.length, 1, 'label must stay on one line (M927 wrap regression)');
  assert.ok(approx(labelBox.h, 18), `label height one line, got ${labelBox.h}`);
  assert.ok(labelBox.w >= 64.8 - 1e-9, `label width keeps trailing ls (64.8), got ${labelBox.w}`);
  assert.ok(approx(spanBox.w, labelBox.w), `span box follows the untrimmed width ${spanBox.w} vs ${labelBox.w}`);
  assert.ok(approx(labelBox.trailingTrim || 0, 1.2), `trailingTrim recorded, got ${labelBox.trailingTrim}`);
  const kbdBox = res.nodes.get(kbd);
  assert.ok(kbdBox && approx(kbdBox.y, spanBox.y), 'kbd stays on the same flex line');
});

test('M940: center-aligned single line — glyphs centered on the trimmed extent, box untrimmed', () => {
  // 'AB' @advance 15, ls 2 -> untrimmed 32, alignment extent 30.
  // Container 100: glyphs center at (100 - 30) / 2 = 35, i.e. 1px (ls/2)
  // right of the untrimmed centre (34) — Chrome shifts by ls/2 at centre.
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const lineMeas = ({ text: t, style }) => {
    const ls = style?.letterSpacing || 0;
    const w = t.length ? t.length * 15 + ls : 0;
    return { width: w, height: 20, lines: [{ x: 0, y: 0, w, h: 20 }] };
  };
  const t = text('AB', FS);
  const root = el({ width: 100, ...FS }, [t]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: lineMeas });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.w, 32, 'box keeps the folded trailing ls');
  assert.equal(tb.x, 35, 'centre aligns the trimmed extent (30), not the box');
  assert.equal(tb.lines[0].x, 35);
});

test('M940: right-aligned single line — glyphs flush on the trimmed extent', () => {
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const lineMeas = ({ text: t, style }) => {
    const ls = style?.letterSpacing || 0;
    const w = t.length ? t.length * 15 + ls : 0;
    return { width: w, height: 20, lines: [{ x: 0, y: 0, w, h: 20 }] };
  };
  const t = text('AB', FS);
  const root = el({ width: 100, ...FS }, [t]);
  setAlign(root, 'right');
  const res = layout(root, { measureTextRun: lineMeas });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // Extent 30 flush right: glyphs end at 100, box starts at 100 - 32 + 2 = 70.
  assert.equal(tb.w, 32, 'box keeps the folded trailing ls');
  assert.equal(tb.x, 70, 'right edge aligns the trimmed extent');
  assert.equal(tb.lines[0].x + tb.lines[0].w - 2, 100, 'trimmed glyph end is flush with the container');
});

test('M940: multi-run centered line trims the trailing ls of the rightmost run', () => {
  // Runs: 'AB' (ls 2 -> 32 box) + 'CD' (ls 2 -> 32 box, trailingTrim 2).
  // Line alignment extent = 32 + (32 - 2) = 62; in 104 -> lead 21.
  // The left run keeps its full box extent in the line (its trailing ls is
  // mid-line spacing, not line-end trim).
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const lineMeas = ({ text: t, style }) => {
    const ls = style?.letterSpacing || 0;
    const w = t.length ? t.length * 15 + ls : 0;
    return { width: w, height: 20, lines: [{ x: 0, y: 0, w, h: 20 }] };
  };
  const t1 = text('AB', FS);
  const t2 = text('CD', FS);
  const root = el({ width: 104, ...FS }, [t1, t2]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: lineMeas });
  const b1 = res.nodes.get(t1);
  const b2 = res.nodes.get(t2);
  assert.ok(b1 && b2);
  assert.equal(b1.w, 32);
  assert.equal(b2.w, 32);
  assert.equal(b1.x, 21, 'lead = (104 - 62) / 2');
  assert.equal(b2.x, 21 + 32);
  assert.equal(b2.x + b2.w - 2, 83, 'right trimmed glyph edge = lead 21 + extent 62');
});

test('M940: nowrap text never soft-wraps on a trimmed width (exact fit)', () => {
  // 'AB' ls 5 -> untrimmed 35. A flex base of 35 must hold one nowrap line;
  // the old trimmed base (30) forced either a wrap or ellipsis clipping.
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 5, whiteSpace: 'nowrap' };
  const nowrapMeas = ({ text: t, style }) => {
    const ls = style?.letterSpacing || 0;
    const w = t.length ? t.length * 15 + ls : 0;
    return { width: w, height: 20, lines: [{ x: 0, y: 0, w, h: 20 }] };
  };
  const label = text('AB', FS);
  const child = el({}, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 35, height: 40, ...FS }, [child]);
  const res = layout(root, { measureTextRun: nowrapMeas });
  const lb = res.nodes.get(label);
  assert.ok(lb);
  assert.equal(lb.lines.length, 1, 'nowrap stays one line at exact fit');
  assert.equal(lb.w, 35, 'untrimmed width survives as the flex base');
  assert.equal(lb.h, 20);
});

test('M940: exact-fit flex base never wraps centered CJK text (host-aligning measurer)', () => {
  // Host measurer that self-aligns inside maxWidth AND wraps at maxWidth
  // (layoutText): even there, maxWidth == untrimmed width must give 1 line.
  const FS = { fontSize: 15, lineHeight: 18, letterSpacing: 1.2 };
  const label = text('开始斩击', FS);
  const span = el({ display: 'inline', ...FS }, [label]);
  const button = el({ display: 'inline-flex', gapX: 10, ...FS }, [span]);
  setAlign(button, 'center');
  const res = layout(button, { measureTextRun: realMeasurer, viewport: { width: 1000, height: 900 } });
  const lb = res.nodes.get(label);
  assert.ok(lb);
  assert.equal(lb.lines.length, 1, 'exact-fit base must not soft-wrap');
  assert.ok(lb.w >= 64.8 - 1e-9, `width >= 64.8, got ${lb.w}`);
});

test('M940: resize wider keeps alignment trim (centered glyphs track the container)', () => {
  // Same centered line in two containers: glyphs recenter on the trimmed
  // extent; the box width is unchanged in both.
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const lineMeas = ({ text: t, style }) => {
    const ls = style?.letterSpacing || 0;
    const w = t.length ? t.length * 15 + ls : 0;
    return { width: w, height: 20, lines: [{ x: 0, y: 0, w, h: 20 }] };
  };
  const build = (width) => {
    const t = text('AB', FS);
    const root = el({ width, ...FS }, [t]);
    setAlign(root, 'center');
    return { t, res: layout(root, { measureTextRun: lineMeas }) };
  };
  const a = build(100);
  const b = build(200);
  assert.equal(a.res.nodes.get(a.t).x, 35, '100px: (100-30)/2 = 35');
  assert.equal(b.res.nodes.get(b.t).x, 85, '200px: (200-30)/2 = 85');
  assert.equal(a.res.nodes.get(a.t).w, 32);
  assert.equal(b.res.nodes.get(b.t).w, 32, 'box width independent of container');
});

test('M940: negative letter-spacing keeps box width; alignment extent widens by |ls|', () => {
  // ls=-6, advance 120/char (brick-title shape): 'AB' folds to 234.
  // The old M710 trim widened boxes to 240. M940 keeps 234 in the box and
  // only the alignment extent subtracts the signed trim (-6): 234-(-6)=240,
  // so centered glyphs sit (1000-240)/2 = 380 in a 1000px container.
  const FS = { fontSize: 120, lineHeight: 101, letterSpacing: -6 };
  const meas = ({ text: t, style }) => {
    const ls = style?.letterSpacing || 0;
    const w = t.length ? t.length * 120 + ls : 0;
    return { width: w, height: 101, lines: [{ x: 0, y: 0, w, h: 101 }] };
  };
  const t = text('AB', FS);
  const root = el({ width: 1000, ...FS }, [t]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: meas });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.w, 234, 'box width stays the folded extent');
  assert.equal(tb.x, 380, 'alignment extent is 234-(-6)=240 -> lead 380');
});
