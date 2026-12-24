// Curated root-cause catalog for M102 P0 differential mismatches.
// Maps mismatch caseIds to concrete root causes with verified file:line anchors in
// audit (read-only — this task never edits src/dom-bridge).
// Only findings that actually appear in measured mismatches are emitted.

export const KNOWN_ROOT_CAUSES = [
  {
    id: 'D-EVENT-01',
    title: 'AT_TARGET 阶段监听器顺序与 Chromium 140 不一致（capture 组先于 bubble 组）',
    severity: 'P0',
    armModes: ['pure-js-bridge-core', 'bridge-over-dom-adapter'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'ev-002'),
    location: "audit/src/dom-bridge/events.mjs:623-661（invokeOnNode 在 isTargetPhase 时不按 capture 分组）与 :679-683（AT_TARGET 单次调用）",
    rootCause: "events.mjs 在 AT_TARGET 阶段把 capture 与 bubble 监听器放在同一轮循环按注册顺序依次触发（代码注释明确假设「现代 DOM 规范在 target 处两者按注册顺序触发」）。但在腾讯云 Chromium 140 实测中，无论通过 `dispatchEvent(new Event())`、`dispatchEvent(new MouseEvent())` 还是 `element.click()`，target 节点上 **capture 监听器全部先执行（保持 capture 内部注册序），随后 bubble 监听器才执行（保持 bubble 内部注册序）**（例：`b1, c1, b2, c2` 注册，Chrome 触发顺序 `c1, c2, b1, b2`，events.mjs 触发 `b1, c1, b2, c2`）。注：这与 docs/05 §6.2.1 文字表述存在冲突，属于 docs/05 设计假设与 Chromium 140 实际行为不一致 + events.mjs 按该假设实现，需要上游裁决（M2 硬门以 Chrome 为 Oracle 则需对齐 Chrome）。",
    suggestedFix: "若确认 M2 门以 Chrome 为 Oracle：在 `dispatchEventW3C` 的 AT_TARGET 阶段分两轮调用 `invokeOnNode(target, AT_TARGET, wantCapture)`（第一轮只跑 `meta.capture===true`，第二轮跑 `meta.capture===false`，保留同节点 stopImmediatePropagation/stopPropagation 语义），或先与 Chief 对齐 docs/05 §6.2.1 规范文档后统一修订。",
  },
  {
    id: 'D-EVENT-02',
    title: 'AT_TARGET capture 监听器调用 stopPropagation() 未阻止同节点 bubble 监听器',
    severity: 'P0',
    armModes: ['pure-js-bridge-core', 'bridge-over-dom-adapter'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'ev-004'),
    location: "audit/src/dom-bridge/events.mjs:572-577（stopPropagationFn）与 :627-630（节点内循环只检查 immediateStopped）",
    rootCause: "与 Chromium 140 实测一致：在 target 节点的 capture 监听器中调用 `stopPropagation()`（而非 `stopImmediatePropagation()`），会阻止传播到祖先冒泡阶段，同时**也会阻止目标节点上非捕获（bubble）监听器的执行**（因为 Chrome 内部 AT_TARGET 分「捕获监听子阶段」与「冒泡监听子阶段」，子阶段边界检查 stop propagation flag）。而 events.mjs 在 AT_TARGET 单轮循环中只检查 `state.immediateStopped`，因此 `stopPropagation()` 后同 target 的 bubble 监听器仍然触发（本例 Chrome 只触发 `p-cap` 与 `c-cap-stop` 共 2 条事件，桥触发了 4 条）。",
    suggestedFix: "将 AT_TARGET 拆为捕获/冒泡两个子循环时，在子循环边界检查 `state.propagationStopped`（捕获子循环内 `stopPropagation` 不阻断同节点其余 capture 监听器，但阻断进入目标 bubble 子阶段与后续祖先冒泡；bubble 子循环内 `stopPropagation` 不阻断同节点后续 bubble 监听器，但阻断祖先冒泡）。这与 D-EVENT-01 可同一次修复。",
  },
  {
    id: 'D-EVENT-03',
    title: 'dispatchEventW3C 在派发开始时一次性快照所有节点监听列表，漏触发「祖先在冒泡/捕获途中新注册的监听器」',
    severity: 'P1',
    armModes: ['pure-js-bridge-core', 'bridge-over-dom-adapter'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'ev-024' || id === 'ev-025'),
    location: "audit/src/dom-bridge/events.mjs:614-621（`snapshotsByNode` 一次性预快照全部节点）与 :635-636（`meta.addedSeq > state.startSeq` 全局跳过）",
    rootCause: "DOM 规范中「added during dispatch 不触发」只针对**当前节点已开始处理其监听器列表之后**新增的监听器；对尚未到达的祖先节点（如 target bubble 监听器执行时向祖先 `p` 添加 bubble 监听器），Chrome 在随后冒泡到 `p` 时会触发该新监听器；同理祖先 capture 阶段向 target 添加的监听器在到达 target 时也会触发（已在 Chromium 140 实测确认：`ev-024` Chrome 输出 `[c-first, p-existing, p-added-in-bubble]`）。events.mjs 在 dispatch 开始一次性快照所有 path 节点，并用全局 `startSeq` 过滤 `addedSeq > startSeq`，导致这些合法的新监听器被漏掉。",
    suggestedFix: "改为**在到达每个节点、即将调用 `invokeOnNode` 时**才快照该节点的监听器列表（而不是 dispatch 入口统一快照），并移除基于全局 `startSeq` 的 `addedSeq` 过滤（当前节点内新增监听器的排除由「进入节点时已快照」自然保证）。",
  },
  {
    id: 'D-DS-01',
    title: 'dataset Proxy 未校验属性名合法性：非法键名（含连字符 / data- 前缀）静默写入而 Chrome 抛 SyntaxError',
    severity: 'P1',
    armModes: ['pure-js-bridge-core', 'bridge-over-dom-adapter'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'ds-011'),
    location: "audit/src/dom-bridge/value-guards.mjs:1262-1283（createDataset `toAttrKey` 与 `set` trap）",
    rootCause: "`ds[\"foo-bar\"] = \"1\"` 与 `ds[\"data-foo\"] = \"2\"` 在 Chrome 中抛 `SyntaxError`（`DOMStringMap` 属性名不得包含 `-`（短横线），也不得以 `data-` 开头 —— `(\"data-foo\" in ds)` 在 Chrome 中恒 false）。桥 `createDataset` 的 `toAttrKey` 对任意字符串直接拼接 `data-` + camelToKebab，`set` trap 不抛错直接写入 `attrs[\"data-foo-bar\"]`、`attrs[\"data-foo\"]`，实测 Chrome 最终 DOM 为 `<div></div>`，桥最终 DOM 为 `<div data-foo=\"2\" data-foo-bar=\"1\"></div>`。",
    suggestedFix: "在 `createDataset` Proxy 的 `set`（以及 `get` 如需严格对齐）trap 增加 `DOMStringMap` 名称校验：`prop` 含 `-`（`\\\\u002d`）时抛 `SyntaxError` DOMException（注意纯 JS 无全局 DOMException 时构造 `Error` 并设 `name=\"SyntaxError\"`）；在 `toAttrKey` 中注意 `\"data-foo\"` 以 `data-` 开头本就不合法，不应剥离 `data-` 前缀后映射（现有 `s.startsWith(\"data-\")` 分支会把 `ds[\"data-foo\"]` 映射到 `data-foo` 造成冲突）。",
  },
  {
    id: 'D-ATTR-01',
    title: '同值短路跳过 W3C MutationObserver 属性记录（与 Chrome MO 批次不一致）',
    severity: 'P2（设计取舍，需 M2 门口径裁决）',
    armModes: ['pure-js-bridge-core', 'bridge-over-dom-adapter'],
    matchCases: (caseIds) => caseIds.filter((id) => ['ds-014', 'cl-005', 'cl-006', 'cl-007', 'cl-008', 'cl-013', 'attr-002', 'attr-013', 'attr-016', 'geo-008'].includes(id)),
    location: "audit/src/dom-bridge/value-guards.mjs:855-883（setAttributeGuarded 同值早退）、:1347-1359（createGuardedClassList guard 集合相等早退）及 innerhtml-bridge.mjs textContent 同值早退",
    rootCause: "Chrome DOM 规范规定：即便 `setAttribute(\"title\", \"same\")` 与现有值完全相同、或 `classList.add` 添加已存在的类、或 `innerHTML = html` 写入完全相同的文本，Chrome **仍会**投递对应的 `MutationObserver` `attributes` / `childList` 记录（只是不重算布局/样式）。audit 桥为了性能做了同值短路（`unchangedResult(\"same-value\")`），跳过一切变更通知。`docs/05 §6.3.2` 已明确声明这是有意的性能取舍（因为 9 款游戏 `new MutationObserver` 源码实测为 0），但若 M2 门的 Oracle 包含「MO 回调批次计数」，该取舍会导致 MO 维度对拍不一致。",
    suggestedFix: "维持引擎内部 dirty/layout 短路不变（保护性能收益）；若 M2 门要求 W3C `MutationObserver` 严格一致，则在桥对外暴露的独立轻量 W3C `MutationObserver` 缓冲里按规范补记同值 `attributes` / `childList` 记录（与 layout/paint dirty 解耦），或在 M2 门口径中明确将 MO 排除在 P0 游戏可观测行为外。另 `cl-012` 附带 MO `oldValue` 类名顺序差异（`c b` vs `b c`）同样来自类集合变更批处理实现。",
  },
  {
    id: 'D-ATTR-02',
    title: '布尔属性 `disabled` 写入值被硬编码覆写为 "disabled"，与 Chrome 保留原字符串不符',
    severity: 'P1',
    armModes: ['pure-js-bridge-core', 'bridge-over-dom-adapter'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'attr-012' || id === 'act-008'),
    location: "audit/src/dom-bridge/value-guards.mjs:720-725（applyAttributeValue `disabled` 分支）",
    rootCause: "`applyAttributeValue` 对布尔属性 `disabled` 执行 `attrs.disabled = \"disabled\"`，无论调用者传入的是 `\"\"` 还是 `\"false\"`。Chrome 中 `setAttribute(\"disabled\", \"false\")` 或 `setAttribute(\"disabled\", \"\")` 在 `getAttribute(\"disabled\")` 与 `outerHTML` 中**原样保留**传入字符串（布尔语义只看 `hasAttribute` 存在性）。实测 Chrome `<button disabled=\"false\">` 的属性值为 `\"false\"`，桥为 `\"disabled\"`（这导致 `disabled` IDL 读取在 `attr-011` 中也受影响：`setDisabled(false)` 后 bridge UINode `attrs.disabled` 被写成 `\"disabled\"` 残留，见下条）。",
    suggestedFix: "`attrs[key] = strValue` 原样保存字符串值；对于 typora UINode `get disabled() { return !!this.attrs.disabled }` 对 `\"\"` 为 falsy 的问题，应通过桥宿主适配器覆盖 `disabled` getter 为 `this.hasAttribute(\"disabled\")`（或宿主层兼容处理），而不是篡改 `attrs` 存储值。",
  },
  {
    id: 'D-CL-01',
    title: 'setAttribute("class", ...) 与 className setter 覆写 class 属性原文（空白与重复 token 被压平），与 Chrome DOM 属性语义不同',
    severity: 'P2（宿主类模型设计差异）',
    armModes: ['pure-js-bridge-core', 'bridge-over-dom-adapter'],
    matchCases: (caseIds) => caseIds.filter((id) => ['cl-004', 'cl-014', 'cl-017'].includes(id)),
    location: "audit/src/dom-bridge/value-guards.mjs:861-872（setAttributeGuarded class 分支）与 :962（`delete node.attrs.class`）",
    rootCause: "Chrome 中 `class` 是**普通字符串内容属性**：`el.setAttribute(\"class\", \" b  a b \")` 后 `el.getAttribute(\"class\")` 与 `outerHTML` 保留字面 `\" b  a b \"`（`classList` token 集合另算为 `[\"b\",\"a\"]`）；`class=\"alpha beta\"` 改为 `class=\"beta alpha\"` 会更新字符串顺序。桥 `setAttributeGuarded` 对 `class` 用 `parseClassTokens` 去重排序为 Set，并在 `applyClassChange` 中 `delete node.attrs.class`，仅由 `_classes` 生成规范化串（`\"b a\"`、`\"alpha beta\"`）。这是 `UINode` 以 Set 存类名的架构取舍（typora `tree.js` 亦如此），与 Chrome 字符串属性原文存在可观测差异。",
    suggestedFix: "如游戏代码只通过 `classList`/`className` token 语义消费（本项目 137 处 classList 用法全部如此），可接受 token 集合规范化并在 M2 口径说明；若需严格对齐 `getAttribute(\"class\")`/`outerHTML` 字符串，需在 `attrs.class` 额外缓存原始赋值字符串（同步到 `classList` 写操作时更新为 join 结果）。",
  },
  {
    id: 'D-HTML-01',
    title: 'innerHTML 标记路径未做 HTML 输入流换行归一化（\\r\\n 与 \\r 保留为字面回车）',
    severity: 'P1',
    armModes: ['pure-js-bridge-core'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'html-013'),
    location: "audit/src/reconcile/skeleton.mjs:494 tokenizeHtml（未做 \\\\r\\\\n→\\\\n 预处理）与 innerhtml-bridge.mjs:128-145 classifyPlainStringFastPath（仅纯文本快路径归一化了 \\\\r）",
    rootCause: "HTML5 规范规定解析器在输入流预处理阶段统一把 `\\\\r\\\\n` 和孤立 `\\\\r` 转成 `\\\\n`。innerHTML 桥的纯文本快路径（`textOnly`）正确做了 `.replace(/\\\\r\\\\n?/g, \"\\\\n\")`（第一段 `'line1\\\\r\\\\nline2\\\\rend'` 输出正确），但只要字符串含 `<` 进入 `kind:\"markup\"`（第二段 `<p>a\\\\r\\\\nb\\\\rc</p>`），`tokenizeHtml`/`parseTemplate`/`planReconcile` 全程未做换行预处理，直接把 `\\\\r\\\\n` 写进文本节点（Chrome 输出 `<p>a\\\\nb\\\\nc</p>`，桥输出 `<p>a\\\\r\\\\nb\\\\rc</p>`）。注：`bridge-over-dom-adapter` 的 innerHTML 回退走原生 DOM parser，因此该臂此处一致。",
    suggestedFix: "在 `src/reconcile/skeleton.mjs` 的 `parseTemplate` / `parseHtml` / `tokenizeHtml` 入口统一执行 `String(source).replace(/\\\\r\\\\n?/g, \"\\\\n\")`（HTML 输入流换行归一化），或在 `innerhtml-bridge.mjs` 调 `parseTemplate` 前对字符串输入统一规范化 `\\\\r`。需在 `skeleton.mjs`（不在本任务 scope 内）另立修复任务。",
  },
  {
    id: 'D-HTML-02',
    title: 'innerHTML 结构化路径（parseTemplate/planReconcile）丢弃 HTML 注释节点 `<!--...-->`',
    severity: 'P2',
    armModes: ['pure-js-bridge-core'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'html-020' || id === 'html-029'),
    location: "audit/src/reconcile/skeleton.mjs:958（`if (tok.type === \\'comment\\' || tok.type === \\'decl\\') continue;`）与 innerhtml-bridge.mjs:2439（仅 textOnly/emptyClear 短路，含注释的 markup 进入 reconcile）",
    rootCause: "Chrome 原生 `innerHTML` 保留注释节点（`innerHTML` getter 序列化包含 `<!-- note -->`，`textContent` 不含注释文本）。而 audit 模板编译器 `skeleton.mjs` 的 `buildPlanTree` 在遍历 token 时直接 `continue` 丢弃所有 `comment` 和 `decl` token（对模板编译合理），但 `innerhtml-bridge.mjs` 的拦截器把**含 HTML 注释的运行时字符串**也送进 `parseTemplate` → `planReconcile`，结果生成的 DOM 丢失注释节点（`textContent` 一致都是 `ab`，但 `innerHTML`/`outerHTML` 少了 `<!-- note -->`）。同理若模板对 `<script>` 等在 `parseTemplate` 标 `fastEligible:false` 会回退保留注释，而普通 `<p>a<!-- note -->b</p>` `fastEligible:true` 被吞注释。",
    suggestedFix: "在 `innerhtml-bridge.mjs` 对纯静态字符串（无 slot 插值且含 `<!--`）评估是否值得为注释保真走 host parser fallback（类似 `<script>` 的处理），或在 `skeleton.mjs` 计划树支持注释节点并在 materialize 时创建 Comment 节点（注意需同步评估对现有模板 shape key / 节点计数的影响）。",
  },
  {
    id: 'D-HTML-03',
    title: 'textContent 同值赋值后 Text 节点身份保留与 Chrome 不一致（UINode 性能短路设计）',
    severity: 'P2（宿主 UINode 已知性能优化，与 Chrome DOM 不同）',
    armModes: ['pure-js-bridge-core'],
    matchCases: (caseIds) => caseIds.filter((id) => id === 'html-010' || id === 'html-015'),
    location: "宿主 UINode `textContent` setter（typora `tree.js:4339-4342` 同值早退契约，及 docs/05 §8.3 明确保留的同值短路规则）",
    rootCause: "Chromium 140 实测：`el.textContent = el.textContent`（同值再赋）会替换旧 Text 节点（`firstChild` 引用变为新节点，`textContentIdentityCheck` 返回 `false`），并产生 MO `childList` 记录；而宿主 UINode（以及桥 `textOnly` 快路径同值 noop）保留原 Text 节点（返回 `true`）。这是 docs/05 §8.3 为消除 97.9% HUD 无效刷新而刻意设计的优化，属于文档已声明的「以不触发重排为前提的同值短路」。",
    suggestedFix: "保持内部同值短路（对游戏可见状态零影响）；如 M2 门不检查 Text 节点对象引用同一性或同值 MO 记录，建议将此类宿主 UINode 引用恒等性从 P0 游戏行为对拍口径中豁免并记录为已知设计取舍。",
  },
  {
    id: 'D-HTML-04',
    title: 'innerHTML HTML5 树构建边界（`<p>` 遇块级闭合后空 `<p></p>` 恢复 / HTML 注释 / `<tr><td>` 插入模式细节）与纯 JS 简化片段解析或模板树构建不完全一致',
    severity: 'P2（复杂 HTML5 树构建边界）',
    armModes: ['pure-js-bridge-core'],
    matchCases: (caseIds) => caseIds.filter((id) => ['html-019'].includes(id)),
    location: "audit/src/dom-bridge/innerhtml-bridge.mjs 回退片段解析路径（纯 JS 简化 HTML 片段解析器）与 `src/reconcile/skeleton.mjs` `buildPlanTree` close 标签处理",
    rootCause: "`<p>para<div>block</div></p>` 在 HTML5 tree builder 中：`<div>` 开启时关闭 `<p>`，末尾游离的 `</p>` 闭合标签匹配不到开启的 `<p>` 时，HTML5「in body」规则会**插入一个新的空 `<p>` 再立即关闭它**，因此 Chrome `innerHTML` 结果为 `<p>para</p><div>block</div><p></p>`（`bridge-over-dom-adapter` 用原生 DOM 回退解析与 Chrome 一致）。纯 JS 简化片段解析器只按栈查找匹配的开启标签关闭，未实现游离 `</p>` 生成空 `<p>` 的 HTML5 规则，结果缺少末尾 `<p></p>`。类似地 `html-016`/`html-025` 等若涉及复杂 foster parenting / 格式元素重建也属于纯 JS 简化解析器的 HTML5 边界。",
    suggestedFix: "桥接层对纯静态普通片段若需要严格 HTML5 树构建对齐，建议在宿主 L3 回退时委托完整 HTML5 parser（浏览器端原生 `innerHTML` 解析器或 wx 端完整 HTML5 片段解析器），而不是长期维护简化栈式解析器去覆盖全部 HTML5 树构建规则。",
  },
];

export function buildRootCauseFindings(mismatches) {
  const findings = [];
  const matchedCaseArm = new Set();

  for (const rc of KNOWN_ROOT_CAUSES) {
    const hit = [];
    for (const m of mismatches) {
      const ids = rc.matchCases([m.caseId]);
      if (ids.length && rc.armModes.includes(m.armMode)) {
        hit.push(m);
        matchedCaseArm.add(m.armMode + '|' + m.caseId);
      }
    }
    if (!hit.length) continue;
    findings.push({
      id: rc.id,
      title: rc.title,
      severity: rc.severity,
      affectedArmModes: Array.from(new Set(hit.map((h) => h.armMode))).sort(),
      affectedCaseIds: Array.from(new Set(hit.map((h) => h.caseId))).sort(),
      mismatchCount: hit.length,
      location: rc.location,
      rootCause: rc.rootCause,
      suggestedFix: rc.suggestedFix,
      reproExamples: hit.slice(0, 2).map((m) => ({
        caseId: m.caseId,
        armMode: m.armMode,
        title: m.title,
        reproSteps: m.reproPlan,
        diffs: m.diffs,
        chromeEvents: m.chromeTraceExcerpt.events,
        bridgeEvents: m.bridgeTraceExcerpt.events,
        chromeOuterHtml: m.chromeTraceExcerpt.finalDom.outerHTML,
        bridgeOuterHtml: m.bridgeTraceExcerpt.finalDom.outerHTML,
      })),
    });
  }

  // Any mismatch not matched by catalog: group into an unclustered finding so nothing is hidden.
  const remaining = mismatches.filter((m) => !matchedCaseArm.has(m.armMode + '|' + m.caseId));
  if (remaining.length) {
    const byArmCat = new Map();
    for (const m of remaining) {
      const key = `${m.armMode}|${m.category}|${m.compareMo}`;
      if (!byArmCat.has(key)) byArmCat.set(key, []);
      byArmCat.get(key).push(m);
    }
    let idx = 0;
    for (const [key, list] of byArmCat) {
      idx += 1;
      findings.push({
        id: `D-OTHER-${String(idx).padStart(2, '0')}`,
        title: `其他差异分组（${key}）：${list[0].category} 类共 ${list.length} 个用例`,
        severity: '待评估',
        affectedArmModes: [list[0].armMode],
        affectedCaseIds: Array.from(new Set(list.map((m) => m.caseId))).sort(),
        mismatchCount: list.length,
        location: list[0].armMode === 'pure-js-bridge-core'
          ? 'src/dom-bridge/ 或桥宿主适配层（见首条 diff 路径）'
          : 'bridge-over-dom-adapter 的宿主 DOM 存储适配层 / 桥守卫层',
        rootCause: "见下方逐条 diff 与 reproSteps（未被现有规则目录覆盖的残差差异，全部保留在 mismatchList 中未做任何隐藏）。",
        suggestedFix: "结合首条 diff 路径与 reproSteps 在后续任务定位。",
        reproExamples: list.slice(0, 3).map((m) => ({
          caseId: m.caseId,
          armMode: m.armMode,
          title: m.title,
          reproSteps: m.reproPlan,
          diffs: m.diffs,
          chromeEvents: m.chromeTraceExcerpt.events,
          bridgeEvents: m.bridgeTraceExcerpt.events,
          chromeOuterHtml: m.chromeTraceExcerpt.finalDom.outerHTML,
          bridgeOuterHtml: m.bridgeTraceExcerpt.finalDom.outerHTML,
        })),
      });
    }
  }
  return findings;
}
