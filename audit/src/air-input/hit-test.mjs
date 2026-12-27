/**
 * air-input 命中测试：按 air-vnode 树 + 布局矩形 + 计算样式求最上层可接收指针事件的元素。
 * 纯函数、零外部依赖；布局与样式一律经注入回调读取，不访问任何宿主全局能力。
 *
 * 命中排除规则（与绘制/浏览器语义对齐）：
 * - `display: none`：跳过节点本身与整棵子树；
 * - `pointer-events: none`：跳过节点自身的矩形判定，继续判定其后代与下层兄弟（可穿透）。
 *   子节点继承该值，除非显式写出非 `none` 值（如 `auto`）——同理 `visibility`
 *   也是继承属性，显式 `visible` 子孙可穿透 `hidden` 祖先（`readStyleInfo` 的
 *   `pointerState`/`visibilityState` 为三态：`none`/`hidden`、`auto`/`visible`
 *   与 `null`=未声明须继承；空样式对象（未声明）不同于已结算的 StyleRecord/
 *   computed 槽，遍历以父 ctx 继承值判定）。显式 `inherit` 等全局关键字
 *   不产生显式值（继承祖先）；`initial` 解析为初始值（`auto`/`visible`）；
 *   「存在但不可分类」的原始值按 CSS 初始 `auto` 兜底（与 `air-vnode`、
 *   `pointer-routing` 口径一致）；
 * - `visibility: hidden | collapse`：跳过节点自身；子节点按继承后的有效值判定，
 *   显式 `visibility: visible` 的子孙仍可命中（CSS 规则）；
 * - `clipRect`：节点及其后代的可用区域与祖先裁剪逐层求交，点落在裁剪外则整棵子树不参与命中；
 * - `overflow: hidden/scroll/auto/clip`：逐轴以节点布局盒为裁剪矩形约束溢出后代
 *   （含上溯到该节点自身的命中判定）；`absolute` 后代只受其包含块（最近定位
 *   祖先）及以上祖先的裁剪约束，包含块之下的内层裁剪祖先不约束（CSS 规则，
 *   无定位祖先时含块为初始含块、逃逸全部内层裁剪）；`fixed` 后代在无变换祖先
 *   时逃逸（与 `air-vnode` 同口径）；
 * - 文本节点命中后上溯到最近父元素作为事件目标（文本不是事件目标）。
 *
 * 变换（transform，见 transform.mjs）：
 * - 节点变换矩阵来自样式：普通样式对象的 `style.transform`（矩阵数组/对象/CSS 字符串）或 `style.transformRef`，
 *   StyleRecord 的 `TRANSFORM_REF` 句柄经 `sideTables.transform` / `sideTables.transforms` 解析；
 *   入参未提供侧表时回退到文档级 `doc._transformSideTables`（对象或返回对象的函数，与桥
 *   `resolveSideTables` 同一契约），显式入参优先；入参显式传 `sideTables: null`（或 getter
 *   返回 null）表示「无覆盖」，同样回退到文档级侧表（不表示禁用）；
 *   矩阵约定 `[a, b, c, d, tx, ty]`（CSS matrix(a,b,c,d,e,f)）。
 * - 默认布局读取中节点 `getBoundingClientRect()` 返回零面积盒（零桩）时穿透到 `doc._layoutProvider`
 *   继续查找真实几何；`_layoutRect()` 的结果（air-vnode 真实几何入口）优先且不被该回退覆盖。
 * - 多矩形（multi-rect）：布局返回数组/类数组矩形列表（`getLayoutOf` 或 `_layoutRects()`）时
 *   逐矩形判定，任一矩形命中即命中；节点 `clipRect` 仍按首矩形口径应用（见 `safeBoxes`）。
 * - transform-origin 取 `style.transformOrigin` / `style['transform-origin']`（含嵌套的
 *   `style.boxExtras.transformOrigin`），其次入参 `boxExtrasOf` / `getBoxExtras` 回调，
 *   缺省按 CSS 默认 50% 50%（盒中心）。
 * - 命中：把指针逆变换回节点未变换的文档空间，再与布局盒矩形做原半开区间判定（旋转/缩放/平移/斜切/矩阵组合
 *   都是精确四边形判定，而非 AABB）；奇异矩阵（如 scale(0)，行列式≈0）节点自身不可命中。
 * - 裁剪：节点自身 `clipRect` 经其变换矩阵变换四角取 AABB 后再与祖先裁剪求交；文本节点沿用父元素变换。
 * - 变换只作用于节点自身布局盒与自身 clipRect（与绘制侧每节点独立矩阵一致，不沿子树累乘）。
 * - 无变换/恒等矩阵/非法变换保持原有未变换分支（结果与无变换时一致）。
 *
 * 层叠（z-index）模型（有意的简化、确定性）：
 * - 有效 zIndex 仅在定位元素（`position` 非 `static`）或 flex/grid 项上生效；静态非弹性项的
 *   zIndex 按 CSS 忽略，留在常规流。无 `position` 字段时沿用旧行为（zIndex 直接生效），
 *   仅显式 `static` 触发忽略以保证向后兼容。「flex/grid 项」在命中遍历中按父节点解析
 *   （父元素 `display` 为 flex/inline-flex/grid/inline-grid 时其子元素即项，`visit` 以父 ctx
 *   判定），合成标志 `isFlexItem`/`isGridItem` 与元素自身 display 仍兼容其旧语义；
 *   `readStyleInfo(style)` 单参数调用无父上下文，静态项按非弹性项处理（合成标志除外）。
 * - 层叠上下文由有效非零 zIndex、或形成上下文的样式（`opacity < 1`、非恒等/非 `none` 的
 *   `transform`、或 `isolation: isolate`）开启；`readStyleInfo` 的
 *   `stackingContext` / `effectiveZ` 字段即有效值，后者无有效值时为 0。上下文节点将其
 *   整棵子树键在自身键之后（`baseKey`），后代 zIndex 不再与上下文外兄弟跨界比较（CSS 隔离）。
 *   StyleRecord 特例：`TRANSFORM_REF` 只要非 0/非 `0xffffffff` 即按形成上下文处理（句柄本身
 *   无矩阵可判恒等），对象形态 `transform` 同理——二者会因句柄/对象存在而隔离子树，
 *   与对象字符串形态需矩阵非恒等才形成上下文不同，属有意保守口径。
 * - 同一层叠上下文内的绘制/命中优先级由扁平键 `[layer, zIndex, preorder]` 决定：
 *   - layer 0：负 zIndex 上下文（z 升序，越接近 0 越在上）；
 *   - layer 1：常规流元素（按前序树序，后者在上，后代在后代之上）；
 *   - layer 2：正 zIndex 上下文（z 升序，越大越在上）。
 * - 上下文节点内部的后代键在其键之后继续追加；键按字典序比较，越大越在上；
 *   同 z 同层按前序树序决胜（DOM 中靠后的在上）。
 * - 未设置 zIndex 的普通重叠场景退化为「后者在上、子在上、可穿透」的常规命中顺序。
 */

import {
  DISPLAY, OVERFLOW, POSITION, POINTER_EVENTS, STYLE_STRIDE_U32, STYLE_U32, VISIBILITY,
  readStyleF32, readStyleI32, readStyleU32,
} from '../air-contracts/style-contract.mjs';
import {
  compareStackKeys, intersectRects, normalizeLayoutBox, rectContainsPoint,
} from './geometry.mjs';
import {
  composeTransformMatrix, inverseTransform, isIdentityTransform, normalizeTransformMatrix,
  readStyleTransform, resolveTransformOrigin, transformPoint, transformRectAabb,
} from './transform.mjs';

const EMPTY_STYLE_INFO = Object.freeze({
  displayNone: false,
  visibilityHidden: false,
  pointerEventsNone: false,
  // 旧形状的三态扩展经访问器惰性给出（见下方 defineProperty）：`deepEqual`
  // 不枚举，遍历侧恒以显式声明优先（见 resolveVisibilityState 等）。
  zIndex: 0,
  effectiveZ: 0,
  stackingContext: false,
});

// 三态字段在旧形状上以非枚举访问器挂载：对外 `readStyleInfo` 的可枚举键
// 与既有几何断言逐字一致（`Object.keys`/`deepEqual` 不见新键），但遍历
// 内部可读出显式声明。`visibilityState`: 'hidden'|'visible'|null；
// `pointerState`: 'none'|'auto'|null（null = 未声明，须按祖先继承）。
function defineStateAccessors(obj, visibilityState, pointerState, overflowClipX, overflowClipY, positionStr) {
  const defs = {
    visibilityState,
    pointerState,
    overflowClipX,
    overflowClipY,
    positionStr,
  };
  for (const key of Object.keys(defs)) {
    try {
      Object.defineProperty(obj, key, {
        enumerable: false, configurable: true, writable: false, value: defs[key],
      });
    } catch { /* 冻结/密封目标按无扩展字段处理（遍历侧有回退） */ }
  }
  return obj;
}

// 遍历侧三态回退：`readStyleInfo` 返回对象上的非枚举扩展读不到时（空样式/
// 旧供给形状），按布尔字段回推——`pointerEventsNone`/`visibilityHidden` 为显式
// `none`/`hidden`，否则视为未声明（null，继承祖先）。StyleRecord 与已结算
// computed（含空样式 0 槽）走扩展字段（恒有显式值）。
function resolveVisibilityState(info) {
  if (!info || typeof info !== 'object') return null;
  if (info.visibilityState !== undefined) return info.visibilityState;
  return info.visibilityHidden ? 'hidden' : null;
}

function resolvePointerState(info) {
  if (!info || typeof info !== 'object') return null;
  if (info.pointerState !== undefined) return info.pointerState;
  return info.pointerEventsNone ? 'none' : null;
}

function resolveOverflowClips(info) {
  if (!info || typeof info !== 'object') return { overflowClipX: false, overflowClipY: false };
  return {
    overflowClipX: info.overflowClipX === true,
    overflowClipY: info.overflowClipY === true,
  };
}

function resolvePositionStr(info) {
  if (!info || typeof info !== 'object') return null;
  return typeof info.positionStr === 'string' && info.positionStr !== '' ? info.positionStr : null;
}

const GLOBAL_CSS_KEYWORDS = new Set(['inherit', 'unset', 'revert', 'revert-layer']);

// 逐轴 overflow 是否裁剪：hidden/scroll/auto/clip 任一 token 命中即裁剪（与
// air-vnode/hit-test 的 axisClips 同口径）；数值走 OVERFLOW 枚举；非法值不裁剪。
const CLIP_OVERFLOW_VALUES = new Set(['hidden', 'clip', 'scroll', 'auto', 'overlay']);

function positionStringOf(rawPosition) {
  if (typeof rawPosition === 'string') {
    const s = lowerString(rawPosition);
    return s === '' ? null : s;
  }
  if (typeof rawPosition === 'number' && Number.isFinite(rawPosition)) {
    if (rawPosition === POSITION.STATIC) return 'static';
    if (rawPosition === POSITION.RELATIVE) return 'relative';
    if (rawPosition === POSITION.ABSOLUTE) return 'absolute';
    if (rawPosition === POSITION.FIXED) return 'fixed';
    if (rawPosition === POSITION.STICKY) return 'sticky';
    return null;
  }
  return null;
}

function positionStringFromCode(position) {
  if (position === POSITION.STATIC) return 'static';
  if (position === POSITION.RELATIVE) return 'relative';
  if (position === POSITION.ABSOLUTE) return 'absolute';
  if (position === POSITION.FIXED) return 'fixed';
  if (position === POSITION.STICKY) return 'sticky';
  return null;
}

function isPositionedStr(positionStr) {
  return positionStr === 'relative' || positionStr === 'absolute'
    || positionStr === 'fixed' || positionStr === 'sticky';
}

// overflow 裁剪矩形求交：保留矩形，仅收紧被裁剪轴（与祖先裁剪求交）。
// 未裁剪轴用 ±Infinity 表示无界；求交/包含必须逐轴按无穷安全方式计算
// （`-Infinity + Infinity` 为 NaN，直接走 geometry 的 intersectRects 会误杀）。
function axisClipIntersect(clip, rect, clipX, clipY) {
  if (!rect) return clip || null;
  const bounded = {
    x: clipX ? rect.x : Number.NEGATIVE_INFINITY,
    y: clipY ? rect.y : Number.NEGATIVE_INFINITY,
    width: clipX ? rect.width : Number.POSITIVE_INFINITY,
    height: clipY ? rect.height : Number.POSITIVE_INFINITY,
  };
  if (!clip) {
    return (clipX || clipY) ? bounded : null;
  }
  const left = Math.max(clip.x, bounded.x);
  const top = Math.max(clip.y, bounded.y);
  const right = Math.min(
    clip.width === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : clip.x + clip.width,
    bounded.width === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : bounded.x + bounded.width,
  );
  const bottom = Math.min(
    clip.height === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : clip.y + clip.height,
    bounded.height === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : bounded.y + bounded.height,
  );
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0) || !(height > 0)) return null;
  return { x: left, y: top, width, height };
}

function clipContainsPoint(rect, px, py) {
  if (!rect) return false;
  const right = rect.width === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY : rect.x + rect.width;
  const bottom = rect.height === Number.POSITIVE_INFINITY
    ? Number.POSITIVE_INFINITY : rect.y + rect.height;
  return px >= rect.x && px < right && py >= rect.y && py < bottom;
}

function isStyleRecordLike(style) {
  if (!style || typeof style !== 'object') return false;
  if (typeof ArrayBuffer !== 'undefined') {
    if (style instanceof ArrayBuffer) return true;
    if (ArrayBuffer.isView(style)) {
      return typeof style.length === 'number' && style.length >= STYLE_STRIDE_U32;
    }
  }
  return !!(style.f32 && style.u32 && typeof style.u32.length === 'number' && style.u32.length >= STYLE_STRIDE_U32);
}

function zIndexApplies(positionValue, displayValue, hasPositionField) {
  // 显式 static 时 zIndex 不适用（CSS）；缺字段时保持旧行为直接生效；
  // flex/grid 容器项（display flex/grid 家族）同样适用。StyleRecord 恒有 POSITION
  // 槽位（默认 STATIC=0），但旧语义对记录直接生效，故须以字段存在性区分：
  // hasPositionField=false 时直接生效。容器项的父级 display 由 visit 传入（见 resolveEffectiveZ）。
  if (!hasPositionField) return true;
  if (positionValue === POSITION.STATIC) {
    return displayValue === DISPLAY.FLEX || displayValue === DISPLAY.INLINE_FLEX
      || displayValue === DISPLAY.GRID || displayValue === DISPLAY.INLINE_GRID;
  }
  return true;
}

function isFlexGridDisplayValue(display) {
  if (display === DISPLAY.FLEX || display === DISPLAY.INLINE_FLEX
    || display === DISPLAY.GRID || display === DISPLAY.INLINE_GRID) return true;
  return FLEX_GRID_DISPLAYS.has(lowerString(display) || '');
}

function isFlexGridContainerStyle(style) {
  if (!style || typeof style !== 'object') return false;
  if (isStyleRecordLike(style)) {
    try {
      const display = readStyleU32(style, STYLE_U32.DISPLAY);
      return display === DISPLAY.FLEX || display === DISPLAY.INLINE_FLEX
        || display === DISPLAY.GRID || display === DISPLAY.INLINE_GRID;
    } catch {
      return false;
    }
  }
  let display = style.display;
  if (display === undefined) display = style['display'];
  return isFlexGridDisplayValue(display);
}

// visit 专用：static 项的 zIndex 是否因父级 flex/grid 容器而生效（父 display 解析）。
// 仅在 info 已判为零（显式 static 被忽略）时调用；不改 readStyleInfo 的单样本语义。
function resolveEffectiveZ(rawStyle, info, parentIsFlexGrid) {
  if (typeof info.effectiveZ === 'number' && info.effectiveZ !== 0) return info.effectiveZ;
  if (!parentIsFlexGrid) return info.effectiveZ || 0;
  if (!rawStyle || typeof rawStyle !== 'object') return info.effectiveZ || 0;
  if (isStyleRecordLike(rawStyle)) {
    // StyleRecord 旧语义：zIndex 对默认 STATIC 记录直接生效，info 已含其有效值，不重复解析。
    return info.effectiveZ || 0;
  }
  let rawZ = rawStyle.zIndex;
  if (rawZ === undefined) rawZ = rawStyle['z-index'];
  if (typeof rawZ === 'number' && Number.isFinite(rawZ)) return Math.trunc(rawZ);
  if (typeof rawZ === 'string') {
    const text = rawZ.trim();
    if (text !== '' && text.toLowerCase() !== 'auto') {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) return Math.trunc(parsed);
    }
  }
  return info.effectiveZ || 0;
}

function readRecordStyleInfo(style) {
  const display = readStyleU32(style, STYLE_U32.DISPLAY);
  const visibility = readStyleU32(style, STYLE_U32.VISIBILITY);
  const pointerEvents = readStyleU32(style, STYLE_U32.POINTER_EVENTS);
  const rawZ = readStyleI32(style, STYLE_U32.Z_INDEX);
  const zIndex = typeof rawZ === 'number' && Number.isFinite(rawZ) ? Math.trunc(rawZ) : 0;
  const position = readStyleU32(style, STYLE_U32.POSITION);
  const visibilityState = (visibility === VISIBILITY.HIDDEN || visibility === VISIBILITY.COLLAPSE)
    ? 'hidden' : 'visible';
  const pointerState = pointerEvents === POINTER_EVENTS.NONE ? 'none' : 'auto';
  let overflowClipX = false;
  let overflowClipY = false;
  try {
    const ox = readStyleU32(style, STYLE_U32.OVERFLOW_X);
    const oy = readStyleU32(style, STYLE_U32.OVERFLOW_Y);
    const clipAxis = (v) => v === OVERFLOW.HIDDEN || v === OVERFLOW.CLIP
      || v === OVERFLOW.SCROLL || v === OVERFLOW.AUTO;
    overflowClipX = clipAxis(ox);
    overflowClipY = clipAxis(oy);
  } catch { overflowClipX = false; overflowClipY = false; }
  // StyleRecord 旧语义：zIndex 直接定 rank（默认 STATIC 不忽略），保持向后兼容；
  // 仅当调用方显式写入非 STATIC 的 POSITION 时才进入定位判定（结果仍为生效）。
  const effectiveZ = zIndexApplies(position, display, position !== POSITION.STATIC) ? zIndex : 0;
  let opacity = 1;
  try {
    const op = readStyleF32(style, STYLE_U32.OPACITY);
    if (typeof op === 'number' && Number.isFinite(op)) opacity = op;
  } catch { opacity = 1; }
  let hasTransform = false;
  try {
    const ref = readStyleU32(style, STYLE_U32.TRANSFORM_REF);
    hasTransform = typeof ref === 'number' && ref !== 0xffffffff && ref !== 0;
  } catch { hasTransform = false; }
  const stackingContext = effectiveZ !== 0 || opacity < 1 || hasTransform;
  return defineStateAccessors({
    displayNone: display === DISPLAY.NONE,
    visibilityHidden: visibilityState === 'hidden',
    pointerEventsNone: pointerState === 'none',
    zIndex,
    effectiveZ,
    stackingContext,
  }, visibilityState, pointerState, overflowClipX, overflowClipY, positionStringFromCode(position));
}

function lowerString(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : null;
}

const FLEX_GRID_DISPLAYS = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);

// visibility/pointer-events 三态解析：
// - 'inherit'/'unset'/'revert'/'revert-layer' 等全局关键字不产生显式值（继承祖先），
//   对 pointer-events 而言 `unset` 在 CSS 中等价 inherit（该属性本身可继承）；
// - 'initial' 解析为初始值（visibility: visible / pointer-events: auto），是显式值；
// - 未声明（undefined/null/空串）返回 null（继承）；
// - 不可分类的字符串/其他原始值返回 'auto'/'visible' 兜底（CSS 非法声明被
//   丢弃、computed 回到初始值；与 air-vnode/hit-test 与 pointer-routing 一致）。
function visibilityStateOf(raw) {
  if (raw === undefined || raw === null) return null;
  if (raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 'visible';
    return (raw === VISIBILITY.HIDDEN || raw === VISIBILITY.COLLAPSE) ? 'hidden' : 'visible';
  }
  const v = lowerString(raw);
  if (v === null) return 'visible';
  if (v === '') return 'visible';
  if (GLOBAL_CSS_KEYWORDS.has(v)) return null;
  if (v === 'hidden' || v === 'collapse') return 'hidden';
  return 'visible';
}

function pointerEventsStateOf(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return 'auto';
    return raw === POINTER_EVENTS.NONE ? 'none' : 'auto';
  }
  const v = lowerString(raw);
  if (v === null) return 'auto';
  if (v === '') return 'auto';
  if (GLOBAL_CSS_KEYWORDS.has(v)) return null;
  if (v === 'none') return 'none';
  return 'auto';
}

function overflowAxisClips(style, camel, kebab, shorthand) {
  let raw;
  try { raw = style[camel]; } catch { raw = undefined; }
  // VStyleDeclaration 对未声明属性返回 ''（非 undefined）：空串视为未声明，
  // 回退 kebab 键后才走 shorthand（如 `overflow: hidden` 展开的双轴条目）。
  if (raw === undefined || raw === null || raw === '') {
    try { raw = style[kebab]; } catch { raw = undefined; }
  }
  if ((raw === undefined || raw === null || raw === '') && shorthand !== undefined) raw = shorthand;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw === OVERFLOW.HIDDEN || raw === OVERFLOW.CLIP
      || raw === OVERFLOW.SCROLL || raw === OVERFLOW.AUTO;
  }
  if (typeof raw === 'string') {
    const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return tokens.some((t) => CLIP_OVERFLOW_VALUES.has(t));
  }
  return false;
}

function readObjectStyleInfo(style) {
  const display = style.display;
  const displayNone = display === DISPLAY.NONE || lowerString(display) === 'none';

  const visibility = style.visibility;
  const visibilityState = visibilityStateOf(visibility);
  const visibilityHidden = visibilityState === 'hidden';

  let pointerEvents = style.pointerEvents;
  if (pointerEvents === undefined) pointerEvents = style['pointer-events'];
  const pointerState = pointerEventsStateOf(pointerEvents);
  const pointerEventsNone = pointerState === 'none';

  let rawZ = style.zIndex;
  if (rawZ === undefined) rawZ = style['z-index'];
  let zIndex = 0;
  if (typeof rawZ === 'number') {
    if (Number.isFinite(rawZ)) zIndex = Math.trunc(rawZ);
  } else if (typeof rawZ === 'string') {
    const text = rawZ.trim();
    if (text !== '' && text.toLowerCase() !== 'auto') {
      const parsed = Number(text);
      if (Number.isFinite(parsed)) zIndex = Math.trunc(parsed);
    }
  }
  // 显式 static 时忽略 zIndex（CSS），flex/grid 项除外；缺 position 字段保持旧行为。
  const positionRaw = style.position !== undefined ? style.position : undefined;
  const positionStr = lowerString(positionRaw);
  const isFlexGridItem = style.isFlexItem === true || style.isGridItem === true
    || FLEX_GRID_DISPLAYS.has(lowerString(display) || '');
  const effectiveZ = (positionStr === 'static' && !isFlexGridItem) ? 0 : zIndex;

  let opacityFormsContext = false;
  const rawOpacity = style.opacity;
  if (typeof rawOpacity === 'number' && Number.isFinite(rawOpacity) && rawOpacity < 1) opacityFormsContext = true;
  else if (typeof rawOpacity === 'string' && rawOpacity.trim() !== '') {
    const parsed = Number(rawOpacity.trim());
    if (Number.isFinite(parsed) && parsed < 1) opacityFormsContext = true;
  }

  let transformFormsContext = false;
  const rawTransform = style.transform;
  if (rawTransform !== undefined && rawTransform !== null && rawTransform !== '') {
    if (typeof rawTransform === 'string') {
      const t = rawTransform.trim().toLowerCase();
      if (t !== '' && t !== 'none') {
        const m = normalizeTransformMatrixSafe(rawTransform);
        transformFormsContext = m ? !isIdentityTransform(m) : true;
      }
    } else if (Array.isArray(rawTransform) || ArrayBuffer.isView(rawTransform)) {
      const m = normalizeTransformMatrixSafe(rawTransform);
      transformFormsContext = m ? !isIdentityTransform(m) : false;
    } else if (typeof rawTransform === 'object') {
      transformFormsContext = true;
    } else if (typeof rawTransform === 'number') {
      transformFormsContext = true;
    }
  }
  let isolationFormsContext = false;
  const rawIsolation = style.isolation;
  if (typeof rawIsolation === 'string' && rawIsolation.trim().toLowerCase() === 'isolate') {
    isolationFormsContext = true;
  }

  const stackingContext = effectiveZ !== 0 || opacityFormsContext || transformFormsContext || isolationFormsContext;
  let shorthandOverflow;
  try { shorthandOverflow = style.overflow; } catch { shorthandOverflow = undefined; }
  const overflowClipX = overflowAxisClips(style, 'overflowX', 'overflow-x', shorthandOverflow);
  const overflowClipY = overflowAxisClips(style, 'overflowY', 'overflow-y', shorthandOverflow);
  const resolvedPositionStr = positionStringOf(positionRaw);
  return defineStateAccessors({
    displayNone,
    visibilityHidden,
    pointerEventsNone,
    zIndex,
    effectiveZ,
    stackingContext,
  }, visibilityState, pointerState, overflowClipX, overflowClipY, resolvedPositionStr);
}

function normalizeTransformMatrixSafe(value) {
  try {
    return normalizeTransformMatrix(value);
  } catch {
    return null;
  }
}

/**
 * 从样式源读取命中相关字段：兼容 air-contracts 80-word StyleRecord（含 ArrayBuffer/TypedArray 视图）
 * 与 CSS 风格对象（camelCase / kebab-case 键；数值枚举与字符串值均可）。空样式返回可见默认值。
 * `visibilityState`/`pointerState` 为三态：`'hidden'`/`'visible'` 与 `'none'`/`'auto'`
 * 为显式声明值，`null` 表示未声明（须按祖先继承值判定，见 `hitTestDocument`）。
 * @param {any} style
 * @returns {{ displayNone: boolean, visibilityHidden: boolean, pointerEventsNone: boolean, visibilityState: string|null, pointerState: string|null, overflowClipX: boolean, overflowClipY: boolean, positionStr: string|null, zIndex: number, effectiveZ: number, stackingContext: boolean }}
 */
export function readStyleInfo(style) {
  if (!style || typeof style !== 'object') return EMPTY_STYLE_INFO;
  try {
    if (isStyleRecordLike(style)) return readRecordStyleInfo(style);
    return readObjectStyleInfo(style);
  } catch {
    return EMPTY_STYLE_INFO;
  }
}

/**
 * 默认样式源：优先节点 `styleRecord`（StyleRecord），其次行内 `style`（含 VStyleDeclaration）。
 * 文本节点无样式时返回 null，由命中测试回退到父元素样式（继承语义）。
 * @param {any} node
 */
export function defaultStyleOfNode(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.styleRecord !== undefined && node.styleRecord !== null) return node.styleRecord;
  if (node.style && typeof node.style === 'object') return node.style;
  return null;
}

/**
 * 向布局提供者（函数 / {getRect} / {query} / {getBoundingClientRect} 对象）查询节点原始矩形。
 * 异常与空结果一律返回 null。
 * @param {any} provider
 * @param {object} node
 */
export function queryLayoutProvider(provider, node) {
  if (!provider) return null;
  try {
    if (typeof provider === 'function') {
      const hit = provider(node);
      return hit && typeof hit === 'object' ? hit : null;
    }
    if (typeof provider === 'object') {
      const fn = typeof provider.getRect === 'function' ? provider.getRect
        : typeof provider.query === 'function' ? provider.query
          : typeof provider.getBoundingClientRect === 'function' ? provider.getBoundingClientRect
            : null;
      if (fn) {
        const hit = fn.call(provider, node);
        return hit && typeof hit === 'object' ? hit : null;
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 默认布局读取：先节点自身的 `_layoutRect()`（保留 clipRect / w / h），其次 `getBoundingClientRect()`，
 * 最后回退到 `doc._layoutProvider`（函数或对象）。
 * @param {object} doc
 * @param {object} node
 */
export function defaultGetLayoutOf(doc, node) {
  if (!node || typeof node !== 'object') return null;
  if (typeof node._layoutRects === 'function') {
    try {
      const list = node._layoutRects();
      if (Array.isArray(list) && list.length > 1) return list;
    } catch { /* 多矩形读取异常回退单矩形路径 */ }
  }
  if (typeof node._layoutRect === 'function') {
    try {
      const raw = node._layoutRect();
      if (raw && typeof raw === 'object') return raw;
    } catch { /* 布局提供者异常按无矩形处理 */ }
  }
  if (typeof node.getBoundingClientRect === 'function') {
    try {
      const raw = node.getBoundingClientRect();
      // 零面积盒（桩/零矩形）不当作节点真实几何：穿透到 doc._layoutProvider 继续查找；
      // 已归一化为空盒且无 provider 时仍返回该空格盒，保持既有「无几何→永不命中」结果。
      if (raw && typeof raw === 'object') {
        const probe = normalizeLayoutBox(raw);
        if (probe && probe.width === 0 && probe.height === 0 && doc && doc._layoutProvider) {
          const provided = queryLayoutProvider(doc._layoutProvider, node);
          if (provided) return provided;
        }
        return raw;
      }
    } catch { /* 忽略 */ }
  }
  if (doc && doc._layoutProvider) return queryLayoutProvider(doc._layoutProvider, node);
  return null;
}

function boxExtrasOriginOf(extras) {
  if (!extras || typeof extras !== 'object') return undefined;
  try {
    if (extras.transformOrigin !== undefined && extras.transformOrigin !== null) return extras.transformOrigin;
  } catch { /* 旁路记录异常按无原点处理 */ }
  return undefined;
}

function isTextNode(node) {
  return !!node && typeof node === 'object' && node.nodeType === 3;
}

function isElementNode(node) {
  return !!node && typeof node === 'object' && node.nodeType === 1;
}

/**
 * 对虚拟文档执行命中测试。
 * @param {{
 *   doc: object,
 *   x: number,
 *   y: number,
 *   getLayoutOf?: (node: object) => any,
 *   styleOf?: (node: object) => any,
 *   boxExtrasOf?: (node: object) => any,
 *   getBoxExtras?: (node: object) => any,
 *   sideTables?: object | (() => object),
 *   getSideTables?: () => object,
 * }} input `sideTables`/`getSideTables` 提供 transform 句柄侧表（`transform` / `transforms`）；
 * `boxExtrasOf`/`getBoxExtras` 提供含 `transformOrigin` 的旁路记录（次于样式内联原点）。
 * @returns {{ target: object, path: object[] }|null} `path` 为 `[documentElement..., target]` 元素链
 */
export function hitTestDocument(input) {
  if (!input || typeof input !== 'object') return null;
  const doc = input.doc || input.rootDocument || input.root || null;
  if (!doc || typeof doc !== 'object') return null;
  const x = input.x;
  const y = input.y;
  if (typeof x !== 'number' || !Number.isFinite(x)) return null;
  if (typeof y !== 'number' || !Number.isFinite(y)) return null;

  const useDefaultLayout = typeof input.getLayoutOf !== 'function';
  const layoutFn = useDefaultLayout
    ? (node) => defaultGetLayoutOf(doc, node)
    : input.getLayoutOf;
  const styleFn = typeof input.styleOf === 'function' ? input.styleOf : defaultStyleOfNode;
  const boxExtrasFn = typeof input.boxExtrasOf === 'function'
    ? input.boxExtrasOf
    : (typeof input.getBoxExtras === 'function' ? input.getBoxExtras : null);

  let sideTables = null;
  try {
    if (typeof input.getSideTables === 'function') sideTables = input.getSideTables();
    else if (typeof input.sideTables === 'function') sideTables = input.sideTables();
    else if (input.sideTables !== undefined) sideTables = input.sideTables;
  } catch {
    sideTables = null;
  }
  if (!sideTables || typeof sideTables !== 'object') sideTables = null;
  if (!sideTables) {
    // 文档级侧表回退（附加式）：宿主/样式解析器可把当前 transform 侧表挂到 doc 上，
    // 免得每帧重新构造桥选项。仅在入参未提供侧表时生效，不改变既有显式侧表优先级。
    // 入参显式传 null（或 getter 返回 null）同样走此处回退，语义为「无覆盖」，
    // 不表示禁用侧表；需要完全禁用时请提交显式恒等侧表。函数形态与桥一致，
    // 调用异常时按无侧表隔离处理。
    try {
      const attached = doc._transformSideTables;
      if (typeof attached === 'function') {
        const tables = attached();
        if (tables && typeof tables === 'object') sideTables = tables;
      } else if (attached && typeof attached === 'object') {
        sideTables = attached;
      }
    } catch {
      sideTables = null;
    }
  }

  function safeStyle(node) {
    try {
      return styleFn(node);
    } catch {
      return null;
    }
  }

  function safeBox(node) {
    let raw;
    try {
      raw = layoutFn(node);
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    return normalizeLayoutBox(raw);
  }

  // 多矩形归一化：数组/类数组列表逐项归一化（上限 64 项防病态输入放大扫描）；
  // 首个合法矩形承载 clipRect 与变换原点，其余只参与包含判定。单矩形路径返回 [box]。
  function safeBoxes(node) {
    let raw;
    try {
      raw = layoutFn(node);
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object') return null;
    const isList = Array.isArray(raw) || (typeof raw.length === 'number' && typeof raw.width !== 'number' && typeof raw.w !== 'number');
    if (!isList) {
      const single = normalizeLayoutBox(raw);
      return single ? [single] : null;
    }
    const boxes = [];
    const seen = new Set();
    const limit = Math.min(raw.length, 64);
    for (let i = 0; i < limit; i += 1) {
      let item;
      try {
        item = raw[i];
        if ((item === undefined || item === null) && typeof raw.item === 'function') item = raw.item(i);
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object' || seen.has(item)) continue;
      seen.add(item);
      const box = normalizeLayoutBox(item);
      if (box) boxes.push(box);
    }
    if (boxes.length === 0) return null;
    const first = boxes[0];
    for (let i = 1; i < boxes.length; i += 1) {
      if (!first.clipRect && boxes[i].clipRect) {
        first.clipRect = boxes[i].clipRect;
        break;
      }
    }
    return boxes;
  }

  function safeBoxExtras(node) {
    if (!boxExtrasFn) return null;
    try {
      const extras = boxExtrasFn(node);
      return extras && typeof extras === 'object' ? extras : null;
    } catch {
      return null;
    }
  }

  // 解析节点变换：返回文档坐标矩阵 D（未变换文档坐标 → 变换后文档坐标）与其逆；
  // 无变换/恒等矩阵/非法矩阵返回 null，调用方走原有未变换分支。
  function safeTransform(rawStyle, box, extrasOrigin) {
    if (!box) return null;
    let info;
    try {
      info = readStyleTransform(rawStyle, sideTables, { boxWidth: box.width, boxHeight: box.height });
    } catch {
      return null;
    }
    if (!info) return null;
    try {
      if (isIdentityTransform(info.matrix)) return null;
      const originRaw = info.origin !== undefined && info.origin !== null ? info.origin : extrasOrigin;
      const origin = resolveTransformOrigin(originRaw, box);
      const matrix = composeTransformMatrix(info.matrix, origin, box);
      if (!matrix) return null;
      return { matrix, inverse: inverseTransform(matrix), origin };
    } catch {
      return null;
    }
  }

  function pointInBox(box, transform) {
    if (!transform) return rectContainsPoint(box, x, y);
    if (!transform.inverse) return false;
    const local = transformPoint(transform.inverse, x, y);
    return !!local && rectContainsPoint(box, local.x, local.y);
  }

  function pointInBoxes(boxes, transform) {
    if (!boxes) return false;
    for (let i = 0; i < boxes.length; i += 1) {
      if (pointInBox(boxes[i], transform)) return true;
    }
    return false;
  }

  function clipBoxOf(rect, transform) {
    if (!transform) return rect;
    return transformRectAabb(rect, transform.matrix);
  }

  const state = { best: null };
  function consider(target, key, order) {
    if (!target || typeof target !== 'object') return;
    if (!state.best) {
      state.best = { target, key, order };
      return;
    }
    const cmp = compareStackKeys(key, state.best.key);
    if (cmp > 0 || (cmp === 0 && order > state.best.order)) {
      state.best = { target, key, order };
    }
  }

  const orderRef = { value: 0 };

  function visitChildren(node, ctx, inheritedClip, overflowClip, cbOverflowClip) {
    const children = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (let i = 0; i < children.length; i += 1) {
      visit(children[i], ctx, inheritedClip, overflowClip, cbOverflowClip);
    }
  }

  function visit(node, ctx, inheritedClip, overflowClip, cbOverflowClip) {
    if (!node || typeof node !== 'object') return;
    const nt = node.nodeType;
    if (nt === 9 || nt === 11) {
      visitChildren(node, ctx, inheritedClip, overflowClip, cbOverflowClip);
      return;
    }
    if (nt === 8) return;
    if (isElementNode(node)) {
      const rawStyle = safeStyle(node);
      const info = readStyleInfo(rawStyle);
      if (info.displayNone) return;
      orderRef.value += 1;
      const myOrder = orderRef.value;
      let key;
      let childBaseKey;
      // 父级 flex/grid 解析：ctx.parentIsFlexGrid 为真时 static 项 zIndex 生效（CSS），
      // 仅补回被单样本 readStyleInfo 判零的项，不改其余语义。
      const effectiveZ = resolveEffectiveZ(rawStyle, info, ctx.parentIsFlexGrid === true);
      const formsContext = info.stackingContext || effectiveZ !== 0;
      if (formsContext) {
        const layer = effectiveZ < 0 ? 0 : effectiveZ > 0 ? 2 : 1;
        key = ctx.baseKey.concat([layer, effectiveZ, myOrder]);
        childBaseKey = key;
      } else {
        key = ctx.baseKey.concat([1, 0, myOrder]);
        childBaseKey = ctx.baseKey;
      }
      const boxes = safeBoxes(node);
      const box = boxes ? boxes[0] : null;
      const extrasOrigin = boxExtrasFn ? boxExtrasOriginOf(safeBoxExtras(node)) : undefined;
      const transform = safeTransform(rawStyle, box, extrasOrigin);
      let clip = inheritedClip;
      if (box && box.clipRect) {
        const ownClip = clipBoxOf(box.clipRect, transform);
        if (!ownClip) return;
        clip = clip ? intersectRects(clip, ownClip) : ownClip;
        if (!clip || !rectContainsPoint(clip, x, y)) return;
      }

      // 祖先 overflow 裁剪逃逸：fixed 后代在无变换祖先时逃逸（与 air-vnode 同口径）；
      // absolute 后代在包含块（最近定位祖先）位于裁剪祖先之外时逃逸（CSS 规则），
      // 无定位祖先时含块为初始含块（视口），同样逃逸。
      const ownPositionStr = resolvePositionStr(info);
      const ownOverflowClips = resolveOverflowClips(info);
      // 包含块逃逸（CSS Overflow）：裁剪只约束包含块链上的后代。absolute
      // 后代的含块为最近定位祖先；含块之下的内层裁剪不约束它，含块本身及
      // 其上方祖先的裁剪仍约束。`cbOverflowClip` 随祖先链传递「含块及
      // 其上方」的裁剪交集，在定位祖先处整链重置（见 visitChildren 写回）。
      let inheritedOverflow = overflowClip || null;
      if (ownPositionStr === 'absolute') {
        inheritedOverflow = cbOverflowClip || null;
      } else if (ownPositionStr === 'fixed' && !ctx.hasTransformedAncestor) {
        inheritedOverflow = null;
      }

      // 继承后的有效值（visibility/pointer-events 均为继承属性）：显式声明覆盖
      // 祖先值，未声明继承父 ctx；本实现把「已声明但无条目」的空样式槽
      // （VStyleDeclaration 未声明读 `''`）按未声明处理（见
      // pointerEventsStateOf/visibilityStateOf），与 air-vnode `styleField`
      // 的空串→未声明口径一致。StyleRecord 恒有显式 slot 值，显式
      // `pointer-events: auto` 的后代在 `none` 覆盖层下仍可命中（CSS 规则）。
      const effVisibility = resolveVisibilityState(info) || ctx.effVisibility || 'visible';
      const effPointer = resolvePointerState(info) || ctx.effPointer || 'auto';

      // 祖先 overflow 裁剪约束本节点自身命中（与 air-vnode `visit` 的
      // `inheritedOverflow` 自判一致）：点落在裁剪链外且不在自身盒内时不算命中。
      if (boxes && effVisibility !== 'hidden' && effPointer !== 'none'
        && pointInBoxes(boxes, transform)
        && (!inheritedOverflow || clipContainsPoint(inheritedOverflow, x, y))) {
        consider(node, key, myOrder);
      }

      // 本节点 overflow 成为子孙的裁剪矩形（与已逃逸/继承的裁剪链求交）。
      let childOverflow = inheritedOverflow;
      if ((ownOverflowClips.overflowClipX || ownOverflowClips.overflowClipY) && box) {
        const ancRect = transform ? transformRectAabb(box, transform.matrix) : box;
        if (ancRect) {
          childOverflow = axisClipIntersect(inheritedOverflow, ancRect, ownOverflowClips.overflowClipX, ownOverflowClips.overflowClipY);
        }
      }
      // 包含块跟踪（CSS Overflow）：`cbOverflowClip` 是「含块及上方」裁剪
      // 交集（absolute 后代实际受约束的那一份）；定位祖先处整链重置为当前
      // inheritedOverflow（该祖先上方裁剪），再由本节点 overflow 叠加其一
      // 片段；非定位祖先原样下传。`childOverflow` 仍是给普通（静态/相对）
      // 后代的全量裁剪链。
      const isPositioned = isPositionedStr(ownPositionStr);
      // 含块重置取「本节点祖先全量裁剪」inheritedOverflow（本节点以上），
      // 再叠加本节点自身 overflow 片段（仅定位节点纳入，见下）——clipper
      // 成为含块时其自身 hidden 必须约束子孙，故重置点在叠加之前。
      const resetCb = isPositioned ? inheritedOverflow : (cbOverflowClip || null);
      let childCbOverflow = resetCb;
      // 仅定位节点（即后代的潜在含块）把自身 overflow 纳入含块链；含块之下
      // 的非定位裁剪祖先不在链上（absolute 后代逃逸它们）。
      if (isPositioned && (ownOverflowClips.overflowClipX || ownOverflowClips.overflowClipY) && box) {
        const ancRect = transform ? transformRectAabb(box, transform.matrix) : box;
        if (ancRect) {
          childCbOverflow = axisClipIntersect(resetCb, ancRect, ownOverflowClips.overflowClipX, ownOverflowClips.overflowClipY);
        }
      }
      const cbOutside = isPositioned ? false : ctx.containingBlockOutside;
      const childCtx = {
        baseKey: childBaseKey,
        parentKey: key,
        parentOrder: myOrder,
        info,
        effVisibility,
        effPointer,
        containingBlockOutside: cbOutside,
        hasTransformedAncestor: ctx.hasTransformedAncestor === true || !!transform,
        parentElement: node,
        parentRawStyle: rawStyle,
        parentTransform: transform,
        parentIsFlexGrid: isFlexGridContainerStyle(rawStyle),
      };
      visitChildren(node, childCtx, clip, childOverflow, childCbOverflow);
      return;
    }
    if (isTextNode(node)) {
      const ownStyle = safeStyle(node);
      const info = ownStyle ? readStyleInfo(ownStyle) : null;
      if (info && info.displayNone) return;
      const boxes = safeBoxes(node);
      const box = boxes ? boxes[0] : null;
      if (!box) return;
      // 解析器可能把祖先计算样式记录挂到文本节点；与父节点同一记录时变换按父盒解析（ctx.parentTransform）。
      const ownTransform = ownStyle && ownStyle !== ctx.parentRawStyle ? safeTransform(ownStyle, box) : null;
      const transform = ownTransform || ctx.parentTransform || null;
      if (box.clipRect) {
        const ownClip = clipBoxOf(box.clipRect, transform);
        if (!ownClip) return;
        const clip = inheritedClip ? intersectRects(inheritedClip, ownClip) : ownClip;
        if (!clip || !rectContainsPoint(clip, x, y)) return;
      }
      if (!pointInBoxes(boxes, transform)) return;
      // 有效继承值：文本节点显式样式优先，其余继承父元素 ctx（见 visit 元素分支）。
      const effVis = (info && resolveVisibilityState(info)) || ctx.effVisibility || 'visible';
      if (effVis === 'hidden') return;
      const effPointer = (info && resolvePointerState(info)) || ctx.effPointer || 'auto';
      if (effPointer === 'none') return;
      // 文本不改变包含块语义：按父元素定位（absolute 父的文本同样逃逸内层
      // 裁剪）——用 cbOverflowClip（父含块链）裁剪，与元素分支的 absolute
      // 自判一致。
      if (overflowClip && !clipContainsPoint(overflowClip, x, y)) return;
      if (!ctx.parentElement) return;
      consider(ctx.parentElement, ctx.parentKey, ctx.parentOrder);
    }
  }

  const rootCtx = {
    baseKey: [],
    parentKey: [],
    parentOrder: 0,
    info: EMPTY_STYLE_INFO,
    effVisibility: 'visible',
    effPointer: 'auto',
    containingBlockOutside: true,
    hasTransformedAncestor: false,
    parentElement: null,
    parentRawStyle: null,
    parentTransform: null,
    parentIsFlexGrid: false,
  };
  if (isElementNode(doc)) {
    visit(doc, rootCtx, null, null, null);
  } else {
    const children = Array.isArray(doc.childNodes) && doc.childNodes.length
      ? doc.childNodes
      : (doc.documentElement ? [doc.documentElement] : []);
    for (let i = 0; i < children.length; i += 1) visit(children[i], rootCtx, null, null, null);
  }

  if (!state.best) return null;
  const target = state.best.target;
  const path = [];
  let cur = target;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur.nodeType === 1 && guard < 100000) {
    path.push(cur);
    cur = cur.parentNode;
    guard += 1;
  }
  path.reverse();
  return { target, path };
}
