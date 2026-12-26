/**
 * Virtual location object backed by pure JS URL parsing (no host URL global).
 * `assign` / `replace` / `href` setter resolve relative references against the current href.
 */
import { defaultBaseHref, parseUrl, resolveUrl } from './url.mjs';

const LOCATION_COMPONENTS = Object.freeze(['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin']);

/**
 * @param {string} [baseUrl]
 * @returns {{href:string,protocol:string,host:string,hostname:string,port:string,pathname:string,search:string,hash:string,origin:string,assign:(url:string)=>void,replace:(url:string)=>void,reload:()=>void,toString:()=>string}}
 */
export function createLocation(baseUrl) {
  const raw = baseUrl === undefined || baseUrl === null ? '' : String(baseUrl);
  let current = parseUrl(raw) || parseUrl(resolveUrl(raw, defaultBaseHref())) || parseUrl(defaultBaseHref());

  function navigate(input) {
    const resolved = resolveUrl(String(input == null ? '' : input), current.href);
    const parsed = parseUrl(resolved);
    if (parsed) current = parsed;
    return current.href;
  }

  const loc = {
    assign(url) { navigate(url); },
    replace(url) { navigate(url); },
    reload() {},
    toString() { return current.href; },
    valueOf() { return current.href; },
  };
  for (const prop of LOCATION_COMPONENTS) {
    Object.defineProperty(loc, prop, {
      enumerable: true,
      configurable: true,
      get() { return current[prop]; },
    });
  }
  Object.defineProperty(loc, 'href', {
    enumerable: true,
    configurable: true,
    get() { return current.href; },
    set(value) { navigate(value); },
  });
  return loc;
}
