// ASCII bitmap glyph atlas layout + precomputed advance table.
// measureText is used ONLY when a glyph is baked into the atlas (once per baked glyph);
// layoutTextQuads() and every updateSlot('...', text) path use pure table lookups and
// integer arithmetic with zero measureText / layout-kernel calls for already-baked glyphs.
// M262: the first mount bakes only the glyph subset actually used by that mount
// (collectUsedGlyphCodePoints); glyphs that appear later are baked lazily, one measureText
// each, via bakeGlyphsIntoAtlas(). Slot index, grid layout and UVs are a pure function of
// the code point, so a subset/lazily baked glyph lands in exactly the same cell with
// exactly the same pixels as a full-charset bake.
// M318: on even integer DPRs the atlas also stacks native-size pages
// (pages 1..ATLAS_NATIVE_PAGE_MAX, one per device fontPx = fontSize*dpr) baked
// with `bold Ppx Consolas`; the page's cell is sampled 1:1 by a
// (cellW-1)/dpr x (cellH-1)/dpr quad (draw-plan native geometry), so the
// candidate glyph raster matches Chrome's same-size DOM raster instead of the
// 48px supersampled shape. Page addressing reuses glyphIndex (page*96+slot),
// advance measuring stays on the 48px base page, and odd DPRs keep the legacy bake.
// M279: bake cost profiling (fake-DOM, pure Node) showed the per-batch context setup and
// per-glyph fixed work were the only locally eliminable costs: ctx.font is now configured
// at most once per context (re-checked by state read-back per bake, never assumed), a bake
// with nothing to do returns before touching the context at all, repeated code points
// inside one batch are measured/filled once even without a bakedSlots table, and the
// sub-segment timers run only when a segments record is actually requested. Advance values,
// cell origins, fillText coordinates, baked-slot accounting and the boot boundary are
// unchanged; see test/mountir-kernel/m279-atlas-bake.test.mjs.

export const ATLAS_FIRST_CODE = 0x20;
export const ATLAS_LAST_CODE = 0x7e;
export const ATLAS_CHARSET = Array.from(
  { length: ATLAS_LAST_CODE - ATLAS_FIRST_CODE + 1 },
  (_, i) => String.fromCharCode(ATLAS_FIRST_CODE + i),
);
export const ATLAS_GLYPH_COUNT = ATLAS_CHARSET.length;
export const ATLAS_FONT_SIZE = 48;
export const ATLAS_CELL_W = ATLAS_FONT_SIZE * 2 / 3;
export const ATLAS_CELL_H = ATLAS_FONT_SIZE * 3 / 2;
export const ATLAS_COLS = 16;
export const ATLAS_BASE_ROWS = Math.ceil(ATLAS_GLYPH_COUNT / ATLAS_COLS);
// M318: the atlas is a stack of full-charset pages. Page 0 is the legacy 48px
// raster; pages 1..ATLAS_NATIVE_PAGE_MAX hold native-size rasters baked at the
// device font size (fontSize*dpr) so an even-DPR quad can sample them 1:1. The
// shader derives the cell from glyphIndex alone (col = g % 16, row = floor(g/16)),
// so a page-addressed glyph is simply slotBase + slotIndex with slotBase =
// pageIndex * ATLAS_PAGE_SLOTS; no shader or renderer change is needed.
export const ATLAS_PAGE_SLOTS = ATLAS_BASE_ROWS * ATLAS_COLS;
export const ATLAS_NATIVE_PAGE_MAX = 4;
export const ATLAS_ROWS = ATLAS_BASE_ROWS + ATLAS_NATIVE_PAGE_MAX * ATLAS_BASE_ROWS;
export const ATLAS_WIDTH = ATLAS_COLS * ATLAS_CELL_W;
export const ATLAS_HEIGHT = ATLAS_ROWS * ATLAS_CELL_H;
export const ATLAS_FONT = `bold ${ATLAS_FONT_SIZE}px Consolas, "Courier New", monospace`;
export const FALLBACK_ADVANCE_EM = 0.6;
// M318: native glyph pages are enabled when the device font size lands on a
// 1:1 texel grid. The shader maps the cell's [0.5, cellW-0.5] x [0.5, cellH-0.5]
// texel-center range across the quad; with a quad of (cellW-1, cellH-1) device
// pixels, every output pixel samples an exact texel center only when the quad
// origin is a half-integer device pixel. That parity holds for even integer DPRs
// (center*dpr and baseline*dpr are integers, (cellW-1)/2 is a half), so odd DPRs
// keep the M315 supersampled path. The 48px base page already satisfies the
// native cell layout (center 16, baseline 53) and is reused for fontPx 48.
export const NATIVE_GLYPH_MIN_DPR = 2;
export const NATIVE_GLYPH_MAX_FONT_PX = 50;
// Nominal design baseline below the cell top (cellH/2 + 0.35*fontSize). At the
// 48px bake this is 36 + 16.8 = 52.8 atlas px.
export const ATLAS_BASELINE_OFFSET = ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35;
// M315: Canvas 2D snaps the alphabetic baseline to an integer device pixel; measured
// on Chrome 159 at 48px, fillText baselines 52.5/52.8/53.0 rasterize identically with
// the glyph bottom edge at row 53. Bake at the explicit integer so the atlas bitmap's
// baseline is exactly the value the engine's geometry model references on every
// rasterizer (pixels unchanged on Chrome).
export const ATLAS_RASTER_BASELINE = Math.round(ATLAS_BASELINE_OFFSET);
// M315: the glyph shader samples atlas texel centers [0.5, cellH-0.5] across the
// quad height (u_atlasRect inset 0.5px on both cell edges). This returns where the
// atlas baseline actually lands below the quad top for a quad of height quadH.
export function glyphQuadBaselineOffset(quadH, cellH = ATLAS_CELL_H, rasterBaseline = ATLAS_RASTER_BASELINE) {
  if (!(cellH > 1)) return 0;
  return ((rasterBaseline - 0.5) / (cellH - 1)) * quadH;
}

export function nativeAtlasFont(fontPx) {
  return `bold ${fontPx}px Consolas, "Courier New", monospace`;
}

export function isNativeGlyphPxEligible(fontPx, dpr) {
  if (typeof dpr !== 'number' || !Number.isInteger(dpr) || dpr < NATIVE_GLYPH_MIN_DPR || dpr % 2 !== 0) return false;
  if (typeof fontPx !== 'number' || !Number.isFinite(fontPx) || !(fontPx > 0)) return false;
  if (fontPx === ATLAS_FONT_SIZE) return true;
  return fontPx <= NATIVE_GLYPH_MAX_FONT_PX;
}

export function collectTextFontSizes(bundle) {
  const sizes = new Set();
  const raw = bundle && bundle.templates;
  const templates = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : []);
  for (const tpl of templates) {
    const nodes = tpl && Array.isArray(tpl.nodes) ? tpl.nodes : [];
    for (const node of nodes) {
      if (!node || node.kind !== 'text' || node.prototypeTextBlock) continue;
      const fs = typeof node.fontSize === 'number' ? node.fontSize : Number(node.fontSize);
      if (Number.isFinite(fs) && fs > 0) sizes.add(fs);
    }
  }
  return sizes;
}

// Pure deterministic page plan shared by the engine (draw-plan mount) and the
// DOM mirror (capture) so both resolve the same per-fontSize geometry. At most
// ATLAS_NATIVE_PAGE_MAX distinct non-48px device font sizes get a native page
// (ascending fontPx order); any extra size keeps the M315 legacy path. fontPx 48
// always reuses the base page (pageIndex 0, slotBase 0).
export function resolveNativeGlyphPlan({ fontSizes, dpr } = {}) {
  const plan = { dpr, ok: false, nativePxSet: new Set(), pageByPx: new Map() };
  if (typeof dpr !== 'number' || !Number.isInteger(dpr) || dpr < NATIVE_GLYPH_MIN_DPR || dpr % 2 !== 0) return plan;
  if (isNativeGlyphPxEligible(ATLAS_FONT_SIZE, dpr)) {
    plan.nativePxSet.add(ATLAS_FONT_SIZE);
    plan.pageByPx.set(ATLAS_FONT_SIZE, { P: ATLAS_FONT_SIZE, pageIndex: 0, slotBase: 0 });
  }
  const eligible = [];
  for (const f of fontSizes || []) {
    const P = f * dpr;
    if (isNativeGlyphPxEligible(P, dpr) && P !== ATLAS_FONT_SIZE) eligible.push(P);
  }
  const unique = [...new Set(eligible)].sort((a, b) => a - b);
  let pageIndex = 1;
  for (const P of unique) {
    if (pageIndex > ATLAS_NATIVE_PAGE_MAX) break;
    plan.nativePxSet.add(P);
    plan.pageByPx.set(P, { P, pageIndex, slotBase: pageIndex * ATLAS_PAGE_SLOTS });
    pageIndex += 1;
  }
  plan.ok = plan.nativePxSet.size > 0;
  return plan;
}

export function nativeGlyphPageForFontSize(plan, fontSize) {
  if (!plan || !plan.ok) return null;
  const P = fontSize * plan.dpr;
  if (!(typeof P === 'number' && Number.isFinite(P) && P > 0)) return null;
  if (!plan.nativePxSet || typeof plan.nativePxSet.has !== 'function' || !plan.nativePxSet.has(P)) return null;
  return plan.pageByPx && typeof plan.pageByPx.get === 'function' ? (plan.pageByPx.get(P) || null) : null;
}

export function encodeAtlasGlyphIndex(slotBase, slotIndex) {
  if (!(slotIndex >= 0)) return -1;
  const base = slotBase > 0 ? slotBase : 0;
  return base > 0 ? base + slotIndex : slotIndex;
}

export function decodeAtlasGlyphIndex(atlasIndex) {
  if (!(atlasIndex >= 0)) return atlasIndex;
  return atlasIndex >= ATLAS_PAGE_SLOTS ? atlasIndex % ATLAS_PAGE_SLOTS : atlasIndex;
}

export function glyphSlotIndex(codePoint) {
  if (!Number.isInteger(codePoint) || codePoint < ATLAS_FIRST_CODE || codePoint > ATLAS_LAST_CODE) {
    return -1;
  }
  return codePoint - ATLAS_FIRST_CODE;
}

export function glyphCellOrigin(slotIndex) {
  const col = slotIndex % ATLAS_COLS;
  const row = Math.floor(slotIndex / ATLAS_COLS);
  return { col, row, x: col * ATLAS_CELL_W, y: row * ATLAS_CELL_H };
}

function collectTextCodePoints(text, into) {
  const str = String(text);
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (glyphSlotIndex(code) >= 0) into.add(code);
  }
}

export function collectUsedGlyphCodePoints(bundle, instancesData) {
  const used = new Set();
  if (bundle && typeof bundle === 'object' && bundle.templates && typeof bundle.templates === 'object') {
    for (const name of Object.keys(bundle.templates)) {
      const compiled = bundle.templates[name];
      if (!compiled || !Array.isArray(compiled.nodes)) continue;
      for (const node of compiled.nodes) {
        if (!node || node.kind !== 'text' || node.prototypeTextBlock) continue;
        if (typeof node.text === 'string' && node.text) collectTextCodePoints(node.text, used);
        const slots = Array.isArray(node.slots) ? node.slots : [];
        for (const slot of slots) {
          if (slot && slot.type === 'text' && typeof slot.initialValue === 'string' && slot.initialValue) {
            collectTextCodePoints(slot.initialValue, used);
          }
        }
      }
    }
  }
  if (Array.isArray(instancesData)) {
    for (const item of instancesData) {
      if (!item || typeof item !== 'object') continue;
      const slots = item.slots && typeof item.slots === 'object' ? item.slots : null;
      if (!slots) continue;
      const templateName = item.template || item.templateName || item.name;
      const compiled = templateName && bundle && bundle.templates ? bundle.templates[templateName] : null;
      const textSlots = new Map();
      if (compiled && Array.isArray(compiled.slots)) {
        for (const sd of compiled.slots) if (sd && sd.type === 'text') textSlots.set(sd.name, sd);
      }
      for (const name of Object.keys(slots)) {
        if (textSlots.size > 0 && !textSlots.has(name)) continue;
        const value = slots[name];
        if (typeof value === 'string' && value) collectTextCodePoints(value, used);
      }
    }
  }
  return used;
}

export function collectTextGlyphCodePoints(text) {
  const used = new Set();
  if (typeof text === 'string' && text) collectTextCodePoints(text, used);
  return used;
}

export function glyphUvRect(slotIndex) {
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= ATLAS_GLYPH_COUNT) {
    throw new RangeError(`glyphUvRect: slotIndex out of range: ${slotIndex}`);
  }
  const col = slotIndex % ATLAS_COLS;
  const row = Math.floor(slotIndex / ATLAS_COLS);
  const inset = 0.5;
  const u0 = (col * ATLAS_CELL_W + inset) / ATLAS_WIDTH;
  const v0 = (row * ATLAS_CELL_H + inset) / ATLAS_HEIGHT;
  const u1 = ((col + 1) * ATLAS_CELL_W - inset) / ATLAS_WIDTH;
  const v1 = ((row + 1) * ATLAS_CELL_H - inset) / ATLAS_HEIGHT;
  return [u0, v0, u1, v1];
}

export function createFallbackGlyphMetrics() {
  const advances = new Float64Array(ATLAS_GLYPH_COUNT);
  for (let i = 0; i < advances.length; i += 1) advances[i] = ATLAS_FONT_SIZE * FALLBACK_ADVANCE_EM;
  return {
    advances,
    bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: 'synthetic-fallback-no-canvas',
  };
}

export function layoutTextQuads(text, layout, glyphMetrics) {
  const str = String(text);
  const maxChars = layout.maxChars || 16;
  const box = layout.box;
  const scale = layout.fontSize / glyphMetrics.fontSize;
  const quadW = Math.round(glyphMetrics.cellW * scale);
  const quadH = Math.round(glyphMetrics.cellH * scale);
  const stepX = Math.round(layout.charAdvance !== undefined
    ? layout.charAdvance
    : (layout.advanceEm || FALLBACK_ADVANCE_EM) * layout.fontSize);

  const glyphs = [];
  let count = 0;
  for (let i = 0; i < str.length && count < maxChars; i += 1) {
    const code = str.charCodeAt(i);
    const slotIndex = glyphSlotIndex(code);
    if (slotIndex < 0) continue;
    glyphs.push(slotIndex);
    count += 1;
  }

  const align = layout.align || 'left';
  let startX;
  if (align === 'left') startX = box[0];
  else if (align === 'right') startX = box[0] + box[2] - (maxChars > 0 ? stepX * (maxChars - 1) + quadW : 0);
  else startX = box[0] + (box[2] - (maxChars > 0 ? stepX * (maxChars - 1) + quadW : 0)) / 2;
  let startY = box[1] + (box[3] - quadH) / 2;
  startX = Math.round(startX);
  startY = Math.round(startY);

  const quads = new Array(maxChars);
  for (let i = 0; i < maxChars; i += 1) {
    if (i < count) {
      const gx = startX + i * stepX;
      const gy = startY;
      quads[i] = {
        active: true,
        slotIndex: glyphs[i],
        rect: [gx, gy, gx + quadW, gy + quadH],
      };
    } else {
      const gx = startX + i * stepX;
      const gy = startY;
      quads[i] = {
        active: false,
        slotIndex: -1,
        rect: [gx, gy, gx + quadW, gy + quadH],
      };
    }
  }
  return { quads, drawnCount: count, advance: count > 0 ? (count - 1) * stepX : 0 };
}

function round6Ms(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0;
}

function perfNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** M270: empty glyph-atlas build sub-segment record (measurement only). */
export function emptyGlyphAtlasBuildSegments() {
  return {
    totalMs: 0,
    canvasInitMs: 0,
    contextInitMs: 0,
    bakeMs: 0,
    measureTextMs: 0,
    fillTextMs: 0,
    getImageDataMs: 0,
    glyphCount: 0,
  };
}

function configureAtlasContext(ctx, font = ATLAS_FONT) {
  ctx.font = font;
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'center';
}

function atlasContextMatches(ctx, font) {
  return ctx.font === font && ctx.fillStyle === '#ffffff' && ctx.textBaseline === 'alphabetic' && ctx.textAlign === 'center';
}

// M318: bake glyph cells for one native page. Each cell is drawn at the shared
// cell layout (center ATLAS_CELL_W/2, baseline ATLAS_RASTER_BASELINE) with the
// page's device font (`bold ${P}px Consolas`) so the even-DPR quad samples the
// cell 1:1 at device pixel centers (no supersampled 48px rescale).
function bakeNativePageIntoAtlas(ctx, page, codePoints) {
  const pending = [];
  const seen = new Set();
  for (const codePoint of codePoints) {
    const slot = glyphSlotIndex(codePoint);
    if (slot < 0 || page.baked[slot] || seen.has(slot)) continue;
    seen.add(slot);
    pending.push({ codePoint, slot });
  }
  if (pending.length === 0) return { bakedCells: [], fillTextCalls: 0 };
  const font = nativeAtlasFont(page.P);
  if (!atlasContextMatches(ctx, font)) configureAtlasContext(ctx, font);
  const bakedCells = [];
  for (const { codePoint, slot } of pending) {
    const col = slot % ATLAS_COLS;
    const row = page.pageIndex * ATLAS_BASE_ROWS + Math.floor(slot / ATLAS_COLS);
    ctx.fillText(
      String.fromCharCode(codePoint),
      col * ATLAS_CELL_W + ATLAS_CELL_W / 2,
      row * ATLAS_CELL_H + ATLAS_RASTER_BASELINE,
    );
    page.baked[slot] = 1;
    bakedCells.push(page.slotBase + slot);
  }
  return { bakedCells, fillTextCalls: pending.length };
}

// M318: register native pages once per glyphMetrics (first mount) and bake every
// used glyph into them. Pages are fixed after the first call: a later mount with
// a new font size keeps the legacy geometry (its page cells would need a full GL
// atlas re-upload, which mountir only does before the first upload).
export function ensureNativeGlyphPages(glyphMetrics, { bundle, instancesData } = {}) {
  if (!glyphMetrics || typeof glyphMetrics !== 'object') return null;
  const dpr = glyphMetrics.nativeDpr;
  if (typeof dpr !== 'number' || !Number.isInteger(dpr) || dpr < NATIVE_GLYPH_MIN_DPR || dpr % 2 !== 0) {
    return glyphMetrics.nativePlan || null;
  }
  let state = glyphMetrics.nativePagesState;
  if (!state) {
    state = { dpr, pages: new Map(), plan: null, nativeFillTextCalls: 0 };
    const fontSizes = collectTextFontSizes(bundle);
    const plan = resolveNativeGlyphPlan({ fontSizes: [...fontSizes], dpr });
    for (const entry of plan.pageByPx.values()) {
      if (!entry || !(entry.pageIndex >= 1)) continue;
      state.pages.set(entry.P, {
        P: entry.P,
        pageIndex: entry.pageIndex,
        slotBase: entry.slotBase,
        baked: new Uint8Array(ATLAS_GLYPH_COUNT),
        fillTextCalls: 0,
      });
    }
    state.plan = plan;
    glyphMetrics.nativePagesState = state;
  }
  const ctx = glyphMetrics.atlasCtx;
  if (ctx && typeof ctx.fillText === 'function' && state.pages.size > 0) {
    const used = collectUsedGlyphCodePoints(bundle, instancesData);
    if (used.size > 0) {
      const codes = [...used];
      for (const page of state.pages.values()) {
        const res = bakeNativePageIntoAtlas(ctx, page, codes);
        page.fillTextCalls += res.fillTextCalls;
        state.nativeFillTextCalls += res.fillTextCalls;
      }
    }
  }
  glyphMetrics.nativePlan = state.plan;
  return state.plan;
}

export function bakeGlyphsIntoAtlas(ctx, metrics, codePoints, segmentsOut = null) {
  if (!ctx) throw new Error('bakeGlyphsIntoAtlas: 2D context is required');
  if (!metrics || !metrics.advances) throw new Error('bakeGlyphsIntoAtlas: glyph metrics table is required');
  const seg = segmentsOut || null;
  // M279: collect the code points that actually need baking before touching the context.
  // Out-of-range values, already-baked slots and repeats within this batch are skipped
  // exactly as before (a missing bakedSlots table previously re-measured repeats; the
  // in-batch seen set now makes the once-per-glyph accounting hold either way).
  const pending = [];
  const seen = new Set();
  for (const codePoint of codePoints) {
    const slotIndex = glyphSlotIndex(codePoint);
    if (slotIndex < 0 || (metrics.bakedSlots && metrics.bakedSlots[slotIndex]) || seen.has(slotIndex)) continue;
    seen.add(slotIndex);
    pending.push(codePoint);
  }
  if (pending.length === 0) {
    if (seg) {
      seg.bakeMs = 0;
      seg.measureTextMs = 0;
      seg.fillTextMs = 0;
      seg.glyphCount = 0;
    }
    return { bakedSlots: [], measureTextCalls: 0, bakeMs: 0, measureTextMs: 0, fillTextMs: 0 };
  }
  const tBake0 = seg ? perfNow() : 0;
  // M279: ctx.font (and the other bake state) is configured at most once per context.
  // The read-back check also covers contexts whose state was changed between bakes
  // (e.g. by unrelated drawing on this atlas ctx; the mountir scratch canvas keeps its
  // own 2D context and never touches this one), so pixels and advances stay identical to
  // configuring unconditionally on every batch. Caveat: a real browser's font getter may
  // serialize ATLAS_FONT differently from the literal string, in which case this guard
  // simply re-configures on every bake exactly as pre-M279 — correctness is unaffected,
  // only the font-set saving is inert (the fake recording ctx stores the literal string,
  // so it cannot prove the guard is a no-op in a real browser).
  if (ctx.font !== ATLAS_FONT || ctx.fillStyle !== '#ffffff' || ctx.textBaseline !== 'alphabetic' || ctx.textAlign !== 'center') {
    configureAtlasContext(ctx);
  }
  const baked = [];
  let measureTextCalls = 0;
  let measureMs = 0;
  let fillMs = 0;
  for (const codePoint of pending) {
    const slotIndex = glyphSlotIndex(codePoint);
    const ch = String.fromCharCode(codePoint);
    measureTextCalls += 1;
    let tm0 = 0;
    if (seg) tm0 = perfNow();
    const measured = ctx.measureText(ch);
    if (seg) measureMs += perfNow() - tm0;
    metrics.advances[slotIndex] = measured.width;
    const origin = glyphCellOrigin(slotIndex);
    const cx = origin.x + ATLAS_CELL_W / 2;
    const baselineY = origin.y + ATLAS_RASTER_BASELINE;
    let tf0 = 0;
    if (seg) tf0 = perfNow();
    ctx.fillText(ch, cx, baselineY);
    if (seg) fillMs += perfNow() - tf0;
    if (metrics.bakedSlots) metrics.bakedSlots[slotIndex] = 1;
    baked.push(slotIndex);
  }
  metrics.measureTextCallsAtBuild = (metrics.measureTextCallsAtBuild || 0) + measureTextCalls;
  const nativeCells = [];
  const nativeState = metrics.nativePagesState;
  if (nativeState && nativeState.pages && nativeState.pages.size > 0 && typeof ctx.fillText === 'function') {
    for (const page of nativeState.pages.values()) {
      const res = bakeNativePageIntoAtlas(ctx, page, pending);
      page.fillTextCalls += res.fillTextCalls;
      nativeState.nativeFillTextCalls += res.fillTextCalls;
      for (const cell of res.bakedCells) nativeCells.push(cell);
    }
  }
  if (seg) {
    seg.bakeMs = round6Ms(perfNow() - tBake0);
    seg.measureTextMs = round6Ms(measureMs);
    seg.fillTextMs = round6Ms(fillMs);
    seg.glyphCount = baked.length;
  }
  const allBakedSlots = nativeCells.length > 0 ? baked.concat(nativeCells) : baked;
  return { bakedSlots: allBakedSlots, measureTextCalls, bakeMs: seg ? seg.bakeMs : 0, measureTextMs: seg ? seg.measureTextMs : 0, fillTextMs: seg ? seg.fillTextMs : 0 };
}

export function buildGlyphAtlas(codePoints) {
  if (typeof document === 'undefined') throw new Error('buildGlyphAtlas requires a browser document');
  const seg = emptyGlyphAtlasBuildSegments();
  const t0 = perfNow();
  const tCanvas0 = perfNow();
  const canvas = document.createElement('canvas');
  canvas.width = ATLAS_WIDTH;
  canvas.height = ATLAS_HEIGHT;
  seg.canvasInitMs = round6Ms(perfNow() - tCanvas0);
  const tCtx0 = perfNow();
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  seg.contextInitMs = round6Ms(perfNow() - tCtx0);
  if (!ctx) throw new Error('2D context unavailable for glyph atlas');
  ctx.clearRect(0, 0, ATLAS_WIDTH, ATLAS_HEIGHT);
  const metrics = {
    advances: new Float64Array(ATLAS_GLYPH_COUNT),
    bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: `canvas-2d-rasterized-ascii (${ATLAS_FONT})`,
  };
  // M318: expose the atlas surface + device DPR to draw-plan/ensureNativeGlyphPages
  // so native pages can bake into this canvas before mountir uploads it.
  metrics.atlasCanvas = canvas;
  metrics.atlasCtx = ctx;
  metrics.nativeDpr = (typeof window !== 'undefined' && window && typeof window.devicePixelRatio === 'number' && Number.isFinite(window.devicePixelRatio))
    ? window.devicePixelRatio
    : 1;
  const subset = codePoints ? [...codePoints].sort((a, b) => a - b) : ATLAS_CHARSET.map((_, i) => ATLAS_FIRST_CODE + i);
  // M270-R2: the bake path never reads pixels back (uploadGlyphAtlasToRenderer sends the
  // canvas straight to a texture), so getImageDataMs stays 0 by construction. The prior
  // 1x1 probe in this timed window added a real GPU->CPU readback (~8.9ms DPR1) to the
  // measured cold mount; pixel-readback cost, if ever needed, belongs in an opt-in probe
  // outside the mountIR timing window.
  seg.getImageDataMs = 0;
  const { measureTextCalls } = bakeGlyphsIntoAtlas(ctx, metrics, subset, seg);
  seg.totalMs = round6Ms(perfNow() - t0);
  return { canvas, metrics, ctx, measureTextCalls, segments: seg };
}
