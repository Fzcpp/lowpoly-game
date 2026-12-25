// M305: cold JS-path optimizations (audit/kernel/session.mjs +
// prototypes/mountir/own-kernel-bridge.mjs) must keep descriptor/model/style
// bytes and error contracts identical to the pre-optimization path.
// Teeth: alias-order fixtures, null-text routing, duplicate-key visitation,
// non-ASCII whitespace tokenization, style-buffer canonical bytes, and
// frozen-rect equality across a double mount. Pure Node, no Chrome.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import {
  buildLayoutModel,
  modelToMountDescriptor,
  normalizeKernelStyle,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createAuditKernelSessionSync } from '../../kernel/session.mjs';
import { findSystemFontPath, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

async function makeKernelSession() {
  const instance = await WebAssembly.instantiate(readOwnKernelWasm());
  return createAuditKernelSessionSync(instance.instance.exports);
}

test('M305: buildModel alias order parentKey>parent_key>parentId>parent_id>parent is preserved', async () => {
  const session = await makeKernelSession();
  try {
    // Every alias present with distinct targets: the FIRST alias must win.
    const desc = {
      viewport: { width: 100, height: 100, dpr: 1 },
      nodes: [
        { key: 'root', style: {}, tag: 'div' },
        { key: 'a1', style: {}, tag: 'div' },
        { key: 'a2', style: {}, tag: 'div' },
        { key: 'a3', style: {}, tag: 'div' },
        { key: 'a4', style: {}, tag: 'div' },
        { key: 'a5', style: {}, tag: 'div' },
        // parentKey wins over all later aliases
        { key: 'c1', parentKey: 'a1', parent_key: 'a2', parentId: 'a3', parent_id: 'a4', parent: 'a5', style: {}, tag: 'div' },
        // parent_key wins when parentKey absent
        { key: 'c2', parent_key: 'a2', parentId: 'a3', parent_id: 'a4', parent: 'a5', style: {}, tag: 'div' },
        // parentId wins next
        { key: 'c3', parentId: 'a3', parent_id: 'a4', parent: 'a5', style: {}, tag: 'div' },
        // parent_id wins next
        { key: 'c4', parent_id: 'a4', parent: 'a5', style: {}, tag: 'div' },
        // bare parent last
        { key: 'c5', parent: 'a5', style: {}, tag: 'div' },
        // order aliases: order > orderIndex > order_index
        { key: 'o1', parentKey: 'root', order: 7, orderIndex: 8, order_index: 9, style: {}, tag: 'div' },
        { key: 'o2', parentKey: 'root', orderIndex: 3, order_index: 4, style: {}, tag: 'div' },
        { key: 'o3', parentKey: 'root', order_index: 5, style: {}, tag: 'div' },
        // colSpan/rowSpan snake aliases
        { key: 's1', parentKey: 'root', col_span: 2, row_span: 3, style: {}, tag: 'div' },
        { key: 's2', parentKey: 'root', colSpan: 4, col_span: 9, rowSpan: 5, row_span: 9, style: {}, tag: 'div' },
      ],
    };
    const res = session.mountTree('m305-alias', desc);
    assert.equal(res.status, 0, `mount ok (status=${res.status})`);
    const nodes = session._trees.get('m305-alias').nodes;
    assert.equal(nodes.get('c1').parentKey, 'a1', 'parentKey first');
    assert.equal(nodes.get('c2').parentKey, 'a2', 'parent_key second');
    assert.equal(nodes.get('c3').parentKey, 'a3', 'parentId third');
    assert.equal(nodes.get('c4').parentKey, 'a4', 'parent_id fourth');
    assert.equal(nodes.get('c5').parentKey, 'a5', 'parent last');
    // order is renormalized by sibling position for roots' children sort;
    // o1/o2/o3/o... share parent root, so check span fields instead of raw order.
    assert.equal(nodes.get('s1').colSpan, 2, 'col_span alias');
    assert.equal(nodes.get('s1').rowSpan, 3, 'row_span alias');
    assert.equal(nodes.get('s2').colSpan, 4, 'colSpan beats col_span');
    assert.equal(nodes.get('s2').rowSpan, 5, 'rowSpan beats row_span');
    // Duplicate key error contract unchanged.
    assert.throws(
      () => session.mountTree('m305-dup', {
        viewport: { width: 10, height: 10, dpr: 1 },
        nodes: [{ key: 'x', style: {} }, { key: 'x', style: {} }],
      }),
      /duplicate node key/,
    );
    // Keyless node contract: extractExternalKey returns the raw object itself
    // as the key (identity key), so the mount succeeds with the node object
    // as its own key. This is pre-existing behaviour, pinned here so the
    // alias fast path cannot silently change it.
    const keyless = session.mountTree('m305-nokey', {
      viewport: { width: 10, height: 10, dpr: 1 },
      nodes: [{ style: {} }],
    });
    assert.equal(keyless.status, 0, 'keyless node mounts with identity key');
    assert.equal(session._trees.get('m305-nokey').nodes.size, 1);
  } finally {
    session.disposeAll();
  }
});

test('M305: normalizeBundleForNode fast path keeps text/metrics/inline routing identical', async () => {
  const session = await makeKernelSession();
  try {
    const desc = {
      viewport: { width: 200, height: 100, dpr: 1 },
      nodes: [
        { key: 'root', style: { width: '200px', height: '100px' }, tag: 'div' },
        // plain text without bundle/metrics -> synthesized bundle
        { key: 't1', parentKey: 'root', style: { fontSize: '16px' }, tag: 'span', text: 'hello' },
        // text + snake metrics aliases
        { key: 't2', parentKey: 'root', style: { fontSize: '16px' }, tag: 'span', text: 'world', text_metrics: { width: 50, ascent: 12, descent: 3, normalLineHeight: 16, lineBoxHeight: 16 }, font_metrics: { ascent: 12, descent: 3, strutAscent: 12, normalLineHeight: 16, lineAscent: 12, lineBoxHeight: 16, primaryNormalLineHeight: 16, primaryLineAscent: 12 } },
        // empty text + metrics -> empty-text bundle with metrics (not null path)
        { key: 't3', parentKey: 'root', style: {}, tag: 'div', textMetrics: { width: 10, ascent: 12, descent: 3, normalLineHeight: 16, lineBoxHeight: 16 } },
        // no text, no metrics -> null path (empty bundle intern)
        { key: 't4', parentKey: 'root', style: {}, tag: 'div' },
        // explicit bundle via snake alias bundle
        { key: 't5', parentKey: 'root', style: {}, tag: 'span', bundle: { text: 'snake', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 1 } },
      ],
    };
    const res = session.mountTree('m305-bundle', desc);
    assert.equal(res.status, 0, `mount ok (status=${res.status})`);
    const nodes = session._trees.get('m305-bundle').nodes;
    assert.equal(nodes.get('t1').bundle.text, 'hello', 'plain text synthesized');
    assert.equal(nodes.get('t2').bundle.text, 'world', 'snake metrics text routed');
    assert.equal(nodes.get('t2').bundle.textMetrics.width, 50, 'snake text_metrics honored');
    assert.equal(nodes.get('t3').bundle.text, '', 'metrics-only empty bundle');
    assert.ok(nodes.get('t3').bundle.textMetrics, 'metrics-only keeps textMetrics');
    assert.equal(nodes.get('t4').bundle.text, '', 'no-input node gets empty bundle');
    assert.equal(nodes.get('t5').bundle.text, 'snake', 'snake bundle alias honored');
  } finally {
    session.disposeAll();
  }
});

test('M305: modelToMountDescriptor null-text routing matches String() semantics', () => {
  const provider = {
    textBundle(text) {
      return { text, inline: null, textMetrics: null, fontMetrics: null, metricsRev: 1 };
    },
  };
  const model = buildLayoutModel([
    { key: 'root', tag: 'div', style: { width: '100px' } },
    { key: 'nullText', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: null },
    { key: 'emptyText', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: '' },
    { key: 'numText', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: 42 },
  ], { textProvider: provider });
  const desc = modelToMountDescriptor(model, provider);
  const byKey = new Map(desc.nodes.map((n) => [n.key, n]));
  // String(null) === 'null' (length 4): the inner builder is consulted and
  // returns a bundle for 'null'; if the provider is absent the raw text
  // falls through as 'null'. Either way it must NEVER be dropped to undefined
  // (the pre-M305 behaviour routed String(null) through the same path).
  const nullNode = byKey.get('nullText');
  assert.ok(
    (nullNode.textBundle && nullNode.textBundle.text === 'null') || nullNode.text === 'null',
    `null text routes as 'null' (got text=${JSON.stringify(nullNode.text)} bundle=${JSON.stringify(nullNode.textBundle)})`,
  );
  assert.equal(byKey.get('emptyText').text, '', 'empty string stays empty text when no bundle');
  assert.ok(byKey.get('numText').textBundle || byKey.get('numText').text === '42', 'numeric text stringified');
});

test('M305: buildLayoutModel duplicate keys keep first entry (byKey merge)', () => {
  const model = buildLayoutModel([
    { key: 'root', tag: 'div', style: { width: '100px' } },
    { key: 'dup', parentKey: 'root', tag: 'div', style: { width: '1px' }, order: 1 },
    { key: 'dup', parentKey: 'root', tag: 'span', style: { width: '2px' }, order: 2 },
    { key: 'sib', parentKey: 'root', tag: 'div', style: {}, order: 3 },
  ]);
  const dups = model.nodes.filter((n) => n.key === 'dup');
  assert.equal(dups.length, 1, 'duplicate key produces one entry');
  assert.equal(dups[0].tag, 'div', 'first entry wins');
  assert.equal(model.byKey.get('dup').style.width, '1px', 'first style wins');
});

test('M305: splitCssTokens keeps non-ASCII whitespace semantics via normalize paths', () => {
  // U+00A0 NO-BREAK SPACE and U+3000 IDEOGRAPHIC SPACE are \s in JS regex.
  // The old splitter used /\s/; the optimized expandBoxShorthand must keep
  // the same tokenization for margin/padding/gap/flex values.
  assert.deepEqual(
    normalizeKernelStyle({ margin: '1px\u00A02px' }),
    normalizeKernelStyle({ margin: '1px 2px' }),
    'NBSP splits like space',
  );
  assert.deepEqual(
    normalizeKernelStyle({ padding: '1px\u30002px 3px' }),
    { paddingTop: '1px', paddingRight: '2px', paddingBottom: '3px', paddingLeft: '2px' },
    'ideographic space splits like space',
  );
  assert.deepEqual(
    normalizeKernelStyle({ gap: '4px\u00A08px' }),
    { rowGap: '4px', columnGap: '8px' },
    'gap NBSP splits',
  );
  // Parenthesized values stay one token even with inner spaces.
  assert.deepEqual(
    normalizeKernelStyle({ margin: 'calc(1px + 2px) 4px' }).marginTop,
    'calc(1px + 2px)',
    'paren depth keeps calc token intact',
  );
});

test('M305: _writeStyleBuffer bytes are canonical across fresh sessions', async () => {
  const make = async () => {
    const s = await makeKernelSession();
    const desc = {
      viewport: { width: 100, height: 100, dpr: 1 },
      nodes: [
        { key: 'r', style: { width: '10px', display: 'flex', opacity: 0.5 }, tag: 'div' },
        { key: 'c', parentKey: 'r', style: { padding: '1px 2px', flexGrow: 1 }, tag: 'div' },
        { key: 'c2', parentKey: 'r', style: { width: '10px', display: 'flex', opacity: 0.5 }, tag: 'div' },
      ],
    };
    const res = s.mountTree('m305-stylebuf', desc);
    assert.equal(res.status, 0);
    const len = s._writeStyleBuffer(Array.from(s._stylesById.keys()));
    const bytes = Array.from(s._styleScratch.subarray(0, len));
    s.disposeAll();
    return bytes;
  };
  const a = await make();
  const b = await make();
  assert.deepEqual(a, b, 'style buffer bytes identical across fresh sessions');
  assert.ok(a.length > 4, 'non-empty style buffer');
  assert.equal(a[0] | (a[1] << 8) | (a[2] << 16) | (a[3] << 24), 3, 'three unique styles (empty + 2)');
});

async function makeHarness() {
  const sysFont = findSystemFontPath();
  const tp = sysFont
    ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
    : createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: tp });
  await h.ready;
  return h;
}

function rectSnapshot(rects) {
  const out = [];
  if (rects instanceof Map) { for (const [k, v] of rects) out.push([k, v.rect]); }
  out.sort((x, y) => String(x[0]).localeCompare(String(y[0])));
  return out;
}

test('M305: double own-rust mount keeps frozen rects and counters canonical', async () => {
  const h = await makeHarness();
  try {
    const bundle = createFullSceneBundle();
    const instances = [...buildDeckShellInstances(), ...buildHudInstances({ handCount: 5 })];
    const first = h.mountIR(bundle, instances);
    assert.equal(first.ok, true);
    const ctrl = h.ownKernelController;
    const firstRects = rectSnapshot(ctrl.lastKernelResult.rects);
    const firstCounters = ctrl.bridge.snapshotCounters();
    const report = ctrl.computeKernelBoxReport();
    assert.equal(report.ok, true, 'kernel vs clean-full ok after M305 changes');
    const second = h.mountIR(bundle, instances);
    assert.equal(second.ok, true);
    assert.deepEqual(rectSnapshot(ctrl.lastKernelResult.rects), firstRects, 'rects identical across mounts');
    const secondCounters = ctrl.bridge.snapshotCounters();
    assert.equal(secondCounters.mountTreeCalls, firstCounters.mountTreeCalls + 2, 'mount + cleanFull oracle counted');
    assert.ok(firstRects.length > 0 && firstRects.length <= 65, `rect count sane (${firstRects.length})`);
  } finally {
    try { h.ownKernelController?.dispose(); } catch {}
    try { h.dispose?.(); } catch {}
  }
});
