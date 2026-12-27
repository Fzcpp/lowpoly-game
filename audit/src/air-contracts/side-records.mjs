/**
 * 旁路侧表 shape 契约（text-stroke / animation / transform-origin / grid）。
 *
 * StyleRecord 的 80 word / 320B 是冻结 ABI（STYLE_STRIDE_U32===80 由
 * contracts.test.mjs 锁死），没有 transform-origin、text-stroke、animation
 * 或 grid 槽位。这四类语义长期以旁路记录传递，字段集、默认值与格式此前只写在
 * 生产方（air-style）与消费方（air-runtime / air-layout / air-input / air-assembly）
 * 各自的注释里，生产方之间也没有共享的校验。本契约把四个已在用的旁路 shape
 * 钉成可机检的字段集与默认值，四个校验函数只读不写、不做拷贝，返回结构化
 * `{ ok, errors }` 而非抛错（与 diagnostics-contract 的 validateDiagnosticsSnapshot
 * 同型）；未知附加字段不报错，仅当 `options.strict === true` 时才报错。
 *
 * 四个 shape 与生产方的对应关系（本契约不改这些模块，只描述其现行输出）：
 * - textStroke：air-style resolver 的 buildTextStroke 产物，经
 *   StyleResolver#getBoxExtras 暴露为 BoxExtras.textStroke（仅在声明或继承
 *   生效时出现），当前无运行时消费者；颜色 fallback 为元素自身颜色。
 * - animation：同上 BoxExtras.animation / BoxExtras.transition —— 仅是
 *   winning 声明的原文字符串，animation 与 transition 一律以字符串原样交付，
 *   本契约不解释这两个字符串的内部语义。
 * - transformOrigin：air-input 的 normalizeTransformOrigin 输出
 *   `{ kind: 'center'|'keywords'|'lengths', keywords, x, y }`；StyleRecord 只存
 *   TRANSFORM_REF 矩阵句柄，原点不入记录（STYLE_U32 无 origin 槽），走旁路。
 * - grid：air-style resolver 的 buildGridStyle 产物，经 getGridStyle 暴露；
 *   air-layout 消费的是 air-assembly adaptGridStyleRecord 转序列化后的原始
 *   CSS 声明形，两形以本契约的的结构化形为准，串形由适配器负责。
 *
 * 诚实缺口（本任务不做，后续任务另立）：
 * - @keyframes 规则目前在 air-assembly css-text 的提取阶段被跳过并计数，
 *   本契约不新增 keyframes 字段，animation 只交付引用它的原文字符串。
 * - text-stroke 在 air-runtime 的 normalizeBoxExtras 中被丢弃（无字段），
 *   补消费者需改 air-runtime（不在 M588 scope）。
 * - 记录层加槽（stride 80→N）会打破冻结 ABI 与五处锁死断言，本契约只做旁路，
 *   不动 STYLE_U32 / STYLE_U32_KIND / writeStyleDefaults。
 */

import { GRID_AUTO_FLOW, GRID_TRACK_KIND, TRANSFORM_ORIGIN } from './style-contract.mjs';

export const TEXT_STROKE_FIELDS = Object.freeze(['width', 'color']);
export const TEXT_STROKE_COLOR_FIELDS = Object.freeze(['r', 'g', 'b', 'a']);
export const ANIMATION_FIELDS = Object.freeze(['name', 'duration', 'delay', 'timingFunction', 'iterationCount', 'direction', 'fillMode', 'playState']);
export const BOX_EXTRAS_FIELDS = Object.freeze(['objectFit', 'objectPosition', 'clipPath', 'filter', 'backdropFilter', 'fontVariantNumeric', 'animation', 'transition', 'textStroke']);
export const TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD = 'transformOrigin';
export const TRANSFORM_ORIGIN_FIELDS = Object.freeze(['kind', 'keywords', 'x', 'y']);
export const TRANSFORM_ORIGIN_KEYWORDS_FIELD = 'keywords';

export const TEXT_STROKE_DEFAULT = Object.freeze({ width: 0, color: Object.freeze({ r: 0, g: 0, b: 0, a: 1 }) });
export const TEXT_STROKE_ABSENT = null;

export const ANIMATION_DEFAULT = Object.freeze({
  name: null,
  duration: null,
  delay: null,
  timingFunction: null,
  iterationCount: null,
  direction: null,
  fillMode: null,
  playState: null,
});
export const TRANSITION_DEFAULT = Object.freeze({
  property: null,
  duration: null,
  delay: null,
  timingFunction: null,
});

const TRACK_LENGTH_UNITS = ['px', '%', 'em', 'rem', 'vw', 'vh', 'calc'];
const TRACK_KINDS = new Set(['length', 'fr', 'auto', 'min-content', 'max-content', 'minmax', 'fit-content', 'repeat', 'line-names']);
const LINE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkUnknownFields(record, allowed, label, strict, errors) {
  if (strict !== true) return;
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) errors.push(`${label}.${key} is not a declared field`);
  }
}

function validateColorChannel(value, label, errors) {
  if (!isFiniteNumber(value) || value < 0 || value > 1) {
    errors.push(`${label} must be a finite number in [0, 1], got ${String(value)}`);
  }
}

/**
 * 校验 text-stroke 旁路记录 `{ width, color: { r, g, b, a } }`。
 * null / undefined 表示无 text-stroke（BoxExtras 中该字段缺席），校验通过。
 * width 为有限非负数（px）；color 四通道均为 0..1 有限数。
 * 严格模式下 color 必须四通道齐全；非严格模式缺失通道按元素颜色回退，
 * 合同上视为合法（与 resolver 的 currentColor 回退同型）。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTextStrokeRecord(record, options) {
  const errors = [];
  const strict = options && typeof options === 'object' ? options.strict === true : false;
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`textStroke must be an object, null, or undefined, got ${typeof record}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, TEXT_STROKE_FIELDS, 'textStroke', strict, errors);
  if (!isFiniteNumber(record.width) || record.width < 0) {
    errors.push(`textStroke.width must be a finite non-negative number (px), got ${String(record.width)}`);
  }
  if (!isPlainRecord(record.color)) {
    errors.push('textStroke.color must be an object { r, g, b, a }');
  } else {
    checkUnknownFields(record.color, TEXT_STROKE_COLOR_FIELDS, 'textStroke.color', strict, errors);
    for (const ch of TEXT_STROKE_COLOR_FIELDS) {
      if (!(ch in record.color)) {
        if (strict) errors.push(`textStroke.color.${ch} is required in strict mode`);
      } else {
        validateColorChannel(record.color[ch], `textStroke.color.${ch}`, errors);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * 校验 animation / transition 旁路记录 `{ name, duration, delay,
 * timingFunction, iterationCount, direction, fillMode, playState }`。
 * null / undefined 表示未声明（BoxExtras.animation 的未声明形就是 null）。
 * duration / delay 为以秒计的秒数：duration 必须为有限非负数，delay 可为负
 * （CSS 允许负延迟）；其余字段为字符串或 null。
 * animation 与 transition 同一校验器：transition 的字段子集
 * （property/duration/delay/timingFunction）见 TRANSITION_DEFAULT，
 * 多余的 animation 专属字段在非严格模式下容忍。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateAnimationRecord(record, options) {
  const errors = [];
  const strict = options && typeof options === 'object' ? options.strict === true : false;
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`animation must be an object, null, or undefined, got ${typeof record}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, ANIMATION_FIELDS, 'animation', strict, errors);
  for (const field of ['name', 'timingFunction', 'direction', 'fillMode', 'playState']) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      errors.push(`animation.${field} must be a string or null, got ${typeof value}`);
    }
  }
  if (record.duration !== undefined && record.duration !== null) {
    if (!isFiniteNumber(record.duration) || record.duration < 0) {
      errors.push(`animation.duration must be a finite non-negative number (seconds), got ${String(record.duration)}`);
    }
  }
  if (record.delay !== undefined && record.delay !== null) {
    if (!isFiniteNumber(record.delay)) {
      errors.push(`animation.delay must be a finite number (seconds, may be negative), got ${String(record.delay)}`);
    }
  }
  if (record.iterationCount !== undefined && record.iterationCount !== null) {
    const value = record.iterationCount;
    const okNumber = isFiniteNumber(value) && value > 0;
    if (!okNumber && value !== 'infinite') {
      errors.push(`animation.iterationCount must be a positive finite number or 'infinite', got ${String(value)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function validateOriginLength(value, label, errors) {
  if (value === undefined || value === null) return { kind: 'absent' };
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === 'auto') return { kind: 'auto' };
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(px|em|rem|vw|vh|%)?$/.test(trimmed)) return { kind: 'length' };
    return { kind: 'invalid' };
  }
  if (isFiniteNumber(value)) return { kind: 'length' };
  return { kind: 'invalid' };
}

/**
 * 校验 transform-origin 旁路记录（air-input 的 normalizeTransformOrigin 输出）。
 * 规范形为 `{ kind: 'center'|'keywords'|'lengths', keywords?, x?, y? }`。
 * null / undefined 表示未声明，回退默认中心 50% 50%（CSS 默认值，见
 * TRANSFORM_ORIGIN.DEFAULT_CENTER = 0），与记录 absence 同处理。
 * kind 缺省时由 keywords / x / y 推断，与 air-input 内部归一化同序。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateTransformOriginRecord(record, options) {
  const errors = [];
  const strict = options && typeof options === 'object' ? options.strict === true : false;
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`transformOrigin must be an object, null, or undefined, got ${typeof record}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, TRANSFORM_ORIGIN_FIELDS, 'transformOrigin', strict, errors);
  const kind = record.kind;
  if (kind === 'center') {
    return { ok: errors.length === 0, errors };
  }
  if (kind === 'keywords') {
    const keywords = record.keywords;
    if (!Array.isArray(keywords) || keywords.length < 1 || keywords.length > 2 || !keywords.every((k) => typeof k === 'string')) {
      errors.push('transformOrigin.keywords must be an array of 1 or 2 strings for kind "keywords"');
    } else if (strict) {
      const seen = new Set();
      for (const keyword of keywords) {
        const low = keyword.trim().toLowerCase();
        if (!['left', 'right', 'top', 'bottom', 'center'].includes(low)) {
          errors.push(`transformOrigin.keywords value ${JSON.stringify(keyword)} is not a CSS origin keyword`);
        }
        if (seen.has(low)) errors.push(`transformOrigin.keywords duplicates ${low}`);
        seen.add(low);
      }
    }
    return { ok: errors.length === 0, errors };
  }
  if (kind === 'lengths') {
    const x = validateOriginLength(record.x, 'transformOrigin.x', errors);
    const y = validateOriginLength(record.y, 'transformOrigin.y', errors);
    if (x.kind === 'invalid') errors.push(`transformOrigin.x is not a valid length or 'auto', got ${String(record.x)}`);
    if (y.kind === 'invalid') errors.push(`transformOrigin.y is not a valid length or 'auto', got ${String(record.y)}`);
    if (x.kind === 'absent' && y.kind === 'absent') {
      errors.push('transformOrigin with kind "lengths" requires at least one of x / y');
    }
    return { ok: errors.length === 0, errors };
  }
  if (kind !== undefined && kind !== null) {
    errors.push(`transformOrigin.kind must be "center", "keywords", or "lengths", got ${String(kind)}`);
    return { ok: false, errors };
  }
  const hasKeywords = record.keywords !== undefined && record.keywords !== null;
  const hasLengths = record.x !== undefined || record.y !== undefined;
  if (hasKeywords && hasLengths) {
    errors.push('transformOrigin without kind must not carry both keywords and x/y');
  } else if (hasKeywords) {
    return validateTransformOriginRecord({ kind: 'keywords', keywords: record.keywords }, options);
  } else if (hasLengths) {
    return validateTransformOriginRecord({ kind: 'lengths', x: record.x, y: record.y }, options);
  } else if (Object.keys(record).length === 0) {
    return { ok: true, errors };
  }
  return { ok: false, errors: errors.length > 0 ? errors : ['transformOrigin record has no recognized shape'] };
}

function validateTrack(track, label, errors, allowRepeat) {
  if (!isPlainRecord(track)) {
    errors.push(`${label} must be a track object, got ${typeof track}`);
    return;
  }
  const type = track.type;
  if (typeof type !== 'string' || !TRACK_KINDS.has(type) || !(type in GRID_TRACK_KIND_NAMES)) {
    errors.push(`${label}.type must be one of ${[...TRACK_KINDS].join('|')}, got ${String(type)}`);
    return;
  }
  if (type === 'length') {
    if (typeof track.unit !== 'string' || !TRACK_LENGTH_UNITS.includes(track.unit)) {
      errors.push(`${label}.unit must be one of ${TRACK_LENGTH_UNITS.join('|')}, got ${String(track.unit)}`);
    }
    if (!isFiniteNumber(track.value) || track.value < 0) {
      errors.push(`${label}.value must be a finite non-negative number, got ${String(track.value)}`);
    }
    if (track.unit === 'calc' && typeof track.expression !== 'string') {
      errors.push(`${label}.expression must be a string for calc tracks`);
    }
  } else if (type === 'fr') {
    if (!isFiniteNumber(track.value) || track.value < 0) {
      errors.push(`${label}.value must be a finite non-negative number for fr tracks, got ${String(track.value)}`);
    }
  } else if (type === 'minmax') {
    if (!isPlainRecord(track.min) || !isPlainRecord(track.max)) {
      errors.push(`${label} minmax form requires { min, max } track objects`);
    } else {
      if (track.min.type === 'minmax' || track.min.type === 'fit-content') errors.push(`${label}.min must not be minmax/fit-content`);
      if (track.max.type === 'minmax' || track.max.type === 'fit-content') errors.push(`${label}.max must not be minmax/fit-content`);
      if (track.min.type === 'fr') errors.push(`${label}.min must not be an fr track`);
      validateTrack(track.min, `${label}.min`, errors, false);
      validateTrack(track.max, `${label}.max`, errors, false);
    }
  } else if (type === 'fit-content') {
    const value = track.value;
    if (!isPlainRecord(value) || value.type !== 'length') {
      errors.push(`${label}.value must be a length track for fit-content`);
    } else {
      validateTrack(value, `${label}.value`, errors, false);
    }
  } else if (type === 'repeat') {
    if (!allowRepeat) errors.push(`${label} nested repeat() is not allowed`);
    const count = track.count;
    const okCount = count === 'auto-fill' || count === 'auto-fit' || (Number.isInteger(count) && count >= 1);
    if (!okCount) errors.push(`${label}.count must be an integer >= 1, 'auto-fill', or 'auto-fit', got ${String(count)}`);
    if (!Array.isArray(track.tracks) || track.tracks.length === 0) {
      errors.push(`${label}.tracks must be a non-empty track array`);
    } else {
      track.tracks.forEach((child, i) => validateTrack(child, `${label}.tracks[${i}]`, errors, false));
    }
  } else if (type === 'line-names') {
    if (!Array.isArray(track.names) || !track.names.every((n) => typeof n === 'string' && LINE_NAME_RE.test(n))) {
      errors.push(`${label}.names must be an array of valid grid line names`);
    }
  }
}

const GRID_TRACK_KIND_NAMES = Object.freeze(Object.fromEntries(
  Object.entries(GRID_TRACK_KIND).map(([name, value]) => [name.toLowerCase().replace(/_/g, '-'), value]),
));

function validateTrackList(list, label, errors) {
  if (!Array.isArray(list)) {
    errors.push(`${label} must be a track array, got ${typeof list}`);
    return;
  }
  list.forEach((track, i) => validateTrack(track, `${label}[${i}]`, errors, true));
}

const GRID_AUTO_FLOW_KEYWORDS = Object.freeze(['row', 'row dense', 'column', 'column dense']);

/**
 * 校验 grid 旁路记录（air-style resolver buildGridStyle 的输出形）。
 * null / undefined 表示无 grid 相关声明（getGridStyle 返回 null），通过。
 * templateColumns / templateRows 缺省为 []（`none`），autoRows / autoColumns
 * 缺省为 [{ type: 'auto' }]，与 resolver 的 fallbackFactory 一致。
 * columnGap / rowGap 为已解析的非负 px 数；justifyItems / alignItems /
 * alignSelf / justifySelf 为对齐关键字字符串；columnStart 等四线为
 * normalizeGridLine 归一化后的行字符串（'auto' / 整数 / 'span N' / 自定义名）。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateGridStyleRecord(record, options) {
  const errors = [];
  const strict = options && typeof options === 'object' ? options.strict === true : false;
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`gridStyle must be an object, null, or undefined, got ${typeof record}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, [
    'templateColumns', 'templateRows', 'autoRows', 'autoColumns', 'autoFlow',
    'columnGap', 'rowGap', 'justifyItems', 'alignItems', 'alignSelf', 'justifySelf',
    'columnStart', 'columnEnd', 'rowStart', 'rowEnd',
  ], 'gridStyle', strict, errors);

  if (record.templateColumns !== undefined && record.templateColumns !== null) validateTrackList(record.templateColumns, 'gridStyle.templateColumns', errors);
  if (record.templateRows !== undefined && record.templateRows !== null) validateTrackList(record.templateRows, 'gridStyle.templateRows', errors);
  if (record.autoRows !== undefined && record.autoRows !== null) validateTrackList(record.autoRows, 'gridStyle.autoRows', errors);
  if (record.autoColumns !== undefined && record.autoColumns !== null) validateTrackList(record.autoColumns, 'gridStyle.autoColumns', errors);

  if (record.autoFlow !== undefined && record.autoFlow !== null) {
    if (typeof record.autoFlow !== 'string' || !GRID_AUTO_FLOW_KEYWORDS.includes(record.autoFlow.trim().toLowerCase().replace(/\s+/g, ' '))) {
      errors.push(`gridStyle.autoFlow must be one of row|row dense|column|column dense, got ${String(record.autoFlow)}`);
    }
  }
  for (const field of ['columnGap', 'rowGap']) {
    const value = record[field];
    if (value !== undefined && value !== null && (!isFiniteNumber(value) || value < 0)) {
      errors.push(`gridStyle.${field} must be a finite non-negative number (px), got ${String(value)}`);
    }
  }
  for (const field of ['justifyItems', 'alignItems', 'alignSelf', 'justifySelf']) {
    const value = record[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      errors.push(`gridStyle.${field} must be a string, got ${typeof value}`);
    }
  }
  for (const field of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
    const value = record[field];
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.trim() === '')) {
      errors.push(`gridStyle.${field} must be a non-empty grid line string, got ${String(value)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export const GRID_STYLE_FIELDS = Object.freeze([
  'templateColumns', 'templateRows', 'autoRows', 'autoColumns', 'autoFlow',
  'columnGap', 'rowGap', 'justifyItems', 'alignItems', 'alignSelf', 'justifySelf',
  'columnStart', 'columnEnd', 'rowStart', 'rowEnd',
]);
export const GRID_STYLE_DEFAULT = Object.freeze({
  templateColumns: Object.freeze([]),
  templateRows: Object.freeze([]),
  autoRows: Object.freeze([Object.freeze({ type: 'auto' })]),
  autoColumns: Object.freeze([Object.freeze({ type: 'auto' })]),
  autoFlow: 'row',
  columnGap: 0,
  rowGap: 0,
  justifyItems: 'normal',
  alignItems: 'normal',
  alignSelf: 'auto',
  justifySelf: 'auto',
  columnStart: 'auto',
  columnEnd: 'auto',
  rowStart: 'auto',
  rowEnd: 'auto',
});

/**
 * 校验 BoxExtras 旁路记录（resolver getBoxExtras 的输出形加可选旁路字段）。
 * BoxExtras 是 textStroke 与 animation 的实际容器：textStroke 仅在声明
 * 或继承生效时出现，animation / transition 缺席时为 null。本校验只管
 * 这两字段的 shape，其余八字段（objectFit 等）由 air-runtime 的
 * normalizeBoxExtras 自行归一化，本契约不重复校验。transformOrigin 是
 * 本契约新增的可选旁路字段（TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD），
 * 现行生产方不产出该字段，出现时按 transform-origin 契约校验。
 *
 * @param {*} record
 * @param {{ strict?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateBoxExtrasRecord(record, options) {
  const errors = [];
  const strict = options && typeof options === 'object' ? options.strict === true : false;
  if (record === null || record === undefined) return { ok: true, errors };
  if (!isPlainRecord(record)) {
    errors.push(`boxExtras must be an object, null, or undefined, got ${typeof record}`);
    return { ok: false, errors };
  }
  checkUnknownFields(record, [...BOX_EXTRAS_FIELDS, TRANSFORM_ORIGIN_BOX_EXTRAS_FIELD], 'boxExtras', strict, errors);
  if (record.textStroke !== undefined) {
    const stroke = validateTextStrokeRecord(record.textStroke, options);
    for (const e of stroke.errors) errors.push(e);
  }
  if (record.animation !== undefined && record.animation !== null) {
    if (typeof record.animation === 'string') {
      // 现行 BoxExtras.animation 是 winning 声明原文字符串：合法交付形，
      // 本契约不解析其内部语义（见模块头诚实缺口）。
    } else if (isPlainRecord(record.animation)) {
      const anim = validateAnimationRecord(record.animation, options);
      for (const e of anim.errors) errors.push(e);
    } else {
      errors.push(`boxExtras.animation must be a string, an object, or null, got ${typeof record.animation}`);
    }
  }
  if (record.transition !== undefined && record.transition !== null) {
    if (typeof record.transition === 'string') {
      // 同 animation：原文字符串交付。
    } else if (isPlainRecord(record.transition)) {
      const trans = validateAnimationRecord(record.transition, options);
      for (const e of trans.errors) errors.push(e);
    } else {
      errors.push(`boxExtras.transition must be a string, an object, or null, got ${typeof record.transition}`);
    }
  }
  if (record.transformOrigin !== undefined) {
    const origin = validateTransformOriginRecord(record.transformOrigin, options);
    for (const e of origin.errors) errors.push(e);
  }
  return { ok: errors.length === 0, errors };
}
