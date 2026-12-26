/**
 * 纯 JS HTML 序列化与实体辅助（无 DOM 依赖，可浏览器/wx 复用）。
 * 注意：本文件为实现细节，公开的 parse/serialize 入口在 html-parser.mjs，
 * 不从 index.mjs 再导出，以免污染契约面。
 */
export function escapeText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}
const NAMED_ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', hellip: '\u2026',
  mdash: '\u2014', ndash: '\u2013', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab', raquo: '\u00bb',
});
const VOID_TAGS_FOR_SERIALIZE = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const RAWTEXT_TAGS_FOR_SERIALIZE = new Set(['script', 'style', 'textarea', 'title']);
export function serializeNode(node) {
  if (!node) return '';
  if (node.nodeType === 3) return escapeText(node.data ?? '');
  if (node.nodeType === 8) return `<!--${node.data ?? ''}-->`;
  if (node.nodeType === 11) return (node.childNodes || []).map(serializeNode).join('');
  if (node.nodeType === 9) return (node.childNodes || []).map(serializeNode).join('');
  if (node.nodeType === 1) {
    const tag = String(node._tagLower || node.tagName || 'div').toLowerCase();
    let attrs = '';
    const names = typeof node.getAttributeNames === 'function' ? node.getAttributeNames() : [];
    for (const name of names) {
      const v = typeof node.getAttribute === 'function' ? node.getAttribute(name) : '';
      attrs += ` ${name}="${escapeAttr(v ?? '')}"`;
    }
    // class/style 若以反射形式存在但不在 _attrs 中（极少数路径）兜底补齐。
    if (typeof node.getAttribute === 'function') {
      if (!names.includes('class')) {
        const c = node.getAttribute('class');
        if (c) attrs += ` class="${escapeAttr(c)}"`;
      }
      if (!names.includes('style') && node.style && node.style.cssText) {
        attrs += ` style="${escapeAttr(node.style.cssText)}"`;
      }
    }
    if (VOID_TAGS_FOR_SERIALIZE.has(tag)) return `<${tag}${attrs}>`;
    const raw = RAWTEXT_TAGS_FOR_SERIALIZE.has(tag);
    const inner = (node.childNodes || []).map((c) => {
      if (raw && c.nodeType === 3) return String(c.data ?? '');
      return serializeNode(c);
    }).join('');
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }
  return '';
}
export function decodeEntities(input) {
  const s = String(input);
  return s.replace(/&(#(?:x|X)[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === '#') {
      const cp = body[1] === 'x' || body[1] === 'X'
        ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return m;
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : m;
  });
}
