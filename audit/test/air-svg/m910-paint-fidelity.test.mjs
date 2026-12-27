import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDoc, parseSvg } from './helpers.mjs';
import {
  serializeSvgNode, svgViewportTransform, svgNestedViewportSize,
  svgIntrinsicSizeOf, svgAspectRatioOf,
} from '../../src/air-svg/index.mjs';
import { StyleResolver } from '../../src/air-style/index.mjs';

function duckEl(tag, attrs, kids = [], extra = {}) {
  return {
    nodeType: 1,
    _tagLower: tag,
    tagName: tag.toUpperCase(),
    childNodes: kids,
    _attrs: new Map(Object.entries(attrs || {})),
    style: {},
    parentNode: null,
    ownerDocument: null,
    ...extra,
  };
}

function linkParents(node) {
  for (const c of node.childNodes || []) {
    c.parentNode = node;
    linkParents(c);
  }
  return node;
}

function matrixOf(out) {
  const m = /transform="matrix\(([^)]+)\)"/.exec(out);
  assert.ok(m, `expected a matrix transform in: ${out}`);
  return m[1].trim().split(/\s+/).map(Number);
}

function assertMatrixClose(actual, expected, label) {
  assert.equal(actual.length, expected.length, label);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 1e-9,
      `${label}: component ${i} expected ${expected[i]} got ${actual[i]}`,
    );
  }
}

// ---------------------------------------------------------------------------
// preserveAspectRatio transform math (numeric)
// ---------------------------------------------------------------------------

test('M910: svgViewportTransform meet centers with min scale', () => {
  const node = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMidYMid meet' });
  // viewport 200x200: sx=2, sy=4 -> meet s=2; scaled 200x100; free y=100 -> f=50
  assertMatrixClose(svgViewportTransform(node, 200, 200), [2, 0, 0, 2, 0, 50], 'meet center');
});

test('M910: svgViewportTransform slice uses max scale and negative offsets', () => {
  const node = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMidYMid slice' });
  // sx=2, sy=4 -> slice s=4; scaled 400x200; free x=-200 -> e=-100
  assertMatrixClose(svgViewportTransform(node, 200, 200), [4, 0, 0, 4, -100, 0], 'slice center');
});

test('M910: svgViewportTransform honors xMin/xMax/YMin/YMax alignment', () => {
  const minNode = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMinYMin meet' });
  assertMatrixClose(svgViewportTransform(minNode, 200, 200), [2, 0, 0, 2, 0, 0], 'min/min');
  const maxNode = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMaxYMax meet' });
  assertMatrixClose(svgViewportTransform(maxNode, 200, 200), [2, 0, 0, 2, 0, 100], 'max/max');
  const sliceMax = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMaxYMax slice' });
  // s=4, scaled 400x200, free x=-200 -> xMax e=-200, yMax f=0
  assertMatrixClose(svgViewportTransform(sliceMax, 200, 200), [4, 0, 0, 4, -200, 0], 'slice max');
});

test('M910: svgViewportTransform none stretches independently', () => {
  const node = duckEl('svg', { viewBox: '10 20 100 50', preserveAspectRatio: 'none' });
  assertMatrixClose(svgViewportTransform(node, 200, 200), [2, 0, 0, 4, -20, -80], 'none');
});

test('M910: svgViewportTransform applies viewBox min offsets and defaults', () => {
  const node = duckEl('svg', { viewBox: '10 20 100 50' });
  // default xMidYMid meet: s=2, e=0-10*2=-20, f=50-20*2=10
  assertMatrixClose(svgViewportTransform(node, 200, 200), [2, 0, 0, 2, -20, 10], 'default par');
  const bare = duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'xMinYMax' });
  // bare alignment defaults to meet: s=2, e=0, f=100
  assertMatrixClose(svgViewportTransform(bare, 200, 200), [2, 0, 0, 2, 0, 100], 'bare align meet');
});

test('M910: svgViewportTransform returns null for garbage and never throws', () => {
  assert.equal(svgViewportTransform(null, 100, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 NaN 50' }), 100, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 0 50' }), 100, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 10 10', preserveAspectRatio: 'bogus' }), 100, 100) !== null, true);
  // garbage PAR falls back to the default (xMidYMid meet), not null
  const fb = svgViewportTransform(duckEl('svg', { viewBox: '0 0 100 50', preserveAspectRatio: 'bogus' }), 200, 200);
  assertMatrixClose(fb, [2, 0, 0, 2, 0, 50], 'garbage par default');
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 10 10' }), 0, 100), null);
  assert.equal(svgViewportTransform(duckEl('svg', { viewBox: '0 0 10 10' }), Number.NaN, 100), null);
});

// ---------------------------------------------------------------------------
// Nested viewport sizes (% and px) + serializer bake
// ---------------------------------------------------------------------------

test('M910: svgNestedViewportSize resolves % and px against the parent', () => {
  const pct = duckEl('svg', { width: '50%', height: '25%' });
  assert.deepEqual(svgNestedViewportSize(pct, 200, 400), { width: 100, height: 100 });
  const px = duckEl('svg', { width: '40px', height: '30' });
  assert.deepEqual(svgNestedViewportSize(px, 200, 400), { width: 40, height: 30 });
  const oneAxis = duckEl('svg', { width: '50%', viewBox: '0 0 10 20' });
  const resolved = svgNestedViewportSize(oneAxis, 200, 400);
  assert.equal(resolved.width, 100);
  assert.equal(resolved.height, 200);
  assert.deepEqual(svgNestedViewportSize(null, 10, 10), { width: null, height: null });
  assert.deepEqual(svgNestedViewportSize(duckEl('svg', {}), 10, 10), { width: null, height: null });
});

test('M910: nested svg bakes the preserveAspectRatio viewport transform', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg x="10" y="5" width="50%" height="50" viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet">'
      + '<rect width="10" height="10" fill="red"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 100 });
  // parent 200x100; nested 50% x 50px = 100x50 viewport at (10,5);
  // viewBox 10x10 meet -> s=min(10,5)=5, scaled 50x50, free x=50 -> e=25+10=35, f=0+5=5
  assertMatrixClose(matrixOf(out), [5, 0, 0, 5, 35, 5], 'nested bake');
  assert.match(out, /overflow="hidden"/);
});

test('M910: nested svg with slice crops via negative translate', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100">'
      + '<svg width="20" height="20" viewBox="0 0 10 5" preserveAspectRatio="xMidYMid slice">'
      + '<rect width="10" height="5"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 100, height: 100 });
  // sx=2, sy=4 -> slice s=4; scaled 40x20; free x=-20 -> e=-10
  assertMatrixClose(matrixOf(out), [4, 0, 0, 4, -10, 0], 'nested slice');
});

test('M910: nested svg without viewBox passes through unbaked', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 100 100"><svg x="1" y="2" width="50%" height="50%">'
      + '<rect width="10" height="10"/></svg></svg>',
  );
  const out = serializeSvgNode(svg, { width: 200, height: 200 });
  assert.doesNotMatch(out, /matrix\(/);
  assert.match(out, /width="50%" height="50%"/);
});

// ---------------------------------------------------------------------------
// currentColor propagation (incl. <use> shadow + <g> chains)
// ---------------------------------------------------------------------------

test('M910: currentColor bakes through nested <g> color chain', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: rgb(10, 20, 30)">'
      + '<g><g><path d="M0 0" fill="currentColor" stroke="currentColor"/></g></g></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /fill="rgb\(10, 20, 30\)" stroke="rgb\(10, 20, 30\)"/);
  assert.doesNotMatch(out, /currentColor/i);
});

test('M910: <g> color attribute overrides the root inline color for descendants', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color: red">'
      + '<g color="rgb(1, 2, 3)"><path d="M0 0" fill="currentColor"/></g>'
      + '<path d="M1 1" fill="currentColor"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /<g color="rgb\(1, 2, 3\)"><path[^>]*fill="rgb\(1, 2, 3\)"/);
  assert.match(out, /<path d="M1 1" fill="red"/);
});

test('M910: resolver class color on <use> rides onto the emitted use element', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><path id="i" fill="currentColor" d="M0 0"/></defs>'
      + '<use class="u" href="#i"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.u', declarations: { color: 'rgb(0, 0, 255)' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  // The use element carries its instance color so standalone viewers
  // re-resolve the shadow tree's currentColor against it.
  assert.match(out, /<use class="u" href="#i" color="rgb\(0, 0, 255\)"\/>/);
});

test('M910: <use> inline color stays authoritative for its shadow content', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" style="color:red">'
      + '<defs><path id="i" d="M0 0" fill="currentColor"/></defs>'
      + '<use href="#i" style="color: blue"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /<use href="#i" style="color: blue"\/>/);
});

// ---------------------------------------------------------------------------
// Style cascade priority: presentation attr vs inline vs class
// ---------------------------------------------------------------------------

test('M910: inherited parent fill does not clobber a child authored fill attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g class="p"><path d="M0 0" fill="red" stroke="red"/></g></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.p', declarations: { fill: 'blue', stroke: 'blue' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  assert.match(out, /<g class="p"[^>]*fill="blue"[^>]*stroke="blue"/);
  assert.match(out, /<path d="M0 0" fill="red" stroke="red"/);
});

test('M910: direct class rule beats the authored presentation attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path class="c" d="M0 0" fill="red" stroke-width="3"/></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.c',
    declarations: { fill: 'blue', 'stroke-width': '5px', 'stroke-linecap': 'round' },
  }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const tag = out.match(/<path[^>]*\/>/)[0];
  assert.match(tag, /fill="blue"/);
  assert.match(tag, /stroke-width="5px"/);
  assert.match(tag, /stroke-linecap="round"/);
});

test('M910: inline style beats the presentation attribute without a resolver', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red" style="fill: blue; stroke-width: 2px"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  // Both carriers survive; in the standalone document the inline style
  // outranks the presentation attribute per the CSS cascade.
  assert.match(out, /fill="red" style="fill: blue; stroke-width: 2px"/);
});

test('M910: fill-opacity/stroke-opacity inherit resets copy the ancestor value', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g fill-opacity="0.4"><g>'
      + '<rect class="r" width="3" height="3" fill-opacity="0.9"/></g></g></svg>',
  );
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.r', declarations: { 'fill-opacity': 'inherit' } }]);
  const out = serializeSvgNode(svg, { resolveStyle: resolver, width: 24, height: 24 });
  const tag = out.match(/<rect[^>]*\/>/)[0];
  assert.match(tag, /fill-opacity="0\.4"/);
});

// ---------------------------------------------------------------------------
// Gradient / paint-server definition order independence
// ---------------------------------------------------------------------------

test('M910: url(#id) resolves whether the gradient is defined before or after use', () => {
  const doc = makeDoc();
  const before = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g">'
      + '<stop offset="0" stop-color="red"/></linearGradient></defs>'
      + '<rect width="3" fill="url(#g)"/></svg>',
  );
  const after = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" fill="url(#g)"/>'
      + '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/>'
      + '</linearGradient></defs></svg>',
  );
  const outBefore = serializeSvgNode(before, { width: 24, height: 24 });
  const outAfter = serializeSvgNode(after, { width: 24, height: 24 });
  assert.match(outBefore, /fill="url\(#g\)"/);
  assert.match(outAfter, /fill="url\(#g\)"/);
  assert.match(outAfter, /<linearGradient id="g">/);
});

test('M910: external paint-server url degrades to its fallback regardless of order', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" fill="url(https://ext.example/a.svg#g) #ff8800"/>'
      + '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/>'
      + '</linearGradient></defs></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /fill="#ff8800"/);
  assert.doesNotMatch(out, /ext\.example/);
});

test('M910: malformed gradient stops and paths serialize without throwing', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><defs><linearGradient id="g">'
      + '<stop offset="notanumber" stop-color="red"/>'
      + '<stop offset="200%" stop-color=""/></linearGradient></defs>'
      + '<rect width="3" fill="url(#g)"/><path d="M0 0 !!!" fill="red"/></svg>',
  );
  let out = null;
  assert.doesNotThrow(() => { out = serializeSvgNode(svg, { width: 24, height: 24 }); });
  assert.match(out, /fill="url\(#g\)"/);
  assert.match(out, /<path d="M0 0 !!!" fill="red"\/>/);
});

// ---------------------------------------------------------------------------
// Hostile / malformed inputs never throw (fail-closed, pre-existing throws kept)
// ---------------------------------------------------------------------------

test('M910: throwing style getter degrades instead of throwing', () => {
  const child = duckEl('path', { d: 'M0 0', fill: 'red' }, []);
  Object.defineProperty(child, 'style', {
    configurable: true,
    get() { throw new Error('boom'); },
  });
  const root = linkParents(duckEl('svg', { viewBox: '0 0 24 24' }, [child]));
  let out = null;
  assert.doesNotThrow(() => { out = serializeSvgNode(root, { width: 24, height: 24 }); });
  assert.match(out, /fill="red"/);
});

test('M910: throwing getAttributeNames degrades to the attribute maps', () => {
  const root = {
    nodeType: 1,
    _tagLower: 'svg',
    tagName: 'svg',
    childNodes: [],
    style: {},
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    getAttributeNames() { throw new Error('boom'); },
    getAttribute(name) { throw new Error('boom'); },
  };
  let out = null;
  assert.doesNotThrow(() => { out = serializeSvgNode(root); });
  assert.match(out, /viewBox="0 0 24 24"/);
});

test('M910: throwing resolver callback degrades to authored values', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>',
  );
  const out = serializeSvgNode(svg, {
    width: 24,
    height: 24,
    resolveStyle: () => { throw new Error('resolver boom'); },
  });
  assert.match(out, /fill="red"/);
});

test('M910: NaN viewBox yields intrinsic nulls and no NaN dimensions in output', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 NaN 24"><rect width="3"/></svg>';
  const svg = host.firstChild;
  assert.equal(svgIntrinsicSizeOf(svg), null);
  assert.equal(svgAspectRatioOf(svg), null);
  const out = serializeSvgNode(svg);
  // No derived NaN root dimensions are emitted (the authored viewBox
  // string itself passes through verbatim, as before).
  assert.doesNotMatch(out, /width="NaN"|height="NaN"/);
  assert.doesNotMatch(out, /width="\d+(\.\d+)?" height="\d+(\.\d+)?"\s*\/?>.*NaN.*width=/);
});

test('M910: cyclic subtree still fails closed (pinned contract)', () => {
  const cycGroup = duckEl('g', {}, []);
  const cycSvg = duckEl('svg', { viewBox: '0 0 1 1' }, [cycGroup]);
  cycGroup.childNodes.push(cycSvg);
  assert.throws(() => serializeSvgNode(cycSvg), /cyclic/);
});
