// M101 GL counter wrapper init-script generator (docs/06 §5.1–§5.4).
// Pure Node module exporting a string generator; the generated string is plain browser JS
// with zero node:* imports and zero Proxy usage. It runs either via context.addInitScript
// (patching WebGL2RenderingContext.prototype and HTMLCanvasElement.prototype.getContext)
// or manually via globalThis.__auditGlGate.wrapContext(gl) on an existing context or mock GL.

export const AUDIT_GL_COUNTER_VERSION = 1;
export const AUDIT_GL_GATE_GLOBAL = '__auditGlGate';

export const UI_PASS_KINDS = Object.freeze([
  'batch',
  'slot',
  'backdrop',
  'text',
  'direct',
  'buildRun',
]);

// Integer codes used inside the hot path (never string comparisons inside GL wrappers).
// Ui sub-buckets (mutually exclusive, sum === glDrawCallsUi):
//   U_DIRECT = 1, U_BUILDRUN = 2, U_OTHER = 3
// IR sub-buckets (mutually exclusive, sum === irGlDrawCallsUi):
//   IR_BATCH = 1, IR_SLOT = 2, IR_BACKDROP = 3, IR_TEXT = 4, IR_OTHER = 5, IR_NONE = 0

export const GL_COUNTER_FIELDS = Object.freeze([
  'glDrawCallsUi',
  'glDrawCallsDirect',
  'glDrawCallsBuildRun',
  'otherUiBucket',
  'glDrawCallsTypora',
  'irGlDrawCallsBatch',
  'irGlDrawCallsSlot',
  'irGlDrawCallsBackdrop',
  'irGlDrawCallsText',
  'otherIrPass',
  'irGlDrawCallsUi',
  'otherDrawCalls',
  'allGlDrawCalls',
  'fboBindCalls',
  'fboSwitches',
  'redundantFboBinds',
  'fboBindCallsFramebuffer',
  'fboBindCallsDrawFramebuffer',
  'fboBindCallsReadFramebuffer',
  'fboSwitchesFramebuffer',
  'fboSwitchesDrawFramebuffer',
  'fboSwitchesReadFramebuffer',
  'programSwitches',
  'useProgramCalls',
  'uniformCalls',
  'uniformBlockCalls',
  'instancesDrawnTotal',
  'instanceDrawCalls',
  'nonInstancedDrawCallsUi',
  'instanceBufferUploads',
  'bufferDataCalls',
  'bufferSubDataCalls',
  'texUploadCalls',
  'texUploadPixels',
  'texImage2DCalls',
  'texSubImage2DCalls',
  'resolveBlitCalls',
  'readPixelsCalls',
]);

export function normalizeUiPassKind(kind) {
  if (typeof kind !== 'string') return null;
  if (kind === 'build-run' || kind === 'buildrun' || kind === 'BuildRun') return 'buildRun';
  if (kind === 'otherIr' || kind === 'other-ir') return 'otherIr';
  return UI_PASS_KINDS.includes(kind) ? kind : null;
}

export function buildAuditGlCounterInitScript(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const patchPrototype = opts.patchPrototype !== false;
  const patchGetContext = opts.patchGetContext !== false;
  const autoWrapPrototype = opts.autoWrapPrototype !== false;
  const globalName = typeof opts.globalName === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(opts.globalName)
    ? opts.globalName
    : AUDIT_GL_GATE_GLOBAL;

  return `(function () {
  'use strict';
  var g = typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this);
  if (!g) return;
  var GLOBAL_NAME = ${JSON.stringify(globalName)};
  if (g[GLOBAL_NAME] && g[GLOBAL_NAME].__installed && g[GLOBAL_NAME].version === ${AUDIT_GL_COUNTER_VERSION}) {
    return;
  }

  var PATCH_PROTOTYPE = ${patchPrototype ? 'true' : 'false'};
  var PATCH_GET_CONTEXT = ${patchGetContext ? 'true' : 'false'};
  var AUTO_WRAP_PROTOTYPE = ${autoWrapPrototype ? 'true' : 'false'};
  var VERSION = ${AUDIT_GL_COUNTER_VERSION};
  var FIELD_NAMES = ${JSON.stringify(GL_COUNTER_FIELDS)};

  var MAX_PASS_DEPTH = 1024;
  // Ui sub-buckets: 1=Direct, 2=BuildRun, 3=OtherUiBucket
  var U_DIRECT = 1, U_BUILDRUN = 2, U_OTHER = 3;
  // IR buckets: 0=none, 1=batch, 2=slot, 3=backdrop, 4=text, 5=otherIrPass
  var IR_NONE = 0, IR_BATCH = 1, IR_SLOT = 2, IR_BACKDROP = 3, IR_TEXT = 4, IR_OTHER = 5;

  var TARGET_FRAMEBUFFER = 0x8D40;
  var TARGET_DRAW_FRAMEBUFFER = 0x8CA9;
  var TARGET_READ_FRAMEBUFFER = 0x8CA8;
  var TARGET_ARRAY_BUFFER = 0x8892;

  var UNIFORM_METHODS = [
    'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f',
    'uniform1i', 'uniform2i', 'uniform3i', 'uniform4i',
    'uniform1ui', 'uniform2ui', 'uniform3ui', 'uniform4ui',
    'uniform1fv', 'uniform2fv', 'uniform3fv', 'uniform4fv',
    'uniform1iv', 'uniform2iv', 'uniform3iv', 'uniform4iv',
    'uniform1uiv', 'uniform2uiv', 'uniform3uiv', 'uniform4uiv',
    'uniformMatrix2fv', 'uniformMatrix3fv', 'uniformMatrix4fv',
    'uniformMatrix2x3fv', 'uniformMatrix2x4fv',
    'uniformMatrix3x2fv', 'uniformMatrix3x4fv',
    'uniformMatrix4x2fv', 'uniformMatrix4x3fv',
    'uniformBlockBinding'
  ];

  var c = {};
  for (var f0 = 0; f0 < FIELD_NAMES.length; f0 += 1) c[FIELD_NAMES[f0]] = 0;

  // Pre-allocated scope stack: zero per-call allocation and O(1) bucket lookup on draw.
  var uiPassDepth = 0;
  var buildRunDepth = 0;
  var scopeKindCode = new Uint8Array(MAX_PASS_DEPTH);
  var scopeUiBucket = new Uint8Array(MAX_PASS_DEPTH);
  var scopeIrBucket = new Uint8Array(MAX_PASS_DEPTH);

  var passEnters = 0;
  var passExits = 0;
  var passUnderflowCount = 0;
  var invalidPassKindCount = 0;
  var passOverflowCount = 0;

  // WeakMap handle -> integer ID map (null/undefined -> 0; unbound sentinel = -1).
  var handleIds = typeof WeakMap === 'function' ? new WeakMap() : null;
  var nextHandleId = 1;
  var lastFboIdFramebuffer = -1;
  var lastFboIdDraw = -1;
  var lastFboIdRead = -1;
  var lastProgramId = -1;

  var lastArrayBuffer = null;
  var instanceBuffers = typeof WeakSet === 'function' ? new WeakSet() : null;
  var divisorByLocation = typeof Uint8Array === 'function' ? new Uint8Array(256) : null;

  var wrappedContexts = typeof WeakSet === 'function' ? new WeakSet() : null;
  var instanceWrappedContexts = typeof WeakSet === 'function' ? new WeakSet() : null;
  var contextRecords = typeof WeakMap === 'function' ? new WeakMap() : null;
  var protoContextList = [];
  var contextsWrapped = 0;

  var protoOriginals = [];
  var protoPatched = false;
  var protoPatchFailedCount = 0;

  var getContextOriginalDesc = null;
  var getContextPatched = false;
  var errors = [];

  function recordError(err) {
    if (errors.length < 8) {
      var msg = 'unknown-error';
      try { msg = String(err && err.message ? err.message : err).slice(0, 200); } catch (e) {}
      errors.push(msg);
    }
  }

  function handleId(obj) {
    if (obj === null || obj === undefined) return 0;
    if (typeof obj !== 'object' && typeof obj !== 'function') return 0;
    if (!handleIds) return 0;
    var id = handleIds.get(obj);
    if (id === undefined) {
      id = nextHandleId;
      nextHandleId += 1;
      handleIds.set(obj, id);
    }
    return id;
  }

  // Hot-path draw counter: integer increments + TypedArray lookups only.
  function countDrawCall() {
    if (uiPassDepth > 0) {
      var d = uiPassDepth - 1;
      c.glDrawCallsUi += 1;
      var ub = scopeUiBucket[d];
      if (ub === U_DIRECT) {
        c.glDrawCallsDirect += 1;
      } else if (ub === U_BUILDRUN) {
        c.glDrawCallsBuildRun += 1;
      } else {
        c.otherUiBucket += 1;
      }
      var ib = scopeIrBucket[d];
      if (ib === 0) {
        // Non-IR (legacy / typora) UI pass draw.
        c.glDrawCallsTypora += 1;
      } else {
        if (ib === IR_BATCH) c.irGlDrawCallsBatch += 1;
        else if (ib === IR_SLOT) c.irGlDrawCallsSlot += 1;
        else if (ib === IR_BACKDROP) c.irGlDrawCallsBackdrop += 1;
        else if (ib === IR_TEXT) c.irGlDrawCallsText += 1;
        else c.otherIrPass += 1;
        c.irGlDrawCallsUi += 1;
      }
    } else {
      c.otherDrawCalls += 1;
    }
    c.allGlDrawCalls += 1;
  }

  function countDrawNonInstanced() {
    if (uiPassDepth > 0) c.nonInstancedDrawCallsUi += 1;
    countDrawCall();
  }

  function countDrawInstanced(instanceCount) {
    countDrawCall();
    c.instanceDrawCalls += 1;
    if (instanceCount > 0) c.instancesDrawnTotal += instanceCount;
  }

  function countBindFramebuffer(target, framebuffer) {
    var id = handleId(framebuffer);
    c.fboBindCalls += 1;
    if (target === TARGET_FRAMEBUFFER) {
      c.fboBindCallsFramebuffer += 1;
      // In WebGL2 FRAMEBUFFER binds both DRAW_FRAMEBUFFER and READ_FRAMEBUFFER state.
      var changed = id !== lastFboIdFramebuffer || id !== lastFboIdDraw || id !== lastFboIdRead;
      lastFboIdFramebuffer = id;
      lastFboIdDraw = id;
      lastFboIdRead = id;
      if (changed) {
        c.fboSwitches += 1;
        c.fboSwitchesFramebuffer += 1;
      } else {
        c.redundantFboBinds += 1;
      }
    } else if (target === TARGET_DRAW_FRAMEBUFFER) {
      c.fboBindCallsDrawFramebuffer += 1;
      if (id !== lastFboIdDraw) {
        lastFboIdDraw = id;
        c.fboSwitches += 1;
        c.fboSwitchesDrawFramebuffer += 1;
      } else {
        c.redundantFboBinds += 1;
      }
    } else if (target === TARGET_READ_FRAMEBUFFER) {
      c.fboBindCallsReadFramebuffer += 1;
      if (id !== lastFboIdRead) {
        lastFboIdRead = id;
        c.fboSwitches += 1;
        c.fboSwitchesReadFramebuffer += 1;
      } else {
        c.redundantFboBinds += 1;
      }
    } else {
      c.redundantFboBinds += 1;
    }
  }

  function countUseProgram(program) {
    c.useProgramCalls += 1;
    var id = handleId(program);
    if (id !== lastProgramId) {
      lastProgramId = id;
      c.programSwitches += 1;
    }
  }

  function parsePassKind(kind) {
    // Returns packed integer: low 4 bits = uiBucket (1 Direct, 2 BuildRun, 3 OtherUi),
    // bits 4..7 = irBucket (0 none, 1 batch, 2 slot, 3 backdrop, 4 text, 5 otherIr).
    if (kind === 'batch') return U_OTHER | (IR_BATCH << 4);
    if (kind === 'slot') return U_OTHER | (IR_SLOT << 4);
    if (kind === 'backdrop') return U_OTHER | (IR_BACKDROP << 4);
    if (kind === 'text') return U_OTHER | (IR_TEXT << 4);
    if (kind === 'direct') return U_DIRECT;
    if (kind === 'buildRun' || kind === 'build-run' || kind === 'buildrun') return U_BUILDRUN;
    if (kind === 'otherIr' || kind === 'other-ir') return U_OTHER | (IR_OTHER << 4);
    return -1;
  }

  function beginUiPass(kind) {
    var packed = parsePassKind(kind);
    if (packed < 0) {
      invalidPassKindCount += 1;
      throw new TypeError('beginUiPass: unsupported kind ' + String(kind));
    }
    if (uiPassDepth >= MAX_PASS_DEPTH) {
      passOverflowCount += 1;
      throw new Error('beginUiPass: max depth ' + MAX_PASS_DEPTH + ' exceeded');
    }
    var d = uiPassDepth;
    scopeKindCode[d] = packed & 15;
    var ub = packed & 15;
    var irb = packed >> 4;
    // BuildRun stays active for nested passes inside a buildRun window unless they are non-buildRun
    // IR passes? docs/06 §5.3: inBuildRun 内计入 BuildRun，其余 ui 计入 Direct. Keep any active
    // ancestor buildRun forcing BuildRun so FBO rebake inside a batch wrapper is never hidden.
    if (d > 0 && scopeUiBucket[d - 1] === U_BUILDRUN) ub = U_BUILDRUN;
    // Inherit innermost active IR bucket when nested inside a non-IR wrapper (e.g. 'direct' around 'batch').
    if (irb === 0 && d > 0) irb = scopeIrBucket[d - 1];

    scopeUiBucket[d] = ub;
    scopeIrBucket[d] = irb;
    uiPassDepth = d + 1;
    if (ub === U_BUILDRUN) buildRunDepth += 1;
    passEnters += 1;
    return uiPassDepth;
  }

  function endUiPass() {
    if (uiPassDepth <= 0) {
      passUnderflowCount += 1;
      return 0;
    }
    var d = uiPassDepth - 1;
    if (scopeUiBucket[d] === U_BUILDRUN) buildRunDepth -= 1;
    uiPassDepth = d;
    scopeKindCode[d] = 0;
    scopeUiBucket[d] = 0;
    scopeIrBucket[d] = 0;
    passExits += 1;
    return d;
  }

  function runInUiPass(kind, fn) {
    if (typeof fn !== 'function') throw new TypeError('runInUiPass: fn must be a function');
    beginUiPass(kind);
    try {
      return fn();
    } finally {
      endUiPass();
    }
  }

  // ---- Wrapper factories: fixed closure per method, hot path touches arguments index only ----
  function wrapDrawArrays(orig) {
    return function () {
      countDrawNonInstanced();
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawElements(orig) {
    return function () {
      countDrawNonInstanced();
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawArraysInstanced(orig) {
    return function () {
      countDrawInstanced(arguments.length > 3 ? (arguments[3] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawElementsInstanced(orig) {
    return function () {
      countDrawInstanced(arguments.length > 4 ? (arguments[4] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawArraysInstancedBaseInstance(orig) {
    return function () {
      countDrawInstanced(arguments.length > 3 ? (arguments[3] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapDrawElementsInstancedBaseInstance(orig) {
    return function () {
      countDrawInstanced(arguments.length > 5 ? (arguments[5] | 0) : 0);
      return orig.apply(this, arguments);
    };
  }
  function wrapUseProgram(orig) {
    return function () {
      countUseProgram(arguments.length > 0 ? arguments[0] : null);
      return orig.apply(this, arguments);
    };
  }
  function wrapBindFramebuffer(orig) {
    return function () {
      countBindFramebuffer(arguments.length > 0 ? arguments[0] : 0, arguments.length > 1 ? arguments[1] : null);
      return orig.apply(this, arguments);
    };
  }
  function wrapUniform(orig) {
    return function () {
      c.uniformCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapUniformBlockBinding(orig) {
    return function () {
      c.uniformCalls += 1;
      c.uniformBlockCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapTexImage2D(orig) {
    return function () {
      c.texUploadCalls += 1;
      c.texImage2DCalls += 1;
      // Pixel count only for numeric width/height overloads (no object introspection on hot path).
      var len = arguments.length;
      if (len >= 9 && typeof arguments[3] === 'number' && typeof arguments[4] === 'number') {
        var w = arguments[3] | 0, h = arguments[4] | 0;
        if (w > 0 && h > 0 && w <= 1048576 && h <= 1048576) c.texUploadPixels += w * h;
      } else if (len === 6 && typeof arguments[3] === 'number' && typeof arguments[4] === 'number') {
        // texImage2D(target, level, internalformat, width, height, border, source) has 7 args;
        // 6-arg overload is DOM source. Only 9/10-arg forms carry numeric w/h.
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapTexSubImage2D(orig) {
    return function () {
      c.texUploadCalls += 1;
      c.texSubImage2DCalls += 1;
      var len = arguments.length;
      if (len >= 8 && typeof arguments[4] === 'number' && typeof arguments[5] === 'number') {
        var w = arguments[4] | 0, h = arguments[5] | 0;
        if (w > 0 && h > 0 && w <= 1048576 && h <= 1048576) c.texUploadPixels += w * h;
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapBlitFramebuffer(orig) {
    return function () {
      c.resolveBlitCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapReadPixels(orig) {
    return function () {
      c.readPixelsCalls += 1;
      return orig.apply(this, arguments);
    };
  }
  function wrapBindBuffer(orig) {
    return function () {
      var target = arguments.length > 0 ? arguments[0] : 0;
      var buf = arguments.length > 1 ? arguments[1] : null;
      if (target === TARGET_ARRAY_BUFFER) lastArrayBuffer = buf;
      return orig.apply(this, arguments);
    };
  }
  function wrapVertexAttribDivisor(orig) {
    return function () {
      var loc = arguments.length > 0 ? (arguments[0] | 0) : -1;
      var div = arguments.length > 1 ? (arguments[1] | 0) : 0;
      if (loc >= 0 && loc < 256 && divisorByLocation) divisorByLocation[loc] = div > 0 ? 1 : 0;
      if (div > 0 && instanceBuffers && lastArrayBuffer) instanceBuffers.add(lastArrayBuffer);
      return orig.apply(this, arguments);
    };
  }
  function wrapVertexAttribPointer(orig) {
    return function () {
      var loc = arguments.length > 0 ? (arguments[0] | 0) : -1;
      if (loc >= 0 && loc < 256 && divisorByLocation && divisorByLocation[loc] === 1 && instanceBuffers && lastArrayBuffer) {
        instanceBuffers.add(lastArrayBuffer);
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapBufferData(orig) {
    return function () {
      c.bufferDataCalls += 1;
      if (instanceBuffers && lastArrayBuffer && instanceBuffers.has(lastArrayBuffer)) {
        c.instanceBufferUploads += 1;
      }
      return orig.apply(this, arguments);
    };
  }
  function wrapBufferSubData(orig) {
    return function () {
      c.bufferSubDataCalls += 1;
      if (instanceBuffers && lastArrayBuffer && instanceBuffers.has(lastArrayBuffer)) {
        c.instanceBufferUploads += 1;
      }
      return orig.apply(this, arguments);
    };
  }

  var FACTORIES = {
    drawArrays: wrapDrawArrays,
    drawElements: wrapDrawElements,
    drawArraysInstanced: wrapDrawArraysInstanced,
    drawElementsInstanced: wrapDrawElementsInstanced,
    drawArraysInstancedBaseInstance: wrapDrawArraysInstancedBaseInstance,
    drawElementsInstancedBaseInstance: wrapDrawElementsInstancedBaseInstance,
    useProgram: wrapUseProgram,
    bindFramebuffer: wrapBindFramebuffer,
    uniformBlockBinding: wrapUniformBlockBinding,
    texImage2D: wrapTexImage2D,
    texSubImage2D: wrapTexSubImage2D,
    blitFramebuffer: wrapBlitFramebuffer,
    readPixels: wrapReadPixels,
    bindBuffer: wrapBindBuffer,
    vertexAttribDivisor: wrapVertexAttribDivisor,
    vertexAttribPointer: wrapVertexAttribPointer,
    bufferData: wrapBufferData,
    bufferSubData: wrapBufferSubData,
  };

  function listMethodNames(target) {
    var names = [];
    var seen = {};
    var i;
    for (var k in FACTORIES) {
      if (Object.prototype.hasOwnProperty.call(FACTORIES, k)) {
        try {
          if (typeof target[k] === 'function') {
            names.push(k);
            seen[k] = true;
          }
        } catch (e) {}
      }
    }
    for (i = 0; i < UNIFORM_METHODS.length; i += 1) {
      var un = UNIFORM_METHODS[i];
      if (!seen[un]) {
        try {
          if (typeof target[un] === 'function') {
            names.push(un);
            seen[un] = true;
          }
        } catch (e) {}
      }
    }
    // Discover host-specific uniform* methods on prototype chain.
    var p = target;
    for (var depth = 0; p && depth < 6; depth += 1) {
      var own;
      try { own = Object.getOwnPropertyNames(p); } catch (e) { own = []; }
      for (i = 0; i < own.length; i += 1) {
        var nm = own[i];
        if (!seen[nm] && nm.length > 7 && nm.slice(0, 7) === 'uniform') {
          try {
            if (typeof target[nm] === 'function') {
              names.push(nm);
              seen[nm] = true;
            }
          } catch (e) {}
        }
      }
      p = Object.getPrototypeOf(p);
    }
    return names;
  }

  function factoryFor(name) {
    if (name === 'uniformBlockBinding') return wrapUniformBlockBinding;
    if (FACTORIES[name]) return FACTORIES[name];
    if (name.slice(0, 7) === 'uniform') return wrapUniform;
    return null;
  }

  function defineMethod(target, name, value, enumerable) {
    try {
      Object.defineProperty(target, name, {
        value: value,
        writable: true,
        configurable: true,
        enumerable: enumerable === true,
      });
      if (target[name] === value) return true;
    } catch (e) {}
    try {
      target[name] = value;
      return target[name] === value;
    } catch (e2) {
      return false;
    }
  }

  function tagWrapper(fn, orig) {
    try {
      Object.defineProperty(fn, '__auditGlWrapped', { value: true, configurable: true });
      Object.defineProperty(fn, '__auditGlOriginal', { value: orig, configurable: true });
    } catch (e) {}
    return fn;
  }

  function patchPrototypeMethods() {
    if (protoPatched) return protoPatchFailedCount === 0;
    if (!PATCH_PROTOTYPE) return false;
    var Ctor = typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext : g.WebGL2RenderingContext;
    if (!Ctor || !Ctor.prototype) {
      errors.push('WebGL2RenderingContext unavailable for prototype patch');
      protoPatchFailedCount += 1;
      return false;
    }
    var proto = Ctor.prototype;
    var names = listMethodNames(proto);
    var ok = true;
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      var desc = Object.getOwnPropertyDescriptor(proto, name);
      if (!desc) {
        // Method inherited from WebGLRenderingContext.prototype: shadow on WebGL2RenderingContext.prototype.
        desc = { value: proto[name], writable: true, configurable: true, enumerable: true, inherited: true };
      }
      if (!desc || desc.configurable === false || typeof desc.value !== 'function') {
        protoPatchFailedCount += 1;
        ok = false;
        continue;
      }
      var orig = desc.value;
      var factory = factoryFor(name);
      if (!factory) continue;
      var wrapped = tagWrapper(factory(orig), orig);
      var ownDesc = Object.getOwnPropertyDescriptor(proto, name);
      var restoreDesc = ownDesc || { value: orig, writable: true, configurable: true, enumerable: desc.enumerable, wasInherited: true };
      if (defineMethod(proto, name, wrapped, desc.enumerable)) {
        protoOriginals.push({ name: name, restoreDesc: restoreDesc, orig: orig, wrapped: wrapped });
      } else {
        protoPatchFailedCount += 1;
        ok = false;
      }
    }
    protoPatched = protoOriginals.length > 0;
    if (!protoPatched) ok = false;
    return ok && protoPatchFailedCount === 0;
  }

  function restorePrototypeMethods() {
    var Ctor = typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext : g.WebGL2RenderingContext;
    var proto = Ctor && Ctor.prototype ? Ctor.prototype : null;
    var ok = true;
    if (proto) {
      for (var i = protoOriginals.length - 1; i >= 0; i -= 1) {
        var entry = protoOriginals[i];
        try {
          if (entry.restoreDesc && entry.restoreDesc.wasInherited) {
            delete proto[entry.name];
            if (proto[entry.name] !== entry.orig) {
              Object.defineProperty(proto, entry.name, {
                value: entry.orig, writable: true, configurable: true, enumerable: entry.restoreDesc.enumerable !== false,
              });
            }
          } else {
            Object.defineProperty(proto, entry.name, entry.restoreDesc);
          }
          if (proto[entry.name] !== entry.orig) ok = false;
        } catch (e) {
          ok = false;
        }
      }
    } else if (protoOriginals.length > 0) {
      ok = false;
    }
    protoOriginals = [];
    protoPatched = false;
    protoPatchFailedCount = 0;
    return ok;
  }

  function wrapContext(gl, options) {
    var opts = options && typeof options === 'object' ? options : {};
    if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return null;
    if (instanceWrappedContexts && instanceWrappedContexts.has(gl)) return gl;

    var isRealWebGL2 = false;
    try {
      if (typeof WebGL2RenderingContext !== 'undefined' && WebGL2RenderingContext) {
        isRealWebGL2 = gl instanceof WebGL2RenderingContext;
      }
    } catch (e) {}

    var wantsInstance = opts.mode === 'instance';
    // If prototype wrapper is currently active on this prototype, instance wrapping would double-count
    // unless prototype wrappers are temporarily bypassed — so default to prototype mode when protoPatched.
    if (!wantsInstance && protoPatched && isRealWebGL2) {
      contextRecords.set(gl, { gl: gl, mode: 'prototype', applied: [], protoSnapshot: null });
      if (wrappedContexts) wrappedContexts.add(gl);
      protoContextList.push(gl);
      contextsWrapped += 1;
      return gl;
    }
    // For explicit instance wrap on a real WebGL2 context while prototype is wrapped, callers should unwrap()
    // prototype first (our runner does); guard against double counting by refusing instance wrap when
    // prototype wrappers are still active on this context's prototype chain.
    if (protoPatched && isRealWebGL2 && !opts.allowStacking) {
      return gl;
    }

    var names = listMethodNames(gl);
    var applied = [];
    for (var i = 0; i < names.length; i += 1) {
      var name = names[i];
      var orig = gl[name];
      if (typeof orig !== 'function') continue;
      if (orig.__auditGlWrapped) continue; // never double-wrap the same function
      var factory = factoryFor(name);
      if (!factory) continue;
      var wrapped = tagWrapper(factory(orig), orig);
      var ownDesc = Object.getOwnPropertyDescriptor(gl, name) || null;
      if (defineMethod(gl, name, wrapped, ownDesc ? ownDesc.enumerable : false) && gl[name] === wrapped) {
        applied.push({ name: name, orig: orig, wrapped: wrapped, ownDesc: ownDesc });
      } else {
        recordError(new Error('wrapContext: failed to define ' + name));
      }
    }
    contextRecords.set(gl, { gl: gl, mode: 'instance', applied: applied, protoSnapshot: null });
    if (instanceWrappedContexts) instanceWrappedContexts.add(gl);
    if (wrappedContexts) wrappedContexts.add(gl);
    contextsWrapped += 1;
    return gl;
  }

  function unwrapContext(gl, options) {
    var opts = options && typeof options === 'object' ? options : {};
    if (!gl) return false;
    var rec = contextRecords ? contextRecords.get(gl) : null;
    if (!rec) return false;
    var ok = true;
    if (rec.mode === 'instance') {
      for (var i = rec.applied.length - 1; i >= 0; i -= 1) {
        var a = rec.applied[i];
        try {
          if (a.ownDesc) {
            Object.defineProperty(gl, a.name, a.ownDesc);
          } else {
            delete gl[a.name];
            if (gl[a.name] !== a.orig) {
              Object.defineProperty(gl, a.name, {
                value: a.orig, writable: true, configurable: true, enumerable: false,
              });
            }
          }
          if (gl[a.name] !== a.orig) ok = false;
        } catch (e) {
          ok = false;
        }
      }
      if (instanceWrappedContexts) instanceWrappedContexts.delete(gl);
    } else if (rec.mode === 'prototype' && protoPatched && opts.restoreSharedPrototype !== false) {
      if (!restorePrototypeMethods()) ok = false;
    }
    if (contextRecords) contextRecords.delete(gl);
    if (wrappedContexts) wrappedContexts.delete(gl);
    return ok;
  }

  function patchGetContextFn() {
    if (getContextPatched || !PATCH_GET_CONTEXT) return false;
    var CanvasProto = g.HTMLCanvasElement ? g.HTMLCanvasElement.prototype : null;
    if (!CanvasProto || typeof CanvasProto.getContext !== 'function') return false;
    getContextOriginalDesc = Object.getOwnPropertyDescriptor(CanvasProto, 'getContext');
    var origGetContext = getContextOriginalDesc.value;
    var patched = function (type) {
      var ctx = origGetContext.apply(this, arguments);
      if (ctx && (type === 'webgl2' || type === 'webgl' || type === 'experimental-webgl')) {
        if (!protoPatched) wrapContext(ctx);
        else if (contextsWrapped === 0 || !wrappedContexts || !wrappedContexts.has(ctx)) {
          // Keep weak bookkeeping only for prototype-wrapped contexts (no extra own methods).
          if (!contextRecords.has(ctx)) {
            contextRecords.set(ctx, { gl: ctx, mode: 'prototype', applied: [], protoSnapshot: null });
            wrappedContexts.add(ctx);
            protoContextList.push(ctx);
            contextsWrapped += 1;
          }
        }
      }
      return ctx;
    };
    if (defineMethod(CanvasProto, 'getContext', patched, getContextOriginalDesc.enumerable)) {
      getContextPatched = true;
      return true;
    }
    return false;
  }

  function restoreGetContext() {
    if (!getContextPatched) return true;
    var CanvasProto = g.HTMLCanvasElement ? g.HTMLCanvasElement.prototype : null;
    if (!CanvasProto || !getContextOriginalDesc) return false;
    try {
      Object.defineProperty(CanvasProto, 'getContext', getContextOriginalDesc);
      if (CanvasProto.getContext === getContextOriginalDesc.value) {
        getContextPatched = false;
        return true;
      }
    } catch (e) {}
    return false;
  }

  function verifyUnwrapped(gl) {
    var target = gl || null;
    // Drain any pre-existing GL error flag left by caller code only if it is not from our checks:
    // We do NOT clear errors silently for functional verdict; callers that just rendered with
    // intentional test states can drain once before calling verifyUnwrapped. Check getError AFTER getParameter.
    var checks = {
      prototypeRestored: !protoPatched && protoOriginals.length === 0,
      getContextRestored: !getContextPatched,
      instanceofWebGL2: true,
      constructorIntact: true,
      prototypeChainIntact: true,
      methodReferencesRestored: true,
      functionalOk: false,
    };
    if (target) {
      try {
        if (typeof WebGL2RenderingContext !== 'undefined' && WebGL2RenderingContext) {
          var Ctor = WebGL2RenderingContext;
          checks.instanceofWebGL2 = target instanceof Ctor;
          checks.constructorIntact = target.constructor === Ctor;
          var targetProto = Object.getPrototypeOf(target);
          checks.prototypeChainIntact = targetProto === Ctor.prototype || targetProto instanceof Ctor;
        }
        var core = ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced', 'bindFramebuffer', 'useProgram', 'texImage2D', 'readPixels'];
        var proto = Object.getPrototypeOf(target);
        for (var i = 0; i < core.length; i += 1) {
          var m = core[i];
          if (typeof target[m] !== 'function' || (proto[m] && target[m] !== proto[m])) {
            checks.methodReferencesRestored = false;
          }
        }
        var maxTex = typeof target.getParameter === 'function' ? target.getParameter(0x0D33) : 0;
        var errAfter = typeof target.getError === 'function' ? target.getError() : 0;
        checks.maxTextureSize = maxTex;
        checks.glGetError = errAfter;
        checks.functionalOk = maxTex > 0 && errAfter === 0;
      } catch (e) {
        checks.functionalOk = false;
      }
    } else {
      checks.functionalOk = !protoPatched && !getContextPatched;
    }
    var pass = checks.prototypeRestored && checks.getContextRestored
      && checks.instanceofWebGL2 && checks.constructorIntact && checks.prototypeChainIntact
      && checks.methodReferencesRestored && checks.functionalOk;
    return { pass: pass, checks: checks };
  }

  function unwrap(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var targetGl = opts.gl || (options && typeof options.drawArrays === 'function' ? options : null);
    var ok = true;
    if (targetGl) {
      // If context still has instance wrappers from us, remove them first.
      var rec = contextRecords ? contextRecords.get(targetGl) : null;
      if (rec && rec.mode === 'instance') {
        ok = unwrapContext(targetGl, { restoreSharedPrototype: false }) && ok;
      }
      // If targetGl still inherits wrapped prototype methods, restore shared prototype as well.
      if (protoPatched && typeof targetGl.drawArrays === 'function' && targetGl.drawArrays.__auditGlWrapped) {
        ok = restorePrototypeMethods() && ok;
      }
    }
    if (opts.allContexts !== false) {
      ok = restorePrototypeMethods() && ok;
      ok = restoreGetContext() && ok;
      // Drop prototype-mode bookkeeping so subsequent explicit wrapContext() can install instance wrappers.
      for (var pci = 0; pci < protoContextList.length; pci += 1) {
        var pc = protoContextList[pci];
        if (contextRecords) contextRecords.delete(pc);
        if (wrappedContexts) wrappedContexts.delete(pc);
      }
      protoContextList.length = 0;
    }
    var verification = verifyUnwrapped(targetGl || (opts.sampleContext || null));
    return {
      ok: Boolean(ok && verification.pass),
      pass: Boolean(ok && verification.pass),
      verification: verification,
    };
  }

  function snapshotCounters() {
    var out = {};
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      var name = FIELD_NAMES[i];
      out[name] = c[name];
    }
    return out;
  }

  function resetCounters(options) {
    var opts = options && typeof options === 'object' ? options : {};
    for (var i = 0; i < FIELD_NAMES.length; i += 1) c[FIELD_NAMES[i]] = 0;
    lastFboIdFramebuffer = -1;
    lastFboIdDraw = -1;
    lastFboIdRead = -1;
    lastProgramId = -1;
    if (opts.keepScopeState !== true) {
      uiPassDepth = 0;
      buildRunDepth = 0;
      for (var j = 0; j < MAX_PASS_DEPTH; j += 1) {
        scopeKindCode[j] = 0;
        scopeUiBucket[j] = 0;
        scopeIrBucket[j] = 0;
      }
      passEnters = 0;
      passExits = 0;
      passUnderflowCount = 0;
      invalidPassKindCount = 0;
      passOverflowCount = 0;
    }
    return snapshotCounters();
  }

  function isUiPassDepthBalanced() {
    return uiPassDepth === 0
      && buildRunDepth === 0
      && passEnters === passExits
      && passUnderflowCount === 0
      && passOverflowCount === 0;
  }

  function snapshot() {
    var s = snapshotCounters();
    s.uiPassDepth = uiPassDepth;
    s.buildRunDepth = buildRunDepth;
    s.uiPassDepthBalanced = isUiPassDepthBalanced();
    s.passEnters = passEnters;
    s.passExits = passExits;
    s.passUnderflowCount = passUnderflowCount;
    s.invalidPassKindCount = invalidPassKindCount;
    s.passOverflowCount = passOverflowCount;
    s.wrap = status();
    return s;
  }

  function checkCounterIdentities(snap) {
    return {
      totalDraw: snap.allGlDrawCalls === snap.glDrawCallsUi + snap.otherDrawCalls,
      uiSubBuckets: snap.glDrawCallsUi === snap.glDrawCallsDirect + snap.glDrawCallsBuildRun + snap.otherUiBucket,
      irSubBuckets: snap.irGlDrawCallsUi === snap.irGlDrawCallsBatch + snap.irGlDrawCallsSlot
        + snap.irGlDrawCallsBackdrop + snap.irGlDrawCallsText + snap.otherIrPass,
      irWithinUi: snap.irGlDrawCallsUi <= snap.glDrawCallsUi,
      fboBindPartition: snap.fboBindCalls === snap.fboSwitches + snap.redundantFboBinds,
      programSwitchSubset: snap.programSwitches <= snap.useProgramCalls,
      nonNegative: FIELD_NAMES.every(function (k) { return Number.isInteger(snap[k]) && snap[k] >= 0; }),
    };
  }

  function wrapSelfCheck(targetGl) {
    // Strictly read-only on GL state, pixels and counters: only reads references/parameters
    // and performs pure-JS scope enter/exit in try/finally (restored before return).
    var gl = targetGl || null;
    var checks = {};
    var errorsLocal = [];

    checks.prototypeWrapperInstalled = protoPatched && protoPatchFailedCount === 0;
    checks.noProxyUsed = true;
    checks.instanceofWebGL2 = gl ? (typeof WebGL2RenderingContext !== 'undefined' ? gl instanceof WebGL2RenderingContext : true) : true;
    checks.constructorIntact = gl && typeof WebGL2RenderingContext !== 'undefined'
      ? gl.constructor === WebGL2RenderingContext : true;
    checks.prototypeChainIntact = gl && typeof WebGL2RenderingContext !== 'undefined'
      ? Object.getPrototypeOf(gl) === WebGL2RenderingContext.prototype
        || (Object.getPrototypeOf(gl) instanceof WebGL2RenderingContext) : true;

    if (gl) {
      // If prototype is wrapped, gl.drawArrays IS proto's wrapped function (marked).
      checks.drawMethodIsWrapped = Boolean(gl.drawArrays && gl.drawArrays.__auditGlWrapped === true);
    } else {
      var Ctor = typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext : null;
      checks.drawMethodIsWrapped = Boolean(Ctor && Ctor.prototype.drawArrays && Ctor.prototype.drawArrays.__auditGlWrapped === true);
    }

    var before = snapshotCounters();
    checks.counterIdentities = checkCounterIdentities(before);
    checks.allCounterIdentitiesHold = Object.keys(checks.counterIdentities).every(function (k) { return checks.counterIdentities[k]; });

    var depthBefore = uiPassDepth;
    var entersBefore = passEnters;
    var exitsBefore = passExits;
    var throwCaught = false;
    try {
      runInUiPass('batch', function () {
        runInUiPass('buildRun', function () {
          throw { __auditSelfCheckSentinel: true };
        });
      });
    } catch (err) {
      throwCaught = Boolean(err && err.__auditSelfCheckSentinel === true);
    }
    var after = snapshotCounters();
    checks.scopeExceptionSafe = throwCaught && uiPassDepth === depthBefore
      && passEnters === entersBefore + 2 && passExits === exitsBefore + 2;
    var countersUnchanged = true;
    for (var i = 0; i < FIELD_NAMES.length; i += 1) {
      if (before[FIELD_NAMES[i]] !== after[FIELD_NAMES[i]]) countersUnchanged = false;
    }
    checks.selfCheckLeftCountersUnchanged = countersUnchanged;
    checks.uiPassDepthBalanced = isUiPassDepthBalanced() || uiPassDepth === depthBefore;
    if (uiPassDepth !== 0) errorsLocal.push('uiPassDepth is non-zero at self-check: ' + uiPassDepth);
    checks.uiPassDepthZero = uiPassDepth === 0;

    var pass = true;
    for (var ck in checks) {
      if (Object.prototype.hasOwnProperty.call(checks, ck) && ck !== 'counterIdentities' && checks[ck] !== true) {
        pass = false;
      }
    }
    pass = pass && errorsLocal.length === 0;

    return {
      pass: pass,
      readOnly: true,
      glStateTouched: false,
      uiPassDepth: uiPassDepth,
      checks: checks,
      errors: errorsLocal,
    };
  }

  function markInstanceBuffer(buf) {
    if (buf && instanceBuffers) instanceBuffers.add(buf);
    return true;
  }

  function status() {
    return {
      installed: true,
      version: VERSION,
      globalName: GLOBAL_NAME,
      patchPrototype: PATCH_PROTOTYPE,
      patchGetContext: PATCH_GET_CONTEXT,
      autoWrapPrototype: AUTO_WRAP_PROTOTYPE,
      protoPatched: protoPatched,
      protoPatchedMethodCount: protoOriginals.length,
      protoPatchFailedCount: protoPatchFailedCount,
      getContextPatched: getContextPatched,
      contextsWrapped: contextsWrapped,
      proxyUsed: false,
      wrapOk: protoPatchFailedCount === 0 && errors.length === 0,
      errors: errors.slice(),
    };
  }

  var api = {
    __installed: true,
    version: VERSION,
    fields: FIELD_NAMES.slice(),
    passKinds: ['batch', 'slot', 'backdrop', 'text', 'direct', 'buildRun'],
    beginUiPass: beginUiPass,
    endUiPass: endUiPass,
    runInUiPass: runInUiPass,
    snapshotCounters: snapshotCounters,
    snapshot: snapshot,
    resetCounters: resetCounters,
    getUiPassDepth: function () { return uiPassDepth; },
    isUiPassDepthBalanced: isUiPassDepthBalanced,
    wrapContext: wrapContext,
    unwrapContext: unwrapContext,
    unwrap: unwrap,
    restoreGetContext: restoreGetContext,
    wrapSelfCheck: wrapSelfCheck,
    verifyUnwrapped: verifyUnwrapped,
    markInstanceBuffer: markInstanceBuffer,
    checkCounterIdentities: checkCounterIdentities,
    status: status,
  };

  try {
    Object.defineProperty(g, GLOBAL_NAME, {
      value: api, writable: true, configurable: true, enumerable: false,
    });
  } catch (e) {
    g[GLOBAL_NAME] = api;
  }

  if (AUTO_WRAP_PROTOTYPE) patchPrototypeMethods();
  if (PATCH_GET_CONTEXT) patchGetContextFn();
})();`;
}
