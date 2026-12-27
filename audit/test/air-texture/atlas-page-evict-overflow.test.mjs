// M1037: atlas page-overflow eviction + dirty-upload failure retention.
// Scope: texture-manager / atlas-dirty behavior only (glyph-page + air-font
// allocator behavior is the system context documented in the header).
// Pure Node mock GL — no Chrome.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import {
  coalesceDirtyRects,
  createAtlasUploadBatcher,
  normalizeDirtyRect,
} from '../../src/air-texture/atlas-dirty.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createMockGL, GL } from './helpers.mjs';

function makeGlyph(key, cp, w, h, fill) {
  return {
    key, codePoint: cp, width: w, height: h,
    data: new Uint8Array(w * h).fill(fill & 0xff),
    bearingX: 1, baselineY: h - 2, advancePx: w + 2,
  };
}

// ---------------------------------------------------------------------------
// (1) Page overflow: glyph-atlas allocator (system context) never returns a
//     blank quad — null + structured lastError, or LRU whole-page eviction.
// ---------------------------------------------------------------------------

test('M1037 fill: small glyph atlas fills page 0, opens page 1, never returns blank UV for a cached glyph', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, format: 'r8', maxPages: 2, overflowPolicy: 'fail' });
  const infos = [];
  for (let i = 0; i < 40; i += 1) {
    const info = atlas.addGlyph(makeGlyph(`cn${i}`, 0x4e00 + i, 14, 14, 40 + i));
    if (!info) {
      // Deterministic failure — must carry a structured reason, never a
      // fabricated {pageIndex:0,x:0,y:0,w:0,h:0} blank quad.
      const err = atlas.lastError || atlas.getLastError?.();
      assert.ok(err, 'failed alloc exposes lastError');
      assert.equal(err.code, 'max-pages');
      break;
    }
    infos.push(info);
  }
  assert.ok(infos.length > 4, `packed several glyphs before overflow (${infos.length})`);
  assert.ok(new Set(infos.map((g) => g.pageIndex)).size >= 2 || infos.length === 40, 'second page opened before failing, or everything fit');
  // Every returned glyph has a real non-empty rect inside its page bounds.
  const pages = atlas.getPages();
  for (const g of infos) {
    assert.ok(g.width > 0 && g.height > 0, `glyph ${g.key} has non-zero size`);
    const page = pages[g.pageIndex];
    assert.ok(page, `page ${g.pageIndex} exists for ${g.key}`);
    assert.ok(g.x >= 0 && g.y >= 0 && g.x + g.width <= page.width && g.y + g.height <= page.height,
      `glyph ${g.key} rect inside page ${g.pageIndex}`);
    assert.ok(g.u1 > g.u0 && g.v1 > g.v0, `glyph ${g.key} UV non-empty`);
  }
  // Cached glyphs still resolve to the SAME rect (no silent remap to blank).
  for (const g of infos.slice(0, 3)) {
    const again = atlas.getGlyph(g.key);
    assert.ok(again);
    assert.equal(again.pageIndex, g.pageIndex);
    assert.equal(again.x, g.x);
    assert.equal(again.y, g.y);
  }
});

test('M1037 evict-lru: overflow at maxPages evicts whole LRU page and invalidates its old keys (no dangling UV)', () => {
  // Distinct keys/codePoints per glyph (see probe: 64x64 pad2 fits 4x 20x20
  // per page, so 6 glyphs = 4 on p0 + 2 on p1). tryPlaceOnPage scans pages
  // newest-first, so overflow only triggers once BOTH pages are full.
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, format: 'r8', maxPages: 2, overflowPolicy: 'evict-lru' });
  const early = [];
  for (let i = 0; i < 8; i += 1) {
    const info = atlas.addGlyph(makeGlyph(`early-${i}`, 0x5000 + i * 7, 20, 20, 50 + i));
    assert.ok(info, `early-${i} placed`);
    early.push(info);
  }
  assert.equal(atlas.getPages().length, 2, 'both pages created and filled');
  assert.equal(new Set(early.map((g) => g.pageIndex)).size, 2);
  // Touch every page-0 glyph AFTER page-1 glyphs were added: victim selection
  // picks the page whose OLDEST glyph lastUsed is smallest (glyph-atlas.mjs
  // pickEvictionVictim), so page 1 (last touched at add time) becomes victim.
  for (const g of early) if (g.pageIndex === 0) atlas.getGlyph(g.key);
  const before = new Map(early.map((g) => [g.key, { pageIndex: g.pageIndex, x: g.x, y: g.y }]));
  // Both pages full -> next alloc must evict (pages never exceeds maxPages).
  const placed = atlas.addGlyph(makeGlyph('late-0', 0x6000, 20, 20, 90));
  assert.ok(placed, 'late glyph placed after LRU eviction');
  assert.ok(atlas.getPages().length <= 2, 'maxPages cap respected');
  const page = atlas.getPages()[placed.pageIndex];
  assert.ok(placed.x + placed.width <= page.width && placed.y + placed.height <= page.height,
    'new glyph has a real in-bounds rect on the evicted page');
  assert.ok(placed.width > 0 && placed.height > 0 && placed.u1 > placed.u0 && placed.v1 > placed.v0,
    'new glyph UV is non-empty (never a blank 0,0 quad)');
  assert.equal(placed.pageIndex, 1, 'LRU victim is the least-recently-touched page');
  // Every key that lived on the evicted page is invalidated (whole-page
  // clear); keys on the surviving page still resolve to their ORIGINAL rect.
  for (const [key, rect] of before) {
    const now = atlas.getGlyph(key);
    if (rect.pageIndex === placed.pageIndex) {
      assert.equal(now, null, `evicted key ${key} invalidated, no dangling UV`);
    } else {
      assert.ok(now, `surviving key ${key} still cached`);
      assert.equal(now.pageIndex, rect.pageIndex);
      assert.equal(now.x, rect.x);
      assert.equal(now.y, rect.y);
    }
  }
  // Re-adding an evicted key re-rasterizes to a REAL rect (never blank quad).
  const readded = atlas.addGlyph(makeGlyph('early-4', 0x5000 + 4 * 7, 20, 20, 54));
  assert.ok(readded && readded.width > 0 && readded.u1 > readded.u0);
});

test('M1037 texture-manager budget (P2-2): release() with pending uploads defers to zero-ref; flush drains it; next createTexture evicts it', () => {
  const gl = createMockGL();
  // 64x64 r8 = 4096 bytes each; budget holds exactly 2 pages.
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 });
  const p0 = tm.createTexture({ key: 'page0', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(11) });
  const p1 = tm.createTexture({ key: 'page1', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(22) });

  // Queue a pending glyph upload on page0, then release its sole reference
  // (the production eviction path). The release must DEFER — destroying now
  // would lose queued glyph pixels before they ever reach the GPU.
  tm.updateSubTexture(p0, { x: 2, y: 2, width: 4, height: 4, data: new Uint8Array(16).fill(99), defer: true });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);
  assert.equal(tm.release(p0), false, 'pending release destroys nothing yet');
  assert.equal(tm.has(p0), true, 'record stays alive until its uploads land');
  assert.equal(tm.getTextureInfo(p0).refCount, 0);
  assert.equal(gl.callsTo('deleteTexture').some((c) => c.args[0] === tm.getTextureHandle(p0)), false);

  // Flush lands the queued pixels; the zero-ref record is now evictable.
  const flushed = tm.flushAtlasUploads();
  assert.equal(flushed.uploaded, 1);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0);
  assert.equal(tm.getTextureHandle(p0).backing[2 * 64 + 2], 99, 'queued glyph pixels landed before eviction');

  // New page under budget pressure: zero-ref page0 is evicted, live page1 kept.
  const p2 = tm.createTexture({ key: 'page2', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(33) });
  assert.ok(p2 > 0);
  assert.equal(tm.has(p0), false, 'drained zero-ref page evicted under budget pressure');
  assert.equal(tm.has(p1), true, 'live referenced page never evicted');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 1);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192, 'budget met exactly after eviction');
  assert.equal(tm.getCumulativeStats().budgetRejections, 0, 'eviction freed room — no hard reject needed');

  // Multi-ref records survive a single release entirely (still live).
  tm.acquire(p1);
  assert.equal(tm.release(p1), false);
  assert.equal(tm.getTextureInfo(p1).refCount, 1);
  assert.equal(tm.has(p1), true);
  tm.destroyAll();
});

test('M1037 texture-manager budget (P2-2): nothing evictable -> hard RangeError reject (legacy contract), live pages untouched', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 });
  const p0 = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(11) });
  const p1 = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(22) });

  // Both pages live (refCount>=1): eviction is illegal and the budget
  // cannot be met, so createTexture hard-rejects deterministically. The
  // caller (uploader/glyph-atlas) must evict a page first — release ->
  // flush -> evict — instead of receiving a silently over-budget page.
  assert.throws(
    () => tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(33) }),
    /budget exceeded/,
  );
  assert.equal(tm.has(p0), true, 'live page0 never evicted');
  assert.equal(tm.has(p1), true, 'live page1 never evicted');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192, 'no phantom bytes leaked by the reject');
  assert.equal(tm.getBudgetStats().budgetRejections, 1);
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 0, 'nothing was evicted to make room');
  assert.equal(gl.callsTo('createTexture').length, 2, 'budget checked before gl.createTexture');

  // Release page0 (no pending -> immediate destroy, legacy ledger contract),
  // then the same allocation fits again.
  assert.equal(tm.release(p0), true, 'clean sole-reference release destroys immediately');
  assert.equal(tm.has(p0), false);
  const p2 = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(33) });
  assert.ok(p2 > 0);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192);
  tm.destroyAll();
});

test('M1037 (P2-2) uploader integration: evicted page releases cleanly; next pages fit the budget without escaping RangeError', () => {
  // End-to-end through the REAL production owner (atlas-texture-uploader,
  // read-only in this mission): flush() releases vanished pages via
  // manager.release() — flush-before-release leaves no pending uploads, so
  // the release destroys immediately and the budget headroom returns for
  // the next page. Over-budget createTexture therefore never escapes the
  // uploader flush in this lifecycle; when every page is live it hard-
  // rejects deterministically instead of blanking a glyph.
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 }); // exactly two 64x64 r8 pages
  const mkPage = (idx, fill) => ({
    width: 64, height: 64, format: 'r8', pageIndex: idx,
    data: new Uint8Array(4096).fill(fill), glyphCount: 1,
  });
  const page0 = mkPage(0, 11);
  const page1 = mkPage(1, 22);
  const page2 = mkPage(2, 33);
  const page3 = mkPage(3, 44);
  let pages = [page0];
  const atlasSim = { getPages: () => pages };
  const up = createGlyphAtlasUploader({ gl, textureManager: tm, atlas: atlasSim });

  up.flush();
  const page0TexId = 1;
  assert.equal(tm.has(page0TexId), true);

  // Page 1 opens: budget exactly full (2 pages), page0 still live.
  pages = [page0, page1];
  up.flush();
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192);
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 0);

  // Page 0 vanishes (glyph-atlas evict-lru): flush releases its texture.
  // No pending uploads remain (flush-before-release), so the release
  // destroys immediately and the freed budget is reusable.
  pages = [page1];
  up.flush();
  assert.equal(tm.has(page0TexId), false, 'evicted page texture destroyed on clean release');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 0, 'clean release is accounting, not eviction');

  // Page 2 opens into the freed budget — no RangeError escapes the flush.
  pages = [page1, page2];
  assert.doesNotThrow(() => up.flush());
  assert.ok(up.getTexture(2), 'page2 got a real GL texture (never a blank quad)');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 8192);

  // All-live overflow: page 3 arrives while pages 1+2 are still live and
  // nothing is evictable. createTexture hard-rejects deterministically
  // (legacy contract) — the uploader must surface it rather than silently
  // mapping page-3 glyphs onto a blank quad.
  pages = [page1, page2, page3];
  assert.throws(() => up.flush(), /budget exceeded/);
  assert.equal(tm.getBudgetStats().budgetRejections, 1);
  assert.ok(up.getTexture(1) && up.getTexture(2), 'live pages 1 and 2 never evicted');
  assert.equal(up.getTexture(3), null, 'page3 has no texture until a slot frees — never a fake blank one');
  up.destroyAll();
});

test('M1037 evictUnusedTexture: deterministic oldest-first, skips pending-upload textures', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl, maxTextureBytes: 1024 * 1024 });
  const a = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) });
  const b = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) });
  assert.equal(tm.evictUnusedTexture(), null, 'nothing zero-ref yet');
  assert.equal(tm.releaseToZero(a), true);
  assert.equal(tm.releaseToZero(b), true);
  // a has pending dirty rect -> not evictable; b evicted first despite newer id.
  tm.updateSubTexture(a, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(9), defer: true });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);
  assert.equal(tm.evictUnusedTexture(), b, 'pending texture skipped, clean zero-ref evicted');
  assert.equal(tm.has(b), false);
  assert.equal(tm.has(a), true);
  tm.flushAtlasUploads();
  assert.equal(tm.evictUnusedTexture(), a, 'after flush, zero-ref a evictable');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 2);
  tm.destroyAll();
});
