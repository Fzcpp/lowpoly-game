// M724: M709 conic paint-boundary hardening.
// - The background-layers adapter never throws on hostile layers and treats
//   any conic-declaring kind carrier (type/kind/gradientType) as conic, so a
//   shadowed `{ type: 'linear', kind: 'conic' }` layer cannot paint as linear.
// - Assembly box-extras hooks run the same guard: a backgroundLayers list
//   carried on BoxExtras (consumed ahead of the getBackgroundLayers provider)
//   must not paint conic as linear for elements or pseudo-elements.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  adaptBoxExtrasForPaint,
  isConicGradientLayer,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    viewport: options.viewport,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

const CONIC_GRADIENT = {
  type: 'conic',
  angle: 0,
  stops: [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
    { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
  ],
};

test('M724 adapter never throws on hostile layers and rewrites unreadable layers to the unsupported marker', () => {
  const hostileType = { get type() { throw new Error('boom-type'); } };
  const hostileGradient = { type: 'gradient', get gradient() { throw new Error('boom-gradient'); } };
  const hostileKind = { type: 'gradient', gradient: { get type() { throw new Error('boom-kind'); } } };

  assert.equal(isConicGradientLayer(hostileType), false);
  assert.equal(isConicGradientLayer(hostileGradient), false);
  assert.equal(isConicGradientLayer(hostileKind), false);

  for (const hostile of [hostileType, hostileGradient, hostileKind]) {
    const adapted = adaptBackgroundLayersForPaint([hostile]);
    assert.equal(adapted.length, 1);
    assert.equal(adapted[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  }
  assert.equal(adaptBackgroundLayersForPaint([hostileGradient])[0].gradient, null);

  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const mixed = adaptBackgroundLayersForPaint([linear, hostileType]);
  assert.equal(mixed[0], linear, 'readable paintable layers pass through by reference');
  assert.equal(mixed[1].type, CONIC_PAINT_UNSUPPORTED_TYPE);
});

test('M724 any conic-declaring kind carrier makes the layer conic (shadowing cannot resurrect linear paint)', () => {
  const shadowed = { type: 'gradient', gradient: { type: 'linear', kind: 'conic', stops: [] } };
  const numericType = { type: 'gradient', gradient: { type: 123, kind: 'conic', stops: [] } };
  const gradientTypeField = { type: 'gradient', gradient: { gradientType: 'Conic', stops: [] } };

  assert.equal(isConicGradientLayer(shadowed), true);
  assert.equal(isConicGradientLayer(numericType), true);
  assert.equal(isConicGradientLayer(gradientTypeField), true);
  for (const layer of [shadowed, numericType, gradientTypeField]) {
    const adapted = adaptBackgroundLayersForPaint([layer]);
    assert.equal(adapted[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  }

  const agreeing = { type: 'gradient', gradient: { type: 'conic', kind: 'conic', stops: [] } };
  assert.equal(isConicGradientLayer(agreeing), true);
  const plainLinear = { type: 'gradient', gradient: { type: 'linear', kind: 'linear', stops: [] } };
  assert.equal(isConicGradientLayer(plainLinear), false);
  assert.equal(adaptBackgroundLayersForPaint([plainLinear])[0], plainLinear);
});

test('M724 adaptBoxExtrasForPaint guards backgroundLayers and its alias without mutating or copying clean records', () => {
  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const clean = { objectFit: 'cover', backgroundLayers: [linear] };
  assert.equal(adaptBoxExtrasForPaint(clean), clean, 'clean records keep identity');

  const conicExtras = { objectFit: 'cover', backgroundLayers: [{ type: 'gradient', gradient: CONIC_GRADIENT }] };
  const adaptedConic = adaptBoxExtrasForPaint(conicExtras);
  assert.notEqual(adaptedConic, conicExtras);
  assert.equal(adaptedConic.backgroundLayers[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.equal(adaptedConic.objectFit, 'cover', 'unrelated extras fields survive the copy');
  assert.equal(conicExtras.backgroundLayers[0].type, 'gradient', 'input record is not mutated');

  const aliasExtras = { background_layers: [{ type: 'gradient', gradient: CONIC_GRADIENT }] };
  const adaptedAlias = adaptBoxExtrasForPaint(aliasExtras);
  assert.equal(adaptedAlias.backgroundLayers[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.equal(Object.prototype.hasOwnProperty.call(adaptedAlias, 'background_layers'), false, 'unadapted alias is dropped from the copy');
  assert.equal(aliasExtras.background_layers[0].type, 'gradient', 'input alias list is not mutated');

  assert.equal(adaptBoxExtrasForPaint(null), null);
  assert.equal(adaptBoxExtrasForPaint('nope'), 'nope');
  assert.equal(adaptBoxExtrasForPaint({ backgroundLayers: 'nope' }).backgroundLayers, 'nope');
  assert.equal(adaptBoxExtrasForPaint({ get backgroundLayers() { throw new Error('boom-extras'); } }), null);
});

test('M724 assembly box-extras conic backgroundLayers never paint as linear (element)', () => {
  const { gl, handle } = build({
    html: '<div class="x" style="width:40px;height:20px"></div>',
  });
  try {
    const resolver = handle.styleResolver;
    const original = resolver.getBoxExtras.bind(resolver);
    resolver.getBoxExtras = (node, pseudo) => ({
      ...(original(node, pseudo) || {}),
      backgroundLayers: [{ type: 'gradient', gradient: CONIC_GRADIENT }],
    });
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(
      instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length,
      0,
      'conic carried on box extras must not paint as a linear gradient',
    );
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD).length, 0);
  } finally {
    closeHandle(handle);
  }
});

test('M724 assembly pseudo-element box-extras conic backgroundLayers never paint as linear', () => {
  const { gl, handle } = build({
    html: '<style>.p::before { content: ""; position: absolute; left: 0; top: 0; width: 30px; height: 20px; }</style><div class="p" style="position: relative; width: 60px; height: 40px;"></div>',
  });
  try {
    const resolver = handle.styleResolver;
    const original = resolver.getBoxExtras.bind(resolver);
    resolver.getBoxExtras = (node, pseudo) => ({
      ...(original(node, pseudo) || {}),
      backgroundLayers: [{ type: 'gradient', gradient: CONIC_GRADIENT }],
    });
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(
      instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length,
      0,
      'pseudo conic carried on box extras must not paint as a linear gradient',
    );
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD).length, 0);
  } finally {
    closeHandle(handle);
  }
});

test('M724 assembly keeps a paintable linear box-extras backgroundLayers layer painting', () => {
  const { gl, handle } = build({
    html: '<div class="x" style="width:40px;height:20px"></div>',
  });
  try {
    const resolver = handle.styleResolver;
    const original = resolver.getBoxExtras.bind(resolver);
    resolver.getBoxExtras = (node, pseudo) => ({
      ...(original(node, pseudo) || {}),
      backgroundLayers: [{
        type: 'gradient',
        gradient: {
          type: 'linear',
          angle: 90,
          stops: [
            { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
            { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
          ],
        },
      }],
    });
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    assert.ok(
      instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length >= 1,
      'the paint-safety guard must not suppress paintable linear layers',
    );
  } finally {
    closeHandle(handle);
  }
});
