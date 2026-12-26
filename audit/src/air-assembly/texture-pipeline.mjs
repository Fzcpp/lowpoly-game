/**
 * GL texture upload pipeline for the AIR1 runtime assembly.
 *
 * Wraps `createTextureManager` (immutable storage + upload accounting) behind the `sync(plan, ctx)`
 * contract expected by `air-runtime`:
 *   - every glyph atlas page (air-font atlas pages carry `{ pageIndex, width, height, format, data }`)
 *     gets a GL texture lazily and is re-uploaded only when its placement list grows;
 *   - `sync` returns `{ textureUploads, textures }` where `textures(page)` resolves a texture handle
 *     for the WebGL2 renderer's page bindings (glyph pages first, then injected external textures);
 *   - `plan` is inspected only for accounting; GL textures for gradients are owned by air-render.
 *
 * Pure JS: GL context and optional external handles are injected; no host globals are touched.
 */

import { createTextureManager } from '../air-texture/texture-manager.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';

function mapAtlasFormat(format) {
  const f = String(format === undefined || format === null ? 'r8' : format).toLowerCase();
  if (f === 'r8' || f === 'alpha') return 'r8';
  if (f === 'rgba8' || f === 'rgba') return 'rgba8';
  return 'rgba8';
}

function normalizeExternalTextures(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'function' || value instanceof Map || Array.isArray(value) || ArrayBuffer.isView(value)) return value;
  if (typeof value === 'object') return value;
  throw airAssemblyError(
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    'createAssemblyTexturePipeline: externalTextures must be a function, Map, array, or page-keyed object',
  );
}

function lookupExternal(external, page) {
  if (external === null) return null;
  let raw;
  if (typeof external === 'function') raw = external(page);
  else if (external instanceof Map) raw = external.get(page);
  else if (Array.isArray(external) || ArrayBuffer.isView(external)) raw = external[page];
  else if (typeof external === 'object' && Object.prototype.hasOwnProperty.call(external, page)) raw = external[page];
  return raw === undefined || raw === null ? null : raw;
}

function pagePlacementCount(page) {
  if (Array.isArray(page.placements)) return page.placements.length;
  const n = Number(page.glyphCount);
  return Number.isFinite(n) ? n : 0;
}

function pageSignature(page) {
  const data = page.data;
  const bytes = data && typeof data.byteLength === 'number' ? data.byteLength : 0;
  return `${page.width}x${page.height}:${mapAtlasFormat(page.format)}:${pagePlacementCount(page)}:${bytes}`;
}

/**
 * @param {object} options
 * @param {object} options.gl WebGL2 context (or compatible mock)
 * @param {object} [options.atlas] air-font glyph atlas
 * @param {object} [options.manager] prebuilt createTextureManager instance
 * @param {number} [options.maxTextureBytes]
 * @param {*} [options.externalTextures]
 */
export function createAssemblyTexturePipeline(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: options object is required');
  }
  const gl = options.gl;
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw airAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, 'createAssemblyTexturePipeline: options.gl is required');
  }
  const atlas = options.atlas && typeof options.atlas === 'object' ? options.atlas : null;
  const externalTextures = normalizeExternalTextures(options.externalTextures);
  let manager;
  if (options.manager && typeof options.manager === 'object' && typeof options.manager.createTexture === 'function') {
    manager = options.manager;
  } else {
    try {
      manager = createTextureManager({
        gl,
        maxTextureBytes: options.maxTextureBytes,
      });
    } catch (err) {
      throw airAssemblyError(
        AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED,
        `createAssemblyTexturePipeline: createTextureManager failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
  }

  const entries = new Map();
  let frameUploads = 0;
  let totalUploads = 0;
  let disposed = false;

  function releaseEntry(entry) {
    if (!entry) return;
    try {
      manager.release(entry.texId);
    } catch (_releaseError) {
      // Best-effort release; destroyAll covers final teardown.
    }
  }

  function ensurePageTexture(page) {
    const pageIndex = page.pageIndex;
    const format = mapAtlasFormat(page.format);
    const signature = pageSignature(page);
    let entry = entries.get(pageIndex);
    if (entry && (entry.width !== page.width || entry.height !== page.height || entry.format !== format)) {
      releaseEntry(entry);
      entries.delete(pageIndex);
      entry = null;
    }
    if (!entry) {
      const texId = manager.createTexture({
        width: page.width,
        height: page.height,
        format,
        filter: 'linear',
        wrap: 'clamp',
        data: page.data,
      });
      entry = {
        texId,
        width: page.width,
        height: page.height,
        format,
        signature,
        pageRef: page,
      };
      entries.set(pageIndex, entry);
      frameUploads += 1;
      totalUploads += 1;
      return entry;
    }
    if (entry.signature !== signature || entry.pageRef !== page) {
      if (entry.signature !== signature) {
        manager.updateSubTexture(entry.texId, {
          x: 0,
          y: 0,
          width: page.width,
          height: page.height,
          data: page.data,
        });
        frameUploads += 1;
        totalUploads += 1;
      }
      entry.signature = signature;
      entry.pageRef = page;
    }
    return entry;
  }

  function syncAtlasPages() {
    if (disposed || !atlas || typeof atlas.getPages !== 'function') return;
    const pages = atlas.getPages();
    const live = new Set();
    for (const page of pages) {
      if (!page || !Number.isInteger(page.pageIndex)) continue;
      live.add(page.pageIndex);
      ensurePageTexture(page);
    }
    for (const [pageIndex, entry] of Array.from(entries.entries())) {
      if (live.has(pageIndex)) continue;
      releaseEntry(entry);
      entries.delete(pageIndex);
    }
  }

  function getTexture(page) {
    if (typeof page !== 'number' || !Number.isInteger(page)) {
      const external = lookupExternal(externalTextures, page);
      return external === undefined ? null : external;
    }
    const entry = entries.get(page);
    if (entry) {
      try {
        return manager.getTextureHandle(entry.texId);
      } catch (_handleError) {
        return null;
      }
    }
    return lookupExternal(externalTextures, page);
  }

  function texturesFor(page) {
    const handle = getTexture(page);
    return handle === null || handle === undefined ? undefined : handle;
  }

  function sync() {
    if (disposed) return { textureUploads: 0, textures: texturesFor };
    frameUploads = 0;
    syncAtlasPages();
    return { textureUploads: frameUploads, textures: texturesFor };
  }

  const adapter = {
    manager,
    getTexture,
    textures: texturesFor,
    sync,
    upload: sync,
    getStats() {
      const managerStats = typeof manager.getStats === 'function' ? manager.getStats() : null;
      return {
        glyphPages: entries.size,
        totalGlyphUploads: totalUploads,
        frameGlyphUploads: frameUploads,
        manager: managerStats,
      };
    },
    getTextureBinding() {
      return texturesFor;
    },
    destroyAll() {
      for (const entry of entries.values()) releaseEntry(entry);
      entries.clear();
      if (typeof manager.destroyAll === 'function') {
        try {
          manager.destroyAll();
        } catch (_destroyError) {
          // Best-effort cleanup.
        }
      }
      return { destroyed: true };
    },
    dispose() {
      if (disposed) return { disposed: true, alreadyDisposed: true };
      disposed = true;
      adapter.destroyAll();
      return { disposed: true, alreadyDisposed: false };
    },
  };
  return adapter;
}

export default createAssemblyTexturePipeline;
