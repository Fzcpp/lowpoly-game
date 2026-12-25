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
  // Retry up to 3 interleaved trials and keep the best ratio: the light
  // denominator (~0.02ms) is single-timer-tick noisy, so one trial can spike
  // to ~14-17 even on the fast path, while the pre-M272 path sits at ~20 on
  // every trial (verified: 19.9/20.9/21.3). Best-of-3 < 16 is the tooth;
  // a regression to the scratch round-trip fails all three trials.
  // Absolute warm times drift with host load (pre-M272 heavy median measured
  // 0.43-0.90ms across runs; post-M272 0.21-0.35ms), so a fixed ms bound
  // cannot separate them reliably. The structural ratio does: the heavy
  // descriptor's compileStatePatch batches used to round-trip through
  // applySlotOps twice per batch plus per-slot scratch allocation, inflating
  // heavy/light to ~20; the fast path keeps it at ~10.
  // Measured 2026-12-25 (Node v24.15.0, this host, fresh processes,
  // interleaved warm medians): pre-M272 ratio 19.9-20.9; post-M272
  // 10.0-14.0 (the light denominator is ~0.02ms, so timer noise widens the
  // post band upward). Threshold 16 sits below every pre-M272 trial and
  // above every post-M272 trial observed; interleaving keeps load spikes
  // common-mode. (One post-M272 trial hit 14.03, hence no tighter bound.)
  for (let i = 0; i < 5; i += 1) {
    normalizeTemplateDescriptor(heavyDescriptor());
    normalizeTemplateDescriptor(lightDescriptor());
  }
  const medianOf = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  let bestRatio = Infinity;
  let bestHeavy = Infinity;
  let bestLight = Infinity;
  for (let trial = 0; trial < 3; trial += 1) {
    const heavies = [];
    const lights = [];
    for (let i = 0; i < 21; i += 1) {
      let t0 = performance.now();
      normalizeTemplateDescriptor(lightDescriptor());
      lights.push(performance.now() - t0);
      t0 = performance.now();
      normalizeTemplateDescriptor(heavyDescriptor());
      heavies.push(performance.now() - t0);
    }
    const heavyMed = medianOf(heavies);
    const lightMed = medianOf(lights);
    const ratio = heavyMed / lightMed;
    if (ratio < bestRatio) { bestRatio = ratio; bestHeavy = heavyMed; bestLight = lightMed; }
    if (bestRatio < 16) break;
  }
  assert.ok(bestRatio < 16,
    `heavy/light best-of-3 warm-median ratio=${bestRatio.toFixed(2)} (heavy=${bestHeavy.toFixed(3)}ms light=${bestLight.toFixed(3)}ms) must stay < 16; pre-M272 measures ~20 on every trial`);
  assert.ok(bestHeavy < 0.65,
    `heavy normalize median=${bestHeavy.toFixed(3)}ms must stay < 0.65ms generous guard`);
});
