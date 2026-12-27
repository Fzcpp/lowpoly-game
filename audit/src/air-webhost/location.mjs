/**
 * Virtual location object backed by pure JS URL parsing (no host URL global).
 * `assign` / `replace` / `href` setter resolve relative references against the
 * current href and notify optional navigation hooks so the history stack stays
 * in sync with location navigation (`_applyHref` updates silently for history
 * traversal and pushState/replaceState). The `hash` / `search` / `pathname`
 * setters rewrite only that component of the current document URL (like real
 * Location setters, with an empty fragment/query clearing the component) and
 * navigate through the same hooks, so the history stack stays in sync; the
 * host layer turns a fragment-only change into a `hashchange` event.
 */
import { defaultBaseHref, parseUrl, resolveUrl } from './url.mjs';

const LOCATION_COMPONENTS = Object.freeze(['protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin']);
const LOCATION_WRITABLE = Object.freeze(['pathname', 'search', 'hash']);

function stripComponentPrefix(value, token) {
  const raw = String(value == null ? '' : value);
  return raw.startsWith(token) ? raw.slice(token.length) : raw;
}

function withComponent(current, prop, value) {
  const basePath = current.protocol + (current.href.startsWith(current.protocol + '//') ? '//' + current.host : '')
    + (current.pathname || '');
  if (prop === 'hash') {
    const fragment = stripComponentPrefix(value, '#');
    return basePath + (current.search || '') + (fragment === '' ? '' : '#' + fragment);
  }
  if (prop === 'search') {
    const query = stripComponentPrefix(value, '?');
    return basePath + (query === '' ? '' : '?' + query) + (current.hash || '');
  }
  const path = String(value == null ? '' : value);
  if (path === '') return current.href;
  const nextPath = path.startsWith('/') ? path : '/' + path.replace(/^\/+/, '');
  return current.protocol
    + (current.href.startsWith(current.protocol + '//') ? '//' + current.host : '')
    + nextPath + (current.search || '') + (current.hash || '');
}

/**
 * @param {string} [baseUrl]
 * @param {{ onAssign?: (nextHref: string, previousHref: string) => void, onReplace?: (nextHref: string, previousHref: string) => void }} [options]
 * @returns {{href:string,protocol:string,host:string,hostname:string,port:string,pathname:string,search:string,hash:string,origin:string,assign:(url:string)=>void,replace:(url:string)=>void,reload:()=>void,toString:()=>string}}
 */
export function createLocation(baseUrl, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const onAssign = typeof opts.onAssign === 'function' ? opts.onAssign : null;
  const onReplace = typeof opts.onReplace === 'function' ? opts.onReplace : null;
  const raw = baseUrl === undefined || baseUrl === null ? '' : String(baseUrl);
  let current = parseUrl(raw) || parseUrl(resolveUrl(raw, defaultBaseHref())) || parseUrl(defaultBaseHref());

  function applyUrl(input) {
    const resolved = resolveUrl(String(input == null ? '' : input), current.href);
    const parsed = parseUrl(resolved);
    if (parsed) current = parsed;
    return current.href;
  }

  function navigate(input) {
    const previous = current.href;
    const next = applyUrl(input);
    return { next, previous };
  }

  function componentNavigate(prop, value) {
    const { next, previous } = navigate(withComponent(current, prop, value));
    if (onAssign) onAssign(next, previous);
  }

  const loc = {
    assign(url) {
      const { next, previous } = navigate(url);
      if (onAssign) onAssign(next, previous);
    },
    replace(url) {
      const { next, previous } = navigate(url);
      if (onReplace) onReplace(next, previous);
    },
    reload() {},
    toString() { return current.href; },
    valueOf() { return current.href; },
  };
  Object.defineProperty(loc, '_applyHref', {
    enumerable: false,
    configurable: true,
    value(input) { return applyUrl(input); },
  });
  for (const prop of LOCATION_COMPONENTS) {
    const descriptor = {
      enumerable: true,
      configurable: true,
      get() { return current[prop]; },
    };
    if (LOCATION_WRITABLE.includes(prop)) {
      descriptor.set = (value) => { componentNavigate(prop, value); };
    }
    Object.defineProperty(loc, prop, descriptor);
  }
  Object.defineProperty(loc, 'href', {
    enumerable: true,
    configurable: true,
    get() { return current.href; },
    set(value) { loc.assign(String(value == null ? '' : value)); },
  });
  return loc;
}
