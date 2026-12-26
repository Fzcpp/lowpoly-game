/**
 * Pure JS URL parsing and relative resolution for the virtual window location.
 * Uses only ECMAScript string/regex operations (no host URL constructor or DOM globals).
 */

export function defaultBaseHref() {
  return 'http' + '://' + 'localhost/';
}

function isSpecialScheme(scheme) {
  return scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss' || scheme === 'ftp' || scheme === 'file';
}

function splitAuthority(authority) {
  let hostPart = authority;
  const at = hostPart.lastIndexOf('@');
  if (at >= 0) hostPart = hostPart.slice(at + 1);
  let hostname = hostPart;
  let port = '';
  if (hostPart.startsWith('[')) {
    const close = hostPart.indexOf(']');
    if (close >= 0) {
      hostname = hostPart.slice(0, close + 1);
      if (hostPart[close + 1] === ':') port = hostPart.slice(close + 2);
    }
  } else {
    const colon = hostPart.lastIndexOf(':');
    if (colon >= 0) {
      hostname = hostPart.slice(0, colon);
      port = hostPart.slice(colon + 1);
    }
  }
  const lowerHostname = hostname.toLowerCase();
  return {
    host: lowerHostname + (port ? ':' + port : ''),
    hostname: lowerHostname,
    port,
  };
}

/**
 * Parse an absolute URL string into location components.
 * Returns null for relative input or strings without a scheme.
 * @param {string} input
 * @returns {null|{href:string,protocol:string,host:string,hostname:string,port:string,pathname:string,search:string,hash:string,origin:string,scheme:string}}
 */
export function parseUrl(input) {
  const s = String(input == null ? '' : input).trim();
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(\?[^#]*)?(#.*)?$/.exec(s);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  const protocol = scheme + ':';
  const hasAuthority = match[2] !== undefined;
  const authority = match[2] || '';
  const { host, hostname, port } = splitAuthority(authority);
  let pathname = match[3] || '';
  if (isSpecialScheme(scheme) && hasAuthority && pathname === '') pathname = '/';
  const search = match[4] || '';
  const hash = match[5] || '';
  const href = protocol + (hasAuthority ? '//' + host : '') + pathname + search + hash;
  let origin = 'null';
  if (hasAuthority && host && (scheme === 'http' || scheme === 'https' || scheme === 'ws' || scheme === 'wss' || scheme === 'ftp')) {
    origin = protocol + '//' + host;
  }
  return { href, protocol, host, hostname, port, pathname, search, hash, origin, scheme };
}

function normalizePath(raw) {
  const input = String(raw == null ? '/' : raw);
  const trailingSlash = input === '' || input.endsWith('/') || input.endsWith('/.') || input.endsWith('/..') || input === '.' || input === '..';
  const stack = [];
  for (const segment of input.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(segment);
  }
  let out = '/' + stack.join('/');
  if (trailingSlash && !out.endsWith('/')) out += '/';
  return out;
}

/**
 * Resolve a possibly relative URL reference against an absolute base URL.
 * @param {string} input
 * @param {string} baseHref
 * @returns {string}
 */
export function resolveUrl(input, baseHref) {
  const rawInput = String(input == null ? '' : input).trim();
  const base = parseUrl(baseHref) || parseUrl(defaultBaseHref());
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(rawInput)) {
    const absolute = parseUrl(rawInput);
    if (absolute) return absolute.href;
  }
  if (rawInput.startsWith('//')) {
    const absolute = parseUrl(base.protocol + rawInput);
    return absolute ? absolute.href : base.protocol + rawInput;
  }
  const hasAuthorityPrefix = base.href.startsWith(base.protocol + '//');
  const authority = hasAuthorityPrefix ? '//' + base.host : '';
  if (rawInput.startsWith('#')) {
    return base.protocol + authority + base.pathname + base.search + rawInput;
  }
  if (rawInput === '') {
    return base.protocol + authority + base.pathname + base.search;
  }
  let rest = rawInput;
  let hash = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    hash = rest.slice(hashIdx);
    rest = rest.slice(0, hashIdx);
  }
  let search = '';
  const queryIdx = rest.indexOf('?');
  if (queryIdx >= 0) {
    search = rest.slice(queryIdx);
    rest = rest.slice(0, queryIdx);
  }
  if (rest === '') {
    return base.protocol + authority + base.pathname + search + hash;
  }
  let pathname;
  if (rest.startsWith('/')) {
    pathname = normalizePath(rest);
  } else {
    const basePath = base.pathname || '/';
    const slash = basePath.lastIndexOf('/');
    const dir = slash >= 0 ? basePath.slice(0, slash + 1) : '/';
    pathname = normalizePath(dir + rest);
  }
  return base.protocol + authority + pathname + search + hash;
}
