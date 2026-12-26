/**
 * 选择器查询引擎：tag、#id、.class、[attr 及 = / ~= / |= / ^= / $= / *= 运算]、
 * `*` 与后代/`>`/`+`/`~` 组合、逗号列表、`:not(simple)`、`:first-child`、`:last-child`、
 * `:only-child`、`:nth-child(an+b|odd|even)`、`:nth-last-child(...)`、
 * `:hover`/`:active`/`:focus`/`:focus-visible`/`:focus-within`/`:visited`/`:target`、
 * `:checked`/`:disabled`/`:enabled`/`:required`/`:optional` 等状态伪类。
 *
 * 语法错误抛 SelectorSyntaxError（TypeError 子类，带 code='ERR_SELECTOR_SYNTAX'）；
 * 合法但未实现的伪类/伪元素不抛错，匹配结果按「不匹配」处理（querySelector 返回 null，
 * querySelectorAll 返回空列表）。编译结果按选择器字符串缓存；纯 #id 列表走 id 索引快路径。
 */
import { parseClassList } from './helpers.mjs';

export class SelectorSyntaxError extends TypeError {
  constructor(message, selector) {
    super(message);
    this.name = 'SelectorSyntaxError';
    this.code = 'ERR_SELECTOR_SYNTAX';
    if (selector !== undefined) this.selector = selector;
  }
}

function isElement(n) { return !!(n && n.nodeType === 1); }
function readAttr(el, name) {
  if (typeof el.getAttribute === 'function') return el.getAttribute(name);
  return null;
}
function hasAttr(el, name) {
  if (typeof el.hasAttribute === 'function') return el.hasAttribute(name);
  return readAttr(el, name) !== null;
}
function hasPseudo(el, name) {
  return !!(el && el._pseudo && typeof el._pseudo.has === 'function' && el._pseudo.has(name));
}
function isDisabled(el) {
  if (hasPseudo(el, 'disabled')) return true;
  if (el && el.disabled === true) return true;
  return hasAttr(el, 'disabled');
}
function isChecked(el) {
  if (hasPseudo(el, 'checked')) return true;
  if (el && el.checked === true) return true;
  return hasAttr(el, 'checked');
}

const ATTR_SELECTOR_RE = /^([^\s=~^$*|\]]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s"'\]]+))\s*)?$/;
export function parseAttrSelector(inner, selector) {
  const s = String(inner).trim();
  const m = ATTR_SELECTOR_RE.exec(s);
  if (!m) throw new SelectorSyntaxError(`malformed attribute selector [${inner}]`, selector);
  const op = m[2] !== undefined ? m[2] : null;
  const value = m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : m[5] !== undefined ? m[5] : null;
  return { name: m[1], op, value };
}

export function parseNth(arg, selector) {
  const s = String(arg == null ? '' : arg).trim().toLowerCase().replace(/\s+/g, '');
  if (s === '') throw new SelectorSyntaxError('empty :nth-child() argument', selector);
  if (s === 'odd') return { a: 2, b: 1 };
  if (s === 'even') return { a: 2, b: 0 };
  if (/^[+-]?\d+$/.test(s)) return { a: 0, b: Number(s) };
  const m = /^([+-]?\d*)n(?:([+-]\d+))?$/.exec(s);
  if (!m) throw new SelectorSyntaxError(`invalid :nth-child() argument "${arg}"`, selector);
  let a;
  if (m[1] === '' || m[1] === '+') a = 1;
  else if (m[1] === '-') a = -1;
  else a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : 0;
  return { a, b };
}
function matchNth(index1Based, a, b) {
  if (a === 0) return index1Based === b;
  const diff = index1Based - b;
  if (diff % a !== 0) return false;
  return diff / a >= 0;
}

const STATE_PSEUDOS = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within', 'visited', 'target',
  'checked', 'disabled', 'enabled', 'required', 'optional', 'indeterminate',
  'default', 'read-only', 'read-write', 'placeholder-shown', 'autofill',
  'user-invalid', 'user-valid',
]);
const STRUCTURAL_PSEUDOS = new Set(['first-child', 'last-child', 'only-child', 'nth-child', 'nth-last-child']);

function findClosingBracket(s, start, selector) {
  let quote = null;
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === ']') return i;
  }
  throw new SelectorSyntaxError('unterminated "[" in selector', selector);
}
function findClosingParen(s, openIdx, selector) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return i; }
  }
  throw new SelectorSyntaxError('unterminated "(" in selector', selector);
}

export function parseCompound(text, selector) {
  const compound = { tag: null, id: null, classes: [], attrs: [], pseudos: [], unsupported: false };
  let i = 0;
  const s = String(text);
  while (i < s.length) {
    const ch = s[i];
    if (ch === '*') { compound.tag = '*'; i++; continue; }
    if (ch === '#') {
      const m = /^#([\w-]+)/.exec(s.slice(i));
      if (!m) throw new SelectorSyntaxError(`invalid id selector in "${text}"`, selector);
      compound.id = m[1]; i += m[0].length; continue;
    }
    if (ch === '.') {
      const m = /^\.([\w-]+)/.exec(s.slice(i));
      if (!m) throw new SelectorSyntaxError(`invalid class selector in "${text}"`, selector);
      compound.classes.push(m[1]); i += m[0].length; continue;
    }
    if (ch === '[') {
      const end = findClosingBracket(s, i, selector);
      compound.attrs.push(parseAttrSelector(s.slice(i + 1, end), selector));
      i = end + 1; continue;
    }
    if (ch === ':') {
      const rest = s.slice(i);
      if (rest[1] === ':') {
        // 伪元素：合法选择器语法，但元素匹配恒不成立（不抛错）。
        const m = /^::([\w-]+)/.exec(rest);
        if (!m) throw new SelectorSyntaxError(`invalid pseudo-element in "${text}"`, selector);
        let consumed = m[0].length;
        if (rest[consumed] === '(') consumed = findClosingParen(rest, consumed, selector) + 1;
        compound.unsupported = true;
        i += consumed; continue;
      }
      const m = /^:([\w-]+)/.exec(rest);
      if (!m) throw new SelectorSyntaxError(`invalid pseudo-class in "${text}"`, selector);
      const name = m[1].toLowerCase();
      let consumed = m[0].length;
      let arg = null;
      if (rest[consumed] === '(') {
        const close = findClosingParen(rest, consumed, selector);
        arg = rest.slice(consumed + 1, close).trim();
        consumed = close + 1;
      }
      if (name === 'not') {
        if (arg == null || arg === '') throw new SelectorSyntaxError(':not() requires a simple selector argument', selector);
        if (splitTopLevel(arg, ',').length > 1) {
          // :not(a, b) 选择器列表语法合法但本实现不展开，按未实现处理。
          compound.unsupported = true;
        } else {
          const inner = parseCompound(arg, selector);
          if (inner.unsupported) compound.unsupported = true;
          compound.pseudos.push({ name, arg: inner });
        }
      } else if (name === 'first-child' || name === 'last-child' || name === 'only-child') {
        if (arg !== null) throw new SelectorSyntaxError(`:${name} takes no argument`, selector);
        compound.pseudos.push({ name });
      } else if (name === 'nth-child' || name === 'nth-last-child') {
        if (arg == null || arg === '') throw new SelectorSyntaxError(`:${name}() requires an argument`, selector);
        const nth = parseNth(arg, selector);
        compound.pseudos.push({ name, a: nth.a, b: nth.b });
      } else if (STATE_PSEUDOS.has(name)) {
        if (arg !== null) throw new SelectorSyntaxError(`:${name} takes no argument`, selector);
        compound.pseudos.push({ name });
      } else {
        // 合法但未实现的伪类（如 :is/:where/:has/:nth-of-type/:dir）：不抛错，按不匹配处理。
        compound.unsupported = true;
      }
      i += consumed; continue;
    }
    const m = /^[a-zA-Z][\w-]*/.exec(s.slice(i));
    if (m) { compound.tag = m[0].toUpperCase(); i += m[0].length; continue; }
    throw new SelectorSyntaxError(`unsupported selector syntax at "${s.slice(i)}" in "${text}"`, selector);
  }
  return compound;
}
function splitTopLevel(text, sep) {
  const out = [];
  let depth = 0; let quote = null; let cur = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    if (c === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out;
}
export function parseSelectorGroup(selector) {
  const s = String(selector == null ? '' : selector).trim();
  if (!s) throw new SelectorSyntaxError('selector must not be empty', selector);
  return splitTopLevel(s, ',').map((part) => {
    const t = part.trim();
    if (!t) throw new SelectorSyntaxError('empty selector in list', selector);
    return parseComplexSelector(t, selector);
  });
}
/** 解析一个复杂选择器为 [{combinator, compound}]，首项 combinator 为 null。 */
export function parseComplexSelector(text, selector) {
  const s = String(text);
  const parts = [];
  let i = 0;
  let combinator = null;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '>' || ch === '+' || ch === '~') {
      if (parts.length === 0) throw new SelectorSyntaxError(`selector must not start with combinator "${ch}"`, selector);
      if (combinator !== null) throw new SelectorSyntaxError(`duplicate combinator in "${text}"`, selector);
      combinator = ch; i++; continue;
    }
    // 读取一个 compound（直到空白或组合符，括号/引号内除外）
    const start = i;
    let depth = 0; let quote = null;
    while (i < s.length) {
      const c = s[i];
      if (quote) { if (c === quote) quote = null; i++; continue; }
      if (c === '"' || c === "'") { quote = c; i++; continue; }
      if (c === '(' || c === '[') { depth++; i++; continue; }
      if (c === ')' || c === ']') { depth--; i++; continue; }
      if (depth === 0 && (/\s/.test(c) || c === '>' || c === '+' || c === '~')) break;
      i++;
    }
    const compoundText = s.slice(start, i);
    if (!compoundText) throw new SelectorSyntaxError(`invalid selector "${text}"`, selector);
    const comb = parts.length === 0 ? null : (combinator || ' ');
    parts.push({ combinator: comb, compound: parseCompound(compoundText, selector) });
    combinator = null;
  }
  if (combinator !== null) throw new SelectorSyntaxError(`selector "${text}" ends with a combinator`, selector);
  if (parts.length === 0) throw new SelectorSyntaxError('empty selector', selector);
  return parts;
}

// ---- 编译缓存 ----
const MAX_SELECTOR_CACHE = 2048;
const COMPILED_SELECTOR_CACHE = new Map();
export function clearSelectorCache() { COMPILED_SELECTOR_CACHE.clear(); }
export function selectorCacheSize() { return COMPILED_SELECTOR_CACHE.size; }
function compileIdList(groups) {
  const ids = [];
  for (const parts of groups) {
    if (parts.length !== 1) return null;
    const c = parts[0].compound;
    if (c.unsupported || c.tag !== null || c.classes.length || c.attrs.length || c.pseudos.length || c.id === null) return null;
    ids.push(c.id);
  }
  return ids.length ? ids : null;
}
export function compileSelector(selector) {
  const key = String(selector == null ? '' : selector);
  const cached = COMPILED_SELECTOR_CACHE.get(key);
  if (cached) return cached;
  let groups;
  try {
    groups = parseSelectorGroup(key);
  } catch (err) {
    if (err instanceof SelectorSyntaxError && err.selector === undefined) err.selector = key;
    throw err;
  }
  const compiled = { groups, idList: compileIdList(groups) };
  if (COMPILED_SELECTOR_CACHE.size >= MAX_SELECTOR_CACHE) COMPILED_SELECTOR_CACHE.clear();
  COMPILED_SELECTOR_CACHE.set(key, compiled);
  return compiled;
}

function elementSiblings(el) {
  if (!el.parentNode) return [el];
  return el.parentNode.childNodes.filter(isElement);
}
function prevElementSibling(el) {
  if (!el.parentNode) return null;
  const kids = el.parentNode.childNodes;
  for (let i = kids.indexOf(el) - 1; i >= 0; i--) {
    if (isElement(kids[i])) return kids[i];
  }
  return null;
}
function matchesPseudo(el, p) {
  if (p.name === 'not') return !matchesCompound(el, p.arg);
  if (p.name === 'first-child') { const sibs = elementSiblings(el); return sibs[0] === el; }
  if (p.name === 'last-child') { const sibs = elementSiblings(el); return sibs[sibs.length - 1] === el; }
  if (p.name === 'only-child') { const sibs = elementSiblings(el); return sibs.length === 1 && sibs[0] === el; }
  if (p.name === 'nth-child') {
    const sibs = elementSiblings(el);
    const idx = sibs.indexOf(el);
    return idx >= 0 && matchNth(idx + 1, p.a, p.b);
  }
  if (p.name === 'nth-last-child') {
    const sibs = elementSiblings(el);
    const idx = sibs.indexOf(el);
    return idx >= 0 && matchNth(sibs.length - idx, p.a, p.b);
  }
  if (p.name === 'checked') return isChecked(el);
  if (p.name === 'disabled') return isDisabled(el);
  if (p.name === 'enabled') return !isDisabled(el);
  if (p.name === 'required') return hasPseudo(el, 'required') || hasAttr(el, 'required');
  if (p.name === 'optional') return !(hasPseudo(el, 'required') || hasAttr(el, 'required'));
  if (p.name === 'focus' || p.name === 'focus-visible' || p.name === 'focus-within') {
    if (hasPseudo(el, p.name)) return true;
    const doc = el.ownerDocument;
    return !!(doc && doc.activeElement === el);
  }
  return hasPseudo(el, p.name);
}
function matchesAttr(el, a) {
  const v = readAttr(el, a.name);
  if (v === null || v === undefined) return false;
  if (a.op === null) return true;
  const val = typeof v === 'string' ? v : String(v);
  switch (a.op) {
    case '=': return val === a.value;
    case '~=': return a.value !== '' && !/\s/.test(a.value) && val.split(/\s+/).includes(a.value);
    case '|=': return val === a.value || val.startsWith(`${a.value}-`);
    case '^=': return a.value !== '' && val.startsWith(a.value);
    case '$=': return a.value !== '' && val.endsWith(a.value);
    case '*=': return a.value !== '' && val.includes(a.value);
    default: return false;
  }
}
export function matchesCompound(el, compound) {
  if (!isElement(el)) return false;
  if (compound.unsupported) return false;
  if (compound.tag && compound.tag !== '*' && el.tagName !== compound.tag) return false;
  if (compound.id !== null && readAttr(el, 'id') !== compound.id) return false;
  if (compound.classes.length) {
    const have = new Set(parseClassList(readAttr(el, 'class') ?? ''));
    for (const c of compound.classes) if (!have.has(c)) return false;
  }
  for (const a of compound.attrs) {
    if (!matchesAttr(el, a)) return false;
  }
  for (const p of compound.pseudos) {
    if (!matchesPseudo(el, p)) return false;
  }
  return true;
}
function matchesComplexAt(el, parts, idx) {
  if (!matchesCompound(el, parts[idx].compound)) return false;
  if (idx === 0) return true;
  const comb = parts[idx].combinator;
  if (comb === '>') {
    const p = el.parentNode;
    return isElement(p) && matchesComplexAt(p, parts, idx - 1);
  }
  if (comb === ' ') {
    let p = el.parentNode;
    while (p) {
      if (isElement(p) && matchesComplexAt(p, parts, idx - 1)) return true;
      p = p.parentNode;
    }
    return false;
  }
  if (comb === '+') {
    const sib = prevElementSibling(el);
    return sib ? matchesComplexAt(sib, parts, idx - 1) : false;
  }
  if (comb === '~') {
    let sib = prevElementSibling(el);
    while (sib) {
      if (matchesComplexAt(sib, parts, idx - 1)) return true;
      sib = prevElementSibling(sib);
    }
    return false;
  }
  return false;
}
export function matchesAnyGroup(el, groups) {
  return groups.some((parts) => matchesComplexAt(el, parts, parts.length - 1));
}
export function collectElements(root, includeRoot) {
  const out = [];
  const walk = (node, includeSelf) => {
    if (includeSelf && isElement(node)) out.push(node);
    if (node && node.childNodes) {
      for (const c of node.childNodes) {
        if (isElement(c)) out.push(c);
        walk(c, false);
      }
    }
  };
  walk(root, includeRoot);
  return out;
}
/** 给结果数组挂上非枚举的 item(index) 方法（NodeList 兼容）。 */
export function makeNodeList(items) {
  const list = Array.isArray(items) ? items.slice() : Array.from(items);
  Object.defineProperty(list, 'item', {
    value: function item(index) {
      const i = Number(index);
      if (!Number.isInteger(i) || i < 0 || i >= this.length) return null;
      return this[i];
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return list;
}

// ---- #id 快路径 ----
function documentOf(node) {
  if (!node) return null;
  if (node.nodeType === 9) return node;
  return node.ownerDocument || null;
}
function isWithinRoot(root, el, includeRoot) {
  if (el === root) return !!includeRoot;
  return typeof root.contains === 'function' ? root.contains(el) : false;
}
function treePath(node) {
  const path = [];
  let cur = node;
  while (cur) { path.push(cur); cur = cur.parentNode; }
  return path.reverse();
}
function compareTreeOrder(a, b) {
  if (a === b) return 0;
  const pa = treePath(a);
  const pb = treePath(b);
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) {
      const parent = pa[i - 1];
      const sibs = parent ? parent.childNodes : [];
      return sibs.indexOf(pa[i]) - sibs.indexOf(pb[i]);
    }
  }
  return pa.length - pb.length;
}
/**
 * 纯 #id 列表命中：返回结果数组；不适用时返回 null 让调用方走全树扫描。
 */
function queryByIdList(root, ids, includeRoot) {
  const doc = documentOf(root);
  if (!doc || typeof doc.getElementById !== 'function') return null;
  if (root.nodeType !== 9 && root.isConnected !== true) return null;
  const hits = [];
  const seen = new Set();
  for (const id of ids) {
    const el = doc.getElementById(id);
    if (!el || !isElement(el)) continue;
    if (!isWithinRoot(root, el, includeRoot)) continue;
    if (!seen.has(el)) { seen.add(el); hits.push(el); }
  }
  if (hits.length > 1) hits.sort(compareTreeOrder);
  return hits;
}
export function queryAll(root, selector, includeRoot) {
  const compiled = compileSelector(selector);
  if (compiled.idList) {
    const fast = queryByIdList(root, compiled.idList, includeRoot);
    if (fast !== null) return makeNodeList(fast);
  }
  const groups = compiled.groups;
  return makeNodeList(collectElements(root, includeRoot).filter((el) => matchesAnyGroup(el, groups)));
}
export function queryOne(root, selector, includeRoot) {
  const compiled = compileSelector(selector);
  if (compiled.idList) {
    const fast = queryByIdList(root, compiled.idList, includeRoot);
    if (fast !== null) return fast.length ? fast[0] : null;
  }
  const groups = compiled.groups;
  for (const el of collectElements(root, includeRoot)) {
    if (matchesAnyGroup(el, groups)) return el;
  }
  return null;
}
export function matchesElement(el, selector) {
  const compiled = compileSelector(selector);
  if (compiled.idList) {
    if (!isElement(el)) return false;
    const id = readAttr(el, 'id');
    return compiled.idList.includes(id);
  }
  return matchesAnyGroup(el, compiled.groups);
}
export { STRUCTURAL_PSEUDOS, STATE_PSEUDOS };
