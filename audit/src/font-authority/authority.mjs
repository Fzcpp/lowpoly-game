import { FontShaper } from '../font-shaper-rs/index.mjs';
import { createFontShaperAdvanceProvider } from '../font-shaper-rs/l1-bridge.mjs';
import { createAdvanceCache, normalizeCodePoint } from '../text-l1/advance-cache.mjs';
import { penRun, measureSlotText, createTextAdvanceProvider } from '../text-l1/pen-run.mjs';
import { FontGenerationController, computeFontProfileHash } from '../text-l1/font-generation.mjs';
import { encodeTextBundle, normalizeTextBundle } from '../lk2/frame.mjs';
import { packTextRun, TEX_STRIDE, TEX_FLOATS, T_OFFSETS, T_INDEX } from '../text-pack/pack-text-slots.mjs';
import { createTextSlotPacker } from '../text-pack/l1-text-slot.mjs';
import { computeFontFingerprint, fnv1a32, hashValuesEqual, toByteView } from './fingerprint.mjs';
import {
  decodeFbm1Snapshot,
  decodeRfa1Snapshot,
  kerningEnabledFromMode,
  normalizeFontKerningMode,
  normalizeSnapshot,
  parseLetterSpacingPx,
} from './snapshots.mjs';
import { L1_ROUTE, resolveShapingRoute } from './routing.mjs';

export const DEFAULT_METRIC_ALGO_VERSION = 'audit-metrics-v1';
export const DEFAULT_TOLERANCE_PX = 0.5;

export const REJECT_REASONS = Object.freeze({
  FONT_HASH_MISMATCH: 'FONT_HASH_MISMATCH',
  FONT_HASH_MISSING: 'FONT_HASH_MISSING',
  FACE_INDEX_MISMATCH: 'FACE_INDEX_MISMATCH',
  METRIC_ALGO_VERSION_MISMATCH: 'METRIC_ALGO_VERSION_MISMATCH',
  FONT_SIZE_MISMATCH: 'FONT_SIZE_MISMATCH',
  LETTER_SPACING_MISMATCH: 'LETTER_SPACING_MISMATCH',
  FONT_KERNING_MISMATCH: 'FONT_KERNING_MISMATCH',
  FONT_PROFILE_HASH_MISMATCH: 'FONT_PROFILE_HASH_MISMATCH',
  ENVIRONMENT_TAG_MISMATCH: 'ENVIRONMENT_TAG_MISMATCH',
  CONTEXT_UNSTABLE: 'CONTEXT_UNSTABLE',
  SOURCE_KIND_MISMATCH: 'SOURCE_KIND_MISMATCH',
  FONT_NOT_BOUND: 'FONT_NOT_BOUND',
  SNAPSHOT_DECODE_FAILED: 'SNAPSHOT_DECODE_FAILED',
  SNAPSHOT_INVALID: 'SNAPSHOT_INVALID',
  SNAPSHOT_KIND_UNSUPPORTED: 'SNAPSHOT_KIND_UNSUPPORTED',
});

const DEFAULT_PROBE_STRINGS = ['0', 'W', 'A', 'M', '中', ' '];
const MAX_SHAPER_INSTANCES_PER_BINDING = 8;

function isByteSource(value) {
  return value instanceof Uint8Array
    || value instanceof ArrayBuffer
    || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer)
    || (ArrayBuffer.isView(value) && !(value instanceof DataView));
}

function toU8Copy(bytes) {
  return new Uint8Array(toByteView(bytes));
}

function isShaperLike(value) {
  return Boolean(value && typeof value === 'object' && typeof value.openFont === 'function' && typeof value.getAdvance === 'function');
}

function readFontBytesMagic(bytes) {
  if (!bytes || bytes.byteLength < 4) return '';
  return String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
}

function isSfntMagic(magic) {
  return magic === 'OTTO' || magic === 'ttcf' || magic === 'true' || magic === 'typ1';
}

function isSfntBytes(input) {
  if (!isByteSource(input)) return false;
  const bytes = toByteView(input);
  if (bytes.byteLength < 4) return false;
  const magic = readFontBytesMagic(bytes);
  if (isSfntMagic(magic)) return true;
  if (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0) return true;
  return false;
}

function rejectResult(reasonCode, message, expected, actual, extra = {}) {
  return {
    ok: false,
    bound: false,
    rejected: true,
    reasonCode,
    code: reasonCode,
    reason: reasonCode,
    message: message || reasonCode,
    expected: expected || undefined,
    actual: actual || undefined,
    ...extra,
  };
}

function normalizeFontKerningInput(spec, fallback = 'auto') {
  if (!spec || typeof spec !== 'object') return normalizeFontKerningMode(fallback, undefined);
  if (spec.includeKerning === false || spec.kerning === false || spec.fontKerning === 'none') return 'none';
  if (spec.fontKerning !== undefined) return normalizeFontKerningMode(spec.fontKerning, undefined);
  if (spec.includeKerning === true || spec.kerning === true) return 'normal';
  return normalizeFontKerningMode(fallback, undefined);
}

function resolveLetterSpacingRaw(spec, fallback = 0) {
  if (!spec || typeof spec !== 'object') return fallback;
  if (spec.letterSpacingPx !== undefined) return spec.letterSpacingPx;
  if (spec.letterSpacing !== undefined) return spec.letterSpacing;
  return fallback;
}

function letterSpacingInPx(raw, fontSizePx) {
  if (typeof raw === 'string' && raw.trim().toLowerCase().endsWith('em')) {
    const em = Number.parseFloat(raw.trim().slice(0, -2));
    return Number.isFinite(em) ? Math.fround(em * fontSizePx) : NaN;
  }
  return parseLetterSpacingPx(raw, 0);
}

function assertFontSizePx(value, label = 'fontSizePx') {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new RangeError(`${label} must be a positive finite number, got ${value}`);
  return Math.fround(n);
}

function assertFaceIndex(value) {
  const n = value === undefined || value === null ? 0 : Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError(`faceIndex must be a non-negative u32 integer, got ${value}`);
  return n;
}

function extraForceRetireNow(now, prev) {
  return Boolean(now.epoch !== prev.epoch);
}

function makeGenerationView(authority, bindingRef) {
  return {
    get epoch() { authority._syncControllerState(); return authority._generation; },
    get generation() { authority._syncControllerState(); return authority._generation; },
    get metricsRev() { authority._syncControllerState(); return authority._controller.metricsRev; },
    get revision() { authority._syncControllerState(); return authority._controller.revision; },
    get fontProfileHash() { authority._syncControllerState(); return authority._controller.fontProfileHash; },
  };
}

export class FontMetricsAuthority {
  constructor(options = {}) {
    if (options == null || typeof options !== 'object') options = {};
    this.options = { ...options };
    this._metricAlgoVersion = options.metricAlgoVersion !== undefined
      ? String(options.metricAlgoVersion)
      : DEFAULT_METRIC_ALGO_VERSION;
    this.defaultFontSizePx = options.fontSizePx !== undefined || options.fontSize !== undefined
      ? assertFontSizePx(options.fontSizePx !== undefined ? options.fontSizePx : options.fontSize)
      : 16;
    this.defaultLetterSpacingPx = letterSpacingInPx(resolveLetterSpacingRaw(options, 0), this.defaultFontSizePx);
    if (!Number.isFinite(this.defaultLetterSpacingPx)) throw new RangeError('letterSpacingPx must be finite');
    this.defaultFontKerning = normalizeFontKerningInput(options, 'auto');
    this.defaultTolerancePx = Number.isFinite(options.tolerancePx) ? options.tolerancePx : DEFAULT_TOLERANCE_PX;
    this.requireContextStable = options.requireContextStable !== false;
    this.requireFontKerningMatch = options.requireFontKerningMatch !== false;
    this.strictEnvironmentTag = options.strictEnvironmentTag !== false;

    const rawProbes = options.referenceProbes || [];
    const ctrlOpts = options.generationOptions && typeof options.generationOptions === 'object' ? options.generationOptions : {};
    this._externalController = Boolean(options.generationController || options.controller);
    this._controller = options.generationController || options.controller || new FontGenerationController({
      epoch: options.epoch !== undefined ? options.epoch : (ctrlOpts.epoch !== undefined ? ctrlOpts.epoch : 1),
      metricsRev: options.metricsRev !== undefined ? options.metricsRev : (ctrlOpts.metricsRev !== undefined ? ctrlOpts.metricsRev : 0),
      revision: ctrlOpts.revision !== undefined ? ctrlOpts.revision : 1,
      referenceProbes: rawProbes,
      fontProfileHash: options.fontProfileHash !== undefined ? options.fontProfileHash : ctrlOpts.fontProfileHash,
      prebakedVerified: false,
    });

    this._generation = Number.isInteger(options.generation) && options.generation >= 1 ? options.generation : Math.max(1, this._controller.epoch || 1);
    this._lastCtrlSnapshot = this._snapshotController();
    this._generationInvalidations = 0;
    this._lastInvalidationReason = null;

    this._shaperFactory = typeof options.shaperFactory === 'function' ? options.shaperFactory : null;
    this._wasmModule = options.wasmModule instanceof WebAssembly.Module ? options.wasmModule : null;
    if (!this._wasmModule && options.wasmBytes != null && isByteSource(options.wasmBytes)) {
      this._wasmModule = new WebAssembly.Module(toU8Copy(options.wasmBytes));
    }
    this._sharedShaper = isShaperLike(options.shaper) ? options.shaper : null;

    this._faces = new Map();
    this._facesByKey = new Map();
    this._facesByFontKeyId = new Map();
    this._bindings = new Map();
    this._bindingsByFontKeyId = new Map();
    this._snapshots = new Map();
    this._snapshotSeq = 0;
    this._faceSeq = 0;
    this._nextAutoFontKeyId = Number.isInteger(options.fontKeyId) ? options.fontKeyId : 1;
    this._activeBinding = null;
    this._activeFace = null;

    this._slotPackers = new Map();
    this._stats = {
      registerSnapshotCalls: 0,
      snapshotRejects: 0,
      bindFontFaceCalls: 0,
      bindRejects: 0,
      generationBumps: 0,
      penPlanCalls: 0,
      routeDecisions: 0,
      l1RouteCount: 0,
      fallbackRouteCount: 0,
    };

    if (options.fontBytes || options.shaper || options.wasmBytes || options.wasmModule || options.font) {
      const faceOpts = options.font && typeof options.font === 'object' ? { ...options.font, ...options } : options;
      const source = options.fontBytes || options.shaper;
      if (source) this.bindFontFace(source, faceOpts);
    }
  }

  _snapshotController() {
    const c = this._controller;
    return {
      epoch: c.epoch,
      metricsRev: c.metricsRev,
      revision: c.revision,
      fontProfileHash: c.fontProfileHash,
    };
  }

  _syncControllerState() {
    const now = this._snapshotController();
    const prev = this._lastCtrlSnapshot;
    if (
      now.epoch !== prev.epoch
      || now.metricsRev !== prev.metricsRev
      || now.revision !== prev.revision
      || now.fontProfileHash !== prev.fontProfileHash
    ) {
      this._bumpGeneration('generation-controller-changed', { controllerAlreadyUpdated: true, retireAll: extraForceRetireNow(now, prev) });
      this._lastCtrlSnapshot = this._snapshotController();
    }
  }

  get generation() {
    this._syncControllerState();
    return this._generation;
  }

  get epoch() {
    return this.generation;
  }

  get fontGeneration() {
    return this.generation;
  }

  get metricsRev() {
    this._syncControllerState();
    return this._controller.metricsRev;
  }

  get fontProfileHash() {
    return this._controller.fontProfileHash;
  }

  get controller() {
    return this._controller;
  }

  get generationController() {
    return this._controller;
  }

  get metricAlgoVersion() {
    return this._metricAlgoVersion;
  }

  set metricAlgoVersion(next) {
    const value = String(next);
    if (value === this._metricAlgoVersion) return;
    this._metricAlgoVersion = value;
    if (this._bindings) this._bumpGeneration('metric-algo-version-changed', { retireAll: true });
  }

  get authorityId() {
    return this._activeBinding ? this._activeBinding.authorityId : null;
  }

  get activeBinding() {
    return this._activeBinding;
  }

  get stats() {
    return { ...this._stats };
  }

  _bumpGeneration(reason, extra = {}) {
    this._generation += 1;
    this._generationInvalidations += 1;
    this._lastInvalidationReason = reason;
    this._stats.generationBumps += 1;

    if (!extra.controllerAlreadyUpdated && this._controller) {
      if (typeof this._controller.invalidate === 'function') {
        this._controller.invalidate({ reason });
      } else {
        if (typeof this._controller.epoch === 'number') this._controller.epoch += 1;
        if (typeof this._controller.revision === 'number') this._controller.revision += 1;
        else if (typeof this._controller.epoch !== 'number') this._controller.epoch = this._generation;
      }
      this._lastCtrlSnapshot = this._snapshotController();
    }

    for (const binding of this._bindings.values()) {
      if (binding.advanceCache) {
        binding.advanceCache.clear();
        if (typeof binding.advanceCache.resetStats === 'function') binding.advanceCache.resetStats();
      }
      binding.epoch = this._generation;
      binding.generationDirty = true;
      if (extra.retireAll) binding.retired = true;
    }
    this._slotPackers.clear();
    return this._generation;
  }

  invalidate(reason = 'manual-invalidation', options = {}) {
    return this._bumpGeneration(typeof reason === 'string' ? reason : 'manual-invalidation', options && typeof options === 'object' ? options : {});
  }

  _ensureFaceOpened(entry, fontSizePx) {
    const faceIndex = entry.faceIndex;
    const hash = entry.fingerprint.fontHash;
    const matchesOpenFace = (shaper) => Boolean(
      shaper
      && shaper.face
      && shaper.face.fontHash === hash
      && shaper.face.faceIndex === faceIndex
      && shaper.face.fontSizePx === fontSizePx,
    );

    if (entry.sizeShapers.has(fontSizePx)) {
      const cachedShaper = entry.sizeShapers.get(fontSizePx);
      if (matchesOpenFace(cachedShaper)) return cachedShaper;
      if (!entry.fontBytes) {
        const dedicated = entry.dedicatedShaper || entry.shaper;
        if (dedicated && matchesOpenFace(dedicated)) return dedicated;
        throw new Error('fontBytes unavailable to reopen shaper at requested fontSizePx');
      }
      cachedShaper.openFont(entry.fontBytes, { faceIndex, fontSizePx });
      return cachedShaper;
    }

    let target = null;
    if (entry.shaperFactory) {
      target = entry.shaperFactory();
    } else if (entry.wasmModule) {
      target = new FontShaper(new WebAssembly.Instance(entry.wasmModule, {}).exports);
    } else {
      target = entry.dedicatedShaper || entry.shaper || this._sharedShaper;
    }

    if (!target) throw new Error('no FontShaper available to open font face');
    if (!matchesOpenFace(target)) {
      if (!entry.fontBytes) {
        throw new Error('fontBytes required to reopen shaper on target face/size');
      }
      target.openFont(entry.fontBytes, { faceIndex, fontSizePx });
    }

    const isPrivateInstance = Boolean(entry.shaperFactory || entry.wasmModule || (entry.dedicatedShaper && target === entry.dedicatedShaper));
    if (isPrivateInstance) {
      entry.sizeShapers.set(fontSizePx, target);
      while (entry.sizeShapers.size > MAX_SHAPER_INSTANCES_PER_BINDING) {
        const oldestKey = entry.sizeShapers.keys().next().value;
        entry.sizeShapers.delete(oldestKey);
      }
    }
    return target;
  }

  _allocateFontKeyId(requested, faceKey) {
    if (requested !== undefined && requested !== null) return requested;
    const existing = this._faces.get(faceKey);
    if (existing) return existing.fontKeyId;
    while (this._facesByFontKeyId.has(this._nextAutoFontKeyId) || this._bindingsByFontKeyId.has(this._nextAutoFontKeyId)) {
      this._nextAutoFontKeyId += 1;
    }
    const id = this._nextAutoFontKeyId;
    this._nextAutoFontKeyId += 1;
    return id;
  }

  _allocateFontKey(requested, familyName, fallbackTag) {
    if (requested !== undefined && requested !== null && requested !== '') return String(requested);
    if (familyName) return String(familyName);
    return String(fallbackTag);
  }

  bindFontFace(sourceOrSpec, optionsOrFontSize = {}, maybeOptions = {}) {
    this._stats.bindFontFaceCalls += 1;
    let options;
    if (typeof optionsOrFontSize === 'number') options = { ...maybeOptions, fontSizePx: optionsOrFontSize };
    else options = { ...(optionsOrFontSize || {}) };

    if (isByteSource(sourceOrSpec) || isShaperLike(sourceOrSpec) || typeof sourceOrSpec === 'string') {
      // Strings are not font byte sources in this API; only typed arrays / shaper objects / spec objects.
      if (typeof sourceOrSpec === 'string') {
        options = { fontFamily: sourceOrSpec, ...options };
        sourceOrSpec = options.fontBytes || options.shaper || null;
      }
    }

    let spec = { ...options };
    if (sourceOrSpec && typeof sourceOrSpec === 'object' && !isByteSource(sourceOrSpec) && !isShaperLike(sourceOrSpec)) {
      spec = { ...sourceOrSpec, ...options };
      sourceOrSpec = spec.fontBytes || spec.bytes || spec.shaper || null;
    }

    if (spec.snapshot !== undefined || spec.snapshotBytes !== undefined) {
      return this.registerSnapshot(spec.snapshot !== undefined ? spec.snapshot : spec.snapshotBytes, { ...spec, fontBytes: spec.fontBytes || (isByteSource(sourceOrSpec) ? sourceOrSpec : undefined) });
    }

    if (isByteSource(sourceOrSpec)) {
      const bytes = toByteView(sourceOrSpec);
      if (!isSfntBytes(bytes)) {
        const tag = readFontBytesMagic(bytes);
        if (tag === 'RFA1' || tag === 'FBM1') {
          return this.registerSnapshot(bytes, spec);
        }
        this._stats.bindRejects += 1;
        return rejectResult('FONT_BYTES_INVALID', `fontBytes do not start with an SFNT magic (got ${JSON.stringify(tag)})`);
      }
    }

    const fontBytesInput = spec.fontBytes || spec.bytes || (isByteSource(sourceOrSpec) ? sourceOrSpec : null);
    const shaperInput = isShaperLike(sourceOrSpec) ? sourceOrSpec : (isShaperLike(spec.shaper) ? spec.shaper : null);
    const faceIndex = assertFaceIndex(spec.faceIndex !== undefined ? spec.faceIndex : (shaperInput && shaperInput.face ? shaperInput.face.faceIndex : 0));
    const fontSizeRaw = spec.fontSizePx !== undefined ? spec.fontSizePx : (spec.fontSize !== undefined ? spec.fontSize : (shaperInput && shaperInput.face ? shaperInput.face.fontSizePx : this.defaultFontSizePx));
    const fontSizePx = assertFontSizePx(fontSizeRaw);
    const letterSpacingPx = letterSpacingInPx(resolveLetterSpacingRaw(spec, this.defaultLetterSpacingPx), fontSizePx);
    if (!Number.isFinite(letterSpacingPx)) throw new RangeError('letterSpacingPx must be finite');
    const fontKerning = normalizeFontKerningInput(spec, this.defaultFontKerning);
    const metricAlgoVersion = spec.metricAlgoVersion !== undefined ? String(spec.metricAlgoVersion) : this.metricAlgoVersion;
    const sourceKind = spec.sourceKind === 'rfa1-snapshot' || spec.sourceKind === 'fbm1-snapshot' ? spec.sourceKind : 'rust-font-shaper';

    let fontBytesCopy = fontBytesInput ? toU8Copy(fontBytesInput) : null;
    let fingerprint;
    if (fontBytesCopy) {
      try {
        fingerprint = computeFontFingerprint(fontBytesCopy, faceIndex);
      } catch (err) {
        this._stats.bindRejects += 1;
        return rejectResult('FONT_BYTES_INVALID', err && err.message ? err.message : String(err));
      }
    } else if (shaperInput && shaperInput.face && shaperInput.face.faceIndex === faceIndex) {
      const fh = shaperInput.face.fontHash >>> 0;
      fingerprint = {
        fontHash: fh,
        fontHashHex: fh.toString(16).padStart(8, '0'),
        tablesHash: fh,
        tablesHashHex: fh.toString(16).padStart(8, '0'),
        headCheckSumAdjustment: 0,
        digest: `fnv:${fh.toString(16).padStart(8, '0')}:shaper`,
        faceIndex,
        unitsPerEm: shaperInput.face.unitsPerEm || 0,
        familyName: spec.fontFamily || spec.fontKey || null,
        hasLiga: Boolean(spec.hasLiga),
      };
    } else {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_BYTES_INVALID', 'bindFontFace requires fontBytes (SFNT Uint8Array/ArrayBuffer) or a pre-opened shaper matching faceIndex');
    }

    if (spec.fontHash !== undefined && spec.fontHash !== null && !hashValuesEqual(spec.fontHash, fingerprint.fontHash)) {
      this._stats.bindRejects += 1;
      return rejectResult(
        REJECT_REASONS.FONT_HASH_MISMATCH,
        `expected fontHash ${String(spec.fontHash)} does not match font bytes FNV-1a32 ${fingerprint.fontHash}`,
        { fontHash: spec.fontHash },
        { fontHash: fingerprint.fontHash, fontHashHex: fingerprint.fontHashHex },
      );
    }

    if (spec.metricAlgoVersion !== undefined && String(spec.metricAlgoVersion) !== this.metricAlgoVersion) {
      this._stats.bindRejects += 1;
      return rejectResult(
        REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH,
        `binding metricAlgoVersion "${String(spec.metricAlgoVersion)}" != authority metricAlgoVersion "${this.metricAlgoVersion}"`,
        { metricAlgoVersion: this.metricAlgoVersion },
        { metricAlgoVersion: String(spec.metricAlgoVersion) },
      );
    }

    if (spec.advanceCache && (typeof spec.advanceCache.getCharAdvance === 'function' || typeof spec.advanceCache.resolveBaseAdvance === 'function')) {
      const cacheCheck = this.registerSnapshot(spec.advanceCache, {
        kind: 'advance-cache',
        sourceKind: spec.cacheSourceKind || spec.sourceKind || 'rfa1-snapshot',
        fontHash: fingerprint.fontHash,
        fontBytes: fontBytesCopy,
        contextStable: spec.cacheContextStable !== false,
        fontSizePx,
        letterSpacingPx,
        fontKerning,
        metricAlgoVersion: this.metricAlgoVersion,
        faceIndex,
        fontKeyId: spec.fontKeyId,
        fontKey: spec.fontKey,
        glyphProvider: spec.glyphProvider || spec.glyphTable || spec.atlas,
        makeActive: spec.makeActive !== false,
      });
      if (!cacheCheck.ok) {
        this._stats.bindRejects += 1;
        return cacheCheck;
      }
    }

    if (spec.fontSha256Lo !== undefined && spec.fontSha256Lo !== null && fingerprint.fontBytes) {
      // fontSha256Lo belongs to .rfa1 header verification when supplied with bytes.
    }

    const dedicatedShaper = shaperInput && (!shaperInput.face || shaperInput.face.faceIndex === faceIndex) ? shaperInput : null;
    let openMeta = null;
    const primaryShaper = this._ensurePrimaryShaper({ fontBytes: fontBytesCopy, faceIndex, fontSizePx, dedicatedShaper, shaperInput });
    if (!primaryShaper) {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_NOT_BOUND', 'No FontShaper instance available: supply shaper, wasmModule, wasmBytes, shaperFactory, or bind via createFontMetricsAuthority with shaper options');
    }
    try {
      if (primaryShaper.face
        && primaryShaper.face.fontHash === fingerprint.fontHash
        && primaryShaper.face.faceIndex === faceIndex
        && primaryShaper.face.fontSizePx === fontSizePx) {
        openMeta = primaryShaper.face;
      } else if (fontBytesCopy) {
        openMeta = primaryShaper.openFont(fontBytesCopy, { faceIndex, fontSizePx });
      } else if (primaryShaper.face && primaryShaper.face.faceIndex === faceIndex) {
        openMeta = primaryShaper.face;
      } else {
        throw new Error('shaper has a different face open and no fontBytes were supplied');
      }
    } catch (err) {
      this._stats.bindRejects += 1;
      return rejectResult('FONT_FACE_OPEN_FAILED', err && err.message ? err.message : String(err), { faceIndex, fontSizePx }, undefined);
    }

    if ((openMeta.fontHash >>> 0) !== fingerprint.fontHash) {
      this._stats.bindRejects += 1;
      return rejectResult(
        REJECT_REASONS.FONT_HASH_MISMATCH,
        `FontShaper reported fontHash ${openMeta.fontHash} but FNV-1a32 of fontBytes is ${fingerprint.fontHash}`,
        { fontHash: fingerprint.fontHash },
        { fontHash: openMeta.fontHash >>> 0 },
      );
    }

    const faceKey = `${fingerprint.digest}|face:${faceIndex}`;
    const prevFace = this._faces.get(faceKey);
    const isNewFace = !prevFace || prevFace.fingerprint.fontHash !== fingerprint.fontHash || prevFace.fontBytesLength !== fingerprint.byteLength;
    const fontKeyId = this._allocateFontKeyId(spec.fontKeyId !== undefined ? spec.fontKeyId : (prevFace ? prevFace.fontKeyId : undefined), faceKey);
    const fontKey = this._allocateFontKey(
      spec.fontKey !== undefined ? spec.fontKey : (spec.fontFamily !== undefined ? spec.fontFamily : undefined),
      fingerprint.familyName,
      `font-${fingerprint.fontHash.toString(16)}`,
    );

    const probeStrings = Array.isArray(spec.probeStrings) && spec.probeStrings.length > 0 ? spec.probeStrings : DEFAULT_PROBE_STRINGS;
    const probes = probeStrings.map((probeString) => ({
      probeString: String(probeString),
      advance: primaryShaper.getAdvance(String(probeString).codePointAt(0)),
    }));
    const fontProfileHash = computeFontProfileHash(probes);

    const faceEntry = {
      faceKey,
      sourceKind: 'rust-font-shaper',
      fontBytes: fontBytesCopy || (prevFace ? prevFace.fontBytes : null),
      fontBytesLength: fingerprint.byteLength || (prevFace ? prevFace.fontBytesLength : 0),
      fingerprint,
      fontHash: fingerprint.fontHash,
      faceIndex,
      fontKey,
      fontKeyId,
      fontFamily: spec.fontFamily || (fingerprint.familyName || fontKey),
      unitsPerEm: openMeta.unitsPerEm || fingerprint.unitsPerEm || 1000,
      ascenderPx: openMeta.ascenderPx,
      descenderPx: openMeta.descenderPx,
      lineHeightPx: openMeta.lineHeightPx,
      normalLineHeightPx: openMeta.lineHeightPx,
      fontMetrics: {
        ascent: Math.fround(openMeta.ascenderPx),
        descent: Math.fround(Math.abs(openMeta.descenderPx)),
        strutAscent: Math.fround(openMeta.ascenderPx),
        normalLineHeight: Math.fround(openMeta.lineHeightPx),
        lineAscent: Math.fround(openMeta.ascenderPx),
        lineBoxHeight: Math.fround(openMeta.lineHeightPx),
        xHeight: Math.fround(openMeta.ascenderPx * 0.5),
      },
      fontProfileHash,
      referenceProbes: probes,
      hasLiga: Boolean(fingerprint.hasLiga || spec.hasLiga),
      dedicatedShaper: primaryShaper,
      shaper: dedicatedShaper || this._sharedShaper || null,
      wasmModule: spec.wasmModule instanceof WebAssembly.Module ? spec.wasmModule : this._wasmModule,
      shaperFactory: typeof spec.shaperFactory === 'function' ? spec.shaperFactory : this._shaperFactory,
      sizeShapers: new Map([[fontSizePx, primaryShaper]]),
      shapersRetired: [],
      generation: this._generation,
    };
    this._faces.set(faceKey, faceEntry);
    this._facesByFontKeyId.set(fontKeyId, faceEntry);
    if (!this._facesByKey.has(fontKey) || spec.makeDefault !== false) this._facesByKey.set(fontKey, faceEntry);
    this._activeFace = faceEntry;

    const hasPriorLiveFace = Array.from(this._faces.values()).some((f) => f !== faceEntry && f.fontBytesLength !== fingerprint.byteLength || (f !== faceEntry && f.fingerprint.fontHash !== fingerprint.fontHash));
    if (isNewFace) {
      const fontBytesChanged = Boolean(prevFace) || hasPriorLiveFace || Array.from(this._bindings.values()).some((b) => b.face && b.face.fontHash !== faceEntry.fontHash);
      this._bumpGeneration(fontBytesChanged ? 'font-bytes-or-hash-changed' : 'new-font-face-registered', { retireAll: fontBytesChanged });
      for (const f of this._faces.values()) {
        if (f.fontHash !== faceEntry.fontHash || f.faceIndex !== faceEntry.faceIndex) f.generation = this._generation;
      }
    }

    const bindingResult = this._createBindingForFace(faceEntry, {
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      fontKerningExplicit: spec.fontKerning !== undefined || spec.includeKerning !== undefined || spec.kerning !== undefined,
      letterSpacingExplicit: spec.letterSpacingPx !== undefined || spec.letterSpacing !== undefined,
      lineHeight: spec.lineHeight,
      glyphProvider: spec.glyphProvider || spec.glyphTable || spec.atlas || null,
      advanceCache: spec.advanceCache || null,
      makeActive: spec.makeActive !== false,
    });

    return {
      ok: true,
      bound: true,
      rejected: false,
      authorityId: bindingResult.authorityId,
      fontHash: faceEntry.fontHash,
      fontHashHex: fingerprint.fontHashHex,
      fontFingerprint: fingerprint.digest,
      faceIndex,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      fontKey: faceEntry.fontKey,
      fontKeyId: faceEntry.fontKeyId,
      generation: this._generation,
      fontGeneration: this._generation,
      metricsRev: this._controller.metricsRev,
      fontProfileHash: faceEntry.fontProfileHash,
      advanceCache: bindingResult.advanceCache,
      advanceProvider: bindingResult.provider,
      binding: bindingResult,
      face: faceEntry,
      generationBumped: isNewFace,
    };
  }

  _ensurePrimaryShaper({ fontBytes, faceIndex, fontSizePx, dedicatedShaper, shaperInput }) {
    if (dedicatedShaper) {
      if (fontBytes) {
        if (!dedicatedShaper.face
          || dedicatedShaper.face.faceIndex !== faceIndex
          || dedicatedShaper.face.fontSizePx !== fontSizePx
          || dedicatedShaper.face.fontHash !== fnv1a32(fontBytes)) {
          dedicatedShaper.openFont(fontBytes, { faceIndex, fontSizePx });
        }
        return dedicatedShaper;
      }
      return dedicatedShaper;
    }
    if (this._shaperFactory) {
      const s = this._shaperFactory();
      if (fontBytes && s) s.openFont(fontBytes, { faceIndex, fontSizePx });
      return s;
    }
    if (this._wasmModule) {
      const s = new FontShaper(new WebAssembly.Instance(this._wasmModule, {}).exports);
      if (fontBytes) s.openFont(fontBytes, { faceIndex, fontSizePx });
      return s;
    }
    if (shaperInput) {
      if (fontBytes) shaperInput.openFont(fontBytes, { faceIndex, fontSizePx });
      return shaperInput;
    }
    if (this._sharedShaper) {
      if (fontBytes) this._sharedShaper.openFont(fontBytes, { faceIndex, fontSizePx });
      return this._sharedShaper;
    }
    return null;
  }

  _createBindingForFace(faceEntry, spec) {
    const authorityId = Object.freeze({
      sourceKind: 'rust-font-shaper',
      fontHash: faceEntry.fontHash,
      faceIndex: faceEntry.faceIndex,
      metricAlgoVersion: spec.metricAlgoVersion,
      fontSizePx: spec.fontSizePx,
      letterSpacingPx: spec.letterSpacingPx,
      fontKerning: spec.fontKerning,
    });

    const bindingKey = `face|${faceEntry.faceKey}|${spec.metricAlgoVersion}|${spec.fontSizePx}|${spec.letterSpacingPx}|${spec.fontKerning}|fk:${faceEntry.fontKeyId}`;
    let binding = this._bindings.get(bindingKey);
    const advanceCacheKey = `${bindingKey}|gen:${this._generation}`;
    if (binding) {
      if (spec.makeActive !== false) this._activeBinding = binding;
      return binding;
    }

    const self = this;
    const bindingRef = {
      bindingKey,
      authorityId,
      sourceKind: 'rust-font-shaper',
      face: faceEntry,
      fontKey: faceEntry.fontKey,
      fontKeyId: faceEntry.fontKeyId,
      fontHash: faceEntry.fontHash,
      faceIndex: faceEntry.faceIndex,
      fontSizePx: spec.fontSizePx,
      letterSpacingPx: spec.letterSpacingPx,
      fontKerning: spec.fontKerning,
      metricAlgoVersion: spec.metricAlgoVersion,
      fontProfileHash: faceEntry.fontProfileHash,
      environmentTag: self.options.environmentTag || '',
      lineHeight: spec.lineHeight !== undefined ? spec.lineHeight : faceEntry.fontMetrics.normalLineHeight,
      fontMetrics: { ...faceEntry.fontMetrics, lineBoxHeight: spec.lineHeight !== undefined ? Math.fround(spec.lineHeight) : faceEntry.fontMetrics.normalLineHeight, lineAscent: faceEntry.fontMetrics.ascent },
      unitsPerEm: faceEntry.unitsPerEm,
      hasLiga: faceEntry.hasLiga,
      epoch: self._generation,
      generation: self._generation,
      advancesIncludeLetterSpacing: false,
      hasKerning: kerningEnabledFromMode(spec.fontKerning),
      contextStable: true,
      glyphSource: spec.glyphProvider || null,
      defaultMissingGlyphPolicy: spec.missingGlyphPolicy || 'glyph0',
      retired: false,
      stats: { baseAdvanceComputes: 0, kernComputes: 0 },
      advanceCache: null,
      advanceProvider: null,
    };

    const baseCompute = (cp) => {
      if (bindingRef.retired) return undefined;
      const shaper = self._ensureFaceOpened(faceEntry, spec.fontSizePx);
      bindingRef.stats.baseAdvanceComputes += 1;
      const v = shaper.getAdvance(cp);
      if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
      return Math.fround(v);
    };
    const kernCompute = (left, right) => {
      if (bindingRef.retired || !kerningEnabledFromMode(spec.fontKerning)) return 0;
      const shaper = self._ensureFaceOpened(faceEntry, spec.fontSizePx);
      bindingRef.stats.kernComputes += 1;
      const v = shaper.getKerning(left, right);
      return Number.isFinite(v) ? Math.fround(v) : 0;
    };

    const cache = spec.advanceCache || createAdvanceCache({
      fontKeyId: bindingRef.fontKeyId,
      generation: makeGenerationView(self, bindingRef),
      advanceResolver: (fk, cp) => baseCompute(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (fk, l, r) => kernCompute(l, r),
      charCapacity: self.options.charCapacity,
      kerningCapacity: self.options.kerningCapacity,
      runCapacity: self.options.runCapacity,
    });
    if (!cache._generationSource && cache.bindGeneration) {
      cache.bindGeneration(makeGenerationView(self, bindingRef));
    }

    tagAuthorityCache(cache, bindingRef);
    bindingRef.advanceCache = cache;
    bindingRef.getBaseAdvance = (cp) => {
      if (bindingRef.retired) return undefined;
      const c = normalizeCodePoint(cp);
      if (c < 0) return undefined;
      self._syncControllerState();
      if (bindingRef.retired) return undefined;
      return cache.resolveBaseAdvance(bindingRef.fontKeyId, c);
    };
    bindingRef.getKern = (l, r) => {
      if (bindingRef.retired) return 0;
      const left = normalizeCodePoint(l);
      const right = normalizeCodePoint(r);
      if (left < 0 || right < 0 || !kerningEnabledFromMode(spec.fontKerning)) return 0;
      self._syncControllerState();
      if (bindingRef.retired) return 0;
      return cache.getKerning(bindingRef.fontKeyId, left, right);
    };

    const provider = self._buildAdvanceProviderForBinding(bindingRef);
    bindingRef.provider = provider;
    bindingRef.advanceProvider = provider;
    bindingRef.advanceResolver = provider;
    bindingRef.letterSpacing = bindingRef.letterSpacingPx;

    this._bindings.set(bindingKey, bindingRef);
    if (!this._bindingsByFontKeyId.has(bindingRef.fontKeyId)) this._bindingsByFontKeyId.set(bindingRef.fontKeyId, []);
    const listByFk = this._bindingsByFontKeyId.get(bindingRef.fontKeyId);
    if (!listByFk.includes(bindingRef)) listByFk.push(bindingRef);

    if (spec.makeActive !== false || !this._activeBinding) this._activeBinding = bindingRef;
    return bindingRef;
  }

  _buildAdvanceProviderForBinding(binding) {
    const authority = this;
    const resolveBaseAdvance = (fontKeyIdOrCp, maybeCp) => {
      const cp = maybeCp !== undefined ? maybeCp : fontKeyIdOrCp;
      return binding.getBaseAdvance(cp);
    };
    const getKerning = function getKerning(a, b, c) {
      if (c !== undefined) return binding.getKern(b, c);
      return binding.getKern(a, b);
    };
    const perCharAdvanceResolver = function perCharAdvanceResolver(fontKeyId, codePoint, prevCodePoint) {
      const cp = normalizeCodePoint(codePoint);
      if (cp < 0) return undefined;
      const base = binding.getBaseAdvance(cp);
      if (typeof base !== 'number' || !Number.isFinite(base)) return undefined;
      if (prevCodePoint !== undefined && prevCodePoint !== null && prevCodePoint >= 0) {
        return Math.fround(base + binding.getKern(prevCodePoint, cp));
      }
      return base;
    };

    const advancesRef = {
      authorityId: binding.authorityId,
      sourceKind: binding.sourceKind,
      fontKeyId: binding.fontKeyId,
      fontHash: binding.fontHash,
      faceIndex: binding.faceIndex,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      letterSpacing: binding.letterSpacingPx,
      fontKerning: binding.fontKerning,
      metricAlgoVersion: binding.metricAlgoVersion,
      fontProfileHash: binding.fontProfileHash,
      metricsRev: authority._controller.metricsRev,
      get epoch() { return authority._generation; },
      get fontGeneration() { return authority._generation; },
      get generation() { return authority._generation; },
      advanceResolverArg: 'fontKeyId_cp',
      advancesIncludeLetterSpacing: false,
      usesStaticPrebaked: binding.sourceKind !== 'rust-font-shaper',
      isRuntimeCharCache: true,
      get hasKerning() { return !binding.retired && kerningEnabledFromMode(binding.fontKerning); },
      resolveBaseAdvance: (fk, cp) => binding.getBaseAdvance(maybeCpOrCp(fk, cp)),
      getCharAdvance: (fk, cp) => binding.getBaseAdvance(maybeCpOrCp(fk, cp)),
      getAdvance: function getAdvance(a, b) {
        return binding.getBaseAdvance(b !== undefined ? b : a);
      },
      getKerning,
      getKerningForFont: (_fk, left, right) => binding.getKern(left, right),
      kerningResolver: (_fk, left, right) => binding.getKern(left, right),
      advanceCache: binding.advanceCache,
    };
    function maybeCpOrCp(fk, cp) {
      return cp !== undefined ? cp : fk;
    }

    const callable = function authorityAdvanceProvider(arg1, arg2, arg3) {
      if (typeof arg1 === 'number' && typeof arg2 === 'number' && Number.isInteger(arg2) && arg2 >= 0) {
        return perCharAdvanceResolver(arg1, arg2, arg3);
      }
      const text = arg1 == null ? '' : String(arg1);
      return authority.penRun(text, { fontKeyId: binding.fontKeyId }).width;
    };
    Object.defineProperties(callable, {
      advanceResolverArg: { value: 'fontKeyId_cp', enumerable: true },
      advancesIncludeLetterSpacing: { value: false, enumerable: true },
      hasKerning: { get: () => advancesRef.hasKerning, enumerable: true },
      usesStaticPrebaked: { get: () => advancesRef.usesStaticPrebaked, enumerable: true },
      isRuntimeCharCache: { value: true, enumerable: true },
      authorityId: { value: binding.authorityId, enumerable: true },
      fontKeyId: { value: binding.fontKeyId, enumerable: true },
      epoch: { get: () => authority._generation, enumerable: true },
      fontGeneration: { get: () => authority._generation, enumerable: true },
      metricsRev: { get: () => authority._controller.metricsRev, enumerable: true },
      fontProfileHash: { get: () => binding.fontProfileHash, enumerable: true },
    });
    callable.resolveBaseAdvance = (fk, cp) => binding.getBaseAdvance(cp !== undefined ? cp : fk);
    callable.getCharAdvance = callable.resolveBaseAdvance;
    callable.getAdvance = (a, b) => binding.getBaseAdvance(b !== undefined ? b : a);
    callable.getKerning = getKerning;
    callable.kerningResolver = (_fk, left, right) => binding.getKern(left, right);
    callable.perCharAdvanceResolver = perCharAdvanceResolver;
    callable.advanceOf = (fk, cp, prevCp) => perCharAdvanceResolver(fk, cp, prevCp);
    callable.advancesRef = advancesRef;
    callable.penRunSpec = () => authority.toPenRunSpec('', { binding });
    callable.toPenRunSpec = (text, extra = {}) => authority.toPenRunSpec(text, { ...extra, binding });
    callable.toAdvanceResolver = () => ({
      advancesRef,
      advanceResolver: (fk, cp) => binding.getBaseAdvance(cp),
      advanceResolverArg: 'fontKeyId_cp',
      advanceProvider: advancesRef,
      kerningResolver: (_fk, left, right) => binding.getKern(left, right),
      getKerning,
      hasKerning: advancesRef.hasKerning,
      fontKeyId: binding.fontKeyId,
    });
    callable.createAdvanceCache = (opts = {}) => createAdvanceCache({
      fontKeyId: binding.fontKeyId,
      generation: makeGenerationView(authority, binding),
      advanceResolver: (_fk, cp) => (binding.retired ? undefined : baseAdvanceOnly(binding, cp)),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => (binding.retired ? 0 : binding.getKern(l, r)),
      ...opts,
    });
    callable.getAdvanceCache = () => binding.advanceCache;
    return callable;
  }

  registerSnapshot(snapshotInput, options = {}) {
    this._stats.registerSnapshotCalls += 1;
    let wrapperMeta = {};
    let payload = snapshotInput;

    if (snapshotInput && typeof snapshotInput === 'object' && !isByteSource(snapshotInput) && !Array.isArray(snapshotInput)) {
      const looksLikeWrapper = (
        snapshotInput.bytes !== undefined
        || snapshotInput.buffer !== undefined
        || snapshotInput.snapshot !== undefined
        || snapshotInput.data !== undefined
        || snapshotInput.table !== undefined
        || (snapshotInput.kind && (snapshotInput.kind === 'advance-cache' || snapshotInput.kind === 'rfa1' || snapshotInput.kind === 'fbm1') && snapshotInput.cache)
      );
      if (looksLikeWrapper) {
        wrapperMeta = snapshotInput;
        payload = snapshotInput.bytes ?? snapshotInput.snapshot ?? snapshotInput.buffer ?? snapshotInput.table ?? snapshotInput.data ?? snapshotInput.cache;
      } else if (typeof snapshotInput.getCharAdvance === 'function' || typeof snapshotInput.resolveBaseAdvance === 'function') {
        options = { kind: 'advance-cache', ...options };
      }
    }
    if (payload && typeof payload === 'object' && payload.cache && (typeof payload.cache.getCharAdvance === 'function' || typeof payload.cache.resolveBaseAdvance === 'function')) {
      payload = payload.cache;
      options = { kind: 'advance-cache', ...options };
    }

    const mergedOpts = { ...wrapperMeta, ...options };
    delete mergedOpts.bytes;
    delete mergedOpts.snapshot;
    delete mergedOpts.buffer;
    delete mergedOpts.table;
    delete mergedOpts.data;
    delete mergedOpts.cache;

    const norm = normalizeSnapshot(payload, mergedOpts.kind || mergedOpts.sourceKindHint || wrapperMeta.kind);
    if (!norm.ok) {
      this._stats.snapshotRejects += 1;
      return rejectResult(norm.reasonCode || REJECT_REASONS.SNAPSHOT_INVALID, norm.message);
    }

    const facts = norm.descriptorFacts;
    const sourceKind = norm.kind === 'rfa1-snapshot'
      ? 'rfa1-snapshot'
      : (norm.kind === 'fbm1-snapshot' ? 'fbm1-snapshot' : (mergedOpts.sourceKind || (facts.metadata && facts.metadata.sourceKind) || 'advance-cache'));

    const fontBytesOpt = mergedOpts.fontBytes || mergedOpts.sfntBytes || null;
    const fontBytesCopy = fontBytesOpt && isByteSource(fontBytesOpt) ? toU8Copy(fontBytesOpt) : null;
    let contextFontHash;
    if (fontBytesCopy) {
      contextFontHash = fnv1a32(fontBytesCopy);
    } else if (mergedOpts.fontHash !== undefined && mergedOpts.fontHash !== null) {
      contextFontHash = mergedOpts.fontHash;
    } else {
      const activeFace = this._activeFace;
      const familyMatch = !mergedOpts.fontFamily || !activeFace || String(mergedOpts.fontFamily).toLowerCase() === String(activeFace.fontFamily).toLowerCase();
      if (activeFace && familyMatch) contextFontHash = activeFace.fontHash;
      else if (activeFace && !familyMatch) contextFontHash = activeFace.fontHash;
    }

    const snapshotFontHash = facts.fontHash !== undefined && facts.fontHash !== null
      ? facts.fontHash
      : (mergedOpts.snapshotFontHash !== undefined && mergedOpts.snapshotFontHash !== null ? mergedOpts.snapshotFontHash : null);
    let effectiveFontHash = snapshotFontHash !== null ? snapshotFontHash : contextFontHash;
    if (effectiveFontHash === undefined || effectiveFontHash === null) {
      this._stats.snapshotRejects += 1;
      return rejectResult(
        REJECT_REASONS.FONT_HASH_MISSING,
        `${sourceKind} does not carry fontHash and no binding fontBytes/fontHash/bound face was supplied`,
      );
    }

    if (fontBytesCopy && mergedOpts.fontHash !== undefined && mergedOpts.fontHash !== null) {
      const bytesHash = fnv1a32(fontBytesCopy);
      if (!hashValuesEqual(mergedOpts.fontHash, bytesHash)) {
        this._stats.snapshotRejects += 1;
        return rejectResult(
          REJECT_REASONS.FONT_HASH_MISMATCH,
          `expected fontHash (${String(mergedOpts.fontHash)}) does not match supplied fontBytes FNV-1a32 (${bytesHash})`,
          { fontHash: bytesHash },
          { fontHash: mergedOpts.fontHash },
          { sourceKind },
        );
      }
      contextFontHash = bytesHash;
    }

    const rfaExpectedAlgo = DEFAULT_METRIC_ALGO_VERSION;
    const metricAlgoVersion = sourceKind === 'rfa1-snapshot'
      ? String(mergedOpts.metricAlgoVersion !== undefined ? mergedOpts.metricAlgoVersion : (facts.metricAlgoVersion !== undefined ? facts.metricAlgoVersion : rfaExpectedAlgo))
      : String(mergedOpts.metricAlgoVersion !== undefined
        ? mergedOpts.metricAlgoVersion
        : (facts.metricAlgoVersion !== undefined ? facts.metricAlgoVersion : this.metricAlgoVersion));

    const faceIndex = mergedOpts.faceIndex !== undefined
      ? assertFaceIndex(mergedOpts.faceIndex)
      : (facts.faceIndex !== undefined ? Number(facts.faceIndex) : 0);
    const fontSizePx = mergedOpts.fontSizePx !== undefined
      ? assertFontSizePx(mergedOpts.fontSizePx)
      : (mergedOpts.fontSize !== undefined
        ? assertFontSizePx(mergedOpts.fontSize)
        : (facts.fontSizePx !== undefined ? assertFontSizePx(facts.fontSizePx) : this.defaultFontSizePx));
    let letterSpacingPx = mergedOpts.letterSpacingPx !== undefined || mergedOpts.letterSpacing !== undefined
      ? letterSpacingInPx(resolveLetterSpacingRaw(mergedOpts, 0), fontSizePx)
      : (facts.letterSpacingPx !== undefined ? Number(facts.letterSpacingPx) : this.defaultLetterSpacingPx);
    const fontKerning = mergedOpts.fontKerning !== undefined || mergedOpts.includeKerning !== undefined || mergedOpts.kerning !== undefined
      ? normalizeFontKerningInput(mergedOpts, this.defaultFontKerning)
      : normalizeFontKerningMode(facts.fontKerning, undefined);

    const expected = {
      fontHash: contextFontHash !== undefined ? contextFontHash : effectiveFontHash,
      faceIndex: fontBytesCopy && mergedOpts.faceIndex === undefined ? undefined : faceIndex,
      metricAlgoVersion: this.metricAlgoVersion,
      fontSizePx: this.defaultFontSizePx,
      letterSpacingPx: this.defaultLetterSpacingPx,
      fontKerning: this.defaultFontKerning,
    };

    const rejectCheck = (cond, reasonCode, message, expVal, actVal) => {
      if (!cond) return null;
      this._stats.snapshotRejects += 1;
      return rejectResult(reasonCode, message, expVal, actVal, { sourceKind });
    };

    if (snapshotFontHash !== null && contextFontHash !== undefined && contextFontHash !== null) {
      const r = rejectCheck(
        !hashValuesEqual(snapshotFontHash, contextFontHash),
        REJECT_REASONS.FONT_HASH_MISMATCH,
        `snapshot fontHash (${String(snapshotFontHash)}) does not match bound/expected fontHash (${String(contextFontHash)})`,
        { fontHash: contextFontHash },
        { fontHash: snapshotFontHash },
      );
      if (r) return r;
    } else if (snapshotFontHash === null) {
      const hasFontBytesEvidence = Boolean(fontBytesCopy);
      const hasExplicitTrust = mergedOpts.allowUnverifiedFontHash === true || mergedOpts.trustBoundFont === true || mergedOpts.verifyFontProfile === false;
      const profileEvidence = facts.fontProfileHash && mergedOpts.fontProfileHash && facts.fontProfileHash === mergedOpts.fontProfileHash;
      if (!hasFontBytesEvidence && !hasExplicitTrust && !profileEvidence) {
        this._stats.snapshotRejects += 1;
        return rejectResult(
          REJECT_REASONS.FONT_HASH_MISSING,
          `${sourceKind} header/metadata has no fontHash; supply snapshot fontHash in metadata, pass fontBytes alongside the snapshot, or explicitly set allowUnverifiedFontHash:true`,
          { fontHash: contextFontHash, provenance: 'metadata.fontHash | fontBytes | allowUnverifiedFontHash' },
          { fontHash: null },
          { sourceKind },
        );
      }
    }

    if (fontBytesCopy) {
      const sfntFp = computeFontFingerprint(fontBytesCopy, faceIndex);
      const r = rejectCheck(
        !hashValuesEqual(effectiveFontHash, sfntFp.fontHash),
        REJECT_REASONS.FONT_HASH_MISMATCH,
        `snapshot fontHash (${String(effectiveFontHash)}) does not match FNV-1a32 of supplied fontBytes (${sfntFp.fontHash})`,
        { fontHash: sfntFp.fontHash },
        { fontHash: effectiveFontHash },
      );
      if (r) return r;
      effectiveFontHash = sfntFp.fontHash;
    }

    if (facts.faceIndex !== undefined && facts.faceIndex !== null && Number.isFinite(Number(facts.faceIndex))) {
      const r = rejectCheck(
        Number(facts.faceIndex) !== faceIndex,
        REJECT_REASONS.FACE_INDEX_MISMATCH,
        `snapshot faceIndex ${facts.faceIndex} != requested ${faceIndex}`,
        { faceIndex },
        { faceIndex: Number(facts.faceIndex) },
      );
      if (r) return r;
    } else if (sourceKind === 'fbm1-snapshot' && mergedOpts.faceIndex === undefined && mergedOpts.requireExplicitFaceIndex === true) {
      this._stats.snapshotRejects += 1;
      return rejectResult(REJECT_REASONS.FACE_INDEX_MISMATCH, 'fbm1 snapshot does not record faceIndex');
    }

    const rAlgo = rejectCheck(
      metricAlgoVersion !== this.metricAlgoVersion,
      REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH,
      `snapshot metricAlgoVersion "${metricAlgoVersion}" != authority metricAlgoVersion "${this.metricAlgoVersion}"`,
      { metricAlgoVersion: this.metricAlgoVersion },
      { metricAlgoVersion },
    );
    if (rAlgo) return rAlgo;

    const allowLsOverride = mergedOpts.allowLetterSpacingOverride === true || mergedOpts.letterSpacingMode === 'runtime-step';
    if (sourceKind === 'fbm1-snapshot') {
      const declaredLs = facts.declaredLetterSpacingPx !== undefined ? facts.declaredLetterSpacingPx : 0;
      const effectiveLs = mergedOpts.letterSpacingPx !== undefined || mergedOpts.letterSpacing !== undefined
        ? letterSpacingPx
        : declaredLs;
      letterSpacingPx = effectiveLs;
      if (!allowLsOverride && Math.abs(effectiveLs - declaredLs) > 1e-6) {
        this._stats.snapshotRejects += 1;
        return rejectResult(
          REJECT_REASONS.LETTER_SPACING_MISMATCH,
          `fbm1 letterSpacing basis (${declaredLs}px, letterSpacingCss="${facts.letterSpacingCss || '0px'}") != binding letterSpacingPx ${effectiveLs}px`,
          { letterSpacingPx: declaredLs },
          { letterSpacingPx: effectiveLs },
          { sourceKind },
        );
      }
      if (!allowLsOverride) {
        letterSpacingPx = 0;
      }
    } else {
      const bakedLs = facts.letterSpacingPx !== undefined ? Number(facts.letterSpacingPx) : 0;
      const explicitLs = mergedOpts.letterSpacingPx !== undefined || mergedOpts.letterSpacing !== undefined
        ? letterSpacingPx
        : bakedLs;
      if (!allowLsOverride && Math.abs(explicitLs - bakedLs) > 1e-6) {
        this._stats.snapshotRejects += 1;
        return rejectResult(
          REJECT_REASONS.LETTER_SPACING_MISMATCH,
          `snapshot letterSpacingPx ${bakedLs} != binding letterSpacingPx ${explicitLs} (pass allowLetterSpacingOverride:true to add runtime letterSpacing on top of base advance)`,
          { letterSpacingPx: bakedLs },
          { letterSpacingPx: explicitLs },
          { sourceKind },
        );
      }
      letterSpacingPx = explicitLs;
    }

    const rSize = rejectCheck(
      facts.fontSizePx !== undefined && facts.fontSizePx !== null && Math.abs(Number(facts.fontSizePx) - fontSizePx) > 1e-4,
      REJECT_REASONS.FONT_SIZE_MISMATCH,
      `snapshot fontSizePx ${facts.fontSizePx} != binding fontSizePx ${fontSizePx}`,
      { fontSizePx },
      { fontSizePx: facts.fontSizePx },
    );
    if (rSize) return rSize;

    if (this.requireFontKerningMatch) {
      const snapKern = normalizeFontKerningMode(facts.fontKerning, undefined);
      if (snapKern === 'none' && kerningEnabledFromMode(fontKerning)) {
        this._stats.snapshotRejects += 1;
        return rejectResult(
          REJECT_REASONS.FONT_KERNING_MISMATCH,
          `snapshot baked with fontKerning 'none' (no kerning pairs) cannot serve fontKerning "${fontKerning}"`,
          { fontKerning: 'none' },
          { fontKerning },
        );
      }
      if (facts.hasKerning === false && kerningEnabledFromMode(fontKerning) && mergedOpts.strictFontKerning === true) {
        this._stats.snapshotRejects += 1;
        return rejectResult(
          REJECT_REASONS.FONT_KERNING_MISMATCH,
          `snapshot has no kern pairs but fontKerning "${fontKerning}" requested`,
          { fontKerning },
          { fontKerning: 'none' },
        );
      }
    }

    const environmentTag = facts.environmentTag !== undefined && facts.environmentTag !== null ? String(facts.environmentTag) : '';
    const expectedEnvTag = mergedOpts.expectedEnvironmentTag !== undefined
      ? String(mergedOpts.expectedEnvironmentTag)
      : (this.options.environmentTag || '');
    if (this.strictEnvironmentTag && environmentTag && expectedEnvTag && environmentTag !== expectedEnvTag) {
      this._stats.snapshotRejects += 1;
      return rejectResult(
        REJECT_REASONS.ENVIRONMENT_TAG_MISMATCH,
        `snapshot environmentTag "${environmentTag}" != expected environmentTag "${expectedEnvTag}"`,
        { environmentTag: expectedEnvTag },
        { environmentTag },
      );
    }

    if (this.requireContextStable && (sourceKind === 'fbm1-snapshot' || sourceKind === 'advance-cache') && facts.contextStable !== true) {
      if (mergedOpts.requireContextStable !== false) {
        this._stats.snapshotRejects += 1;
        return rejectResult(
          REJECT_REASONS.CONTEXT_UNSTABLE,
          `${sourceKind} lacks verified context-stability screening metadata (excluded unstable code points)`,
          { contextStable: true },
          { contextStable: false, screeningRule: facts.screeningRule },
        );
      }
    }

    if (facts.fontProfileHash && mergedOpts.fontProfileHash && facts.fontProfileHash !== mergedOpts.fontProfileHash) {
      this._stats.snapshotRejects += 1;
      return rejectResult(
        REJECT_REASONS.FONT_PROFILE_HASH_MISMATCH,
        `snapshot fontProfileHash ${facts.fontProfileHash} != expected ${mergedOpts.fontProfileHash}`,
        { fontProfileHash: mergedOpts.fontProfileHash },
        { fontProfileHash: facts.fontProfileHash },
      );
    }

    let fontKeyId = mergedOpts.fontKeyId !== undefined
      ? mergedOpts.fontKeyId
      : (facts.fontKeyId !== undefined && facts.fontKeyId !== null && sourceKind !== 'fbm1-snapshot' ? facts.fontKeyId : undefined);
    let fontKey = mergedOpts.fontKey !== undefined
      ? mergedOpts.fontKey
      : (facts.fontFamily ? String(facts.fontFamily).split(',')[0].replace(/^['"]|['"]$/g, '').trim().toLowerCase() : undefined);

    const faceMatch = this._findMatchingFace(effectiveFontHash, faceIndex);
    if (faceMatch) {
      if (fontKeyId === undefined) fontKeyId = faceMatch.fontKeyId;
      if (!fontKey) fontKey = faceMatch.fontKey;
    }
    if (fontKeyId === undefined) fontKeyId = this._allocateFontKeyId(undefined, `snapshot-face:${effectiveFontHash}:${faceIndex}`);
    if (!fontKey) fontKey = `font-${String(effectiveFontHash)}-face${faceIndex}`;

    const snapshotId = `snap-${++this._snapshotSeq}`;
    const fontFingerprint = fontBytesCopy
      ? computeFontFingerprint(fontBytesCopy, faceIndex).digest
      : (faceMatch ? faceMatch.fingerprint.digest : `fnv:${Number(effectiveFontHash) >>> 0}:unverified-bytes`);

    const resolvedSourceKind = sourceKind === 'advance-cache'
      ? (mergedOpts.sourceKind === 'fbm1-snapshot' ? 'fbm1-snapshot' : 'rfa1-snapshot')
      : sourceKind;
    const authorityId = Object.freeze({
      sourceKind: resolvedSourceKind,
      fontHash: effectiveFontHash,
      faceIndex,
      metricAlgoVersion,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
    });

    const self = this;
    const bindingKey = `snapshot|${effectiveFontHash}|${faceIndex}|${norm.kind}|${fontKeyId}|${metricAlgoVersion}|${fontSizePx}|${letterSpacingPx}|${fontKerning}|${snapshotId}`;
    const prebakedVerified = sourceKind === 'rfa1-snapshot' ? true : facts.prebakedVerified === true;

    const binding = {
      bindingKey,
      snapshotId,
      snapshot: norm.table,
      normalizedSnapshot: norm,
      authorityId,
      sourceKind: authorityId.sourceKind,
      fontKey: String(fontKey),
      fontKeyId,
      fontHash: effectiveFontHash,
      faceIndex,
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      environmentTag,
      fontProfileHash: facts.fontProfileHash || null,
      lineHeight: mergedOpts.lineHeight !== undefined ? Number(mergedOpts.lineHeight) : Number(facts.metrics.normalLineHeight || facts.metrics.lineHeight || facts.metrics.lineHeightPx || fontSizePx * 1.2),
      fontMetrics: normalizeBindingVerticalMetrics(facts.metrics, fontSizePx, mergedOpts.lineHeight),
      unitsPerEm: facts.unitsPerEm || 0,
      hasLiga: Boolean(mergedOpts.hasLiga || (facts.metadata && facts.metadata.hasLiga)),
      epoch: this._generation,
      generation: this._generation,
      advancesIncludeLetterSpacing: Boolean(facts.advancesIncludeLetterSpacing),
      hasKerning: Boolean(facts.hasKerning && kerningEnabledFromMode(fontKerning)),
      contextStable: facts.contextStable !== false,
      glyphSource: mergedOpts.glyphProvider || mergedOpts.glyphTable || mergedOpts.atlas || null,
      defaultMissingGlyphPolicy: mergedOpts.missingGlyphPolicy || (sourceKind === 'rfa1-snapshot' ? 'glyph0' : 'strict'),
      retired: false,
      glyph0AdvancePx: norm.table.glyph0AdvancePx,
      stats: { baseAdvanceComputes: 0, kernComputes: 0 },
      advanceCache: null,
      advanceProvider: null,
    };

    const baseCompute = (cp) => {
      if (binding.retired) return undefined;
      binding.stats.baseAdvanceComputes += 1;
      const v = norm.baseAdvanceOf(cp);
      if (v === undefined || v === null || !Number.isFinite(v)) {
        if (binding.defaultMissingGlyphPolicy === 'glyph0' && Number.isFinite(binding.glyph0AdvancePx)) return Math.fround(binding.glyph0AdvancePx);
        return undefined;
      }
      return Math.fround(v);
    };
    const kernCompute = (left, right) => {
      if (binding.retired || !kerningEnabledFromMode(binding.fontKerning)) return 0;
      binding.stats.kernComputes += 1;
      const v = norm.kernOf(left, right);
      return Number.isFinite(v) ? Math.fround(v) : 0;
    };

    const cache = mergedOpts.advanceCache || createAdvanceCache({
      fontKeyId: binding.fontKeyId,
      generation: makeGenerationView(self, binding),
      advanceResolver: (_fk, cp) => baseCompute(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => kernCompute(l, r),
    });
    tagAuthorityCache(cache, binding);
    binding.advanceCache = cache;
    binding.getBaseAdvance = (cp) => {
      if (binding.retired) return undefined;
      const c = normalizeCodePoint(cp);
      if (c < 0) return undefined;
      self._syncControllerState();
      if (binding.retired) return undefined;
      return cache.resolveBaseAdvance(binding.fontKeyId, c);
    };
    binding.getKern = (l, r) => {
      if (binding.retired) return 0;
      const left = normalizeCodePoint(l);
      const right = normalizeCodePoint(r);
      if (left < 0 || right < 0 || !kerningEnabledFromMode(binding.fontKerning)) return 0;
      self._syncControllerState();
      if (binding.retired) return 0;
      return cache.getKerning(binding.fontKeyId, left, right);
    };

    const provider = this._buildAdvanceProviderForBinding(binding);
    binding.provider = provider;
    binding.advanceProvider = provider;
    binding.advanceResolver = provider;

    this._bindings.set(bindingKey, binding);
    if (!this._bindingsByFontKeyId.has(fontKeyId)) this._bindingsByFontKeyId.set(fontKeyId, []);
    const listByFk = this._bindingsByFontKeyId.get(fontKeyId);
    if (!listByFk.includes(binding)) listByFk.push(binding);
    this._snapshots.set(snapshotId, binding);

    if (mergedOpts.makeActive !== false || !this._activeBinding) this._activeBinding = binding;

    return {
      ok: true,
      bound: true,
      rejected: false,
      snapshotId,
      authorityId: binding.authorityId,
      fontHash: binding.fontHash,
      fontHashHex: binding.authorityId.fontHashHex,
      fontFingerprint,
      faceIndex: binding.faceIndex,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      fontKerning: binding.fontKerning,
      metricAlgoVersion: binding.metricAlgoVersion,
      fontKey: binding.fontKey,
      fontKeyId: binding.fontKeyId,
      generation: this._generation,
      fontGeneration: this._generation,
      metricsRev: this._controller.metricsRev,
      advanceCache: binding.advanceCache,
      advanceProvider: binding.provider,
      binding,
      contextStable: binding.contextStable,
    };
  }

  _findMatchingFace(fontHash, faceIndex) {
    for (const face of this._faces.values()) {
      if (face.fontHash === (Number(fontHash) >>> 0) && face.faceIndex === faceIndex) return face;
    }
    return null;
  }

  createBinding(options = {}) {
    if (options.fontBytes || options.shaper) return this.bindFontFace(options.fontBytes || options.shaper, options);
    if (options.snapshot || options.bytes) return this.registerSnapshot(options.snapshot || options.bytes, options);
    const face = options.fontKeyId !== undefined
      ? this._facesByFontKeyId.get(options.fontKeyId)
      : (options.fontKey !== undefined ? this._facesByKey.get(String(options.fontKey)) : this._activeFace);
    if (!face) return null;
    return this._resolveOrCreateFaceBinding(face, options);
  }

  _resolveOrCreateFaceBinding(face, specInput = {}) {
    const fontSizePx = assertFontSizePx(
      specInput.fontSizePx !== undefined ? specInput.fontSizePx : (specInput.fontSize !== undefined ? specInput.fontSize : face.fontMetrics.fontSizePx || this.defaultFontSizePx),
    );
    const lsRaw = resolveLetterSpacingRaw(specInput, this.defaultLetterSpacingPx);
    const letterSpacingPx = letterSpacingInPx(lsRaw, fontSizePx);
    const fontKerning = normalizeFontKerningInput(specInput, this.defaultFontKerning);
    const metricAlgoVersion = specInput.metricAlgoVersion !== undefined ? String(specInput.metricAlgoVersion) : this.metricAlgoVersion;
    if (metricAlgoVersion !== this.metricAlgoVersion) {
      return { ok: false, reasonCode: REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH, fontSizePx, letterSpacingPx, fontKerning, metricAlgoVersion };
    }
    return this._createBindingForFace(face, {
      fontSizePx,
      letterSpacingPx,
      fontKerning,
      metricAlgoVersion,
      lineHeight: specInput.lineHeight,
      glyphProvider: specInput.glyphProvider || specInput.glyphTable || specInput.atlas || null,
      makeActive: false,
    });
  }

  _resolveBindingForRequest(fontSpec = {}, options = {}) {
    this._syncControllerState();
    const spec = fontSpec && typeof fontSpec === 'object' ? fontSpec : {};
    const opts = options && typeof options === 'object' ? options : {};

    if (opts.binding && typeof opts.binding.getBaseAdvance === 'function' && !opts.binding.retired) return { binding: opts.binding };

    if (spec.fontKeyId !== undefined || opts.fontKeyId !== undefined) {
      const fk = spec.fontKeyId !== undefined ? spec.fontKeyId : opts.fontKeyId;
      if (opts.fontSpecMustMatch !== false) {
        const candidates = this._bindingsByFontKeyId.get(fk);
        if (candidates && candidates.length > 0) {
          const match = this._pickMatchingBinding(candidates, spec, opts, fk);
          if (match) return { binding: match };
        }
      }
      const face = this._facesByFontKeyId.get(fk);
      if (face) {
        const latestForFont = (this._activeFace && this._activeFace.fontKeyId === face.fontKeyId) ? this._activeFace : face;
        const b = this._resolveOrCreateFaceBinding(latestForFont, { ...spec, fontKeyId: latestForFont.fontKeyId });
        if (b && b.authorityId) return { binding: b };
        return { error: b || { reasonCode: 'BINDING_FAILED' } };
      }
      if (opts.strictFontKey !== false && !this._activeBinding) {
        return { error: { reasonCode: REJECT_REASONS.FONT_NOT_BOUND } };
      }
    }

    if (spec.fontKey !== undefined || spec.fontFamily !== undefined) {
      const key = String(spec.fontKey !== undefined ? spec.fontKey : spec.fontFamily).split(',')[0].replace(/^['"]|['"]$/g, '').trim();
      const face = this._facesByKey.get(key) || this._facesByKey.get(key.toLowerCase());
      if (face) {
        const b = this._resolveOrCreateFaceBinding(face, { ...spec, fontKeyId: face.fontKeyId });
        if (b && b.authorityId) return { binding: b };
        return { error: b || { reasonCode: 'BINDING_FAILED' } };
      }
      if (this._activeBinding) {
        const b = this._activeBinding;
        if (opts.strictFontKey === true && spec.fontKey !== undefined) {
          return { error: { reasonCode: 'FONT_NOT_BOUND', fontKey: spec.fontKey } };
        }
      }
    }

    if (!this._activeBinding || this._activeBinding.retired) {
      return { error: { reasonCode: REJECT_REASONS.FONT_NOT_BOUND } };
    }

    const active = this._activeBinding;
    if (
      spec.fontSizePx === undefined
      && spec.fontSize === undefined
      && spec.letterSpacingPx === undefined
      && spec.letterSpacing === undefined
      && spec.fontKerning === undefined
      && spec.includeKerning === undefined
    ) {
      return { binding: active };
    }

    if (active.face) {
      const b = this._resolveOrCreateFaceBinding(active.face, {
        fontSizePx: spec.fontSizePx !== undefined ? spec.fontSizePx : spec.fontSize,
        letterSpacing: resolveLetterSpacingRaw(spec, active.letterSpacingPx),
        fontKerning: spec.fontKerning !== undefined ? spec.fontKerning : (spec.includeKerning !== undefined ? (spec.includeKerning ? 'normal' : 'none') : active.fontKerning),
        lineHeight: spec.lineHeight !== undefined ? spec.lineHeight : active.lineHeight,
        glyphProvider: spec.glyphProvider,
      });
      if (b && b.authorityId) return { binding: b };
      return { error: b || { reasonCode: 'BINDING_FAILED' } };
    }

    const sizeMatch = spec.fontSizePx === undefined || Math.abs(Number(spec.fontSizePx) - active.fontSizePx) < 1e-4;
    const lsMatch = spec.letterSpacingPx === undefined || Math.abs(Number(spec.letterSpacingPx) - active.letterSpacingPx) < 1e-6;
    if (!sizeMatch || !lsMatch) {
      return {
        error: {
          reasonCode: !sizeMatch ? REJECT_REASONS.FONT_SIZE_MISMATCH : REJECT_REASONS.LETTER_SPACING_MISMATCH,
          binding: active,
        },
      };
    }
    return { binding: active };
  }

  _pickMatchingBinding(candidates, spec, opts, fontKeyId) {
    const active = this._activeBinding;
    let best = null;
    let bestScore = -1;
    for (const b of candidates) {
      if (b.retired) continue;
      let score = b === active ? 10 : 0;
      if (spec.fontSizePx !== undefined && Math.abs(Number(spec.fontSizePx) - b.fontSizePx) < 1e-4) score += 4;
      else if (spec.fontSizePx !== undefined) score -= 10;
      if (spec.letterSpacingPx !== undefined && Math.abs(Number(spec.letterSpacingPx) - b.letterSpacingPx) < 1e-6) score += 2;
      else if (spec.letterSpacingPx !== undefined) score -= 5;
      if (spec.metricAlgoVersion !== undefined && spec.metricAlgoVersion !== b.metricAlgoVersion) continue;
      if (score > bestScore) {
        bestScore = score;
        best = b;
      }
    }
    if (!best) return null;
    if (spec.fontSizePx !== undefined && Math.abs(Number(spec.fontSizePx) - best.fontSizePx) >= 1e-4) return null;
    if (spec.letterSpacingPx !== undefined && Math.abs(Number(spec.letterSpacingPx) - best.letterSpacingPx) >= 1e-6) return null;
    return best;
  }

  get authorityDescriptor() {
    return this.authorityId;
  }

  getAdvance(codePoint, fontSpec = {}) {
    const { binding, error } = this._resolveBindingForRequest(fontSpec, { fontSpecMustMatch: false });
    if (!binding) return undefined;
    return binding.getBaseAdvance(codePoint);
  }

  resolveBaseAdvance(fontKeyId, codePoint) {
    if (codePoint === undefined) {
      return this.getAdvance(fontKeyId, {});
    }
    return this.getBaseAdvanceFor(fontKeyId, codePoint);
  }

  getBaseAdvanceFor(fontKeyId, codePoint) {
    const { binding, error } = this._resolveBindingForRequest({ fontKeyId }, { fontSpecMustMatch: false });
    if (!binding) return undefined;
    return binding.getBaseAdvance(codePoint);
  }

  getCharAdvance(fontKeyId, codePoint) {
    return this.getBaseAdvanceFor(fontKeyId, codePoint);
  }

  getKerning(a, b, c) {
    const left = c !== undefined ? b : a;
    const right = c !== undefined ? c : b;
    const fontKeyId = c !== undefined ? a : (this._activeBinding ? this._activeBinding.fontKeyId : 0);
    return this.getKerningFor(fontKeyId, left, right);
  }

  getKerningFor(fontKeyId, left, right) {
    const { binding } = this._resolveBindingForRequest({ fontKeyId }, { fontSpecMustMatch: false });
    if (!binding) return 0;
    return binding.getKern(left, right);
  }

  get hasKerning() {
    return this._activeBinding ? kerningEnabledFromMode(this._activeBinding.fontKerning) : false;
  }

  createAdvanceCache(options = {}) {
    const { binding } = this._resolveBindingForRequest(options.fontSpec || options, options);
    if (!binding) throw new Error('createAdvanceCache: no bound font authority source');
    return createAdvanceCache({
      fontKeyId: binding.fontKeyId,
      generation: makeGenerationView(this, binding),
      advanceResolver: (_fk, cp) => binding.getBaseAdvance(cp),
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: (_fk, l, r) => binding.getKern(l, r),
      ...options,
      advanceTable: null,
      generation: makeGenerationView(this, binding),
    });
  }

  toPenRunSpec(text, options = {}) {
    const { binding, error } = this._resolveBindingForRequest(options.fontSpec || options, options);
    if (!binding) {
      return {
        text: text == null ? '' : String(text),
        advancesRef: null,
        fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : 0,
        fontGenerationMismatch: true,
        needsLayout: true,
      };
    }
    const ref = binding.provider.advancesRef;
    return {
      text: text == null ? '' : String(text),
      fontKeyId: binding.fontKeyId,
      advancesRef: ref,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: ref.kerningResolver,
      letterSpacing: binding.letterSpacingPx,
      advancesIncludeLetterSpacing: false,
      metricsRev: this._controller.metricsRev,
      epoch: this._generation,
      fontGeneration: this._generation,
      fontProfileHash: binding.fontProfileHash || undefined,
      prebakedVerified: true,
    };
  }

  penRun(textOrSpec, maybeFontSpec = {}, maybeOptions = {}) {
    if (textOrSpec && typeof textOrSpec === 'object' && typeof textOrSpec !== 'string') {
      const spec = { ...textOrSpec };
      const fontSpec = spec.fontSpec || spec;
      const { binding, error } = this._resolveBindingForRequest(fontSpec, { ...spec, fontSpecMustMatch: false });
      const text = spec.text == null ? '' : String(spec.text);
      if (!binding) {
        return penRun({
          text,
          advancesRef: null,
          fontKeyId: spec.fontKeyId !== undefined ? spec.fontKeyId : 0,
          fontGenerationMismatch: true,
          whiteSpace: spec.whiteSpace || 'nowrap',
          ...spec,
          text,
          advancesRef: null,
        });
      }
      return this._runPenForBinding(binding, text, spec);
    }

    const text = textOrSpec == null ? '' : String(textOrSpec);
    const fontSpec = maybeFontSpec && typeof maybeFontSpec === 'object' ? maybeFontSpec : {};
    const { binding, error } = this._resolveBindingForRequest(fontSpec, { ...maybeOptions, fontSpecMustMatch: false });
    if (!binding) {
      return penRun({
        ...fontSpec,
        ...maybeOptions,
        text,
        advancesRef: null,
        fontGenerationMismatch: true,
      });
    }
    return this._runPenForBinding(binding, text, { ...fontSpec, ...maybeOptions });
  }

  _runPenForBinding(binding, text, extra = {}) {
    const ref = binding.provider.advancesRef;
    const spec = {
      text: text == null ? '' : String(text),
      fontKeyId: binding.fontKeyId,
      advancesRef: ref,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: ref.kerningResolver,
      letterSpacing: binding.letterSpacingPx,
      advancesIncludeLetterSpacing: false,
      lineHeight: extra.lineHeight !== undefined ? Number(extra.lineHeight) : Number(binding.lineHeight || binding.fontSizePx * 1.2),
      ascent: extra.ascent !== undefined ? extra.ascent : binding.fontMetrics.ascent,
      baselineY: extra.baselineY !== undefined ? extra.baselineY : binding.fontMetrics.ascent,
      x: extra.x !== undefined ? extra.x : 0,
      textAlign: extra.textAlign || 'left',
      whiteSpace: extra.whiteSpace || 'nowrap',
      intrinsicWidthIsolation: extra.intrinsicWidthIsolation !== undefined ? extra.intrinsicWidthIsolation : true,
      direction: extra.direction,
      metricsRev: this._controller.metricsRev,
      epoch: this._generation,
      fontGeneration: this._generation,
      fontProfileHash: binding.fontProfileHash || undefined,
      prebakedVerified: true,
      fontGenerationMismatch: false,
      metricsRevMismatch: false,
      fontProfileMismatch: false,
      out: extra.out,
      fixedWidth: extra.fixedWidth,
      availWidth: extra.availWidth,
      hasFirstLine: extra.hasFirstLine,
    };
    return penRun(spec);
  }

  measureSlotText(slotSpec, text, deps = {}) {
    const slot = slotSpec && typeof slotSpec === 'object' ? slotSpec : {};
    const value = text !== undefined ? text : (slot.text != null ? slot.text : '');
    const fontSpec = slot.fontSpec || slot;
    const { binding } = this._resolveBindingForRequest(fontSpec, { fontSpecMustMatch: false });
    const slotForM26 = {
      ...slot,
      fontKeyId: binding ? binding.fontKeyId : (slot.fontKeyId !== undefined ? slot.fontKeyId : 0),
      advancesRef: binding ? binding.provider.advancesRef : null,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: binding ? binding.provider.advancesRef.kerningResolver : undefined,
      letterSpacing: slot.letterSpacing !== undefined ? slot.letterSpacing : (binding ? binding.letterSpacingPx : 0),
      advancesIncludeLetterSpacing: false,
      fontGeneration: this._generation,
      epoch: this._generation,
      metricsRev: this._controller.metricsRev,
      fontProfileHash: binding && binding.fontProfileHash ? binding.fontProfileHash : this._controller.fontProfileHash,
      usesStaticPrebaked: binding ? binding.sourceKind !== 'rust-font-shaper' : false,
    };
    const mergedDeps = {
      ...deps,
      epoch: this._generation,
      metricsRev: this._controller.metricsRev,
      fontProfileHash: slotForM26.fontProfileHash,
    };
    return measureSlotText(slotForM26, value, mergedDeps);
  }

  createTextAdvanceProvider(slotSpecOrResolver = {}, deps = {}) {
    return createTextAdvanceProvider(slotSpecOrResolver, { ...deps, generation: this._controller, epoch: this._generation, metricsRev: this._controller.metricsRev });
  }

  routeFor(text, fontSpec = {}, options = {}) {
    this._stats.routeDecisions += 1;
    const { binding } = this._resolveBindingForRequest(fontSpec, { fontSpecMustMatch: false });
    const opts = { ...options };
    if (binding) {
      if (opts.hasLiga === undefined) opts.hasLiga = binding.hasLiga;
      if (opts.knowsKernPair === undefined) {
        opts.knowsKernPair = (l, r) => binding.getKern(l, r) !== 0;
      }
    }
    const spec = { ...fontSpec };
    if (binding) {
      if (spec.fontSizePx === undefined && spec.fontSize === undefined) spec.fontSizePx = binding.fontSizePx;
      if (spec.fontKerning === undefined && spec.includeKerning === undefined) spec.fontKerning = binding.fontKerning;
    }
    const decision = resolveShapingRoute(text, spec, opts);
    if (decision.route === L1_ROUTE) this._stats.l1RouteCount += 1;
    else this._stats.fallbackRouteCount += 1;
    return decision;
  }

  classifyShaping(text, fontSpec = {}, options = {}) {
    return this.routeFor(text, fontSpec, options);
  }

  needsAdvancedShaping(text, fontSpec = {}, options = {}) {
    return this.routeFor(text, fontSpec, options).needsAdvancedShaping;
  }

  buildTextBundle(text, fontSpec = {}, options = {}) {
    const value = text == null ? '' : String(text);
    const { binding, error } = this._resolveBindingForRequest(fontSpec, { fontSpecMustMatch: false });
    if (!binding) {
      if (options.strict === false) return null;
      throw new Error(`FontMetricsAuthority.buildTextBundle: ${error ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND}`);
    }

    const pen = this._runPenForBinding(binding, value, {
      ...fontSpec,
      ...options,
      whiteSpace: (fontSpec && fontSpec.whiteSpace) || (options && options.whiteSpace) || 'nowrap',
      textAlign: 'left',
      x: 0,
    });

    const n = pen.count;
    const steps = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const nextKern = i + 1 < n ? binding.getKern(pen.codePoints[i], pen.codePoints[i + 1]) : 0;
      const base = binding.getBaseAdvance(pen.codePoints[i]) || 0;
      steps[i] = Math.fround(Math.fround(Math.fround(base) + Math.fround(binding.letterSpacingPx)) + Math.fround(nextKern));
    }

    const lineHeightPx = Math.fround(Number(options.lineHeight !== undefined ? options.lineHeight : (fontSpec.lineHeight !== undefined ? fontSpec.lineHeight : (binding.lineHeight || binding.fontSizePx * 1.2))));
    const fmBase = binding.fontMetrics || { ascent: binding.fontSizePx * 0.8, descent: binding.fontSizePx * 0.2, normalLineHeight: binding.fontSizePx * 1.2 };
    const normalLineHeight = Math.fround(fmBase.normalLineHeight || lineHeightPx);
    const ascent = Math.fround(fmBase.ascent || binding.fontSizePx * 0.8);
    const descent = Math.fround(fmBase.descent !== undefined ? fmBase.descent : binding.fontSizePx * 0.2);
    const lineBoxHeight = Math.fround(lineHeightPx);
    const halfLeading = (lineBoxHeight - normalLineHeight) / 2;
    const lineAscent = Math.fround(halfLeading + ascent);
    const metricsRev = this._controller.metricsRev;
    const fontMetrics = {
      ascent,
      descent,
      strutAscent: ascent,
      normalLineHeight,
      lineAscent,
      lineBoxHeight,
      primaryNormalLineHeight: lineBoxHeight,
      primaryLineAscent: lineAscent,
    };
    const width = pen.width;
    const inlineEntry = {
      kind: 'text',
      width,
      ascent,
      descent,
      normalLineHeight,
      trimWidth: width,
      strutAscent: ascent,
      text: value,
      textOffset: 0,
      advances: steps,
      lineAscent,
      lineBoxHeight,
      advanceOnly: false,
      naturalLineHeight: normalLineHeight,
      firstLine: null,
    };
    const bundle = {
      text: value,
      inline: options.includeInline === false ? null : [inlineEntry],
      textMetrics: {
        width,
        ascent,
        descent,
        normalLineHeight,
        xHeight: Math.fround(ascent * 0.5),
        strutAscent: ascent,
        lineAscent,
        lineBoxHeight,
      },
      fontMetrics,
      advances: steps,
      width,
      naturalWidth: width,
      metricsRev,
      fontKey: binding.fontKey,
      fontKeyId: binding.fontKeyId,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      fontHash: binding.fontHash,
      fontProfileHash: binding.fontProfileHash || undefined,
      fontGeneration: this._generation,
      epoch: this._generation,
      authorityId: binding.authorityId,
      penX: Array.from(pen.x),
    };

    if (options.validate !== false) {
      normalizeTextBundle(bundle);
      encodeTextBundle(bundle);
    }
    return bundle;
  }

  buildPenInstancePlan(text, fontSpec = {}, options = {}) {
    this._stats.penPlanCalls += 1;
    const value = text == null ? '' : String(text);
    const spec = fontSpec && typeof fontSpec === 'object' ? fontSpec : {};
    const opts = options && typeof options === 'object' ? options : {};

    const routeDecision = opts.skipRouteCheck === true
      ? { route: L1_ROUTE, reasonCode: 'route-check-skipped', needsAdvancedShaping: false }
      : this.routeFor(value, spec, opts);

    const { binding, error } = this._resolveBindingForRequest(spec, { fontSpecMustMatch: false });
    const fontHash = binding ? binding.fontHash : undefined;
    const fontKeyId = binding ? binding.fontKeyId : (spec.fontKeyId !== undefined ? spec.fontKeyId : 0);
    const authorityId = binding ? binding.authorityId : null;
    const tolerancePx = Number.isFinite(opts.tolerancePx) ? opts.tolerancePx : this.defaultTolerancePx;

    if (!binding) {
      return {
        ok: false,
        coherent: false,
        reasonCode: error ? error.reasonCode : REJECT_REASONS.FONT_NOT_BOUND,
        route: routeDecision.route,
        routeDecision,
        needsAdvancedShaping: routeDecision.needsAdvancedShaping,
        maxAdvanceDeltaPx: Infinity,
        fontKeyId,
        fontHash,
        authorityId,
        advances: [],
        penX: [],
        penRunX: [],
        texInstanceX: [],
        texRectX: [],
        instanceX: [],
      };
    }

    const canEmitDirectL1 = routeDecision.route === L1_ROUTE || opts.allowNonL1PenPlan === true;
    if (!canEmitDirectL1 && opts.strictRoute === true) {
      return {
        ok: false,
        coherent: false,
        rejected: true,
        reasonCode: 'NEEDS_ADVANCED_SHAPING',
        route: routeDecision.route,
        routeDecision,
        needsAdvancedShaping: true,
        maxAdvanceDeltaPx: Infinity,
        fontKeyId: binding.fontKeyId,
        fontHash: binding.fontHash,
        authorityId: binding.authorityId,
        advances: [],
        penX: [],
        texInstanceX: [],
        texRectX: [],
      };
    }

    const xBox = Number(opts.x !== undefined ? opts.x : (spec.x !== undefined ? spec.x : 0)) || 0;
    const fontSizePx = binding.fontSizePx;
    const lineHeightPx = Number(opts.lineHeightPx !== undefined ? opts.lineHeightPx : (spec.lineHeightPx !== undefined ? spec.lineHeightPx : (spec.lineHeight !== undefined ? spec.lineHeight : (binding.lineHeight || fontSizePx * 1.2))));
    const baselineY = Number(opts.baselineY !== undefined ? opts.baselineY : (spec.baselineY !== undefined ? spec.baselineY : binding.fontMetrics.ascent));

    const pen = this._runPenForBinding(binding, value, {
      fontSizePx,
      letterSpacing: binding.letterSpacingPx,
      lineHeight: lineHeightPx,
      baselineY,
      x: xBox,
      textAlign: 'left',
      whiteSpace: 'nowrap',
      fixedWidth: true,
      intrinsicWidthIsolation: true,
    });

    const textBundle = this.buildTextBundle(value, {
      fontKeyId: binding.fontKeyId,
      fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      lineHeight: lineHeightPx,
    }, {
      strict: true,
      whiteSpace: 'nowrap',
      lineHeight: lineHeightPx,
    });

    const advances = Array.from(textBundle.advances);
    const n = advances.length;
    const layoutPenX = new Array(n);
    let penPos = 0;
    const originX = Math.fround(xBox);
    for (let i = 0; i < n; i += 1) {
      layoutPenX[i] = Math.fround(originX + penPos);
      penPos = Math.fround(penPos + Math.fround(advances[i]));
    }

    const penRunX = Array.from(pen.x.subarray(0, n));
    const penRunWidths = Array.from(pen.widths.subarray(0, n));
    const penRunStepOrigins = Array.from(pen.stepOrigins.subarray(0, n));
    const penRunAdvances = penRunStepOrigins;

    const glyphProvider = this._createM53GlyphProvider(binding, fontSpec, opts, pen);
    const packTarget = opts.targetF32 || new Float32Array(Math.max(64, n + 16) * TEX_FLOATS);
    const packSlotByteOffset = opts.slotByteOffsetInPool !== undefined ? Number(opts.slotByteOffsetInPool) : 0;
    const maxGlyphs = Math.max(64, n + 16, opts.maxGlyphs || 0);

    const packRunSpec = {
      text: value,
      x: xBox,
      baselineY,
      y: baselineY,
      yIsBaseline: true,
      fontKeyId: binding.fontKeyId,
      fontSizePx,
      lineHeightPx,
      letterSpacingPx: binding.letterSpacingPx,
      advancesIncludeLetterSpacing: false,
      align: 'left',
      textAlign: 'left',
    };
    const packRunResult = packTextRun(packRunSpec, glyphProvider, {
      targetF32: new Float32Array(maxGlyphs * TEX_FLOATS),
      localByteOffset: 0,
      byteOffset: 0,
      clearTail: true,
    });

    let slotPackerResult = null;
    let slotPacker = opts.slotPacker || null;
    const useSlotPacker = opts.packerMode !== 'packTextRun';
    if (useSlotPacker) {
      if (!slotPacker) {
        slotPacker = createTextSlotPacker({
          slotByteOffsetInPool: packSlotByteOffset,
          poolByteOffset: 0,
          fixedWidthPx: opts.fixedWidthPx !== undefined ? opts.fixedWidthPx : 0,
          maxGlyphs,
          target: packTarget,
          glyphProvider,
          fontKeyId: binding.fontKeyId,
          fontSizePx,
          lineHeightPx,
          letterSpacingPx: binding.letterSpacingPx,
          align: 'left',
          x: xBox,
          y: baselineY,
          yIsBaseline: true,
          baselineY,
          ascent: binding.fontMetrics.ascent,
        });
      }
      slotPackerResult = slotPacker.update(value, {
        x: xBox,
        baselineY,
        y: baselineY,
        fontKeyId: binding.fontKeyId,
      });
    }

    const packed = useSlotPacker && slotPackerResult && slotPackerResult.pack ? slotPackerResult.pack : packRunResult;

    const texInstanceX = [];
    const texRectX = [];
    const texRect = [];
    const texPenOriginX = [];
    const bearingXOffsets = [];
    for (let i = 0; i < n; i += 1) {
      const base = i * TEX_FLOATS + T_OFFSETS.RECT + T_INDEX.X0;
      const x0 = packed && packed.f32 ? packed.f32[base] : packTarget[base];
      texInstanceX.push(x0);
      texRectX.push(x0);
      texRect.push([
        packed && packed.f32 ? packed.f32[base] : packTarget[base],
        packed.f32[base + 1],
        packed.f32[base + 2],
        packed.f32[base + 3],
      ]);
      const bearingX = glyphProvider.lastBearings[i] !== undefined ? glyphProvider.lastBearings[i] : 0;
      bearingXOffsets.push(bearingX);
      texPenOriginX.push(Math.fround(x0 - bearingX));
    }

    let maxAdvanceDeltaPx = 0;
    let maxPenRunDeltaPx = 0;
    let maxRawTexDeltaPx = 0;
    let maxAdvanceStepDeltaPx = 0;
    let bearingExact = true;
    const perGlyphDelta = [];
    for (let i = 0; i < n; i += 1) {
      const dLayout = Math.abs(texPenOriginX[i] - layoutPenX[i]);
      const dPenRun = Math.abs(penRunX[i] - layoutPenX[i]);
      const dRaw = Math.abs(texInstanceX[i] - layoutPenX[i]);
      const dBearing = Math.abs(texInstanceX[i] - Math.fround(penRunX[i] + bearingXOffsets[i]));
      const dStep = Math.abs(advances[i] - penRunAdvances[i]);
      if (dBearing > 1e-4) bearingExact = false;
      if (dLayout > maxAdvanceDeltaPx) maxAdvanceDeltaPx = dLayout;
      if (dPenRun > maxPenRunDeltaPx) maxPenRunDeltaPx = dPenRun;
      if (dRaw > maxRawTexDeltaPx) maxRawTexDeltaPx = dRaw;
      if (dStep > maxAdvanceStepDeltaPx) maxAdvanceStepDeltaPx = dStep;
      perGlyphDelta.push(dLayout);
    }

    const coherent = maxAdvanceDeltaPx <= tolerancePx
      && maxPenRunDeltaPx <= tolerancePx
      && maxAdvanceStepDeltaPx <= tolerancePx
      && bearingExact;

    return {
      ok: true,
      coherent,
      withinTolerance: maxAdvanceDeltaPx <= tolerancePx,
      route: routeDecision.route,
      reasonCode: routeDecision.reasonCode,
      routeDecision,
      needsAdvancedShaping: routeDecision.needsAdvancedShaping,
      tolerancePx,
      maxAdvanceDeltaPx,
      maxPenRunDeltaPx,
      maxPenInstanceDeltaPx: maxRawTexDeltaPx,
      maxRawTexDeltaPx,
      maxBearingOffsetPx: bearingXOffsets.reduce((m, v) => Math.max(m, Math.abs(v)), 0),
      maxAdvanceStepDeltaPx,
      perGlyphDelta,
      bearingOffsetsExact: bearingExact,
      bearingXOffsets,
      advances,
      baseAdvances: advances.map((_, i) => binding.getBaseAdvance(pen.codePoints[i])),
      layoutPenX,
      penX: layoutPenX,
      penRunX,
      penRunWidths,
      penRunAdvances: penRunAdvances,
      stepOrigins: Array.from(pen.stepOrigins.subarray(0, n)),
      texInstanceX,
      texRectX,
      instanceX: texRectX,
      texPenOriginX,
      texRect,
      texInstances: packed ? packed.f32.subarray(0, n * TEX_FLOATS).slice() : packTarget.slice(0, n * TEX_FLOATS),
      texStride: TEX_STRIDE,
      texFloats: TEX_FLOATS,
      tOffsets: T_OFFSETS,
      tIndex: T_INDEX,
      textBundle,
      TextBundle: textBundle,
      pen,
      penRun: pen,
      pack: packRunResult,
      slotPackerResult,
      slotPacker,
      packRunResult,
      advanceProvider: binding.provider,
      advancesRef: binding.provider.advancesRef,
      advanceCache: binding.advanceCache,
      fontKeyId: binding.fontKeyId,
      fontHash: binding.fontHash,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
      fontKerning: binding.fontKerning,
      metricsRev: this._controller.metricsRev,
      epoch: this._generation,
      fontGeneration: this._generation,
      generation: this._generation,
      authorityId: binding.authorityId,
      width: pen.width,
      naturalWidth: pen.naturalWidth,
      count: n,
    };
  }

  _createM53GlyphProvider(binding, fontSpec, opts, pen) {
    const authority = this;
    const glyphTable = opts.glyphProvider
      || opts.glyphTable
      || opts.atlas
      || opts.glyphSource
      || fontSpec.glyphProvider
      || fontSpec.glyphTable
      || binding.glyphSource
      || null;

    const bearingXDefault = Number(opts.bearingX !== undefined ? opts.bearingX : (fontSpec.bearingX !== undefined ? fontSpec.bearingX : 0)) || 0;
    const bearingYDefaultRaw = opts.bearingY !== undefined ? opts.bearingY : (fontSpec.bearingY !== undefined ? fontSpec.bearingY : undefined);
    const glyphScale = Number(opts.glyphScale !== undefined ? opts.glyphScale : (fontSpec.glyphScale !== undefined ? fontSpec.glyphScale : 1)) || 1;
    const glyphWidthScale = Number(opts.glyphWidthScale !== undefined ? opts.glyphWidthScale : (fontSpec.glyphWidthScale !== undefined ? fontSpec.glyphWidthScale : 1)) || 1;

    const bearings = [];
    const glyphsByIndex = new Map();
    let cursor = 0;
    for (const ch of String(pen.text)) {
      const cp = ch.codePointAt(0);
      const b = readBearingX(glyphTable, binding.fontKeyId, cp, binding, bearingXDefault);
      bearings.push(b);
      cursor += 1;
    }

    const provider = {
      fontKeyId: binding.fontKeyId,
      defaultFontKeyId: binding.fontKeyId,
      advancesIncludeLetterSpacing: false,
      hasKerning: kerningEnabledFromMode(binding.fontKerning),
      lastBearings: bearings,
      resolveBaseAdvance: function resolveBaseAdvance(fontKeyId, cp) {
        if (typeof cp !== 'number') return binding.getBaseAdvance(fontKeyId);
        return binding.getBaseAdvance(cp);
      },
      getCharAdvance: function getCharAdvance(fontKeyId, cp) {
        return binding.getBaseAdvance(typeof cp === 'number' ? cp : fontKeyId);
      },
      getAdvance: function getAdvance(a, b) {
        return binding.getBaseAdvance(b !== undefined ? b : a);
      },
      getKerning: function getKerning(left, right) {
        return binding.getKern(left, right);
      },
      kern: function kern(left, right) {
        return binding.getKern(left, right);
      },
      sizeBucketOf: (sizePx) => (glyphTable && typeof glyphTable.sizeBucketOf === 'function' ? glyphTable.sizeBucketOf(sizePx) : 0),
      getGlyph: (fontKeyId, cp, sizeBucketPx) => {
        let raw = null;
        if (glyphTable) {
          if (typeof glyphTable.getGlyph === 'function') raw = glyphTable.getGlyph(fontKeyId, cp, sizeBucketPx);
          else if (typeof glyphTable.lookup === 'function') raw = glyphTable.lookup(fontKeyId, cp, sizeBucketPx);
          else if (glyphTable instanceof Map || (typeof glyphTable.get === 'function' && typeof glyphTable.has === 'function')) {
            raw = glyphTable.has(cp) ? glyphTable.get(cp) : (glyphTable.get(String.fromCodePoint(cp)) || null);
          }
        }
        const baseAdv = binding.getBaseAdvance(cp);
        if (!Number.isFinite(baseAdv)) return null;
        const bx = readBearingX(glyphTable, fontKeyId, cp, binding, bearingXDefault, raw);
        const bucket = sizeBucketPx && sizeBucketPx > 0 ? sizeBucketPx : binding.fontSizePx;
        if (raw && typeof raw === 'object') {
          return {
            ...raw,
            advance: baseAdv,
            widthPx: raw.widthPx !== undefined ? Number(raw.widthPx) : (raw.w !== undefined ? Number(raw.w) : Math.max(0, baseAdv * glyphWidthScale)),
            heightPx: raw.heightPx !== undefined ? Number(raw.heightPx) : (raw.h !== undefined ? Number(raw.h) : Math.max(1, binding.fontSizePx)),
            bearingX: bx,
            bearingY: raw.bearingY !== undefined ? raw.bearingY : (bearingYDefaultRaw !== undefined ? Number(bearingYDefaultRaw) : -Math.fround(binding.fontMetrics.ascent || bucket)),
          };
        }
        const w = Math.max(0, baseAdv * glyphWidthScale);
        const h = Math.max(1, binding.fontSizePx);
        return {
          u0: 0,
          v0: 0,
          spanU: w / 1024,
          spanV: h / 1024,
          widthPx: w,
          heightPx: h,
          bearingX: bx,
          bearingY: bearingYDefaultRaw !== undefined ? Number(bearingYDefaultRaw) : -Math.fround(binding.fontMetrics.ascent || bucket),
          advance: baseAdv,
          texWidth: 1024,
          texHeight: 1024,
          texMode: 1,
          texSubFlags: 0,
        };
      },
    };
    return provider;
  }

  createSlotPacker(options = {}) {
    const { binding } = this._resolveBindingForRequest(options.fontSpec || options, { fontSpecMustMatch: false });
    if (!binding) throw new Error('createSlotPacker: no bound font source');
    const glyphProvider = this._createM53GlyphProvider(binding, {}, options, { text: '' });
    return createTextSlotPacker({
      ...options,
      glyphProvider,
      fontKeyId: binding.fontKeyId,
      fontSizePx: binding.fontSizePx,
      letterSpacingPx: binding.letterSpacingPx,
    });
  }

  createFontShaperBridge(options = {}) {
    return createFontShaperAdvanceProvider({
      ...options,
      fontBytes: options.fontBytes || (this._activeFace && this._activeFace.fontBytes),
      shaper: options.shaper || (this._activeFace && this._activeFace.dedicatedShaper),
      fontKey: options.fontKey || (this._activeBinding && this._activeBinding.fontKey),
      fontKeyId: options.fontKeyId !== undefined ? options.fontKeyId : (this._activeBinding && this._activeBinding.fontKeyId),
      fontSizePx: options.fontSizePx !== undefined ? options.fontSizePx : (this._activeBinding ? this._activeBinding.fontSizePx : this.defaultFontSizePx),
      letterSpacing: options.letterSpacing !== undefined ? options.letterSpacing : (this._activeBinding && this._activeBinding.letterSpacingPx),
      wasmModule: options.wasmModule || this._wasmModule,
    });
  }

  validateAuthorityId(candidate, options = {}) {
    if (!candidate || typeof candidate !== 'object') {
      return { ok: false, match: false, reasonCode: REJECT_REASONS.SNAPSHOT_INVALID };
    }
    const expected = this._activeBinding ? this._activeBinding.authorityId : null;
    const target = options.authorityId || expected;
    const fields = ['sourceKind', 'faceIndex', 'metricAlgoVersion', 'fontSizePx', 'letterSpacingPx', 'fontKerning'];
    for (const field of fields) {
      if (target && candidate[field] !== undefined && target[field] !== undefined && candidate[field] !== target[field]) {
        const codeMap = {
          faceIndex: REJECT_REASONS.FACE_INDEX_MISMATCH,
          metricAlgoVersion: REJECT_REASONS.METRIC_ALGO_VERSION_MISMATCH,
          fontSizePx: REJECT_REASONS.FONT_SIZE_MISMATCH,
          letterSpacingPx: REJECT_REASONS.LETTER_SPACING_MISMATCH,
          fontKerning: REJECT_REASONS.FONT_KERNING_MISMATCH,
          sourceKind: REJECT_REASONS.SOURCE_KIND_MISMATCH,
        };
        const reasonCode = codeMap[field] || REJECT_REASONS.SOURCE_KIND_MISMATCH;
        return { ok: false, match: false, reasonCode, field };
      }
    }
    if (target && candidate.fontHash !== undefined && !hashValuesEqual(candidate.fontHash, target.fontHash)) {
      return { ok: false, match: false, reasonCode: REJECT_REASONS.FONT_HASH_MISMATCH };
    }
    if (options.checkGeneration !== false && candidate.generation !== undefined && candidate.generation !== this._generation) {
      return { ok: false, match: false, reasonCode: 'FONT_GENERATION_MISMATCH', expected: this._generation, actual: candidate.generation };
    }
    return { ok: true, match: true, reasonCode: 'ok' };
  }

  dispose() {
    this._slotPackers.clear();
    for (const binding of this._bindings.values()) {
      if (binding.advanceCache && typeof binding.advanceCache.clear === 'function') binding.advanceCache.clear();
    }
    this._bindings.clear();
    this._bindingsByFontKeyId.clear();
    this._faces.clear();
    this._facesByKey.clear();
    this._facesByFontKeyId.clear();
    this._snapshots.clear();
    this._activeBinding = null;
    this._activeFace = null;
    this._sharedShaper = null;
  }
}

function tagAuthorityCache(cache, binding) {
  if (!cache || typeof cache !== 'object') return;
  try {
    if (!cache.authorityId) cache.authorityId = binding.authorityId;
    if (cache.fontHash === undefined) cache.fontHash = binding.fontHash;
    if (cache.faceIndex === undefined) cache.faceIndex = binding.faceIndex;
    if (cache.fontSizePx === undefined) cache.fontSizePx = binding.fontSizePx;
    if (cache.letterSpacingPx === undefined) cache.letterSpacingPx = binding.letterSpacingPx;
    if (cache.fontKerning === undefined) cache.fontKerning = binding.fontKerning;
    if (cache.metricAlgoVersion === undefined) cache.metricAlgoVersion = binding.metricAlgoVersion;
    if (cache.contextStable === undefined) cache.contextStable = true;
    if (cache.prebakedVerified === undefined) cache.prebakedVerified = true;
  } catch {
    // Non-extensible cache objects are still bound through their closures.
  }
}

function baseAdvanceOnly(binding, cp) {
  const norm = normalizeCodePoint(cp);
  if (norm < 0) return undefined;
  if (binding.normalizedSnapshot) {
    return binding.normalizedSnapshot.baseAdvanceOf(norm);
  }
  if (binding.face) {
    const shaper = binding.face.dedicatedShaper;
    return shaper.getAdvance(norm);
  }
  return undefined;
}

function readBearingX(glyphTable, fontKeyId, cp, binding, defaultBearingX, rawEntry) {
  let raw = rawEntry;
  if (!raw && glyphTable) {
    if (typeof glyphTable.getGlyph === 'function') raw = glyphTable.getGlyph(fontKeyId, cp, binding.fontSizePx);
    else if (typeof glyphTable.lookup === 'function') raw = glyphTable.lookup(fontKeyId, cp, binding.fontSizePx);
    else if (glyphTable instanceof Map || (typeof glyphTable.get === 'function' && typeof glyphTable.has === 'function')) {
      raw = glyphTable.has(cp) ? glyphTable.get(cp) : (glyphTable.get(String.fromCodePoint(cp)) || null);
    }
  }
  if (raw && typeof raw === 'object') {
    if (Number.isFinite(Number(raw.bearingX))) return Number(raw.bearingX);
    if (Number.isFinite(Number(raw.bearingLeft))) return Number(raw.bearingLeft);
    if (Number.isFinite(Number(raw.anchorX))) return -Number(raw.anchorX);
  }
  return defaultBearingX;
}

function normalizeBindingVerticalMetrics(metrics, fontSizePx, lineHeightOverride) {
  const src = metrics && typeof metrics === 'object' ? metrics : {};
  const ascent = Number.isFinite(Number(src.ascent)) ? Number(src.ascent) : (Number.isFinite(Number(src.ascentPx)) ? Number(src.ascentPx) : fontSizePx * 0.8);
  const descentRaw = src.descent !== undefined ? Number(src.descent) : (src.descentPx !== undefined ? Number(src.descentPx) : fontSizePx * 0.2);
  const descent = Math.abs(descentRaw);
  const normalLineHeight = Number.isFinite(Number(src.normalLineHeight))
    ? Number(src.normalLineHeight)
    : (Number.isFinite(Number(src.normalLineHeightPx)) ? Number(src.normalLineHeightPx) : (Number.isFinite(Number(src.lineHeightPx)) ? Number(src.lineHeightPx) : ascent + descent));
  const lineBoxHeight = lineHeightOverride !== undefined ? Number(lineHeightOverride) : normalLineHeight;
  const lineAscent = lineHeightOverride !== undefined ? (lineBoxHeight - normalLineHeight) / 2 + ascent : (src.lineAscent !== undefined ? Number(src.lineAscent) : ascent);
  return {
    ascent: Math.fround(ascent),
    descent: Math.fround(descent),
    strutAscent: Math.fround(src.strutAscent !== undefined ? Number(src.strutAscent) : ascent),
    normalLineHeight: Math.fround(normalLineHeight),
    lineAscent: Math.fround(lineAscent),
    lineBoxHeight: Math.fround(lineBoxHeight),
    xHeight: Math.fround(src.xHeight !== undefined ? Number(src.xHeight) : ascent * 0.5),
  };
}

export function createFontMetricsAuthority(options = {}) {
  return new FontMetricsAuthority(options);
}

export { decodeRfa1Snapshot, decodeFbm1Snapshot, computeFontFingerprint, fnv1a32, packTextRun, createTextSlotPacker };
