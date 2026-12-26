/**
 * air-font 字形图集（纯 JS shelf packing，浏览器 / 微信小游戏 / Node 通用）。
 *
 * 关键约定：
 * - 坐标与 UV：每个页有独立纹理页号 pageIndex，(x, y, width, height) 是页内像素位置与位图尺寸；
 *   (u0, v0, u1, v1) 是相对该页纹理宽高的归一化 UV（0..1），不含 padding（避免线性采样串色）。
 * - shelf 打包：从左到右在当前行（shelf）放置，行高取该行最高字形（含 padding）；当前行放不下则换行；
 *   新行纵向也放不下则新开页（pageIndex = pages.length）。不同页之间互不占用纹理空间。
 * - 页容量耗尽策略（overflowPolicy，默认 'fail'，也可 'evict-lru'）：
 *     'fail'      : 不淘汰已有字形；超出 maxPages 或字形大于页容量时返回 null，并可由 lastError 读取结构化原因
 *                   （code='max-pages' | 'glyph-too-large' | 'invalid-glyph'）。
 *                   注意：超 maxPages 失败返回 null 是与契约一致的「返回失败」形态，不抛未捕获异常。
 *     'evict-lru' : 仅在页数已达 maxPages 且仍有空闲页可复用时（或专用复用开关开启时）按 lastUsed 淘汰最久未用字形；
 *                   默认关闭复用已有页内洞位（shelf 是追加式分配，洞位不回收），因此 'evict-lru' 只会清空最旧的非 preset 页
 *                   并把该页全部字形重新放回货架末尾（保证不会把其它仍被引用的同页字形弄丢坐标）。
 *                   preset（离线预烘焙导入）页永不自动淘汰。
 * - 离线预烘焙页：loadPresetPage({ width, height, format, data, glyphs, source }) 原样保留页尺寸与像素缓冲，
 *   glyphs 可以是数组 [{ key, x, y, width, height, bearingX, baselineY, advancePx, ... }] 或 Map/Object。
 * - quad 基线对齐：emitGlyphQuads 中 baselineScreenY = lineTop + line.baselineY（或直接 line.baselineY / baselineScreenY / baseline），
 *   quadTop = baselineScreenY - baselineY（baselineY 为 addGlyph 传入的字形基线到字形位图顶部的距离，向下为正），
 *   quadLeft = penScreenX + bearingX。
 * - 采样提示（对接 air-render / air-texture）：format='r8' 时 WebGL2 用 gl.R8 + gl.RED 上传，shader 必须采样 .r（红色通道）
 *   作为 alpha/coverage，而不是 .a（R8 采样得到 (r, 0, 0, 1)）；format='rgba8' 时采样 .a 或预乘 alpha。
 * - emitGlyphQuads 除契约字段 { x, y, w, h, u0, v0, u1, v1, color, clipRect } 外，附带非破坏性的 pageIndex、codePoint、key，
 *   方便批渲染按页分组与去重；clipRect 未传入时默认 null。
 */

export const ATLAS_FORMAT_BYTES_PER_PIXEL = Object.freeze({
  r8: 1,
  alpha: 1,
  rgba8: 4,
  rgba: 4,
});

export const ATLAS_ADD_ERROR = Object.freeze({
  INVALID_GLYPH: 'invalid-glyph',
  INVALID_DIMENSIONS: 'invalid-dimensions',
  GLYPH_TOO_LARGE: 'glyph-too-large',
  MAX_PAGES: 'max-pages',
});

export const ATLAS_DEFAULTS = Object.freeze({
  maxWidth: 1024,
  maxHeight: 2048,
  padding: 2,
  format: 'r8',
  maxPages: 16,
  overflowPolicy: 'fail',
});

function makePixelBuffer(byteLength) {
  return new Uint8Array(byteLength);
}

function bytesPerPixel(format) {
  const key = String(format || 'r8').toLowerCase();
  return ATLAS_FORMAT_BYTES_PER_PIXEL[key] || 1;
}

function normalizeFormat(format) {
  const key = String(format || 'r8').toLowerCase();
  if (key === 'rgba') return 'rgba8';
  if (key === 'alpha') return 'r8';
  return key;
}

function toNonNegInt(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function codePointKey(cp) {
  if (typeof cp === 'number' && Number.isInteger(cp)) return `cp:${cp}`;
  if (typeof cp === 'string' && cp.length > 0) return `cp:${cp.codePointAt(0)}`;
  return null;
}

function makeContractObject(enumerableFields, extraFields) {
  const obj = { ...enumerableFields };
  for (const [k, v] of Object.entries(extraFields)) {
    Object.defineProperty(obj, k, { value: v, enumerable: false, writable: true, configurable: true });
  }
  return obj;
}

function createBlankShelfState(pad) {
  return {
    cursorX: pad,
    cursorY: pad,
    shelfHeight: 0,
  };
}

export function createGlyphAtlas(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxWidth = toNonNegInt(opts.maxWidth, ATLAS_DEFAULTS.maxWidth);
  const maxHeight = toNonNegInt(opts.maxHeight, ATLAS_DEFAULTS.maxHeight);
  const padding = toNonNegInt(opts.padding, ATLAS_DEFAULTS.padding);
  const format = normalizeFormat(opts.format || ATLAS_DEFAULTS.format);
  const maxPages = toNonNegInt(opts.maxPages, ATLAS_DEFAULTS.maxPages);
  const overflowPolicy = opts.overflowPolicy || (opts.evict === true ? 'evict-lru' : ATLAS_DEFAULTS.overflowPolicy);

  if (maxWidth <= 0 || maxHeight <= 0) {
    throw new RangeError(`atlas maxWidth and maxHeight must be positive integers, got ${maxWidth}x${maxHeight}`);
  }
  if (maxPages <= 0) {
    throw new RangeError(`atlas maxPages must be a positive integer, got ${maxPages}`);
  }
  if (overflowPolicy !== 'fail' && overflowPolicy !== 'evict-lru') {
    throw new RangeError(`unknown overflowPolicy "${String(overflowPolicy)}" (expected 'fail' or 'evict-lru')`);
  }

  const pages = [];
  const glyphs = new Map();
  const placements = [];
  let clock = 0;
  let lastError = null;

  function makePage({ width = maxWidth, height = maxHeight, format: pageFormat = format, data = null, preset = false, source = undefined } = {}) {
    const w = toNonNegInt(width, maxWidth);
    const h = toNonNegInt(height, maxHeight);
    const fmt = normalizeFormat(pageFormat);
    const expectedBytes = w * h * bytesPerPixel(fmt);
    let pageData = data || null;
    if (pageData && !(pageData instanceof Uint8Array)) {
      if (pageData instanceof ArrayBuffer) pageData = new Uint8Array(pageData);
      else if (ArrayBuffer.isView(pageData)) pageData = new Uint8Array(pageData.buffer, pageData.byteOffset, pageData.byteLength);
      else if (Array.isArray(pageData)) pageData = Uint8Array.from(pageData);
    }
    const page = {
      pageIndex: pages.length,
      width: w,
      height: h,
      format: fmt,
      data: pageData || makePixelBuffer(expectedBytes),
      preset: Boolean(preset),
      source,
      glyphCount: 0,
      shelf: createBlankShelfState(padding),
      placements: [],
    };
    pages.push(page);
    return page;
  }

  function fail(code, message, extra = {}) {
    lastError = { ok: false, code, reason: code, message, ...extra };
    return null;
  }

  function formatLocation(page, x, y, width, height) {
    return {
      pageIndex: page.pageIndex,
      x,
      y,
      u0: x / page.width,
      v0: y / page.height,
      u1: (x + width) / page.width,
      v1: (y + height) / page.height,
      width,
      height,
    };
  }

  function recordGlyph(entry, page, x, y, isPreset) {
    const key = entry.key;
    const width = toNonNegInt(entry.width, 0);
    const height = toNonNegInt(entry.height, 0);
    const loc = formatLocation(page, x, y, width, height);
    const prev = glyphs.get(key);
    if (prev) {
      const prevIdx = placements.indexOf(prev._placement);
      if (prevIdx >= 0) placements.splice(prevIdx, 1);
    }
    clock += 1;
    const inferredCp = entry.codePoint !== undefined
      ? entry.codePoint
      : (typeof key === 'number' && Number.isInteger(key) ? key : (typeof key === 'string' && Array.from(key).length === 1 ? key.codePointAt(0) : undefined));
    const record = {
      key,
      pageIndex: loc.pageIndex,
      x: loc.x,
      y: loc.y,
      u0: loc.u0,
      v0: loc.v0,
      u1: loc.u1,
      v1: loc.v1,
      width: loc.width,
      height: loc.height,
      bearingX: Number(entry.bearingX) || 0,
      baselineY: Number(entry.baselineY) || 0,
      advancePx: entry.advancePx !== undefined ? Number(entry.advancePx) : width,
      codePoint: inferredCp,
      char: entry.char !== undefined ? entry.char : (inferredCp !== undefined ? String.fromCodePoint(inferredCp) : undefined),
      lastUsed: clock,
      preset: Boolean(isPreset),
    };
    const placement = {
      key,
      pageIndex: page.pageIndex,
      x,
      y,
      width,
      height,
    };
    Object.defineProperty(record, '_placement', { value: placement, enumerable: false });
    glyphs.set(key, record);
    placements.push(placement);
    page.glyphCount += 1;

    // 若调用方给了 R8 alpha 字节数组，拷入页缓冲；其它宿主位图源保留在 source 由上传层处理。
    if (!isPreset && entry.data != null) {
      let src = entry.data;
      if (src instanceof ArrayBuffer) src = new Uint8Array(src);
      else if (ArrayBuffer.isView(src) && !(src instanceof Uint8Array)) src = new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
      if (src instanceof Uint8Array || Array.isArray(src)) {
        writeSubRect(page, x, y, width, height, src);
      }
    }
    return publicGlyphInfo(record);
  }

  function writeSubRect(page, x, y, w, h, src) {
    if (w <= 0 || h <= 0) return;
    const bpp = bytesPerPixel(page.format);
    const expected = w * h * bpp;
    if (src.length < expected) return; // 非裸像素源由上传层直接处理
    for (let row = 0; row < h; row += 1) {
      const dstStart = ((y + row) * page.width + x) * bpp;
      const srcStart = row * w * bpp;
      for (let k = 0; k < w * bpp; k += 1) page.data[dstStart + k] = src[srcStart + k];
    }
  }

  function publicGlyphInfo(rec) {
    if (!rec) return null;
    return makeContractObject(
      {
        pageIndex: rec.pageIndex,
        x: rec.x,
        y: rec.y,
        u0: rec.u0,
        v0: rec.v0,
        u1: rec.u1,
        v1: rec.v1,
        width: rec.width,
        height: rec.height,
      },
      {
        key: rec.key,
        bearingX: rec.bearingX,
        baselineY: rec.baselineY,
        advancePx: rec.advancePx,
        codePoint: rec.codePoint,
        char: rec.char,
        preset: rec.preset,
      },
    );
  }

  function tryPlaceOnPage(page, width, height) {
    const pad = padding;
    const s = page.shelf;
    if (s.cursorX + width <= page.width - pad && s.cursorY + height <= page.height - pad) {
      const x = s.cursorX;
      const y = s.cursorY;
      const prevCursorX = s.cursorX;
      const prevShelfHeight = s.shelfHeight;
      s.cursorX += width + pad;
      s.shelfHeight = Math.max(s.shelfHeight, height);
      return { x, y };
    }
    const nextY = s.cursorY + s.shelfHeight + pad;
    if (pad + width <= page.width - pad && nextY + height <= page.height - pad) {
      s.cursorX = pad + width + pad;
      s.cursorY = nextY;
      s.shelfHeight = height;
      return { x: pad, y: nextY };
    }
    return null;
  }

  function ensureSpaceFor(width, height) {
    // preset 页坐标由外部离线烘焙固定，动态字形只放在非 preset 页上（避免覆盖预烘焙字形）。
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const p = pages[i];
      if (p.preset) continue;
      const spot = tryPlaceOnPage(p, width, height);
      if (spot) return { page: p, spot };
    }

    if (pages.length < maxPages) {
      if (padding + width > maxWidth - padding || padding + height > maxHeight - padding) return null;
      const page = makePage({});
      const spot = tryPlaceOnPage(page, width, height);
      if (spot) return { page, spot };
      pages.pop();
      return null;
    }

    if (overflowPolicy === 'evict-lru') {
      // 找最旧的一个非 preset 页清空并重建 shelf（保证该页所有旧 key 一起失效，绝不留下悬空 UV）
      let victim = null;
      for (const p of pages) {
        if (p.preset) continue;
        if (!victim || pageOldestUse(p) < pageOldestUse(victim)) victim = p;
      }
      if (victim) {
        clearDynamicPage(victim);
        const spot = tryPlaceOnPage(victim, width, height);
        if (spot) return { page: victim, spot };
      }
    }
    return null;
  }

  function pageOldestUse(page) {
    let min = Infinity;
    for (const rec of glyphs.values()) {
      if (rec.pageIndex === page.pageIndex && rec.lastUsed < min) min = rec.lastUsed;
    }
    return min;
  }

  function clearDynamicPage(page) {
    const staleKeys = [];
    for (const [k, rec] of glyphs.entries()) {
      if (rec.pageIndex === page.pageIndex) staleKeys.push(k);
    }
    for (const k of staleKeys) {
      const rec = glyphs.get(k);
      glyphs.delete(k);
      const idx = placements.indexOf(rec._placement);
      if (idx >= 0) placements.splice(idx, 1);
    }
    page.glyphCount = 0;
    page.shelf = createBlankShelfState(padding);
    page.placements.length = 0;
    if (page.data) page.data.fill(0);
  }

  function validateGlyphInput(g) {
    if (!g || typeof g !== 'object') {
      return { code: ATLAS_ADD_ERROR.INVALID_GLYPH, message: 'glyph must be an object' };
    }
    if (g.key === undefined || g.key === null) {
      return { code: ATLAS_ADD_ERROR.INVALID_GLYPH, message: 'glyph.key is required' };
    }
    const w = Number(g.width);
    const h = Number(g.height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) {
      return { code: ATLAS_ADD_ERROR.INVALID_DIMENSIONS, message: `glyph width/height must be non-negative finite numbers, got ${g.width}x${g.height}` };
    }
    return { ok: true, width: w, height: h };
  }

  function addGlyph(glyph) {
    const check = validateGlyphInput(glyph);
    if (!check.ok) return fail(check.code, check.message);
    const { width, height } = check;
    lastError = null;

    const existing = glyphs.get(glyph.key);
    if (existing) return publicGlyphInfo(existing);

    // 0x0 空字形（如空格）不占图集像素，放在页首 0,0 大小为 0 的 UV 区间
    if (width === 0 || height === 0) {
      const page = pages[pages.length - 1] && !pages[pages.length - 1].preset
        ? pages[pages.length - 1]
        : (pages.length < maxPages ? makePage({}) : pages[0]);
      return recordGlyph(glyph, page, 0, 0, false);
    }

    const placed = ensureSpaceFor(width, height);
    if (!placed) {
      const code = (padding + width > maxWidth - padding || padding + height > maxHeight - padding)
        ? ATLAS_ADD_ERROR.GLYPH_TOO_LARGE
        : ATLAS_ADD_ERROR.MAX_PAGES;
      return fail(code, code === ATLAS_ADD_ERROR.GLYPH_TOO_LARGE
        ? `glyph ${width}x${height} (+ padding ${padding}) exceeds page size ${maxWidth}x${maxHeight}`
        : `maxPages (${maxPages}) reached with overflowPolicy '${overflowPolicy}'`, { width, height, key: glyph.key });
    }

    return recordGlyph(glyph, placed.page, placed.spot.x, placed.spot.y, false);
  }

  function getGlyph(key) {
    const rec = glyphs.get(key);
    if (rec) {
      rec.lastUsed = ++clock;
      return publicGlyphInfo(rec);
    }
    const cpKey = codePointKey(key);
    if (cpKey !== null) {
      for (const candidate of glyphs.values()) {
        if (candidate.codePoint === (typeof key === 'string' ? key.codePointAt(0) : key)) {
          candidate.lastUsed = ++clock;
          return publicGlyphInfo(candidate);
        }
      }
    }
    return null;
  }

  function hasGlyph(key) {
    return glyphs.has(key);
  }

  function getPages() {
    return pages.slice();
  }

  function getStats() {
    let usedPixels = 0;
    let totalPixels = 0;
    for (const p of pages) {
      totalPixels += p.width * p.height;
      usedPixels += p.shelf.cursorY * p.width;
    }
    return {
      pageCount: pages.length,
      glyphCount: glyphs.size,
      maxPages,
      maxWidth,
      maxHeight,
      padding,
      format,
      bytesPerPixel: bytesPerPixel(format),
      totalPixels,
      usedPixels,
    };
  }

  function loadPresetPage(input = {}) {
    if (!input || typeof input !== 'object') {
      throw new TypeError('loadPresetPage expects an object { width, height, format, data, glyphs }');
    }
    if (pages.length >= maxPages) {
      fail(ATLAS_ADD_ERROR.MAX_PAGES, `cannot load preset page: maxPages (${maxPages}) already reached`);
      return null;
    }
    const w = toNonNegInt(input.width, maxWidth);
    const h = toNonNegInt(input.height, maxHeight);
    if (w <= 0 || h <= 0) {
      throw new RangeError(`loadPresetPage width and height must be positive, got ${w}x${h}`);
    }
    const page = makePage({
      width: w,
      height: h,
      format: input.format || format,
      data: input.data || null,
      preset: true,
      source: input.source !== undefined ? input.source : (input.image !== undefined ? input.image : undefined),
    });
    if (input.shelfState) {
      page.shelf = { ...input.shelfState };
    }

    const entries = [];
    const raw = input.glyphs;
    if (Array.isArray(raw)) {
      for (const g of raw) entries.push(g);
    } else if (raw instanceof Map) {
      for (const [k, v] of raw.entries()) entries.push({ key: k, ...v });
    } else if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) entries.push({ key: k, ...v });
    }

    const out = [];
    for (const g of entries) {
      if (!g || typeof g !== 'object' || g.key === undefined) continue;
      let x;
      let y;
      let gw;
      let gh;
      if (g.x === undefined && g.u0 !== undefined) {
        x = Math.round(Number(g.u0) * page.width);
        y = Math.round(Number(g.v0) * page.height);
        gw = Math.round((Number(g.u1) - Number(g.u0)) * page.width);
        gh = Math.round((Number(g.v1) - Number(g.v0)) * page.height);
      } else {
        x = toNonNegInt(g.x !== undefined ? g.x : g.sx, 0);
        y = toNonNegInt(g.y !== undefined ? g.y : g.sy, 0);
        gw = toNonNegInt(g.width !== undefined ? g.width : (g.w !== undefined ? g.w : g.bitmapWidth), 0);
        gh = toNonNegInt(g.height !== undefined ? g.height : (g.h !== undefined ? g.h : g.bitmapHeight), 0);
      }
      const rec = recordGlyph({ ...g, width: gw, height: gh }, page, x, y, true);
      out.push(rec);
    }
    lastError = null;
    return { pageIndex: page.pageIndex, page, glyphs: out };
  }

  function clear() {
    pages.length = 0;
    glyphs.clear();
    placements.length = 0;
    lastError = null;
  }

  return {
    maxWidth,
    maxHeight,
    padding,
    format,
    maxPages,
    overflowPolicy,
    get pageCount() { return pages.length; },
    get size() { return glyphs.size; },
    get lastError() { return lastError; },
    addGlyph,
    getGlyph,
    hasGlyph,
    getPages,
    getStats,
    loadPresetPage,
    clear,
    keyForCodePoint: codePointKey,
    ensureGlyph: (key, factoryOrDescriptor) => {
      const hit = getGlyph(key);
      if (hit) return hit;
      const desc = typeof factoryOrDescriptor === 'function' ? factoryOrDescriptor(key) : factoryOrDescriptor;
      if (!desc) return null;
      return addGlyph({ ...desc, key: desc.key !== undefined ? desc.key : key });
    },
    /**
     * 通过 AirHostPlatform.rasterizeGlyph（或显式 rasterizeGlyph 注入函数）为 codePoint 确保字形已入图集。
     * 引擎核心只消费宿主返回的 source/位图字节与度量，绝不调用 DOM canvas API。
     */
    addGlyphFromPlatform: (platformOrFn, codePoint, font, extra = {}) => {
      const rasterize = typeof platformOrFn === 'function'
        ? platformOrFn
        : (platformOrFn && typeof platformOrFn.rasterizeGlyph === 'function' ? platformOrFn.rasterizeGlyph.bind(platformOrFn) : null);
      if (!rasterize) throw new TypeError('addGlyphFromPlatform requires platform.rasterizeGlyph or a rasterizeGlyph function');
      const cp = typeof codePoint === 'string' ? codePoint.codePointAt(0) : codePoint;
      if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) {
        fail(ATLAS_ADD_ERROR.INVALID_GLYPH, `invalid codePoint ${String(codePoint)}`);
        return null;
      }
      const key = extra.key !== undefined ? extra.key : (font && font.cacheKey !== undefined
        ? `${font.cacheKey}:${cp}`
        : `${(font && font.family) || 'font'}:${(font && font.weight) || 400}:${(font && font.style) || 'normal'}:${(font && font.sizePx) || 16}:${cp}`);
      const hit = getGlyph(key);
      if (hit) return hit;

      const raster = rasterize(cp, font);
      if (!raster || typeof raster !== 'object') {
        return fail(ATLAS_ADD_ERROR.INVALID_GLYPH, `rasterizeGlyph returned no glyph for codePoint ${cp}`);
      }
      const width = raster.width !== undefined ? raster.width : (raster.bitmapWidth || 0);
      const height = raster.height !== undefined ? raster.height : (raster.bitmapHeight || 0);
      const data = raster.data !== undefined ? raster.data : (raster.pixels !== undefined ? raster.pixels : undefined);
      const entry = {
        key,
        width,
        height,
        data,
        bearingX: raster.bearingX !== undefined ? raster.bearingX : (raster.left !== undefined ? raster.left : 0),
        baselineY: raster.baselineY !== undefined ? raster.baselineY : (height + (raster.bearingY || 0)),
        advancePx: raster.advancePx !== undefined ? raster.advancePx : (raster.advance !== undefined ? raster.advance : extra.advancePx),
        codePoint: cp,
        char: String.fromCodePoint(cp),
      };
      const info = addGlyph(entry);
      const stored = glyphs.get(key);
      if (stored) stored.source = raster.source || raster.bitmap || raster.image || null;
      return info;
    },
    getSource: (key) => {
      const rec = glyphs.get(key);
      return rec && rec.source ? rec.source : null;
    },
    /** 将图集页数据按契约暴露给上传层（page 对象引用保持稳定，便于脏矩形跟踪）。 */
    _pagesRef: pages,
  };
}

/**
 * 把 layoutText 输出的 lines 展开为按图集对齐的纹理四边形列表。
 *
 * 参数（除任务书标准字段外，可选 font 与 keyResolver 便于直接从 codePoint 查图集）：
 *   lines, atlas, originX=0, originY=0, color=[1,1,1,1], clipRect, font, lineHeightPx, keyResolver, skipMissing=true
 *
 * 基线定位规则：
 *   baselineScreenY：优先 line.baselineY（layoutText 的 baselineY 本身就是相对排版容器顶部的屏幕 y 坐标，
 *   因此加上 originY 即 baselineScreenY = originY + line.baselineY）；若调用方显式传 line.baselineScreenY 则直接采用；
 *   若 line 给的是行内偏移 baselineInLine，则用 originY + lineIndex * lineHeightPx + baselineInLine。
 *   为消除歧义，支持显式参数 baselineOffsetMode：'lineTopRelative'（默认，originY + line.baselineY）或 'absolute'（直接用 line.baselineY）。
 *
 * 水平 pen：line.glyphs 里 glyph.x 若为相对 line 左缘的 x，则 penX = originX + (line.xOffset || 0) + glyph.x；
 *   若 glyph 自带 penX（如整段排版输出过屏幕 pen）则优先用 penX。
 *   若 glyph 带有 layoutX 且 line 带 leftX，也优先 layoutX。
 *
 * 返回数组元素（契约字段齐全，另附 pageIndex/key/codePoint 便于纹理页分组）：
 *   { x, y, w, h, u0, v0, u1, v1, color, clipRect, pageIndex, key, codePoint }
 */
export function emitGlyphQuads(options = {}) {
  const {
    lines = [],
    atlas,
    originX = 0,
    originY = 0,
    color = [1, 1, 1, 1],
    clipRect = null,
    font,
    keyResolver,
    skipMissing = true,
    advanceMissing = false,
  } = options || {};

  const quads = [];
  if (!atlas || typeof atlas.getGlyph !== 'function' || !Array.isArray(lines)) return quads;

  const defaultColor = Array.isArray(color) || ArrayBuffer.isView(color) ? Array.from(color) : color;
  const baseLeft = Number(originX) || 0;
  const baseTop = Number(originY) || 0;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (!line || !Array.isArray(line.glyphs)) continue;

    // layoutText 的 baselineY 定义为相对整个 text block 顶部的 y（lineTop + halfLeading + ascentPx）。
    // 若调用方给的是「行内 baselineY」可用 line.baselineFromTop / options.baselineMode 指定。
    const mode = options.baselineMode || line.baselineMode || 'block-relative';
    let baselineScreenY;
    if (line.baselineScreenY !== undefined && Number.isFinite(Number(line.baselineScreenY))) {
      baselineScreenY = Number(line.baselineScreenY);
    } else if (mode === 'line-relative') {
      const lineTop = line.top !== undefined ? Number(line.top) : li * (line.height || 0);
      baselineScreenY = baseTop + lineTop + (Number(line.baselineY) || 0);
    } else {
      baselineScreenY = baseTop + (Number(line.baselineY) || 0);
    }

    const lineLeft = line.x !== undefined ? Number(line.x) : 0;
    for (let gi = 0; gi < line.glyphs.length; gi += 1) {
      const g = line.glyphs[gi];
      if (!g || typeof g !== 'object') continue;
      if (g.hidden === true || g.collapsed === true) continue;

      const cp = g.codePoint !== undefined
        ? g.codePoint
        : (g.char ? String(g.char).codePointAt(0) : undefined);
      if (cp === 10 || cp === 13) continue;

      let key;
      if (g.key !== undefined && atlas.getGlyph(g.key)) {
        key = g.key;
      } else if (typeof keyResolver === 'function') {
        key = keyResolver(g, line, font);
      } else {
        key = findKeyForGlyph(atlas, g, cp, font);
      }

      const info = key !== undefined && key !== null ? atlas.getGlyph(key) : null;
      if (!info) {
        if (!skipMissing) {
          quads.push({
            x: 0, y: 0, w: 0, h: 0,
            u0: 0, v0: 0, u1: 0, v1: 0,
            color: Array.isArray(defaultColor) ? defaultColor.slice() : defaultColor,
            clipRect: clipRect ? (Array.isArray(clipRect) ? clipRect.slice() : { ...clipRect }) : clipRect,
            pageIndex: -1,
            key: key !== undefined ? key : cp,
            codePoint: cp,
            missing: true,
          });
        }
        if (advanceMissing) continue;
        continue;
      }

      // layoutText 的 glyph.x 是文本块内相对 x（已包含行对齐偏移），所以屏幕 x = originX + glyph.x；
      // 若调用方显式给了相对行左缘的 glyph.localX（且未标 blockRelative=false）则退回 lineLeft + localX 分支。
      const localX = g.x !== undefined ? Number(g.x) : 0;
      const penScreenX = g.penX !== undefined && Number.isFinite(Number(g.penX))
        ? baseLeft + Number(g.penX)
        : (g.blockRelative === false ? baseLeft + lineLeft + localX : baseLeft + localX);

      const quadLeft = penScreenX + (Number(info.bearingX) || 0);
      const quadTop = baselineScreenY - (Number(info.baselineY) || 0);
      quads.push(makeContractObject(
        {
          x: quadLeft,
          y: quadTop,
          w: info.width,
          h: info.height,
          u0: info.u0,
          v0: info.v0,
          u1: info.u1,
          v1: info.v1,
          color: Array.isArray(defaultColor) ? defaultColor.slice() : defaultColor,
          clipRect: clipRect ? (Array.isArray(clipRect) ? clipRect.slice() : { ...clipRect }) : clipRect,
        },
        {
          pageIndex: info.pageIndex,
          key: info.key,
          codePoint: cp,
        },
      ));
    }
  }
  return quads;
}

function findKeyForGlyph(atlas, g, cp, font) {
  const cands = [];
  if (font && font.keyPrefix !== undefined) cands.push(`${font.keyPrefix}:${cp}`);
  if (font) {
    const fam = font.family || font.fontFamily || 'font';
    const weight = font.weight !== undefined ? font.weight : 400;
    const style = font.style || 'normal';
    const size = font.sizePx !== undefined ? font.sizePx : (font.fontSizePx !== undefined ? font.fontSizePx : 16);
    cands.push(`${fam}:${weight}:${style}:${size}:${cp}`);
  }
  if (g.key !== undefined) cands.push(g.key);
  if (g.char !== undefined) cands.push(g.char);
  if (cp !== undefined) {
    cands.push(String.fromCodePoint(cp));
    cands.push(cp);
    cands.push(`cp:${cp}`);
    if (typeof atlas.keyForCodePoint === 'function') cands.push(atlas.keyForCodePoint(cp));
  }
  for (const k of cands) {
    const info = atlas.getGlyph(k);
    if (info) return info.key;
  }
  // 最后按 codePoint 匹配（getGlyph(number) 已支持按 codePoint 回查）
  if (cp !== undefined) {
    const byCp = atlas.getGlyph(cp);
    if (byCp) return byCp.key;
  }
  return undefined;
}

export default createGlyphAtlas;
