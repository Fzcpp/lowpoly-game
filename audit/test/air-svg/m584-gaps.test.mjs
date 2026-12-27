import test from 'node:test';
import assert from 'node:assert/strict';
import {
  serializeSvgNode,
  createSvgRasterCache,
  createSvgResourceRegistry,
} from '../../src/air-svg/index.mjs';
import { parseSvg, makeDoc, deferred, fakeDecoder } from './helpers.mjs';

test('M584: data:image CSS url() survives in inline style, paint attr and style element', () => {
  const doc = makeDoc();
  const payload = 'data:image/png;base64,iVBORw0KGgo=';
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
      + '<rect width="3" style="fill: url(' + payload + ')"/>'
      + '<rect width="3" fill="url(' + payload + ')"/>'
      + '<style>.a { background-image: url(' + payload + '); }</style>'
      + '<rect width="3" style="background-image: url(&quot;' + payload + '&quot;)"/>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg);
  // Real-vnode path: air-vnode parseCssText splits inline style on every
  // semicolon, so the ;base64 tail never reaches the serializer. The paint
  // attribute and style-element carriers must survive in full, and the
  // inline declaration must not emit a truncated url( token.
  assert.equal((out.match(/data:image\/png;base64,iVBORw0KGgo=/g) || []).length, 2);
  assert.doesNotMatch(out, /url\(https|evil\.example/);
  assert.doesNotMatch(out, /url\(data:image\/png"/);
  const duck = {
    nodeType: 1,
    tagName: 'svg',
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    childNodes: [
      {
        nodeType: 1,
        tagName: 'rect',
        _attrs: new Map([['width', '3'], ['style', 'fill: url(' + payload + ')']]),
        childNodes: [],
      },
      {
        nodeType: 1,
        tagName: 'rect',
        _attrs: new Map([['width', '3'], ['style', 'background-image: url("' + payload + '")']]),
        childNodes: [],
      },
    ],
  };
  const duckOut = serializeSvgNode(duck);
  assert.equal((duckOut.match(/data:image\/png;base64,iVBORw0KGgo=/g) || []).length, 2);
});

test('M584: external and non-image CSS url() stays dropped after data:image allowance', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
      + '<rect width="3" style="fill: url(https://evil.example/a.png)"/>'
      + '<rect width="3" style="fill: url(data:text/html;base64,AAA)"/>'
      + '<rect width="3" style="fill: url(icons/a.svg)"/>'
      + '<style>.a { fill: url(https://evil.example/b.png); }</style>'
      + '<rect width="3"/>'
      + '</svg>',
  );
  const out = serializeSvgNode(svg);
  assert.doesNotMatch(out, /evil\.example|data:text|icons\/a\.svg/);
  assert.doesNotMatch(out, /<style/);
});

test('M584: one-sided rasterize width scales height by viewBox aspect', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 12"><rect width="2" height="2"/></svg>');
  const { decodeImage, calls, requests } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const res = await cache.rasterize(svg, { width: 48 });
  assert.deepEqual(requests[0], { width: 48, height: 24, dpr: 1 });
  assert.equal(res.width, 48);
  assert.equal(res.height, 24);
  const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.match(markup, /width="48" height="24"/);
  const resH = await cache.rasterize(svg, { height: 36 });
  assert.deepEqual(requests[1], { width: 72, height: 36, dpr: 1 });
  assert.equal(resH.width, 72);
  assert.equal(resH.height, 36);
});

test('M584: one-sided rasterize falls back to authored pair aspect without usable viewBox', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg width="32" height="16"><rect width="2" height="2"/></svg>');
  const { decodeImage, requests } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const res = await cache.rasterize(svg, { width: 64 });
  assert.deepEqual(requests[0], { width: 64, height: 32, dpr: 1 });
  assert.equal(res.width, 64);
  assert.equal(res.height, 32);
  const resH = await cache.rasterize(svg, { height: 48 });
  assert.deepEqual(requests[1], { width: 96, height: 48, dpr: 1 });
  assert.equal(resH.width, 96);
  assert.equal(resH.height, 48);
  const bad = parseSvg(doc, '<svg><rect width="2" height="2"/></svg>');
  await assert.rejects(cache.rasterize(bad, { width: 10 }), (err) => err.code === 'BAD_DIMENSIONS');
});

test('M584: two-sided rasterize and no-option sizing are unchanged', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 12"><rect width="2" height="2"/></svg>');
  const { decodeImage, requests } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const both = await cache.rasterize(svg, { width: 48, height: 48 });
  assert.deepEqual(requests[0], { width: 48, height: 48, dpr: 1 });
  assert.equal(both.width, 48);
  assert.equal(both.height, 48);
  const none = await cache.rasterize(svg);
  assert.deepEqual(requests[1], { width: 24, height: 12, dpr: 1 });
  assert.equal(none.width, 24);
  assert.equal(none.height, 12);
});

test('M584: registry one-sided ensure scales by viewBox aspect', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 12"><rect width="2" height="2"/></svg>';
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
  const svg = host.firstChild;
  const res = await registry.ensure(svg, { width: 48 });
  assert.deepEqual(fake.requests[0], { width: 48, height: 24, dpr: 1 });
  assert.equal(res.width, 48);
  assert.equal(res.height, 24);
  const resH = await registry.ensure(svg, { height: 36 });
  assert.equal(resH.width, 72);
  assert.equal(resH.height, 36);
  const both = await registry.ensure(svg, { width: 10, height: 10 });
  assert.equal(both.width, 10);
  assert.equal(both.height, 10);
});

test('M584: registry one-sided ensure falls back to authored pair aspect without usable viewBox', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg width="32" height="16"><rect width="2" height="2"/></svg>';
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
  const svg = host.firstChild;
  const res = await registry.ensure(svg, { width: 64 });
  assert.deepEqual(fake.requests[0], { width: 64, height: 32, dpr: 1 });
  assert.equal(res.width, 64);
  assert.equal(res.height, 32);
  const resH = await registry.ensure(svg, { height: 48 });
  assert.deepEqual(fake.requests[1], { width: 96, height: 48, dpr: 1 });
  assert.equal(resH.width, 96);
  assert.equal(resH.height, 48);
});

test('M584: one-sided scaling rounds the scaled dimension to an integer logical size', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 10"><rect width="2" height="2"/></svg>');
  const { decodeImage, requests } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const res = await cache.rasterize(svg, { width: 50 });
  assert.deepEqual(requests[0], { width: 50, height: 21, dpr: 1 });
  assert.equal(res.height, 21);
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 10"><rect width="2" height="2"/></svg>';
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
  const resReg = await registry.ensure(host.firstChild, { width: 50 });
  assert.equal(resReg.width, 50);
  assert.equal(resReg.height, 21);
  assert.equal(resReg.naturalHeight, 21);
  const entry = registry.get(host.firstChild, { width: 50 });
  assert.equal(entry.height, 21);
});

test('M584: raster markDirty on descendant or ancestor invalidates the svg entry', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g><rect width="2" height="2"/></g></svg>');
  const host = doc.createElement('div');
  host.appendChild(svg);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);
  assert.equal(cache.size(), 1);
  const rect = svg.childNodes[0].childNodes[0];
  assert.equal(cache.markDirty(rect), 1);
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(svg), false);
  await cache.rasterize(svg);
  assert.equal(cache.markDirty(host), 1);
  assert.equal(cache.size(), 0);
  assert.equal(calls.length, 2);
  const other = parseSvg(doc, '<svg viewBox="0 0 10 10"><rect width="1" height="1"/></svg>');
  await cache.rasterize(other);
  assert.equal(cache.markDirty(rect), 0);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(other), true);
});

test('M584: raster markDirty descendant during in-flight decode rejects STALE', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="2" height="2"/></svg>');
  const gate = deferred();
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      decodes += 1;
      await gate.promise;
      return { image: 'late', width: 24, height: 24 };
    },
  });
  const pending = cache.rasterize(svg);
  assert.equal(cache.markDirty(svg.childNodes[0]), 1);
  gate.resolve();
  await assert.rejects(pending, (err) => err.code === 'STALE');
  assert.equal(decodes, 1);
  const fresh = await cache.rasterize(svg);
  assert.equal(fresh.image, 'late');
  assert.equal(decodes, 2);
});

test('M584: markDirty with null, undefined, primitives and detached nodes is a no-op', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="2" height="2"/></svg>');
  const { decodeImage } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);
  assert.equal(cache.markDirty(null), 0);
  assert.equal(cache.markDirty(undefined), 0);
  assert.equal(cache.markDirty(42), 0);
  assert.equal(cache.markDirty('svg'), 0);
  const detached = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="2" height="2"/></svg>');
  assert.equal(cache.markDirty(detached), 0);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svg), true);
  assert.equal(cache.markDirty(svg), 1);
  assert.equal(cache.markDirty(svg), 0);
  cache.clear();
  cache.clear();
  assert.equal(cache.size(), 0);
});

test('M584: 1200 distinct raster sizes stay linear and markDirty by descendant clears all', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="2" height="2"/></svg>');
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const started = Date.now();
  for (let i = 1; i <= 1200; i += 1) {
    await cache.rasterize(svg, { width: i, height: i });
  }
  const elapsed = Date.now() - started;
  assert.equal(calls.length, 1200);
  assert.equal(cache.size(), 1200);
  assert.ok(elapsed < 8000, '1200 sizes took ' + elapsed + 'ms');
  assert.equal(cache.markDirty(svg.childNodes[0]), 1200);
  assert.equal(cache.size(), 0);
});

test('M584: markDirty exact mode drops only the exact node; default walk still drops descendants', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><g><rect width="2" height="2"/></g></svg>');
  const host = doc.createElement('div');
  host.appendChild(svg);
  const { decodeImage } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);
  const rect = svg.childNodes[0].childNodes[0];
  assert.equal(cache.markDirty(rect, { exact: true }), 0);
  assert.equal(cache.markDirty(host, { exact: true }), 0);
  assert.equal(cache.size(), 1);
  assert.equal(cache.markDirtyExact(rect), 0);
  assert.equal(cache.size(), 1);
  assert.equal(cache.markDirty(rect, { exact: true }), 0);
  assert.equal(cache.size(), 1);
  assert.equal(cache.markDirty(rect), 1);
  assert.equal(cache.size(), 0);
  await cache.rasterize(svg);
  assert.equal(cache.markDirtyExact(svg), 1);
  assert.equal(cache.size(), 0);
  assert.equal(cache.markDirty(null, { exact: true }), 0);
  assert.equal(cache.markDirtyExact(undefined), 0);
});

test('M584: registry outer-only refresh does not stale an in-flight nested svg decode', async () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg id="outer" viewBox="0 0 24 24"><svg id="inner" viewBox="0 0 10 10"><rect width="2" height="2"/></svg></svg>';
  doc.body.appendChild(host);
  const outer = host.firstChild;
  const inner = outer.firstChild;
  const gate = deferred();
  let gated = false;
  const decodeImage = async (src, request) => {
    if (!gated && request.width === 10 && request.height === 10) {
      gated = true;
      await gate.promise;
    }
    return { image: 'img:' + request.width + 'x' + request.height, width: request.width, height: request.height };
  };
  const registry = createSvgResourceRegistry({ doc, decodeImage });
  assert.equal(registry.has(outer), true);
  assert.equal(registry.has(inner), true);
  const pending = registry.ensure(inner);
  outer.setAttribute('data-foo', 'bar');
  const summary = registry.refresh();
  assert.equal(summary.changed, 1);
  assert.equal(summary.unchanged, 1);
  gate.resolve();
  const res = await pending;
  assert.equal(res.width, 10);
  assert.equal(res.height, 10);
  assert.equal(registry.get(inner).status, 'ready');
  assert.equal(registry.resourceMap.has(registry.get(inner).key), true);
  assert.equal(registry.refresh().unchanged, 2);
});
