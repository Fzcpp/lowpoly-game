import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function srcModuleUrl(relativeName) {
  const candidates = [
    new URL(`../../src/air-composite/${relativeName}`, import.meta.url),
    new URL(`../src/air-composite/${relativeName}`, import.meta.url),
    new URL(`./src/air-composite/${relativeName}`, import.meta.url),
    new URL(`./air-composite/${relativeName}`, import.meta.url),
    new URL(`./${relativeName}`, import.meta.url),
  ];
  for (const url of candidates) {
    if (existsSync(fileURLToPath(url))) return url.href;
  }
  return candidates[0].href;
}

export function srcDirPath() {
  const candidates = [
    new URL('../../src/air-composite/', import.meta.url),
    new URL('../src/air-composite/', import.meta.url),
    new URL('./src/air-composite/', import.meta.url),
    new URL('./air-composite/', import.meta.url),
  ];
  for (const url of candidates) {
    if (existsSync(fileURLToPath(url))) return fileURLToPath(url);
  }
  return fileURLToPath(candidates[0]);
}

export const GL_CONSTANTS = Object.freeze({
  ARRAY_BUFFER: 0x8892,
  ELEMENT_ARRAY_BUFFER: 0x8893,
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  TEXTURE_2D: 0x0de1,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE0: 0x84c0,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812f,
  RGBA8: 0x8058,
  RGBA: 0x1908,
  UNSIGNED_BYTE: 0x1401,
  COLOR_ATTACHMENT0: 0x8ce0,
  FRAMEBUFFER_COMPLETE: 0x8cd5,
  FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  DEPTH24_STENCIL8: 0x88f0,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  VIEWPORT: 0x0ba2,
  SCISSOR_BOX: 0x0c10,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  STENCIL_BUFFER_BIT: 0x0400,
  TRIANGLES: 0x0004,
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
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  FRAGMENT_SHADER: 0x8b30,
  VERTEX_SHADER: 0x8b31,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
});

export function createMockGL(options = {}) {
  const gl = { ...GL_CONSTANTS };
  const calls = [];
  let nextId = 1;
  const state = {
    framebuffers: { draw: null, read: null },
    viewport: [0, 0, options.defaultViewportWidth || 1280, options.defaultViewportHeight || 800],
    activeTexture: GL_CONSTANTS.TEXTURE0,
    texturesByUnit: new Map(),
    currentProgram: null,
    boundRenderbuffer: null,
    enabled: new Set(),
    blendFunc: [GL_CONSTANTS.ONE, GL_CONSTANTS.ZERO, GL_CONSTANTS.ONE, GL_CONSTANTS.ZERO],
    clearColor: [0, 0, 0, 0],
  };
  const bindings = { [GL_CONSTANTS.TEXTURE_BINDING_2D]: null };
  state.texturesByUnit.set(GL_CONSTANTS.TEXTURE0, bindings);
  if (options.initialFramebuffer) state.framebuffers.draw = options.initialFramebuffer;

  function record(method, args) {
    calls.push({ method, args: Array.from(args) });
  }

  function currentTextureBindings() {
    let b = state.texturesByUnit.get(state.activeTexture);
    if (!b) {
      b = { [GL_CONSTANTS.TEXTURE_BINDING_2D]: null };
      state.texturesByUnit.set(state.activeTexture, b);
    }
    return b;
  }

  const methods = {
    createFramebuffer() {
      return { kind: 'framebuffer', id: nextId++, attachments: new Map(), renderbuffers: new Map() };
    },
    createTexture() {
      return { kind: 'texture', id: nextId++, storage: null, params: new Map() };
    },
    createRenderbuffer() {
      return { kind: 'renderbuffer', id: nextId++, storage: null };
    },
    createShader(type) {
      return { kind: 'shader', id: nextId++, type, source: '' };
    },
    createProgram() {
      return { kind: 'program', id: nextId++, shaders: [] };
    },
    createVertexArray() {
      return { kind: 'vao', id: nextId++ };
    },
    createBuffer() {
      return { kind: 'buffer', id: nextId++ };
    },
    bindFramebuffer(target, fb) {
      if (target === gl.DRAW_FRAMEBUFFER || target === gl.FRAMEBUFFER) state.framebuffers.draw = fb;
      if (target === gl.READ_FRAMEBUFFER || target === gl.FRAMEBUFFER) state.framebuffers.read = fb;
    },
    bindRenderbuffer(target, rb) {
      if (target === gl.RENDERBUFFER) state.boundRenderbuffer = rb;
    },
    bindTexture(target, tex) {
      if (target === gl.TEXTURE_2D) currentTextureBindings()[GL_CONSTANTS.TEXTURE_BINDING_2D] = tex;
    },
    activeTexture(unit) {
      state.activeTexture = unit;
    },
    framebufferTexture2D(target, attachment, textarget, texture, level) {
      const fb = target === gl.READ_FRAMEBUFFER ? state.framebuffers.read : state.framebuffers.draw;
      if (fb && fb.attachments) fb.attachments.set(attachment, texture);
    },
    framebufferRenderbuffer(target, attachment, rbtarget, rb) {
      const fb = target === gl.READ_FRAMEBUFFER ? state.framebuffers.read : state.framebuffers.draw;
      if (fb && fb.renderbuffers) fb.renderbuffers.set(attachment, rb);
    },
    texStorage2D(target, levels, internalformat, width, height) {
      const tex = currentTextureBindings()[GL_CONSTANTS.TEXTURE_BINDING_2D];
      if (tex) tex.storage = { levels, internalformat, width, height };
    },
    texImage2D(target, level, internalformat, width, height) {
      const tex = currentTextureBindings()[GL_CONSTANTS.TEXTURE_BINDING_2D];
      if (tex) tex.storage = { levels: level + 1, internalformat, width, height };
    },
    texParameteri(target, pname, value) {
      const tex = currentTextureBindings()[GL_CONSTANTS.TEXTURE_BINDING_2D];
      if (tex) tex.params.set(pname, value);
    },
    renderbufferStorage(target, internalformat, width, height) {
      if (state.boundRenderbuffer) state.boundRenderbuffer.storage = { internalformat, width, height };
    },
    checkFramebufferStatus() {
      return options.framebufferStatus || gl.FRAMEBUFFER_COMPLETE;
    },
    viewport(x, y, w, h) {
      state.viewport = [x, y, w, h];
    },
    clearColor(r, g, b, a) {
      state.clearColor = [r, g, b, a];
    },
    enable(cap) {
      state.enabled.add(cap);
    },
    disable(cap) {
      state.enabled.delete(cap);
    },
    isEnabled(cap) {
      return state.enabled.has(cap);
    },
    blendFunc(src, dst) {
      state.blendFunc = [src, dst, src, dst];
    },
    blendFuncSeparate(srcRGB, dstRGB, srcA, dstA) {
      state.blendFunc = [srcRGB, dstRGB, srcA, dstA];
    },
    useProgram(p) {
      state.currentProgram = p;
    },
    bindVertexArray(vao) {
      state.vao = vao;
    },
    drawBuffers() {},
    getParameter(pname) {
      switch (pname) {
        case gl.FRAMEBUFFER_BINDING:
        case gl.DRAW_FRAMEBUFFER_BINDING:
          return state.framebuffers.draw;
        case gl.READ_FRAMEBUFFER_BINDING:
          return state.framebuffers.read;
        case gl.VIEWPORT:
          return new Int32Array(state.viewport);
        case gl.TEXTURE_BINDING_2D:
          return currentTextureBindings()[GL_CONSTANTS.TEXTURE_BINDING_2D];
        case gl.ACTIVE_TEXTURE:
          return state.activeTexture;
        case gl.CURRENT_PROGRAM:
          return state.currentProgram;
        case gl.RENDERBUFFER_BINDING:
          return state.boundRenderbuffer;
        case gl.BLEND_SRC_RGB:
          return state.blendFunc[0];
        case gl.BLEND_DST_RGB:
          return state.blendFunc[1];
        case gl.BLEND_SRC_ALPHA:
          return state.blendFunc[2];
        case gl.BLEND_DST_ALPHA:
          return state.blendFunc[3];
        default:
          return null;
      }
    },
    getShaderParameter() {
      return true;
    },
    getProgramParameter() {
      return true;
    },
    getShaderInfoLog() {
      return '';
    },
    getProgramInfoLog() {
      return '';
    },
    getUniformLocation(program, name) {
      return program ? { program: program.id, name } : null;
    },
    attachShader(program, shader) {
      program.shaders.push(shader);
    },
    shaderSource(shader, source) {
      shader.source = source;
    },
    uniform1f(loc, v) {
      if (loc) loc.lastValue = v;
    },
    uniform1i(loc, v) {
      if (loc) loc.lastValue = v;
    },
    uniform2f(loc, x, y) {
      if (loc) loc.lastValue = [x, y];
    },
    uniform4f(loc, x, y, z, w) {
      if (loc) loc.lastValue = [x, y, z, w];
    },
    uniform1fv(loc, v) {
      if (loc) loc.lastValue = Array.from(v);
    },
    uniformMatrix3fv(loc, transpose, v) {
      if (loc) loc.lastValue = Array.from(v);
    },
  };

  const passthrough = [
    'deleteFramebuffer', 'deleteTexture', 'deleteRenderbuffer', 'deleteShader', 'deleteProgram',
    'bindBuffer', 'deleteBuffer', 'clear', 'scissor', 'blitFramebuffer', 'copyTexSubImage2D',
    'drawArrays', 'drawArraysInstanced', 'linkProgram', 'compileShader',
  ];
  for (const m of passthrough) {
    if (!methods[m]) methods[m] = () => undefined;
  }

  for (const [name, fn] of Object.entries(methods)) {
    gl[name] = function (...args) {
      record(name, args);
      return fn.apply(this, args);
    };
  }

  return {
    gl,
    calls,
    state,
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    clearCalls() {
      calls.length = 0;
    },
  };
}

export function approxEqual(actual, expected, eps = 1e-9, label = 'value') {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${label}: expected ${expected} ± ${eps}, got ${actual}`);
  }
}

export function approxArray(actual, expected, eps = 1e-9, label = 'array') {
  if (!Array.isArray(actual) || actual.length !== expected.length) {
    throw new Error(`${label}: length mismatch (${actual && actual.length} vs ${expected.length})`);
  }
  for (let i = 0; i < expected.length; i += 1) {
    approxEqual(actual[i], expected[i], eps, `${label}[${i}]`);
  }
}
