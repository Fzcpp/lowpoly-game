import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createMemoryStorage,
  resolveLocalStorage,
  resolveSessionStorage,
} from '../../src/air-webhost/index.mjs';

test('getItem of a missing key returns strict null, never undefined', () => {
  const storage = createMemoryStorage();
  assert.equal(storage.getItem('missing'), null);
  assert.equal(storage.getItem('missing') === null, true);
  assert.equal(storage.getItem('missing') === undefined, false);
  storage.setItem('present', '1');
  assert.equal(storage.getItem('absent'), null);
  storage.removeItem('present');
  assert.equal(storage.getItem('present'), null);
});

test('empty string value is stored and distinct from a missing key', () => {
  const storage = createMemoryStorage();
  storage.setItem('empty', '');
  assert.equal(storage.getItem('empty'), '');
  assert.equal(storage.getItem('empty') === null, false);
  assert.equal('empty' in storage, true);
  assert.equal(storage.length, 1);
  assert.equal(storage.key(0), 'empty');
  assert.equal(storage.getItem('never-set'), null);
  assert.equal('never-set' in storage, false);
});

test('setItem coerces keys and values with DOMString conversion', () => {
  const storage = createMemoryStorage();
  storage.setItem('undef', undefined);
  storage.setItem('nully', null);
  storage.setItem('num', 42);
  storage.setItem('bool', true);
  storage.setItem(7, 'seven');
  storage.setItem(null, 'null-key');
  storage.setItem(undefined, 'undefined-key');
  assert.equal(storage.getItem('undef'), 'undefined');
  assert.equal(storage.getItem('nully'), 'null');
  assert.equal(storage.getItem('num'), '42');
  assert.equal(storage.getItem('bool'), 'true');
  assert.equal(storage.getItem('7'), 'seven');
  assert.equal(storage.getItem(null), 'null-key');
  assert.equal(storage.getItem('null'), 'null-key');
  assert.equal(storage.getItem(undefined), 'undefined-key');
  assert.equal(storage.getItem('undefined'), 'undefined-key');
  assert.equal(storage.length, 7);
});

test('removeItem of a non-existent key is a silent no-op', () => {
  const storage = createMemoryStorage({ kept: '1' });
  assert.doesNotThrow(() => storage.removeItem('never-existed'));
  assert.doesNotThrow(() => storage.removeItem(''));
  assert.equal(storage.length, 1);
  assert.equal(storage.getItem('kept'), '1');
  storage.removeItem('kept');
  assert.doesNotThrow(() => storage.removeItem('kept'));
  assert.equal(storage.length, 0);
});

test('key(index) is consistent with length across inserts, overwrites and removals', () => {
  const storage = createMemoryStorage();
  storage.setItem('a', '1');
  storage.setItem('b', '2');
  storage.setItem('c', '3');
  assert.equal(storage.key(0), 'a');
  assert.equal(storage.key(1), 'b');
  assert.equal(storage.key(2), 'c');
  assert.equal(storage.key(3), null);

  storage.removeItem('a');
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'b');
  assert.equal(storage.key(1), 'c');
  assert.equal(storage.key(2), null);

  storage.setItem('b', '2-updated');
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'b');
  assert.equal(storage.getItem('b'), '2-updated');

  storage.removeItem('missing');
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'b');

  const seen = [];
  for (let i = 0; i < storage.length; i += 1) seen.push(storage.key(i));
  assert.deepEqual(seen, ['b', 'c']);
});

test('clear() empties every key consistently', () => {
  const storage = createMemoryStorage({ a: '1', b: '' });
  storage.setItem('c', '3');
  assert.equal(storage.length, 3);
  storage.clear();
  assert.equal(storage.length, 0);
  assert.equal(storage.getItem('a'), null);
  assert.equal(storage.getItem('b'), null);
  assert.equal(storage.key(0), null);
  assert.doesNotThrow(() => storage.clear());
  assert.equal(storage.length, 0);
});

test('key(index) truncates like Web IDL unsigned long and never throws on hostile input', () => {
  const storage = createMemoryStorage({ first: '1', second: '2' });
  assert.equal(storage.key(0.9), 'first');
  assert.equal(storage.key(1.9), 'second');
  assert.equal(storage.key('0'), 'first');
  assert.equal(storage.key('1'), 'second');
  assert.equal(storage.key(-1), null);
  assert.equal(storage.key(-0.5), 'first');
  assert.equal(storage.key(Number.NaN), null);
  assert.equal(storage.key(Number.POSITIVE_INFINITY), null);
  assert.equal(storage.key(Number.NEGATIVE_INFINITY), null);
  assert.equal(storage.key(2), null);
  assert.equal(storage.key(2 ** 32), 'first');
  assert.equal(storage.key(4294967297), 'second');
  assert.equal(storage.key(Symbol('idx')), null);
  assert.equal(storage.key({ valueOf() { throw new Error('idx boom'); } }), null);
  assert.equal(storage.key(Object.create(null)), null);
  assert.equal(storage.key(0n), 'first');
});

test('throwing toString/toPrimitive and other hostile inputs never throw through the host boundary', () => {
  const storage = createMemoryStorage();
  const throwingToString = { toString() { throw new Error('toString boom'); } };
  const throwingToPrimitive = { [Symbol.toPrimitive]() { throw new Error('toPrimitive boom'); } };
  const nullPrototype = Object.create(null);

  assert.doesNotThrow(() => storage.getItem(throwingToString));
  assert.equal(storage.getItem(throwingToString), null);
  assert.doesNotThrow(() => storage.getItem(throwingToPrimitive));
  assert.equal(storage.getItem(throwingToPrimitive), null);
  assert.doesNotThrow(() => storage.getItem(nullPrototype));
  assert.equal(storage.getItem(nullPrototype), null);
  assert.doesNotThrow(() => storage.getItem(Symbol('sym')));

  assert.doesNotThrow(() => storage.setItem('hostile-value', throwingToString));
  assert.equal(storage.getItem('hostile-value'), '');
  assert.doesNotThrow(() => storage.setItem('hostile-value-2', throwingToPrimitive));
  assert.equal(storage.getItem('hostile-value-2'), '');
  assert.doesNotThrow(() => storage.setItem('hostile-value-3', nullPrototype));
  assert.equal(storage.getItem('hostile-value-3'), '');

  const lengthBefore = storage.length;
  assert.doesNotThrow(() => storage.setItem(throwingToString, 'hostile-key'));
  assert.equal(storage.getItem(''), 'hostile-key');
  assert.equal(storage.getItem(throwingToString), 'hostile-key');
  assert.equal(storage.length, lengthBefore + 1);

  assert.doesNotThrow(() => storage.removeItem(throwingToString));
  assert.equal(storage.getItem(''), null);

  assert.doesNotThrow(() => { storage.namedHostile = throwingToString; });
  assert.equal(storage.getItem('namedHostile'), '');
  assert.equal(storage.namedHostile, '');

  assert.doesNotThrow(() => storage.key(throwingToString));
  assert.equal(storage.key(throwingToString), null);
});

test('seed constructors survive hostile keys, values and throwing getters', () => {
  const throwingToString = { toString() { throw new Error('seed boom'); } };

  const fromMap = createMemoryStorage(new Map([[throwingToString, 'map-hostile'], ['good', 2]]));
  assert.equal(fromMap.getItem(''), 'map-hostile');
  assert.equal(fromMap.getItem('good'), '2');
  assert.equal(fromMap.length, 2);

  const fromArray = createMemoryStorage([['arr-hostile', throwingToString], ['arr-good', '2']]);
  assert.equal(fromArray.getItem('arr-hostile'), '');
  assert.equal(fromArray.getItem('arr-good'), '2');

  const fromObject = createMemoryStorage({
    get exploding() { throw new Error('getter boom'); },
    ok: 1,
  });
  assert.equal(fromObject.getItem('exploding'), null);
  assert.equal(fromObject.getItem('ok'), '1');
  assert.equal(fromObject.length, 1);

  assert.doesNotThrow(() => createMemoryStorage(new Map([[Symbol('s'), Symbol('v')]])));
});

test('JSON round-trip of saved settings survives a session boundary (tutorial flag pattern)', () => {
  const settingsKey = 'crossy-road-tutorial-v1';
  const firstSession = createMemoryStorage();
  assert.equal(firstSession.getItem(settingsKey), null);

  const settings = { dismissed: true, level: 3, muted: false, name: '中文' };
  firstSession.setItem(settingsKey, JSON.stringify(settings));
  assert.deepEqual(JSON.parse(firstSession.getItem(settingsKey)), settings);

  const persisted = firstSession.getItem(settingsKey);
  const secondSession = createMemoryStorage({ [settingsKey]: persisted });
  assert.deepEqual(JSON.parse(secondSession.getItem(settingsKey)), settings);
  assert.equal(secondSession.getItem('missing-setting'), null);
  assert.deepEqual(JSON.parse(secondSession.getItem(settingsKey) ?? '{}'), settings);
});

test('named property access reads, writes and deletes stored keys; built-ins always win', () => {
  const storage = createMemoryStorage({ alpha: '1', beta: 2 });
  assert.equal(storage.alpha, '1');
  assert.equal(storage.beta, '2');
  assert.equal(storage.missing, undefined);
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(typeof storage.setItem, 'function');
  assert.equal(typeof storage.removeItem, 'function');
  assert.equal(typeof storage.key, 'function');
  assert.equal(typeof storage.clear, 'function');
  assert.equal(storage.length, 2);

  storage.gamma = 3;
  assert.equal(storage.getItem('gamma'), '3');
  assert.equal(storage.gamma, '3');
  assert.equal(storage.length, 3);
  assert.equal(storage.key(2), 'gamma');

  storage.alpha = 'updated';
  assert.equal(storage.getItem('alpha'), 'updated');
  assert.equal(storage.alpha, 'updated');

  assert.equal(delete storage.gamma, true);
  assert.equal(storage.getItem('gamma'), null);
  assert.equal(storage.gamma, undefined);
  assert.equal(storage.length, 2);

  storage.getItem = 'shadow-attempt';
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(storage.getItem('alpha'), 'updated');
  storage.length = 999;
  assert.equal(storage.length, 2);
  delete storage.getItem;
  assert.equal(typeof storage.getItem, 'function');
  assert.equal(storage.getItem('alpha'), 'updated');
});

test('stored keys shadowing Object.prototype members stay reachable via getItem/key', () => {
  const storage = createMemoryStorage();
  storage.setItem('constructor', 'c1');
  storage.setItem('toString', 't1');
  storage.setItem('hasOwnProperty', 'h1');
  storage.setItem('__proto__', 'p1');

  assert.equal(storage.getItem('constructor'), 'c1');
  assert.equal(storage.getItem('toString'), 't1');
  assert.equal(storage.getItem('hasOwnProperty'), 'h1');
  assert.equal(storage.getItem('__proto__'), 'p1');
  assert.equal(typeof storage.constructor, 'function');
  assert.equal(typeof storage.toString, 'function');
  assert.equal(typeof storage.hasOwnProperty, 'function');
  assert.equal(Object.prototype.p1, undefined);
  assert.equal({}.p1, undefined);

  assert.equal(storage.key(0), 'constructor');
  assert.equal(storage.key(1), 'toString');
  assert.equal(storage.key(2), 'hasOwnProperty');
  assert.equal(storage.key(3), '__proto__');
  assert.equal(storage.length, 4);
});

test('enumeration surfaces stored keys with descriptors and the in operator', () => {
  const storage = createMemoryStorage({ alpha: '1', beta: '' });
  const keys = Object.keys(storage);
  assert.deepEqual(keys.slice(0, 2), ['alpha', 'beta']);
  assert.equal(keys.includes('getItem'), true);
  assert.equal(keys.includes('length'), true);
  assert.equal('alpha' in storage, true);
  assert.equal('beta' in storage, true);
  assert.equal('gamma' in storage, false);
  assert.equal('getItem' in storage, true);
  assert.equal('length' in storage, true);

  assert.deepEqual(Object.getOwnPropertyDescriptor(storage, 'alpha'), {
    value: '1', writable: true, enumerable: true, configurable: true,
  });
  assert.deepEqual(Object.getOwnPropertyDescriptor(storage, 'beta'), {
    value: '', writable: true, enumerable: true, configurable: true,
  });
  assert.equal(Object.getOwnPropertyDescriptor(storage, 'gamma'), undefined);
  assert.equal(Object.hasOwn(storage, 'alpha'), true);
  assert.equal(Object.hasOwn(storage, 'gamma'), false);

  const entries = Object.entries(storage).filter(([k]) => k === 'alpha' || k === 'beta');
  assert.deepEqual(entries, [['alpha', '1'], ['beta', '']]);

  storage.removeItem('beta');
  assert.equal('beta' in storage, false);
  assert.equal(Object.keys(storage).includes('beta'), false);
  assert.equal(Object.getOwnPropertyDescriptor(storage, 'beta'), undefined);
});

test('two memory storages are fully isolated; a shared backing instance shares across handles', () => {
  const a = createMemoryStorage();
  const b = createMemoryStorage();
  a.setItem('shared-name', 'from-a');
  assert.equal(a.getItem('shared-name'), 'from-a');
  assert.equal(b.getItem('shared-name'), null);
  assert.equal(b.length, 0);
  b.setItem('shared-name', 'from-b');
  assert.equal(a.getItem('shared-name'), 'from-a');
  a.clear();
  assert.equal(a.length, 0);
  assert.equal(b.getItem('shared-name'), 'from-b');

  const backing = createMemoryStorage({ seeded: 'yes' });
  const handleOne = resolveLocalStorage({ localStorage: backing });
  const handleTwo = resolveLocalStorage({ localStorage: backing });
  assert.equal(handleOne, backing);
  assert.equal(handleTwo, backing);
  handleOne.setItem('via-one', '1');
  assert.equal(handleTwo.getItem('via-one'), '1');
  assert.equal(backing.getItem('via-one'), '1');
});

test('resolveLocalStorage and resolveSessionStorage keep local and session areas separate', () => {
  const local = resolveLocalStorage({}, {});
  const session = resolveSessionStorage({}, {});
  assert.notEqual(local, session);
  local.setItem('level', 'local-level');
  session.setItem('level', 'session-level');
  assert.equal(local.getItem('level'), 'local-level');
  assert.equal(session.getItem('level'), 'session-level');
  session.removeItem('level');
  assert.equal(session.getItem('level'), null);
  assert.equal(local.getItem('level'), 'local-level');

  const freshLocal = resolveLocalStorage({}, {});
  const freshSession = resolveSessionStorage({}, {});
  assert.equal(freshLocal.getItem('level'), null);
  assert.equal(freshSession.getItem('level'), null);
  assert.equal(freshLocal.length, 0);
  assert.equal(freshSession.length, 0);
});

test('resolvers pass through injected storage-like implementations unchanged', () => {
  const injected = {
    getItem(key) { return 'v:' + String(key); },
    setItem() {},
    removeItem() {},
  };
  assert.equal(resolveLocalStorage({ localStorage: injected }), injected);
  assert.equal(resolveLocalStorage(null, { localStorage: injected }), injected);
  assert.equal(resolveSessionStorage({ sessionStorage: injected }), injected);
  assert.equal(resolveSessionStorage(null, { sessionStorage: injected }), injected);
  assert.equal(injected.getItem('k'), 'v:k');
});

test('resolvers seed plain-object, Map and array content including hostile values', () => {
  const throwingToString = { toString() { throw new Error('resolve boom'); } };

  const seededLocal = resolveLocalStorage({ localStorage: { prefill: 'yes', count: 2 } });
  assert.equal(seededLocal.getItem('prefill'), 'yes');
  assert.equal(seededLocal.getItem('count'), '2');
  assert.equal(seededLocal.length, 2);

  const seededSession = resolveSessionStorage(null, { sessionStorage: { seed: 'yes' } });
  assert.equal(seededSession.getItem('seed'), 'yes');
  assert.equal(seededSession.seed, 'yes');

  const envSeeded = resolveLocalStorage(null, { localStorage: [['a', '1']] });
  assert.equal(envSeeded.getItem('a'), '1');

  assert.doesNotThrow(() => resolveLocalStorage({ localStorage: { hostile: throwingToString } }));
  assert.equal(resolveLocalStorage({ localStorage: { hostile: throwingToString } }).getItem('hostile'), '');
});
