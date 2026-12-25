// M327 R2 regressions (review P2-1): the descriptor-based bundle sniff only
// pays off on tiny bundles, so normalizeTextBundle gates the fast path on a
// small total-advances budget (6 elements, probed descriptor-only with zero
// getter reads). Over-budget bundles must take the legacy path with the exact
// legacy getter read order; within-budget canonical bundles must still hit
// the sniff fast path. isAlreadyNormalizedBundleForMount keeps its
// size-independent, zero-getter-read semantics.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encodeTextBundle,
  isAlreadyNormalizedBundleForMount,
  normalizeTextBundle,
  textBundleContentKey,
} from '../../src/lk2/frame.mjs';

function textMetrics() {
  return {
    width: 100, ascent: 12, descent: 3, normalLineHeight: 18, xHeight: 7,
    strutAscent: 11, lineAscent: 14, lineBoxHeight: 18,
  };
}

function fontMetrics() {
  return {
    ascent: 12, descent: 3, strutAscent: 11, normalLineHeight: 18, lineAscent: 14,
    lineBoxHeight: 18, primaryNormalLineHeight: 18, primaryLineAscent: 14,
  };
}

function makeAdvances(count) {
  const values = [];
  for (let i = 0; i < count; i += 1) values.push(4 + (i % 5));
  return values;
}

function textEntry(advanceCount, firstLineAdvanceCount = null) {
  const entry = {
    kind: 'text',
    width: 48.5,
    ascent: 12,
    descent: 3,
    normalLineHeight: 18,
    trimWidth: null,
    strutAscent: 11,
    text: 'hello world 123',
    textOffset: 0,
    advances: advanceCount === null ? null : makeAdvances(advanceCount),
    lineAscent: 14,
    lineBoxHeight: 18,
    advanceOnly: false,
    naturalLineHeight: 18,
    firstLine: null,
  };
  if (firstLineAdvanceCount !== null) {
    entry.firstLine = {
      width: 20, ascent: 10, descent: 3, normalLineHeight: 18, trimWidth: null,
      strutAscent: 11, naturalLineHeight: 18, lineAscent: 14, lineBoxHeight: 18,
      advances: makeAdvances(firstLineAdvanceCount),
    };
  }
  return entry;
}

function bundleOf(inline, text = 'hello world 123') {
  return { text, inline, textMetrics: textMetrics(), fontMetrics: fontMetrics(), metricsRev: 3 };
}

// Discriminator for "the sniff fast path ran": the descriptor sniff probes
// every advances element with getOwnPropertyDescriptor, while the legacy path
// reads elements with plain gets and never probes descriptors. Wrap the
// advances array in a counting Proxy to observe which path normalize took.
function countingAdvancesProxy(values) {
  const counts = { descriptor: 0, get: 0 };
  const proxy = new Proxy(values, {
    getOwnPropertyDescriptor(target, prop) {
      counts.descriptor += 1;
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    get(target, prop, receiver) {
      counts.get += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  return { proxy, counts };
}

test('M327 R2: within-budget canonical bundles still take the sniff fast path', () => {
  const cases = [
    ['empty inline null', bundleOf(null, '')],
    ['empty inline array', bundleOf([], '')],
    ['2 advances', bundleOf([textEntry(2)], 'hi')],
    ['4 advances', bundleOf([textEntry(4)], '2:00')],
    ['6 advances (budget boundary, included)', bundleOf([textEntry(6)], 'hello!')],
    ['null advances', bundleOf([textEntry(null)], 'hi')],
    ['two text entries totalling 4 advances', bundleOf([textEntry(2), textEntry(2)], 'hi|yo')],
    ['element entry only', bundleOf([{ kind: 'element', nodeId: 7 }], 'hi')],
    ['text 2 + firstLine 4 = 6 (budget boundary, included)', bundleOf([textEntry(2, 4)], 'hi')],
  ];
  for (const [label, bundle] of cases) {
    assert.equal(isAlreadyNormalizedBundleForMount(bundle), true, `${label}: sniff true`);
    const norm = normalizeTextBundle(bundle);
    assert.equal(Object.getPrototypeOf(norm), Object.prototype, `${label}: output is a plain object`);
    assert.deepEqual(Object.keys(norm), ['text', 'inline', 'textMetrics', 'fontMetrics', 'metricsRev'], `${label}: canonical keys`);
    assert.notEqual(norm.textMetrics, bundle.textMetrics, `${label}: textMetrics rebuilt`);
    assert.notEqual(norm.fontMetrics, bundle.fontMetrics, `${label}: fontMetrics rebuilt`);
    if (Array.isArray(bundle.inline)) {
      assert.notEqual(norm.inline, bundle.inline, `${label}: inline rebuilt`);
    }
    if (bundle.inline?.[0]?.advances != null) {
      assert.notEqual(norm.inline[0].advances, bundle.inline[0].advances, `${label}: advances copied by sniff rebuild`);
    }
    assert.deepEqual(norm, normalizeTextBundle(JSON.parse(JSON.stringify(bundle))), `${label}: output equals data normalize`);
    assert.deepEqual(Array.from(encodeTextBundle(bundle)), Array.from(encodeTextBundle(norm)), `${label}: bytes stable`);
    assert.equal(textBundleContentKey(bundle), textBundleContentKey(norm), `${label}: content key stable`);
  }

  // Path discriminator: within-budget normalize must descriptor-probe each
  // advances element exactly once (the sniff rebuild), never plain-get them.
  const within = countingAdvancesProxy(makeAdvances(4));
  const withinBundle = bundleOf([textEntry(4)], '2:00');
  withinBundle.inline[0].advances = within.proxy;
  const withinNorm = normalizeTextBundle(withinBundle);
  assert.equal(within.counts.descriptor, 4, 'within budget: sniff probes each advances element once');
  assert.deepEqual(withinNorm.inline[0].advances, makeAdvances(4), 'within budget: output advances correct');
});

test('M327 R2: over-budget canonical bundles skip the sniff and take the legacy path', () => {
  const cases = [
    ['7 advances (budget boundary, excluded)', bundleOf([textEntry(7)], 'hello w'), 7],
    ['15 advances', bundleOf([textEntry(15)]), 15],
    ['15 advances + firstLine 2', bundleOf([textEntry(15, 2)]), 15],
    ['text 4 + firstLine 4 = 8', bundleOf([textEntry(4, 4)], '2:00'), 4],
    ['two text entries totalling 8 advances', bundleOf([textEntry(4), textEntry(4)], 'hi|there'), 4],
    ['three text entries totalling 12 advances', bundleOf([textEntry(4), textEntry(4), textEntry(4)], 'a|b|c'), 4],
  ];
  for (const [label, bundle, firstEntryAdvances] of cases) {
    // Export semantics are size-independent: the bundle IS already normalized.
    assert.equal(isAlreadyNormalizedBundleForMount(bundle), true, `${label}: export sniff stays true`);
    const norm = normalizeTextBundle(bundle);
    assert.deepEqual(norm, normalizeTextBundle(JSON.parse(JSON.stringify(bundle))), `${label}: legacy output equals data normalize`);
    assert.deepEqual(Array.from(encodeTextBundle(bundle)), Array.from(encodeTextBundle(norm)), `${label}: bytes stable`);
    assert.equal(textBundleContentKey(bundle), textBundleContentKey(norm), `${label}: content key stable`);
    assert.notEqual(norm, bundle, `${label}: output is a fresh bundle`);
    assert.equal(norm.inline[0].advances.length, firstEntryAdvances, `${label}: advances preserved`);
  }

  // Path discriminator: over-budget normalize must not descriptor-probe the
  // advances array at all (legacy plain gets), while the exported sniff
  // still probes it (size-independent semantics).
  const over = countingAdvancesProxy(makeAdvances(15));
  const overBundle = bundleOf([textEntry(15)]);
  overBundle.inline[0].advances = over.proxy;
  const before = { ...over.counts };
  assert.equal(isAlreadyNormalizedBundleForMount(overBundle), true, 'export sniff still true over budget');
  assert.equal(over.counts.descriptor - before.descriptor, 15, 'export sniff probes each element (size-independent)');
  const mid = { ...over.counts };
  const overNorm = normalizeTextBundle(overBundle);
  assert.equal(over.counts.descriptor - mid.descriptor, 0, 'over budget: normalize performs zero descriptor probes (legacy path)');
  assert.ok(over.counts.get - mid.get >= 15, 'over budget: legacy path plain-reads each element');
  assert.deepEqual(overNorm.inline[0].advances, makeAdvances(15), 'over budget: output advances correct');
});

test('M327 R2: over-budget getter-backed bundle keeps exact legacy read order (no sniff pass)', () => {
  const tracked = (log, tag, props) => {
    const obj = {};
    for (const [key, value] of Object.entries(props)) {
      Object.defineProperty(obj, key, {
        enumerable: true,
        configurable: true,
        get() {
          log.push(`${tag}.${key}`);
          return value;
        },
      });
    }
    return obj;
  };
  const build = (log) => {
    const e0 = tracked(log, 'e0', {
      kind: 'text', width: 48.5, ascent: 12, descent: 3, normalLineHeight: 18, trimWidth: null,
      strutAscent: 11, text: 'hello world 123', textOffset: 0, advances: makeAdvances(15),
      lineAscent: 14, lineBoxHeight: 18, advanceOnly: false, naturalLineHeight: 18, firstLine: null,
    });
    return tracked(log, 'b', {
      text: 'hello world 123', inline: [e0],
      textMetrics: tracked(log, 'tm', textMetrics()),
      fontMetrics: tracked(log, 'fm', fontMetrics()),
      metricsRev: 3,
    });
  };

  const sniffLog = [];
  assert.equal(isAlreadyNormalizedBundleForMount(build(sniffLog)), false, 'getter-backed bundle never sniffs true');
  assert.deepEqual(sniffLog, [], 'sniff (incl. size gate) performs zero getter reads');

  const normLog = [];
  const norm = normalizeTextBundle(build(normLog));
  const keyLog = [];
  const key = textBundleContentKey(build(keyLog));

  assert.deepEqual(normLog, keyLog, 'getter read sequence matches legacy normalizeTextBundle exactly');
  const collapsed = normLog.filter((entry, index) => index === 0 || normLog[index - 1] !== entry);
  assert.deepEqual(collapsed, [
    'b.text', 'b.inline',
    'e0.kind', 'e0.width', 'e0.ascent', 'e0.descent', 'e0.normalLineHeight', 'e0.trimWidth',
    'e0.strutAscent', 'e0.text', 'e0.textOffset', 'e0.advances', 'e0.lineAscent',
    'e0.lineBoxHeight', 'e0.advanceOnly', 'e0.naturalLineHeight', 'e0.firstLine',
    'b.metricsRev',
    'b.textMetrics', 'tm.width', 'tm.ascent', 'tm.descent', 'tm.normalLineHeight', 'tm.xHeight',
    'tm.strutAscent', 'tm.lineAscent', 'tm.lineBoxHeight',
    'b.fontMetrics', 'fm.ascent', 'fm.descent', 'fm.strutAscent', 'fm.normalLineHeight',
    'fm.lineAscent', 'fm.lineBoxHeight', 'fm.primaryNormalLineHeight', 'fm.primaryLineAscent',
  ], 'legacy read order preserved for over-budget bundle');
  assert.deepEqual(norm, normalizeTextBundle(bundleOf([textEntry(15)])), 'output equals data normalize');
  assert.equal(key, textBundleContentKey(bundleOf([textEntry(15)])), 'content key equals data key');
});

test('M327 R2: size gate itself performs zero getter reads (long and short getter bundles)', () => {
  for (const advanceCount of [4, 15]) {
    const advValue = makeAdvances(advanceCount);
    let reads = 0;
    const entry = textEntry(advanceCount);
    Object.defineProperty(entry, 'advances', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return advValue;
      },
    });
    const bundle = bundleOf([entry]);
    assert.equal(isAlreadyNormalizedBundleForMount(bundle), false, `${advanceCount} advances: accessor advances rejects sniff`);
    assert.equal(reads, 0, `${advanceCount} advances: sniff gate + sniff performed zero getter reads`);
    const norm = normalizeTextBundle(bundle);
    assert.ok(reads > 0, `${advanceCount} advances: legacy path reads the getter`);
    assert.deepEqual(norm.inline[0].advances, advValue, `${advanceCount} advances: legacy output correct`);
  }
});

test('M327 R2: unknown extra getter on within-budget bundle is never read (fast path intact)', () => {
  const bundle = bundleOf([textEntry(4)], '2:00');
  Object.defineProperty(bundle, 'unknownExtra', {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('unknown extra getter must never be read');
    },
  });
  assert.equal(isAlreadyNormalizedBundleForMount(bundle), true);
  const norm = normalizeTextBundle(bundle);
  assert.deepEqual(Object.keys(norm), ['text', 'inline', 'textMetrics', 'fontMetrics', 'metricsRev']);
  assert.deepEqual(norm, normalizeTextBundle(bundleOf([textEntry(4)], '2:00')));
});
