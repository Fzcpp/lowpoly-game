/**
 * Event constructors and window event-target wiring backed by air-vnode events.
 * The host never touches a real DOM Event/Target global; all listeners live in
 * air-vnode listener maps (Map keyed by event type, capture/once/passive/signal
 * semantics inherited from air-vnode/events.mjs).
 */
import {
  VEvent,
  EVENT_PHASE,
  addListener,
  removeListener,
  getListenerMap,
  callListener,
} from '../air-vnode/events.mjs';

export class VCustomEvent extends VEvent {
  constructor(type, init) {
    const options = init && typeof init === 'object' ? init : {};
    super(type, options);
    this.detail = options.detail === undefined ? null : options.detail;
  }
}

export class VErrorEvent extends VEvent {
  constructor(type, init) {
    const options = init && typeof init === 'object' ? init : {};
    super(type, options);
    this.message = options.message === undefined ? '' : String(options.message);
    this.filename = options.filename === undefined ? '' : String(options.filename);
    this.lineno = Number.isFinite(options.lineno) ? Number(options.lineno) : 0;
    this.colno = Number.isFinite(options.colno) ? Number(options.colno) : 0;
    this.error = options.error === undefined ? null : options.error;
  }
}

function safeSet(target, key, value) {
  try {
    target[key] = value;
  } catch {
    // Injected event objects may expose read-only target/currentTarget fields.
  }
}

/**
 * Attach addEventListener / removeEventListener / dispatchEvent to a plain
 * virtual window object and provide internal helpers for lifecycle dispatch.
 *
 * @param {object} target virtual window object
 * @param {{ onListenerError?: (err: any, event: object) => void }} [options]
 */
export function bindWindowEventTarget(target, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const onListenerError = typeof opts.onListenerError === 'function' ? opts.onListenerError : null;

  function addEventListener(type, listener, listenerOptions) {
    addListener(target, type, listener, listenerOptions);
  }

  function removeEventListener(type, listener, listenerOptions) {
    removeListener(target, type, listener, listenerOptions);
  }

  function runListeners(event, phase) {
    const map = getListenerMap(target, false);
    const list = map ? map.get(event.type) : null;
    if (!list || list.length === 0) return;
    const snapshot = list.filter((rec) => !rec.removed);
    if (snapshot.length === 0) return;
    const prevCurrent = event.currentTarget;
    const prevPhase = event.eventPhase;
    safeSet(event, 'currentTarget', target);
    safeSet(event, 'eventPhase', phase);
    try {
      for (const rec of snapshot) {
        if (rec.removed) continue;
        if (rec.once) {
          rec.removed = true;
          if (rec.abortHandler && rec.signal && typeof rec.signal.removeEventListener === 'function') {
            try { rec.signal.removeEventListener('abort', rec.abortHandler); } catch { /* ignore */ }
          }
        }
        safeSet(event, '_inPassive', rec.passive);
        try {
          callListener(rec, event, target);
        } catch (err) {
          if (onListenerError) {
            try { onListenerError(err, event); } catch { /* ignore */ }
          }
        } finally {
          safeSet(event, '_inPassive', false);
        }
        if (event._stopImmediate) break;
      }
    } finally {
      safeSet(event, 'currentTarget', prevCurrent === undefined ? null : prevCurrent);
      safeSet(event, 'eventPhase', typeof prevPhase === 'number' ? prevPhase : EVENT_PHASE.NONE);
      map.set(event.type, list.filter((rec) => !rec.removed));
    }
  }

  function dispatchEvent(event) {
    if (!event || typeof event.type !== 'string' || event.type === '') {
      throw new TypeError('dispatchEvent requires an event with a non-empty type');
    }
    if (event._inDispatch) {
      // Re-entered from air-vnode bubbling (a view event proxy is already in dispatch):
      // deliver to window listeners without overwriting target or dispatch state.
      runListeners(event, EVENT_PHASE.BUBBLING_PHASE);
      return !event.defaultPrevented;
    }
    safeSet(event, '_inDispatch', true);
    safeSet(event, 'target', target);
    try {
      runListeners(event, EVENT_PHASE.AT_TARGET);
    } finally {
      safeSet(event, 'currentTarget', null);
      safeSet(event, 'eventPhase', EVENT_PHASE.NONE);
      safeSet(event, '_inDispatch', false);
    }
    return !event.defaultPrevented;
  }

  /**
   * Deliver an already-dispatched document event to window listeners in bubble
   * phase while preserving event.target (document), matching DOM lifecycle order.
   */
  function dispatchBubbled(event) {
    if (!event || event._stop) return !(event && event.defaultPrevented);
    runListeners(event, EVENT_PHASE.BUBBLING_PHASE);
    return !event.defaultPrevented;
  }

  target.addEventListener = addEventListener;
  target.removeEventListener = removeEventListener;
  target.dispatchEvent = dispatchEvent;
  return { addEventListener, removeEventListener, dispatchEvent, dispatchBubbled };
}
