import { shaderSources } from './blur.mjs';

const GL_FALLBACK = Object.freeze({
  FRAMEBUFFER: 0x8d40,
  FRAMEBUFFER_BINDING: 0x8ca6,
  VIEWPORT: 0x0ba2,
  COLOR_BUFFER_BIT: 0x4000,
  TRIANGLE_STRIP: 0x0005,
  BLEND: 0x0be2,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  SCISSOR_TEST: 0x0c11,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
  FUNC_ADD: 0x8006,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  CURRENT_PROGRAM: 0x8b8d,
  ACTIVE_TEXTURE: 0x84e0,
});

function enumOf(gl, key) {
  const v = gl[key];
  return v === undefined || v === null ? GL_FALLBACK[key] : v;
}

function callIf(gl, method, ...args) {
  if (typeof gl[method] === 'function') return gl[method](...args);
  return undefined;
}

function safeGetParameter(gl, pname) {
  if (typeof gl.getParameter !== 'function' || pname === undefined) return undefined;
  try {
    return gl.getParameter(pname);
  } catch {
    return undefined;
  }
}

export const IDENTITY_MATRIX_2D = Object.freeze([1, 0, 0, 1, 0, 0]);

export function normalizeMatrix2D(matrix) {
  if (matrix === undefined || matrix === null) return Array.from(IDENTITY_MATRIX_2D);
  if (Array.isArray(matrix) || ArrayBuffer.isView(matrix)) {
    if (matrix.length === 6) {
      return Array.from(matrix, (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new RangeError('normalizeMatrix2D: non-finite matrix element');
        return n;
      });
    }
    if (matrix.length === 16) {
      return [
        Number(matrix[0]), Number(matrix[1]), Number(matrix[4]), Number(matrix[5]),
        Number(matrix[12]), Number(matrix[13]),
      ];
    }
    if (matrix.length === 9) {
      return [Number(matrix[0]), Number(matrix[1]), Number(matrix[3]), Number(matrix[4]), Number(matrix[6]), Number(matrix[7])];
    }
  }
  if (matrix && typeof matrix === 'object') {
    if (Array.isArray(matrix.values) || ArrayBuffer.isView(matrix.values)) return normalizeMatrix2D(matrix.values);
    if (matrix.a !== undefined) {
      return [
        Number(matrix.a), Number(matrix.b), Number(matrix.c),
        Number(matrix.d), Number(matrix.tx !== undefined ? matrix.tx : matrix.e),
        Number(matrix.ty !== undefined ? matrix.ty : matrix.f),
      ];
    }
  }
  throw new TypeError('normalizeMatrix2D: expected 6-element affine matrix [a, b, c, d, tx, ty]');
}

export function multiplyAffine2D(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

export function normalizeLayerBlendMode(blendMode) {
  if (blendMode === undefined || blendMode === null) return 'premult-over';
  if (typeof blendMode === 'number') {
    switch (blendMode) {
      case 0: return 'straight-alpha';
      case 1: return 'premult-accumulate';
      case 2: return 'premult-over';
      case 3: return 'none';
      default: return 'premult-over';
    }
  }
  const key = String(blendMode).trim().toLowerCase();
  const aliases = {
    'straight-alpha': 'straight-alpha',
    straight: 'straight-alpha',
    'src-alpha': 'straight-alpha',
    'premult-accumulate': 'premult-accumulate',
    accumulate: 'premult-accumulate',
    premult: 'premult-accumulate',
    'premult-over': 'premult-over',
    premultiplied: 'premult-over',
    over: 'premult-over',
    normal: 'premult-over',
    none: 'none',
    disabled: 'none',
    off: 'none',
    multiply: 'premult-over',
    screen: 'premult-over',
    overlay: 'premult-over',
    darken: 'darken',
    lighten: 'lighten',
    'color-dodge': 'color-dodge',
    'color-burn': 'color-burn',
    'hard-light': 'hard-light',
    'soft-light': 'soft-light',
    difference: 'difference',
    exclusion: 'exclusion',
    'plus-lighter': 'plus-lighter',
  };
  return aliases[key] || 'premult-over';
}

function blendFactorsForMode(gl, mode) {
  switch (mode) {
    case 'straight-alpha':
      return [enumOf(gl, 'SRC_ALPHA'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'SRC_ALPHA'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
    case 'premult-accumulate':
      return [enumOf(gl, 'SRC_ALPHA'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
    case 'none':
      return [enumOf(gl, 'ONE'), enumOf(gl, 'ZERO'), enumOf(gl, 'ONE'), enumOf(gl, 'ZERO')];
    case 'plus-lighter':
      return [enumOf(gl, 'ONE'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE')];
    default:
      return [enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
  }
}

export const groupLayerShaderSources = Object.freeze({
  vertex: shaderSources.quadVertex,
  fragment: shaderSources.groupLayerFragment,
});

export function createLayerCompositor(options = {}) {
  const { gl, fboPool, renderer = null } = options;
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw new TypeError('createLayerCompositor: gl is required');
  }
  if (!fboPool || typeof fboPool.acquire !== 'function' || typeof fboPool.release !== 'function') {
    throw new TypeError('createLayerCompositor: fboPool with acquire/release is required');
  }

  const defaultViewport = Array.isArray(options.viewport) && options.viewport.length >= 4
    ? options.viewport.slice(0, 4)
    : null;
  const clampToViewport = options.clampToViewport !== false;

  const stack = [];
  const handleEntries = new WeakMap();
  let nextGroupId = 1;
  let openedCount = 0;
  let closedCount = 0;
  let compositeDraws = 0;
  let skippedDraws = 0;
  let acquireCount = 0;
  let releaseCount = 0;
  const blendModesUsed = new Set();

  function currentViewport() {
    const raw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
    if (raw && typeof raw.length === 'number' && raw.length >= 4) {
      return [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])];
    }
    if (defaultViewport) return defaultViewport.slice();
    if (fboPool.maxWidth && fboPool.maxHeight) return [0, 0, fboPool.maxWidth, fboPool.maxHeight];
    return [0, 0, 1024, 1024];
  }

  function currentFramebuffer() {
    const v = safeGetParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING'));
    return v === undefined ? undefined : v;
  }

  function computeTargetRect(bounds, vp) {
    const vw = vp[2];
    const vh = vp[3];
    let x;
    let y;
    let w;
    let h;
    if (bounds === undefined || bounds === null) {
      x = 0;
      y = 0;
      w = vw;
      h = vh;
    } else if (Array.isArray(bounds) || ArrayBuffer.isView(bounds)) {
      x = Number(bounds[0]);
      y = Number(bounds[1]);
      w = Number(bounds[2]);
      h = Number(bounds[3]);
    } else {
      x = Number(bounds.x !== undefined ? bounds.x : bounds.left || 0);
      y = Number(bounds.y !== undefined ? bounds.y : bounds.top || 0);
      w = Number(bounds.width !== undefined ? bounds.width : bounds.w);
      h = Number(bounds.height !== undefined ? bounds.height : bounds.h);
    }
    if (![x, y, w, h].every(Number.isFinite)) {
      throw new RangeError(`beginGroup: bounds must be finite numbers, got [${[x, y, w, h].join(', ')}]`);
    }
    if (w <= 0 || h <= 0) {
      throw new RangeError(`beginGroup: bounds width/height must be > 0, got ${w}x${h}`);
    }
    if (clampToViewport && vw > 0 && vh > 0) {
      const x0 = Math.max(0, Math.min(vw, Math.floor(x)));
      const y0 = Math.max(0, Math.min(vh, Math.floor(y)));
      const x1 = Math.max(x0, Math.min(vw, Math.ceil(x + w)));
      const y1 = Math.max(y0, Math.min(vh, Math.ceil(y + h)));
      return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0), clipped: x0 !== Math.floor(x) || y0 !== Math.floor(y) || x1 - x0 !== w || y1 - y0 !== h };
    }
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    return { x: x0, y: y0, width: Math.ceil(w), height: Math.ceil(h), clipped: false };
  }

  function drawCompositeQuad(entry, targetWidth, targetHeight) {
    const params = {
      groupId: entry.groupId,
      texture: entry.fboHandle.texture,
      framebuffer: entry.fboHandle.framebuffer,
      layerWidth: entry.fboHandle.width,
      layerHeight: entry.fboHandle.height,
      contentWidth: entry.rect.width,
      contentHeight: entry.rect.height,
      uvRect: [0, 0, entry.rect.width / entry.fboHandle.width, entry.rect.height / entry.fboHandle.height],
      opacity: entry.opacity,
      alpha: entry.opacity,
      matrix: entry.matrix.slice(),
      localMatrix: entry.localMatrix.slice(),
      blendMode: entry.blendMode,
      cssBlendMode: entry.cssBlendMode,
      rect: [entry.rect.x, entry.rect.y, entry.rect.width, entry.rect.height],
      viewport: [0, 0, targetWidth, targetHeight],
      filter: entry.filter || null,
      radii: entry.radii || [0, 0, 0, 0],
      targetFramebuffer: entry.parentFramebuffer,
      targetViewport: entry.parentViewport.slice(),
    };
    entry.compositeParams = params;

    if (renderer && typeof renderer.compositeLayer === 'function') {
      renderer.compositeLayer(params);
      compositeDraws += 1;
      return params;
    }
    if (renderer && typeof renderer.compositeGroup === 'function') {
      renderer.compositeGroup(params);
      compositeDraws += 1;
      return params;
    }

    if (entry.opacity <= 0) {
      skippedDraws += 1;
      return params;
    }

    callIf(gl, 'useProgram', options.program || null);
    callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE0'));
    callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), entry.fboHandle.texture);

    if (typeof gl.uniformMatrix3fv === 'function') {
      const loc = typeof gl.getUniformLocation === 'function' && options.program ? gl.getUniformLocation(options.program, 'u_matrix') : null;
      if (loc !== null && loc !== undefined) {
        const [a, b, c, d, tx, ty] = entry.localMatrix;
        const m3 = new Float32Array([a, b, 0, c, d, 0, tx, ty, 1]);
        gl.uniformMatrix3fv(loc, false, m3);
      }
    }
    if (typeof gl.uniform1f === 'function' && options.program && typeof gl.getUniformLocation === 'function') {
      const loc = gl.getUniformLocation(options.program, 'u_opacity');
      if (loc !== null && loc !== undefined) gl.uniform1f(loc, entry.opacity);
    }

    callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
    compositeDraws += 1;
    return params;
  }

  function beginGroup(groupOptions = {}) {
    const opts = typeof groupOptions === 'number' ? { opacity: groupOptions } : groupOptions || {};
    let opacity = opts.opacity === undefined ? 1 : Number(opts.opacity);
    if (!Number.isFinite(opacity)) {
      throw new RangeError(`beginGroup: opacity must be finite, got ${String(opts.opacity)}`);
    }
    opacity = opacity < 0 ? 0 : opacity > 1 ? 1 : opacity;

    const parentEntry = stack.length > 0 ? stack[stack.length - 1] : null;
    const parentViewport = parentEntry
      ? [0, 0, parentEntry.rect.width, parentEntry.rect.height]
      : currentViewport();
    const parentFramebuffer = parentEntry
      ? parentEntry.fboHandle.framebuffer
      : currentFramebuffer() ?? (opts.parentFramebuffer !== undefined ? opts.parentFramebuffer : null);
    const baseViewport = stack.length === 0 ? currentViewport() : parentEntry.baseViewport.slice();

    const boundsVp = parentEntry
      ? [0, 0, parentEntry.rect.width, parentEntry.rect.height]
      : parentViewport;
    const rect = computeTargetRect(opts.bounds, boundsVp);
    const blendMode = normalizeLayerBlendMode(opts.blendMode);
    const cssBlendMode = opts.blendMode !== undefined ? String(opts.blendMode).toLowerCase() : 'normal';
    const localMatrix = normalizeMatrix2D(opts.matrix);
    const parentMatrix = parentEntry ? parentEntry.matrix : IDENTITY_MATRIX_2D;
    const worldMatrix = multiplyAffine2D(parentMatrix, localMatrix);

    const fboHandle = fboPool.acquire({
      width: rect.width,
      height: rect.height,
      needDepth: opts.needDepth !== undefined ? Boolean(opts.needDepth) : true,
    });
    acquireCount += 1;

    const groupId = nextGroupId++;
    const entry = {
      groupId,
      kind: opts.kind || 'opacity',
      opacity,
      blendMode,
      cssBlendMode,
      matrix: worldMatrix,
      localMatrix,
      bounds: opts.bounds !== undefined ? opts.bounds : null,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      layerViewport: [0, 0, rect.width, rect.height],
      fboHandle,
      framebuffer: fboHandle.framebuffer,
      texture: fboHandle.texture,
      width: fboHandle.width,
      height: fboHandle.height,
      slotId: fboHandle.slotId,
      parentFramebuffer,
      parentViewport,
      baseViewport,
      parentGroupId: parentEntry ? parentEntry.groupId : null,
      depth: stack.length + 1,
      filter: opts.filter !== undefined ? opts.filter : null,
      radii: opts.radii || [0, 0, 0, 0],
      closed: false,
      cleared: false,
      userData: opts.userData,
    };

    handleEntries.set(fboHandle, entry);
    handleEntries.set(entry, entry);

    const framebufferTarget = enumOf(gl, 'FRAMEBUFFER');
    callIf(gl, 'bindFramebuffer', framebufferTarget, fboHandle.framebuffer);
    callIf(gl, 'viewport', 0, 0, rect.width, rect.height);

    if (opts.clear !== false) {
      if (typeof gl.disable === 'function') {
        callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
      }
      const clearColor = opts.clearColor || [0, 0, 0, 0];
      if (typeof gl.clearColor === 'function') {
        gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
      }
      callIf(gl, 'clear', enumOf(gl, 'COLOR_BUFFER_BIT') | (fboHandle.depthStencil ? 0x0100 | 0x0400 : 0));
      entry.cleared = true;
    }

    if (typeof gl.enable === 'function') {
      callIf(gl, 'enable', enumOf(gl, 'BLEND'));
    }
    if (typeof gl.blendFuncSeparate === 'function') {
      const [sRGB, dRGB, sA, dA] = blendFactorsForMode(gl, 'premult-accumulate');
      gl.blendFuncSeparate(sRGB, dRGB, sA, dA);
    }

    blendModesUsed.add(cssBlendMode);
    stack.push(entry);
    openedCount += 1;

    if (renderer && typeof renderer.onBeginGroup === 'function') {
      renderer.onBeginGroup(entry);
    }
    return entry;
  }

  function endGroup(handle) {
    if (stack.length === 0) {
      throw new Error('endGroup: no open group (unbalanced endGroup)');
    }
    const top = stack[stack.length - 1];
    if (handle !== undefined && handle !== null) {
      const resolved = handleEntries.get(handle);
      if (resolved !== top || top.closed) {
        throw new Error(
          `endGroup: handle mismatch (expected group ${String(top.groupId)}, got ${String(resolved ? resolved.groupId : handle && handle.groupId)})`,
        );
      }
    }

    stack.pop();
    top.closed = true;

    const framebufferTarget = enumOf(gl, 'FRAMEBUFFER');
    const parentFb = top.parentGroupId !== null && stack.length > 0
      ? stack[stack.length - 1].fboHandle.framebuffer
      : top.parentFramebuffer || null;
    callIf(gl, 'bindFramebuffer', framebufferTarget, parentFb);
    const vp = top.parentViewport;
    callIf(gl, 'viewport', vp[0], vp[1], vp[2], vp[3]);

    if (top.opacity > 0) {
      if (typeof gl.enable === 'function' && top.blendMode !== 'none') {
        callIf(gl, 'enable', enumOf(gl, 'BLEND'));
      }
      if (typeof gl.blendFuncSeparate === 'function') {
        const [sRGB, dRGB, sA, dA] = blendFactorsForMode(gl, top.blendMode);
        gl.blendFuncSeparate(sRGB, dRGB, sA, dA);
      }
      if (top.blendMode === 'none' && typeof gl.disable === 'function') {
        callIf(gl, 'disable', enumOf(gl, 'BLEND'));
      }
      drawCompositeQuad(top, vp[2], vp[3]);
    } else {
      top.compositeParams = {
        groupId: top.groupId,
        texture: top.fboHandle.texture,
        opacity: 0,
        alpha: 0,
        matrix: top.matrix.slice(),
        blendMode: top.blendMode,
        skipped: true,
        targetFramebuffer: parentFb,
        targetViewport: vp.slice(),
      };
      skippedDraws += 1;
    }

    try {
      if (renderer && typeof renderer.onEndGroup === 'function') {
        renderer.onEndGroup(top);
      }
    } finally {
      fboPool.release(top.fboHandle);
      releaseCount += 1;
      closedCount += 1;
      handleEntries.delete(top.fboHandle);
      handleEntries.delete(top);

      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        callIf(gl, 'bindFramebuffer', framebufferTarget, parent.fboHandle.framebuffer);
        callIf(gl, 'viewport', 0, 0, parent.rect.width, parent.rect.height);
      } else {
        callIf(gl, 'bindFramebuffer', framebufferTarget, parentFb);
        callIf(gl, 'viewport', vp[0], vp[1], vp[2], vp[3]);
      }
      if (typeof gl.enable === 'function') {
        callIf(gl, 'enable', enumOf(gl, 'BLEND'));
      }
      if (typeof gl.blendFuncSeparate === 'function') {
        const [sRGB, dRGB, sA, dA] = blendFactorsForMode(gl, stack.length > 0 ? 'premult-accumulate' : 'straight-alpha');
        gl.blendFuncSeparate(sRGB, dRGB, sA, dA);
      }
    }
    return top.compositeParams;
  }

  function unwind(reason = 'unwind') {
    const results = [];
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      stack.pop();
      top.closed = true;
      top.unwindReason = reason;
      try {
        fboPool.release(top.fboHandle);
        releaseCount += 1;
      } finally {
        handleEntries.delete(top.fboHandle);
        handleEntries.delete(top);
        closedCount += 1;
      }
      results.push(top.groupId);
    }
    return results;
  }

  function getStackDepth() {
    return stack.length;
  }

  function getStackSnapshot() {
    return stack.map((entry) => ({
      groupId: entry.groupId,
      opacity: entry.opacity,
      blendMode: entry.blendMode,
      depth: entry.depth,
      rect: { ...entry.rect },
      slotId: entry.slotId,
      parentGroupId: entry.parentGroupId,
    }));
  }

  function getStats() {
    const poolStats = typeof fboPool.getStats === 'function' ? fboPool.getStats() : null;
    return {
      stackDepth: stack.length,
      openGroups: stack.length,
      opened: openedCount,
      closed: closedCount,
      drawCalls: compositeDraws,
      compositeDraws,
      drawCount: compositeDraws,
      skippedDraws,
      acquireCount,
      releaseCount,
      leaked: acquireCount - releaseCount,
      blendModes: Array.from(blendModesUsed),
      poolInUse: poolStats ? poolStats.inUse : null,
      poolAllocated: poolStats ? poolStats.allocated : null,
    };
  }

  return {
    beginGroup,
    endGroup,
    unwind,
    getStackDepth,
    getStackSnapshot,
    getStats,
    get stats() {
      return getStats();
    },
    get openGroups() {
      return stack.slice();
    },
  };
}
