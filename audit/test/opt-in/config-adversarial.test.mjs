import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import {
  validateOptInConfig,
  resolveComponentOptIn,
  isOptInEnabledForGame,
  createOptInManager,
} from '../../src/opt-in/index.mjs';

// M154 adversarial regression: config validation honesty + slot admission.
// Every test here must FAIL on the pre-fix code (先红) and pass after the fix (后绿).
// It pins: forged-normalized bypass, prototype-pollution component keys,
// root explicit-override crash, inline-config unknown-key silence,
// options whitelist widening, and the engine-supported slot-type surface.

function textTemplate() {
  return {
    templateId: 't.hud',
    componentShapeKey: 'shape:t-hud',
    skeletonElementCount: 1,
    fields: [{ name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 }, { name: 'labelContent', type: 'u32', default: 0, byteOffset: 4 }],
    slots: [{ name: 'label', type: 'text', fieldName: 'labelWidth', contentFieldName: 'labelContent', intrinsicWidthIsolation: true }],
  };
}

function createMgr(extra = {}) {
  const rt = createRuntime({ templates: [textTemplate()], advanceProvider: () => 10 });
  return createOptInManager({
    runtime: rt,
    adapter: { writeNative: () => {}, onIrSlotUpdate: () => {} },
    ...extra,
  });
}

test('M154 forged deep-frozen configs must not bypass the game whitelist or slot-type validation', () => {
  const forgedUnknownGame = Object.freeze({
    version: 1,
    enabled: true,
    enabledGames: Object.freeze(['evil-game']),
    components: Object.freeze({
      w: Object.freeze({ templateId: 't', mode: 'ir', slots: Object.freeze([Object.freeze({ name: 'label', type: 'text' })]) }),
    }),
  });
  assert.equal(isOptInEnabledForGame(forgedUnknownGame, 'evil-game'), false);
  const denied = resolveComponentOptIn(forgedUnknownGame, 'evil-game', 'w');
  assert.equal(denied.enabled, false);
  assert.equal(denied.engaged, false);
  assert.equal(denied.mode, 'off');

  const forgedBadSlot = Object.freeze({
    version: 1,
    enabled: true,
    enabledGames: Object.freeze(['boxhead']),
    components: Object.freeze({
      w: Object.freeze({ templateId: 't', mode: 'ir', slots: Object.freeze([Object.freeze({ name: 's', type: 'banana' })]) }),
    }),
  });
  const bad = resolveComponentOptIn(forgedBadSlot, 'boxhead', 'w');
  assert.equal(bad.enabled, false);
  assert.equal(bad.mode, 'off');
  assert.equal(bad.reason, 'invalid-config');

  // A forged config claiming IR mode with zero slots must also be denied.
  const forgedEmptySlots = Object.freeze({
    version: 1,
    enabled: true,
    enabledGames: Object.freeze(['boxhead']),
    components: Object.freeze({
      w: Object.freeze({ templateId: 't', mode: 'ir', slots: Object.freeze([]) }),
    }),
  });
  assert.equal(resolveComponentOptIn(forgedEmptySlots, 'boxhead', 'w').enabled, false);

  // Positive control: a genuinely validated config still resolves engaged.
  const genuine = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
  });
  assert.equal(isOptInEnabledForGame(genuine, 'boxhead'), true);
  assert.equal(resolveComponentOptIn(genuine, 'boxhead', 'w').engaged, true);
});

test('M154 validateOptInConfig rejects __proto__/constructor/prototype component keys instead of silently swallowing or leaking', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const raw = JSON.parse(
      `{"version":1,"enabled":true,"enabledGames":["boxhead"],"components":{${JSON.stringify(key)}:{"templateId":"t","mode":"ir","slots":["label"]}}}`,
    );
    assert.throws(() => validateOptInConfig(raw), new RegExp(key));
    assert.equal({}.polluted, undefined);
    assert.equal(Object.getPrototypeOf({}).polluted, undefined);
  }
  // The disabled shorthand must not resurrect the key through the prototype either.
  const off = JSON.parse('{"version":1,"enabled":true,"enabledGames":["boxhead"],"components":{"__proto__":false}}');
  assert.throws(() => validateOptInConfig(off), /__proto__/);
});

test('M154 root config with explicit enabled:false + overrideMasterSwitch engages (or bypasses) without throwing', () => {
  // Manager-level override rescues an explicit root enabled:false for a whitelisted IR component.
  const mgrOverride = createMgr({ overrideMasterSwitch: true });
  const reg = mgrOverride.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(reg.engaged, true);
  assert.equal(reg.reason, 'explicit-override');

  // Per-call override behaves the same without the manager-level flag.
  const mgrPerCall = createMgr();
  const regPerCall = mgrPerCall.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    overrideMasterSwitch: true,
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(regPerCall.engaged, true);

  // Component explicitly mode:'off' stays off even under override (no silent enable).
  const mgrOff = createMgr({ overrideMasterSwitch: true });
  const regOff = mgrOff.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'off', slots: [] } },
    },
  });
  assert.equal(regOff.engaged, false);
  assert.equal(regOff.mode, 'off');

  // Game outside enabledGames stays off even under override.
  const mgrGameOff = createMgr({ overrideMasterSwitch: true });
  const regGameOff = mgrGameOff.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['boxhead'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(regGameOff.engaged, false);
  assert.equal(regGameOff.reason, 'opt-in-disabled');

  // Without override, explicit root enabled:false bypasses (existing contract, pinned here).
  const mgrPlain = createMgr();
  const regPlain = mgrPlain.registerComponent({
    gameId: 'clash-royale',
    componentKey: 'w',
    host: {},
    templateDescriptor: textTemplate(),
    config: {
      enabled: false,
      enabledGames: ['clash-royale'],
      components: { w: { templateId: 't.hud', mode: 'ir', slots: [{ name: 'label', type: 'text' }] } },
    },
  });
  assert.equal(regPlain.engaged, false);
  assert.equal(regPlain.mode, 'off');
});

test('M154 inline component configs must not be silently enabled past unknown keys or alien game ids', () => {
  const attempts = [
    [{ optInEnabled: false }, /optInEnabled/],
    [{ gameId: 'fruit-ninja' }, /gameId/],
    [{ enabledGamez: ['fruit-ninja'] }, /enabledGamez/],
    [{ budget: { maxL3PerWindow: 'lots' } }, /budget/],
    [{ slots: [{ name: 'pic', type: 'image' }] }, /image/],
  ];
  for (const [extra, pattern] of attempts) {
    const mgr = createMgr({ config: { enabled: true } });
    assert.throws(
      () => mgr.registerComponent({
        gameId: 'clash-royale',
        componentKey: 'w',
        host: {},
        templateDescriptor: textTemplate(),
        config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }], ...extra },
      }),
      pattern,
    );
    assert.equal(mgr.engagedCount, 0);
  }

  // String-typed enabledGames inside inline config stays a hard type error (already true; pinned).
  const mgrStr = createMgr({ config: { enabled: true } });
  assert.throws(
    () => mgrStr.registerComponent({
      gameId: 'clash-royale',
      componentKey: 'w',
      host: {},
      templateDescriptor: textTemplate(),
      config: { mode: 'ir', slots: [{ name: 'label', type: 'text' }], enabledGames: 'clash-royale' },
    }),
    /array/,
  );
});

test('M154 validateOptInConfig requires options to be a plain object; malformed options never widen the default whitelist', () => {
  const cfg = { enabled: true, enabledGames: ['metro-dash'], components: {} };
  for (const badOptions of ['boxhead', ['boxhead'], 42, null, () => {}]) {
    assert.throws(() => validateOptInConfig(cfg, badOptions), /options/);
  }
  // A plain-object options without allowedGames still uses the default whitelist.
  assert.deepEqual(validateOptInConfig(cfg, {}).enabledGames, ['metro-dash']);
});

test('M154 slot admission: engine-unsupported image type is rejected at validation; text/progress/state/visibility stay admitted', () => {
  const withSlot = (slot) => ({
    enabled: true,
    enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
  });
  assert.throws(() => validateOptInConfig(withSlot({ name: 'pic', type: 'image' })), /image/);
  for (const type of ['text', 'progress', 'state', 'visibility']) {
    assert.doesNotThrow(() => validateOptInConfig(withSlot({ name: 's', type })));
  }
  assert.doesNotThrow(() => validateOptInConfig(withSlot('bareStringSlot')));
});

test('M154 alias collisions are rejected instead of silently picking one side', () => {
  // enabled + optInEnabled disagreeing must not silently resolve.
  assert.throws(
    () => validateOptInConfig({ enabled: false, optInEnabled: true, enabledGames: ['boxhead'], components: {} }),
    /optInEnabled/,
  );
  assert.throws(
    () => validateOptInConfig({ enabled: true, optInEnabled: false, enabledGames: ['boxhead'], components: {} }),
    /optInEnabled/,
  );
  // version + schemaVersion disagreeing must not silently resolve.
  assert.throws(
    () => validateOptInConfig({ version: 1, schemaVersion: 99, enabled: true, enabledGames: ['boxhead'], components: {} }),
    /schemaVersion/,
  );
  // Unknown game + root gameId both naming (already rejected; pinned).
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], gameId: 'evil-game', components: {} }),
    /unknown game id/,
  );
});

test('M154 config validation does not freeze caller-owned nested objects (stateMap / knownTemplates stay caller-owned)', () => {
  const stateMap = { idle: 0, active: 1 };
  const knownTemplates = [{ templateId: 'x', html: '<div/>' }];
  const cfg = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: {
      a: { templateId: 't', mode: 'ir', slots: [{ name: 'st', type: 'state', stateMap }] },
      b: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates },
    },
  });
  assert.equal(Object.isFrozen(stateMap), false);
  assert.equal(Object.isFrozen(knownTemplates), false);
  assert.equal(Object.isFrozen(knownTemplates[0]), false);
  // ...while the validated view itself is still deeply frozen.
  assert.ok(Object.isFrozen(cfg));
  assert.ok(Object.isFrozen(cfg.components.a.slots[0].stateMap));
  assert.ok(Object.isFrozen(cfg.components.b.knownTemplates));
  // Caller can still mutate their own objects afterwards without corrupting the validated view.
  stateMap.active = 99;
  knownTemplates[0].html = '<span/>';
  assert.equal(cfg.components.a.slots[0].stateMap.active, 1);
  assert.equal(cfg.components.b.knownTemplates[0].html, '<div/>');
});

// --- M154 R1 review P2 regressions -------------------------------------------

function deepFreezeConfig(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreezeConfig(value[key]);
    Object.freeze(value);
  }
  return value;
}

test('M154-R1 P2-1 forged deep-frozen configs with unknown root key / duplicate slot / bad budget / slot unknown key / incompatible domKind must not engage', () => {
  const baseSlot = { name: 'label', type: 'text' };
  const forgedVariants = [
    // Unknown root key on an otherwise valid normalized shape.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'], surprise: true,
      components: { w: { templateId: 't', mode: 'ir', slots: [baseSlot] } },
    },
    // Duplicate slot names inside one component.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text' }, { name: 'label', type: 'text' }] } },
    },
    // Invalid budget shape.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'], budget: { maxL3PerWindow: 'lots' },
      components: { w: { templateId: 't', mode: 'ir', slots: [baseSlot] } },
    },
    // Unknown slot key.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text', banana: true }] } },
    },
    // domKind/type incompatibility: text slot with domKind 'progress'.
    {
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 'label', type: 'text', domKind: 'progress' }] } },
    },
  ];
  for (const forged of forgedVariants) {
    deepFreezeConfig(forged);
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged config must not resolve enabled: ${JSON.stringify(forged)}`);
    assert.equal(res.engaged, false);
    assert.equal(res.mode, 'off');
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
  }
});

test('M154-R1 P2-2 object-form knownTemplates inner entries must not be frozen in the caller object', () => {
  const kt = { a: { templateId: 'x' }, b: { templateId: 'y' } };
  const cfg = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: kt } },
  });
  assert.equal(Object.isFrozen(kt), false);
  assert.equal(Object.isFrozen(kt.a), false);
  assert.equal(Object.isFrozen(kt.b), false);
  assert.ok(Object.isFrozen(cfg.components.w.knownTemplates));
  assert.ok(Object.isFrozen(cfg.components.w.knownTemplates.a));
  assert.ok(Object.isFrozen(cfg.components.w.knownTemplates.b));
  kt.a.templateId = 'changed-by-caller';
  assert.equal(cfg.components.w.knownTemplates.a.templateId, 'x');
});

test('M154-R1 P2-3 unknown options keys must be rejected, not silently ignored', () => {
  const cfg = { enabled: true, enabledGames: ['boxhead'], components: {} };
  assert.throws(() => validateOptInConfig(cfg, { surprise: 1 }), /surprise/);
  assert.throws(() => validateOptInConfig(cfg, { allowedGames: ['boxhead'], surprise: 1 }), /surprise/);
  // resolve/isEnabled must fail closed on unknown options keys.
  const good = validateOptInConfig(cfg);
  assert.equal(resolveComponentOptIn(good, 'boxhead', 'w', { surprise: 1 }).enabled, false);
  assert.equal(isOptInEnabledForGame(good, 'boxhead', { surprise: 1 }), false);
  // Known key still works.
  assert.doesNotThrow(() => validateOptInConfig(cfg, { allowedGames: ['boxhead'] }));
});

test('M154-R2 P2-1 forged configs with out-of-domain slot field values must not engage (fallback parity with validateSlotSpec)', () => {
  const badSlots = [
    { name: 'label', type: 'text', index: -1 },
    { name: 'label', type: 'text', index: 1.5 },
    { name: 'label', type: 'text', width: -5 },
    { name: 'label', type: 'text', width: 0 },
    { name: 'label', type: 'text', fixedWidth: 'yes' },
    { name: 'label', type: 'text', stateMap: { a: -1 } },
    { name: 'label', type: 'text', stateMap: { a: 0x100000000 } },
    { name: 'label', type: 'text', valueMap: { a: -2 } },
    { name: 'label', type: 'text', attrName: '' },
    { name: 'label', type: 'text', prop: 42 },
    { name: 'label', type: 'text', property: '' },
    { name: 'label', type: 'text', selector: '' },
  ];
  for (const slot of badSlots) {
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged slot must not resolve enabled: ${JSON.stringify(slot)}`);
    assert.equal(res.engaged, false);
    assert.equal(res.mode, 'off');
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
    // Parity: the authoritative validator rejects the same slot shape in raw form.
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    }));
  }
  // Positive control: a deep-frozen clone of a genuinely validated config
  // (valid slot field values) still engages through the fallback path.
  const genuine = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: {
      w: {
        templateId: 't', mode: 'ir',
        slots: [{ name: 'st', type: 'state', index: 2, width: 10, fixedWidth: false, stateMap: { off: 0, on: 1 }, attrName: 'data-state' }],
      },
    },
  });
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
});

test('M154-R3 P2-1 forged fallback parity: min/max domain, target domain, string trim semantics, map plain-object', () => {
  const badSlots = [
    // min/max must mirror assertPositiveFinite(allowZero=true).
    { name: 's', type: 'text', min: -1 },
    { name: 's', type: 'text', min: Infinity },
    { name: 's', type: 'text', min: NaN },
    { name: 's', type: 'text', min: 'a' },
    { name: 's', type: 'text', min: null },
    { name: 's', type: 'text', max: -1 },
    { name: 's', type: 'text', max: 'x' },
    // target must be 'host' | 'root' or a non-empty trimmed string.
    { name: 's', type: 'text', target: 42 },
    { name: 's', type: 'text', target: '' },
    { name: 's', type: 'text', target: ' ' },
    { name: 's', type: 'text', target: ' host' },
    { name: 's', type: 'text', target: null },
    // Trim semantics: pure-whitespace and edge-padded strings are rejected too.
    { name: ' ', type: 'text' },
    { name: ' s', type: 'text' },
    { name: 's', type: 'text', attrName: ' ' },
    { name: 's', type: 'text', attrName: ' x' },
    { name: 's', type: 'text', property: 'x ' },
    { name: 's', type: 'text', prop: ' ' },
    { name: 's', type: 'text', selector: ' x' },
  ];
  for (const slot of badSlots) {
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged slot must not resolve enabled: ${JSON.stringify(slot)}`);
    assert.equal(res.engaged, false);
    assert.equal(res.mode, 'off');
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    }));
  }

  // stateMap/valueMap must be plain objects (class instances are rejected even with valid values).
  class FakeMap { constructor() { this.on = 1; } }
  for (const slot of [
    { name: 's', type: 'state', stateMap: new FakeMap() },
    { name: 's', type: 'state', valueMap: new FakeMap() },
  ]) {
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `class-instance map must not engage: ${slot.stateMap ? 'stateMap' : 'valueMap'}`);
    assert.equal(res.reason, 'invalid-config');
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
    }));
  }

  // Entry-level parity: templateId / fragmentSlotName trim semantics, knownTemplates shape.
  const badEntries = [
    { templateId: ' ' },
    { templateId: ' t' },
    { fragmentSlotName: ' ' },
    { fragmentSlotName: ' x' },
    { knownTemplates: 42 },
    { knownTemplates: 'x' },
    { knownTemplates: new FakeMap() },
  ];
  for (const extra of badEntries) {
    const entry = { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'text' }], ...extra };
    const forged = deepFreezeConfig({
      version: 1, enabled: true, enabledGames: ['boxhead'],
      components: { w: entry },
    });
    const res = resolveComponentOptIn(forged, 'boxhead', 'w');
    assert.equal(res.enabled, false, `forged entry must not resolve enabled: ${JSON.stringify(extra)}`);
    assert.equal(res.reason, 'invalid-config');
    assert.equal(isOptInEnabledForGame(forged, 'boxhead'), false);
    assert.throws(() => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'text' }], ...extra } },
    }));
  }

  // Component keys must be valid identifiers (authoritative check); reserved keys stay rejected.
  for (const key of ['bad key', ' leading', '9digit']) {
    const forgedComponents = {};
    Object.defineProperty(forgedComponents, key, {
      value: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'text' }] },
      enumerable: true,
    });
    const forged = deepFreezeConfig({ version: 1, enabled: true, enabledGames: ['boxhead'], components: forgedComponents });
    const res = resolveComponentOptIn(forged, 'boxhead', key);
    assert.equal(res.enabled, false, `invalid component key must not engage: ${JSON.stringify(key)}`);
    assert.equal(res.reason, 'invalid-config');
  }

  // Positive controls: boundary-valid forged clones still engage through the fallback path.
  const genuine = validateOptInConfig({
    enabled: true,
    enabledGames: ['boxhead'],
    components: {
      w: {
        templateId: 't', mode: 'ir',
        slots: [{ name: 'st', type: 'state', min: 0, max: 0, target: 'host', stateMap: { off: 0, on: 1 } }],
      },
      v: {
        templateId: 't', mode: 'reconcile',
        slots: [{ name: 'free', type: 'text', target: 'some.where' }],
        knownTemplates: { a: { templateId: 'x' } },
        fragmentSlotName: 'st',
      },
    },
  });
  const clone = deepFreezeConfig(JSON.parse(JSON.stringify(genuine)));
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'w').engaged, true);
  assert.equal(resolveComponentOptIn(clone, 'boxhead', 'v').engaged, true);
  // Null-prototype maps count as plain objects on both sides.
  const nullProtoMap = Object.assign(Object.create(null), { on: 1 });
  assert.doesNotThrow(() => validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'state', stateMap: nullProtoMap }] } },
  }));
  const forgedNullProto = deepFreezeConfig({
    version: 1, enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'ir', slots: [{ name: 's', type: 'state', stateMap: nullProtoMap }] } },
  });
  assert.equal(resolveComponentOptIn(forgedNullProto, 'boxhead', 'w').engaged, true);
});
