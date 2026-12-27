import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/index.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// M753 follow-ups from the latest presenter/backing reports (M707/M719):
// - G1: no-argument markDirty() targeted only the unkeyed primary entry, so a
//   keyed-only presenter reported false while its no-argument readbacks
//   (getTextureHandle/getTextureInfo) resolved the keyed entry fine.
// - G2: upload() result objects ({ entryId, texId, handle }) were not accepted
//   by the selector vocabulary even though live entries, { id }/{ key }
//   entry-likes, handles and texIds were (M719).
// - G3: a null selector could match a zero-size entry (texId null) in
//   markDirty, bypassing the no-argument primary resolution.

test('M753 G1 no-argument markDirty dirties the resolved primary on a keyed-only presenter', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createFakeHostCanvas(16, 16);
  presenter.upload(canvas, { key: 'only', frameId: 1 });

  assert.equal(presenter.getTextureHandle().handleId, 1, 'no-arg readback resolves the keyed entry');
  assert.equal(presenter.getTextureInfo().ready, true);
  assert.equal(presenter.markDirty(), true, 'no-arg markDirty targets the same resolved primary');
  assert.equal(presenter.upload(canvas, { key: 'only', frameId: 1 }).reason, 'uploaded', 'keyed entry re-uploads');
  assert.equal(presenter.upload(canvas, { key: 'only', frameId: 1 }).reason, 'unchanged', 'dirty flag consumed');
});

test('M753 G1 no-argument markDirty stays primary-only when a keyed sibling exists', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const plain = createFakeHostCanvas(10, 10);
  const keyed = createFakeHostCanvas(20, 20);
  presenter.upload(plain, { frameId: 1 });
  presenter.upload(keyed, { key: 'b', frameId: 1 });

  assert.equal(presenter.markDirty(), true);
  assert.equal(presenter.upload(plain, { frameId: 1 }).reason, 'uploaded', 'primary re-uploads');
  assert.equal(presenter.upload(keyed, { key: 'b', frameId: 1 }).reason, 'unchanged', 'keyed sibling untouched by primary markDirty');
});

test('M753 G1 no-argument markDirty follows the resolved primary after the unkeyed primary is disposed', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const elA = createVirtualCanvasElement({ width: 20, height: 20 });
  const elB = createVirtualCanvasElement({ width: 20, height: 20 });
  backend.getContext(elA, '2d');
  backend.getContext(elB, '2d');
  const presenter = createCanvasTexturePresenter({ gl });
  const rA = presenter.upload(elA, { backend, frameId: 1 });
  const rB = presenter.upload(elB, { backend, frameId: 1 });

  assert.equal(presenter.dispose(elA), true);
  assert.equal(presenter.getTextureHandle(), rB.handle, 'readback resolves the remaining ready entry');
  assert.equal(presenter.markDirty(), true, 'no-arg markDirty follows the resolved primary (B)');
  assert.equal(presenter.upload(elB, { backend, frameId: 1 }).reason, 'uploaded', 'B re-uploads');
  assert.equal(rA.handle.deleted, true);
});

test('M753 G2 upload result objects resolve like live entries across readback/markDirty/dispose', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(10, 10);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  assert.notEqual(rB.entryId, rA.entryId);

  assert.equal(presenter.getTextureHandle(rB), rB.handle, 'getTextureHandle(uploadResultB) never falls back to primary A');
  assert.equal(presenter.getTextureId(rB), rB.texId);
  assert.equal(presenter.getTextureHandle({ entryId: rB.entryId }), rB.handle, 'bare { entryId } resolves too');

  assert.equal(presenter.markDirty(rB), true, 'markDirty(uploadResultB) dirties B');
  assert.equal(presenter.upload(canvasB, { frameId: 1 }).reason, 'uploaded', 'B re-uploads');
  assert.equal(presenter.upload(canvasA, { frameId: 1 }).reason, 'unchanged', 'A untouched');

  assert.equal(presenter.dispose(rB), true, 'dispose(uploadResultB) releases B only');
  assert.equal(rB.handle.deleted, true);
  assert.equal(rA.handle.deleted, false, 'A survives');
  assert.equal(presenter.getTextureHandle(rB), null, 'disposed result no longer resolves');
  assert.equal(presenter.markDirty(rB), false);
});

test('M753 G2 result-object spellings for a keyed entry resolve by entryId', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createFakeHostCanvas(12, 12);
  const rKeyed = presenter.upload(canvas, { key: 'ui', frameId: 1 });

  assert.equal(presenter.markDirty({ entryId: rKeyed.entryId }), true);
  assert.equal(presenter.upload(canvas, { key: 'ui', frameId: 1 }).reason, 'uploaded');
  assert.equal(presenter.getTextureHandle(rKeyed), rKeyed.handle);
  assert.equal(presenter.dispose({ entryId: rKeyed.entryId }), true);
  assert.equal(rKeyed.handle.deleted, true);
});

test('M753 G3 null selectors take the no-argument path and never match a zero-size entry', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const zero = createFakeHostCanvas(0, 0);
  presenter.upload(zero, { frameId: 1 });
  assert.equal(presenter.getStats().textures, 1, 'zero-size upload keeps its entry');

  const canvas = createFakeHostCanvas(10, 10);
  const r = presenter.upload(canvas, { frameId: 1 });
  assert.equal(presenter.getStats().textures, 2);

  // null counts as "no argument" everywhere, exactly like undefined.
  assert.equal(presenter.getTextureHandle(null), presenter.getTextureHandle(), 'null readback resolves the primary');
  assert.equal(presenter.markDirty(null), true, 'null markDirty targets the resolved primary');
  assert.equal(presenter.upload(canvas, { frameId: 1 }).reason, 'uploaded', 'primary re-uploads after null markDirty');
  const zeroAgain = presenter.upload(zero, { frameId: 1 });
  assert.equal(zeroAgain.reason, 'zero-size', 'zero entry was not dirtied into a texture');
  assert.equal(zeroAgain.handle, null);
  assert.equal(r.handle.deleted, false);
});

test('M753 G1/G3 empty presenter: markDirty()/markDirty(null) report false and readbacks stay null', () => {
  const presenter = createCanvasTexturePresenter({ gl: createMockGL() });
  assert.equal(presenter.markDirty(), false);
  assert.equal(presenter.markDirty(null), false);
  assert.equal(presenter.getTextureHandle(), null);
  assert.equal(presenter.getTextureHandle(null), null);
  assert.equal(presenter.getTextureInfo().ready, false);
});
