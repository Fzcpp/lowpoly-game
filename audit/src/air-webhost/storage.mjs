/**
 * In-memory Web Storage implementation (Map-backed, insertion ordered) and
 * resolver for an injected host localStorage implementation.
 *
 * WHATWG Storage surface: length / key(index) / getItem(key) /
 * setItem(key, value) / removeItem(key) / clear(), reached by games through
 * host.localStorage and host.sessionStorage (host.mjs wires these in as
 * window.localStorage / window.sessionStorage). This module also resolves
 * an injected storage-like implementation or a plain-object seed.
 *
 * Conversion contract (deliberate divergence from Web IDL, load-bearing for
 * the AIR host): keys and values go through a guarded String() that NEVER
 * throws through the host boundary — a throwing toString/toPrimitive, a
 * Symbol, or a null-prototype object without toString yields the empty
 * string, mirroring the safeString guards in other air-* modules. Plain
 * String() would instead propagate the host-side exception into guest game
 * code. Numbers, booleans, null and undefined still coerce exactly as
 * String() does ("undefined", "null"), which matches the Web IDL DOMString
 * conversion the existing tests pin; missing keys return null (strict),
 * never undefined, and "" is a stored value distinct from missing.
 *
 * Named access (storage.foo) goes through a Proxy: reads, writes,
 * deletes, the `in` operator and enumeration resolve stored keys exactly
 * as the WHATWG named getter/setter/deleter and legacy-platform-object
 * [[OwnPropertyKeys]] do. Built-in member names (length, getItem, ...)
 * always win over stored keys under the same name. Because the Proxy
 * target is an extensible plain object whose own properties are all
 * configurable, the traps can report stored keys as own properties
 * without tripping Proxy invariants.
 */

function safeDomString(value) {
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return '';
  }
}

function toStorageIndex(index) {
  let n;
  try {
    n = Number(index);
  } catch {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  return Math.trunc(n) >>> 0;
}

/**
 * @param {object|Map|Array<[string,string]>} [initial]
 */
export function createMemoryStorage(initial) {
  const map = new Map();
  const seed = (key, value) => {
    map.set(safeDomString(key), safeDomString(value));
  };
  if (initial instanceof Map) {
    for (const [k, v] of initial) seed(k, v);
  } else if (Array.isArray(initial)) {
    for (const pair of initial) {
      if (Array.isArray(pair) && pair.length >= 2) seed(pair[0], pair[1]);
    }
  } else if (initial && typeof initial === 'object') {
    for (const key of Object.keys(initial)) {
      let value;
      try {
        value = initial[key];
      } catch {
        continue;
      }
      seed(key, value);
    }
  }
  const storage = {
    get length() { return map.size; },
    key(index) {
      const i = toStorageIndex(index);
      if (i === null || i >= map.size) return null;
      let n = 0;
      for (const key of map.keys()) {
        if (n === i) return key;
        n += 1;
      }
      return null;
    },
    getItem(key) {
      const k = safeDomString(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      map.set(safeDomString(key), safeDomString(value));
    },
    removeItem(key) {
      map.delete(safeDomString(key));
    },
    clear() {
      map.clear();
    },
  };
  const stored = (key) => (map.has(key) ? map.get(key) : null);
  return new Proxy(storage, {
    get(target, prop) {
      if (typeof prop === 'string' && !(prop in target)) {
        const value = stored(prop);
        if (value !== null) return value;
      }
      return Reflect.get(target, prop);
    },
    set(target, prop, value) {
      if (typeof prop === 'string' && !(prop in target)) {
        storage.setItem(prop, value);
        return true;
      }
      if (typeof prop === 'string' && (prop in target)) return true;
      return Reflect.set(target, prop, value);
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'string' && !(prop in target)) {
        storage.removeItem(prop);
        return true;
      }
      if (typeof prop === 'string' && (prop in target)) return true;
      return Reflect.deleteProperty(target, prop);
    },
    ownKeys(target) {
      if (!Object.isExtensible(target)) return Reflect.ownKeys(target);
      const keys = [];
      for (let i = 0; i < target.length; i += 1) {
        const key = target.key(i);
        if (key !== null && !(key in target)) keys.push(key);
      }
      return [...keys, ...Reflect.ownKeys(target)];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string' && !(prop in target)) {
        const value = stored(prop);
        if (value !== null) {
          return { value, writable: true, enumerable: true, configurable: true };
        }
        return undefined;
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    has(target, prop) {
      if (typeof prop === 'string' && !(prop in target)) {
        return stored(prop) !== null;
      }
      return Reflect.has(target, prop);
    },
  });
}

function isStorageLike(value) {
  return !!value && typeof value === 'object'
    && typeof value.getItem === 'function'
    && typeof value.setItem === 'function'
    && typeof value.removeItem === 'function';
}

function resolveStorage(options, env, name) {
  const opts = options && typeof options === 'object' ? options : {};
  if (isStorageLike(opts[name])) return opts[name];
  if (env && isStorageLike(env[name])) return env[name];
  let seed;
  if (opts[name] !== undefined && !isStorageLike(opts[name])) seed = opts[name];
  else if (env && env[name] !== undefined && !isStorageLike(env[name])) seed = env[name];
  return createMemoryStorage(seed);
}

/**
 * Resolve localStorage: explicit injected implementation -> env.localStorage ->
 * in-memory fallback. Plain object initial content is accepted as a seed.
 * @param {object} options
 * @param {object} env
 */
export function resolveLocalStorage(options, env) {
  return resolveStorage(options, env, 'localStorage');
}

/**
 * Resolve sessionStorage with the same injection/seed rules as localStorage,
 * backed by its own memory store so the two areas stay isolated.
 * @param {object} options
 * @param {object} env
 */
export function resolveSessionStorage(options, env) {
  return resolveStorage(options, env, 'sessionStorage');
}
