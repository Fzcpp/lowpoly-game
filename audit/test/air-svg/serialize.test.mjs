import test from 'node:test';
import assert from 'node:assert/strict';
import { serializeSvgNode, svgToDataUrl } from '../../src/air-svg/index.mjs';
import { parseSvg, makeDoc } from './helpers.mjs';

test('serializes a basic svg with xmlns, viewBox and viewBox-derived size', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M1 2L3 4" fill="red"/></svg>');
  const out = serializeSvgNode(svg);
  assert.match(out, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out, /viewBox="0 0 24 24"/);
  assert.match(out, /width="24" height="24"/);
  assert.match(out, /<path d="M1 2L3 4" fill="red"\/>/);
});

test('explicit width/height options override root attributes and derive when absent', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 12" width="10" height="10"><rect width="4" height="4"/></svg>');
  const overridden = serializeSvgNode(svg, { width: 48, height: '100%' });
  assert.match(overridden, /width="48" height="100%"/);
  assert.match(overridden, /<rect width="4" height="4"\/>/);
  const plain = serializeSvgNode(svg);
  assert.match(plain, /width="10" height="10"/);
});

test('preserves camelCase viewBox/preserveAspectRatio/gradient units and nested groups', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet"><defs>'
    + '<linearGradient id="g" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#fff"/></linearGradient>'
    + '</defs><g fill="none"><circle cx="5" cy="5" r="4"/></g></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /preserveAspectRatio="xMidYMid meet"/);
  assert.match(out, /<linearGradient id="g" gradientUnits="userSpaceOnUse">/);
  assert.match(out, /<stop offset="0" stop-color="#fff"\/>/);
  assert.match(out, /<g fill="none"><circle cx="5" cy="5" r="4"\/><\/g>/);
});

test('escapes attribute quotes and text content', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><text x="1" y="2">a &lt; b &amp; "c"</text></svg>');
  const out = serializeSvgNode(svg);
  assert.match(out, /<text x="1" y="2">a &lt; b &amp; "c"<\/text>/);
});

test('rejects non-svg nodes and invalid dimensions', () => {
  const doc = makeDoc();
  const div = parseSvg(doc, '<div><svg viewBox="0 0 1 1"></svg></div>');
  assert.throws(() => serializeSvgNode(div), /<svg> element/);
  assert.throws(() => serializeSvgNode(null), /<svg> element/);
  const svg = div.firstChild;
  assert.throws(() => serializeSvgNode(svg, { width: 0 }), /positive number/);
  assert.throws(() => serializeSvgNode(svg, { width: -3 }), /positive number/);
  assert.throws(() => serializeSvgNode(svg, { height: Number.NaN }), /positive number/);
  assert.throws(() => serializeSvgNode(svg, { width: 'wide' }), /invalid width/);
  assert.throws(() => serializeSvgNode(svg, { width: {} }), /must be a number or string/);
  assert.throws(() => serializeSvgNode(svg, { color: 42 }), /color must be a string/);
  assert.throws(() => serializeSvgNode(svg, { color: '  ' }), /non-empty/);
});

test('rejects invalid resolveStyle option shapes', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 1 1"></svg>');
  assert.throws(() => serializeSvgNode(svg, { resolveStyle: 42 }), /resolveStyle/);
  assert.doesNotThrow(() => serializeSvgNode(svg, { resolveStyle: new Map() }));
  assert.doesNotThrow(() => serializeSvgNode(svg, { resolveStyle: {} }));
});

test('bakes currentColor from the color option into fills and inline styles', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor" stroke="currentColor" '
    + 'style="color: currentColor; fill: currentColor"/></svg>',
  );
  const out = serializeSvgNode(svg, { color: '#123456' });
  assert.match(out, /<path d="M0 0" fill="#123456" stroke="#123456"/);
  assert.match(out, /style="color: #123456; fill: #123456"/);
  assert.match(out, /color="#123456"/);
  assert.doesNotMatch(out, /currentColor/i);
});

test('defaults currentColor to black and inherits through nested groups', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g fill="currentColor"><path d="M0 0" stroke="currentColor"/></g></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<g fill="#000000">/);
  assert.match(out, /<path d="M0 0" stroke="#000000"\/>/);
});

test('inherits computed color from an ancestor presentation color attribute', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><g color="rgb(1, 2, 3)"><path d="M0 0" fill="currentColor"/></g></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<path d="M0 0" fill="rgb\(1, 2, 3\)"\/>/);
});

test('keeps inline style declarations and drops event attributes', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" onload="boot()"><path d="M0 0" style="opacity: 0.5; stroke-width: 2" onclick="tap()"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<path d="M0 0" style="opacity: 0\.5; stroke-width: 2"\/>/);
  assert.doesNotMatch(out, /onclick/);
  assert.doesNotMatch(out, /onload/);
});

test('drops script and SMIL elements with their subtrees', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><script>alert(1)</script><animate attributeName="x" values="0;1"/>'
    + '<circle r="4"><set attributeName="y"/></circle><animateTransform attributeName="transform"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /script/);
  assert.doesNotMatch(out, /animate/);
  assert.doesNotMatch(out, /<set/);
  assert.match(out, /<circle r="4"\/>/);
});

test('drops foreignObject and embedding elements with subtrees', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><foreignObject width="10"><div>hi</div></foreignObject>'
    + '<iframe src="https://example.com"></iframe><circle r="2"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /foreignObject/);
  assert.doesNotMatch(out, /iframe/);
  assert.match(out, /<circle r="2"\/>/);
});

test('strips external hrefs but keeps fragment and data-image references', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<a href="https://evil.example/x"><circle r="2"/></a>'
    + '<use href="#icon"/><use href="icons.svg#icon"/>'
    + '<image href="data:image/png;base64,iVBORw0KGgo="/>'
    + '<use xlink:href="#legacy"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /<a><circle r="2"\/><\/a>/);
  assert.match(out, /<use href="#icon"\/>/);
  assert.match(out, /<use\/>/);
  assert.match(out, /<image href="data:image\/png;base64,iVBORw0KGgo="\/>/);
  assert.match(out, /<use xlink:href="#legacy"\/>/);
  assert.match(out, /xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);
  assert.doesNotMatch(out, /evil\.example/);
  assert.doesNotMatch(out, /icons\.svg/);
});

test('strips javascript: hrefs and unsafe paint url() references', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><a href="javascript:alert(1)"><circle r="2"/></a>'
    + '<rect fill="url(https://evil.example/p.svg#g)" width="3"/>'
    + '<rect fill="url(#grad)" width="3"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /javascript:/i);
  assert.doesNotMatch(out, /evil\.example/);
  assert.match(out, /<rect width="3"\/>/);
  assert.match(out, /<rect fill="url\(#grad\)" width="3"\/>/);
});

test('sanitizes inline style: drops expression/behavior/external urls, keeps fragment urls', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill: url(#ok); stroke: url(https://evil.example/x); '
    + 'opacity: expression(alert(1)); behavior: url(x.htc); stroke-width: 2"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /style="fill: url\(#ok\); stroke-width: 2"/);
  assert.doesNotMatch(out, /expression/);
  assert.doesNotMatch(out, /behavior/);
  assert.doesNotMatch(out, /evil\.example/);
});

test('keeps a safe <style> element and drops one with external references', () => {
  const doc = makeDoc();
  const safe = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.icon { fill: red; }</style><path d="M0 0"/></svg>',
  );
  const safeOut = serializeSvgNode(safe);
  assert.match(safeOut, /<style>\.icon \{ fill: red; \}<\/style>/);

  const unsafe = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>@import url("https://evil.example/x.css");</style><path d="M0 0"/></svg>',
  );
  const unsafeOut = serializeSvgNode(unsafe);
  assert.doesNotMatch(unsafeOut, /<style/);
  assert.doesNotMatch(unsafeOut, /@import/);

  const withUrl = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a { fill: url(https://evil.example/p.svg#g); }</style><path d="M0 0"/></svg>',
  );
  assert.doesNotMatch(serializeSvgNode(withUrl), /<style/);
});

test('resolveStyle function overrides fill/stroke and strips them from inline style', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><path d="M0 0" style="fill: red; opacity: 0.9; stroke: blue; stroke-width: 3"/></svg>',
  );
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: '#00ff00', stroke: 'currentColor', opacity: 0.25 }),
    color: '#111111',
  });
  assert.match(out, /<path d="M0 0" fill="#00ff00" stroke="#111111" opacity="0\.25" style="stroke-width: 3"\/>/);
  assert.doesNotMatch(out, /fill: red/);
});

test('resolveStyle Map supplies per-node computed values', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>');
  const path = svg.firstChild;
  const out = serializeSvgNode(svg, {
    resolveStyle: new Map([[path, { fill: 'rgb(9, 8, 7)', 'fill-opacity': '50%' }]]),
  });
  assert.match(out, /<path d="M0 0" fill="rgb\(9, 8, 7\)" fill-opacity="0\.5"\/>/);
});

test('resolveStyle resolver object receives each element node', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g><path d="M0 0"/></g></svg>');
  const seen = [];
  const out = serializeSvgNode(svg, {
    resolveStyle: {
      resolveNode(node) {
        seen.push(node.tagName);
        return node.tagName === 'path' ? { strokeWidth: 4, color: '#abcdef' } : null;
      },
    },
  });
  assert.deepEqual(seen, ['svg', 'g', 'path']);
  assert.match(out, /<path d="M0 0" color="#abcdef" stroke-width="4"\/>/);
});

test('serializeSvgNode is exported from index and index re-exports stay identical', async () => {
  const idx = await import('../../src/air-svg/index.mjs');
  const direct = await import('../../src/air-svg/serialize.mjs');
  assert.equal(idx.serializeSvgNode, direct.serializeSvgNode);
  assert.equal(idx.svgToDataUrl, direct.svgToDataUrl);
});

test('svgToDataUrl encodes markup and rejects non-strings', () => {
  const url = svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.ok(url.startsWith('data:image/svg+xml;charset=utf-8,'));
  assert.equal(decodeURIComponent(url.slice('data:image/svg+xml;charset=utf-8,'.length)), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  assert.throws(() => svgToDataUrl(42), /must be a string/);
  assert.throws(() => svgToDataUrl(null), /must be a string/);
});

test('serializes duck-typed plain-object svg nodes', () => {
  const path = {
    nodeType: 1,
    tagName: 'path',
    childNodes: [],
    _attrs: new Map([['d', 'M0 0'], ['fill', 'currentColor']]),
    style: { fill: 'currentColor' },
  };
  const svg = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [path],
    _attrs: new Map([['viewBox', '0 0 8 8']]),
    style: {},
  };
  const out = serializeSvgNode(svg, { color: '#222222' });
  assert.match(out, /viewBox="0 0 8 8" width="8" height="8"/);
  assert.match(out, /<path d="M0 0" fill="#222222" style="fill: #222222"\/>/);
});

test('cyclic and overly deep subtrees fail closed instead of recursing forever', () => {
  const cycGroup = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
  const cycSvg = { nodeType: 1, tagName: 'svg', childNodes: [cycGroup], _attrs: new Map([['viewBox', '0 0 1 1']]), style: {} };
  cycGroup.childNodes.push(cycSvg);
  assert.throws(() => serializeSvgNode(cycSvg), /cyclic/);

  let deep = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
  const root = { nodeType: 1, tagName: 'svg', childNodes: [deep], _attrs: new Map([['viewBox', '0 0 1 1']]), style: {} };
  for (let i = 0; i < 600; i++) {
    const next = { nodeType: 1, tagName: 'g', childNodes: [], _attrs: new Map(), style: {} };
    deep.childNodes.push(next);
    deep = next;
  }
  assert.throws(() => serializeSvgNode(root), /max depth/);
});
