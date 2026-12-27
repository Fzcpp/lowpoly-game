// Shared fakes for air-visual-diff tests (pure Node, no Chrome, no network beyond loopback).
// The fake CDP client, fake spawn child, fake slot and fake screenshot PNGs let every test
// run hermetically: no real Chrome is launched and no real game site is required.

import { EventEmitter } from 'node:events';
import { encodePng, decodePng } from '../../tools/air-gate/png-diff.mjs';

export { encodePng, decodePng };

/** Deterministic RGBA image factory: `pixelAt(x, y)` returns [r, g, b, a]. */
export function makeImage(width, height, pixelAt) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelAt(x, y);
      const at = (y * width + x) * 4;
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = a === undefined ? 255 : a;
    }
  }
  return { width, height, data };
}

export function makeSolidImage(width, height, rgba) {
  return makeImage(width, height, () => rgba);
}

/** 8x8 black image with a 2x2 white block at (1,1)-(2,2) — the classic tiny diff fixture. */
export function makeOriginalTiny() {
  return makeImage(8, 8, (x, y) => (
    (x === 1 || x === 2) && (y === 1 || y === 2) ? [255, 255, 255, 255] : [0, 0, 0, 255]
  ));
}

/** Same as the original except pixel (5,5) is white instead of black. */
export function makeAirTiny() {
  return makeImage(8, 8, (x, y) => {
    if (x === 5 && y === 5) return [255, 255, 255, 255];
    return (x === 1 || x === 2) && (y === 1 || y === 2) ? [255, 255, 255, 255] : [0, 0, 0, 255];
  });
}

export function makePngBytes(width, height, pixelAt) {
  return encodePng(makeImage(width, height, pixelAt));
}

export function makePassingProbe() {
  return {
    canvasCount: 1,
    visibleCanvasCount: 1,
    canvasId: 'air-canvas',
    canvasVisible: true,
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
  };
}

export function makePassingSample() {
  return {
    ready: true,
    error: null,
    diagnostics: {
      version: 'air-web-boot/1',
      state: 'ready',
      mode: 'canvas2d',
      viewport: { width: 8, height: 8, dpr: 1 },
      frames: { renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5 },
      scripts: { executed: 1, failed: 0, skipped: 0, stopped: false, entries: [] },
      errors: [],
    },
    zeroDom: { pass: true },
    frameCount: 5,
    mode: 'canvas2d',
    runtimeErrors: [],
    runtimeErrorCount: 0,
    webhostErrorCount: 0,
  };
}

/**
 * Fake Chrome child process (EventEmitter with stdio streams + kill recording).
 * Emits the DevTools banner on stderr unless `suppressBanner` is set.
 */
export function createFakeChromeChild(options = {}) {
  const child = new EventEmitter();
  child.pid = options.pid || 424242;
  child.exitCode = null;
  child.killedWith = [];
  child.kill = (signal) => {
    child.killedWith.push(signal);
    if (options.exitOnKill !== false) {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', 0, null));
    }
    return true;
  };
  function makeStream() {
    const listeners = {};
    return {
      on(event, fn) {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(fn);
        return this;
      },
      emitData(text) {
        for (const fn of listeners.data || []) fn(Buffer.from(text));
      },
    };
  }
  child.stderr = makeStream();
  child.stdout = makeStream();
  if (!options.suppressBanner) {
    const banner = options.banner || 'DevTools listening on ws://127.0.0.1:9222/devtools/browser/fake\n';
    queueMicrotask(() => child.stderr.emitData(banner));
  }
  if (options.failSpawn) {
    queueMicrotask(() => child.emit('error', new Error('spawn ENOENT')));
  }
  return child;
}

/**
 * Fake CDP client factory result. `send` answers canned responses per method;
 * `on` registers event listeners the test can fire via `emit(method, params)`.
 * The screenshot defaults to an 8x8 deterministic PNG (the tiny fixture).
 */
export function createFakeCdpClient(options = {}) {
  const listeners = new Map();
  const calls = [];
  const defaultScreenshot = options.screenshotBytes || encodePng(makeOriginalTiny());
  const screenshotB64 = options.screenshotB64 || Buffer.from(defaultScreenshot).toString('base64');

  const client = {
    calls,
    closed: false,
    connectCount: 0,
    async connect() {
      client.connectCount += 1;
      return client;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    emit(event, params, sessionId) {
      const set = listeners.get(event);
      if (set) for (const fn of set) fn(params || {}, sessionId);
    },
    close() {
      client.closed = true;
    },
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (typeof options.onSend === 'function') options.onSend(client, method, params, sessionId);
      switch (method) {
        case 'Target.getTargets':
          return { targetInfos: [{ targetId: 'fake-page-1', type: 'page' }] };
        case 'Target.attachToTarget':
          return { sessionId: 'fake-session-1' };
        case 'Page.enable':
        case 'Page.setLifecycleEventsEnabled':
        case 'Runtime.enable':
        case 'Log.enable':
        case 'Emulation.setDeviceMetricsOverride':
          return {};
        case 'Page.navigate': {
          const result = options.navigateResult ? { ...options.navigateResult } : {};
          if (Array.isArray(options.navigateEvents) && options.navigateEvents.length > 0) {
            // Real Chrome resolves Page.navigate first, then emits frameNavigated
            // and loadEventFired on the attached page session.
            setTimeout(() => {
              for (const ev of options.navigateEvents) {
                client.emit(ev.event, ev.params || {}, ev.sessionId === undefined ? sessionId : ev.sessionId);
              }
            }, 0);
          }
          return result;
        }
        case 'Runtime.evaluate': {
          const expr = String(params.expression || '');
          if (expr.includes('requestAnimationFrame')) {
            return { result: { value: true } };
          }
          return { result: { value: null } };
        }
        case 'Page.captureScreenshot': {
          if (options.emitLoadOnScreenshot === true) {
            client.emit('Page.loadEventFired', { timestamp: 1 }, 'fake-session-1');
          }
          return { data: screenshotB64 };
        }
        default:
          return {};
      }
    },
  };
  return client;
}

export function createFakeCdpFactory(options = {}) {
  const created = [];
  const factory = (wsUrl, factoryOptions) => {
    const client = createFakeCdpClient(options);
    client.wsUrl = wsUrl;
    client.factoryOptions = factoryOptions;
    created.push(client);
    return client;
  };
  factory.created = created;
  return factory;
}

/**
 * Spec-shaped CDP events emitted after Page.navigate resolves:
 * Page.frameNavigated for the main frame, then Page.loadEventFired whose only
 * parameter is `timestamp` (CDP carries no frameId on loadEventFired).
 */
export function makeSpecLoadEvents(frameId = 'frame-main', loaderId = 'L1') {
  return [
    { event: 'Page.frameNavigated', params: { frame: { id: frameId, loaderId, url: 'http://127.0.0.1:0/' } } },
    { event: 'Page.loadEventFired', params: { timestamp: 12345.678 } },
  ];
}

export function createFakeSlot(options = {}) {
  const state = { released: 0 };
  return {
    ok: options.ok !== false,
    reason: options.reason || null,
    slotPath: options.ok === false ? null : '/fake/.team/slots/fake.lock',
    state,
    async release() {
      state.released += 1;
      return { released: true };
    },
  };
}

export function createFakeOriginalServer(options = {}) {
  const state = { closed: 0, url: options.url || 'http://127.0.0.1:0' };
  return {
    url: state.url,
    host: '127.0.0.1',
    port: 0,
    close: async () => { state.closed += 1; },
    state,
  };
}

/** Fake capture result with a deterministic tiny PNG screenshot. */
export function makeFakeCaptureResult(overrides = {}) {
  return {
    ok: true,
    screenshotBytes: encodePng(makeOriginalTiny()),
    url: 'http://127.0.0.1:0/',
    entryFile: '/fake/games/brick-breaker/site/index.html',
    chromeVersion: 'Chrome/159.0',
    consoleMessages: [],
    pageErrors: [],
    timedOut: false,
    error: null,
    ...overrides,
  };
}

/** Fake AIR sample capture result with a deterministic tiny PNG screenshot. */
export function makeFakeAirCaptureResult(overrides = {}) {
  return {
    ok: true,
    exitCode: 0,
    screenshotBytes: encodePng(makeAirTiny()),
    screenshotPath: '/fake/out/air-sample-runner/brick-breaker/screenshot.png',
    reportPath: '/fake/out/air-sample-runner/brick-breaker/report.json',
    report: { pass: true, ok: true, gameId: 'brick-breaker' },
    error: null,
    ...overrides,
  };
}
