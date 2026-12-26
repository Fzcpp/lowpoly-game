/**
 * 轻量 HTML 解析器（纯 JS，无 DOM 依赖）。
 * 支持：doctype 跳过、注释、引号/无引号属性、自闭合、void 标签、
 * script/style/textarea/title rawtext、实体解码、基础容错
 * （未闭合标签在 EOF 自动收口、孤立结束标签忽略、错层结束标签回退到最近匹配）。
 * 不做 HTML5 的隐式关闭规则（如 <p> 嵌套自动闭合），属已知简化边界。
 */
import { VElement, VText, VComment, VFragment } from './nodes.mjs';
import { decodeEntities } from './serialize.mjs';

// 本地常量副本：nodes.mjs 的 VOID_TAGS/RAWTEXT_TAGS 在循环依赖下可能尚未初始化。
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
const RAWTEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);
export { decodeEntities };
export { VOID_TAGS };
export { RAWTEXT_TAGS };
export const VOID_ELEMENTS = VOID_TAGS;
export const RAWTEXT_ELEMENTS = RAWTEXT_TAGS;

function makeElement(ownerDocument, tagLower) {
  if (ownerDocument && typeof ownerDocument.createElement === 'function') {
    return ownerDocument.createElement(tagLower);
  }
  return new VElement(tagLower);
}
function makeText(ownerDocument, data) {
  if (ownerDocument && typeof ownerDocument.createTextNode === 'function') {
    return ownerDocument.createTextNode(data);
  }
  const t = new VText(data);
  if (ownerDocument) t.ownerDocument = ownerDocument;
  return t;
}
function makeComment(ownerDocument, data) {
  if (ownerDocument && typeof ownerDocument.createComment === 'function') {
    return ownerDocument.createComment(data);
  }
  const c = new VComment(data);
  if (ownerDocument) c.ownerDocument = ownerDocument;
  return c;
}
function append(parent, node) {
  // 解析期直接挂载（绕过 appendChild 的文档登记副作用需保留，故走 appendChild）。
  parent.appendChild(node);
}

function parseStartTag(s, start) {
  // s[start] === '<' 且 s[start+1] 为字母
  let i = start + 1;
  const nameStart = i;
  while (i < s.length && /[A-Za-z0-9\-_]/.test(s[i])) i++;
  const tag = s.slice(nameStart, i).toLowerCase();
  const attrs = [];
  let selfClosing = false;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '>') { i++; break; }
    if (s[i] === '/' && s[i + 1] === '>') { selfClosing = true; i += 2; break; }
    if (s[i] === '/') { i++; continue; }
    const aStart = i;
    while (i < s.length && !/\s/.test(s[i]) && s[i] !== '=' && s[i] !== '>' && s[i] !== '/') i++;
    const attrName = s.slice(aStart, i).toLowerCase();
    while (i < s.length && /\s/.test(s[i])) i++;
    let value = '';
    if (s[i] === '=') {
      i++;
      while (i < s.length && /\s/.test(s[i])) i++;
      const q = s[i];
      if (q === '"' || q === "'") {
        i++;
        const vStart = i;
        while (i < s.length && s[i] !== q) i++;
        value = s.slice(vStart, i);
        if (s[i] === q) i++;
      } else {
        const vStart = i;
        while (i < s.length && !/\s/.test(s[i]) && s[i] !== '>') i++;
        value = s.slice(vStart, i);
        // 无引号值紧跟的 `/>` 视为自闭合标记而非值的一部分（容错处理）。
        if (value.endsWith('/') && s[i] === '>') {
          value = value.slice(0, -1);
          selfClosing = true;
        }
      }
    }
    if (attrName) attrs.push([attrName, decodeEntities(value)]);
  }
  return { tag, attrs, selfClosing, end: i };
}

function findRawtextClose(s, from, tagLower) {
  const needle = `</${tagLower}`;
  const lower = s.toLowerCase();
  const idx = lower.indexOf(needle, from);
  if (idx < 0) return { contentEnd: s.length, after: s.length };
  const gt = s.indexOf('>', idx);
  return { contentEnd: idx, after: gt < 0 ? s.length : gt + 1 };
}

/**
 * 解析 HTML 片段为 VFragment。
 * @param {string} html
 * @param {{ownerDocument?: object}} [options]
 * @returns {VFragment}
 */
export function parseHtmlFragment(html, options = {}) {
  const s = String(html == null ? '' : html);
  const ownerDocument = options && options.ownerDocument ? options.ownerDocument : null;
  const fragment = new VFragment();
  if (ownerDocument) fragment.ownerDocument = ownerDocument;
  const stack = [fragment];
  const top = () => stack[stack.length - 1];
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i + 4);
      const data = end < 0 ? s.slice(i + 4) : s.slice(i + 4, end);
      append(top(), makeComment(ownerDocument, data));
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (s.startsWith('<!', i) || s.startsWith('<?', i)) {
      const gt = s.indexOf('>', i);
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    if (s.startsWith('</', i)) {
      let j = i + 2;
      while (j < n && /\s/.test(s[j])) j++;
      const nameStart = j;
      while (j < n && /[A-Za-z0-9\-_]/.test(s[j])) j++;
      const name = s.slice(nameStart, j).toLowerCase();
      const gt = s.indexOf('>', j);
      i = gt < 0 ? n : gt + 1;
      if (!name) continue;
      // 回退到最近的同名打开元素并连同其上层一并关闭；找不到则忽略。
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k]._tagLower === name) { stack.length = k; break; }
      }
      continue;
    }
    if (s[i] === '<' && /[A-Za-z]/.test(s[i + 1] || '')) {
      const parsed = parseStartTag(s, i);
      const el = makeElement(ownerDocument, parsed.tag);
      for (const [name, value] of parsed.attrs) {
        // setAttribute 已做实体外写入；值此处已解码，保持一致。
        el.setAttribute(name, value);
      }
      append(top(), el);
      i = parsed.end;
      if (parsed.selfClosing || VOID_TAGS.has(parsed.tag)) {
        continue;
      }
      if (RAWTEXT_TAGS.has(parsed.tag)) {
        const close = findRawtextClose(s, i, parsed.tag);
        const raw = s.slice(i, close.contentEnd);
        if (raw) append(el, makeText(ownerDocument, raw));
        i = close.after;
        continue;
      }
      stack.push(el);
      continue;
    }
    // 纯文本：读到下一个 '<' 或 EOF（孤立 '<' 也按文本字符并入）。
    let j = i;
    if (s[j] === '<') j++;
    while (j < n && s[j] !== '<') j++;
    const rawText = s.slice(i, j);
    if (rawText) append(top(), makeText(ownerDocument, decodeEntities(rawText)));
    i = j;
  }
  return fragment;
}
