// M320 regression: the mount-scoped shape memo in own-kernel-bridge must
// shape each distinct (text, fontSize, lineHeight, letterSpacing) once per
// layoutFull build and never change the resulting bundles.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildLayoutModel,
  modelToMountDescriptor,
} from '../../prototypes/mountir/own-kernel-bridge.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';

function countingProvider() {
  const provider = createSyntheticAdvanceTable({ fontSizePx: 20, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
  const calls = [];
  const orig = provider.shapeText.bind(provider);
  provider.shapeText = (text, opts) => {
    calls.push({ text: String(text), fontSize: opts && opts.fontSize, lineHeight: opts && opts.lineHeight, letterSpacing: opts && opts.letterSpacing });
    return orig(text, opts);
  };
  return { provider, calls };
}

test('M320: buildLayoutModel+modelToMountDescriptor shape each distinct text+fontSize once', () => {
  const { provider, calls } = countingProvider();
  const nodes = [
    { key: 'root', tag: 'div', style: { width: '300px', height: '200px' } },
    { key: 'a', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: '12:34' },
    { key: 'b', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: '12:34' },
    { key: 'c', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: '12:34' },
    { key: 'd', parentKey: 'root', tag: 'span', style: { fontSize: '24px' }, text: '12:34' },
    { key: 'e', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: '9:99' },
    { key: 'f', parentKey: 'root', tag: 'span', style: { fontSize: '16px', lineHeight: '30px' }, text: '12:34' },
  ];
  const model = buildLayoutModel(nodes, { viewport: { width: 300, height: 200, dpr: 1 }, textProvider: provider });
  const afterBuild = calls.length;
  const descriptor = modelToMountDescriptor(model, provider);
  // describe must not re-shape anything the build already shaped.
  assert.equal(calls.length, afterBuild, 'modelToMountDescriptor must reuse the mount memo, not re-shape');
  // distinct shapes: (12:34,16) (12:34,24) (9:99,16) (12:34,16,lh30) = 4
  assert.equal(afterBuild, 4, `expected 4 distinct shapes, got ${afterBuild}: ${JSON.stringify(calls)}`);

  const byKey = new Map(descriptor.nodes.map((n) => [n.key, n]));
  // a/b/c share one bundle object (memo) with identical advances.
  assert.equal(byKey.get('a').textBundle, byKey.get('b').textBundle);
  assert.equal(byKey.get('b').textBundle, byKey.get('c').textBundle);
  // synthetic base table at fontSizePx=20 scaled to 16px: digits 12*0.8=9.6, colon 6*0.8=4.8.
  assert.deepEqual(byKey.get('a').textBundle.inline[0].advances, [9.6, 9.6, 4.8, 9.6, 9.6].map((v) => Math.fround(v)) /* '12:34' = 5 code points */);
  assert.deepEqual(byKey.get('d').textBundle.inline[0].advances, byKey.get('d').textBundle.inline[0].advances);
  assert.notEqual(byKey.get('d').textBundle.inline[0].advances, byKey.get('a').textBundle.inline[0].advances);
  // fontSize 24 scales advances by 24/20 vs the synthetic base table.
  const adv24 = byKey.get('d').textBundle.inline[0].advances;
  assert.ok(Math.abs(adv24[0] - 14.4) < 1e-4, `fontSize 24 advance expected ~14.4, got ${adv24[0]}`);
});

test('M320: memo never merges different letterSpacing and never caches explicit bundles', () => {
  const { provider, calls } = countingProvider();
  const explicit = provider.textBundle('explicit', { fontSize: 16 });
  calls.length = 0;
  const nodes = [
    { key: 'root', tag: 'div', style: { width: '300px', height: '200px' } },
    { key: 'a', parentKey: 'root', tag: 'span', style: { fontSize: '16px', letterSpacing: '2px' }, text: 'ab' },
    { key: 'b', parentKey: 'root', tag: 'span', style: { fontSize: '16px', letterSpacing: '5px' }, text: 'ab' },
    { key: 'c', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, textBundle: explicit },
    { key: 'd', parentKey: 'root', tag: 'span', style: { fontSize: '16px' }, text: 'ab', advances: [1, 1] },
  ];
  const model = buildLayoutModel(nodes, { viewport: { width: 300, height: 200, dpr: 1 }, textProvider: provider });
  const descriptor = modelToMountDescriptor(model, provider);
  // only a (ls=2) and b (ls=5) shape through the provider; c is explicit, d has advances.
  assert.equal(calls.length, 2, `expected 2 provider shapes, got ${calls.length}: ${JSON.stringify(calls)}`);
  const byKey = new Map(descriptor.nodes.map((n) => [n.key, n]));
  assert.equal(byKey.get('c').textBundle, explicit, 'explicit bundle must pass through untouched');
  assert.notEqual(byKey.get('a').textBundle, byKey.get('b').textBundle, 'different letterSpacing must not merge');
  assert.equal(byKey.get('a').textBundle.inline[0].advances[0] - byKey.get('b').textBundle.inline[0].advances[0], -3);
});
