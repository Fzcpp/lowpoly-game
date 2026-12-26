/**
 * createAirWebHost: virtual browser-global host for a VirtualDocument.
 *
 * Wires a plain virtual window object (window/self/top/parent cycle) whose
 * events are backed by the air-vnode event system, plus pure JS location and
 * history, memory/injected localStorage, timers (injected scheduler or a
 * platform.now/requestFrame driven queue), matchMedia over the air-style media
 * matcher, performance.now, navigator, viewport fields, console proxy and the
 * script runner. No host DOM globals, no dynamic code generation and no node:
 * imports are used in this module.
 */
import { VEvent } from '../air-vnode/events.mjs';
import { VCustomEvent, VErrorEvent, bindWindowEventTarget } from './events.mjs';
import { createLocation } from './location.mjs';
import { createHistory } from './history.mjs';
import { resolveLocalStorage } from './storage.mjs';
import { createMediaTracker } from './media.mjs';
import { createTimerService } from './timers.mjs';
import { createHostConsole } from './console.mjs';
import { createScriptRunner } from './scripts.mjs';

function normalizeViewport(input, fallback) {
  const base = fallback || { width: 0, height: 0, dpr: 1 };
  const src = input && typeof input === 'object' ? input : {};
  const widthRaw = src.width !== undefined
    ? Number(src.width)
    : (src.innerWidth !== undefined ? Number(src.innerWidth) : base.width);
  const heightRaw = src.height !== undefined
    ? Number(src.height)
    : (src.innerHeight !== undefined ? Number(src.innerHeight) : base.height);
  const dprRaw = src.dpr !== undefined
    ? Number(src.dpr)
    : (src.devicePixelRatio !== undefined
      ? Number(src.devicePixelRatio)
      : (src.pixelRatio !== undefined ? Number(src.pixelRatio) : base.dpr));
  const width = Number.isFinite(widthRaw) && widthRaw >= 0 ? widthRaw : base.width;
  const height = Number.isFinite(heightRaw) && heightRaw >= 0 ? heightRaw : base.height;
  const dpr = Number.isFinite(dprRaw) && dprRaw > 0 ? dprRaw : base.dpr;
  return { width, height, dpr };
}

function finiteClock(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function createAirWebHost(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createAirWebHost requires an options object');
  }
  const doc = options.doc;
  if (!doc || typeof doc !== 'object' || doc.nodeType !== 9) {
    throw new TypeError('createAirWebHost requires doc to be a VirtualDocument (nodeType 9)');
  }
  const env = options.env && typeof options.env === 'object' ? options.env : {};
  const platform = options.platform && typeof options.platform === 'object' ? options.platform : null;
  const scheduler = options.scheduler && typeof options.scheduler === 'object' ? options.scheduler : null;

  let virtualNow = 0;
  function resolveNow() {
    if (options.clock !== undefined && options.clock !== null) {
      let candidate = null;
      if (typeof options.clock === 'function') candidate = finiteClock(options.clock());
      else if (typeof options.clock === 'object' && typeof options.clock.now === 'function') candidate = finiteClock(options.clock.now());
      if (candidate !== null) return candidate;
    }
    if (platform && typeof platform.now === 'function') {
      const value = finiteClock(platform.now());
      if (value !== null) return value;
    }
    if (scheduler && typeof scheduler.now === 'function') {
      const value = finiteClock(scheduler.now());
      if (value !== null) return value;
    }
    if (env.performance && typeof env.performance.now === 'function') {
      const value = finiteClock(env.performance.now());
      if (value !== null) return value;
    }
    return virtualNow;
  }

  const hostConsole = createHostConsole({
    forward: env.console && typeof env.console === 'object' ? env.console : null,
    now: resolveNow,
  });

  const errors = [];
  const previousDefaultView = doc.defaultView === undefined ? null : doc.defaultView;
  const win = {};
  const windowEvents = bindWindowEventTarget(win, {
    onListenerError: (err) => {
      hostConsole.error('window event listener threw:', err);
    },
  });

  let platformViewport = { width: 0, height: 0, dpr: 1 };
  if (platform && typeof platform.getViewport === 'function') {
    try { platformViewport = normalizeViewport(platform.getViewport(), platformViewport); } catch { /* ignore */ }
  }
  let currentViewport = normalizeViewport(options.viewport, platformViewport);
  function getViewportCopy() {
    return { width: currentViewport.width, height: currentViewport.height, dpr: currentViewport.dpr };
  }

  const loc = createLocation(options.baseUrl);
  const storage = resolveLocalStorage(options, env);
  let disposed = false;

  const mediaTracker = createMediaTracker({
    getViewport: getViewportCopy,
    createChangeEvent: (mql) => {
      const event = new VEvent('change');
      event.matches = mql.matches;
      event.media = mql.media;
      return event;
    },
    onHandlerError: (err) => {
      hostConsole.error('matchMedia onchange threw:', err);
    },
  });
  const matchMediaFn = mediaTracker.matchMedia;

  function reportError(input) {
    const info = input && typeof input === 'object' ? input : {};
    const rawError = info.error === undefined ? null : info.error;
    let message = info.message;
    if (message === undefined || message === null) {
      if (rawError && typeof rawError.message === 'string') message = rawError.message;
      else message = rawError === null || rawError === undefined ? 'Script error' : String(rawError);
    }
    message = String(message);
    const filename = info.filename !== undefined && info.filename !== null
      ? String(info.filename)
      : (info.src !== undefined && info.src !== null ? String(info.src) : loc.href);
    const record = {
      phase: typeof info.phase === 'string' ? info.phase : 'error',
      message,
      filename,
      lineno: Number.isFinite(info.lineno) ? Number(info.lineno) : 0,
      colno: Number.isFinite(info.colno) ? Number(info.colno) : 0,
      code: info.code === undefined ? null : info.code,
      src: info.src === undefined ? null : info.src,
      index: info.index === undefined ? null : info.index,
      error: rawError,
    };
    errors.push(record);
    const event = new VErrorEvent('error', {
      cancelable: true,
      message: record.message,
      filename: record.filename,
      lineno: record.lineno,
      colno: record.colno,
      error: record.error,
    });
    try { windowEvents.dispatchEvent(event); } catch { /* isolated error listener failure */ }
    if (!event.defaultPrevented && typeof win.onerror === 'function') {
      try {
        win.onerror.call(win, record.message, record.filename, record.lineno, record.colno, record.error);
      } catch (err) {
        hostConsole.error('window.onerror threw:', err);
      }
    }
    return record;
  }

  const timerService = createTimerService({
    platform,
    scheduler,
    now: resolveNow,
    onCallbackError: (err, kind) => {
      const phase = kind === 'interval' ? 'interval' : (kind === 'timeout' ? 'timeout' : 'animation-frame');
      reportError({
        phase,
        error: err,
        message: err && err.message ? err.message : String(err),
        filename: loc.href,
      });
    },
  });

  function dispatchPopState(state) {
    const event = new VEvent('popstate');
    event.state = state;
    windowEvents.dispatchEvent(event);
    if (typeof win.onpopstate === 'function') {
      try { win.onpopstate.call(win, event); } catch (err) { hostConsole.error('window.onpopstate threw:', err); }
    }
  }

  const hist = createHistory({ location: loc, dispatchPopState });

  const navSource = options.navigator && typeof options.navigator === 'object'
    ? options.navigator
    : (env.navigator && typeof env.navigator === 'object' ? env.navigator : {});
  function navString(key, fallback) {
    const value = navSource[key];
    return typeof value === 'string' && value.length > 0 ? value : fallback;
  }
  const navigatorObj = {
    userAgent: navString('userAgent', 'AirWebHost/1.0'),
    platform: navString('platform', 'air'),
    language: navString('language', 'zh-CN'),
  };

  const performanceObj = {
    now: () => resolveNow(),
  };

  const EventCtor = typeof options.Event === 'function'
    ? options.Event
    : (env.Event && typeof env.Event === 'function' ? env.Event : VEvent);
  const CustomEventCtor = typeof options.CustomEvent === 'function'
    ? options.CustomEvent
    : (env.CustomEvent && typeof env.CustomEvent === 'function' ? env.CustomEvent : VCustomEvent);
  const ErrorEventCtor = typeof options.ErrorEvent === 'function' ? options.ErrorEvent : VErrorEvent;

  win.window = win;
  win.self = win;
  win.top = win;
  win.parent = win;
  win.globalThis = win;
  win.document = doc;
  Object.defineProperty(win, 'location', {
    enumerable: true,
    configurable: true,
    get() { return loc; },
    set(value) {
      if (value !== loc) loc.assign(String(value == null ? '' : value));
    },
  });
  win.history = hist;
  win.localStorage = storage;
  win.matchMedia = matchMediaFn;
  win.setTimeout = timerService.setTimeout;
  win.clearTimeout = timerService.clearTimeout;
  win.setInterval = timerService.setInterval;
  win.clearInterval = timerService.clearInterval;
  win.requestAnimationFrame = timerService.requestAnimationFrame;
  win.cancelAnimationFrame = timerService.cancelAnimationFrame;
  win.performance = performanceObj;
  win.navigator = navigatorObj;
  win.console = hostConsole;
  win.Event = EventCtor;
  win.CustomEvent = CustomEventCtor;
  win.ErrorEvent = ErrorEventCtor;
  win.onerror = null;
  win.onload = null;
  win.onresize = null;
  win.onpopstate = null;

  Object.defineProperty(win, 'innerWidth', {
    enumerable: true,
    configurable: true,
    get() { return currentViewport.width; },
  });
  Object.defineProperty(win, 'innerHeight', {
    enumerable: true,
    configurable: true,
    get() { return currentViewport.height; },
  });
  Object.defineProperty(win, 'devicePixelRatio', {
    enumerable: true,
    configurable: true,
    get() { return currentViewport.dpr; },
  });

  doc.defaultView = win;

  function resize(nextViewport) {
    const next = normalizeViewport(nextViewport, currentViewport);
    const changed = next.width !== currentViewport.width
      || next.height !== currentViewport.height
      || next.dpr !== currentViewport.dpr;
    if (!changed) return getViewportCopy();
    currentViewport = next;
    mediaTracker.update();
    const event = new VEvent('resize');
    windowEvents.dispatchEvent(event);
    if (typeof win.onresize === 'function') {
      try { win.onresize.call(win, event); } catch (err) { hostConsole.error('window.onresize threw:', err); }
    }
    return getViewportCopy();
  }

  function resolveHostLoader() {
    if (typeof options.loadBytes === 'function') return options.loadBytes;
    if (typeof options.loadScript === 'function') return options.loadScript;
    if (typeof options.fetchBytes === 'function') return options.fetchBytes;
    if (platform && typeof platform.fetchBytes === 'function') return (url, meta) => platform.fetchBytes(url, meta);
    return null;
  }

  const defaultEvaluator = typeof options.evaluator === 'function'
    ? options.evaluator
    : (typeof options.evaluate === 'function' ? options.evaluate : null);

  const runDocumentScripts = createScriptRunner({
    doc,
    window: win,
    getHref: () => loc.href,
    dispatchWindowEvent: (event) => windowEvents.dispatchEvent(event),
    dispatchWindowBubbled: (event) => windowEvents.dispatchBubbled(event),
    reportError,
    defaultEvaluator,
    defaultLoadBytes: resolveHostLoader(),
  });

  function runScripts(runOptions) {
    if (disposed) throw new Error('AirWebHost is disposed');
    return runDocumentScripts(runOptions);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try { timerService.dispose(); } catch { /* ignore */ }
    try { mediaTracker.clear(); } catch { /* ignore */ }
    if (doc.defaultView === win) doc.defaultView = previousDefaultView;
  }

  const handle = {
    window: win,
    document: doc,
    location: loc,
    history: hist,
    localStorage: storage,
    matchMedia: matchMediaFn,
    setTimeout: timerService.setTimeout,
    clearTimeout: timerService.clearTimeout,
    setInterval: timerService.setInterval,
    clearInterval: timerService.clearInterval,
    requestAnimationFrame: timerService.requestAnimationFrame,
    cancelAnimationFrame: timerService.cancelAnimationFrame,
    performance: performanceObj,
    navigator: navigatorObj,
    console: hostConsole,
    errors,
    get innerWidth() { return currentViewport.width; },
    get innerHeight() { return currentViewport.height; },
    get devicePixelRatio() { return currentViewport.dpr; },
    get disposed() { return disposed; },
    getViewport: getViewportCopy,
    resize,
    runScripts,
    pendingTimers: () => timerService.pendingCount(),
    dispose,
  };
  return handle;
}
