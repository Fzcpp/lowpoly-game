# DOM Bridge P0 差分验证报告（M102）

> **结论口径速读**：本报告测量 `audit` 自有 `src/dom-bridge/` 桥接逻辑与 **腾讯云原版 Chromium 140 真实 DOM** 的同输入差分行为。**不以 typora shim 当 Oracle**（规避 `docs/08` A1/A3/A4/A5 已证实的 shim 缺陷）。**本报告为非正式计时窗的正确性测量**，不作为 M1/M2 性能硬门或 `windowValid=true` 基线证据。

## 1. 关键结果与确定性自检

| 指标 | 结果 |
|---|---:|
| 独立 P0 用例总数（要求 ≥80） | **146** |
| `pure-js-bridge-core` 通过数 / 通过率（`bridgeCoreP0PassRate`） | **106/146（72.6%）** |
| `bridge-over-dom-adapter` 通过数 / 通过率 | **111/146（76.03%）** |
| 原生 Chrome 臂重跑 2 次 trace 完全一致（确定性自检） | **PASS** |
| `pure-js-bridge-core` 本机重跑 2 次一致 | **PASS** |
| `bridge-over-dom-adapter` 重跑 2 次一致 | **PASS** |
| 3 个故意注入错的负对照全部判为 mismatch | **PASS（3/3）** |

## 2. 三种 armMode 的精确代码覆盖边界（诚实披露，绝不混吹）

- **`chrome-native`（Oracle 臂）**：在腾讯云 Linux Chromium `140.0.7339.16`（`viewport=800×700, DPR=1`）页面真实 DOM 中通过 `page.evaluate` 执行同一份 JSON 计划，录制事件轨迹（`type` / 相对 `target` 路径 / 相对 `currentTarget` 路径 / `eventPhase` / `defaultPrevented` / `cancelable` / `cancelBubble`）、每步 DOM `outerHTML`/`innerHTML`/`textContent`/属性/`dataset`/`checked` 快照、原生 `MutationObserver` 回调批次、以及 `getBoundingClientRect`/`offset*` 数值。
- **`pure-js-bridge-core`（自研桥核心独立臂）**：在**无浏览器 DOM 的纯 JS 宿主模拟层**上执行计划（事件只经 `events.mjs` 的 `addEventListenerW3C`/`removeEventListenerW3C`/`dispatchEventW3C`/`setOnEventHandler`，**绝不调用宿主 `addEventListener`**；属性/class/dataset 走 `value-guards.mjs`；`innerHTML` 走 `describeInnerHTMLInput` + `makeInnerHTMLInterceptor` + `parseTemplate` + `planReconcile`；桥返回 `handled:false` 回退时由纯 JS 片段解析器（复用 `src/reconcile/skeleton.mjs` 的 `tokenizeHtml` 与 `decodeHtmlEntities`）解析为纯 JS 节点；`innerHTML`/`outerHTML` 由纯 JS 序列化器输出）。
  - **该臂内不由 bridge 模块提供、而由宿主契约/简化模型提供的部分（显式声明）**：① checkbox `checked` 翻转与 `preventDefault` 回滚、label 激活转发、`input`/`change` 触发条件属于 `docs/05 §6.2.1` 指定的宿主输入激活层（`tree.js:4888-4964` 合同层，bridge `events.mjs` 本身只负责派发），在本臂由宿主适配层实现并**通过 `dispatchEventW3C` 派发**；② `MutationObserver` 由 `pure-mo.mjs` 纯 JS 微任务批模型模拟；③ `getBoundingClientRect` 由纯 JS 受控样式盒模型近似计算；④ 完整 HTML5 树构建（table foster parenting、active formatting elements 重建等）在纯 JS 回退解析器中只做常用子集。
- **`bridge-over-dom-adapter`（原生 DOM 存储适配器臂）**：桥接守卫、事件注册表与 `dispatchEventW3C`、innerHTML 拦截桥跑在**同一套源码**上，但底层存储是包装了原生 DOM 属性的 UINode 适配器；`getBoundingClientRect`、原生 `MutationObserver`、innerHTML 回退解析与 DOM 序列化真值来自**原生 DOM**。
  - **边界红线**：该臂只能证明「桥守卫 / 事件监听注册与三阶段包装 / innerHTML reconcile 桥在原生 DOM 存储之上未破坏语义」，**绝不把它当成自研 HTML 解析器、自研序列化器或脱离原生 DOM 的全栈等价证明**。

## 3. 运行环境与纪律核验

- 远端环境：`tencent-cloud audit-tencent (Linux x86_64)`；Chromium 可执行文件：`/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome`；Playwright：`1.55.0`。
- Chromium 启动参数：`["--no-sandbox"]`；串行锁：`audit-with-browser-lock (AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900)`（`AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900`）。
- UA：`Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36`。
- 远端临时目录：每次运行 `mktemp -d /tmp/dom-p0-verify-XXXXXX` 创建，跑完在 `finally` 中 `rm -rf` 清理；不驻留任何 Chromium 进程；不输出任何 token。
- 非正式计时声明：非正式计时窗：本报告为 DOM P0 行为差分正确性测量（腾讯云 audit-with-browser-lock 串行锁内执行），不测量帧预算/延迟，不作为 M1/M2 性能达标或正式 windowValid=true 基线证据。

## 4. 按覆盖类别分组统计

| 覆盖类别 | 用例数 | pure-js-bridge-core 通过 | bridge-over-dom-adapter 通过 |
|---|---:|---:|---:|
| dataset 与 data-* 属性同步（`dataset`） | 16 | 14/16 | 14/16 |
| classList / class token 语义（`classlist`） | 18 | 11/18 | 12/18 |
| setAttribute / removeAttribute 守卫（`attributes`） | 18 | 12/18 | 14/18 |
| innerHTML 解析 / 实体 / 序列化（`innerhtml`） | 30 | 13/30 | 14/30 |
| 同帧多次写入 coalesce 与屏障（`coalesce`） | 8 | 7/8 | 7/8 |
| W3C 事件捕获/冒泡/once/stop/passive（`events`） | 32 | 28/32 | 28/32 |
| checkbox / label / button 默认激活（`activation`） | 16 | 14/16 | 15/16 |
| 受控样式 getBoundingClientRect（`geometry`） | 8 | 7/8 | 7/8 |

## 5. 负对照（Negative Controls）与确定性自检明细

对 3 个已确认为 PASS 的原生 Chrome trace 分别注入 3 类已知错误，比较器必须 100% 判为 mismatch：

- 负对照 #1（用例 `ev-001`）：篡改事件顺序（交换前两条事件记录） → clean-vs-clean 自比 `true`；faulted 被判 mismatch：**true**；差异示例 `{"path":"$.events[0].currentTargetPath","expected":"$root/div0/section0","actual":"$root/div0/section0/div0"}`。
- 负对照 #2（用例 `ev-005`）：破坏 once 语义（注入额外一次 once 触发） → clean-vs-clean 自比 `true`；faulted 被判 mismatch：**true**；差异示例 `{"path":"$.events.length","expected":3,"actual":4}`。
- 负对照 #3（用例 `ds-003`）：破坏 dataset delete 同步（篡改属性删除结果与终态 outerHTML） → clean-vs-clean 自比 `true`；faulted 被判 mismatch：**true**；差异示例 `{"path":"$.finalDom.outerHTML","expected":"<div><div></div></div>","actual":"<div><div> data-corrupted=\"1\"></div></div>"}`。

## 6. 发现的差异与缺陷清单（如实记录，未修改 `src/dom-bridge/`）

共记录 **75** 条「用例 × armMode」不匹配（去重前），逐条明细已落盘 `dom-p0-results.json` 的 `mismatchList` 字段。下面按根因聚类列出**精确复现步骤、期望/实际轨迹摘要与建议修改位置**，作为后续修复任务的直接输入（本任务 scope 不包含 `src/dom-bridge/`，故只测量与定位、不改桥源码）：

### 差异簇 #1：`pure-js-bridge-core|dataset|$.finalDom.innerHTML|true`（1 个用例）

- **受影响用例**：`ds-011`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - 检查 createDataset 的 toAttrKey（:1262-1266）与 Proxy get/set/has/ownKeys 陷阱（:1271-1315）：非法属性名（含连字符 foo-bar、前缀 data-foo）在 Chrome 中应抛 SyntaxError；`'data-foo' in dataset` 应为 false。

**复现示例：`ds-011` — dataset 非法属性名（含连字符或 data- 前缀）写入抛 SyntaxError 且不产生属性**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "foo-bar",
    "value": "1"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "data-foo",
    "value": "2"
  },
  {
    "checkpoint": false,
    "op": "datasetKeys",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div></div>` | `<div data-foo="2" data-foo-bar="1"></div>` |
| `$.finalDom.outerHTML` | `<div><div></div></div>` | `<div><div data-foo="2" data-foo-bar="1"></div></div>` |
| `$.moBatchCount` | `1` | `3` |
| `$.moBatches.length` | `1` | `3` |
| `$.moBatches[1]` | `undefined` | `[{"addedCount":0,"attributeName":"data-foo-bar","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |
| `$.moBatches[2]` | `undefined` | `[{"addedCount":0,"attributeName":"data-foo","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div data-foo="2" data-foo-bar="1"></div></div>`
- Chrome MO 批次计数 / 记录数：`1 / 1`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #2：`bridge-over-dom-adapter|dataset|$.finalDom.innerHTML|true`（1 个用例）

- **受影响用例**：`ds-011`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - 检查 createDataset 的 toAttrKey（:1262-1266）与 Proxy get/set/has/ownKeys 陷阱（:1271-1315）：非法属性名（含连字符 foo-bar、前缀 data-foo）在 Chrome 中应抛 SyntaxError；`'data-foo' in dataset` 应为 false。

**复现示例：`ds-011` — dataset 非法属性名（含连字符或 data- 前缀）写入抛 SyntaxError 且不产生属性**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "foo-bar",
    "value": "1"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "data-foo",
    "value": "2"
  },
  {
    "checkpoint": false,
    "op": "datasetKeys",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div></div>` | `<div data-foo="2" data-foo-bar="1"></div>` |
| `$.finalDom.outerHTML` | `<div><div></div></div>` | `<div><div data-foo="2" data-foo-bar="1"></div></div>` |
| `$.moBatchCount` | `1` | `3` |
| `$.moBatches.length` | `1` | `3` |
| `$.moBatches[1]` | `undefined` | `[{"addedCount":0,"attributeName":"data-foo-bar","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |
| `$.moBatches[2]` | `undefined` | `[{"addedCount":0,"attributeName":"data-foo","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div data-foo="2" data-foo-bar="1"></div></div>`
- Chrome MO 批次计数 / 记录数：`1 / 1`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #3：`pure-js-bridge-core|dataset|$.moBatchCount|true`（1 个用例）

- **受影响用例**：`ds-014`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - 检查 createDataset 的 toAttrKey（:1262-1266）与 Proxy get/set/has/ownKeys 陷阱（:1271-1315）：非法属性名（含连字符 foo-bar、前缀 data-foo）在 Chrome 中应抛 SyntaxError；`'data-foo' in dataset` 应为 false。

**复现示例：`ds-014` — dataset 连写同值与改值对 data-* 属性与 MO 的影响**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 1
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 1
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 2
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-counter"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `3` |
| `$.moBatches.length` | `4` | `3` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"data-counter","oldValue":"1","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `3` |
| `$.steps[5].moBatchCountSoFar` | `3` | `2` |
| `$.steps[7].moBatchCountSoFar` | `4` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div data-counter="2"></div></div>`
- 桥 outerHTML：`<div><div data-counter="2"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #4：`bridge-over-dom-adapter|dataset|$.moBatchCount|true`（1 个用例）

- **受影响用例**：`ds-014`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - 检查 createDataset 的 toAttrKey（:1262-1266）与 Proxy get/set/has/ownKeys 陷阱（:1271-1315）：非法属性名（含连字符 foo-bar、前缀 data-foo）在 Chrome 中应抛 SyntaxError；`'data-foo' in dataset` 应为 false。

**复现示例：`ds-014` — dataset 连写同值与改值对 data-* 属性与 MO 的影响**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 1
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 1
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "datasetSet",
    "targetRef": "host",
    "key": "counter",
    "value": 2
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-counter"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `3` |
| `$.moBatches.length` | `4` | `3` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"data-counter","oldValue":"1","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `3` |
| `$.steps[5].moBatchCountSoFar` | `3` | `2` |
| `$.steps[7].moBatchCountSoFar` | `4` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div data-counter="2"></div></div>`
- 桥 outerHTML：`<div><div data-counter="2"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #5：`pure-js-bridge-core|classlist|$.finalDom.innerHTML|true`（3 个用例）

- **受影响用例**：`cl-004`、`cl-014`、`cl-017`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - createGuardedClassList 的 add/remove/toggle（:1362-1384）静默 trim/忽略含空格 token，而 Chrome DOMTokenList 对空串抛 SyntaxError、含 HTML 空白抛 InvalidCharacterError。注意：在桥接 UINode 宿主上 class 属性由 `_classes` 规范化序列化，Chrome 原生 `setAttribute("class", " b  a ")` 则保留原始字符串到 getAttribute/className/outerHTML。

**复现示例：`cl-004` — setAttribute class 含多空格与重复 token：token 集合去重但属性原文保留在 Chrome**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "class",
    "value": " b  a b "
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "b"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "a"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div class="b a b"></div>` | `<div class="b a"></div>` |
| `$.finalDom.outerHTML` | `<div><div class="b a b"></div></div>` | `<div><div class="b a"></div></div>` |
| `$.steps[5].value` | ` b  a b ` | `b a` |
| `$.steps[6].snapshot.attributes.class` | `b a b` | `b a` |
| `$.steps[6].snapshot.outerHTML` | `<div class="b a b"></div>` | `<div class="b a"></div>` |
| `$.steps[7].snapshot.attributes.class` | `b a b` | `b a` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="b a b"></div></div>`
- 桥 outerHTML：`<div><div class="b a"></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 2`

**复现示例：`cl-014` — classList.value setter 多空格字符串解析为 token 集合**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classNameSet",
    "targetRef": "host",
    "value": "  first   second  first  "
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "first"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "second"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div class="first second first"></div>` | `<div class="first second"></div>` |
| `$.finalDom.outerHTML` | `<div><div class="first second first"></div></div>` | `<div><div class="first second"></div></div>` |
| `$.steps[5].value` | `  first   second  first  ` | `first second` |
| `$.steps[6].snapshot.attributes.class` | `first second first` | `first second` |
| `$.steps[6].snapshot.outerHTML` | `<div class="first second first"></div>` | `<div class="first second"></div>` |
| `$.steps[7].snapshot.attributes.class` | `first second first` | `first second` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="first second first"></div></div>`
- 桥 outerHTML：`<div><div class="first second"></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 2`

### 差异簇 #6：`bridge-over-dom-adapter|classlist|$.finalDom.innerHTML|true`（3 个用例）

- **受影响用例**：`cl-004`、`cl-014`、`cl-017`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - createGuardedClassList 的 add/remove/toggle（:1362-1384）静默 trim/忽略含空格 token，而 Chrome DOMTokenList 对空串抛 SyntaxError、含 HTML 空白抛 InvalidCharacterError。注意：在桥接 UINode 宿主上 class 属性由 `_classes` 规范化序列化，Chrome 原生 `setAttribute("class", " b  a ")` 则保留原始字符串到 getAttribute/className/outerHTML。

**复现示例：`cl-004` — setAttribute class 含多空格与重复 token：token 集合去重但属性原文保留在 Chrome**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "class",
    "value": " b  a b "
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "b"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "a"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div class="b a b"></div>` | `<div class="b a"></div>` |
| `$.finalDom.outerHTML` | `<div><div class="b a b"></div></div>` | `<div><div class="b a"></div></div>` |
| `$.steps[5].value` | ` b  a b ` | `b a` |
| `$.steps[6].snapshot.attributes.class` | `b a b` | `b a` |
| `$.steps[6].snapshot.outerHTML` | `<div class="b a b"></div>` | `<div class="b a"></div>` |
| `$.steps[7].snapshot.attributes.class` | `b a b` | `b a` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="b a b"></div></div>`
- 桥 outerHTML：`<div><div class="b a"></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 2`

**复现示例：`cl-014` — classList.value setter 多空格字符串解析为 token 集合**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classNameSet",
    "targetRef": "host",
    "value": "  first   second  first  "
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "first"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "contains",
    "args": [
      "second"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div class="first second first"></div>` | `<div class="first second"></div>` |
| `$.finalDom.outerHTML` | `<div><div class="first second first"></div></div>` | `<div><div class="first second"></div></div>` |
| `$.steps[5].value` | `  first   second  first  ` | `first second` |
| `$.steps[6].snapshot.attributes.class` | `first second first` | `first second` |
| `$.steps[6].snapshot.outerHTML` | `<div class="first second first"></div>` | `<div class="first second"></div>` |
| `$.steps[7].snapshot.attributes.class` | `first second first` | `first second` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="first second first"></div></div>`
- 桥 outerHTML：`<div><div class="first second"></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 2`

### 差异簇 #7：`pure-js-bridge-core|classlist|$.moBatchCount|true`（2 个用例）

- **受影响用例**：`cl-005`、`cl-013`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - createGuardedClassList 的 add/remove/toggle（:1362-1384）静默 trim/忽略含空格 token，而 Chrome DOMTokenList 对空串抛 SyntaxError、含 HTML 空白抛 InvalidCharacterError。注意：在桥接 UINode 宿主上 class 属性由 `_classes` 规范化序列化，Chrome 原生 `setAttribute("class", " b  a ")` 则保留原始字符串到 getAttribute/className/outerHTML。

**复现示例：`cl-005` — classList.add 重复添加已有类不改变顺序也不新增重复项**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "x",
      "y"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "x"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "x",
      "y",
      "z"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `3` |
| `$.moBatches.length` | `4` | `3` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"class","oldValue":"x y","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="x y z"></div></div>`
- 桥 outerHTML：`<div><div class="x y z"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`3 / 3`

**复现示例：`cl-013` — classList.replace oldName 不存在或同名替换的返回值**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "present"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "absent",
      "newOne"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "present",
      "present"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `3` | `2` |
| `$.moBatches.length` | `3` | `2` |
| `$.moBatches[2]` | `[{"addedCount":0,"attributeName":"class","oldValue":"present","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `3` | `2` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="present"></div></div>`
- 桥 outerHTML：`<div><div class="present"></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`2 / 2`

### 差异簇 #8：`bridge-over-dom-adapter|classlist|$.moBatchCount|true`（2 个用例）

- **受影响用例**：`cl-005`、`cl-013`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - createGuardedClassList 的 add/remove/toggle（:1362-1384）静默 trim/忽略含空格 token，而 Chrome DOMTokenList 对空串抛 SyntaxError、含 HTML 空白抛 InvalidCharacterError。注意：在桥接 UINode 宿主上 class 属性由 `_classes` 规范化序列化，Chrome 原生 `setAttribute("class", " b  a ")` 则保留原始字符串到 getAttribute/className/outerHTML。

**复现示例：`cl-005` — classList.add 重复添加已有类不改变顺序也不新增重复项**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "x",
      "y"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "x"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "x",
      "y",
      "z"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `3` |
| `$.moBatches.length` | `4` | `3` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"class","oldValue":"x y","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="x y z"></div></div>`
- 桥 outerHTML：`<div><div class="x y z"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`3 / 3`

**复现示例：`cl-013` — classList.replace oldName 不存在或同名替换的返回值**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "present"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "absent",
      "newOne"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "present",
      "present"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `3` | `2` |
| `$.moBatches.length` | `3` | `2` |
| `$.moBatches[2]` | `[{"addedCount":0,"attributeName":"class","oldValue":"present","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `3` | `2` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="present"></div></div>`
- 桥 outerHTML：`<div><div class="present"></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`2 / 2`

### 差异簇 #9：`pure-js-bridge-core|classlist|$.moBatches[i][i].oldValue|true`（2 个用例）

- **受影响用例**：`cl-007`、`cl-012`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - createGuardedClassList 的 add/remove/toggle（:1362-1384）静默 trim/忽略含空格 token，而 Chrome DOMTokenList 对空串抛 SyntaxError、含 HTML 空白抛 InvalidCharacterError。注意：在桥接 UINode 宿主上 class 属性由 `_classes` 规范化序列化，Chrome 原生 `setAttribute("class", " b  a ")` 则保留原始字符串到 getAttribute/className/outerHTML。

**复现示例：`cl-007` — classList.toggle 显式 force true/false 幂等返回当前状态**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "toggle",
    "args": [
      "sel",
      true
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "toggle",
    "args": [
      "sel",
      true
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "toggle",
    "args": [
      "sel",
      false
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "toggle",
    "args": [
      "sel",
      false
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "toggle",
    "args": [
      "sel",
      true
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[3][0].oldValue` | `` | `null` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="sel"></div></div>`
- 桥 outerHTML：`<div><div class="sel"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`4 / 4`

**复现示例：`cl-012` — classList.replace 正常替换与替换目标已存在时去重**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "a",
      "b"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "a",
      "c"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "d"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "b",
      "d"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[3][0].oldValue` | `c b` | `b c` |
| `$.moBatches[4][0].oldValue` | `c b d` | `b c d` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="c d"></div></div>`
- 桥 outerHTML：`<div><div class="c d"></div></div>`
- Chrome MO 批次计数 / 记录数：`5 / 5`；桥 MO 批次计数 / 记录数：`5 / 5`

### 差异簇 #10：`bridge-over-dom-adapter|classlist|$.moBatches[i].length|true`（1 个用例）

- **受影响用例**：`cl-012`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - createGuardedClassList.replace（:1385-1398）在 `cur.has(b) && a !== b` 分支先 `cur.delete(a)` 再 `guard(...)`，此时 guard 内 `prevSet` 读取的是已被删除 a 的 `_classes`（引用同一 Set 时甚至引用不同步），且 Chrome replace 在目标 token 已存在时会把 oldName 移除并将 newName 保留在原位置语义合并（Chrome 实测 `b a`.replace(a,b) => `b`，`c a b`.replace(a,b) => `c b`）。建议直接基于目标 token 序列一次性计算去重后的有序结果再 applyClassChange。
  - createGuardedClassList 的 add/remove/toggle（:1362-1384）静默 trim/忽略含空格 token，而 Chrome DOMTokenList 对空串抛 SyntaxError、含 HTML 空白抛 InvalidCharacterError。注意：在桥接 UINode 宿主上 class 属性由 `_classes` 规范化序列化，Chrome 原生 `setAttribute("class", " b  a ")` 则保留原始字符串到 getAttribute/className/outerHTML。

**复现示例：`cl-012` — classList.replace 正常替换与替换目标已存在时去重**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "a",
      "b"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "a",
      "c"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "add",
    "args": [
      "d"
    ]
  },
  {
    "checkpoint": false,
    "op": "classList",
    "targetRef": "host",
    "method": "replace",
    "args": [
      "b",
      "d"
    ]
  },
  {
    "checkpoint": false,
    "op": "classNameGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[2].length` | `1` | `2` |
| `$.moBatches[2][1]` | `undefined` | `{"addedCount":0,"attributeName":"class","oldValue":"b","removedCount":0,"targetPath":"$root/div0","type":"attributes"}` |
| `$.moBatches[3][0].oldValue` | `c b` | `b c` |
| `$.moBatches[4][0].oldValue` | `c b d` | `b c d` |
| `$.moRecordCount` | `5` | `6` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div class="c d"></div></div>`
- 桥 outerHTML：`<div><div class="c d"></div></div>`
- Chrome MO 批次计数 / 记录数：`5 / 5`；桥 MO 批次计数 / 记录数：`5 / 6`

### 差异簇 #11：`pure-js-bridge-core|attributes|$.moBatchCount|true`（4 个用例）

- **受影响用例**：`attr-002`、`attr-011`、`attr-013`、`attr-016`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - setAttributeGuarded 对同值写直接 unchangedResult("same-value")（:881-882），不会触发 W3C MutationObserver 的 attributes 记录（Chrome 每次 setAttribute 都会入队一条 oldValue 记录，无论值是否相同）。docs/05 §6.3.2 明确将此列为「不破坏布局/级联的性能短路取舍」，但与「与 Chrome 同输入 P0 行为 100% 含 MO 回调批次计数」口径不一致——若 M2 门要求 MO 严格一致，需在桥独立轻量 MO 缓冲中补记同值属性记录。

**复现示例：`attr-002` — setAttribute 同名同值连续写：bridge 同值短路对 MO 批次数 vs Chrome 行为**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "title",
    "value": "same"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "title",
    "value": "same"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "title",
    "value": "same"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "title"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `2` |
| `$.moBatches.length` | `4` | `2` |
| `$.moBatches[2]` | `[{"addedCount":0,"attributeName":"title","oldValue":"same","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"title","oldValue":"same","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `2` |
| `$.steps[5].moBatchCountSoFar` | `3` | `2` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div title="same"></div></div>`
- 桥 outerHTML：`<div><div title="same"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`2 / 2`

**复现示例：`attr-011` — 布尔属性 disabled IDL 与属性存在性同步（setAttribute / disabled setter / remove）**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setDisabled",
    "targetRef": "host",
    "value": true
  },
  {
    "checkpoint": false,
    "op": "disabledGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "hasAttribute",
    "targetRef": "host",
    "name": "disabled"
  },
  {
    "checkpoint": false,
    "op": "setDisabled",
    "targetRef": "host",
    "value": false
  },
  {
    "checkpoint": false,
    "op": "disabledGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "hasAttribute",
    "targetRef": "host",
    "name": "disabled"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "disabled",
    "value": "disabled"
  },
  {
    "checkpoint": false,
    "op": "disabledGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `2` | `4` |
| `$.moBatches.length` | `2` | `4` |
| `$.moBatches[2]` | `undefined` | `[{"addedCount":0,"attributeName":"disabled","oldValue":"disabled","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |
| `$.moBatches[3]` | `undefined` | `[{"addedCount":0,"attributeName":"disabled","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` |
| `$.moRecordCount` | `2` | `4` |
| `$.steps[4].value` | `false` | `true` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div disabled="disabled"></div></div>`
- 桥 outerHTML：`<div><div disabled="disabled"></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`4 / 4`

### 差异簇 #12：`bridge-over-dom-adapter|attributes|$.moBatchCount|true`（2 个用例）

- **受影响用例**：`attr-002`、`attr-016`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - setAttributeGuarded 对同值写直接 unchangedResult("same-value")（:881-882），不会触发 W3C MutationObserver 的 attributes 记录（Chrome 每次 setAttribute 都会入队一条 oldValue 记录，无论值是否相同）。docs/05 §6.3.2 明确将此列为「不破坏布局/级联的性能短路取舍」，但与「与 Chrome 同输入 P0 行为 100% 含 MO 回调批次计数」口径不一致——若 M2 门要求 MO 严格一致，需在桥独立轻量 MO 缓冲中补记同值属性记录。

**复现示例：`attr-002` — setAttribute 同名同值连续写：bridge 同值短路对 MO 批次数 vs Chrome 行为**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "title",
    "value": "same"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "title",
    "value": "same"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "title",
    "value": "same"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "title"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `2` |
| `$.moBatches.length` | `4` | `2` |
| `$.moBatches[2]` | `[{"addedCount":0,"attributeName":"title","oldValue":"same","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"title","oldValue":"same","removedCount":0,"targetPath":"$root/div0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `2` |
| `$.steps[5].moBatchCountSoFar` | `3` | `2` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div title="same"></div></div>`
- 桥 outerHTML：`<div><div title="same"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`2 / 2`

**复现示例：`attr-016` — setAttribute 写入 src 相对字符串保留原值（不解析成绝对 URL）**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "img",
    "as": "im"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "im"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "im",
    "name": "src",
    "value": "assets/icon.png"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "im",
    "name": "src"
  },
  {
    "checkpoint": false,
    "op": "srcGet",
    "targetRef": "im"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "im",
    "name": "src",
    "value": "assets/icon.png"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "im",
    "name": "src"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `3` |
| `$.moBatches.length` | `4` | `3` |
| `$.moBatches[3]` | `[{"addedCount":0,"attributeName":"src","oldValue":"assets/icon.png","removedCount":0,"targetPath":"$root/div0/img0","type":"attributes"}]` | `undefined` |
| `$.moRecordCount` | `4` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><img src="assets/icon.png"></div></div>`
- 桥 outerHTML：`<div><div><img src="assets/icon.png"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #13：`pure-js-bridge-core|attributes|$.finalDom.innerHTML|true`（1 个用例）

- **受影响用例**：`attr-012`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - value-guards.mjs :720-725 对布尔属性 `disabled` 强制写 `attrs.disabled = "disabled"`，而 Chrome `setAttribute("disabled", "false")` 保留原字符串 `"false"` 在 getAttribute 与 outerHTML 中（布尔语义只看存在性）。建议对 disabled 存储原始 strValue（如 UINode disabled getter 需要非空字符串兼容，请核 UINode `!!attrs.disabled` 对 `""` 的特判）并单独核对。

**复现示例：`attr-012` — disabled 属性字面量字符串值保留探测（Chrome 原样 vs guard 规范化）**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "disabled",
    "value": "false"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "disabled"
  },
  {
    "checkpoint": false,
    "op": "disabledGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div disabled="false"></div>` | `<div disabled="disabled"></div>` |
| `$.finalDom.outerHTML` | `<div><div disabled="false"></div></div>` | `<div><div disabled="disabled"></div></div>` |
| `$.steps[3].value` | `false` | `disabled` |
| `$.steps[4].snapshot.attributes.disabled` | `false` | `disabled` |
| `$.steps[4].snapshot.outerHTML` | `<div disabled="false"></div>` | `<div disabled="disabled"></div>` |
| `$.steps[5].value` | `false` | `true` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div disabled="false"></div></div>`
- 桥 outerHTML：`<div><div disabled="disabled"></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 2`

### 差异簇 #14：`bridge-over-dom-adapter|attributes|$.finalDom.innerHTML|true`（1 个用例）

- **受影响用例**：`attr-012`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - value-guards.mjs :720-725 对布尔属性 `disabled` 强制写 `attrs.disabled = "disabled"`，而 Chrome `setAttribute("disabled", "false")` 保留原字符串 `"false"` 在 getAttribute 与 outerHTML 中（布尔语义只看存在性）。建议对 disabled 存储原始 strValue（如 UINode disabled getter 需要非空字符串兼容，请核 UINode `!!attrs.disabled` 对 `""` 的特判）并单独核对。

**复现示例：`attr-012` — disabled 属性字面量字符串值保留探测（Chrome 原样 vs guard 规范化）**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "disabled",
    "value": "false"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "disabled"
  },
  {
    "checkpoint": false,
    "op": "disabledGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div disabled="false"></div>` | `<div disabled="disabled"></div>` |
| `$.finalDom.outerHTML` | `<div><div disabled="false"></div></div>` | `<div><div disabled="disabled"></div></div>` |
| `$.steps[3].value` | `false` | `disabled` |
| `$.steps[4].snapshot.attributes.disabled` | `false` | `disabled` |
| `$.steps[4].snapshot.outerHTML` | `<div disabled="false"></div>` | `<div disabled="disabled"></div>` |
| `$.steps[6].snapshot.attributes.disabled` | `false` | `disabled` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div disabled="false"></div></div>`
- 桥 outerHTML：`<div><div disabled="disabled"></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 2`

### 差异簇 #15：`pure-js-bridge-core|attributes|$.moBatches[i].length|true`（1 个用例）

- **受影响用例**：`attr-015`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - setAttributeGuarded 对同值写直接 unchangedResult("same-value")（:881-882），不会触发 W3C MutationObserver 的 attributes 记录（Chrome 每次 setAttribute 都会入队一条 oldValue 记录，无论值是否相同）。docs/05 §6.3.2 明确将此列为「不破坏布局/级联的性能短路取舍」，但与「与 Chrome 同输入 P0 行为 100% 含 MO 回调批次计数」口径不一致——若 M2 门要求 MO 严格一致，需在桥独立轻量 MO 缓冲中补记同值属性记录。

**复现示例：`attr-015` — applyAttributeDiff 批量差异更新只写真正变化的属性**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "data-a",
    "value": "1"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "data-b",
    "value": "2"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "applyAttributeDiff",
    "targetRef": "host",
    "attrs": {
      "data-a": "1",
      "data-b": "3",
      "data-c": "4"
    }
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-a"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-b"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-c"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[3].length` | `3` | `2` |
| `$.moBatches[3][0].attributeName` | `data-a` | `data-b` |
| `$.moBatches[3][0].oldValue` | `1` | `2` |
| `$.moBatches[3][1].attributeName` | `data-b` | `data-c` |
| `$.moBatches[3][1].oldValue` | `2` | `null` |
| `$.moBatches[3][2]` | `{"addedCount":0,"attributeName":"data-c","removedCount":0,"targetPath":"$root/div0","type":"attributes"}` | `undefined` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div data-a="1" data-b="3" data-c="4"></div></div>`
- 桥 outerHTML：`<div><div data-a="1" data-b="3" data-c="4"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 6`；桥 MO 批次计数 / 记录数：`4 / 5`

### 差异簇 #16：`bridge-over-dom-adapter|attributes|$.moBatches[i].length|true`（1 个用例）

- **受影响用例**：`attr-015`
- **建议修改位置**：`audit/src/dom-bridge/value-guards.mjs`
  - setAttributeGuarded 对同值写直接 unchangedResult("same-value")（:881-882），不会触发 W3C MutationObserver 的 attributes 记录（Chrome 每次 setAttribute 都会入队一条 oldValue 记录，无论值是否相同）。docs/05 §6.3.2 明确将此列为「不破坏布局/级联的性能短路取舍」，但与「与 Chrome 同输入 P0 行为 100% 含 MO 回调批次计数」口径不一致——若 M2 门要求 MO 严格一致，需在桥独立轻量 MO 缓冲中补记同值属性记录。

**复现示例：`attr-015` — applyAttributeDiff 批量差异更新只写真正变化的属性**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "data-a",
    "value": "1"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "data-b",
    "value": "2"
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "applyAttributeDiff",
    "targetRef": "host",
    "attrs": {
      "data-a": "1",
      "data-b": "3",
      "data-c": "4"
    }
  },
  {
    "checkpoint": false,
    "op": "microtaskCheckpoint"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-a"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-b"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "host",
    "name": "data-c"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[3].length` | `3` | `2` |
| `$.moBatches[3][0].attributeName` | `data-a` | `data-b` |
| `$.moBatches[3][0].oldValue` | `1` | `2` |
| `$.moBatches[3][1].attributeName` | `data-b` | `data-c` |
| `$.moBatches[3][1].oldValue` | `2` | `null` |
| `$.moBatches[3][2]` | `{"addedCount":0,"attributeName":"data-c","removedCount":0,"targetPath":"$root/div0","type":"attributes"}` | `undefined` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div data-a="1" data-b="3" data-c="4"></div></div>`
- 桥 outerHTML：`<div><div data-a="1" data-b="3" data-c="4"></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 6`；桥 MO 批次计数 / 记录数：`4 / 5`

### 差异簇 #17：`pure-js-bridge-core|innerhtml|$.moBatches[i].length|true`（11 个用例）

- **受影响用例**：`html-006`、`html-007`、`html-008`、`html-011`、`html-016`、`html-022`、`html-023`、`html-024`、`html-025`、`html-028`、`html-030`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs`
  - 纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。

**复现示例：`html-006` — innerHTML 序列化 round-trip：读回 innerHTML 再写回不丢结构**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<div class=\"a\"><span>S1</span> &amp; <b>B2</b><input type=\"text\" value=\"v\"></div>"
  },
  {
    "checkpoint": false,
    "op": "innerHTMLRoundTrip",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "queryAllCount",
    "targetRef": "host",
    "selector": "span"
  },
  {
    "checkpoint": false,
    "op": "queryAllCount",
    "targetRef": "host",
    "selector": "b"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[2].length` | `1` | `4` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][0].attributeName` | `null` | `style` |
| `$.moBatches[2][0].oldValue` | `null` | `` |
| `$.moBatches[2][0].removedCount` | `1` | `0` |
| `$.moBatches[2][0].targetPath` | `$root/div0` | `$root/div0/div0` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><div class="a"><span>S1</span> &amp; <b>B2</b><input type="text" value="v"></div></div></div>`
- 桥 outerHTML：`<div><div><div class="a"><span>S1</span> &amp; <b>B2</b><input type="text" value="v"></div></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 6`

**复现示例：`html-007` — innerHTML 含 script 标签：脚本不执行且文本保留**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<script>if (window) window.__domP0Pwn = (window.__domP0Pwn || 0) + 1;</script><p>after</p>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "queryAllCount",
    "targetRef": "host",
    "selector": "script"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[1].length` | `1` | `2` |
| `$.moBatches[1][0].addedCount` | `2` | `1` |
| `$.moBatches[1][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |
| `$.moRecordCount` | `2` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><script>if (window) window.__domP0Pwn = (window.__domP0Pwn \|\| 0) + 1;</script><p>after</p></div></div>`
- 桥 outerHTML：`<div><div><script>if (window) window.__domP0Pwn = (window.__domP0Pwn \|\| 0) + 1;</script><p>after</p></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 3`

### 差异簇 #18：`bridge-over-dom-adapter|innerhtml|$.moBatchCount|true`（2 个用例）

- **受影响用例**：`html-006`、`html-010`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs`
  - 纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。

**复现示例：`html-006` — innerHTML 序列化 round-trip：读回 innerHTML 再写回不丢结构**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<div class=\"a\"><span>S1</span> &amp; <b>B2</b><input type=\"text\" value=\"v\"></div>"
  },
  {
    "checkpoint": false,
    "op": "innerHTMLRoundTrip",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "queryAllCount",
    "targetRef": "host",
    "selector": "span"
  },
  {
    "checkpoint": false,
    "op": "queryAllCount",
    "targetRef": "host",
    "selector": "b"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `3` | `2` |
| `$.moBatches.length` | `3` | `2` |
| `$.moBatches[2]` | `[{"addedCount":1,"removedCount":1,"targetPath":"$root/div0","type":"childList"}]` | `undefined` |
| `$.moRecordCount` | `3` | `2` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><div class="a"><span>S1</span> &amp; <b>B2</b><input type="text" value="v"></div></div></div>`
- 桥 outerHTML：`<div><div><div class="a"><span>S1</span> &amp; <b>B2</b><input type="text" value="v"></div></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`2 / 2`

**复现示例：`html-010` — innerHTML 纯文本无标签无实体：走 textOnly 快路径且 DOM 为单个文本节点**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<b>old</b>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "纯文本 123"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentIdentityCheck",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "纯文本 123"
  },
  {
    "checkpoint": false,
    "op": "textContentIdentityCheck",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `6` | `5` |
| `$.moBatches.length` | `6` | `5` |
| `$.moBatches[2].length` | `1` | `2` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |
| `$.moBatches[5]` | `[{"addedCount":1,"removedCount":1,"targetPath":"$root/div0","type":"childList"}]` | `undefined` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div>纯文本 123</div></div>`
- 桥 outerHTML：`<div><div>纯文本 123</div></div>`
- Chrome MO 批次计数 / 记录数：`6 / 6`；桥 MO 批次计数 / 记录数：`5 / 6`

### 差异簇 #19：`bridge-over-dom-adapter|innerhtml|$.moBatches[i].length|true`（8 个用例）

- **受影响用例**：`html-008`、`html-011`、`html-016`、`html-023`、`html-024`、`html-025`、`html-028`、`html-030`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs`
  - 纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。

**复现示例：`html-008` — innerHTML 含 onerror 属性与 <img>：属性字符串保留但不执行业务脚本**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<img src=\"x-invalid.png\" onerror=\"window.__pwnErr=1\" alt=\"A &amp; B\"><div>ok</div>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "queryFirst",
    "targetRef": "host",
    "selector": "img",
    "as": "im"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "im",
    "name": "onerror"
  },
  {
    "checkpoint": false,
    "op": "getAttribute",
    "targetRef": "im",
    "name": "alt"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[1].length` | `1` | `2` |
| `$.moBatches[1][0].addedCount` | `2` | `1` |
| `$.moBatches[1][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |
| `$.moRecordCount` | `2` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><img alt="A &amp; B" onerror="window.__pwnErr=1" src="x-invalid.png"><div>ok</div></div></div>`
- 桥 outerHTML：`<div><div><img alt="A &amp; B" onerror="window.__pwnErr=1" src="x-invalid.png"><div>ok</div></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 3`

**复现示例：`html-011` — innerHTML 赋纯空格 "   " 保留空白 Text 节点而不是清空**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<i>x</i>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "   "
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[2].length` | `1` | `2` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |
| `$.moRecordCount` | `3` | `4` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div>   </div></div>`
- 桥 outerHTML：`<div><div>   </div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 4`

### 差异簇 #20：`pure-js-bridge-core|innerhtml|$.moBatchCount|true`（2 个用例）

- **受影响用例**：`html-010`、`html-015`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs`
  - 纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。

**复现示例：`html-010` — innerHTML 纯文本无标签无实体：走 textOnly 快路径且 DOM 为单个文本节点**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<b>old</b>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "纯文本 123"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentIdentityCheck",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "纯文本 123"
  },
  {
    "checkpoint": false,
    "op": "textContentIdentityCheck",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `6` | `3` |
| `$.moBatches.length` | `6` | `3` |
| `$.moBatches[2].length` | `1` | `2` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |
| `$.moBatches[3]` | `[{"addedCount":1,"removedCount":1,"targetPath":"$root/div0","type":"childList"}]` | `undefined` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div>纯文本 123</div></div>`
- 桥 outerHTML：`<div><div>纯文本 123</div></div>`
- Chrome MO 批次计数 / 记录数：`6 / 6`；桥 MO 批次计数 / 记录数：`3 / 4`

**复现示例：`html-015` — textContent 同值连续写入复用唯一 Text 节点且不破坏引用**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "textContentSet",
    "targetRef": "host",
    "value": "stable"
  },
  {
    "checkpoint": false,
    "op": "textContentIdentityCheck",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentSet",
    "targetRef": "host",
    "value": ""
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `4` | `3` |
| `$.moBatches.length` | `4` | `3` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[3]` | `[{"addedCount":0,"removedCount":1,"targetPath":"$root/div0","type":"childList"}]` | `undefined` |
| `$.moRecordCount` | `4` | `3` |
| `$.steps[3].value` | `false` | `true` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #21：`pure-js-bridge-core|innerhtml|$.finalDom.innerHTML|true`（4 个用例）

- **受影响用例**：`html-013`、`html-019`、`html-020`、`html-029`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs`
  - 纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。

**复现示例：`html-013` — innerHTML 文本 \r\n 与 \r 归一化为 \n**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "line1\r\nline2\rend"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>a\r\nb\rc</p>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><p>a\nb\nc</p></div>` | `<div><p>a\nbc</p></div>` |
| `$.finalDom.outerHTML` | `<div><div><p>a\nb\nc</p></div></div>` | `<div><div><p>a\nbc</p></div></div>` |
| `$.finalDom.textContent` | `a\nb\nc` | `a\nbc` |
| `$.moBatches[2].length` | `1` | `2` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><p>a\nb\nc</p></div></div>`
- 桥 outerHTML：`<div><div><p>a\nbc</p></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 4`

**复现示例：`html-019` — p 标签遇到块级 div 自动闭合**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>para<div>block</div></p>"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><p>para</p><div>block</div><p></p></div>` | `<div><p>para</p><div>block</div></div>` |
| `$.finalDom.outerHTML` | `<div><div><p>para</p><div>block</div><p></p></div></div>` | `<div><div><p>para</p><div>block</div></div></div>` |
| `$.moBatches[1].length` | `1` | `2` |
| `$.moBatches[1][0].addedCount` | `3` | `1` |
| `$.moBatches[1][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |
| `$.moRecordCount` | `2` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><p>para</p><div>block</div><p></p></div></div>`
- 桥 outerHTML：`<div><div><p>para</p><div>block</div></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 3`

### 差异簇 #22：`bridge-over-dom-adapter|innerhtml|$.finalDom.innerHTML|true`（5 个用例）

- **受影响用例**：`html-013`、`html-019`、`html-020`、`html-026`、`html-029`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs`
  - 纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。

**复现示例：`html-013` — innerHTML 文本 \r\n 与 \r 归一化为 \n**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "line1\r\nline2\rend"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>a\r\nb\rc</p>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><p>a\nb\nc</p></div>` | `<div><p>a\nbc</p></div>` |
| `$.finalDom.outerHTML` | `<div><div><p>a\nb\nc</p></div></div>` | `<div><div><p>a\nbc</p></div></div>` |
| `$.finalDom.textContent` | `a\nb\nc` | `a\nbc` |
| `$.moBatches[2].length` | `1` | `2` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><p>a\nb\nc</p></div></div>`
- 桥 outerHTML：`<div><div><p>a\nbc</p></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 4`

**复现示例：`html-019` — p 标签遇到块级 div 自动闭合**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>para<div>block</div></p>"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><p>para</p><div>block</div><p></p></div>` | `<div><p>para</p><div>block</div></div>` |
| `$.finalDom.outerHTML` | `<div><div><p>para</p><div>block</div><p></p></div></div>` | `<div><div><p>para</p><div>block</div></div></div>` |
| `$.moBatches[1].length` | `1` | `2` |
| `$.moBatches[1][0].addedCount` | `3` | `1` |
| `$.moBatches[1][1]` | `undefined` | `{"addedCount":1,"removedCount":0,"targetPath":"$root/div0","type":"childList"}` |
| `$.moRecordCount` | `2` | `3` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><p>para</p><div>block</div><p></p></div></div>`
- 桥 outerHTML：`<div><div><p>para</p><div>block</div></div></div>`
- Chrome MO 批次计数 / 记录数：`2 / 2`；桥 MO 批次计数 / 记录数：`2 / 3`

### 差异簇 #23：`bridge-over-dom-adapter|innerhtml|$.moBatches[i][i].addedCount|true`（1 个用例）

- **受影响用例**：`html-022`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs / value-guards.mjs / src/reconcile/skeleton.mjs`
  - 纯 JS 片段解析回退路径使用 tokenizeHtml + decodeHtmlEntities：ENTITY_RE（skeleton.mjs:207）要求实体必须以 `;` 结尾（Chrome HTML5 允许部分无分号命名实体如 `&amp `，且数值字符引用可无分号 `&#65`），codePointText（:212）对 C1 控制码（0x80–0x9F，如 `&#128;` 应为 € U+20AC）未做 Windows-1252 映射。建议扩展 decodeHtmlEntities 覆盖 HTML5 常见无分号实体与数字引用 C1 映射表。

**复现示例：`html-022` — innerHTML 连续多次结构化模板写入相同骨架：保结构且文本更新正确**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<div class=\"card\"><span class=\"t\">HP: 10</span><b class=\"n\">3</b></div>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<div class=\"card\"><span class=\"t\">HP: 9</span><b class=\"n\">3</b></div>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<div class=\"card\"><span class=\"t\">HP: 8</span><b class=\"n\">4</b></div>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "getInnerHTML",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][0].removedCount` | `1` | `0` |
| `$.moBatches[2][0].targetPath` | `$root/div0` | `$root/div0/div0/span0/t0` |
| `$.moBatches[2][0].type` | `childList` | `characterData` |
| `$.moBatches[3].length` | `1` | `2` |
| `$.moBatches[3][0].addedCount` | `1` | `0` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><div class="card"><span class="t">HP: 8</span><b class="n">4</b></div></div></div>`
- 桥 outerHTML：`<div><div><div class="card"><span class="t">HP: 8</span><b class="n">4</b></div></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`4 / 5`

### 差异簇 #24：`pure-js-bridge-core|coalesce|$.moBatches[i].length|true`（1 个用例）

- **受影响用例**：`coal-008`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs`
  - 检查 coalesceSameFrameWrites（:2909-3133）与桥接 coalescer 包装层的屏障触发时机。本 harness 的 coalescer 编排层在 barrier/flush 时调用 innerhtml-bridge 写入，若出现终态差异优先检查 merge 顺序（按目标去重保留最后一次写 seq）与屏障作用域。

**复现示例：`coal-008` — 非 coalesce 普通 innerHTML 顺序执行：中间态可被同步事件观察到时顺序一致**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>one</p>"
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "host",
    "type": "custom-evt",
    "bubbles": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>two</p>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>three</p>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[2].length` | `1` | `2` |
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][0].attributeName` | `null` | `style` |
| `$.moBatches[2][0].oldValue` | `null` | `` |
| `$.moBatches[2][0].removedCount` | `1` | `0` |
| `$.moBatches[2][0].targetPath` | `$root/div0` | `$root/div0/p0` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><p>three</p></div></div>`
- 桥 outerHTML：`<div><div><p>three</p></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`4 / 5`

### 差异簇 #25：`bridge-over-dom-adapter|coalesce|$.moBatches[i][i].addedCount|true`（1 个用例）

- **受影响用例**：`coal-008`
- **建议修改位置**：`audit/src/dom-bridge/innerhtml-bridge.mjs`
  - 检查 coalesceSameFrameWrites（:2909-3133）与桥接 coalescer 包装层的屏障触发时机。本 harness 的 coalescer 编排层在 barrier/flush 时调用 innerhtml-bridge 写入，若出现终态差异优先检查 merge 顺序（按目标去重保留最后一次写 seq）与屏障作用域。

**复现示例：`coal-008` — 非 coalesce 普通 innerHTML 顺序执行：中间态可被同步事件观察到时顺序一致**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>one</p>"
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "host",
    "type": "custom-evt",
    "bubbles": false
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>two</p>"
  },
  {
    "checkpoint": false,
    "op": "setInnerHTML",
    "targetRef": "host",
    "html": "<p>three</p>"
  },
  {
    "checkpoint": false,
    "op": "textContentGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "outerHTMLGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatches[2][0].addedCount` | `1` | `0` |
| `$.moBatches[2][0].removedCount` | `1` | `0` |
| `$.moBatches[2][0].targetPath` | `$root/div0` | `$root/div0/p0/t0` |
| `$.moBatches[2][0].type` | `childList` | `characterData` |
| `$.moBatches[3][0].addedCount` | `1` | `0` |
| `$.moBatches[3][0].removedCount` | `1` | `0` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><p>three</p></div></div>`
- 桥 outerHTML：`<div><div><p>three</p></div></div>`
- Chrome MO 批次计数 / 记录数：`4 / 4`；桥 MO 批次计数 / 记录数：`4 / 4`

### 差异簇 #26：`pure-js-bridge-core|events|$.events[i].label|true`（1 个用例）

- **受影响用例**：`ev-002`
- **建议修改位置**：`audit/src/dom-bridge/events.mjs`
  - 检查 dispatchEventW3C 的 AT_TARGET 循环（:679-683）与 :639-642 相位过滤。

**复现示例：`ev-002` — AT_TARGET 阶段 capture 监听器先于 bubble 监听器（即使后注册）**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "b1",
    "label": "bub1",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "c1",
    "label": "cap1",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "b2",
    "label": "bub2",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "c2",
    "label": "cap2",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "host",
    "type": "t",
    "bubbles": true,
    "cancelable": true
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events[0].label` | `cap1` | `bub1` |
| `$.events[1].label` | `cap2` | `cap1` |
| `$.events[2].label` | `bub1` | `bub2` |
| `$.events[3].label` | `bub2` | `cap2` |

- Chrome 事件序列摘要：`["cap1:t@2","cap2:t@2","bub1:t@2","bub2:t@2"]`
- 桥接事件序列摘要：`["bub1:t@2","cap1:t@2","bub2:t@2","cap2:t@2"]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div></div></div>`
- Chrome MO 批次计数 / 记录数：`1 / 1`；桥 MO 批次计数 / 记录数：`1 / 1`

### 差异簇 #27：`bridge-over-dom-adapter|events|$.events[i].label|true`（1 个用例）

- **受影响用例**：`ev-002`
- **建议修改位置**：`audit/src/dom-bridge/events.mjs`
  - 检查 dispatchEventW3C 的 AT_TARGET 循环（:679-683）与 :639-642 相位过滤。

**复现示例：`ev-002` — AT_TARGET 阶段 capture 监听器先于 bubble 监听器（即使后注册）**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "b1",
    "label": "bub1",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "c1",
    "label": "cap1",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "b2",
    "label": "bub2",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "host",
    "type": "t",
    "fnId": "c2",
    "label": "cap2",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "host",
    "type": "t",
    "bubbles": true,
    "cancelable": true
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events[0].label` | `cap1` | `bub1` |
| `$.events[1].label` | `cap2` | `cap1` |
| `$.events[2].label` | `bub1` | `bub2` |
| `$.events[3].label` | `bub2` | `cap2` |

- Chrome 事件序列摘要：`["cap1:t@2","cap2:t@2","bub1:t@2","bub2:t@2"]`
- 桥接事件序列摘要：`["bub1:t@2","cap1:t@2","bub2:t@2","cap2:t@2"]`
- Chrome outerHTML：`<div><div></div></div>`
- 桥 outerHTML：`<div><div></div></div>`
- Chrome MO 批次计数 / 记录数：`1 / 1`；桥 MO 批次计数 / 记录数：`1 / 1`

### 差异簇 #28：`pure-js-bridge-core|events|$.events.length|true`（3 个用例）

- **受影响用例**：`ev-004`、`ev-024`、`ev-025`
- **建议修改位置**：`audit/src/dom-bridge/events.mjs`
  - 检查 dispatchEventW3C 的 AT_TARGET 循环（:679-683）与 :639-642 相位过滤。
  - 检查 events.mjs :666-695 捕获/目标/冒泡阶段 eventPhase 与 currentTarget 设置。
  - 检查 events.mjs state.propagationStopped / immediateStopped（:572-585, :628-695）与 cancelBubble 同步。

**复现示例：`ev-004` — AT_TARGET capture 监听器 stopPropagation 阻止同节点 bubble 监听（Chrome 行为）**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "div",
    "as": "p"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "p"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "c"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "p",
    "childRef": "c"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "u",
    "fnId": "pc",
    "label": "p-cap",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cs",
    "label": "c-cap-stop",
    "options": true,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "stopPropagation"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cb1",
    "label": "c-bub1",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cb2",
    "label": "c-bub2",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "u",
    "fnId": "pb",
    "label": "p-bub",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "c",
    "type": "u",
    "bubbles": true,
    "cancelable": true
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `2` | `4` |
| `$.events[2]` | `undefined` | `{"type":"u","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0/span0","eventPhase":2,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"c-bub…` |
| `$.events[3]` | `undefined` | `{"type":"u","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0/span0","eventPhase":2,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"c-bub…` |

- Chrome 事件序列摘要：`["p-cap:u@1","c-cap-stop:u@2"]`
- 桥接事件序列摘要：`["p-cap:u@1","c-cap-stop:u@2","c-bub1:u@2","c-bub2:u@2"]`
- Chrome outerHTML：`<div><div><div><span></span></div></div></div>`
- 桥 outerHTML：`<div><div><div><span></span></div></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 3`

**复现示例：`ev-024` — 目标处理器中向祖先新增 bubble 监听器：Chrome 在本次冒泡到祖先时执行（捕获快照差异探测）**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "div",
    "as": "p"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "p"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "c"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "p",
    "childRef": "c"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "zz",
    "fnId": "pOld",
    "label": "p-existing",
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "zz",
    "fnId": "cFirst",
    "label": "c-first",
    "options": false,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "addListener",
        "targetRef": "p",
        "type": "zz",
        "handlerFnId": "pAdded",
        "label": "p-added-in-bubble",
        "actions": [
          {
            "kind": "log"
          }
        ]
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "c",
    "type": "zz",
    "bubbles": true
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `3` | `2` |
| `$.events[2]` | `{"type":"zz","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0","eventPhase":3,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"p-added-in…` | `undefined` |

- Chrome 事件序列摘要：`["c-first:zz@2","p-existing:zz@3","p-added-in-bubble:zz@3"]`
- 桥接事件序列摘要：`["c-first:zz@2","p-existing:zz@3"]`
- Chrome outerHTML：`<div><div><div><span></span></div></div></div>`
- 桥 outerHTML：`<div><div><div><span></span></div></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #29：`bridge-over-dom-adapter|events|$.events.length|true`（3 个用例）

- **受影响用例**：`ev-004`、`ev-024`、`ev-025`
- **建议修改位置**：`audit/src/dom-bridge/events.mjs`
  - 检查 dispatchEventW3C 的 AT_TARGET 循环（:679-683）与 :639-642 相位过滤。
  - 检查 events.mjs :666-695 捕获/目标/冒泡阶段 eventPhase 与 currentTarget 设置。
  - 检查 events.mjs state.propagationStopped / immediateStopped（:572-585, :628-695）与 cancelBubble 同步。

**复现示例：`ev-004` — AT_TARGET capture 监听器 stopPropagation 阻止同节点 bubble 监听（Chrome 行为）**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "div",
    "as": "p"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "p"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "c"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "p",
    "childRef": "c"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "u",
    "fnId": "pc",
    "label": "p-cap",
    "options": true,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cs",
    "label": "c-cap-stop",
    "options": true,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "stopPropagation"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cb1",
    "label": "c-bub1",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "u",
    "fnId": "cb2",
    "label": "c-bub2",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "u",
    "fnId": "pb",
    "label": "p-bub",
    "options": false,
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "c",
    "type": "u",
    "bubbles": true,
    "cancelable": true
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `2` | `4` |
| `$.events[2]` | `undefined` | `{"type":"u","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0/span0","eventPhase":2,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"c-bub…` |
| `$.events[3]` | `undefined` | `{"type":"u","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0/span0","eventPhase":2,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"c-bub…` |

- Chrome 事件序列摘要：`["p-cap:u@1","c-cap-stop:u@2"]`
- 桥接事件序列摘要：`["p-cap:u@1","c-cap-stop:u@2","c-bub1:u@2","c-bub2:u@2"]`
- Chrome outerHTML：`<div><div><div><span></span></div></div></div>`
- 桥 outerHTML：`<div><div><div><span></span></div></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 3`

**复现示例：`ev-024` — 目标处理器中向祖先新增 bubble 监听器：Chrome 在本次冒泡到祖先时执行（捕获快照差异探测）**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "div",
    "as": "p"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "p"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "c"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "p",
    "childRef": "c"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "p",
    "type": "zz",
    "fnId": "pOld",
    "label": "p-existing",
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "c",
    "type": "zz",
    "fnId": "cFirst",
    "label": "c-first",
    "options": false,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "addListener",
        "targetRef": "p",
        "type": "zz",
        "handlerFnId": "pAdded",
        "label": "p-added-in-bubble",
        "actions": [
          {
            "kind": "log"
          }
        ]
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "dispatchEvent",
    "targetRef": "c",
    "type": "zz",
    "bubbles": true
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `3` | `2` |
| `$.events[2]` | `{"type":"zz","targetPath":"$root/div0/div0/span0","currentTargetPath":"$root/div0/div0","eventPhase":3,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"p-added-in…` | `undefined` |

- Chrome 事件序列摘要：`["c-first:zz@2","p-existing:zz@3","p-added-in-bubble:zz@3"]`
- 桥接事件序列摘要：`["c-first:zz@2","p-existing:zz@3"]`
- Chrome outerHTML：`<div><div><div><span></span></div></div></div>`
- 桥 outerHTML：`<div><div><div><span></span></div></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #30：`pure-js-bridge-core|activation|$.finalDom.innerHTML|true`（1 个用例）

- **受影响用例**：`act-008`
- **建议修改位置**：`src/dom-bridge/events.mjs 与宿主输入激活层（docs/05 §6.2.1 tree.js:4888-4964 集成点）`
  - 同上，checkbox checked 翻转时机、preventDefault 回滚、input/change 触发条件属于宿主激活层（对接 `dispatchEventW3C`）而非 events.mjs 核心；建议对照 Chrome 在 detached/connected 节点上的精确规则调整宿主层。

**复现示例：`act-008` — disabled checkbox 执行 click() 不派发 click 也不翻转 checked**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "input",
    "as": "cb"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "cb",
    "name": "type",
    "value": "checkbox"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "cb"
  },
  {
    "checkpoint": false,
    "op": "setChecked",
    "targetRef": "cb",
    "value": true
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "cb",
    "type": "click",
    "fnId": "dc",
    "label": "disabled-click",
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "cb",
    "type": "change",
    "fnId": "dch",
    "label": "disabled-change",
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "setDisabled",
    "targetRef": "cb",
    "value": true
  },
  {
    "checkpoint": false,
    "op": "click",
    "targetRef": "cb",
    "clickMode": "method"
  },
  {
    "checkpoint": false,
    "op": "checkedGet",
    "targetRef": "cb"
  },
  {
    "checkpoint": false,
    "op": "disabledGet",
    "targetRef": "cb"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.finalDom.innerHTML` | `<div><input disabled="" type="checkbox"></div>` | `<div><input disabled="disabled" type="checkbox"></div>` |
| `$.finalDom.outerHTML` | `<div><div><input disabled="" type="checkbox"></div></div>` | `<div><div><input disabled="disabled" type="checkbox"></div></div>` |
| `$.steps[12].snapshot.innerHTML` | `<input disabled="" type="checkbox">` | `<input disabled="disabled" type="checkbox">` |
| `$.steps[12].snapshot.outerHTML` | `<div><input disabled="" type="checkbox"></div>` | `<div><input disabled="disabled" type="checkbox"></div>` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div><input disabled="" type="checkbox"></div></div>`
- 桥 outerHTML：`<div><div><input disabled="disabled" type="checkbox"></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`3 / 3`

### 差异簇 #31：`pure-js-bridge-core|activation|$.events.length|true`（1 个用例）

- **受影响用例**：`act-012`
- **建议修改位置**：`src/dom-bridge/events.mjs 与宿主输入激活层（docs/05 §6.2.1 tree.js:4888-4964 集成点）`
  - 检查宿主激活层 label 转发（label 关联 `for` 或内部 labelable 子元素）与 `ev.defaultPrevented` 取消传播。本桥 `events.mjs` 本身只负责派发（不实现激活行为），因此 activation 类差异来自宿主激活适配层实现与 Chrome HTML 激活规范的差别，非 events.mjs 三阶段算法本身；已在报告口径中显式标注。
  - 同上，checkbox checked 翻转时机、preventDefault 回滚、input/change 触发条件属于宿主激活层（对接 `dispatchEventW3C`）而非 events.mjs 核心；建议对照 Chrome 在 detached/connected 节点上的精确规则调整宿主层。

**复现示例：`act-012` — label click 监听器 preventDefault 阻止激活内部 checkbox**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "label",
    "as": "lab"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "lab"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "txt"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "lab",
    "childRef": "txt"
  },
  {
    "checkpoint": false,
    "op": "textContentSet",
    "targetRef": "txt",
    "value": "No toggle"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "input",
    "as": "cb"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "cb",
    "name": "type",
    "value": "checkbox"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "lab",
    "childRef": "cb"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "lab",
    "type": "click",
    "fnId": "lp",
    "label": "label-preventer",
    "options": false,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "preventDefault"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "cb",
    "type": "click",
    "fnId": "cp",
    "label": "cb-click-should-not-run",
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "click",
    "targetRef": "txt",
    "clickMode": "method"
  },
  {
    "checkpoint": false,
    "op": "checkedGet",
    "targetRef": "cb"
  },
  {
    "checkpoint": false,
    "op": "click",
    "targetRef": "lab",
    "clickMode": "method"
  },
  {
    "checkpoint": false,
    "op": "checkedGet",
    "targetRef": "cb"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `2` | `6` |
| `$.events[1].checked` | `null` | `true` |
| `$.events[1].currentTargetPath` | `$root/div0/label0` | `$root/div0/label0/input1` |
| `$.events[1].label` | `label-preventer` | `cb-click-should-not-run` |
| `$.events[1].targetPath` | `$root/div0/label0` | `$root/div0/label0/input1` |
| `$.events[2]` | `undefined` | `{"type":"click","targetPath":"$root/div0/label0/input1","currentTargetPath":"$root/div0/label0","eventPhase":3,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"la…` |

- Chrome 事件序列摘要：`["label-preventer:click@3","label-preventer:click@2"]`
- 桥接事件序列摘要：`["label-preventer:click@3","cb-click-should-not-run:click@2","label-preventer:click@3","label-preventer:click@2","cb-click-should-not-run:click@2","label-preventer:click@3"]`
- Chrome outerHTML：`<div><div><label><span>No toggle</span><input type="checkbox"></label></div></div>`
- 桥 outerHTML：`<div><div><label><span>No toggle</span><input type="checkbox"></label></div></div>`
- Chrome MO 批次计数 / 记录数：`5 / 5`；桥 MO 批次计数 / 记录数：`5 / 5`

### 差异簇 #32：`bridge-over-dom-adapter|activation|$.events.length|true`（1 个用例）

- **受影响用例**：`act-012`
- **建议修改位置**：`src/dom-bridge/events.mjs 与宿主输入激活层（docs/05 §6.2.1 tree.js:4888-4964 集成点）`
  - 检查宿主激活层 label 转发（label 关联 `for` 或内部 labelable 子元素）与 `ev.defaultPrevented` 取消传播。本桥 `events.mjs` 本身只负责派发（不实现激活行为），因此 activation 类差异来自宿主激活适配层实现与 Chrome HTML 激活规范的差别，非 events.mjs 三阶段算法本身；已在报告口径中显式标注。
  - 同上，checkbox checked 翻转时机、preventDefault 回滚、input/change 触发条件属于宿主激活层（对接 `dispatchEventW3C`）而非 events.mjs 核心；建议对照 Chrome 在 detached/connected 节点上的精确规则调整宿主层。

**复现示例：`act-012` — label click 监听器 preventDefault 阻止激活内部 checkbox**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "label",
    "as": "lab"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "host",
    "childRef": "lab"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "span",
    "as": "txt"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "lab",
    "childRef": "txt"
  },
  {
    "checkpoint": false,
    "op": "textContentSet",
    "targetRef": "txt",
    "value": "No toggle"
  },
  {
    "checkpoint": false,
    "op": "createElement",
    "tag": "input",
    "as": "cb"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "cb",
    "name": "type",
    "value": "checkbox"
  },
  {
    "checkpoint": false,
    "op": "appendChild",
    "targetRef": "lab",
    "childRef": "cb"
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "lab",
    "type": "click",
    "fnId": "lp",
    "label": "label-preventer",
    "options": false,
    "actions": [
      {
        "kind": "log"
      },
      {
        "kind": "preventDefault"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "addEventListener",
    "targetRef": "cb",
    "type": "click",
    "fnId": "cp",
    "label": "cb-click-should-not-run",
    "actions": [
      {
        "kind": "log"
      }
    ]
  },
  {
    "checkpoint": false,
    "op": "click",
    "targetRef": "txt",
    "clickMode": "method"
  },
  {
    "checkpoint": false,
    "op": "checkedGet",
    "targetRef": "cb"
  },
  {
    "checkpoint": false,
    "op": "click",
    "targetRef": "lab",
    "clickMode": "method"
  },
  {
    "checkpoint": false,
    "op": "checkedGet",
    "targetRef": "cb"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.events.length` | `2` | `6` |
| `$.events[1].checked` | `null` | `true` |
| `$.events[1].currentTargetPath` | `$root/div0/label0` | `$root/div0/label0/input1` |
| `$.events[1].label` | `label-preventer` | `cb-click-should-not-run` |
| `$.events[1].targetPath` | `$root/div0/label0` | `$root/div0/label0/input1` |
| `$.events[2]` | `undefined` | `{"type":"click","targetPath":"$root/div0/label0/input1","currentTargetPath":"$root/div0/label0","eventPhase":3,"bubbles":true,"cancelable":true,"defaultPrevented":false,"label":"la…` |

- Chrome 事件序列摘要：`["label-preventer:click@3","label-preventer:click@2"]`
- 桥接事件序列摘要：`["label-preventer:click@3","cb-click-should-not-run:click@2","label-preventer:click@3","label-preventer:click@2","cb-click-should-not-run:click@2","label-preventer:click@3"]`
- Chrome outerHTML：`<div><div><label><span>No toggle</span><input type="checkbox"></label></div></div>`
- 桥 outerHTML：`<div><div><label><span>No toggle</span><input type="checkbox"></label></div></div>`
- Chrome MO 批次计数 / 记录数：`5 / 5`；桥 MO 批次计数 / 记录数：`5 / 5`

### 差异簇 #33：`pure-js-bridge-core|geometry|$.moBatchCount|true`（1 个用例）

- **受影响用例**：`geo-008`
- **建议修改位置**：`宿主几何/布局内核（src/dom-bridge/computed-cache.mjs 仅管 _computed 缓存，不产生盒尺寸）`
  - 纯 JS 几何只近似 absolute/relative 受控样式下的盒模型计算（无完整 CSS 排版引擎）；在 bridge-over-dom-adapter 臂几何来自原生 DOM。若纯 JS 几何有差异属于纯 JS 简化几何近似边界（非 events/value-guards bug）。

**复现示例：`geo-008` — 写入宽高相同的 setAttribute 后 rect 保持不变且偏移量稳定**（armMode=`pure-js-bridge-core`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "style",
    "value": "position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box"
  },
  {
    "checkpoint": false,
    "op": "geometryGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "style",
    "value": "position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box"
  },
  {
    "checkpoint": false,
    "op": "geometryGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `3` | `2` |
| `$.moBatches.length` | `3` | `2` |
| `$.moBatches[2]` | `[{"addedCount":0,"attributeName":"style","oldValue":"position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box","removedCount":0,"targetP…` | `undefined` |
| `$.moRecordCount` | `3` | `2` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div style="border:0;box-sizing:border-box;height:28px;left:33px;padding:0;position:absolute;top:44px;width:64px"></div></div>`
- 桥 outerHTML：`<div><div style="border:0;box-sizing:border-box;height:28px;left:33px;padding:0;position:absolute;top:44px;width:64px"></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`2 / 2`

### 差异簇 #34：`bridge-over-dom-adapter|geometry|$.moBatchCount|true`（1 个用例）

- **受影响用例**：`geo-008`
- **建议修改位置**：`宿主几何/布局内核（src/dom-bridge/computed-cache.mjs 仅管 _computed 缓存，不产生盒尺寸）`
  - 纯 JS 几何只近似 absolute/relative 受控样式下的盒模型计算（无完整 CSS 排版引擎）；在 bridge-over-dom-adapter 臂几何来自原生 DOM。若纯 JS 几何有差异属于纯 JS 简化几何近似边界（非 events/value-guards bug）。

**复现示例：`geo-008` — 写入宽高相同的 setAttribute 后 rect 保持不变且偏移量稳定**（armMode=`bridge-over-dom-adapter`，比对 MO=`true`）

最小操作步骤（计划 JSON 子集）：
```json
[
  {
    "op": "createElement",
    "tag": "div",
    "as": "host",
    "recordCheckpoint": false
  },
  {
    "op": "appendChild",
    "targetRef": "$root",
    "childRef": "host",
    "recordCheckpoint": false
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "style",
    "value": "position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box"
  },
  {
    "checkpoint": false,
    "op": "geometryGet",
    "targetRef": "host"
  },
  {
    "checkpoint": false,
    "op": "setAttribute",
    "targetRef": "host",
    "name": "style",
    "value": "position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box"
  },
  {
    "checkpoint": false,
    "op": "geometryGet",
    "targetRef": "host"
  }
]
```
差异定位（前 6 条字段级 diff，`$` 为规范化 trace 根）：

| 字段路径 | Chrome 期望 (Oracle) | 桥实际 |
|---|---|---|
| `$.moBatchCount` | `3` | `2` |
| `$.moBatches.length` | `3` | `2` |
| `$.moBatches[2]` | `[{"addedCount":0,"attributeName":"style","oldValue":"position:absolute;left:33px;top:44px;width:64px;height:28px;padding:0;border:0;box-sizing:border-box","removedCount":0,"targetP…` | `undefined` |
| `$.moRecordCount` | `3` | `2` |

- Chrome 事件序列摘要：`[]`
- 桥接事件序列摘要：`[]`
- Chrome outerHTML：`<div><div style="border:0;box-sizing:border-box;height:28px;left:33px;padding:0;position:absolute;top:44px;width:64px"></div></div>`
- 桥 outerHTML：`<div><div style="border:0;box-sizing:border-box;height:28px;left:33px;padding:0;position:absolute;top:44px;width:64px"></div></div>`
- Chrome MO 批次计数 / 记录数：`3 / 3`；桥 MO 批次计数 / 记录数：`2 / 2`

## 7. 全用例逐条结果总表

| 用例 ID | 类别 | 标题 | pure-js-bridge-core | bridge-over-dom-adapter | Chrome 2 次重跑一致 |
|---|---|---|---|---|---|
| `ds-001` | dataset | dataset 基本赋值映射到 data-* 属性并字符串化 | PASS | PASS | 是 |
| `ds-002` | dataset | dataset camelCase 属性映射 kebab-case data-* 与覆盖写 | PASS | PASS | 是 |
| `ds-003` | dataset | delete el.dataset.x 同步删除 getAttribute 与 hasAttribute (A1 防回潮) | PASS | PASS | 是 |
| `ds-004` | dataset | 删除不存在的 dataset 键幂等返回 true 且无 MO 属性回调 | PASS | PASS | 是 |
| `ds-005` | dataset | delete dataset 后重新赋值可再次写入并同步属性 | PASS | PASS | 是 |
| `ds-006` | dataset | 先 setAttribute 写 data-* 后通过 dataset 读取与删除 | PASS | PASS | 是 |
| `ds-007` | dataset | dataset 对象身份稳定 el.dataset === el.dataset | PASS | PASS | 是 |
| `ds-008` | dataset | Object.keys(dataset) 枚举多个键与删除后的键集合 | PASS | PASS | 是 |
| `ds-009` | dataset | dataset 值支持中文与空串与数字 0 与 false 字符串 | PASS | PASS | 是 |
| `ds-010` | dataset | dataset 键含下划线或连字符的映射规则 | PASS | PASS | 是 |
| `ds-011` | dataset | dataset 非法属性名（含连字符或 data- 前缀）写入抛 SyntaxError 且不产生属性 | MISMATCH | MISMATCH | 是 |
| `ds-012` | dataset | setAttribute 属性名大小写归一 DATA-Test 后 dataset.test 可读 | PASS | PASS | 是 |
| `ds-013` | dataset | classList 与 dataset 同元素交替写入互不干扰 | PASS | PASS | 是 |
| `ds-014` | dataset | dataset 连写同值与改值对 data-* 属性与 MO 的影响 | MISMATCH | MISMATCH | 是 |
| `ds-015` | dataset | removeAttribute(data-*) 后 dataset 读为 undefined / in 为 false | PASS | PASS | 是 |
| `ds-016` | dataset | 子元素 dataset 删除不影响父元素同名 data 属性 | PASS | PASS | 是 |
| `cl-001` | classlist | classList.add 单 token 与 contains/value | PASS | PASS | 是 |
| `cl-002` | classlist | classList 多 token 按插入顺序输出 classList.value 与 length | PASS | PASS | 是 |
| `cl-003` | classlist | classList.remove 删除部分类后剩余 token 保持原插入顺序 | PASS | PASS | 是 |
| `cl-004` | classlist | setAttribute class 含多空格与重复 token：token 集合去重但属性原文保留在 Chrome | MISMATCH | MISMATCH | 是 |
| `cl-005` | classlist | classList.add 重复添加已有类不改变顺序也不新增重复项 | MISMATCH | MISMATCH | 是 |
| `cl-006` | classlist | classList.toggle 无 force 参数来回切换返回布尔值 | PASS | PASS | 是 |
| `cl-007` | classlist | classList.toggle 显式 force true/false 幂等返回当前状态 | MISMATCH | PASS | 是 |
| `cl-008` | classlist | classList.toggle(name, 0/""/null) 非布尔 force 值按布尔转换 | PASS | PASS | 是 |
| `cl-009` | classlist | classList.add 含空格 token 抛 InvalidCharacterError 且不添加任何 token | PASS | PASS | 是 |
| `cl-010` | classlist | classList.add 空字符串 token 抛 SyntaxError 且不产生 class 属性 | PASS | PASS | 是 |
| `cl-011` | classlist | classList.toggle 含空格或空串 token 抛异常且不改变现有类 | PASS | PASS | 是 |
| `cl-012` | classlist | classList.replace 正常替换与替换目标已存在时去重 | MISMATCH | MISMATCH | 是 |
| `cl-013` | classlist | classList.replace oldName 不存在或同名替换的返回值 | MISMATCH | MISMATCH | 是 |
| `cl-014` | classlist | classList.value setter 多空格字符串解析为 token 集合 | MISMATCH | MISMATCH | 是 |
| `cl-015` | classlist | removeAttribute(class) 清空所有类且不残留 token | PASS | PASS | 是 |
| `cl-016` | classlist | classList.item 按顺序取 token 越界返回 null 与 length | PASS | PASS | 是 |
| `cl-017` | classlist | 同集合不同空白的 class 重复写入对最终 token 序列一致 | MISMATCH | MISMATCH | 是 |
| `cl-018` | classlist | 连续 classList add/remove 后 getAttribute(class) 与 token 同步 | PASS | PASS | 是 |
| `attr-001` | attributes | setAttribute 首次写 title 产生一次 MO attributes 批次 | PASS | PASS | 是 |
| `attr-002` | attributes | setAttribute 同名同值连续写：bridge 同值短路对 MO 批次数 vs Chrome 行为 | MISMATCH | MISMATCH | 是 |
| `attr-003` | attributes | setAttribute 同名不同值依次写触发对应 MO 记录 | PASS | PASS | 是 |
| `attr-004` | attributes | 属性名大小写归一：DATA-Mode / ARIA-Label 存为小写属性名 | PASS | PASS | 是 |
| `attr-005` | attributes | 属性名大小写不同读取同一属性：removeAttribute(DATA-FOO) 删除小写存储 | PASS | PASS | 是 |
| `attr-006` | attributes | setAttribute 数字/布尔值统一转字符串存储 | PASS | PASS | 是 |
| `attr-007` | attributes | removeAttribute 删除不存在的属性不触发 MO 且保持幂等 | PASS | PASS | 是 |
| `attr-008` | attributes | removeAttribute 真实存在的属性触发一次 MO attributes 记录并清空值 | PASS | PASS | 是 |
| `attr-009` | attributes | toggleAttribute 无 force 切换存在性，带 force 幂等 | PASS | PASS | 是 |
| `attr-010` | attributes | 布尔属性 hidden 写入空串存在即隐藏，removeAttribute 恢复 | PASS | PASS | 是 |
| `attr-011` | attributes | 布尔属性 disabled IDL 与属性存在性同步（setAttribute / disabled setter / remove） | MISMATCH | PASS | 是 |
| `attr-012` | attributes | disabled 属性字面量字符串值保留探测（Chrome 原样 vs guard 规范化） | MISMATCH | MISMATCH | 是 |
| `attr-013` | attributes | id 属性 setAttribute 与 removeAttribute 后 IDL id 与 getAttribute 同步 | MISMATCH | PASS | 是 |
| `attr-014` | attributes | style 内联属性写入含 data URI 分号不被截断且序列化保留完整 url | PASS | PASS | 是 |
| `attr-015` | attributes | applyAttributeDiff 批量差异更新只写真正变化的属性 | MISMATCH | MISMATCH | 是 |
| `attr-016` | attributes | setAttribute 写入 src 相对字符串保留原值（不解析成绝对 URL） | MISMATCH | MISMATCH | 是 |
| `attr-017` | attributes | 多属性批量写入在同一微任务内合并为一个 MutationObserver 批次 | PASS | PASS | 是 |
| `attr-018` | attributes | aria-* 与 data-* 多值覆盖后属性快照与 outerHTML 一致 | PASS | PASS | 是 |
| `html-001` | innerhtml | innerHTML 解码常见实体 &amp; &lt; &gt; &quot; &#39; &nbsp; | PASS | PASS | 是 |
| `html-002` | innerhtml | innerHTML 属性值实体解码：title 与 href 中的 &amp; &quot; | PASS | PASS | 是 |
| `html-003` | innerhtml | 实体只解码一次：&amp;lt; 解码为字面 &lt; 不二次变成标签 | PASS | PASS | 是 |
| `html-004` | innerhtml | 数字字符引用十进制与十六进制（&#65; &#x41; &#0; 替换 U+FFFD） | PASS | PASS | 是 |
| `html-005` | innerhtml | innerHTML getter 序列化保留标签结构（区别于 typora 返回 textContent） | PASS | PASS | 是 |
| `html-006` | innerhtml | innerHTML 序列化 round-trip：读回 innerHTML 再写回不丢结构 | MISMATCH | MISMATCH | 是 |
| `html-007` | innerhtml | innerHTML 含 script 标签：脚本不执行且文本保留 | MISMATCH | PASS | 是 |
| `html-008` | innerhtml | innerHTML 含 onerror 属性与 <img>：属性字符串保留但不执行业务脚本 | MISMATCH | MISMATCH | 是 |
| `html-009` | innerhtml | innerHTML 多层嵌套标签与文本混合查询 textContent 顺序 | PASS | PASS | 是 |
| `html-010` | innerhtml | innerHTML 纯文本无标签无实体：走 textOnly 快路径且 DOM 为单个文本节点 | MISMATCH | MISMATCH | 是 |
| `html-011` | innerhtml | innerHTML 赋纯空格 "   " 保留空白 Text 节点而不是清空 | MISMATCH | MISMATCH | 是 |
| `html-012` | innerhtml | innerHTML 赋空串清空子节点，再次赋空串为 noop | PASS | PASS | 是 |
| `html-013` | innerhtml | innerHTML 文本 \r\n 与 \r 归一化为 \n | MISMATCH | MISMATCH | 是 |
| `html-014` | innerhtml | textContent 写入不解析 < 与 & 标签与实体 | PASS | PASS | 是 |
| `html-015` | innerhtml | textContent 同值连续写入复用唯一 Text 节点且不破坏引用 | MISMATCH | PASS | 是 |
| `html-016` | innerhtml | void 元素 img/br/input 序列化不带闭合标签且保留属性 | MISMATCH | MISMATCH | 是 |
| `html-017` | innerhtml | HTML 属性名与标签名大写输入归一为小写序列化 | PASS | PASS | 是 |
| `html-018` | innerhtml | 未闭合 li 自动闭合与嵌套结构序列化 | PASS | PASS | 是 |
| `html-019` | innerhtml | p 标签遇到块级 div 自动闭合 | MISMATCH | MISMATCH | 是 |
| `html-020` | innerhtml | 注释节点在 innerHTML 序列化中保留但不进入 textContent | MISMATCH | MISMATCH | 是 |
| `html-021` | innerhtml | innerHTML 写 table>tr>td 自动补 tbody 的 Chrome HTML5 树构建规则 | PASS | PASS | 是 |
| `html-022` | innerhtml | innerHTML 连续多次结构化模板写入相同骨架：保结构且文本更新正确 | MISMATCH | MISMATCH | 是 |
| `html-023` | innerhtml | innerHTML 结构化模板切换标签形态后 DOM 终态与 Chrome 一致 | MISMATCH | MISMATCH | 是 |
| `html-024` | innerhtml | bridge 外部 textContent 修改后再走 innerHTML 结构化写入不残留旧文本 | MISMATCH | MISMATCH | 是 |
| `html-025` | innerhtml | innerHTML 同帧连续两次写不同骨架：后写覆盖先写终态一致 | MISMATCH | MISMATCH | 是 |
| `html-026` | innerhtml | innerHTML 中 data URI 内联样式分号不截断且属性可读 | PASS | MISMATCH | 是 |
| `html-027` | innerhtml | innerHTML 嵌套 input checkbox 后通过查询设置 checked 并读取状态 | PASS | PASS | 是 |
| `html-028` | innerhtml | innerHTML 删除旧子节点后对其旧引用监听器的派发不再影响新 DOM | MISMATCH | MISMATCH | 是 |
| `html-029` | innerhtml | innerHTML 文本含相邻文本节点合并：连续实体与普通文本连成单文本流 | MISMATCH | MISMATCH | 是 |
| `html-030` | innerhtml | innerHTML 子树 data-* 与 class 在多次同模板重写后属性快照正确 | MISMATCH | MISMATCH | 是 |
| `coal-001` | coalesce | 同帧两次 coalesce innerHTML 写入合并为最后一次写入的终态与顺序 | PASS | PASS | 是 |
| `coal-002` | coalesce | 同帧对两个不同目标各写两次 coalesce：各保留各自最后一次写 | PASS | PASS | 是 |
| `coal-003` | coalesce | coalesce 后读几何 getBoundingClientRect 必须先 flush 未落盘的 innerHTML | PASS | PASS | 是 |
| `coal-004` | coalesce | coalesce 后读 textContent 查询屏障先 flush 再返回文本 | PASS | PASS | 是 |
| `coal-005` | coalesce | coalesce 后同步 dispatchEvent 事件屏障先 flush 保证监听器读到新 DOM | PASS | PASS | 是 |
| `coal-006` | coalesce | coalesce 跨 barrierFlush 显式屏障后多次写顺序执行终态一致 | PASS | PASS | 是 |
| `coal-007` | coalesce | 同帧 coalesce 连续三次同骨架文本更新收敛到最终文本 | PASS | PASS | 是 |
| `coal-008` | coalesce | 非 coalesce 普通 innerHTML 顺序执行：中间态可被同步事件观察到时顺序一致 | MISMATCH | MISMATCH | 是 |
| `ev-001` | events | 事件捕获 outer->mid -> 目标 AT_TARGET -> 冒泡 mid->outer 精确顺序与 eventPhase | PASS | PASS | 是 |
| `ev-002` | events | AT_TARGET 阶段 capture 监听器先于 bubble 监听器（即使后注册） | MISMATCH | MISMATCH | 是 |
| `ev-003` | events | bubbles:false 事件仍走祖先 capture 与 AT_TARGET，不走祖先 bubble | PASS | PASS | 是 |
| `ev-004` | events | AT_TARGET capture 监听器 stopPropagation 阻止同节点 bubble 监听（Chrome 行为） | MISMATCH | MISMATCH | 是 |
| `ev-005` | events | once:true 监听器只触发一次，第二次 dispatch 不再调用 | PASS | PASS | 是 |
| `ev-006` | events | 捕获路径祖先 once:true 触发一次后移除不影响目标监听 | PASS | PASS | 是 |
| `ev-007` | events | 同节点多次 once:true 监听器在同一次派发中各自触发一次 | PASS | PASS | 是 |
| `ev-008` | events | stopPropagation 阻止后续祖先节点但不阻止同节点后续监听器 | PASS | PASS | 是 |
| `ev-009` | events | stopImmediatePropagation 阻止同节点后续监听器与祖先传播 | PASS | PASS | 是 |
| `ev-010` | events | 捕获阶段祖先调用 stopPropagation 阻止到达 target | PASS | PASS | 是 |
| `ev-011` | events | preventDefault 令 defaultPrevented=true 且 dispatchEvent 返回 false | PASS | PASS | 是 |
| `ev-012` | events | cancelable:false 事件调用 preventDefault 无效，dispatchEvent 返回 true | PASS | PASS | 是 |
| `ev-013` | events | passive:true 监听器内 preventDefault 无效且 defaultPrevented 保持 false | PASS | PASS | 是 |
| `ev-014` | events | passive:true 与后续非 passive 监听器隔离：passive 后非 passive 可以成功 preventDefault | PASS | PASS | 是 |
| `ev-015` | events | passive 祖先捕获监听中 preventDefault 无效而目标非 passive 有效 | PASS | PASS | 是 |
| `ev-016` | events | removeEventListener 必须 capture 匹配：只传默认 false 不移除 capture=true 监听 | PASS | PASS | 是 |
| `ev-017` | events | removeEventListener 传 {capture:true} 对象只删捕获监听保留冒泡监听 | PASS | PASS | 是 |
| `ev-018` | events | removeEventListener 第三参布尔 true 等价于 {capture:true} | PASS | PASS | 是 |
| `ev-019` | events | 相同 (type, callback, capture) 重复 addEventListener 去重只触发一次 | PASS | PASS | 是 |
| `ev-020` | events | 重复注册只匹配 (type, handler, capture) 三元组：先注册非 once 后续 once:true 被忽略 | PASS | PASS | 是 |
| `ev-021` | events | 同一 handler 以 capture true/false 注册共存且 target 处各触发一次 | PASS | PASS | 是 |
| `ev-022` | events | 派发期间移除后续监听器：被移除的监听器本次不再触发 | PASS | PASS | 是 |
| `ev-023` | events | 同节点派发期间新 addEventListener 监听器本次派发不触发，下次才触发 | PASS | PASS | 是 |
| `ev-024` | events | 目标处理器中向祖先新增 bubble 监听器：Chrome 在本次冒泡到祖先时执行（捕获快照差异探测） | MISMATCH | MISMATCH | 是 |
| `ev-025` | events | 祖先捕获阶段向目标添加 bubble 监听器：到达 target 时新监听器触发（Chrome 实测） | MISMATCH | MISMATCH | 是 |
| `ev-026` | events | setOnEventHandler onclick 属性处理器与 addEventListener 按设置先后排序且不重复 | PASS | PASS | 是 |
| `ev-027` | events | 先 addEventListener 后赋 onclick：on* 处理器排在 addEventListener 之后 | PASS | PASS | 是 |
| `ev-028` | events | onclick 重复赋值替换原处理器保持原位置且旧函数不再触发 | PASS | PASS | 是 |
| `ev-029` | events | onclick 赋 null 移除处理器且不影响其他监听器 | PASS | PASS | 是 |
| `ev-030` | events | 复用同一事件对象跨两次 dispatch 不残留 propagation/defaultPrevented 状态 | PASS | PASS | 是 |
| `ev-031` | events | 在 stopPropagation 的同节点后续监听器中读取 event.cancelBubble 为 true | PASS | PASS | 是 |
| `ev-032` | events | 非冒泡自定义事件在祖先 bubble 监听器不触发而 capture 触发 | PASS | PASS | 是 |
| `act-001` | activation | connected checkbox 执行 click() 翻转 checked 并派发 click->input->change 顺序 | PASS | PASS | 是 |
| `act-002` | activation | checkbox click 被 preventDefault：checked 回滚、无 input/change、dispatchEvent 返回 false | PASS | PASS | 是 |
| `act-003` | activation | checkbox 监听器 stopPropagation 不阻止默认翻转与自身 input/change | PASS | PASS | 是 |
| `act-004` | activation | checkbox passive:true 监听器 preventDefault 无效：checked 正常翻转 | PASS | PASS | 是 |
| `act-005` | activation | checkbox 通过 dispatchEvent(new Event("click")) 非鼠标事件不触发激活翻转 | PASS | PASS | 是 |
| `act-006` | activation | checkbox 通过 dispatchEvent(new MouseEvent("click")) 触发默认翻转与回滚 | PASS | PASS | 是 |
| `act-007` | activation | checkbox 初始 checked 为 true 时 click 翻转为 false | PASS | PASS | 是 |
| `act-008` | activation | disabled checkbox 执行 click() 不派发 click 也不翻转 checked | MISMATCH | PASS | 是 |
| `act-009` | activation | checkbox input 事件 bubbles=true cancelable=false、change 事件 bubbles=true cancelable=false | PASS | PASS | 是 |
| `act-010` | activation | 嵌套 label 内点击 span 文本触发 label 关联 checkbox 的完整事件链与翻转 | PASS | PASS | 是 |
| `act-011` | activation | label for="id" 关联外部 checkbox：点击 label 翻转目标 input 且两次点击翻转两次 | PASS | PASS | 是 |
| `act-012` | activation | label click 监听器 preventDefault 阻止激活内部 checkbox | MISMATCH | MISMATCH | 是 |
| `act-013` | activation | detached（未挂载）checkbox click() 翻转 checked 但不派发 input/change（Chrome 实测） | PASS | PASS | 是 |
| `act-014` | activation | button 元素 click() 触发捕获/冒泡与默认派发返回值，无 checkbox 副作用 | PASS | PASS | 是 |
| `act-015` | activation | input 先 setValue 修改 value 属性再 setChecked 不混淆 value 与 checked | PASS | PASS | 是 |
| `act-016` | activation | 非 label 普通 div 内的 checkbox 点击只触发自身 click 不二次激活 | PASS | PASS | 是 |
| `geo-001` | geometry | 受控 absolute + content-box 盒模型 getBoundingClientRect 数值精确 | PASS | PASS | 是 |
| `geo-002` | geometry | 受控 absolute + border-box 盒模型 width/height 含 padding 与 border | PASS | PASS | 是 |
| `geo-003` | geometry | relative 父容器 + absolute 子元素含 margin 的 rect 与 offsetLeft/offsetTop | PASS | PASS | 是 |
| `geo-004` | geometry | 修改内联 width/height 后同步 getBoundingClientRect 立即反映新几何 | PASS | PASS | 是 |
| `geo-005` | geometry | 祖先 display:none 时子元素 getBoundingClientRect 与 offsetWidth 全为 0 | PASS | PASS | 是 |
| `geo-006` | geometry | 受控 relative 流内块元素含 margin/left/top 偏移的几何数值 | PASS | PASS | 是 |
| `geo-007` | geometry | document.body margin=0 下 absolute left/top 相对视口原点数值稳定 | PASS | PASS | 是 |
| `geo-008` | geometry | 写入宽高相同的 setAttribute 后 rect 保持不变且偏移量稳定 | MISMATCH | MISMATCH | 是 |
