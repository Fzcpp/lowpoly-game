/**
 * 浏览器宿主壳：实现 air-contracts/platform-contract.mjs 的 AirHostPlatform 全部 13 个方法，
 * 另含 publishDiagnostics / readDiagnostics（挂载 env.globalThis.__audit）。
 *
 * 边界约定：
 * - 本模块是唯一允许触达浏览器能力的边界，但所有能力（document、window、performance、
 *   requestAnimationFrame、FontFace、ResizeObserver、fetch、createImageBitmap、globalThis）
 *   一律经注入的 `env` 访问；零 Node 内置模块导入、零 DOM 全局标识符、无外部依赖。
 * - 仅创建一张屏幕 canvas（id="air-canvas"，挂入 env.document.body），不创建任何其它 DOM UI 节点；
 *   decodeImage / 字形栅格化均不向 DOM 插入节点。`options.canvas` 注入既有 canvas 时跳过自建与挂载，
 *   `options.gl` 注入既有 WebGL2 context 时跳过二次 `getContext`。
 * - WebGL2 缺失时 fail-fast：抛 Error("WebGL2 required: no fallback")，绝不回退 webgl / 2d。
 * - `options.contextAttributes` 与默认属性合并：只接受已知键且类型/枚举合法，非法一律抛 TypeError。
 * - 宿主画布工厂回退链（仅当未注入 canvas/gl）：`env.document.createElement("canvas")`
 *   → `env.realDocument.createElement("canvas")` → `env.createCanvas()`
 *   → `env.wx.createCanvas()`（wx 风格）；命中回退工厂时跳过 id 赋值与 body 挂载
 *   （wx 离屏画布无 DOM 语义）。四者皆缺时维持既有 fail-fast 报错。
 * - `fetchBytes` / `decodeImage` 对 wx 风格 fetch 的容忍仅限 `ok` 缺失
 *   （`res.ok === undefined`，wx fetch 非标准 Response 不带 `ok` 字段但提供
 *   `arrayBuffer()`）：不按失败处理。`res.ok === false` 一律 fail-fast 拒绝，
 *   即使响应带 `arrayBuffer()`——真实浏览器 404/500 的 Response 同样带
 *   `arrayBuffer()`，放宽会把错误页 HTML 当合法字节返回。
 * - wx 平台能力回退（M619，仅当对应浏览器能力缺失时命中，浏览器语义不变）：
 *   视口读 `wx.getWindowInfo()`（缺省再退 `wx.getSystemInfoSync()`）；
 *   `requestFrame`/`cancelFrame` 走 `wx.requestAnimationFrame`/`wx.cancelAnimationFrame`；
 *   `fetchBytes` 在无 `env.fetch` 时经 `wx.getFileSystemManager().readFileSync` 读包内文件；
 *   `decodeImage` 在无 `createImageBitmap`/`decodeImage` 钩子时经 `wx.createImage()` 解码；
 *   `onResize` 在无 ResizeObserver / window resize 时走 `wx.onWindowResize`。
 *   wx 宿主的 `createCanvas()` 首次调用返回屏幕画布，字形栅格化须优先
 *   `wx.createOffscreenCanvas()`（见 browser-glyph-rasterizer）。
 */

import { AUDIT_GLOBAL_NAME } from '../air-contracts/diagnostics-contract.mjs';
import { normalizePointerLike } from './input-transform.mjs';
import { createGlyphRasterizer } from './browser-glyph-rasterizer.mjs';

export const SCREEN_CANVAS_ID = 'air-canvas';
export const WEBGL2_REQUIRED_MESSAGE = 'WebGL2 required: no fallback';

export const WEBGL2_CONTEXT_ATTRIBUTES = Object.freeze({
  alpha: true,
  premultipliedAlpha: true,
  antialias: false,
  depth: false,
  stencil: true,
  desynchronized: false,
  powerPreference: 'high-performance',
});

const WEBGL2_BOOLEAN_CONTEXT_KEYS = Object.freeze([
  'alpha',
  'depth',
  'stencil',
  'antialias',
  'premultipliedAlpha',
  'preserveDrawingBuffer',
  'failIfMajorPerformanceCaveat',
  'desynchronized',
]);

const WEBGL2_POWER_PREFERENCES = Object.freeze(['default', 'low-power', 'high-performance']);

const WEBGL2_VALID_CONTEXT_KEYS = new Set([...WEBGL2_BOOLEAN_CONTEXT_KEYS, 'powerPreference']);

const BROWSER_HOST_OPTION_KEYS = Object.freeze(['contextAttributes', 'canvas', 'gl']);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === null) return true;
  // 跨 realm 普通对象（vm / iframe 另一 realm 的 `{}`）：其原型即该 realm 的
  // Object.prototype，原型链仅一层（原型的原型为 null），与本 realm 同形。
  // 类实例 / Date 等的原型链至少两层（Class.prototype -> Object.prototype），
  // 据此排除，维持既有 fail-closed 语义。
  try {
    return Object.getPrototypeOf(proto) === null;
  } catch {
    return false;
  }
}

function resolveHostDocument(env) {
  if (env.document && typeof env.document.createElement === 'function') return env.document;
  if (env.realDocument && typeof env.realDocument.createElement === 'function') return env.realDocument;
  return null;
}

function resolveHostCreateCanvas(env) {
  if (typeof env.createCanvas === 'function') {
    return () => env.createCanvas();
  }
  const wx = env.wx;
  if (wx && typeof wx === 'object' && typeof wx.createCanvas === 'function') {
    return () => wx.createCanvas();
  }
  return null;
}

function resolveWxApi(env, name) {
  const wx = env.wx;
  if (wx && typeof wx === 'object' && typeof wx[name] === 'function') return wx[name];
  return null;
}

function resolveWxReadFileSync(env) {
  const gfs = resolveWxApi(env, 'getFileSystemManager');
  if (!gfs) return null;
  let manager = null;
  try {
    manager = gfs.call(env.wx);
  } catch {
    return null;
  }
  if (manager && typeof manager.readFileSync === 'function') {
    return (path) => manager.readFileSync(path);
  }
  return null;
}

function wxImageSrc(url) {
  // wx.createImage 要求包内相对路径（分包相对路径另有 RET_NOT_EXISTS 约束，
  // 见 docs/07 §6.3）；浏览器风格的前导斜杠在此剥离，host 侧再按需补根。
  return String(url).replace(/^\/+/, '');
}

function resolveContextAttributes(overrides) {
  if (overrides === undefined) {
    return { ...WEBGL2_CONTEXT_ATTRIBUTES };
  }
  if (!isPlainObject(overrides)) {
    throw new TypeError('createBrowserHost: options.contextAttributes must be a plain object');
  }
  for (const key of Object.keys(overrides)) {
    if (!WEBGL2_VALID_CONTEXT_KEYS.has(key)) {
      throw new TypeError(`createBrowserHost: options.contextAttributes has unknown key "${key}" (allowed: ${[...WEBGL2_VALID_CONTEXT_KEYS].join(', ')})`);
    }
    const value = overrides[key];
    if (key === 'powerPreference') {
      if (!WEBGL2_POWER_PREFERENCES.includes(value)) {
        throw new TypeError(`createBrowserHost: options.contextAttributes.powerPreference must be one of ${WEBGL2_POWER_PREFERENCES.join(', ')}`);
      }
    } else if (typeof value !== 'boolean') {
      throw new TypeError(`createBrowserHost: options.contextAttributes.${key} must be a boolean`);
    }
  }
  return { ...WEBGL2_CONTEXT_ATTRIBUTES, ...overrides };
}

function resolveBrowserHostOptions(options) {
  if (options === undefined) {
    return { canvas: undefined, gl: undefined, contextAttributes: undefined };
  }
  if (!isPlainObject(options)) {
    throw new TypeError('createBrowserHost: options must be a plain object');
  }
  for (const key of Object.keys(options)) {
    if (!BROWSER_HOST_OPTION_KEYS.includes(key)) {
      throw new TypeError(`createBrowserHost: unknown option "${key}" (allowed: ${BROWSER_HOST_OPTION_KEYS.join(', ')})`);
    }
  }
  const canvas = options.canvas;
  const gl = options.gl;
  if (canvas !== undefined && (canvas === null || (typeof canvas !== 'object' && typeof canvas !== 'function'))) {
    throw new TypeError('createBrowserHost: options.canvas must be an object');
  }
  if (gl !== undefined && (gl === null || (typeof gl !== 'object' && typeof gl !== 'function'))) {
    throw new TypeError('createBrowserHost: options.gl must be an object');
  }
  if (gl !== undefined && canvas !== undefined) {
    const glCanvas = gl.canvas;
    if (glCanvas !== undefined && glCanvas !== canvas) {
      throw new TypeError('createBrowserHost: options.gl.canvas does not match options.canvas');
    }
  }
  return { canvas, gl, contextAttributes: options.contextAttributes };
}

/**
 * onInput 在画布上订阅的原生事件集合：Pointer Events 与 wheel。
 * 触摸的唯一规范流是 Pointer Events：真实浏览器对一次物理触摸同时触发
 * pointer*(pointerType='touch') 与 touch*，两者都转发会让下游 air-input 收到双份
 * 手势（重复 pointerdown/pointerup/click detail=2）。浏览器为触摸指针分配不与鼠标/
 * 笔冲突的 pointerId，且 normalizePointerLike 原样转发 pointerType，所以订阅
 * pointer* 已覆盖触摸 tap/drag 并天然逐指对应（多指同时抬起/pointercancel 各指针
 * 一条）。原始 touch* 不在此订阅、也不经 onInput 转发（normalizePointerLike 仍支持
 * 直接调用方归一化 touch*）。
 * 键盘事件单独挂在 window 上（见 WINDOW_KEY_EVENTS）；返回的 unsubscribe 会移除
 * 以下全部监听器。
 */
export const CANVAS_INPUT_EVENTS = Object.freeze([
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'wheel',
]);

export const WINDOW_KEY_EVENTS = Object.freeze(['keydown', 'keyup']);

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function isArrayBuffer(value) {
  return value instanceof ArrayBuffer
    || (value !== null && typeof value === 'object' && Object.prototype.toString.call(value) === '[object ArrayBuffer]');
}

/**
 * @param {object} env 注入的浏览器环境
 * @param {object} [options]
 * @param {object} [options.contextAttributes] 与 WEBGL2_CONTEXT_ATTRIBUTES 合并的 WebGL2 上下文属性覆盖（已知键校验，非法抛 TypeError）
 * @param {object} [options.canvas] 注入既有屏幕 canvas，跳过自建与挂载；getWebGL2Context 在其上取上下文
 * @param {object} [options.gl] 注入既有 WebGL2 context，跳过 getContext；与 canvas 同传时校验 gl.canvas 一致
 */
export function createBrowserHost(env, options) {
  if (!env || typeof env !== 'object') {
    throw new TypeError('createBrowserHost requires an injected env object');
  }
  const resolvedOptions = resolveBrowserHostOptions(options);
  const contextAttributes = resolvedOptions.contextAttributes === undefined
    ? { ...WEBGL2_CONTEXT_ATTRIBUTES }
    : resolveContextAttributes(resolvedOptions.contextAttributes);

  let screenCanvas = resolvedOptions.canvas !== undefined ? resolvedOptions.canvas : null;
  let glContext = resolvedOptions.gl !== undefined ? resolvedOptions.gl : null;
  let glError = null;
  const glyphRasterizer = createGlyphRasterizer({ env });

  function getScreenCanvas() {
    if (screenCanvas) return screenCanvas;
    if (glContext && glContext.canvas && typeof glContext.canvas === 'object') {
      screenCanvas = glContext.canvas;
      return screenCanvas;
    }
    const doc = resolveHostDocument(env);
    if (!doc) {
      const wxCreateCanvas = resolveHostCreateCanvas(env);
      if (!wxCreateCanvas) {
        throw new Error('BrowserHost.getScreenCanvas requires env.document.createElement');
      }
      const wxCanvas = wxCreateCanvas();
      if (!wxCanvas || typeof wxCanvas !== 'object') {
        throw new Error('BrowserHost.getScreenCanvas: env.createCanvas() returned invalid element');
      }
      screenCanvas = wxCanvas;
      return screenCanvas;
    }
    const canvas = doc.createElement('canvas');
    if (!canvas || typeof canvas !== 'object') {
      throw new Error('BrowserHost.getScreenCanvas: env.document.createElement("canvas") returned invalid element');
    }
    if (canvas.id !== SCREEN_CANVAS_ID) canvas.id = SCREEN_CANVAS_ID;
    if (doc.body && typeof doc.body.appendChild === 'function') {
      doc.body.appendChild(canvas);
    }
    screenCanvas = canvas;
    return screenCanvas;
  }

  function getWebGL2Context() {
    if (glContext) return glContext;
    if (glError) throw glError;
    if (resolvedOptions.gl !== undefined) {
      glContext = resolvedOptions.gl;
      return glContext;
    }
    const canvas = getScreenCanvas();
    if (typeof canvas.getContext !== 'function') {
      glError = new Error(WEBGL2_REQUIRED_MESSAGE);
      throw glError;
    }
    let ctx;
    try {
      ctx = canvas.getContext('webgl2', { ...contextAttributes });
    } catch (err) {
      // getContext 抛错（而非返回 null）同样缓存，保证单实例语义：重复调用
      // 抛同一错误对象，不重复触达宿主 getContext。
      glError = err instanceof Error ? err : new Error(String(err));
      throw glError;
    }
    if (!ctx) {
      glError = new Error(WEBGL2_REQUIRED_MESSAGE);
      throw glError;
    }
    glContext = ctx;
    return glContext;
  }

  function getContextAttributes() {
    return Object.freeze({ ...contextAttributes });
  }

  function getViewport() {
    const win = env.window && typeof env.window === 'object' ? env.window : {};
    let width = finiteOr(win.innerWidth, finiteOr(env.innerWidth, 0));
    let height = finiteOr(win.innerHeight, finiteOr(env.innerHeight, 0));
    let rawDpr = finiteOr(win.devicePixelRatio, finiteOr(env.devicePixelRatio, 1));
    if (!(width > 0) || !(height > 0)) {
      // wx 宿主无 window.innerWidth：查 getWindowInfo（缺省再查 getSystemInfoSync）。
      const infoApi = resolveWxApi(env, 'getWindowInfo') || resolveWxApi(env, 'getSystemInfoSync');
      if (infoApi) {
        let info = null;
        try {
          info = infoApi.call(env.wx);
        } catch {
          info = null;
        }
        if (info && typeof info === 'object') {
          if (!(width > 0)) width = finiteOr(info.windowWidth, width);
          if (!(height > 0)) height = finiteOr(info.windowHeight, height);
          if (!('devicePixelRatio' in win) && !('devicePixelRatio' in env)) {
            rawDpr = finiteOr(info.pixelRatio, rawDpr);
          }
        }
      }
    }
    const dpr = rawDpr > 0 ? rawDpr : 1;
    return { width, height, dpr };
  }

  function now() {
    if (env.performance && typeof env.performance.now === 'function') {
      return env.performance.now();
    }
    return Date.now();
  }

  function requestFrame(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.requestFrame requires a callback function');
    }
    if (typeof env.requestAnimationFrame === 'function') {
      return env.requestAnimationFrame(cb);
    }
    if (env.window && typeof env.window.requestAnimationFrame === 'function') {
      return env.window.requestAnimationFrame(cb);
    }
    const wxRaf = resolveWxApi(env, 'requestAnimationFrame');
    if (wxRaf) return wxRaf.call(env.wx, cb);
    throw new Error('BrowserHost.requestFrame: requestAnimationFrame unavailable');
  }

  function cancelFrame(id) {
    if (typeof env.cancelAnimationFrame === 'function') {
      env.cancelAnimationFrame(id);
      return;
    }
    if (env.window && typeof env.window.cancelAnimationFrame === 'function') {
      env.window.cancelAnimationFrame(id);
      return;
    }
    const wxCaf = resolveWxApi(env, 'cancelAnimationFrame');
    if (wxCaf) {
      wxCaf.call(env.wx, id);
      return;
    }
    throw new Error('BrowserHost.cancelFrame: cancelAnimationFrame unavailable');
  }

  function loadFont(family, bytes) {
    return glyphRasterizer.loadFont(family, bytes);
  }

  function rasterizeGlyph(codePoint, font) {
    return glyphRasterizer.rasterizeGlyph(codePoint, font);
  }

  function normalizeDecoded(out) {
    if (!out || typeof out !== 'object') {
      throw new Error('BrowserHost.decodeImage: image decoder returned null');
    }
    if (
      out.image && typeof out.image === 'object'
      && Number.isFinite(out.width) && Number.isFinite(out.height)
    ) {
      return { image: out.image, width: out.width, height: out.height };
    }
    if (Number.isFinite(out.width) && Number.isFinite(out.height)) {
      return { image: out, width: out.width, height: out.height };
    }
    throw new Error('BrowserHost.decodeImage: decoded image has no numeric width/height');
  }

  function wrapBlob(bytes) {
    if (typeof env.Blob === 'function') return new env.Blob([bytes]);
    return bytes;
  }

  function decodeWithWxImage(url) {
    const createImage = resolveWxApi(env, 'createImage');
    if (!createImage) return null;
    return new Promise((resolve, reject) => {
      let image;
      try {
        image = createImage.call(env.wx);
      } catch (err) {
        reject(err);
        return;
      }
      if (!image || typeof image !== 'object') {
        reject(new Error('BrowserHost.decodeImage: env.wx.createImage() returned invalid element'));
        return;
      }
      let settled = false;
      image.onload = () => {
        if (settled) return;
        settled = true;
        try {
          resolve(normalizeDecoded(image));
        } catch (err) {
          reject(err);
        }
      };
      image.onerror = (event) => {
        if (settled) return;
        settled = true;
        reject(new Error(`BrowserHost: decodeImage wx.createImage failed for ${url}`));
      };
      // wx Image 只有在 src 赋值后才开始解码（见 platform/wx/wx-env ShimImage）。
      image.src = wxImageSrc(url);
    });
  }

  async function decodeImage(srcOrBytes) {
    const isUrl = typeof srcOrBytes === 'string';
    const isBinary = ArrayBuffer.isView(srcOrBytes) || isArrayBuffer(srcOrBytes);
    if (!isUrl && !isBinary) {
      throw new TypeError('BrowserHost.decodeImage requires a URL string or binary bytes');
    }
    if (typeof env.decodeImage === 'function') {
      return normalizeDecoded(await env.decodeImage(srcOrBytes));
    }
    if (typeof env.createImageBitmap !== 'function') {
      // wx 宿主兜底：URL 经 wx.createImage 解码（字节输入无 URL 可设，仍 fail-fast）。
      if (isUrl) {
        const viaWx = decodeWithWxImage(srcOrBytes);
        if (viaWx) return viaWx;
      }
      throw new Error('BrowserHost.decodeImage requires env.createImageBitmap or env.decodeImage hook');
    }
    let input = srcOrBytes;
    if (typeof srcOrBytes === 'string') {
      if (typeof env.fetch !== 'function') {
        throw new Error('BrowserHost.decodeImage(url) requires env.fetch');
      }
      const res = await env.fetch(srcOrBytes);
      if (!res) throw new Error(`BrowserHost: decodeImage fetch failed for ${srcOrBytes}`);
      if (res.ok === false) {
        throw new Error(`BrowserHost: decodeImage fetch failed (${res.status}) for ${srcOrBytes}`);
      }
      if (typeof res.blob === 'function') input = await res.blob();
      else if (typeof res.arrayBuffer === 'function') input = await res.arrayBuffer();
      else input = res;
    } else if (srcOrBytes instanceof Uint8Array) {
      input = wrapBlob(srcOrBytes);
    } else if (ArrayBuffer.isView(srcOrBytes)) {
      input = wrapBlob(new Uint8Array(srcOrBytes.buffer, srcOrBytes.byteOffset, srcOrBytes.byteLength));
    } else {
      input = wrapBlob(new Uint8Array(srcOrBytes));
    }
    const image = await env.createImageBitmap(input);
    return normalizeDecoded(image);
  }

  async function fetchBytes(url) {
    if (typeof url !== 'string' || url.length === 0) {
      throw new TypeError('BrowserHost.fetchBytes requires a non-empty url string');
    }
    if (typeof env.fetch !== 'function') {
      // wx 宿主兜底：包内文件经 getFileSystemManager().readFileSync 同步读取。
      const readFileSync = resolveWxReadFileSync(env);
      if (!readFileSync) {
        throw new Error('BrowserHost.fetchBytes requires env.fetch');
      }
      let out;
      try {
        out = readFileSync(url);
      } catch (err) {
        throw new Error(`BrowserHost: fetch failed for ${url}: ${err && err.message ? err.message : String(err)}`);
      }
      if (ArrayBuffer.isView(out)) {
        return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      }
      if (isArrayBuffer(out)) return new Uint8Array(out);
      throw new Error(`BrowserHost: fetch response has no arrayBuffer() for ${url}`);
    }
    const res = await env.fetch(url);
    if (!res) throw new Error(`BrowserHost: fetch failed for ${url}`);
    // ok === false 一律失败（含带 arrayBuffer 的真实 404/500 Response）；
    // 仅 ok 缺失（undefined，wx 风格非标准 Response）不判失败。
    if (res.ok === false) throw new Error(`BrowserHost: fetch failed (${res.status}) for ${url}`);
    if (typeof res.arrayBuffer === 'function') {
      const buf = await res.arrayBuffer();
      if (ArrayBuffer.isView(buf)) {
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      }
      if (isArrayBuffer(buf)) return new Uint8Array(buf);
      throw new Error(`BrowserHost: fetch response arrayBuffer() returned invalid data for ${url}`);
    }
    if (ArrayBuffer.isView(res)) {
      return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
    }
    if (isArrayBuffer(res)) return new Uint8Array(res);
    throw new Error(`BrowserHost: fetch response has no arrayBuffer() for ${url}`);
  }

  function canvasRectOf(canvas) {
    if (canvas && typeof canvas.getBoundingClientRect === 'function') {
      const raw = canvas.getBoundingClientRect();
      if (raw && typeof raw === 'object') {
        return {
          left: finiteOr(raw.left, 0),
          top: finiteOr(raw.top, 0),
          width: finiteOr(raw.width, 0),
          height: finiteOr(raw.height, 0),
        };
      }
    }
    return { left: 0, top: 0, width: finiteOr(canvas && canvas.width, 0), height: finiteOr(canvas && canvas.height, 0) };
  }

  function onInput(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.onInput requires a callback function');
    }
    const canvas = getScreenCanvas();
    if (typeof canvas.addEventListener !== 'function') {
      throw new Error('BrowserHost.onInput: screen canvas lacks addEventListener');
    }
    const win = env.window;
    if (!win || typeof win.addEventListener !== 'function') {
      throw new Error('BrowserHost.onInput: env.window.addEventListener is required for keyboard events');
    }

    const attached = [];
    let active = true;

    function attach(target, type) {
      const handler = (rawEv) => {
        if (!active) return;
        const options = target === canvas
          ? { canvasRect: canvasRectOf(canvas), now: () => now() }
          : { canvasRect: { left: 0, top: 0 }, now: () => now() };
        const normalized = normalizePointerLike(rawEv, options);
        if (normalized) cb(normalized);
      };
      target.addEventListener(type, handler);
      attached.push([target, type, handler]);
    }

    for (const type of CANVAS_INPUT_EVENTS) attach(canvas, type);
    for (const type of WINDOW_KEY_EVENTS) attach(win, type);

    return function unsubscribeInput() {
      if (!active) return;
      active = false;
      for (const [target, type, handler] of attached) {
        if (typeof target.removeEventListener === 'function') {
          target.removeEventListener(type, handler);
        }
      }
      attached.length = 0;
    };
  }

  function onResize(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('BrowserHost.onResize requires a callback function');
    }
    if (typeof env.ResizeObserver === 'function') {
      const target = getScreenCanvas();
      const Observer = env.ResizeObserver;
      let active = true;
      const observer = new Observer(() => {
        if (active) cb(getViewport());
      });
      observer.observe(target);
      return function unobserve() {
        if (!active) return;
        active = false;
        observer.disconnect();
      };
    }
    const win = env.window;
    if (win && typeof win.addEventListener === 'function' && typeof win.removeEventListener === 'function') {
      let active = true;
      const handler = () => {
        if (active) cb(getViewport());
      };
      win.addEventListener('resize', handler);
      return function offResize() {
        if (!active) return;
        active = false;
        win.removeEventListener('resize', handler);
      };
    }
    const onWxResize = resolveWxApi(env, 'onWindowResize');
    if (onWxResize) {
      // wx 宿主无 DOM resize 事件：订阅 wx.onWindowResize，回调 payload 形态
      // 则直接换算为视口，否则重查 getViewport()。
      let active = true;
      const offWx = resolveWxApi(env, 'offWindowResize');
      const handler = (payload) => {
        if (!active) return;
        if (payload && typeof payload === 'object'
          && Number.isFinite(payload.windowWidth) && Number.isFinite(payload.windowHeight)) {
          cb({
            width: payload.windowWidth,
            height: payload.windowHeight,
            dpr: finiteOr(payload.pixelRatio, getViewport().dpr),
          });
          return;
        }
        cb(getViewport());
      };
      onWxResize.call(env.wx, handler);
      return function offWxResize() {
        if (!active) return;
        active = false;
        if (offWx) {
          try {
            offWx.call(env.wx, handler);
          } catch { /* unsubscribe best-effort; active guard already stops cb */ }
        }
      };
    }
    throw new Error('BrowserHost.onResize requires env.ResizeObserver or env.window resize events');
  }

  function createDocumentShim(createDocumentFn) {
    const factory = createDocumentFn === undefined && typeof env.createDocument === 'function'
      ? env.createDocument
      : createDocumentFn;
    if (typeof factory !== 'function') {
      throw new TypeError('BrowserHost.createDocumentShim requires the injected document factory function');
    }
    return factory(host);
  }

  function diagnosticsTarget() {
    return env.globalThis && typeof env.globalThis === 'object' ? env.globalThis : env;
  }

  function publishDiagnostics(snapshot) {
    if (snapshot === null || typeof snapshot !== 'object') {
      throw new TypeError('BrowserHost.publishDiagnostics requires a snapshot object');
    }
    diagnosticsTarget()[AUDIT_GLOBAL_NAME] = snapshot;
    return snapshot;
  }

  function readDiagnostics() {
    const target = diagnosticsTarget();
    const value = target[AUDIT_GLOBAL_NAME];
    return value === undefined ? null : value;
  }

  const host = {
    getScreenCanvas,
    getWebGL2Context,
    getContextAttributes,
    getViewport,
    now,
    requestFrame,
    cancelFrame,
    loadFont,
    rasterizeGlyph,
    decodeImage,
    fetchBytes,
    onInput,
    onResize,
    createDocumentShim,
    publishDiagnostics,
    readDiagnostics,
  };

  return host;
}
