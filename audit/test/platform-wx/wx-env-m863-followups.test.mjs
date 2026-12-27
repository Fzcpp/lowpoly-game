import test from 'node:test';
import assert from 'node:assert/strict';

import { createWxEnv } from '../../src/platform/wx/wx-env.mjs';

// M863 wave21 follow-ups to M832/M803. Every case below was probed red
// against the pre-fix wx-env before the fix:

// wave20/M832-r3 follow-up: a packageOnly tree (packageFiles declared but no
// seeded bytes) previously had NO directory topology at all — statSync and
// accessSync denied the package file's own parents, readdirSync denied its
// directory, yet the file itself was reachable. The parents must exist as
// directories so traversal/readback agree everywhere.
test('M863 packageOnly parents exist as directories (stat/access/readdir)', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  assert.equal(fsm.statSync('games').isDirectory, true);
  assert.equal(fsm.statSync('games/audit-smoke').isDirectory, true);
  assert.equal(fsm.statSync('games/audit-smoke').mode, 0o40755);
  assert.equal(fsm.accessSync('games'), undefined);
  assert.equal(fsm.accessSync('games/audit-smoke'), undefined);
  assert.deepEqual(fsm.readdirSync('games'), ['audit-smoke']);
  assert.deepEqual(fsm.readdirSync('games/audit-smoke'), ['game.js']);
  // a self-made sibling still shows up beside the package tree
  fsm.mkdirSync('games/manual');
  assert.deepEqual(fsm.readdirSync('games'), ['audit-smoke', 'manual']);
});

// M832-r2/r3 only guarded package FIlES and package-subtree copy/rename
// destinations. Writing or appending a brand-new path inside the package
// directory used to succeed and stay readable/writable inside the read-only
// namespace. Both write faces must refuse package-subtree creations, and the
// file must not land.
test('M863 writeFile/appendFile refuse to create files inside the package subtree', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  assert.throws(() => fsm.writeFileSync('games/audit-smoke/new.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('writeFileSync:fail '));
  assert.throws(() => fsm.appendFileSync('games/audit-smoke/new2.js', 'y'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('appendFileSync:fail '));
  const seen = { fail: null };
  fsm.writeFile({ filePath: 'games/audit-smoke/new3.js', data: 'z', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_PACKAGE_READONLY');
  for (const p of ['games/audit-smoke/new.js', 'games/audit-smoke/new2.js', 'games/audit-smoke/new3.js']) {
    assert.throws(() => fsm.accessSync(p), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', p);
  }
});

// Cross-kind symmetry with copy/rename (M832-r2): write/append/truncate on
// an existing DIRECTORY used to silently turn the directory into a file
// (and append kept it readable as text). All four faces must refuse with
// WX_SHIM_IS_DIRECTORY and leave the directory intact.
test('M863 write/append/truncate refuse to overwrite a directory', () => {
  const { wx } = createWxEnv({});
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('adir');
  assert.throws(() => fsm.writeFileSync('adir', 'x'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('writeFileSync:fail '));
  assert.throws(() => fsm.appendFileSync('adir', 'z'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('appendFileSync:fail '));
  assert.throws(() => fsm.truncateSync('adir', 1),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('truncateSync:fail '));
  const seen = { fail: null };
  fsm.appendFile({ filePath: 'adir', data: 'z', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_IS_DIRECTORY');
  assert.equal(fsm.statSync('adir').isDirectory, true, 'directory untouched');
  assert.deepEqual(fsm.readdirSync('adir'), []);
});

// mkdir non-recursive on a deep path previously auto-created every missing
// parent (Node-style recursive default). Real wx mkdir fails when the
// parent does not exist; only recursive:true may synthesize intermediates.
test('M863 mkdir without recursive requires an existing parent', () => {
  const { wx } = createWxEnv({});
  const fsm = wx.getFileSystemManager();
  assert.throws(() => fsm.mkdirSync('x/y/z'),
    (e) => e.errCode === 'WX_SHIM_DIR_NOT_FOUND' && e.message.startsWith('mkdirSync:fail '));
  assert.throws(() => fsm.accessSync('x'), (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND',
    'failed non-recursive mkdir created nothing');
  const seen = { fail: null };
  fsm.mkdir({ dirPath: 'p/q', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_DIR_NOT_FOUND');
  fsm.mkdirSync('x');
  fsm.mkdirSync('x/y');
  assert.equal(fsm.statSync('x/y').isDirectory, true);
  // recursive still synthesizes the whole chain
  fsm.mkdirSync('x/deep/nested', { recursive: true });
  assert.equal(fsm.statSync('x/deep/nested').isDirectory, true);
});

// Image.decode() after a settled FAILURE used to hang forever: it only
// waited for a future onload/onerror that would never fire again. Track the
// load outcome and settle immediately (reject) once the image failed, while
// a decode() issued during loading still settles with the load (M832).
test('M863 Image.decode rejects immediately after a failed load (was a hang)', async () => {
  const { wx } = createWxEnv({});
  const img = wx.createImage();
  img.src = 'missing.png';
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(img.complete, false);
  await assert.rejects(img.decode(), /image load failed/);
  await assert.rejects(img.decode(), /image load failed/, 'repeated decode after failure also settles');
});

// createImageData(ImageData) previously accepted any Uint8ClampedArray with
// positive integer dims, even when data.length !== width*height*4, while
// putImageData (M777 G2) rejects the same shape. The copy form must reject
// with the same WX_SHIM_INVALID_IMAGE_DATA code.
test('M863 createImageData(ImageData) rejects data-length mismatch', () => {
  const { wx } = createWxEnv({});
  const ctx = wx.createOffscreenCanvas({ width: 8, height: 8 }).getContext('2d');
  assert.throws(
    () => ctx.createImageData({ data: new Uint8ClampedArray(4), width: 2, height: 2 }),
    (e) => e.code === 'WX_SHIM_INVALID_IMAGE_DATA',
  );
  const exact = ctx.createImageData({ data: new Uint8ClampedArray(16), width: 2, height: 2 });
  assert.equal(exact.data.length, 16);
});

// setLineDash previously accepted negative segments (browsers ignore/clamp
// per spec: negative values make the whole call a no-op in Chrome). Negative
// segments must be ignored and keep the previous dash.
test('M863 setLineDash ignores negative segments', () => {
  const { wx } = createWxEnv({});
  const ctx = wx.createOffscreenCanvas({ width: 8, height: 8 }).getContext('2d');
  ctx.setLineDash([4, 2]);
  ctx.setLineDash([-1, 2]);
  assert.deepEqual(ctx.getLineDash(), [4, 2]);
  ctx.setLineDash([3]);
  assert.deepEqual(ctx.getLineDash(), [3]);
});

// M863 fix-pass (post-review hardening of the wave21 delta): mkdir used to
// create directories inside the read-only package subtree on both faces,
// materializing writable topology in a namespace whose files refuse writes.
// mkdir into (or as) a package-subtree path must refuse PACKAGE_READONLY
// pre-mutation, while sibling directories under a package ancestor stay
// creatable.
test('M863 mkdir refuses to create directories inside the package subtree', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  assert.throws(() => fsm.mkdirSync('games/audit-smoke/sub'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('mkdirSync:fail '));
  assert.throws(() => fsm.mkdirSync('games/audit-smoke/deep/nest', { recursive: true }),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  const seen = { fail: null };
  fsm.mkdir({ dirPath: 'games/audit-smoke/sub2', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.statSync('games/audit-smoke/sub'),
    (e) => e.errCode === 'WX_SHIM_FILE_NOT_FOUND', 'refused mkdir created nothing');
  // sibling dirs under a package ancestor are not package-subtree paths
  fsm.mkdirSync('games/manual');
  assert.equal(fsm.statSync('games/manual').isDirectory, true);
});

// M863 fix-pass: directory-vs-file confusion on the remaining faces.
// unlink/readFile/getFileInfo on an existing DIRECTORY used to report
// FILE_NOT_FOUND (as if missing); truncate/saveFile of a brand-new path
// inside the package subtree used to report FILE_NOT_FOUND instead of the
// package-readonly refusal the write/append faces give. All faces must
// name the real cause and leave the directory/file untouched.
test('M863 unlink/readFile/getFileInfo/truncate/saveFile name directory and package causes', () => {
  const { wx } = createWxEnv({ packageFiles: ['games/audit-smoke/game.js'] });
  const fsm = wx.getFileSystemManager();
  fsm.mkdirSync('adir');
  assert.throws(() => fsm.unlinkSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('unlinkSync:fail '));
  assert.throws(() => fsm.readFileSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('readFileSync:fail '));
  assert.throws(() => fsm.getFileInfoSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('getFileInfoSync:fail '));
  assert.throws(() => fsm.saveFileSync('adir'),
    (e) => e.errCode === 'WX_SHIM_IS_DIRECTORY' && e.message.startsWith('saveFileSync:fail '));
  const seen = { fail: null };
  fsm.unlink({ filePath: 'adir', fail: (e) => { seen.fail = e; } });
  assert.equal(seen.fail.errCode, 'WX_SHIM_IS_DIRECTORY');
  assert.equal(fsm.statSync('adir').isDirectory, true, 'directory untouched by refused unlink');
  // brand-new paths inside the package subtree: package cause, not missing
  assert.throws(() => fsm.truncateSync('games/audit-smoke/new.js', 0),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('truncateSync:fail '));
  assert.throws(() => fsm.saveFileSync('games/audit-smoke/new.js'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY' && e.message.startsWith('saveFileSync:fail '));
});

// M863 fix-pass: normalizePath previously kept 'a//b', 'a/./b', 'a/../a/b'
// and trailing-slash spellings as DISTINCT keys, so every package guard
// (exact membership + subtree prefix) could be bypassed by respelling the
// guarded path: writeFileSync('games//audit-smoke/game.js') overwrote the
// package slot under a second key, appendFileSync('games/./...') appended
// to dual-seeded package bytes, and unlinkSync('games//...') deleted the
// seeded entry. Paths now collapse lexically (clamped at the root, scheme
// pins preserved), so all spellings hit the same slot and the same guard.
test('M863 path spellings (//, /./, /../, trailing /) cannot bypass package guards', () => {
  const { wx } = createWxEnv({
    files: { 'games/audit-smoke/game.js': 'PKGBYTES' },
    packageFiles: ['games/audit-smoke/game.js'],
  });
  const fsm = wx.getFileSystemManager();
  for (const alias of [
    'games//audit-smoke/game.js',
    'games/./audit-smoke/game.js',
    'games/audit-smoke/../audit-smoke/game.js',
    'games/audit-smoke/game.js/',
  ]) {
    assert.throws(() => fsm.writeFileSync(alias, 'HACK'),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    assert.throws(() => fsm.appendFileSync(alias, 'HACK'),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
    assert.throws(() => fsm.unlinkSync(alias),
      (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY', alias);
  }
  assert.equal(fsm.readFileSync('games/audit-smoke/game.js', 'utf8'), 'PKGBYTES', 'package bytes survive every alias write/append/unlink');
  // readback aliases resolve to the same slot
  assert.equal(fsm.readFileSync('games//audit-smoke/game.js', 'utf8'), 'PKGBYTES');
  assert.equal(fsm.statSync('games/audit-smoke/').isDirectory, true);
  // new files inside the package tree stay refused under alias spellings
  assert.throws(() => fsm.writeFileSync('games/audit-smoke//evil.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
  assert.throws(() => fsm.writeFileSync('games/audit-smoke/../audit-smoke/evil.js', 'x'),
    (e) => e.errCode === 'WX_SHIM_PACKAGE_READONLY');
});
