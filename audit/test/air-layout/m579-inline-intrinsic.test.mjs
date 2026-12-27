// M579: localized intrinsic-sizing / inline box-property fixes.
// Pins CSS2 §10.3.1 (non-replaced inline ignores width/min/max), §9.4.2
// (vertical margin/padding of non-replaced inline does not affect line-box
// height), CSS Sizing §2 (max-content = widest inline run, not cross-block
// sums) and §5.2 (percentage widths behave as auto in intrinsic sizing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, el, text, charMeasurer } from './helpers.mjs';

test('M579 F1: inline width does not inflate shrink-to-fit inline-block (px)', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', width: 999, height: 999 }, [inner]);
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 50);
  assert.equal(res.nodes.get(span).w, 50);
  assert.equal(res.nodes.get(span).h, 12);
});

test('M579 F1: inline percentage width does not inflate shrink-to-fit inline-block', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', width: '25%' }, [inner]);
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 50);
  assert.equal(res.nodes.get(span).w, 50);
});

test('M579 F1: inline min/max width and min-height are ignored at placement', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', minWidth: 200, minHeight: 200 }, [inner]);
  const root = el({ width: 800 }, [span]);
  const res = layout(root);
  assert.equal(res.nodes.get(span).w, 50);
  assert.equal(res.nodes.get(span).h, 12);

  const inner2 = el({ width: 50, height: 12 });
  const span2 = el({ display: 'inline', maxWidth: 40 }, [inner2]);
  const root2 = el({ width: 800 }, [span2]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(span2).w, 50);
});

test('M579 F2: max-content of mixed block/inline children is the widest run, not the cross-block sum', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('aaaaaa');
  const blk = el({ width: 10, height: 5 });
  const t2 = text('bbbbbb');
  const ib = el({ display: 'inline-block' }, [t1, blk, t2]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).w, 60);
  assert.equal(res.nodes.get(ib).h, 45);
});

test('M579 F2: inline-block siblings separated by a block child do not sum in shrink-to-fit', () => {
  const a = el({ display: 'inline-block', width: 60, height: 10 });
  const blk = el({ width: 10, height: 5 });
  const b = el({ display: 'inline-block', width: 70, height: 10 });
  const ib = el({ display: 'inline-block' }, [a, blk, b]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 70);
});

test('M579 F2: min-content grid track uses per-run semantics', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('aaaaaa');
  const blk = el({ width: 10, height: 5 });
  const t2 = text('bbbbbb');
  const item = el({}, [t1, blk, t2]);
  const grid = el({ display: 'grid' }, [item]);
  const ib = el({ display: 'inline-block' }, [grid]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content' } : null),
  });
  assert.equal(res.nodes.get(grid).w, 60);
  assert.equal(res.nodes.get(ib).w, 60);
});

test('M579 F3: percentage width behaves as auto inside shrink-to-fit intrinsic sizing', () => {
  const m = charMeasurer(10, 20);
  const t = text('aaaaaaaaaa');
  const blk = el({ width: '50%', height: 10 }, [t]);
  const ib = el({ display: 'inline-block' }, [blk]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).w, 100);
  assert.equal(res.nodes.get(blk).w, 50);
});

test('M579 F3 parity: percentage width still resolves against a definite containing block at placement', () => {
  const blk = el({ width: '50%', height: 10 });
  const root = el({ width: 800 }, [blk]);
  const res = layout(root);
  assert.equal(res.nodes.get(blk).w, 400);

  const inner = el({ width: 10, height: 12 });
  const ib = el({ display: 'inline-block', width: '25%', height: 20 }, [inner]);
  const root2 = el({ width: 800 }, [ib]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(ib).w, 200);
});

test('M579 F4: inline vertical margins do not affect line-box height or placement', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginTop: 30, marginBottom: 25 }, [inner]);
  const after = el({ display: 'inline-block', width: 10, height: 10 });
  const root = el({ width: 800 }, [span, after]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 12);
  assert.equal(res.nodes.get(span).y, 0);
  assert.equal(res.nodes.get(after).y, 0);
});

test('M579 F4: inline vertical margins do not push only the inline box within a text run', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('A');
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginTop: 30 }, [inner]);
  const t2 = text('B');
  const root = el({ width: 800 }, [t1, span, t2]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(root).h, 20);
  assert.equal(res.nodes.get(span).y, 0);
});

test('M579 F4: inline vertical padding does not inflate box or line height; horizontal padding still offsets content', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', paddingTop: 30, paddingBottom: 25, paddingLeft: 6, paddingRight: 4 }, [inner]);
  const root = el({ width: 800 }, [span]);
  const res = layout(root);
  const box = res.nodes.get(span);
  assert.equal(box.w, 60);
  assert.equal(box.h, 12);
  assert.equal(box.contentY, 0);
  assert.equal(box.contentH, 12);
  assert.equal(res.nodes.get(inner).x, 6);
  assert.equal(res.nodes.get(inner).y, 0);
  assert.equal(res.nodes.get(root).h, 12);
});

test('M579 F4 parity: inline-block vertical margins still affect the line box', () => {
  const ib = el({ display: 'inline-block', width: 30, height: 12, marginTop: 10, marginBottom: 5 });
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 27);
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M579 F4 parity: inline horizontal margins still apply', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginLeft: 7, marginRight: 3 }, [inner]);
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 60);
  assert.equal(res.nodes.get(span).x, 7);
});

test('M579 guards: percentage heights against indefinite containers stay auto; definite chains resolve', () => {
  const inner = el({ width: 30, height: 12 });
  const ib = el({ display: 'inline-block', width: 60, height: '50%' }, [inner]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).h, 12);

  const inner2 = el({ width: 30, height: 12 });
  const ib2 = el({ display: 'inline-block', width: 60, height: '50%' }, [inner2]);
  const mid = el({ height: '50%' }, [ib2]);
  const root2 = el({ width: 800, height: 200 }, [mid]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(mid).h, 100);
  assert.equal(res2.nodes.get(ib2).h, 50);
});

test('M579 guards: flex/grid gaps and percentage min-height-indefinite behave per spec', () => {
  const a = el({ width: 60, height: 10 });
  const b = el({ width: 60, height: 10 });
  const c = el({ width: 60, height: 10 });
  const flex = el({ display: 'flex', flexWrap: 'wrap', width: 150, gapX: 10, gapY: 5 }, [a, b, c]);
  const root = el({ width: 800 }, [flex]);
  const res = layout(root);
  assert.equal(res.nodes.get(flex).h, 25);
  assert.equal(res.nodes.get(b).x, 70);
  assert.equal(res.nodes.get(c).y, 15);

  const inner = el({ width: 30, height: 12 });
  const item = el({ width: 40, minHeight: '50%' }, [inner]);
  const col = el({ display: 'flex', flexDirection: 'column' }, [item]);
  const root2 = el({ width: 800 }, [col]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(item).h, 12);
});

test('M579 edge: empty inline span with min-width stays zero-sized and layouts stay deterministic', () => {
  const empty = el({ display: 'inline', minWidth: 100 });
  const root = el({ width: 800 }, [empty]);
  const r1 = layout(root);
  assert.equal(r1.nodes.get(empty).w, 0);
  assert.equal(r1.nodes.get(empty).h, 0);
  const r2 = layout(root);
  assert.deepEqual([...r2.nodes.values()], [...r1.nodes.values()]);
});

test('M579 perf guard: 1200-item flex items stay linear (no quadratic intrinsic blowup)', () => {
  const items = [];
  for (let i = 0; i < 1200; i++) items.push(el({ width: 5, height: 5 }));
  const flex = el({ display: 'flex', width: 800 }, items);
  const root = el({ width: 800 }, [flex]);
  const t0 = Date.now();
  const res = layout(root);
  const elapsed = Date.now() - t0;
  assert.equal(res.nodes.get(items[0]).x, 0);
  assert.ok(elapsed < 3000, `flex layout took ${elapsed}ms`);
});

test('M579 perf guard: 400-item min-content grid intrinsic evaluation stays linear', () => {
  const items = [];
  for (let i = 0; i < 400; i++) items.push(el({ width: 5, height: 5 }));
  const grid = el({ display: 'grid' }, items);
  const ib = el({ display: 'inline-block' }, [grid]);
  const root = el({ width: 800 }, [ib]);
  const t0 = Date.now();
  const res = layout(root, {
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content' } : null),
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.nodes.get(grid).w, 5);
  assert.ok(elapsed < 3000, `grid intrinsic took ${elapsed}ms`);
});
