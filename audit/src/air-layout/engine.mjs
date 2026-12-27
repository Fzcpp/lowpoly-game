/**
 * air-layout 引擎入口：wasm 能力探测 + 适配器接口 + JS 主实现桥接。
 *
 * 结论（M515 调研）：现有 `audit-layout-kernel` 的 LK2/AUDIT ABI 消费的是 64B 节点记录 +
 * style_id 样式池（池内为 CSS 名/值的 JSON 或 typed wire StyleRecord，由 Rust 侧 `style.rs`
 * 解析 `serde_json::Value`），与 air-contracts 的 80-word 扁平 `StyleRecord` 树差距过大；
 * 文本布局在 Rust 侧走 TextBundle/字体度量表，不接注入式 `measureTextRun` 回调。
 * 因此本阶段主实现为确定性纯 JS（`source: 'js'`），wasm 侧保留：
 *   - `probeWasmLayoutSupport(wasmBytes, { WebAssemblyModule })` 能力探测；
 *   - `WASM_MIGRATION_GAPS`：后续 Rust 内核专项需要补齐的精确 API 缺口清单；
 *   - `createWasmLayoutAdapter` / `createLayoutEngine` 适配器接口；
 * 未覆盖特性一律由 JS 精算并标注 `source: 'js'`。
 */

import { createJsLayout, LAYOUT_ENGINE_SOURCE } from './js-layout.mjs';
import { AUX_NONE, STYLE_U32, readStyleF32 } from '../air-contracts/style-contract.mjs';

export const LAYOUT_ENGINE_NAME = 'air-layout';

/** 现有 LK2/AUDIT wasm 的关键导出（用于判定 ABI 是否在场）。 */
export const LK2_ABI_EXPORTS = Object.freeze([
  'audit_input_ptr',
  'audit_style_ptr',
  'audit_aux_ptr',
  'audit_output_ptr',
  'audit_output_stride',
  'audit_status',
  'audit_box_count',
  'audit_session_new',
  'audit_session_free',
  'audit_step',
]);

/** 未来 air-layout 专用 wasm ABI 期望导出（仅探测，本阶段不桥接）。 */
export const FUTURE_AIR_LAYOUT_ABI_EXPORTS = Object.freeze([
  'air_layout_abi_version',
  'air_layout_tree',
  'air_layout_box_ptr',
  'air_layout_box_count',
  'air_layout_box_stride',
  'air_layout_style_record_ptr',
  'air_layout_style_record_stride',
]);

/** 要迁入 Rust 内核需补的精确 API 缺口清单。 */
export const WASM_MIGRATION_GAPS = Object.freeze([
  'style-record-abi: Rust 内核需要直接接收 air-contracts 的 80-word(320B) 扁平 StyleRecord（STYLE_U32 槽位 + UNIT/枚举常量），而非 style_id 指向的 CSS 名/值 JSON 或 90 键 typed wire StyleRecord（crates/audit-layout-kernel/src/style.rs 基于 serde_json::Value 解析）。',
  'flat-node-tree-abi: 需要无状态整树入口，直接接收「节点索引 + 父索引 + 子链 + 每个节点 1 条 StyleRecord + 可选文本 run 句柄」，不再依赖 audit_step 的增量节点记录(64B)、high_water/IS_NEW 约束与 style_id 池。',
  'text-measure-callback: 文本 run 宽度/行框需支持宿主注入的 measureTextRun 结果（每 run 的 width/height/lines[{x,y,w,h}] 输入数组），Rust 侧只做行内流排布与断行，不内置字体度量/TextBundle 编码。',
  'output-rich-boxes: 输出需要逐节点 border-box(x,y,w,h) + content-box(contentX/Y/W/H) + 行框列表 + scrollWidth + 祖先 overflow clipRect 交集 + 每盒 source 标记，现有 stride=12 SoA 列不含 lines/clipRect/scrollWidth。',
  'flex-basis-and-align-self: StyleRecord 无 flex-basis / align-self / align-content 槽位；内核若继续吃 80-word 记录，需要契约先加槽位或由宿主经侧表传入（当前 JS 通过 options.getFlexBasis 注入）。',
  'grid-style-side-table: StyleRecord 无 grid-template-columns/rows、grid-auto-flow、grid-auto-columns/rows、grid-column/row 线与 span、align-self/justify-self 槽位；当前由宿主经 options.getGridStyle(node) 传入原始 CSS 声明对象（camelCase/kebab-case 键，如 {gridTemplateColumns, gridColumn, gridAutoFlow, columnGap, alignItems}；与 air-style StyleResolver#getGridStyle 的结构化 Track[] 侧表 schema 不同，接线需适配器），由 JS 网格算法消费；Rust 内核需契约补槽位或侧表。JS 近似：不支持命名线/具名区域/grid-template-areas/subgrid；repeat(auto-fill|auto-fit) 只算 1 次；fit-content(x)→minmax(auto,x)；单轴显式+隐式轨道上限 1000（超限线号/跨度钳制）；轨道解析嵌套深度上限 32（超限截断）且单次解析子项访问预算 10000；项百分比 width 在 intrinsic contribution 中按 auto；justify/align-content 仅控制 auto 轨道拉伸。',
  'overlap-paint-order: 需要输出确定性绘制/命中序（含 position:fixed 逃逸 overflow 裁剪、absolute 按包含块 padding-box 定位且 clipRect 只沿包含块链交集），现有输出无裁剪/层叠语义字段。',
  'pseudo-element-box-layout: ::before/::after 生成内容盒由 JS 引擎按宿主回调 options.getPseudoStyle / options.getPseudoBox / options.getPseudoContent 合成（伪元素 StyleRecord + 内容文本经 measureTextRun 测量，作为源元素首/尾子项进入块/行内/flex/grid/定位/裁剪流程），结果在 result.pseudos 以 Map<originNode, Map<"::before"|"::after", LayoutBox>> 暴露；Rust ABI 需增加按源节点的伪元素样式/内容输入通道与伪元素盒输出记录。',
  'aspect-ratio-and-replaced-intrinsic: StyleRecord 无 aspect-ratio 槽位，JS 经 options.getAspectRatio(node) / style 字符串字段注入（M813）；替换元素固有尺寸经节点 naturalWidth/naturalHeight 或 options.getIntrinsicSize(node) 注入。M841 起 JS 侧另行从内联 `<svg>` 的 viewBox 与 width/height 属性推导固有尺寸/固有比。Rust ABI 需契约补 aspect-ratio 槽位（或侧表）与按节点的固有尺寸输入通道。',
  'sticky-positioning: position:sticky（枚举 4）在 Rust 内核无任何处理；JS 侧 M845 Phase A 按静态流位置布局并在结果旁带 sticky 侧带元数据（静态边框盒 / margin 盒 / 已解析 inset px 或 null / 父 content-box 钳制 CB / inset 解析 CB / 子树记录区间），滚动期位移由宿主 scroll 层计算。Rust 迁移需补 sticky 枚举的流内收集语义与同一侧带输出通道，或显式把 sticky 子树委托给 JS 引擎。',
  'table-layout-formatting: Rust 内核无表格格式化上下文（匿名盒 fixup、行优先占用放置、colspan/rowspan 展开、fixed/auto 列宽分配、border-separate 间距几何、caption 布局）；JS 侧 M868 已按 raw display（9..18，快照保留 rawDisplay、display 仍归一 BLOCK）分派 layoutTable，表格属性经 options.getTableStyle / getTableSpan 旁路通道注入（M858 五字段契约），collapse 冲突解析与折叠边框绘制未实现。Rust 迁移需补表格计划/放置输入通道与同一侧带输出通道，或显式把表格子树委托给 JS 引擎。',
]);

function isExportObject(exportsObj) {
  return !!exportsObj && typeof exportsObj === 'object';
}

function hasAllExports(exportsObj, names) {
  if (!isExportObject(exportsObj)) return false;
  for (let i = 0; i < names.length; i++) {
    if (exportsObj[names[i]] === undefined) return false;
  }
  return true;
}

/**
 * 探测 wasm 侧布局能力。永不抛错（除入参本身非法），失败落在返回对象的 available/reason 字段。
 * @param {ArrayBuffer|Uint8Array|object|null|undefined} wasmBytes
 * @param {{ WebAssemblyModule?: object }} [options]
 */
export function probeWasmLayoutSupport(wasmBytes, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const WA = opts.WebAssemblyModule || (typeof WebAssembly !== 'undefined' ? WebAssembly : null);
  const result = {
    provided: wasmBytes != null,
    available: false,
    validWasm: false,
    instantiated: false,
    lk2Abi: false,
    airLayoutAbi: false,
    usableForAirStyleTree: false,
    exports: [],
    missingLk2Exports: LK2_ABI_EXPORTS.slice(),
    missingAirLayoutExports: FUTURE_AIR_LAYOUT_ABI_EXPORTS.slice(),
    reason: '',
    gaps: WASM_MIGRATION_GAPS,
  };
  if (wasmBytes == null) {
    result.reason = 'NO_WASM_BYTES';
    return result;
  }
  if (!WA || typeof WA.Module !== 'function' || typeof WA.Instance !== 'function') {
    result.reason = 'NO_WEBASSEMBLY_MODULE';
    return result;
  }
  let exportsObj = null;
  try {
    let mod;
    if (typeof WA.Module === 'function' && wasmBytes instanceof WA.Module) {
      mod = wasmBytes;
    } else {
      mod = new WA.Module(wasmBytes);
    }
    result.validWasm = true;
    const instance = new WA.Instance(mod, {});
    exportsObj = instance && instance.exports ? instance.exports : null;
    result.instantiated = !!exportsObj;
  } catch (err) {
    result.reason = result.validWasm ? 'INSTANTIATION_FAILED' : 'INVALID_WASM';
    result.error = String((err && err.message) || err || 'wasm error');
    return result;
  }
  if (!isExportObject(exportsObj)) {
    result.reason = 'NO_EXPORTS';
    return result;
  }
  const names = Object.keys(exportsObj);
  result.exports = names;
  result.missingLk2Exports = LK2_ABI_EXPORTS.filter((n) => exportsObj[n] === undefined);
  result.missingAirLayoutExports = FUTURE_AIR_LAYOUT_ABI_EXPORTS.filter((n) => exportsObj[n] === undefined);
  result.lk2Abi = result.missingLk2Exports.length === 0;
  result.airLayoutAbi = result.missingAirLayoutExports.length === 0;
  if (result.airLayoutAbi) {
    result.reason = 'AIR_LAYOUT_ABI_DETECTED_NOT_BRIDGED';
  } else if (result.lk2Abi) {
    result.reason = 'LK2_ABI_INCOMPATIBLE_WITH_AIR_STYLE_RECORD';
  } else {
    result.reason = 'UNKNOWN_WASM_ABI';
  }
  // 本阶段不桥接任何 wasm 实现：即使探测到未来 ABI 也先走 JS（source: 'js'）。
  result.usableForAirStyleTree = false;
  return result;
}

/**
 * wasm 适配器接口（保留）。始终返回可用的 JS 引擎；wasm 探测结果写入 capabilities。
 * @param {{ wasmBytes?: any, WebAssemblyModule?: object, getStyleRecord?: Function, styleOf?: Function, measureTextRun?: Function, getFlexBasis?: Function, getGridStyle?: Function, getRootFontSize?: Function, rootFontSize?: number, getMarginAuto?: Function, getVerticalAlign?: Function, getAspectRatio?: Function, getIntrinsicSize?: Function, getPseudoStyle?: Function, getPseudoBox?: Function, getPseudoContent?: Function, getTableStyle?: Function, getTableSpan?: Function }} [options]
 */
export function createWasmLayoutAdapter(options = {}) {
  return createLayoutEngine(options);
}

/**
 * 创建布局引擎。返回对象：
 *   - `layoutTree(rootNode, { getStyleRecord, viewport, measureTextRun?, getFlexBasis?, getGridStyle?, getRootFontSize?, rootFontSize?, getMarginAuto?, getVerticalAlign?, getAspectRatio?, getIntrinsicSize?, getPseudoStyle?, getPseudoBox?, getPseudoContent?, getTableStyle?, getTableSpan? })`
 *     → `{ nodes: Map<node, LayoutBox>, pseudos: Map<originNode, Map<'::before'|'::after', LayoutBox>>, sticky: Map<node, StickyMeta>, source: 'js'|'wasm', stats }`（`sticky` 为 M845 Phase A 旁带元数据：sticky 盒按流内静态位置布局、inset 不平移 `LayoutBox`，元数据含静态边框盒 / margin 盒 / 解析后 inset（px 或 null）/ 父 content-box 钳制 CB / inset 解析 CB / 子树 `[start,end)` 记录区间；滚动期位移由宿主 scroll 层计算）
 *   - `layoutPseudos(rootNode, options)` → 仅返回本次布局的 `pseudos` Map（等价于 `layoutTree(...).pseudos`）
 *   - `layoutSticky(rootNode, options)` → 仅返回本次布局的 `sticky` Map（等价于 `layoutTree(...).sticky`，M845）
 *   - `getLayoutBox(node)` / `layoutOf(node)` → 最近一次成功布局的盒（identity 或整数 `nodeId` 命中，未布局返回 `null`）；`layoutBoxes()` → 新鲜 `Map<node, LayoutBox>` 快照（与 `getLayoutBox` 同源）。所有查找经同一规范化（`nodeId` 优先、对象身份次之），已布局的连通节点永不 miss。
 *   - `invalidateCache()`：清缓存并回退到「未布局」状态（`getLayoutBox` 返回 `null`、`layoutBoxes()` 为空 Map），下次 `layoutTree` 必定重跑。
 *   - 结果缓存（M1044）：同根、同 viewport 尺寸、同 effective hooks/measurer、同 rootFontSize/textOverflow 默认值且全部节点指纹（StyleRecord 80 字 + 字体/字距 + 文本内容 + style 字符串字段 + 固有尺寸/属性 + TRANSFORM_REF 侧表条目）未变时，`layoutTree` 直接返回缓存结果（同一 `nodes` Map 身份稳定，`js` 的 `layoutPasses` 不增长，引擎统计以 `cacheHits` 计数）。宽度/高度等样式写回、文本变更（`text`/`textContent`/`data`/`nodeValue`）、viewport 变化、hook/measurer 身份变化、非空 `dirtyNodes` 提示或 `invalidateCache()` 均使缓存失效并重跑。注意：同一 measurer 函数内部状态变化（闭包计数器）无法被指纹感知——宿主应更换函数身份或传 `dirtyNodes` 强制失效。
 *   - `getStats()` → `{ nodeCount, measuredTextNodes, layoutPasses, cacheHits, cacheMisses, dirtyForced }`（`layoutPasses` 为底层 JS 引擎真实布局趟数，缓存命中不增长）
 *   - `resetStats()`（清零统计计数，不清布局缓存；`invalidateCache()` 才清缓存）
 *   - `getCapabilities()` → `{ engine, source, wasm: probeResult, gaps }`
 *   - `source`（'js'）
 *
 * `getStyleRecord(node)` 优先于同义别名 `styleOf(node)`（runtime 注入名），两者都可作为
 * 引擎级默认或单次调用参数；都缺省时默认样式源探查节点字段 `styleRecord`>`record`>`style`
 * 的真实 StyleRecord（M794）。
 * `measureTextRun({ text, style, record, maxWidth?, availableWidth? })` 在行内格式化时收到包含块
 * content 宽度（`maxWidth` 与 `availableWidth` 同值）；返回 `{ width, height, lines? }`。
 * `getMarginAuto(node)` 可返回对象 / 数组 / 字符串（CSS 简写或边名列表）/ 布尔 `true` 以标记
 * auto margin；也可由 StyleRecord 的 NaN margin 槽位或 style 字符串字段提供（见 js-layout.mjs）。
 * 伪元素回调 `getPseudoStyle(originNode, '::before'|'::after')` 返回伪元素 StyleRecord（或
 * `{ style, content?, marginAuto? }` 描述对象）；`getPseudoBox` 为同一契约别名（优先于 getPseudoStyle）；
 * `getPseudoContent(originNode, pseudo)` 返回 CSS content / 原始文本 / `{ content | text }`。伪元素盒
 * 以源元素首（::before）/尾（::after）子项参与布局并写入 `pseudos`；未提供伪元素回调时 `pseudos` 为空
 * Map 且节点布局与旧行为一致。`measureTextRun`、`getMarginAuto`、`getVerticalAlign`、`getPseudoStyle`、`getPseudoBox`、
 * `getPseudoContent` 均可作为引擎级默认，被单次 `layoutTree` 调用参数覆盖。
 * `getVerticalAlign(node)` 返回 `baseline|top|middle|bottom|text-top|text-bottom`
 * 字符串（M658 旁路通道，未声明/空串偏移为 0，显式 `baseline` 对齐行基线），也可由 style 字符串字段给出（见 js-layout.mjs）。
 * `getAspectRatio(node)` 返回 CSS `aspect-ratio` 声明（M813 旁路通道，`16 / 9` / `2` / 数字 /
 * 描述对象，或 style 字符串字段 `aspectRatio`/`aspect-ratio`）；`getIntrinsicSize(node)` 返回替换元素
 * 固有尺寸 `{ width, height }`（或节点 `naturalWidth`/`naturalHeight`）。两者均可作为引擎级默认。
 * `getTableStyle(node)` 返回表格五属性（M868 旁路通道，`{ tableLayout, borderCollapse,
 * borderSpacing, captionSide, emptyCells }`，M858 side-record 契约）；`getTableSpan(node)`
 * 返回 `{ colspan|colSpan, rowspan|rowSpan }` 或 `[colspan, rowspan]`；两者也可经 style
 * 字符串字段给出（见 js-layout.mjs）。两者均可作为引擎级默认，被单次调用参数覆盖。
 */
export function createLayoutEngine(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const js = createJsLayout({
    getStyleRecord: opts.getStyleRecord,
    styleOf: opts.styleOf,
    measureTextRun: opts.measureTextRun,
    getFlexBasis: opts.getFlexBasis,
    getGridStyle: opts.getGridStyle,
    getRootFontSize: opts.getRootFontSize,
    rootFontSize: opts.rootFontSize,
    getMarginAuto: opts.getMarginAuto,
    getVerticalAlign: opts.getVerticalAlign,
    getAspectRatio: opts.getAspectRatio,
    getIntrinsicSize: opts.getIntrinsicSize,
    getPseudoStyle: opts.getPseudoStyle,
    getPseudoBox: opts.getPseudoBox,
    getPseudoContent: opts.getPseudoContent,
    getFlexStyle: opts.getFlexStyle,
    getAlignSelf: opts.getAlignSelf,
    getAlignContent: opts.getAlignContent,
    getFlexOrder: opts.getFlexOrder,
    getTableStyle: opts.getTableStyle,
    getTableSpan: opts.getTableSpan,
  });
  const wasmProbe = probeWasmLayoutSupport(opts.wasmBytes, {
    WebAssemblyModule: opts.WebAssemblyModule,
  });
  const capabilities = {
    engine: LAYOUT_ENGINE_NAME,
    source: LAYOUT_ENGINE_SOURCE,
    wasm: wasmProbe,
    gaps: WASM_MIGRATION_GAPS,
  };

  // -- M1044: result cache + canonical box lookup ---------------------------
  let cache = null;
  let lastResult = null;
  let lastRoot = null;
  let lastRootWasText = false;
  let lastStats = null;
  let cacheHits = 0;
  let cacheMisses = 0;
  let dirtyForced = 0;
  const keyByNode = new WeakMap();
  const nodeByKey = new Map();
  const NO_KEY = { sentinel: 'no-key' };
  let nextKey = 1;

  function safeGet(obj, key) {
    try { return obj ? obj[key] : undefined; } catch (_e) { return undefined; }
  }
  function isTextLike(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.nodeType === 'number') return node.nodeType === 3;
    if (node.type === 'text' || node.type === '#text') return true;
    if (typeof node.text === 'string') {
      const kids = node.childNodes !== undefined ? node.childNodes : node.children;
      return !(kids && typeof kids.length === 'number' && kids.length > 0);
    }
    return false;
  }
  function childListOf(node) {
    if (!node || typeof node !== 'object') return null;
    const list = node.childNodes !== undefined ? node.childNodes : node.children;
    return list && typeof list.length === 'number' ? list : null;
  }
  function nodeTextOf(node) {
    if (!node || typeof node !== 'object') return null;
    if (typeof node.text === 'string') return node.text;
    if (typeof node.textContent === 'string') return node.textContent;
    if (typeof node.data === 'string') return node.data;
    if (typeof node.nodeValue === 'string') return node.nodeValue;
    return null;
  }
  function collectNodes(root) {
    const out = [];
    const seen = new Set();
    const stack = [root];
    let guard = 0;
    while (stack.length > 0 && guard <= 200000) {
      guard += 1;
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);
      out.push(node);
      if (isTextLike(node)) continue;
      const kids = childListOf(node);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return out;
  }
  function isStyleRecordLike(value) {
    if (!value || typeof value !== 'object') return false;
    if (value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]') return true;
    if (ArrayBuffer.isView(value)) return true;
    const bufIsAB = value.buffer instanceof ArrayBuffer
      || Object.prototype.toString.call(value.buffer) === '[object ArrayBuffer]';
    if (bufIsAB && (!value.u32 || !value.f32)) return true;
    return !!value.f32 && !!value.u32 && ArrayBuffer.isView(value.f32) && ArrayBuffer.isView(value.u32);
  }
  function recordWords(record) {
    if (record == null) return null;
    try {
      const f32Len = ArrayBuffer.isView(record) ? record.length : (record.f32 ? record.f32.length : 0);
      const u32Len = ArrayBuffer.isView(record) ? record.length : (record.u32 ? record.u32.length : 0);
      const len = Math.min(80, f32Len || 0, u32Len || 0);
      if (!(len > 0)) return null;
      const u32 = ArrayBuffer.isView(record) ? record : record.u32;
      const f32 = ArrayBuffer.isView(record) ? record : record.f32;
      const words = new Array(len);
      for (let i = 0; i < len; i++) words[i] = u32[i];
      return { words, f32 };
    } catch (_e) { return null; }
  }
  function recordFingerprint(record, text, styleFields) {
    const rw = recordWords(record);
    if (!rw) return null;
    const u32 = rw.words;
    const f32 = rw.f32;
    const parts = [];
    for (let i = 0; i < u32.length; i++) parts.push(u32[i]);
    let fontSize = NaN;
    let ls = NaN;
    try { fontSize = readStyleF32(record, STYLE_U32.FONT_SIZE); } catch (_e) { /* keep NaN */ }
    try { ls = readStyleF32(record, STYLE_U32.LETTER_SPACING); } catch (_e) { /* keep NaN */ }
    parts.push(fontSize, ls, text === null ? '' : text, styleFields);
    return parts;
  }
  function partsEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      const y = b[i];
      if (x === y) continue;
      if (typeof x === 'number' && typeof y === 'number' && Number.isNaN(x) && Number.isNaN(y)) continue;
      if (x instanceof Float32Array && y instanceof Float32Array) {
        let same = x.length === y.length;
        if (same) for (let j = 0; j < x.length; j++) { const p = x[j]; const q = y[j]; if (!(p === q || (Number.isNaN(p) && Number.isNaN(q)))) { same = false; break; } }
        if (same) continue;
      }
      return false;
    }
    return true;
  }
  const STYLE_FIELD_PROPS = [
    'aspect-ratio', 'vertical-align', 'text-overflow', 'align-self', 'align-content', 'order',
    'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells',
    'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  ];
  function propNameOf(s) {
    return String(s).trim().toLowerCase().replace(/!important\s*$/, '').trim();
  }
  function styleFieldsHash(source, depth) {
    if (source == null || depth > 4) return '';
    if (typeof source === 'string') {
      if (!source) return '';
      const decls = source.split(';');
      let out = '';
      for (let i = 0; i < decls.length; i++) {
        const idx = decls[i].indexOf(':');
        if (idx < 0) continue;
        const prop = propNameOf(decls[i].slice(0, idx));
        if (STYLE_FIELD_PROPS.indexOf(prop) < 0) continue;
        const val = decls[i].slice(idx + 1).trim();
        if (val) out += prop + '=' + val + ';';
      }
      return out;
    }
    if (typeof source !== 'object') {
      if (typeof source === 'number' || typeof source === 'boolean') return String(source);
      return '';
    }
    let out = '';
    const directKeys = [
      'aspectRatio', 'aspect-ratio', 'verticalAlign', 'vertical-align', 'pseudoVerticalAlign',
      'textOverflow', 'text-overflow', 'alignSelf', 'align-self', 'alignContent', 'align-content',
      'order', 'tableLayout', 'table-layout', 'borderCollapse', 'border-collapse', 'borderSpacing',
      'border-spacing', 'captionSide', 'caption-side', 'emptyCells', 'empty-cells',
    ];
    for (let i = 0; i < directKeys.length; i++) {
      const key = directKeys[i];
      const v = safeGet(source, key);
      if (v !== undefined && v !== null && v !== '') out += key + '=' + styleFieldsHash(v, depth + 1) + ';';
    }
    for (let i = 0; i < STYLE_FIELD_PROPS.length; i++) {
      const gp = safeGet(source, 'getPropertyValue');
      if (typeof gp === 'function') {
        try {
          const v = gp.call(source, STYLE_FIELD_PROPS[i]);
          if (typeof v === 'string' && v.trim()) out += STYLE_FIELD_PROPS[i] + '=' + v + ';';
        } catch (_e) { /* ignore */ }
      }
    }
    const css = safeGet(source, 'cssText');
    if (typeof css === 'string' && css) out += styleFieldsHash(css, depth + 1);
    return out;
  }
  function styleFieldsOfNode(node, record, nodes) {
    const srcs = [record, safeGet(node, 'style'), safeGet(node, 'styleRecord'), safeGet(node, 'record')];
    let out = '';
    for (let i = 0; i < srcs.length; i++) {
      const s = srcs[i];
      if (s === record && isStyleRecordLike(s)) {
        out += styleFieldsHash(s, 0);
      } else if (s != null) {
        out += styleFieldsHash(s, 0);
      }
    }
    const extraKeys = [
      'pseudoAspectRatio', 'aspectRatio', 'pseudoVerticalAlign', 'verticalAlign',
      'alignSelf', 'alignContent', 'order', 'tableStyle',
      'naturalWidth', 'naturalHeight',
    ];
    for (let i = 0; i < extraKeys.length; i++) {
      const k = extraKeys[i];
      const v = safeGet(node, k);
      if (v !== undefined && v !== null && v !== '') out += k + '=' + styleFieldsHash(v, 1) + ';';
    }
    if (node && typeof safeGet(node, 'getAttribute') === 'function') {
      const names = ['viewbox', 'width', 'height', 'colspan', 'rowspan', 'colSpan', 'rowSpan'];
      for (let i = 0; i < names.length; i++) {
        try {
          const v = node.getAttribute(names[i]);
          if (v !== null && v !== undefined && v !== '') out += 'attr:' + names[i] + '=' + String(v) + ';';
        } catch (_e) { /* ignore */ }
      }
    }
    if (nodes) {
      const maps = [safeGet(node, '_attrs'), safeGet(node, 'attributes')];
      for (let m = 0; m < maps.length; m++) {
        const map = maps[m];
        if (!map || typeof map !== 'object') continue;
        const keys = safeGet(map, 'keys');
        if (typeof keys === 'function') {
          try {
            for (const k of keys.call(map)) {
              const lk = String(k).toLowerCase();
              if (lk === 'viewbox' || lk === 'width' || lk === 'height' || lk === 'colspan' || lk === 'rowspan') {
                out += 'attrmap:' + lk + '=' + String(map.get(k)) + ';';
              }
            }
          } catch (_e) { /* ignore */ }
        }
      }
    }
    return out;
  }
  function styleGetterOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    if (typeof co.getStyleRecord === 'function') return co.getStyleRecord;
    if (typeof co.styleOf === 'function') return co.styleOf;
    if (typeof opts.getStyleRecord === 'function') return opts.getStyleRecord;
    if (typeof opts.styleOf === 'function') return opts.styleOf;
    return null;
  }
  function defaultRecordOf(node) {
    const keys = ['styleRecord', 'record', 'style'];
    for (let i = 0; i < keys.length; i++) {
      const cand = safeGet(node, keys[i]);
      if (isStyleRecordLike(cand)) return cand;
    }
    return null;
  }
  function recordFor(node, getter) {
    if (getter) {
      try { return getter(node); } catch (_e) { return undefined; }
    }
    return defaultRecordOf(node);
  }
  const HOOK_NAMES = [
    'getFlexBasis', 'getGridStyle', 'getMarginAuto', 'getVerticalAlign', 'getAspectRatio',
    'getIntrinsicSize', 'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder',
    'getTableStyle', 'getTableSpan', 'getTextOverflow', 'getPseudoStyle', 'getPseudoBox',
    'getPseudoContent', 'getRootFontSize',
  ];
  function effectiveHook(callOptions, name) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, name);
    return typeof v === 'function' ? v : null;
  }
  function viewportOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const vp = safeGet(co, 'viewport');
    if (!vp || typeof vp !== 'object') return null;
    return { width: Number(vp.width), height: Number(vp.height), scrollX: Number(vp.scrollX), scrollY: Number(vp.scrollY) };
  }
  function rootFontSizeOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const v = safeGet(co, 'rootFontSize');
    if (v !== undefined && v !== null) {
      const n = Number(v);
      return n;
    }
    return undefined;
  }
  function textOverflowDefaultOf(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    return safeGet(co, 'textOverflow');
  }
  function sideTablesKey(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const getFn = safeGet(co, 'getSideTables');
    const direct = safeGet(co, 'sideTables');
    const eGet = typeof getFn === 'function' ? getFn : (typeof opts.getSideTables === 'function' ? opts.getSideTables : null);
    const eDirect = direct !== undefined ? direct : (opts.sideTables !== undefined ? opts.sideTables : null);
    let holder = null;
    if (eGet) {
      try { holder = eGet(); } catch (_e) { return { holder: null, desc: 'err' }; }
    } else if (eDirect !== undefined) {
      holder = eDirect;
    }
    if (holder && typeof holder === 'object') {
      try { holder = holder.transforms !== undefined ? holder.transforms : holder.transform; } catch (_e) { holder = null; }
    }
    if (holder && typeof holder === 'function') {
      try { holder = holder(); } catch (_e) { return { holder: null, desc: 'err' }; }
    }
    return { holder: holder != null ? holder : null, desc: '' };
  }
  function refsUsedBy(refs, cachedRefs) {
    const used = new Set();
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      if (typeof r === 'number' && Number.isFinite(r) && r >= 0 && r !== AUX_NONE) used.add(r);
    }
    for (let i = 0; i < cachedRefs.length; i++) {
      const r = cachedRefs[i];
      if (typeof r === 'number' && Number.isFinite(r) && r >= 0 && r !== AUX_NONE) used.add(r);
    }
    return Array.from(used).sort((a, b) => a - b);
  }
  function transformEntryDesc(holder, ref) {
    if (!holder || typeof holder !== 'object') return '';
    let entry;
    try {
      if (Array.isArray(holder) || ArrayBuffer.isView(holder)) entry = holder[ref];
      else if (typeof holder.get === 'function') entry = holder.get(ref);
      else if (Object.prototype.hasOwnProperty.call(holder, ref)) entry = holder[ref];
      else return 'missing';
    } catch (_e) { return 'err'; }
    if (!entry || typeof entry !== 'object') return 'none';
    const num = (v) => (typeof v === 'number' ? v : Number(v));
    let matrixKey = '';
    try {
      const m = entry.matrix !== undefined ? entry.matrix : entry;
      if (Array.isArray(m) || ArrayBuffer.isView(m)) {
        matrixKey = '';
        for (let i = 0; i < 6; i++) matrixKey += num(m[i]) + ',';
      } else {
        matrixKey = 'obj';
      }
    } catch (_e) { return 'err'; }
    const pair = (v) => {
      if (!v || typeof v !== 'object') return '';
      try { return num(v[0]) + ',' + num(v[1]); } catch (_e2) { return 'err'; }
    };
    let extra = '';
    try {
      extra = String(num(entry.pctX)) + ',' + String(num(entry.pctY));
    } catch (_e) { extra = 'err'; }
    return matrixKey + '|' + pair(safeGet(entry, 'pctW')) + '|' + pair(safeGet(entry, 'pctH')) + '|' + extra;
  }
  function cacheKeyParts(rootNode, callOptions, nodes, getter) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const vp = viewportOf(co);
    const hooks = {};
    for (let i = 0; i < HOOK_NAMES.length; i++) hooks[HOOK_NAMES[i]] = effectiveHook(co, HOOK_NAMES[i]);
    const meas = typeof safeGet(co, 'measureTextRun') === 'function' ? co.measureTextRun : (typeof opts.measureTextRun === 'function' ? opts.measureTextRun : null);
    const rfs = rootFontSizeOf(co);
    const tod = textOverflowDefaultOf(co);
    const st = sideTablesKey(co);
    const fps = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const rec = recordFor(node, getter);
      const text = isTextLike(node) ? nodeTextOf(node) : null;
      const fields = styleFieldsOfNode(node, rec, true);
      fps.push({ node, rec, fp: recordFingerprint(rec, text, fields) });
    }
    return { vp, hooks, meas, rfs, tod, st, fps };
  }
  function dirtyHinted(callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const d = safeGet(co, 'dirtyNodes');
    return !!(d && typeof d.length === 'number' && d.length > 0);
  }
  function canReuse(cached, fresh) {
    if (!cached || !fresh || !cached.vp || !fresh.vp) return false;
    const numEq = (a, b) => a === b || (Number.isNaN(a) && Number.isNaN(b));
    if (!numEq(cached.vp.width, fresh.vp.width)) return false;
    if (!numEq(cached.vp.height, fresh.vp.height)) return false;
    if (!numEq(cached.vp.scrollX, fresh.vp.scrollX)) return false;
    if (!numEq(cached.vp.scrollY, fresh.vp.scrollY)) return false;
    if (cached.meas !== fresh.meas) return false;
    if (cached.rfs !== fresh.rfs) return false;
    if (cached.tod !== fresh.tod) return false;
    for (let i = 0; i < HOOK_NAMES.length; i++) {
      if (cached.hooks[HOOK_NAMES[i]] !== fresh.hooks[HOOK_NAMES[i]]) return false;
    }
    if (cached.fps.length !== fresh.fps.length) return false;
    for (let i = 0; i < cached.fps.length; i++) {
      if (cached.fps[i].node !== fresh.fps[i].node) return false;
    }
    const refs = refsUsedBy(
      cached.fps.map((f) => { try { return f.fp ? f.fp[STYLE_U32.TRANSFORM_REF] : null; } catch (_e) { return null; } }),
      fresh.fps.map((f) => { try { return f.fp ? f.fp[STYLE_U32.TRANSFORM_REF] : null; } catch (_e) { return null; } })
    );
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i];
      const a = transformEntryDesc(cached.st.holder, ref);
      const b = transformEntryDesc(fresh.st.holder, ref);
      if (a !== b) return false;
    }
    for (let i = 0; i < cached.fps.length; i++) {
      if (!partsEqual(cached.fps[i].fp, fresh.fps[i].fp)) return false;
    }
    return true;
  }
  function canonicalKeyOf(node) {
    if (!node || typeof node !== 'object') return null;
    let k = keyByNode.get(node);
    if (k !== undefined) return k;
    const id = safeGet(node, 'nodeId');
    if (typeof id === 'number' && Number.isInteger(id)) {
      k = 'id:' + id;
    } else {
      k = 'ref:' + (nextKey++);
    }
    keyByNode.set(node, k);
    if (!nodeByKey.has(k)) nodeByKey.set(k, node);
    return k;
  }
  function boxKeyOf(node, map) {
    if (!node || typeof node !== 'object') return null;
    if (map && typeof map.has === 'function' && map.has(node)) return canonicalKeyOf(node);
    const id = safeGet(node, 'nodeId');
    if (typeof id === 'number' && Number.isInteger(id)) return 'id:' + id;
    return canonicalKeyOf(node);
  }
  function findBoxBy(map, lookupNode) {
    if (!map || typeof map.get !== 'function') return null;
    if (lookupNode && typeof lookupNode === 'object') {
      if (typeof map.has === 'function' && map.has(lookupNode)) return map.get(lookupNode);
      const id = safeGet(lookupNode, 'nodeId');
      if (typeof id === 'number' && Number.isInteger(id)) {
        for (const [n, box] of map) {
          if (safeGet(n, 'nodeId') === id) return box;
        }
      }
    }
    return null;
  }
  function buildLookupIndex(result) {
    const byKey = new Map();
    if (result && result.nodes && typeof result.nodes.forEach === 'function') {
      result.nodes.forEach((box, node) => {
        if (!node || typeof node !== 'object') return;
        const k = boxKeyOf(node, result.nodes);
        byKey.set(k, box);
      });
    }
    const byId = new Map();
    if (result && result.nodes) {
      for (const node of result.nodes.keys()) {
        const id = safeGet(node, 'nodeId');
        if (typeof id === 'number' && Number.isInteger(id) && !byId.has(id)) byId.set(id, node);
      }
    }
    return { byKey, byId };
  }
  function resolveCanonical(node) {
    if (!node || typeof node !== 'object') return null;
    const id = safeGet(node, 'nodeId');
    if (typeof id === 'number' && Number.isInteger(id)) {
      const hit = nodeByKey.get('id:' + id);
      if (hit) return hit;
    }
    const k = keyByNode.get(node);
    if (k) {
      const hit = nodeByKey.get(k);
      if (hit) return hit;
    }
    return node;
  }
  function getLayoutBox(node) {
    if (!lastResult || !node || typeof node !== 'object') return null;
    const target = resolveCanonical(node);
    const idx = cache && cache.index;
    if (idx) {
      const direct = idx.byKey.get(boxKeyOf(target, lastResult.nodes));
      if (direct !== undefined) return direct;
      const id = safeGet(target, 'nodeId');
      if (typeof id === 'number' && Number.isInteger(id)) {
        const mapped = idx.byId.get(id);
        if (mapped && lastResult.nodes.has(mapped)) return lastResult.nodes.get(mapped);
      }
    }
    return findBoxBy(lastResult.nodes, target);
  }
  function layoutBoxes() {
    const out = new Map();
    if (!lastResult || !lastResult.nodes) return out;
    for (const [node, box] of lastResult.nodes) {
      if (!node || typeof node !== 'object') continue;
      const canonical = resolveCanonical(node) || node;
      out.set(canonical, box);
      out.set(node, box);
      const id = safeGet(node, 'nodeId');
      if (typeof id === 'number' && Number.isInteger(id)) {
        const prior = nodeByKey.get('id:' + id);
        if (prior) out.set(prior, box);
      }
    }
    return out;
  }
  function invalidateCache() {
    cache = null;
    lastResult = null;
    lastRoot = null;
    lastRootWasText = false;
    lastStats = null;
  }
  function runLayout(rootNode, callOptions) {
    const co = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const getter = styleGetterOf(co);
    if (!rootNode || typeof rootNode !== 'object') {
      const res = js.layoutTree(rootNode, co);
      lastResult = null;
      cache = null;
      return res;
    }
    const textRoot = isTextLike(rootNode);
    const nodes = collectNodes(rootNode);
    const fresh = cacheKeyParts(rootNode, co, nodes, getter);
    const forced = dirtyHinted(co);
    if (cache && cache.root === rootNode && !forced && canReuse(cache.parts, fresh)) {
      cacheHits += 1;
      return { res: cache.result, hit: true };
    }
    if (forced) dirtyForced += 1;
    cacheMisses += 1;
    const res = js.layoutTree(rootNode, co);
    const wrapped = {
      nodes: res.nodes,
      pseudos: res.pseudos,
      sticky: res.sticky,
      source: LAYOUT_ENGINE_SOURCE,
      stats: res.stats,
    };
    const index = buildLookupIndex(wrapped);
    cache = { root: rootNode, parts: fresh, result: wrapped, index };
    lastResult = wrapped;
    lastRoot = rootNode;
    lastRootWasText = textRoot;
    lastStats = res.stats;
    return { res: wrapped, hit: false };
  }
  function layoutTree(rootNode, callOptions = {}) {
    const r = runLayout(rootNode, callOptions);
    return r && r.res !== undefined ? r.res : r;
  }

  function layoutPseudos(rootNode, callOptions = {}) {
    return layoutTree(rootNode, callOptions).pseudos;
  }

  function layoutSticky(rootNode, callOptions = {}) {
    return layoutTree(rootNode, callOptions).sticky;
  }

  return {
    name: LAYOUT_ENGINE_NAME,
    source: LAYOUT_ENGINE_SOURCE,
    layoutTree,
    layoutPseudos,
    layoutSticky,
    getLayoutBox,
    layoutBoxes,
    layoutOf: getLayoutBox,
    invalidateCache,
    getStats() {
      const s = js.getStats();
      return {
        nodeCount: s.nodeCount,
        measuredTextNodes: s.measuredTextNodes,
        layoutPasses: s.layoutPasses,
        cacheHits,
        cacheMisses,
        dirtyForced,
      };
    },
    resetStats() {
      js.resetStats();
      cacheHits = 0;
      cacheMisses = 0;
      dirtyForced = 0;
    },
    getCapabilities() {
      return {
        engine: capabilities.engine,
        source: capabilities.source,
        wasm: Object.assign({}, capabilities.wasm),
        gaps: capabilities.gaps,
      };
    },
  };
}
