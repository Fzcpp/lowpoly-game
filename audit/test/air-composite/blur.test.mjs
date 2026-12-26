import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxEqual, approxArray, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const blurMod = await import(srcModuleUrl('blur.mjs'));
const {
  buildSeparableKernel,
  buildDualKawasePasses,
  backdropFilterPassPlan,
  runBackdropPass,
  shaderSources,
  computeBackdropComposite,
  MAX_GAUSSIAN_KERNEL_TAPS,
} = blurMod;

function sum(arr) {
  return arr.reduce((acc, v) => acc + v, 0);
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

function makePixelTarget(env, width, height, rgba) {
  const target = makeTarget(env, width, height);
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgba[0];
    data[i * 4 + 1] = rgba[1];
    data[i * 4 + 2] = rgba[2];
    data[i * 4 + 3] = rgba[3];
  }
  target.tex.pixels = { width, height, data };
  return target;
}

// Test-local pixel backing: mirrors copyTexSubImage2D texel transfers into snapshot textures so
// tests can assert which source pixels the snapshot captured (the helpers mock only validates GL).
function installPixelCopy(env) {
  const gl = env.gl;
  const origCopy = gl.copyTexSubImage2D;
  gl.copyTexSubImage2D = function pixelCopy(target, level, xoffset, yoffset, x, y, width, height) {
    const readFb = env.state.framebuffers.read;
    const srcTex = readFb ? readFb.attachments.get(GL.COLOR_ATTACHMENT0) : null;
    const dstTex = env.state.texturesByUnit.get(env.state.activeTexture);
    origCopy.call(this, target, level, xoffset, yoffset, x, y, width, height);
    if (!srcTex || !srcTex.pixels || !dstTex || !dstTex.storage) return;
    if (!dstTex.pixels) {
      dstTex.pixels = {
        width: dstTex.storage.width,
        height: dstTex.storage.height,
        data: new Uint8Array(dstTex.storage.width * dstTex.storage.height * 4),
      };
    }
    const src = srcTex.pixels;
    const dst = dstTex.pixels;
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const si = ((y + row) * src.width + (x + col)) * 4;
        const di = ((yoffset + row) * dst.width + (xoffset + col)) * 4;
        dst.data[di] = src.data[si];
        dst.data[di + 1] = src.data[si + 1];
        dst.data[di + 2] = src.data[si + 2];
        dst.data[di + 3] = src.data[si + 3];
      }
    }
  };
}

function evalCompositeSample(draw, pageX, pageY) {
  const uvRect = draw.uniforms.u_uvRect;
  const win = draw.uniforms.u_window;
  const rect = draw.uniforms.u_rect;
  const wuv = [(pageX - win[0]) / win[2], 1 - (pageY - win[1]) / win[3]];
  const clamped = [Math.min(1, Math.max(0, wuv[0])), Math.min(1, Math.max(0, wuv[1]))];
  return {
    local: [pageX - rect[0], pageY - rect[1]],
    wuv,
    uv: [uvRect[0] + clamped[0] * (uvRect[2] - uvRect[0]), uvRect[1] + clamped[1] * (uvRect[3] - uvRect[1])],
  };
}

test('blur: buildSeparableKernel returns normalized symmetric weights summing to 1', () => {
  for (const sigma of [0.5, 1, 2, 4.5, 10]) {
    const k = buildSeparableKernel(sigma);
    assert.equal(k.length % 2, 1);
    assert.ok(k.length <= MAX_GAUSSIAN_KERNEL_TAPS);
    approxEqual(sum(k), 1, 1e-12, `sum for sigma=${sigma}`);
    for (let i = 0; i < k.length; i += 1) {
      approxEqual(k[i], k[k.length - 1 - i], 1e-15, `symmetry at ${i} for sigma=${sigma}`);
      assert.ok(k[i] > 0);
    }
    assert.ok(k[(k.length - 1) >> 1] >= k[0], 'center weight >= tail weight');
  }
});

test('blur: buildSeparableKernel radius 0 or sigma <= 0 degenerates to [1]', () => {
  assert.deepEqual(buildSeparableKernel(5, 0), [1]);
  assert.deepEqual(buildSeparableKernel(0), [1]);
  assert.deepEqual(buildSeparableKernel(-3), [1]);
  assert.deepEqual(buildSeparableKernel(0, 0), [1]);
  assert.throws(() => buildSeparableKernel(Number.NaN), RangeError);
  assert.throws(() => buildSeparableKernel(2, -1), RangeError);
  assert.throws(() => buildSeparableKernel(2, 1000), RangeError);
  const r2 = buildSeparableKernel(2, 2);
  assert.equal(r2.length, 5);
  approxEqual(sum(r2), 1, 1e-12);
});

test('blur: buildDualKawasePasses plans levels down then levels up with integer-rounded target sizes', () => {
  const plan = buildDualKawasePasses(16, 3, { width: 201, height: 101 });
  assert.equal(plan.length, 6);
  assert.equal(plan.levels, 3);
  assert.equal(plan.down.length, 3);
  assert.equal(plan.up.length, 3);

  assert.deepEqual(plan.down.map((p) => p.scale), [0.5, 0.25, 0.125]);
  assert.deepEqual(plan.up.map((p) => p.scale), [0.25, 0.5, 1]);
  assert.deepEqual(plan.map((p) => p.width), [
    Math.ceil(201 * 0.5), Math.ceil(201 * 0.25), Math.ceil(201 * 0.125),
    Math.ceil(201 * 0.25), Math.ceil(201 * 0.5), 201,
  ]);
  assert.deepEqual(plan.map((p) => p.height), [
    Math.ceil(101 * 0.5), Math.ceil(101 * 0.25), Math.ceil(101 * 0.125),
    Math.ceil(101 * 0.25), Math.ceil(101 * 0.5), 101,
  ]);
  for (const p of plan) {
    assert.ok(Number.isInteger(p.width) && p.width >= 1);
    assert.ok(Number.isInteger(p.height) && p.height >= 1);
    assert.ok(p.direction === 'down' || p.direction === 'up');
    assert.equal(p.blurPx, 16);
  }
  for (let i = 0; i < plan.length; i += 1) assert.equal(plan[i].index, i);

  assert.deepEqual(buildDualKawasePasses(0, 3), []);
  assert.deepEqual(buildDualKawasePasses(8, 0), []);
  assert.throws(() => buildDualKawasePasses(-1, 2), RangeError);
  assert.throws(() => buildDualKawasePasses(4, -1), RangeError);
  assert.throws(() => buildDualKawasePasses(4, 1.5), RangeError);
});

test('blur: backdropFilterPassPlan computes half-res chain matching runBackdropPass, kClamp window UV and GL-oriented source UV', () => {
  const plan = backdropFilterPassPlan({
    rect: { x: 100, y: 120, width: 200, height: 80 },
    radius: 12,
    blurPx: 8,
    viewportWidth: 800,
    viewportHeight: 600,
    levels: 2,
  });
  assert.equal(plan.clampedRect[0], 100);
  assert.equal(plan.clampedRect[1], 120);
  assert.equal(plan.clampedRect[2], 200);
  assert.equal(plan.clampedRect[3], 80);
  assert.deepEqual(plan.windowRect, [86, 106, 228, 108], 'window expands by reach=ceil(8*1.5)+2=14');
  assert.deepEqual(plan.radii, [12, 12, 12, 12]);
  approxEqual(plan.uvClamp[0], 100 / 800);
  approxEqual(plan.uvClamp[1], 120 / 600);
  approxEqual(plan.uvClamp[2], 300 / 800);
  approxEqual(plan.uvClamp[3], 200 / 600);
  assert.equal(plan.halfWidth, 114);
  assert.equal(plan.halfHeight, 54);

  // sourceUvRect is GL-oriented (v=0 at the window bottom) so it can be fed to COPY_FRAGMENT directly.
  approxArray(plan.sourceUvRect, [86 / 800, 1 - 214 / 600, 314 / 800, 1 - 106 / 600], 1e-12);
  // windowUvClamp is the border-box kClamp expressed in canonical window UV (v up).
  approxArray(plan.windowUvClamp, [14 / 228, 1 - 94 / 108, 214 / 228, 1 - 14 / 108], 1e-12);

  assert.equal(plan.passes.length, 5, 'copy downsample + levels down + levels up');
  assert.deepEqual(plan.passes.map((p) => p.kind), ['copy', 'down', 'down', 'up', 'up']);
  assert.deepEqual(plan.passes.map((p) => [p.width, p.height]), [
    [114, 54], [57, 27], [29, 14], [57, 27], [114, 54],
  ]);
  assert.equal(plan.downPasses.length, 2);
  assert.equal(plan.upPasses.length, 2);
  for (const p of plan.passes) {
    assert.ok(Number.isInteger(p.width) && p.width >= 1);
    assert.ok(Number.isInteger(p.height) && p.height >= 1);
  }

  const gaussian = backdropFilterPassPlan({
    rect: [100, 120, 200, 80],
    blurPx: 8,
    viewportWidth: 800,
    viewportHeight: 600,
    algorithm: 'gaussian',
  });
  assert.deepEqual(gaussian.passes.map((p) => p.kind), ['copy', 'gaussianH', 'gaussianV']);
  assert.equal(gaussian.levels, 0);

  const noBlur = backdropFilterPassPlan({
    rect: [100, 120, 200, 80],
    blurPx: 0,
    viewportWidth: 800,
    viewportHeight: 600,
  });
  assert.deepEqual(noBlur.passes, []);

  const offscreen = backdropFilterPassPlan({
    rect: [2000, 2000, 50, 50],
    blurPx: 4,
    viewportWidth: 800,
    viewportHeight: 600,
  });
  assert.equal(offscreen.empty, true);
  assert.deepEqual(offscreen.passes, []);

  const clipped = backdropFilterPassPlan({
    rect: [-50, -40, 200, 100],
    radius: 30,
    blurPx: 0,
    viewportWidth: 800,
    viewportHeight: 600,
  });
  assert.deepEqual(clipped.clampedRect, [0, 0, 150, 60]);
  assert.deepEqual(clipped.radii, [30, 30, 30, 30]);

  const cornerRadii = backdropFilterPassPlan({
    rect: [10, 10, 40, 20],
    radius: [30, 8, 6, 4],
    blurPx: 0,
    viewportWidth: 800,
    viewportHeight: 600,
  });
  assert.deepEqual(cornerRadii.radii, [10, 8, 6, 4], 'corner radii clamp to half of smaller border-box side');
});

test('blur: shaderSources export GLSL ES 3.00 shaders; copy uses uvRect mixing and gaussian uses u_step, not u_step.yx', () => {
  const requiredKeys = [
    'quadVertex',
    'copyFragment',
    'gaussianHorizontalFragment',
    'gaussianVerticalFragment',
    'dualKawaseDownFragment',
    'dualKawaseUpFragment',
    'backdropCompositeFragment',
    'groupLayerFragment',
  ];
  for (const key of requiredKeys) {
    const src = shaderSources[key];
    assert.equal(typeof src, 'string', key);
    assert.ok(src.startsWith('#version 300 es\n'), `${key} must start with #version 300 es`);
    assert.ok(src.includes('precision highp float;'), `${key} precision`);
    assert.ok(!src.includes('gl_FragColor'), `${key} must not use GLSL1 gl_FragColor`);
    assert.ok(!src.includes('texture2D('), `${key} must use GLSL3 texture()`);
    const opens = (src.match(/\{/g) || []).length;
    const closes = (src.match(/\}/g) || []).length;
    assert.equal(opens, closes, `${key} braces balanced`);
    if (key !== 'quadVertex') {
      assert.ok(src.includes('out vec4'), `${key} declares fragment output`);
      assert.ok(src.includes('texture('), `${key} samples texture`);
    }
  }
  // COPY_FRAGMENT maps window UV through u_uvRect with a linear mix, not a clamp.
  assert.ok(shaderSources.copyFragment.includes('u_uvRect'));
  assert.ok(!shaderSources.copyFragment.includes('clamp('), 'copy must not clamp the window rect mapping');
  assert.ok(!shaderSources.gaussianHorizontalFragment.includes('u_step.yx'));
  assert.ok(!shaderSources.gaussianVerticalFragment.includes('u_step.yx'), 'vertical gaussian must not transpose u_step');
  assert.ok(shaderSources.gaussianVerticalFragment.includes('u_step * u_texelSize'));
  assert.ok(shaderSources.gaussianHorizontalFragment.includes('u_step * u_texelSize'));
  assert.ok(!shaderSources.gaussianVerticalFragment.includes('* 0.5'));
  for (const key of ['gaussianHorizontalFragment', 'gaussianVerticalFragment', 'dualKawaseDownFragment', 'dualKawaseUpFragment']) {
    assert.ok(shaderSources[key].includes('u_uvClamp'), `${key} clamps taps to kClamp`);
    assert.ok(shaderSources[key].includes('u_uvRect'), `${key} maps window UV into the written texture region`);
  }
  assert.ok(shaderSources.backdropCompositeFragment.includes('u_tintColor'));
  assert.ok(shaderSources.backdropCompositeFragment.includes('u_radius'));
  assert.ok(shaderSources.backdropCompositeFragment.includes('u_uvRect'));
  assert.ok(shaderSources.backdropCompositeFragment.includes('u_window'));
});

test('blur: runBackdropPass sourceTexture chain uses window uvRect, kClamp on every blur pass, correct composite UV and restores state', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  env.gl.viewport(0, 0, 800, 600);
  const sourceTexture = env.createTexture();
  env.gl.activeTexture(env.gl.TEXTURE0);
  env.gl.bindTexture(env.gl.TEXTURE_2D, sourceTexture);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });

  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture,
    region: [100, 120, 200, 80],
    radius: 12,
    blurPx: 8,
    levels: 2,
    tintColor: [1, 1, 1, 0.25],
  });
  const plan = res.plan;
  assert.equal(res.skipped, false);
  assert.equal(res.passCount, 6, 'copy + 2 down + 2 up + composite');
  assert.equal(res.drawCalls, 6);
  assert.equal(res.acquired, res.released, 'every acquired FBO handle released');
  assert.equal(pool.getStats().inUse, 0, 'pool has zero leaked in-use handles');
  assert.deepEqual(res.passes.map((p) => p.kind), ['copy', 'down', 'down', 'up', 'up', 'composite']);
  assert.deepEqual(res.passes.slice(0, 5).map((p) => [p.width, p.height]), plan.passes.map((p) => [p.width, p.height]), 'run chain matches plan.passes');
  assert.deepEqual(env.errors, []);

  const draws = env.state.drawHistory;
  assert.equal(draws.length, 6);

  // COPY_FRAGMENT maps the window UV through u_uvRect = page-texture window rect (GL orientation).
  approxArray(draws[0].uniforms.u_uvRect, plan.sourceUvRect, 1e-12, 'copy pass u_uvRect is the window rect, not a clamp interval');
  assert.equal(draws[0].textures.u_texture, sourceTexture);
  assert.ok(draws[0].uniforms.u_uvRect[0] > 0.1 && draws[0].uniforms.u_uvRect[2] < 0.4, 'copy rect spans only the window, linearly mapped');

  // Every blur pass: samples the previous pass target, maps with its written uvRect, clamps taps to kClamp.
  for (let i = 1; i < 5; i += 1) {
    const srcDraw = draws[i - 1];
    const dstDraw = draws[i];
    const srcTex = srcDraw.framebuffer.attachments.get(GL.COLOR_ATTACHMENT0);
    assert.equal(dstDraw.textures.u_texture, srcTex, `pass ${i} samples previous pass target`);
    const logical = res.passes[i - 1];
    approxArray(
      dstDraw.uniforms.u_uvRect,
      [0, 0, logical.width / srcTex.storage.width, logical.height / srcTex.storage.height],
      1e-12,
      `pass ${i} uvRect targets written region only`,
    );
    approxArray(dstDraw.uniforms.u_uvClamp, plan.windowUvClamp, 1e-12, `pass ${i} kClamp is border-box clamp, not window clamp`);
  }

  // Final composite: samples the last blur target at its written region, window-relative UV math.
  const composite = draws[5];
  const lastPass = res.passes[4];
  const lastTex = draws[4].framebuffer.attachments.get(GL.COLOR_ATTACHMENT0);
  assert.equal(composite.textures.u_texture, lastTex);
  approxArray(composite.uniforms.u_uvRect, [0, 0, lastPass.width / lastTex.storage.width, lastPass.height / lastTex.storage.height], 1e-12);
  assert.ok(composite.uniforms.u_uvRect[2] < 1 && composite.uniforms.u_uvRect[3] < 1, 'composite never samples unwritten bucket region');
  approxArray(composite.uniforms.u_rect, [100, 120, 200, 80], 1e-12);
  approxArray(composite.uniforms.u_window, [86, 106, 228, 108], 1e-12);
  approxArray(composite.uniforms.u_quadRect, [0, 0, 800, 600], 1e-12);
  approxArray(composite.uniforms.u_tintColor, [1, 1, 1, 0.25], 1e-12);
  assert.equal(composite.uniforms.u_opacity, 1);
  approxArray(composite.blendFunc, [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA]);

  // Element center must sample the window center, not the screen-space UV of the old bug.
  const center = evalCompositeSample(composite, 200, 160);
  approxArray(center.wuv, [0.5, 0.5], 1e-12);
  approxArray(center.uv, [0.5 * (lastPass.width / lastTex.storage.width), 0.5 * (lastPass.height / lastTex.storage.height)], 1e-12);
  const corner = evalCompositeSample(composite, 100, 120);
  approxArray(corner.wuv, [14 / 228, 1 - 14 / 108], 1e-12);
  assert.ok(corner.uv[0] >= 0 && corner.uv[0] <= composite.uniforms.u_uvRect[2]);
  assert.ok(corner.uv[1] >= 0 && corner.uv[1] <= composite.uniforms.u_uvRect[3]);

  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.framebuffers.read, null);
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
  assert.equal(env.state.texturesByUnit.get(env.gl.TEXTURE0), sourceTexture, 'caller unit0 binding restored, no released pool texture left bound');
  assert.equal(env.state.currentProgram, null, 'caller program restored');
});

test('blur: runBackdropPass framebuffer snapshot copies from caller DRAW framebuffer without feedback loop and restores separate READ/DRAW bindings', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(0, 0, 640, 480);
  const host = makeTarget(env, 640, 480);
  const readSentinel = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, readSentinel);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });

  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: { x: 20, y: 30, width: 160, height: 90 },
    blurPx: 6,
    tintColor: [0.2, 0.4, 0.8, 0.5],
  });
  assert.deepEqual(env.errors, [], 'no copyTexSubImage2D feedback loop / GL errors');
  assert.equal(res.skipped, false);
  assert.equal(env.state.copyHistory.length, 1, 'window snapshot copied once');
  const copy = env.state.copyHistory[0];
  const plan = res.plan;
  assert.equal(copy.readFramebuffer, host.fb, 'snapshot reads caller DRAW framebuffer, never the snapshot FBO');
  assert.equal(copy.activeUnit, env.gl.TEXTURE0, 'snapshot texture is bound to TEXTURE0 before copy');
  assert.equal(copy.srcX, 9);
  assert.equal(copy.srcY, 480 - (19 + 112), 'source region flipped into GL bottom-up coords');
  assert.equal(copy.width, 182);
  assert.equal(copy.height, 112);
  assert.ok(copy.texture.storage.width >= 182 && copy.texture.storage.height >= 112);

  const firstDraw = env.state.drawHistory[0];
  assert.equal(firstDraw.textures.u_texture, copy.texture, 'copy pass samples the snapshot texture');
  approxArray(firstDraw.uniforms.u_uvRect, [0, 0, 182 / copy.texture.storage.width, 112 / copy.texture.storage.height], 1e-12);
  approxArray(firstDraw.uniforms.u_uvRect, [0, 0, plan.width / copy.texture.storage.width, plan.height / copy.texture.storage.height], 1e-12);

  assert.equal(env.state.framebuffers.draw, host.fb, 'caller DRAW framebuffer restored');
  assert.equal(env.state.framebuffers.read, readSentinel, 'caller READ framebuffer restored separately');
  assert.deepEqual(env.state.viewport, [0, 0, 640, 480]);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.texturesByUnit.get(env.gl.TEXTURE0), null);
});

test('blur: runBackdropPass framebuffer snapshot falls back to blitFramebuffer with explicit READ source and DRAW snapshot target', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(0, 0, 640, 480);
  delete env.gl.copyTexSubImage2D;
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [20, 30, 160, 90],
    blurPx: 6,
  });
  assert.deepEqual(env.errors, []);
  assert.equal(env.state.blitHistory.length, 1);
  const blit = env.state.blitHistory[0];
  assert.equal(blit.readFramebuffer, null, 'default framebuffer is bound explicitly as READ source');
  assert.ok(blit.drawFramebuffer, 'snapshot FBO bound as DRAW target');
  const snapTex = blit.drawFramebuffer.attachments.get(GL.COLOR_ATTACHMENT0);
  assert.equal(env.state.drawHistory[0].textures.u_texture, snapTex);
  assert.equal(res.skipped, false);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.state.viewport, [0, 0, 640, 480]);
  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.framebuffers.read, null);
});

test('blur: runBackdropPass separable gaussian uses u_step (1,0)/(0,1), kClamp and zero-blur composite path', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  env.gl.viewport(0, 0, 800, 600);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const source = env.createTexture();
  const gRes = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    region: [50, 50, 100, 100],
    blurPx: 4,
    algorithm: 'gaussian',
  });
  assert.deepEqual(env.errors, []);
  assert.deepEqual(gRes.passes.map((p) => p.kind), ['copy', 'gaussianH', 'gaussianV', 'composite']);
  const gDraws = env.state.drawHistory;
  assert.deepEqual(gDraws[1].uniforms.u_step, [1, 0], 'horizontal gaussian steps along X');
  assert.deepEqual(gDraws[2].uniforms.u_step, [0, 1], 'vertical gaussian steps along Y (not u_step.yx)');
  approxArray(gDraws[1].uniforms.u_uvClamp, gRes.plan.windowUvClamp, 1e-12);
  approxArray(gDraws[2].uniforms.u_uvClamp, gRes.plan.windowUvClamp, 1e-12);
  assert.ok(gDraws[1].uniforms.u_radius >= 1);
  approxEqual(sum(gDraws[1].uniforms.u_weights), 1, 1e-6);
  approxEqual(sum(gDraws[2].uniforms.u_weights), 1, 1e-6);
  assert.equal(pool.getStats().inUse, 0);

  const zero = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    region: [50, 50, 100, 100],
    blurPx: 0,
  });
  assert.deepEqual(env.errors, []);
  assert.deepEqual(zero.passes.map((p) => p.kind), ['composite']);
  const zeroDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  approxArray(zeroDraw.uniforms.u_uvRect, zero.plan.sourceUvRect, 1e-12, 'zero-blur composite samples page window directly');
  assert.equal(zeroDraw.textures.u_texture, source);
  assert.equal(zero.plan.passes.length, 0);
  assert.equal(pool.getStats().inUse, 0);

  const zeroSnap = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  zeroSnap.gl.viewport(0, 0, 640, 480);
  const snapRes = runBackdropPass({
    gl: zeroSnap.gl,
    fboPool: createFboPool({ gl: zeroSnap.gl, maxWidth: 1024, maxHeight: 1024 }),
    region: [20, 30, 160, 90],
    blurPx: 0,
  });
  assert.deepEqual(zeroSnap.errors, []);
  assert.deepEqual(snapRes.passes.map((p) => p.kind), ['composite']);
  const snapCopy = zeroSnap.state.copyHistory[0];
  const snapDraw = zeroSnap.state.drawHistory[0];
  assert.equal(snapCopy.width, 164, 'zero-blur window still expands by reach=2 around the rect');
  assert.equal(snapCopy.height, 94);
  assert.equal(snapDraw.textures.u_texture, snapCopy.texture);
  approxArray(
    snapDraw.uniforms.u_uvRect,
    [0, 0, snapRes.plan.width / snapCopy.texture.storage.width, snapRes.plan.height / snapCopy.texture.storage.height],
    1e-12,
  );
  assert.ok(snapDraw.uniforms.u_uvRect[2] < 1, 'composite never samples unwritten snapshot bucket region');

  const empty = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    region: [-500, -500, 10, 10],
    blurPx: 4,
  });
  assert.equal(empty.skipped, true);
  assert.equal(empty.drawCalls, 0);
  assert.equal(pool.getStats().inUse, 0);
});

test('blur: runBackdropPass targetFramebuffer composites into the rect sub-viewport with local page coordinates', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  env.gl.viewport(0, 0, 800, 600);
  const target = makeTarget(env, 800, 600);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const source = env.createTexture();

  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    region: [100, 120, 200, 80],
    radius: 8,
    blurPx: 8,
    targetFramebuffer: target.fb,
    targetViewport: [0, 0, 800, 600],
  });
  assert.deepEqual(env.errors, []);
  const composite = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(composite.framebuffer, target.fb);
  assert.deepEqual(composite.viewport, [100, 400, 200, 80], 'composite clipped to target rect region, not stretched over whole target');
  approxArray(composite.uniforms.u_quadRect, [100, 120, 200, 80], 1e-12);
  approxArray(composite.uniforms.u_rect, [100, 120, 200, 80], 1e-12);
  approxArray(composite.uniforms.u_window, [86, 106, 228, 108], 1e-12);
  assert.notEqual(composite.textures.u_texture, target.tex);
  const center = evalCompositeSample(composite, 200, 160);
  approxArray(center.local, [100, 40], 1e-12);
  approxArray(center.wuv, [0.5, 0.5], 1e-12);
  assert.deepEqual(res.compositeViewport, [100, 400, 200, 80]);
  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.framebuffers.read, null);
  assert.deepEqual(env.state.viewport, [0, 0, 800, 600]);
  assert.equal(pool.getStats().inUse, 0);

  // Offset target viewport is honored as well.
  const res2 = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: source,
    region: [100, 120, 200, 80],
    blurPx: 8,
    targetFramebuffer: target.fb,
    targetViewport: [40, 20, 800, 600],
  });
  const composite2 = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(composite2.viewport, [140, 420, 200, 80]);
  assert.deepEqual(res2.compositeViewport, [140, 420, 200, 80]);
  assert.deepEqual(env.errors, []);
});

test('blur: runBackdropPass preserves all touched GL state (texture units, caps, blend, program, VAO, framebuffers)', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const gl = env.gl;
  const callerProgram = makeProgram(env);
  const callerVao = gl.createVertexArray();
  const callerTex0 = env.createTexture();
  const callerTex5 = env.createTexture();
  const callerDraw = makeTarget(env, 800, 600).fb;
  const callerRead = makeTarget(env, 800, 600).fb;
  gl.viewport(7, 8, 800, 600);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, callerDraw);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, callerRead);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, callerTex0);
  gl.activeTexture(gl.TEXTURE5);
  gl.bindTexture(gl.TEXTURE_2D, callerTex5);
  gl.useProgram(callerProgram);
  gl.bindVertexArray(callerVao);
  gl.enable(gl.BLEND);
  gl.enable(gl.SCISSOR_TEST);
  gl.enable(gl.STENCIL_TEST);
  gl.enable(gl.DEPTH_TEST);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.blendEquationSeparate(gl.FUNC_SUBTRACT, gl.FUNC_SUBTRACT);

  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const res = runBackdropPass({
    gl,
    fboPool: pool,
    region: [40, 40, 120, 120],
    blurPx: 8,
  });
  assert.deepEqual(env.errors, []);
  assert.equal(res.skipped, false);
  assert.equal(pool.getStats().inUse, 0);

  assert.equal(gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING), callerDraw, 'DRAW framebuffer restored');
  assert.equal(gl.getParameter(gl.READ_FRAMEBUFFER_BINDING), callerRead, 'READ framebuffer restored');
  assert.deepEqual(env.state.viewport, [7, 8, 800, 600]);
  assert.equal(gl.getParameter(gl.ACTIVE_TEXTURE), gl.TEXTURE5, 'active texture unit restored');
  assert.equal(env.state.texturesByUnit.get(gl.TEXTURE0), callerTex0, 'unit0 binding restored to caller texture, not a released pool texture');
  assert.equal(env.state.texturesByUnit.get(gl.TEXTURE5), callerTex5, 'caller active unit binding preserved');
  assert.equal(gl.isEnabled(gl.BLEND), true);
  assert.equal(gl.isEnabled(gl.SCISSOR_TEST), true, 'SCISSOR_TEST restored');
  assert.equal(gl.isEnabled(gl.STENCIL_TEST), true, 'STENCIL_TEST restored');
  assert.equal(gl.isEnabled(gl.DEPTH_TEST), true, 'DEPTH_TEST restored');
  assert.deepEqual(env.state.blendFunc, [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA]);
  assert.deepEqual(env.state.blendEquation, [gl.FUNC_SUBTRACT, gl.FUNC_SUBTRACT]);
  assert.equal(gl.getParameter(gl.CURRENT_PROGRAM), callerProgram);
  assert.equal(gl.getParameter(gl.VERTEX_ARRAY_BINDING), callerVao);
});

test('blur: runBackdropPass default internal pool grows for larger later viewports instead of failing with pool max error', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  env.gl.viewport(0, 0, 400, 300);
  const first = runBackdropPass({
    gl: env.gl,
    region: [20, 20, 360, 260],
    blurPx: 8,
  });
  assert.equal(first.skipped, false);
  assert.equal(first.acquired, first.released);
  assert.deepEqual(env.errors, []);

  env.gl.viewport(0, 0, 1200, 900);
  const second = runBackdropPass({
    gl: env.gl,
    region: [100, 100, 1000, 700],
    blurPx: 8,
  });
  assert.equal(second.skipped, false);
  assert.equal(second.acquired, second.released);
  assert.deepEqual(env.errors, []);

  env.gl.viewport(0, 0, 4200, 320);
  const third = runBackdropPass({
    gl: env.gl,
    region: [100, 60, 1000, 200],
    blurPx: 8,
  });
  assert.equal(third.skipped, false);
  assert.deepEqual(env.errors, []);
  assert.equal(env.state.framebuffers.draw, null);
  assert.deepEqual(env.state.viewport, [0, 0, 4200, 320]);
});

test('blur: runBackdropPass restores GL state and returns FBOs to pool when drawArrays throws mid-chain', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(11, 12, 640, 480);
  const callerTex = env.createTexture();
  env.gl.bindTexture(env.gl.TEXTURE_2D, callerTex);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const origDraw = env.gl.drawArrays;
  let count = 0;
  env.gl.drawArrays = function patched(...args) {
    count += 1;
    if (count === 3) throw new Error('gpu fault');
    return origDraw.apply(this, args);
  };
  assert.throws(() => runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    sourceTexture: env.createTexture(),
    region: [40, 40, 120, 120],
    blurPx: 10,
  }), /gpu fault/);
  env.gl.drawArrays = origDraw;
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.state.viewport, [11, 12, 640, 480]);
  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.texturesByUnit.get(env.gl.TEXTURE0), callerTex, 'unit0 restored after throw');
  assert.equal(env.state.currentProgram, null);
  assert.deepEqual(env.errors, []);
});

test('blur: separable kernel two-pass Gaussian approximates known Gaussian impulse response', () => {
  const kernel = buildSeparableKernel(3, 9);
  const n = 65;
  const buf = new Float64Array(n);
  buf[32] = 1;
  const pass = (src, dx, dy) => {
    const out = new Float64Array(n);
    for (let x = 0; x < n; x += 1) {
      let acc = 0;
      for (let i = -9; i <= 9; i += 1) {
        const sx = Math.min(n - 1, Math.max(0, x + i * dx));
        acc += src[sx] * kernel[i + 9];
      }
      out[x] = acc;
    }
    return out;
  };
  const h = pass(buf, 1, 0);
  approxEqual(h[32], 0.1326, 0.002, 'central peak close to discrete Gaussian(3)');
  approxEqual(sum(Array.from(h)), 1, 1e-12);
  approxArray([h[30], h[32], h[34]].map((v) => Math.round(v * 1e4)), [Math.round(h[34] * 1e4), Math.round(h[32] * 1e4), Math.round(h[30] * 1e4)], 0);
  void pass;
});

test('blur: BACKDROP_COMPOSITE_FRAGMENT uses premultiplied over with straight tint; reference function mirrors GLSL', () => {
  const compact = shaderSources.backdropCompositeFragment.replace(/\s+/g, ' ');
  for (const line of [
    'float coverage = clamp(0.5 - d, 0.0, 1.0);',
    'float k = coverage * u_opacity;',
    'vec4 bg = texture(u_texture, uv);',
    'float t = u_tintColor.a;',
    'vec3 srcPremultRgb = u_tintColor.rgb * t + bg.rgb * (1.0 - t);',
    'float srcA = t + bg.a * (1.0 - t);',
    'outColor = vec4(srcPremultRgb * k, srcA * k);',
  ]) {
    assert.ok(compact.includes(line), `composite shader must contain: ${line}`);
  }
  assert.ok(!compact.includes('mix(bg'), 'non-premultiplied tint must not be mixed straight into premultiplied bg');
  assert.ok(!compact.includes('src.rgb * a'), 'premultiplied rgb must not be multiplied by alpha a second time');

  const blendOver = (src, dst) => [0, 1, 2, 3].map((i) => src[i] + dst[i] * (1 - src[3]));

  // 1. Transparent bg + 50% red tint -> premultiplied [0.5, 0, 0, 0.5], over transparent dst same.
  const c1 = computeBackdropComposite({ bg: [0, 0, 0, 0], tintColor: [1, 0, 0, 0.5], coverage: 1, opacity: 1 });
  approxArray(c1, [0.5, 0, 0, 0.5], 1e-12, 'transparent bg + 50% red tint');
  approxArray(blendOver(c1, [0, 0, 0, 0]), [0.5, 0, 0, 0.5], 1e-12, 'blended over transparent dst');

  // 2. Premultiplied translucent bg without tint keeps rgb 0.6 (previous bug halved it to 0.3).
  const c2 = computeBackdropComposite({ bg: [0.6, 0, 0, 0.5], tintColor: [0, 0, 0, 0] });
  approxArray(c2, [0.6, 0, 0, 0.5], 1e-12, 'premultiplied bg rgb is not multiplied by its alpha twice');
  approxArray(blendOver(c2, [0, 0, 1, 1]), [0.6, 0, 0.5, 1], 1e-12, 'blended over distinct opaque dst');

  // 3. Opaque 0.8 grey + 25% white tint -> 0.8*0.75 + 0.25 = 0.85 (previous bug 0.8406).
  const c3 = computeBackdropComposite({ bg: [0.8, 0.8, 0.8, 1], tintColor: [1, 1, 1, 0.25] });
  approxArray(c3, [0.85, 0.85, 0.85, 1], 1e-12, '0.8 grey + 25% white tint');

  // 4. Coverage and opacity scale premultiplied rgb and alpha together.
  const c4 = computeBackdropComposite({ bg: [0.8, 0.8, 0.8, 1], tintColor: [0, 0, 0, 0], coverage: 0.5, opacity: 0.5 });
  approxArray(c4, [0.2, 0.2, 0.2, 0.25], 1e-12, 'k = coverage * opacity');
  const c5 = computeBackdropComposite({ bg: [0, 0, 0, 0], tintColor: [0.2, 0.4, 0.6, 1] });
  approxArray(c5, [0.2, 0.4, 0.6, 1], 1e-12, 'opaque tint fully covers transparent bg');
});

test('blur: DUAL_KAWASE_UP_FRAGMENT taps form a symmetric 12-weight kernel with zero centroid', () => {
  const src = shaderSources.dualKawaseUpFragment;
  const tapRe = /texture\(u_texture,\s*mapWindowUv\(v_uv\s*\+\s*vec2\(([^,]+),\s*([^)]+)\)\)\)(?:\s*\*\s*([0-9.]+))?/g;
  const parseAxis = (expr, axis) => {
    const compact = expr.replace(/\s+/g, '');
    if (compact === '0.0' || compact === '0' || compact === '-0.0') return 0;
    const m = /^([+-])?(?:(\d+(?:\.\d+)?)\*?)?stepUv\.([xy])$/.exec(compact);
    assert.ok(m, `unexpected kawase up tap expression '${expr}'`);
    if (m[3] !== axis) return 0;
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (m[2] !== undefined ? Number(m[2]) : 1);
  };
  const taps = [];
  let m;
  while ((m = tapRe.exec(src)) !== null) {
    taps.push({ dx: parseAxis(m[1], 'x'), dy: parseAxis(m[2], 'y'), w: m[3] !== undefined ? Number(m[3]) : 1 });
  }
  assert.equal(taps.length, 8, 'kawase up samples 8 taps');
  const total = taps.reduce((a, t) => a + t.w, 0);
  assert.equal(total, 12, 'weights sum to 12 (then divided by 12)');
  const cx = taps.reduce((a, t) => a + t.w * t.dx, 0) / total;
  const cy = taps.reduce((a, t) => a + t.w * t.dy, 0) / total;
  approxEqual(cx, 0, 1e-12, 'x centroid must be 0 (symmetric kernel)');
  approxEqual(cy, 0, 1e-12, 'y centroid must be 0 (symmetric kernel)');
  // Linear ramp f(x, y) = 3x - 2y: a symmetric kernel reproduces the center value.
  const ramp = (dx, dy) => 3 * dx - 2 * dy;
  const evaluated = taps.reduce((a, t) => a + t.w * ramp(t.dx, t.dy), 0) / total;
  approxEqual(evaluated, ramp(0, 0), 1e-12, 'linear ramp preserved');
  const seen = new Set(taps.map((t) => `${t.dx},${t.dy}`));
  assert.equal(seen.size, 8, 'no duplicate taps');
  assert.ok(!seen.has('0,0'), 'kawase up has no center tap');
  assert.ok(seen.has('-2,0') && seen.has('2,0') && seen.has('0,-2') && seen.has('0,2'), 'outer axis taps are symmetric');
  assert.ok(seen.has('-1,-1') && seen.has('1,-1') && seen.has('1,1') && seen.has('-1,1'), 'diagonal taps cover all four quadrants');
});

test('blur: blitFramebuffer snapshot fallback disables SCISSOR_TEST so caller scissor does not discard the snapshot', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  env.gl.viewport(0, 0, 640, 480);
  env.gl.enable(env.gl.SCISSOR_TEST);
  env.gl.scissor(300, 300, 100, 100);
  delete env.gl.copyTexSubImage2D;
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const res = runBackdropPass({ gl: env.gl, fboPool: pool, region: [20, 30, 160, 90], blurPx: 6 });
  assert.deepEqual(env.errors, []);
  assert.equal(res.skipped, false);
  const blit = env.state.blitHistory[0];
  assert.equal(blit.scissorTest, false, 'snapshot blit must run with SCISSOR_TEST disabled');
  assert.deepEqual(blit.dst, [0, 0, 182, 112]);
  assert.equal(blit.writtenPixels, 182 * 112, 'all snapshot texels written despite caller scissor box');
  assert.equal(env.gl.isEnabled(env.gl.SCISSOR_TEST), true, 'caller SCISSOR_TEST restored');
  assert.deepEqual(env.state.scissorBox, [300, 300, 100, 100]);
  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.framebuffers.read, null);
  assert.equal(pool.getStats().inUse, 0);

  // Sanity check the mock's scissor semantics: with SCISSOR_TEST still enabled the same blit writes 0 texels.
  const probe = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  probe.gl.enable(probe.gl.SCISSOR_TEST);
  probe.gl.scissor(300, 300, 100, 100);
  probe.gl.blitFramebuffer(0, 0, 182, 112, 0, 0, 182, 112, GL.COLOR_BUFFER_BIT, GL.NEAREST);
  assert.equal(probe.state.blitHistory[0].writtenPixels, 0, 'scissor outside destination discards a blit');
});

test('blur: non-zero viewport origin maps snapshot source and default-fb composite through the viewport origin', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const host = makePixelTarget(env, 800, 600, [7, 8, 9, 255]);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, host.fb);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, host.fb);
  env.gl.viewport(50, 50, 600, 500);
  installPixelCopy(env);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [20, 30, 160, 90],
    blurPx: 6,
    targetFramebuffer: null,
  });
  assert.deepEqual(env.errors, []);
  const plan = res.plan;
  assert.deepEqual(plan.windowRect, [9, 19, 182, 112]);
  // Page -> window: x = vx + pageX = 50 + 9 = 59; y = vy + vh - (pageY + h) = 50 + 500 - 131 = 419.
  assert.deepEqual(
    [res.snapshot.sourceX, res.snapshot.sourceY, res.snapshot.copyWidth, res.snapshot.copyHeight, res.snapshot.dstX, res.snapshot.dstY],
    [59, 419, 182, 112, 0, 0],
  );
  assert.equal(res.snapshot.clipped, false);
  const copy = env.state.copyHistory[0];
  assert.deepEqual([copy.srcX, copy.srcY, copy.width, copy.height], [59, 419, 182, 112]);
  assert.deepEqual([copy.dstX, copy.dstY], [0, 0]);

  // Element center page (100, 75) -> window (150, 475) -> snapshot texel (150-59, 475-419) = (91, 56).
  const snap = res.snapshot.texture.pixels;
  assert.ok(snap, 'snapshot texture received pixels');
  const idx = (56 * res.snapshot.textureWidth + 91) * 4;
  assert.deepEqual(Array.from(snap.data.slice(idx, idx + 4)), [7, 8, 9, 255], 'snapshot center captured host background, not zeros');

  // Default framebuffer composite: full saved viewport with page-space u_quadRect [0, 0, 600, 500].
  const composite = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(composite.framebuffer, null);
  assert.deepEqual(composite.viewport, [50, 50, 600, 500]);
  approxArray(composite.uniforms.u_quadRect, [0, 0, 600, 500], 1e-12, 'u_quadRect spans page coords, not viewport origin');
  approxArray(composite.uniforms.u_rect, [20, 30, 160, 90], 1e-12);
  approxArray(composite.uniforms.u_window, [9, 19, 182, 112], 1e-12);
  const center = evalCompositeSample(composite, 100, 75);
  approxArray(center.wuv, [0.5, 0.5], 1e-12, 'element center samples window center');
  approxArray(center.local, [80, 45], 1e-12);

  assert.equal(env.state.framebuffers.draw, host.fb);
  assert.equal(env.state.framebuffers.read, host.fb);
  assert.deepEqual(env.state.viewport, [50, 50, 600, 500]);
  assert.equal(pool.getStats().inUse, 0);
});

test('blur: layer-shift FBO snapshot clips to the attachment and captures group background pixels', () => {
  // Mirrors group-layer bounds [200, 50, 120, 80] in a 1280x800 frame:
  // layerViewport = [-200, -470, 800, 600], attachment = 128x96 (bucket padded from 120x80).
  const env = createMockGL({ defaultViewportWidth: 1280, defaultViewportHeight: 800 });
  const layer = makePixelTarget(env, 128, 96, [0, 100, 200, 255]);
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, layer.fb);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, layer.fb);
  env.gl.viewport(-200, -470, 800, 600);
  installPixelCopy(env);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const res = runBackdropPass({
    gl: env.gl,
    fboPool: pool,
    region: [200, 50, 120, 80],
    blurPx: 0,
    sourceWidth: 128,
    sourceHeight: 96,
  });
  assert.deepEqual(env.errors, []);
  // Window [198, 48, 124, 84] maps to layer window [-2, -2, 124, 84], clipped to [0, 0, 122, 82]
  // and written at snapshot offset (2, 2).
  assert.equal(res.snapshot.sourceX, -2);
  assert.equal(res.snapshot.sourceY, -2);
  assert.deepEqual([res.snapshot.copyX, res.snapshot.copyY, res.snapshot.copyWidth, res.snapshot.copyHeight], [0, 0, 122, 82]);
  assert.deepEqual([res.snapshot.dstX, res.snapshot.dstY], [2, 2]);
  assert.equal(res.snapshot.clipped, true);
  assert.deepEqual([res.snapshot.textureWidth, res.snapshot.textureHeight], [128, 96]);
  const copy = env.state.copyHistory[0];
  assert.deepEqual([copy.srcX, copy.srcY, copy.width, copy.height], [0, 0, 122, 82], 'copy source stays inside the 128x96 attachment');
  assert.deepEqual([copy.dstX, copy.dstY], [2, 2]);

  const snap = res.snapshot.texture.pixels;
  assert.ok(snap, 'snapshot texture received pixels');
  const readTexel = (x, y) => Array.from(snap.data.slice((y * res.snapshot.textureWidth + x) * 4, (y * res.snapshot.textureWidth + x) * 4 + 4));
  // Element center page (260, 90) -> layer window (60, 40) -> snapshot texel (2 + 60, 2 + 40).
  assert.deepEqual(readTexel(62, 42), [0, 100, 200, 255], 'element center carries group background, not zeros');
  assert.deepEqual(readTexel(0, 0), [0, 0, 0, 0], 'texel outside the attachment remains transparent');

  // Composite writes back into the layer FBO at layer-local rect viewport; uvRect maps the
  // snapshot window including its (2, 2) offset.
  const composite = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(composite.framebuffer, layer.fb);
  assert.deepEqual(composite.viewport, [0, 0, 120, 80]);
  approxArray(composite.uniforms.u_quadRect, [200, 50, 120, 80], 1e-12);
  approxArray(composite.uniforms.u_uvRect, [2 / 128, 2 / 96, 126 / 128, 86 / 96], 1e-12);
  approxArray(composite.uniforms.u_window, [198, 48, 124, 84], 1e-12);
  assert.equal(env.state.framebuffers.draw, layer.fb);
  assert.equal(env.state.framebuffers.read, layer.fb);
  assert.deepEqual(env.state.viewport, [-200, -470, 800, 600]);
  assert.equal(pool.getStats().inUse, 0);
});
