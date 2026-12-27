import test from 'node:test';
import assert from 'node:assert/strict';

import * as air from '../../src/air-contracts/index.mjs';
import {
  ANIMATION_FIELDS,
  BOX_EXTRAS_FIELDS,
  GRID_STYLE_DEFAULT,
  GRID_STYLE_FIELDS,
  TEXT_STROKE_ABSENT,
  TEXT_STROKE_COLOR_FIELDS,
  TEXT_STROKE_DEFAULT,
  TEXT_STROKE_FIELDS,
  TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD,
  TRANSFORM_ORIGIN_FIELDS,
  validateAnimationRecord,
  validateBoxExtrasRecord,
  validateGridStyleRecord,
  validateTextStrokeRecord,
  validateTransformOriginRecord,
} from '../../src/air-contracts/side-records.mjs';
import { GRID_AUTO_FLOW, GRID_TRACK_KIND, TRANSFORM_ORIGIN } from '../../src/air-contracts/style-contract.mjs';

const ALL_VALIDATORS = [
  validateTextStrokeRecord,
  validateAnimationRecord,
  validateTransformOriginRecord,
  validateGridStyleRecord,
  validateBoxExtrasRecord,
];

test('side-record enums are frozen, unique and contiguous from 0', () => {
  for (const [name, en] of Object.entries({ TRANSFORM_ORIGIN, GRID_AUTO_FLOW, GRID_TRACK_KIND })) {
    assert.equal(Object.isFrozen(en), true, `${name} must be frozen`);
    const vals = Object.values(en);
    assert.equal(new Set(vals).size, vals.length, `${name} duplicate values`);
    assert.deepEqual([...vals].sort((a, b) => a - b), Array.from({ length: vals.length }, (_, i) => i), `${name} must be 0..n-1`);
  }
  assert.equal(TRANSFORM_ORIGIN.DEFAULT_CENTER, 0);
  assert.equal(GRID_TRACK_KIND.LENGTH, 0);
  assert.equal(GRID_AUTO_FLOW.ROW, 0);
});

test('field lists declare the four side shapes without duplicates', () => {
  assert.deepEqual([...TEXT_STROKE_FIELDS], ['width', 'color']);
  assert.deepEqual([...TEXT_STROKE_COLOR_FIELDS], ['r', 'g', 'b', 'a']);
  assert.deepEqual([...TRANSFORM_ORIGIN_FIELDS], ['kind', 'keywords', 'x', 'y']);
  assert.ok(ANIMATION_FIELDS.includes('duration') && ANIMATION_FIELDS.includes('name'));
  assert.ok(GRID_STYLE_FIELDS.includes('templateColumns') && GRID_STYLE_FIELDS.includes('columnStart'));
  assert.ok(BOX_EXTRAS_FIELDS.includes('textStroke') && BOX_EXTRAS_FIELDS.includes('animation'));
  assert.equal(TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD, 'transformOrigin');
  assert.equal(BOX_EXTRAS_FIELDS.includes(TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD), false, 'origin slot stays additive outside the frozen BoxExtras field list');
  assert.equal(Object.isFrozen(TEXT_STROKE_FIELDS), true);
  assert.equal(Object.isFrozen(GRID_STYLE_FIELDS), true);
});

test('documented defaults validate and absence validates as ok', () => {
  assert.equal(TEXT_STROKE_ABSENT, null);
  assert.equal(TEXT_STROKE_DEFAULT.width, 0);
  assert.deepEqual(validateTextStrokeRecord(TEXT_STROKE_DEFAULT), { ok: true, errors: [] });
  assert.deepEqual(validateTextStrokeRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateTextStrokeRecord(undefined), { ok: true, errors: [] });
  assert.deepEqual(validateAnimationRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateTransformOriginRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateGridStyleRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateBoxExtrasRecord(null), { ok: true, errors: [] });
  assert.equal(validateGridStyleRecord(GRID_STYLE_DEFAULT).ok, true);
});

test('textStroke: canonical, boundary, and rejection matrix', () => {
  assert.equal(validateTextStrokeRecord({ width: 0, color: { r: 0, g: 0, b: 0, a: 0 } }).ok, true);
  assert.equal(validateTextStrokeRecord({ width: 2.5, color: { r: 1, g: 0.5, b: 0.25, a: 1 } }).ok, true);
  for (const badWidth of [-1, NaN, Infinity, '2', null, {}]) {
    const r = validateTextStrokeRecord({ width: badWidth, color: { r: 0, g: 0, b: 0, a: 1 } });
    assert.equal(r.ok, false, `width=${String(badWidth)} must fail`);
    assert.match(r.errors.join(' '), /width/);
  }
  for (const badColor of [null, 'red', 4, [1, 0, 0, 1]]) {
    assert.equal(validateTextStrokeRecord({ width: 1, color: badColor }).ok, false, `color=${String(badColor)} must fail`);
  }
  for (const ch of ['r', 'g', 'b', 'a']) {
    const color = { r: 0, g: 0, b: 0, a: 1 };
    color[ch] = 1.01;
    assert.equal(validateTextStrokeRecord({ width: 1, color }).ok, false, `${ch}=1.01 must fail`);
    color[ch] = -0.01;
    assert.equal(validateTextStrokeRecord({ width: 1, color }).ok, false, `${ch}=-0.01 must fail`);
    color[ch] = NaN;
    assert.equal(validateTextStrokeRecord({ width: 1, color }).ok, false, `${ch}=NaN must fail`);
  }
  // non-string host types never throw
  for (const bad of [0, 'x', true, [], () => null]) {
    const r = validateTextStrokeRecord(bad);
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.errors) && r.errors.length > 0);
  }
});

test('textStroke strict mode requires complete color and rejects unknown fields', () => {
  const partial = { width: 1, color: { r: 1 } };
  assert.equal(validateTextStrokeRecord(partial).ok, true, 'partial color falls back to element color');
  assert.equal(validateTextStrokeRecord(partial, { strict: true }).ok, false);
  const extra = { width: 1, color: { r: 0, g: 0, b: 0, a: 1 }, bogus: 1 };
  assert.equal(validateTextStrokeRecord(extra).ok, true, 'unknown fields tolerated by default');
  assert.equal(validateTextStrokeRecord(extra, { strict: true }).ok, false);
  const extraColor = { width: 1, color: { r: 0, g: 0, b: 0, a: 1, z: 9 } };
  assert.equal(validateTextStrokeRecord(extraColor, { strict: true }).ok, false);
});

test('animation record: duration/delay/iterationCount rules', () => {
  assert.equal(validateAnimationRecord({ name: 'fade', duration: 0 }).ok, true);
  assert.equal(validateAnimationRecord({ name: 'fade', duration: 1.5, delay: -0.5 }).ok, true, 'negative delay is CSS-legal');
  assert.equal(validateAnimationRecord({ iterationCount: 'infinite' }).ok, true);
  assert.equal(validateAnimationRecord({ iterationCount: 2 }).ok, true);
  assert.equal(validateAnimationRecord({ duration: -1 }).ok, false);
  assert.equal(validateAnimationRecord({ duration: NaN }).ok, false);
  assert.equal(validateAnimationRecord({ delay: Infinity }).ok, false);
  assert.equal(validateAnimationRecord({ iterationCount: 0 }).ok, false);
  assert.equal(validateAnimationRecord({ iterationCount: -2 }).ok, false);
  assert.equal(validateAnimationRecord({ name: 42 }).ok, false);
  assert.equal(validateAnimationRecord('fade 1s').ok, false, 'bare string is the BoxExtras form, not the record form');
  assert.equal(validateAnimationRecord({ bogus: 1 }, { strict: true }).ok, false);
  assert.equal(validateAnimationRecord({ bogus: 1 }).ok, true);
});

test('boxExtras: verbatim animation string and object form both pass', () => {
  assert.equal(validateBoxExtrasRecord({ animation: 'fade 1s ease-in 2', transition: 'opacity .2s' }).ok, true);
  assert.equal(validateBoxExtrasRecord({ animation: { name: 'fade', duration: 1 } }).ok, true);
  assert.equal(validateBoxExtrasRecord({ animation: { duration: -1 } }).ok, false);
  assert.equal(validateBoxExtrasRecord({ animation: 42 }).ok, false);
  assert.equal(validateBoxExtrasRecord({ transition: [] }).ok, false);
  assert.equal(validateBoxExtrasRecord({ textStroke: { width: 1, color: { r: 0, g: 0, b: 0, a: 1 } } }).ok, true);
  assert.equal(validateBoxExtrasRecord({ textStroke: { width: -1, color: { r: 0, g: 0, b: 0, a: 1 } } }).ok, false);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  assert.equal(validateBoxExtrasRecord({ textStroke: null }).ok, true);
});

test('boxExtras additive transformOrigin slot validates through its own contract', () => {
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { kind: 'center' } }).ok, true);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: { kind: 'bogus' } }).ok, false);
  assert.equal(validateBoxExtrasRecord({ transformOrigin: null }).ok, true);
  assert.equal(validateBoxExtrasRecord({ bogus: 1 }).ok, true, 'unknown BoxExtras fields tolerated by default');
  assert.equal(validateBoxExtrasRecord({ bogus: 1 }, { strict: true }).ok, false);
});

test('transformOrigin: center/keywords/lengths forms and inference', () => {
  assert.equal(validateTransformOriginRecord({ kind: 'center' }).ok, true);
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: ['top', 'left'] }).ok, true);
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: ['center'] }).ok, true);
  assert.equal(validateTransformOriginRecord({ kind: 'lengths', x: '10px', y: '50%' }).ok, true);
  assert.equal(validateTransformOriginRecord({ kind: 'lengths', x: 'auto', y: 20 }).ok, true);
  assert.equal(validateTransformOriginRecord({ kind: 'lengths', x: 'left' }).ok, false);
  assert.equal(validateTransformOriginRecord({ kind: 'lengths' }).ok, false);
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: [] }).ok, false);
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: 'left' }).ok, false);
  // inference without kind (mirrors air-input normalizeTransformOrigin order)
  assert.equal(validateTransformOriginRecord({ keywords: ['bottom'] }).ok, true);
  assert.equal(validateTransformOriginRecord({ x: '10px' }).ok, true);
  assert.equal(validateTransformOriginRecord({ keywords: ['left'], x: '1px' }).ok, false);
  assert.equal(validateTransformOriginRecord({}).ok, true);
  assert.equal(validateTransformOriginRecord({ kind: 'diagonal' }).ok, false);
  // strict keyword vocabulary
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: ['diagonal'] }).ok, true, 'non-strict tolerates unknown keywords');
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: ['diagonal'] }, { strict: true }).ok, false);
  assert.equal(validateTransformOriginRecord({ kind: 'keywords', keywords: ['left', 'left'] }, { strict: true }).ok, false);
});

test('grid record: canonical tracks, autoFlow phrases, gaps and lines', () => {
  const good = {
    templateColumns: [
      { type: 'length', unit: 'px', value: 100 },
      { type: 'fr', value: 1 },
      { type: 'minmax', min: { type: 'auto' }, max: { type: 'length', unit: 'px', value: 200 } },
      { type: 'fit-content', value: { type: 'length', unit: '%', value: 50 } },
      { type: 'repeat', count: 3, tracks: [{ type: 'auto' }] },
      { type: 'line-names', names: ['a', 'b-c'] },
      { type: 'min-content' },
      { type: 'max-content' },
    ],
    templateRows: [],
    autoRows: [{ type: 'auto' }],
    autoColumns: [{ type: 'length', unit: 'calc', value: 0, expression: '100px + 1rem' }],
    autoFlow: 'row dense',
    columnGap: 8,
    rowGap: 0,
    justifyItems: 'center',
    alignSelf: 'auto',
    columnStart: 'span 2',
    rowEnd: '-1',
  };
  assert.deepEqual(validateGridStyleRecord(good), { ok: true, errors: [] });
  assert.equal(validateGridStyleRecord({ autoFlow: 'dense' }).ok, false, 'resolver output is normalized; bare dense is pre-normalization input');
  assert.equal(validateGridStyleRecord({ autoFlow: 'row row' }).ok, false);
  assert.equal(validateGridStyleRecord({ autoFlow: 'diagonal' }).ok, false);
  assert.equal(validateGridStyleRecord({ columnGap: -1 }).ok, false);
  assert.equal(validateGridStyleRecord({ rowGap: NaN }).ok, false);
  assert.equal(validateGridStyleRecord({ columnStart: '' }).ok, false);
  assert.equal(validateGridStyleRecord({ justifyItems: 3 }).ok, false);
});

test('grid track rejection matrix mirrors the producer grammar', () => {
  const bad = (track) => validateGridStyleRecord({ templateColumns: [track] }).ok === false;
  assert.equal(bad({ type: 'bogus' }), true);
  assert.equal(bad({ type: 'length', unit: 'pt', value: 1 }), true);
  assert.equal(bad({ type: 'length', unit: 'px', value: -1 }), true);
  assert.equal(bad({ type: 'length', unit: 'calc', value: 0 }), true, 'calc track without expression');
  assert.equal(bad({ type: 'fr', value: -1 }), true);
  assert.equal(bad({ type: 'minmax', min: { type: 'fr', value: 1 }, max: { type: 'auto' } }), true, 'fr min rejected upstream');
  assert.equal(bad({ type: 'minmax', min: { type: 'minmax', min: { type: 'auto' }, max: { type: 'auto' } }, max: { type: 'auto' } }), true);
  assert.equal(bad({ type: 'fit-content', value: { type: 'auto' } }), true);
  assert.equal(bad({ type: 'repeat', count: 0, tracks: [{ type: 'auto' }] }), true);
  assert.equal(bad({ type: 'repeat', count: 2, tracks: [] }), true);
  assert.equal(bad({ type: 'repeat', count: 2, tracks: [{ type: 'repeat', count: 1, tracks: [{ type: 'auto' }] }] }), true, 'nested repeat rejected upstream');
  assert.equal(bad({ type: 'line-names', names: ['1bad'] }), true);
  assert.equal(bad(null), true);
  assert.equal(validateGridStyleRecord({ templateColumns: '100px 1fr' }).ok, false, 'string form is the air-layout adapter input, not this contract');
  assert.equal(validateGridStyleRecord({ templateColumns: [null] }).ok, false);
});

test('validators never throw on hostile inputs and report structured errors', () => {
  const hostile = [null, undefined, 0, '', 'x', true, [], [1], Symbol('s'), () => null, { width: Symbol('w') }];
  for (const fn of ALL_VALIDATORS) {
    for (const input of hostile) {
      const r = fn(input);
      assert.equal(typeof r.ok, 'boolean', `${fn.name}(${String(input)}) must return a result`);
      assert.ok(Array.isArray(r.errors));
      if (!r.ok) assert.ok(r.errors.length > 0, `${fn.name} failure must carry an error`);
    }
  }
});

test('validators are pure: inputs are not mutated', () => {
  const stroke = { width: 1, color: { r: 0, g: 0, b: 0, a: 1 } };
  const grid = { templateColumns: [{ type: 'fr', value: 1 }], autoFlow: 'row' };
  const before = JSON.stringify([stroke, grid]);
  validateTextStrokeRecord(stroke, { strict: true });
  validateGridStyleRecord(grid, { strict: true });
  validateBoxExtrasRecord({ textStroke: stroke, animation: 'fade 1s' });
  assert.equal(JSON.stringify([stroke, grid]), before);
});

test('1000+ mixed records validate in linear time (anti-quadratic guard)', () => {
  const records = [];
  for (let i = 0; i < 600; i += 1) {
    records.push({ width: i % 3, color: { r: 0, g: 0.5, b: 1, a: 1 } });
  }
  for (let i = 0; i < 600; i += 1) {
    records.push({ templateColumns: [{ type: 'fr', value: 1 }, { type: 'length', unit: 'px', value: i }] });
  }
  const start = performance.now();
  let okCount = 0;
  for (const rec of records) {
    const fn = 'width' in rec ? validateTextStrokeRecord : validateGridStyleRecord;
    if (fn(rec).ok) okCount += 1;
  }
  const elapsed = performance.now() - start;
  assert.equal(okCount, records.length);
  assert.ok(elapsed < 2000, `1200 records took ${elapsed.toFixed(1)}ms; quadratic blow-up suspected`);
});

test('side-record validators are reachable from the barrel and frozen StyleRecord is untouched', () => {
  assert.equal(typeof air.validateTextStrokeRecord, 'function');
  assert.equal(typeof air.validateGridStyleRecord, 'function');
  assert.equal(typeof air.validateTransformOriginRecord, 'function');
  assert.equal(air.STYLE_STRIDE_U32, 80, 'stride stays frozen; side records are additive');
  const rec = air.createStyleRecord();
  assert.equal(rec.buffer.byteLength, 320);
  assert.equal(air.readStyleU32(rec, air.STYLE_U32.TRANSFORM_REF), air.AUX_NONE);
  assert.equal(air.validateAllContracts().ok, true);
});
