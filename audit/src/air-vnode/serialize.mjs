/**
 * 纯 JS HTML 序列化与实体辅助（无 DOM 依赖，可浏览器/wx 复用）。
 * rawtext（script/style）内容原样输出；RCDATA（textarea/title）按文本转义，
 * 以便再次解析时实体解码回原文。公开的 parse/serialize 入口在 html-parser.mjs。
 */
export function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}
const NAMED_ENTITIES = Object.freeze({
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'", nbsp: '\u00a0',
  copy: '\u00a9', COPY: '\u00a9', reg: '\u00ae', REG: '\u00ae', trade: '\u2122', hellip: '\u2026',
  mdash: '\u2014', ndash: '\u2013', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb',
});
const VOID_TAGS_FOR_SERIALIZE = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const RAWTEXT_TAGS_FOR_SERIALIZE = new Set(['script', 'style']);
const RCDATA_TAGS_FOR_SERIALIZE = new Set(['textarea', 'title']);
export function serializeNode(node) {
  if (!node) return '';
  if (node.nodeType === 3) return escapeText(node.data ?? '');
  if (node.nodeType === 4) return `<![CDATA[${node.data ?? ''}]]>`;
  if (node.nodeType === 8) return `<!--${node.data ?? ''}-->`;
  if (node.nodeType === 11) return (node.childNodes || []).map(serializeNode).join('');
  if (node.nodeType === 9) return (node.childNodes || []).map(serializeNode).join('');
  if (node.nodeType === 1) {
    const isSvg = node._svgNamespace === true;
    const tag = typeof node._tagCanonical === 'string'
      ? node._tagCanonical
      : String(node._tagLower || node.tagName || 'div').toLowerCase();
    const tagLower = String(node._tagLower || tag).toLowerCase();
    let attrs = '';
    if (node._attrs && typeof node._attrs.entries === 'function') {
      for (const [name, value] of node._attrs) attrs += ` ${name}="${escapeAttr(value ?? '')}"`;
    } else {
      const names = typeof node.getAttributeNames === 'function' ? node.getAttributeNames() : [];
      for (const name of names) {
        const v = typeof node.getAttribute === 'function' ? node.getAttribute(name) : '';
        attrs += ` ${name}="${escapeAttr(v ?? '')}"`;
      }
    }
    const raw = !isSvg && RAWTEXT_TAGS_FOR_SERIALIZE.has(tagLower);
    const rcdata = !isSvg && RCDATA_TAGS_FOR_SERIALIZE.has(tagLower);
    const kids = node.childNodes || [];
    const inner = kids.map((c) => {
      if (raw && (c.nodeType === 3 || c.nodeType === 4)) return String(c.data ?? '');
      if (rcdata && c.nodeType === 3) return escapeText(c.data ?? '');
      return serializeNode(c);
    }).join('');
    if (!isSvg && VOID_TAGS_FOR_SERIALIZE.has(tagLower) && !kids.length) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }
  return '';
}
/*
 * HTML numeric-reference C1 remap (0x80-0x9F windows-1252 table).
 * Unlisted C1 points (0x81,0x8D,0x8F,0x90,0x9D) stay as-is per spec.
 */
const C1_REMAP = Object.freeze({
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
  0x9e: 0x017e, 0x9f: 0x0178,
});
/*
 * Legacy named references decodable without a trailing semicolon
 * (HTML named-reference table entries lacking ';'). Text context decodes
 * them; inside attribute values they stay literal when followed by
 * alphanumeric or '=' (spec in-attribute rule) — see decodeEntities opts.
 */
const LEGACY_NAMED_ENTITIES = Object.freeze({
  amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>',
  quot: '"', QUOT: '"', copy: '\u00a9', COPY: '\u00a9',
  reg: '\u00ae', REG: '\u00ae', nbsp: '\u00a0',
});
function mapNumericRef(cp) {
  // HTML tokenization: NUL, surrogates and out-of-range -> U+FFFD; C1 -> table.
  if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return '\uFFFD';
  const mapped = cp >= 0x80 && cp <= 0x9f ? (C1_REMAP[cp] ?? cp) : cp;
  try { return String.fromCodePoint(mapped); } catch { return '\uFFFD'; }
}
export function decodeEntities(input, opts) {
  const s = String(input);
  const inAttribute = !!(opts && opts.inAttribute);
  // Single linear pass: semicolon forms first, then legacy/numeric-nosemi.
  let out = '';
  let i = 0;
  while (i < s.length) {
    const amp = s.indexOf('&', i);
    if (amp < 0) { out += s.slice(i); break; }
    out += s.slice(i, amp);
    const rest = s.slice(amp);
    let m = /^&(#(?:x|X)[0-9a-fA-F]+|#\d+);/.exec(rest);
    if (m) {
      const body = m[1];
      const cp = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      out += mapNumericRef(cp);
      i = amp + m[0].length;
      continue;
    }
    m = /^&([a-zA-Z][a-zA-Z0-9]*);/.exec(rest);
    if (m && Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, m[1])) {
      out += NAMED_ENTITIES[m[1]];
      i = amp + m[0].length;
      continue;
    }
    // Numeric reference without semicolon (parse error, still consumed).
    m = /^&(#(?:x|X)[0-9a-fA-F]+|#\d+)/.exec(rest);
    if (m) {
      const body = m[1];
      const cp = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      out += mapNumericRef(cp);
      i = amp + m[0].length;
      continue;
    }
    // Legacy named reference without semicolon: longest table prefix wins.
    let matched = null;
    for (const name of Object.keys(LEGACY_NAMED_ENTITIES)) {
      if (rest.startsWith(`&${name}`) && (!matched || name.length > matched.length)) matched = name;
    }
    if (matched) {
      const after = rest[matched.length + 1];
      const blocked = inAttribute && after !== undefined && /[0-9A-Za-z=]/.test(after);
      if (!blocked) {
        out += LEGACY_NAMED_ENTITIES[matched];
        i = amp + matched.length + 1;
        continue;
      }
    }
    out += '&';
    i = amp + 1;
  }
  return out;
}
