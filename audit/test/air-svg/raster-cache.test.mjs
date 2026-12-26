import test from 'node:test';
import assert from 'node:assert/strict';
import {
  serializeSvgNode,
  createSvgRasterCache,
  SvgRasterError,
} from '../../src/air-svg/index.mjs';
import { parseSvg, makeDoc, deferred, fakeDecoder } from './helpers.mjs';

const SIMPLE = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';

test('rasterize decodes once and serves later calls from cache', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const first = await cache.rasterize(svg);
  const second = await cache.rasterize(svg);
  assert.equal(calls.length, 1);
  assert.deepEqual(second, first);
  assert.equal(first.width, 24);
  assert.equal(first.height, 24);
  assert.ok(first.key.includes('24x24@1'));
  assert.ok(calls[0].startsWith('data:image/svg+xml'));
  assert.equal(decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length)), serializeSvgNode(svg));
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svg), true);
});

test('distinct sizes, dpr and colors produce distinct cache keys', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svg, { width: 24, height: 24 });
  await cache.rasterize(svg, { width: 48, height: 48 });
  await cache.rasterize(svg, { width: 24, height: 24, dpr: 2 });
  await cache.rasterize(svg, { width: 24, height: 24, color: '#ff0000' });
  assert.equal(calls.length, 4);
  assert.equal(cache.size(), 4);
  const keys = cache.keys();
  assert.equal(new Set(keys).size, 4);
  assert.ok(keys.some((k) => k.startsWith('24x24@1|')));
  assert.ok(keys.some((k) => k.startsWith('48x48@1|')));
  assert.ok(keys.some((k) => k.startsWith('24x24@2|')));
  assert.ok(keys.some((k) => k.startsWith('24x24@1|#ff0000|')));
});

test('concurrent rasterize calls for the same key dedupe to one decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      decodes += 1;
      await gate.promise;
      return { image: 'shared', width: 24, height: 24 };
    },
  });

  const p1 = cache.rasterize(svg);
  const p2 = cache.rasterize(svg);
  const p3 = cache.rasterize(svg, { dpr: 1 });
  gate.resolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(decodes, 1);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r2, r3);
  assert.notEqual(r1, r2);
});

test('different nodes with identical markup share one cache entry', async () => {
  const doc = makeDoc();
  const svgA = parseSvg(doc, SIMPLE);
  const svgB = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svgA);
  await cache.rasterize(svgB);
  assert.equal(calls.length, 1);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svgA), true);
  assert.equal(cache.has(svgB), true);
});

test('markup changes (mutation) produce a new key and a fresh decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const before = await cache.rasterize(svg);
  svg.firstChild.setAttribute('fill', 'blue');
  const after = await cache.rasterize(svg);
  assert.equal(calls.length, 2);
  assert.notEqual(after.key, before.key);
  assert.match(after.key, /fill="blue"/);
  assert.equal(cache.size(), 2);
});

test('markDirty invalidates every entry for the node and forces re-decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const other = parseSvg(doc, '<svg viewBox="0 0 10 10"><circle r="3"/></svg>');
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svg);
  await cache.rasterize(svg, { dpr: 2 });
  await cache.rasterize(other);
  assert.equal(cache.size(), 3);

  assert.equal(cache.markDirty(svg), 2);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svg), false);
  assert.equal(cache.has(other), true);

  await cache.rasterize(svg);
  assert.equal(calls.length, 4);
  assert.equal(cache.markDirty(makeDoc().createElement('div')), 0);
});

test('markDirty during an in-flight decode rejects the waiter with STALE', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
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
  assert.equal(cache.markDirty(svg), 1);
  gate.resolve();
  await assert.rejects(pending, (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'STALE');
    return true;
  });
  assert.equal(cache.size(), 0);

  const fresh = await cache.rasterize(svg);
  assert.equal(fresh.image, 'late');
  assert.equal(decodes, 2);
});

test('decode failure rejects with DECODE_FAILED and is not cached', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  let attempts = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('codec exploded');
      return { image: 'recovered', width: 24, height: 24 };
    },
  });

  await assert.rejects(cache.rasterize(svg), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'DECODE_FAILED');
    assert.match(err.message, /codec exploded/);
    assert.equal(err.cause && err.cause.message, 'codec exploded');
    return true;
  });
  assert.equal(cache.size(), 0);

  const ok = await cache.rasterize(svg);
  assert.equal(ok.image, 'recovered');
  assert.equal(attempts, 2);
});

test('malformed decode results fail closed with DECODE_FAILED', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const bads = [
    null,
    { width: 24, height: 24 },
    { image: 'x', width: 0, height: 24 },
    { image: 'x', width: 'wide', height: 24 },
  ];
  for (const bad of bads) {
    const cache = createSvgRasterCache({ decodeImage: async () => bad });
    await assert.rejects(cache.rasterize(svg), (err) => {
      assert.ok(err instanceof SvgRasterError);
      assert.equal(err.code, 'DECODE_FAILED');
      return true;
    });
    assert.equal(cache.size(), 0);
  }
});

test('rasterize rejects undeterminable or invalid dimensions', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg><path d="M0 0"/></svg>');
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await assert.rejects(cache.rasterize(svg), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'BAD_DIMENSIONS');
    return true;
  });
  const ok = await cache.rasterize(svg, { width: 12, height: 9 });
  assert.equal(ok.width, 24);
  assert.equal(calls.length, 1);

  await assert.rejects(cache.rasterize(svg, { width: 12, height: 9, dpr: 0 }), /dpr/);
  await assert.rejects(cache.rasterize(svg, { width: 99999, height: 9 }), /width\/height/);
  await assert.rejects(cache.rasterize(null), /<svg> node is required/);
});

test('serialization failures surface as SERIALIZE_FAILED with the cause attached', async () => {
  const cache = createSvgRasterCache({
    decodeImage: async () => ({ image: 'x', width: 1, height: 1 }),
  });
  const notSvg = makeDoc().createElement('div');
  await assert.rejects(cache.rasterize(notSvg, { width: 8, height: 8 }), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'SERIALIZE_FAILED');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
});

test('createSvgRasterCache requires a decodeImage function', () => {
  assert.throws(() => createSvgRasterCache(), /decodeImage/);
  assert.throws(() => createSvgRasterCache({ decodeImage: 'nope' }), /decodeImage/);
});

test('clear() drops all entries and stales in-flight decodes', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      decodes += 1;
      await gate.promise;
      return { image: 'x', width: 24, height: 24 };
    },
  });

  const pending = cache.rasterize(svg);
  cache.clear();
  assert.equal(cache.size(), 0);
  gate.resolve();
  await assert.rejects(pending, (err) => err instanceof SvgRasterError && err.code === 'STALE');
  assert.equal(cache.size(), 0);
  assert.equal(decodes, 1);
});

test('rasterize forwards resolveStyle so computed colors reach the decoder', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>');
  const path = svg.firstChild;
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svg, {
    resolveStyle: new Map([[path, { fill: '#00ff00' }]]),
  });
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.match(markup, /fill="#00ff00"/);
  assert.doesNotMatch(markup, /fill="red"/);
});
