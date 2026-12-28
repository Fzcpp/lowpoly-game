import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateOptInConfig,
  deepFreeze,
  isOptInEnabledForGame,
  resolveComponentOptIn,
} from '../../src/opt-in/index.mjs';

// M1153 invariant hardening for src/opt-in/config.mjs.
// These tests pin the safe-value surface: hostile getters must not leak
// foreign errors or flip modes mid-validation, error formatting must not
// invoke user code, and every u32/index surface must be range-checked on
// every map (not just the first), with -0 normalized to +0.

const slotConfig = (slot) => ({
  enabled: true,
  enabledGames: ['boxhead'],
  components: { w: { templateId: 't', mode: 'ir', slots: [slot] } },
});

const withGetter = (target, key, get, extra = {}) => {
  Object.defineProperty(target, key, { enumerable: true, configurable: true, get, ...extra });
  return target;
};

test('M1153 hostile field values never invoke user toString/primitive conversion in error paths', () => {
  const hostile = { toString() { throw new Error('SENTINEL_TOSTRING'); } };
  assert.throws(
    () => validateOptInConfig(slotConfig({ name: 's', type: hostile })),
    (err) => err instanceof Error && err.message.includes('type must be one of')
      && !err.message.includes('SENTINEL_TOSTRING'),
  );
  const hostileVersion = { toString() { throw new Error('SENTINEL_VERSION'); } };
  assert.throws(
    () => validateOptInConfig({ version: hostileVersion, enabledGames: ['boxhead'], components: {} }),
    (err) => err instanceof RangeError && !err.message.includes('SENTINEL_VERSION'),
  );
  // No toString/valueOf at all (null-prototype object): original crashed with
  // TypeError "Cannot convert object to primitive value"; the hardened path
  // must surface the domain error instead.
  assert.throws(
    () => validateOptInConfig(slotConfig({ name: 's', type: Object.create(null) })),
    (err) => err instanceof Error && err.message.includes('type must be one of'),
  );
  assert.throws(
    () => validateOptInConfig({ version: 1n, enabledGames: ['boxhead'], components: {} }),
    (err) => err instanceof RangeError && err.message.includes('1n'),
  );
  assert.throws(
    () => validateOptInConfig({ version: Symbol('v1153'), enabledGames: ['boxhead'], components: {} }),
    (err) => err instanceof RangeError && err.message.includes('Symbol(v1153)'),
  );
});

test('M1153 -0 is normalized to +0 on every numeric surface (value and identity)', () => {
  const slot = validateOptInConfig(slotConfig({
    name: 's', type: 'state', index: -0, min: -0, max: -0, width: 5,
    stateMap: { on: -0 },
  })).components.w.slots[0];
  assert.equal(Object.is(slot.index, -0), false);
  assert.equal(Object.is(slot.min, -0), false);
  assert.equal(Object.is(slot.max, -0), false);
  assert.equal(Object.is(slot.stateMap.on, -0), false);
  assert.equal(slot.index + 0, 0);

  const budgetCfg = validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    budget: { maxL3PerWindow: -0 },
    components: {},
  });
  assert.equal(Object.is(budgetCfg.budget.maxL3PerWindow, -0), false);

  // Forged path must agree: a deep-frozen normalized-shaped config with -0
  // index is still recognized (raw -0 snapshot is not the hardened output,
  // but the value domain is unchanged: it is a valid u32).
  const frozen = (() => {
    const raw = slotConfig({ name: 's', type: 'state', index: -0, stateMap: { on: 1 } });
    const deep = (v) => { if (v && typeof v === 'object') { for (const k of Object.keys(v)) deep(v[k]); Object.freeze(v); } return v; };
    return deep(raw);
  })();
  assert.equal(resolveComponentOptIn(frozen, 'boxhead', 'w').engaged, true);
});

test('M1153 slot index and budget counters are bounded to the u32/array-index domain', () => {
  for (const bad of [2 ** 53, 2 ** 32, 1e9 * 1e9, Number.MAX_SAFE_INTEGER]) {
    assert.throws(
      () => validateOptInConfig(slotConfig({ name: 's', type: 'text', index: bad })),
      (err) => err instanceof RangeError && err.message.includes('index'),
      `index ${bad} must be rejected`,
    );
  }
  assert.doesNotThrow(() => validateOptInConfig(slotConfig({ name: 's', type: 'text', index: 0xfffffffe })));
  assert.doesNotThrow(() => validateOptInConfig(slotConfig({ name: 's', type: 'text', index: 0xffffffff })));

  assert.throws(
    () => validateOptInConfig({
      enabled: true, enabledGames: ['boxhead'],
      budget: { maxL3PerWindow: 2 ** 53 },
      components: {},
    }),
    (err) => err instanceof RangeError && err.message.includes('maxL3PerWindow'),
  );
  assert.doesNotThrow(() => validateOptInConfig({
    enabled: true, enabledGames: ['boxhead'],
    budget: { maxL3PerWindow: 0xffffffff },
    components: {},
  }));
});

test('M1153 every map is u32-checked, including the non-primary map and non-state slots', () => {
  // Both maps present, secondary map out of domain: the pre-hardening code
  // only checked (stateMap || valueMap), so this was silently admitted.
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'text', stateMap: { a: 1 }, valueMap: { b: 0x100000000 },
    })),
    (err) => err instanceof RangeError && err.message.includes('valueMap'),
  );
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'progress', valueMap: { b: 0x100000000 },
    })),
    (err) => err instanceof RangeError && err.message.includes('valueMap'),
  );
  assert.throws(
    () => validateOptInConfig(slotConfig({
      name: 's', type: 'text', stateMap: { a: 0x100000000 },
    })),
    (err) => err instanceof RangeError && err.message.includes('stateMap'),
  );
  // String/boolean map values stay admitted (documented behavior).
  assert.doesNotThrow(() => validateOptInConfig(slotConfig({
    name: 's', type: 'text', valueMap: { label: 'x', flag: true },
  })));
});

test('M1153 throwing getters surface as TypeError (never the foreign error object) and never flip mode', () => {
  const boom = new Error('SENTINEL_ENABLED_GETTER');
  const cfg = withGetter({ enabledGames: ['boxhead'], components: {} }, 'enabled', () => { throw boom; });
  assert.throws(
    () => validateOptInConfig(cfg),
    (err) => err instanceof TypeError && err !== boom && !String(err.message).includes('SENTINEL_ENABLED_GETTER'),
  );

  const slotBoom = new Error('SENTINEL_TYPE_GETTER');
  const slot = withGetter({ name: 's' }, 'type', () => { throw slotBoom; });
  assert.throws(
    () => validateOptInConfig(slotConfig(slot)),
    (err) => err instanceof TypeError && err !== slotBoom,
  );

  const mapBoom = new Error('SENTINEL_MAP_GETTER');
  const map = withGetter({}, 'on', () => { throw mapBoom; });
  assert.throws(
    () => validateOptInConfig(slotConfig({ name: 's', type: 'state', stateMap: map })),
    (err) => err instanceof TypeError && err !== mapBoom,
  );

  const optsBoom = new Error('SENTINEL_OPTS_GETTER');
  const opts = withGetter({}, 'allowedGames', () => { throw optsBoom; });
  assert.throws(
    () => validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: {} }, opts),
    (err) => err instanceof TypeError && err !== optsBoom,
  );

  // The fail-closed read paths agree: resolve/isEnabled must not throw.
  const good = validateOptInConfig({ enabled: true, enabledGames: ['boxhead'], components: { w: { templateId: 't', mode: 'ir', slots: ['s'] } } });
  assert.equal(resolveComponentOptIn(good, 'boxhead', 'w', opts).engaged, false);
  assert.equal(isOptInEnabledForGame(good, 'boxhead', opts), false);
});

test('M1153 read-once memoization: a flipping getter cannot change the validated mode', () => {
  let reads = 0;
  const entry = { templateId: 't', slots: ['s'] };
  Object.defineProperty(entry, 'mode', {
    enumerable: true,
    configurable: true,
    get() { reads += 1; return reads <= 1 ? 'ir' : 'off'; },
  });
  const cfg = { enabled: true, enabledGames: ['boxhead'], components: { w: entry } };
  const out = validateOptInConfig(cfg);
  // Whichever value the first read produced must be the validated mode, and
  // the validated config must be internally consistent (mode ir requires a
  // slot, mode off is the disabled sentinel shape).
  assert.ok(out.components.w.mode === 'ir' || out.components.w.mode === 'off');
  if (out.components.w.mode === 'ir') {
    assert.equal(out.components.w.slots.length, 1);
  }
  // The getter must have been sampled through the memoizing wrapper: reads
  // during validation stay bounded (no repeated re-reads per access).
  assert.ok(reads <= 6, `getter sampled ${reads} times during validation`);
});

test('M1153 deepFreeze validates its seen argument and never invokes getters', () => {
  assert.throws(() => deepFreeze({ a: 1 }, null), TypeError);
  assert.throws(() => deepFreeze({ a: 1 }, {}), TypeError);
  assert.throws(() => deepFreeze({ a: 1 }, new Set()), TypeError);

  let getterCalls = 0;
  const obj = {};
  Object.defineProperty(obj, 'boom', {
    enumerable: true,
    configurable: true,
    get() { getterCalls += 1; throw new Error('SENTINEL_FREEZE_GETTER'); },
  });
  Object.defineProperty(obj, 'plain', { value: { nested: 1 }, enumerable: true, writable: true, configurable: true });
  const frozen = deepFreeze(obj);
  assert.equal(getterCalls, 0, 'deepFreeze must read data descriptors, not getters');
  assert.ok(Object.isFrozen(frozen));
  assert.ok(Object.isFrozen(frozen.plain));

  // Cyclic structures still freeze (seen-set contract unchanged).
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const out = deepFreeze(cyclic);
  assert.ok(Object.isFrozen(out));
  assert.equal(out.self, out);
});

test('M1153 cyclic knownTemplates items are deep-copied to an acyclic snapshot (no caller freeze)', () => {
  const item = { templateId: 'x' };
  item.self = item;
  const cfg = {
    enabled: true, enabledGames: ['boxhead'],
    components: { w: { templateId: 't', mode: 'reconcile', slots: [], knownTemplates: [item] } },
  };
  const out = validateOptInConfig(cfg);
  const snapItem = out.components.w.knownTemplates[0];
  assert.equal(Object.isFrozen(item), false, 'caller item must stay unfrozen');
  assert.ok(Object.isFrozen(snapItem), 'snapshot item must be frozen');
  // The snapshot must not preserve the caller's cycle by identity.
  assert.notEqual(snapItem.self, item);
  assert.notEqual(snapItem.self, snapItem);
});
