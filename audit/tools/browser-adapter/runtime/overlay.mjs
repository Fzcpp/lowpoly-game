// Audit WebGL2 UI 覆盖层运行时（自包含单文件浏览器 ES module，零外部 import）。
//
// 设计：在原游戏 DOM 上方叠一张透明全屏 WebGL2 canvas，把原 DOM 的面板背景与文字
// 用 Audit 自己的批渲染器重绘一遍；DOM 本体保持正常文档流与尺寸，图片/3D canvas/
// SVG 等元素原样保留在 DOM 中显示与交互。隐藏 DOM 背景/文字色与绘制发生在同一个
// 同步任务内（先撤上一轮标记 → 同步读原始样式 → 重新标记 → 同帧绘制），浏览器只会
// 呈现最终态，不会出现重影或闪烁。WebGL2 不可用时 fail-open：不隐藏任何 DOM。

const MODE = 'audit-webgl2-ui-overlay';
const CANVAS_ID = 'audit-ui-canvas';
const BADGE_ID = 'audit-ui-badge';
const MARK_B = 'data-au-b';
const MARK_T = 'data-au-t';

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'BASE']);
const RETAINED_TAGS = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'INPUT', 'TEXTAREA', 'SELECT', 'IFRAME', 'OBJECT', 'EMBED', 'AUDIO']);
const TEXT_SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'TEXTAREA', 'NOSCRIPT', 'TEMPLATE', 'TITLE']);

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

const NAMED_COLORS = {
  black: [0, 0, 0, 1], white: [255, 255, 255, 1], red: [255, 0, 0, 1], green: [0, 128, 0, 1],
  blue: [0, 0, 255, 1], yellow: [255, 255, 0, 1], cyan: [0, 255, 255, 1], aqua: [0, 255, 255, 1],
  magenta: [255, 0, 255, 1], fuchsia: [255, 0, 255, 1], orange: [255, 165, 0, 1], purple: [128, 0, 128, 1],
  gray: [128, 128, 128, 1], grey: [128, 128, 128, 1], silver: [192, 192, 192, 1], gold: [255, 215, 0, 1],
  pink: [255, 192, 203, 1], lime: [0, 255, 0, 1], maroon: [128, 0, 0, 1], navy: [0, 0, 128, 1],
  olive: [128, 128, 0, 1], teal: [0, 128, 128, 1], transparent: [0, 0, 0, 0],
};

function hslToRgb(h, s, l) {
  const hue = (((h % 360) + 360) % 360) / 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return [clamp01(f(hue + 1 / 3)) * 255, clamp01(f(hue)) * 255, clamp01(f(hue - 1 / 3)) * 255];
}

// 解析 CSS 颜色为 [r,g,b,a]（0..1 直 alpha）；不支持返回 null。
export function parseColor(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().toLowerCase();
  if (!s) return null;
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, s)) {
    const c = NAMED_COLORS[s];
    return [c[0] / 255, c[1] / 255, c[2] / 255, c[3]];
  }
  const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/);
  if (hex) {
    const h = hex[1];
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16); const g = parseInt(h[1] + h[1], 16); const b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return [r / 255, g / 255, b / 255, a];
    }
    const r = parseInt(h.slice(0, 2), 16); const g = parseInt(h.slice(2, 4), 16); const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return [r / 255, g / 255, b / 255, a];
  }
  const fn = s.match(/^(rgba?|hsla?)\(([^)]*)\)$/);
  if (fn) {
    const inner = fn[2].replace('/', ',');
    const parts = inner.split(/[\s,]+/).filter(Boolean);
    if (parts.length >= 3) {
      const alphaOf = (p) => (p.endsWith('%') ? parseFloat(p) / 100 : parseFloat(p));
      let r; let g; let b;
      if (fn[1].startsWith('hsl')) {
        const hue = parseFloat(parts[0]);
        const sat = parts[1].endsWith('%') ? parseFloat(parts[1]) / 100 : parseFloat(parts[1]);
        const lit = parts[2].endsWith('%') ? parseFloat(parts[2]) / 100 : parseFloat(parts[2]);
        const rgb = hslToRgb(hue, sat, lit);
        r = rgb[0] / 255; g = rgb[1] / 255; b = rgb[2] / 255;
      } else {
        const chan = (p) => (p.endsWith('%') ? parseFloat(p) / 100 : parseFloat(p) / 255);
        r = chan(parts[0]); g = chan(parts[1]); b = chan(parts[2]);
      }
      const a = parts.length >= 4 ? alphaOf(parts[3]) : 1;
      if ([r, g, b, a].every((v) => Number.isFinite(v))) return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
    }
  }
  return null;
}

function splitTopLevel(text, sep) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || out.length) out.push(cur);
  return out;
}

const GRAD_DIRS = {
  'to top': 0, 'to right': 90, 'to bottom': 180, 'to left': 270,
  'to top right': 45, 'to right top': 45, 'to bottom right': 135, 'to right bottom': 135,
  'to bottom left': 225, 'to left bottom': 225, 'to top left': 315, 'to left top': 315,
};

function parseStopColorToken(stopText) {
  const s = stopText.trim();
  const fn = s.match(/^(rgba?\([^)]*\)|hsla?\([^)]*\))/i);
  if (fn) return { color: parseColor(fn[1]), rest: s.slice(fn[1].length) };
  const hex = s.match(/^(#[0-9a-f]{3,8})\b/i);
  if (hex) return { color: parseColor(hex[1]), rest: s.slice(hex[1].length) };
  const word = s.match(/^([a-z]+)/i);
  if (word) return { color: parseColor(word[1]), rest: s.slice(word[1].length) };
  return { color: null, rest: s };
}

// 解析 linear-gradient(...) 为 {angleDeg, stops:[{color,pos}]}；pos 0..1 已补全单调。
export function parseLinearGradient(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(/linear-gradient\(([\s\S]*)\)\s*$/i);
  if (!m) return null;
  const parts = splitTopLevel(m[1], ',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  let angleDeg = 180; // CSS 默认 to bottom
  let startIdx = 0;
  const first = parts[0].toLowerCase().replace(/\s+/g, ' ');
  const dirMatch = GRAD_DIRS[first];
  const angMatch = first.match(/^(-?[\d.]+)(deg|rad|grad|turn)$/);
  if (dirMatch !== undefined) {
    angleDeg = dirMatch;
    startIdx = 1;
  } else if (angMatch) {
    const v = parseFloat(angMatch[1]);
    if (angMatch[2] === 'rad') angleDeg = (v * 180) / Math.PI;
    else if (angMatch[2] === 'grad') angleDeg = v * 0.9;
    else if (angMatch[2] === 'turn') angleDeg = v * 360;
    else angleDeg = v;
    startIdx = 1;
  }
  const stops = [];
  for (let i = startIdx; i < parts.length; i += 1) {
    const parsed = parseStopColorToken(parts[i]);
    if (!parsed.color) continue;
    let pos = null;
    const posMatch = parsed.rest.trim().match(/^(-?[\d.]+)(%|px)?/);
    if (posMatch) {
      const pv = parseFloat(posMatch[1]);
      pos = pv / 100; // % 转 0..1；px 走 posPx 由 gradientColorAt 按当前长度换算
    }
    stops.push({ color: parsed.color, pos: posMatch && posMatch[2] === 'px' ? null : pos, posPx: posMatch && posMatch[2] === 'px' ? parseFloat(posMatch[1]) : null });
  }
  if (!stops.length) return null;
  if (stops[0].pos === null) stops[0].pos = 0;
  if (stops[stops.length - 1].pos === null) stops[stops.length - 1].pos = 1;
  let i = 0;
  while (i < stops.length) {
    if (stops[i].pos !== null) { i += 1; continue; }
    let j = i;
    while (j < stops.length && stops[j].pos === null) j += 1;
    const p0 = stops[i - 1].pos;
    const p1 = stops[j].pos;
    const span = j - i + 1;
    for (let k = i; k < j; k += 1) stops[k].pos = p0 + ((p1 - p0) * (k - i + 1)) / span;
    i = j;
  }
  for (let k = 1; k < stops.length; k += 1) {
    if (stops[k].pos < stops[k - 1].pos) stops[k].pos = stops[k - 1].pos;
  }
  return { angleDeg: ((angleDeg % 360) + 360) % 360, stops };
}

function resolvedStopPositions(grad, lenPx) {
  const stops = grad.stops;
  const len = Math.max(1, lenPx || 1);
  const pos = stops.map((s) => (s.pos !== null && s.pos !== undefined
    ? s.pos
    : (s.posPx !== null && s.posPx !== undefined ? s.posPx / len : null)));
  if (pos[0] === null) pos[0] = 0;
  if (pos[pos.length - 1] === null) pos[pos.length - 1] = 1;
  let i = 0;
  while (i < pos.length) {
    if (pos[i] !== null) { i += 1; continue; }
    let j = i;
    while (j < pos.length && pos[j] === null) j += 1;
    const p0 = pos[i - 1];
    const p1 = pos[j];
    const span = j - i + 1;
    for (let k = i; k < j; k += 1) pos[k] = p0 + ((p1 - p0) * (k - i + 1)) / span;
    i = j;
  }
  for (let k = 1; k < pos.length; k += 1) {
    if (pos[k] < pos[k - 1]) pos[k] = pos[k - 1];
  }
  return pos;
}

function gradientColorAt(grad, t, lenPx) {
  const stops = grad.stops;
  const pos = resolvedStopPositions(grad, lenPx);
  const tt = clamp01(t);
  if (tt <= pos[0]) return stops[0].color.slice();
  const lastIdx = stops.length - 1;
  if (tt >= pos[lastIdx]) return stops[lastIdx].color.slice();
  for (let i = 1; i < stops.length; i += 1) {
    if (tt <= pos[i]) {
      const f = clamp01((tt - pos[i - 1]) / Math.max(1e-6, pos[i] - pos[i - 1]));
      const pa = stops[i - 1].color; const pb = stops[i].color;
      const alpha = pa[3] + (pb[3] - pa[3]) * f;
      if (alpha <= 1e-4) return [0, 0, 0, 0];
      const r = (pa[0] * pa[3] + (pb[0] * pb[3] - pa[0] * pa[3]) * f) / alpha;
      const g = (pa[1] * pa[3] + (pb[1] * pb[3] - pa[1] * pa[3]) * f) / alpha;
      const bch = (pa[2] * pa[3] + (pb[2] * pb[3] - pa[2] * pa[3]) * f) / alpha;
      return [clamp01(r), clamp01(g), clamp01(bch), clamp01(alpha)];
    }
  }
  return stops[lastIdx].color.slice();
}

const VS_COMMON = [
  'precision mediump float;',
  'uniform vec2 uViewport;',
  'attribute vec2 aPos;',
  'attribute vec2 aLocal;',   // box: 局部像素坐标(corner*size)；text: uv
  'attribute vec4 aColor;',
  'attribute vec2 aSizeR;',
  'varying vec2 vLocal;',
  'varying vec4 vColor;',
  'varying vec2 vSizeR;',
  'void main(){',
  '  vLocal = aLocal;',
  '  vColor = aColor;',
  '  vSizeR = aSizeR;',
  '  vec2 clip = vec2(aPos.x / uViewport.x * 2.0 - 1.0, 1.0 - aPos.y / uViewport.y * 2.0);',
  '  gl_Position = vec4(clip, 0.0, 1.0);',
  '}',
].join('\n');

const BOX_FS_SRC = [
  'precision mediump float;',
  'varying vec2 vLocal;',   // 局部像素坐标 (0..w, 0..h)
  'varying vec2 vSizeR;',   // (w, radius)
  'varying vec4 vColor;',
  'void main(){',
  '  vec2 p = vLocal;',
  '  vec2 halfSize = vec2(vSizeR.x * 0.5);',
  '  float r = min(vSizeR.y, min(halfSize.x, halfSize.y));',
  '  vec2 q = abs(p - halfSize) - (halfSize - vec2(r));',
  '  float d = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;',
  '  float cov = clamp(0.5 - d, 0.0, 1.0);',
  '  float a = vColor.a * cov;',
  '  gl_FragColor = vec4(vColor.rgb * a, a);',
  '}',
].join('\n');

const TEX_FS_SRC = [
  'precision mediump float;',
  'uniform sampler2D uTex;',
  'varying vec2 vLocal;',
  'varying vec4 vColor;',
  'varying vec2 vSizeR;',
  'void main(){',
  '  vec4 tex = texture2D(uTex, vLocal);',
  '  float a = tex.a * vColor.a;',
  '  gl_FragColor = vec4(vColor.rgb * a, a);',
  '}',
].join('\n');

function compileProgram(gl, fragSrc) {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, VS_COMMON);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    throw new Error('顶点着色器编译失败：' + gl.getShaderInfoLog(vs));
  }
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, fragSrc);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    throw new Error('片元着色器编译失败：' + gl.getShaderInfoLog(fs));
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error('着色器链接失败：' + gl.getProgramInfoLog(prog));
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  return prog;
}

// ---------------------------------------------------------------------------
// 字形图集：shelf 装箱多页 2D canvas 纹理，按字体键 + 字符缓存。
// ---------------------------------------------------------------------------

const ATLAS_W = 2048;
const ATLAS_H = 2048;
const GLYPH_PAD = 4;

class GlyphAtlas {
  constructor(gl, dpr) {
    this.gl = gl;
    this.dpr = dpr;
    this.pages = []; // {canvas, ctx, tex, shelfY, shelfX, shelfH, fontPx}
    this.cache = new Map(); // fontKey + char -> glyph
    this.measureCtx = document.createElement('canvas').getContext('2d');
    this.dirtyPages = new Set();
  }

  ensurePage(fontPx) {
    const page = {
      canvas: document.createElement('canvas'),
      tex: null,
      shelfY: 0,
      shelfX: 0,
      shelfH: 0,
      fontPx,
    };
    page.canvas.width = ATLAS_W;
    page.canvas.height = ATLAS_H;
    page.ctx = page.canvas.getContext('2d');
    page.ctx.clearRect(0, 0, ATLAS_W, ATLAS_H);
    page.tex = this.gl.createTexture();
    this.gl.bindTexture(this.gl.TEXTURE_2D, page.tex);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MIN_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_MAG_FILTER, this.gl.LINEAR);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_S, this.gl.CLAMP_TO_EDGE);
    this.gl.texParameteri(this.gl.TEXTURE_2D, this.gl.TEXTURE_WRAP_T, this.gl.CLAMP_TO_EDGE);
    this.gl.texImage2D(this.gl.TEXTURE_2D, 0, this.gl.RGBA, this.gl.RGBA, this.gl.UNSIGNED_BYTE, page.canvas);
    this.pages.push(page);
    return page;
  }

  glyph(fontKey, ch, fontCss, fontPxCss) {
    const key = fontKey + '' + ch;
    const hit = this.cache.get(key);
    if (hit) return hit;

    const dpr = this.dpr;
    const fontPx = Math.max(6, Math.round(fontPxCss * dpr));
    const ctx = this.measureCtx;
    ctx.font = fontCss(fontPx);
    const metrics = ctx.measureText(ch);
    const advanceCss = metrics.width / dpr;
    const cellW = Math.ceil(metrics.width) + GLYPH_PAD * 2;
    const cellH = Math.ceil(fontPx * 1.5);
    const baselineInCell = Math.ceil(fontPx * 0.85);
    let page = this.pages[this.pages.length - 1];
    if (!page || cellW > ATLAS_W) page = this.ensurePage(fontPx);
    if (page.shelfX + cellW > ATLAS_W) {
      page.shelfY += page.shelfH;
      page.shelfX = 0;
      page.shelfH = 0;
    }
    if (page.shelfY + cellH > ATLAS_H) {
      page = this.ensurePage(fontPx);
      page.shelfH = cellH;
    }
    if (cellW > ATLAS_W) return null;
    page.shelfH = Math.max(page.shelfH, cellH);
    const x = page.shelfX;
    const y = page.shelfY;
    page.shelfX += cellW;

    const importFrom = (pctx) => {
      pctx.font = fontCss(fontPx);
      pctx.textBaseline = 'alphabetic';
      pctx.fillStyle = '#ffffff';
      pctx.fillText(ch, x + GLYPH_PAD, y + baselineInCell);
    };
    importFrom(page.ctx);
    this.dirtyPages.add(page);
    const glyph = {
      page,
      u0: x / ATLAS_W,
      v0: y / ATLAS_H,
      u1: (x + cellW) / ATLAS_W,
      v1: (y + cellH) / ATLAS_H,
      cellWcss: cellW / dpr,
      cellHcss: cellH / dpr,
      baselineCss: baselineInCell / dpr,
      padCss: GLYPH_PAD / dpr,
      advanceCss,
      bearingCss: (metrics.actualBoundingBoxLeft || 0) / dpr,
    };
    this.cache.set(key, glyph);
    return glyph;
  }

  flush() {
    if (!this.dirtyPages.size) return;
    const gl = this.gl;
    for (const page of this.dirtyPages) {
      gl.bindTexture(gl.TEXTURE_2D, page.tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas);
    }
    this.dirtyPages.clear();
  }

  measureRun(fontCss, fontPxCss, text) {
    const ctx = this.measureCtx;
    ctx.font = fontCss(Math.max(6, Math.round(fontPxCss * this.dpr)));
    return ctx.measureText(text).width / this.dpr;
  }
}

// ---------------------------------------------------------------------------
// 快照读取：撤标记 → 同步读原始样式 → 重新判定（标记在绘制时统一打）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 快照读取：撤标记 → 同步读原始样式 → 重新判定（标记在绘制时统一打）
// ---------------------------------------------------------------------------

function isSkippedSubtree(el) {
  if (!el || el.nodeType !== 1) return true;
  const tag = el.tagName || '';
  if (SKIP_TAGS.has(tag)) return true;
  if (el.id === CANVAS_ID || el.id === BADGE_ID) return true;
  if (el.closest && el.closest('#' + BADGE_ID)) return true;
  return false;
}

function hasRetainedDescendant(el) {
  const list = el.querySelectorAll ? el.querySelectorAll('img, svg, canvas, video') : [];
  for (let i = 0; i < list.length; i += 1) {
    const d = list[i];
    if (d.id === CANVAS_ID) continue;
    const r = d.getBoundingClientRect();
    if (r.width >= 1 && r.height >= 1) return true;
  }
  return false;
}

function parsePx(v, fallback) {
  const n = parseFloat(v || '');
  return Number.isFinite(n) ? n : fallback;
}

function cornerRadius(styles, rect) {
  const vals = [
    parsePx(styles.borderTopLeftRadius, 0),
    parsePx(styles.borderTopRightRadius, 0),
    parsePx(styles.borderBottomRightRadius, 0),
    parsePx(styles.borderBottomLeftRadius, 0),
  ].filter((v) => v > 0);
  if (!vals.length) return 0;
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return Math.min(avg, rect.width / 2, rect.height / 2);
}

function gradientDirection(angleDeg, w, h) {
  const rad = (angleDeg * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad); // CSS 0deg = to top，y 向下为正
  const len = Math.abs(w * dx) + Math.abs(h * dy);
  if (len <= 1e-6) return { dx: 0, dy: 1, len: 1 };
  return { dx, dy, len };
}

// 特殊文字（渐变裁字 / 描边字）留 DOM 原生绘制：填充渐变与描边由浏览器完成最还原。
function hasNativeText(styles) {
  if (!styles) return false;
  if (styles.backgroundClip === 'text' || styles.webkitBackgroundClip === 'text') return true;
  return parsePx(styles.webkitTextStrokeWidth || '', 0) > 0;
}

function isBackdropNative(styles) {
  const bf = (styles && (styles.backdropFilter || styles.webkitBackdropFilter)) || '';
  return !!bf && bf !== 'none';
}

// 动画中或线性部分非恒等（旋转/斜切/缩放）的元素整棵保留原生，避免动画滞后重影。
// 纯平移且无动画的元素 rect 已是最终位置，可照常由覆盖层绘制。
function isTransformNative(styles) {
  const t = (styles && styles.transform) || '';
  if (!t || t === 'none') return false;
  const anim = styles.animationName || '';
  if (anim && anim !== 'none') return true;
  const m = t.match(/^matrix\(([^)]+)\)$/);
  if (!m) return true;
  const v = m[1].split(',').map((s) => parseFloat(s));
  if (v.length !== 6 || v.some((x) => !Number.isFinite(x))) return true;
  const linearIdentity = Math.abs(v[0] - 1) < 1e-6 && Math.abs(v[1]) < 1e-6 &&
    Math.abs(v[2]) < 1e-6 && Math.abs(v[3] - 1) < 1e-6;
  return !linearIdentity;
}

function firstBackgroundLayer(bgImage) {
  if (!bgImage || bgImage === 'none') return '';
  const layers = splitTopLevel(bgImage, ',');
  return (layers[0] || '').trim();
}

// 判定单个元素的处理方式：
// 'box' 绘制背景盒并打 data-au-b；'text' 只隐藏文字色；
// 'nativeBg' 背景留 DOM（径向/重复/锥形/url 底图）、文字仍由覆盖层画；
// 'nativeText' 元素文字留 DOM 原生（渐变字/描边字），不打任何标记。
function classifyElement(el, styles, rect) {
  if (hasNativeText(styles)) return { kind: 'nativeText' };
  const bgImage = styles.backgroundImage || '';
  const bgColor = parseColor(styles.backgroundColor);
  const hasBgColor = bgColor && bgColor[3] > 0.01;
  const layer = firstBackgroundLayer(bgImage);
  const layerLower = layer.toLowerCase();
  if (layerLower.includes('repeating-') || layerLower.startsWith('radial-gradient') ||
      layerLower.startsWith('conic-gradient') || layerLower.includes('url(')) {
    return { kind: 'nativeBg' };
  }
  const grad = layerLower.startsWith('linear-gradient') ? parseLinearGradient(layer) : null;
  const hasVisibleBg = hasBgColor || (grad && grad.stops.some((s) => s.color[3] > 0.01));
  if (hasRetainedDescendant(el)) return { kind: 'text' };
  if (hasVisibleBg) {
    return { kind: 'box', bgColor: hasBgColor ? bgColor : null, grad };
  }
  return { kind: 'text' };
}

function ancestorOpacity(el, view) {
  let op = 1;
  let n = el;
  while (n && n.nodeType === 1) {
    let cs = null;
    try { cs = view.getComputedStyle(n); } catch { cs = null; }
    if (cs) {
      op *= parseFloat(cs.opacity || '1');
      if (op <= 0.03) return op;
    }
    n = n.parentElement;
  }
  return op;
}

function collectFrameData(doc, overrides) {
  const view = doc.defaultView || window;
  const boxes = [];
  const textRuns = [];
  const markB = [];
  const markT = [];
  const nativeTops = [];
  const root = doc.documentElement;
  if (!root) return { boxes, textRuns, markB, markT, nativeTops };

  // DOM 顺序序号（元素 + 文本统一编号），绘制时按此交错 box/text 提交。
  const seqMap = new Map();
  let seqCounter = 0;
  const allWalker = doc.createTreeWalker(root, view.NodeFilter.SHOW_ELEMENT | view.NodeFilter.SHOW_TEXT);
  let an = allWalker.nextNode();
  while (an) {
    seqMap.set(an, seqCounter);
    seqCounter += 1;
    an = allWalker.nextNode();
  }
  const seqOf = (n) => (seqMap.has(n) ? seqMap.get(n) : seqCounter + 1);

  const opCache = new Map();
  const elemOpacity = (el) => {
    if (opCache.has(el)) return opCache.get(el);
    const v = ancestorOpacity(el, view);
    opCache.set(el, v);
    return v;
  };
  const inNativeSubtree = (el) => !!(el && el.closest && el.closest('[data-au-native]'));
  const matchAny = (el, sels) => {
    if (!sels || !sels.length || !el || !el.matches) return false;
    for (const sel of sels) {
      try { if (el.matches(sel)) return true; } catch (e) { console.warn('[audit-overlay] 非法 overrides 选择器已忽略：' + sel); }
    }
    return false;
  };
  const inIgnored = (el) => matchAny(el, overrides && overrides.ignoreSelector);
  const inForceDom = (el) => matchAny(el, overrides && overrides.forceDomTextSelectors);
  const inForceWebgl = (el) => matchAny(el, overrides && overrides.forceWebglTextSelectors);
  const inSkipBox = (el) => matchAny(el, overrides && overrides.skipBoxSelectors);

  const walker = doc.createTreeWalker(root, view.NodeFilter.SHOW_ELEMENT);
  let node = walker.nextNode();
  while (node) {
    const el = node;
    node = walker.nextNode();
    if (isSkippedSubtree(el)) continue;
    if (el === doc.documentElement || el === doc.body) continue;
    if (RETAINED_TAGS.has(el.tagName || '')) continue;
    if (el.ownerSVGElement) continue; // SVG 内部整棵保留原生
    if (inNativeSubtree(el)) continue;
    if (inIgnored(el)) continue;
    let styles;
    try { styles = view.getComputedStyle(el); } catch { continue; }
    if (!styles) continue;
    if (styles.display === 'none' || styles.visibility === 'hidden') continue;
    if (parseFloat(styles.opacity || '1') <= 0.03) continue;
    if (elemOpacity(el) <= 0.03) continue;
    if (isBackdropNative(styles)) {
      // 全屏/大尺寸 backdrop 根（如整页起始屏自带 blur）保留原生会让整页脱离覆盖层绘制；
      // 仅当元素面积不足视口一半时才作为局部模糊层置顶，大面积根按普通元素继续绘制子层。
      const br = el.getBoundingClientRect();
      const area = br ? br.width * br.height : 0;
      const vpArea = Math.max(1, view.innerWidth * view.innerHeight);
      if (br && br.width >= 1 && br.height >= 1 && area < vpArea * 0.5) {
        el.setAttribute('data-au-native', '1');
        nativeTops.push({ el, needsRel: styles.position === 'static' });
        continue;
      }
    }
    if (isTransformNative(styles)) {
      el.setAttribute('data-au-native', '1');
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width < 1 || rect.height < 1) continue;
    if (rect.bottom < -300 || rect.top > view.innerHeight + 300 ||
        rect.right < -300 || rect.left > view.innerWidth + 300) continue;
    const verdict = classifyElement(el, styles, rect);
    if (verdict.kind === 'box' && inSkipBox(el)) {
      markT.push(el);
    } else if (verdict.kind === 'box') {
      markB.push(el);
      boxes.push({ el, rect, styles, verdict, seq: seqOf(el) });
    } else if (verdict.kind === 'nativeText') {
      // 不打标记、不画盒：背景渐变被裁成文字或描边字，留 DOM 原生。
    } else {
      markT.push(el);
    }
  }

  const tw = doc.createTreeWalker(root, view.NodeFilter.SHOW_TEXT);
  let tn = tw.nextNode();
  while (tn) {
    const cur = tn;
    tn = tw.nextNode();
    const parent = cur.parentElement;
    if (!parent || isSkippedSubtree(parent)) continue;
    if (TEXT_SKIP_TAGS.has(parent.tagName || '')) continue;
    if (parent.closest && parent.closest('svg')) continue;
    if (inNativeSubtree(parent)) continue;
    if (inIgnored(parent)) continue;
    const text = cur.nodeValue;
    if (!text || !text.trim()) continue;
    let p = parent;
    let insideRetained = false;
    while (p) {
      if (RETAINED_TAGS.has(p.tagName || '')) { insideRetained = true; break; }
      p = p.parentElement;
    }
    if (insideRetained) continue;
    const styles = view.getComputedStyle(parent);
    if (!styles || styles.display === 'none' || styles.visibility === 'hidden') continue;
    if (inForceDom(parent)) continue;
    if (hasNativeText(styles) && !inForceWebgl(parent)) continue;
    let rangeRect;
    let lineRects = [];
    try {
      const range = doc.createRange();
      range.selectNodeContents(cur);
      rangeRect = range.getBoundingClientRect();
      lineRects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    } catch { continue; }
    if (!rangeRect || rangeRect.width < 1 || rangeRect.height < 1) continue;
    if (rangeRect.bottom < -300 || rangeRect.top > view.innerHeight + 300 ||
        rangeRect.right < -300 || rangeRect.left > view.innerWidth + 300) continue;
    markT.push(parent);
    textRuns.push({
      textNode: cur, text, parent, styles, rect: rangeRect,
      lineRects: lineRects.length ? lineRects : [rangeRect], seq: seqOf(cur),
    });
  }

  const domTextRuns = [];
  const tw2 = doc.createTreeWalker(root, view.NodeFilter.SHOW_TEXT);
  let tn2 = tw2.nextNode();
  while (tn2) {
    const cur = tn2;
    tn2 = tw2.nextNode();
    const parent = cur.parentElement;
    if (!parent || isSkippedSubtree(parent)) continue;
    if (TEXT_SKIP_TAGS.has(parent.tagName || '')) continue;
    if (parent.closest && parent.closest('svg')) continue;
    const text = cur.nodeValue;
    if (!text || !text.trim()) continue;
    let inRetained = false;
    let pp = parent;
    while (pp) {
      if (RETAINED_TAGS.has(pp.tagName || '')) { inRetained = true; break; }
      pp = pp.parentElement;
    }
    if (inRetained) continue;
    let renderedDom = inNativeSubtree(parent) || inForceDom(parent);
    let st2 = null;
    if (!renderedDom) {
      try { st2 = view.getComputedStyle(parent); } catch { st2 = null; }
      if (st2 && hasNativeText(st2) && parseFloat(st2.opacity || '1') > 0.03) renderedDom = true;
    }
    if (!renderedDom) continue;
    let rr2;
    try {
      const rg2 = doc.createRange();
      rg2.selectNodeContents(cur);
      rr2 = rg2.getBoundingClientRect();
    } catch { continue; }
    if (!rr2 || rr2.width < 1 || rr2.height < 1) continue;
    if (rr2.bottom < -300 || rr2.top > view.innerHeight + 300 ||
        rr2.right < -300 || rr2.left > view.innerWidth + 300) continue;
    domTextRuns.push({ text: text.replace(/\s+/g, ' ').trim(), rect: rr2, seq: seqOf(cur) });
  }

  return { boxes, textRuns, markB, markT, nativeTops, domTextRuns };
}


// 绘制：盒子批（圆角 SDF + 渐变顶点色）与文字批（字形图集）。
// ---------------------------------------------------------------------------

function fontCssFor(styles) {
  return (px) => `${styles.fontStyle || 'normal'} ${styles.fontWeight || 'normal'} ${px}px ${styles.fontFamily || 'sans-serif'}`;
}

function transformCorners(rect, styles) {
  const corners = [
    [rect.left, rect.top], [rect.right, rect.top],
    [rect.right, rect.bottom], [rect.left, rect.bottom],
  ];
  const transform = (styles && styles.transform) || '';
  const m = transform.match(/^matrix\(([^)]+)\)$/);
  if (!m) return corners;
  const vals = m[1].split(',').map((s) => parseFloat(s));
  if (vals.length !== 6 || vals.some((v) => !Number.isFinite(v))) return corners;
  const [a, b, c, d, e, f] = vals;
  const isIdentity = Math.abs(a - 1) < 1e-6 && Math.abs(b) < 1e-6 && Math.abs(c) < 1e-6 &&
    Math.abs(d - 1) < 1e-6 && Math.abs(e) < 1e-6 && Math.abs(f) < 1e-6;
  if (isIdentity) return corners;
  // matrix 的 e/f 是相对元素原点（border-box 中心附近 transform-origin）的平移，
  // getBoundingClientRect 已包含变换结果，直接套用会双重平移；只应用线性部分
  // 并以边框盒中心为不动点，保证倾斜/缩放与原版一致、不引入位置漂移。
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  return corners.map(([x, y]) => {
    const px = x - cx;
    const py = y - cy;
    return [cx + a * px + c * py, cy + b * px + d * py];
  });
}

function pushQuad(arr, quad, attrs) {
  // quad: [tl, tr, br, bl] 每项 [x,y]；attrs 为与顶点对应的属性数组组。
  const idx = [0, 1, 2, 0, 2, 3];
  for (const i of idx) {
    arr.pos.push(quad[i][0], quad[i][1]);
    arr.local.push(attrs.local[i][0], attrs.local[i][1]);
    arr.color.push(attrs.color[i][0], attrs.color[i][1], attrs.color[i][2], attrs.color[i][3]);
    arr.sizeR.push(attrs.sizeR[i][0], attrs.sizeR[i][1]);
  }
}

function emptyBatch() {
  return { pos: [], local: [], color: [], sizeR: [] };
}

function mergeBatch(dst, src) {
  for (const k of ['pos', 'local', 'color', 'sizeR']) {
    const arr = dst[k];
    const s = src[k];
    for (let i = 0; i < s.length; i += 1) arr.push(s[i]);
  }
}

function buildBoxQuad(item) {
  const { rect, styles, verdict } = item;
  const w = rect.width;
  const h = rect.height;
  if (w < 1 || h < 1) return null;
  const corners = transformCorners(rect, styles);
  const radius = cornerRadius(styles, rect);
  const op = parsePx(styles.opacity, 1);
  let colors;
  if (verdict.grad && verdict.grad.stops.length > 1) {
    const dir = gradientDirection(verdict.grad.angleDeg, w, h);
    const locals = [[0, 0], [w, 0], [w, h], [0, h]];
    colors = locals.map(([lx, ly]) => {
      const t = clamp01(((lx - w / 2) * dir.dx + (ly - h / 2) * dir.dy) / dir.len + 0.5);
      const col = gradientColorAt(verdict.grad, t, dir.len);
      return [col[0], col[1], col[2], col[3] * op];
    });
  } else {
    const base = verdict.bgColor || (verdict.grad ? verdict.grad.stops[0].color : [0, 0, 0, 0]);
    const c = [base[0], base[1], base[2], base[3] * op];
    colors = [c, c, c, c];
  }
  const arr = emptyBatch();
  const locals = [[0, 0], [w, 0], [w, h], [0, h]];
  pushQuad(arr, corners, {
    local: locals,
    color: colors,
    sizeR: locals.map(() => [w, radius]),
  });
  return arr;
}


function isCjkBreakChar(ch) {
  const c = ch.codePointAt(0);
  return (c >= 0x1100 && c <= 0x11ff) || (c >= 0x2e80 && c <= 0x9fff) ||
    (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xff60);
}

function tokenizeForWrap(text) {
  const tokens = [];
  let cur = '';
  const flush = () => {
    if (cur) { tokens.push({ text: cur, space: false }); cur = ''; }
  };
  for (const ch of text) {
    if (ch === ' ') { flush(); tokens.push({ text: ' ', space: true }); }
    else if (isCjkBreakChar(ch)) { flush(); tokens.push({ text: ch, space: false }); }
    else cur += ch;
  }
  flush();
  return tokens;
}

function parseTextShadows(ts) {
  if (!ts || ts === 'none') return [];
  const out = [];
  for (const layer of splitTopLevel(ts, ',')) {
    const colorMatch = layer.match(/rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-f]{3,8}\b/i);
    let color = colorMatch ? parseColor(colorMatch[0]) : null;
    const rest = layer.replace(/rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-f]{3,8}\b/gi, ' ');
    if (!color) {
      const word = rest.match(/\b[a-z]+\b/i);
      if (word) color = parseColor(word[0]);
    }
    const lens = rest.trim().split(/\s+/).map((s) => parseFloat(s)).filter((v) => Number.isFinite(v));
    if (!color || lens.length < 2) continue;
    const blur = lens.length > 2 ? lens[2] : 0;
    if (blur > 0.5) continue; // 模糊投影不近似，避免重影
    out.push({ dx: lens[0], dy: lens[1], color });
  }
  return out;
}

function buildTextRun(run, atlas, dpr, overrides) {
  const styles = run.styles;
  const fontPxCssRaw = parsePx(styles.fontSize, 16);
  const textScale = overrides && Number.isFinite(overrides.textScale) && overrides.textScale > 0 ? overrides.textScale : 1;
  const fontPxCss = fontPxCssRaw * textScale;
  const empty = { batches: new Map(), glyphs: 0, isRun: false };
  if (!(fontPxCss > 0)) return empty;
  const fillFromFill = parseColor(styles.webkitTextFillColor);
  const fill = (fillFromFill && fillFromFill[3] > 0.01) ? fillFromFill : parseColor(styles.color);
  if (!fill || fill[3] <= 0.01) { atlas.lastEmpty = { text: run.text.slice(0, 30), fillStr: styles.webkitTextFillColor, colorStr: styles.color, fontPxCss, parent: run.parent && (run.parent.tagName + '.' + String(run.parent.className || '').slice(0, 40)) }; return empty; }
  const op = parsePx(styles.opacity, 1);
  const fillCol = [fill[0], fill[1], fill[2], fill[3] * op];
  const fontKey = `${styles.fontStyle}|${styles.fontWeight}|${Math.round(fontPxCss * dpr)}|${styles.fontFamily}`;
  const fontCss = fontCssFor(styles);
  const letterSpacingCss = parsePx(styles.letterSpacing, 0) || 0;
  const shadows = parseTextShadows(styles.textShadow || '');
  const lines = (run.lineRects && run.lineRects.length) ? run.lineRects : [run.rect];
  const text = run.text.replace(/\s+/g, ' ');
  const tokens = tokenizeForWrap(text);
  if (!tokens.length) return empty;

  const scaledFont = fontCss(Math.max(6, Math.round(fontPxCss * dpr)));
  atlas.measureCtx.font = scaledFont;
  const tokenWidth = (tk) => {
    const w = atlas.measureCtx.measureText(tk.text).width / dpr;
    return tk.space ? w + letterSpacingCss : w + letterSpacingCss * Math.max(0, tk.text.length - 1);
  };
  const tokenWidths = tokens.map(tokenWidth);

  // 贪心分行（CJK 按字、拉丁按词），行数上限为真实行 rect 数；行首 x 取行 rect 左缘（自带对齐）。
  const placements = [];
  let li = 0;
  let used = 0;
  for (let ti = 0; ti < tokens.length; ti += 1) {
    const tk = tokens[ti];
    const lineW = lines[Math.min(li, lines.length - 1)].width;
    if (!tk.space && used > 0 && used + tokenWidths[ti] > lineW + 1 && li < lines.length - 1) {
      li += 1;
      used = 0;
    }
    if (tk.space && used === 0) {
      placements.push({ tk, li, offset: 0, skipAdvance: true });
      continue;
    }
    placements.push({ tk, li, offset: used, skipAdvance: false });
    used += tokenWidths[ti] + (tk.space ? 0 : letterSpacingCss);
  }

  const batches = new Map();
  const batchFor = (page) => {
    if (!batches.has(page)) batches.set(page, emptyBatch());
    return batches.get(page);
  };
  const drawGlyphQuad = (glyph, x, y, col) => {
    const batch = batchFor(glyph.page);
    const quad = [
      [x, y],
      [x + glyph.cellWcss, y],
      [x + glyph.cellWcss, y + glyph.cellHcss],
      [x, y + glyph.cellHcss],
    ];
    const uv = [[glyph.u0, glyph.v0], [glyph.u1, glyph.v0], [glyph.u1, glyph.v1], [glyph.u0, glyph.v1]];
    pushQuad(batch, quad, {
      local: uv,
      color: [col, col, col, col],
      sizeR: uv.map(() => [0, 0]),
    });
  };

  let glyphs = 0;
  for (const pl of placements) {
    const lineRect = lines[Math.min(pl.li, lines.length - 1)];
    const baselineY = lineRect.top + lineRect.height / 2 + fontPxCss * 0.36 + (overrides && Number.isFinite(overrides.textOffsetYPx) ? overrides.textOffsetYPx : 0);
    let penX = lineRect.left + pl.offset;
    if (pl.tk.space) {
      if (!pl.skipAdvance) {
        const sp = atlas.glyph(fontKey, ' ', fontCss, fontPxCss);
        if (sp) penX += sp.advanceCss + letterSpacingCss;
      }
      continue;
    }
    for (const ch of pl.tk.text) {
      const glyph = atlas.glyph(fontKey, ch, fontCss, fontPxCss);
      if (!glyph) continue;
      const gx = penX - glyph.bearingCss + glyph.padCss;
      const cellTop = baselineY - glyph.baselineCss;
      // 硬投影层（blur=0）先画，列表后项在下层。
      for (let si = shadows.length - 1; si >= 0; si -= 1) {
        const sh = shadows[si];
        drawGlyphQuad(glyph, gx + sh.dx, cellTop + sh.dy, [sh.color[0], sh.color[1], sh.color[2], sh.color[3] * op]);
      }
      drawGlyphQuad(glyph, gx, cellTop, fillCol);
      penX += glyph.advanceCss + letterSpacingCss;
      glyphs += 1;
    }
  }
  return { batches, glyphs, isRun: glyphs > 0 };
}


function createBuffer(gl) {
  const buf = gl.createBuffer();
  return buf;
}

function uploadAndDraw(gl, prog, arr, locs, scale) {
  if (!arr.pos.length) return 0;
  const vbo = createBuffer(gl);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  // 交错布局：pos(2) + local(2) + color(4) + sizeR(2) = 10 float
  const n = arr.pos.length / 2;
  const data = new Float32Array(n * 10);
  for (let i = 0; i < n; i += 1) {
    data[i * 10] = arr.pos[i * 2] * scale;
    data[i * 10 + 1] = arr.pos[i * 2 + 1] * scale;
    data[i * 10 + 2] = arr.local[i * 2];
    data[i * 10 + 3] = arr.local[i * 2 + 1];
    data[i * 10 + 4] = arr.color[i * 4];
    data[i * 10 + 5] = arr.color[i * 4 + 1];
    data[i * 10 + 6] = arr.color[i * 4 + 2];
    data[i * 10 + 7] = arr.color[i * 4 + 3];
    data[i * 10 + 8] = arr.sizeR[i * 2];
    data[i * 10 + 9] = arr.sizeR[i * 2 + 1];
  }
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW);
  const stride = 10 * 4;
  gl.enableVertexAttribArray(locs.pos);
  gl.vertexAttribPointer(locs.pos, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(locs.local);
  gl.vertexAttribPointer(locs.local, 2, gl.FLOAT, false, stride, 8);
  gl.enableVertexAttribArray(locs.color);
  gl.vertexAttribPointer(locs.color, 4, gl.FLOAT, false, stride, 16);
  gl.enableVertexAttribArray(locs.sizeR);
  gl.vertexAttribPointer(locs.sizeR, 2, gl.FLOAT, false, stride, 32);
  gl.drawArrays(gl.TRIANGLES, 0, n);
  gl.deleteBuffer(vbo);
  return 1;
}

function getLocs(gl, prog) {
  return {
    pos: gl.getAttribLocation(prog, 'aPos'),
    local: gl.getAttribLocation(prog, 'aLocal'),
    color: gl.getAttribLocation(prog, 'aColor'),
    sizeR: gl.getAttribLocation(prog, 'aSizeR'),
    viewport: gl.getUniformLocation(prog, 'uViewport'),
    tex: gl.getUniformLocation(prog, 'uTex'),
  };
}

// ---------------------------------------------------------------------------
// 覆盖层主对象
// ---------------------------------------------------------------------------

class AuditOverlay {
  constructor(doc) {
    this.doc = doc;
    this.view = doc.defaultView || window;
    this.overrides = this.view.__AUDIT_UI_OVERRIDES__ || {};
    this.canvas = null;
    this.gl = null;
    this.boxProg = null;
    this.texProg = null;
    this.boxLocs = null;
    this.texLocs = null;
    this.atlas = null;
    this.dpr = 1;
    this.markedB = [];
    this.markedT = [];
    this.nativeTops = [];
    this.dirty = true;
    this.rafId = 0;
    this.firstFrameDone = false;
    this.stats = { drawnBoxes: 0, drawnTextRuns: 0, drawnGlyphs: 0, drawCalls: 0 };
    this.sampleCache = null;
    this.sampleAt = 0;
    this.transformStrategy = 'native-transform-and-backdrop;affine-corners-linear-only';
  }

  init() {
    const doc = this.doc;
    const view = this.view;
    const canvas = doc.createElement('canvas');
    canvas.id = CANVAS_ID;
    canvas.setAttribute('aria-hidden', 'true');
    const style = doc.createElement('style');
    style.id = 'audit-ui-style';
    style.textContent =
      '[data-au-b]{background-color:transparent!important;background-image:none!important;color:transparent!important;-webkit-text-fill-color:transparent!important}\n' +
      '[data-au-t]{color:transparent!important;-webkit-text-fill-color:transparent!important}\n' +
      '.audit-native-top{z-index:2147483002!important}';
    (doc.head || doc.documentElement).appendChild(style);
    // 快照读取期临时禁过渡：撤标记后带 transition 的元素会返回插值中的透明色，
    // 禁用后 getComputedStyle 立即给出目标值；同任务内恢复，不产生可见状态。
    const ttStyle = doc.createElement('style');
    ttStyle.id = 'audit-ui-tt';
    (doc.head || doc.documentElement).appendChild(ttStyle);
    this.transitionBlocker = ttStyle;
    canvas.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;z-index:2147483000;pointer-events:none;background:transparent;';
    if (doc.body) doc.body.appendChild(canvas);
    else doc.documentElement.appendChild(canvas);
    this.canvas = canvas;

    const gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: true, preserveDrawingBuffer: true });
    if (!gl) throw new Error('WebGL2 上下文不可用');
    this.gl = gl;
    this.boxProg = compileProgram(gl, BOX_FS_SRC);
    this.texProg = compileProgram(gl, TEX_FS_SRC);
    this.boxLocs = getLocs(gl, this.boxProg);
    this.texLocs = getLocs(gl, this.texProg);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    this.dpr = Math.min(2, view.devicePixelRatio || 1);
    this.atlas = new GlyphAtlas(gl, this.dpr);
    this.resizeBacking();
    this.createBadge();
  }

  resizeBacking() {
    const view = this.view;
    const w = Math.max(1, Math.round(view.innerWidth * this.dpr));
    const h = Math.max(1, Math.round(view.innerHeight * this.dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  createBadge() {
    const doc = this.doc;
    const badge = doc.createElement('div');
    badge.id = BADGE_ID;
    badge.setAttribute('aria-hidden', 'false');
    badge.style.cssText =
      'position:fixed;right:10px;bottom:8px;z-index:2147483001;pointer-events:auto;' +
      'display:flex;align-items:center;gap:8px;padding:5px 10px;border-radius:999px;' +
      'background:rgba(8,14,28,.72);color:#cfe6ff;font:12px system-ui,"Microsoft YaHei",sans-serif;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.35);user-select:none;';
    const label = doc.createElement('span');
    label.textContent = 'Audit UI · WebGL2';
    const original = computeOriginalHref(this.view);
    const back = doc.createElement('a');
    back.textContent = '切回原版';
    back.href = original;
    back.title = '切回原版：' + original;
    back.style.cssText = 'color:#35e0ff;text-decoration:none;cursor:pointer;';
    const hall = doc.createElement('button');
    hall.type = 'button';
    hall.textContent = '大厅';
    hall.style.cssText =
      'color:#35e0ff;background:transparent;border:1px solid rgba(53,224,255,.6);border-radius:999px;' +
      'padding:1px 8px;cursor:pointer;font:inherit;';
    hall.addEventListener('click', () => {
      try {
        window.parent.postMessage({ type: 'lowpoly:exit' }, window.location.origin);
      } catch (e) { /* 独立打开时无父页面 */ }
    });
    badge.appendChild(label);
    badge.appendChild(back);
    badge.appendChild(hall);
    (doc.body || doc.documentElement).appendChild(badge);
  }

  clearMarks() {
    for (const el of this.markedB) {
      try { el.removeAttribute(MARK_B); } catch { /* 已脱离文档 */ }
    }
    for (const el of this.markedT) {
      try { el.removeAttribute(MARK_T); } catch { /* 已脱离文档 */ }
    }
    for (const nt of this.nativeTops) {
      try {
        nt.el.classList.remove('audit-native-top');
        if (nt.needsRel) nt.el.style.position = '';
        nt.el.removeAttribute('data-au-native');
      } catch { /* 已脱离文档 */ }
    }
    this.markedB = [];
    this.markedT = [];
    this.nativeTops = [];
  }



  snapshotAndDraw() {
    const gl = this.gl;
    const doc = this.doc;
    // (a) 撤上一轮标记（含 native-top 类与 data-au-native），恢复原始样式可读状态。
    this.clearMarks();
    // (a2) 临时禁用过渡以读到目标色（带 transition 的元素撤标记后会给出插值色），读完同任务恢复。
    if (this.transitionBlocker) this.transitionBlocker.textContent = '*{transition:none!important}';
    // (b) 同步读取全部原始样式与文本（此时无自身 CSS 污染）。
    const frame = collectFrameData(doc, this.overrides);
    if (this.transitionBlocker) this.transitionBlocker.textContent = '';
    // 预建全部字形顶点与纹理上传，再按 DOM 顺序交错绘制（盒/字顺序与页面一致）。
    this.lastFrame = frame;
    const runResults = new Map();
    for (const run of frame.textRuns) {
      runResults.set(run, buildTextRun(run, this.atlas, this.dpr, this.overrides));
    }
    this.atlas.flush();
    this.lastRunResults = runResults;

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const commands = [];
    for (const item of frame.boxes) commands.push({ seq: item.seq, kind: 'box', item });
    for (const item of frame.textRuns) commands.push({ seq: item.seq, kind: 'text', item });
    commands.sort((x, y) => x.seq - y.seq);

    let drawCalls = 0;
    let drawnBoxes = 0;
    let drawnTextRuns = 0;
    let drawnGlyphs = 0;
    let pendingBox = null;
    const pendingText = new Map();
    const flushBox = () => {
      if (!pendingBox || !pendingBox.pos.length) { pendingBox = null; return; }
      gl.useProgram(this.boxProg);
      gl.uniform2f(this.boxLocs.viewport, this.canvas.width, this.canvas.height);
      drawCalls += uploadAndDraw(gl, this.boxProg, pendingBox, this.boxLocs, this.dpr);
      pendingBox = null;
    };
    const flushText = () => {
      if (!pendingText.size) return;
      gl.useProgram(this.texProg);
      gl.uniform2f(this.texLocs.viewport, this.canvas.width, this.canvas.height);
      gl.uniform1i(this.texLocs.tex, 0);
      gl.activeTexture(gl.TEXTURE0);
      for (const [page, batch] of pendingText) {
        gl.bindTexture(gl.TEXTURE_2D, page.tex);
        drawCalls += uploadAndDraw(gl, this.texProg, batch, this.texLocs, this.dpr);
      }
      pendingText.clear();
    };
    for (const cmd of commands) {
      if (cmd.kind === 'box') {
        flushText();
        const quad = buildBoxQuad(cmd.item);
        if (!quad) continue;
        if (!pendingBox) pendingBox = emptyBatch();
        mergeBatch(pendingBox, quad);
        drawnBoxes += 1;
      } else {
        flushBox();
        const res = runResults.get(cmd.item);
        if (!res || !res.isRun) continue;
        for (const [page, batch] of res.batches) {
          if (!pendingText.has(page)) pendingText.set(page, emptyBatch());
          mergeBatch(pendingText.get(page), batch);
        }
        drawnTextRuns += 1;
        drawnGlyphs += res.glyphs;
      }
    }
    flushBox();
    flushText();

    // (e) 绘制完成后再打隐藏标记与模糊层置顶类（同一同步任务，浏览器只呈现最终态）。
    for (const el of frame.markB) {
      try { el.setAttribute(MARK_B, ''); } catch { /* noop */ }
    }
    for (const el of frame.markT) {
      try { el.setAttribute(MARK_T, ''); } catch { /* noop */ }
    }
    for (const nt of frame.nativeTops) {
      try {
        nt.el.classList.add('audit-native-top');
        if (nt.needsRel) nt.el.style.position = 'relative';
      } catch { /* noop */ }
    }
    for (const nt of frame.nativeTops) {
      try { nt.el.removeAttribute('data-au-native'); } catch { /* noop */ }
    }
    this.markedB = frame.markB.slice();
    this.markedT = frame.markT.slice();
    this.nativeTops = frame.nativeTops.slice();

    this.stats = { drawnBoxes, drawnTextRuns, drawnGlyphs, drawCalls };
    const renderedText = [];
    for (const run of frame.textRuns) {
      const tt = run.text.replace(/\s+/g, ' ').trim();
      if (!tt) continue;
      renderedText.push({ text: tt, rect: [run.rect.left, run.rect.top, run.rect.width, run.rect.height], source: 'webgl' });
    }
    for (const dr of frame.domTextRuns) {
      if (!dr.text) continue;
      renderedText.push({ text: dr.text, rect: [dr.rect.left, dr.rect.top, dr.rect.width, dr.rect.height], source: 'dom' });
    }
    renderedText.sort((a, b) => (a.rect[1] - b.rect[1]) || (a.rect[0] - b.rect[0]));
    this.renderedText = renderedText;
    this.firstFrameDone = true;
    this.publishSample(false);
    this.view.__auditAdapter = {
      ready: true,
      mode: MODE,
      drawnBoxes: this.stats.drawnBoxes,
      drawnTextRuns: this.stats.drawnTextRuns,
      drawnGlyphs: this.stats.drawnGlyphs,
      drawCalls: this.stats.drawCalls,
      nonBlankSample: this.sampleCache,
      transformStrategy: this.transformStrategy,
      renderedText: this.renderedText,
      getRenderedText: () => this.renderedText.slice(),
    };
    this.view.__auditReady = true;
  }


  publishSample(force) {
    const now = Date.now();
    if (!force && this.sampleCache && now - this.sampleAt < 2000) return;
    this.sampleCache = this.sampleNonBlank();
    this.sampleAt = now;
  }

  sampleNonBlank() {
    const gl = this.gl;
    try {
      const w = this.canvas.width;
      const h = this.canvas.height;
      if (!w || !h) return { alphaPixelRatio: 0, sampled: 0, nonClear: 0 };
      // 抽取至多约 200x200 网格，避免全分辨率 readPixels 的开销。
      const stepX = Math.max(1, Math.floor(w / 200));
      const stepY = Math.max(1, Math.floor(h / 200));
      const cols = Math.ceil(w / stepX);
      const rows = Math.ceil(h / stepY);
      const buf = new Uint8Array(cols * rows * 4);
      // readPixels 只能连续读；逐行读后抽列。
      const rowBuf = new Uint8Array(w * 4);
      let sampled = 0;
      let nonClear = 0;
      for (let r = 0; r < rows; r += 1) {
        const y = Math.min(h - 1, r * stepY);
        gl.readPixels(0, y, w, 1, gl.RGBA, gl.UNSIGNED_BYTE, rowBuf);
        for (let c = 0; c < cols; c += 1) {
          const x = Math.min(w - 1, c * stepX);
          const i = x * 4;
          const a = rowBuf[i + 3];
          sampled += 1;
          if (a > 4) nonClear += 1;
          void buf;
        }
      }
      return {
        alphaPixelRatio: sampled ? nonClear / sampled : 0,
        sampled,
        nonClear,
      };
    } catch (err) {
      return { alphaPixelRatio: 0, sampled: 0, nonClear: 0, error: String(err && err.message ? err.message : err) };
    }
  }

  markDirty() {
    if (!this.dirty) {
      this.dirty = true;
    }
    if (!this.rafId) {
      this.rafId = this.view.requestAnimationFrame(() => {
        this.rafId = 0;
        if (!this.dirty) return;
        this.dirty = false;
        try {
          this.snapshotAndDraw();
        } catch (err) {
          console.warn('[audit-overlay] 快照绘制失败，保持原 DOM：', err);
        }
      });
    }
  }
}

function computeOriginalHref(view) {
  // 构建器在注入脚本前写入 window.__auditEntry（原 entry）与 __auditGameId，
  // 页面 /audit/<id>/index.html → 原版 ../../games/<id>/<entry>。
  try {
    const entry = String(view.__auditEntry || 'index.html');
    const id = String(view.__auditGameId || '');
    if (id) return '../../games/' + id + '/' + entry;
    const path = (view.location && view.location.pathname) || '';
    const m = path.match(/^(.*\/audit)\/([^/]+)\//);
    if (m) return '../../games/' + m[2] + '/' + entry;
  } catch (e) { /* fallback below */ }
  return '../../games/';
}

export function bootOverlay(doc) {
  const view = (doc && doc.defaultView) || window;
  const overlay = new AuditOverlay(doc);
  try {
    overlay.init();
  } catch (err) {
    view.__auditAdapter = { ready: false, mode: MODE, error: String(err && err.message ? err.message : err) };
    view.__auditReady = false;
    try { console.warn('[audit-overlay] 初始化失败，已回退原 DOM：', err); } catch (e) { /* noop */ }
    return null;
  }

  view.__auditOverlay = overlay;

  // 暴露主动采样入口（测试/诊断用）。
  view.__auditSample = () => {
    overlay.publishSample(true);
    view.__auditAdapter = Object.assign({}, view.__auditAdapter, {
      ready: true,
      mode: MODE,
      drawnBoxes: overlay.stats.drawnBoxes,
      drawnTextRuns: overlay.stats.drawnTextRuns,
      drawnGlyphs: overlay.stats.drawnGlyphs,
      drawCalls: overlay.stats.drawCalls,
      nonBlankSample: overlay.sampleCache,
      transformStrategy: overlay.transformStrategy,
      renderedText: overlay.renderedText || [],
      getRenderedText: () => (overlay.renderedText || []).slice(),
    });
    return overlay.sampleCache;
  };

  const observer = new view.MutationObserver(() => overlay.markDirty());
  observer.observe(doc.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open'],
  });

  view.addEventListener('resize', () => {
    overlay.dpr = Math.min(2, view.devicePixelRatio || 1);
    overlay.resizeBacking();
    overlay.markDirty();
  });
  view.addEventListener('scroll', () => overlay.markDirty(), true);

  // 首帧同步绘制（脚本在 </body> 前加载，DOM 已解析到脚本位置；后续 mutation 会补齐）。
  try {
    overlay.dirty = false;
    overlay.snapshotAndDraw();
  } catch (err) {
    console.warn('[audit-overlay] 首帧绘制失败：', err);
    overlay.markDirty();
  }
  return overlay;
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const start = () => bootOverlay(document);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
}
