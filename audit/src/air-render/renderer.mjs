/**
 * air-render WebGL2-only 实例化渲染核心。
 * - 只使用注入的 WebGL2RenderingContext（或同形 mock gl），能力不满足立即抛 Error("WebGL2 required")。
 * - 单位 quad（loc 0，divisor 0）+ 实例 VBO（loc 1..10，vec4，divisor 1，stride 160B）严格按契约配置。
 * - 预乘 alpha 混合 ONE / ONE_MINUS_SRC_ALPHA，关闭 DEPTH_TEST；片元内 aClipRect 裁剪。
 * - 支持 beginFrame / drawPlan / endFrame 与共享上下文（3D 场景与 UI 同一 gl 先后绘制）。
 */

import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  QUAD_ATTRIB,
} from '../air-contracts/instance-layout.mjs';
import {
  MAIN_VERTEX_SHADER,
  MAIN_FRAGMENT_SHADER,
  TEXTURE_UNIT_MAIN,
  TEXTURE_UNIT_GRAD,
} from './shaders.mjs';
import {
  RenderBatcher,
  groupInstances,
  ensureGradientTableGLTexture,
  nextPowerOfTwo,
} from './batch.mjs';

export const WEBGL2_REQUIRED_METHODS = Object.freeze([
  'createVertexArray',
  'bindVertexArray',
  'vertexAttribDivisor',
  'texStorage2D',
  'drawArraysInstanced',
]);

const QUAD_VERTICES = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
const UNKNOWN = Object.freeze({ unknownBinding: true });
const DEFAULT_CLEAR_COLOR = Object.freeze([0, 0, 0, 0]);
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;

function isObjectLike(v) {
  return v !== null && (typeof v === 'object' || typeof v === 'function');
}

export function assertWebGL2(gl) {
  if (!isObjectLike(gl)) throw new Error('WebGL2 required');
  for (const name of WEBGL2_REQUIRED_METHODS) {
    if (typeof gl[name] !== 'function') throw new Error('WebGL2 required');
  }
  return gl;
}

function safeDeleteShader(gl, shader) {
  if (shader && typeof gl.deleteShader === 'function') gl.deleteShader(shader);
}

export function compileShaderProgram(gl, vertexSource = MAIN_VERTEX_SHADER, fragmentSource = MAIN_FRAGMENT_SHADER) {
  assertWebGL2(gl);
  const compileOne = (type, label, source) => {
    const shader = gl.createShader(type);
    if (!shader) throw new Error(`${label} shader creation failed`);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const infoLog = (typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : '') || '';
      safeDeleteShader(gl, shader);
      const err = new Error(`${label} shader compile failed: ${infoLog}`);
      err.infoLog = infoLog;
      throw err;
    }
    return shader;
  };

  const vs = compileOne(gl.VERTEX_SHADER, 'vertex', vertexSource);
  let fs;
  try {
    fs = compileOne(gl.FRAGMENT_SHADER, 'fragment', fragmentSource);
  } catch (err) {
    safeDeleteShader(gl, vs);
    throw err;
  }

  const program = gl.createProgram();
  if (!program) {
    safeDeleteShader(gl, vs);
    safeDeleteShader(gl, fs);
    throw new Error('WebGL2 program creation failed');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const infoLog = (typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : '') || '';
    if (typeof gl.deleteProgram === 'function') gl.deleteProgram(program);
    safeDeleteShader(gl, vs);
    safeDeleteShader(gl, fs);
    const err = new Error(`Program link failed: ${infoLog}`);
    err.infoLog = infoLog;
    throw err;
  }
  safeDeleteShader(gl, vs);
  safeDeleteShader(gl, fs);
  return program;
}

function resolveColor4(color, fallback) {
  const src = color || fallback;
  if (typeof src.length === 'number') {
    return [Number(src[0]) || 0, Number(src[1]) || 0, Number(src[2]) || 0, src[3] === undefined ? 1 : (Number(src[3]) || 0)];
  }
  return [
    Number(src.r) || 0,
    Number(src.g) || 0,
    Number(src.b) || 0,
    src.a === undefined ? 1 : (Number(src.a) || 0),
  ];
}

function unwrapTextureEntry(entry) {
  if (entry === undefined || entry === null) return entry;
  if (typeof entry === 'object') {
    if (Object.prototype.hasOwnProperty.call(entry, 'texture')) return entry.texture;
    if (Object.prototype.hasOwnProperty.call(entry, 'glTexture')) return entry.glTexture;
    if (Object.prototype.hasOwnProperty.call(entry, 'handle')) return entry.handle;
  }
  return entry;
}

function lookupTexture(textures, page) {
  if (textures == null) return undefined;
  if (typeof textures === 'function') return unwrapTextureEntry(textures(page));
  if (textures instanceof Map) return unwrapTextureEntry(textures.get(page));
  if (Array.isArray(textures) || ArrayBuffer.isView(textures)) {
    return Number.isInteger(page) && page >= 0 ? unwrapTextureEntry(textures[page]) : undefined;
  }
  return unwrapTextureEntry(textures[page]);
}

function makeEmptyFrameStats(frameIndex, instanceBufferBytes) {
  return {
    frameMs: null,
    layoutMs: null,
    buildMs: null,
    uploadMs: null,
    drawMs: null,
    instanceCount: 0,
    drawCalls: 0,
    textureUploads: 0,
    programSwitches: 0,
    textureBinds: 0,
    clipChanges: 0,
    uploadBytes: 0,
    instanceUploadBytes: 0,
    textureUploadBytes: 0,
    instanceBufferBytes,
    frameIndex,
  };
}

export class WebGL2InstancedRenderer {
  constructor(options = {}) {
    const gl = assertWebGL2(options.gl);
    this.gl = gl;
    this.dpr = options.dpr !== undefined ? Number(options.dpr) : 1;
    if (!Number.isFinite(this.dpr) || this.dpr <= 0) throw new RangeError('createWebGL2Renderer: dpr must be a positive finite number');
    const defaultW = gl.drawingBufferWidth ? gl.drawingBufferWidth / this.dpr : 800;
    const defaultH = gl.drawingBufferHeight ? gl.drawingBufferHeight / this.dpr : 600;
    this.width = options.width !== undefined ? Number(options.width) : defaultW;
    this.height = options.height !== undefined ? Number(options.height) : defaultH;
    if (!Number.isFinite(this.width) || this.width <= 0 || !Number.isFinite(this.height) || this.height <= 0) {
      throw new RangeError('createWebGL2Renderer: width and height must be positive finite numbers');
    }
    this._updatePixelSize();

    this._now = typeof options.now === 'function' ? options.now : null;
    this._frameIndex = 0;
    this._inFrame = false;
    this._disposed = false;

    this._gpuCapacityInstances = nextPowerOfTwo(Math.max(1, Math.floor(Number(options.initialCapacity) || 256)));
    this.instanceBufferBytes = nextPowerOfTwo(this._gpuCapacityInstances * INSTANCE_STRIDE_BYTES);

    this.batcher = options.batcher instanceof RenderBatcher
      ? options.batcher
      : new RenderBatcher({ initialCapacity: this._gpuCapacityInstances });

    this.program = options.program || compileShaderProgram(
      gl,
      options.vertexShader || MAIN_VERTEX_SHADER,
      options.fragmentShader || MAIN_FRAGMENT_SHADER,
    );

    this._uniforms = {
      viewport: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uViewport') : null,
      dpr: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uDpr') : null,
      texture: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uTexture') : null,
      gradTable: typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(this.program, 'uGradTable') : null,
    };

    this._defaultGradState = {};
    this._gradTexStates = new WeakMap();
    this._ownedGradTextures = new Set();
    this._defaultGradTexture = this._createDefaultGradTexture();

    this.vao = gl.createVertexArray();
    this.quadBuffer = gl.createBuffer();
    this.instanceBuffer = gl.createBuffer();
    this._setupVao();

    this._stats = makeEmptyFrameStats(0, this.instanceBufferBytes);
    this.lastFrame = { ...this._stats };

    this._resetFrameState(0);
  }

  _updatePixelSize() {
    this.pixelWidth = Math.max(1, Math.round(this.width * this.dpr));
    this.pixelHeight = Math.max(1, Math.round(this.height * this.dpr));
  }

  _createDefaultGradTexture() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 2, 1);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const seed = new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 1, gl.RGBA, gl.FLOAT, seed);
    this._defaultGradState = {
      texture: tex,
      allocatedWidth: 2,
      allocatedHeight: 1,
      uploadedVersion: 1,
      uploadedData: seed,
      uploadedWidth: 2,
      uploadedHeight: 1,
    };
    return tex;
  }

  _setupVao() {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(QUAD_ATTRIB.location);
    gl.vertexAttribPointer(
      QUAD_ATTRIB.location,
      QUAD_ATTRIB.size,
      gl.FLOAT,
      false,
      0,
      QUAD_ATTRIB.offsetFloats * FLOAT_BYTES,
    );
    gl.vertexAttribDivisor(QUAD_ATTRIB.location, QUAD_ATTRIB.divisor);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceBufferBytes, gl.DYNAMIC_DRAW);
    for (const attrib of INSTANCE_ATTRIBS) {
      gl.enableVertexAttribArray(attrib.location);
      gl.vertexAttribPointer(
        attrib.location,
        attrib.size,
        gl.FLOAT,
        false,
        INSTANCE_STRIDE_BYTES,
        attrib.offsetFloats * FLOAT_BYTES,
      );
      gl.vertexAttribDivisor(attrib.location, attrib.divisor);
    }

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this._vaoBound = false;
  }

  _resetFrameState(frameIndex) {
    this._stats = makeEmptyFrameStats(frameIndex, this.instanceBufferBytes);
    if (this._now) {
      this._stats.uploadMs = 0;
      this._stats.drawMs = 0;
    }
    this._frameStartMs = this._now ? this._now() : null;
    this._frameProgram = UNKNOWN;
    this._frameTexture = UNKNOWN;
    this._frameGradTexture = UNKNOWN;
    this._samplersProgram = UNKNOWN;
    this._uniformsDirty = true;
    this._vaoBoundThisFrame = false;
    this._stateReadyThisFrame = false;
    this._hasLastClip = false;
    this._lastClip = [0, 0, -1, 0];
    this._scissorOn = false;
    this._uploadViewSource = null;
    this._uploadViewCount = -1;
    this._uploadView = null;
    this._uploadViewByteOffset = -1;
  }

  _applyRenderState() {
    const gl = this.gl;
    gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    if (gl.DEPTH_TEST !== undefined) gl.disable(gl.DEPTH_TEST);
    if (gl.CULL_FACE !== undefined) gl.disable(gl.CULL_FACE);
    if (gl.SCISSOR_TEST !== undefined) gl.disable(gl.SCISSOR_TEST);
    this._scissorOn = false;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this._stateReadyThisFrame = true;
  }

  _ensureVaoBound() {
    if (!this._vaoBoundThisFrame) {
      this.gl.bindVertexArray(this.vao);
      this._vaoBoundThisFrame = true;
    }
  }

  _useProgramTracked(program) {
    if (program !== this._frameProgram) {
      const gl = this.gl;
      gl.useProgram(program);
      this._frameProgram = program;
      this._stats.programSwitches += 1;
      if (program === this.program && (this._samplersProgram !== program || this._uniformsDirty)) {
        this._applyProgramUniforms();
        this._samplersProgram = program;
        this._uniformsDirty = false;
      }
    }
  }

  _applyProgramUniforms() {
    const gl = this.gl;
    const u = this._uniforms;
    if (u.viewport != null && typeof gl.uniform2f === 'function') gl.uniform2f(u.viewport, this.width, this.height);
    if (u.dpr != null && typeof gl.uniform1f === 'function') gl.uniform1f(u.dpr, this.dpr);
    if (u.texture != null && typeof gl.uniform1i === 'function') gl.uniform1i(u.texture, TEXTURE_UNIT_MAIN);
    if (u.gradTable != null && typeof gl.uniform1i === 'function') gl.uniform1i(u.gradTable, TEXTURE_UNIT_GRAD);
  }

  _bindMainTexture(texture) {
    const tex = texture == null ? null : texture;
    if (tex !== this._frameTexture) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this._frameTexture = tex;
      this._stats.textureBinds += 1;
    }
  }

  _gradTextureFor(tableRef, forceUploadCheck) {
    let table = tableRef;
    if (table == null) return this._defaultGradTexture;

    if (isObjectLike(table) && !ArrayBuffer.isView(table) && typeof table.build === 'function' && !table.data) {
      table = table.build();
    }

    if (isObjectLike(table) && !ArrayBuffer.isView(table) && !table.data && !table.buffer) {
      const tex = unwrapTextureEntry(table);
      return tex == null ? this._defaultGradTexture : tex;
    }

    const key = table;
    let state = this._gradTexStates.get(key);
    if (!state) {
      state = {};
      this._gradTexStates.set(key, state);
    }
    if (!forceUploadCheck && state.texture && state.lastTableRef === table) {
      return state.texture;
    }
    const prevTex = state.texture || null;
    const res = ensureGradientTableGLTexture(this.gl, table, state);
    if (state.texture && state.texture !== prevTex) this._ownedGradTextures.add(state.texture);
    state.lastTableRef = table;
    if (res.uploaded) {
      this._stats.textureUploads += 1;
      this._stats.textureUploadBytes += res.uploadBytes;
      this._stats.uploadBytes += res.uploadBytes;
    }
    const tex = res.texture || this._defaultGradTexture;
    if (res.texture) this._frameGradTexture = res.texture;
    return tex;
  }

  _bindGradTexture(texture) {
    const tex = texture || this._defaultGradTexture;
    if (tex !== this._frameGradTexture) {
      const gl = this.gl;
      gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      this._frameGradTexture = tex;
    }
  }

  _advanceFrameIndex() {
    if (!this._hasBegunOnce) {
      this._frameIndex = 0;
      this._hasBegunOnce = true;
    } else {
      this._frameIndex += 1;
    }
  }

  beginFrame(options = {}) {
    if (this._disposed) throw new Error('air-render: renderer already disposed');
    if (!this._inFrame) this._advanceFrameIndex();
    this._inFrame = true;
    this._resetFrameState(this._frameIndex);

    this._applyRenderState();
    this._ensureVaoBound();

    const opts = options || {};
    const shouldClear = opts.clear === undefined ? true : Boolean(opts.clear);
    if (shouldClear) {
      const [r, g, b, a] = resolveColor4(opts.color, DEFAULT_CLEAR_COLOR);
      this.gl.clearColor(r, g, b, a);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    }
    this._syncLastFrame();
    return this;
  }

  resize(width, height, dpr = this.dpr) {
    const w = Number(width);
    const h = Number(height);
    const ratio = Number(dpr);
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0 || !Number.isFinite(ratio) || ratio <= 0) {
      throw new RangeError('resize: width, height and dpr must be positive finite numbers');
    }
    this.width = w;
    this.height = h;
    this.dpr = ratio;
    this._updatePixelSize();
    this._uniformsDirty = true;
    this.gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    return this;
  }

  _ensureInstanceBufferCapacity(count) {
    if (count <= this._gpuCapacityInstances) return;
    let nextCap = this._gpuCapacityInstances;
    while (nextCap < count) nextCap *= 2;
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    this._gpuCapacityInstances = nextCap;
    this.instanceBufferBytes = nextPowerOfTwo(nextCap * INSTANCE_STRIDE_BYTES);
    gl.bufferData(gl.ARRAY_BUFFER, this.instanceBufferBytes, gl.DYNAMIC_DRAW);
    this._stats.instanceBufferBytes = this.instanceBufferBytes;
  }

  _uploadInstances(instances, count) {
    if (count <= 0) return;
    const gl = this.gl;
    const totalFloats = count * INSTANCE_STRIDE_FLOATS;
    let view = instances;
    if (instances.length !== totalFloats) {
      if (this._uploadViewSource === instances
        && this._uploadViewCount === count
        && this._uploadView) {
        view = this._uploadView;
      } else {
        view = instances.subarray(0, totalFloats);
        this._uploadViewSource = instances;
        this._uploadViewCount = count;
        this._uploadView = view;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, view);
    const bytes = totalFloats * FLOAT_BYTES;
    this._stats.instanceUploadBytes += bytes;
    this._stats.uploadBytes += bytes;
  }

  _trackInstanceClips(instances, first, n) {
    const clipOffset = INSTANCE_ATTRIBS.find((a) => a.name === 'aClipRect').offsetFloats;
    for (let i = 0; i < n; i += 1) {
      const base = (first + i) * INSTANCE_STRIDE_FLOATS + clipOffset;
      const x = instances[base];
      const y = instances[base + 1];
      const w = instances[base + 2];
      const h = instances[base + 3];
      const disabled = w < 0 || h < 0;
      const lx = disabled ? 0 : x;
      const ly = disabled ? 0 : y;
      const lw = disabled ? -1 : w;
      const lh = disabled ? 0 : h;
      if (this._hasLastClip) {
        const prev = this._lastClip;
        if (prev[0] !== lx || prev[1] !== ly || prev[2] !== lw || prev[3] !== lh) {
          this._stats.clipChanges += 1;
        }
      }
      this._lastClip[0] = lx;
      this._lastClip[1] = ly;
      this._lastClip[2] = lw;
      this._lastClip[3] = lh;
      this._hasLastClip = true;
    }
  }

  _applyBatchScissor(scissor) {
    const gl = this.gl;
    if (scissor && typeof scissor.length === 'number' && scissor.length >= 4 && gl.SCISSOR_TEST !== undefined) {
      if (!this._scissorOn) {
        gl.enable(gl.SCISSOR_TEST);
        this._scissorOn = true;
      }
      const dpr = this.dpr;
      gl.scissor(
        Math.round(Number(scissor[0]) * dpr),
        Math.round(Number(scissor[1]) * dpr),
        Math.max(0, Math.round(Number(scissor[2]) * dpr)),
        Math.max(0, Math.round(Number(scissor[3]) * dpr)),
      );
    } else if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }
  }

  drawPlan(plan = {}) {
    if (this._disposed) throw new Error('air-render: renderer already disposed');
    if (!this._inFrame) {
      this._advanceFrameIndex();
      this._inFrame = true;
      this._resetFrameState(this._frameIndex);
      this._applyRenderState();
    } else if (!this._stateReadyThisFrame) {
      this._applyRenderState();
    }

    const p = plan || {};
    const instances = p.instances;
    let count = p.count !== undefined ? p.count : p.instanceCount;
    if (count === undefined) {
      count = instances && typeof instances.length === 'number'
        ? Math.floor(instances.length / INSTANCE_STRIDE_FLOATS)
        : 0;
    }
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`drawPlan: invalid instance count ${String(count)}`);
    }
    if (count > 0 && (!instances || typeof instances.length !== 'number')) {
      throw new TypeError('drawPlan: instances Float32Array is required when count > 0');
    }
    if (count > 0 && instances.length < count * INSTANCE_STRIDE_FLOATS) {
      throw new RangeError('drawPlan: instances buffer shorter than count * 40');
    }

    this._stats.instanceBufferBytes = this.instanceBufferBytes;
    if (count === 0) {
      this._syncLastFrame();
      return this.lastFrame;
    }

    this._ensureInstanceBufferCapacity(count);

    const timingStart = this._now ? this._now() : null;
    this._uploadInstances(instances, count);
    if (this._now) this._stats.uploadMs += Math.max(0, this._now() - timingStart);
    const drawStart = this._now ? this._now() : null;

    const textures = p.textures !== undefined ? p.textures : (p.texturePages !== undefined ? p.texturePages : p.textureBindings);
    const planGradTable = p.gradTable;
    let batches = null;
    const bi = p.batchesInfo !== undefined ? p.batchesInfo : p.batches;
    if (Array.isArray(bi)) batches = bi;
    else if (bi && Array.isArray(bi.batches)) batches = bi.batches;

    if (batches == null) {
      batches = groupInstances(instances, count, {
        textures,
        gradTable: planGradTable,
        meta: p.meta,
      }).batches;
    }

    this._ensureVaoBound();
    const paramsOffset = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;

    for (let biIndex = 0; biIndex < batches.length; biIndex += 1) {
      const b = batches[biIndex];
      if (!b) continue;
      const first = b.firstInstance !== undefined ? b.firstInstance
        : (b.instanceOffset !== undefined ? b.instanceOffset
          : (b.start !== undefined ? b.start
            : (b.byteOffset !== undefined ? Math.round(b.byteOffset / INSTANCE_STRIDE_BYTES) : (b.offset || 0))));
      const n = b.count !== undefined ? b.count : (b.instanceCount || 0);
      if (n <= 0) continue;
      if (!Number.isInteger(first) || first < 0 || first + n > count) {
        throw new RangeError(`drawPlan: batch ${biIndex} range [${first}, ${first + n}) out of bounds for count ${count}`);
      }

      const program = b.program == null ? this.program : b.program;
      this._useProgramTracked(program);

      let texHandle;
      if (b.texture !== undefined && b.texture !== null) texHandle = unwrapTextureEntry(b.texture);
      else if (b.texturePage !== undefined && b.texturePage >= 0) texHandle = lookupTexture(textures, b.texturePage);
      else {
        const texPage = instances[first * INSTANCE_STRIDE_FLOATS + paramsOffset + 1];
        texHandle = lookupTexture(textures, texPage);
      }
      this._bindMainTexture(texHandle === undefined ? null : texHandle);

      let needGrad = b.hasGradient;
      if (needGrad === undefined) {
        needGrad = false;
        for (let i = first; i < first + n; i += 1) {
          const k = instances[i * INSTANCE_STRIDE_FLOATS + paramsOffset];
          if (k === 2 || k === 3) {
            needGrad = true;
            break;
          }
        }
      }
      if (needGrad || b.gradTable !== undefined) {
        const tableRef = b.gradTable !== undefined ? b.gradTable : planGradTable;
        this._bindGradTexture(this._gradTextureFor(tableRef, true));
      } else {
        this._bindGradTexture(this._defaultGradTexture);
      }

      this._applyBatchScissor(b.scissor);
      this._trackInstanceClips(instances, first, n);

      this.gl.drawArraysInstanced(this.gl.TRIANGLE_STRIP, 0, 4, n);
      this._stats.drawCalls += 1;
      this._stats.instanceCount += n;
    }

    if (this._scissorOn && this.gl.SCISSOR_TEST !== undefined) {
      this.gl.disable(this.gl.SCISSOR_TEST);
      this._scissorOn = false;
    }

    if (this._now) this._stats.drawMs += Math.max(0, this._now() - drawStart);
    this._syncLastFrame();
    return this.lastFrame;
  }

  _syncLastFrame() {
    this._stats.instanceBufferBytes = this.instanceBufferBytes;
    this.lastFrame = { ...this._stats };
  }

  endFrame() {
    const gl = this.gl;
    if (this._vaoBoundThisFrame || this._vaoBound) {
      gl.bindVertexArray(null);
      this._vaoBoundThisFrame = false;
      this._vaoBound = false;
    }
    if (this._scissorOn && gl.SCISSOR_TEST !== undefined) {
      gl.disable(gl.SCISSOR_TEST);
      this._scissorOn = false;
    }
    if (typeof gl.activeTexture === 'function') gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
    if (this._now && this._frameStartMs !== null) {
      this._stats.frameMs = Math.max(0, this._now() - this._frameStartMs);
    }
    this._inFrame = false;
    this._syncLastFrame();
    return this.lastFrame;
  }

  getStats() {
    return this.lastFrame;
  }

  dispose() {
    if (this._disposed) return;
    const gl = this.gl;
    if (typeof gl.deleteVertexArray === 'function') gl.deleteVertexArray(this.vao);
    if (typeof gl.deleteBuffer === 'function') {
      gl.deleteBuffer(this.quadBuffer);
      gl.deleteBuffer(this.instanceBuffer);
    }
    if (typeof gl.deleteProgram === 'function' && this.program) gl.deleteProgram(this.program);
    if (typeof gl.deleteTexture === 'function') {
      if (this._defaultGradState.texture) gl.deleteTexture(this._defaultGradState.texture);
      for (const tex of this._ownedGradTextures) {
        if (tex) gl.deleteTexture(tex);
      }
    }
    this._disposed = true;
  }
}

export function createWebGL2Renderer(options) {
  return new WebGL2InstancedRenderer(options);
}
