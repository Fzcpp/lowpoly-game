/**
 * VirtualDocument：纯 JS 文档根 + 脏队列 + id 索引 + 查询入口。
 * 浏览器/wx 能力（布局、defaultView）全部经注入字段 `_layoutProvider` /
 * `defaultView` 读取，本文件不访问任何宿主全局标识符。
 *
 * selector 支持范围（与 query.mjs 一致）：tag、#id、.class、[attr]、
 * [attr="v"]（单/双引号或无引号值）、`*`、后代/子/相邻/一般兄弟组合、
 * 逗号列表、`:not(simple)`、`:first-child`、`:last-child`、
 * `:nth-child(正整数)`。其余伪类抛 TypeError。
 */
import { DIRTY, mergeDirtyMask } from '../air-contracts/index.mjs';
import { VNode, VElement, VText, VComment, VFragment, adoptInto } from './nodes.mjs';
import { VEvent, EVENT_PHASE } from './events.mjs';
import { queryAll, queryOne, collectElements } from './query.mjs';
import { parseHtmlFragment } from './html-parser.mjs';
import { serializeNode } from './serialize.mjs';

export class VirtualDocument extends VNode {
  constructor(defaultView = null) {
    super(9, '#document');
    this.nodeName = '#document';
    this._idIndex = new Map();
    this._dirtyQueue = []; // [{node, mask}] 首次出现顺序
    this._dirtySubscribers = new Set();
    this._layoutProvider = null;
    this.defaultView = defaultView;
    this.activeElement = null;
    this.documentElement = null;
    this.head = null;
    this.body = null;
    this.readyState = 'complete';
    // 骨架：html > head + body（显式登记进 id 索引/脏队列基线之后再建，避免污染首批）。
    const html = this.createElement('html');
    const head = this.createElement('head');
    const body = this.createElement('body');
    html.appendChild(head);
    html.appendChild(body);
    this.appendChild(html);
    this.documentElement = html;
    this.head = head;
    this.body = body;
    this.activeElement = body;
    // 初始骨架不计入脏批次。
    this._dirtyQueue.length = 0;
  }
  get nodeTypeName() { return 'DOCUMENT_NODE'; }
  // ---- 工厂 ----
  createElement(tag) {
    const el = new VElement(tag);
    el.ownerDocument = this;
    return el;
  }
  createElementNS(_ns, tag) { return this.createElement(tag); }
  createTextNode(data) {
    const t = new VText(data == null ? '' : String(data));
    t.ownerDocument = this;
    return t;
  }
  createComment(data) {
    const c = new VComment(data == null ? '' : String(data));
    c.ownerDocument = this;
    return c;
  }
  createDocumentFragment() {
    const f = new VFragment();
    f.ownerDocument = this;
    return f;
  }
  createEvent(interfaceName) {
    // 宽松实现：Event/UIEvent/MouseEvent/KeyboardEvent 等一律返回 VEvent，
    // initEvent/initMouseEvent/initKeyboardEvent 补丁常用字段。
    const ev = new VEvent('event');
    ev.initEvent = (type, bubbles, cancelable) => {
      ev.type = String(type);
      ev.bubbles = Boolean(bubbles);
      ev.cancelable = Boolean(cancelable);
    };
    ev.initMouseEvent = (type, bubbles, cancelable, _view, _detail, sx, sy, cx, cy) => {
      ev.initEvent(type, bubbles, cancelable);
      if (typeof cx === 'number') ev.clientX = cx;
      if (typeof cy === 'number') ev.clientY = cy;
      if (typeof sx === 'number') ev.screenX = sx;
      if (typeof sy === 'number') ev.screenY = sy;
    };
    ev.initKeyboardEvent = (type, bubbles, cancelable, _view, key) => {
      ev.initEvent(type, bubbles, cancelable);
      if (key !== undefined) ev.key = String(key);
    };
    void interfaceName;
    return ev;
  }
  createRange() {
    const doc = this;
    return {
      startContainer: doc.body,
      startOffset: 0,
      endContainer: doc.body,
      endOffset: 0,
      collapsed: true,
      commonAncestorContainer: doc.body,
      setStart(node, offset) { this.startContainer = node; this.startOffset = offset; this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset; },
      setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; this.collapsed = this.startContainer === this.endContainer && this.startOffset === this.endOffset; },
      selectNode(node) { this.startContainer = node.parentNode || node; this.endContainer = node.parentNode || node; },
      selectNodeContents(node) { this.startContainer = node; this.endContainer = node; this.startOffset = 0; this.endOffset = node.childNodes.length; },
      collapse(toStart) { if (toStart) { this.endContainer = this.startContainer; this.endOffset = this.startOffset; } else { this.startContainer = this.endContainer; this.startOffset = this.endOffset; } this.collapsed = true; },
      cloneRange() { const r = doc.createRange(); Object.assign(r, this); return r; },
      toString() {
        const sc = this.startContainer;
        if (!sc) return '';
        if (sc.nodeType === 3) {
          const ec = this.endContainer;
          if (ec === sc) return (sc.data || '').slice(this.startOffset, this.endOffset);
          return (sc.data || '').slice(this.startOffset);
        }
        return sc.textContent || '';
      },
    };
  }
  // ---- id 索引 ----
  _registerSubtree(node) {
    if (!node) return;
    if (node.nodeType === 1) {
      const id = node._attrs.get('id');
      if (id) {
        if (!this._idIndex.has(id)) this._idIndex.set(id, node);
      }
    }
    for (const c of node.childNodes || []) this._registerSubtree(c);
  }
  _unregisterSubtree(node) {
    if (!node) return;
    if (node.nodeType === 1) {
      const id = node._attrs.get('id');
      if (id && this._idIndex.get(id) === node) this._idIndex.delete(id);
    }
    for (const c of node.childNodes || []) this._unregisterSubtree(c);
  }
  _updateIdIndex(node, oldId, newId) {
    if (oldId && this._idIndex.get(oldId) === node) this._idIndex.delete(oldId);
    if (newId) {
      // 仅当节点已接入文档树时登记；未接入的节点等挂载时再登记。
      if (this.contains(node)) this._idIndex.set(newId, node);
      else if (!node.parentNode && node === this.documentElement) this._idIndex.set(newId, node);
    }
  }
  _rebuildIdIndex() {
    this._idIndex.clear();
    this._registerSubtree(this.documentElement);
  }
  getElementById(id) {
    const key = String(id == null ? '' : id);
    if (!key) return null;
    const hit = this._idIndex.get(key);
    if (hit) {
      // 索引可能与树脱节（节点被直接摘除后又改 id），回退时校验连通性。
      if (this.contains(hit)) return hit;
      this._idIndex.delete(key);
    }
    // 兜底全树扫描（索引未覆盖的路径，如 documentElement 之外的子）。
    for (const el of collectElements(this, false)) {
      if (el._attrs.get('id') === key) { this._idIndex.set(key, el); return el; }
    }
    return null;
  }
  // ---- 查询 ----
  querySelector(selector) { return queryOne(this.documentElement || this, selector, true); }
  querySelectorAll(selector) { return queryAll(this.documentElement || this, selector, true); }
  getElementsByTagName(tag) {
    const t = String(tag).toUpperCase();
    return collectElements(this.documentElement || this, true)
      .filter((e) => t === '*' || e.tagName === t);
  }
  getElementsByClassName(cls) {
    const tokens = String(cls).trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return [];
    return collectElements(this.documentElement || this, true)
      .filter((e) => tokens.every((t) => e.classList.contains(t)));
  }
  getElementsByName(name) {
    const v = String(name);
    return collectElements(this.documentElement || this, true)
      .filter((e) => e.getAttribute('name') === v);
  }
  // ---- 脏队列 ----
  _enqueueDirty(node, mask) {
    const m = mergeDirtyMask(0, mask | 0);
    if (!m) return;
    const existing = this._dirtyQueue.find((r) => r.node === node);
    if (existing) existing.mask = mergeDirtyMask(existing.mask, m);
    else this._dirtyQueue.push({ node, mask: m });
  }
  markDirty(node, mask) { this._enqueueDirty(node, mask); }
  flushDirtyBatch() {
    const batch = this._dirtyQueue.map((r) => ({ node: r.node, mask: r.mask }));
    this._dirtyQueue = [];
    return batch;
  }
  get dirtyPendingCount() { return this._dirtyQueue.length; }
  hasPendingDirty() { return this._dirtyQueue.length > 0; }
  onDirtyBatch(cb) {
    if (typeof cb !== 'function') throw new TypeError('onDirtyBatch requires a function');
    this._dirtySubscribers.add(cb);
    return () => { this._dirtySubscribers.delete(cb); };
  }
  notifyDirtySubscribers() {
    if (!this._dirtySubscribers.size) return [];
    const batch = this.flushDirtyBatch();
    for (const cb of [...this._dirtySubscribers]) cb(batch);
    return batch;
  }
  setPseudoState(nodeOrId, name, active) {
    const node = typeof nodeOrId === 'string' ? this.getElementById(nodeOrId) : nodeOrId;
    if (!node) return false;
    if (typeof node.setPseudoState === 'function') node.setPseudoState(name, active);
    else this._enqueueDirty(node, DIRTY.PSEUDO_CLASS);
    return true;
  }
  // ---- 文本聚合 ----
  get textContent() {
    let out = '';
    for (const c of this.childNodes) {
      if (c.nodeType === 3) out += c.data ?? '';
      else if (c.nodeType === 1 || c.nodeType === 11 || c.nodeType === 9) out += c.textContent;
    }
    return out;
  }
  set textContent(v) {
    const s = v == null ? '' : String(v);
    const old = [...this.childNodes];
    for (const c of old) this._detachChild(c);
    if (s) this.appendChild(this.createTextNode(s));
    this._enqueueDirty(DIRTY.TEXT | DIRTY.CHILD_LIST);
  }
  toHTML() {
    return '<!DOCTYPE html>' + (this.documentElement ? serializeNode(this.documentElement) : '');
  }
  // ---- 序列化到字符串（body 视角的便捷别名）----
  serialize() { return this.toHTML(); }
}

export function createVirtualDocument(defaultView = null) {
  return new VirtualDocument(defaultView);
}
/** 工厂别名：与任务书中的 VirtualDocument 命名并存，两者等价。 */
export function createDocument(defaultView = null) {
  return new VirtualDocument(defaultView);
}
export { VEvent, EVENT_PHASE, adoptInto };
