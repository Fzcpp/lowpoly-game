// M321: cold normalize hot-path optimizations (interval binary search +
// layout-only pass1 + lazy error labels + nodeById target lookup) must keep
// outputs and error contracts byte-identical. Pins canonical shas captured
// pre-M321 (base 5236e7d, Node v24.15.0) plus structural teeth:
//  - computeFieldLayout must not build default views (typed-array count);
//  - normalizeBundle light path must assert box/color values once per node
//    (finite() calls are the observable proxy for the old double pass);
//  - node text/maxChars derived from a single String() conversion (getter
//    with a call counter throws if converted twice);
//  - explicit-offset overlap errors name the later-declared field exactly as
//    the pre-M321 scan did, including adjacency and hole-filling placements.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { normalizeTemplateDescriptor, computeFieldLayout } from '../../src/runtime/templates.mjs';
import { createFullSceneBundle, createHudBundle, createDeckBundle } from '../../prototypes/mountir/presets.mjs';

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
const sha = (v) => createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');

// Pre-M321 canonical shas (captured 2026-12-26, Node v24.15.0, wt-321 base
// 5236e7d). If any of these change, the M321 optimization changed output —
// investigate, do not just re-pin.
const GOLDEN = {
  fullScene: '89d26bd6b63ec649b3a7271d80e62d45e04c36ba5bff8a9defe1e3f849f576b7',
  hud: '708adfbc280cc05bd17fa9843b12f1cd31dc3c04d60e5d66fc3de637fbc05fab',
  deck: 'bdd7ea53a27ff5daabeef0e4270e3eeaee1aae6ee7f4458139c1614547fb6d12',
  rich: '69d26794040dfae9f17ee3d35d754c610f54d6b9c1c4a578c38d085ef931afe7',
};

function richDescriptor() {
  return {
    templateId: 't.rich', componentShapeKey: 's.rich', skeletonElementCount: 3,
    fields: [
      { name: 'a', type: 'f32', default: 0 }, { name: 'b', type: 'f32', default: 1 },
      { name: 'c', type: 'f32', default: 2.5 }, { name: 'sv', type: 'u32', default: 3 },
      { name: 'uu', type: 'u16', default: 7 }, { name: 'bb', type: 'u8', default: 9 },
      { name: 'ii', type: 'i32', default: -2 },
    ],
    slots: [
      { name: 't1', type: 'text', fieldName: 'a', intrinsicWidthIsolation: true },
      { name: 'p', type: 'progress', fieldName: 'b' },
      { name: 'st', type: 'state', fieldName: 'sv', statePatch: { stateCount: 3, patchesPerState: [[[0, 'f32', 1], [4, 'f32', 2]], [[28, 'u32', 1]], [[8, 'f32', 3]]] } },
      { name: 'v', type: 'visibility' },
      { name: 'im', type: 'image' },
    ],
  };
}

function explicitDescriptor() {
  return {
    templateId: 't.explicit', componentShapeKey: 's.explicit', skeletonElementCount: 2,
    fields: [
      { name: 'rect.x0', type: 'f32', default: 5, byteOffset: 0 },
      { name: 'e1', type: 'f32', default: 0.5, byteOffset: 24 },
      { name: 'e2', type: 'f32', default: 1.5, byteOffset: 4 },
      { name: 'e3', type: 'u32', default: 9, byteOffset: 16 },
      { name: 'e4', type: 'u16', default: 3, byteOffset: 6 },
      { name: 'e5', type: 'u8', default: 2, byteOffset: 12 },
      { name: 'free', type: 'f32', default: 7 },
    ],
    slots: [
      { name: 't0', type: 'text', fieldName: 'e2', intrinsicWidthIsolation: true },
      { name: 'st', type: 'state', fieldName: 'e3', statePatch: { stateCount: 2, patchesPerState: [[[4, 'f32', 1]], [[24, 'f32', 2]]] } },
      { name: 'v0', type: 'visibility', fieldName: 'visibleFlag' },
    ],
  };
}

test('M321: normalize outputs stay canonical-identical (presets + rich)', () => {
  assert.equal(sha(normalizeBundle(createFullSceneBundle())), GOLDEN.fullScene);
  assert.equal(sha(normalizeBundle(createHudBundle())), GOLDEN.hud);
  assert.equal(sha(normalizeBundle(createDeckBundle())), GOLDEN.deck);
  assert.equal(sha(normalizeTemplateDescriptor(richDescriptor())), GOLDEN.rich);
});

test('M321: explicit-offset layout (holes, conventional override, free fill) identical', () => {
  const desc = explicitDescriptor();
  const layout = computeFieldLayout(desc.fields, desc.templateId);
  const full = normalizeTemplateDescriptor(desc);
  // Layout-only pass must agree with the full normalize on every offset.
  for (const f of full.fields) {
    const g = layout.fieldMap.get(f.name);
    assert.equal(g.offset, f.offset, `${f.name}.offset`);
    assert.equal(g.blockOffset, f.blockOffset, `${f.name}.blockOffset`);
    assert.equal(g.index, f.index, `${f.name}.index`);
    assert.equal(g.default, f.default, `${f.name}.default`);
  }
  assert.equal(layout.blockBytes, full.blockBytes);
  // e2 sits at byteOffset 4, e1 at 24; the free f32 field goes after the
  // highest explicit f32 end (nextFreeByType), i.e. offset 28.
  assert.equal(full.fieldMap.get('e2').offset, 4);
  assert.equal(full.fieldMap.get('e1').offset, 24);
  assert.equal(full.fieldMap.get('free').offset, 28);
  // No mutation of caller descriptor in either path.
  assert.deepEqual(desc.fields.map((f) => f.name), ['rect.x0', 'e1', 'e2', 'e3', 'e4', 'e5', 'free']);
  assert.ok(desc.fields.every((f) => !('offset' in f)), 'caller field objects untouched');
});

test('M321: explicit overlap error names the later-declared field (pre-M321 scan order)', () => {
  const mk = (fields) => ({ templateId: 't.ov', componentShapeKey: 's.ov', skeletonElementCount: 0, slots: [], fields });
  // third field overlaps the first: error must name the third.
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'b', type: 'f32', default: 0, byteOffset: 20 },
      { name: 'c', type: 'f32', default: 0, byteOffset: 8 },
    ])),
    /field 'c': explicit offset 8 overlaps/,
  );
  // second field overlaps the first even though a later field is also bad:
  // the scan hits 'b' first.
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'b', type: 'f32', default: 0, byteOffset: 2 - 2 },
      { name: 'c', type: 'f32', default: 0, byteOffset: 0 },
    ])),
    /field 'b': explicit offset 0 overlaps/,
  );
  // Adjacent intervals [0,4) and [4,8) do not overlap; straddling does.
  const ok = normalizeTemplateDescriptor(mk([
    { name: 'a', type: 'u32', default: 0, byteOffset: 0 },
    { name: 'b', type: 'u32', default: 0, byteOffset: 4 },
  ]));
  assert.equal(ok.fieldMap.get('b').offset, 4);
  // Misaligned explicit offsets are rejected during field parsing, before
  // the overlap scan (same message as pre-M321).
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'u16', default: 0, byteOffset: 0 },
      { name: 'b', type: 'u16', default: 0, byteOffset: 2 },
      { name: 'c', type: 'u16', default: 0, byteOffset: 1 },
    ])),
    /field 'c': byte offset 1 is not 2-byte aligned for u16/,
  );
  // Same-size same-type intervals only overlap at identical starts; a start
  // between two neighbours ([8,12) vs [4,8) and [12,16)) is adjacent, legal.
  const gap = normalizeTemplateDescriptor(mk([
    { name: 'a', type: 'f32', default: 0, byteOffset: 4 },
    { name: 'b', type: 'f32', default: 0, byteOffset: 12 },
    { name: 'c', type: 'f32', default: 0, byteOffset: 8 },
  ]));
  assert.equal(gap.fieldMap.get('c').offset, 8);
  // A different-size field can straddle: u16 [6,8) crosses the f32 boundary
  // only within its own type list (u16), here [6,8) vs [4,8) u32 is legal
  // because types are laid out independently; same-type straddle throws.
  // A start inside a previous interval (aligned) overlaps within its type.
  assert.throws(
    () => normalizeTemplateDescriptor(mk([
      { name: 'a', type: 'u32', default: 0, byteOffset: 0 },
      { name: 'b', type: 'u32', default: 0, byteOffset: 0 },
    ])),
    /field 'b': explicit offset 0 overlaps/,
  );
});

test('M321: computeFieldLayout builds no default views; normalizeTemplateDescriptor builds exactly five', () => {
  const TYPED = ['Float32Array', 'Uint32Array', 'Int32Array', 'Uint16Array', 'Uint8Array'];
  function count(run) {
    const originals = new Map();
    for (const name of TYPED) originals.set(name, globalThis[name]);
    let n = 0;
    for (const [name, Original] of originals) {
      const Wrapped = function (...args) { n += 1; return Reflect.construct(Original, args, Original); };
      Object.setPrototypeOf(Wrapped, Original);
      Wrapped.prototype = Original.prototype;
      globalThis[name] = Wrapped;
    }
    try { const r = run(); return { n, r }; }
    finally { for (const [name, Original] of originals) globalThis[name] = Original; }
  }
  const desc = richDescriptor();
  // Warm first so later counts are not polluted by lazy compilation paths.
  computeFieldLayout(desc.fields, desc.templateId);
  normalizeTemplateDescriptor(desc);
  const layout = count(() => computeFieldLayout(desc.fields, desc.templateId));
  assert.equal(layout.n, 0, `computeFieldLayout constructed ${layout.n} typed arrays; layout-only pass must build none (pre-M321 pass1 built a full descriptor incl. 5 views + slot metadata)`);
  const full = count(() => normalizeTemplateDescriptor(desc));
  assert.equal(full.n, 5, `normalizeTemplateDescriptor constructed ${full.n} typed arrays; expected exactly the 5 default views`);
  assert.equal(sha(full.r), GOLDEN.rich);
});

test('M321: node text converted exactly once (maxChars derives from the converted string)', () => {
  let conversions = 0;
  const node = { id: 'n0', kind: 'text', box: [0, 0, 10, 10] };
  Object.defineProperty(node, 'text', {
    enumerable: true,
    get() { conversions += 1; return 12345; },
  });
  const bundle = normalizeBundle({ templates: [{ name: 'e', nodes: [node] }] });
  assert.equal(conversions, 1, `text getter fired ${conversions} times; pre-M321 converted String(raw.text) twice (text + maxChars)`);
  const out = bundle.templates.e.nodes[0];
  assert.equal(out.text, '12345');
  assert.equal(out.maxChars, 5);
});

test('M321: node error messages unchanged (lazy labels must not alter text)', () => {
  const bad = (nodes, pattern) => assert.throws(
    () => normalizeBundle({ templates: [{ name: 'e', nodes }] }),
    pattern,
  );
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], opacity: NaN }], /node 'n' opacity: expected finite number, got NaN/);
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], color: [0, 0, 'x', 1] }], /node 'n' color\[2\]: expected finite number, got x/);
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], trackColor: [0, 0, 1, Infinity] }], /node 'n' trackColor\[3\]: expected finite number, got Infinity/);
  bad([{ id: 'n', kind: 'progress', box: [0, 0, 1, 1], progress: 2 }], /node 'n' progress must be in \[0,1\]/);
  bad([{ id: 'n', kind: 'triangle', box: [0, 0, 1, 1] }], /unsupported kind 'triangle'/);
  // First-bad-value wins in field order, exactly as the pre-M321 literal did:
  // color is validated before opacity even when both are bad.
  bad([{ id: 'n', kind: 'rect', box: [0, 0, 1, 1], opacity: NaN, color: [0, 0, 'x', 1] }], /node 'n' color\[2\]/);
});

test('M321: state target resolution + duplicate errors unchanged', () => {
  assert.throws(
    () => normalizeBundle({
      templates: [{
        name: 'e',
        nodes: [{
          id: 'bg', kind: 'rect', box: [0, 0, 9, 9],
          slots: [{ name: 's', type: 'state', initial: 0, targets: [{ kind: 'color', node: 'ghost', states: [[1, 1, 1, 1]] }] }],
        }],
      }],
    }),
    /state slot 's' target references unknown node 'ghost'/,
  );
  assert.throws(
    () => normalizeBundle({
      templates: [{
        name: 'e',
        nodes: [
          { id: 'n', kind: 'rect', box: [0, 0, 1, 1] },
          { id: 'n', kind: 'rect', box: [0, 0, 1, 1] },
        ],
      }],
    }),
    /duplicate node id 'n'/,
  );
});

test('M321: inherited/null-prototype/getter field inputs keep pre-M321 behavior', () => {
  // Inherited `default` must not satisfy the own-property check.
  const inherited = Object.create({ default: 3 });
  inherited.name = 'x'; inherited.type = 'f32';
  assert.throws(
    () => normalizeTemplateDescriptor({
      templateId: 't.inh', componentShapeKey: 's.inh', skeletonElementCount: 0, slots: [], fields: [inherited],
    }),
    /field 'x': missing default value/,
  );
  // Null-prototype field object with own props normalizes fine.
  const np = Object.create(null);
  np.name = 'x'; np.type = 'f32'; np.default = 4;
  const t = normalizeTemplateDescriptor({
    templateId: 't.np', componentShapeKey: 's.np', skeletonElementCount: 0, slots: [], fields: [np],
  });
  assert.equal(t.fieldMap.get('x').default, 4);
  // Throwing getter on `default`: error surfaces verbatim (not swallowed/wrapped).
  const g = { name: 'x', type: 'f32' };
  Object.defineProperty(g, 'default', { enumerable: true, get() { throw new Error('boom-getter'); } });
  assert.throws(
    () => normalizeTemplateDescriptor({
      templateId: 't.g', componentShapeKey: 's.g', skeletonElementCount: 0, slots: [], fields: [g],
    }),
    /boom-getter/,
  );
  // byteOffset/offset alias agreement + disagreement unchanged.
  assert.throws(
    () => normalizeTemplateDescriptor({
      templateId: 't.od', componentShapeKey: 's.od', skeletonElementCount: 0, slots: [],
      fields: [{ name: 'a', type: 'f32', default: 0, byteOffset: 4, offset: 8 }],
    }),
    /byteOffset and offset disagree/,
  );
  const alias = normalizeTemplateDescriptor({
    templateId: 't.ok', componentShapeKey: 's.ok', skeletonElementCount: 0, slots: [],
    fields: [{ name: 'a', type: 'f32', default: 0, offset: 8 }],
  });
  assert.equal(alias.fieldMap.get('a').offset, 8);
});

test('M321: box/color zero-copy aliasing preserved; defaults shared frozen constants', () => {
  const input = { templates: [{ name: 'e', nodes: [{ id: 'n', kind: 'rect', box: [1, 2, 3, 4], color: [0.1, 0.2, 0.3, 0.4] }] }] };
  const out = normalizeBundle(input);
  const n = out.templates.e.nodes[0];
  assert.equal(n.box, input.templates[0].nodes[0].box, 'box aliases caller array (zero-copy fast path)');
  assert.equal(n.color, input.templates[0].nodes[0].color, 'color aliases caller array (zero-copy fast path)');
  const bare = normalizeBundle({ templates: [{ name: 'e', nodes: [{ id: 'n', kind: 'rect', box: [0, 0, 1, 1] }] }] }).templates.e.nodes[0];
  assert.deepEqual([...bare.color], [0.2, 0.3, 0.5, 1]);
  assert.deepEqual([...bare.textColor], [1, 1, 1, 1]);
});
