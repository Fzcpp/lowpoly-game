/**
 * VNode/VElement/VText/VComment/VFragment 核心类。
 *
 * 关键设计：
 * - 脏通知走 ownerDocument 的入队口（见 document.mjs 的 _enqueueDirty），
 *   本文件只产出掩码并委托，不重复实现队列逻辑；
 * - id 索引由 document 维护，节点侧只在 setAttribute('id') / id setter 时
 *   通知 document 更新索引（见 _notifyIdChange）；
 * - className/classList、dataset、style 都通过统一的 _setAttrRaw/_enqueueDirty 写回，
 *   保证三者与 attributes 表永远一致。
 */
import { DIRTY } from '../air-contracts/index.mjs';
import { validateClassToken, parseClassList, datasetKeyToAttrKey, attrKeyToDatasetKey } from './helpers.mjs';
import { createStyleDeclaration } from './style.mjs';
import { addListener, removeListener, dispatchTo, VEvent } from './events.mjs';
import { parseHtmlFragment } from './html-parser.mjs';
import { serializeNode } from './serialize.mjs';
import { queryAll, queryOne, matchesElement, collectElements } from './query.mjs';

export const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);
export const RAWTEXT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

let nextNodeId = 1;
export function _allocNodeId() { return nextNodeId++; }
export function _resetNodeIdCounterForTests() { nextNodeId = 1; }

/** 内部的树结构变更登记（父子双向）。所有公开 insert/remove 都走这里。 */
function linkChild(parent, child, index) {
  child.parentNode = parent;
  if (index === undefined || index === null || index >= parent.childNodes.length) {
    parent.childNodes.push(child);
  } else {
    parent.childNodes.splice(Math.max(0, index), 0, child);
  }
}
function unlinkChild(parent, child) {
  const i = parent.childNodes.indexOf(child);
  if (i >= 0) parent.childNodes.splice(i, 1);
  child.parentNode = null;
}
function isAncestor(maybeAncestor, node) {
  let cur = node;
  while (cur) { if (cur === maybeAncestor) return true; cur = cur.parentNode; }
  return false;
}
function assertNodeArg(node, label) {
  if (!node || typeof node !== 'object' || typeof node.nodeType !== 'number' || !Array.isArray(node.childNodes)) {
    throw new TypeError(`${label} must be a VNode`);
  }
}

export class VNode {
  constructor(nodeType, nodeName) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.nodeId = _allocNodeId();
    this.parentNode = null;
    this.childNodes = [];
    this.ownerDocument = null;
    this.flags = 0;
    this._listenersOwner = this;
  }
  get parentElement() {
    const p = this.parentNode;
    return p && p.nodeType === 1 ? p : null;
  }
  get firstChild() { return this.childNodes.length ? this.childNodes[0] : null; }
  get lastChild() { return this.childNodes.length ? this.childNodes[this.childNodes.length - 1] : null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    const i = sibs.indexOf(this);
    return i >= 0 && i + 1 < sibs.length ? sibs[i + 1] : null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    const sibs = this.parentNode.childNodes;
    const i = sibs.indexOf(this);
    return i > 0 ? sibs[i - 1] : null;
  }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  get childElementCount() { return this.childNodes.reduce((n, c) => n + (c.nodeType === 1 ? 1 : 0), 0); }
  get firstElementChild() {
    for (const c of this.childNodes) if (c.nodeType === 1) return c;
    return null;
  }
  get lastElementChild() {
    for (let i = this.childNodes.length - 1; i >= 0; i--) if (this.childNodes[i].nodeType === 1) return this.childNodes[i];
    return null;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8) return this.data ?? '';
    let out = '';
    for (const c of this.childNodes) {
      if (c.nodeType === 3) out += c.data ?? '';
      else if (c.nodeType === 1 || c.nodeType === 11) out += c.textContent;
    }
    return out;
  }
  set textContent(value) {
    const v = value == null ? '' : String(value);
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.data = v;
      this._enqueueDirty(DIRTY.TEXT | DIRTY.SUBTREE);
      return;
    }
    // 元素/文档/片段：替换全部子节点为单个文本节点（空串则清空）。
    const old = [...this.childNodes];
    for (const c of old) this._detachChild(c);
    if (v !== '') {
      const doc = this.ownerDocument;
      const text = doc ? doc.createTextNode(v) : new VText(v);
      linkChild(this, text);
      this._afterChildInsert(text);
    }
    this._enqueueDirty(DIRTY.TEXT | DIRTY.CHILD_LIST);
  }
  contains(other) {
    if (other === this) return true;
    let cur = other;
    while (cur) { if (cur === this) return true; cur = cur.parentNode; }
    return false;
  }
  compareDocumentPosition(other) {
    // 简化版：仅覆盖 self/ancestor/descendant/无关四种常见情形。
    if (!other || typeof other !== 'object') return 0;
    if (other === this) return 1;
    if (this.contains(other)) return 20; // CONTAINED_BY | FOLLOWING
    if (other && typeof other.contains === 'function' && other.contains(this)) return 10; // CONTAINS | PRECEDING
    return 0;
  }
  cloneNode(_deep) {
    const cls = this.constructor;
    let copy;
    if (this.nodeType === 1) {
      copy = new VElement(this._tagLower);
    } else if (this.nodeType === 3) {
      copy = new VText(this.data ?? '');
    } else if (this.nodeType === 8) {
      copy = new VComment(this.data ?? '');
    } else if (this.nodeType === 11) {
      copy = new VFragment();
    } else {
      copy = new cls();
    }
    if (this.nodeType === 1) {
      copy._attrs = new Map(this._attrs);
      copy._cls = [...(this._cls || [])];
      copy._styleDecl._replaceEntries(this._styleDecl._entriesArray());
      copy._pseudo = new Set(this._pseudo);
      copy._value = this._value;
      copy._checked = this._checked;
      copy._hidden = this._hidden;
      copy._disabled = this._disabled;
    }
    if (_deep && this.childNodes.length) {
      for (const c of this.childNodes) {
        const cc = c.cloneNode(true);
        linkChild(copy, cc);
      }
    }
    if (this.ownerDocument) copy.ownerDocument = this.ownerDocument;
    else if (this.childNodes.length) copy.ownerDocument = this.ownerDocument;
    return copy;
  }
  // ---- 内部脏通知 ----
  _enqueueDirty(mask) {
    const doc = this.ownerDocument;
    if (doc && typeof doc._enqueueDirty === 'function') doc._enqueueDirty(this, mask);
  }
  _notifyRemovedFromTree() {
    const doc = this.ownerDocument;
    if (doc && typeof doc._unregisterSubtree === 'function') doc._unregisterSubtree(this);
  }
  _notifyInsertedIntoTree() {
    const doc = this.ownerDocument;
    if (doc && typeof doc._registerSubtree === 'function') doc._registerSubtree(this);
  }
  _detachChild(child) {
    unlinkChild(this, child);
    child._notifyRemovedFromTree();
    this._enqueueDirty(DIRTY.CHILD_LIST | DIRTY.REMOVE);
  }
  _afterChildInsert(child) {
    child._notifyInsertedIntoTree();
    this._enqueueDirty(DIRTY.CHILD_LIST);
  }
  appendChild(node) {
    assertNodeArg(node, 'appendChild argument');
    if (node.nodeType === 11) {
      const kids = [...node.childNodes];
      for (const k of kids) this.appendChild(k);
      return node;
    }
    if (isAncestor(node, this)) throw new TypeError('cannot insert an ancestor into its own descendant');
    if (node.parentNode) node.parentNode._detachChild(node);
    if (!node.ownerDocument && this.ownerDocument) adoptInto(node, this.ownerDocument);
    linkChild(this, node);
    this._afterChildInsert(node);
    return node;
  }
  insertBefore(node, ref) {
    assertNodeArg(node, 'insertBefore argument');
    if (ref === null || ref === undefined) return this.appendChild(node);
    if (node === ref) return node;
    if (!this.childNodes.includes(ref)) throw new TypeError('reference node is not a child of this node');
    if (node.nodeType === 11) {
      const kids = [...node.childNodes];
      for (const k of kids) this.insertBefore(k, ref);
      return node;
    }
    if (isAncestor(node, this)) throw new TypeError('cannot insert an ancestor into its own descendant');
    const wasChild = node.parentNode === this;
    if (node.parentNode) node.parentNode._detachChild(node);
    if (!node.ownerDocument && this.ownerDocument) adoptInto(node, this.ownerDocument);
    let idx = this.childNodes.indexOf(ref);
    if (wasChild) idx = this.childNodes.indexOf(ref);
    linkChild(this, node, idx);
    this._afterChildInsert(node);
    return node;
  }
  removeChild(child) {
    if (!child || child.parentNode !== this) throw new TypeError('node is not a child of this node');
    this._detachChild(child);
    return child;
  }
  replaceChild(newNode, oldChild) {
    assertNodeArg(newNode, 'replaceChild argument');
    if (!oldChild || oldChild.parentNode !== this) throw new TypeError('old child is not a child of this node');
    if (newNode === oldChild) return oldChild;
    const idx = this.childNodes.indexOf(oldChild);
    this._detachChild(oldChild);
    this.insertBefore(newNode, this.childNodes[idx] || null);
    return oldChild;
  }
  append(...items) {
    for (const item of items) {
      if (typeof item === 'string') this.appendChild(this._docOrSelf().createTextNode(item));
      else if (item) this.appendChild(item);
    }
  }
  prepend(...items) {
    const ref = this.firstChild;
    for (const item of items) {
      if (typeof item === 'string') this.insertBefore(this._docOrSelf().createTextNode(item), ref);
      else if (item) this.insertBefore(item, ref);
    }
  }
  replaceChildren(...items) {
    const old = [...this.childNodes];
    for (const c of old) this._detachChild(c);
    for (const item of items) {
      if (typeof item === 'string') this.appendChild(this._docOrSelf().createTextNode(item));
      else if (item) this.appendChild(item);
    }
  }
  remove() {
    if (this.parentNode) this.parentNode._detachChild(this);
  }
  _docOrSelf() {
    if (this.ownerDocument) return this.ownerDocument;
    // 无文档的裸节点：用自身当工厂（元素可造文本，文本节点回退到全局构造）。
    if (this.nodeType === 1) return this;
    return new VText('');
  }
  normalize() {
    // 合并相邻文本节点（简化版）。
    let i = 0;
    while (i < this.childNodes.length) {
      const cur = this.childNodes[i];
      if (cur.nodeType === 3 && this.childNodes[i + 1] && this.childNodes[i + 1].nodeType === 3) {
        cur.data = (cur.data ?? '') + (this.childNodes[i + 1].data ?? '');
        this._detachChild(this.childNodes[i + 1]);
        continue;
      }
      i++;
    }
    for (const c of [...this.childNodes]) c.normalize();
  }
  // ---- 事件 ----
  addEventListener(type, listener, options) { addListener(this, type, listener, options); }
  removeEventListener(type, listener, options) { removeListener(this, type, listener, options); }
  dispatchEvent(event) { return dispatchTo(this, event); }
}

export function adoptInto(node, doc) {
  node.ownerDocument = doc;
  for (const c of node.childNodes || []) adoptInto(c, doc);
}

export class VText extends VNode {
  constructor(data = '') {
    super(3, '#text');
    this.data = String(data ?? '');
  }
  get nodeValue() { return this.data; }
  set nodeValue(v) { this.data = v == null ? '' : String(v); this._enqueueDirty(DIRTY.TEXT); }
  get length() { return this.data.length; }
  cloneNode() {
    const c = new VText(this.data);
    c.ownerDocument = this.ownerDocument;
    return c;
  }
}
export class VComment extends VNode {
  constructor(data = '') {
    super(8, '#comment');
    this.data = String(data ?? '');
  }
  get nodeValue() { return this.data; }
  set nodeValue(v) { this.data = v == null ? '' : String(v); this._enqueueDirty(DIRTY.TEXT); }
  cloneNode() {
    const c = new VComment(this.data);
    c.ownerDocument = this.ownerDocument;
    return c;
  }
}
export class VFragment extends VNode {
  constructor() { super(11, '#fragment'); }
  cloneNode(deep) {
    const c = new VFragment();
    c.ownerDocument = this.ownerDocument;
    if (deep) for (const k of this.childNodes) linkChild(c, k.cloneNode(true));
    return c;
  }
}

/** dataset 代理：驼峰键 <-> data-kebab 属性双向映射。 */
function createDataset(el) {
  return new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const attr = 'data-' + datasetKeyToAttrKey(prop);
      const v = el.getAttribute(attr);
      return v === null ? undefined : v;
    },
    set(_t, prop, value) {
      if (typeof prop !== 'string') return true;
      el.setAttribute('data-' + datasetKeyToAttrKey(prop), String(value));
      return true;
    },
    deleteProperty(_t, prop) {
      if (typeof prop !== 'string') return true;
      el.removeAttribute('data-' + datasetKeyToAttrKey(prop));
      return true;
    },
    has(_t, prop) {
      if (typeof prop !== 'string') return false;
      return el.hasAttribute('data-' + datasetKeyToAttrKey(prop));
    },
    ownKeys() {
      const keys = [];
      for (const name of el._attrs.keys()) {
        if (name.startsWith('data-')) keys.push(attrKeyToDatasetKey(name));
      }
      return keys;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const attr = 'data-' + datasetKeyToAttrKey(prop);
      if (!el.hasAttribute(attr)) return undefined;
      return { value: el.getAttribute(attr), writable: true, enumerable: true, configurable: true };
    },
  });
}

export class VElement extends VNode {
  constructor(tag) {
    const raw = String(tag == null || tag === '' ? 'div' : tag);
    const lower = raw.toLowerCase();
    super(1, raw.toUpperCase().startsWith('#') ? raw.toUpperCase() : raw.toUpperCase());
    this._tagLower = lower;
    this.tagName = raw.toUpperCase();
    this.nodeName = this.tagName;
    this._attrs = new Map();
    this._cls = [];
    this._pseudo = new Set();
    this._value = undefined;
    this._checked = false;
    this._hidden = false;
    this._disabled = false;
    this._styleDecl = createStyleDeclaration(() => this._enqueueDirty(DIRTY.STYLE));
    this.style = this._styleDecl;
    this.dataset = createDataset(this);
    const self = this;
    this.classList = {
      get length() { return self._cls.length; },
      item(i) { return self._cls[Number(i)] ?? null; },
      contains(t) { return self._cls.includes(String(t)); },
      add(...tokens) {
        let changed = false;
        for (const t of tokens) {
          const tok = validateClassToken(t);
          if (!self._cls.includes(tok)) { self._cls.push(tok); changed = true; }
        }
        if (changed) self._syncClassAttr(DIRTY.CLASS);
      },
      remove(...tokens) {
        let changed = false;
        for (const t of tokens) {
          const tok = validateClassToken(t);
          const i = self._cls.indexOf(tok);
          if (i >= 0) { self._cls.splice(i, 1); changed = true; }
        }
        if (changed) self._syncClassAttr(DIRTY.CLASS);
      },
      toggle(token, force) {
        const tok = validateClassToken(token);
        const has = self._cls.includes(tok);
        const want = force === undefined ? !has : Boolean(force);
        if (want && !has) { self._cls.push(tok); self._syncClassAttr(DIRTY.CLASS); }
        else if (!want && has) { self._cls.splice(self._cls.indexOf(tok), 1); self._syncClassAttr(DIRTY.CLASS); }
        return want;
      },
      replace(oldToken, newToken) {
        const o = validateClassToken(oldToken);
        const nw = validateClassToken(newToken);
        const i = self._cls.indexOf(o);
        if (i < 0) return false;
        if (nw !== o && self._cls.includes(nw)) {
          self._cls.splice(i, 1);
        } else {
          self._cls[i] = nw;
        }
        self._syncClassAttr(DIRTY.CLASS);
        return true;
      },
      [Symbol.iterator]() { return self._cls[Symbol.iterator](); },
      toString() { return self._cls.join(' '); },
    };
  }
  _syncClassAttr(mask) {
    const v = this._cls.join(' ');
    if (v) this._attrs.set('class', v);
    else this._attrs.delete('class');
    this._enqueueDirty(mask | DIRTY.ATTR);
  }
  _setAttrRaw(name, value) {
    const key = String(name).toLowerCase();
    const val = value == null ? '' : String(value);
    const oldId = key === 'id' ? (this._attrs.get('id') ?? null) : null;
    this._attrs.set(key, val);
    if (key === 'class') this._cls = parseClassList(val);
    if (key === 'style') {
      this._styleDecl._replaceEntries(
        this._styleDecl._entriesArray().length ? this._styleDecl._entriesArray() : [],
      );
      // style 属性写入时同步解析 cssText。
      this._styleDecl.cssText = val;
    }
    if (key === 'value') this._value = val;
    if (key === 'checked') this._checked = true;
    if (key === 'disabled') this._disabled = true;
    if (key === 'hidden') this._hidden = true;
    this._enqueueDirty(DIRTY.ATTR);
    if (key === 'id') this._notifyIdChange(oldId, val || null);
  }
  _removeAttrRaw(name) {
    const key = String(name).toLowerCase();
    const oldId = key === 'id' ? (this._attrs.get('id') ?? null) : null;
    const had = this._attrs.delete(key);
    if (key === 'class') this._cls = [];
    if (key === 'style') this._styleDecl._replaceEntries([]);
    if (key === 'checked') this._checked = false;
    if (key === 'disabled') this._disabled = false;
    if (key === 'hidden') this._hidden = false;
    if (key === 'value') this._value = undefined;
    if (had) this._enqueueDirty(DIRTY.ATTR);
    if (key === 'id') this._notifyIdChange(oldId, null);
    return had;
  }
  _notifyIdChange(oldId, newId) {
    const doc = this.ownerDocument;
    if (doc && typeof doc._updateIdIndex === 'function') doc._updateIdIndex(this, oldId, newId);
  }
  get id() { return this._attrs.get('id') ?? ''; }
  set id(v) { this.setAttribute('id', v == null ? '' : String(v)); }
  get className() { return this._cls.join(' '); }
  set className(v) {
    const s = v == null ? '' : String(v);
    this._cls = parseClassList(s);
    if (s) this._attrs.set('class', this._cls.join(' '));
    else this._attrs.delete('class');
    this._enqueueDirty(DIRTY.CLASS | DIRTY.ATTR);
  }
  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    this._setAttrRaw(key, value == null ? '' : String(value));
    // class/style/value 等反射已在 _setAttrRaw 内同步；此处补发对应掩码。
    if (key === 'class') this._enqueueDirty(DIRTY.CLASS);
    if (key === 'style') this._enqueueDirty(DIRTY.STYLE);
  }
  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'class') return this._cls.length ? this._cls.join(' ') : (this._attrs.has('class') ? '' : null);
    if (key === 'style') {
      const css = this._styleDecl.cssText;
      return css || (this._attrs.has('style') ? '' : null);
    }
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  hasAttribute(name) { return this._attrs.has(String(name).toLowerCase()); }
  removeAttribute(name) { this._removeAttrRaw(String(name).toLowerCase()); }
  toggleAttribute(name, force) {
    const key = String(name).toLowerCase();
    const has = this.hasAttribute(key);
    const want = force === undefined ? !has : Boolean(force);
    if (want && !has) this.setAttribute(key, '');
    else if (!want && has) this.removeAttribute(key);
    return want;
  }
  getAttributeNames() { return [...this._attrs.keys()]; }
  attributesList() {
    return [...this._attrs.entries()].map(([name, value]) => ({ name, value }));
  }
  get attributes() { return this.attributesList(); }
  // 属性反射（hidden/disabled/value/checked）
  get hidden() { return this._hidden; }
  set hidden(v) {
    const b = Boolean(v);
    this._hidden = b;
    if (b) this._attrs.set('hidden', '');
    else this._attrs.delete('hidden');
    this._enqueueDirty(DIRTY.ATTR);
  }
  get disabled() { return this._disabled; }
  set disabled(v) {
    const b = Boolean(v);
    this._disabled = b;
    if (b) this._attrs.set('disabled', '');
    else this._attrs.delete('disabled');
    this._enqueueDirty(DIRTY.ATTR);
  }
  get value() {
    if (this._value !== undefined) return this._value;
    const a = this._attrs.get('value');
    return a !== undefined ? a : '';
  }
  set value(v) {
    this._value = v == null ? '' : String(v);
    if (this._value) this._attrs.set('value', this._value);
    else if (this._attrs.has('value')) this._attrs.set('value', this._value);
    this._enqueueDirty(DIRTY.ATTR | DIRTY.TEXT);
  }
  get checked() { return this._checked; }
  set checked(v) {
    this._checked = Boolean(v);
    if (this._checked) this._attrs.set('checked', '');
    else this._attrs.delete('checked');
    this._enqueueDirty(DIRTY.ATTR);
  }
  // 内容序列化
  get innerHTML() {
    return this.childNodes.map((c) => serializeNode(c)).join('');
  }
  set innerHTML(html) {
    const s = html == null ? '' : String(html);
    const old = [...this.childNodes];
    for (const c of old) this._detachChild(c);
    if (s) {
      const frag = parseHtmlFragment(s, { ownerDocument: this.ownerDocument });
      for (const c of [...frag.childNodes]) this.appendChild(c);
    }
    this._enqueueDirty(DIRTY.CHILD_LIST | DIRTY.SUBTREE);
  }
  get outerHTML() { return serializeNode(this); }
  set outerHTML(html) {
    const parent = this.parentNode;
    if (!parent) return;
    const frag = parseHtmlFragment(String(html ?? ''), { ownerDocument: this.ownerDocument });
    const idx = parent.childNodes.indexOf(this);
    const ref = parent.childNodes[idx + 1] || null;
    parent._detachChild(this);
    for (const c of [...frag.childNodes]) parent.insertBefore(c, ref);
  }
  get innerText() { return this.textContent; }
  set innerText(v) { this.textContent = v; }
  get text() { return this.textContent; }
  set text(v) { this.textContent = v; }
  // 伪类状态
  _hasPseudo(name) { return this._pseudo.has(String(name)); }
  setPseudoState(name, active) {
    const key = String(name);
    if (active) this._pseudo.add(key);
    else this._pseudo.delete(key);
    this._enqueueDirty(DIRTY.PSEUDO_CLASS);
  }
  // 几何（经由 document._layoutProvider，未挂时零矩形不抛错）
  _layoutRect() {
    const doc = this.ownerDocument;
    const provider = doc ? doc._layoutProvider : null;
    if (provider && typeof provider === 'object') {
      const hit = typeof provider.getRect === 'function' ? provider.getRect(this)
        : typeof provider.query === 'function' ? provider.query(this)
        : typeof provider === 'function' ? provider(this) : null;
      if (hit && typeof hit === 'object') return hit;
    }
    return null;
  }
  getBoundingClientRect() {
    const r = this._layoutRect();
    if (!r) return { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };
    const x = Number(r.x ?? r.left ?? 0) || 0;
    const y = Number(r.y ?? r.top ?? 0) || 0;
    const w = Number(r.width ?? 0) || 0;
    const h = Number(r.height ?? 0) || 0;
    return {
      x, y, width: w, height: h,
      top: Number(r.top ?? y) || 0,
      right: Number(r.right ?? (x + w)) || 0,
      bottom: Number(r.bottom ?? (y + h)) || 0,
      left: Number(r.left ?? x) || 0,
    };
  }
  get offsetWidth() { return this.getBoundingClientRect().width; }
  get offsetHeight() { return this.getBoundingClientRect().height; }
  get clientWidth() { return this.getBoundingClientRect().width; }
  get clientHeight() { return this.getBoundingClientRect().height; }
  get offsetLeft() { return this.getBoundingClientRect().left; }
  get offsetTop() { return this.getBoundingClientRect().top; }
  get scrollWidth() { return this.getBoundingClientRect().width; }
  get scrollHeight() { return this.getBoundingClientRect().height; }
  get scrollLeft() { const d = this.ownerDocument?.defaultView; return d && typeof d.scrollLeft === 'number' ? d.scrollLeft : 0; }
  get scrollTop() { const d = this.ownerDocument?.defaultView; return d && typeof d.scrollTop === 'number' ? d.scrollTop : 0; }
  set scrollTop(_v) { /* 无布局提供者时为 no-op */ }
  set scrollLeft(_v) { /* 无布局提供者时为 no-op */ }
  // 焦点/点击
  focus() {
    const doc = this.ownerDocument;
    if (doc) doc.activeElement = this;
    this.dispatchEvent(new VEvent('focus', { bubbles: false }));
  }
  blur() {
    const doc = this.ownerDocument;
    if (doc && doc.activeElement === this) doc.activeElement = doc.body || null;
    this.dispatchEvent(new VEvent('blur', { bubbles: false }));
  }
  click() {
    this.dispatchEvent(new VEvent('click', { bubbles: true, cancelable: true }));
  }
  // 元素级查询（不含自身，与浏览器一致）
  querySelector(selector) { return queryOne(this, selector, false); }
  querySelectorAll(selector) { return queryAll(this, selector, false); }
  getElementsByTagName(tag) {
    const t = String(tag).toUpperCase();
    return collectElements(this, false).filter((e) => t === '*' || e.tagName === t);
  }
  getElementsByClassName(cls) {
    const tokens = String(cls).trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    return collectElements(this, false).filter((e) => tokens.every((t) => e.classList.contains(t)));
  }
  matches(selector) { return matchesElement(this, selector); }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.nodeType === 1 && matchesElement(cur, selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  cloneNode(deep) {
    const copy = new VElement(this._tagLower);
    copy._attrs = new Map(this._attrs);
    copy._cls = [...this._cls];
    copy._styleDecl._replaceEntries(this._styleDecl._entriesArray());
    copy._pseudo = new Set(this._pseudo);
    copy._value = this._value;
    copy._checked = this._checked;
    copy._hidden = this._hidden;
    copy._disabled = this._disabled;
    copy.ownerDocument = this.ownerDocument;
    if (deep) for (const c of this.childNodes) linkChild(copy, c.cloneNode(true));
    return copy;
  }
}


