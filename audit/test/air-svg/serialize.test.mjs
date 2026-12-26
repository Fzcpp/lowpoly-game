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


test('drops attribute names that would break out of XML markup (P1-1)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3"/></svg>');
  const rect = svg.firstChild;
  rect.setAttribute('width="1" onload="alert(1)"', 'x');
  rect.setAttribute('onload', 'boot()');
  rect.setAttribute('ONCLICK', 'tap()');
  rect.setAttribute('foo:onload', 'x');
  rect.setAttribute('bad name', 'x');
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /onload|onclick|alert|bad name/i);
  assert.match(out, /<rect width="3"\/>/);
});

test('drops elements with invalid or non-allowlisted SVG tag names (P1-1)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><circle r="2"/></svg>');
  const ns = 'http://www.w3.org/2000/svg';
  svg.appendChild(doc.createElementNS(ns, 'g><script>globalThis.pwned=1</script>'));
  svg.appendChild(doc.createElementNS(ns, 'g onclick="alert(1)"'));
  svg.appendChild(doc.createElementNS(ns, 'SCRIPT'));
  svg.appendChild(doc.createElementNS(ns, 'unknown-widget'));
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /script|pwned|onclick|alert|unknown-widget/i);
  assert.match(out, /^<svg[^>]*><circle r="2"\/><\/svg>$/);
});

test('keeps xml namespace attributes and drops unknown namespace prefixes (P1-1)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" xml:lang="zh" xml:space="preserve" foo:bar="x">'
    + '<path d="M0 0" aria-label="ok" data-kind="icon"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.match(out, /xml:lang="zh" xml:space="preserve"/);
  assert.doesNotMatch(out, /foo:bar/);
  assert.match(out, /aria-label="ok" data-kind="icon"/);
});

test('sanitizes xlink:href with the same fragment/data policy as href (P1-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<use xlink:href="https://evil.example/a.svg#x"/>'
    + '<use xlink:href="java&#9;script:alert(1)"/>'
    + '<use xlink:href="javascript:alert(1)"/>'
    + '<use xlink:href="#icon"/>'
    + '<image xlink:href="data:image/png;base64,iVBORw0KGgo="/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|javascript|script:/i);
  assert.match(out, /<use xlink:href="#icon"\/>/);
  assert.match(out, /<image xlink:href="data:image\/png;base64,iVBORw0KGgo="\/>/);
  assert.match(out, /xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/);
});

test('drops non-href xlink attributes and xml:base without unbound prefixes (P1-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" xml:base="https://evil.example/">'
    + '<a xlink:title="tip" xlink:actuate="onLoad"><use href="#ok"/></a></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /xlink:title|xlink:actuate|xml:base|evil\.example/);
  assert.doesNotMatch(out, /xmlns:xlink/);
  assert.match(out, /<a><use href="#ok"\/><\/a>/);
});

test('drops unclosed url( tokens in attributes, inline style and style elements (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<rect width="3" fill="url(https://evil.example/g"/>'
    + '<rect width="3" style="fill:url(https://evil.example/g"/>'
    + '<style>.a{fill:url(https://evil.example/g</style><path d="M0 0"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|url\(|<style/);
  assert.match(out, /<rect width="3"\/>/);
});

test('decodes CSS escapes and comments before blocking imports, expression and url() (P1-3)', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const styleContents = [
    `@${bs}69 mport "https://evil.example/x.css";`,
    `.a { fill: u${bs}72l(https://evil.example/x.svg); }`,
    `.a { fill: u${bs}72 l(https://evil.example/x.svg); }`,
    '.a { fill: u/**/rl(https://evil.example/x.svg); }',
    `.a { fill: expression${bs}28 alert(1)${bs}29; }`,
  ];
  for (const css of styleContents) {
    const svg = parseSvg(
      doc,
      `<svg viewBox="0 0 24 24"><style>${css}</style><path d="M0 0"/></svg>`,
    );
    const out = serializeSvgNode(svg);
    assert.doesNotMatch(out, /<style|evil\.example|@import/i);
  }
  const safe = parseSvg(doc, '<svg viewBox="0 0 24 24"><style>.a { fill: url(#ok); }</style><path d="M0 0"/></svg>');
  assert.match(serializeSvgNode(safe), /<style>\.a \{ fill: url\(#ok\); \}<\/style>/);
});

test('drops escaped or comment-obfuscated url() in inline style (P1-3)', () => {
  const doc = makeDoc();
  const bs = String.fromCharCode(92);
  const svg = parseSvg(
    doc,
    `<svg viewBox="0 0 24 24">`
    + `<rect width="3" style="fill:u${bs}72l(https://evil.example/x)"/>`
    + '<rect width="3" style="fill:u/**/rl(https://evil.example/x)"/>'
    + `<rect width="3" style="fill:expression${bs}28 alert(1)${bs}29"/>`
    + '<rect width="3" style="fill: url(#ok)"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|expression|u\/\*\*\/rl/);
  assert.match(out, /<rect width="3" style="fill: url\(#ok\)"\/>/);
});

test('rejects unsafe color option payloads and keeps safe CSS colors (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3" style="fill: currentColor"/></svg>');
  const bs = String.fromCharCode(92);
  const payloads = [
    'red; background-image: url(https://evil.example/x)',
    'red} body { color: blue',
    'url(https://evil.example/x)',
    `u${bs}72l(https://evil.example/x)`,
    'red; display: block',
  ];
  for (const payload of payloads) {
    assert.throws(() => serializeSvgNode(svg, { color: payload }), /safe CSS color/);
  }
  const ok = serializeSvgNode(svg, { color: 'rgb(1, 2, 3)' });
  assert.match(ok, /style="fill: rgb\(1, 2, 3\)"/);
  assert.match(ok, /color="rgb\(1, 2, 3\)"/);
  const safe = serializeSvgNode(svg, { color: 'hsl(10, 20%, 30%)' });
  assert.match(safe, /style="fill: hsl\(10, 20%, 30%\)"/);
});

test('drops unsafe resolveStyle paint/color values and keeps local paints (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>');
  const out = serializeSvgNode(svg, {
    color: '#123456',
    resolveStyle: () => ({
      fill: 'url(https://evil.example/p.svg#g)',
      stroke: 'blue; background-image: url(https://evil.example/x)',
      color: 'red; background-image: url(https://evil.example/x)',
    }),
  });
  assert.doesNotMatch(out, /evil\.example|background-image|url\(https/);
  assert.match(out, /<path d="M0 0" fill="red"\/>/);
  assert.match(out, /color="#123456"/);
  const safe = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: 'url(#grad)', stroke: 'var(--ink)' }),
  });
  assert.match(safe, /fill="url\(#grad\)" stroke="var\(--ink\)"/);
});

test('drops unsafe presentation attributes and keeps local paint references (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<rect width="3" fill="url(https://evil.example/p.svg#g)"/>'
    + '<rect width="3" fill="url(#grad)" stroke="rgb(1, 2, 3)"/>'
    + '<rect width="3" fill="red; background-image: url(https://evil.example/x)"/>'
    + '<rect width="3" opacity="0.5"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|background-image/);
  assert.match(out, /<rect width="3" fill="url\(#grad\)" stroke="rgb\(1, 2, 3\)"\/>/);
  assert.match(out, /<rect width="3" opacity="0\.5"\/>/);
});

test('bakes currentColor only as a standalone token, preserving fragment ids and var names (P2-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<defs><linearGradient id="currentColorGrad"><stop offset="0" stop-color="#fff"/></linearGradient></defs>'
    + '<rect width="3" fill="url(#currentColorGrad)" stroke="var(--currentColorX)" color="currentColor" '
    + 'style="fill: currentColor; stroke: currentColorX"/></svg>',
  );
  const out = serializeSvgNode(svg, { color: '#010203' });
  assert.match(out, /fill="url\(#currentColorGrad\)" stroke="var\(--currentColorX\)" color="#010203"/);
  assert.match(out, /style="fill: #010203; stroke: currentColorX"/);
  assert.doesNotMatch(out, /##010203|var\(--#010203/);
});

test('never self-closes an empty or attributed style element (P2-3)', () => {
  const doc = makeDoc();
  const empty = parseSvg(doc, '<svg viewBox="0 0 24 24"><style></style><path d="M0 0"/></svg>');
  const emptyOut = serializeSvgNode(empty);
  assert.match(emptyOut, /<style><\/style>/);
  assert.doesNotMatch(emptyOut, /<style\/>/);
  const withAttr = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style media="screen" onclick="tap()"></style><path d="M0 0"/></svg>',
  );
  const attrOut = serializeSvgNode(withAttr);
  assert.match(attrOut, /<style media="screen"><\/style>/);
  assert.doesNotMatch(attrOut, /onclick|<style[^>]*\/>/);
});

test('serializes fragment and document children and rejects cyclic or over-deep fragments (P2-3)', () => {
  const pathNode = { nodeType: 1, tagName: 'path', childNodes: [], _attrs: new Map([['d', 'M0 0']]), style: {} };
  const frag = { nodeType: 11, childNodes: [pathNode, { nodeType: 3, data: 'txt' }] };
  const docNode = { nodeType: 9, childNodes: [{ nodeType: 1, tagName: 'circle', childNodes: [], _attrs: new Map([['r', '2']]), style: {} }] };
  const svg = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [frag, docNode],
    _attrs: new Map([['viewBox', '0 0 8 8']]),
    style: {},
  };
  const out = serializeSvgNode(svg);
  assert.match(out, /<path d="M0 0"\/>txt<circle r="2"\/>/);

  const cyc = { nodeType: 11, childNodes: [] };
  cyc.childNodes.push(cyc);
  const cycRoot = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [cyc],
    _attrs: new Map([['viewBox', '0 0 1 1']]),
    style: {},
  };
  assert.throws(() => serializeSvgNode(cycRoot), (err) => err instanceof TypeError && /cyclic/.test(err.message));

  let chain = { nodeType: 11, childNodes: [] };
  for (let i = 0; i < 600; i += 1) chain = { nodeType: 11, childNodes: [chain] };
  const deepRoot = {
    nodeType: 1,
    tagName: 'svg',
    childNodes: [chain],
    _attrs: new Map([['viewBox', '0 0 1 1']]),
    style: {},
  };
  assert.throws(() => serializeSvgNode(deepRoot), (err) => err instanceof RangeError && /max depth/.test(err.message));
});


test('rejects markup-looking paint payloads while allowing quoted local paint urls (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" style="fill: currentColor"/><rect width="3" fill="url(\'#grad\')"/></svg>',
  );
  assert.throws(() => serializeSvgNode(svg, { color: 'red" onload="alert(1)' }), /safe CSS color/);
  const out = serializeSvgNode(svg, {
    resolveStyle: () => ({ fill: "url('#grad')", stroke: 'red" onload="x' }),
  });
  assert.doesNotMatch(out, /onload/);
  assert.match(out, /fill="url\('#grad'\)"/);
});


test('does not let an unclosed comment inside a CSS string hide a later url (P1-3)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><style>.a{content:"/*"} .b{fill:url(https://evil.example/x)}</style>'
    + '<path d="M0 0"/></svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /<style|evil\.example/);
  const inline = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" style="content: &quot;/*&quot;; fill:url(https://evil.example/x)"/></svg>',
  );
  const inlineOut = serializeSvgNode(inline);
  assert.doesNotMatch(inlineOut, /evil\.example|url\(https/);
});


test('bakes a currentColor fallback inside var() without changing the custom property name (P2-2)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24"><rect width="3" fill="var(--currentColorFill, currentColor)" '
    + 'stroke="var(--strokeColor, url(#currentColorGrad))"/></svg>',
  );
  const out = serializeSvgNode(svg, { color: '#224466' });
  assert.match(out, /fill="var\(--currentColorFill, #224466\)"/);
  assert.match(out, /stroke="var\(--strokeColor, url\(#currentColorGrad\)\)"/);
});
