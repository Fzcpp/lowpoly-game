import test from 'node:test';
import assert from 'node:assert/strict';
import { el, layout } from './helpers.mjs';
import { LAYOUT_SPEC } from '../../src/air-layout/js-layout.mjs';

function xyz(res, node) {
  const b = res.nodes.get(node);
  return [b.x, b.y, b.w, b.h];
}

test('M844: align-self overrides align-items per item (getAlignSelf hook)', () => {
  const a = el({ width: 50, height: 20 });
  const b = el({ width: 50, height: 20 });
  const c = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 300, height: 100, alignItems: 'flex-start' }, [a, b, c]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === b ? 'flex-end' : n === c ? 'center' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 50, 20]);
  assert.deepEqual(xyz(res, b), [50, 80, 50, 20]);
  assert.deepEqual(xyz(res, c), [100, 40, 50, 20]);
});

test('M844: align-self stretch stretches an auto-height item while siblings keep explicit height', () => {
  const a = el({ width: 50 }, [el({ height: 20 })]);
  const b = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, {
    getFlexStyle: (n) => (n === a ? { alignSelf: 'stretch' } : null),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 50, 80]);
  assert.deepEqual(xyz(res, b), [50, 0, 50, 20]);
});

test('M844: align-self auto inherits the container align-items', () => {
  const a = el({ width: 50, height: 20 });
  const b = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'center' }, [a, b]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === a ? 'auto' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 30, 50, 20]);
  assert.deepEqual(xyz(res, b), [50, 30, 50, 20]);
});

test('M844: align-self in column flex overrides cross alignment (align-items flex-start + self center)', () => {
  const a = el({ width: 40, height: 20 });
  const b = el({ width: 40, height: 20 });
  const root = el({
    display: 'flex', flexDirection: 'column', width: 200, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === b ? 'center' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 40, 20]);
  assert.deepEqual(xyz(res, b), [80, 20, 40, 20]);
});

test('M844: align-self stretch in column flex widens an auto-width item only', () => {
  const a = el({ height: 20 }, [el({ width: 30, height: 20 })]);
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexDirection: 'column', width: 200, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root, {
    getAlignSelf: (n) => (n === a ? 'stretch' : undefined),
  });
  assert.deepEqual(xyz(res, a), [0, 0, 200, 20]);
  assert.deepEqual(xyz(res, b), [0, 20, 60, 20]);
});

test('M844: align-self via node.style string field (no hooks)', () => {
  const a = el({ width: 50, height: 20 });
  const b = el({ width: 50, height: 20 });
  a.style = 'align-self: end';
  const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assert.deepEqual(xyz(res, a), [0, 60, 50, 20]);
  assert.deepEqual(xyz(res, b), [50, 0, 50, 20]);
});

test('M844: align-self via getFlexStyle object with kebab keys', () => {
  const a = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a]);
  const res = layout(root, {
    getFlexStyle: (n) => (n === a ? { 'align-self': 'center' } : null),
  });
  assert.deepEqual(xyz(res, a), [0, 30, 50, 20]);
});

test('M844: align-content center packs wrapped lines in the middle of the definite-height container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const c = el({ width: 60, height: 20 });
  const d = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 120, height: 200, alignItems: 'flex-start',
  }, [a, b, c, d]);
  const res = layout(root, { getAlignContent: (n) => (n === root ? 'center' : undefined) });
  // Two 20px lines + no gap = 40 used, free = 160, centered lead = 80.
  assert.deepEqual(xyz(res, a), [0, 80, 60, 20]);
  assert.deepEqual(xyz(res, b), [60, 80, 60, 20]);
  assert.deepEqual(xyz(res, c), [0, 100, 60, 20]);
  assert.deepEqual(xyz(res, d), [60, 100, 60, 20]);
});

test('M844: align-content flex-end pushes wrapped lines to the cross end', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 100, height: 100, alignItems: 'flex-start',
  }, [a, b]);
  const res = layout(root, { getFlexStyle: (n) => (n === root ? { alignContent: 'flex-end' } : null) });
  assert.deepEqual(xyz(res, a), [0, 60, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 80, 60, 20]);
});

test('M844: align-content space-between spreads wrapped lines across the container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const c = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 100, height: 200, alignItems: 'flex-start',
  }, [a, b, c]);
  const res = layout(root, { getAlignContent: () => 'space-between' });
  // 3 lines of 20 = 60 used, free = 140, gaps of 70 between lines.
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 90);
  assert.equal(res.nodes.get(c).y, 180);
});

test('M844: align-content stretch grows wrapped lines to fill the container cross size', () => {
  const a = el({ width: 60 }, [el({ height: 20 })]);
  const b = el({ width: 60 }, [el({ height: 20 })]);
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 100, height: 100,
  }, [a, b]);
  const res = layout(root, { getAlignContent: (n) => (n === root ? 'stretch' : undefined) });
  // Two single-item lines, each stretched from 20 to 50.
  assert.deepEqual(xyz(res, a), [0, 0, 60, 50]);
  assert.deepEqual(xyz(res, b), [0, 50, 60, 50]);
});

test('M844: align-content is ignored for a single-line container', () => {
  const a = el({ width: 50, height: 20 });
  const root = el({
    display: 'flex', width: 200, height: 100, alignItems: 'flex-start',
  }, [a]);
  const res = layout(root, { getAlignContent: (n) => (n === root ? 'center' : undefined) });
  assert.deepEqual(xyz(res, a), [0, 0, 50, 20]);
});

test('M844: order reorders the main axis stably (getFlexOrder hook)', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const c = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b, c]);
  const orders = new Map([[a, 2], [b, 0], [c, -1]]);
  const res = layout(root, { getFlexOrder: (n) => orders.get(n) });
  assert.equal(res.nodes.get(c).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
  assert.equal(res.nodes.get(a).x, 100);
});

test('M844: equal order values keep document order (stable sort)', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const c = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b, c]);
  const res = layout(root, {
    getFlexStyle: (n) => (n === c ? { order: -1 } : null),
  });
  assert.equal(res.nodes.get(c).x, 0);
  assert.equal(res.nodes.get(a).x, 50);
  assert.equal(res.nodes.get(b).x, 100);
});

test('M844: order drives line breaking in a wrapping row container', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const c = el({ width: 60, height: 20 });
  const root = el({
    display: 'flex', flexWrap: 'wrap', width: 120, alignItems: 'flex-start',
  }, [a, b, c]);
  const res = layout(root, {
    getFlexOrder: (n) => (n === c ? -1 : 0),
  });
  assert.deepEqual(xyz(res, c), [0, 0, 60, 20]);
  assert.deepEqual(xyz(res, a), [60, 0, 60, 20]);
  assert.deepEqual(xyz(res, b), [0, 20, 60, 20]);
});

test('M844: order via node.style string field reorders column items', () => {
  const a = el({ height: 20 });
  const b = el({ height: 20 });
  b.style = 'order: -1';
  const root = el({ display: 'flex', flexDirection: 'column', width: 100 }, [a, b]);
  const res = layout(root);
  assert.deepEqual(xyz(res, b), [0, 0, 100, 20]);
  assert.deepEqual(xyz(res, a), [0, 20, 100, 20]);
});

test('M844: invalid order values fall back to document order', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root, {
    getFlexStyle: (n) => (n === a ? { order: 'banana' } : null),
  });
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

test('M844: LAYOUT_SPEC documents the flex channels and auto-repeat rule', () => {
  assert.match(LAYOUT_SPEC.flexStyleVia, /M844/);
  assert.match(LAYOUT_SPEC.flexStyleVia, /getFlexStyle/);
  assert.match(LAYOUT_SPEC.gridAutoRepeat, /M844/);
});
