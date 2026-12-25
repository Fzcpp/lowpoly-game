// M272: normalizeTemplateDescriptor fast-path dedup (scratch round-trip
// removed, dead scratch allocation dropped, field-layout Maps replaced by
// plain objects, input copy dropped) must keep outputs and error contracts
// byte-identical. Pins canonical shas captured pre-M272 (wt-272 base
// 655051a, Node v24.15.0) and a state-heavy timing tooth whose bound the
// pre-M272 scratch-validated path cannot meet on this host.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { normalizeTemplateDescriptor } from '../../src/runtime/templates.mjs';

// Pre-M272 canonical sha for richDescriptor() below.
const GOLDEN_RICH = '69d26794040dfae9f17ee3d35d754c610f54d6b9c1c4a578c38d085ef931afe7';

function canon(value, seen = new Set()) {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Map) return { __map: [...value.entries()].map(([k, v]) => [k, canon(v, seen)]) };
  if (value instanceof Set) return { __set: [...value].sort() };
  if (ArrayBuffer.isView(value)) return { __tv: value.constructor.name, arr: Array.from(value) };
  if (Array.isArray(value)) return value.map((x) => canon(x, seen));
  if (seen.has(value)) return '__cycle__';
  seen.add(value);
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = canon(value[k], seen);
  seen.delete(value);
  return out;
}
function sha(value) {
  return createHash('sha256').update(JSON.stringify(canon(value))).digest('hex');
}

function richDescriptor() {
  return {
    templateId: 't.rich',
    componentShapeKey: 's.rich',
    skeletonElementCount: 3,
    fields: [
      { name: 'a', type: 'f32', default: 0 },
      { name: 'b', type: 'f32', default: 1 },
      { name: 'c', type: 'f32', default: 2.5 },
      { name: 'sv', type: 'u32', default: 3 },
      { name: 'uu', type: 'u16', default: 7 },
      { name: 'bb', type: 'u8', default: 9 },
      { name: 'ii', type: 'i32', default: -2 },
    ],
    slots: [
      { name: 't1', type: 'text', fieldName: 'a', intrinsicWidthIsolation: true },
      { name: 'p', type: 'progress', fieldName: 'b' },
      {
        name: 'st', type: 'state', fieldName: 'sv',
        statePatch: { stateCount: 3, patchesPerState: [[[0, 'f32', 1], [4, 'f32', 2]], [[28, 'u32', 1]], [[8, 'f32', 3]]] },
      },
      { name: 'v', type: 'visibility' },
      { name: 'im', type: 'image' },
    ],
  };
}

// State-heavy descriptor: 8 state slots x 4 states x 7 entries exercises the
// compileStatePatch batch validation that used to round-trip through
// applySlotOps + scratch views. sv blockOffsets are probed from a baseline
// normalize so the patch offsets stay correct regardless of layout internals.
function heavyDescriptor() {
  const probeFields = [];
  for (let i = 0; i < 16; i += 1) probeFields.push({ name: `a${i}`, type: 'f32', default: 0 });
  for (let s = 0; s < 8; s += 1) probeFields.push({ name: `sv${s}`, type: 'u32', default: 0 });
  const probe = normalizeTemplateDescriptor({
    templateId: 't.probe', componentShapeKey: 's.probe', skeletonElementCount: 0,
    fields: probeFields, slots: [],
  });
  const fields = [];
  for (let i = 0; i < 16; i += 1) fields.push({ name: `a${i}`, type: 'f32', default: i * 0.5 });
  const slots = [];
  for (let s = 0; s < 8; s += 1) {
    fields.push({ name: `sv${s}`, type: 'u32', default: 0 });
    const patchesPerState = [];
    for (let st = 0; st < 4; st += 1) {
      const entries = [];
      for (let e = 0; e < 6; e += 1) entries.push([e * 4, 'f32', st + e * 0.25]);
      entries.push([probe.fieldMap.get(`sv${s}`).blockOffset, 'u32', st]);
      patchesPerState.push(entries);
    }
    slots.push({ name: `st${s}`, type: 'state', fieldName: `sv${s}`, statePatch: { stateCount: 4, patchesPerState } });
  }
  slots.push({ name: 't0', type: 'text', fieldName: 'a0', intrinsicWidthIsolation: true });
  slots.push({ name: 'p0', type: 'progress', fieldName: 'a1' });
  slots.push({ name: 'v0', type: 'visibility' });
  return { templateId: 't.heavy', componentShapeKey: 's.heavy', skeletonElementCount: 4, fields, slots };
}

test('M272: normalizeTemplateDescriptor output stays canonical-identical (rich + heavy)', () => {
  assert.equal(sha(normalizeTemplateDescriptor(richDescriptor())), GOLDEN_RICH);
  const heavy = normalizeTemplateDescriptor(heavyDescriptor());
  assert.equal(heavy.templateId, 't.heavy');
  assert.equal(heavy.slotMap.get('st0').statePatch.stateCount, 4);
  assert.equal(heavy.slotMap.get('st7').statePatch.patchesPerState[3].length, 7);
  // Determinism: same input shape normalizes identically twice (no shared
  // scratch state leaks between calls).
  assert.equal(sha(normalizeTemplateDescriptor(heavyDescriptor())), sha(heavy));
});

test('M272: normalizeTemplateDescriptor does not mutate caller fields/slots', () => {
  const desc = richDescriptor();
  const fieldsBefore = JSON.stringify(desc.fields);
  const slotsBefore = JSON.stringify(desc.slots);
  normalizeTemplateDescriptor(desc);
  assert.equal(JSON.stringify(desc.fields), fieldsBefore);
  assert.equal(JSON.stringify(desc.slots), slotsBefore);
});

test('M272: error contracts unchanged after fast-path dedup', () => {
  const bad = (mutate, pattern) => {
    const desc = richDescriptor();
    mutate(desc);
    assert.throws(() => normalizeTemplateDescriptor(desc), pattern);
  };
  bad((d) => { d.fields.push({ name: 'a', type: 'f32', default: 0 }); }, /duplicate field name 'a'/);
  bad((d) => { d.fields[0].type = 'f64'; }, /unsupported type 'f64'/);
  bad((d) => { d.slots.push({ name: 't1', type: 'progress', fieldName: 'b' }); }, /duplicate slot name 't1'/);
  bad((d) => { d.slots[2].statePatch.patchesPerState[0].push([999, 'f32', 1]); }, /outside instance block|no declared field/);
  bad((d) => { d.slots[2].statePatch.patchesPerState[0].push([0, 'u32', 1]); }, /does not match field 'a' of type 'f32'/);
  bad((d) => { d.slots[2].statePatch.patchesPerState[0].push([0, 'f32', NaN]); }, /must not be NaN/);
  bad((d) => { d.slots[3].fieldName = 'uu'; }, /visibility slot must reference conventional field 'visibleFlag'/);
});

function lightDescriptor() {
  return {
    templateId: 't.light',
    componentShapeKey: 's.light',
    skeletonElementCount: 1,
    fields: [
      { name: 'a', type: 'f32', default: 0 },
      { name: 'sv', type: 'u32', default: 0 },
    ],
    slots: [
      { name: 't0', type: 'text', fieldName: 'a', intrinsicWidthIsolation: true },
      { name: 'v0', type: 'visibility' },
    ],
  };
}

test('M272 (R1): state-heavy/light normalize ratio rejects scratch round-trip path', () => {
  // Methodology narrowed at takeover (2026-12-25): the original per-call
  // frontier timers were flaky around the 16 bound (observed post-M272
  // single-call median ratios 16.1-22.9 across fresh processes; pre-M272
  // 23.6-40.4) because the light denominator (~0.02ms per call) is below one
  // timer quantum. Batch timing (128 calls per sample, min-of-5) removes
  // that noise. Measured on this host with the same batch method
  // (Node v24.15.0, prebuilt descriptor objects; normalize is verified
  // below to leave its input reusable across calls): pre-M272 heavy/light
  // per-op ratio 38.5-46.6 (heavy 0.251-0.269ms/op); post-M272 24.4-26.2
  // (heavy 0.139-0.156ms/op). Threshold 34 sits below every pre-M272 batch
  // ratio and above every post-M272 batch ratio observed; a regression to
  // the applySlotOps scratch round-trip (~2x heavy) fails all samples.
  // Identical input object reused across calls (output canonical-identical)
  // is what makes prebuilt batch timing sound; the no-mutation test above
  // pins the contract for fresh objects.
  const heavyObj = heavyDescriptor();
  const heavyCanon = sha(normalizeTemplateDescriptor(heavyObj));
  assert.equal(sha(normalizeTemplateDescriptor(heavyObj)), heavyCanon);
  const lightCache = [];
  for (let i = 0; i < 8; i += 1) lightCache.push(lightDescriptor());
  const heavyCache = [];
  for (let i = 0; i < 8; i += 1) heavyCache.push(heavyDescriptor());
  // Warm both shapes (fresh + cached) so JIT tier-up is complete, then batch.
  for (let i = 0; i < 10; i += 1) {
    normalizeTemplateDescriptor(heavyCache[i % 8]);
    normalizeTemplateDescriptor(lightCache[i % 8]);
    normalizeTemplateDescriptor(heavyDescriptor());
    normalizeTemplateDescriptor(lightDescriptor());
  }
  const batchPerOp = (pick, n) => {
    const t0 = performance.now();
    for (let i = 0; i < n; i += 1) normalizeTemplateDescriptor(pick(i));
    return (performance.now() - t0) / n;
  };
  let bestRatio = Infinity;
  let bestHeavy = Infinity;
  let bestLight = Infinity;
  for (let trial = 0; trial < 5; trial += 1) {
    const lightMs = batchPerOp((i) => lightCache[i % 8], 128);
    const heavyMs = batchPerOp((i) => heavyCache[i % 8], 128);
    const ratio = heavyMs / lightMs;
    if (ratio < bestRatio) { bestRatio = ratio; bestHeavy = heavyMs; bestLight = lightMs; }
  }
  assert.ok(bestRatio < 34,
    `heavy/light best-of-5 batch ratio=${bestRatio.toFixed(2)} (heavy=${bestHeavy.toFixed(3)}ms/op light=${bestLight.toFixed(3)}ms/op) must stay < 34; pre-M272 measures 38-47 with this method`);
  // Absolute guard only: batch minima drift up ~2.5x under parallel-test host
  // load (observed 0.39-0.40ms/op in failing runs vs 0.14-0.17ms/op idle),
  // common-mode with the light denominator, so the ratio above is the tooth.
  assert.ok(bestHeavy < 0.65,
    `heavy normalize batch=${bestHeavy.toFixed(3)}ms/op must stay < 0.65ms generous guard`);
});
