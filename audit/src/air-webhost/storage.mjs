/**
 * In-memory Web Storage implementation (Map-backed, insertion ordered) and
 * resolver for an injected host localStorage implementation.
 */

/**
 * @param {object|Map|Array<[string,string]>} [initial]
 */
export function createMemoryStorage(initial) {
  const map = new Map();
  if (initial instanceof Map) {
    for (const [k, v] of initial) map.set(String(k), String(v));
  } else if (Array.isArray(initial)) {
    for (const pair of initial) {
      if (Array.isArray(pair) && pair.length >= 2) map.set(String(pair[0]), String(pair[1]));
    }
  } else if (initial && typeof initial === 'object') {
    for (const key of Object.keys(initial)) map.set(String(key), String(initial[key]));
  }
  return {
    get length() { return map.size; },
    key(index) {
      const i = Number(index);
      if (!Number.isInteger(i) || i < 0 || i >= map.size) return null;
      let n = 0;
      for (const key of map.keys()) {
        if (n === i) return key;
        n += 1;
      }
      return null;
    },
    getItem(key) {
      const k = String(key);
      return map.has(k) ? map.get(k) : null;
    },
    setItem(key, value) {
      map.set(String(key), String(value));
    },
    removeItem(key) {
      map.delete(String(key));
    },
    clear() {
      map.clear();
    },
  };
}

function isStorageLike(value) {
  return !!value && typeof value === 'object'
    && typeof value.getItem === 'function'
    && typeof value.setItem === 'function'
    && typeof value.removeItem === 'function';
}

/**
 * Resolve localStorage: explicit injected implementation -> env.localStorage ->
 * in-memory fallback. Plain object initial content is accepted as a seed.
 * @param {object} options
 * @param {object} env
 */
export function resolveLocalStorage(options, env) {
  const opts = options && typeof options === 'object' ? options : {};
  if (isStorageLike(opts.localStorage)) return opts.localStorage;
  if (env && isStorageLike(env.localStorage)) return env.localStorage;
  const seed = isStorageLike(opts.localStorage)
    ? null
    : (opts.localStorage !== undefined ? opts.localStorage : (env && env.localStorage !== undefined && !isStorageLike(env.localStorage) ? env.localStorage : undefined));
  return createMemoryStorage(seed);
}
