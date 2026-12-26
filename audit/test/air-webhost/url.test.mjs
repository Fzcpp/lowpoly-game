import test from 'node:test';
import assert from 'node:assert/strict';

import {
  defaultBaseHref,
  parseUrl,
  resolveUrl,
  createLocation,
  createMemoryStorage,
} from '../../src/air-webhost/index.mjs';

test('parseUrl extracts protocol/host/path/search/hash/origin and defaults root path', () => {
  const parsed = parseUrl('https://example.com:8443/app/index.html?x=1&y=2#section');
  assert.equal(parsed.href, 'https://example.com:8443/app/index.html?x=1&y=2#section');
  assert.equal(parsed.protocol, 'https:');
  assert.equal(parsed.host, 'example.com:8443');
  assert.equal(parsed.hostname, 'example.com');
  assert.equal(parsed.port, '8443');
  assert.equal(parsed.pathname, '/app/index.html');
  assert.equal(parsed.search, '?x=1&y=2');
  assert.equal(parsed.hash, '#section');
  assert.equal(parsed.origin, 'https://example.com:8443');

  const bare = parseUrl('https://example.com');
  assert.equal(bare.href, 'https://example.com/');
  assert.equal(bare.pathname, '/');
  assert.equal(bare.origin, 'https://example.com');

  const about = parseUrl('about:blank');
  assert.equal(about.href, 'about:blank');
  assert.equal(about.protocol, 'about:');
  assert.equal(about.origin, 'null');

  assert.equal(parseUrl('/relative/path.js'), null);
  assert.equal(parseUrl('not a url'), null);
});

test('resolveUrl resolves relative paths, dot segments, root, query, hash and protocol-relative refs', () => {
  const base = 'https://example.com/app/sub/page.html?old=1#frag';
  assert.equal(resolveUrl('other.js', base), 'https://example.com/app/sub/other.js');
  assert.equal(resolveUrl('../up.js', base), 'https://example.com/app/up.js');
  assert.equal(resolveUrl('./same.js', base), 'https://example.com/app/sub/same.js');
  assert.equal(resolveUrl('/root.js', base), 'https://example.com/root.js');
  assert.equal(resolveUrl('?fresh=2', base), 'https://example.com/app/sub/page.html?fresh=2');
  assert.equal(resolveUrl('#next', base), 'https://example.com/app/sub/page.html?old=1#next');
  assert.equal(resolveUrl('//cdn.example.com/lib.js', base), 'https://cdn.example.com/lib.js');
  assert.equal(resolveUrl('https://other.test/x', base), 'https://other.test/x');
  assert.equal(resolveUrl('', base), 'https://example.com/app/sub/page.html?old=1');
  assert.equal(resolveUrl('dir/', base), 'https://example.com/app/sub/dir/');
  assert.equal(resolveUrl('a/b/../c.js', base), 'https://example.com/app/sub/a/c.js');
});

test('resolveUrl handles relative base normalization and default base', () => {
  assert.equal(defaultBaseHref(), 'http' + '://' + 'localhost/');
  assert.equal(resolveUrl('x.js', 'index.html'), 'http' + '://' + 'localhost/x.js');
  assert.equal(resolveUrl('../x.js', 'http://localhost/a/b/c.html'), 'http://localhost/a/x.js');
  assert.equal(resolveUrl('../../../../x.js', 'http://localhost/a/b/c.html'), 'http://localhost/x.js');
});

test('createLocation updates components through assign, replace and href setter', () => {
  const loc = createLocation('https://example.com/app/page.html?q=1#top');
  assert.equal(loc.protocol, 'https:');
  assert.equal(loc.host, 'example.com');
  assert.equal(loc.pathname, '/app/page.html');
  assert.equal(loc.search, '?q=1');
  assert.equal(loc.hash, '#top');
  assert.equal(loc.origin, 'https://example.com');
  assert.equal(loc.toString(), loc.href);
  assert.equal(String(loc), loc.href);

  loc.assign('../next.html?z=9');
  assert.equal(loc.href, 'https://example.com/next.html?z=9');
  assert.equal(loc.pathname, '/next.html');
  assert.equal(loc.search, '?z=9');
  assert.equal(loc.hash, '');

  loc.replace('#hash-only');
  assert.equal(loc.href, 'https://example.com/next.html?z=9#hash-only');
  assert.equal(loc.hash, '#hash-only');

  loc.href = 'sub/rel.js';
  assert.equal(loc.href, 'https://example.com/sub/rel.js');
});

test('createMemoryStorage supports Map semantics with string coercion and key order', () => {
  const storage = createMemoryStorage({ alpha: '1', beta: 2 });
  assert.equal(storage.length, 2);
  assert.equal(storage.getItem('alpha'), '1');
  assert.equal(storage.getItem('beta'), '2');
  assert.equal(storage.getItem('missing'), null);
  assert.equal(storage.key(0), 'alpha');
  assert.equal(storage.key(1), 'beta');
  assert.equal(storage.key(2), null);
  assert.equal(storage.key(-1), null);
  storage.setItem('gamma', 3);
  assert.equal(storage.getItem('gamma'), '3');
  assert.equal(storage.length, 3);
  storage.removeItem('alpha');
  assert.equal(storage.getItem('alpha'), null);
  assert.equal(storage.key(0), 'beta');
  storage.clear();
  assert.equal(storage.length, 0);
  assert.equal(storage.key(0), null);
});
