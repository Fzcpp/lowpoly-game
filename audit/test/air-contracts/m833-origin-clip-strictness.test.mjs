// M833: token-form transform-origin + resolved-clip strict closure.
// (1) BoxExtras.transformOrigin token axes were only checked as non-empty
// strings, so {x:'bogus',y:'junk',z:'nope'}, degree tokens, garbage calc,
// keyword z and wrong-axis keywords all passed strict validation. The
// contract now mirrors the two real producer channels: resolver
// parseTransformOrigin (keywords folded to 0%/50%/100%, length tokens kept
// verbatim, calc +/- must be space-separated) and air-runtime
// normalizeTransformOriginRecord (keyword strings kept verbatim, missing
// axis filled with '50%', numeric pixels kept). Axis rules follow the
// normalize channel grammar (x: left|right|center, y: top|bottom|center),
// which is a superset of the resolver folded output.
// (2) Resolved polygon points / circle+ellipse centers accepted undeclared
// fields in strict mode while the resolved inset rect rejected them.
// (3) Over-inset resolved rects (negative w/h) stay legal: the assembly
// producer emits them verbatim for oversized insets, so the contract must
// not invent a w/h>0 rule there (clipBox keeps its >0 rule).
// Mutation teeth: loosening the axis check turns the rejection matrix red;
// dropping the point/center closure turns the strict-closure test red.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateBoxExtrasRecord,
  validateResolvedClipPathRecord,
  validateTransformOriginRecord,
} from '../../src/air-contracts/side-records.mjs';
import { attachResolvedClipPath, resolveClipPathForBox } from '../../src/air-assembly/clip-path.mjs';
import { parseTransformOrigin, StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseClipPath } from '../../src/air-style/values.mjs';
import { normalizeBoxExtras, normalizeTransformOriginRecord } from '../../src/air-runtime/render-plan.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolverOrigin(css) {
  const node = el('div', { className: 'x' });
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: '.x', declarations: { 'transform-origin': css } }]);
  resolver.resolveTree(doc([node]), { viewport: VP });
  const raw = resolver.getBoxExtras(node);
  return raw ? raw.transformOrigin : undefined;
}

test('M833 resolver parseTransformOrigin outputs strict-validate (folded keywords + verbatim lengths)', () => {
  const inputs = [
    'left top', '50% 50%', '10px 20px', 'center', '10px', 'top', 'bottom',
    '0 0', '-10px -5px', '.5em 1.5rem', '10vh 10vw', '10PX 20px',
    'calc(100% - 10px) 50%', 'calc(100% - 10px) calc(50% - 5px)',
    'clamp(10px,50%,100px) 50%', 'min(10px,50%) 50%', 'CALC(100% - 10px) 50%',
    'center top', 'top center', 'left center', 'center left', 'right center',
    'bottom center', 'center 10px', '10px center',
    '10px 20px 30px', 'left top 5px', '10px 20px calc(1px + 2px)',
    'calc(100% - 10px) 50% 5px',
  ];
  for (const css of inputs) {
    const parsed = parseTransformOrigin(css);
    assert.ok(parsed, `producer must parse ${css}`);
    const viaResolver = resolverOrigin(css);
    assert.deepEqual(viaResolver, parsed, `${css} resolver extras carry the parsed token form`);
    const record = { transformOrigin: parsed };
    assert.deepEqual(validateBoxExtrasRecord(record, { strict: true }), { ok: true, errors: [] }, `${css} -> ${JSON.stringify(parsed)}`);
    assert.equal(validateBoxExtrasRecord({ transformOrigin: viaResolver }, { strict: true }).ok, true, css);
    // normalized channel keeps these shapes too (normalizeBoxExtras routes
    // the token form through normalizeTransformOriginRecord)
    assert.equal(validateBoxExtrasRecord(normalizeBoxExtras({ transformOrigin: parsed }), { strict: true }).ok, true, `normalized ${css}`);
  }
});

test('M833 normalizeTransformOriginRecord keyword/pixel outputs strict-validate; garbage strings do not', () => {
  // string channel: positional split keeps keywords verbatim (left/top/...),
  // a lone token fills the other axis with '50%'
  for (const css of ['left top', 'top left', 'center', '10px 20%', '10px', 'top', 'left center', 'center left', 'right center', 'bottom center']) {
    const normalized = normalizeTransformOriginRecord(css);
    assert.ok(normalized, `normalize must keep ${css}`);
    assert.equal(validateBoxExtrasRecord({ transformOrigin: normalized }, { strict: true }).ok, true, css);
  }
  // object channel: keyword/length strings and numeric pixels pass through;
  // a missing axis is filled with '50%'
  for (const raw of [{ x: 10, y: 20 }, { x: 'left', y: 'top' }, { x: 'left' }, { y: 'top' }, { x: -10, y: 120 }]) {
    const normalized = normalizeTransformOriginRecord(raw);
    assert.ok(normalized, JSON.stringify(raw));
    assert.equal(validateBoxExtrasRecord({ transformOrigin: normalized }, { strict: true }).ok, true, JSON.stringify(raw));
  }
  // the normalize string splitter itself does not validate tokens, so
  // garbage split tokens reach the record; the contract must reject them
  // (the consumer falls back to a default origin for those)
  for (const css of ['bogus junk', '10deg 20px']) {
    const normalized = normalizeTransformOriginRecord(css);
    assert.ok(normalized, css);
    const r = validateBoxExtrasRecord({ transformOrigin: normalized }, { strict: true });
    assert.equal(r.ok, false, `${css} -> ${JSON.stringify(normalized)} must fail`);
    assert.match(r.errors.join(' '), /transformOrigin/);
  }
});

test('M833 token-form rejection matrix mirrors the producer grammars', () => {
  // acceptance: resolver folded form, normalize keyword form, pixel form
  for (const good of [
    { x: '0%', y: '0%', z: null },
    { x: '100%', y: '50%', z: '10px' },
    { x: 'left', y: 'top' },
    { x: 'right', y: 'bottom' },
    { x: 'center', y: 'center' },
    { x: 'center', y: 'top' },
    { x: 'left', y: 'center' },
    { x: '10px', y: '20%' },
    { x: '10PX', y: '0' },
    { x: 'calc(100% - 10px)', y: '50%' },
    { x: 'clamp(10px,50%,100px)', y: '50%', z: 'calc(1px + 2px)' },
    { x: 10, y: 20 },
  ]) {
    assert.equal(validateBoxExtrasRecord({ transformOrigin: good }, { strict: true }).ok, true, JSON.stringify(good));
  }
  assert.equal(validateBoxExtrasRecord({ transformOrigin: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);

  const rejections = [
    { x: 'bogus', y: 'junk', z: 'nope' },
    { x: 'bogus', y: 'junk' },
    { x: '10deg', y: '20px' },
    { x: '10px', y: '20deg' },
    { x: '1e2px', y: '0%' },
    { x: '10', y: '20' }, // bare non-zero numbers: parseLength rejects them too
    { x: 'calc(garbage)', y: '50%' },
    { x: 'calc(100%-10px)', y: '50%' }, // resolver hasSpacedCalcOps rejects unspaced calc +/-
    { x: 'calc(100% +10px)', y: '50%' },
    { x: 'calc(100%+ 10px)', y: '50%' },
    { x: 'top', y: 'left' }, // wrong axes (normalize swaps these before storing)
    { x: 'left', y: 'right' },
    { x: 'top', y: 'bottom' },
    { x: 'bottom', y: 'right' },
    { x: '50%', y: '50%', z: 'center' }, // z must be a length token (or null)
    { x: '50%', y: '50%', z: '10deg' },
    { x: '50%', y: '50%', z: 'left' },
    { x: ' left', y: 'top' }, // padded tokens are pre-normalization input
    { x: 'left ', y: 'top' },
    { x: ' ', y: ' ' },
    { x: '', y: '0%' },
    { x: 'left', y: 42 }, // mixed token/pixel axes
    { x: '0%', y: 0, z: null },
    { x: 42, y: 'top' },
    { x: 'left' }, // missing axis (normalize would fill '50%'; raw record has none)
    { y: 'top' },
  ];
  for (const bad of rejections) {
    const r = validateBoxExtrasRecord({ transformOrigin: bad }, { strict: true });
    assert.equal(r.ok, false, `${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /transformOrigin/);
  }
  // the pixel-only validator keeps rejecting every token form
  assert.equal(validateTransformOriginRecord({ x: '0%', y: '0%', z: null }).ok, false);
  assert.equal(validateTransformOriginRecord({ x: 'left', y: 'top' }).ok, false);
  // hostile token reads fail closed, never throw
  const bomb = { x: 'left', y: 'top' };
  Object.defineProperty(bomb, 'y', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateBoxExtrasRecord({ transformOrigin: bomb }).ok, false);
});

test('M833 resolved polygon points and circle/ellipse centers close in strict mode', () => {
  const polygonWithPointExtra = {
    type: 'polygon',
    points: [{ x: 0, y: 0, bogus: 1 }, { x: 10, y: 0 }, { x: 0, y: 10 }],
  };
  assert.equal(validateResolvedClipPathRecord(polygonWithPointExtra, { strict: true }).ok, false, 'strict rejects undeclared point fields');
  assert.equal(validateResolvedClipPathRecord(polygonWithPointExtra).ok, true, 'non-strict tolerates undeclared point fields');
  assert.equal(
    validateBoxExtrasRecord({ resolvedClipPath: polygonWithPointExtra }, { strict: true }).ok,
    false,
  );
  const circleWithCenterExtra = { type: 'circle', center: { x: 5, y: 5, bogus: 1 }, radius: 10 };
  assert.equal(validateResolvedClipPathRecord(circleWithCenterExtra, { strict: true }).ok, false, 'strict rejects undeclared center fields');
  assert.equal(validateResolvedClipPathRecord(circleWithCenterExtra).ok, true, 'non-strict tolerates undeclared center fields');
  const ellipseWithCenterExtra = { type: 'ellipse', center: { x: 5, y: 5, bogus: 1 }, radiusX: 10, radiusY: 5 };
  assert.equal(validateResolvedClipPathRecord(ellipseWithCenterExtra, { strict: true }).ok, false);
  assert.equal(validateResolvedClipPathRecord(ellipseWithCenterExtra).ok, true);
  // canonical shapes without extras stay green in both modes
  for (const good of [
    { type: 'polygon', points: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }] },
    { type: 'circle', center: { x: 5, y: 5 }, radius: 10 },
    { type: 'ellipse', center: { x: 5, y: 5 }, radiusX: 10, radiusY: 5 },
  ]) {
    assert.equal(validateResolvedClipPathRecord(good, { strict: true }).ok, true, JSON.stringify(good));
    assert.equal(validateResolvedClipPathRecord(good).ok, true);
  }
});

test('M833 over-inset resolved rects (negative w/h) stay legal; finite-number rule untouched', () => {
  const box = { x: 0, y: 0, width: 100, height: 40 };
  // the assembly producer emits oversized-inset rects verbatim (offsets are
  // not clamped); the contract mirrors that instead of inventing w/h > 0
  const overInset = resolveClipPathForBox(parseClipPath('inset(60px)'), box);
  assert.deepEqual(overInset, { type: 'inset', rect: { x: 60, y: 60, w: -20, h: -80 }, round: null });
  assert.equal(validateResolvedClipPathRecord(overInset, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ resolvedClipPath: overInset }, { strict: true }).ok, true);
  const attached = attachResolvedClipPath({ clipPath: parseClipPath('inset(60px)') }, box);
  assert.equal(validateBoxExtrasRecord(attached, { strict: true }).ok, true, 'attached over-inset extras strict-validate');
  assert.equal(validateBoxExtrasRecord(normalizeBoxExtras(attached), { strict: true }).ok, true, 'normalized over-inset extras strict-validate');
  // zero-size rects are likewise producer-reachable (inset exactly half the box)
  assert.equal(validateResolvedClipPathRecord({ type: 'inset', rect: { x: 50, y: 20, w: 0, h: 0 }, round: null }, { strict: true }).ok, true);
  // non-finite / missing rect components still reject
  assert.equal(validateResolvedClipPathRecord({ type: 'inset', rect: { x: 0, y: 0, w: NaN, h: 10 }, round: null }).ok, false);
  assert.equal(validateResolvedClipPathRecord({ type: 'inset', rect: { x: 0, y: 0, h: 10 }, round: null }).ok, false);
});
