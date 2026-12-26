/**
 * 纯 JS WebGL2 mock（无第三方依赖、无 node: 依赖），记录全部 GL 调用与 VAO/buffer/texture 状态。
 */

export function createMockGL2(overrides = {}) {
  const constants = {
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    SCISSOR_TEST: 0x0c11,
    BLEND: 0x0be2,
    ONE: 1,
    ZERO: 0,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
    DEPTH_BUFFER_BIT: 0x0100,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    STREAM_DRAW: 0x88e0,
    FLOAT: 0x1406,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 0x0004,
    TRIANGLE_STRIP: 0x0005,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    RGBA32F: 0x8814,
    MAX_TEXTURE_SIZE: 0x0d33,
  };

  const calls = [];
  const byMethod = Object.create(null);
  const state = {
    currentProgram: null,
    boundVao: null,
    arrayBuffer: null,
    activeTextureUnit: constants.TEXTURE0,
    textureUnits: new Map(),
    enabledCaps: new Set(),
    blendFunc: null,
    clearColor: null,
    viewport: null,
    clearCalls: [],
    programsUsed: [],
    draws: [],
    uploads: [],
    texUploads: [],
    vaos: new Map(),
  };

  let idSeq = 1;
  function makeHandle(kind, extra) {
    return { __mockGlObject: true, kind, id: idSeq++, ...(extra || {}) };
  }

  function getVaoRecord(vao) {
    if (!vao) return null;
    let rec = state.vaos.get(vao);
    if (!rec) {
      rec = { attribs: new Map(), elementBuffer: null };
      state.vaos.set(vao, rec);
    }
    return rec;
  }

  function record(method, args, result) {
    calls.push({ method, args, result });
    if (!byMethod[method]) byMethod[method] = [];
    byMethod[method].push(args);
  }

  const gl = {
    ...constants,
    calls,
    byMethod,
    state,
    failCompile: false,
    failLink: false,
    shaderInfoLogText: overrides.shaderInfoLogText || 'MOCK_SHADER_COMPILE_ERROR_LOG',
    programInfoLogText: overrides.programInfoLogText || 'MOCK_PROGRAM_LINK_ERROR_LOG',
    compileOk: true,
    linkOk: true,
    callsOf(name) {
      return byMethod[name] || [];
    },
    clearCallLog() {
      calls.length = 0;
      for (const key of Object.keys(byMethod)) delete byMethod[key];
    },
  };

  const methods = {
    createVertexArray: () => {
      const vao = makeHandle('VertexArray');
      getVaoRecord(vao);
      return vao;
    },
    bindVertexArray: (vao) => {
      state.boundVao = vao || null;
      getVaoRecord(state.boundVao);
    },
    deleteVertexArray: (vao) => {
      state.vaos.delete(vao);
    },
    createBuffer: () => makeHandle('Buffer', { data: null, byteLength: 0 }),
    deleteBuffer: () => {},
    bindBuffer: (target, buf) => {
      if (target === constants.ARRAY_BUFFER) state.arrayBuffer = buf || null;
      if (target === constants.ELEMENT_ARRAY_BUFFER && state.boundVao) {
        getVaoRecord(state.boundVao).elementBuffer = buf || null;
      }
    },
    bufferData: (target, sizeOrData, usage) => {
      const buf = target === constants.ARRAY_BUFFER ? state.arrayBuffer : (state.boundVao ? getVaoRecord(state.boundVao).elementBuffer : null);
      if (buf) {
        if (typeof sizeOrData === 'number') {
          buf.byteLength = sizeOrData;
          buf.data = null;
        } else if (sizeOrData && sizeOrData.byteLength !== undefined) {
          buf.byteLength = sizeOrData.byteLength;
          buf.data = sizeOrData;
        }
        buf.usage = usage;
      }
    },
    bufferSubData: (target, dstByteOffset, data) => {
      const buf = target === constants.ARRAY_BUFFER ? state.arrayBuffer : null;
      const byteLength = data && data.byteLength !== undefined ? data.byteLength : 0;
      if (buf) {
        if (!buf.subUploads) buf.subUploads = [];
        buf.subUploads.push({ dstByteOffset, byteLength, data });
      }
      state.uploads.push({ target, dstByteOffset, byteLength, data });
    },
    enableVertexAttribArray: (loc) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.enabled = true;
      rec.attribs.set(loc, a);
    },
    disableVertexAttribArray: (loc) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.enabled = false;
      rec.attribs.set(loc, a);
    },
    vertexAttribPointer: (loc, size, type, normalized, stride, offset) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      Object.assign(a, {
        size,
        type,
        normalized,
        stride,
        offset,
        buffer: targetBufferForPointer(state),
      });
      rec.attribs.set(loc, a);
    },
    vertexAttribDivisor: (loc, divisor) => {
      const rec = getVaoRecord(state.boundVao);
      if (!rec) return;
      const a = rec.attribs.get(loc) || { location: loc };
      a.divisor = divisor;
      rec.attribs.set(loc, a);
    },
    drawArrays: (mode, first, count) => {
      state.draws.push({ type: 'drawArrays', mode, first, count, instances: 1 });
    },
    drawArraysInstanced: (mode, first, count, instanceCount) => {
      state.draws.push({ type: 'drawArraysInstanced', mode, first, count, instances: instanceCount, vao: state.boundVao, program: state.currentProgram });
    },
    createShader: (type) => makeHandle('Shader', { type, source: '', compiled: true }),
    shaderSource: (shader, source) => {
      shader.source = source;
    },
    compileShader: (shader) => {
      shader.compiled = gl.compileOk && !gl.failCompile;
    },
    getShaderParameter: (shader, pname) => {
      if (pname === constants.COMPILE_STATUS) return shader.compiled !== false;
      return true;
    },
    getShaderInfoLog: (shader) => (shader.compiled === false ? gl.shaderInfoLogText : ''),
    deleteShader: (shader) => {
      shader.deleted = true;
    },
    createProgram: () => makeHandle('Program', { shaders: [], linked: true, uniforms: new Map() }),
    attachShader: (program, shader) => {
      program.shaders.push(shader);
    },
    detachShader: () => {},
    linkProgram: (program) => {
      program.linked = gl.linkOk && !gl.failLink;
    },
    getProgramParameter: (program, pname) => {
      if (pname === constants.LINK_STATUS) return program.linked !== false;
      return true;
    },
    getProgramInfoLog: (program) => (program.linked === false ? gl.programInfoLogText : ''),
    deleteProgram: (program) => {
      program.deleted = true;
    },
    useProgram: (program) => {
      state.currentProgram = program || null;
      state.programsUsed.push(program || null);
    },
    getUniformLocation: (program, name) => {
      if (!program.uniforms.has(name)) {
        program.uniforms.set(name, { __mockUniform: true, program: program.id, name });
      }
      return program.uniforms.get(name);
    },
    uniform1i: (loc, v0) => {
      if (loc) state[`uniform_${loc.name}`] = v0;
    },
    uniform1f: (loc, v0) => {
      if (loc) state[`uniform_${loc.name}`] = v0;
    },
    uniform2f: (loc, v0, v1) => {
      if (loc) state[`uniform_${loc.name}`] = [v0, v1];
    },
    viewport: (x, y, w, h) => {
      state.viewport = [x, y, w, h];
    },
    clearColor: (r, g, b, a) => {
      state.clearColor = [r, g, b, a];
    },
    clear: (mask) => {
      state.clearCalls.push(mask);
    },
    enable: (cap) => {
      state.enabledCaps.add(cap);
    },
    disable: (cap) => {
      state.enabledCaps.delete(cap);
    },
    blendFunc: (sf, df) => {
      state.blendFunc = [sf, df];
    },
    blendFuncSeparate: (sr, dr, sa, da) => {
      state.blendFunc = [sr, dr, sa, da];
    },
    blendEquation: () => {},
    scissor: (x, y, w, h) => {
      state.scissor = [x, y, w, h];
    },
    activeTexture: (unit) => {
      state.activeTextureUnit = unit;
    },
    bindTexture: (target, tex) => {
      if (!state.textureUnits.has(state.activeTextureUnit)) state.textureUnits.set(state.activeTextureUnit, {});
      state.textureUnits.get(state.activeTextureUnit)[target] = tex || null;
    },
    createTexture: () => makeHandle('Texture', { width: 0, height: 0, immutable: false, storageLevels: 0, uploads: [] }),
    deleteTexture: (tex) => {
      if (tex) tex.deleted = true;
    },
    texStorage2D: (target, levels, internalFormat, width, height) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      if (tex) {
        tex.immutable = true;
        tex.storageLevels = levels;
        tex.internalFormat = internalFormat;
        tex.allocatedWidth = width;
        tex.allocatedHeight = height;
        tex.width = width;
        tex.height = height;
      }
    },
    texSubImage2D: (...args) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      const pixels = args[args.length - 1];
      const byteLength = pixels && pixels.byteLength !== undefined ? pixels.byteLength : 0;
      if (tex) tex.uploads.push(args);
      state.texUploads.push({ args, byteLength });
    },
    texParameteri: (target, pname, param) => {
      const unitMap = state.textureUnits.get(state.activeTextureUnit);
      const tex = unitMap && unitMap[constants.TEXTURE_2D];
      if (tex) {
        if (!tex.params) tex.params = {};
        tex.params[pname] = param;
      }
    },
    pixelStorei: () => {},
    getError: () => 0,
  };

  function targetBufferForPointer(s) {
    return s.arrayBuffer;
  }

  for (const [name, fn] of Object.entries(methods)) {
    gl[name] = (...args) => {
      const result = fn(...args);
      record(name, args, result);
      return result;
    };
  }

  return gl;
}
