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
 *     `opacity`; for real StyleResolver instances the cascaded `effective`
 *     presentation declarations (fill/stroke/fill-opacity/stroke-opacity/
 *     stroke-width) are also read from the resolver cache after resolveNode()
 *     so stylesheet class rules reach the standalone output.
 *
 * When resolveStyle supplies fill/stroke/color/opacity for an element, those
 * declarations are removed from the emitted inline style and emitted as
 * presentation attributes instead, so the baked value always wins.
 *
 * Sanitization is fail-closed: invalid tag/attribute names are dropped;
 * script, SMIL animation, foreignObject and embedding elements are dropped
 * with their subtrees; on* event attributes, xml:base and xlink:* attributes
 * other than validated xlink:href are removed; href/src/xlink:href attributes
 * only survive as #fragment or data:image/* references; CSS url(...) tokens
 * (including unclosed or CSS-escaped forms) must be well-formed local
 * fragments; CSS escapes/comments are decoded before @import/expression/URL
 * checks; a <style> element whose CSS carries imports, external references or
 * script schemes is dropped entirely.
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

const SVG_ELEMENT_ALLOWLIST = new Set([
  'a', 'altglyph', 'altglyphdef', 'altglyphitem', 'circle', 'clippath',
  'color-profile', 'cursor', 'defs', 'desc', 'ellipse', 'feblend',
  'fecolormatrix', 'fecomponenttransfer', 'fecomposite', 'feconvolvematrix',
  'fediffuselighting', 'fedisplacementmap', 'fedistantlight', 'fedropshadow',
  'feflood', 'fefunca', 'fefuncb', 'fefuncg', 'fefuncr', 'fegaussianblur',
  'feimage', 'femerge', 'femergenode', 'femorphology', 'feoffset',
  'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile',
  'feturbulence', 'filter', 'font', 'font-face', 'font-face-format',
  'font-face-name', 'font-face-src', 'font-face-uri', 'g', 'glyph',
  'glyphref', 'hatch', 'hatchpath', 'hkern', 'image', 'line',
  'lineargradient', 'marker', 'mask', 'mesh', 'meshgradient', 'meshpatch',
  'meshrow', 'metadata', 'missing-glyph', 'mpath', 'path', 'pattern',
  'polygon', 'polyline', 'radialgradient', 'rect', 'solidcolor', 'stop',
  'style', 'svg', 'switch', 'symbol', 'text', 'textpath', 'title', 'tref',
  'tspan', 'use', 'view', 'vkern',
]);

const SVG_TAG_CANONICAL_EXTRA = Object.freeze({
  meshgradient: 'meshGradient',
  meshgradienttransform: 'meshGradientTransform',
  meshpatch: 'meshPatch',
  meshrow: 'meshRow',
  solidcolor: 'solidColor',
  hatchpath: 'hatchPath',
});

const SVG_LOCAL_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
const XML_ATTR_NAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;
const ALLOWED_XML_ATTRS = new Set(['xml:lang', 'xml:space', 'xml:id']);
const CSS_PROP_NAME_RE = /^(?:--[A-Za-z0-9_-]+|-?[A-Za-z][A-Za-z0-9-]*)$/;

const URL_ATTRS = new Set([
  'href', 'xlink:href', 'src', 'action', 'formaction', 'poster',
  'background', 'cite', 'longdesc', 'ping', 'dynsrc', 'lowsrc', 'usemap',
]);

const PRESENTATION_PROPS = Object.freeze([
  'fill', 'stroke', 'color', 'opacity',
  'fill-opacity', 'stroke-opacity', 'stroke-width',
]);

const CSS_PRESENTATION_ATTRS = new Set([
  'fill', 'stroke', 'color', 'opacity', 'stop-color', 'flood-color',
  'lighting-color', 'fill-opacity', 'stroke-opacity', 'stroke-width',
  'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'fill-rule', 'clip-rule',
]);

const BAKE_PROPS = new Set([
  'fill', 'stroke', 'color', 'stop-color', 'flood-color', 'lighting-color',
]);

const RECORD_NORMALIZED = Symbol('airSvgRecordNormalized');
const RECORD_OPACITY_CASCADE = Symbol('airSvgRecordOpacityCascade');

function escapeText(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttr(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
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

function isCssIdentChar(ch) {
  if (!ch) return false;
  return /[A-Za-z0-9_-]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function findMatchingParen(s, openIndex) {
  const len = s.length;
  let depth = 0;
  for (let i = openIndex; i < len; i += 1) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      i -= 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function indexOfTopLevelComma(s) {
  const len = s.length;
  let depth = 0;
  for (let i = 0; i < len; i += 1) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      i -= 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) return i;
  }
  return -1;
}

/**
 * Replace standalone CSS `currentColor` tokens without touching url(...)
 * fragment ids, var(...) custom property names or quoted strings. A
 * currentColor fallback after the comma in var(--name, fallback) is baked.
 */
function bakeCurrentColor(value, color) {
  const s = String(value ?? '');
  if (!/currentcolor/i.test(s)) return s;
  const len = s.length;
  let out = '';
  let i = 0;
  while (i < len) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = s[i];
        out += c;
        if (c === '\\' && i + 1 < len) {
          out += s[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      continue;
    }
    const prev = i > 0 ? s[i - 1] : '';
    if (!isCssIdentChar(prev) && /[A-Za-z_-]/.test(ch)) {
      let j = i;
      while (j < len && isCssIdentChar(s[j])) j += 1;
      const word = s.slice(i, j).toLowerCase();
      if (word === 'url' || word === 'var') {
        let k = j;
        while (k < len && /\s/.test(s[k])) k += 1;
        if (s[k] === '(') {
          const close = findMatchingParen(s, k);
          if (close < 0) {
            out += s.slice(i);
            break;
          }
          if (word === 'url') {
            out += s.slice(i, close + 1);
            i = close + 1;
            continue;
          }
          const inner = s.slice(k + 1, close);
          const comma = indexOfTopLevelComma(inner);
          if (comma < 0) {
            out += s.slice(i, close + 1);
          } else {
            const namePart = inner.slice(0, comma);
            const fallback = inner.slice(comma + 1);
            out += s.slice(i, k + 1) + namePart + ',' + bakeCurrentColor(fallback, color) + ')';
          }
          i = close + 1;
          continue;
        }
      }
      const token = s.slice(i, j);
      out += token.toLowerCase() === 'currentcolor' ? color : token;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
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

function resolveElementTag(node) {
  const lower = tagLowerOf(node);
  if (!SVG_LOCAL_NAME_RE.test(lower)) return null;
  if (!SVG_ELEMENT_ALLOWLIST.has(lower)) return null;
  let tag = SVG_TAG_CANONICAL_EXTRA[lower] || canonicalSvgTagName(lower);
  const candidate = node._tagCanonical;
  if (typeof candidate === 'string' && candidate
    && candidate.toLowerCase() === lower
    && /^[A-Za-z][A-Za-z0-9._-]*$/.test(candidate)) {
    tag = candidate;
  }
  if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(tag)) return null;
  if (!SVG_ELEMENT_ALLOWLIST.has(tag.toLowerCase())) return null;
  return { lower, tag };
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

function stripCssComments(text) {
  const s = String(text ?? '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"' || ch === "'") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < s.length) {
        const c = s[i];
        out += c;
        if (c === '\\' && i + 1 < s.length) {
          out += s[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function decodeCssEscapes(text) {
  const s = String(text ?? '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= s.length) continue;
    const next = s[i + 1];
    if (next === '\n' || next === '\f') {
      i += 1;
      continue;
    }
    if (next === '\r') {
      i += s[i + 2] === '\n' ? 2 : 1;
      continue;
    }
    if (/[0-9a-fA-F]/.test(next)) {
      let hex = '';
      let j = i + 1;
      while (j < s.length && hex.length < 6 && /[0-9a-fA-F]/.test(s[j])) {
        hex += s[j];
        j += 1;
      }
      if (j < s.length) {
        if (s[j] === '\r' && s[j + 1] === '\n') j += 2;
        else if (' \t\n\r\f'.includes(s[j])) j += 1;
      }
      let cp = parseInt(hex, 16);
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        cp = 0xfffd;
      }
      out += String.fromCodePoint(cp);
      i = j - 1;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

function decodeCssForScan(text) {
  return decodeCssEscapes(stripCssComments(text));
}

function scanCssUrls(decoded) {
  const s = String(decoded ?? '');
  const lower = s.toLowerCase();
  const urls = [];
  let malformed = false;
  let i = 0;
  while (i < s.length) {
    const idx = lower.indexOf('url', i);
    if (idx < 0) break;
    const prev = idx > 0 ? s[idx - 1] : '';
    if (isCssIdentChar(prev)) {
      i = idx + 3;
      continue;
    }
    let j = idx + 3;
    while (j < s.length && /\s/.test(s[j])) j += 1;
    if (s[j] !== '(') {
      i = idx + 3;
      continue;
    }
    const start = idx;
    j += 1;
    while (j < s.length && /\s/.test(s[j])) j += 1;
    let target = '';
    let tokenBad = false;
    if (j < s.length && (s[j] === '"' || s[j] === "'")) {
      const q = s[j];
      j += 1;
      let closed = false;
      while (j < s.length) {
        const c = s[j];
        if (c === '\\') {
          target += c;
          if (j + 1 < s.length) {
            target += s[j + 1];
            j += 2;
          } else {
            j += 1;
          }
          continue;
        }
        if (c === q) {
          closed = true;
          j += 1;
          break;
        }
        if (c === '\n' || c === '\r' || c === '\f') break;
        target += c;
        j += 1;
      }
      if (!closed) {
        tokenBad = true;
      } else {
        while (j < s.length && /\s/.test(s[j])) j += 1;
        if (s[j] === ')') j += 1;
        else tokenBad = true;
      }
    } else {
      let closed = false;
      while (j < s.length) {
        const c = s[j];
        if (c === ')') {
          closed = true;
          j += 1;
          break;
        }
        if (c === '"' || c === "'" || c === '(' || c === '\\'
          || c === ';' || c === '{' || c === '}' || c === '<' || c === '>'
          || c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f'
          || c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f) {
          break;
        }
        target += c;
        j += 1;
      }
      if (!closed) tokenBad = true;
    }
    const end = j;
    urls.push({ target, malformed: tokenBad, start, end });
    if (tokenBad) malformed = true;
    i = Math.max(j, idx + 3);
  }
  return { urls, malformed };
}

function quotesOnlyInsideUrls(text, urls) {
  const s = String(text ?? '');
  if (!/["']/.test(s)) return true;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch !== '"' && ch !== "'") continue;
    if (!urls.some((u) => i >= u.start && i < u.end)) return false;
  }
  return true;
}

function normalizeUrlProbe(value) {
  return String(value ?? '')
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '');
}

function isSafeFragmentUrl(value) {
  const t = String(value ?? '').trim();
  return /^#[^\s"'()\\<>;{}]*$/.test(t);
}

function isSafeDataImageUrl(value) {
  const t = normalizeUrlProbe(value);
  if (!/^data:image\//i.test(t)) return false;
  return !/[\s"'()<>\\]/.test(t);
}

function isSafeUrlAttrValue(value) {
  const probe = normalizeUrlProbe(value);
  if (/^(?:javascript|vbscript|livescript)\s*:/i.test(probe)) return false;
  if (isSafeFragmentUrl(probe)) return true;
  if (isSafeDataImageUrl(probe)) return true;
  return false;
}

function analyzeCssTokens(value, { allowDataImage = false, rejectStrayQuotes = false } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) return { ok: false, value: null };
  if (/[;{}=]/.test(raw)) return { ok: false, value: null };
  const decoded = decodeCssForScan(raw);
  if (/[;{}=]/.test(decoded)) return { ok: false, value: null };
  if (/expression\s*\(/i.test(decoded)) return { ok: false, value: null };
  if (/(?:javascript|vbscript|livescript)\s*:/i.test(decoded)) return { ok: false, value: null };
  if (/@import\b/i.test(decoded)) return { ok: false, value: null };
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return { ok: false, value: null };
  if (rejectStrayQuotes && !quotesOnlyInsideUrls(decoded, scan.urls)) {
    return { ok: false, value: null };
  }
  for (const u of scan.urls) {
    if (isSafeFragmentUrl(u.target)) continue;
    if (allowDataImage && isSafeDataImageUrl(u.target)) continue;
    return { ok: false, value: null };
  }
  return { ok: true, value: raw };
}

/**
 * Strict CSS value check for paint/color/presentation-attribute values.
 * Returns the trimmed original string when safe, otherwise null.
 */
function sanitizeCssPaintValue(raw) {
  if (raw === null || raw === undefined) return null;
  let s;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    s = String(raw);
  } else if (typeof raw === 'string') {
    s = raw.trim();
  } else {
    return null;
  }
  if (!s) return null;
  if (/[;{}\\\r\n<>]/.test(s)) return null;
  if (s.includes('/*') || s.includes('*/')) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) return null;
  const check = analyzeCssTokens(s, { allowDataImage: false, rejectStrayQuotes: true });
  return check.ok ? s : null;
}

function sanitizeCssDeclarationValue(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/[;{}]/.test(s)) return null;
  if (s.includes('/*') || s.includes('*/')) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s)) return null;
  const decoded = decodeCssForScan(s);
  if (/[;{}]/.test(decoded)) return null;
  if (/expression\s*\(/i.test(decoded)) return null;
  if (/(?:javascript|vbscript|livescript)\s*:/i.test(decoded)) return null;
  if (/@import\b/i.test(decoded)) return null;
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return null;
  for (const u of scan.urls) {
    if (!isSafeFragmentUrl(u.target)) return null;
  }
  return s;
}

function isSafeAttrValue(nameLower, rawValue) {
  const value = rawValue == null ? '' : String(rawValue);
  if (nameLower === 'xml:base') return false;
  if (URL_ATTRS.has(nameLower)) return isSafeUrlAttrValue(value);
  if (CSS_PRESENTATION_ATTRS.has(nameLower)) {
    return sanitizeCssPaintValue(value) !== null;
  }
  const probe = normalizeUrlProbe(value);
  if (/^(?:javascript|vbscript|livescript)\s*:/i.test(probe)) return false;
  const decoded = decodeCssForScan(value);
  if (/expression\s*\(/i.test(decoded)) return false;
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return false;
  for (const u of scan.urls) {
    if (!isSafeFragmentUrl(u.target)) return false;
  }
  return true;
}

function buildAttrMap(node, ctx) {
  const map = new Map();
  for (const [rawName, rawValue] of attrEntries(node)) {
    const raw = String(rawName);
    if (!XML_ATTR_NAME_RE.test(raw)) continue;
    const name = canonicalAttrName(raw, true);
    if (!XML_ATTR_NAME_RE.test(name)) continue;
    const lower = name.toLowerCase();
    if (lower === 'style') continue;
    if (lower === 'xmlns' || lower.startsWith('xmlns:')) continue;
    if (lower === 'xml:base') continue;
    const local = lower.includes(':') ? lower.slice(lower.lastIndexOf(':') + 1) : lower;
    if (local.startsWith('on')) continue;
    if (lower.includes(':')) {
      const prefix = lower.slice(0, lower.indexOf(':'));
      if (prefix === 'xlink') {
        if (lower !== 'xlink:href') continue;
      } else if (prefix === 'xml') {
        if (!ALLOWED_XML_ATTRS.has(lower)) continue;
      } else {
        continue;
      }
    }
    const value = rawValue == null ? '' : String(rawValue);
    if (!isSafeAttrValue(lower, value)) continue;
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
  for (let i = 0; i < s.length; i += 1) {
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
  const clean = stripCssComments(text);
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
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < clean.length) {
        cur += clean[i + 1];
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
    if (typeof style.cssText === 'string' && style.cssText) return parseStyleDecls(style.cssText);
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
  const out = [];
  for (const d of decls) {
    if (!d || typeof d.prop !== 'string') continue;
    const prop = d.prop.toLowerCase();
    if (!CSS_PROP_NAME_RE.test(prop)) continue;
    if (prop === 'behavior' || prop === '-moz-binding' || prop === 'binding') continue;
    const value = sanitizeCssDeclarationValue(d.value);
    if (value === null) continue;
    out.push({ prop: d.prop, value, important: d.important === true });
  }
  return out;
}

function formatDecls(decls) {
  return decls
    .map((d) => `${d.prop}: ${d.value}${d.important ? ' !important' : ''}`)
    .join('; ');
}

function declValue(decls, propLower) {
  for (let i = decls.length - 1; i >= 0; i -= 1) {
    if (decls[i].prop.toLowerCase() === propLower) return decls[i].value;
  }
  return null;
}

function winningInlineDecl(decls, propLower) {
  let best = null;
  for (const d of decls) {
    if (!d || typeof d.prop !== 'string') continue;
    if (d.prop.toLowerCase() !== propLower) continue;
    if (!best) {
      best = d;
    } else if (d.important && !best.important) {
      best = d;
    } else if (d.important === best.important) {
      best = d;
    }
  }
  return best;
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
    out.opacity = fmtNum(clamp01(Number.isFinite(op) ? op : 1));
    out[RECORD_NORMALIZED] = true;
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

function readResolverEntry(resolver, node) {
  if (!resolver || typeof resolver !== 'object') return null;
  let cache;
  try { cache = resolver._cache; } catch { return null; }
  if (!(cache instanceof Map)) return null;
  let entry;
  try { entry = cache.get(node); } catch { return null; }
  return entry && typeof entry === 'object' ? entry : null;
}

function readResolverCascaded(resolver, node) {
  const entry = readResolverEntry(resolver, node);
  if (!entry || !(entry.effective instanceof Map)) return null;
  const out = {};
  for (const prop of PRESENTATION_PROPS) {
    if (prop === 'color' || prop === 'opacity') continue;
    if (!entry.effective.has(prop)) continue;
    const v = entry.effective.get(prop);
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
    const raw = resolveStyle.resolveNode(node);
    const base = normalizeResolved(raw);
    if (base && base[RECORD_NORMALIZED]) {
      const entry = readResolverEntry(resolveStyle, node);
      base[RECORD_OPACITY_CASCADE] = Boolean(
        entry && entry.effective instanceof Map && entry.effective.has('opacity'),
      );
    }
    const cascaded = readResolverCascaded(resolveStyle, node);
    if (!cascaded) return base;
    if (!base) return cascaded;
    return Object.assign({}, cascaded, base);
  }
  if (typeof resolveStyle.get === 'function') {
    let v;
    try { v = resolveStyle.get(node); } catch { return null; }
    return normalizeResolved(v ?? null);
  }
  return null;
}

function normalizeColorCandidate(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  const l = s.toLowerCase();
  if (l === 'inherit' || l === 'unset' || l === 'currentcolor') return l;
  if (l === 'initial') return 'initial';
  return sanitizeCssPaintValue(s);
}

function serializeStyleElement(node, ctx, tag) {
  let text = '';
  for (const child of childrenOf(node)) {
    if (child && child.nodeType === 3) text += textDataOf(child);
  }
  const decoded = decodeCssForScan(text);
  if (/@import\b/i.test(decoded)
    || /expression\s*\(/i.test(decoded)
    || /(?:javascript|vbscript|livescript)\s*:/i.test(decoded)
    || /(?:^|[;{\s])(?:behavior|-moz-binding|binding)\s*:/i.test(decoded)) {
    return '';
  }
  const scan = scanCssUrls(decoded);
  if (scan.malformed) return '';
  for (const u of scan.urls) {
    if (!isSafeFragmentUrl(u.target)) return '';
  }
  const attrs = buildAttrMap(node, ctx);
  const decls = sanitizeStyleDecls(collectInlineDecls(node));
  let attrStr = '';
  for (const entry of attrs.values()) {
    attrStr += ` ${entry.name}="${escapeAttr(entry.value)}"`;
  }
  if (decls.length > 0) attrStr += ` style="${escapeAttr(formatDecls(decls))}"`;
  if (!text.trim()) return `<${tag}${attrStr}></${tag}>`;
  return `<${tag}${attrStr}>${escapeText(text)}</${tag}>`;
}

function serializeChildNode(node, ctx, inheritedColor, depth, ancestors) {
  if (!node || typeof node !== 'object') return '';
  if (node.nodeType === 3) return escapeText(textDataOf(node));
  if (node.nodeType === 1) {
    return serializeElement(node, ctx, inheritedColor, depth, ancestors, false);
  }
  if (node.nodeType === 11 || node.nodeType === 9) {
    if (depth > MAX_DEPTH) {
      throw new RangeError(`serializeSvgNode: subtree exceeds max depth ${MAX_DEPTH}`);
    }
    if (ancestors.has(node)) {
      throw new TypeError('serializeSvgNode: cyclic subtree detected');
    }
    ancestors.add(node);
    let s = '';
    try {
      for (const c of childrenOf(node)) {
        s += serializeChildNode(c, ctx, inheritedColor, depth + 1, ancestors);
      }
    } finally {
      ancestors.delete(node);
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

function authoredOpacityOverrideNeeded(inlineDecls, attrs, computed) {
  const winner = winningInlineDecl(inlineDecls, 'opacity');
  if (winner) {
    const parsed = parseOpacityValue(winner.value);
    if (parsed === null || Math.abs(parsed - computed) > 0.0005) return true;
  }
  const attr = attrs.get('opacity');
  if (attr) {
    const parsed = parseOpacityValue(attr.value);
    if (parsed === null || Math.abs(parsed - computed) > 0.0005) return true;
  }
  return false;
}

function inlineSuppliesPaintValue(inlineDecls, prop, resolvedValue) {
  const winner = winningInlineDecl(inlineDecls, prop);
  if (!winner) return false;
  const a = winner.value.trim();
  const b = resolvedValue.trim();
  if (a === b) return true;
  return a.toLowerCase() === 'currentcolor' && b.toLowerCase() === 'currentcolor';
}

function serializeElement(node, ctx, inheritedColor, depth, ancestors, isRoot) {
  const lower = tagLowerOf(node);
  if (DROP_TAGS.has(lower)) return '';
  if (depth > MAX_DEPTH) {
    throw new RangeError(`serializeSvgNode: subtree exceeds max depth ${MAX_DEPTH}`);
  }
  if (ancestors.has(node)) {
    throw new TypeError('serializeSvgNode: cyclic subtree detected');
  }
  const tagInfo = resolveElementTag(node);
  if (!tagInfo) return '';
  if (lower === 'style') return serializeStyleElement(node, ctx, tagInfo.tag);

  const resolved = resolveStyleFor(node, ctx.resolveStyle);
  const inlineDecls = sanitizeStyleDecls(collectInlineDecls(node));
  const attrs = buildAttrMap(node, ctx);

  const inlineColor = declValue(inlineDecls, 'color');
  const attrColor = attrs.has('color') ? attrs.get('color').value : null;
  let effectiveColor = inheritedColor;
  let ownColor = resolved && resolved.color !== undefined
    ? normalizeColorCandidate(resolved.color)
    : null;
  if (ownColor === null) ownColor = normalizeColorCandidate(inlineColor);
  if (ownColor === null) ownColor = normalizeColorCandidate(attrColor);
  if (ownColor !== null) {
    if (ownColor === 'inherit' || ownColor === 'unset' || ownColor === 'currentcolor') {
      effectiveColor = inheritedColor;
    } else if (ownColor === 'initial') {
      effectiveColor = DEFAULT_COLOR;
    } else {
      effectiveColor = ownColor;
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
        if (prop === 'opacity'
          && resolved[RECORD_NORMALIZED]
          && n >= 0.9995) {
          if (resolved[RECORD_OPACITY_CASCADE] === false) continue;
          if (!authoredOpacityOverrideNeeded(inlineDecls, attrs, n)) continue;
        }
        v = fmtNum(n);
      } else {
        const safe = sanitizeCssPaintValue(v);
        if (safe === null) continue;
        if (prop !== 'color' && inlineSuppliesPaintValue(inlineDecls, prop, safe)) {
          const attrEntry = attrs.get(prop);
          if (!attrEntry || attrEntry.value.trim() === safe) continue;
        }
        v = bakeCurrentColor(safe, effectiveColor);
      }
      if (v === '') continue;
      overrides.set(prop, v);
    }
  }
  let finalInlineDecls = inlineDecls;
  if (overrides.size > 0) {
    finalInlineDecls = finalInlineDecls.filter((d) => !overrides.has(d.prop.toLowerCase()));
  }
  finalInlineDecls = finalInlineDecls.map((d) => (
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
  try {
    for (const child of childrenOf(node)) {
      inner += serializeChildNode(child, ctx, effectiveColor, depth + 1, ancestors);
    }
  } finally {
    ancestors.delete(node);
  }

  if (isRoot) {
    applyRootDim(attrs, 'width', ctx.width, ctx.derived.width);
    applyRootDim(attrs, 'height', ctx.height, ctx.derived.height);
    if (ctx.color !== null
      && !attrs.has('color')
      && declValue(finalInlineDecls, 'color') === null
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
  if (finalInlineDecls.length > 0) {
    attrStr += ` style="${escapeAttr(formatDecls(finalInlineDecls))}"`;
  }

  const tag = tagInfo.tag;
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
    if (isCurrentColorValue(t)) {
      color = null;
    } else {
      const safeColor = sanitizeCssPaintValue(t);
      if (safeColor === null) {
        throw new TypeError('serializeSvgNode: color must be a safe CSS color value');
      }
      color = safeColor;
    }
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
