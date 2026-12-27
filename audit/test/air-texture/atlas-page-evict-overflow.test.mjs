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

test('M1037 texture-manager budget: zero-ref page evicted to fit new page; live page never evicted; hard reject when nothing evictable', () => {
  const gl = createMockGL();
  // 64x64 r8 = 4096 bytes each; budget holds exactly 2 pages.
  const tm = createTextureManager({ gl, maxTextureBytes: 8192 });
  const p0 = tm.createTexture({ key: 'page0', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(11) });
  const p1 = tm.createTexture({ key: 'page1', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(22) });
  // Mark page0 evictable: releaseToZero drops sole ref without destroying.
  assert.equal(tm.releaseToZero(p0), true);
  assert.equal(tm.has(p0), true, 'zero-ref record still live until eviction');
  // New page needs 4096B: must evict zero-ref page0 (oldest), keep live page1.
  const p2 = tm.createTexture({ key: 'page2', width: 64, height: 64, format: 'r8', data: new Uint8Array(4096).fill(33) });
  assert.ok(p2 > 0);
  assert.equal(tm.has(p0), false, 'zero-ref page evicted under budget pressure');
  assert.equal(tm.has(p1), true, 'live referenced page never evicted');
  assert.equal(tm.has(p2), true);
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 1);

  // Nothing evictable now (p1, p2 both refCount 1): hard budget reject.
  assert.throws(
    () => tm.createTexture({ width: 64, height: 64, format: 'r8' }),
    /budget exceeded/,
  );
  assert.equal(tm.getCumulativeStats().budgetRejections, 1);
  assert.equal(tm.has(p1), true);
  assert.equal(tm.has(p2), true);

  // releaseToZero refuses multi-ref records.
  tm.acquire(p1);
  assert.equal(tm.getTextureInfo(p1).refCount, 2);
  assert.equal(tm.releaseToZero(p1), false, 'multi-ref record cannot be zeroed');
  assert.equal(tm.getTextureInfo(p1).refCount, 2);
  tm.destroyAll();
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
