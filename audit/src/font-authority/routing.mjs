export const L1_ROUTE = 'l1-direct';
export const L2_FALLBACK_ROUTE = 'l2-layout-fallback';
export const BROWSER_CANVAS_FALLBACK_ROUTE = 'browser-canvas-fallback';

export const SHAPE_ROUTE_REASONS = Object.freeze({
  OK: 'l1-simple-codepoint-run',
  LIGATURE_SEQUENCE: 'gsub-ligature-sequence',
  COMBINING_MARK: 'combining-mark',
  ZWJ_SEQUENCE: 'emoji-zwj-sequence',
  VARIATION_SELECTOR: 'variation-selector',
  NON_BMP_OR_EMOJI: 'non-bmp-or-emoji-codepoint',
  COMPLEX_SCRIPT: 'complex-script-contextual-shaping',
  RTL_SCRIPT: 'rtl-codepoint',
  DIRECTION_RTL: 'direction-rtl',
  LETTER_SPACING: 'non-zero-letter-spacing',
  LETTER_SPACING_KERN: 'letter-spacing-with-kern-pair',
  CONTROL_OR_NEWLINE: 'control-or-newline-char',
  CONSECUTIVE_SPACE: 'consecutive-space-collapse',
  EDGE_SPACE: 'edge-space-collapse',
  UNSUPPORTED_WHITE_SPACE: 'unsupported-white-space',
  PRE_WRAP: 'pre-wrap-complex-wrap',
  FONT_KERNING_NONE_LIGA_DISABLED: 'font-kerning-none-liga-disabled',
});

export function isCombiningMarkCodePoint(cp) {
  return (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x0483 && cp <= 0x0489)
    || (cp >= 0x0591 && cp <= 0x05bd)
    || (cp >= 0x0610 && cp <= 0x061a)
    || (cp >= 0x064b && cp <= 0x065f)
    || (cp >= 0x1ab0 && cp <= 0x1aff)
    || (cp >= 0x1dc0 && cp <= 0x1dff)
    || (cp >= 0x20d0 && cp <= 0x20ff)
    || (cp >= 0xfe20 && cp <= 0xfe2f)
    || (cp >= 0x3099 && cp <= 0x309a);
}

export function isVariationSelectorCodePoint(cp) {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
}

export function isComplexScriptCodePoint(cp) {
  return (cp >= 0x0600 && cp <= 0x08ff)
    || (cp >= 0x0900 && cp <= 0x0dff)
    || (cp >= 0xfb50 && cp <= 0xfdff)
    || (cp >= 0xfe70 && cp <= 0xfeff);
}

export function isRtlCodePoint(cp) {
  return (cp >= 0x0590 && cp <= 0x05ff)
    || (cp >= 0x200e && cp <= 0x200f)
    || (cp >= 0x202a && cp <= 0x202e)
    || (cp >= 0x2066 && cp <= 0x2069);
}

export function isSimpleCjkSingleUnit(cp) {
  if (cp > 0xffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
  if ((cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)) return true;
  if (cp >= 0x3000 && cp <= 0x303f) return cp !== 0x3030;
  if (cp >= 0xff01 && cp <= 0xff60) return true;
  if (cp >= 0xffe0 && cp <= 0xffe5) return true;
  if (cp >= 0x3041 && cp <= 0x3096) return true;
  if (cp >= 0x30a1 && cp <= 0x30fa) return true;
  if (cp >= 0x30fd && cp <= 0x30fe) return true;
  return false;
}

export function isLigatureComponent(cp) {
  return cp === 0x66 || cp === 0x69 || cp === 0x6c || cp === 0xfb00 || cp === 0xfb01 || cp === 0xfb02;
}

function isLatinLigaturePair(a, b) {
  const fa = a === 0xfb00 ? 0x66 : a;
  const fb = b === 0xfb00 ? 0x66 : b;
  if (fa !== 0x66) return false;
  return fb === 0x66 || fb === 0x69 || fb === 0x6c;
}

function parseLetterSpacing(input, fontSizePx) {
  if (input === undefined || input === null || input === '' || input === 'normal') return 0;
  if (typeof input === 'number') return Number.isFinite(input) ? input : NaN;
  const s = String(input).trim().toLowerCase();
  if (!s || s === 'normal') return 0;
  if (s.endsWith('px')) {
    const n = Number.parseFloat(s.slice(0, -2));
    return Number.isFinite(n) ? n : NaN;
  }
  if (s.endsWith('em')) {
    const n = Number.parseFloat(s.slice(0, -2));
    return Number.isFinite(n) ? n * fontSizePx : NaN;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function decide(route, reasonCode, needsAdvancedShaping, extra = {}) {
  return {
    route,
    reasonCode,
    reason: reasonCode,
    needsAdvancedShaping: Boolean(needsAdvancedShaping),
    tier: route === L1_ROUTE ? 1 : 2,
    ...extra,
  };
}

export function resolveShapingRoute(text, fontSpec = {}, options = {}) {
  const value = text == null ? '' : String(text);
  const spec = fontSpec && typeof fontSpec === 'object' ? fontSpec : {};
  const opts = options && typeof options === 'object' ? options : {};

  const fontSizePx = Number(spec.fontSizePx !== undefined ? spec.fontSizePx : (spec.fontSize !== undefined ? spec.fontSize : (opts.fontSizePx !== undefined ? opts.fontSizePx : 16))) || 16;
  const letterSpacingRaw = spec.letterSpacingPx !== undefined
    ? spec.letterSpacingPx
    : (spec.letterSpacing !== undefined ? spec.letterSpacing : opts.letterSpacingPx);
  const letterSpacingPx = parseLetterSpacing(letterSpacingRaw, fontSizePx);

  const fontKerningRaw = spec.fontKerning !== undefined ? spec.fontKerning : opts.fontKerning;
  const includeKerning = spec.includeKerning !== undefined
    ? Boolean(spec.includeKerning)
    : (fontKerningRaw !== 'none' && fontKerningRaw !== false && spec.kerning !== false);

  const hasLiga = Boolean(
    opts.hasLiga === true
    || spec.hasLiga === true
    || spec.hasGSUBLiga === true
    || (spec.fontFeatures && typeof spec.fontFeatures === 'object' && spec.fontFeatures.liga === true)
    || spec.hasLigaTable === true,
  );
  const ligaDisabled = fontKerningRaw === 'none' || spec.disableLigatures === true || spec.fontVariantLigatures === 'none';

  const direction = String(spec.direction || opts.direction || '').toLowerCase();
  if (direction === 'rtl') {
    return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.DIRECTION_RTL, true, { fontSizePx, letterSpacingPx });
  }

  const whiteSpace = String(spec.whiteSpace || opts.whiteSpace || 'normal').toLowerCase();
  if (whiteSpace !== 'normal' && whiteSpace !== 'nowrap' && whiteSpace !== 'pre') {
    return decide(L2_FALLBACK_ROUTE, whiteSpace === 'pre-wrap' ? SHAPE_ROUTE_REASONS.PRE_WRAP : SHAPE_ROUTE_REASONS.UNSUPPORTED_WHITE_SPACE, true, { fontSizePx, letterSpacingPx });
  }

  const cps = [];
  for (const ch of value) cps.push(ch.codePointAt(0));

  let hasKernPairInRun = false;
  const hasKnownKernPair = typeof opts.knowsKernPair === 'function';
  for (let i = 0; i < cps.length; i += 1) {
    const cp = cps[i];
    if (cp < 0x20 || cp === 0x7f) {
      return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.CONTROL_OR_NEWLINE, true, { codePoint: cp, index: i });
    }
    if (isCombiningMarkCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.COMBINING_MARK, true, { codePoint: cp, index: i });
    }
    if (isVariationSelectorCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.VARIATION_SELECTOR, true, { codePoint: cp, index: i });
    }
    if (cp === 0x200d || (i > 0 && cps[i - 1] === 0x200d) || (i + 1 < cps.length && cps[i + 1] === 0x200d)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.ZWJ_SEQUENCE, true, { codePoint: cp, index: i });
    }
    if (cp > 0xffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.NON_BMP_OR_EMOJI, true, { codePoint: cp, index: i });
    }
    if (isComplexScriptCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.COMPLEX_SCRIPT, true, { codePoint: cp, index: i });
    }
    if (isRtlCodePoint(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.RTL_SCRIPT, true, { codePoint: cp, index: i });
    }

    const ligaActive = hasLiga && !ligaDisabled && spec.ligaDisabled !== true;
    if (cp >= 0xfb00 && cp <= 0xfb06 && ligaActive) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LIGATURE_SEQUENCE, true, { codePoint: cp, index: i });
    }
    if (isLigatureComponent(cp) && ligaActive) {
      const prev = i > 0 ? cps[i - 1] : -1;
      const next = i + 1 < cps.length ? cps[i + 1] : -1;
      const triggersPair = (prev >= 0 && isLatinLigaturePair(prev, cp)) || (next >= 0 && isLatinLigaturePair(cp, next));
      if (triggersPair) {
        return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LIGATURE_SEQUENCE, true, { codePoint: cp, index: i });
      }
    }

    if (cp >= 0x20 && cp <= 0x7e) {
      // Printable ASCII not forming an active ligature pair.
    } else if (cp === 0x200b || cp === 0xfeff) {
      return decide(L2_FALLBACK_ROUTE, 'zero-width-space-or-bom', true, { codePoint: cp, index: i });
    } else if (cp === 0x00a0 || cp === 0x2000 || cp === 0x2001 || cp === 0x2002 || cp === 0x2003 || cp === 0x202f || cp === 0x205f) {
      return decide(L2_FALLBACK_ROUTE, 'special-space-folding', true, { codePoint: cp, index: i });
    } else if (!isSimpleCjkSingleUnit(cp)) {
      return decide(BROWSER_CANVAS_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.NON_BMP_OR_EMOJI, true, { codePoint: cp, index: i });
    }
  }

  for (let i = 0; i < cps.length; i += 1) {
    if (cps[i] === 0x20 && whiteSpace !== 'pre') {
      if (i > 0 && cps[i - 1] === 0x20) return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.CONSECUTIVE_SPACE, true, { index: i });
      if (i === 0 || i === cps.length - 1) return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.EDGE_SPACE, true, { index: i });
    }
    if (hasKnownKernPair && i + 1 < cps.length && includeKerning && opts.knowsKernPair(cps[i], cps[i + 1])) {
      hasKernPairInRun = true;
    }
  }

  if (Number.isFinite(letterSpacingPx) && letterSpacingPx !== 0) {
    if (hasKernPairInRun) {
      return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LETTER_SPACING_KERN, true, { letterSpacingPx, hasKernPairInRun: true });
    }
    return decide(L2_FALLBACK_ROUTE, SHAPE_ROUTE_REASONS.LETTER_SPACING, true, { letterSpacingPx, hasKernPairInRun: false });
  }

  return decide(L1_ROUTE, SHAPE_ROUTE_REASONS.OK, false, { fontSizePx, letterSpacingPx: Number.isFinite(letterSpacingPx) ? letterSpacingPx : 0 });
}
