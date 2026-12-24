import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  buildAuditGlCounterInitScript,
  AUDIT_GL_COUNTER_VERSION,
  AUDIT_GL_GATE_GLOBAL,
  GL_COUNTER_FIELDS,
  UI_PASS_KINDS,
  normalizeUiPassKind,
} from '../../tools/gl-gate/gl-counter-init.mjs';

function createFakeWebGL2Env() {
  const log = [];
  const state = {
    drawSerial: 0,
    program: null,
    drawFbo: null,
    readFbo: null,
    arrayBuffer: null,
    errorFlag: 0,
  };

  class FakeWebGL2RenderingContext {
    constructor() {
      this.FRAMEBUFFER = 0x8D40;
      this.DRAW_FRAMEBUFFER = 0x8CA9;
      this.READ_FRAMEBUFFER = 0x8CA8;
      this.ARRAY_BUFFER = 0x8892;
      this.TRIANGLES = 4;
      this.ELEMENT_ARRAY_BUFFER = 0x8893;
      this.MAX_TEXTURE_SIZE = 0x0D33;
    }
  }
  const proto = FakeWebGL2RenderingContext.prototype;
  const natives = {};

  function def(name, fn) {
    natives[name] = fn;
    Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true, enumerable: false });
  }

  def('drawArrays', function drawArrays(mode, first, count) {
    if (state.program === undefined) state.errorFlag = 1282;
    state.drawSerial += 1;
    log.push(['drawArrays', mode, first, count]);
  });
  def('drawElements', function drawElements(mode, count, type, offset) {
    state.drawSerial += 1;
    log.push(['drawElements', mode, count, type, offset]);
  });
  def('drawArraysInstanced', function drawArraysInstanced(mode, first, count, instanceCount) {
    state.drawSerial += 1;
    log.push(['drawArraysInstanced', mode, first, count, instanceCount]);
  });
  def('drawElementsInstanced', function drawElementsInstanced(mode, count, type, offset, instanceCount) {
    state.drawSerial += 1;
    log.push(['drawElementsInstanced', mode, count, type, offset, instanceCount]);
  });
  def('bindFramebuffer', function bindFramebuffer(target, fbo) {
    log.push(['bindFramebuffer', target, fbo ? fbo.tag : null]);
    if (target === 0x8D40) { state.drawFbo = fbo || null; state.readFbo = fbo || null; }
    else if (target === 0x8CA9) { state.drawFbo = fbo || null; }
    else if (target === 0x8CA8) { state.readFbo = fbo || null; }
  });
  def('useProgram', function useProgram(p) {
    state.program = p || null;
    log.push(['useProgram', p ? p.tag : null]);
  });
  for (const u of [
    'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f',
    'uniform1i', 'uniform2i', 'uniform3i', 'uniform4i',
    'uniform1fv', 'uniform4fv', 'uniformMatrix4fv', 'uniformMatrix3x4fv',
  ]) {
    def(u, function () { log.push([u]); });
  }
  def('uniformBlockBinding', function uniformBlockBinding() { log.push(['uniformBlockBinding']); });
  def('bindBuffer', function bindBuffer(target, buf) {
    if (target === 0x8892) state.arrayBuffer = buf || null;
    log.push(['bindBuffer']);
  });
  def('vertexAttribDivisor', function vertexAttribDivisor(loc, div) { log.push(['vertexAttribDivisor', loc, div]); });
  def('vertexAttribPointer', function vertexAttribPointer() { log.push(['vertexAttribPointer']); });
  def('bufferData', function bufferData() { log.push(['bufferData']); });
  def('bufferSubData', function bufferSubData() { log.push(['bufferSubData']); });
  def('texImage2D', function texImage2D() { log.push(['texImage2D']); });
  def('texSubImage2D', function texSubImage2D() { log.push(['texSubImage2D']); });
  def('blitFramebuffer', function blitFramebuffer() { log.push(['blitFramebuffer']); });
  def('readPixels', function readPixels(x, y, w, h, fmt, type, out) {
    if (out && out.fill) out.fill(77);
    log.push(['readPixels']);
  });
  def('getParameter', function getParameter(p) {
    if (p === 0x0D33) return 8192;
    if (p === 0x8CA6) return state.drawFbo;
    if (p === 0x8CAA) return state.readFbo; // read framebuffer binding
    if (p === 0x8B8D) return state.program;
    return 0;
  });
  def('getError', function getError() {
    const e = state.errorFlag;
    state.errorFlag = 0;
    return e;
  });

  class FakeHTMLCanvasElement {
    constructor() { this.ctx = null; }
    getContext(type) {
      if (type !== 'webgl2') return null;
      if (!this.ctx) this.ctx = new FakeWebGL2RenderingContext();
      return this.ctx;
    }
  }
  const nativeGetContext = FakeHTMLCanvasElement.prototype.getContext;

  return {
    FakeWebGL2RenderingContext,
    FakeHTMLCanvasElement,
    proto,
    natives,
    nativeGetContext,
    state,
    log,
    makeSandbox() {
      return {
        WebGL2RenderingContext: FakeWebGL2RenderingContext,
        HTMLCanvasElement: FakeHTMLCanvasElement,
        Uint8Array,
        Float32Array,
        WeakMap,
        WeakSet,
      };
    },
  };
}

function runInitInVm(env, options) {
  const script = buildAuditGlCounterInitScript(options);
  const sandbox = env.makeSandbox();
  vm.runInNewContext(script, sandbox);
  return { api: sandbox[AUDIT_GL_GATE_GLOBAL], script, sandbox };
}

test('buildAuditGlCounterInitScript is a pure deterministic string generator with locked defaults', () => {
  const s1 = buildAuditGlCounterInitScript();
  const s2 = buildAuditGlCounterInitScript();
  assert.equal(typeof s1, 'string');
  assert.equal(s1, s2, 'same options must produce identical string');
  assert.ok(s1.length > 10000);

  // Never construct or wrap with Proxy.
  assert.equal(/\bnew\s+Proxy\s*\(|\bProxy\s*\(/.test(s1), false);
  // Hot path never touches performance.now / Date.now / Error.stack / console / string concatenation of tags.
  assert.equal(s1.includes('performance.now'), false);
  assert.equal(s1.includes('Date.now'), false);
  assert.equal(s1.includes('Error.stack'), false);
  assert.equal(s1.includes('console.'), false);
  assert.equal(s1.includes('node:'), false);

  assert.equal(AUDIT_GL_COUNTER_VERSION, 1);
  assert.deepEqual(UI_PASS_KINDS, ['batch', 'slot', 'backdrop', 'text', 'direct', 'buildRun']);
  assert.equal(normalizeUiPassKind('batch'), 'batch');
  assert.equal(normalizeUiPassKind('build-run'), 'buildRun');
  assert.equal(normalizeUiPassKind('otherIr'), 'otherIr');
  assert.equal(normalizeUiPassKind('three'), null);
  for (const field of [
    'glDrawCallsUi', 'glDrawCallsDirect', 'glDrawCallsBuildRun', 'otherUiBucket',
    'irGlDrawCallsBatch', 'irGlDrawCallsSlot', 'irGlDrawCallsBackdrop', 'irGlDrawCallsText', 'otherIrPass', 'irGlDrawCallsUi',
    'otherDrawCalls', 'allGlDrawCalls', 'fboBindCalls', 'fboSwitches', 'redundantFboBinds',
    'programSwitches', 'useProgramCalls', 'uniformCalls', 'instancesDrawnTotal',
    'instanceBufferUploads', 'texUploadCalls', 'texUploadPixels', 'resolveBlitCalls', 'readPixelsCalls',
  ]) {
    assert.ok(GL_COUNTER_FIELDS.includes(field), `GL_COUNTER_FIELDS missing ${field}`);
  }
});

test('counter fields and draw attribution (drawArrays/drawElements/instanced, Three external vs IR passes)', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  assert.ok(api && api.__installed);
  assert.equal(api.status().wrapOk, true);
  assert.equal(api.status().proxyUsed, false);
  assert.equal(api.status().protoPatchFailedCount, 0);

  const gl = new env.FakeHTMLCanvasElement().getContext('webgl2');
  assert.ok(gl instanceof env.FakeWebGL2RenderingContext);
  assert.equal(Object.getPrototypeOf(gl), env.FakeWebGL2RenderingContext.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(gl, 'drawArrays'), false, 'prototype mode adds no own properties to context');

  // Three-style external draws at uiPassDepth === 0 across all 4 draw entry points.
  gl.drawArrays(4, 0, 3);
  gl.drawElements(4, 6, 0x1403, 0);
  gl.drawArraysInstanced(4, 0, 3, 100); // Three instanced external: must go to otherDrawCalls, NOT instancesDrawnTotal? see below
  gl.drawElementsInstanced(4, 6, 0x1403, 0, 50);

  // IR passes: batch (instanced), slot (non-instanced), backdrop, text
  api.beginUiPass('batch');
  gl.drawArraysInstanced(4, 0, 3, 16);
  gl.drawElementsInstanced(4, 6, 0x1403, 0, 4);
  api.endUiPass();

  api.runInUiPass('slot', () => {
    gl.drawArrays(4, 0, 3);
  });
  api.runInUiPass('backdrop', () => {
    gl.drawElements(4, 6, 0x1403, 0);
  });
  api.beginUiPass('text');
  try {
    gl.drawArrays(4, 0, 3);
  } finally {
    api.endUiPass();
  }

  const s = api.snapshotCounters();
  assert.equal(s.otherDrawCalls, 4);
  assert.equal(s.glDrawCallsUi, 5);
  assert.equal(s.allGlDrawCalls, 9);
  assert.equal(s.irGlDrawCallsBatch, 2);
  assert.equal(s.irGlDrawCallsSlot, 1);
  assert.equal(s.irGlDrawCallsBackdrop, 1);
  assert.equal(s.irGlDrawCallsText, 1);
  assert.equal(s.irGlDrawCallsBatch + s.irGlDrawCallsSlot + s.irGlDrawCallsBackdrop + s.irGlDrawCallsText + s.otherIrPass, s.irGlDrawCallsUi);
  assert.equal(s.irGlDrawCallsUi, 5);
  assert.equal(s.glDrawCallsUi, s.glDrawCallsDirect + s.glDrawCallsBuildRun + s.otherUiBucket);
  // instanceDrawCalls counts all instanced draw calls globally (4 external? 2 external + 2 IR = 4); instancesDrawnTotal sums instanceCount for all instanced draws.
  assert.equal(s.instanceDrawCalls, 4);
  assert.equal(s.instancesDrawnTotal, 100 + 50 + 16 + 4);
  assert.equal(api.getUiPassDepth(), 0);
  assert.equal(api.isUiPassDepthBalanced(), true);
});

test('FBO tracking distinguishes FRAMEBUFFER / DRAW_FRAMEBUFFER / READ_FRAMEBUFFER via WeakMap handle IDs', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.wrapContext(gl, { mode: 'instance' });

  const fboA = { id: 'A' };
  const fboB = { id: 'B' };
  api.resetCounters();

  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA); // switch 1 (FRAMEBUFFER, DRAW, READ all A)
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA); // redundant 1
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fboB); // switch 2 (DRAW changes A->B; FRAMEBUFFER binding concept untouched)
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fboB); // redundant 2 (DRAW already B)
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fboA); // redundant 3 (READ already A)
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fboB); // switch 3 (READ changes A->B)
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fboA); // switch 4 (READ changes B->A)
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fboA); // switch 5 (DRAW changes B->A)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); // switch 6 (all three -> null, real change)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null); // redundant 4 (already null)

  const s = api.snapshotCounters();
  assert.equal(s.fboBindCalls, 10);
  assert.equal(s.fboSwitches, 6);
  assert.equal(s.redundantFboBinds, 4);
  assert.equal(s.fboBindCalls, s.fboSwitches + s.redundantFboBinds);

  assert.equal(s.fboBindCallsFramebuffer, 4); // A, A(redundant), null, null(redundant) -> calls=4? count: calls 1,2,9,10 = 4
  assert.equal(s.fboBindCallsDrawFramebuffer, 3); // calls 3,4,8 = 3
  assert.equal(s.fboBindCallsReadFramebuffer, 3); // calls 5,6,7 = 3
  assert.equal(s.fboBindCallsFramebuffer + s.fboBindCallsDrawFramebuffer + s.fboBindCallsReadFramebuffer, s.fboBindCalls);
  assert.equal(s.fboSwitchesFramebuffer, 2);
  assert.equal(s.fboSwitchesDrawFramebuffer, 2);
  assert.equal(s.fboSwitchesReadFramebuffer, 2);
});

test('program switches vs useProgram calls, uniform* family, and WebGL2 uniformBlockBinding', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.wrapContext(gl, { mode: 'instance' });

  const p1 = { tag: 'p1' };
  const p2 = { tag: 'p2' };
  api.resetCounters();
  gl.useProgram(p1);
  gl.useProgram(p1);
  gl.useProgram(p2);
  gl.useProgram(p1);
  gl.useProgram(null);
  gl.useProgram(null);
  gl.useProgram(p1);

  gl.uniform1f(0, 1);
  gl.uniform2f(0, 1, 2);
  gl.uniform3i(0, 1, 2, 3);
  gl.uniform4fv(0, new Float32Array(4));
  gl.uniformMatrix3x4fv(0, false, new Float32Array(12)); // WebGL2-specific uniform discovered on prototype
  gl.uniformBlockBinding(p1, 0, 0);

  const s = api.snapshotCounters();
  assert.equal(s.useProgramCalls, 7);
  assert.equal(s.programSwitches, 5); // p1, p2, p1, null, p1
  assert.equal(s.uniformCalls, 6);
  assert.equal(s.uniformBlockCalls, 1);
});

test('uiPassDepth stack conserves nesting under exceptions, buildRun mutual-exclusion and underflow guards', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.wrapContext(gl, { mode: 'instance' });

  api.resetCounters();
  let caught = null;
  assert.throws(() => {
    api.beginUiPass('direct');
    try {
      api.beginUiPass('buildRun');
      try {
        api.runInUiPass('batch', () => {
          gl.drawArrays(4, 0, 3); // inside buildRun -> BuildRun sub-bucket
          gl.drawArraysInstanced(4, 0, 3, 3); // inside buildRun -> BuildRun sub-bucket + IR batch
        });
      } finally {
        // inner runInUiPass already restored its own scope
        api.endUiPass(); // exits buildRun
      }
      gl.drawArrays(4, 0, 3); // inside outer direct -> Direct
      throw new Error('boom');
    } finally {
      api.endUiPass(); // exits direct
    }
  }, /boom/);

  assert.equal(caught, null);
  const s = api.snapshotCounters();
  assert.equal(api.getUiPassDepth(), 0);
  assert.equal(api.snapshot().uiPassDepthBalanced, true);
  assert.equal(s.glDrawCallsUi, 3);
  assert.equal(s.glDrawCallsBuildRun, 2);
  assert.equal(s.glDrawCallsDirect, 1);
  assert.equal(s.otherUiBucket, 0);
  assert.equal(s.glDrawCallsDirect + s.glDrawCallsBuildRun + s.otherUiBucket, s.glDrawCallsUi);
  assert.equal(s.irGlDrawCallsBatch, 2); // both instanced batch? drawArrays inside batch counted in batch IR bucket
  assert.equal(s.irGlDrawCallsUi, 2);

  // Extra endUiPass never drives depth negative and is flagged unbalanced.
  api.endUiPass();
  assert.equal(api.getUiPassDepth(), 0);
  assert.equal(api.getUiPassDepth() >= 0, true);
  assert.equal(api.isUiPassDepthBalanced(), false);
  assert.equal(api.snapshot().passUnderflowCount, 1);

  // Invalid kind throws without mutating stack.
  assert.throws(() => api.beginUiPass('three-external'), (err) => err && err.name === 'TypeError');
  assert.equal(api.getUiPassDepth(), 0);
});

test('instanceBufferUploads, texUploadCalls/texUploadPixels, resolveBlitCalls, readPixelsCalls', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.wrapContext(gl, { mode: 'instance' });
  api.resetCounters();

  const ibo = { tag: 'instance-vbo' };
  const plainVbo = { tag: 'vertex-vbo' };

  gl.bindBuffer(gl.ARRAY_BUFFER, ibo);
  gl.vertexAttribDivisor(2, 1);
  gl.vertexAttribPointer(2, 4, 0x1406, false, 16, 0);
  gl.bufferData(gl.ARRAY_BUFFER, 4096, 0x88E4);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(8));
  gl.bufferSubData(gl.ARRAY_BUFFER, 32, new Float32Array(8));

  // Non-instance VBO uploads must NOT increment instanceBufferUploads.
  gl.bindBuffer(gl.ARRAY_BUFFER, plainVbo);
  gl.bufferData(gl.ARRAY_BUFFER, 1024, 0x88E4);

  gl.texImage2D(0x0DE1, 0, 0x8058, 128, 64, 0, 0x1908, 0x1401, new Uint8Array(128 * 64 * 4));
  gl.texImage2D(0x0DE1, 0, 0x8058, 32, 32, 0, 0x1908, 0x1401, new Uint8Array(32 * 32 * 4));
  gl.texSubImage2D(0x0DE1, 0, 0, 0, 16, 16, 0x1908, 0x1401, new Uint8Array(16 * 16 * 4));
  // DOM-source overload (no numeric width/height at index 3,4) -> counted in texUploadCalls, pixels 0
  gl.texImage2D(0x0DE1, 0, 0x8058, 0x1908, 0x1401, { tag: 'fake-canvas' });

  gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, 0x4000, 0x2601);
  gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, 0x4000, 0x2601);
  const px = new Uint8Array(16);
  gl.readPixels(0, 0, 2, 2, 0x1908, 0x1401, px);

  const s = api.snapshotCounters();
  assert.equal(s.instanceBufferUploads, 3);
  assert.equal(s.bufferDataCalls, 2);
  assert.equal(s.bufferSubDataCalls, 2);
  assert.equal(s.texUploadCalls, 4);
  assert.equal(s.texImage2DCalls, 3);
  assert.equal(s.texSubImage2DCalls, 1);
  assert.equal(s.texUploadPixels, 128 * 64 + 32 * 32 + 16 * 16);
  assert.equal(s.resolveBlitCalls, 2);
  assert.equal(s.readPixelsCalls, 1);
  assert.equal(px[0], 77, 'readPixels delegation still fills caller buffer');
});

test('wrapSelfCheck is strictly read-only on counters, GL state and pixels', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const canvas = new env.FakeHTMLCanvasElement();
  const gl = canvas.getContext('webgl2');

  api.beginUiPass('batch');
  gl.drawArrays(4, 0, 3);
  // Leave scope open temporarily to confirm wrapSelfCheck reports honestly
  const before = api.snapshotCounters();
  const logBefore = env.log.length;
  const scOpen = api.wrapSelfCheck(gl);
  assert.equal(JSON.stringify(before), JSON.stringify(api.snapshotCounters()));
  assert.equal(env.log.length, logBefore, 'wrapSelfCheck must issue zero GL calls');
  api.endUiPass();

  api.resetCounters();
  api.runInUiPass('batch', () => gl.drawArraysInstanced(4, 0, 3, 5));
  const cleanBefore = api.snapshotCounters();
  const sc = api.wrapSelfCheck(gl);
  assert.equal(sc.pass, true, JSON.stringify(sc));
  assert.equal(sc.readOnly, true);
  assert.equal(sc.glStateTouched, false);
  assert.equal(sc.uiPassDepth, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(api.snapshotCounters())), JSON.parse(JSON.stringify(cleanBefore)));

  // Invalid unsupported scope kind in wrapSelfCheck does not corrupt stack (only internal valid kinds used).
  assert.throws(() => api.runInUiPass('bad-kind', () => {}), (err) => err && err.name === 'TypeError');
  assert.equal(api.getUiPassDepth(), 0);
});

test('wrapContext is idempotent (never double-counts) and unwrap restores exact method identities & instanceof', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeHTMLCanvasElement().getContext('webgl2');

  const protoWrappedDraw = gl.drawArrays;
  assert.notEqual(protoWrappedDraw, env.natives.drawArrays);

  // Calling wrapContext again on an already wrapped context must not double count.
  api.wrapContext(gl);
  api.wrapContext(gl);
  api.resetCounters();
  api.runInUiPass('batch', () => gl.drawArraysInstanced(4, 0, 3, 7));
  assert.equal(api.snapshotCounters().glDrawCallsUi, 1);
  assert.equal(api.snapshotCounters().allGlDrawCalls, 1);

  const un = api.unwrap();
  assert.equal(un.ok, true);
  assert.equal(un.pass, true);
  assert.equal(gl.drawArrays, env.natives.drawArrays);
  assert.equal(gl.drawArraysInstanced, env.natives.drawArraysInstanced);
  assert.equal(gl.bindFramebuffer, env.natives.bindFramebuffer);
  assert.equal(gl.useProgram, env.natives.useProgram);
  assert.equal(gl.uniform1f, env.natives.uniform1f);
  assert.equal(gl.texImage2D, env.natives.texImage2D);
  assert.equal(gl.readPixels, env.natives.readPixels);
  assert.equal(env.FakeHTMLCanvasElement.prototype.getContext, env.nativeGetContext);
  assert.ok(gl instanceof env.FakeWebGL2RenderingContext);
  assert.equal(gl.constructor, env.FakeWebGL2RenderingContext);
  assert.equal(Object.getPrototypeOf(gl), env.FakeWebGL2RenderingContext.prototype);

  // After unwrap: drawing works via native functions and counters stay 0.
  api.resetCounters();
  gl.drawArrays(4, 0, 3);
  gl.drawArraysInstanced(4, 0, 3, 4);
  assert.equal(api.snapshotCounters().allGlDrawCalls, 0);
  assert.ok(env.log.some((row) => row[0] === 'drawArraysInstanced' && row[4] === 4));

  // Instance-level wrapContext -> unwrapContext also restores exact original function references.
  api.wrapContext(gl);
  assert.equal(Object.prototype.hasOwnProperty.call(gl, 'drawArrays'), true);
  assert.notEqual(gl.drawArrays, env.natives.drawArrays);
  api.runInUiPass('direct', () => gl.drawArrays(4, 0, 3));
  assert.equal(api.snapshotCounters().glDrawCallsUi, 1);
  assert.equal(api.snapshotCounters().glDrawCallsDirect, 1);
  assert.equal(api.unwrapContext(gl), true);
  assert.equal(Object.prototype.hasOwnProperty.call(gl, 'drawArrays'), false);
  assert.equal(gl.drawArrays, env.natives.drawArrays);
});

test('instance-only mode (patchPrototype:false, autoWrapPrototype:false) wraps context own methods without touching prototype', () => {
  const env = createFakeWebGL2Env();
  const script = buildAuditGlCounterInitScript({
    patchPrototype: false,
    patchGetContext: false,
    autoWrapPrototype: false,
  });
  const sandbox = {
    Uint8Array, Float32Array, WeakMap, WeakSet,
  };
  vm.runInNewContext(script, sandbox);
  const api = sandbox[AUDIT_GL_GATE_GLOBAL];

  // Build a plain mock object inside its own realm.
  const gl = vm.runInNewContext(`({
    FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892, TRIANGLES: 4,
    calls: [],
    drawArrays() { this.calls.push('drawArrays'); return 'ok'; },
    drawArraysInstanced(m, f, c, n) { this.calls.push('inst:' + n); return n; },
    bindFramebuffer() { this.calls.push('fbo'); },
    useProgram() {},
  })`, vm.createContext(sandbox));

  const origDrawArrays = gl.drawArrays;
  const origInst = gl.drawArraysInstanced;
  api.wrapContext(gl);
  assert.notEqual(gl.drawArrays, origDrawArrays);
  assert.equal(Object.getPrototypeOf(gl).drawArrays, undefined, 'object literal own methods replaced in place');
  const res = gl.drawArraysInstanced(4, 0, 3, 9);
  assert.equal(res, 9, 'return value preserved through wrapper');

  api.runInUiPass('batch', () => {
    gl.drawArrays(4, 0, 3);
    gl.drawArraysInstanced(4, 0, 3, 5);
  });
  gl.drawArrays(4, 0, 3); // external
  const s = api.snapshotCounters();
  assert.equal(s.glDrawCallsUi, 2);
  assert.equal(s.otherDrawCalls, 2); // 1 before batch + 1 after batch
  assert.equal(s.irGlDrawCallsBatch, 2);
  assert.equal(s.allGlDrawCalls, 4);
  assert.equal(s.otherDrawCalls + s.glDrawCallsUi, s.allGlDrawCalls);

  assert.equal(api.unwrapContext(gl), true);
  assert.equal(gl.drawArrays, origDrawArrays);
  assert.equal(gl.drawArraysInstanced, origInst);
});
