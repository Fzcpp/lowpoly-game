/**
 * 节点无关小工具：风格属性名互转、class 词法、dataset 键名互转。
 * 这些函数是 nodes.mjs 的内部件，不从 index.mjs 导出。
 */
export function camelToKebab(name) {
  return String(name).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}
export function kebabToCamel(name) {
  return String(name).replace(/-([a-zA-Z])/g, (_m, c) => c.toUpperCase());
}
/** dataset 的 camelCase 属性名 -> `data-` 后的 kebab 段（不含 `data-` 前缀）。 */
export function datasetKeyToAttrKey(prop) {
  return camelToKebab(String(prop));
}
/** `data-kebab` 属性名 -> dataset 的 camelCase 键（不含 `data-` 前缀）。 */
export function attrKeyToDatasetKey(attrName) {
  return kebabToCamel(String(attrName).slice(5));
}
const INVALID_CLASS_RE = /[\s]/;
export function validateClassToken(token) {
  const t = String(token);
  if (t.length === 0) {
    throw new TypeError('class token must not be empty');
  }
  if (INVALID_CLASS_RE.test(t)) {
    throw new TypeError(`class token "${t}" must not contain whitespace`);
  }
  return t;
}
export function parseClassList(className) {
  const out = [];
  const seen = new Set();
  for (const part of String(className == null ? '' : className).split(/\s+/)) {
    if (part && !seen.has(part)) { seen.add(part); out.push(part); }
  }
  return out;
}
export function toCamelStyleProp(name) {
  const s = String(name);
  if (s.startsWith('--')) return s;
  return kebabToCamel(s);
}
export function toKebabStyleProp(name) {
  const s = String(name);
  if (s.startsWith('--')) return s;
  if (s === 'cssFloat') return 'float';
  return camelToKebab(s);
}
