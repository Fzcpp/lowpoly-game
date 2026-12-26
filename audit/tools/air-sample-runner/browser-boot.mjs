/**
 * Browser-side boot for the air sample runner (M553).
 *
 * Runs in a real headless Chrome page served by `serve-sample.mjs`. Builds the real browser
 * environment (document / window / performance / requestAnimationFrame / cancelAnimationFrame /
 * FontFace / fetch / createImageBitmap / ResizeObserver / Blob) from the page globals, fetches
 * the FontShaper wasm from `/crates/...`, then calls `createAirGameBoot` from
 * `/src/air-web-boot/index.mjs` with `baseUrl` pointing at the sample game site
 * (`<origin>/game/<id>/`). The original game page (HTML/CSS/scripts) is fetched through the
 * same origin; its scripts execute inside the virtual document (VirtualDocument + webhost),
 * while the real page document only ever hosts the single AIR screen canvas.
 *
 * Evidence surface: `window.__airSample` is the live sample record
 * `{ ready, error, diagnostics, zeroDom, frameCount, mode, baseUrl }` carrying two methods
 * (`refreshDiagnostics()` re-reads boot diagnostics + DOM probe, `dispose()` disposes the boot);
 * the JSON fields are refreshed as the boot settles and `JSON.stringify(window.__airSample)`
 * serializes only the data fields. `window.__airSampleProbe()` returns the live page DOM probe
 * (canvas count, visible non-canvas elements) consumed by the Node CDP runner.
 *
 * Script evaluation: `createAirGameBoot` requires an injected evaluator. `evaluateGameScript`
 * compiles each game script with `new Function` (never ambient `eval` on the page global scope)
 * and shadows the standard browser globals as parameters bound to the *virtual* window, so bare
 * `document` / `window` / `location` / timer references inside game code resolve to the virtual
 * host instead of leaking into the real runner page. Standard Web APIs the virtual window does
 * not provide (`fetch`, `URL`, `URLSearchParams`, `Blob`, `Image`, `getComputedStyle`,
 * `queueMicrotask`, `atob`/`btoa`, event constructors, ...) fall back to the injected ambient
 * page globals (with `fetch` re-anchored at the game base URL) instead of being shadowed to
 * `undefined`; timers and DOM remain exclusively virtual. Each script element gets its own
 * function scope (top-level `var`/`let` do not leak between script elements the way a classic
 * browser would share them); bundled single-file games are unaffected.
 *
 * Script failures fail closed: `scriptErrors` defaults to `'throw'` (the upstream boot default)
 * and even with `'record'` the boot fails when diagnostics report failed scripts or boot errors,
 * so `window.__airSample.ready` is never `true` for a game whose scripts failed.
 *
 * Browser module: zero `node:` imports, no third-party dependencies. All host capabilities are
 * reached through the injected `globals` object (defaults to `globalThis`) so pure Node tests
 * can drive this module with a fake page.
 */

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';

export const SAMPLE_BROWSER_BOOT_VERSION = 'air-sample-browser-boot/1';
export const SHAPER_WASM_PATH = '/crates/audit-font-shaper/dist/audit_font_shaper.wasm';
export const DEFAULT_SAMPLE_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
export const DEFAULT_MIN_FRAMES = 3;
export const DEFAULT_BOOT_TIMEOUT_MS = 15000;

const SAMPLE_ERROR_CODES = Object.freeze({
  BASE_URL_REQUIRED: 'SAMPLE_BASE_URL_REQUIRED',
  ENV_UNAVAILABLE: 'SAMPLE_ENV_UNAVAILABLE',
  FETCH_UNAVAILABLE: 'SAMPLE_FETCH_UNAVAILABLE',
  SHAPER_FETCH_FAILED: 'SAMPLE_SHAPER_FETCH_FAILED',
  FRAME_TIMEOUT: 'SAMPLE_BOOT_TIMEOUT',
  SCRIPT_FAILED: 'SAMPLE_SCRIPT_FAILED',
});

function sampleError(code, message, cause) {
  const err = new Error(message);
  err.name = 'AirSampleBootError';
  err.code = code;
  if (cause !== undefined) err.cause = cause;
  return err;
}

function errorMessageOf(err) {
  if (err && typeof err.message === 'string') return err.message;
  return String(err);
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function safeJsonClone(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function nowMsFrom(globals) {
  const perf = globals && globals.performance;
  if (perf && typeof perf.now === 'function') {
    try {
      const v = perf.now();
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    } catch {
      // Fall through to Date.now.
    }
  }
  return Date.now();
}

/**
 * Resolve the FontShaper wasm URL for a game base URL. Absolute http(s) base URLs contribute
 * their origin; anything else falls back to a same-origin absolute path.
 */
export function resolveShaperWasmUrl(baseUrl) {
  if (typeof baseUrl === 'string' && /^https?:\/\//i.test(baseUrl)) {
    try {
      const origin = new URL(baseUrl).origin;
      if (origin && origin !== 'null') return `${origin}${SHAPER_WASM_PATH}`;
    } catch {
      // Fall through to the relative absolute path.
    }
  }
  return SHAPER_WASM_PATH;
}

/**
 * Wrap a fetch function so relative URLs resolve against the game base URL instead of the
 * runner page URL (the virtual game location is `<origin>/game/<id>/`, the real page is
 * `/runner`). Absolute and special-scheme URLs pass through `new URL` unchanged.
 */
export function createBaseResolvingFetch(fetchFn, baseUrl) {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('createBaseResolvingFetch requires a fetch function');
  }
  return function baseResolvingFetch(url, init) {
    let resolved = url;
    if (typeof baseUrl === 'string' && baseUrl.length > 0) {
      if (typeof url === 'string') {
        try { resolved = new URL(url, baseUrl).href; } catch { resolved = url; }
      } else if (isObjectLike(url) && typeof url.url === 'string') {
        try { resolved = new URL(url.url, baseUrl).href; } catch { resolved = url; }
      }
    }
    return fetchFn(resolved, init);
  };
}

/**
 * Build the injected browser env expected by `createBrowserHost(env)` (and therefore by
 * `createAirGameBoot`) from explicit page globals. `globals` defaults to `globalThis`;
 * pure Node tests inject a fake page object.
 */
export function createBrowserEnvFromPage(globals, baseUrl) {
  const g = globals !== undefined && globals !== null ? globals : globalThis;
  if (!isObjectLike(g)) {
    throw sampleError(SAMPLE_ERROR_CODES.ENV_UNAVAILABLE, 'createBrowserEnvFromPage: globals object is required');
  }
  const doc = g.document;
  if (!doc || typeof doc.createElement !== 'function') {
    throw sampleError(
      SAMPLE_ERROR_CODES.ENV_UNAVAILABLE,
      'createBrowserEnvFromPage: globals.document with createElement is required',
    );
  }
  const win = isObjectLike(g.window) ? g.window : g;
  const env = {
    document: doc,
    realDocument: doc,
    window: win,
    globalThis: g,
    performance: g.performance,
    FontFace: g.FontFace,
    ResizeObserver: g.ResizeObserver,
    Blob: g.Blob,
    location: g.location,
  };
  const rafTarget = typeof win.requestAnimationFrame === 'function' ? win : g;
  if (typeof rafTarget.requestAnimationFrame === 'function') {
    env.requestAnimationFrame = (cb) => rafTarget.requestAnimationFrame(cb);
  }
  const cafTarget = typeof win.cancelAnimationFrame === 'function' ? win : g;
  if (typeof cafTarget.cancelAnimationFrame === 'function') {
    env.cancelAnimationFrame = (id) => cafTarget.cancelAnimationFrame(id);
  }
  if (typeof g.fetch === 'function') {
    env.fetch = createBaseResolvingFetch((url, init) => g.fetch(url, init), baseUrl);
  }
  if (typeof g.createImageBitmap === 'function') {
    env.createImageBitmap = (blob, options) => g.createImageBitmap(blob, options);
  }
  // Forward virtual console calls to the real page console so game `console.error` reaches CDP
  // `Runtime.consoleAPICalled` evidence instead of only the virtual host entry list.
  if (isObjectLike(g.console)) env.console = g.console;
  return env;
}

/**
 * Fetch the FontShaper wasm bytes through the env fetch. Fails closed with
 * `SAMPLE_SHAPER_FETCH_FAILED` on HTTP errors.
 */
export async function fetchShaperWasmBytes(env, baseUrl, shaperUrl) {
  if (!env || typeof env.fetch !== 'function') {
    throw sampleError(SAMPLE_ERROR_CODES.FETCH_UNAVAILABLE, 'fetchShaperWasmBytes: env.fetch is required');
  }
  const url = typeof shaperUrl === 'string' && shaperUrl.length > 0 ? shaperUrl : resolveShaperWasmUrl(baseUrl);
  let res;
  try {
    res = await env.fetch(url);
  } catch (err) {
    throw sampleError(
      SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED,
      `failed to fetch FontShaper wasm from ${url}: ${errorMessageOf(err)}`,
      err,
    );
  }
  if (!res || res.ok === false) {
    throw sampleError(
      SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED,
      `failed to fetch FontShaper wasm from ${url} (${res ? res.status : 'no-response'})`,
    );
  }
  if (typeof res.arrayBuffer !== 'function') {
    throw sampleError(SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED, `FontShaper wasm response for ${url} has no arrayBuffer()`);
  }
  const buf = await res.arrayBuffer();
  if (buf instanceof Uint8Array) return buf;
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  throw sampleError(SAMPLE_ERROR_CODES.SHAPER_FETCH_FAILED, `FontShaper wasm response for ${url} is not binary data`);
}

/**
 * Standard browser globals shadowed as parameters when evaluating game scripts. Each is bound to
 * the corresponding property of the virtual window first; when the virtual window does not
 * supply it, standard Web APIs fall back to the ambient page globals (see `evaluateGameScript`)
 * while DOM/timer globals stay virtual-only so game code cannot reach the real page's timers.
 */
export const EVALUATOR_SHADOW_GLOBALS = Object.freeze([
  'window', 'document', 'self', 'globalThis', 'location', 'navigator',
  'localStorage', 'sessionStorage',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask',
  'fetch', 'performance', 'console',
  'innerWidth', 'innerHeight', 'devicePixelRatio', 'addEventListener', 'removeEventListener', 'dispatchEvent',
  'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'ErrorEvent',
  'MouseEvent', 'KeyboardEvent', 'PointerEvent', 'WheelEvent', 'TouchEvent', 'FocusEvent', 'InputEvent',
  'Image', 'Audio', 'Option', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData',
  'XMLHttpRequest', 'atob', 'btoa', 'structuredClone',
  'alert', 'confirm', 'prompt', 'getComputedStyle', 'matchMedia',
  'MutationObserver', 'ResizeObserver', 'IntersectionObserver', 'FontFace',
  'CanvasRenderingContext2D', 'WebGLRenderingContext', 'WebGL2RenderingContext', 'OffscreenCanvas',
]);

const FORCE_SELF_GLOBALS = Object.freeze(['window', 'self', 'globalThis']);

// Globals that must resolve only to the virtual window: resolving them to the real runner page
// would let game code reach the real document, real timers, or the real console/metadata.
export const EVALUATOR_VIRTUAL_ONLY_GLOBALS = Object.freeze([
  'window', 'document', 'self', 'globalThis', 'location', 'navigator',
  'localStorage', 'sessionStorage',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'performance', 'console',
  'innerWidth', 'innerHeight', 'devicePixelRatio', 'addEventListener', 'removeEventListener',
  'dispatchEvent', 'matchMedia',
]);

const VIRTUAL_ONLY_SET = new Set(EVALUATOR_VIRTUAL_ONLY_GLOBALS);

// Ambient functions that brand-check their receiver (Window methods) are bound to the ambient
// page globals so strict-mode game scripts can call them bare without "Illegal invocation".
const AMBIENT_BOUND_METHODS = new Set([
  'getComputedStyle', 'queueMicrotask', 'atob', 'btoa', 'alert', 'confirm', 'prompt',
]);

/**
 * Evaluator injected into `createAirGameBoot`: compiles the game script text with
 * `new Function` and invokes it with `this === win` plus one parameter per shadow global.
 * `window`/`self`/`globalThis` always bind to the virtual window; other names bind to
 * `win[name]` when the virtual host provides a defined value, standard Web APIs the virtual
 * host lacks (`fetch` base-resolved against `options.baseUrl`, `URL`, `URLSearchParams`,
 * `Blob`, `Image`, `getComputedStyle`, `queueMicrotask`, `atob`/`btoa`, event constructors, ...)
 * fall back to `options.ambient` (the page globals), and DOM/timer names stay virtual-only
 * (`undefined` when the virtual window lacks them). `meta.src` (when present) is appended as a
 * `sourceURL` comment so Chrome stacks point at the served game file.
 */
export function evaluateGameScript(code, win, meta, options = {}) {
  if (!isObjectLike(win)) {
    throw new TypeError('evaluateGameScript requires the virtual window object');
  }
  const opts = isObjectLike(options) ? options : {};
  const ambient = isObjectLike(opts.ambient) ? opts.ambient : (typeof globalThis !== 'undefined' ? globalThis : {});
  const baseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.length > 0
    ? opts.baseUrl
    : (meta && typeof meta.baseUrl === 'string' ? meta.baseUrl : null);
  let ambientFetch = null;
  const resolveGlobal = (name) => {
    if (FORCE_SELF_GLOBALS.includes(name)) return win;
    let present = false;
    let value;
    try {
      if (name in win && win[name] !== undefined) {
        value = win[name];
        present = true;
      }
    } catch {
      present = false;
    }
    if (present) return value;
    if (VIRTUAL_ONLY_SET.has(name)) return undefined;
    if (name === 'fetch') {
      if (typeof ambient.fetch !== 'function') return undefined;
      if (!ambientFetch) {
        ambientFetch = createBaseResolvingFetch((url, init) => ambient.fetch(url, init), baseUrl);
      }
      return ambientFetch;
    }
    try {
      if (!(name in ambient)) return undefined;
      const value = ambient[name];
      if (typeof value === 'function' && AMBIENT_BOUND_METHODS.has(name)) return value.bind(ambient);
      return value;
    } catch {
      return undefined;
    }
  };
  const args = EVALUATOR_SHADOW_GLOBALS.map(resolveGlobal);
  let body = String(code);
  const src = meta && typeof meta.src === 'string' ? meta.src : null;
  if (src) body += `\n//# sourceURL=${src.replace(/[\s]/g, '')}`;
  const fn = new Function(...EVALUATOR_SHADOW_GLOBALS, body);
  return fn.apply(win, args);
}

function rectOf(el) {
  if (el && typeof el.getBoundingClientRect === 'function') {
    try {
      const raw = el.getBoundingClientRect();
      if (raw && typeof raw === 'object') {
        return {
          width: Number(raw.width) || 0,
          height: Number(raw.height) || 0,
        };
      }
    } catch {
      // Fall through to client dimensions.
    }
  }
  return {
    width: Number(el && el.clientWidth) || 0,
    height: Number(el && el.clientHeight) || 0,
  };
}

function isVisiblyRendered(el, doc) {
  const rect = rectOf(el);
  if (!(rect.width > 0 && rect.height > 0)) return false;
  let style = el && el.style && typeof el.style === 'object' ? el.style : null;
  const view = doc && doc.defaultView;
  if (view && typeof view.getComputedStyle === 'function' && el && typeof el === 'object') {
    try {
      const computed = view.getComputedStyle(el);
      if (computed && typeof computed === 'object') style = computed;
    } catch {
      // Keep the inline style reading.
    }
  }
  if (style) {
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
  }
  return true;
}

function collectElements(root, out) {
  if (!root || typeof root !== 'object') return out;
  const children = root.children;
  if (children && typeof children.length === 'number') {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child && typeof child === 'object') out.push(child);
      collectElements(child, out);
    }
  }
  return out;
}

/**
 * Live page DOM probe over the *real* runner page document. Only the AIR screen canvas may be
 * visibly rendered; any visible non-canvas element is zero-DOM evidence failure material. The
 * returned shape matches the probe fields `tools/air-demo/eval.mjs` `evaluateZeroDom` consumes.
 */
export function collectPageDomEvidence(documentRef) {
  const doc = documentRef;
  const probe = {
    canvasCount: 0,
    visibleCanvasCount: 0,
    canvasId: null,
    canvasVisible: false,
    canvas: null,
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
    visibleNonCanvasTruncated: false,
    queryLog: [],
    queryLogSource: 'page-dom-scan',
  };
  if (!doc || typeof doc.getElementsByTagName !== 'function') return probe;

  let canvases = [];
  try {
    canvases = Array.from(doc.getElementsByTagName('canvas') || []);
  } catch {
    canvases = [];
  }
  probe.canvasCount = canvases.length;

  let screenCanvas = null;
  for (const canvas of canvases) {
    const rect = rectOf(canvas);
    const descriptor = {
      id: canvas && canvas.id !== undefined && canvas.id !== null ? String(canvas.id) : null,
      width: Number(canvas && canvas.width) || 0,
      height: Number(canvas && canvas.height) || 0,
      clientWidth: Number(canvas && canvas.clientWidth) || 0,
      clientHeight: Number(canvas && canvas.clientHeight) || 0,
      rectWidth: rect.width,
      rectHeight: rect.height,
      visible: isVisiblyRendered(canvas, doc),
    };
    if (descriptor.visible) probe.visibleCanvasCount += 1;
    if (!screenCanvas || (descriptor.id === 'air-canvas' && screenCanvas.id !== 'air-canvas')) {
      screenCanvas = descriptor;
    }
  }
  if (screenCanvas) {
    probe.canvas = screenCanvas;
    probe.canvasId = screenCanvas.id;
    probe.canvasVisible = screenCanvas.visible === true;
  }

  const bodyElements = [];
  if (doc.body && typeof doc.body === 'object') collectElements(doc.body, bodyElements);
  // `collectElements` walks children recursively via the helper above; the body itself is not
  // a UI element, so only descendants are considered.
  for (const el of bodyElements) {
    const tag = String((el && (el.tagName || el.nodeName)) || '').toUpperCase();
    if (!tag || tag === 'CANVAS' || tag === 'SCRIPT') continue;
    if (isVisiblyRendered(el, doc)) probe.visibleNonCanvas.push(tag);
  }
  probe.visibleNonCanvasCount = probe.visibleNonCanvas.length;
  return probe;
}

function zeroDomFromProbe(probe) {
  return {
    pass: probe.visibleNonCanvasCount === 0 && probe.canvasCount >= 1,
    canvasCount: probe.canvasCount,
    visibleCanvasCount: probe.visibleCanvasCount,
    visibleNonCanvasCount: probe.visibleNonCanvasCount,
    visibleNonCanvas: probe.visibleNonCanvas.slice(),
    canvasId: probe.canvasId,
    canvasVisible: probe.canvasVisible,
  };
}

/**
 * Inspect boot diagnostics for script/initialization failures that must fail the sample closed.
 * Returns a human-readable reason string, or `null` when no failure is recorded.
 */
export function sampleFailureFromDiagnostics(diagnostics) {
  if (!isObjectLike(diagnostics)) return null;
  const issues = [];
  const scripts = isObjectLike(diagnostics.scripts) ? diagnostics.scripts : null;
  if (scripts && typeof scripts.failed === 'number' && scripts.failed > 0) {
    const entries = Array.isArray(scripts.entries) ? scripts.entries : [];
    const failedEntry = entries.find((entry) => entry && entry.status === 'failed');
    const src = failedEntry && typeof failedEntry.src === 'string' && failedEntry.src.length > 0
      ? ` (${failedEntry.src})`
      : '';
    issues.push(`${scripts.failed} game script(s) failed${src}`);
  }
  if (Array.isArray(diagnostics.errors) && diagnostics.errors.length > 0) {
    const first = diagnostics.errors[0];
    const firstMessage = isObjectLike(first) && typeof first.message === 'string'
      ? first.message
      : String(first);
    issues.push(`${diagnostics.errors.length} boot error(s): ${firstMessage}`);
  }
  return issues.length > 0 ? issues.join('; ') : null;
}

/**
 * Boot one sample game in the current page and publish `window.__airSample`.
 *
 * Options:
 *   baseUrl        (required) game site URL, e.g. `<origin>/game/brick-breaker/`
 *   globals        page globals (default `globalThis`)
 *   env            prebuilt env (default `createBrowserEnvFromPage(globals, baseUrl)`)
 *   shaperWasmBytes / shaperUrl   wasm bytes or URL (default fetched from `/crates/...`)
 *   fetchText/fetchBytes          injected loaders (default env.fetch)
 *   evaluator      script evaluator `(code, win, meta)` (default `evaluateGameScript` with
 *                  ambient page globals + `baseUrl`)
 *   createBoot     `createAirGameBoot` factory override (tests)
 *   viewport       `{width,height,dpr}` (default 1000x900 dpr 1)
 *   mode           boot mode (default `auto`)
 *   scriptErrors   `throw` (default, fail-closed) or `record` (record and continue; the sample
 *                  still fails closed when diagnostics report failed scripts/boot errors)
 *   minFrames      rendered frames required for `ready` (default 3)
 *   timeoutMs      frame wait budget (default 15000)
 *   bootOptions    extra `options` forwarded to `createAirGameBoot`
 *
 * Resolves `{ sample, boot, env }`. On failure the sample records `{ message, code }`, the
 * error is rethrown with `err.sample` attached, and `window.__airSample` still exposes the
 * partial evidence (fail-closed for the Node runner).
 */
export async function bootSampleInPage(options = {}) {
  const globals = options.globals !== undefined && options.globals !== null ? options.globals : globalThis;
  const baseUrl = options.baseUrl;
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    throw sampleError(SAMPLE_ERROR_CODES.BASE_URL_REQUIRED, 'bootSampleInPage: options.baseUrl (game site URL) is required');
  }
  const win = isObjectLike(globals.window) ? globals.window : globals;
  const doc = globals.document;
  const mode = typeof options.mode === 'string' && options.mode.length > 0 ? options.mode : 'auto';
  const minFrames = Number.isInteger(options.minFrames) && options.minFrames >= 1 ? options.minFrames : DEFAULT_MIN_FRAMES;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_BOOT_TIMEOUT_MS;

  let boot = null;
  const sample = {
    ready: false,
    error: null,
    diagnostics: null,
    zeroDom: null,
    frameCount: 0,
    mode,
    baseUrl,
  };

  function refresh() {
    if (boot && typeof boot.getDiagnostics === 'function') {
      try {
        const diag = boot.getDiagnostics();
        sample.diagnostics = safeJsonClone(diag);
        if (diag && diag.frames && typeof diag.frames.renderedFrames === 'number') {
          sample.frameCount = diag.frames.renderedFrames;
        }
        if (diag && typeof diag.mode === 'string' && diag.mode.length > 0) sample.mode = diag.mode;
      } catch {
        // Keep the previous diagnostics snapshot.
      }
    }
    if (doc) {
      try {
        sample.zeroDom = zeroDomFromProbe(collectPageDomEvidence(doc));
      } catch {
        sample.zeroDom = null;
      }
    }
    return sample;
  }

  sample.refreshDiagnostics = () => refresh().diagnostics;
  sample.dispose = () => {
    try {
      return boot && typeof boot.dispose === 'function' ? boot.dispose() : { disposed: false };
    } catch {
      return { disposed: false };
    }
  };

  win.__airSample = sample;
  if (doc && typeof doc === 'object') {
    win.__airSampleProbe = () => collectPageDomEvidence(doc);
  }

  try {
    const env = options.env || createBrowserEnvFromPage(globals, baseUrl);
    const shaperWasmBytes = options.shaperWasmBytes !== undefined && options.shaperWasmBytes !== null
      ? options.shaperWasmBytes
      : await fetchShaperWasmBytes(env, baseUrl, options.shaperUrl);

    const createBoot = typeof options.createBoot === 'function' ? options.createBoot : createAirGameBoot;
    const evaluator = typeof options.evaluator === 'function'
      ? options.evaluator
      : (code, winRef, meta) => evaluateGameScript(code, winRef, meta, { ambient: globals, baseUrl });
    const scriptErrors = options.scriptErrors === 'record' ? 'record' : 'throw';
    const bootOptions = {
      ...(options.bootOptions && typeof options.bootOptions === 'object' ? options.bootOptions : {}),
      // Runner-owned keys always win over caller extras.
      evaluator,
      mode,
      scriptErrors,
    };
    const bootInput = {
      env,
      baseUrl,
      shaperWasmBytes,
      options: bootOptions,
    };
    if (options.viewport && typeof options.viewport === 'object') bootInput.viewport = { ...options.viewport };
    else bootInput.viewport = { ...DEFAULT_SAMPLE_VIEWPORT };
    if (typeof options.fetchText === 'function') bootInput.fetchText = options.fetchText;
    if (typeof options.fetchBytes === 'function') bootInput.fetchBytes = options.fetchBytes;

    boot = createBoot(bootInput);
    win.__airSampleBoot = boot;
    await boot.init();
    await boot.start();

    const requestFrame = typeof env.requestAnimationFrame === 'function'
      ? (cb) => env.requestAnimationFrame(cb)
      : (cb) => setTimeout(cb, 16);
    const deadline = nowMsFrom(globals) + timeoutMs;
    for (;;) {
      refresh();
      const diagnosticFailure = sampleFailureFromDiagnostics(sample.diagnostics);
      if (diagnosticFailure) {
        throw sampleError(SAMPLE_ERROR_CODES.SCRIPT_FAILED, `sample boot reported failures: ${diagnosticFailure}`);
      }
      if (sample.frameCount >= minFrames) break;
      if (nowMsFrom(globals) >= deadline) {
        throw sampleError(
          SAMPLE_ERROR_CODES.FRAME_TIMEOUT,
          `timed out after ${timeoutMs}ms waiting for ${minFrames} rendered frames (frameCount=${sample.frameCount})`,
        );
      }
      await new Promise((resolve) => { requestFrame(() => resolve()); });
    }

    sample.ready = true;
    refresh();
    win.__airSample = sample;
    return { sample, boot, env };
  } catch (err) {
    sample.ready = false;
    sample.error = {
      name: err && err.name ? String(err.name) : 'Error',
      code: err && err.code ? String(err.code) : null,
      message: errorMessageOf(err),
    };
    try { refresh(); } catch { /* keep partial evidence */ }
    win.__airSample = sample;
    if (err && typeof err === 'object') err.sample = sample;
    throw err;
  }
}
