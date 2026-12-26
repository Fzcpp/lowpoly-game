const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

export const FILTER_LUMA_WEIGHTS = Object.freeze([LUMA_R, LUMA_G, LUMA_B]);
export const FILTER_MAX_OPS = 8;

export const IDENTITY_COLOR_MATRIX = Object.freeze([
  1, 0, 0,
  0, 1, 0,
  0, 0, 1,
]);
export const IDENTITY_COLOR_OFFSET = Object.freeze([0, 0, 0]);

const COLOR_FUNCTIONS = new Set([
  'brightness',
  'contrast',
  'grayscale',
  'sepia',
  'saturate',
  'hue-rotate',
  'invert',
  'opacity',
]);

const PASS_FUNCTIONS = new Set(['blur', 'drop-shadow']);

export function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function identityMatrix() {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}

export function multiplyColorMatrices(a, b) {
  const out = new Array(9);
  for (let r = 0; r < 3; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      out[r * 3 + c] =
        a[r * 3] * b[c] +
        a[r * 3 + 1] * b[3 + c] +
        a[r * 3 + 2] * b[6 + c];
    }
  }
  return out;
}

export function composeFilterMatrices(steps) {
  const matrix = identityMatrix();
  const offset = [0, 0, 0];
  let alpha = 1;
  if (!steps || typeof steps[Symbol.iterator] !== 'function') {
    throw new TypeError('composeFilterMatrices: steps must be iterable');
  }
  for (const step of steps) {
    if (!step || !Array.isArray(step.matrix) || step.matrix.length !== 9) {
      throw new TypeError('composeFilterMatrices: each step needs a 9-element matrix');
    }
    const off = step.offset || step.offsets || [0, 0, 0];
    const nextMatrix = multiplyColorMatrices(step.matrix, matrix);
    const nextOffset = [0, 1, 2].map(
      (r) => step.matrix[r * 3] * offset[0] + step.matrix[r * 3 + 1] * offset[1] + step.matrix[r * 3 + 2] * offset[2] + off[r],
    );
    for (let i = 0; i < 9; i += 1) matrix[i] = nextMatrix[i];
    for (let i = 0; i < 3; i += 1) offset[i] = nextOffset[i];
    if (step.alpha !== undefined) alpha *= step.alpha;
  }
  return { matrix, offset, alpha };
}

export function filterMatrixFor(name, value) {
  const fn = String(name).trim().toLowerCase();
  switch (fn) {
    case 'brightness': {
      const v = finiteNumber(value, 'brightness');
      if (v < 0) throw new RangeError(`brightness must be >= 0, got ${v}`);
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [0, 0, 0], alpha: 1 };
    }
    case 'grayscale': {
      const p = clamp01(unitAmount(value, 'grayscale'));
      const inv = 1 - p;
      return {
        matrix: [
          inv + LUMA_R * p, LUMA_G * p, LUMA_B * p,
          LUMA_R * p, inv + LUMA_G * p, LUMA_B * p,
          LUMA_R * p, LUMA_G * p, inv + LUMA_B * p,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'contrast': {
      const v = finiteNumber(value, 'contrast');
      if (v < 0) throw new RangeError(`contrast must be >= 0, got ${v}`);
      const o = 0.5 - 0.5 * v;
      return { matrix: [v, 0, 0, 0, v, 0, 0, 0, v], offset: [o, o, o], alpha: 1 };
    }
    case 'saturate': {
      const v = finiteNumber(value, 'saturate');
      if (v < 0) throw new RangeError(`saturate must be >= 0, got ${v}`);
      const inv = 1 - v;
      return {
        matrix: [
          inv * LUMA_R + v, inv * LUMA_G, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G + v, inv * LUMA_B,
          inv * LUMA_R, inv * LUMA_G, inv * LUMA_B + v,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'sepia': {
      const p = clamp01(unitAmount(value, 'sepia'));
      const inv = 1 - p;
      return {
        matrix: [
          inv + p * 0.393, p * 0.769, p * 0.189,
          p * 0.349, inv + p * 0.686, p * 0.168,
          p * 0.272, p * 0.534, inv + p * 0.131,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'invert': {
      const p = clamp01(unitAmount(value, 'invert'));
      const a = 1 - 2 * p;
      const o = p;
      return { matrix: [a, 0, 0, 0, a, 0, 0, 0, a], offset: [o, o, o], alpha: 1 };
    }
    case 'hue-rotate': {
      const deg = parseAngleDegrees(value, 'hue-rotate');
      const rad = (deg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      return {
        matrix: [
          LUMA_R + cos * (1 - LUMA_R) - sin * LUMA_R,
          LUMA_G - cos * LUMA_G - sin * LUMA_G,
          LUMA_B - cos * LUMA_B + sin * (1 - LUMA_B),
          LUMA_R - cos * LUMA_R + sin * 0.143,
          LUMA_G + cos * (1 - LUMA_G) + sin * 0.140,
          LUMA_B - cos * LUMA_B - sin * 0.283,
          LUMA_R - cos * LUMA_R - sin * (1 - LUMA_R),
          LUMA_G - cos * LUMA_G + sin * LUMA_G,
          LUMA_B + cos * (1 - LUMA_B) + sin * LUMA_B,
        ],
        offset: [0, 0, 0],
        alpha: 1,
      };
    }
    case 'opacity': {
      const p = clamp01(unitAmount(value, 'opacity'));
      return { matrix: identityMatrix(), offset: [0, 0, 0], alpha: p };
    }
    default:
      throw new RangeError(`filterMatrixFor: unsupported color filter '${String(name)}'`);
  }
}

export function buildFilterState(filter, options = {}) {
  const parsed = typeof filter === 'string' ? parseCssFilter(filter, options) : normalizeParsedFilter(filter);
  const steps = parsed.functions
    .filter((fn) => COLOR_FUNCTIONS.has(fn.name))
    .map((fn) => ({ name: fn.name, value: fn.value, ...filterMatrixFor(fn.name, fn.value) }));
  const colorMatrix = steps
    .filter((s) => s.name !== 'opacity')
    .reduce((acc, step) => {
      const next = multiplyColorMatrices(step.matrix, acc.matrix);
      const off = [0, 1, 2].map(
        (r) => step.matrix[r * 3] * acc.offset[0] + step.matrix[r * 3 + 1] * acc.offset[1] + step.matrix[r * 3 + 2] * acc.offset[2] + step.offset[r],
      );
      return { matrix: next, offset: off };
    }, { matrix: identityMatrix(), offset: [0, 0, 0] });

  const opacity = steps.reduce((acc, step) => acc * (step.name === 'opacity' ? step.alpha : 1), 1) * (options.opacity !== undefined ? clamp01(options.opacity) : 1);

  return {
    ...parsed,
    steps,
    matrix: colorMatrix.matrix,
    offset: colorMatrix.offset,
    colorMatrix: colorMatrix.matrix,
    colorOffset: colorMatrix.offset,
    alpha: opacity,
    filterAlpha: opacity,
    hasColorOps: steps.length > 0,
    needsOffscreenPass: parsed.blurPx > 0 || parsed.functions.some((fn) => fn.name === 'blur' || fn.name === 'drop-shadow'),
  };
}

export function buildFilterMatrix(input, value) {
  if (input && typeof input === 'object') {
    if (Array.isArray(input.matrix) && value === undefined) {
      return attachMatrixMeta(input.matrix, input.offset || [0, 0, 0], input.alpha !== undefined ? input.alpha : 1);
    }
    const spec = input.filter !== undefined ? input.filter : input.value;
    const state = buildFilterState(spec, input);
    return attachMatrixMeta(state.matrix, state.offset, state.alpha);
  }
  if (value === undefined && typeof input === 'string' && /\(/.test(input)) {
    const state = buildFilterState(input);
    return attachMatrixMeta(state.matrix, state.offset, state.alpha);
  }
  const result = filterMatrixFor(input, value);
  return attachMatrixMeta(result.matrix, result.offset, result.alpha);
}

function attachMatrixMeta(matrix, offset, alpha) {
  const out = matrix.slice();
  Object.defineProperties(out, {
    matrix: { value: matrix.slice(), enumerable: false },
    offset: { value: Array.from(offset), enumerable: false },
    offsets: { value: Array.from(offset), enumerable: false },
    alpha: { value: alpha, enumerable: false },
  });
  return out;
}

export function applyFilterMatrix(matrixOrState, rgb, offset, alpha) {
  const m = Array.isArray(matrixOrState)
    ? matrixOrState
    : matrixOrState && Array.isArray(matrixOrState.matrix)
      ? matrixOrState.matrix
      : null;
  if (!m || m.length !== 9) throw new TypeError('applyFilterMatrix: matrix must be a 9-element array');
  const off = offset || (matrixOrState && !Array.isArray(matrixOrState) && (matrixOrState.offset || matrixOrState.offsets)) || [0, 0, 0];
  const a = alpha !== undefined
    ? alpha
    : matrixOrState && !Array.isArray(matrixOrState) && matrixOrState.alpha !== undefined
      ? matrixOrState.alpha
      : 1;
  const r = Number(rgb[0]);
  const g = Number(rgb[1]);
  const b = Number(rgb[2]);
  const out = [
    clamp01(m[0] * r + m[1] * g + m[2] * b + off[0]) * a,
    clamp01(m[3] * r + m[4] * g + m[5] * b + off[1]) * a,
    clamp01(m[6] * r + m[7] * g + m[8] * b + off[2]) * a,
  ];
  if (rgb.length >= 4 || a !== 1) out.push(a);
  return out;
}

export function parseCssFilter(input, options = {}) {
  const result = {
    brightness: 1,
    grayscale: 0,
    contrast: 1,
    saturate: 1,
    sepia: 0,
    invert: 0,
    hueRotateDeg: 0,
    blurPx: 0,
    opacity: 1,
    supported: true,
    unsupported: [],
    functions: [],
    warnings: [],
  };

  const source = input === undefined || input === null ? 'none' : String(input).trim();
  if (source === '' || source.toLowerCase() === 'none') {
    return result;
  }

  const tokens = tokenizeFunctions(source);
  for (const token of tokens) {
    if (token.type === 'error') {
      pushUnsupported(result, token.detail, token.name || 'malformed');
      continue;
    }
    const name = token.name;
    const rawArgs = token.args.trim();

    if (!COLOR_FUNCTIONS.has(name) && !PASS_FUNCTIONS.has(name) && name !== 'url') {
      pushUnsupported(result, name, token.raw);
      continue;
    }

    if (name === 'url') {
      pushUnsupported(result, name, token.raw);
      continue;
    }

    let value;
    try {
      value = parseFunctionArgument(name, rawArgs);
    } catch (err) {
      pushUnsupported(result, name, `${name}(${rawArgs})`);
      result.warnings.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    result.functions.push({ name, value, raw: token.raw });

    if (name === 'blur') {
      result.blurPx += value;
      if (!options.supportBlur && options.strictUnsupported) {
        pushUnsupported(result, name, token.raw);
      }
      continue;
    }
    if (name === 'drop-shadow') {
      pushUnsupported(result, name, token.raw);
      continue;
    }

    switch (name) {
      case 'brightness':
        result.brightness *= value;
        break;
      case 'grayscale':
        result.grayscale = clamp01(1 - (1 - result.grayscale) * (1 - value));
        break;
      case 'contrast':
        result.contrast *= value;
        break;
      case 'saturate':
        result.saturate *= value;
        break;
      case 'sepia':
        result.sepia = clamp01(1 - (1 - result.sepia) * (1 - value));
        break;
      case 'invert':
        result.invert = clamp01(1 - (1 - result.invert) * (1 - value));
        break;
      case 'hue-rotate':
        result.hueRotateDeg += value;
        break;
      case 'opacity':
        result.opacity *= value;
        break;
      default:
        break;
    }
  }

  result.hueRotateDeg = ((result.hueRotateDeg % 360) + 360) % 360;
  result.hueRotate = result.hueRotateDeg;
  if (result.functions.length > FILTER_MAX_OPS) {
    result.warnings.push(`chain>${FILTER_MAX_OPS}`);
    if (options.enforceMaxOps !== false) {
      pushUnsupported(result, 'chain', `chain>${FILTER_MAX_OPS}`);
    }
  }
  return result;
}

export function parseCssFilterChain(input, options) {
  return parseCssFilter(input, options);
}

function normalizeParsedFilter(value) {
  if (!value || typeof value !== 'object') return parseCssFilter('none');
  if (Array.isArray(value.functions)) {
    const base = parseCssFilter('none');
    return { ...base, ...value };
  }
  return parseCssFilter('none');
}

function pushUnsupported(result, name, raw) {
  const entry = String(name);
  if (!result.unsupported.includes(entry)) result.unsupported.push(entry);
  result.supported = false;
}

function tokenizeFunctions(source) {
  const tokens = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    while (i < n && /\s/.test(source[i])) i += 1;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && /[a-zA-Z0-9_-]/.test(source[i])) i += 1;
    if (i === nameStart) {
      tokens.push({ type: 'error', detail: source.slice(i, i + 10), name: source[i] });
      i += 1;
      continue;
    }
    const name = source.slice(nameStart, i).toLowerCase();
    while (i < n && /\s/.test(source[i])) i += 1;
    if (i >= n || source[i] !== '(') {
      tokens.push({ type: 'error', detail: `${name}: missing '('`, name });
      while (i < n && source[i] !== ')' && !/\s/.test(source[i])) i += 1;
      continue;
    }
    i += 1;
    const argsStart = i;
    let depth = 1;
    let quote = null;
    while (i < n && depth > 0) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
      i += 1;
    }
    if (depth !== 0) {
      tokens.push({ type: 'error', detail: `${name}: unclosed '('`, name });
      break;
    }
    const args = source.slice(argsStart, i);
    i += 1;
    const raw = source.slice(nameStart, i);
    if (args.includes('(') && name !== 'drop-shadow' && name !== 'url') {
      tokens.push({ type: 'error', detail: `${name}: nested function not allowed`, name });
      continue;
    }
    tokens.push({ type: 'fn', name, args, raw });
  }
  return tokens;
}

function parseFunctionArgument(name, rawArgs) {
  const trimmed = rawArgs.trim();
  if (name === 'drop-shadow') {
    if (trimmed.length === 0) throw new RangeError('drop-shadow requires shadow arguments');
    return trimmed;
  }
  const tokens = trimmed === '' ? [] : trimmed.split(/\s+/);
  if (tokens.length > 1) {
    throw new RangeError(`${name}() expects at most one argument, got '${rawArgs}'`);
  }
  if (tokens.length === 0) {
    if (name === 'hue-rotate') return 0;
    return 1;
  }
  const token = tokens[0];
  if (name === 'blur') {
    if (token.toLowerCase() === '0') return 0;
    const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px)?$/i.exec(token);
    if (!m) throw new RangeError(`blur() expects a non-negative px length, got '${token}'`);
    const px = Number(m[1]);
    if (!Number.isFinite(px) || px < 0) throw new RangeError(`blur() radius must be >= 0, got '${token}'`);
    return px;
  }
  if (name === 'hue-rotate') return parseAngleDegrees(token, 'hue-rotate');
  if (name === 'grayscale' || name === 'sepia' || name === 'invert' || name === 'opacity') {
    return clamp01(parseAmountToken(token, name));
  }
  const num = parseAmountToken(token, name);
  if (num < 0) throw new RangeError(`${name}() argument must be >= 0, got '${token}'`);
  return num;
}

function parseAmountToken(token, label) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%)?$/i.exec(String(token).trim());
  if (!m) throw new RangeError(`${label}: invalid numeric argument '${String(token)}'`);
  const base = Number(m[1]);
  if (!Number.isFinite(base)) throw new RangeError(`${label}: non-finite argument`);
  return m[2] ? base / 100 : base;
}

function parseAngleDegrees(value, label) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label}: non-finite angle`);
    return value;
  }
  const token = String(value).trim();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)?$/i.exec(token);
  if (!m) throw new RangeError(`${label}: invalid angle '${token}'`);
  const num = Number(m[1]);
  const unit = (m[2] || 'deg').toLowerCase();
  if (unit === 'rad') return (num * 180) / Math.PI;
  if (unit === 'grad') return (num * 360) / 400;
  if (unit === 'turn') return num * 360;
  return num;
}

function finiteNumber(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  return n;
}

function unitAmount(value, label) {
  if (typeof value === 'string') return parseAmountToken(value, label);
  const n = finiteNumber(value, label);
  return clamp01(n);
}
