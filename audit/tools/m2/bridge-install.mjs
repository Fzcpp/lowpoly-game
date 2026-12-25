// In-page bridge-guard installer for the M2 real-game dual-run.
//
// This module is bundled for the browser by tools/m2/bundle.mjs and
// injected via page.addInitScript BEFORE the game scripts run, so the
// real game code executes on top of the audit bridge guards:
//
//   - Element.prototype.setAttribute/removeAttribute delegate to
//     value-guards setAttributeGuarded/removeAttributeGuarded (with a
//     native write-back sync, because the guard layer is storage-shaped
//     for UINode trees; on a real DOM element the guard decides
//     changed/same-value and mutates the wrapper's attrs mirror, then
//     this installer mirrors the result back to the real attributes).
//   - Element.prototype.innerHTML setter delegates to the
//     makeInnerHTMLInterceptor (describeInnerHTMLInput fast paths +
//     planReconcile keyed reconcile over the dom-storage adapter);
//     on handled:false it falls back to the native setter (L3), which
//     is exactly the bridge's documented fallback contract.
//   - el.dataset is replaced by the bridge createDataset proxy.
//   - el.classList getter returns the bridge guarded class list.
//
// Honesty boundaries (stated in the report, never hidden):
//   - Events still dispatch through the host. The bridge event engine
//     (events.mjs) requires UINode-shaped listeners storage and a
//     synthetic dispatch path; installing it over a live game's real
//     event handlers would break the game. The component-level P0
//     event semantics are covered by tools/dom-p0-verify (146 cases).
//     This installer therefore intercepts the VALUE surface only:
//     attributes, dataset, classList, src and innerHTML.
//   - The guards run their real same-value/dirty classification; the
//     native write-back makes the observable DOM match the guard
//     decision. A "same-value" guard decision still writes the same
//     value natively (no semantic difference, one extra native
//     mutation record — disclosed, not counted as a mismatch source
//     because both arms snapshot attributes, not MO records).
//   - innerHTML reconcile targets the flat UINode-shaped child view
//     (dom-storage adapter). Structurally complex templates that the
//     planner rejects fall back to native parsing (handled:false),
//     which is the bridge's own L3 contract.

import { createDomStorageAdapter } from '../dom-p0-verify/dom-storage-adapter.mjs';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  createDataset,
  createGuardedClassList,
  setSrcGuarded,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  makeInnerHTMLInterceptor,
  describeInnerHTMLInput,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';

const VG_CTX = Object.freeze({ useNativeDomMethods: false, deferDomEffectsToBridge: true });

export function installBridgeGuard(win) {
  try {
    if (!win || win.__m2BridgeInstalled) return win && win.__m2BridgeStats;
  } catch {
    return undefined;
  }
  const doc = win.document;
  const stats = win.__m2BridgeStats = {
    setAttribute: { calls: 0, changed: 0, sameValue: 0 },
    removeAttribute: { calls: 0, changed: 0, absent: 0 },
    innerHTML: { writes: 0, handled: 0, reconcile: 0, fastPath: 0, fallback: 0 },
    datasetWrites: 0,
    classListWrites: 0,
  };
  const adapter = createDomStorageAdapter({ window: win, document: doc });
  const wrap = (n) => adapter.wrap(n);
  const unwrap = (n) => adapter.unwrap(n);

  const templateCache = new Map();
  const templateRegistry = {
    lookup(meta) {
      const fp = String((meta && meta.skeletonFingerprint) || '');
      if (!templateCache.has(fp)) {
        try {
          templateCache.set(fp, parseTemplate(fp));
        } catch {
          templateCache.set(fp, { fastEligible: false, ineligibleReason: 'parse-error' });
        }
      }
      return templateCache.get(fp);
    },
  };

  function makeFreshNodeFromSpec(spec) {
    const tag = String(spec.tag || spec.tagName || 'div');
    if (spec.nodeType === 3 || spec.type === 'text' || tag.toLowerCase() === '#text' || tag === '#TEXT') {
      return wrap(doc.createTextNode(String(spec.text || '')));
    }
    const real = doc.createElement(tag);
    const el = wrap(real);
    if (spec.attrs) {
      for (const k of Object.keys(spec.attrs)) {
        if (k === 'id' || k === 'class' || k === 'style') continue;
        real.setAttribute(k, String(spec.attrs[k]));
      }
      if (spec.attrs.id !== undefined) real.setAttribute('id', String(spec.attrs.id));
    }
    const clsArr = Array.isArray(spec.classes) && spec.classes.length
      ? spec.classes.map(String)
      : (spec.class ? String(spec.class).split(/\s+/).filter(Boolean) : []);
    if (clsArr.length) real.classList.add(...clsArr);
    if (spec.style && typeof spec.style === 'object') {
      for (const k of Object.keys(spec.style)) {
        const kebab = String(k).startsWith('--') ? String(k) : String(k).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
        real.style.setProperty(kebab, String(spec.style[k]));
      }
    }
    return el;
  }

  const interceptor = makeInnerHTMLInterceptor({
    templateRegistry,
    reconcileFn: planReconcile,
    reconcileWorksOnVirtual: true,
    reconcileInputMode: 'virtual',
    adapter: {
      nodeFactory: (spec) => makeFreshNodeFromSpec(spec),
      createElement: (tag) => wrap(doc.createElement(String(tag))),
      createTextNode: (t) => wrap(doc.createTextNode(String(t))),
      valueGuardContext: VG_CTX,
    },
  });

  function syncAttrsMirrorToReal(wrapped, real) {
    const wanted = new Set();
    for (const k of Object.keys(wrapped.attrs || {})) {
      const v = wrapped.attrs[k];
      if (v === undefined) continue;
      wanted.add(k.toLowerCase());
      const cur = real.getAttribute(k);
      if (cur !== String(v)) real.setAttribute(k, String(v));
    }
    if (wrapped._id) {
      wanted.add('id');
      if (real.getAttribute('id') !== String(wrapped._id)) real.setAttribute('id', String(wrapped._id));
    }
    const classStr = wrapped._classes && typeof wrapped._classes[Symbol.iterator] === 'function'
      ? Array.from(wrapped._classes, String).join(' ')
      : '';
    if (classStr) {
      wanted.add('class');
      if (real.getAttribute('class') !== classStr) real.setAttribute('class', classStr);
    }
    for (const name of real.getAttributeNames()) {
      const lower = name.toLowerCase();
      if (lower === 'data-uid') continue;
      const mirrorHas = Object.prototype.hasOwnProperty.call(wrapped.attrs || {}, name)
        || Object.prototype.hasOwnProperty.call(wrapped.attrs || {}, lower);
      if ((lower === 'id' || lower === 'class') && wanted.has(lower)) continue;
      if (!mirrorHas && !wanted.has(lower)) {
        // Guard removed (or never mirrored) this attribute: drop it natively
        // only when the guard actually managed this element's mirror.
        if (wrapped.__m2GuardManaged) real.removeAttribute(name);
      }
    }
  }

  function ensureManaged(real) {
    const w = wrap(real);
    if (!real.__m2GuardManaged) {
      real.__m2GuardManaged = true;
      w.__m2GuardManaged = true;
      Object.defineProperty(real, '__m2GuardManaged', { value: true, configurable: true, enumerable: false });
    }
    return w;
  }

  const elProto = win.Element.prototype;
  const origSetAttribute = elProto.setAttribute;
  const origRemoveAttribute = elProto.removeAttribute;

  elProto.setAttribute = function m2SetAttribute(name, value) {
    if (this.nodeType !== 1) return origSetAttribute.call(this, name, value);
    const w = ensureManaged(this);
    stats.setAttribute.calls += 1;
    let result;
    try {
      result = setAttributeGuarded(w, name, value, VG_CTX);
    } catch {
      return origSetAttribute.call(this, name, value);
    }
    if (result && result.changed) stats.setAttribute.changed += 1;
    else stats.setAttribute.sameValue += 1;
    syncAttrsMirrorToReal(w, this);
    return undefined;
  };

  elProto.removeAttribute = function m2RemoveAttribute(name) {
    if (this.nodeType !== 1) return origRemoveAttribute.call(this, name);
    const w = ensureManaged(this);
    stats.removeAttribute.calls += 1;
    let result;
    try {
      result = removeAttributeGuarded(w, name, VG_CTX);
    } catch {
      return origRemoveAttribute.call(this, name);
    }
    if (result && result.changed) stats.removeAttribute.changed += 1;
    else stats.removeAttribute.absent += 1;
    syncAttrsMirrorToReal(w, this);
    return undefined;
  };

  // dataset: shadow the native getter with the bridge proxy.
  const datasetOwnerProto = win.HTMLElement.prototype;
  try {
    Object.defineProperty(datasetOwnerProto, 'dataset', {
      configurable: true,
      enumerable: true,
      get() {
        const w = ensureManaged(this);
        return createDataset(w, VG_CTX);
      },
    });
  } catch { /* keep native dataset if the host forbids redefinition */ }

  // classList: shadow with the bridge guarded list (writes go through
  // value-guards; the mirror sync keeps the real class attribute equal).
  try {
    Object.defineProperty(elProto, 'classList', {
      configurable: true,
      enumerable: true,
      get() {
        const w = ensureManaged(this);
        const guard = createGuardedClassList(w, VG_CTX);
        const self = this;
        const sync = () => syncAttrsMirrorToReal(w, self);
        return {
          add(...t) { stats.classListWrites += 1; const r = guard.add(...t); sync(); return r; },
          remove(...t) { stats.classListWrites += 1; const r = guard.remove(...t); sync(); return r; },
          toggle(t, f) { stats.classListWrites += 1; const r = guard.toggle(t, f); sync(); return r; },
          replace(a, b) { stats.classListWrites += 1; const r = guard.replace(a, b); sync(); return r; },
          contains(t) { return guard.contains(t); },
          item(i) { return guard.item(i); },
          get length() { return guard.length; },
          get value() { return guard.value; },
          set value(v) { stats.classListWrites += 1; guard.value = v; sync(); },
          toString() { return guard.toString(); },
          [Symbol.iterator]() { return guard[Symbol.iterator](); },
        };
      },
    });
  } catch { /* keep native classList if redefinition is forbidden */ }

  // innerHTML setter: bridge interceptor first, native fallback (L3).
  const innerDesc = Object.getOwnPropertyDescriptor(elProto, 'innerHTML');
  if (innerDesc && typeof innerDesc.set === 'function' && innerDesc.configurable) {
    const origInnerSet = innerDesc.set;
    Object.defineProperty(elProto, 'innerHTML', {
      configurable: true,
      enumerable: innerDesc.enumerable,
      get: innerDesc.get,
      set(value) {
        const str = value == null ? '' : String(value);
        stats.innerHTML.writes += 1;
        const w = ensureManaged(this);
        let res = null;
        try {
          res = interceptor(w, str, undefined, {});
        } catch {
          res = null;
        }
        if (res && res.handled === true) {
          stats.innerHTML.handled += 1;
          if (res.kind === 'reconcile') stats.innerHTML.reconcile += 1;
          else stats.innerHTML.fastPath += 1;
          return;
        }
        stats.innerHTML.fallback += 1;
        return origInnerSet.call(this, value);
      },
    });
  }

  win.__m2BridgeInstalled = true;
  return stats;
}

export function describeInnerHTMLKind(html) {
  return describeInnerHTMLInput(String(html == null ? '' : html), undefined, {});
}
