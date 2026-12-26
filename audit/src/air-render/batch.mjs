/**
 * air-render 实例合批、CPU 实例缓冲（2 的幂扩容 + 帧间复用）与渐变 stops 1D 表构建。
 * 纯 JS：仅依赖 air-contracts 与本地 shaders 常量，可在浏览器 / 宿主 JSVM / Node 中直接运行。
 */

import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_STRIDE_BYTES,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../air-contracts/instance-layout.mjs';
import {
  INSTANCE_FLAGS,
  GRADIENT_TABLE_LAYOUT,
  TEXTURE_UNIT_GRAD,
} from './shaders.mjs';

function attribOffset(name) {
  const found = INSTANCE_ATTRIBS.find((a) => a.name === name);
  if (!found) throw new Error(`air-render: missing contract attribute ${name}`);
  return found.offsetFloats;
}

const OFF_POS_SIZE = attribOffset('aPosSize');
const OFF_PARAMS = attribOffset('aParams');
const OFF_EXTRA = attribOffset('aExtra');
const OFF_UVR = attribOffset('aUVRect');
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;

const DEFAULT_GRAD_KEY = Object.freeze({ defaultGradTable: true });

export function nextPowerOfTwo(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 1) return 1;
  let p = 1;
  const target = Math.ceil(n);
  while (p < target && p < 0x40000000) p *= 2;
  while (p < target) p *= 2;
  return p;
}

function finiteOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp01(v) {
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

export function parseColor(input) {
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    if (input.length < 3) throw new RangeError('parseColor: expected at least 3 components');
    return [
      clamp01(finiteOr(input[0], 0)),
      clamp01(finiteOr(input[1], 0)),
      clamp01(finiteOr(input[2], 0)),
      clamp01(input.length > 3 ? finiteOr(input[3], 1) : 1),
    ];
  }
  if (input && typeof input === 'object') {
    return [
      clamp01(finiteOr(input.r, 0)),
      clamp01(finiteOr(input.g, 0)),
      clamp01(finiteOr(input.b, 0)),
      clamp01(input.a !== undefined ? finiteOr(input.a, 1) : 1),
    ];
  }
  if (typeof input === 'string') {
    const s = input.trim().toLowerCase();
    if (s === 'transparent') return [0, 0, 0, 0];
    if (s.startsWith('#')) {
      const hex = s.slice(1);
      if (hex.length === 3 || hex.length === 4) {
        const r = parseInt(hex[0] + hex[0], 16) / 255;
        const g = parseInt(hex[1] + hex[1], 16) / 255;
        const b = parseInt(hex[2] + hex[2], 16) / 255;
        const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
        if ([r, g, b, a].some((v) => Number.isNaN(v))) throw new RangeError(`parseColor: invalid hex ${input}`);
        return [r, g, b, a];
      }
      if (hex.length === 6 || hex.length === 8) {
        const r = parseInt(hex.slice(0, 2), 16) / 255;
        const g = parseInt(hex.slice(2, 4), 16) / 255;
        const b = parseInt(hex.slice(4, 6), 16) / 255;
        const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
        if ([r, g, b, a].some((v) => Number.isNaN(v))) throw new RangeError(`parseColor: invalid hex ${input}`);
        return [r, g, b, a];
      }
      throw new RangeError(`parseColor: invalid hex length ${input}`);
    }
    const m = s.match(/^rgba?\(([^)]+)\)$/);
    if (m) {
      const parts = m[1].split(/[\s,/]+/).filter(Boolean).map((token) => {
        if (token.endsWith('%')) return (parseFloat(token) || 0) / 100;
        return parseFloat(token);
      });
      if (parts.length < 3) throw new RangeError(`parseColor: invalid functional color ${input}`);
      const is255 = !m[1].includes('%');
      return [
        clamp01(parts[0] / (is255 ? 255 : 1)),
        clamp01(parts[1] / (is255 ? 255 : 1)),
        clamp01(parts[2] / (is255 ? 255 : 1)),
        clamp01(parts.length > 3 ? parts[3] : 1),
      ];
    }
  }
  throw new TypeError('parseColor: unsupported color value');
}

export function normalizeStops(stops) {
  if (!stops || typeof stops.length !== 'number' || stops.length < 1) {
    throw new RangeError('gradient stops: expected a non-empty array');
  }
  const n = stops.length;
  const out = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const raw = stops[i];
    const defaultPos = n > 1 ? i / (n - 1) : 0;
    let color;
    let pos;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length >= 5 && typeof raw[0] === 'number') {
        color = raw;
        pos = raw[4];
      } else if (raw.length === 2 && (Array.isArray(raw[0]) || ArrayBuffer.isView(raw[0]))) {
        color = raw[0];
        pos = raw[1];
      } else {
        color = raw;
        pos = defaultPos;
      }
    } else if (raw && typeof raw === 'object') {
      color = raw.color !== undefined ? raw.color : raw;
      pos = raw.pos !== undefined ? raw.pos : (raw.offset !== undefined ? raw.offset : defaultPos);
    } else {
      throw new TypeError(`gradient stop[${i}]: unsupported stop entry`);
    }
    const rgba = parseColor(color);
    const p = clamp01(finiteOr(pos, defaultPos));
    out[i] = { pos: p === 0 ? 0 : p, color: rgba.map((c) => (c === 0 ? 0 : c)) };
  }
  out.sort((a, b) => a.pos - b.pos);
  return out;
}

function stopsKey(normalized) {
  const parts = new Array(normalized.length);
  for (let i = 0; i < normalized.length; i += 1) {
    const s = normalized[i];
    parts[i] = `${s.pos}:${s.color[0]},${s.color[1]},${s.color[2]},${s.color[3]}`;
  }
  return parts.join('|');
}

export class GradientTableBuilder {
  constructor(options = {}) {
    const initialTexels = options.initialTexels !== undefined ? options.initialTexels : 128;
    const capTexels = nextPowerOfTwo(Math.max(2, initialTexels));
    this._data = new Float32Array(capTexels * 4);
    this._map = new Map();
    this._stopCount = 0;
    this.version = 1;
    this._descriptor = {
      data: this._data,
      width: capTexels,
      height: 1,
      usedTexels: 0,
      texelCount: 0,
      stopCount: 0,
      version: this.version,
      texelsPerStop: GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP,
      floatsPerStop: GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP,
    };
  }

  get stopCount() {
    return this._stopCount;
  }

  get capacityTexels() {
    return this._data.length / 4;
  }

  get data() {
    return this._data;
  }

  reset() {
    this._map.clear();
    this._stopCount = 0;
    this.version += 1;
    this._sync();
    return this;
  }

  _sync() {
    const d = this._descriptor;
    const capTexels = this._data.length / 4;
    d.data = this._data;
    d.width = capTexels;
    d.height = 1;
    d.usedTexels = this._stopCount * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP;
    d.texelCount = d.usedTexels;
    d.stopCount = this._stopCount;
    d.version = this.version;
  }

  addStops(stops) {
    const normalized = normalizeStops(stops);
    const key = stopsKey(normalized);
    const cached = this._map.get(key);
    if (cached !== undefined) return cached;

    const count = normalized.length;
    const neededTexels = (this._stopCount + count) * GRADIENT_TABLE_LAYOUT.TEXELS_PER_STOP;
    if (neededTexels > this.capacityTexels) {
      const nextCapTexels = nextPowerOfTwo(Math.max(neededTexels, this.capacityTexels * 2));
      const nextData = new Float32Array(nextCapTexels * 4);
      nextData.set(this._data);
      this._data = nextData;
    }

    const stopBase = this._stopCount;
    const data = this._data;
    for (let j = 0; j < count; j += 1) {
      const s = normalized[j];
      const base = (stopBase + j) * GRADIENT_TABLE_LAYOUT.FLOATS_PER_STOP;
      data[base] = s.color[0];
      data[base + 1] = s.color[1];
      data[base + 2] = s.color[2];
      data[base + 3] = s.color[3];
      data[base + 4] = s.pos;
      data[base + 5] = 0;
      data[base + 6] = 0;
      data[base + 7] = 0;
    }
    this._stopCount += count;
    this._map.set(key, stopBase);
    this.version += 1;
    this._sync();
    return stopBase;
  }

  addGradient(specOrStops) {
    const stops = Array.isArray(specOrStops) ? specOrStops : specOrStops && specOrStops.stops;
    return this.addStops(stops);
  }

  build() {
    this._sync();
    return this._descriptor;
  }
}

export function buildGradientTable(stopsList, options) {
  const builder = new GradientTableBuilder(options);
  if (Array.isArray(stopsList)) {
    for (const item of stopsList) builder.addStops(item && item.stops ? item.stops : item);
  }
  return builder.build();
}

function readVec4(specValue, fallback) {
  if (specValue && typeof specValue.length === 'number' && specValue.length >= 4) {
    return [
      finiteOr(specValue[0], fallback[0]),
      finiteOr(specValue[1], fallback[1]),
      finiteOr(specValue[2], fallback[2]),
      finiteOr(specValue[3], fallback[3]),
    ];
  }
  return fallback.slice();
}

function normalizeRadii(raw) {
  if (raw === undefined || raw === null) return [0, 0, 0, 0];
  if (typeof raw === 'number') {
    const r = Math.max(0, finiteOr(raw, 0));
    return [r, r, r, r];
  }
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
    if (raw.length === 1) return normalizeRadii(raw[0]);
    if (raw.length === 2) {
      const a = Math.max(0, finiteOr(raw[0], 0));
      const b = Math.max(0, finiteOr(raw[1], a));
      return [a, b, a, b];
    }
    return [
      Math.max(0, finiteOr(raw[0], 0)),
      Math.max(0, finiteOr(raw[1], 0)),
      Math.max(0, finiteOr(raw[2], 0)),
      Math.max(0, finiteOr(raw[3], 0)),
    ];
  }
  if (typeof raw === 'object') {
    return [
      Math.max(0, finiteOr(raw.tl, 0)),
      Math.max(0, finiteOr(raw.tr, 0)),
      Math.max(0, finiteOr(raw.br, 0)),
      Math.max(0, finiteOr(raw.bl, 0)),
    ];
  }
  return [0, 0, 0, 0];
}

function isTextureKind(kind) {
  return kind === RENDER_KIND.TEXTURE_QUAD
    || kind === RENDER_KIND.GLYPH
    || kind === RENDER_KIND.ART_TEXT_QUAD
    || kind === RENDER_KIND.SVG_QUAD
    || kind === RENDER_KIND.LAYER_QUAD
    || kind === RENDER_KIND.BACKDROP_BLUR;
}

export function createInstanceFields(specInput = {}, gradientTableBuilder) {
  const inner = specInput.fields && typeof specInput.fields === 'object' ? specInput.fields : null;
  const pick = (key) => {
    if (specInput[key] !== undefined) return specInput[key];
    if (inner && inner[key] !== undefined) return inner[key];
    return undefined;
  };

  const fields = {};
  const rect = pick('rect');
  const posSizeRaw = pick('aPosSize');
  let posSize;
  if (posSizeRaw) {
    posSize = readVec4(posSizeRaw, [0, 0, 0, 0]);
  } else if (rect && typeof rect.length === 'number') {
    posSize = readVec4(rect, [0, 0, 0, 0]);
  } else if (rect && typeof rect === 'object') {
    posSize = [
      finiteOr(rect.x, 0),
      finiteOr(rect.y, 0),
      finiteOr(rect.w !== undefined ? rect.w : rect.width, 0),
      finiteOr(rect.h !== undefined ? rect.h : rect.height, 0),
    ];
  } else {
    posSize = [
      finiteOr(pick('x'), 0),
      finiteOr(pick('y'), 0),
      finiteOr(pick('w') !== undefined ? pick('w') : pick('width'), 0),
      finiteOr(pick('h') !== undefined ? pick('h') : pick('height'), 0),
    ];
  }
  fields.aPosSize = posSize;

  const mat1Raw = pick('aMatLoc1');
  const matrix = pick('matrix');
  const aMatLoc1 = mat1Raw
    ? readVec4(mat1Raw, [1, 0, 0, 1])
    : (matrix && matrix.length >= 4 ? [finiteOr(matrix[0], 1), finiteOr(matrix[1], 0), finiteOr(matrix[2], 0), finiteOr(matrix[3], 1)] : [1, 0, 0, 1]);
  fields.aMatLoc1 = aMatLoc1;

  const mat2Raw = pick('aMatLoc2');
  const origin = pick('origin') || pick('transformOrigin');
  const ox = origin && origin.length >= 2 ? finiteOr(origin[0], 0) : finiteOr(pick('originX'), 0);
  const oy = origin && origin.length >= 2 ? finiteOr(origin[1], 0) : finiteOr(pick('originY'), 0);
  const txDefault = matrix && matrix.length >= 6 ? finiteOr(matrix[4], 0) : finiteOr(pick('tx'), 0);
  const tyDefault = matrix && matrix.length >= 6 ? finiteOr(matrix[5], 0) : finiteOr(pick('ty'), 0);
  const aMatLoc2 = mat2Raw
    ? readVec4(mat2Raw, [0, 0, 0, 0])
    : [finiteOr(pick('tx'), txDefault), finiteOr(pick('ty'), tyDefault), ox, oy];
  fields.aMatLoc2 = aMatLoc2;

  fields.aRadius = pick('aRadius') ? readVec4(pick('aRadius'), [0, 0, 0, 0]) : normalizeRadii(pick('radius') !== undefined ? pick('radius') : pick('radii'));

  const kindFromParams = pick('aParams') ? finiteOr(pick('aParams')[0], RENDER_KIND.BOX) : undefined;
  const kind = Math.round(finiteOr(pick('kind'), kindFromParams !== undefined ? kindFromParams : RENDER_KIND.BOX));

  const colorRaw = pick('aColor') !== undefined ? pick('aColor') : pick('color');
  let aColor = colorRaw !== undefined ? parseColor(colorRaw) : [1, 1, 1, 1];
  const opacity = pick('opacity');
  if (opacity !== undefined) {
    const op = clamp01(finiteOr(opacity, 1));
    aColor = [aColor[0], aColor[1], aColor[2], aColor[3] * op];
  }
  fields.aColor = aColor;

  const paramsRaw = pick('aParams');
  const texPage = finiteOr(
    pick('texOrAtlasPage') !== undefined ? pick('texOrAtlasPage')
      : (pick('texturePage') !== undefined ? pick('texturePage') : pick('page')),
    paramsRaw ? finiteOr(paramsRaw[1], 0) : 0,
  );
  const auxHandle = finiteOr(pick('auxHandle'), paramsRaw ? finiteOr(paramsRaw[2], -1) : -1);
  let flags = Math.max(0, Math.round(finiteOr(pick('flags'), paramsRaw ? finiteOr(paramsRaw[3], 0) : 0)));
  if (pick('outerShadow') === true) flags |= INSTANCE_FLAGS.OUTER_SHADOW;
  if (pick('insetShadow') === true) flags |= INSTANCE_FLAGS.INSET_SHADOW;
  fields.aParams = [kind, texPage, auxHandle, flags];

  const explicitExtra = pick('aExtra') !== undefined ? pick('aExtra') : pick('extra');
  const borderWidthRaw = pick('borderWidth');
  const borderWidth = borderWidthRaw !== undefined
    ? Math.max(0, finiteOr(borderWidthRaw, 0))
    : (Array.isArray(pick('border')) ? Math.max(0, finiteOr(pick('border')[0], 0)) : Math.max(0, finiteOr(pick('border'), 0)));

  if (explicitExtra) {
    fields.aExtra = readVec4(explicitExtra, [0, 0, 0, 0]);
  } else if ((flags & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW)) !== 0) {
    const blur = Math.max(0, finiteOr(pick('blur') !== undefined ? pick('blur') : pick('shadowBlur'), 0));
    const spread = finiteOr(pick('spread') !== undefined ? pick('spread') : pick('shadowSpread'), 0);
    const offset = pick('offset') || pick('shadowOffset');
    const offX = offset && offset.length >= 2 ? finiteOr(offset[0], 0) : finiteOr(pick('offsetX'), 0);
    const offY = offset && offset.length >= 2 ? finiteOr(offset[1], 0) : finiteOr(pick('offsetY'), 0);
    fields.aExtra = [blur, spread, offX, offY];
  } else if (kind === RENDER_KIND.LINEAR_GRAD) {
    const angle = finiteOr(pick('angle') !== undefined ? pick('angle') : pick('angleDeg'), 180);
    let stopBase = finiteOr(pick('stopBase'), 0);
    const stops = pick('stops');
    const stopCount = Math.max(0, Math.round(finiteOr(pick('stopCount'), stops && typeof stops.length === 'number' ? stops.length : 0)));
    if (stops && gradientTableBuilder && pick('stopBase') === undefined) {
      stopBase = gradientTableBuilder.addStops(stops);
    }
    fields.aExtra = [angle, stopBase, stopCount, borderWidth];
  } else if (kind === RENDER_KIND.RADIAL_GRAD) {
    const rx = finiteOr(pick('rx'), posSize[2] * 0.5);
    const ry = finiteOr(pick('ry'), posSize[3] * 0.5);
    const center = pick('center');
    const cx = center && center.length >= 2 ? finiteOr(center[0], 0) : finiteOr(pick('centerX') !== undefined ? pick('centerX') : pick('cx'), 0);
    const cy = center && center.length >= 2 ? finiteOr(center[1], 0) : finiteOr(pick('centerY') !== undefined ? pick('centerY') : pick('cy'), 0);
    fields.aExtra = [rx, ry, cx, cy];
  } else {
    fields.aExtra = [borderWidth, 0, 0, 0];
  }

  const borderColorRaw = pick('aBorderColor') !== undefined ? pick('aBorderColor') : pick('borderColor');
  fields.aBorderColor = borderColorRaw !== undefined ? parseColor(borderColorRaw) : [0, 0, 0, 0];

  const clipRaw = pick('aClipRect') !== undefined ? pick('aClipRect') : pick('clipRect');
  if (clipRaw && typeof clipRaw.length !== 'number' && typeof clipRaw === 'object') {
    fields.aClipRect = [
      finiteOr(clipRaw.x, 0),
      finiteOr(clipRaw.y, 0),
      finiteOr(clipRaw.w !== undefined ? clipRaw.w : clipRaw.width, -1),
      finiteOr(clipRaw.h !== undefined ? clipRaw.h : clipRaw.height, 0),
    ];
  } else {
    fields.aClipRect = clipRaw ? readVec4(clipRaw, [0, 0, -1, 0]) : [0, 0, -1, 0];
  }

  if (kind === RENDER_KIND.RADIAL_GRAD) {
    const uvrRaw = pick('aUVRect');
    const stops = pick('stops');
    const defaultCount = stops && typeof stops.length === 'number' ? stops.length : 0;
    let stopBase = finiteOr(pick('stopBase'), uvrRaw ? finiteOr(uvrRaw[0], 0) : 0);
    const stopCount = Math.max(0, Math.round(finiteOr(pick('stopCount'), uvrRaw && uvrRaw[1] > 0 ? uvrRaw[1] : defaultCount)));
    if (stops && gradientTableBuilder && pick('stopBase') === undefined) {
      stopBase = gradientTableBuilder.addStops(stops);
    }
    fields.aUVRect = [stopBase, stopCount, uvrRaw ? finiteOr(uvrRaw[2], 0) : 0, uvrRaw ? finiteOr(uvrRaw[3], 0) : 0];
  } else {
    const uvRaw = pick('aUVRect') !== undefined ? pick('aUVRect') : pick('uvRect');
    fields.aUVRect = uvRaw ? readVec4(uvRaw, [0, 0, 1, 1]) : [0, 0, 1, 1];
  }

  return fields;
}

export function writeRenderInstance(target, instanceIndex, spec, gradientTableBuilder) {
  const base = instanceIndex * INSTANCE_STRIDE_FLOATS;
  if (Array.isArray(spec) || ArrayBuffer.isView(spec)) {
    for (let i = 0; i < INSTANCE_STRIDE_FLOATS; i += 1) target[base + i] = Number(spec[i]) || 0;
    return target;
  }
  const fields = createInstanceFields(spec || {}, gradientTableBuilder);
  writeInstance(target, instanceIndex, fields);
  return target;
}

function lookupTable(table, key) {
  if (table == null) return undefined;
  if (typeof table === 'function') return table(key);
  if (table instanceof Map) return table.get(key);
  if (Array.isArray(table) || ArrayBuffer.isView(table)) {
    return Number.isInteger(key) && key >= 0 ? table[key] : undefined;
  }
  return table[key];
}

function unwrapTexture(entry) {
  if (entry === undefined || entry === null) return entry;
  if (typeof entry === 'object') {
    if (Object.prototype.hasOwnProperty.call(entry, 'texture')) return entry.texture;
    if (Object.prototype.hasOwnProperty.call(entry, 'glTexture')) return entry.glTexture;
    if (Object.prototype.hasOwnProperty.call(entry, 'handle')) return entry.handle;
  }
  return entry;
}

function sameScissor(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a.length !== 'number' || typeof b.length !== 'number') return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function resetBatchObject(target) {
  target.firstInstance = 0;
  target.instanceOffset = 0;
  target.count = 0;
  target.instanceCount = 0;
  target.byteOffset = 0;
  target.byteLength = 0;
  target.kind = -1;
  target.texturePage = 0;
  target.program = null;
  target.programKey = null;
  target.texture = null;
  target.textureKey = null;
  target.gradTable = undefined;
  target.scissor = null;
  target.hasGradient = false;
  target._mixKind = false;
  target._mixTexPage = false;
  return target;
}

function computeBatchesInto(data, count, options, outBatches, pool) {
  outBatches.length = 0;
  if (count <= 0) return outBatches;

  let open = null;
  for (let i = 0; i < count; i += 1) {
    const base = i * INSTANCE_STRIDE_FLOATS;
    const kind = Math.round(data[base + OFF_PARAMS]);
    const texPage = data[base + OFF_PARAMS + 1];
    const auxHandle = data[base + OFF_PARAMS + 2];
    const m = options.meta && options.meta[i] && typeof options.meta[i] === 'object'
      ? options.meta[i]
      : undefined;

    let programRef;
    if (m && Object.prototype.hasOwnProperty.call(m, 'program')) {
      programRef = m.program;
    } else if (typeof options.resolveProgram === 'function') {
      programRef = options.resolveProgram(kind, i, data, base);
    } else if (options.programs != null) {
      const p = lookupTable(options.programs, kind);
      programRef = p !== undefined ? p : options.program;
    } else {
      programRef = options.program;
    }
    if (programRef === undefined) programRef = null;
    const programKey = m && m.programKey !== undefined ? m.programKey : programRef;

    let texHandle;
    let textureKey;
    if (m && Object.prototype.hasOwnProperty.call(m, 'texture')) {
      texHandle = m.texture;
      textureKey = m.textureKey !== undefined ? m.textureKey : texHandle;
    } else if (options.textures != null) {
      const raw = lookupTable(options.textures, texPage);
      const unwrapped = unwrapTexture(raw);
      if (unwrapped !== undefined) {
        texHandle = unwrapped;
        textureKey = unwrapped;
      } else {
        texHandle = null;
        textureKey = texPage;
      }
      if (m && m.textureKey !== undefined) textureKey = m.textureKey;
    } else {
      texHandle = null;
      textureKey = texPage;
    }

    let gradTableRef;
    if (m && Object.prototype.hasOwnProperty.call(m, 'gradTable')) {
      gradTableRef = m.gradTable;
    } else if (typeof options.gradTableFor === 'function') {
      gradTableRef = options.gradTableFor({ index: i, kind, texturePage: texPage, auxHandle, base });
    } else if (options.gradTables != null && (kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD) && auxHandle >= 0) {
      const g = lookupTable(options.gradTables, auxHandle);
      gradTableRef = g !== undefined ? g : options.gradTable;
    } else {
      gradTableRef = options.gradTable;
    }
    const gradKey = gradTableRef === undefined ? DEFAULT_GRAD_KEY : gradTableRef;

    const scissor = m && m.scissor !== undefined ? m.scissor : (options.scissor !== undefined ? options.scissor : null);
    const isGradient = kind === RENDER_KIND.LINEAR_GRAD || kind === RENDER_KIND.RADIAL_GRAD;

    if (open
      && Object.is(open.programKey, programKey)
      && Object.is(open.textureKey, textureKey)
      && Object.is(open._gradKey, gradKey)
      && sameScissor(open.scissor, scissor)) {
      open.count += 1;
      open.instanceCount = open.count;
      open.byteLength = open.count * INSTANCE_STRIDE_BYTES;
      if (open.kind !== kind) open._mixKind = true;
      if (open.texturePage !== texPage) open._mixTexPage = true;
      open.hasGradient = open.hasGradient || isGradient;
      continue;
    }

    const slot = outBatches.length;
    let batchObj = pool ? pool[slot] : undefined;
    if (!batchObj) {
      batchObj = {};
      if (pool) pool[slot] = batchObj;
    }
    resetBatchObject(batchObj);
    batchObj.firstInstance = i;
    batchObj.instanceOffset = i;
    batchObj.count = 1;
    batchObj.instanceCount = 1;
    batchObj.byteOffset = i * INSTANCE_STRIDE_BYTES;
    batchObj.byteLength = INSTANCE_STRIDE_BYTES;
    batchObj.kind = kind;
    batchObj.texturePage = texPage;
    batchObj.program = programRef;
    batchObj.programKey = programKey;
    batchObj.texture = texHandle == null ? null : texHandle;
    batchObj.textureKey = textureKey;
    batchObj.gradTable = gradTableRef;
    batchObj._gradKey = gradKey;
    batchObj.scissor = scissor;
    batchObj.hasGradient = isGradient;
    outBatches.push(batchObj);
    open = batchObj;
  }

  for (let i = 0; i < outBatches.length; i += 1) {
    const b = outBatches[i];
    if (b._mixKind) b.kind = -1;
    if (b._mixTexPage) b.texturePage = -1;
  }
  return outBatches;
}

export function groupInstances(instances, count, options = {}) {
  if (!instances || typeof instances.length !== 'number') {
    throw new TypeError('groupInstances: instances must be array-like');
  }
  const isTyped = ArrayBuffer.isView(instances);
  const maxCount = isTyped
    ? Math.floor(instances.length / INSTANCE_STRIDE_FLOATS)
    : instances.length;
  const n = count === undefined ? maxCount : count;
  if (!Number.isInteger(n) || n < 0 || n > maxCount) {
    throw new RangeError(`groupInstances: invalid instance count ${String(n)} (max ${maxCount})`);
  }
  let data;
  let meta = options.meta;
  if (isTyped) {
    data = instances instanceof Float32Array
      ? instances
      : new Float32Array(instances.buffer, instances.byteOffset, instances.length);
  } else {
    data = new Float32Array(n * INSTANCE_STRIDE_FLOATS);
    for (let i = 0; i < n; i += 1) {
      writeRenderInstance(data, i, instances[i]);
      if (!meta && instances[i] && typeof instances[i] === 'object') {
        if (!options._autoMeta) options = { ...options, meta: [] };
        meta = options.meta;
        if (meta) meta[i] = instances[i];
      }
    }
  }
  const batches = [];
  computeBatchesInto(data, n, options, batches, null);
  return { batches, drawCalls: batches.length, instanceCount: n };
}

export function normalizeGradientTableInput(table) {
  if (table == null) return null;
  let resolved = table;
  if (typeof resolved.build === 'function' && !ArrayBuffer.isView(resolved) && !resolved.data) {
    resolved = resolved.build();
  }
  if (ArrayBuffer.isView(resolved)) {
    const floats = resolved instanceof Float32Array
      ? resolved
      : new Float32Array(resolved.buffer, resolved.byteOffset, resolved.length);
    if (floats.length === 0 || floats.length % 4 !== 0) {
      throw new RangeError('gradTable Float32Array length must be a positive multiple of 4');
    }
    return {
      data: floats,
      width: floats.length / 4,
      height: 1,
      version: undefined,
      source: table,
      isData: true,
    };
  }
  if (typeof resolved === 'object' && resolved.data && ArrayBuffer.isView(resolved.data)) {
    const data = resolved.data instanceof Float32Array
      ? resolved.data
      : new Float32Array(resolved.data.buffer, resolved.data.byteOffset, resolved.data.length);
    const height = Math.max(1, Math.round(finiteOr(resolved.height, 1)));
    const width = resolved.width !== undefined
      ? Math.round(resolved.width)
      : Math.floor(data.length / (4 * height));
    if (width < 1 || data.length < width * height * 4) {
      throw new RangeError(`gradTable invalid dimensions ${width}x${height} for data length ${data.length}`);
    }
    return {
      data,
      width,
      height,
      version: typeof resolved.version === 'number' ? resolved.version : undefined,
      source: resolved,
      isData: true,
    };
  }
  return { texture: resolved, isData: false, source: resolved };
}

export function ensureGradientTableGLTexture(gl, table, state) {
  const norm = normalizeGradientTableInput(table);
  if (!norm) return { texture: null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  if (!norm.isData) {
    return { texture: norm.texture || null, uploaded: false, uploadBytes: 0, width: 0, height: 0 };
  }

  const allocW = nextPowerOfTwo(Math.max(2, norm.width));
  const allocH = nextPowerOfTwo(Math.max(1, norm.height));
  let needNewTexture = !state.texture || state.allocatedWidth !== allocW || state.allocatedHeight !== allocH;

  if (needNewTexture) {
    if (state.texture && typeof gl.deleteTexture === 'function') {
      gl.deleteTexture(state.texture);
    }
    state.texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, state.texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, allocW, allocH);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    state.allocatedWidth = allocW;
    state.allocatedHeight = allocH;
  } else {
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, state.texture);
  }

  const needUpload = needNewTexture
    || norm.version === undefined
    || state.uploadedVersion !== norm.version
    || state.uploadedData !== norm.data
    || state.uploadedWidth !== norm.width
    || state.uploadedHeight !== norm.height;

  let uploadBytes = 0;
  if (needUpload) {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, norm.width, norm.height, gl.RGBA, gl.FLOAT, norm.data);
    uploadBytes = norm.width * norm.height * 4 * FLOAT_BYTES;
    state.uploadedVersion = norm.version;
    state.uploadedData = norm.data;
    state.uploadedWidth = norm.width;
    state.uploadedHeight = norm.height;
  }

  return {
    texture: state.texture,
    uploaded: needUpload,
    uploadBytes,
    width: norm.width,
    height: norm.height,
  };
}

function isPlainObjectItem(item) {
  return item !== null && typeof item === 'object' && !ArrayBuffer.isView(item) && !Array.isArray(item);
}

export class RenderBatcher {
  constructor(options = {}) {
    const initialCap = nextPowerOfTwo(Math.max(1, Math.floor(finiteOr(options.initialCapacity, 256))));
    this._capacityInstances = initialCap;
    this._data = new Float32Array(nextPowerOfTwo(initialCap * INSTANCE_STRIDE_FLOATS));
    this._batches = [];
    this._batchPool = [];
    this._meta = [];
    this._instanceCount = 0;
    this.gradientTable = new GradientTableBuilder(options.gradientTable || {});
    this.gradTableBuilder = this.gradientTable;
    this._gradTexStates = new WeakMap();
  }

  get instances() {
    return this._data;
  }

  get data() {
    return this._data;
  }

  get capacityInstances() {
    return this._capacityInstances;
  }

  get capacity() {
    return this._capacityInstances;
  }

  get capacityFloats() {
    return this._data.length;
  }

  get instanceCount() {
    return this._instanceCount;
  }

  get count() {
    return this._instanceCount;
  }

  get batches() {
    return this._batches;
  }

  get drawCalls() {
    return this._batches.length;
  }

  get instanceBufferBytes() {
    return this._data.byteLength;
  }

  _ensureCapacity(neededInstances) {
    if (neededInstances <= this._capacityInstances) return;
    let nextCap = this._capacityInstances;
    while (nextCap < neededInstances) nextCap *= 2;
    const nextData = new Float32Array(nextPowerOfTwo(nextCap * INSTANCE_STRIDE_FLOATS));
    nextData.set(this._data);
    this._data = nextData;
    this._capacityInstances = nextCap;
  }

  reset() {
    this._instanceCount = 0;
    this._meta.length = 0;
    this._batches.length = 0;
    this.gradientTable.reset();
    return this;
  }

  begin() {
    return this.reset();
  }

  beginFrame() {
    return this.reset();
  }

  push(item, meta) {
    const index = this._instanceCount;
    this._ensureCapacity(index + 1);
    writeRenderInstance(this._data, index, item, this.gradientTable);
    this._meta.push(meta !== undefined ? meta : (isPlainObjectItem(item) ? item : undefined));
    this._instanceCount = index + 1;
    return index;
  }

  batch(input, countOrOptions, maybeOptions) {
    let options = {};
    let count;
    if (typeof countOrOptions === 'number') {
      count = countOrOptions;
      options = maybeOptions || {};
    } else {
      options = countOrOptions || {};
      count = options.count;
    }

    this.reset();

    if (ArrayBuffer.isView(input)) {
      const floats = input instanceof Float32Array
        ? input
        : new Float32Array(input.buffer, input.byteOffset, input.length);
      const offsetInstances = Math.max(0, Math.floor(finiteOr(options.offset, 0)));
      const available = Math.max(0, Math.floor(floats.length / INSTANCE_STRIDE_FLOATS) - offsetInstances);
      const n = count === undefined ? available : count;
      if (!Number.isInteger(n) || n < 0 || n > available) {
        throw new RangeError(`RenderBatcher.batch: invalid count ${String(n)} (available ${available})`);
      }
      this._ensureCapacity(n);
      const srcStart = offsetInstances * INSTANCE_STRIDE_FLOATS;
      const totalFloats = n * INSTANCE_STRIDE_FLOATS;
      for (let k = 0; k < totalFloats; k += 1) this._data[k] = floats[srcStart + k];
      this._instanceCount = n;
      return this._finishBatch(options);
    }

    if (input == null) {
      return this._finishBatch(options);
    }

    if (typeof input === 'object' && !Array.isArray(input) && input.instances && !input.aPosSize && !input.fields) {
      const nestedOptions = { ...input, ...options };
      delete nestedOptions.instances;
      const nestedCount = input.count !== undefined ? input.count : count;
      if (nestedCount !== undefined) return this.batch(input.instances, nestedCount, nestedOptions);
      return this.batch(input.instances, nestedOptions);
    }

    if (typeof input.length === 'number' && typeof input !== 'string') {
      const n = count === undefined ? input.length : count;
      if (!Number.isInteger(n) || n < 0 || n > input.length) {
        throw new RangeError(`RenderBatcher.batch: invalid item count ${String(n)}`);
      }
      for (let i = 0; i < n; i += 1) {
        this.push(input[i], options.meta ? options.meta[i] : undefined);
      }
      return this._finishBatch(options);
    }

    this.push(input, options.meta ? options.meta[0] : undefined);
    return this._finishBatch(options);
  }

  build(options = {}) {
    return this._finishBatch(options);
  }

  _finishBatch(options) {
    const meta = options.meta || (this._meta.length >= this._instanceCount && this._instanceCount > 0 ? this._meta : undefined);
    const batchOptions = { ...options, meta };
    computeBatchesInto(this._data, this._instanceCount, batchOptions, this._batches, this._batchPool);
    const gradTable = options.gradTable !== undefined
      ? options.gradTable
      : this.gradientTable.build();
    return {
      instances: this._data,
      count: this._instanceCount,
      instanceCount: this._instanceCount,
      batches: this._batches,
      batchesInfo: this._batches,
      drawCalls: this._batches.length,
      gradTable,
      capacityInstances: this._capacityInstances,
      instanceBufferBytes: this._data.byteLength,
    };
  }

  uploadGradTable(gl, table) {
    if (!gl || typeof gl.createTexture !== 'function') {
      throw new TypeError('RenderBatcher.uploadGradTable: a WebGL2 context or mock gl is required');
    }
    let state = this._gradTexStates.get(gl);
    if (!state) {
      state = {};
      this._gradTexStates.set(gl, state);
    }
    const result = ensureGradientTableGLTexture(gl, table !== undefined ? table : this.gradientTable.build(), state);
    return result.texture;
  }
}
