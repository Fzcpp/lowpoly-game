/**
 * 节点无关小工具：风格属性名互转、class 词法、dataset 键名互转、
 * SVG 属性大小写白名单。这些函数是 nodes.mjs/html-parser.mjs 的内部件，
 * 不从 index.mjs 导出。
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

/**
 * SVG 属性大小写白名单（HTML 解析器会把属性名小写化，SVG 属性需还原 camelCase）。
 * 键为全小写形式，值为规范大小写。
 */
export const SVG_ATTR_CASE_MAP = Object.freeze({
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  clippath: 'clipPath',
  clippathunits: 'clipPathUnits',
  basefrequency: 'baseFrequency',
  stddeviation: 'stdDeviation',
  stitchtiles: 'stitchTiles',
  markerwidth: 'markerWidth',
  markerheight: 'markerHeight',
  markerunits: 'markerUnits',
  refx: 'refX',
  refy: 'refY',
  patternunits: 'patternUnits',
  patterncontentunits: 'patternContentUnits',
  patterntransform: 'patternTransform',
  textlength: 'textLength',
  lengthadjust: 'lengthAdjust',
  startoffset: 'startOffset',
  spreadmethod: 'spreadMethod',
  filterunits: 'filterUnits',
  primitiveunits: 'primitiveUnits',
  maskunits: 'maskUnits',
  maskcontentunits: 'maskContentUnits',
  xchannelselector: 'xChannelSelector',
  ychannelselector: 'yChannelSelector',
  viewtarget: 'viewTarget',
  zoomandpan: 'zoomAndPan',
  numoctaves: 'numOctaves',
  diffuseconstant: 'diffuseConstant',
  specularconstant: 'specularConstant',
  specularexponent: 'specularExponent',
  surfacescale: 'surfaceScale',
  kernelmatrix: 'kernelMatrix',
  kernelunitlength: 'kernelUnitLength',
  targetx: 'targetX',
  targety: 'targetY',
  edgemode: 'edgeMode',
  preservealpha: 'preserveAlpha',
  tablevalues: 'tableValues',
  pathlength: 'pathLength',
  attributename: 'attributeName',
  attributetype: 'attributeType',
  repeatcount: 'repeatCount',
  repeatdur: 'repeatDur',
  calcmode: 'calcMode',
  keytimes: 'keyTimes',
  keysplines: 'keySplines',
  keypoints: 'keyPoints',
  systemlanguage: 'systemLanguage',
  requiredfeatures: 'requiredFeatures',
  requiredextensions: 'requiredExtensions',
  pointsatx: 'pointsAtX',
  pointsaty: 'pointsAtY',
  pointsatz: 'pointsAtZ',
  limitingconeangle: 'limitingConeAngle',
  filterres: 'filterRes',
});

/**
 * 属性名规范化：HTML 元素一律小写；SVG 上下文按白名单还原 camelCase。
 * @param {string} name
 * @param {boolean} isSvg
 * @returns {string}
 */
export function canonicalAttrName(name, isSvg) {
  const lower = String(name).toLowerCase();
  if (isSvg) {
    const mapped = SVG_ATTR_CASE_MAP[lower];
    if (mapped) return mapped;
  }
  return lower;
}
