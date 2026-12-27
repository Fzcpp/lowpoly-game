// Glyph atlas texture uploader with dirty-rect coalescing for GPU uploads (M951).
// Pure JS, host-agnostic: GL context and atlas are injected, no node:/DOM usage.
//
// Contract:
// - sync(plan, ctx) -> { textureUploads, textures, texturesFor } mirrors the
//   `air-runtime` textureManager hook (called before renderer.drawPlan) and
//   flushes all coalesced dirty rects so every draw samples current pixels.
// - Glyph additions are tracked per page via wrapped addGlyph / addGlyphFromPlatform /
//   ensureGlyph (air-font createGlyphAtlas) or blit (air-texture glyph-page) and
//   queued into textureManager's coalesced atlas dirty-rect queue with a live
//   reference to the CPU page pixel buffer. They are NOT uploaded per glyph;
//   they flush together (<= maxRects, default 4 texSubImage2D rects) at:
//     * sync() / flush() / flushBeforeDraw() (frame upload hook before draw);
//     * textureManager.bindTexture(texId) / uploader.bindTexture(pageOrIndex, unit)
//       (page-based like getTexture; use uploader.bindTextureHandle(texId, unit)
//       for raw textureManager texIds);
//     * any GL draw call on the context (drawArrays / drawElements / instanced
//       variants / readPixels) via opt-out draw hooks installed on gl — which
//       save and restore unit 0's live TEXTURE_BINDING_2D around the flush so
//       the draw still samples the texture the caller bound for it.
// - Dirty rects intersect to page bounds, skip zero-area, merge when union
//   area <= 1.5x sum of individual areas (or touching/overlapping), and merge
//   closest rects greedily until <= maxRects (default 4). Each flushed rect is
//   uploaded by a single tightly packed texSubImage2D.
// - Full texture upload, page clear/eviction (shelf reset / cursor rewind /
//   glyphCount drop), page resize, atlas.clear() removal, explicit invalidate(),
//   and context loss replace pending sub-rects with a full-page upload.
// - Steady-state frames with no new glyph pixels issue ZERO texSubImage2D calls
//   and report textureUploads: 0. Glyph atlases always use filter:'linear'
//   (M934 LINEAR preserved) and textureManager's M908 live-bind verification.

import { createTextureManager } from './texture-manager.mjs';
import { coalesceDirtyRects } from './atlas-dirty.mjs';

function mapPageFormat(format) {
  const f = String(format === undefined || format === null ? 'r8' : format).toLowerCase();
  if (f === 'r8' || f === 'alpha') return 'r8';
  if (f === 'rgba' || f === 'rgba8') return 'rgba8';
  return 'r8';
}

function bytesPerPixelFor(format) {
  return format === 'rgba8' ? 4 : 1;
}

function pageBytes(page) {
  const data = page && typeof page.getPixels === 'function' ? page.getPixels() : (page ? page.data : null);
  if (!data) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

// Strides are in PIXELS; the byte offset of pixel column x is x * bpp
// (M1036: previously the stride was used raw as a byte stride while x was
// scaled by bpp, so rgba8 (>= 2px wide) rects compared/copied the wrong
// rows — a dirty rgba glyph could be deduped against, or copied from, bytes
// belonging to a different glyph, desyncing the shadow from the page).
function sameBytesInRect(a, strideA, b, strideB, rect, bpp = 1) {
  if (!a || !b) return false;
  const rowBytes = rect.w * bpp;
  for (let row = 0; row < rect.h; row += 1) {
    const ra = ((rect.y + row) * strideA + rect.x) * bpp;
    const rb = ((rect.y + row) * strideB + rect.x) * bpp;
    if (ra + rowBytes > a.length || rb + rowBytes > b.length) return false;
    for (let col = 0; col < rowBytes; col += 1) {
      if (a[ra + col] !== b[rb + col]) return false;
    }
  }
  return true;
}

function copyRectInto(dst, dstStride, src, srcStride, rect, bpp = 1) {
  const rowBytes = rect.w * bpp;
  for (let row = 0; row < rect.h; row += 1) {
    const s = ((rect.y + row) * srcStride + rect.x) * bpp;
    const d = ((rect.y + row) * dstStride + rect.x) * bpp;
    if (s + rowBytes > src.length || d + rowBytes > dst.length) return;
    dst.set(src.subarray(s, s + rowBytes), d);
  }
}

function rectFromGlyphInfo(info) {
  if (!info || typeof info !== 'object') return null;
  if (!Number.isInteger(info.pageIndex) || info.pageIndex < 0) return null;
  const x = Number(info.x);
  const y = Number(info.y);
  const w = info.width !== undefined ? Number(info.width) : Number(info.w);
  const h = info.height !== undefined ? Number(info.height) : Number(info.h);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  if (w <= 0 || h <= 0) return null;
  return { pageIndex: info.pageIndex, rect: { x, y, w, h } };
}

export function createGlyphAtlasUploader(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createGlyphAtlasUploader: options object is required');
  }
  const atlas = options.atlas && typeof options.atlas === 'object' ? options.atlas : null;
  const singlePage = options.page && typeof options.page === 'object' ? options.page : null;
  if (!atlas && !singlePage) {
    throw new TypeError('createGlyphAtlasUploader: options.atlas or options.page is required');
  }

  const maxRectsRaw = Number(options.maxRects);
  const maxRects = Number.isInteger(maxRectsRaw) && maxRectsRaw >= 1 ? maxRectsRaw : 4;
  const unionAreaRatioRaw = Number(options.unionAreaRatio);
  const unionAreaRatio = Number.isFinite(unionAreaRatioRaw) && unionAreaRatioRaw > 0 ? unionAreaRatioRaw : 1.5;

  const ownManager = !options.textureManager;
  const manager = options.textureManager || createTextureManager({
    gl: options.gl,
    maxTextureBytes: options.maxTextureBytes,
  });
  if (typeof manager.createTexture !== 'function' || typeof manager.updateSubTexture !== 'function') {
    throw new TypeError('createGlyphAtlasUploader: textureManager must provide createTexture and updateSubTexture');
  }

  const hasManagerQueue = typeof manager.queueAtlasUpdate === 'function'
    && typeof manager.flushAtlasUploads === 'function';

  const pagesEntries = new Map();
  // Pending fallback list when an injected custom manager lacks queueAtlasUpdate.
  const fallbackRectsByPage = new Map();
  const explicitFullPages = new Set();
  let disposed = false;
  let lastFlushUploads = 0;
  let totalTextureUploads = 0;
  let lastFlushBytes = 0;
  let totalUploadBytes = 0;
  let totalRectsUploaded = 0;
  let totalFullUploads = 0;
  let fullPageReplaces = 0;
  let inBeforeDraw = false;

  const wrapMarker = Symbol('m951AtlasUploadWrapped');
  const wrappedMethods = [];
  const drawHooks = [];

  function noteStatUploads(count, bytes) {
    lastFlushUploads += count;
    totalTextureUploads += count;
    lastFlushBytes += bytes || 0;
    totalUploadBytes += bytes || 0;
  }

  function pageWasResetOrEvicted(page, entry) {
    if (!entry) return false;
    if (page.shelf && entry.shelfRef && page.shelf !== entry.shelfRef) return true;
    if (page.shelf && entry.lastShelfCursor) {
      const curY = page.shelf.cursorY;
      const curX = page.shelf.cursorX;
      if (Number.isFinite(curY) && (curY < entry.lastShelfCursor.cursorY
        || (curY === entry.lastShelfCursor.cursorY && Number.isFinite(curX) && curX < entry.lastShelfCursor.cursorX))) {
        return true;
      }
    }
    if (Number.isInteger(page.glyphCount) && page.glyphCount < entry.lastGlyphCount) return true;
    if (page.data && entry.dataRef && page.data !== entry.dataRef) return true;
    return false;
  }

  function updateBookkeeping(entry, page) {
    entry.shelfRef = page.shelf || entry.shelfRef || null;
    if (page.shelf) {
      entry.lastShelfCursor = {
        cursorX: page.shelf.cursorX,
        cursorY: page.shelf.cursorY,
      };
    }
    if (Number.isInteger(page.glyphCount)) entry.lastGlyphCount = page.glyphCount;
    entry.dataRef = page.data || entry.dataRef || null;
  }

  function pageIndexOfPage(page) {
    if (!page || typeof page !== 'object') return null;
    return Number.isInteger(page.pageIndex) && page.pageIndex >= 0 ? page.pageIndex : 0;
  }

  function markPageFullDirty(pageIndex) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0) return;
    const entry = pagesEntries.get(pageIndex);
    if (entry && hasManagerQueue) {
      // Full dirty with page pixels reference replaces coalesced sub-rects
      // inside textureManager's batcher immediately.
      manager.queueAtlasUpdate(entry.texId, { full: true, page: pagePixelsSource(entry) });
    }
    fallbackRectsByPage.delete(pageIndex);
    explicitFullPages.add(pageIndex);
  }

  // Consume allocator-tracked dirty rects (glyph-page createGlyphPageAllocator)
  // so raw blits and dirtyFull (clear/reset) are honored even if a reference to
  // blit/clear was captured before wrapping. Returns true when full-page dirty
  // was reported.
  function consumePageAllocatorDirty(entry, pageSrc) {
    if (!pageSrc || typeof pageSrc.consumeDirtyRects !== 'function') return false;
    let rects = [];
    try {
      rects = pageSrc.consumeDirtyRects();
    } catch (_err) {
      return false;
    }
    if (!Array.isArray(rects) || rects.length === 0) return false;
    for (const r of rects) {
      if (!r || typeof r !== 'object') continue;
      const w = Number(r.w !== undefined ? r.w : r.width);
      const h = Number(r.h !== undefined ? r.h : r.height);
      if (Number(r.x) === 0 && Number(r.y) === 0 && w >= entry.width && h >= entry.height) {
        return true;
      }
    }
    if (!explicitFullPages.has(entry.pageIndex)) {
      for (const r of rects) {
        if (!r || typeof r !== 'object') continue;
        const rect = {
          x: Number(r.x),
          y: Number(r.y),
          w: Number(r.w !== undefined ? r.w : r.width),
          h: Number(r.h !== undefined ? r.h : r.height),
        };
        if (Number.isFinite(rect.x) && Number.isFinite(rect.y) && Number.isFinite(rect.w) && Number.isFinite(rect.h)) {
          pushDirtyRect(entry.pageIndex, rect);
        }
      }
    }
    return false;
  }

  function pagePixelsSource(entry) {
    const pages = currentPages();
    for (const p of pages) {
      if (p === entry.sourceRef || (p && p.pageIndex === entry.pageIndex)) return p;
    }
    return entry.sourceRef || entry.pageView;
  }

  function pushDirtyRect(pageIndex, rect) {
    if (!Number.isInteger(pageIndex) || pageIndex < 0 || !rect) return;
    if (explicitFullPages.has(pageIndex)) return;
    const entry = pagesEntries.get(pageIndex);
    if (!entry) return; // New page not created on GPU yet: initial createTexture uploads whole page.
    const x0 = Math.max(0, Math.floor(Number(rect.x) || 0));
    const y0 = Math.max(0, Math.floor(Number(rect.y) || 0));
    const rawW = Number(rect.w !== undefined ? rect.w : rect.width);
    const rawH = Number(rect.h !== undefined ? rect.h : rect.height);
    const x1 = Math.min(entry.width, Math.floor(Number(rect.x) + rawW));
    const y1 = Math.min(entry.height, Math.floor(Number(rect.y) + rawH));
    if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || x1 <= x0 || y1 <= y0) return;
    const clipped = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };

    if (hasManagerQueue) {
      const pageSrc = pagePixelsSource(entry);
      const bytes = pageBytes(pageSrc);
      const bpp = entry.bytesPerPixel;
      // Skip rects that didn't actually change pixels vs already-uploaded or
      // already-queued shadow (duplicate addGlyph cache hit writes nothing).
      if (bytes && entry.shadow) {
        const pr = { x: clipped.x, y: clipped.y, w: clipped.w, h: clipped.h };
        if (sameBytesInRect(bytes, entry.width, entry.shadow, entry.width, pr, bpp)) return;
        // Manager's queue now owns this dirty rect and holds its exact bytes
        // in its staging mirror; keep shadow in lockstep with queued bytes so
        // duplicate notifications don't enqueue twice.
        copyRectInto(entry.shadow, entry.width, bytes, entry.width, pr, bpp);
      }
      manager.queueAtlasUpdate(entry.texId, {
        x: clipped.x,
        y: clipped.y,
        w: clipped.w,
        h: clipped.h,
        page: pageSrc,
      });
      updateBookkeeping(entry, pageSrc);
      return;
    }

    let list = fallbackRectsByPage.get(pageIndex);
    if (!list) {
      list = [];
      fallbackRectsByPage.set(pageIndex, list);
    }
    list.push(clipped);
  }

  // Wrap atlas mutating methods so glyph raster/pack placements accumulate
  // dirty rects without issuing per-glyph GL uploads.
  function wrapMethod(target, name, extractor) {
    if (!target || typeof target[name] !== 'function') return;
    const fn = target[name];
    if (fn[wrapMarker]) return;
    const wrapped = function trackedAtlasGlyphAdd(...args) {
      const result = fn.apply(this, args);
      try {
        extractor(result, args);
      } catch (_trackError) {
        if (typeof target.getPages === 'function') {
          const ps = target.getPages();
          for (const p of ps) if (p && Number.isInteger(p.pageIndex)) markPageFullDirty(p.pageIndex);
        }
      }
      return result;
    };
    Object.defineProperty(wrapped, wrapMarker, { value: true, enumerable: false });
    target[name] = wrapped;
    wrappedMethods.push({ target, name, original: fn, wrapped });
  }

  function onGlyphAdded(result) {
    const loc = rectFromGlyphInfo(result);
    if (!loc) return;
    const entry = pagesEntries.get(loc.pageIndex);
    if (entry) {
      const pageSrc = pagePixelsSource(entry);
      if (pageWasResetOrEvicted(pageSrc, entry)) {
        // Eviction replaced the page in-place: full upload replaces pending rects.
        explicitFullPages.add(loc.pageIndex);
        if (hasManagerQueue) {
          manager.queueAtlasUpdate(entry.texId, { full: true, page: pageSrc });
        }
        updateBookkeeping(entry, pageSrc);
        return;
      }
    }
    pushDirtyRect(loc.pageIndex, loc.rect);
  }

  if (atlas) {
    wrapMethod(atlas, 'addGlyph', onGlyphAdded);
    wrapMethod(atlas, 'addGlyphFromPlatform', onGlyphAdded);
    wrapMethod(atlas, 'ensureGlyph', onGlyphAdded);
    wrapMethod(atlas, 'loadPresetPage', (result) => {
      if (result && Number.isInteger(result.pageIndex)) markPageFullDirty(result.pageIndex);
    });
    wrapMethod(atlas, 'clear', () => {
      fallbackRectsByPage.clear();
      explicitFullPages.clear();
    });
  }
  if (singlePage && typeof singlePage.blit === 'function') {
    const idx = pageIndexOfPage(singlePage);
    wrapMethod(singlePage, 'blit', (result) => {
      if (result && typeof result === 'object') {
        pushDirtyRect(idx, { x: result.x, y: result.y, w: result.width, h: result.height });
      }
    });
    // P2-1: clear/reset zero the CPU page pixels and reset packing; they must
    // replace pending sub-rects with a full page upload so stale glyph ink is
    // removed from GPU rather than surviving outside the next small blit.
    wrapMethod(singlePage, 'clear', () => {
      markPageFullDirty(idx);
    });
    wrapMethod(singlePage, 'reset', () => {
      markPageFullDirty(idx);
    });
  }

  function currentPages() {
    if (atlas && typeof atlas.getPages === 'function') {
      const list = atlas.getPages();
      return Array.isArray(list) ? list : [];
    }
    if (singlePage) {
      if (singlePage.pageIndex === undefined) {
        return [singlePage];
      }
      return [singlePage];
    }
    return [];
  }

  function releaseEntry(entry) {
    if (!entry) return;
    if (typeof manager.release === 'function') {
      try {
        manager.release(entry.texId);
      } catch (_releaseError) {
        // best-effort release
      }
    }
  }

  function uploadFullPageImmediate(entry, pageSrc, reason) {
    const bytes = pageBytes(pageSrc);
    if (!bytes) return 0;
    manager.updateSubTexture(entry.texId, {
      x: 0,
      y: 0,
      width: entry.width,
      height: entry.height,
      data: bytes,
      // Explicit full-page replacement (clear/eviction/invalidate/resize):
      // upload exact full page in one call, replacing pending sub-rects.
      coalesce: false,
    });
    if (pageSrc && typeof pageSrc.consumeDirtyRects === 'function') {
      try { pageSrc.consumeDirtyRects(); } catch (_err) { /* best-effort */ }
    }
    totalFullUploads += 1;
    entry.lastReason = reason || 'full';
    entry.shadow = new Uint8Array(bytes.subarray(0, entry.byteLength));
    updateBookkeeping(entry, pageSrc);
    noteStatUploads(1, entry.byteLength);
    return 1;
  }

  function syncExistingEntry(entry, pageSrc) {
    const pageIndex = entry.pageIndex;
    // Also honor allocator dirty rects (e.g. dirtyFull after clear/reset or
    // blits performed via an unwrapped reference captured before uploader).
    let allocatorFullDirty = false;
    if (pageSrc && typeof pageSrc.consumeDirtyRects === 'function' && typeof manager.flushAtlasUploads === 'function') {
      allocatorFullDirty = consumePageAllocatorDirty(entry, pageSrc);
    }
    const fullRequested = explicitFullPages.has(pageIndex) || allocatorFullDirty || pageWasResetOrEvicted(pageSrc, entry);
    if (fullRequested) {
      explicitFullPages.delete(pageIndex);
      fallbackRectsByPage.delete(pageIndex);
      fullPageReplaces += 1;
      return uploadFullPageImmediate(entry, pageSrc, 'full-replace');
    }

    if (hasManagerQueue) {
      // Queued rects live in manager's batcher. Flush them now; count GL uploads.
      const res = manager.flushAtlasUploads(entry.texId);
      const uploaded = res && Number.isInteger(res.uploaded) ? res.uploaded : 0;
      const bytes = res && Number.isFinite(res.bytes) ? res.bytes : 0;
      if (uploaded > 0) {
        const bytesCpu = pageBytes(pageSrc);
        if (bytesCpu) {
          // Refresh shadow over current dirty rects? Queued rects were coalesced
          // inside manager, so simply refresh shadow across page (or flushed rects).
          // Cheapest exact option: copy full page into shadow ONLY on upload frames.
          entry.shadow = new Uint8Array(bytesCpu.subarray(0, entry.byteLength));
        }
        noteStatUploads(uploaded, bytes);
        totalRectsUploaded += uploaded;
        entry.lastReason = 'dirty-rects';
      }
      updateBookkeeping(entry, pageSrc);
      return uploaded;
    }

    const list = fallbackRectsByPage.get(pageIndex) || [];
    fallbackRectsByPage.delete(pageIndex);
    if (list.length === 0) {
      updateBookkeeping(entry, pageSrc);
      return 0;
    }
    const coalesced = coalesceDirtyRects(list, { width: entry.width, height: entry.height, maxRects, unionAreaRatio });
    const bpp = entry.bytesPerPixel;
    const bytes = pageBytes(pageSrc);
    let count = 0;
    for (const r of coalesced) {
      const tight = new Uint8Array(r.w * r.h * bpp);
      const rowBytes = r.w * bpp;
      for (let row = 0; row < r.h; row += 1) {
        const srcStart = ((r.y + row) * entry.width + r.x) * bpp;
        tight.set(bytes.subarray(srcStart, srcStart + rowBytes), row * rowBytes);
      }
      manager.updateSubTexture(entry.texId, { x: r.x, y: r.y, width: r.w, height: r.h, data: tight });
      count += 1;
    }
    entry.shadow = new Uint8Array(bytes.subarray(0, entry.byteLength));
    totalRectsUploaded += count;
    updateBookkeeping(entry, pageSrc);
    noteStatUploads(count, coalesced.reduce((s, r) => s + r.w * r.h * bpp, 0));
    return count;
  }

  function ensurePage(page, pageIndex) {
    if (!page || typeof page !== 'object') return null;
    const width = Number(page.width);
    const height = Number(page.height);
    if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) return null;
    const format = mapPageFormat(page.format);
    const bytes = pageBytes(page);
    if (!bytes) return null;

    let entry = pagesEntries.get(pageIndex);
    if (entry && (entry.width !== width || entry.height !== height || entry.format !== format || entry.sourceRef !== page)) {
      // Page object replaced (atlas.clear() + repack, preset reload, resize):
      // release old texture and recreate full from current page pixels.
      fallbackRectsByPage.delete(pageIndex);
      explicitFullPages.delete(pageIndex);
      releaseEntry(entry);
      entry = null;
    }
    if (!entry) {
      const texId = manager.createTexture({
        width,
        height,
        format,
        filter: 'linear',
        wrap: 'clamp',
        data: bytes,
      });
      const byteLength = width * height * bytesPerPixelFor(format);
      entry = {
        pageIndex,
        texId,
        width,
        height,
        format,
        byteLength,
        bytesPerPixel: bytesPerPixelFor(format),
        sourceRef: page,
        pageView: page,
        shelfRef: page.shelf || null,
        lastShelfCursor: page.shelf
          ? { cursorX: page.shelf.cursorX, cursorY: page.shelf.cursorY }
          : null,
        lastGlyphCount: Number.isInteger(page.glyphCount) ? page.glyphCount : 0,
        dataRef: page.data || null,
        shadow: new Uint8Array(bytes.subarray(0, byteLength)),
      };
      pagesEntries.set(pageIndex, entry);
      fallbackRectsByPage.delete(pageIndex);
      explicitFullPages.delete(pageIndex);
      totalFullUploads += 1;
      totalRectsUploaded += 1;
      noteStatUploads(1, byteLength);
      return entry;
    }
    entry.pageView = page;
    syncExistingEntry(entry, page);
    return entry;
  }

  function flush() {
    if (disposed) return { textureUploads: 0, uploaded: 0, bytes: 0 };
    lastFlushUploads = 0;
    lastFlushBytes = 0;
    const pages = currentPages();
    const live = new Set();
    for (let i = 0; i < pages.length; i += 1) {
      const page = pages[i];
      if (!page) continue;
      const idx = Number.isInteger(page.pageIndex) ? page.pageIndex : (singlePage ? 0 : i);
      live.add(idx);
      ensurePage(page, idx);
    }
    for (const [pageIndex, entry] of Array.from(pagesEntries.entries())) {
      if (live.has(pageIndex)) continue;
      fallbackRectsByPage.delete(pageIndex);
      explicitFullPages.delete(pageIndex);
      releaseEntry(entry);
      pagesEntries.delete(pageIndex);
    }
    // Flush any rects queued directly through textureManager.queueAtlasUpdate
    // for atlas textures not tracked by a page entry.
    if (hasManagerQueue) {
      const extra = manager.flushAtlasUploads();
      if (extra && extra.uploaded) {
        noteStatUploads(extra.uploaded, extra.bytes || 0);
      }
    }
    return { textureUploads: lastFlushUploads, uploaded: lastFlushUploads, bytes: lastFlushBytes };
  }

  function resolvePageIndex(pageOrIndex) {
    if (typeof pageOrIndex === 'number' && Number.isInteger(pageOrIndex)) return pageOrIndex;
    if (pageOrIndex && typeof pageOrIndex === 'object' && Number.isInteger(pageOrIndex.pageIndex)) {
      return pageOrIndex.pageIndex;
    }
    // Single-page allocator objects without pageIndex use page index 0.
    if (singlePage && pageOrIndex === singlePage) return pageIndexOfPage(singlePage);
    return null;
  }

  function getTexture(pageOrIndex) {
    const idx = resolvePageIndex(pageOrIndex);
    if (idx === null) return null;
    const entry = pagesEntries.get(idx);
    if (!entry) return null;
    if (typeof manager.getTextureHandle === 'function') {
      try {
        return manager.getTextureHandle(entry.texId);
      } catch (_handleError) {
        return null;
      }
    }
    return null;
  }

  // Page-based bind-for-draw hook, consistent with getTexture(pageOrIndex):
  // accepts a page index (0, 1, ...) or a page object ({ pageIndex }) — never a
  // manager texId. Flushes coalesced dirty rects BEFORE binding GL texture.
  // Use bindTextureHandle(texId, unit) for raw textureManager texIds.
  function bindTexture(pageOrPageObj, unit) {
    if (disposed) return false;
    const idx = resolvePageIndex(pageOrPageObj);
    if (idx === null) return false;
    flush();
    const entry = pagesEntries.get(idx);
    if (!entry) return false;
    if (typeof manager.bindTexture === 'function') {
      return manager.bindTexture(entry.texId, unit);
    }
    return false;
  }

  function bindTextureHandle(texId, unit) {
    if (disposed || typeof manager.bindTexture !== 'function') return false;
    if (hasManagerQueue && typeof manager.flushAtlasUploads === 'function') {
      try { manager.flushAtlasUploads(texId); } catch (_flushErr) { /* requireRecord throws inside bind below */ }
    }
    return manager.bindTexture(texId, unit);
  }

  const adapter = {
    manager,
    sync() {
      const r = flush();
      return {
        textureUploads: r.textureUploads,
        textures: texturesFor,
        texturesFor,
      };
    },
    upload() {
      return adapter.sync();
    },
    flush,
    flushBeforeDraw: flush,
    flushPendingUploads: flush,
    bindTexture,
    bindTextureHandle,
    getTexture,
    textures: texturesFor,
    texturesFor,
    getTextureBinding() {
      return texturesFor;
    },
    getTextureHandle(pageOrIndex) {
      return getTexture(pageOrIndex);
    },
    markDirty(pageIndex, rect) {
      const idx = Number.isInteger(pageIndex) ? pageIndex : 0;
      if (rect && typeof rect === 'object') pushDirtyRect(idx, rect);
      else markPageFullDirty(idx);
    },
    addDirtyRect(pageIndex, rect) {
      adapter.markDirty(pageIndex, rect);
    },
    invalidate(page) {
      if (page === undefined || page === null) {
        for (const entry of pagesEntries.values()) markPageFullDirty(entry.pageIndex);
        return true;
      }
      const idx = Number.isInteger(page) ? page : page.pageIndex;
      if (Number.isInteger(idx)) markPageFullDirty(idx);
      return true;
    },
    onContextLost() {
      if (typeof manager.onContextLost === 'function') manager.onContextLost();
      // Release old GL handles (no longer valid on restore) so next flush
      // recreates textures with full page data rather than sub-rect patches.
      for (const entry of pagesEntries.values()) releaseEntry(entry);
      pagesEntries.clear();
      fallbackRectsByPage.clear();
      explicitFullPages.clear();
      return true;
    },
    onContextRestored() {
      return adapter.onContextLost();
    },
    getStats() {
      let pendingDirtyPages = explicitFullPages.size;
      if (hasManagerQueue && typeof manager.getAtlasDirtyStats === 'function') {
        pendingDirtyPages = Math.max(pendingDirtyPages, manager.getAtlasDirtyStats().pendingTextures);
      } else {
        pendingDirtyPages += fallbackRectsByPage.size;
      }
      return {
        glyphPages: pagesEntries.size,
        textureUploads: lastFlushUploads,
        frameGlyphUploads: lastFlushUploads,
        totalGlyphUploads: totalTextureUploads,
        frameUploadBytes: lastFlushBytes,
        totalUploadBytes,
        totalRectsUploaded,
        totalFullUploads,
        fullPageReplaces,
        pendingDirtyPages,
      };
    },
    destroyAll() {
      if (disposed) return { destroyed: true, alreadyDisposed: true };
      for (const { target, name, original, wrapped } of wrappedMethods.splice(0)) {
        if (target[name] === wrapped) target[name] = original;
      }
      for (const { name, original, wrapped } of drawHooks.splice(0)) {
        try {
          if (glRef && glRef[name] === wrapped) glRef[name] = original;
        } catch (_restoreError) {
          // best-effort restore
        }
      }
      for (const entry of pagesEntries.values()) releaseEntry(entry);
      pagesEntries.clear();
      fallbackRectsByPage.clear();
      explicitFullPages.clear();
      if (ownManager && typeof manager.destroyAll === 'function') {
        try {
          manager.destroyAll();
        } catch (_destroyError) {
          // best-effort
        }
      }
      disposed = true;
      return { destroyed: true, alreadyDisposed: false };
    },
    dispose() {
      return adapter.destroyAll();
    },
  };

  function texturesFor(page) {
    const handle = getTexture(page);
    return handle === null || handle === undefined ? undefined : handle;
  }

  // Ensure pending dirty rects reach the GPU before ANY draw/present on the GL
  // context reads atlas textures — even for glyphs added after sync() or pages
  // that need eviction full-upload replacement.
  // CRITICAL: these hooks run AFTER the renderer already bound the texture it
  // wants to sample for this draw. Flushing binds atlas textures on unit 0, so
  // we MUST save unit 0's live TEXTURE_BINDING_2D before flushing and restore
  // it (reconciling manager bind cache) before invoking the real draw.
  const glRef = options.gl && (typeof options.gl === 'object' || typeof options.gl === 'function')
    ? options.gl
    : (manager && manager.gl && (typeof manager.gl === 'object' || typeof manager.gl === 'function') ? manager.gl : null);

  function rawSaveUnitZeroBinding() {
    if (!glRef) return { known: false, handle: null };
    const TEXTURE0 = glRef.TEXTURE0 !== undefined ? glRef.TEXTURE0 : 0x84c0;
    const ACTIVE_TEXTURE = glRef.ACTIVE_TEXTURE !== undefined ? glRef.ACTIVE_TEXTURE : 0x84e0;
    const TEXTURE_BINDING_2D = glRef.TEXTURE_BINDING_2D !== undefined ? glRef.TEXTURE_BINDING_2D : 0x8069;
    let prevActive = null;
    try {
      if (typeof glRef.getParameter === 'function') prevActive = glRef.getParameter(ACTIVE_TEXTURE);
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        glRef.activeTexture(TEXTURE0);
      }
      if (typeof glRef.getParameter !== 'function') return { known: false, handle: null };
      const handle = glRef.getParameter(TEXTURE_BINDING_2D);
      if (handle === null || typeof handle === 'object' || typeof handle === 'function') {
        return { known: true, handle };
      }
      return { known: false, handle: null };
    } catch (_err) {
      return { known: false, handle: null };
    } finally {
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        try { glRef.activeTexture(prevActive); } catch (_err) { /* best-effort */ }
      }
    }
  }

  function rawRestoreUnitZeroBinding(saved) {
    if (!glRef || !saved || !saved.known) return;
    const TEXTURE0 = glRef.TEXTURE0 !== undefined ? glRef.TEXTURE0 : 0x84c0;
    const ACTIVE_TEXTURE = glRef.ACTIVE_TEXTURE !== undefined ? glRef.ACTIVE_TEXTURE : 0x84e0;
    const TEXTURE_2D = glRef.TEXTURE_2D !== undefined ? glRef.TEXTURE_2D : 0x0de1;
    let prevActive = null;
    try {
      if (typeof glRef.getParameter === 'function') prevActive = glRef.getParameter(ACTIVE_TEXTURE);
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        glRef.activeTexture(TEXTURE0);
      }
      if (typeof glRef.bindTexture === 'function') glRef.bindTexture(TEXTURE_2D, saved.handle);
    } catch (_err) {
      // best-effort restore
    } finally {
      if (prevActive !== null && prevActive !== TEXTURE0 && typeof glRef.activeTexture === 'function') {
        try { glRef.activeTexture(prevActive); } catch (_err) { /* best-effort */ }
      }
    }
  }

  function saveUnitZeroForDraw() {
    if (typeof manager.saveUploadContextForDraw === 'function') {
      try { return { mode: 'ctx', saved: manager.saveUploadContextForDraw() }; } catch (_err) { /* fall through */ }
    }
    if (typeof manager.savePrimaryBinding === 'function') {
      try { return { mode: 'mgr', saved: manager.savePrimaryBinding() }; } catch (_err) { /* fall through */ }
    }
    return { mode: 'raw', saved: rawSaveUnitZeroBinding() };
  }

  function restoreUnitZeroForDraw(token) {
    if (!token) return;
    if (token.mode === 'ctx' && typeof manager.restoreUploadContextForDraw === 'function') {
      manager.restoreUploadContextForDraw(token.saved);
      return;
    }
    if (token.mode === 'mgr' && typeof manager.restorePrimaryBinding === 'function') {
      manager.restorePrimaryBinding(token.saved);
      return;
    }
    rawRestoreUnitZeroBinding(token.saved);
    if (typeof manager.invalidateUnitZeroBindingCache === 'function') manager.invalidateUnitZeroBindingCache();
  }

  if (options.drawHook !== false && glRef) {
    const names = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements', 'readPixels'];
    for (const name of names) {
      let fn;
      try {
        fn = glRef[name];
      } catch (_err) {
        fn = undefined;
      }
      if (typeof fn !== 'function') continue;
      const wrapped = function atlasBeforeDrawFlush(...args) {
        if (inBeforeDraw) return fn.apply(this, args);
        inBeforeDraw = true;
        let token = null;
        try {
          token = saveUnitZeroForDraw();
          flush();
        } catch (err) {
          try { restoreUnitZeroForDraw(token); } catch (_restoreError) { /* best-effort */ }
          inBeforeDraw = false;
          throw err;
        }
        inBeforeDraw = false;
        // Restore unit 0's bound texture BEFORE the real draw runs so this draw
        // samples the texture the caller bound, not the last flushed atlas page.
        try {
          restoreUnitZeroForDraw(token);
        } catch (_restoreError) {
          // Never prevent draw on best-effort cache restore failure.
        }
        return fn.apply(this, args);
      };
      try {
        glRef[name] = wrapped;
        drawHooks.push({ name, original: fn, wrapped });
      } catch (_assignError) {
        // Non-writable GL method: sync/bindTexture hooks still cover draw.
      }
    }
  }

  return adapter;
}

export const createAtlasTextureUploader = createGlyphAtlasUploader;
export default createGlyphAtlasUploader;
