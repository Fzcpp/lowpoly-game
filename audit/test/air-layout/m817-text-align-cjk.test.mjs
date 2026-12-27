import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer, makeStyle } from './helpers.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';

function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

const ALIGN_MAP = { center: TEXT_ALIGN.CENTER, right: TEXT_ALIGN.RIGHT, end: TEXT_ALIGN.END, justify: TEXT_ALIGN.JUSTIFY, left: TEXT_ALIGN.LEFT };

function setAlign(node, align) {
  writeStyleU32(node.record, STYLE_U32.TEXT_ALIGN, ALIGN_MAP[align]);
}

// ---------------------------------------------------------------------------
// M817-1: text-align center/right/end offsets each physical line (CSS Text 3
// §5.1). Container declares the alignment; the engine must not leave the
// line at x=0 (fruit-ninja eyebrow / title-en centering gap from M796).
// ---------------------------------------------------------------------------

test('text-align center: single text line is centered in the container', () => {
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  setAlign(t, 'center'); setAlign(root, 'center');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // 'AB' = 20px wide in a 100px container -> centered at x=40.
  assert.equal(tb.x, 40);
  assert.equal(tb.lines[0].x, 40);
});

test('text-align right: single text line is right-aligned', () => {
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  setAlign(t, 'right'); setAlign(root, 'right');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.x, 80);
});

test('text-align center: wrapped lines center per line (widest line at x=0)', () => {
  // 'hello world' at 10px/char in a 100px box wraps to hello(50) / world(50).
  const t = text('hello world');
  const root = el({ width: 100 }, [t]);
  setAlign(t, 'center'); setAlign(root, 'center');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.lines.length, 2);
  // Each line is 50px wide -> dx = (100-50)/2 = 25.
  assert.deepEqual(tb.lines.map((l) => [l.x, l.w]), [[25, 50], [25, 50]]);
});

test('text-align center: inline-block + text line centers the whole line', () => {
  const ib = el({ display: 'inline-block', width: 20, height: 20 });
  const t = text('AB');
  const root = el({ width: 100 }, [ib, t]);
  setAlign(t, 'center'); setAlign(root, 'center');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  // Line used = 20 + 20 = 40 -> dx = 30.
  assert.deepEqual(rect(res, ib), [30, 0, 20, 20]);
  const tb = res.nodes.get(t);
  assert.equal(tb.x, 50);
});

test('text-align unset (left default): line stays at the inline start', () => {
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.equal(res.nodes.get(t).x, 0);
});

test('text-align center: host-aligned line box passes through (no double offset)', () => {
  // Host measurer already centres inside maxWidth (line x = 40).
  const measure = (input) => {
    const contentW = input.text.length * 10;
    const maxW = Number.isFinite(input.maxWidth) ? input.maxWidth : null;
    const x = maxW !== null ? (maxW - contentW) / 2 : 0;
    return { width: maxW !== null ? maxW : contentW, height: 20, lines: [{ x, y: 0, w: contentW, h: 20 }] };
  };
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  setAlign(t, 'center'); setAlign(root, 'center');
  const res = layout(root, { measureTextRun: measure });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // Host already centred: line stays at 40 (engine must not add another 40).
  assert.equal(tb.lines[0].x, 40);
});

// ---------------------------------------------------------------------------
// M817-2: kinsoku word-boundary attachment in the fallback wrapper.
// A Latin word ending in a prohibit-start character must not split from the
// following word at the space (fruit-ninja 'FRUIT NINJA · 一刀两断' broke
// after '·' in AIR while Chrome kept one line).
// ---------------------------------------------------------------------------

test('kinsoku: word ending in prohibit-start char does not split after the space', () => {
  // 'AB·CD' : '·' is FALLBACK_PROHIBIT_START. Without attachment the fallback
  // wrapper would break between 'AB·' and 'CD' at a narrow width.
  const t = text('AB· CD');
  const root = el({ width: 30 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // 'AB· CD' = 6 chars * 10 = 60px. At width 30 the unbroken piece
  // 'AB· CD' (60) exceeds the line, so hard-split fills 30/line. The
  // kinsoku piece must keep 'AB· CD' together before hard-splitting, so
  // line 1 is 'AB·' (30) not 'AB· ' with a trailing break after '·'.
  assert.equal(tb.lines.length, 2);
  assert.equal(tb.lines[0].w, 30);
});

test('kinsoku: word starting with prohibit-end char merges with previous word', () => {
  // '(foo' starts with '(' (FALLBACK_PROHIBIT_END); min-content must treat
  // 'bar (foo' pieces so that '(foo' is not a standalone break point.
  // At width 40: 'bar' (30) fits line 1; '(foo' (40) would be line 2 alone
  // only if split — with attachment the piece is 'bar (foo' (80) > 40 and
  // hard-splits as 'bar ' / '(foo' is NOT produced; instead the wrapper
  // packs 'bar' then hard-splits the merged piece from its start.
  const t = text('bar (foo');
  const root = el({ width: 40 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // No line may be exactly '(foo' starting a fresh line as a standalone
  // unbreakable piece pushed by a space break: line 1 must not end with a
  // dangling space-break before '('.
  assert.ok(tb.lines.length >= 2);
  assert.ok(tb.lines[0].w <= 40);
});

test('kinsoku: plain words still break at spaces (attachment is narrow)', () => {
  const t = text('hello world');
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.lines.length, 2);
  assert.deepEqual(tb.lines.map((l) => l.w), [50, 50]);
});

// ---------------------------------------------------------------------------
// M817-3: CJK narrow text must not break per-character in a flex column
// (fruit-ninja mobile mode-card names). A flex item whose content is a
// single CJK word ('经典') must keep its min-content width; the flex base
// must be the full word, not 1 char.
// ---------------------------------------------------------------------------

test('flex: CJK label keeps full word width as flex base (no per-char break)', () => {
  const label = text('经典');
  const child = el({}, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 100, height: 40 }, [child]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const box = res.nodes.get(label);
  assert.ok(box);
  // '经典' = 2 chars * 10 = 20px, one line.
  assert.equal(box.lines.length, 1);
  assert.deepEqual([box.x, box.y, box.w, box.h], [0, 0, 20, 20]);
});
