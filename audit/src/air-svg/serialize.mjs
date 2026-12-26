/**
 * Standalone SVG serialization for air-vnode <svg> subtrees.
 *
 * serializeSvgNode turns an <svg> VNode subtree into a standalone SVG string:
 * xmlns is always present, viewBox is preserved, width/height come from the
 * options, then the root attributes, then the viewBox size. Presentation
 * attributes and sanitized inline style declarations are kept, and
 * `currentColor` paint values are baked to the element's effective color so
 * the string renders the same outside the host tree. An optional
 * `resolveStyle` source may supply computed presentation values per element:
 *
 *   - function(node) returning null, a plain object
 *     ({fill, stroke, color, opacity, fillOpacity, strokeOpacity, strokeWidth})
 *     or a StyleRecord;
 *   - a Map / WeakMap from node to such a value;
 *   - a resolver object exposing resolveNode(node) (e.g. air-style
 *     StyleResolver). StyleRecord values contribute computed `color` and
 *     `opacity` only: the record has no fill/stroke slots, so authored
 *     fill/stroke attributes are kept as-is in that case.
 *
 * When resolveStyle supplies fill/stroke/color/opacity for an element, those
 * declarations are removed from the emitted inline style and emitted as
 * presentation attributes instead, so the baked value always wins.
 *
 * Sanitization is fail-closed: script, SMIL animation, foreignObject and
 * embedding elements are dropped with their subtrees; on* event attributes
 * and unsafe URLs are removed; href/src style attributes only survive as
 * #fragment or data:image/* references; url(...) paint references must be
 * local fragments. A <style> element whose text carries @import, external
 * url(...) references or script schemes is dropped entirely.
 *
 * Pure JS: no host builtin imports, no host globals. Duck-typed nodes
 * ({nodeType, tagName/_tagLower, childNodes, _attrs Map, attributes Map,
 * getAttributeNames/getAttribute, style}) work as well as real VNodes.
 */

import { STYLE_U32, readStyleF32 } from '../air-contracts/style-contract.mjs';
import {
  SVG_NS,
  canonicalAttrName,
  canonicalSvgTagName,
  kebabToCamel,
} from '../air-vnode/helpers.mjs';

const XLINK_NS = 'http' + '://www.w3.org/1999/xlink';
const MAX_DEPTH = 512;
const DEFAULT_COLOR = '#000000';

const DROP_TAGS = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'portal',
  'link', 'meta', 'base', 'form', 'input', 'textarea', 'select', 'button',
  'noscript', 'frame', 'frameset', 'applet', 'audio', 'video', 'source',
  'track', 'animate', 'set', 'animatetransform', 'animatemotion',
  'animatecolor', 'discard', 'handler', 'listener', 'annotation-xml',
]);

const URL_ATTRS = new Set([
  'href', 'src', 'action', 'formaction', 'poster', 'background', 'cite',
  'longdesc', 'ping', 'dynsrc', 'lowsrc', 'usemap',
]);

const PRESENTATION_PROPS = Object.freeze([
  'fill', 'stroke', 'color', 'opacity',
  'fill-opacity', 'stroke-opacity', 'stroke-width',
]);

const BAKE_PROPS = new Set([
  'fill', 'stroke', 'color', 'stop-color', 'flood-color', 'lighting-color',
]);

function escapeText(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function clamp01(n) {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function fmtNum(n) {
  return String(Math.round(n * 10000) / 10000);
}

function fmtDim(n) {
  return Number.isInteger(n) ? String(n) : fmtNum(n);
}

function isCurrentColorValue(v) {
  return typeof v === 'string' && v.trim().toLowerCase() === 'currentcolor';
}

function bakeCurrentColor(value, color) {
  const s = String(value ?? '');
  if (!/currentcolor/i.test(s)) return s;
  return s.replace(/currentcolor/gi, color);
}

function tagLowerOf(node) {
  if (typeof node._tagLower === 'string' && node._tagLower) {
    return node._tagLower.toLowerCase();
  }
  const t = typeof node.tagName === 'string'
    ? node.tagName
    : (typeof node.nodeName === 'string' ? node.nodeName : '');
  return t.toLowerCase();
}

function tagNameOf(node, lower) {
  const c = node._tagCanonical;
  if (typeof c === 'string' && c) return c;
  return canonicalSvgTagName(lower);
}

function childrenOf(node) {
  return Array.isArray(node.childNodes) ? node.childNodes.slice() : [];
}

function textDataOf(node) {
  if (typeof node.data === 'string') return node.data;
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  return '';
}

function attrEntries(node) {
  if (node._attrs instanceof Map) return [...node._attrs.entries()];
  if (node.attributes instanceof Map) return [...node.attributes.entries()];
  if (typeof node.getAttributeNames === 'function') {
    const out = [];
    for (const name of node.getAttributeNames()) {
      let v = '';
      try { v = node.getAttribute(name); } catch { v = ''; }
      out.push([name, v ?? '']);
    }
    return out;
  }
  if (node.attributes && typeof node.attributes === 'object') {
    return Object.entries(node.attributes);
  }
  return [];
}

function nodeAttrValue(node, lowerName) {
  for (const [k, v] of attrEntries(node)) {
    if (String(k).toLowerCase() === lowerName) return v == null ? '' : String(v);
  }
  return null;
}

function extractUrls(value) {
  const out = [];
  const re = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\)/gi;
  let m;
  const s = String(value ?? '');
  while ((m = re.exec(s)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? '');
    if (re.lastIndex === m.index) re.lastIndex += 1;
  }
  return out;
}

function isSafeAttrUrl(nameLower, value) {
  const v = String(value ?? '').trim();
  if (/^(?:javascript|vbscript|livescript)\s*:/i.test(v)) return false;
  if (URL_ATTRS.has(nameLower)) {
    return v.startsWith('#') || /^data:image\//i.test(v);
  }
  if (/url\s*\(/i.test(v)) {
    return extractUrls(v).every((u) => u.trim().startsWith('#'));
  }
  return true;
}

function buildAttrMap(node, ctx) {
  const map = new Map();
  for (const [rawName, rawValue] of attrEntries(node)) {
    const name = canonicalAttrName(String(rawName), true);
    const lower = name.toLowerCase();
    if (lower === 'style') continue;
    if (lower === 'xmlns' || lower.startsWith('xmlns:')) continue;
    if (lower.length > 2 && lower.startsWith('on')) continue;
    const value = rawValue == null ? '' : String(rawValue);
    if (!isSafeAttrUrl(lower, value)) continue;
    if (map.has(lower)) continue;
    if (lower === 'xlink:href') ctx.usesXlink = true;
    map.set(lower, { name, value });
  }
  return map;
}

function normalizeStyleProp(prop) {
  const p = String(prop).trim();
  if (p.startsWith('--')) return p;
  return p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`).toLowerCase();
}

function indexOfTopColon(s) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ':' && depth === 0) return i;
  }
  return -1;
}

function parseStyleDecls(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  let depth = 0;
  let quote = null;
  let cur = '';
  const flush = () => {
    const chunk = cur;
    cur = '';
    const idx = indexOfTopColon(chunk);
    if (idx <= 0) return;
    const prop = chunk.slice(0, idx).trim();
    let value = chunk.slice(idx + 1).trim();
    if (!prop || !value) return;
    let important = false;
    const m = /\s*!\s*important\s*$/i.exec(value);
    if (m) {
      important = true;
      value = value.slice(0, m.index).trim();
      if (!value) return;
    }
    out.push({ prop: normalizeStyleProp(prop), value, important });
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) { flush(); continue; }
    cur += ch;
  }
  flush();
  return out;
}

function plainStyleObjectDecls(style) {
  const out = [];
  for (const key of Object.keys(style)) {
    if (key === 'cssText' || key === 'length') continue;
    const val = style[key];
    if (val === null || val === undefined || typeof val === 'function') continue;
    if (typeof val === 'object') {
      if (typeof val.value === 'string' && val.value) {
        out.push({ prop: normalizeStyleProp(key), value: val.value, important: val.important === true });
      }
      continue;
    }
    const value = String(val).trim();
    if (value) {
      out.push({ prop: normalizeStyleProp(key), value, important: false });
    }
  }
  return out;
}

function collectInlineDecls(node) {
  const style = node.style;
  if (typeof style === 'string' && style) return parseStyleDecls(style);
  if (style && typeof style === 'object') {
    if (typeof style.cssText === 'string') return parseStyleDecls(style.cssText);
    return plainStyleObjectDecls(style);
  }
  if (typeof node.getAttribute === 'function') {
    try {
      const v = node.getAttribute('style');
      if (typeof v === 'string' && v) return parseStyleDecls(v);
    } catch { /* fall through to attribute maps */ }
  }
  const fromMap = node._attrs instanceof Map
    ? node._attrs.get('style')
    : (node.attributes instanceof Map ? node.attributes.get('style') : undefined);
  if (typeof fromMap === 'string' && fromMap) return parseStyleDecls(fromMap);
  return [];
}

function sanitizeStyleDecls(decls) {
  return decls.filter((d) => {
    const prop = d.prop.toLowerCase();
    if (prop === 'behavior' || prop === '-moz-binding' || prop === 'binding') return false;
    const v = d.value;
    if (/expression\s*\(/i.test(v)) return false;
    if (/(?:javascript|vbscript|livescript)\s*:/i.test(v)) return false;
    for (const u of extractUrls(v)) {
      const t = u.trim();
      if (!(t.startsWith('#') || /^data:image\//i.test(t))) return false;
    }
    return true;
  });
}

function formatDecls(decls) {
  return decls
    .map((d) => `${d.prop}: ${d.value}${d.important ? ' !important' : ''}`)
    .join('; ');
}

function declValue(decls, propLower) {
  for (let i = decls.length - 1; i >= 0; i--) {
    if (decls[i].prop.toLowerCase() === propLower) return decls[i].value;
  }
  return null;
}

function parseOpacityValue(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? clamp01(v) : null;
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (s.endsWith('%')) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? clamp01(n / 100) : null;
  }
  const n = Number(s);
  return Number.isFinite(n) ? clamp01(n) : null;
}

function isStyleRecord(v) {
  return Boolean(v) && typeof v === 'object'
    && v.buffer instanceof ArrayBuffer
    && Boolean(v.f32) && Boolean(v.u32);
}

function formatRecordColor(rec) {
  const chan = (slot) => {
    const v = readStyleF32(rec, slot);
    return Number.isFinite(v) ? Math.round(clamp01(v) * 255) : 0;
  };
  const r = chan(STYLE_U32.COLOR_R);
  const g = chan(STYLE_U32.COLOR_G);
  const b = chan(STYLE_U32.COLOR_B);
  let a = readStyleF32(rec, STYLE_U32.COLOR_A);
  a = Number.isFinite(a) ? clamp01(a) : 1;
  if (a >= 0.9995) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${fmtNum(a)})`;
}

function normalizeResolved(raw) {
  if (raw === null || raw === undefined) return null;
  if (isStyleRecord(raw)) {
    const out = { color: formatRecordColor(raw) };
    const op = readStyleF32(raw, STYLE_U32.OPACITY);
    if (Number.isFinite(op) && op < 0.9995) out.opacity = fmtNum(clamp01(op));
    return out;
  }
  const source = raw instanceof Map ? Object.fromEntries(raw) : raw;
  if (!source || typeof source !== 'object') return null;
  const out = {};
  for (const prop of PRESENTATION_PROPS) {
    let v = source[prop];
    if (v === null || v === undefined) v = source[kebabToCamel(prop)];
    if (v === null || v === undefined) continue;
    if (typeof v === 'number') {
      if (Number.isFinite(v)) out[prop] = String(v);
    } else if (typeof v === 'string') {
      const t = v.trim();
      if (t) out[prop] = t;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function resolveStyleFor(node, resolveStyle) {
  if (resolveStyle === null || resolveStyle === undefined) return null;
  if (typeof resolveStyle === 'function') {
    return normalizeResolved(resolveStyle(node));
  }
  if (typeof resolveStyle.resolveNode === 'function') {
    return normalizeResolved(resolveStyle.resolveNode(node));
  }
  if (typeof resolveStyle.get === 'function') {
    let v;
    try { v = resolveStyle.get(node); } catch { return null; }
    return normalizeResolved(v ?? null);
  }
  return null;
}

function hasUnsafeCssUrl(text) {
  for (const u of extractUrls(text)) {
    const t = u.trim();
    if (!(t.startsWith('#') || /^data:image\//i.test(t))) return true;
  }
  return false;
}

function serializeStyleElement(node, ctx) {
  let text = '';
  for (const child of childrenOf(node)) {
    if (child && child.nodeType === 3) text += textDataOf(child);
  }
  if (/@import\b/i.test(text)
    || /expression\s*\(/i.test(text)
    || /(?:javascript|vbscript)\s*:/i.test(text)
    || hasUnsafeCssUrl(text)) {
    return '';
  }
  const attrs = buildAttrMap(node, ctx);
  const decls = sanitizeStyleDecls(collectInlineDecls(node));
  let attrStr = '';
  for (const entry of attrs.values()) {
    attrStr += ` ${entry.name}="${escapeAttr(entry.value)}"`;
  }
  if (decls.length > 0) attrStr += ` style="${escapeAttr(formatDecls(decls))}"`;
  if (!text.trim()) return `<style${attrStr}/>`;
  return `<style${attrStr}>${escapeText(text)}</style>`;
}

function serializeChildNode(node, ctx, inheritedColor, depth, ancestors) {
  if (!node || typeof node !== 'object') return '';
  if (node.nodeType === 3) return escapeText(textDataOf(node));
  if (node.nodeType === 1) {
    return serializeElement(node, ctx, inheritedColor, depth, ancestors, false);
  }
  if (node.nodeType === 11 || node.nodeType === 9) {
    let s = '';
    for (const c of childrenOf(node)) {
      s += serializeChildNode(c, ctx, inheritedColor, depth, ancestors);
    }
    return s;
  }
  return '';
}

function applyRootDim(attrs, name, optValue, derivedValue) {
  const existing = attrs.get(name);
  if (optValue !== null && optValue !== undefined) {
    if (existing) existing.value = optValue;
    else attrs.set(name, { name, value: optValue });
  } else if (!existing && derivedValue !== null && derivedValue !== undefined) {
    attrs.set(name, { name, value: derivedValue });
  }
}

function serializeElement(node, ctx, inheritedColor, depth, ancestors, isRoot) {
  const lower = tagLowerOf(node);
  if (DROP_TAGS.has(lower)) return '';
  if (lower === 'style') return serializeStyleElement(node, ctx);
  if (depth > MAX_DEPTH) {
    throw new RangeError(`serializeSvgNode: subtree exceeds max depth ${MAX_DEPTH}`);
  }
  if (ancestors.has(node)) {
    throw new TypeError('serializeSvgNode: cyclic subtree detected');
  }

  const resolved = resolveStyleFor(node, ctx.resolveStyle);
  let inlineDecls = sanitizeStyleDecls(collectInlineDecls(node));
  const attrs = buildAttrMap(node, ctx);

  const inlineColor = declValue(inlineDecls, 'color');
  const attrColor = attrs.has('color') ? attrs.get('color').value : null;
  let effectiveColor = inheritedColor;
  const ownColor = resolved && resolved.color !== undefined
    ? resolved.color
    : (inlineColor !== null ? inlineColor : attrColor);
  if (ownColor !== null && ownColor !== undefined) {
    const t = String(ownColor).trim();
    const l = t.toLowerCase();
    if (l === 'inherit' || l === 'unset' || l === 'currentcolor') {
      effectiveColor = inheritedColor;
    } else if (l === 'initial') {
      effectiveColor = DEFAULT_COLOR;
    } else if (t) {
      effectiveColor = t;
    }
  }

  const overrides = new Map();
  if (resolved) {
    for (const prop of PRESENTATION_PROPS) {
      let v = resolved[prop];
      if (v === null || v === undefined) continue;
      if (prop === 'opacity' || prop === 'fill-opacity' || prop === 'stroke-opacity') {
        const n = parseOpacityValue(v);
        if (n === null) continue;
        v = fmtNum(n);
      } else {
        v = bakeCurrentColor(String(v).trim(), effectiveColor);
      }
      if (v === '') continue;
      overrides.set(prop, v);
    }
  }
  if (overrides.size > 0) {
    inlineDecls = inlineDecls.filter((d) => !overrides.has(d.prop.toLowerCase()));
  }
  inlineDecls = inlineDecls.map((d) => (
    BAKE_PROPS.has(d.prop.toLowerCase())
      ? { prop: d.prop, value: bakeCurrentColor(d.value, effectiveColor), important: d.important }
      : d
  ));

  for (const propName of BAKE_PROPS) {
    const entry = attrs.get(propName);
    if (entry && !overrides.has(propName)) {
      entry.value = bakeCurrentColor(entry.value, effectiveColor);
    }
  }
  for (const [prop, v] of overrides) {
    const existing = attrs.get(prop);
    if (existing) existing.value = v;
    else attrs.set(prop, { name: prop, value: v });
  }

  ancestors.add(node);
  let inner = '';
  for (const child of childrenOf(node)) {
    inner += serializeChildNode(child, ctx, effectiveColor, depth + 1, ancestors);
  }
  ancestors.delete(node);

  if (isRoot) {
    applyRootDim(attrs, 'width', ctx.width, ctx.derived.width);
    applyRootDim(attrs, 'height', ctx.height, ctx.derived.height);
    if (ctx.color !== null
      && !attrs.has('color')
      && declValue(inlineDecls, 'color') === null
      && !overrides.has('color')) {
      attrs.set('color', { name: 'color', value: ctx.color });
    }
  }

  let attrStr = '';
  if (isRoot) {
    attrStr += ` xmlns="${escapeAttr(SVG_NS)}"`;
    if (ctx.usesXlink) attrStr += ` xmlns:xlink="${escapeAttr(XLINK_NS)}"`;
  }
  for (const entry of attrs.values()) {
    attrStr += ` ${entry.name}="${escapeAttr(entry.value)}"`;
  }
  if (inlineDecls.length > 0) {
    attrStr += ` style="${escapeAttr(formatDecls(inlineDecls))}"`;
  }

  const tag = tagNameOf(node, lower);
  if (!inner) return `<${tag}${attrStr}/>`;
  return `<${tag}${attrStr}>${inner}</${tag}>`;
}

function normalizeDimOption(v, name) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) {
      throw new RangeError(`serializeSvgNode: ${name} must be a positive number, got ${String(v)}`);
    }
    return fmtDim(v);
  }
  if (typeof v === 'string') {
    const t = v.trim();
    if (!/^(\d+\.?\d*|\.\d+)(px|%)?$/.test(t)) {
      throw new TypeError(`serializeSvgNode: invalid ${name} value ${JSON.stringify(v)}`);
    }
    return t;
  }
  throw new TypeError(`serializeSvgNode: ${name} must be a number or string`);
}

function deriveDims(node) {
  const none = { width: null, height: null };
  const vb = nodeAttrValue(node, 'viewbox');
  if (typeof vb !== 'string') return none;
  const parts = vb.trim().split(/[\s,]+/).filter(Boolean).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return none;
  return {
    width: parts[2] > 0 ? fmtDim(parts[2]) : null,
    height: parts[3] > 0 ? fmtDim(parts[3]) : null,
  };
}

/**
 * Serialize an <svg> VNode subtree to a standalone SVG string.
 *
 * @param {object} svgNode element node whose tag is `svg`
 * @param {{width?:number|string, height?:number|string, color?:string,
 *   resolveStyle?:Function|Map|WeakMap|{resolveNode:Function}}} [options]
 *   width/height override the root size attributes (or derive from viewBox
 *   when absent everywhere); `color` seeds the inherited color used to bake
 *   currentColor and is emitted as a root `color` attribute when the root
 *   has no cascaded color of its own; `resolveStyle` supplies computed
 *   fill/stroke/color/opacity values per element.
 * @returns {string} standalone SVG markup (always carries xmlns)
 */
export function serializeSvgNode(svgNode, options = {}) {
  if (!svgNode || typeof svgNode !== 'object'
    || svgNode.nodeType !== 1 || tagLowerOf(svgNode) !== 'svg') {
    throw new TypeError('serializeSvgNode: expected an <svg> element node');
  }
  const opts = options ?? {};
  if (typeof opts !== 'object') {
    throw new TypeError('serializeSvgNode: options must be an object');
  }
  const width = normalizeDimOption(opts.width, 'width');
  const height = normalizeDimOption(opts.height, 'height');

  let color = null;
  if (opts.color !== null && opts.color !== undefined) {
    if (typeof opts.color !== 'string') {
      throw new TypeError('serializeSvgNode: color must be a string');
    }
    const t = opts.color.trim();
    if (!t) throw new TypeError('serializeSvgNode: color must be a non-empty string');
    color = isCurrentColorValue(t) ? null : t;
  }

  const resolveStyle = opts.resolveStyle ?? null;
  if (resolveStyle !== null
    && typeof resolveStyle !== 'function'
    && typeof resolveStyle !== 'object') {
    throw new TypeError(
      'serializeSvgNode: resolveStyle must be a function, a Map/WeakMap, or a resolver object with resolveNode()',
    );
  }

  const ctx = {
    resolveStyle,
    width,
    height,
    color,
    usesXlink: false,
    derived: deriveDims(svgNode),
  };
  return serializeElement(svgNode, ctx, color ?? DEFAULT_COLOR, 0, new Set(), true);
}

/**
 * Encode standalone SVG markup as an `image/svg+xml` data URL.
 * @param {string} markup
 * @returns {string}
 */
export function svgToDataUrl(markup) {
  if (typeof markup !== 'string') {
    throw new TypeError('svgToDataUrl: markup must be a string');
  }
  return 'data:image/svg+xml;charset=utf-8,'
    + encodeURIComponent(markup).replace(/'/g, '%27');
}
