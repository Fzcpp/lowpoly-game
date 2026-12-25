// M279: glyph-atlas bake cost — equivalence with the pre-optimization bake and
// honest counting teeth (context setup once, no-op bakes free, in-batch dedupe,
// per-glyph measureText accounting unchanged). Pure Node fake-DOM; the browser
// cold-font measureText cost itself is NOT re-measured here (see mission notes).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_FONT,
  ATLAS_FONT_SIZE,
  ATLAS_GLYPH_COUNT,
  bakeGlyphsIntoAtlas,
  emptyGlyphAtlasBuildSegments,
  glyphCellOrigin,
  glyphSlotIndex,
} from '../../prototypes/mountir/text-atlas.mjs';

// Fake 2D context recording every observable call; font-like state setters are counted
// so a regression to "configure on every bake" fails loudly. measureText width is a
// deterministic function of the character, independent of call order.
function makeRecordingCtx(widthFor) {
  const calls = { measureText: [], fillText: [] };
  const state = { fontSets: 0, fillStyleSets: 0, baselineSets: 0, alignSets: 0 };
  const ctx = {
    calls,
    state,
    _font: '',
    _fillStyle: '',
    _textBaseline: '',
    _textAlign: '',
    get font() { return this._font; },
    set font(v) { state.fontSets += 1; this._font = v; },
    get fillStyle() { return this._fillStyle; },
    set fillStyle(v) { state.fillStyleSets += 1; this._fillStyle = v; },
    get textBaseline() { return this._textBaseline; },
    set textBaseline(v) { state.baselineSets += 1; this._textBaseline = v; },
    get textAlign() { return this._textAlign; },
    set textAlign(v) { state.alignSets += 1; this._textAlign = v; },
    measureText(ch) {
      calls.measureText.push(ch);
      return { width: widthFor(ch) };
    },
    fillText(ch, x, y) {
      calls.fillText.push({ ch, x, y });
    },
  };
  return ctx;
}

function createMetrics(withBakedSlots = true) {
  const m = {
    advances: new Float64Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: 'm279-test-recording-ctx',
  };
  if (withBakedSlots) m.bakedSlots = new Uint8Array(ATLAS_GLYPH_COUNT);
  return m;
}

const widthFor = (ch) => 7 + (ch.charCodeAt(0) % 5);

test('M279 bake equivalence: subset, order and split batches land byte-identical advances and fill positions to one full bake', () => {
  const codes = [...new Set('2:00A 9Zz/')].map((c) => c.charCodeAt(0));
  // One-shot bake
  const oneCtx = makeRecordingCtx(widthFor);
  const oneMetrics = createMetrics();
  const one = bakeGlyphsIntoAtlas(oneCtx, oneMetrics, codes);
  assert.equal(one.measureTextCalls, codes.length);
  // Split into three batches on the same metrics table
  const splitCtx = makeRecordingCtx(widthFor);
  const splitMetrics = createMetrics();
  const split = [];
  for (const part of [codes.slice(0, 3), codes.slice(3, 6), codes.slice(6)]) {
    split.push(bakeGlyphsIntoAtlas(splitCtx, splitMetrics, part));
  }
  assert.equal(split.reduce((n, r) => n + r.measureTextCalls, 0), codes.length, 'split batches measure each glyph once');
  assert.deepEqual([...splitMetrics.advances], [...oneMetrics.advances], 'advances identical across batch splits');
  assert.deepEqual(splitMetrics.bakedSlots, oneMetrics.bakedSlots, 'baked slots identical across batch splits');
  const oneFill = new Map(oneCtx.calls.fillText.map((c) => [c.ch, c]));
  assert.equal(splitCtx.calls.fillText.length, oneCtx.calls.fillText.length);
  for (const call of splitCtx.calls.fillText) {
    const ref = oneFill.get(call.ch);
    assert.ok(ref, `one-shot bake must contain '${call.ch}'`);
    assert.equal(call.x, ref.x, `fillText x for '${call.ch}' identical`);
    assert.equal(call.y, ref.y, `fillText y for '${call.ch}' identical`);
    const slot = glyphSlotIndex(call.ch.charCodeAt(0));
    const origin = glyphCellOrigin(slot);
    assert.equal(call.x, origin.x + ATLAS_CELL_W / 2);
    assert.equal(call.y, origin.y + ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35);
  }
  // Reversed order: same table, same fills (order-independent slots).
  const revCtx = makeRecordingCtx(widthFor);
  const revMetrics = createMetrics();
  bakeGlyphsIntoAtlas(revCtx, revMetrics, [...codes].reverse());
  assert.deepEqual([...revMetrics.advances], [...oneMetrics.advances], 'advances identical under reversed bake order');
  const revFill = new Map(revCtx.calls.fillText.map((c) => [c.ch, c]));
  for (const call of oneCtx.calls.fillText) {
    assert.equal(revFill.get(call.ch).x, call.x);
    assert.equal(revFill.get(call.ch).y, call.y);
  }
});

test('M279 context setup runs at most once per context and re-applies when the state was disturbed', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  bakeGlyphsIntoAtlas(ctx, m, [0x41]);
  assert.equal(ctx.state.fontSets, 1, 'first bake configures font once');
  bakeGlyphsIntoAtlas(ctx, m, [0x42, 0x43]);
  bakeGlyphsIntoAtlas(ctx, m, [0x44]);
  assert.equal(ctx.state.fontSets, 1, 'unchanged ctx state: font is not re-set on later bakes');
  assert.equal(ctx.font, ATLAS_FONT);
  // Disturb the context the way unrelated drawing would; next bake must re-configure,
  // otherwise advances/pixels would silently come from the wrong font.
  ctx.font = '12px sans-serif';
  ctx.fillStyle = '#000000';
  const before = ctx.state.fontSets;
  bakeGlyphsIntoAtlas(ctx, m, [0x45]);
  assert.equal(ctx.state.fontSets, before + 1, 'disturbed font state is re-configured exactly once');
  assert.equal(ctx.font, ATLAS_FONT);
  assert.equal(ctx.fillStyle, '#ffffff');
  bakeGlyphsIntoAtlas(ctx, m, [0x46]);
  assert.equal(ctx.state.fontSets, before + 1, 'state clean again: no further font sets');
  // A different context is configured independently.
  const other = makeRecordingCtx(widthFor);
  bakeGlyphsIntoAtlas(other, createMetrics(), [0x41]);
  assert.equal(other.state.fontSets, 1);
  assert.equal(other.font, ATLAS_FONT);
});

test('M279 no-op bake (all already baked / all out of range / empty input) touches no context state and measures nothing', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x42]);
  const snap = { ...ctx.state, measure: ctx.calls.measureText.length, fill: ctx.calls.fillText.length };
  const r1 = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x42, 0x41]);
  assert.equal(r1.measureTextCalls, 0);
  assert.deepEqual(r1.bakedSlots, []);
  const r2 = bakeGlyphsIntoAtlas(ctx, m, [0x00, 0x1f, 0x7f, 0x4e2d]);
  assert.equal(r2.measureTextCalls, 0);
  const r3 = bakeGlyphsIntoAtlas(ctx, m, []);
  assert.equal(r3.measureTextCalls, 0);
  assert.deepEqual({ ...ctx.state }, { fontSets: snap.fontSets, fillStyleSets: snap.fillStyleSets, baselineSets: snap.baselineSets, alignSets: snap.alignSets }, 'no-op bakes must not reset context state');
  assert.equal(ctx.calls.measureText.length, snap.measure, 'no measureText on no-op bakes');
  assert.equal(ctx.calls.fillText.length, snap.fill, 'no fillText on no-op bakes');
  assert.equal(m.measureTextCallsAtBuild, 2, 'build counter unchanged by no-op bakes');
  // No-op with a segments record: explicit zeros, no NaN/undefined.
  const seg = emptyGlyphAtlasBuildSegments();
  const r4 = bakeGlyphsIntoAtlas(ctx, m, [0x41], seg);
  assert.equal(r4.measureTextCalls, 0);
  assert.equal(seg.glyphCount, 0);
  assert.equal(seg.bakeMs, 0);
  assert.equal(seg.measureTextMs, 0);
  assert.equal(seg.fillTextMs, 0);
});

test('M279 in-batch repeats measure/fill exactly once — with and without a bakedSlots table', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  const r = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x41, 0x41, 0x42, 0x42, 0x20, 0x20]);
  assert.equal(r.measureTextCalls, 3, 'distinct glyphs measured once each');
  assert.equal(ctx.calls.measureText.length, 3);
  assert.equal(ctx.calls.fillText.length, 3, 'distinct glyphs filled once each (no overdraw)');
  assert.deepEqual([...r.bakedSlots].sort((a, b) => a - b), [0x20, 0x41, 0x42].map((c) => glyphSlotIndex(c)).sort((a, b) => a - b));
  assert.equal(m.measureTextCallsAtBuild, 3);
  // Pre-M262 metrics shape without bakedSlots: repeats must still not re-measure
  // (the in-batch seen set carries the accounting the table used to).
  const bareCtx = makeRecordingCtx(widthFor);
  const bare = createMetrics(false);
  const rb = bakeGlyphsIntoAtlas(bareCtx, bare, [0x41, 0x41, 0x42]);
  assert.equal(rb.measureTextCalls, 2, 'no bakedSlots table: repeats still measured once');
  assert.equal(bareCtx.calls.fillText.length, 2);
  assert.equal(bare.measureTextCallsAtBuild, 2);
  assert.equal(bare.advances[glyphSlotIndex(0x41)], widthFor('A'));
  assert.equal(bare.advances[glyphSlotIndex(0x42)], widthFor('B'));
});

test('M279 honest accounting: build counter accumulates only real measures; segments stay finite and hierarchical', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  const seg = emptyGlyphAtlasBuildSegments();
  const r = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x42, 0x20], seg);
  assert.equal(r.measureTextCalls, 3);
  assert.equal(m.measureTextCallsAtBuild, 3);
  assert.equal(seg.glyphCount, 3);
  for (const k of ['bakeMs', 'measureTextMs', 'fillTextMs']) {
    assert.ok(typeof seg[k] === 'number' && Number.isFinite(seg[k]) && seg[k] >= 0, `${k} finite >= 0 (got ${seg[k]})`);
  }
  assert.ok(seg.measureTextMs + seg.fillTextMs <= seg.bakeMs + 1, `measure+fill (${seg.measureTextMs + seg.fillTextMs}) <= bake (${seg.bakeMs}) + jitter`);
  assert.equal(r.bakeMs, seg.bakeMs);
  assert.equal(r.measureTextMs, seg.measureTextMs);
  assert.equal(r.fillTextMs, seg.fillTextMs);
  // Second bake: only the new glyph counts, counter is cumulative and truthful.
  const seg2 = emptyGlyphAtlasBuildSegments();
  const r2 = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x43], seg2);
  assert.equal(r2.measureTextCalls, 1);
  assert.equal(m.measureTextCallsAtBuild, 4);
  assert.equal(seg2.glyphCount, 1);
  // Without segmentsOut: no perfNow dependency — a throwing performance.now must not
  // break a plain bake (timers are measurement-only, never load-bearing).
  const origNow = performance.now.bind(performance);
  let nowCalls = 0;
  performance.now = () => { nowCalls += 1; throw new Error('perfNow disabled by M279 test'); };
  try {
    const m3 = createMetrics();
    const r3 = bakeGlyphsIntoAtlas(ctx, m3, [0x44]);
    assert.equal(r3.measureTextCalls, 1, 'bake without segments must not read the clock');
    assert.equal(r3.bakeMs, 0);
  } finally {
    performance.now = origNow;
  }
  assert.equal(nowCalls, 0, 'no performance.now() calls when no segments record is requested');
});

test('M279 source teeth: bake never reads pixels back and never batch-measures (per-glyph measureText is the disclosed contract)', () => {
  // Source-level guards mirroring the M270 discipline for neighbouring invariants:
  // the bake path must not gain a getImageData readback, and must keep the one
  // measureText per baked glyph that the M262 accounting (and every disclosure
  // field) is built on.
  const url = new URL('../../prototypes/mountir/text-atlas.mjs', import.meta.url);
  return import('node:fs').then(({ readFileSync }) => {
    const src = readFileSync(url, 'utf8').replace(/\r\n?/g, '\n');
    assert.ok(!/\.getImageData\s*\(/.test(src), 'text-atlas.mjs must contain no .getImageData( call');
    const measureCalls = (src.match(/ctx\.measureText\s*\(/g) || []).length;
    assert.equal(measureCalls, 1, 'exactly one ctx.measureText call site (per baked glyph); batch measuring would break advance honesty');
    assert.equal((src.match(/configureAtlasContext\s*\(/g) || []).length, 2, 'configureAtlasContext defined once and called once (guarded)');
  });
});
