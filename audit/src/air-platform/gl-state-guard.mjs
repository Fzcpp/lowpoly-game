/**
 * WebGL2 UI pass 状态守卫：进入 UI 绘制前把 GL 状态切到「预乘 alpha 2D 叠加」档，
 * 退出时按快照恢复 3D 绘制状态。纯 JS、全 mock gl 可测、零依赖。
 *
 * UI pass 进入时强制状态：
 * - viewport(0, 0, width, height)（width/height 默认取 gl.drawingBufferWidth/Height）
 * - disable(DEPTH_TEST)、disable(CULL_FACE)；（STENCIL_TEST 由 `stencil` 参数决定，默认 true 即 disable）
 * - enable(BLEND)
 * - blendFuncSeparate(ONE, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)（预乘 alpha）
 * - colorMask(true, true, true, true)
 * - depthMask(false)
 * - bindFramebuffer(FRAMEBUFFER, null)
 *
 * 可选快照：默认对 SNAPSHOT_PARAMS 逐个 getParameter 保存，afterUiPass 时恢复
 * （FRAMEBUFFER_BINDING→bindFramebuffer，VIEWPORT→viewport，COLOR_WRITEMASK→colorMask，
 *  DEPTH_WRITEMASK→depthMask，其余→setParameter）。传 `snapshotKeys: []` / `false` 可关闭快照。
 */

export const SNAPSHOT_PARAMS = Object.freeze([
  'VIEWPORT',
  'SCISSOR_TEST',
  'BLEND',
  'BLEND_SRC_RGB',
  'BLEND_DST_RGB',
  'BLEND_SRC_ALPHA',
  'BLEND_DST_ALPHA',
  'COLOR_WRITEMASK',
  'DEPTH_WRITEMASK',
  'DEPTH_TEST',
  'CULL_FACE',
  'STENCIL_TEST',
  'FRAMEBUFFER_BINDING',
]);

const GL_CONSTANT_VALUES = Object.freeze({
  DEPTH_TEST: 0x0B71,
  CULL_FACE: 0x0B44,
  STENCIL_TEST: 0x0B90,
  BLEND: 0x0BE2,
  ONE: 1,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FRAMEBUFFER: 0x8D40,
  VIEWPORT: 0x0BA2,
  SCISSOR_TEST: 0x0C11,
  COLOR_WRITEMASK: 0x0C23,
  DEPTH_WRITEMASK: 0x0B72,
  BLEND_SRC_RGB: 0x80C9,
  BLEND_DST_RGB: 0x80C8,
  BLEND_SRC_ALPHA: 0x80CB,
  BLEND_DST_ALPHA: 0x80CA,
  FRAMEBUFFER_BINDING: 0x8CA6,
});

const PARAM_NAME_BY_VALUE = new Map(
  Object.entries(GL_CONSTANT_VALUES).map(([name, value]) => [value, name]),
);

function glConst(gl, name) {
  const onGl = gl ? gl[name] : undefined;
  return onGl !== undefined ? onGl : GL_CONSTANT_VALUES[name];
}

function copySnapshotValue(value) {
  if (Array.isArray(value)) return value.slice();
  if (ArrayBuffer.isView(value)) return Array.prototype.slice.call(value);
  return value;
}

function resolveDim(gl, explicit, glField, canvasField) {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit;
  const fromGl = gl ? gl[glField] : undefined;
  if (typeof fromGl === 'number' && Number.isFinite(fromGl)) return fromGl;
  const fromCanvas = gl && gl.canvas ? gl.canvas[canvasField] : undefined;
  if (typeof fromCanvas === 'number' && Number.isFinite(fromCanvas)) return fromCanvas;
  return 0;
}

/**
 * @param {object} options
 * @param {any} options.gl WebGL2RenderingContext 或等价 mock
 * @param {Array<string|number>|false} [options.snapshotKeys] 覆盖默认 SNAPSHOT_PARAMS；[]/false 关闭快照
 * @param {boolean} [options.stencil=true] true=UI pass 期间 disable STENCIL_TEST；false=保持原样（仍在快照内）
 * @param {boolean} [options.disableStencil] `stencil` 的别名
 * @param {number} [options.width] 覆盖 viewport 宽
 * @param {number} [options.height] 覆盖 viewport 高
 * @param {() => number} [options.now] 计时时钟注入（默认 Date.now）
 */
export function createGlStateGuard(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createGlStateGuard requires an options object');
  }
  const gl = options.gl;
  if (!gl || typeof gl !== 'object') {
    throw new TypeError('createGlStateGuard requires options.gl');
  }

  const stencilFlag = options.disableStencil !== undefined ? !!options.disableStencil : options.stencil !== false;
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();

  let snapshotEntries;
  if (options.snapshotKeys === false || options.snapshotKeys === null) {
    snapshotEntries = null;
  } else if (Array.isArray(options.snapshotKeys)) {
    snapshotEntries = options.snapshotKeys.slice();
  } else {
    snapshotEntries = SNAPSHOT_PARAMS.slice();
  }

  const stats = {
    uiPassCount: 0,
    beforeCount: 0,
    afterCount: 0,
    snapshotCaptures: 0,
    snapshotRestores: 0,
    snapshotErrors: 0,
    restoreErrors: 0,
    failures: 0,
    lastRunMs: null,
    totalRunMs: 0,
    maxRunMs: null,
  };

  const stack = [];

  function paramFor(entry) {
    if (typeof entry === 'string') {
      const value = glConst(gl, entry);
      return value === undefined ? null : { name: entry, param: value };
    }
    if (typeof entry === 'number' && Number.isFinite(entry)) {
      const name = PARAM_NAME_BY_VALUE.get(entry) || String(entry);
      return { name, param: entry };
    }
    return null;
  }

  function captureSnapshot() {
    if (!snapshotEntries) return [];
    const saved = [];
    for (const entry of snapshotEntries) {
      const resolved = paramFor(entry);
      if (!resolved) continue;
      if (typeof gl.getParameter !== 'function') {
        stats.snapshotErrors += 1;
        continue;
      }
      try {
        const value = gl.getParameter(resolved.param);
        saved.push({ name: resolved.name, param: resolved.param, value: copySnapshotValue(value) });
      } catch (err) {
        stats.snapshotErrors += 1;
      }
    }
    stats.snapshotCaptures += 1;
    return saved;
  }

  function restoreOne(entry) {
    const { name, param, value } = entry;
    switch (name) {
      case 'FRAMEBUFFER_BINDING':
        gl.bindFramebuffer(glConst(gl, 'FRAMEBUFFER'), value);
        return;
      case 'VIEWPORT':
        if (value && typeof value.length === 'number' && value.length >= 4) {
          gl.viewport(value[0], value[1], value[2], value[3]);
          return;
        }
        break;
      case 'COLOR_WRITEMASK':
        if (value && typeof value.length === 'number' && value.length >= 4) {
          gl.colorMask(!!value[0], !!value[1], !!value[2], !!value[3]);
          return;
        }
        break;
      case 'DEPTH_WRITEMASK':
        gl.depthMask(!!value);
        return;
      default:
        break;
    }
    if (typeof gl.setParameter === 'function') {
      gl.setParameter(param, value);
      return;
    }
    throw new Error(`GL state guard cannot restore parameter ${name}: setParameter unavailable`);
  }

  function restoreSnapshot(saved) {
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      restoreOne(saved[i]);
    }
    stats.snapshotRestores += 1;
  }

  function applyUiState() {
    const width = resolveDim(gl, options.width, 'drawingBufferWidth', 'width');
    const height = resolveDim(gl, options.height, 'drawingBufferHeight', 'height');
    gl.viewport(0, 0, width, height);
    gl.disable(glConst(gl, 'DEPTH_TEST'));
    gl.disable(glConst(gl, 'CULL_FACE'));
    if (stencilFlag) {
      gl.disable(glConst(gl, 'STENCIL_TEST'));
    }
    gl.enable(glConst(gl, 'BLEND'));
    gl.blendFuncSeparate(
      glConst(gl, 'ONE'),
      glConst(gl, 'ONE_MINUS_SRC_ALPHA'),
      glConst(gl, 'ONE'),
      glConst(gl, 'ONE_MINUS_SRC_ALPHA'),
    );
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    gl.bindFramebuffer(glConst(gl, 'FRAMEBUFFER'), null);
  }

  function beforeUiPass() {
    stats.beforeCount += 1;
    const saved = captureSnapshot();
    stack.push(saved);
    applyUiState();
    return saved;
  }

  function afterUiPass(savedArg) {
    stats.afterCount += 1;
    let saved = savedArg;
    if (Array.isArray(saved)) {
      const idx = stack.lastIndexOf(saved);
      if (idx >= 0) stack.splice(idx, 1);
    } else {
      saved = stack.pop() || [];
    }
    restoreSnapshot(saved);
    return saved;
  }

  function recordTiming(elapsed) {
    stats.lastRunMs = elapsed;
    stats.totalRunMs += elapsed;
    if (stats.maxRunMs === null || elapsed > stats.maxRunMs) stats.maxRunMs = elapsed;
  }

  function runUiPass(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('GlStateGuard.runUiPass requires a callback function');
    }
    const start = clock();
    const saved = beforeUiPass();
    stats.uiPassCount += 1;
    let result;
    let callbackError = null;
    try {
      result = callback(gl);
    } catch (err) {
      callbackError = err;
    }
    recordTiming(Math.max(0, clock() - start));
    if (callbackError) {
      stats.failures += 1;
      try {
        afterUiPass(saved);
      } catch (restoreErr) {
        stats.restoreErrors += 1;
      }
      throw callbackError;
    }
    try {
      afterUiPass(saved);
    } catch (restoreErr) {
      stats.restoreErrors += 1;
      throw restoreErr;
    }
    return result;
  }

  function getStats() {
    return { ...stats, activeDepth: stack.length };
  }

  function resetStats() {
    stats.uiPassCount = 0;
    stats.beforeCount = 0;
    stats.afterCount = 0;
    stats.snapshotCaptures = 0;
    stats.snapshotRestores = 0;
    stats.snapshotErrors = 0;
    stats.restoreErrors = 0;
    stats.failures = 0;
    stats.lastRunMs = null;
    stats.totalRunMs = 0;
    stats.maxRunMs = null;
  }

  return {
    gl,
    beforeUiPass,
    afterUiPass,
    runUiPass,
    getStats,
    resetStats,
    isActive: () => stack.length > 0,
  };
}
