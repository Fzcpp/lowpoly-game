// M1054: image texture upload premultiply / flipY / filter audit.
//
// Convention (read from air-render/shaders.mjs + air-assembly/
// texture-pipeline.mjs): the batch shader samples a TEXTURE_QUAD texel,
// multiplies by the instance color, then `toPremul` multiplies rgb by
// alpha ONCE before the (ONE, ONE_MINUS_SRC_ALPHA) blend. Uploaded texels
// must therefore be UNPREMULTIPLIED and UNFLIPPED (texture-manager pins
// UNPACK_PREMULTIPLY_ALPHA_WEBGL / UNPACK_FLIP_Y_WEBGL off; batch packing
// never sets UV_FLIP_Y). These tests pin, with a recording mock GL:
//  1. the pixelStorei values live at texSubImage2D during uploader and
//     registry uploads (flipY=false, premultiply=false, alignment=1, skips 0)
//     even when the host left hostile values set beforehand;
//  2. the forwarded createTexture options (filter LINEAR default / NEAREST
//     on hint, wrap CLAMP default / REPEAT on request, applied
//     premultiplyAlpha/flipY booleans) and the resulting texParameteri state;
//  3. that a pixel-data entry requesting premultiply/flipY is transformed
//     IN-PROCESS exactly once (source bytes untouched), while a native
//     source hint is recorded but never applied at upload;
//  4. that hint flips bust the uploader dedupe fingerprint (re-create, not
//     a dedupe hit or an in-place update) and that identical re-uploads
//     dedupe without redundant GL work;
//  5. the registry-side defaults (filter/wrap/premultiplyAlpha/flipY
//     forwarded when the entry carries none) and load dedup.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL, GL } from './helpers.mjs';

function makeFakeDoc(initial = {}) {
  const cache = new Map(Object.entries(initial));
  return {
    imageCache: cache,
    getDecodedImage(src) {
      const v = cache.get(String(src));
      return v === undefined ? null : v;
    },
  };
}

function makeFakeManager() {
  let nextId = 1;
  const created = [];
  const released = [];
  const updates = [];
  return {
    created,
    released,
    updates,
    createTexture(opts) {
      const texId = nextId;
      nextId += 1;
      created.push({ texId, opts });
      return texId;
    },
    release(texId) {
      released.push(texId);
    },
    updateSubTexture(texId, opts) {
      updates.push({ texId, opts });
    },
    getTextureHandle(texId) {
      return { texId };
    },
  };
}

function setHostileUnpack(gl) {
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
}

function assertUploadUnpackPinned(textureHandle, label) {
  assert.ok(textureHandle.subUploads.length >= 1, `${label}: at least one texSubImage2D upload recorded`);
  for (const up of textureHandle.subUploads) {
    assert.equal(up.unpack.flipY, false, `${label}: UNPACK_FLIP_Y_WEBGL=false during upload`);
    assert.equal(up.unpack.premultiplyAlpha, false, `${label}: UNPACK_PREMULTIPLY_ALPHA_WEBGL=false during upload`);
    assert.equal(up.unpack.alignment, 1, `${label}: UNPACK_ALIGNMENT=1 during upload`);
    assert.equal(up.unpack.skipPixels, 0, `${label}: UNPACK_SKIP_PIXELS=0 during upload`);
    assert.equal(up.unpack.skipRows, 0, `${label}: UNPACK_SKIP_ROWS=0 during upload`);
  }
}

test('M1054 uploader native-source upload pins unpack state and forwards linear/clamp + applied false/false', () => {
  const gl = createMockGL();
  setHostileUnpack(gl);
  const tm = createTextureManager({ gl });
  const image = { native: 'hero', width: 4, height: 2 };
  const doc = makeFakeDoc({ 'hero.png': { image, width: 4, height: 2, src: 'hero.png' } });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const resource = uploader.upload('hero.png');

  const handle = tm.getTextureHandle(uploader.getEntry('hero.png').texId);
  assertUploadUnpackPinned(handle, 'uploader native source');
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR, 'MIN_FILTER defaults to LINEAR');
  assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR, 'MAG_FILTER defaults to LINEAR');
  assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE, 'WRAP_S defaults to CLAMP_TO_EDGE');
  assert.equal(handle.params[GL.TEXTURE_WRAP_T], GL.CLAMP_TO_EDGE, 'WRAP_T defaults to CLAMP_TO_EDGE');
  assert.equal(resource.premultiplyAlpha, false, 'published applied premultiplyAlpha is false');
  assert.equal(resource.flipY, false, 'published applied flipY is false');
  assert.equal(resource.requestedPremultiplyAlpha, false);
  assert.equal(resource.requestedFlipY, false);
});

test('M1054 uploader pixelated hint selects NEAREST filters; wrap repeat forwards REPEAT to both axes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({
    'pix.png': { image: { native: 'pix', width: 2, height: 2 }, width: 2, height: 2, src: 'pix.png', imageRendering: 'pixelated' },
  });
  const uploader = createImageResourceUploader({ textureManager: tm, doc, wrap: 'repeat' });

  const resource = uploader.upload('pix.png');

  const handle = tm.getTextureHandle(uploader.getEntry('pix.png').texId);
  assertUploadUnpackPinned(handle, 'uploader pixelated');
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST, 'pixelated hint -> MIN_FILTER NEAREST');
  assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST, 'pixelated hint -> MAG_FILTER NEAREST');
  assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.REPEAT, 'wrap repeat -> WRAP_S REPEAT');
  assert.equal(handle.params[GL.TEXTURE_WRAP_T], GL.REPEAT, 'wrap repeat -> WRAP_T REPEAT');
  assert.equal(resource.sampling, 'nearest');
  assert.equal(resource.filter, 'nearest');
});

test('M1054 uploader pixel-data premultiply+flipY transforms bytes once in-process; source bytes untouched', () => {
  const manager = makeFakeManager();
  // 2x2 RGBA, semi-transparent reds: premultiply halves rgb at alpha=128.
  const top = new Uint8Array([200, 100, 50, 128, 10, 20, 30, 255]);
  const bottom = new Uint8Array([40, 60, 80, 64, 90, 110, 130, 0]);
  const data = new Uint8Array(16);
  data.set(top, 0);
  data.set(bottom, 8);
  const original = new Uint8Array(data);
  const doc = makeFakeDoc({
    'px.png': { data, width: 2, height: 2, src: 'px.png', premultiplyAlpha: true, flipY: true },
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('px.png');

  assert.equal(manager.created.length, 1);
  const opts = manager.created[0].opts;
  assert.equal(opts.premultiplyAlpha, true, 'create forwards applied premultiplyAlpha true for pixel data');
  assert.equal(opts.flipY, true, 'create forwards applied flipY true for pixel data');
  const uploaded = opts.data;
  assert.notEqual(uploaded, data, 'transformed copy is uploaded, not the source buffer');
  assert.deepEqual(new Uint8Array(data), original, 'source bytes are never mutated');
  // flipY first (rows swapped), then premultiply rgb by alpha/255:
  // former bottom row: [40,60,80,64] -> [10,15,20,64]; [90,110,130,0] -> [0,0,0,0]
  // former top row:    [200,100,50,128] -> [100,50,25,128]; alpha 255 unchanged.
  assert.deepEqual(Array.from(uploaded), [
    10, 15, 20, 64, 0, 0, 0, 0,
    100, 50, 25, 128, 10, 20, 30, 255,
  ]);
  assert.equal(resource.premultiplyAlpha, true);
  assert.equal(resource.flipY, true);
  assert.equal(resource.requestedPremultiplyAlpha, true);
  assert.equal(resource.requestedFlipY, true);
  assert.equal(uploader.getEntry('px.png').premultiplyAlpha, true);
  assert.equal(uploader.getEntry('px.png').flipY, true);
});

test('M1054 uploader native-source premultiply/flipY hint is recorded but never applied at upload', () => {
  const manager = makeFakeManager();
  const image = { native: 'icon', width: 3, height: 3 };
  const doc = makeFakeDoc({
    'icon.png': { image, width: 3, height: 3, src: 'icon.png', premultiply: true, flipY: true },
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('icon.png');

  assert.equal(manager.created.length, 1);
  assert.equal(manager.created[0].opts.premultiplyAlpha, false, 'native source never forwards premultiply true');
  assert.equal(manager.created[0].opts.flipY, false, 'native source never forwards flipY true');
  assert.equal(manager.created[0].opts.source, image, 'source handle passed through untouched');
  assert.equal(resource.premultiplyAlpha, false, 'published applied state stays false under the manager pin');
  assert.equal(resource.flipY, false);
  assert.equal(resource.requestedPremultiplyAlpha, true, 'requested hint is echoed');
  assert.equal(resource.requestedFlipY, true);
});

test('M1054 uploader dedupes identical re-uploads but a premultiply hint flip re-creates the texture', () => {
  const manager = makeFakeManager();
  const entry = { image: { native: 'a', width: 2, height: 2 }, width: 2, height: 2, src: 'a.png' };
  const doc = makeFakeDoc({ 'a.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const second = uploader.upload('a.png');
  assert.equal(second, first, 'identical re-upload dedupes to the same frozen resource');
  assert.equal(manager.created.length, 1, 'no redundant create on dedupe hit');
  assert.equal(uploader.getStats().dedupeHits, 1);

  entry.premultiplyAlpha = true;
  const third = uploader.upload('a.png');
  assert.notEqual(third, first, 'hint flip publishes a fresh resource snapshot');
  assert.equal(manager.created.length, 2, 'hint flip re-creates the texture (no stale dedupe)');
  assert.equal(manager.released.length, 1, 'previous texture released on recreate');
  assert.equal(third.requestedPremultiplyAlpha, true);
  assert.equal(third.premultiplyAlpha, false, 'still a native source: applied stays false');
});

test('M1054 uploader in-place pixel update carries transformed bytes and honors hint identity', () => {
  const manager = makeFakeManager();
  const data = new Uint8Array([100, 100, 100, 128]);
  const entry = { data, width: 1, height: 1, src: 'px.png', premultiplyAlpha: true };
  const doc = makeFakeDoc({ 'px.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('px.png');
  assert.equal(manager.created.length, 1);
  assert.deepEqual(Array.from(manager.created[0].opts.data), [50, 50, 50, 128], 'premultiplied once at create');

  // Same entry object, same dims, new bytes -> in-place update, transformed again (once).
  entry.data = new Uint8Array([200, 0, 0, 128]);
  const second = uploader.upload('px.png');
  assert.equal(manager.created.length, 1, 'pixel update stays in place (no recreate)');
  assert.equal(manager.updates.length, 1);
  assert.deepEqual(Array.from(manager.updates[0].opts.data), [100, 0, 0, 128], 'in-place bytes premultiplied exactly once');
  assert.deepEqual(Array.from(entry.data), [200, 0, 0, 128], 'caller buffer still untouched');
  assert.equal(second.page, first.page, 'page identity preserved across in-place update');
});

test('M1054 registry forwards linear/clamp defaults + applied false/false and pins unpack during upload', async () => {
  const gl = createMockGL();
  setHostileUnpack(gl);
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({ image: { width: 4, height: 2 }, width: 4, height: 2 }),
  });
  registry.registerResource('hero', { mime: 'image/png', bytes: new Uint8Array([1]) });

  const texId = await registry.load('hero');

  const handle = tm.getTextureHandle(texId);
  assertUploadUnpackPinned(handle, 'registry native source');
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
  assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE);
  assert.equal(handle.params[GL.TEXTURE_WRAP_T], GL.CLAMP_TO_EDGE);
});

test('M1054 registry-level filter/wrap defaults are forwarded when the entry carries none', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    filter: 'nearest',
    wrap: 'repeat',
    decodeImageBytes: async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }),
  });
  registry.registerResource('pix', { mime: 'image/png', bytes: new Uint8Array([1]) });

  const texId = await registry.load('pix');

  const info = tm.getTextureInfo(texId);
  assert.equal(info.filter, 'nearest', 'registry filter default reaches the manager');
  assert.equal(info.wrap, 'repeat', 'registry wrap default reaches the manager');
  const handle = tm.getTextureHandle(texId);
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.REPEAT);
});

test('M1054 registry pixel-data load premultiplies+flips in-process once; native hint never applies', async () => {
  const created = [];
  const fakeManager = {
    createTexture(opts) {
      created.push(opts);
      return created.length;
    },
    release() {},
  };
  const data = new Uint8Array([200, 100, 50, 128, 40, 60, 80, 64]); // 2x1
  const registry = createImageRegistry({
    textureManager: fakeManager,
    premultiplyAlpha: true,
    flipY: true,
    decodeImageBytes: async () => ({ data, width: 2, height: 1 }),
  });
  registry.registerResource('px', { mime: 'image/png', bytes: new Uint8Array([1]) });

  await registry.load('px');

  assert.equal(created.length, 1);
  assert.equal(created[0].premultiplyAlpha, true, 'pixel data forwards applied premultiply true');
  assert.equal(created[0].flipY, true);
  assert.deepEqual(Array.from(created[0].data), [100, 50, 25, 128, 10, 15, 20, 64], 'rgb premultiplied exactly once');
  assert.deepEqual(Array.from(data), [200, 100, 50, 128, 40, 60, 80, 64], 'decoder buffer untouched');

  // Native source with a true hint: recorded request, applied false at upload.
  const sourceCreated = [];
  const sourceManager = {
    createTexture(opts) {
      sourceCreated.push(opts);
      return sourceCreated.length;
    },
    release() {},
  };
  const native = { width: 2, height: 2 };
  const registry2 = createImageRegistry({
    textureManager: sourceManager,
    decodeImageBytes: async () => ({ image: native, width: 2, height: 2, premultiplyAlpha: true, flipY: true }),
  });
  registry2.registerResource('icon', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry2.load('icon');
  assert.equal(sourceCreated[0].premultiplyAlpha, false, 'native decode hint never forwards premultiply true');
  assert.equal(sourceCreated[0].flipY, false, 'native decode hint never forwards flipY true');
  assert.equal(sourceCreated[0].source, native);
});

test('M1054 registry dedupes concurrent/duplicate loads to one decode and one upload', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  let decodeCalls = 0;
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      decodeCalls += 1;
      return { image: { width: 2, height: 2 }, width: 2, height: 2 };
    },
  });
  registry.registerResource('card', { mime: 'image/png', bytes: new Uint8Array([1]) });

  const [t1, t2] = await Promise.all([registry.load('card'), registry.load('card')]);
  const t3 = await registry.load('card');

  assert.equal(t1, t2);
  assert.equal(t3, t1, 'settled load reuses the cached texture (no re-decode)');
  assert.equal(decodeCalls, 1, 'exactly one decode for deduped loads');
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'exactly one GL upload for deduped loads');
  assert.equal(tm.getStats().textures, 1);
});

test('M1054 registry re-register replaces the entry and releases the old GL texture exactly once', async () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }),
  });
  registry.registerResource('card', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const first = await registry.load('card');
  assert.equal(gl.callsTo('deleteTexture').length, 0);

  registry.registerResource('card', { mime: 'image/png', bytes: new Uint8Array([2]) });
  assert.equal(gl.callsTo('deleteTexture').length, 1, 'replaced texture deleted exactly once');
  assert.equal(tm.has(first), false, 'old texId no longer live after replacement');
  assert.equal(registry.get('card'), null, 'new entry starts unloaded');

  const second = await registry.load('card');
  assert.notEqual(second, first);
  assert.equal(tm.getStats().textures, 1, 'only the replacement texture is live');
});
