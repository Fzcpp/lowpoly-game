import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray, approxEqual, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const {
  createLayerCompositor,
  multiplyAffine2D,
  normalizeLayerBlendMode,
  classifyLayerBlendMode,
} = await import(srcModuleUrl('group-layer.mjs'));

function setup(options = {}) {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, ...options });
  return { env, pool, comp };
}

function makeProgram(env) {
  const gl = env.gl;
  const program = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, '#version 300 es\nvoid main(){}\n');
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, '#version 300 es\nprecision highp float;\nout vec4 o;\nvoid main(){o=vec4(1.0);}\n');
  gl.compileShader(fs);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  assert.equal(gl.getProgramParameter(program, gl.LINK_STATUS), true);
  return program;
}

function makeTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, tex);
  env.gl.texStorage2D(env.gl.TEXTURE_2D, 1, env.gl.RGBA8, width, height);
  env.gl.bindTexture(env.gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(env.gl.DRAW_FRAMEBUFFER, env.gl.COLOR_ATTACHMENT0, env.gl.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function pageToWindow(env, viewport, pageX, pageY, frameW, frameH) {
  const ndcX = (pageX / frameW) * 2 - 1;
  const ndcY = 1 - (pageY / frameH) * 2;
  return [
    viewport[0] + ((ndcX + 1) / 2) * viewport[2],
    viewport[1] + ((ndcY + 1) / 2) * viewport[3],
  ];
}

test('group-layer: beginGroup shifts layer viewport so page coordinates land in the layer FBO; endGroup composites premult-over and restores caller state', () => {
  const { env, pool, comp } = setup();
  const callerProgram = makeProgram(env);
  const callerTex = env.createTexture();
  const callerVao = env.gl.createVertexArray();
  env.gl.useProgram(callerProgram);
  env.gl.bindVertexArray(callerVao);
  env.gl.activeTexture(env.gl.TEXTURE0);
  env.gl.bindTexture(env.gl.TEXTURE_2D, callerTex);
  env.gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
  env.gl.clearColor(0.2, 0.3, 0.4, 1);
  env.gl.enable(env.gl.SCISSOR_TEST);
  env.gl.enable(env.gl.STENCIL_TEST);
  env.gl.enable(env.gl.DEPTH_TEST);
  env.clearCalls();

  assert.equal(comp.getStackDepth(), 0);
  const h = comp.beginGroup({ opacity: 0.5, bounds: { x: 10, y: 20, width: 100, height: 60 } });
  assert.equal(comp.getStackDepth(), 1);
  assert.equal(pool.getStats().inUse, 1);
  assert.equal(env.state.framebuffers.draw, h.framebuffer);
  assert.deepEqual(env.state.viewport, [-10, -720, 1280, 800], '_layerShift viewport keeps page coordinates for shaders');
  assert.deepEqual(h.layerViewport, [-10, -720, 1280, 800]);
  assert.deepEqual(env.state.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'AIR premultiplied group accumulation');
  const clearRecord = env.state.clearHistory[env.state.clearHistory.length - 1];
  assert.equal(clearRecord.framebuffer, h.framebuffer);
  assert.equal(clearRecord.mask & GL.COLOR_BUFFER_BIT, GL.COLOR_BUFFER_BIT);
  assert.equal(clearRecord.mask & GL.STENCIL_BUFFER_BIT, GL.STENCIL_BUFFER_BIT);
  assert.deepEqual(clearRecord.clearColor, [0, 0, 0, 0]);
  assert.equal(clearRecord.scissorTest, false);

  // Page coordinates inside the bounds must land inside the layer FBO after the viewport shift.
  const topLeft = pageToWindow(env, env.state.viewport, 10, 20, 1280, 800);
  const bottomRight = pageToWindow(env, env.state.viewport, 110, 80, 1280, 800);
  approxArray(topLeft, [0, 60], 1e-9, 'page top-left -> layer (0, height)');
  approxArray(bottomRight, [100, 0], 1e-9, 'page bottom-right -> layer (width, 0)');

  env.clearCalls();
  const params = comp.endGroup(h);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, null, 'restored to caller framebuffer');
  assert.deepEqual(env.state.viewport, [0, 0, 1280, 800], 'restored to caller viewport');
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA], 'caller blend restored, no SRC_ALPHA alpha regression');
  assert.deepEqual(env.state.clearColor, [0.2, 0.3, 0.4, 1], 'caller clearColor restored');
  assert.equal(env.state.currentProgram, callerProgram, 'caller program restored');
  assert.equal(env.state.boundVao, callerVao, 'caller VAO restored');
  assert.equal(env.state.texturesByUnit.get(env.gl.TEXTURE0), callerTex, 'caller unit0 texture binding restored');
  assert.equal(env.gl.isEnabled(env.gl.SCISSOR_TEST), true);
  assert.equal(env.gl.isEnabled(env.gl.STENCIL_TEST), true);
  assert.equal(env.gl.isEnabled(env.gl.DEPTH_TEST), true);

  assert.equal(env.state.drawHistory.length, 1, 'composite quad drawn');
  const draw = env.state.drawHistory[0];
  assert.ok(draw.program && draw.program.linked, 'default composite path binds a real linked program');
  assert.ok(draw.vao && draw.vao.__mockKind === 'vao', 'default composite path binds a VAO');
  assert.equal(draw.framebuffer, null);
  assert.deepEqual(draw.viewport, [10, 720, 100, 60], 'composite viewport is the rect region in the parent');
  assert.equal(draw.textures.u_texture, h.texture);
  assert.equal(draw.uniforms.u_texture, 0);
  assert.equal(draw.uniforms.u_opacity, 0.5);
  approxArray(draw.uniforms.u_uvRect, [0, 0, 100 / h.width, 60 / h.height], 1e-12, 'u_uvRect uploaded');
  assert.deepEqual(draw.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.equal(draw.scissorTest, false);
  assert.equal(draw.stencilTest, false);
  assert.equal(draw.depthTest, false);

  assert.equal(params.opacity, 0.5);
  assert.equal(params.premultiplied, true);
  assert.deepEqual(params.uvRect, [0, 0, 100 / h.width, 60 / h.height]);
  assert.deepEqual(params.drawViewport, [10, 720, 100, 60]);
  assert.deepEqual(params.layerViewport, [-10, -720, 1280, 800]);
  approxArray(params.matrix, [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(env.errors, []);
});

test('group-layer: nested groups composite back into parent layer viewport with parent-relative draw viewport', () => {
  const { env, pool, comp } = setup();
  const outer = comp.beginGroup({ opacity: 0.8, bounds: [0, 0, 400, 300], matrix: [1, 0, 0, 1, 20, 10] });
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [50, 40, 120, 90], matrix: [2, 0, 0, 2, 5, 6] });
  assert.equal(comp.getStackDepth(), 2);
  assert.equal(outer.parentGroupId, null);
  assert.equal(inner.parentGroupId, outer.groupId);
  assert.deepEqual(inner.matrix, [2, 0, 0, 2, 25, 16], 'child matrix premultiplied by parent matrix');
  assert.equal(inner.parentFramebuffer, outer.framebuffer);
  assert.deepEqual(inner.parentViewport, outer.layerViewport);
  assert.deepEqual(inner.layerViewport, [-50, -670, 1280, 800]);
  assert.deepEqual(env.state.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);

  env.clearCalls();
  comp.endGroup(inner);
  assert.equal(comp.getStackDepth(), 1);
  assert.equal(env.state.framebuffers.draw, outer.framebuffer, 'inner composites into outer layer FBO');
  assert.deepEqual(env.state.viewport, [0, -500, 1280, 800], 'outer layer viewport restored');
  assert.deepEqual(env.state.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'parent layer returns to premult-over interior blend');
  const innerDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(innerDraw.framebuffer, outer.framebuffer);
  // Inner local matrix [2,0,0,2,5,6]: rect [50,40,120,90] -> AABB [105,86,240,180] in page
  // coords, placed into the outer layer (parentOffX=0, parentOffY=300) at viewport [105,34,240,180].
  assert.deepEqual(innerDraw.viewport, [105, 34, 240, 180], 'inner rect placed by its local matrix in the parent layer');
  approxArray(innerDraw.uniforms.u_uvRect, [0, 0, 120 / inner.width, 90 / inner.height], 1e-12);

  comp.endGroup(outer);
  const outerDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  // Outer local translate (20,10): rect [0,0,400,300] -> [20,10,400,300] in base page space.
  assert.deepEqual(outerDraw.viewport, [20, 800 - 10 - 300, 400, 300], 'outer rect placed by its local translate');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, null);
  assert.deepEqual(env.state.viewport, [0, 0, 1280, 800]);
  const s = comp.getStats();
  assert.equal(s.opened, 2);
  assert.equal(s.closed, 2);
  assert.equal(s.compositeDraws, 2);
  assert.equal(s.acquireCount, 2);
  assert.equal(s.releaseCount, 2);
  assert.equal(s.leaked, 0);
  assert.deepEqual(env.errors, []);
});

test('group-layer: three-level nested groups acquire/release symmetrically and leave pool inUse=0', () => {
  const { env, pool, comp } = setup();
  const a = comp.beginGroup({ opacity: 0.9, bounds: [0, 0, 500, 500] });
  const b = comp.beginGroup({ opacity: 0.7, bounds: [20, 20, 300, 300] });
  const c = comp.beginGroup({ opacity: 0.5, bounds: [30, 30, 100, 100] });
  assert.equal(comp.getStackDepth(), 3);
  assert.equal(pool.getStats().inUse, 3);

  comp.endGroup(c);
  comp.endGroup(b);
  comp.endGroup(a);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(comp.getStats().acquireCount, comp.getStats().releaseCount);

  const next = comp.beginGroup({ opacity: 0.25, bounds: [10, 10, 100, 100] });
  assert.equal(next.depth, 1);
  comp.endGroup(next);
  assert.equal(pool.getStats().inUse, 0);
  assert.ok(pool.getStats().reuseCount >= 1, 'sequential groups reuse pooled FBO');
  assert.deepEqual(env.errors, []);
});

test('group-layer: parent framebuffer and viewport restore when groups open inside an existing non-default DRAW target', () => {
  const { env, comp } = setup();
  const hostFb = makeTarget(env, 1280, 800).fb;
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, hostFb);
  env.gl.viewport(0, 0, 1024, 768);

  const outer = comp.beginGroup({ opacity: 0.6, bounds: [100, 100, 200, 150] });
  assert.equal(outer.parentFramebuffer, hostFb);
  assert.deepEqual(outer.parentViewport, [0, 0, 1024, 768]);
  assert.deepEqual(outer.layerViewport, [-100, -518, 1024, 768]);
  comp.endGroup(outer);

  assert.equal(env.state.framebuffers.draw, hostFb);
  assert.equal(env.state.framebuffers.read, null, 'READ_FRAMEBUFFER untouched by group layer compositing');
  assert.deepEqual(env.state.viewport, [0, 0, 1024, 768]);
  assert.deepEqual(env.errors, []);
});

test('group-layer: unpaired endGroup and out-of-order handles throw without popping or leaking FBOs', () => {
  const { env, pool, comp } = setup();
  assert.throws(() => comp.endGroup(), /no open group/i);
  assert.equal(comp.getStackDepth(), 0);

  const outer = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 100, 100] });
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 50, 50] });
  assert.throws(() => comp.endGroup(outer), /mismatch/i);
  assert.equal(comp.getStackDepth(), 2, 'failed endGroup must not mutate stack');
  assert.equal(pool.getStats().inUse, 2);
  assert.throws(() => comp.endGroup({ groupId: 9999 }), /mismatch/i);
  assert.equal(comp.getStackDepth(), 2);

  comp.endGroup(inner);
  assert.throws(() => comp.endGroup(inner), /no open group|mismatch/i);
  comp.endGroup(outer);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('group-layer: endGroup without handle closes top group for implicit-stack callers', () => {
  const { pool, comp } = setup();
  comp.beginGroup({ opacity: 0.4, bounds: [0, 0, 80, 80] });
  comp.beginGroup({ opacity: 0.6, bounds: [5, 5, 40, 40] });
  comp.endGroup();
  assert.equal(comp.getStackDepth(), 1);
  comp.endGroup();
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('group-layer: bounds are clamped to viewport and rounded to integers', () => {
  const { comp } = setup();
  const h = comp.beginGroup({ opacity: 1, bounds: { x: -15.4, y: 10.2, width: 100.7, height: 30.6 } });
  assert.deepEqual([h.rect.x, h.rect.y, h.rect.width, h.rect.height], [0, 10, 86, 31]);
  assert.ok(h.width >= 86 && h.height >= 31);
  comp.endGroup(h);
  assert.equal(comp.getStackDepth(), 0);

  assert.throws(() => comp.beginGroup({ opacity: 1, bounds: [0, 0, 0, 10] }), RangeError);
  assert.throws(() => comp.beginGroup({ opacity: Number.NaN }), RangeError);
  assert.equal(comp.getStackDepth(), 0);
});

test('group-layer: opacity clamps to [0, 1] and opacity 0 skips composite draw without leaking FBO', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 5, bounds: [0, 0, 50, 50] });
  assert.equal(h.opacity, 1);
  comp.endGroup(h);

  const h0 = comp.beginGroup({ opacity: -2, bounds: [0, 0, 50, 50] });
  assert.equal(h0.opacity, 0);
  env.clearCalls();
  const before = env.state.drawHistory.length;
  comp.endGroup(h0);
  assert.equal(env.state.drawHistory.length, before, 'zero opacity emits no composite draw');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('group-layer: blend modes map to fixed-function factors; unsupported CSS blend modes throw structured errors instead of silently degrading', () => {
  const { env, pool, comp } = setup();
  for (const mode of ['multiply', 'screen', 'overlay', 'darken', 'difference', 'luminosity']) {
    assert.equal(normalizeLayerBlendMode(mode), 'unsupported', `${mode} must not silently map to premult-over`);
    const info = classifyLayerBlendMode(mode);
    assert.equal(info.supported, false);
    assert.equal(info.mode, 'unsupported');
    assert.match(info.reason, new RegExp(mode));
  }
  assert.equal(normalizeLayerBlendMode(undefined), 'premult-over');
  assert.equal(normalizeLayerBlendMode('normal'), 'premult-over');
  assert.equal(normalizeLayerBlendMode('plus-lighter'), 'plus-lighter');
  assert.equal(normalizeLayerBlendMode('none'), 'none');
  assert.equal(normalizeLayerBlendMode('straight-alpha'), 'straight-alpha');

  const hostFb = makeTarget(env, 800, 600).fb;
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, hostFb);
  env.gl.viewport(0, 0, 800, 600);
  let err = null;
  try {
    comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'multiply' });
  } catch (e) {
    err = e;
  }
  assert.ok(err, 'multiply blendMode must throw');
  assert.equal(err.code, 'ERR_UNSUPPORTED_BLEND_MODE');
  assert.equal(err.unsupported, true);
  assert.equal(err.blendMode, 'multiply');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0, 'unsupported blend mode must not acquire an FBO');
  assert.equal(env.state.framebuffers.draw, hostFb);
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);

  env.clearCalls();
  env.clearErrors();
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'straight-alpha' });
  env.state.drawHistory.length = 0;
  const params = comp.endGroup(h);
  assert.equal(params.blendMode, 'straight-alpha');
  assert.deepEqual(env.state.drawHistory[0].blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);
  assert.equal(env.state.framebuffers.draw, hostFb);

  const h2 = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'normal' });
  env.state.drawHistory.length = 0;
  const p2 = comp.endGroup(h2);
  assert.equal(p2.blendMode, 'premult-over');
  assert.deepEqual(env.state.drawHistory[0].blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);

  const h3 = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'plus-lighter' });
  env.state.drawHistory.length = 0;
  comp.endGroup(h3);
  assert.deepEqual(env.state.drawHistory[0].blendFunc, [GL.ONE, GL.ONE, GL.ONE, GL.ONE]);

  const h4 = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], blendMode: 'none' });
  env.state.drawHistory.length = 0;
  comp.endGroup(h4);
  assert.equal(env.state.drawHistory[0].blendEnabled, false, 'none disables blending for composite');
  assert.deepEqual(env.errors, []);
});

test('group-layer: premultiplied:false selects straight-alpha interior accumulation while composite stays premult-over', () => {
  const { env, pool, comp } = setup();
  const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 40, 40], premultiplied: false });
  assert.equal(h.premultiplied, false);
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'straight-alpha fragment accumulation');
  env.state.drawHistory.length = 0;
  const params = comp.endGroup(h);
  assert.equal(params.premultiplied, false);
  assert.deepEqual(env.state.drawHistory[0].blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA], 'layer FBO is premultiplied, composite stays premult-over');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('group-layer: caller-supplied options.program receives u_uvRect, u_opacity, u_texture and is restored after endGroup', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const customProgram = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, '#version 300 es\nvoid main(){}\n');
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, '#version 300 es\nprecision highp float;\nin vec2 v_uv;\nuniform sampler2D u_texture;\nuniform float u_opacity;\nuniform vec4 u_uvRect;\nuniform mat3 u_matrix;\nout vec4 o;\nvoid main(){o=texture(u_texture, u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy)) * u_opacity;}\n');
  gl.compileShader(fs);
  gl.attachShader(customProgram, vs);
  gl.attachShader(customProgram, fs);
  gl.linkProgram(customProgram);
  const comp = createLayerCompositor({ gl, fboPool: pool, program: customProgram });
  const h = comp.beginGroup({ opacity: 0.75, bounds: [4, 6, 80, 40] });
  env.state.drawHistory.length = 0;
  comp.endGroup(h);
  const draw = env.state.drawHistory[0];
  assert.equal(draw.program, customProgram, 'custom program used for composite');
  assert.equal(draw.uniforms.u_texture, 0);
  assert.equal(draw.uniforms.u_opacity, 0.75);
  approxArray(draw.uniforms.u_uvRect, [0, 0, 80 / h.width, 40 / h.height], 1e-12);
  approxArray(draw.uniforms.u_matrix, [1, 0, 0, 0, 1, 0, 0, 0, 1], 1e-12);
  assert.equal(gl.getParameter(gl.CURRENT_PROGRAM), null, 'caller program restored');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('group-layer: direct GL composite honors opts.matrix via transformed viewport/AABB and actual u_matrix upload', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const customProgram = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, '#version 300 es\nvoid main(){}\n');
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, '#version 300 es\nprecision highp float;\nin vec2 v_uv;\nuniform sampler2D u_texture;\nuniform float u_opacity;\nuniform vec4 u_uvRect;\nuniform mat3 u_matrix;\nout vec4 o;\nvoid main(){o=texture(u_texture, u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy)) * u_opacity;}\n');
  gl.compileShader(fs);
  gl.attachShader(customProgram, vs);
  gl.attachShader(customProgram, fs);
  gl.linkProgram(customProgram);
  const comp = createLayerCompositor({ gl, fboPool: pool, program: customProgram });

  // Translate (1,0,0,1,20,10): bounds [10,20,100,60] -> placement [30,30,100,60].
  const h = comp.beginGroup({ opacity: 0.75, bounds: [10, 20, 100, 60], matrix: [1, 0, 0, 1, 20, 10] });
  assert.equal(h.opacity, 0.75);
  env.state.drawHistory.length = 0;
  const params = comp.endGroup(h);
  const translateDraw = env.state.drawHistory[0];
  assert.equal(translateDraw.program, customProgram);
  assert.deepEqual(translateDraw.viewport, [30, 800 - 30 - 60, 100, 60], 'translated rect viewport');
  assert.deepEqual(params.drawViewport, [30, 710, 100, 60]);
  assert.deepEqual(params.placementRect, [30, 30, 100, 60]);
  assert.deepEqual(params.rect, [10, 20, 100, 60], 'source rect metadata unchanged');
  approxArray(translateDraw.uniforms.u_matrix, [1, 0, 0, 0, 1, 0, 20, 10, 1], 1e-12, 'u_matrix is the actual translate matrix');
  approxArray(translateDraw.uniforms.u_uvRect, [0, 0, 100 / h.width, 60 / h.height], 1e-12);
  approxArray(params.matrix, [1, 0, 0, 1, 20, 10], 1e-12);

  // Scale (2,0,0,2,4,6): bounds [10,20,100,60] -> corners (10,20)->(24,46), (110,80)->(224,166).
  const h2 = comp.beginGroup({ opacity: 1, bounds: [10, 20, 100, 60], matrix: [2, 0, 0, 2, 4, 6] });
  assert.deepEqual(h2.layerViewport, [-10, -720, 1280, 800], 'layer capture viewport still maps page rect into layer');
  env.state.drawHistory.length = 0;
  const params2 = comp.endGroup(h2);
  const scaleDraw = env.state.drawHistory[0];
  assert.deepEqual(scaleDraw.viewport, [24, 800 - 46 - 120, 200, 120], 'scaled rect AABB viewport');
  assert.deepEqual(params2.drawViewport, [24, 634, 200, 120]);
  assert.deepEqual(params2.placementRect, [24, 46, 200, 120]);
  assert.deepEqual(params2.matrix, [2, 0, 0, 2, 4, 6]);
  approxArray(scaleDraw.uniforms.u_matrix, [2, 0, 0, 0, 2, 0, 4, 6, 1], 1e-12, 'u_matrix is the actual scale+translate matrix');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);

  // Default GROUP_LAYER program (no u_matrix uniform) still draws in the transformed viewport.
  const { env: env2, pool: pool2, comp: comp2 } = setup();
  env2.state.drawHistory.length = 0;
  const h3 = comp2.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60], matrix: [2, 0, 0, 2, 4, 6] });
  const params3 = comp2.endGroup(h3);
  const defaultDraw = env2.state.drawHistory[0];
  assert.deepEqual(defaultDraw.viewport, [24, 634, 200, 120], 'default program draws in transformed rect viewport');
  assert.deepEqual(params3.drawViewport, [24, 634, 200, 120]);
  assert.deepEqual(params3.placementRect, [24, 46, 200, 120]);
  assert.equal(pool2.getStats().inUse, 0);
  assert.deepEqual(env2.errors, []);
});

test('group-layer: renderer.compositeLayer hook is invoked with composed parameters including uvRect and shifted viewports', () => {
  const received = [];
  const renderer = {
    compositeLayer(params) {
      received.push(params);
    },
  };
  const { env, pool, comp } = setup({ renderer });
  const h = comp.beginGroup({ opacity: 0.33, bounds: [10, 10, 64, 32], matrix: [1, 0, 0, 1, 4, 5] });
  env.clearCalls();
  comp.endGroup(h);
  assert.equal(received.length, 1);
  assert.equal(received[0].texture, h.texture);
  assert.equal(received[0].opacity, 0.33);
  assert.deepEqual(received[0].matrix, [1, 0, 0, 1, 4, 5]);
  assert.deepEqual(received[0].uvRect, [0, 0, 64 / h.width, 32 / h.height]);
  assert.deepEqual(received[0].placementRect, [14, 15, 64, 32], 'placement rect reflects matrix translate(4,5)');
  assert.deepEqual(received[0].drawViewport, [14, 800 - 15 - 32, 64, 32], 'draw viewport is the transformed rect');
  assert.deepEqual(received[0].layerViewport, [-10, 10 + 32 - 800, 1280, 800]);
  assert.equal(received[0].premultiplied, true);
  assert.equal(received[0].targetFramebuffer, null);
  assert.equal(env.callsTo('drawArrays').length, 0, 'custom renderer handles draw');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('group-layer: endGroup release and state restore survive renderer hook and draw errors', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const hostFb = makeTarget(env, 800, 600).fb;
  const callerProgram = makeProgram(env);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, hostFb);
  env.gl.viewport(0, 0, 800, 600);
  env.gl.useProgram(callerProgram);
  env.gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);

  const renderer = { compositeLayer() { throw new Error('renderer boom'); } };
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, renderer });
  const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 200, 100] });
  assert.equal(pool.getStats().inUse, 1);
  assert.throws(() => comp.endGroup(h), /renderer boom/);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0, 'FBO released even when renderer.compositeLayer throws');
  assert.equal(comp.getStats().leaked, 0);
  assert.equal(env.state.framebuffers.draw, hostFb);
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
  assert.equal(env.state.currentProgram, callerProgram);
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA]);
  assert.equal(env.state.texturesByUnit.get(env.gl.TEXTURE0), null);
  assert.deepEqual(env.errors, []);

  const comp2 = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const h2 = comp2.beginGroup({ opacity: 0.5, bounds: [10, 10, 200, 100] });
  const originalDraw = env.gl.drawArrays;
  env.gl.drawArrays = function patchedDrawArrays() {
    throw new Error('gl draw boom');
  };
  try {
    assert.throws(() => comp2.endGroup(h2), /gl draw boom/);
  } finally {
    env.gl.drawArrays = originalDraw;
  }
  assert.equal(comp2.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0, 'FBO released even when gl.drawArrays throws');
  assert.equal(env.state.framebuffers.draw, hostFb);
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
  assert.equal(env.state.currentProgram, callerProgram);
  assert.equal(env.state.texturesByUnit.get(env.gl.TEXTURE0), null);
  assert.deepEqual(env.errors, []);

  const renderer3 = { onEndGroup() { throw new Error('end hook boom'); } };
  const comp3 = createLayerCompositor({ gl: env.gl, fboPool: pool, renderer: renderer3 });
  const h3 = comp3.beginGroup({ opacity: 0.5, bounds: [10, 10, 60, 60] });
  assert.throws(() => comp3.endGroup(h3), /end hook boom/);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, hostFb);
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
  assert.deepEqual(env.errors, []);
});

test('group-layer: onBeginGroup throw rolls back stack, FBO and GL state', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const hostFb = makeTarget(env, 800, 600).fb;
  const callerProgram = makeProgram(env);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, hostFb);
  env.gl.viewport(0, 0, 800, 600);
  env.gl.useProgram(callerProgram);
  env.gl.clearColor(0.1, 0.2, 0.3, 1);
  const renderer = { onBeginGroup() { throw new Error('begin boom'); } };
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool, renderer });
  assert.throws(() => comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 200, 100] }), /begin boom/);
  assert.equal(comp.getStackDepth(), 0, 'no orphan group left on stack');
  assert.equal(pool.getStats().inUse, 0, 'FBO released on begin failure');
  assert.equal(comp.getStats().acquireCount, comp.getStats().releaseCount);
  assert.equal(env.state.framebuffers.draw, hostFb);
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
  assert.equal(env.state.currentProgram, callerProgram);
  assert.deepEqual(env.state.clearColor, [0.1, 0.2, 0.3, 1]);
  assert.deepEqual(env.errors, []);
});

test('group-layer: unwind releases every open group and restores parent framebuffer, viewport, blend, program and clearColor', () => {
  const { env, pool, comp } = setup();
  const hostFb = makeTarget(env, 800, 600).fb;
  const callerProgram = makeProgram(env);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, hostFb);
  env.gl.viewport(0, 0, 800, 600);
  env.gl.useProgram(callerProgram);
  env.gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
  env.gl.clearColor(0.25, 0.5, 0.75, 1);

  comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 200, 100] });
  comp.beginGroup({ opacity: 0.5, bounds: [20, 20, 80, 80] });
  assert.equal(pool.getStats().inUse, 2);
  const released = comp.unwind('barrier');
  assert.equal(released.length, 2);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, hostFb, 'root parent framebuffer restored');
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600], 'root base viewport restored');
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA]);
  assert.equal(env.state.currentProgram, callerProgram);
  assert.deepEqual(env.state.clearColor, [0.25, 0.5, 0.75, 1]);
  assert.throws(() => comp.endGroup(), /no open group/i);
  assert.deepEqual(env.errors, []);

  const m = multiplyAffine2D([2, 0, 0, 2, 10, 20], [1, 0, 0, 1, 3, 4]);
  approxArray(m, [2, 0, 0, 2, 16, 28]);
});
