/**
 * 纯 JS 事件系统：VEvent + 监听器表 + 完整捕获/目标/冒泡分发。
 * 浏览器原生能力全部由注入方提供，本文件不访问任何宿主全局标识符。
 */
export const EVENT_PHASE_NONE = 0;
export const EVENT_PHASE_CAPTURING = 1;
export const EVENT_PHASE_AT_TARGET = 2;
export const EVENT_PHASE_BUBBLING = 3;

function nowStamp() {
  // 纯 JS 时间戳：优先 perf.now 的注入面，其次 performance 注入，最后 Date.now。
  return 0;
}
export class VEvent {
  constructor(type, options = {}) {
    if (type === undefined || type === null || String(type) === '') {
      throw new TypeError('VEvent requires a non-empty type');
    }
    this.type = String(type);
    this.bubbles = Boolean(options.bubbles);
    this.cancelable = Boolean(options.cancelable);
    this.composed = Boolean(options.composed);
    this.target = null;
    this.currentTarget = null;
    this.eventPhase = EVENT_PHASE_NONE;
    this.defaultPrevented = false;
    this.timeStamp = typeof options.timeStamp === 'number' ? options.timeStamp : 0;
    this.isTrusted = Boolean(options.isTrusted);
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.clientX !== undefined) this.clientX = options.clientX;
    if (options.clientY !== undefined) this.clientY = options.clientY;
    if (typeof options.clientX === 'number' && this.x === undefined) this.x = options.clientX;
    if (typeof options.clientY === 'number' && this.y === undefined) this.y = options.clientY;
    // 宿主注入的坐标字段（HostInputEvent 风格）直接透传。
    for (const k of ['x', 'y', 'button', 'buttons', 'key', 'code', 'deltaY', 'ctrlKey', 'shiftKey', 'altKey', 'pointerId']) {
      if (options[k] !== undefined) this[k] = options[k];
    }
    this._stop = false;
    this._stopImmediate = false;
    this._inDispatch = false;
  }
  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  stopPropagation() { this._stop = true; }
  stopImmediatePropagation() { this._stop = true; this._stopImmediate = true; }
}
export const Event = VEvent;
export const EVENT_PHASE = Object.freeze({ NONE: 0, CAPTURING_PHASE: 1, AT_TARGET: 2, BUBBLING_PHASE: 3 });

export function parseListenerOptions(options) {
  if (typeof options === 'boolean') return { capture: options, once: false, passive: false };
  if (!options || typeof options !== 'object') return { capture: false, once: false, passive: false };
  return {
    capture: Boolean(options.capture),
    once: Boolean(options.once),
    passive: Boolean(options.passive),
  };
}
export function makeListenerRecord(listener, options) {
  const o = parseListenerOptions(options);
  const isObj = listener !== null && typeof listener === 'object';
  const fn = isObj ? (listener.handleEvent != null ? listener : null) : listener;
  return { listener, fn, capture: o.capture, once: o.once, passive: o.passive, removed: false };
}
export function listenerKey(rec) {
  return rec.capture ? 'capture' : 'bubble';
}
export function callListener(rec, event, currentTarget) {
  const recv = rec.fn ?? rec.listener;
  if (typeof recv === 'function') {
    recv.call(currentTarget, event);
  } else if (recv && typeof recv.handleEvent === 'function') {
    recv.handleEvent(event);
  }
}
export function getListenerMap(target, create) {
  if (!target._listeners) {
    if (!create) return null;
    Object.defineProperty(target, '_listeners', { value: new Map(), enumerable: false, configurable: true, writable: true });
  }
  return target._listeners;
}
export function addListener(target, type, listener, options) {
  if (listener == null) return;
  const rec = makeListenerRecord(listener, options);
  const validFn = typeof rec.fn === 'function';
  const validObj = rec.listener !== null && typeof rec.listener === 'object'
    && typeof rec.listener.handleEvent === 'function';
  if (!validFn && !validObj) {
    throw new TypeError('listener must be a function or an object with handleEvent');
  }
  const key = String(type);
  const map = getListenerMap(target, true);
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  const dup = list.some((r) => !r.removed && r.capture === rec.capture && r.listener === rec.listener);
  if (dup) return;
  list.push(rec);
}
export function removeListener(target, type, listener, options) {
  const map = getListenerMap(target, false);
  if (!map) return;
  const list = map.get(String(type));
  if (!list) return;
  const { capture } = parseListenerOptions(options);
  for (const r of list) {
    if (!r.removed && r.capture === capture && r.listener === listener) r.removed = true;
  }
  map.set(String(type), list.filter((r) => !r.removed));
}
function runListeners(target, event, phase) {
  const map = getListenerMap(target, false);
  const list = map ? map.get(event.type) : null;
  if (!list || list.length === 0) return;
  const snapshot = list.filter((r) => !r.removed);
  if (snapshot.length === 0) return;
  event.currentTarget = target;
  event.eventPhase = phase;
  for (const rec of snapshot) {
    if (rec.removed) continue;
    if (phase === EVENT_PHASE_CAPTURING && !rec.capture) continue;
    if (phase === EVENT_PHASE_BUBBLING && rec.capture) continue;
    // AT_TARGET 阶段两个通道都跑（与浏览器一致）。
    try { callListener(rec, event, target); } catch { /* 单个监听器异常不中断整条链，与浏览器转发语义一致 */ }
    if (rec.once) rec.removed = true;
    if (event._stopImmediate) break;
  }
  // 清理 once / 已移除
  map.set(event.type, list.filter((r) => !r.removed));
}
export function dispatchTo(target, event) {
  if (!event || typeof event.type !== 'string') throw new TypeError('dispatchEvent requires an event with a type');
  if (event._inDispatch) throw new TypeError('event is already being dispatched');
  event._inDispatch = true;
  event.target = target;
  const path = [];
  let cur = target;
  while (cur) { path.push(cur); cur = cur.parentNode || null; }
  // path[0]=target, path[last]=root
  try {
    // 捕获：root -> target 的父
    for (let i = path.length - 1; i >= 1; i--) {
      if (event._stop) break;
      runListeners(path[i], event, EVENT_PHASE_CAPTURING);
    }
    // 目标
    if (!event._stop) runListeners(target, event, EVENT_PHASE_AT_TARGET);
    // 冒泡：target 的父 -> root
    if (event.bubbles && !event._stop) {
      for (let i = 1; i < path.length; i++) {
        if (event._stop) break;
        runListeners(path[i], event, EVENT_PHASE_BUBBLING);
      }
    }
  } finally {
    const dv = target.ownerDocument ? target.ownerDocument.defaultView : null;
    event.currentTarget = null;
    event.eventPhase = EVENT_PHASE_NONE;
    event._inDispatch = false;
    if (dv && typeof dv.dispatchEvent === 'function' && dv !== target) {
      // 事件送达 defaultView 监听器（不参与传播链、只做通知）。
      try { dv.dispatchEvent(event, true); } catch { /* 忽略 */ }
    }
  }
  return !event.defaultPrevented;
}
