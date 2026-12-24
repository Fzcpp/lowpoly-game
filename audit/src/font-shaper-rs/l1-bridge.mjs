import { FontShaper, FontShaperError, loadFontShaper } from './index.mjs';
import { createSfntGlyphLookup, readSfntFaceInfo } from './sfnt-info.mjs';
import { createAdvanceCache, normalizeCodePoint } from '../text-l1/advance-cache.mjs';
import { encodeTextBundle, normalizeTextBundle } from '../lk2/frame.mjs';

const DEFAULT_FONT_SIZE_PX = 16;
const MAX_KERN_CACHE_PER_FACE = 65536;
const MAX_UNIT_CACHE_ENTRIES = 32768;

export class FontShaperBridgeError extends Error {
  constructor(message, code = 'FONT_SHAPER_BRIDGE_ERROR', details = undefined) {
    super(message);
    this.name = 'FontShaperBridgeError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function isByteSource(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function isShaperLike(value) {
  return Boolean(value && typeof value === 'object' && typeof value.openFont === 'function' && typeof value.getAdvance === 'function');
}

function isBridgeProvider(value) {
  return Boolean(value && typeof value === 'function' && typeof value.measureRun === 'function' && typeof value.buildTextBundle === 'function');
}

function toFiniteNonNegative(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.endsWith('px')) {
      const px = Number.parseFloat(trimmed.slice(0, -2));
      if (Number.isFinite(px) && px >= 0) return px;
    } else if (trimmed !== '') {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return fallback;
}

function parseLetterSpacing(value, fontSizePx) {
  if (value === undefined || value === null || value === '' || value === 'normal') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === '' || s === 'normal') return 0;
    if (s.endsWith('em')) {
      const em = Number.parseFloat(s.slice(0, -2));
      return Number.isFinite(em) ? em * fontSizePx : NaN;
    }
    if (s.endsWith('px')) {
      const px = Number.parseFloat(s.slice(0, -2));
      return Number.isFinite(px) ? px : NaN;
    }
    const n = Number(s);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function parseCssFontShorthand(fontStr) {
  if (typeof fontStr !== 'string' || fontStr.trim() === '') return {};
  const m = /(\d+(?:\.\d+)?)(px|pt)\b/.exec(fontStr);
  if (!m) return {};
  const sizePx = m[2] === 'pt' ? (Number(m[1]) * 4) / 3 : Number(m[1]);
  const after = fontStr.slice(m.index + m[0].length).replace(/^\s*\/\s*\S+\s*/, '').replace(/^\s+/, '');
  return { fontSizePx: sizePx, fontFamily: after || undefined };
}

function splitFontFamilyList(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    const out = [];
    for (const item of raw) {
      for (const part of splitFontFamilyList(item)) out.push(part);
    }
    return out;
  }
  const s = String(raw).trim();
  if (!s) return [];
  const parts = [];
  let current = '';
  let quote = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) quote = 0;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current.trim());
  return parts.map((p) => p.toLowerCase()).filter(Boolean);
}

function pickFirstDefined(...values) {
  for (const v of values) if (v !== undefined) return v;
  return undefined;
}

function normalizeFontSpec(input, defaults = {}) {
  const raw = input && typeof input === 'object' ? { ...input } : (input != null ? { fontFamily: input } : {});
  const fromShorthand = raw.font !== undefined ? parseCssFontShorthand(raw.font) : {};
  const rawFontSize = pickFirstDefined(raw.fontSizePx, raw.fontSize, fromShorthand.fontSizePx);
  const rawFamily = pickFirstDefined(raw.fontFamily, fromShorthand.fontFamily);
  const rawLetterSpacing = pickFirstDefined(raw.letterSpacing, raw.letterSpacingPx);

  const baseFontSizePx = toFiniteNonNegative(
    defaults.fontSizePx !== undefined ? defaults.fontSizePx : defaults.fontSize,
    DEFAULT_FONT_SIZE_PX,
  );
  const fontSizeExplicit = rawFontSize !== undefined || defaults.forceFontSize === true;
  const fontSizePx = rawFontSize !== undefined ? toFiniteNonNegative(rawFontSize, NaN) : baseFontSizePx;
  const familyList = splitFontFamilyList(rawFamily !== undefined ? rawFamily : defaults.fontFamily);
  const letterSpacingRaw = rawLetterSpacing !== undefined ? rawLetterSpacing : defaults.letterSpacing;
  const letterSpacing = parseLetterSpacing(letterSpacingRaw, fontSizePx);
  const faceIndexRaw = pickFirstDefined(raw.faceIndex, defaults.faceIndex);

  const rawHasExplicitSelector = raw.fontKey !== undefined || raw.fontFamilyKey !== undefined
    || raw.fontKeyId !== undefined || rawFamily !== undefined;
  return {
    fontKey: pickFirstDefined(raw.fontKey, raw.fontFamilyKey, rawHasExplicitSelector ? undefined : defaults.fontKey),
    fontKeyId: pickFirstDefined(raw.fontKeyId, rawHasExplicitSelector ? undefined : defaults.fontKeyId),
    fontFamily: rawFamily !== undefined ? rawFamily : defaults.fontFamily,
    familyList,
    fontSizePx,
    fontSizeExplicit,
    faceIndex: faceIndexRaw !== undefined && faceIndexRaw !== null ? Number(faceIndexRaw) : undefined,
    letterSpacing,
    letterSpacingExplicit: letterSpacingRaw !== undefined,
    includeKerning: raw.includeKerning !== undefined
      ? Boolean(raw.includeKerning)
      : (raw.kerning === false || raw.fontKerning === 'none' || defaults.includeKerning === false || defaults.kerning === false ? false : true),
    lineHeight: pickFirstDefined(raw.lineHeight, defaults.lineHeight),
    metricsRev: pickFirstDefined(raw.metricsRev, defaults.metricsRev),
    missingGlyphPolicy: raw.missingGlyphPolicy || defaults.missingGlyphPolicy || 'glyph0',
  };
}

function makeFontMetricsBundleParts(fontLineHeightRaw, ascenderRaw, descenderRaw, lineHeightOption) {
  const ascUnrounded = Number(ascenderRaw);
  const descRaw = Number(descenderRaw);
  const descMagUnrounded = descRaw < 0 ? -descRaw : descRaw;
  const lhUnrounded = Number(fontLineHeightRaw);
  const ascent = Math.fround(ascUnrounded);
  const descentMagnitude = Math.fround(descMagUnrounded);
  const fontLineHeight = Math.fround(lhUnrounded);
  const lineGap = Math.fround(lhUnrounded - (ascUnrounded + descMagUnrounded));

  let lineBoxHeight = fontLineHeight;
  if (typeof lineHeightOption === 'number' && Number.isFinite(lineHeightOption) && lineHeightOption >= 0) {
    lineBoxHeight = lineHeightOption;
  } else if (typeof lineHeightOption === 'string' && lineHeightOption.trim() !== '' && lineHeightOption.trim() !== 'normal') {
    const parsed = Number.parseFloat(lineHeightOption);
    if (Number.isFinite(parsed) && parsed >= 0) lineBoxHeight = parsed;
  }
  const lineBox = Math.fround(lineBoxHeight);
  const halfLeading = Math.fround((lineBoxHeight - fontLineHeight) / 2);
  const lineAscent = Math.fround(halfLeading + ascent);

  const kernelFontMetrics = {
    ascent,
    descent: descentMagnitude,
    strutAscent: ascent,
    normalLineHeight: fontLineHeight,
    lineAscent,
    lineBoxHeight: lineBox,
    primaryNormalLineHeight: fontLineHeight,
    primaryLineAscent: ascent,
  };
  const summary = {
    ascent,
    descent: descentMagnitude,
    ascenderPx: ascent,
    descenderPx: Math.fround(descRaw),
    lineGap,
    lineHeight: lineBox,
    baseline: lineAscent,
  };
  return { kernelFontMetrics, summary, xHeight: Math.fround(ascent * 0.5) };
}

function toUint8Copy(bytes) {
  if (bytes instanceof Uint8Array) return new Uint8Array(bytes);
  if (bytes instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && bytes instanceof SharedArrayBuffer)) return new Uint8Array(bytes.slice(0));
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  throw new TypeError('fontBytes must be a Uint8Array, ArrayBuffer, or ArrayBufferView');
}

function sumStepsF32(values) {
  let total = 0;
  for (let i = 0; i < values.length; i += 1) total = Math.fround(total + values[i]);
  return total;
}

function scaleUnitsToPx(units, fontSizePx, unitsPerEm) {
  return Math.fround(Math.fround(fontSizePx * units) / unitsPerEm);
}

function createBridgeCore(initialArg, maybeOptions) {
  let options = {};
  let primaryShaper = null;
  if (isShaperLike(initialArg)) {
    primaryShaper = initialArg;
    options = maybeOptions && typeof maybeOptions === 'object' ? { ...maybeOptions } : {};
  } else if (isBridgeProvider(initialArg)) {
    options = initialArg._coreOptions ? { ...initialArg._coreOptions, ...initialArg._optionsPublic } : {};
  } else if (initialArg && typeof initialArg === 'object') {
    options = { ...(maybeOptions && typeof maybeOptions === 'object' ? initialArg : {}), ...initialArg };
    if (maybeOptions && typeof maybeOptions === 'object') options = { ...options, ...maybeOptions };
    if (isShaperLike(options.shaper)) primaryShaper = options.shaper;
  } else {
    options = maybeOptions && typeof maybeOptions === 'object' ? { ...maybeOptions } : {};
    if (isShaperLike(options.shaper)) primaryShaper = options.shaper;
  }

  const defaultFontSizePx = toFiniteNonNegative(
    options.fontSizePx !== undefined ? options.fontSizePx : (options.fontSize !== undefined ? options.fontSize : (primaryShaper && primaryShaper.face ? primaryShaper.face.fontSizePx : undefined)),
    DEFAULT_FONT_SIZE_PX,
  );
  const defaultIncludeKerning = options.includeKerning !== false && options.kerning !== false;
  const defaultMissingGlyphPolicy = options.missingGlyphPolicy || 'glyph0';
  const defaultMetricsRev = Number.isInteger(options.metricsRev) && options.metricsRev >= 0 ? options.metricsRev : 0;

  let wasmModule = options.wasmModule instanceof WebAssembly.Module ? options.wasmModule : null;
  if (!wasmModule && options.wasmBytes != null && isByteSource(options.wasmBytes)) {
    wasmModule = new WebAssembly.Module(options.wasmBytes);
  }
  const shaperFactory = typeof options.shaperFactory === 'function' ? options.shaperFactory : null;
  const canInstantiate = Boolean(shaperFactory || wasmModule);
  let createdInstances = 0;

  function instantiateFreshShaper() {
    if (shaperFactory) {
      const s = shaperFactory();
      if (!isShaperLike(s)) throw new FontShaperBridgeError('shaperFactory must synchronously return a FontShaper-like instance', 'INVALID_SHAPER_FACTORY');
      return s;
    }
    if (wasmModule) {
      createdInstances += 1;
      return new FontShaper(new WebAssembly.Instance(wasmModule, {}).exports);
    }
    return null;
  }

  const entries = [];
  const byKey = new Map();
  const byFontKeyId = new Map();
  const byFamily = new Map();
  let nextAutoFontKeyId = 1;
  let defaultEntry = null;
  let disposed = false;
  let entrySeq = 0;

  function assertAlive() {
    if (disposed) throw new FontShaperBridgeError('font shaper bridge has been disposed', 'BRIDGE_DISPOSED');
  }

  function registerInLookupMaps(entry) {
    for (const k of entry.keys) {
      byKey.set(k, entry);
      byKey.set(String(k), entry);
    }
    for (const fk of entry.fontKeyIds) byFontKeyId.set(fk, entry);
    for (const fam of entry.familyAliases) {
      if (!byFamily.has(fam)) byFamily.set(fam, []);
      const list = byFamily.get(fam);
      if (!list.includes(entry)) list.push(entry);
    }
  }

  function unregisterFromLookupMaps(entry) {
    for (const k of entry.keys) {
      if (byKey.get(k) === entry) byKey.delete(k);
      if (byKey.get(String(k)) === entry) byKey.delete(String(k));
    }
    for (const fk of entry.fontKeyIds) if (byFontKeyId.get(fk) === entry) byFontKeyId.delete(fk);
    for (const fam of entry.familyAliases) {
      const list = byFamily.get(fam);
      if (!list) continue;
      const idx = list.indexOf(entry);
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) byFamily.delete(fam);
    }
  }

  function registerFont(specOrKey, sourceOrOptions, extraOptions = {}) {
    assertAlive();
    let spec = {};
    if (typeof specOrKey === 'string' || typeof specOrKey === 'number') {
      spec = { fontKey: specOrKey };
    } else if (specOrKey && typeof specOrKey === 'object' && !isByteSource(specOrKey) && !isShaperLike(specOrKey)) {
      spec = { ...specOrKey };
    }
    let source = sourceOrOptions;
    if (source === undefined || (source !== null && typeof source === 'object' && !isByteSource(source) && !isShaperLike(source))) {
      if (source && typeof source === 'object') spec = { ...spec, ...source };
      source = pickFirstDefined(spec.fontBytes, spec.bytes, spec.shaper, spec.fontBytesArray);
    }
    spec = { ...spec, ...extraOptions };

    let fontBytes = null;
    let dedicatedShaper = isShaperLike(source) ? source : null;
    if (dedicatedShaper) {
      if (isByteSource(spec.fontBytes)) fontBytes = toUint8Copy(spec.fontBytes);
    } else if (isByteSource(source)) {
      fontBytes = toUint8Copy(source);
    } else {
      throw new FontShaperBridgeError('registerFont requires fontBytes (Uint8Array/ArrayBuffer) or a FontShaper instance', 'INVALID_FONT_SOURCE');
    }

    const faceIndex = spec.faceIndex !== undefined ? Number(spec.faceIndex) : (dedicatedShaper && dedicatedShaper.face ? dedicatedShaper.face.faceIndex : 0);
    if (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex > 0xffffffff) {
      throw new RangeError(`faceIndex must be a non-negative u32 integer, got ${spec.faceIndex}`);
    }
    const refSize = toFiniteNonNegative(
      pickFirstDefined(spec.fontSizePx, spec.fontSize, dedicatedShaper && dedicatedShaper.face && fontBytes === null ? dedicatedShaper.face.fontSizePx : undefined),
      defaultFontSizePx,
    );

    let probeMeta;
    if (fontBytes) {
      const probeShaper = dedicatedShaper || primaryShaper || instantiateFreshShaper();
      if (!probeShaper) {
        throw new FontShaperBridgeError('registerFont with fontBytes requires options.shaper, options.wasmBytes, options.wasmModule, or options.shaperFactory', 'SHAPER_REQUIRED');
      }
      probeMeta = probeShaper.openFont(fontBytes, { faceIndex, fontSizePx: refSize });
    } else {
      if (dedicatedShaper.face && dedicatedShaper.face.faceIndex === faceIndex && dedicatedShaper.face.fontSizePx === refSize) {
        probeMeta = dedicatedShaper.face;
      } else {
        if (!isByteSource(spec.fontBytes)) {
          throw new FontShaperBridgeError('shaper passed to registerFont has a different open face/fontSizePx and fontBytes were not supplied to reopen it', 'FONT_NOT_OPEN');
        }
        probeMeta = dedicatedShaper.openFont(fontBytes, { faceIndex, fontSizePx: refSize });
      }
      dedicatedShaper = dedicatedShaper;
    }

    let sfntInfo = null;
    let glyphLookup = null;
    if (fontBytes) {
      try { sfntInfo = readSfntFaceInfo(fontBytes, faceIndex); } catch { sfntInfo = null; }
      try { glyphLookup = createSfntGlyphLookup(fontBytes, faceIndex); } catch { glyphLookup = null; }
    } else if (isByteSource(options.fontBytes)) {
      // Shared fontBytes with dedicated face handled above via spec.fontBytes.
    }

    const aliases = new Set();
    for (const f of splitFontFamilyList(spec.fontFamily)) aliases.add(f);
    for (const f of splitFontFamilyList(spec.fontFamilyAliases)) aliases.add(f);
    for (const f of splitFontFamilyList(spec.fallbackFamilyAliases)) aliases.add(f);
    if (sfntInfo && sfntInfo.familyName) {
      for (const f of splitFontFamilyList(sfntInfo.familyName)) aliases.add(f);
    }

    let fontKey = spec.fontKey;
    if (fontKey === undefined) {
      if (typeof spec.fontFamily === 'string' && splitFontFamilyList(spec.fontFamily).length === 1) {
        fontKey = splitFontFamilyList(spec.fontFamily)[0];
      } else if (sfntInfo && sfntInfo.familyName) {
        fontKey = sfntInfo.familyName.toLowerCase();
      } else if (dedicatedShaper && dedicatedShaper.face) {
        fontKey = `font-hash-${probeMeta.fontHash}-face-${faceIndex}`;
      } else {
        fontKey = `font-${entrySeq + 1}`;
      }
    }
    fontKey = String(fontKey);

    const existing = byKey.get(fontKey) || (spec.fontKeyId !== undefined && spec.fontKeyId !== null ? byFontKeyId.get(spec.fontKeyId) : undefined);
    if (existing) {
      unregisterFromLookupMaps(existing);
      const idx = entries.indexOf(existing);
      if (idx >= 0) entries.splice(idx, 1);
    }

    const keys = [fontKey];
    const fontKeyIds = [];
    if (spec.fontKeyId !== undefined && spec.fontKeyId !== null) {
      fontKeyIds.push(spec.fontKeyId);
    } else {
      while (byFontKeyId.has(nextAutoFontKeyId)) nextAutoFontKeyId += 1;
      fontKeyIds.push(nextAutoFontKeyId);
      nextAutoFontKeyId += 1;
    }

    entrySeq += 1;
    const entry = {
      id: entrySeq,
      fontKey,
      keys,
      fontKeyIds,
      fontFamily: spec.fontFamily !== undefined ? spec.fontFamily : (sfntInfo && sfntInfo.familyName ? sfntInfo.familyName : fontKey),
      familyAliases: Array.from(aliases),
      fontBytes,
      dedicatedShaper,
      faceIndex,
      registeredFontSizePx: refSize,
      fontHash: probeMeta.fontHash,
      unitsPerEm: probeMeta.unitsPerEm,
      ascenderPx: probeMeta.ascenderPx,
      descenderPx: probeMeta.descenderPx,
      lineHeightPx: probeMeta.lineHeightPx,
      sfntInfo,
      glyphLookup,
      defaultIncludeKerning: spec.includeKerning !== undefined ? Boolean(spec.includeKerning) : undefined,
      defaultLetterSpacing: spec.letterSpacing !== undefined ? parseLetterSpacing(spec.letterSpacing, refSize) : undefined,
      fallbackFontKeys: Array.isArray(spec.fallbackFonts) ? spec.fallbackFonts : (spec.fallbackFontKeys || null),
      unitAdvCache: new Map(),
      unitKernCache: new Map(),
      pxAdvCache: new Map(),
      pxKernCache: new Map(),
      _shapersByFaceSize: new Map(),
    };
    registerInLookupMaps(entry);
    entries.push(entry);
    if (!defaultEntry || spec.makeDefault === true || spec.default === true) defaultEntry = entry;

    return {
      fontKey: entry.fontKey,
      fontKeyId: entry.fontKeyIds[0],
      fontFamily: entry.fontFamily,
      faceIndex: entry.faceIndex,
      unitsPerEm: entry.unitsPerEm,
      fontHash: entry.fontHash,
      fontSizePx: entry.registeredFontSizePx,
    };
  }

  function unregisterFont(keyOrSpec) {
    assertAlive();
    let entry = null;
    if (typeof keyOrSpec === 'string' || typeof keyOrSpec === 'number') {
      entry = byKey.get(keyOrSpec) || byKey.get(String(keyOrSpec)) || byFontKeyId.get(keyOrSpec) || null;
    } else if (keyOrSpec && typeof keyOrSpec === 'object') {
      if (keyOrSpec.fontKey !== undefined) entry = byKey.get(keyOrSpec.fontKey) || null;
      else if (keyOrSpec.fontKeyId !== undefined) entry = byFontKeyId.get(keyOrSpec.fontKeyId) || null;
    }
    if (!entry) return false;
    unregisterFromLookupMaps(entry);
    const idx = entries.indexOf(entry);
    if (idx >= 0) entries.splice(idx, 1);
    entry.unitAdvCache.clear();
    entry.unitKernCache.clear();
    entry.pxAdvCache.clear();
    entry.pxKernCache.clear();
    entry._shapersByFaceSize.clear();
    if (defaultEntry === entry) defaultEntry = entries[0] || null;
    return true;
  }

  function findEntriesForSpec(spec) {
    if (spec.fontKey !== undefined && spec.fontKey !== null) {
      const byK = byKey.get(spec.fontKey) || byKey.get(String(spec.fontKey)) || null;
      return byK ? [byK] : [];
    }
    if (spec.fontKeyId !== undefined && spec.fontKeyId !== null) {
      const byFk = byFontKeyId.get(spec.fontKeyId);
      return byFk ? [byFk] : [];
    }
    if (spec.familyList.length > 0) {
      const seen = new Set();
      const out = [];
      for (const fam of spec.familyList) {
        const list = byFamily.get(fam);
        if (list) {
          for (const e of list) {
            if (!seen.has(e)) { seen.add(e); out.push(e); }
          }
        }
      }
      return out;
    }
    return defaultEntry ? [defaultEntry] : (entries.length ? [entries[0]] : []);
  }

  function candidateEntriesForFontSpec(fontSpecInput, context = {}) {
    const defaults = {
      fontSizePx: defaultFontSizePx,
      includeKerning: defaultIncludeKerning,
      letterSpacing: options.letterSpacing !== undefined ? options.letterSpacing : 0,
      metricsRev: defaultMetricsRev,
      missingGlyphPolicy: defaultMissingGlyphPolicy,
      ...context,
    };
    const raw = { ...(context || {}), ...(fontSpecInput && typeof fontSpecInput === 'object' ? fontSpecInput : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {})) };
    const spec = normalizeFontSpec(raw, defaults);
    return { spec, candidates: findEntriesForSpec(spec) };
  }

  function openShaperAt(entry, faceIndex, fontSizePx) {
    if (entry.fontBytes) {
      const dedicated = entry.dedicatedShaper && entry.dedicatedShaper.face
        && entry.dedicatedShaper.face.faceIndex === faceIndex
        && entry.dedicatedShaper.face.fontSizePx === fontSizePx
        && entry.dedicatedShaper.face.fontHash === entry.fontHash
        ? entry.dedicatedShaper
        : null;
      if (dedicated) return dedicated;

      const poolKey = `${faceIndex}|${fontSizePx}`;
      let s = entry._shapersByFaceSize.get(poolKey);
      if (!s) {
        s = instantiateFreshShaper();
        if (s) {
          s.openFont(entry.fontBytes, { faceIndex, fontSizePx });
          entry._shapersByFaceSize.set(poolKey, s);
          return s;
        }
        s = primaryShaper || dedicatedShaperOrNull(entry);
        if (!s) throw new FontShaperBridgeError('no FontShaper available for registered font', 'SHAPER_REQUIRED');
      }
      ensureOpenOn(s, entry, faceIndex, fontSizePx);
      return s;
    }

    const s = entry.dedicatedShaper || primaryShaper;
    if (!s || !s.face) throw new FontShaperBridgeError(`shaper for ${entry.fontKey} has no open face`, 'FONT_NOT_OPEN');
    if (s.face.fontHash !== entry.fontHash || s.face.faceIndex !== faceIndex) {
      throw new FontShaperBridgeError(`shaper open face changed for ${entry.fontKey} and fontBytes were not supplied`, 'FACE_CHANGED');
    }
    return s;
  }

  function dedicatedShaperOrNull(entry) {
    return entry.dedicatedShaper || null;
  }

  function ensureOpenOn(shaper, entry, faceIndex, fontSizePx) {
    const f = shaper.face;
    if (f && f.fontHash === entry.fontHash && f.faceIndex === faceIndex && f.fontSizePx === fontSizePx) return;
    shaper.openFont(entry.fontBytes, { faceIndex, fontSizePx });
  }

  function advancePxForCp(entry, faceIndex, fontSizePx, cp) {
    const sizeKey = `${faceIndex}|${fontSizePx}`;
    let bySize = entry.pxAdvCache.get(sizeKey);
    if (!bySize) {
      bySize = new Map();
      entry.pxAdvCache.set(sizeKey, bySize);
    }
    if (bySize.has(cp)) return bySize.get(cp);

    if (entry.unitAdvCache.has(`${faceIndex}|${cp}`)) {
      const units = entry.unitAdvCache.get(`${faceIndex}|${cp}`);
      const scaled = scaleUnitsToPx(units, fontSizePx, entry.unitsPerEm);
      bySize.set(cp, scaled);
      return scaled;
    }
    if (entry.unitAdvCache.has(`${faceIndex}|${cp}|linear`)) {
      const perPx = entry.unitAdvCache.get(`${faceIndex}|${cp}|linear`);
      const scaled = Math.fround(perPx * fontSizePx);
      bySize.set(cp, scaled);
      return scaled;
    }

    const shaper = openShaperAt(entry, faceIndex, fontSizePx);
    const nativeSize = shaper.face.fontSizePx;
    const nativeAdv = shaper.getAdvance(cp);
    if (!Number.isFinite(nativeAdv)) {
      bySize.set(cp, NaN);
      return NaN;
    }
    const units = nativeSize > 0 ? Math.round((nativeAdv * entry.unitsPerEm) / nativeSize) : 0;
    const isExactUnit = nativeSize > 0 && Math.abs(scaleUnitsToPx(units, nativeSize, entry.unitsPerEm) - nativeAdv) < 1e-4;
    if (isExactUnit && entry.unitAdvCache.size < MAX_UNIT_CACHE_ENTRIES) {
      entry.unitAdvCache.set(`${faceIndex}|${cp}`, units);
    } else {
      entry.unitAdvCache.set(`${faceIndex}|${cp}|linear`, nativeAdv / (nativeSize || 1));
    }

    let value;
    if (nativeSize === fontSizePx) value = Math.fround(nativeAdv);
    else if (isExactUnit) value = scaleUnitsToPx(units, fontSizePx, entry.unitsPerEm);
    else value = Math.fround(nativeAdv * (fontSizePx / (nativeSize || 1)));
    bySize.set(cp, value);
    return value;
  }

  function kernPxForPair(entry, faceIndex, fontSizePx, left, right) {
    const sizeKey = `${faceIndex}|${fontSizePx}`;
    let bySize = entry.pxKernCache.get(sizeKey);
    if (!bySize) {
      bySize = new Map();
      entry.pxKernCache.set(sizeKey, bySize);
    }
    const key = left * 0x110000 + right;
    if (bySize.has(key)) return bySize.get(key);

    const unitKey = `${faceIndex}|${key}`;
    let units;
    if (entry.unitKernCache.has(unitKey)) {
      units = entry.unitKernCache.get(unitKey);
    } else {
      const shaper = openShaperAt(entry, faceIndex, fontSizePx);
      const nativeSize = shaper.face.fontSizePx;
      const nativeKern = shaper.getKerning(left, right);
      if (!Number.isFinite(nativeKern)) {
        bySize.set(key, 0);
        return 0;
      }
      units = nativeSize > 0 ? Math.round((nativeKern * entry.unitsPerEm) / nativeSize) : 0;
      const isExactUnit = nativeSize > 0 && Math.abs(scaleUnitsToPx(units, nativeSize, entry.unitsPerEm) - nativeKern) < 1e-4;
      if (entry.unitKernCache.size < MAX_KERN_CACHE_PER_FACE) {
        entry.unitKernCache.set(unitKey, isExactUnit ? units : { linearPx: nativeKern, nativeSize });
      }
      if (nativeSize === fontSizePx) {
        const exactValue = Math.fround(nativeKern);
        bySize.set(key, exactValue);
        return exactValue;
      }
    }
    let value;
    if (typeof units === 'object' && units !== null) {
      value = Math.fround(units.linearPx * (fontSizePx / (units.nativeSize || 1)));
    } else {
      value = scaleUnitsToPx(units, fontSizePx, entry.unitsPerEm);
    }
    bySize.set(key, value);
    return value;
  }

  function hasGlyphInEntry(entry, cp) {
    if (!entry.glyphLookup || typeof entry.glyphLookup.hasGlyph !== 'function') return true;
    return entry.glyphLookup.hasGlyph(cp);
  }

  function resolveFallbackEntry(entry, spec, cp) {
    const keys = entry.fallbackFontKeys || options.fallbackFontKeys || null;
    if (Array.isArray(keys)) {
      for (const fk of keys) {
        const list = findEntriesForSpec(normalizeFontSpec(typeof fk === 'object' && fk !== null ? fk : { fontKey: fk }, { fontSizePx: spec.fontSizePx }));
        for (const cand of list) {
          if (cand !== entry && hasGlyphInEntry(cand, cp)) return cand;
        }
      }
    }
    if (spec.missingGlyphPolicy === 'fallback') {
      for (const cand of entries) {
        if (cand !== entry && hasGlyphInEntry(cand, cp)) return cand;
      }
    }
    return null;
  }

  function missingRunResult(text, reason, spec, entry, cause) {
    return {
      ok: false,
      reason,
      error: cause ? (cause.message || String(cause)) : undefined,
      text,
      advances: [],
      advancesF32: new Float32Array(0),
      baseAdvances: [],
      codePoints: new Uint32Array(0),
      codeUnitOffsets: new Uint32Array([0]),
      codePointCount: 0,
      count: 0,
      width: NaN,
      naturalWidth: NaN,
      fontMetrics: null,
      fontKey: entry ? entry.fontKey : (spec ? spec.fontKey : undefined),
      faceIndex: spec ? spec.faceIndex : undefined,
      fontSizePx: spec ? spec.fontSizePx : undefined,
      metricsRev: spec && spec.metricsRev !== undefined ? spec.metricsRev : defaultMetricsRev,
    };
  }

  function measureRunWithEntry(text, spec, entry) {
    const value = text == null ? '' : String(text);
    const fontSizePx = spec.fontSizeExplicit ? spec.fontSizePx : entry.registeredFontSizePx;
    const faceIndex = spec.faceIndex !== undefined ? spec.faceIndex : entry.faceIndex;
    const letterSpacing = spec.letterSpacingExplicit
      ? spec.letterSpacing
      : (entry.defaultLetterSpacing !== undefined ? entry.defaultLetterSpacing : spec.letterSpacing);

    if (!Number.isFinite(fontSizePx) || fontSizePx < 0 || !Number.isFinite(letterSpacing)) {
      return missingRunResult(value, 'invalid-font-size-or-letter-spacing', { ...spec, fontSizePx }, entry);
    }

    let probeShaper;
    try {
      probeShaper = openShaperAt(entry, faceIndex, fontSizePx);
    } catch (err) {
      return missingRunResult(value, 'font-not-open', { ...spec, fontSizePx }, entry, err);
    }
    if (!probeShaper.face || probeShaper.face.faceIndex !== faceIndex) {
      return missingRunResult(value, 'font-not-open', { ...spec, fontSizePx }, entry);
    }

    const cps = [];
    const codeUnitOffsets = [0];
    for (let i = 0; i < value.length; ) {
      const cp = value.codePointAt(i);
      cps.push(cp);
      i += cp > 0xffff ? 2 : 1;
      codeUnitOffsets.push(i);
    }

    const includeKerning = spec.includeKerning !== undefined ? spec.includeKerning : defaultIncludeKerning;
    const n = cps.length;
    const advances = new Array(n);
    const baseAdvances = new Array(n);
    const codePoints = new Uint32Array(n);
    const glyphEntries = new Array(n);
    let anyMissing = false;

    for (let i = 0; i < n; i += 1) {
      const cp = cps[i];
      codePoints[i] = cp;
      if (cp === 0x0a || cp === 0x0d) {
        baseAdvances[i] = 0;
        advances[i] = 0;
        glyphEntries[i] = entry;
        continue;
      }
      let glyphEntry = entry;
      if (!hasGlyphInEntry(entry, cp)) {
        const policy = spec.missingGlyphPolicy || defaultMissingGlyphPolicy;
        if (policy === 'missing' || policy === 'fail' || policy === 'nan') {
          anyMissing = true;
        } else if (policy === 'fallback') {
          const fb = resolveFallbackEntry(entry, spec, cp);
          if (fb) glyphEntry = fb;
        }
      }
      glyphEntries[i] = glyphEntry;
      const fIndex = glyphEntry === entry ? faceIndex : glyphEntry.faceIndex;
      let adv;
      try {
        adv = advancePxForCp(glyphEntry, fIndex, fontSizePx, cp);
      } catch {
        adv = NaN;
      }
      if (!Number.isFinite(adv)) anyMissing = true;
      const base = Number.isFinite(adv) ? adv : 0;
      baseAdvances[i] = base;
      advances[i] = base;
    }

    if (includeKerning) {
      for (let i = 0; i + 1 < n; i += 1) {
        if (cps[i] === 0x0a || cps[i] === 0x0d || cps[i + 1] === 0x0a || cps[i + 1] === 0x0d) continue;
        if (glyphEntries[i] !== glyphEntries[i + 1]) continue;
        const k = kernPxForPair(entry, faceIndex, fontSizePx, cps[i], cps[i + 1]);
        advances[i] = Math.fround(advances[i] + k);
      }
    }

    for (let i = 0; i < n; i += 1) {
      if (cps[i] === 0x0a || cps[i] === 0x0d) continue;
      advances[i] = Math.fround(advances[i] + letterSpacing);
    }

    const scale = fontSizePx / (entry.unitsPerEm || 1);
    const metricUnits = entry.sfntInfo;
    const ascPx = metricUnits ? metricUnits.ascenderUnits * scale : (entry.ascenderPx / (entry.registeredFontSizePx || 1)) * fontSizePx;
    const descPx = metricUnits ? metricUnits.descenderUnits * scale : (entry.descenderPx / (entry.registeredFontSizePx || 1)) * fontSizePx;
    const lhPx = metricUnits ? (metricUnits.ascenderUnits - metricUnits.descenderUnits + metricUnits.lineGapUnits) * scale : (entry.lineHeightPx / (entry.registeredFontSizePx || 1)) * fontSizePx;
    const metricsParts = makeFontMetricsBundleParts(lhPx, ascPx, descPx, spec.lineHeight);
    const width = sumStepsF32(advances);
    const metricsRev = spec.metricsRev !== undefined ? spec.metricsRev : defaultMetricsRev;
    const fmSummary = {
      ...metricsParts.kernelFontMetrics,
      ...metricsParts.summary,
    };

    return {
      ok: !anyMissing,
      reason: anyMissing ? 'advance-missing' : 'ok',
      text: value,
      advances,
      advancesF32: Float32Array.from(advances),
      baseAdvances,
      codePoints,
      codeUnitOffsets: Uint32Array.from(codeUnitOffsets),
      codePointCount: n,
      count: n,
      width: anyMissing ? NaN : width,
      naturalWidth: width,
      fontMetrics: fmSummary,
      kernelFontMetrics: metricsParts.kernelFontMetrics,
      xHeight: metricsParts.xHeight,
      lineGap: fmSummary.lineGap,
      baseline: fmSummary.baseline,
      ascent: fmSummary.ascent,
      descent: fmSummary.descent,
      lineHeight: fmSummary.lineHeight,
      fontKey: entry.fontKey,
      fontKeyId: entry.fontKeyIds[0],
      faceIndex,
      fontSizePx,
      letterSpacing: Math.fround(letterSpacing),
      includeKerning: Boolean(includeKerning),
      fontHash: entry.fontHash,
      unitsPerEm: entry.unitsPerEm,
      metricsRev,
    };
  }

  function measureRun(text, fontSpecInput, extra = {}) {
    assertAlive();
    const inputObj = {
      ...(fontSpecInput && typeof fontSpecInput === 'object' ? fontSpecInput : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {})),
      ...(extra || {}),
    };
    const { spec, candidates } = candidateEntriesForFontSpec(inputObj);
    if (candidates.length === 0) {
      return missingRunResult(text == null ? '' : String(text), 'font-not-found', spec, null);
    }
    return measureRunWithEntry(text, spec, candidates[0]);
  }

  function getKernelFontMetrics(fontSpecInput) {
    assertAlive();
    const { spec, candidates } = candidateEntriesForFontSpec(fontSpecInput);
    if (!candidates.length) return null;
    const entry = candidates[0];
    const targetSize = spec.fontSizeExplicit ? spec.fontSizePx : entry.registeredFontSizePx;
    const scale = targetSize / (entry.unitsPerEm || 1);
    const metricUnits = entry.sfntInfo;
    const ascPx = metricUnits ? metricUnits.ascenderUnits * scale : (entry.ascenderPx / (entry.registeredFontSizePx || 1)) * targetSize;
    const descPx = metricUnits ? metricUnits.descenderUnits * scale : (entry.descenderPx / (entry.registeredFontSizePx || 1)) * targetSize;
    const lhPx = metricUnits ? (metricUnits.ascenderUnits - metricUnits.descenderUnits + metricUnits.lineGapUnits) * scale : (entry.lineHeightPx / (entry.registeredFontSizePx || 1)) * targetSize;
    const parts = makeFontMetricsBundleParts(lhPx, ascPx, descPx, spec.lineHeight);
    return parts.kernelFontMetrics;
  }

  function buildTextBundle(text, fontSpecInput, bundleOptions = {}) {
    assertAlive();
    const value = text == null ? '' : String(text);
    const specInput = fontSpecInput && typeof fontSpecInput === 'object' ? { ...fontSpecInput } : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {});
    if (bundleOptions.letterSpacing !== undefined && specInput.letterSpacing === undefined) specInput.letterSpacing = bundleOptions.letterSpacing;
    if (bundleOptions.includeKerning !== undefined && specInput.includeKerning === undefined) specInput.includeKerning = bundleOptions.includeKerning;
    if (bundleOptions.lineHeight !== undefined && specInput.lineHeight === undefined) specInput.lineHeight = bundleOptions.lineHeight;

    const run = measureRun(value, specInput);
    if (!run.ok || !run.fontMetrics) {
      if (bundleOptions.strict === false) return null;
      throw new FontShaperBridgeError(`cannot build TextBundle for ${String(run.fontKey ?? '')}: ${run.reason}`, 'TEXT_BUNDLE_FAILED', { reason: run.reason });
    }

    const fm = run.kernelFontMetrics;
    const width = run.width;
    const advancesArray = Array.from(run.advances);
    const metricsRev = bundleOptions.metricsRev !== undefined
      ? bundleOptions.metricsRev
      : (run.metricsRev !== undefined ? run.metricsRev : defaultMetricsRev);
    const xHeight = bundleOptions.xHeight !== undefined ? bundleOptions.xHeight : run.xHeight;

    const textMetrics = {
      width,
      ascent: fm.ascent,
      descent: fm.descent,
      normalLineHeight: fm.normalLineHeight,
      xHeight,
      strutAscent: fm.strutAscent,
      lineAscent: fm.lineAscent,
      lineBoxHeight: fm.lineBoxHeight,
    };

    const inlineEntry = {
      kind: 'text',
      width,
      ascent: fm.ascent,
      descent: fm.descent,
      normalLineHeight: fm.normalLineHeight,
      trimWidth: width,
      strutAscent: fm.strutAscent,
      text: value,
      textOffset: 0,
      advances: advancesArray,
      lineAscent: fm.lineAscent,
      lineBoxHeight: fm.lineBoxHeight,
      advanceOnly: false,
      naturalLineHeight: fm.normalLineHeight,
      firstLine: null,
    };

    const bundle = {
      text: value,
      inline: bundleOptions.includeInline === false ? null : [inlineEntry],
      textMetrics,
      fontMetrics: fm,
      advances: advancesArray,
      width,
      metricsRev,
      fontKey: run.fontKey,
      fontSizePx: run.fontSizePx,
      unitsPerEm: run.unitsPerEm,
    };

    if (bundleOptions.validate !== false) {
      normalizeTextBundle(bundle);
      encodeTextBundle(bundle);
    }
    return bundle;
  }

  function lookupByFontKeyId(fontKeyId) {
    const direct = byFontKeyId.get(fontKeyId);
    if (direct) return direct;
    if ((fontKeyId === 0 || fontKeyId === '0') && defaultEntry && !byFontKeyId.has(0)) {
      return defaultEntry;
    }
    return null;
  }

  function resolveBaseAdvanceFor(fontKeyId, codePoint, fallbackSizePx) {
    const cp = normalizeCodePoint(codePoint);
    if (cp < 0) return undefined;
    let candidates;
    if (fontKeyId !== undefined && fontKeyId !== null) {
      const mapped = lookupByFontKeyId(fontKeyId);
      candidates = mapped ? [mapped] : [];
    } else {
      candidates = defaultEntry ? [defaultEntry] : (entries.length ? [entries[0]] : []);
    }
    if (!candidates.length) return undefined;
    const entry = candidates[0];
    const sizePx = entry.fontKeyIds.includes(fontKeyId) ? entry.registeredFontSizePx : (fallbackSizePx || entry.registeredFontSizePx);
    try {
      const adv = advancePxForCp(entry, entry.faceIndex, sizePx, cp);
      return Number.isFinite(adv) ? adv : undefined;
    } catch {
      return undefined;
    }
  }

  function registerInitialFonts() {
    if (options.fonts && typeof options.fonts === 'object' && !Array.isArray(options.fonts)) {
      for (const [key, val] of Object.entries(options.fonts)) {
        if (isByteSource(val) || isShaperLike(val)) {
          registerFont({ fontKey: key, ...(key === 'default' ? { makeDefault: true } : {}) }, val);
        } else if (val && typeof val === 'object') {
          registerFont({ fontKey: key, ...val }, pickFirstDefined(val.fontBytes, val.shaper));
        }
      }
    } else if (Array.isArray(options.fonts)) {
      for (const item of options.fonts) registerFont(item);
    }
    if (isByteSource(options.fontBytes)) {
      registerFont({
        fontKey: options.fontKey !== undefined ? options.fontKey : 'default',
        fontFamily: options.fontFamily,
        fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : 0,
        faceIndex: options.faceIndex,
        fontSizePx: options.fontSizePx,
        makeDefault: true,
      }, options.fontBytes);
    } else if (entries.length === 0 && primaryShaper && primaryShaper.face) {
      const f = primaryShaper.face;
      registerFont({
        fontKey: options.fontKey !== undefined ? options.fontKey : (primaryShaperKeyFromFamily(options.fontFamily) || 'default'),
        fontFamily: options.fontFamily,
        fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : 0,
        faceIndex: options.faceIndex !== undefined ? options.faceIndex : f.faceIndex,
        fontSizePx: options.fontSizePx !== undefined ? options.fontSizePx : f.fontSizePx,
        makeDefault: true,
      }, primaryShaper);
    }
  }

  function primaryShaperKeyFromFamily(family) {
    const list = splitFontFamilyList(family);
    return list.length === 1 ? list[0] : null;
  }

  function dispose() {
    if (disposed) return;
    for (const entry of entries) {
      entry.unitAdvCache.clear();
      entry.unitKernCache.clear();
      entry.pxAdvCache.clear();
      entry.pxKernCache.clear();
      entry._shapersByFaceSize.clear();
    }
    byKey.clear();
    byFontKeyId.clear();
    byFamily.clear();
    entries.length = 0;
    defaultEntry = null;
    disposed = true;
  }

  registerInitialFonts();

  return {
    get options() { return options; },
    get defaultFontKeyId() {
      if (defaultEntry && defaultEntry.fontKeyIds.length) return defaultEntry.fontKeyIds[0];
      return options.fontKeyId !== undefined ? options.fontKeyId : 0;
    },
    get defaultFontKey() {
      return defaultEntry ? defaultEntry.fontKey : undefined;
    },
    get defaultFontSizePx() {
      return defaultEntry ? defaultEntry.registeredFontSizePx : defaultFontSizePx;
    },
    get entries() { return entries.slice(); },
    get createdInstanceCount() { return createdInstances; },
    registerFont,
    unregisterFont,
    measureRun,
    measureRunWithEntry,
    getKernelFontMetrics,
    buildTextBundle,
    candidateEntriesForFontSpec,
    findEntriesForSpec,
    lookupByFontKeyId,
    resolveBaseAdvanceFor,
    hasGlyphInEntry,
    dispose,
  };
}

function attachCommonMethods(target, core, opts = {}) {
  const defaultFontKeyIdRef = () => {
    if (target.fontKeyId !== undefined && target._explicitFontKeyId !== undefined) return target._explicitFontKeyId;
    if (opts.fontKeyId !== undefined) return opts.fontKeyId;
    return core.defaultFontKeyId;
  };

  target.measureRun = (text, fontSpec, extra) => core.measureRun(text, fontSpec, extra);
  target.measureAdvances = target.measureRun;
  target.buildTextBundle = (text, fontSpec, bundleOptions) => core.buildTextBundle(text, fontSpec, bundleOptions);
  target.getFontMetrics = (fontSpec) => core.getKernelFontMetrics(fontSpec);
  target.registerFont = (a, b, c) => core.registerFont(a, b, c);
  target.unregisterFont = (k) => core.unregisterFont(k);
  target.hasFont = (fontSpec) => core.candidateEntriesForFontSpec(fontSpec).candidates.length > 0;
  target.listFonts = () => core.entries.map((e) => ({
    fontKey: e.fontKey,
    fontKeyId: e.fontKeyIds[0],
    fontFamily: e.fontFamily,
    faceIndex: e.faceIndex,
    fontSizePx: e.registeredFontSizePx,
    unitsPerEm: e.unitsPerEm,
    fontHash: e.fontHash,
  }));
  target.dispose = () => core.dispose();

  Object.defineProperty(target, 'defaultFontKeyId', { get: () => core.defaultFontKeyId, enumerable: true });
  Object.defineProperty(target, 'fontSizePx', { get: () => core.defaultFontSizePx, enumerable: true });

  target.resolveBaseAdvance = function resolveBaseAdvance(fontKeyId, codePoint) {
    if (codePoint === undefined) {
      return core.resolveBaseAdvanceFor(defaultFontKeyIdRef(), fontKeyId, core.defaultFontSizePx);
    }
    return core.resolveBaseAdvanceFor(fontKeyId, codePoint, core.defaultFontSizePx);
  };
  target.getCharAdvance = target.resolveBaseAdvance;
  target.getAdvance = (cp) => target.resolveBaseAdvance(defaultFontKeyIdRef(), cp);

  target.getKerning = function getKerning(a, b, c) {
    let fk = defaultFontKeyIdRef();
    let left = a;
    let right = b;
    if (c !== undefined) {
      fk = a;
      left = b;
      right = c;
    }
    const l = normalizeCodePoint(left);
    const r = normalizeCodePoint(right);
    if (l < 0 || r < 0) return 0;
    let entry = null;
    if (fk !== undefined && fk !== null) {
      entry = core.lookupByFontKeyId(fk);
    }
    if (!entry) {
      const list = core.findEntriesForSpec({ fontSizePx: core.defaultFontSizePx });
      if (!list.length) return 0;
      entry = list[0];
    }
    const pair = core.measureRunWithEntry(String.fromCodePoint(l) + String.fromCodePoint(r), {
      fontSizePx: entry.registeredFontSizePx,
      fontSizeExplicit: true,
      faceIndex: entry.faceIndex,
      letterSpacing: 0,
      letterSpacingExplicit: true,
      includeKerning: true,
      missingGlyphPolicy: 'glyph0',
    }, entry);
    if (!pair.ok || pair.count < 2) return 0;
    return Math.fround(pair.advances[0] - pair.baseAdvances[0]);
  };
  target.kern = (left, right, fontKeyId) => target.getKerning(fontKeyId !== undefined ? fontKeyId : defaultFontKeyIdRef(), left, right);
  target.advanceOf = function advanceOf(fontKeyId, codePoint, prevCodePoint) {
    const base = target.resolveBaseAdvance(fontKeyId, codePoint);
    if (!Number.isFinite(base)) return undefined;
    if (prevCodePoint !== undefined && prevCodePoint !== null && prevCodePoint !== -1) {
      return base + target.getKerning(fontKeyId, prevCodePoint, codePoint);
    }
    return base;
  };

  target.toAdvanceResolver = (resolverOptions = {}) => ({
    advanceResolver: (fontKeyId, cp) => target.resolveBaseAdvance(fontKeyId, cp),
    advanceResolverArg: 'fontKeyId_cp',
    advanceProvider: (fontKeyId, cp) => target.resolveBaseAdvance(fontKeyId, cp),
    kerningResolver: (left, right, fontKeyId) => target.getKerning(fontKeyId !== undefined ? fontKeyId : defaultFontKeyIdRef(), left, right),
    getAdvance: target.getAdvance,
    getKerning: target.getKerning,
    hasKerning: opts.includeKerning !== false,
    fontKeyId: resolverOptions.fontKeyId !== undefined ? resolverOptions.fontKeyId : defaultFontKeyIdRef(),
  });

  target.createAdvanceCache = (cacheOptions = {}) => createAdvanceCache({
    ...cacheOptions,
    advanceTable: null,
    advanceResolver: (fk, cp) => target.resolveBaseAdvance(fk, cp),
    advanceResolverArg: 'fontKeyId_cp',
    kerningResolver: (fk, left, right) => target.getKerning(fk, left, right),
  });

  return target;
}

export function createFontShaperAdvanceProvider(shaperOrOptions, maybeOptions) {
  const core = createBridgeCore(shaperOrOptions, maybeOptions);
  const opts = core.options;
  const defaultLetterSpacing = opts.letterSpacing !== undefined ? opts.letterSpacing : 0;
  const defaultLineHeight = opts.lineHeight;

  const provider = function fontShaperAdvanceProvider(arg1, arg2) {
    if (typeof arg1 === 'number' && typeof arg2 === 'number' && Number.isInteger(arg2) && arg2 >= 0 && arg2 <= 0x10ffff) {
      return core.resolveBaseAdvanceFor(arg1, arg2, core.defaultFontSizePx);
    }
    const text = arg1 == null ? '' : String(arg1);
    const context = arg2 && typeof arg2 === 'object' ? arg2 : {};
    const slot = context.slot && typeof context.slot === 'object' ? context.slot : {};
    const fontSpec = {
      fontSizePx: pickFirstDefined(context.fontSizePx, context.fontSize, slot.fontSizePx, slot.fontSize),
      fontFamily: pickFirstDefined(context.fontFamily, slot.fontFamily),
      fontKey: pickFirstDefined(context.fontKey, slot.fontKey),
      fontKeyId: pickFirstDefined(context.fontKeyId, slot.fontKeyId),
      faceIndex: pickFirstDefined(context.faceIndex, slot.faceIndex),
      font: pickFirstDefined(context.font, slot.font),
      letterSpacing: pickFirstDefined(context.letterSpacing, slot.letterSpacing, defaultLetterSpacing),
      includeKerning: pickFirstDefined(context.includeKerning, slot.includeKerning),
      missingGlyphPolicy: context.missingGlyphPolicy || slot.missingGlyphPolicy,
      lineHeight: pickFirstDefined(context.lineHeight, slot.lineHeight, defaultLineHeight),
      metricsRev: pickFirstDefined(context.metricsRev, slot.metricsRev),
    };
    const run = core.measureRun(text, fontSpec);
    if (!run.ok || !Number.isFinite(run.width) || run.width < 0) return NaN;
    if (context.intrinsicWidthIsolation === false || slot.intrinsicWidthIsolation === false || opts.intrinsicWidthIsolation === false) {
      return NaN;
    }
    return run.width;
  };

  provider.advanceResolverArg = 'fontKeyId_cp';
  provider.providerKind = 'advance-provider';
  provider.usesStaticPrebaked = false;
  provider.isRuntimeCharCache = true;
  provider.advancesIncludeLetterSpacing = false;
  provider._coreOptions = opts;
  Object.defineProperty(provider, 'hasKerning', {
    get: () => opts.includeKerning !== false,
    enumerable: true,
  });

  attachCommonMethods(provider, core, opts);

  provider.getGlyph = (fontKeyId, codePoint, sizeBucketPx) => {
    const glyphSource = opts.glyphProvider || opts.glyphTable || opts.atlas || opts.atlasTable || null;
    if (!glyphSource) return undefined;
    if (typeof glyphSource.getGlyph === 'function') return glyphSource.getGlyph(fontKeyId, codePoint, sizeBucketPx);
    if (typeof glyphSource.lookup === 'function') return glyphSource.lookup(fontKeyId, codePoint, sizeBucketPx);
    return undefined;
  };

  return provider;
}

function isEphemeralProviderCandidate(value) {
  return Boolean(value
    && (typeof value === 'object' || typeof value === 'function')
    && typeof value.measureRun === 'function'
    && typeof value.buildTextBundle === 'function');
}

function buildEphemeralCoreAndSpec(fontSpecInput, optionsOrShaper, thirdOptions) {
  const fontSpec = fontSpecInput && typeof fontSpecInput === 'object'
    ? { ...fontSpecInput }
    : (fontSpecInput != null ? { fontFamily: fontSpecInput } : {});

  if (isEphemeralProviderCandidate(optionsOrShaper) || isEphemeralProviderCandidate(fontSpec.provider)) {
    return { provider: optionsOrShaper || fontSpec.provider, core: null, fontSpec };
  }

  let opts = thirdOptions && typeof thirdOptions === 'object' ? { ...thirdOptions } : {};
  if (optionsOrShaper && typeof optionsOrShaper === 'object') {
    if (isShaperLike(optionsOrShaper)) {
      opts.shaper = optionsOrShaper;
    } else {
      opts = { ...optionsOrShaper, ...opts };
    }
  }

  const shaper = opts.shaper || fontSpec.shaper || null;
  const fontBytes = pickFirstDefined(opts.fontBytes, fontSpec.fontBytes);
  const coreOptions = { ...opts };
  if (shaper) coreOptions.shaper = shaper;
  if (coreOptions.wasmBytes === undefined && fontSpec.wasmBytes !== undefined) coreOptions.wasmBytes = fontSpec.wasmBytes;
  if (coreOptions.wasmModule === undefined && fontSpec.wasmModule !== undefined) coreOptions.wasmModule = fontSpec.wasmModule;
  if (coreOptions.shaperFactory === undefined && fontSpec.shaperFactory !== undefined) coreOptions.shaperFactory = fontSpec.shaperFactory;
  if (fontBytes) {
    coreOptions.fontBytes = fontBytes;
    if (fontSpec.fontKey !== undefined && coreOptions.fontKey === undefined) coreOptions.fontKey = fontSpec.fontKey;
    if (fontSpec.fontFamily !== undefined && coreOptions.fontFamily === undefined) coreOptions.fontFamily = fontSpec.fontFamily;
    if (fontSpec.fontKeyId !== undefined && coreOptions.fontKeyId === undefined) coreOptions.fontKeyId = fontSpec.fontKeyId;
    if (fontSpec.faceIndex !== undefined && coreOptions.faceIndex === undefined) coreOptions.faceIndex = fontSpec.faceIndex;
  } else if (shaper && shaper.face && opts.fontKey === undefined && fontSpec.fontKey !== undefined) {
    coreOptions.fontKey = fontSpec.fontKey;
  }
  const core = createBridgeCore(coreOptions);
  return { provider: null, core, fontSpec };
}

export function measureRun(text, fontSpec, optionsOrShaper, extraOptions) {
  const { provider, core, fontSpec: fs } = buildEphemeralCoreAndSpec(fontSpec, optionsOrShaper, extraOptions);
  if (provider) return provider.measureRun(text, fs);
  try {
    return core.measureRun(text, fs);
  } finally {
    core.dispose();
  }
}

export function buildTextBundleFromShaper(text, fontSpec, optionsOrShaper, extraOptions) {
  const { provider, core, fontSpec: fs } = buildEphemeralCoreAndSpec(fontSpec, optionsOrShaper, extraOptions);
  if (provider) return provider.buildTextBundle(text, fs, { ...fs, ...(extraOptions || {}) });
  try {
    return core.buildTextBundle(text, fs, { ...fs, ...(extraOptions || {}) });
  } finally {
    core.dispose();
  }
}

export function createFontMetricsResolver(shaperOrOptions, maybeOptions) {
  const core = createBridgeCore(shaperOrOptions, maybeOptions);
  const resolver = (fontSpec) => core.getKernelFontMetrics(fontSpec);
  resolver.resolve = resolver;
  resolver.toKernelFontMetrics = resolver;
  resolver.registerFont = (a, b, c) => core.registerFont(a, b, c);
  resolver.unregisterFont = (k) => core.unregisterFont(k);
  resolver.summary = (fontSpec) => {
    const run = core.measureRun('', fontSpec);
    return run.ok ? run.fontMetrics : null;
  };
  resolver.dispose = () => core.dispose();
  return resolver;
}

export function createFontShaperGlyphProvider(shaperOrProvider, options = {}) {
  const provider = isBridgeProvider(shaperOrProvider) || (shaperOrProvider && typeof shaperOrProvider.measureRun === 'function')
    ? shaperOrProvider
    : createFontShaperAdvanceProvider(shaperOrProvider, options);
  const opts = { fontSizePx: provider.fontSizePx || 16, ...options };
  const glyphTable = opts.glyphTable || opts.atlas || opts.atlasTable || opts.glyphProvider || null;
  const syntheticGlyphUv = opts.syntheticGlyphUv !== false;
  const fkDefault = opts.fontKeyId !== undefined ? opts.fontKeyId : provider.defaultFontKeyId;

  return {
    fontKeyId: fkDefault,
    defaultFontKeyId: fkDefault,
    fontSizePx: opts.fontSizePx,
    advancesIncludeLetterSpacing: false,
    usesStaticPrebaked: false,
    isRuntimeCharCache: true,
    getCharAdvance: (fk, cp) => provider.resolveBaseAdvance(fk, cp),
    resolveBaseAdvance: (fk, cp) => provider.resolveBaseAdvance(fk, cp),
    getAdvance: (fkOrCp, maybeCp) => (maybeCp !== undefined ? provider.resolveBaseAdvance(fkOrCp, maybeCp) : provider.getAdvance(fkOrCp)),
    getKerning: (a, b, c) => provider.getKerning(a, b, c),
    kern: (l, r, fk) => provider.kern(l, r, fk),
    measureRun: (text, fontSpec) => provider.measureRun(text, fontSpec),
    buildTextBundle: (text, fontSpec) => provider.buildTextBundle(text, fontSpec),
    sizeBucketOf: (fontSizePx) => (glyphTable && typeof glyphTable.sizeBucketOf === 'function' ? glyphTable.sizeBucketOf(fontSizePx) : 0),
    getGlyph: (fk, cp, sizeBucketPx) => {
      if (glyphTable && typeof glyphTable.getGlyph === 'function') {
        const hit = glyphTable.getGlyph(fk, cp, sizeBucketPx);
        if (hit) return hit;
      }
      if (!syntheticGlyphUv) return null;
      const baseAdv = provider.resolveBaseAdvance(fk, cp);
      if (!Number.isFinite(baseAdv)) return null;
      const bucket = sizeBucketPx && sizeBucketPx > 0 ? sizeBucketPx : opts.fontSizePx;
      return {
        u0: 0,
        v0: 0,
        spanU: 0,
        spanV: 0,
        widthPx: baseAdv,
        heightPx: bucket,
        bearingX: 0,
        bearingY: Math.fround(-bucket * 0.8),
        advance: baseAdv,
        texMode: 0,
        texSubFlags: 0,
      };
    },
  };
}

export { FontShaper, FontShaperError, loadFontShaper };
export default createFontShaperAdvanceProvider;
