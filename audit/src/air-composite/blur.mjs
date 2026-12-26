import { createFboPool } from './fbo-pool.mjs';

const GL_FALLBACK = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  FRAMEBUFFER: 0x8d40,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER: 0x8ca9,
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
  FRAGMENT_SHADER: 0x8b30,
  VERTEX_SHADER: 0x8b31,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ACTIVE_TEXTURE: 0x84e0,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
});

function enumOf(gl, key) {
  const value = gl[key];
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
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

export const MAX_GAUSSIAN_KERNEL_RADIUS = 64;
export const MAX_GAUSSIAN_KERNEL_TAPS = MAX_GAUSSIAN_KERNEL_RADIUS * 2 + 1;

export function buildSeparableKernel(sigma, radius) {
  const s = Number(sigma);
  if (sigma === undefined || sigma === null || (Number.isFinite(s) && s <= 0)) {
    return [1];
  }
  if (!Number.isFinite(s)) {
    throw new RangeError(`buildSeparableKernel: sigma must be finite, got ${String(sigma)}`);
  }
  let r = radius === undefined ? Math.ceil(s * 3) : radius;
  if (!Number.isFinite(r) || r < 0) {
    throw new RangeError(`buildSeparableKernel: radius must be >= 0, got ${String(radius)}`);
  }
  r = Math.floor(r);
  if (r === 0) return [1];
  if (r > MAX_GAUSSIAN_KERNEL_RADIUS) {
    throw new RangeError(`buildSeparableKernel: radius ${r} exceeds maximum ${MAX_GAUSSIAN_KERNEL_RADIUS}`);
  }

  const denom = 2 * s * s;
  const weights = new Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i += 1) {
    const w = Math.exp(-(i * i) / denom);
    weights[i + r] = w;
    sum += w;
  }
  if (sum <= 0) return [1];
  for (let i = 0; i < weights.length; i += 1) {
    weights[i] = weights[i] / sum;
  }
  const half = (weights.length - 1) >> 1;
  for (let i = 1; i <= half; i += 1) {
    const sym = (weights[half - i] + weights[half + i]) / 2;
    weights[half - i] = sym;
    weights[half + i] = sym;
  }
  const sum2 = weights.reduce((a, b) => a + b, 0);
  const centerIdx = half;
  weights[centerIdx] += 1 - sum2;
  return weights;
}

export function buildDualKawasePasses(blurPx, levels = 2, baseSize) {
  const b = blurPx === undefined ? 0 : Number(blurPx);
  if (!Number.isFinite(b) || b < 0) {
    throw new RangeError(`buildDualKawasePasses: blurPx must be a non-negative finite number, got ${String(blurPx)}`);
  }
  if (!Number.isInteger(levels) || levels < 0) {
    throw new RangeError(`buildDualKawasePasses: levels must be a non-negative integer, got ${String(levels)}`);
  }
  const passes = [];
  const down = [];
  const up = [];
  const bw = baseSize && Number.isFinite(baseSize.width) ? baseSize.width : undefined;
  const bh = baseSize && Number.isFinite(baseSize.height) ? baseSize.height : undefined;

  if (b === 0 || levels === 0) {
    attachPlanMeta(passes, down, up, 0, b);
    return passes;
  }

  const effectiveLevels = levels;
  const strength = Math.max(0.5, Math.min(8, (b / 8) || 1));

  for (let i = 1; i <= effectiveLevels; i += 1) {
    const scale = 1 / 2 ** i;
    const p = {
      index: passes.length,
      type: 'downsample',
      kind: 'down',
      direction: 'down',
      level: i,
      scale,
      divisor: 2 ** i,
      offset: 0.5 + (i - 1) * 0.5 * strength,
      blurPx: b,
    };
    if (bw !== undefined) p.width = Math.max(1, Math.ceil(bw * scale));
    if (bh !== undefined) p.height = Math.max(1, Math.ceil(bh * scale));
    passes.push(p);
    down.push(p);
  }

  for (let i = effectiveLevels - 1; i >= 0; i -= 1) {
    const scale = i === 0 ? 1 : 1 / 2 ** i;
    const p = {
      index: passes.length,
      type: 'upsample',
      kind: 'up',
      direction: 'up',
      level: i + 1,
      targetLevel: i,
      scale,
      divisor: i === 0 ? 1 : 2 ** i,
      offset: 0.5 + i * 0.5 * strength,
      blurPx: b,
    };
    if (bw !== undefined) p.width = Math.max(1, Math.ceil(bw * scale));
    if (bh !== undefined) p.height = Math.max(1, Math.ceil(bh * scale));
    passes.push(p);
    up.push(p);
  }

  attachPlanMeta(passes, down, up, effectiveLevels, b);
  return passes;
}

function attachPlanMeta(passes, down, up, effectiveLevels, blurPx) {
  Object.defineProperties(passes, {
    passes: { value: passes, enumerable: false },
    down: { value: down, enumerable: false },
    downPasses: { value: down, enumerable: false },
    up: { value: up, enumerable: false },
    upPasses: { value: up, enumerable: false },
    levels: { value: effectiveLevels, enumerable: false },
    blurPx: { value: blurPx, enumerable: false },
  });
}

export function normalizeRect(rect, label = 'rect') {
  if (Array.isArray(rect) || ArrayBuffer.isView(rect)) {
    if (rect.length < 4) throw new RangeError(`${label}: array rect needs 4 numbers [x, y, width, height]`);
    return [Number(rect[0]), Number(rect[1]), Number(rect[2]), Number(rect[3])];
  }
  if (rect && typeof rect === 'object') {
    const x = rect.x !== undefined ? Number(rect.x) : Number(rect.left || 0);
    const y = rect.y !== undefined ? Number(rect.y) : Number(rect.top || 0);
    const w = rect.width !== undefined ? Number(rect.width) : Number(rect.w);
    const h = rect.height !== undefined ? Number(rect.height) : Number(rect.h);
    return [x, y, w, h];
  }
  throw new TypeError(`${label}: expected { x, y, width, height } or [x, y, width, height]`);
}

export function normalizeRadii(radius, width, height) {
  const maxR = Math.max(0, Math.min(width, height) / 2);
  const norm = (v) => Math.max(0, Math.min(maxR, Number(v) || 0));
  if (typeof radius === 'number') {
    const r = norm(radius);
    return [r, r, r, r];
  }
  if (Array.isArray(radius) || ArrayBuffer.isView(radius)) {
    if (radius.length === 4) return [norm(radius[0]), norm(radius[1]), norm(radius[2]), norm(radius[3])];
    if (radius.length === 1) return [norm(radius[0]), norm(radius[0]), norm(radius[0]), norm(radius[0])];
  }
  if (radius && typeof radius === 'object') {
    return [
      norm(radius.topLeft !== undefined ? radius.topLeft : radius.tl),
      norm(radius.topRight !== undefined ? radius.topRight : radius.tr),
      norm(radius.bottomRight !== undefined ? radius.bottomRight : radius.br),
      norm(radius.bottomLeft !== undefined ? radius.bottomLeft : radius.bl),
    ];
  }
  return [0, 0, 0, 0];
}

export function normalizeTintColor(tintColor) {
  if (tintColor === undefined || tintColor === null) return [0, 0, 0, 0];
  if (Array.isArray(tintColor) || ArrayBuffer.isView(tintColor)) {
    const r = Number(tintColor[0] || 0);
    const g = Number(tintColor[1] || 0);
    const b = Number(tintColor[2] || 0);
    const a = tintColor.length > 3 ? Number(tintColor[3]) : 1;
    const scale = Math.max(r, g, b) > 1.0001 ? 1 / 255 : 1;
    return [
      clamp01(r * scale),
      clamp01(g * scale),
      clamp01(b * scale),
      clamp01(Number.isFinite(a) ? a : 1),
    ];
  }
  if (typeof tintColor === 'string') {
    const hex = /^#([0-9a-f]{3,8})$/i.exec(tintColor.trim());
    if (hex) {
      let h = hex[1];
      if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
      const r = parseInt(h.slice(0, 2), 16) / 255;
      const g = parseInt(h.slice(2, 4), 16) / 255;
      const b = parseInt(h.slice(4, 6), 16) / 255;
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
  }
  if (typeof tintColor === 'object') {
    return normalizeTintColor([
      tintColor.r,
      tintColor.g,
      tintColor.b,
      tintColor.a !== undefined ? tintColor.a : 1,
    ]);
  }
  throw new TypeError('normalizeTintColor: unsupported tintColor format');
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function backdropFilterPassPlan({
  rect,
  radius = 0,
  blurPx = 0,
  viewportWidth,
  viewportHeight,
  levels = 2,
} = {}) {
  if (!rect) throw new TypeError('backdropFilterPassPlan: rect is required');
  const [rx, ry, rw, rh] = normalizeRect(rect, 'rect');
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw < 0 || rh < 0) {
    throw new RangeError(`backdropFilterPassPlan: invalid rect [${[rx, ry, rw, rh].join(', ')}]`);
  }
  const vw = Number(viewportWidth !== undefined ? viewportWidth : rw);
  const vh = Number(viewportHeight !== undefined ? viewportHeight : rh);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
    throw new RangeError(`backdropFilterPassPlan: viewportWidth/viewportHeight must be > 0, got ${String(vw)}x${String(vh)}`);
  }
  const b = blurPx === undefined || blurPx === null ? 0 : Number(blurPx);
  if (!Number.isFinite(b) || b < 0) {
    throw new RangeError(`backdropFilterPassPlan: blurPx must be >= 0, got ${String(blurPx)}`);
  }

  const clampedRect = [
    Math.max(0, Math.min(vw, rx)),
    Math.max(0, Math.min(vh, ry)),
    0,
    0,
  ];
  const right = Math.max(0, Math.min(vw, rx + rw));
  const bottom = Math.max(0, Math.min(vh, ry + rh));
  clampedRect[2] = Math.max(0, right - clampedRect[0]);
  clampedRect[3] = Math.max(0, bottom - clampedRect[1]);

  const reach = b > 0 ? Math.ceil(b * 1.5) + 2 : 2;
  const winX0 = Math.max(0, Math.floor(clampedRect[0] - reach));
  const winY0 = Math.max(0, Math.floor(clampedRect[1] - reach));
  const winX1 = Math.min(vw, Math.ceil(clampedRect[0] + clampedRect[2] + reach));
  const winY1 = Math.min(vh, Math.ceil(clampedRect[1] + clampedRect[3] + reach));
  const winW = Math.max(0, winX1 - winX0);
  const winH = Math.max(0, winY1 - winY0);
  const windowRect = [winX0, winY0, winW, winH];
  const empty = clampedRect[2] <= 0 || clampedRect[3] <= 0 || winW <= 0 || winH <= 0;

  const radii = normalizeRadii(radius, clampedRect[2], clampedRect[3]);
  const uvClamp = [
    clampedRect[0] / vw,
    clampedRect[1] / vh,
    (clampedRect[0] + clampedRect[2]) / vw,
    (clampedRect[1] + clampedRect[3]) / vh,
  ];
  const sourceUvRect = empty ? [0, 0, 0, 0] : [
    winX0 / vw,
    winY0 / vh,
    (winX0 + winW) / vw,
    (winY0 + winH) / vh,
  ];

  const chain = empty ? [] : buildDualKawasePasses(b, levels, { width: winW, height: winH });
  const passes = chain.map((p) => ({
    index: p.index,
    type: p.type,
    kind: p.kind,
    direction: p.direction,
    level: p.level,
    scale: p.scale,
    width: Math.max(1, Math.ceil(winW * p.scale)),
    height: Math.max(1, Math.ceil(winH * p.scale)),
    targetSize: [Math.max(1, Math.ceil(winW * p.scale)), Math.max(1, Math.ceil(winH * p.scale))],
    offset: p.offset,
  }));

  const downPasses = passes.filter((p) => p.kind === 'down');
  const upPasses = passes.filter((p) => p.kind === 'up');

  return {
    rect: [rx, ry, rw, rh],
    clampedRect,
    windowRect,
    region: windowRect,
    width: winW,
    height: winH,
    halfWidth: Math.max(1, Math.ceil(winW / 2)),
    halfHeight: Math.max(1, Math.ceil(winH / 2)),
    radius: radii[0],
    radii,
    blurPx: b,
    reach,
    levels: b > 0 ? levels : 0,
    viewportWidth: vw,
    viewportHeight: vh,
    uvClamp,
    kClamp: uvClamp,
    sourceUvRect,
    compositeUvRect: sourceUvRect,
    passes,
    downPasses,
    upPasses,
    empty,
    needsCopy: false,
  };
}

const FULLSCREEN_VERTEX = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const COPY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvClamp;
out vec4 outColor;
void main() {
  vec2 uv = clamp(v_uv, u_uvClamp.xy, u_uvClamp.zw);
  outColor = texture(u_texture, uv);
}
`;

const GAUSSIAN_HORIZONTAL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
uniform vec2 u_step;
uniform float u_weights[129];
uniform int u_radius;
uniform vec4 u_uvClamp;
out vec4 outColor;
void main() {
  vec2 uv = clamp(v_uv, u_uvClamp.xy, u_uvClamp.zw);
  vec4 sum = texture(u_texture, uv) * u_weights[u_radius];
  for (int i = 1; i <= 64; i++) {
    if (i > u_radius) break;
    float w = u_weights[u_radius - i] + u_weights[u_radius + i];
    vec2 offset = u_step * u_texelSize * float(i);
    vec2 lo = clamp(uv - offset, u_uvClamp.xy, u_uvClamp.zw);
    vec2 hi = clamp(uv + offset, u_uvClamp.xy, u_uvClamp.zw);
    sum += (texture(u_texture, lo) + texture(u_texture, hi)) * (w * 0.5);
  }
  outColor = sum;
}
`;

const GAUSSIAN_VERTICAL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
uniform vec2 u_step;
uniform float u_weights[129];
uniform int u_radius;
uniform vec4 u_uvClamp;
out vec4 outColor;
void main() {
  vec2 uv = clamp(v_uv, u_uvClamp.xy, u_uvClamp.zw);
  vec4 sum = texture(u_texture, uv) * u_weights[u_radius];
  for (int i = 1; i <= 64; i++) {
    if (i > u_radius) break;
    float w = u_weights[u_radius - i] + u_weights[u_radius + i];
    vec2 offset = u_step.yx * u_texelSize * float(i);
    vec2 lo = clamp(uv - offset, u_uvClamp.xy, u_uvClamp.zw);
    vec2 hi = clamp(uv + offset, u_uvClamp.xy, u_uvClamp.zw);
    sum += (texture(u_texture, lo) + texture(u_texture, hi)) * (w * 0.5);
  }
  outColor = sum;
}
`;

const DUAL_KAWASE_DOWN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
uniform float u_offset;
uniform vec4 u_uvClamp;
out vec4 outColor;
void main() {
  vec2 halfStep = u_texelSize * (u_offset + 0.5);
  vec2 uv = clamp(v_uv, u_uvClamp.xy, u_uvClamp.zw);
  vec4 sum = texture(u_texture, uv) * 4.0;
  sum += texture(u_texture, clamp(uv - halfStep, u_uvClamp.xy, u_uvClamp.zw));
  sum += texture(u_texture, clamp(uv + vec2(halfStep.x, -halfStep.y), u_uvClamp.xy, u_uvClamp.zw));
  sum += texture(u_texture, clamp(uv + vec2(-halfStep.x, halfStep.y), u_uvClamp.xy, u_uvClamp.zw));
  sum += texture(u_texture, clamp(uv + halfStep, u_uvClamp.xy, u_uvClamp.zw));
  outColor = sum / 8.0;
}
`;

const DUAL_KAWASE_UP_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec2 u_texelSize;
uniform float u_offset;
uniform vec4 u_uvClamp;
out vec4 outColor;
void main() {
  vec2 stepUv = u_texelSize * (u_offset + 0.5);
  vec2 uv = clamp(v_uv, u_uvClamp.xy, u_uvClamp.zw);
  vec4 sum = texture(u_texture, clamp(uv - vec2(2.0 * stepUv.x, 0.0), u_uvClamp.xy, u_uvClamp.zw));
  sum += texture(u_texture, clamp(uv - stepUv, u_uvClamp.xy, u_uvClamp.zw)) * 2.0;
  sum += texture(u_texture, clamp(uv + vec2(0.0, -2.0 * stepUv.y), u_uvClamp.xy, u_uvClamp.zw));
  sum += texture(u_texture, clamp(uv + vec2(-stepUv.x, 0.0), u_uvClamp.xy, u_uvClamp.zw)) * 2.0;
  sum += texture(u_texture, clamp(uv + vec2(0.0, stepUv.y), u_uvClamp.xy, u_uvClamp.zw)) * 2.0;
  sum += texture(u_texture, clamp(uv + vec2(2.0 * stepUv.x, 0.0), u_uvClamp.xy, u_uvClamp.zw));
  sum += texture(u_texture, clamp(uv + stepUv, u_uvClamp.xy, u_uvClamp.zw)) * 2.0;
  sum += texture(u_texture, clamp(uv + vec2(stepUv.x, -stepUv.y), u_uvClamp.xy, u_uvClamp.zw));
  outColor = sum / 12.0;
}
`;

const BACKDROP_COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_backdrop;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_rect;
uniform vec4 u_radius;
uniform vec2 u_viewport;
uniform vec4 u_tintColor;
uniform float u_opacity;
uniform float u_screenUv;
out vec4 outColor;

float roundedBoxSdf(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - (halfSize - vec2(r));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

float cornerRadiusFor(vec2 localPos, vec2 size) {
  float r = u_radius.x;
  if (localPos.x > size.x - r && localPos.y < r) r = u_radius.y;
  else if (localPos.x > size.x - r && localPos.y >= size.y - r) r = u_radius.z;
  else if (localPos.x <= r && localPos.y >= size.y - r) r = u_radius.w;
  return r;
}

void main() {
  vec2 frag = vec2(v_uv.x * u_viewport.x, (1.0 - v_uv.y) * u_viewport.y);
  vec2 localPos = frag - u_rect.xy;
  if (u_screenUv < 0.5) {
    localPos = v_uv * u_rect.zw;
  }
  float r = cornerRadiusFor(localPos, u_rect.zw);
  float d = roundedBoxSdf(localPos - u_rect.zw * 0.5, u_rect.zw * 0.5, r);
  float coverage = clamp(0.5 - d, 0.0, 1.0) * u_opacity;
  if (coverage <= 0.0) discard;
  vec2 uv = u_uvRect.xy + (u_screenUv < 0.5 ? v_uv : vec2(frag.x / u_viewport.x, 1.0 - frag.y / u_viewport.y)) * (u_uvRect.zw - u_uvRect.xy);
  vec4 bg = texture(u_texture, uv);
  vec4 src = mix(bg, u_tintColor, u_tintColor.a);
  float a = clamp(src.a * coverage, 0.0, 1.0);
  outColor = vec4(src.rgb * a, a);
}
`;

const GROUP_LAYER_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform float u_opacity;
uniform vec4 u_uvRect;
out vec4 outColor;
void main() {
  vec2 uv = u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy);
  vec4 src = texture(u_texture, uv);
  float a = clamp(src.a, 0.0, 1.0);
  vec3 straight = a > 0.0001 ? src.rgb / a : vec3(0.0);
  vec4 premul = vec4(straight * a, a) * u_opacity;
  outColor = premul;
}
`;

export const shaderSources = Object.freeze({
  fullscreenVertex: FULLSCREEN_VERTEX,
  vertex: FULLSCREEN_VERTEX,
  quadVertex: FULLSCREEN_VERTEX,
  copyFragment: COPY_FRAGMENT,
  gaussianHorizontalFragment: GAUSSIAN_HORIZONTAL_FRAGMENT,
  gaussianVerticalFragment: GAUSSIAN_VERTICAL_FRAGMENT,
  separableBlurHorizontalFragment: GAUSSIAN_HORIZONTAL_FRAGMENT,
  separableBlurVerticalFragment: GAUSSIAN_VERTICAL_FRAGMENT,
  dualKawaseDownFragment: DUAL_KAWASE_DOWN_FRAGMENT,
  dualKawaseUpFragment: DUAL_KAWASE_UP_FRAGMENT,
  backdropCompositeFragment: BACKDROP_COMPOSITE_FRAGMENT,
  roundedCompositeFragment: BACKDROP_COMPOSITE_FRAGMENT,
  groupLayerFragment: GROUP_LAYER_FRAGMENT,
});

export const shaders = shaderSources;

const PROGRAM_CACHE = new WeakMap();
const INTERNAL_POOLS = new WeakMap();

function getInternalPool(gl, maxWidth, maxHeight) {
  let pool = INTERNAL_POOLS.get(gl);
  if (!pool) {
    pool = createFboPool({ gl, maxWidth, maxHeight });
    INTERNAL_POOLS.set(gl, pool);
  }
  return pool;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (typeof gl.getShaderParameter === 'function') {
    const ok = gl.getShaderParameter(shader, enumOf(gl, 'COMPILE_STATUS'));
    if (ok === false) {
      const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : '';
      callIf(gl, 'deleteShader', shader);
      throw new Error(`blur: shader compile failed: ${String(log || '')}`);
    }
  }
  return shader;
}

function createProgram(gl, fragmentSource) {
  const program = gl.createProgram();
  const vs = compileShader(gl, enumOf(gl, 'VERTEX_SHADER'), FULLSCREEN_VERTEX);
  const fs = compileShader(gl, enumOf(gl, 'FRAGMENT_SHADER'), fragmentSource);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (typeof gl.deleteShader === 'function') {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
  }
  if (typeof gl.getProgramParameter === 'function') {
    const ok = gl.getProgramParameter(program, enumOf(gl, 'LINK_STATUS'));
    if (ok === false) {
      const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : '';
      callIf(gl, 'deleteProgram', program);
      throw new Error(`blur: program link failed: ${String(log || '')}`);
    }
  }
  return program;
}

export function createCompositePrograms(gl) {
  if (!gl || typeof gl.createProgram !== 'function' || typeof gl.createShader !== 'function') {
    return null;
  }
  let cached = PROGRAM_CACHE.get(gl);
  if (cached) return cached;
  const canLink = typeof gl.getProgramParameter === 'function' || typeof gl.attachShader === 'function';
  if (!canLink || typeof gl.attachShader !== 'function' || typeof gl.shaderSource !== 'function') {
    return null;
  }
  cached = {
    copy: createProgram(gl, COPY_FRAGMENT),
    gaussianH: createProgram(gl, GAUSSIAN_HORIZONTAL_FRAGMENT),
    gaussianV: createProgram(gl, GAUSSIAN_VERTICAL_FRAGMENT),
    down: createProgram(gl, DUAL_KAWASE_DOWN_FRAGMENT),
    up: createProgram(gl, DUAL_KAWASE_UP_FRAGMENT),
    composite: createProgram(gl, BACKDROP_COMPOSITE_FRAGMENT),
    locations: new Map(),
  };
  PROGRAM_CACHE.set(gl, cached);
  return cached;
}

function uniformLoc(gl, programObj, key, name) {
  let map = programObj.locations.get(key);
  if (!map) {
    map = new Map();
    programObj.locations.set(key, map);
  }
  if (map.has(name)) return map.get(name);
  const loc = typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(programObj[key], name) : null;
  map.set(name, loc);
  return loc;
}

function setUniform4f(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform4f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform4f(loc, v[0], v[1], v[2], v[3]);
}

function setUniform2f(gl, programs, key, name, x, y) {
  if (!programs || typeof gl.uniform2f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform2f(loc, x, y);
}

function setUniform1f(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1f(loc, v);
}

function setUniform1i(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1i !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1i(loc, v);
}

function setUniform1fv(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1fv !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1fv(loc, v);
}

function snapshotGLState(gl) {
  const fb = safeGetParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING')) || null;
  const vpRaw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
  const viewport = vpRaw && vpRaw.length >= 4 ? [vpRaw[0], vpRaw[1], vpRaw[2], vpRaw[3]] : null;
  const activeTex = safeGetParameter(gl, enumOf(gl, 'ACTIVE_TEXTURE'));
  const texBinding = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D')) || null;
  const prog = safeGetParameter(gl, enumOf(gl, 'CURRENT_PROGRAM')) || null;
  const vao = safeGetParameter(gl, enumOf(gl, 'VERTEX_ARRAY_BINDING')) || null;
  const blend = typeof gl.isEnabled === 'function' ? Boolean(callIf(gl, 'isEnabled', enumOf(gl, 'BLEND'))) : undefined;
  const blendParams = [
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_ALPHA')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_ALPHA')),
  ];
  return { fb, viewport, activeTex, texBinding, prog, vao, blend, blendParams };
}

function restoreGLState(gl, saved) {
  const fbTarget = enumOf(gl, 'FRAMEBUFFER');
  callIf(gl, 'bindFramebuffer', fbTarget, saved.fb);
  if (saved.viewport) {
    callIf(gl, 'viewport', saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
  }
  if (saved.activeTex !== undefined) {
    callIf(gl, 'activeTexture', saved.activeTex);
  }
  callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), saved.texBinding);
  if (saved.prog !== undefined || typeof gl.useProgram === 'function') {
    callIf(gl, 'useProgram', saved.prog || null);
  }
  if (saved.vao !== undefined || typeof gl.bindVertexArray === 'function') {
    callIf(gl, 'bindVertexArray', saved.vao || null);
  }
  if (saved.blend !== undefined) {
    if (saved.blend) callIf(gl, 'enable', enumOf(gl, 'BLEND'));
    else callIf(gl, 'disable', enumOf(gl, 'BLEND'));
  }
  if (saved.blendParams[0] !== undefined && saved.blendParams[0] !== null && typeof gl.blendFuncSeparate === 'function') {
    const [sRGB, dRGB, sA, dA] = saved.blendParams.map((v, i) => (v === undefined || v === null ? (i % 2 === 0 ? enumOf(gl, 'ONE') : enumOf(gl, 'ONE_MINUS_SRC_ALPHA')) : v));
    callIf(gl, 'blendFuncSeparate', sRGB, dRGB, sA, dA);
  }
}

function drawQuad(gl, state, count = 4) {
  callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, count);
  state.drawCalls += 1;
}

export function runBackdropPass(options = {}) {
  const {
    gl,
    sourceTexture = null,
    region,
    radius = 0,
    blurPx = 0,
    tintColor = [0, 0, 0, 0],
    levels = 2,
  } = options;
  if (!gl || typeof gl !== 'object') throw new TypeError('runBackdropPass: gl is required');
  const fboPool = options.fboPool || null;

  const vpRaw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
  const viewportWidth = options.viewportWidth !== undefined
    ? options.viewportWidth
    : vpRaw && vpRaw.length >= 4
      ? vpRaw[2]
      : undefined;
  const viewportHeight = options.viewportHeight !== undefined
    ? options.viewportHeight
    : vpRaw && vpRaw.length >= 4
      ? vpRaw[3]
      : undefined;

  const plan = backdropFilterPassPlan({
    rect: region,
    radius,
    blurPx,
    viewportWidth,
    viewportHeight,
    levels,
  });
  plan.needsCopy = !sourceTexture;

  const result = {
    passCount: 0,
    drawCalls: 0,
    skipped: false,
    blurPx: plan.blurPx,
    region: plan.windowRect,
    windowRect: plan.windowRect,
    clampedRect: plan.clampedRect,
    uvClamp: plan.uvClamp,
    sourceUvRect: plan.sourceUvRect,
    passes: [],
    acquired: 0,
    released: 0,
    tintColor: normalizeTintColor(tintColor),
    plan,
  };

  if (plan.empty) {
    result.skipped = true;
    return result;
  }

  const maxW = Math.max(plan.viewportWidth, plan.windowRect[2] || 1);
  const maxH = Math.max(plan.viewportHeight, plan.windowRect[3] || 1);
  const pool = fboPool || getInternalPool(gl, Math.max(maxW, 64), Math.max(maxH, 64));

  const saved = snapshotGLState(gl);
  const acquiredHandles = [];
  const state = { drawCalls: 0 };

  const acquireTracked = (w, h) => {
    const handle = pool.acquire({ width: w, height: h, needDepth: false });
    acquiredHandles.push(handle);
    result.acquired += 1;
    return handle;
  };

  try {
    const [wx, wy, ww, wh] = plan.windowRect;
    const halfW = plan.halfWidth;
    const halfH = plan.halfHeight;
    const uvWindow = plan.sourceUvRect;
    const noClamp = [0, 0, 1, 1];
    const windowClamp = [0, 0, 1, 1];
    const tint = result.tintColor;

    const programs = options.programs || createCompositePrograms(gl);
    const framebufferTarget = enumOf(gl, 'FRAMEBUFFER');
    const drawFramebufferTarget = enumOf(gl, 'DRAW_FRAMEBUFFER') || framebufferTarget;
    const textureTarget = enumOf(gl, 'TEXTURE_2D');
    const texture0 = enumOf(gl, 'TEXTURE0');

    const bindDrawTarget = (handle, width, height) => {
      gl.bindFramebuffer(framebufferTarget, handle ? handle.framebuffer : null);
      if (handle && handle.framebuffer && framebufferTarget !== drawFramebufferTarget && typeof gl.bindFramebuffer === 'function') {
        gl.bindFramebuffer(drawFramebufferTarget, handle.framebuffer);
      }
      callIf(gl, 'viewport', 0, 0, width, height);
      if (typeof gl.disable === 'function') {
        callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
      }
    };

    const bindInput = (unit, tex) => {
      callIf(gl, 'activeTexture', texture0 + unit);
      callIf(gl, 'bindTexture', textureTarget, tex);
    };

    const drawPassTo = (kind, dstHandle, dstW, dstH, srcTex, extraUniforms) => {
      bindDrawTarget(dstHandle, dstW, dstH);
      callIf(gl, 'useProgram', programs ? programs[kind] : null);
      if (typeof gl.disable === 'function') callIf(gl, 'disable', enumOf(gl, 'BLEND'));
      bindInput(0, srcTex);
      setUniform1i(gl, programs, kind, 'u_texture', 0);
      setUniform2f(gl, programs, kind, 'u_texelSize', 1 / Math.max(1, extraUniforms.srcW || dstW), 1 / Math.max(1, extraUniforms.srcH || dstH));
      setUniform4f(gl, programs, kind, 'u_uvClamp', extraUniforms.uvClamp || windowClamp);
      setUniform1f(gl, programs, kind, 'u_offset', extraUniforms.offset || 0.5);
      if (extraUniforms.weights) {
        setUniform1fv(gl, programs, kind, 'u_weights', extraUniforms.weights);
        if (typeof gl.uniform1i === 'function' && programs) {
          const loc = uniformLoc(gl, programs, kind, 'u_radius');
          if (loc !== null && loc !== undefined) gl.uniform1i(loc, extraUniforms.kernelRadius);
        }
        setUniform2f(gl, programs, kind, 'u_step', extraUniforms.stepX || 0, extraUniforms.stepY || 0);
      }
      drawQuad(gl, state);
      result.passCount += 1;
      result.passes.push({
        kind,
        passType: extraUniforms.passType || kind,
        width: dstW,
        height: dstH,
        target: dstHandle || 'screen',
      });
    };

    let currentSourceTex = sourceTexture;
    let currentW = ww;
    let currentH = wh;

    if (sourceTexture) {
      const h0 = acquireTracked(halfW, halfH);
      drawPassTo('copy', h0, halfW, halfH, sourceTexture, {
        srcW: plan.viewportWidth,
        srcH: plan.viewportHeight,
        uvClamp: uvWindow,
        passType: 'snapshot-downsample',
      });
      currentSourceTex = h0.texture;
      currentW = halfW;
      currentH = halfH;
    } else {
      const snap = acquireTracked(ww, wh);
      gl.bindFramebuffer(framebufferTarget, snap.framebuffer);
      callIf(gl, 'viewport', 0, 0, ww, wh);
      const srcRegionX = wx;
      const srcRegionY = Math.max(0, plan.viewportHeight - (wy + wh));
      if (typeof gl.copyTexSubImage2D === 'function') {
        callIf(gl, 'bindTexture', textureTarget, snap.texture);
        gl.copyTexSubImage2D(textureTarget, 0, 0, 0, srcRegionX, srcRegionY, ww, wh);
      } else if (typeof gl.blitFramebuffer === 'function') {
        gl.bindFramebuffer(framebufferTarget, null);
        gl.bindFramebuffer(drawFramebufferTarget, snap.framebuffer);
        gl.blitFramebuffer(srcRegionX, plan.viewportHeight - wy - wh, srcRegionX + ww, plan.viewportHeight - wy, 0, 0, ww, wh, enumOf(gl, 'COLOR_BUFFER_BIT'), enumOf(gl, 'NEAREST') || 0x2600);
      }
      const h0 = acquireTracked(halfW, halfH);
      drawPassTo('copy', h0, halfW, halfH, snap.texture, {
        srcW: ww,
        srcH: wh,
        uvClamp: noClamp,
        passType: 'window-snapshot',
      });
      currentSourceTex = h0.texture;
      currentW = halfW;
      currentH = halfH;
    }

    if (plan.blurPx > 0) {
      const useDualKawase = options.algorithm !== 'gaussian';
      if (useDualKawase) {
        const chain = buildDualKawasePasses(plan.blurPx, plan.levels, { width: currentW, height: currentH });
        let srcTex = currentSourceTex;
        let srcW = currentW;
        let srcH = currentH;
        let prevHandle = null;
        for (let i = 0; i < chain.length; i += 1) {
          const step = chain[i];
          const targetW = step.width || Math.max(1, Math.round(currentW * step.scale));
          const targetH = step.height || Math.max(1, Math.round(currentH * step.scale));
          const dst = acquireTracked(targetW, targetH);
          drawPassTo(step.direction === 'down' ? 'down' : 'up', dst, targetW, targetH, srcTex, {
            srcW,
            srcH,
            offset: step.offset,
            uvClamp: windowClamp,
            passType: step.type,
          });
          srcTex = dst.texture;
          srcW = targetW;
          srcH = targetH;
          prevHandle = dst;
          void prevHandle;
        }
        currentSourceTex = srcTex;
        currentW = srcW;
        currentH = srcH;
      } else {
        const kernel = buildSeparableKernel(plan.blurPx / 2);
        const r = (kernel.length - 1) >> 1;
        const pingA = acquireTracked(currentW, currentH);
        const pingB = acquireTracked(currentW, currentH);
        drawPassTo('gaussianH', pingA, currentW, currentH, currentSourceTex, {
          srcW: currentW,
          srcH: currentH,
          weights: new Float32Array(kernel),
          kernelRadius: r,
          stepX: 1,
          stepY: 0,
          uvClamp: windowClamp,
          passType: 'gaussian-horizontal',
        });
        drawPassTo('gaussianV', pingB, currentW, currentH, pingA.texture, {
          srcW: currentW,
          srcH: currentH,
          weights: new Float32Array(kernel),
          kernelRadius: r,
          stepX: 0,
          stepY: 1,
          uvClamp: windowClamp,
          passType: 'gaussian-vertical',
        });
        currentSourceTex = pingB.texture;
      }
    }

    const targetFramebuffer = options.targetFramebuffer !== undefined ? options.targetFramebuffer : saved.fb || null;
    callIf(gl, 'activeTexture', texture0);
    gl.bindFramebuffer(framebufferTarget, targetFramebuffer);
    const dstVx = targetFramebuffer ? (options.targetViewport ? options.targetViewport[0] : 0) : saved.viewport ? saved.viewport[0] : 0;
    const dstVy = targetFramebuffer ? (options.targetViewport ? options.targetViewport[1] : 0) : saved.viewport ? saved.viewport[1] : 0;
    const dstVw = targetFramebuffer
      ? (options.targetViewport ? options.targetViewport[2] : ww)
      : saved.viewport ? saved.viewport[2] : plan.viewportWidth;
    const dstVh = targetFramebuffer
      ? (options.targetViewport ? options.targetViewport[3] : wh)
      : saved.viewport ? saved.viewport[3] : plan.viewportHeight;

    if (targetFramebuffer) {
      const localVp = [0, 0, Math.max(1, dstVw), Math.max(1, dstVh)];
      callIf(gl, 'viewport', localVp[0], localVp[1], localVp[2], localVp[3]);
    } else {
      callIf(gl, 'viewport', dstVx, dstVy, dstVw, dstVh);
    }

    if (typeof gl.enable === 'function' && typeof gl.blendFuncSeparate === 'function') {
      callIf(gl, 'enable', enumOf(gl, 'BLEND'));
      gl.blendFuncSeparate(enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'));
    }

    callIf(gl, 'useProgram', programs ? programs.composite : null);
    bindInput(0, currentSourceTex);
    setUniform1i(gl, programs, 'composite', 'u_texture', 0);
    setUniform1i(gl, programs, 'composite', 'u_backdrop', 0);
    setUniform4f(gl, programs, 'composite', 'u_uvRect', [0, 0, 1, 1]);
    setUniform4f(gl, programs, 'composite', 'u_rect', plan.clampedRect);
    setUniform4f(gl, programs, 'composite', 'u_radius', plan.radii);
    setUniform2f(gl, programs, 'composite', 'u_viewport', dstVw, dstVh);
    setUniform4f(gl, programs, 'composite', 'u_tintColor', tint);
    setUniform1f(gl, programs, 'composite', 'u_opacity', options.opacity !== undefined ? Number(options.opacity) : 1);
    setUniform1f(gl, programs, 'composite', 'u_screenUv', targetFramebuffer ? 0 : 1);
    drawQuad(gl, state);
    result.passCount += 1;
    result.passes.push({
      kind: 'composite',
      passType: 'rounded-backdrop-composite',
      width: plan.clampedRect[2],
      height: plan.clampedRect[3],
      target: targetFramebuffer || 'default-framebuffer',
    });

    result.drawCalls = state.drawCalls;
    result.texture = currentSourceTex;
    return result;
  } finally {
    for (let i = acquiredHandles.length - 1; i >= 0; i -= 1) {
      try {
        pool.release(acquiredHandles[i]);
        result.released += 1;
      } catch {
        // pool may have been resized/disposed externally
      }
    }
    restoreGLState(gl, saved);
  }
}
