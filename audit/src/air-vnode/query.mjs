/**
 * 选择器查询：tag、#id、.class、[attr]、[attr="v"]、* 与后代/`>`/`+`/`~` 组合、
 * 逗号列表、`:not(simple)`、`:first-child`、`:last-child`、`:nth-child(n)`。
 * 不支持的伪类会抛 TypeError（调用方需知晓支持范围）。
 * 匹配基于虚拟树自身状态，不访问宿主全局。
 */
import { parseClassList } from './helpers.mjs';

function isElement(n) { return n && n.nodeType === 1; }
function readAttr(el, name) {
  if (typeof el.getAttribute === 'function') return el.getAttribute(name);
  return null;
}

export function parseAttrSelector(inner) {
  const s = inner.trim();
  const m = /^([\w-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'\]]+))\s*)?$/.exec(s);
  if (!m) throw new TypeError(`unsupported attribute selector [${inner}]`);
  const value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : null;
  return { name: m[1], value };
}
export function parseCompound(text) {
  const compound = { tag: null, id: null, classes: [], attrs: [], pseudos: [] };
  let i = 0;
  const s = String(text);
  while (i < s.length) {
    const ch = s[i];
    if (ch === '*') { compound.tag = '*'; i++; continue; }
    if (ch === '#') {
      const m = /^#([\w-]+)/.exec(s.slice(i));
      if (!m) throw new TypeError(`invalid id selector in "${text}"`);
      compound.id = m[1]; i += m[0].length; continue;
    }
    if (ch === '.') {
      const m = /^\.([\w-]+)/.exec(s.slice(i));
      if (!m) throw new TypeError(`invalid class selector in "${text}"`);
      compound.classes.push(m[1]); i += m[0].length; continue;
    }
    if (ch === '[') {
      const end = findClosingBracket(s, i);
      compound.attrs.push(parseAttrSelector(s.slice(i + 1, end)));
      i = end + 1; continue;
    }
    if (ch === ':') {
      const rest = s.slice(i);
      const m = /^:([\w-]+)(?:\(([^)]*)\))?/.exec(rest);
      if (!m) throw new TypeError(`invalid pseudo-class in "${text}"`);
      const name = m[1].toLowerCase();
      const arg = m[2] !== undefined ? m[2].trim() : null;
      if (name === 'not') {
        if (arg == null || arg === '') throw new TypeError(':not() requires a simple selector argument');
        compound.pseudos.push({ name, arg: parseCompound(arg) });
      } else if (name === 'first-child' || name === 'last-child') {
        if (arg !== null) throw new TypeError(`:${name} takes no argument`);
        compound.pseudos.push({ name });
      } else if (name === 'nth-child') {
        if (arg == null || !/^[+-]?\d+$/.test(arg) || Number(arg) < 1) {
          throw new TypeError(':nth-child() supports only a positive integer argument');
        }
        compound.pseudos.push({ name, n: Number(arg) });
      } else {
        throw new TypeError(`unsupported pseudo-class :${name}`);
      }
      i += m[0].length; continue;
    }
    const m = /^[a-zA-Z][\w-]*/.exec(s.slice(i));
    if (m) { compound.tag = m[0].toUpperCase(); i += m[0].length; continue; }
    throw new TypeError(`unsupported selector syntax at "${s.slice(i)}" in "${text}"`);
  }
  return compound;
}
function findClosingBracket(s, start) {
  let quote = null;
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === ']') return i;
  }
  throw new TypeError('unterminated "[" in selector');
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
  if (!s) throw new TypeError('selector must not be empty');
  return splitTopLevel(s, ',').map((part) => {
    const t = part.trim();
    if (!t) throw new TypeError('empty selector in list');
    return parseComplexSelector(t);
  });
}
/** 解析一个复杂选择器为 [{combinator, compound}]，首项 combinator 为 null。 */
export function parseComplexSelector(text) {
  const s = String(text);
  const parts = [];
  let i = 0;
  let combinator = null;
  let sawSpace = false;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { sawSpace = true; i++; continue; }
    if (ch === '>' || ch === '+' || ch === '~') {
      if (parts.length === 0) throw new TypeError(`selector must not start with combinator "${ch}"`);
      if (combinator !== null) throw new TypeError(`duplicate combinator in "${text}"`);
      combinator = ch; i++; sawSpace = false; continue;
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
    if (!compoundText) throw new TypeError(`invalid selector "${text}"`);
    const comb = parts.length === 0 ? null : (combinator || ' ');
    parts.push({ combinator: comb, compound: parseCompound(compoundText) });
    combinator = null; sawSpace = false;
  }
  if (combinator !== null) throw new TypeError(`selector "${text}" ends with a combinator`);
  if (parts.length === 0) throw new TypeError('empty selector');
  return parts;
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
export function matchesCompound(el, compound) {
  if (!isElement(el)) return false;
  if (compound.tag && compound.tag !== '*' && el.tagName !== compound.tag) return false;
  if (compound.id !== null && readAttr(el, 'id') !== compound.id) return false;
  if (compound.classes.length) {
    const have = new Set(parseClassList(readAttr(el, 'class') ?? ''));
    for (const c of compound.classes) if (!have.has(c)) return false;
  }
  for (const a of compound.attrs) {
    const v = readAttr(el, a.name);
    if (v === null) return false;
    if (a.value !== null && v !== a.value) return false;
  }
  for (const p of compound.pseudos) {
    if (p.name === 'not') {
      if (matchesCompound(el, p.arg)) return false;
    } else if (p.name === 'first-child') {
      const sibs = elementSiblings(el);
      if (sibs[0] !== el) return false;
    } else if (p.name === 'last-child') {
      const sibs = elementSiblings(el);
      if (sibs[sibs.length - 1] !== el) return false;
    } else if (p.name === 'nth-child') {
      const sibs = elementSiblings(el);
      if (sibs.indexOf(el) + 1 !== p.n) return false;
    }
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
export function queryAll(root, selector, includeRoot) {
  const groups = parseSelectorGroup(selector);
  return collectElements(root, includeRoot).filter((el) => matchesAnyGroup(el, groups));
}
export function queryOne(root, selector, includeRoot) {
  const groups = parseSelectorGroup(selector);
  for (const el of collectElements(root, includeRoot)) {
    if (matchesAnyGroup(el, groups)) return el;
  }
  return null;
}
export function matchesElement(el, selector) {
  return matchesAnyGroup(el, parseSelectorGroup(selector));
}
