import vm from 'node:vm';

function parseStyleText(text) {
  const out = {};
  String(text || '').split(';').forEach((part) => {
    const idx = part.indexOf(':');
    if (idx <= 0) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  });
  return out;
}

function kebabToCamel(k) {
  return String(k).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function camelToKebab(k) {
  return String(k).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function makeStyle(initialText = '') {
  const values = parseStyleText(initialText);
  const api = {
    _values: values,
    getPropertyValue(name) {
      const kebab = String(name).includes('-') ? String(name) : camelToKebab(name);
      return values[kebab] !== undefined ? String(values[kebab]) : '';
    },
    setProperty(name, value) {
      const kebab = String(name).includes('-') ? String(name) : camelToKebab(name);
      values[kebab] = String(value);
    },
    removeProperty(name) {
      const kebab = String(name).includes('-') ? String(name) : camelToKebab(name);
      delete values[kebab];
    },
    get cssText() {
      return Object.keys(values).map((k) => `${k.includes('-') ? k : camelToKebab(k)}: ${values[k]}`).join('; ');
    },
    set cssText(v) {
      for (const k of Object.keys(values)) delete values[k];
      Object.assign(values, parseStyleText(v));
    },
  };
  return new Proxy(api, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop in target) return target[prop];
      return target.getPropertyValue(camelToKebab(String(prop)));
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol') { target[prop] = value; return true; }
      target.setProperty(camelToKebab(String(prop)), value == null ? '' : String(value));
      return true;
    },
  });
}

function parseSimpleSelector(sel) {
  const s = String(sel || '').trim();
  const tagMatch = s.match(/^[a-zA-Z][\w-]*|^\*/);
  const idMatch = s.match(/#([\w-]+)/);
  const classes = [...s.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  const attrs = [...s.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)].map((m) => ({ name: m[1], value: m[2] }));
  return { tag: tagMatch && tagMatch[0] !== '*' ? tagMatch[0].toUpperCase() : null, id: idMatch ? idMatch[1] : null, classes, attrs };
}

function matchesSimple(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  const p = parseSimpleSelector(sel);
  if (p.tag && el.tagName !== p.tag) return false;
  if (p.id && el.id !== p.id) return false;
  for (const c of p.classes) if (!el.classList.contains(c)) return false;
  for (const a of p.attrs) {
    if (!el.hasAttribute(a.name)) return false;
    if (a.value !== undefined && String(el.getAttribute(a.name)) !== a.value) return false;
  }
  return true;
}

function walk(node, fn) {
  for (const child of node.childNodes || []) {
    if (child.nodeType === 1) {
      fn(child);
      walk(child, fn);
    }
  }
}

class MiniElement {
  constructor(tag, doc) {
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.nodeName = this.tagName;
    this.nodeType = 1;
    this.id = '';
    this._className = '';
    this.attrs = {};
    this.childNodes = [];
    this.parentNode = null;
    this.parentElement = null;
    this._listeners = {};
    this._style = makeStyle('');
    this.style = this._style;
    this.dirty = {};
    this._textDirect = '';
    if (this.tagName === 'CANVAS') {
      this.width = 300;
      this.height = 150;
      this._ctx = makeMini2dContext();
      this.getContext = () => this._ctx;
    }
    if (this.tagName === 'IMG') {
      this.complete = true;
      this.naturalWidth = 32;
      this.naturalHeight = 32;
      this._src = '';
      this.crossOrigin = null;
    }
  }

  get className() { return this._className; }
  set className(v) { this._className = String(v); this.attrs.class = String(v); }
  get classList() {
    const self = this;
    const read = () => self._className.split(/\s+/).filter(Boolean);
    const write = (arr) => { self._className = arr.join(' '); self.attrs.class = self._className; };
    return {
      contains: (n) => read().includes(String(n)),
      add(...names) { const arr = read(); for (const n of names) if (!arr.includes(String(n))) arr.push(String(n)); write(arr); },
      remove(...names) { write(read().filter((x) => !names.map(String).includes(x))); },
      toggle(n, force) {
        const on = force === undefined ? !this.contains(n) : !!force;
        if (on) this.add(n); else this.remove(n);
        return on;
      },
      get value() { return self._className; },
      set value(v) { self.className = v; },
    };
  }

  get dataset() {
    const self = this;
    const attrName = (prop) => 'data-' + camelToKebab(String(prop));
    return new Proxy({}, {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined;
        return self.getAttribute(attrName(prop)) === null ? undefined : self.getAttribute(attrName(prop));
      },
      set(_t, prop, value) { self.setAttribute(attrName(prop), value); return true; },
      deleteProperty(_t, prop) { self.removeAttribute(attrName(prop)); return true; },
      has(_t, prop) { return self.hasAttribute(attrName(prop)); },
      ownKeys() {
        return Object.keys(self.attrs).filter((k) => k.startsWith('data-')).map((k) => kebabToCamel(k.slice(5)));
      },
      getOwnPropertyDescriptor(_t, prop) {
        const v = self.getAttribute(attrName(prop));
        return v === null ? undefined : { configurable: true, enumerable: true, writable: true, value: v };
      },
    });
  }

  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }

  get textContent() {
    if (this.nodeType === 3) return this._textDirect;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(value) {
    for (const c of this.childNodes) { c.parentNode = null; c.parentElement = null; }
    this.childNodes = [];
    this._textDirect = String(value ?? '');
    if (this.tagName !== undefined && value !== '' && value != null) {
      const t = this.ownerDocument.createTextNode(String(value));
      this.appendChild(t);
    }
  }

  get innerHTML() {
    if (this._innerHtmlRaw !== undefined && this.childNodes.length === 0) return this._innerHtmlRaw;
    return this.childNodes.map((c) => {
      if (c.nodeType === 3) return c.textContent;
      const attrs = Object.entries(c.attrs).map(([k, v]) => ` ${k}="${v}"`).join('');
      if (['br', 'img', 'input', 'meta', 'hr'].includes(c.tagName.toLowerCase())) return `<${c.tagName.toLowerCase()}${attrs}>`;
      return `<${c.tagName.toLowerCase()}${attrs}>${c.innerHTML}</${c.tagName.toLowerCase()}>`;
    }).join('');
  }
  set innerHTML(html) {
    this._innerHtmlRaw = String(html ?? '');
    for (const c of this.childNodes) { c.parentNode = null; c.parentElement = null; }
    this.childNodes = [];
    for (const n of parseHtmlInto(String(html ?? ''), this.ownerDocument)) this.appendChild(n);
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    this.childNodes.push(node);
    node.parentNode = this;
    node.parentElement = this;
    node.ownerDocument = this.ownerDocument;
    return node;
  }
  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    node.parentNode = null;
    node.parentElement = null;
    return node;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const str = String(value);
    this.attrs[key] = str;
    if (key === 'id') this.id = str;
    if (key === 'class') this._className = str;
    if (key === 'style') this._style.cssText = str;
    if (key === 'src' && this.tagName === 'IMG') this._src = str;
  }
  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'class') return this._className || null;
    if (key === 'style') return this._style.cssText || this.attrs.style || null;
    return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    const key = String(name).toLowerCase();
    delete this.attrs[key];
    if (key === 'class') this._className = '';
    if (key === 'style') this._style.cssText = '';
  }

  get src() {
    if (this.tagName !== 'IMG') return undefined;
    const raw = this._src || '';
    try { return new URL(raw, this.ownerDocument.baseURI).href; } catch { return raw; }
  }
  set src(v) { this.setAttribute('src', v); }

  get inert() { return this.hasAttribute('inert'); }
  set inert(v) { if (v) this.setAttribute('inert', ''); else this.removeAttribute('inert'); }

  matches(selector) {
    return String(selector).split(',').some((part) => {
      const bits = part.trim().split(/\s+/).filter(Boolean);
      return bits.length === 1 && matchesSimple(this, bits[0]);
    });
  }
  closest(selector) { return this.matches(selector) ? this : (this.parentElement && this.parentElement.closest ? this.parentElement.closest(selector) : null); }
  querySelectorAll(selector) {
    const out = [];
    walk(this, (el) => { if (selector.split(',').some((s) => matchesSimple(el, s.trim()))) out.push(el); });
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  cloneNode(deep = false) {
    const copy = new MiniElement(this.tagName === undefined ? '#text' : this.tagName.toLowerCase(), this.ownerDocument);
    if (this.nodeType === 3) { copy._textDirect = this._textDirect; return copy; }
    copy.attrs = { ...this.attrs };
    copy.id = this.id;
    copy._className = this._className;
    copy._style.cssText = this._style.cssText;
    if (this.tagName === 'IMG') copy._src = this._src;
    if (deep) for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
    return copy;
  }

  getBoundingClientRect() {
    const num = (v, fallback) => {
      const m = String(v || '').match(/^(-?[\d.]+)px$/);
      return m ? Number(m[1]) : fallback;
    };
    const w = this.tagName === 'DIV' || this.tagName === 'P' || this.tagName === 'UL' ? 140 : 80;
    const h = this.tagName === 'DIV' ? 40 : 20;
    return { x: 0, y: 0, left: 0, top: 0, right: w, bottom: h, width: num(this._style.getPropertyValue('width'), w), height: num(this._style.getPropertyValue('height'), h) };
  }

  addEventListener(type, fn, options) {
    if (typeof fn !== 'function') return;
    const capture = options === true || !!(options && options.capture);
    const once = !!(options && typeof options === 'object' && options.once);
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push({ fn, capture, once });
  }
  removeEventListener(type, fn, options) {
    if (!this._listeners[type]) return;
    const capture = options === true || !!(options && typeof options === 'object' && options.capture);
    this._listeners[type] = this._listeners[type].filter((r) => !(r.fn === fn && r.capture === capture));
  }
  dispatchEvent(event) {
    const evt = event && typeof event === 'object' ? event : { type: String(event) };
    if (typeof evt.stopPropagation !== 'function') {
      evt.stopPropagation = function () { evt._propStopped = true; };
      evt.stopImmediatePropagation = function () { evt._propStopped = true; evt._immStopped = true; };
      evt.preventDefault = function () { if (evt.cancelable !== false) evt.defaultPrevented = true; };
      evt.defaultPrevented = false;
      evt.bubbles = evt.bubbles !== false;
    }
    const path = [];
    let cur = this;
    while (cur) { path.push(cur); cur = cur.parentNode; }
    const doc = this.ownerDocument || null;
    if (doc && path[path.length - 1] !== doc) path.push(doc);
    const invoke = (target, phase) => {
      const list = (target._listeners && target._listeners[evt.type] ? target._listeners[evt.type] : []).slice();
      for (const rec of list) {
        if (phase === 'capture' && !rec.capture) continue;
        if (phase === 'bubble' && rec.capture) continue;
        rec.fn.call(target, evt);
        if (rec.once) target.removeEventListener(evt.type, rec.fn, { capture: rec.capture });
        if (evt._immStopped) break;
      }
    };
    for (let i = path.length - 1; i >= 1; i -= 1) {
      if (evt._propStopped) return !evt.defaultPrevented;
      invoke(path[i], 'capture');
    }
    if (!evt._propStopped || !evt._immStopped) {
      if (!evt._immStopped) invoke(this, 'capture');
      if (!evt._immStopped) invoke(this, 'bubble');
    }
    if (evt.bubbles && !evt._propStopped) {
      for (let i = 1; i < path.length; i += 1) {
        if (evt._propStopped) break;
        invoke(path[i], 'bubble');
      }
    }
    return !evt.defaultPrevented;
  }
  click() { this.dispatchEvent(makeMiniEvent('click', { bubbles: true, cancelable: true })); }
  focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
}

class MiniText {
  constructor(text, doc) {
    this.ownerDocument = doc;
    this.nodeType = 3;
    this._textDirect = String(text ?? '');
    this.parentNode = null;
    this.parentElement = null;
  }
  get textContent() { return this._textDirect; }
  set textContent(v) { this._textDirect = String(v ?? ''); }
  cloneNode() { return new MiniText(this._textDirect, this.ownerDocument); }
}

function makeMini2dContext() {
  return {
    fillStyle: '#000',
    strokeStyle: '#000',
    filter: 'none',
    font: '10px sans-serif',
    globalAlpha: 1,
    fillRect() {},
    clearRect() {},
    drawImage() {},
    getImageData(_x, _y, w, h) {
      return { data: new Uint8ClampedArray(w * h * 4) };
    },
    measureText(t) { return { width: String(t).length * 10 }; },
  };
}

function decodeEntitiesBasic(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseHtmlInto(html, doc) {
  const src = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const rootNodes = [];
  const stack = [];
  const appendNode = (node) => {
    if (stack.length) stack[stack.length - 1].appendChild(node);
    else rootNodes.push(node);
  };
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/g;
  let m;
  const voidTags = new Set(['br', 'img', 'input', 'meta', 'link', 'hr']);
  while ((m = re.exec(src)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tagName === closeTag) { stack.length = i; break; }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = new MiniElement(tag, doc);
      const attrText = m[3] || '';
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
      let am;
      while ((am = attrRe.exec(attrText)) !== null) {
        const rawVal = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(am[1], decodeEntitiesBasic(rawVal));
      }
      if (tag === 'svg' || tag === 'rect') {
        el._svgAttrs = { ...el.attrs };
      }
      appendNode(el);
      const selfClosing = /\/\s*$/.test(attrText);
      if (!selfClosing && !voidTags.has(tag)) stack.push(el);
      continue;
    }
    if (m[4]) {
      const text = decodeEntitiesBasic(m[4]);
      if (text) appendNode(new MiniText(text, doc));
    }
  }
  return rootNodes;
}

function makeMiniEvent(type, init = {}) {
  return {
    type: String(type),
    bubbles: !!init.bubbles,
    cancelable: !!init.cancelable,
    detail: init.detail,
    pointerId: init.pointerId !== undefined ? init.pointerId : 1,
    pointerType: init.pointerType || 'touch',
    isPrimary: init.isPrimary !== false,
    button: Number(init.button || 0),
    buttons: Number(init.buttons || 0),
    defaultPrevented: false,
    _propStopped: false,
    _immStopped: false,
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; },
    stopPropagation() { this._propStopped = true; },
    stopImmediatePropagation() { this._immStopped = true; this._propStopped = true; },
  };
}

export function createMiniDomForHtml(html, caseId) {
  const docListeners = {};
  const doc = {
    nodeType: 9,
    title: caseId,
    baseURI: `http://127.0.0.1:8765/${caseId}/index.html`,
    URL: `http://127.0.0.1:8765/${caseId}/index.html`,
    parentNode: null,
    parentElement: null,
    childNodes: [],
    _listeners: docListeners,
    createElement(tag) { return new MiniElement(tag, doc); },
    createTextNode(text) { return new MiniText(text, doc); },
    getElementById(id) {
      let found = null;
      walk(doc.documentElement, (el) => { if (!found && el.id === String(id)) found = el; });
      return found;
    },
    querySelector(sel) { return doc.documentElement ? doc.documentElement.querySelector(sel) : null; },
    querySelectorAll(sel) { return doc.documentElement ? doc.documentElement.querySelectorAll(sel) : []; },
    contains(node) { return doc.documentElement ? (node === doc.documentElement || node === doc.body) : false; },
    addEventListener(type, fn, opts) { MiniElement.prototype.addEventListener.call(doc, type, fn, opts); },
    removeEventListener(type, fn, opts) { MiniElement.prototype.removeEventListener.call(doc, type, fn, opts); },
    dispatchEvent(evt) { return MiniElement.prototype.dispatchEvent.call(doc, evt); },
  };
  doc.documentElement = new MiniElement('html', doc);
  doc.head = new MiniElement('head', doc);
  doc.body = new MiniElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.documentElement.parentNode = doc;
  doc.documentElement.parentElement = null;
  doc.activeElement = doc.body;
  doc.documentElement.focus = () => {};
  doc.fonts = {
    status: 'loaded',
    size: 0,
    _set: new Set(),
    ready: Promise.resolve([]),
    check: () => true,
    load: () => Promise.resolve([]),
    add(ff) { doc.fonts._set.add(ff); doc.fonts.size = doc.fonts._set.size; },
    delete(ff) { doc.fonts._set.delete(ff); doc.fonts.size = doc.fonts._set.size; },
    has(ff) { return doc.fonts._set.has(ff); },
    clear() { doc.fonts._set.clear(); doc.fonts.size = 0; },
    addEventListener() {},
    removeEventListener() {},
  };

  for (const n of parseHtmlInto(html, doc)) {
    if (n.tagName === 'HTML') {
      doc.documentElement = n;
      doc.head = n.querySelector('head') || new MiniElement('head', doc);
      doc.body = n.querySelector('body') || new MiniElement('body', doc);
      doc.documentElement.parentNode = doc;
      doc.documentElement.parentElement = null;
      break;
    }
  }
  const htmlMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (htmlMatch) {
    for (const c of doc.body.childNodes.slice()) doc.body.removeChild(c);
    for (const n of parseHtmlInto(htmlMatch[1], doc)) doc.body.appendChild(n);
  }

  const winListeners = {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: doc,
    location: { href: doc.baseURI, origin: 'http://127.0.0.1:8765', pathname: `/${caseId}/index.html` },
    navigator: { userAgent: 'mini-dom' },
    performance: { now: () => Date.now() },
    URL,
    URLSearchParams,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 4),
    cancelAnimationFrame: (id) => clearTimeout(id),
    Event: class extends Object {
      constructor(type, init = {}) { super(); return makeMiniEvent(type, init); }
    },
    MouseEvent: class {
      constructor(type, init = {}) { return makeMiniEvent(type, init); }
    },
    PointerEvent: class {
      constructor(type, init = {}) { return makeMiniEvent(type, init); }
    },
    CustomEvent: class {
      constructor(type, init = {}) { return makeMiniEvent(type, init); }
    },
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.records = []; }
      observe(target, opts) {
        if (!target || !target.appendChild) throw new TypeError('MutationObserver target must be a Node');
        this.target = target;
      }
      takeRecords() { const r = this.records.slice(); this.records.length = 0; return r; }
      disconnect() {}
    },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; }
      observe(target) { setTimeout(() => this.cb([{ target, contentRect: { width: 200, height: 40 } }]), 5); }
      unobserve() {}
      disconnect() {}
    },
    getComputedStyle(el) {
      const base = el._style;
      return new Proxy({}, {
        get(_t, prop) {
          if (prop === 'getPropertyValue') return (name) => {
            if (name === 'filter') return base.getPropertyValue('filter') || 'none';
            if (name === 'box-shadow') return '0px 4px 12px rgba(0, 0, 0, 0.3)';
            return base.getPropertyValue(name) || '';
          };
          if (typeof prop === 'string') return base.getPropertyValue(camelToKebab(prop)) || '';
          return undefined;
        },
      });
    },
    _listeners: winListeners,
    addEventListener(type, fn, opts) { MiniElement.prototype.addEventListener.call(this, type, fn, opts); },
    removeEventListener(type, fn, opts) { MiniElement.prototype.removeEventListener.call(this, type, fn, opts); },
    dispatchEvent(evt) { return MiniElement.prototype.dispatchEvent.call(this, evt); },
  };
  doc.defaultView = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  return { sandbox, doc };
}
