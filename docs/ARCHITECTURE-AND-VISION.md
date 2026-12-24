# 架构与愿景（权威版 v2.1，2026-12-23 凌晨刷新）

> 本文是 typora 适配引擎的愿景、架构、实测坐标与性能达标口径的单一事实源。其他文档（README、PERFORMANCE、账本、看板）只引用本文，不另立口径。冲突时以本文与最新实测报告为准。开发期 Editor 烘焙专项细则见同目录 [`EDITOR-PREBAKE-ROADMAP.md`](EDITOR-PREBAKE-ROADMAP.md)。
> 版本说明：v1 于 2026-12-22 定版；v2 于 2026-12-23 根据 P0 全批与批一/批二 v1 更新；v2.1 同步批二 v2 合入 `147f2f9`、B4 预研否决、PREBAKE-0①/② 实测回填与「先轻后重」路线收敛；v2.2 回填批二 v3（`f4795a1`）干净持锁 A/B（稳态 cycle1/cycle2 快 37%–60%、冷首切仍回退 ~11% 故保持默认 off）、draw/collect profile 实测归因与 B5c/B5a/B5b 双线执行序。

## 1. 愿景与不可让渡边界

渲染性能卓越、消除渲染 bug、让依赖 DOM 的 Web 游戏无缝移植到无 DOM 平台（微信小游戏）。

持续在 Web 上对比原版 Chrome 与 Typora 开关的差别并让差别趋近于零；同一套游戏代码在浏览器与微信开发者工具/真机上正确运行。性能以持锁正式分段账定性，不凭主观感觉或探针非正式值下结论。

硬边界（优先级高于性能数字）：
- **不改游戏源码**：`games/*` 只读；全站接入仅允许子仓 `lowpoly.json` 的 typora 标记走 PR。
- **不降画质**：DPR 降清、放宽渲染容差换性能一律否决；字形仅保留位图路径（SDF 已彻底删除，无回退死代码）；Stage X 仅 v2。
- **golden 只来自原版 Chrome**，不得手改或按 Typora 输出重生成；`inkMassMax=0.15` 与硬计数 `213/201/361/421` 不动。
- **B18 逐盒一致纪律**：缓存/增量与 Full oracle 逐 bit 一致；正确性未过不靠放宽浮点容差「洗绿」。
- **证据分层**：mock < 插件 H5 < 微信开发者工具模拟器 < 真机；真机复验须用户亲自执行，未闭环前不承诺微信流畅。

## 2. 系统架构（五层管线）

```
游戏 DOM 代码 (innerHTML / class / style / 事件)
  -> compat 兼容层 (DOM shim / Tiny HTML parser / 级联 / 结构记录 / 文本度量)
  -> src/layout (buildRequest/prep、text-batch、Rust v2 内核增量求解、apply)
  -> src/page (collect 收集 -> draw 计划/runCache -> WebGL2 scene/renderer)
  -> 画布合成与呈现（Web / 微信小游戏共用同一运行时与 compat）
```

| 层 | 职责 | 关键不变量 |
|---|---|---|
| compat | DOM 等价语义、innerHTML 解析、级联与 `_computed`、结构记录 | 失效与 Full oracle 等价；共享样式快照必须不可变且不含节点专属引用 |
| layout | 请求构建（prep/compact/textBatch）、wasm 增量 delta、TextRegistry/TemplateCache | 几何逐盒一致；`viewport.dpr` 全链贯通；墓碑 NodeId 不复用 |
| page | collect 计划、draw 计划、runCache 离屏段、字形位图与预热 | runCache 256MiB GPU 预算与 CPU 预算分开；背景扫描增量 |
| kernel (Rust/wasm) | 布局求解、TemplateCache、viewport_gen、增量盒输出 | 单一 wasm ABI（memory/alloc/kernel_step/result_ptr）；改 Rust 必重建核哈希 |
| 平台 | Web 浏览器与微信小游戏宿主 | wx 逻辑 DPR 取自平台 `pixelRatio` 与 `computeRenderScale` 同源 |

## 3. 当前性能坐标与实测账本（正式持锁计时口径）

### 3.1 历史基线与当前主线（菜单切屏：标题→卡组→对战，峰值帧 frameMs 中位）

| 基线 / 配置 | 冷首切卡组 | 冷首切对战 | 稳态卡组 | 稳态对战 | 说明 |
|---|---:|---:|---:|---:|---|
| 早期 B0 | 210.0 ms | 120.4 ms | — | — | 历史起点 |
| `57d5baf` 专测（#203） | 135.6 ms | 69.5 ms | 121.0 ms | 71.3 ms | 含 observer 4096 记录溢出整树 reset 与全树背景扫描 |
| `48bcfdc` off（P0+#204/#205） | 133.4 ms | 64.1 ms | 108.4 ms | **45.75 ms** | scanMs 降至 0.1–0.4ms；稳对战 −35.8%；该窗 post 探针漂移使 windowValid=false 但配对方向一致 |
| `d360c19` off（含批一 #211，批二关） | 123.3 ms | 61.9 ms | 94.9 ms | 42.75 ms | 与下行同 HEAD、同窗严格对比 |
| `d360c19` on（批二 v1 开启） | 169.1 ms（回退） | 99.6 ms（回退） | **45.0 ms（−52.6%）** | **31.1 ms（达 ≤33ms）** | 20/20 canonical checkpoint 逐 bit 全等、763/763、模板命中 PASS |
| `147f2f9` on（批二 v2 二次准入） | 139.3 ms（off 133.9） | 74.2 ms（off 63.4） | 总中位双峰（C1 127.3 / C2 42.3） | 总中位双峰（C1 79.2 / C2 33.6） | 二次准入只是把深拷贝+freeze 推迟到 cycle1，窗无效未切默认 |
| `f4795a1` off（批二 v3 关，干净窗） | 116.8 ms | 57.2 ms | 89.65 ms | 38.95 ms | **windowValid=true**（pre-window maxDev 2.1%、post 14.5%，loadAvg 均值 6.3%，763/763 全 30/30 页） |
| `f4795a1` on（批二 v3 开启） | 129.9 ms（+11.22% 回退） | 63.7 ms（+11.36% 回退） | **38.6 ms（−57%）** | **23.1 ms（−41%，远达 ≤33ms）** | 稳 C1/C2：卡组 40.4/35.4ms、对战 26.1/20.0ms；heap 仅 +0.49MiB、size 1415、20/20 逐 bit PASS；因冷首切超 3% 保持默认 off |

注意：跨表不同窗口比较只作趋势参考；批一单独净收益与批二合并后的准确收益以后续同 HEAD 持锁复测为准（窗口后段宿主吞吐曾出现 +14% 漂移，分析须看配对 on/off 比值与预/后探针）。

### 3.2 已合入主线的确定收益

1. **#204 observer 批量记录（`cd3c7c8`）**：innerHTML 事务内暂停细粒度记录、事务后一次性 remove/rebuild；消除稳态 678 节点整树 reset（增量编码 175,685B/14.2ms → 19,728B/0.3ms），根因是 detached 记录跨帧永驻。开关 `__typoraDisableObserverOverflowFix`。
2. **#205 背景扫描增量（`356d0c9`）**：`scanMs` 17.5ms → 0.1–0.4ms，styleReads=0。开关 `__typoraDisableBackgroundSourceScan`。
3. **P0 四项正确性前置（#206 `6b38124`、#207 `4481c79`、#208 `a60eda8`、#209 `48bcfdc`）**：
   - P0①+P0①b：DPR 贯通 `buildRequest`/`compute`/observer/`sameViewport`/`viewportBitsOf` 三元串与 boot `applyResize`/`setViewport(pixelRatio)`/resolution MQL；回退开关 `__typoraDisableBootDprSync`（布局侧基线修复无开关，回滚=revert）。
   - P0④：compat `measureCache` 纳入 `measureGeneration+metricsRev`，字体/metricsRev 变化清缓存；fonts-pending 带 generation/metricsRev/viewportBits 严格校验重放；cursor 实现 `cancel` 与自停守卫。开关 `__typoraDisableTextMeasureCacheRev`、`__typoraDisableWarmGenerationCancel`。
   - P0②：prewarm `styleCache` 复合键（styleRef + viewportBits 含 DPR + rootPx/parentPx f32 bits + baselineOff）+ `activeV2Cursor` 在 finish/abort/dispose 取消释放。`V2_P3_CURSOR_MAX_MS=100` 因压到 5ms 会掉 763→759 撞爆 5000ms 预算而保留，仅加只读超限计数。
4. **批一 prep 等价提速（#211 `c718dc6`）**：`styleCompactKeyOf` 单趟收集+原生 stringify（V8 手工拼串实测更慢已弃用）、text-batch `metaOf` 内容 LRU（含 metricsRev/fontKey，512 条）与预拼 `fontStylePrefix`（开关 `__typoraDisableTextBatchMetaCache`）、纯单 `px` 正则快路径、单趟 `removeLiveSubtrees` 消除 K×M 扫描、级联少分配。全部输出严格逐字节等价。

### 3.3 内核与 JS 适配层的分工结论（为什么不再优先改 Rust/wasm）

- 峰值帧 `wasmMs` 实测仅 **1.4–6.5ms**（opsPrep 1–5ms），内核本身不是菜单切屏瓶颈；TextBatch 度量 `preloadHits` 100%、TemplateCache 预热 763/763 且模板命中稳定。
- `prepMs`（off 冷卡组 63.5ms / 稳卡组 57.25ms）互斥拆分：
  - `layoutStyleOf` 级联读取 **42.5–45%（约 24–29ms；对战占 67–73%）**：`resolveComputedStyle` 选择器匹配、`Object.keys`/`applyEntries` 展开；
  - `text-batch.request` 规范化（`metaOf`→`cssStyleOf`/`fontSignatureOf`/`styleCompactKeyOf`）**35–40%（约 22ms）**：每峰值帧 735–1,061 次 `JSON.stringify`、约 5,600 次 `Object.keys`，只为查已预热的度量缓存；
  - `compactStyle` 仅 **7.8–10%（约 5ms）**；prep 内 GC self 为 0ms。
- 根因：游戏菜单切屏调 `innerHTML` 重建约 311 个新 DOM 节点，按对象身份（WeakMap）的样式/键缓存大面积 miss，导致「同样的样式每轮重跑级联、重拼键」。

## 4. 目标架构全景（多路线协同，取代「仅线性三件套」旧表述）

### 路线 A：运行时 `_computed` 共享快照缓存（批二系列，v3 已合入 `f4795a1`、默认 off；冷命中率核查中）
- 机制：同内容键命中的节点共享同一个深拷贝后深冻结的 `_computed` 快照引用，下游 `COMPACT_STYLE_CACHE` 与 text-batch `styleMetaCache`（均按引用 WeakMap）自动连锁命中。已核实全仓 `_computed` 只整引用赋值或置 null、无原地属性写。
- 开关：实验期**默认 off**（`__typoraEnableComputedContentCache === true` 开启）。
- v1 实测结论：稳态大幅有效（见 §3.1），但冷首切全 miss 时付 ~21µs/次复杂长键 + 深拷贝深冻结（90 窗口 `keyMs` 共 859ms，均值 9.55ms/窗口；miss 13,935 次），GC 后堆多 7.87MiB，导致冷首切回退。
- **v2 已合入主线（PR #213 `9d7fe02` → squash `147f2f9`，仍默认 off）**：① 二次见到才写快照（64KB Bloom filter 仅作 miss 是否写快照的准入判断，Map 查找始终用完整精确字符串 key，32,768 次插入定期清零防饱和；首见直接返回基线未冻结原结果，跳过深拷贝/freeze/LRU）；② netstring 键编码（复用数组单次 join，无嵌套 ConsString/JSON.stringify）+ `_vars` 内容哈希对 WeakMap（避免纯引用 ID 跨 innerHTML 新对象导致命中率掉至 71%）；③ `childPos`/`ofType`/`classAttr`/`sibComb` 细化到**本节点候选规则**门控（候选数组 WeakMap 记忆位掩码）。
- v2 独立质检 PASS（含模块级复用数组 P/N 重入风险排除：父解析在清零复用数组前完成，拼键段纯局部计算；Bloom 计数闭合；哈希残余碰撞 ~1e-13 可接受）。`npm test` 655/655，新鲜 compat off/on `template-gate` 全过；缓存峰值条目由 v1 ~1976 降至 ~293（−85%），自然命中反升 +9%。本地微基准冷首轮 `buildRequest` 相对 OFF 额外开销由 v1 +5.60ms 变为 −2.62ms。
- **v3 已合入主线（PR #215 squash `f4795a1`，默认 off，开关 `__typoraEnableComputedContentCache === true`）**：彻底去掉深拷贝、`Object.freeze`、Bloom 二次准入，直接 `cache.set(key, computed)` 缓存基线原生返回引用（全仓已核实 `_computed` 只整引用赋值或置 null 无原地写），首见即写、单 token 编码键（容量上限 2048，FIFO 逐出）。QA PASS（含非阻断 O1：NaN/±Infinity 编码撞 null，待后续加 sentinel）。
- **v3 干净持锁 A/B（`windowValid=true`，报告 `.team/work/perf/ccc-v3-ab-report-f4795a1.md`）**：稳态全部 30/30 配对比 <1，v2 准入双峰消失（C1 与 C2 仅差 5–6ms）；但冷首切命中率只有 **15.33%（卡组）/ 16.99%（对战）**（冷卡组 437 次非旁路查询仅 67 hit / 370 miss，窗前 size 541→窗后 911），到 cycle1 立刻 100% 命中（misses=0）。冷 miss 的 `keyMs`（13.56ms/窗）与写入成本大于 15% 命中省下的 computeMs（20.65ms/窗），造成冷首切 prepMs +10.1ms/+8.4ms 与整体 +11.2% 回退。**Chief 裁决：不切默认、保持 off。**
- **下一步不盲目堆版本**：派探针分析官做 15 分钟限时只读根因探针（`.team/work/probe/ccc-cold-hit-rootcause.md`），查清 prewarm 763/763 全过为何没给冷切这 370 个键预热上（未走 resolveComputedStyle / bypass 条件差异 / parentSummary 或 env 键域不一致），再决定做不做 v3.1 冷键域对齐小修；并行主线精力转向路线 B（PREBAKE-1 B1）与路线 C（B5）。

### 路线 B：开发期 Editor 烘焙（Prebake / Asset Cooking，用户定方向、总组长亲自挂帅）
- 核心：打包前由引擎 Editor 脚本对游戏构建产物采集并用同版本原函数预计算静态数据；**数据文件进包，Editor 脚本与开发期依赖零进包**。运行期只留只读查表加载器与未命中回退。
- 子项：
  - **B1 静态样式键与度量 meta 预烘表**：消除运行期 ~22ms 规范化拼键税（须解决 O(1) 入口索引而非先拼长键再查表；字体代次/`metricsRev` 绑定防字体晚到错用）。
  - **B2 CSS 规则解析与选择器预编译产物**：启动直接反序列化桶索引与选择器结构。
  - **B3 模板快速装载**：缩短 3.2–4.7s 运行期预热至毫秒级装载（严禁 dump 含 NodeId 指针的 wasm 内存快照硬灌）。
  - ~~B4 innerHTML 骨架模板克隆与动态槽位填充~~（**已实测否决，2026-12-23 关闭**）：预研证明骨架等价经汇总核验 142,400 次对拍 0 失配，但原 `parseFragment` 本身很快（真实每按钮调用形态下整屏 innerHTML 解析仅 ~1.3ms），骨架走 UINode setter 加速比 0.82–1.0×（贵在节点构造与 setter 副作用），最多省 ~1.23ms/峰值，不立项。副发现：`syncMs` 大头在外层 `createElement`/DOM API 组装与失效标记，非 innerHTML 字符串解析。
- 完美验收硬门与完整里程碑（PREBAKE-0..3）见 `docs/EDITOR-PREBAKE-ROADMAP.md`。当前 PREBAKE-0 三路只读摸底（数据规格/体积/O(1) 入口、Web/wx 打包嵌入与零进包扫描/微信包容量、B4 原型 1 万组 fuzz 与加速比）已并行启动。

### 路线 C：draw / buildRun / collect / rendererDraw 运行时治理（已有 profile 实锤，按 B5c→B5a / B5b 推进）
- **专项报告**：`.team/work/perf/draw-buildrun-collect-profile-d360c19.md`（Pass A/B/D 干净数据，互斥占比列和 100%）。`readPixels=0`、`finish=0`，**无同步回读阻塞**；buildRun 的 **99.5% 在 `drawItems` 光栅**而非 FBO 创建或拷回。每窗 41–51 次 `390×844` `texImage2D` 来自 3D `<canvas>` 背景每帧上传（`scene.js:3499`→`bitmapForCanvas`），属固有合成成本。
- **B5a（段缓存与离屏尺寸，渲染线 `scene.js`/`renderer.js`）**：固定 60/90 次 runBuilds 真相是冷切 `clearRuns` 被调 2 次（稳切 1 次，全部 miss `variantCount=-1` 即缓存被清而非内容变）+ 全量 `collect` 每次新建 item 对象使段 `head` 引用必变。最大钉子户 `HEADER.screen-head.deck-head`（151 items，内容仅 354×168）却分配 **390×844（1.31MB）全屏离屏纹理**且冷切画两遍（单次 build 36.8ms 插桩下）。切口：消除冷切第二次冗余 `fullCollect/clearRuns`、稳定段身份、离屏纹理按内容收敛。
- **B5c（渲染线 `renderer.js` 快切口，已合入主线 PR #216 `40fe8ea`，默认开并保留 `__typoraDisableSetClipFastpath` / `__typoraDisableEndLayerResolveDedup` 回退开关）**：`setClip`（`renderer.js:4203`）无同引用/同目标/stencil 未污染快路径，每个 drawItem 重复清 stencil 重画圆角遮罩；外加 `captureLayer` 后 `endLayer` 的无消费者全屏 MSAA 冗余 resolve 核查清理（前提：严格审计 stencil/状态失效点保证逐 bit 等价）。
- **B5b（布局线 `tree.js` 引用稳定）**：`cssStyle`/`sceneStyle` WeakMap 缓存 miss **100% 是 `newObjMiss`**（`repeatObjMiss=0`）。根因 `layoutStyleOf` 内 `inheritedAnimatedColorOf` 遇到祖先文字颜色动画（如皇冠发光）时 `{...style, color}` 给每个节点新建对象；无变化时返回原引用即可救活 WeakMap。另有 `collectMs` 第一桶「字形计划/字体签名」（15.7%–27.6%，`normalizeWhitespace` / `fontSignatureOf` / `utf8BytesOfAscii` 重复字符串规范化）可做缓存/预烘。`backdropBlur` 占 `renderer.draw` self 13.5%–36.9%，冷卡组 rendererDraw 有 11.1% shader 编译同步状态查询（热身归零，提示预热补 shader 变体）。

### 路线 D 与界面级预构建：降级为「先轻后重」的按需兜底（v2.1 收敛）
- **先轻后重原则**：优先把路线 A（批二 v2 快照）、B1（预烘样式键/meta）、B5（draw/run 优化与候选的 B6 预烘指令）做扎实，用持锁 A/B 实测点击帧剩余的原子工作量。若现场执行已进预算，**不强行上完整的双缓冲多帧调度器或界面级预构建**（省显存驻留、省调度与维护复杂度）。
- 分片调度（6ms 软 / 8ms 硬）与双缓冲原子切换保留用于「确有不可压缩且无法提前完成、超过 16.7ms 的重工作面」；也可作为轻量补充用于「后台帧分批执行预烘绘制指令生成离屏纹理、最后原子替换」。
- **双口径诚实原则（重要）**：验收门 50/33ms 当前定义为峰值帧 `frameMs`（不含 click `syncMs`）；分片降低单帧峰值不代表降低「点击到完整呈现的总墙钟时延」。任何对外报告、商业交付与晋级结论必须同时给出「峰值帧耗时」与「点击到完整上屏墙钟时延」，禁止用切片后单帧指标冒充界面已即时呈现。
- **架构理论上限当前评估：92 分**（B4 骨架预研实测否决后由 94 回调；innerHTML 解析建树仅占峰值 ~1.3ms，其外层 DOM API 写入与失效才是 `syncMs` 主项）。若 B1 与 draw/B5 实测把现场原子段压进预算可再评估上调；不承诺 100 分（平台底层不可控税、首次未命中、通用正确性慢路径不可删）。

### 已否决废止的路径（防回潮记录）
- **Phase 1 首版「子树 canonical 长串 + NodeId 转移/旧盒快照恢复 + L3 collect replay」（PR #210 `305418b`）已关闭不合并**：实测 on 比 off 慢 49.7%/27.8%/7.7%/39.7%，L1 命中率仅 3.77%（parentSig 读写时点错位），`collectMs` 因 canonical 与重绑倒挂，且键未完整含父/祖先外部约束（P1 风险），盒恢复路径还引入了 2⁻¹³px f32 加和顺序差。禁止再走「每次拼接整子树 JSON/canonical 长串做键」或「JS 重放 collect 列表替代直接 collect」路线。


- **2026-12-23 04:41 更新（PREBAKE-1 B1 MVP 合入 `35046cd`）**：B1 样式键/度量 meta 预烘表 MVP 已独立质检 PASS 并由 Chief 合入主线（`35046cd`，默认 off，开关 `__typoraEnablePrebakeTable` / 强制关 `__typoraDisablePrebakeTable`）。运行期流式 64 位双哈希整数桶查表，未命中/加载中/表头 7 字段（含动态 metricsRev/baselineOff/viewportBits/engineHash）不符一律回退原 `metaOf`；构建期 `tools/prebake/run-prebake.mjs` CLI + `tools/build-game.mjs --prebake` opt-in，默认构建产物逐字节不变且 Editor 零进包（8 类正则门内建）。QA 实测 468 条表 gzip 36.8KB、parse+index ~6.8ms、20 万对碰撞 0；离线微基准省 `styleCompactKeyOf` 与前缀拼串约 2ms/229 键（`cssStyleOf`/`fontSignatureOf` 为保 fontSigId 实时仍跑），净切屏收益待与 #216 合并后统一在干净窗口持锁 A/B 验证。B1b（紧凑字符串表 v2、共享加载 Promise、微信分包 `prebake.bin.gz`）已派单在跑。


- **2026-12-23 05:18–05:28 更新**：B1b（PR #218）QA PASS 后由 Chief squash 合入主线 `7606368`（v2 外置字符串表 raw 636.7KB 较 v1 降 55.85%、gzip 25.1KB、lookup 零拼串无退化；多控制器共享 1 次 fetch、网络/分包未就绪失败与永久拒绝分离状态机、动态 `rootFontPx` 核对；微信分包 `prebake.bin.gz` opt-in 与非分包硬拒，仍默认 off）。draw B5 线第二棒 B5a（分支 `perf/b5a-run-cache-20261223` commit `b2cce92`，PR #219 送质检）定位冷切二次清缓存真凶为 `redrawUi`（`forceUi`）触发的 `clearRuns()`（非第二次 `fullCollect`），并实现跨 `fullCollect` 段身份稳定认领与桶式小离屏目标（`clearRuns` 1–2→0、对战 `regionPixels` −72.4%，默认 off 开关 `__typoraEnableRunCacheStable` / 强制关 `__typoraDisableRunCacheStable`），待独立质检与 PREBAKE-2 正式持锁 A/B 验证。


- **2026-12-23 05:45 主线推进至 `7b50d46`**：B5a（PR #219）经独立质检 PASS（合并树 `npm test` 693/693、开启态 `conformance` 192/192 与像素门全过）合入主线，默认 off 开关 `__typoraEnableRunCacheStable`（回退 `__typoraDisableRunCacheStable`）。当前 `origin/main` 组合：#216 B5c（默认开）+ #217/#218 B1/B1b（默认 off，v2 紧凑表）+ #219 B5a（默认 off）。已派 PREBAKE-2 正式持锁 A/B（同 HEAD 开关 expr，强制核查 `prebakeReady` 与各阶段 `prebakeStats` 命中增量防假 A/B，以及 `runBuilds` 与 canonical 对拍），结果出来后再裁决哪些项切默认/回退默认，以及 PREBAKE-3（B2/B3）是否立项。

- **2026-12-23 06:02 PREBAKE-2 组合 A/B 与默认开关裁决**：`7b50d46` 干净持锁窗（`windowValid=true`、loadAvg 均值 2.56%、canonical 20/20 逐 bit PASS、30/30 页预热 763/763）同 HEAD 组合 on（B5c+B5a+B1 全开）vs off（全关）：冷卡组 100.7→**98.7ms**（−2.0%，prepMs 48.2→44.7）、稳卡组 75.25→**73.2ms**（−2.7%），但冷对战 48.4→50.0ms（**慢 3.3%**）、稳对战 33.15→35.4ms（**慢 6.8%**）。活动门证实 B1 非假命中：on 臂 15/15 `prebakeReady=true` 全程 `ready` 无拒表，冷/稳卡组 **100% 命中**（313 hits/0 miss 每窗），但对战命中率仅 30%–34%；B5a `runBuilds` 冷卡组 −25%、冷对战 −16.7%。**裁决：B1/B1b 与 B5a 维持默认 off 不切默认**——B1 只省末端 `styleCompactKeyOf`/prefix 而 `computeSig`/`cssStyleOf` 仍实时执行，薄收益盖不住战斗 miss 查表开销；B5a 减少段重画但被签名核验成本抵消。已追加 **B5c 单变量持锁 A/B**（`b5c-only-ab-report-7b50d46.md`）单独裁定默认已开的 #216 B5c 维持开还是改回关。

- **2026-12-23 06:17 B5c 单变量持锁 A/B 定案（维持默认开）**：B5c 单变量干净窗（`windowValid=true`、loadAvg 均值 2.49%、canonical 20/20 逐 bit PASS、30/30 页 763/763、heap 差 0 MiB）配对比中位：冷卡组 **0.98**（101.7→99.6ms，−2.06%）、稳卡组 **0.97**（76.35→74.15ms，−2.88%）、冷对战 **0.994**（49.1ms 持平，配对差 −0.3ms）、稳对战 **0.9956**（配对差 −0.15ms，worst 41.8→38.6ms），四块峰值 `drawMs` 全部下降（−1.5/−0.9/−0.6/−0.35ms），机制与绘制收益自洽。**#216 B5c 维持默认开启**。至此子仓 `7b50d46` 默认开关格局定型：**B5c 默认开；批二 CCC（`__typoraEnableComputedContentCache`）、B1/B1b（`__typoraEnablePrebakeTable`）、B5a（`__typoraEnableRunCacheStable`）均默认 off 且带运行时回退开关**。另派 FSM-1（字体签名纯函数 `fontSignatureOf` 分层 Map 零长键记忆化，实验开关 `__typoraEnableFontSigMemo` 默认 off）针对 `collectMs` 第一大桶与 `computeSig` 规范化开销做下一小切口验证。

- **2026-12-23 07:00 FSM-1 合入 `77de089` 送正式 A/B**：针对 profile 中 `collectMs` 第一大桶「字体签名与规范化」（15.7%–27.6%），纯函数 `fontSignatureOf` 记忆化（外层原始 `fontFamily` 字符串 Map 零拼串、19 个内层字段原语/有限数守卫后原生 JSON 编码、二见惰性准入与容量上限，不缓存会话 `id`）经独立质检 PASS（20 字段 `undefined`/`null` 与 `-0`/`0` 基线等价实测、共享引用零污染、`npm test` 699/699、on/off `conformance` 均 192/192）合入主线，默认 off（`__typoraEnableFontSigMemo` / 强制关 `__typoraDisableFontSigMemo`）。QA 离线微基准含下游 `registry.intern` 的真实路径热样式快 **9.3×**，正式持锁单变量切屏 A/B 进行中（`.team/work/perf/font-sig-memo-ab-report.md`），以切屏 `collectMs`/`frameMs` 实测裁决是否切默认。

- **2026-12-23 07:17 FSM-1 正式持锁 A/B 四块全赢 → 切默认推进中**：`77de089` 干净窗（`windowValid=true`、loadAvg 均值 2.54%、canonical 20/20 逐 bit PASS、30/30 页 763/763、heap 仅 +0.04MiB）FSM-1 单变量开 vs 关：冷卡组 **101.9→93.5ms（−8.24%，配对比 0.92）**、冷对战 **49.3→46.4ms（−5.88%，配对比 0.95）**、稳卡组 **77.4→66.6ms（−13.95%，配对比 0.88 全部 30 对 <1）**、稳对战 **33.8→32.1ms（−5.03%，达 ≤33ms 目标）**；`prepMs` 冷卡组 49.6→40.9ms、稳卡组 42.3→33.05ms，四块 `collectMs` 全降，点击到峰值帧时刻 `row.t` 冷卡组 −8.2ms、稳卡组 −9.35ms。小 PR #221 经独立质检 PASS（`npm test` 699/699，默认开与两条强制关下 `conformance`/`runtime-layout` 均 192/192、三组运行时/请求表逐字节一致）后已由 Chief squash 合入主线 **`690371c`**。

**当前 typora 子仓默认开关终态（`origin/main = 690371c`，2026-12-23 07:50 定版）**：**默认开启 = B5c（setClip 快路径 + endLayer resolve 去重）+ FSM-1（`fontSignatureOf` 纯函数记忆化）**，均有正式持锁单变量 A/B 正收益支撑；**默认 off = 批二 CCC（`__typoraEnableComputedContentCache`）、B1/B1b 预烘表（`__typoraEnablePrebakeTable`）、B5a 段缓存稳定（`__typoraEnableRunCacheStable`）**，均保留运行时开关与强制关回退。全部优化仅在 typora 子仓主线，根仓 gitlink 与 Pages 部署未动，留用户出差回来后点名发布节点。

- **2026-12-23 09:37 CASC-1 合入 `9b273aa`**（默认开，回退开关 `__typoraDisableCascadeRuleFastpath=true`）：针对级联候选合并、静态规则 `var(`/宽关键字粗筛、`:is()/:not()` 选择器分段，严格只在 `ACTIVE_RULES` 静态规则域生效（内联/UA/自定义 `rules` 走原路径），QA PASS（702/702、逐字节对拍与门全过）；离线微基准候选合并 3.75×、级联整体 −17.9%，**正式持锁切屏 A/B 排在机器安静窗口验证后再最终确认是否保留默认开**。另发现早期 `9823850` 为真机帧率将 `computeRenderScale` 上限由 3x 降为 2x（DPR 发糊主因，注释未同步），拟排默认等价的倍率配置覆盖参数供用户真机拍板。

## 5. 达标线（未达不宣布完成）

| 口径 | 目标 | 判定 |
|---|---|---|
| 稳态回切峰值帧（菜单切屏） | ≤ 33 ms（对战已实测 31.1ms，卡组 45.0ms 推进中） | 持锁 `chrome.lock` 正式复测，同窗同基线 |
| 冷首切峰值帧 | ≤ 50 ms | 同窗多轮中位（当前 off ~123ms） |
| 单帧预算 | 无单帧 > 16.7ms（切屏相关绘制帧） | 路线 D 专项 + 路线 A/B/C 减量 |
| 正式性能门 | deck ≤10、battle ≤4、elixir ≤0.5、timer 0.3；p99 idle ≤8.0、active ≤16.7；模板命中仅观察 | 归一化主判定（d4c580b 现 3 PASS / 2 FAIL） |
| 判定集与兼容 | 192/192 全绿、runtime 双口径 192/192、`inkMassMax=0.15` 不放宽 | switch-lab 看板与 conformance |
| 预热与模板 | 763/763、`budgetExceeded=false`、5000/2500/1200ms 预算与 1536/50MiB TemplateCache 顶不动 | template-gate（须确保 compat 新鲜打包） |
| 开发期 Editor 烘焙 | 见 `EDITOR-PREBAKE-ROADMAP.md` 9 项完美硬门（含 Editor 零进包与包体积/内存上限） | 构建扫描 + 质检 + 持锁 A/B |
| 微信端 | 模拟器关键路径峰值实测达标 + 真机用户确认 | 分层标注，不冒称 |

## 6. 发布状态、工具链陷阱与已知边界

- **子仓主线与线上部署分离**：typora `origin/main` 已推进到 `d360c19`（本文更新时），但根仓 `origin/main = 3c81381` 的 typora gitlink 仍指 `57d5baf`——#204/#205/P0/批一/批二均未部署上线（按纪律根仓 bump 只在用户点名发布节点执行）。
- **微信端滞后**：`minigame-1` 基线仍 `730166c`，不含 #204/#205、P0 与批一/批二；微信模拟器切屏峰值未实测，真机 DPR 发糊与水果忍者首帧错位未闭环。
- **Gate 计时门残差**：timer 0.37–0.40（门 0.3）与 elixir 0.75–0.79（门 0.5）仍 FAIL，与菜单切屏是不同工作面，另行定性不混派；battle 门贴线风险需关注。
- **判定 pending**：#206（img 读回面，注意与 GitHub PR #206 编号同名不同义）、#153/#155 右缘带待转正。
- **重大测试工具链陷阱（2026-12-23 实测发现）**：标准 `template-gate.mjs` 只重建 `typora-runtime.js` 而**不重打 `typora-compat.js`**，而 `boot.js` 优先加载 compat bundle；`runtime-layout.mjs` 主布局样式读 Chrome 原生 `getComputedStyle` 不经 `tree.js` 级联。因此**凡修改 `compat/src/ui/tree.js` 级联或 `tree.js` 内解析器的改动，质检与性能计时必须使用由当前源码现打包的新鲜 `typora-compat.js`**（`page.route` 拦截注入或重打夹具并核 sha256 与标记字符串），否则会得到「改动未生效」的假绿或零收益假结论！
- **headless DPR 环境限制**：本机 Chrome 159 headless 下 CDP 改 `deviceScaleFactor` 不自动派发 resize/MQL change（真实浏览器行为不同），相关测试需显式触发 resize 验证逻辑链。

### 包体积与 Web/wx 放置实测账（PREBAKE-0①/② 回填）
- Web 全站 `site` 当前约 **54.95MB**，构建硬门 `MAX_SITE_BYTES=64MiB`（约 67.1MB，非微信硬限）。B1 实测载荷原始 **325KB**、gzip **11.65KB**/款：若 Web 放紧凑 `.json` 同级文件，9 款全放新增磁盘约 **+2.9MB**（合计 ~57.9MB，距 64MiB 门仍有约 9MB 余量），而 GitHub Pages 对 `.json` 走 HTTP gzip 传输实际仅十几 KB/款。切勿按 2MB 上界未测先估出 18MB 虚警；Web 无需引入额外客户端解压库。
- 微信：烘焙数据放每款分包根 `prebake.bin.gz`，走现成 `wx.loadSubpackage` 与 FS `readFileSync` + 透明 `.gz` 解压；**绝不进主包**。
- 合并后仓库卫生纪律：任何合并后必须 `git worktree prune` 并检查无遗留临时 `*-wt` worktree 与已合并本地分支（2026-12-23 已集中清理历史 bump/switch 残留的 23 个临时 worktree 与本地分支）。

## 7. 演进与推进纪律

- 每阶段独立分支、独立质检（只验不修）、总组长唯一 squash 合并、删除远程与本地任务分支并洗图；根仓 bump 与部署仅用户点名发布节点。
- 文件面唯一写者、同组长同时一个执行单；`package.json` scripts.test 冲突一律取并集保留全部条目。
- 性能 A/B 用 `.team/chrome.lock` 独占安静机器（探针前后偏差与配对指标并列报告，不连跑挑绿）；确定性浏览器门占 `.team/slots` ≤2 位且 chrome.lock 存在不新开；轻量 `npm test` 随时可跑。
- 缓存键必须逐项证明完整性；证明不了完整性的维度按未命中/旁路处理；浮点结果与 Full oracle 逐 bit 比对，不用容差掩盖回归。
- **Chief 推进防断链机制**：长任务（>8 分钟）派出即设 `self_reminder` 定时自查闹钟，以磁盘报告文件、git log、`partial.json` mtime 与 `chrome.lock` 状态为准主动接手，不干等跨 Bot 投递；卡在 `waiting_for_tasks` 且已交付的僵尸簿记任务及时清理放行队列。
- 过期口径就地标注作废，不在不同文档维护相互矛盾的双口径。


### 2026-12-23 10:27 更新（CASC-1 合并后、QA 与测试基线补强）
- **CASC-1（PR #222，9b273aa）**：`candidateRulesForNode` 位图时间戳去重 + position 整数插入排序、`applyEntries` 对 ACTIVE_RULES 静态 rule.style 的 `var(`/宽关键字 WeakMap 粗筛（仅静态规则域，内联/UA/自定义可变 style 不进缓存）、`splitSelectorList` 4096 有界 freeze 缓存，默认开（`__typoraDisableCascadeRuleFastpath === true` 强制关）。作者离线微基准 `candidateRulesForNode` 3.75×、`resolveComputedStyle` 1.22×。**正式持锁单变量 A/B 尚未跑**，列为必做裁决项：若四块 frameMs/collectMs 回退则改默认关。
- **全站巡检与默认开安全性（690371c 默认开）**：9/9 款游戏 36+2 场景、五臂 pageerror 全 0，归因 B5c/FSM-1 的 P0/P1=0。新发现 3 个开关无关基线缺陷以 pending 入册（PR #223 已合入 `ea5d276`）：#208（P1 grid-row-fr-minmax，row1 0 vs 348）、#209（P1 grid-implicit-auto-clamp，step 537.4 vs 304）、#210（P2 scrollheight-padding-bottom，scrollHeight 562 vs 580）。cases.json 仍 192 例/next=208（#206 预留 img-readback-surface），转正时按正式 number 208/209/210 登记并递增 next，且须默认 conformance 含新例 100% PASS、golden 原版不手改、inkMassMax=0.15 不动。
- **CSM-1（样式值级规范化共享 + styleCompactKeyOf 引用缓存，默认 off 实验）**：布局组长编码中（`css.js` + `text-registry.js`，目标prep/collect 第一互斥热点桶）。后续缺陷修复串行队列：CSM-1 → N3 scrollHeight → N1/N2 Rust grid（含 dist wasm 重建核哈希）→ RSCALE-1（computeRenderScale 配置覆盖参数，默认 2x/220 万不变，供真机 DPR 清晰度/帧率取舍实测）。

### 2026-12-23 11:24 CASC-1 真实页默认开安全性结论
- 巡检官对 `ea5d276`（CASC-1 默认开，开关 `__typoraDisableCascadeRuleFastpath`）完成 9 款游戏 35 场景 on/off 对照巡检（official fresh compat 现打 + 逐页 sha256/flag 核验，v2 修正脚本后完整轮，报告 `.team/work/patrol/casc1-default-on-patrol-ea5d276.md`）：确认归因 CASC-1 的 P0/P1/P2 差异 = 0，静态页普遍像素 0.00%+盒/样式差 0，4 个动态候选复测全排除（墙钟 timer/3D 画布相位/飘字环形池相位），**支持 CASC-1 保持默认开启**（安全维度）。性能维度去留仍待 `chrome.lock` 干净窗正式单变量 A/B。


### 2026-12-23 11:31 CSM-1 合入主线（PR #224，`5ac599e`）
- CSM-1（`cssStyleOf` 值级规范化共享 + `styleCompactKeyOf` 仅对已共享产物做引用 WeakMap 缓存）经独立 QA PASS（704/704、默认 off / Enable=true / 强制关三臂 192/192、跨臂 384/384 表逐字节全等、WeakSet 与 getter 等价对抗通过）squash 合入，**保持默认 off**（开启 `__typoraEnableCssStyleValueMemo=true` 且 `__typoraDisableCssStyleValueMemo!==true`）。离线微基准 HIT 10.15×、全唯一 miss +7.94% 只是离线指标，**必须经正式持锁 A/B 裁决是否切默认**；若切默认 PR 建议同步给 `prewarm.js:530` 的幂等 color 补写加浅拷贝守卫（QA P2 建议）。当前默认开格局 = B5c + FSM-1 + CASC-1（CASC-1 已过真实页安全巡检 A 级，待正式 A/B 性能裁决）。


### 2026-12-23 12:03 N3 `scrollHeight` 修复合入（PR #225，`417f46c`）
- N3（`compat/src/ui/tree.js` `get scrollHeight` 与 `contentExtent(this, false)`）经 QA 原生 Chrome overflow 语义独立复核与 fresh compat 构建页（580/280/254 与原版一致）验收 PASS 合入主线（`417f46c`）。`scrollWidth` 行为未变，`package.json` 未改。因 harness 采样期滚动已置底导致 golden/静态表 280px 采样差，#210 按契约保留 pending（待测试夹具采样治理后再转正，不占正式分母）。默认开仍为 B5c + FSM-1 + CASC-1，默认 off 为 CSM-1 / CCC / B1 / B5a。


### 2026-12-23 12:44 CASC-1 正式 A/B 裁决：改默认关止损（N1/N2 已送 QA）
- **CASC-1 改默认关（待小 PR 合入后生效）**：两轮正式持锁 A/B 均未获 `windowValid=true`（首轮外部 npm/cargo 致 off 2 页负载超 60%；次轮 15/15 冷、30/30 稳满样本与负载全过但窗后 post 探针单次 `maxDev=37.1%>25%` 漂移门未过）。次轮满样本实测稳对战 on 比 off 慢 **6.67%**（39.75→42.4ms，配对比 1.05），其余三块配对比 0.99–1.01 打平，未见稳定正收益（报告 `.team/work/perf/casc1-ab-report-rerun.md`）。按「无正收益不默认开、回退即止损」纪律改默认关，统一开关语义为 `__typoraDisableCascadeRuleFastpath === false` 显式开启。其默认开安全巡检曾 A 级通过，故保留代码与显式开启口。合并后**默认开 = B5c + FSM-1**（均经正式 A/B 正收益与全站安全验证）。
- **N1/N2（PR #226，送 QA）**：Rust grid `TrackSpec::MinMaxFr`、行 Fr 分配与 Auto 列收缩；#208/#209 正式转正进默认 `cases.json`（number 208/209、next=210、#206 预留不占），默认集 194 例，作者 `conformance` 194/194 与构建页全绿，dist wasm 重建并核 sha。


### 2026-12-23 13:11 #208/#209 两个 P1 修复合入并正式转正（PR #226，`09bf7c3`）
- Rust grid 修复（`TrackSpec::MinMaxFr` 保留 `minmax` 下限、行方向 `Fr` 剩余分配、隐式 `Auto` 列按 min-content 负向收缩）与 dist wasm 重建（sha256 `f2afa63d…`，720,996 B）经 QA 独立验收 PASS 合入主线（`origin/main` → `09bf7c3`）。**#208/#209 从 pending 正式转正进 `conformance/cases.json`**（正式 `number` 208/209，`next=210`，#206 预留未占），默认判定集升级为 **194 例**（作者与 QA 均实测 `runtime-layout` 194/194、`conformance` 194/194，`#208/#209` `paint=0`，`inkMassMax=0.15` 不变，`package.json` 未改）。构建页 shim 读数与原版 Chrome 完全一致（#208 `348/362/396`、#209 `304 / 236×54 / right 306`）。线上与微信端仍待用户点名发布节点后随统一发布生效。


### 2026-12-23 13:28 CASC-1 默认关生效（PR #227）与 clearRuns 二次清根因实证
- PR #227 合入后，**默认开启优化正式定为 B5c + FSM-1 两项（均有正式 `windowValid=true` 单变量 A/B 正收益）**；CASC-1 改为显式 `__typoraDisableCascadeRuleFastpath=false` 开启（默认未设/=true 走基线，4 处开关统一 helper 单点判断），CCC/B1/B5a/CSM-1 保持默认 off，判定集 194 例。
- 渲染组长非计时探针（报告 `.team/work/render/switch-peak-cause-probe.md`）实证：同帧不存在二次 paint；冷/稳重复建段主要来自三处 `clearRuns`：①图片 `onload`→`forceUi`→`redrawUi` 全清（冷卡组 50% builds、冷对战 1/3 builds 由此重画，误伤无关底栏段）；②`atlasOverflow` 触发 `fullCollect`+全清（图集重开无需作废已烘焙段像素，冷对战又贡献 1/3 builds）；③`deltaScopeGuardNeedsFull` 守卫回退致退出对战连做 3 次全量 collect 清缓存。**B5a（段缓存稳定）历史上只与 B1 混测、从未单测正式 A/B**，已备单变量 A/B 脚本待干净窗复测；若 B5a 仍不优，备选为针对图片 ready 与 atlasOverflow 的「段级局部失效」（非全量清、无每帧全签名校验成本）的 scene.js 渲染线切口。


### 2026-12-23 13:33 运行期原型缓存实测否决留档（防回潮）
- 探针官实测（`.team/work/probe/prefab-coverage-empirical.md`）：Clash 卡组 266 个可见节点中后代组合符规则命中 215 个，七条安全排除后仅 **42 节点（15.8%）**可缓存，且为便宜叶子，折算级联收益现实仅 **1–2ms**（上限 ~3.2ms），远低于 10ms 门槛。父 computed 引用键在 DOM 重建实测命中率 0%。**运行期原型内容缓存正式止损**，列入防回潮清单。后续主线聚焦 `clearRuns` 误清/段纹理稳定治理（先单测 B5a，备选 R-CACHE-1 局部失效）与 CSM-1 正式 A/B 裁决。


### 2026-12-23 13:47 B5a 单变量正式 A/B 定论（`windowValid=true`，四块全负）与 RSCALE-1 合入
- PR #228（RSCALE-1 渲染倍率配置覆盖，默认 2x/220 万逐位不变）已合入 `origin/main = e164cb3`，支持 `maxRenderScale`/`maxRenderPixels` 或 `globalThis.__typoraRenderScaleMax` 真机实验覆盖，默认行为与画质不变。
- B5a（`__typoraEnableRunCacheStable` 段缓存稳定）首次独立单变量正式 A/B（HEAD `e164cb3`，摘要 `.team/work/perf/b5a-ab-report-e164cb3.md`）取得 **`windowValid=true`、全安全正确性门 PASS（canonical 20/20、763/763、flag 证明全过）**：四块峰值 `frameMs` **全部回退**（冷卡组 100.5→103.6ms −3.08%、冷对战 51→53.3ms −4.51%、稳卡组 74.3→77.65ms −4.51%、稳对战 34.8→36.4ms −4.6%，配对比 1.03–1.05），`prepMs`/`collectMs` 反升而 `buildRun` 没省。彻底证实 B5a 签名机制本身负收益（非 B1 连累），**B5a 保持默认 off 不再考虑切默认**。下一步按已冻结契约改走零全量签名的局部失效路线 `R-IMG-1`（仅图片 ready 时按版本号局部重画含图段）与布局线 `HFLUSH-1`（输入回调 hover 同步 flush 延后到 rAF 合并单次 layout），两者错开 `boot.js` 单写串行。CSM-1 正式 A/B 正在干净窗运行中。


### 2026-12-23 13:59 B5a 与 CSM-1 双双正式 A/B 证伪（均 `windowValid=true`）——默认开收敛定型为 B5c + FSM-1
- 在 `e164cb3` 干净窗口连续完成两项历史遗留默认 off 实验的单变量正式裁决，两窗均 **`windowValid=true`、`allCorrectnessAndSafetyPass=true`**（canonical 20/20 逐 bit、763/763、flag/compat 全过），结果均**四块负收益**，永久止损默认开：
  - **B5a**：冷卡组 −3.08%、冷对战 −4.51%、稳卡组 −4.51%、稳对战 −4.6%（配对比 1.03–1.05，`buildRun` 没省而签名成本上升）。
  - **CSM-1**（报告 `.team/work/perf/csm1-ab-report-e164cb3.md`）：冷卡组 −4.1%、冷对战 −7.79%、稳卡组 **−10.49%**、稳对战 **−11.52%**（配对比 1.06–1.13）。分段反差揭示机理：`prepMs` 省 7.8ms（42.4→34.6）但 `collectMs` 暴涨 14.6ms（16.3→30.9）——`cssStyleOfValueMemo` 绕过了按输入引用 O(1) 查询的 `STYLE_CACHE`，在 `collect` 同引用多次查询场景把 O(1) WeakMap 命中退化为每次全键哈希与桶扫描。**这也宣告「运行时值/键缓存」方向经 CCC、CASC-1、B5a、CSM-1 多轮正式单变量验证后整体止损，不再追加补丁**。
- **默认开启性能优化定型为 B5c + FSM-1**（稳对战 32.1ms≤33 与冷对战 46.4ms≤50 已达标；其余默认 off：CCC/B1/B5a/CSM-1，CASC-1 仅显式 `DisableCascadeRuleFastpath=false` 开）。后续性能突破转向**消除重复工作与合并调度 pass 的结构路线**：已开工 R-IMG-1（图片 ready 按版本局部失效段纹理，替代 `onload` 全清重画）与排队 HFLUSH-1（点击后 hover 重评估移出同步输入回调合并至 rAF 单次 layout）。


### 2026-12-23 14:43 R-IMG-1 与 HFLUSH-1 双默认 off 合入主线（`eb90fb9`）
- **R-IMG-1**（PR #229，图片 ready 按版本快照 + `imageNotifyEpoch` 短路局部失效含图段，开关 `__typoraEnableImageAwareRunInvalidation`）与 **HFLUSH-1**（PR #230，点击后 hover 重评估延迟至 rAF 绘制前合并单次 layout，开关 `__typoraEnableDeferHoverFlush`）均经独立 QA PASS（默认/开启/强制关三臂等价，npm 727 / 723 全过、194/194 门绿）合入主线，**均保持默认 off**（默认开仍为经 A/B 验证的 B5c + FSM-1）。两者正依次在干净窗跑正式持锁单变量 A/B 裁决是否切默认。

### 2026-12-23 14:56 R-IMG-1 正式 A/B 裁决：维持默认 off 止损（HFLUSH-1 接棒中）
- R-IMG-1 正式单变量 A/B（`rimg1-eb90fb9-20261223-064304`，HEAD `eb90fb9`，摘要 `.team/work/perf/rimg1-ab-report-eb90fb9.md`）取得 **`windowValid=true`、`allCorrectnessAndSafetyPass=true`**（canonical 20/20、预热 763/763、post 探针单次 `maxDev=12.9%` 通过、负载峰值 9.3%）。
- 峰值 `frameMs`：冷卡组 99→97.7ms（−1.3ms / 1.31%，配对比 0.99）、冷对战 48.9→49.7ms（**+0.8ms / −1.64% 回退**，配对比 1.01）、稳卡组 72.85→70.75ms（−2.1ms / 2.88%，配对比 0.98）、稳对战 34.2→33.95ms（−0.25ms，配对比 1.00）。pre/post hostFactor=1.08，归一化后冷卡组仅省 ~1.2ms，属噪声量级。
- **根因**：基线（off 臂）`scene runCache` 命中率本就高达 95.0%–97.9%，on 臂并未进一步提升命中（95.0%–96.5% / 97.5% / 97.92%）；稳卡组 `drawMs` 总池子只有 8.8ms（`buildRun` 7.6ms），主要耗时仍在 `layoutMs`（50.5ms，其中 `prepMs` 36.25ms）与样式准备。局部失效安全性完全正确（20/20 逐 bit 过），但「含图段被全清误作废」在真实对战中池子极小。
- **裁决**：按「`windowValid=true` 正收益且无冷/对战回退才切默认」铁律，**R-IMG-1 维持默认 off、不提切默认 PR**（开关保留，列入不主动再推默认的止损实验清单）。HFLUSH-1 正式 A/B 已于干净窗接棒启动。

### 2026-12-23 15:07 HFLUSH-1 正式 A/B 裁决：维持默认 off 止损（两个新切口均未获切默认收益）
- HFLUSH-1 正式单变量 A/B（`hflush1-eb90fb9-20261223-065441`，摘要 `.team/work/perf/hflush1-ab-report-eb90fb9.md`）取得 **`windowValid=true`、全安全正确性 PASS（canonical 20/20、763/763、post 探针单次 `maxDev=14.3%` 通过、hostFactor=1.1、max loadAvg 8.79%）**。
- 峰值 `frameMs`：冷卡组 97.5→97.6ms（配对比 1.00）、冷对战 48.6→48.9ms（+0.3ms，配对比 1.01）、稳卡组 72→70.75ms（−1.25ms，配对比 0.99，归一化 65.25→64.12ms 属噪声）、稳对战 34.2→34.2ms（配对比 1.00）。`syncMs` 中位仅 6–11ms，开关只让稳态 `syncMs` 少 0.05–0.15ms，`layoutMs`/`prepMs` 总量未减少。
- **裁决**：HFLUSH-1 维持默认 off（保留开关），与 R-IMG-1 一同列入「正式 A/B 无显著正收益不提切默认」清单。**当前默认开仍严格只有 B5c + FSM-1**。截至本轮，样式/值缓存（CCC/CASC-1/B5a/CSM-1）与两轮局部调度微调（R-IMG-1/HFLUSH-1）均未能在默认基线上再砍下可复现的 ≥5ms 收益；后续聚焦峰值帧内最大单块 **`prepMs`（稳卡组 35.3ms、冷卡组 42.6ms，layoutKind 已全为 delta）为何在 delta 布局里仍花 35ms 做样式准备**，以及重复 `fullCollect` 根因审计。
- **P-ENTRY 契约立项（2026-12-23 15:12）**：基于既有 CDP profile 与最新 A/B 原始 trace（稳卡组 delta 布局 `upserts=318`、prepMs≈35.3ms），锁定 text-batch 入队 `metaOf/styleCompactKeyOf` 与巨型 `dedupeKey`（~3KB 新串每请求重 hash）及 `removeLiveSubtree` 多次全表拷贝。契约 `.team/work/org/P-ENTRY-PREP-FASTPATH-CONTRACT.md` 限定 4 项**严格逐字段等价**减耗（不动 `css.js`/`collect`/`STYLE_CACHE`/级联），回退开关 `__typoraDisableLayoutPrepFastpath`；流程改为「QA PASS → 合并前 PR head 正式 A/B 证正收益 → Chief 合并」。

### 2026-12-23 16:07 P-ENTRY 合并前正式 A/B 止损（未合并进主线）
- PR #231（head `7bee893`，QA PASS，v2 已撤负收益的 styleCompactKeyOf 手拼、仅保留 sid 短键 byKey 查找 + 单遍原地删 live + shallow 免 childPaths 三项）合并前正式 A/B（`pentry-7bee893-20261223-075458`，摘要 `.team/work/perf/pentry-ab-report-7bee893.md`）**`windowValid=true`、全安全正确性 PASS（canonical 20/20、763/763、post 12.3% 单次过）**。
- 实测 `prepMs` 几乎零变化（冷卡组 42.6→43.0ms、稳卡组 34.95→34.9ms），峰值 `frameMs`：冷卡组 97.4→96.8ms（配对比 1.00）、**冷对战 48.9→49.6ms（+0.7ms，配对比 1.03 回退）**、稳卡组 71.3→70.75ms（配对比 1.01）、稳对战 34.1→33.1ms（配对比 1.00）。
- **根因**：Node 微基准里 sid 短键省的 ~1.4ms 只是 Map 键哈希/比较微开销，真实页面里 `metaOf` 的 `cssStyleOf` 值转换与 `styleCompactKeyOf` 序列化对新 innerHTML 节点仍每节点必跑，加上 `entry.key` 保留原长键拼串，端到端收益被吞没。**裁决：关闭 PR #231 不合并、远端/本地分支均删净**，默认开仍只有 **B5c + FSM-1**。「键长/短化优化能降 prepMs」证伪，不再在此层迭代；`prepMs` 剩余真主池是 `layoutStyleOf` 级联计算本身（profile 冷 ~53%/稳 ~49%，约 22/16ms）。

### 2026-12-23 16:31 Style Sharing Cache 实证止损（防回潮）
- 非计时实证探针（`.team/work/probe/style-share-report.md`）在 `eb90fb9` 实测「按有序命中规则序列 + 父共享 computed + 内联样式共享 `_computed` 引用」：冷卡组命中仅 **16.2%**、冷对战 **40.0%**，bypass 逾 40%（稳态窗因探针脚本点 `#quit-battle-btn` 落空未采到，但未影响止损判断）；且建键本身仍需跑 `candidateRules`/`matches`，命中的只是跳过后段 applyEntries 展开。虽然深冻结共享 `_computed` 对象全程 0 写入异常、布局 boxesHash 15/15 全等（证明对象引用共享本身安全可行），**命中率与净收益池不值正式立项**。
- 裁决：与运行期 Auto-Prefab 原型缓存一并**列入止损防回潮清单**，不再做运行期跨节点/原型 `_computed` 内容共享实验，也不为此写正式开关跑 QA+A/B。

### 2026-12-23 16:42 R-COL-1 合并前 A/B 止损（PR #232 未合并关闭）——正式终结样式键/微分配空转
- PR #232（head `13dbd615`，QA PASS，`scene.js` preStyle 透传 + 局部去重 + 角点/boxOf/order 等价削减）合并前正式 A/B（`rcol1-13dbd61-20261223-083035`，摘要 `.team/work/perf/rcol1-ab-report-13dbd615.md`）**`windowValid=true`、全安全正确性 PASS**（pre 2.6%、post 13.8%、hostFactor 1.07）。
- 峰值：冷卡组 95.5→95.1ms（配对比 1.01）、冷对战 47.4→48.4ms（+1.0ms，配对比 1.01）、稳卡组 68.5→69.15ms（+0.65ms，配对比 1.00）、稳对战 33.6→33.55ms（1.00）；`collectMs` 16.3→16.1 / 11.9→12.25ms 基本未动。父层透传省的只是缓存命中后的查询，不是重算本身。
- **裁决**：关闭 PR #232 不合并、远端/本地分支均删净。**当前默认开仍严格为 B5c + FSM-1（origin/main = `eb90fb9`）**。
- **防回潮总结（第 8 次连续证伪）**：CCC / CASC-1 / B5a / CSM-1 / R-IMG-1 / HFLUSH-1 / P-ENTRY / R-COL-1 八个缓存或等价微优化，加 Auto-Prefab 与 Style Sharing 两个跨节点共享探针，均未在 Clash 峰值帧证明正收益。原因已明：基线引用缓存命中率已极高，Clash `innerHTML` 重建的新节点首次级联与光栅化是主要本质工作量，局部对象/数组/键分配削减只动到皮毛。**不再批准无新数量级 trace 证据的样式键、WeakMap 键长、collect 局部透传、跨节点原型/共享缓存类优化提案**。主线重心切回用户愿景高确定性产出：消除 DOM 游戏移植渲染/DOM API bug（巡检→switch-lab 有牙用例→修复→QA→转正）与收口 #210/#206 遗留项。

### 2026-12-23 17:28 DOM 兼容与判定集闭环首批落地：#210 转正（判定集 195/next=211），#206/#211/#212 在流水线
- **#210 `scrollheight-padding-bottom` 正式转正合并**（PR #233 → squash `origin/main = ec6b4ee0d08573153f0584823f4373181350fc66`）：独立 QA 核 golden 官方原版 Chrome 现采语义一致、case.js 删 `scrollTop` 置底改顶态只读断言（旧公式 562 必败）、`npm test` 731/731、runtime/conformance 195/195（inkMassMax=0.15 不动）。`cases.json` 现为 **195 例 / next=211**（`#206` 仍为预留未登记，#211/#212 号亦已预留）。
- **真实 DOM 兼容修复 PR #234 在 QA**：`createElement('img')`/`UINode('img')` 补 `complete/naturalWidth/naturalHeight/currentSrc` 读回与异步 `load/error` 事件（解决图片已画出但 DOM 读回全假、`onload` 不达的移植阻断点），作者 `npm test` 736/736、原封 #206 复制件三格全绿且与原版像素差 0。
- **新坑纪律（入库二进制串行规则）**：修改 `layout-kernel` Rust 的 PR 会重编并改动二进制 `layout-kernel/dist/layout_kernel.wasm`——**任何时刻在途未合并的「改 `layout_kernel.wasm`」PR 只允许 1 个**，下一个 Rust 布局修复 PR 必须等前一个 wasm PR 合并进主线后再从新 `origin/main` 切分支，避免二进制 blob 合并冲突（纯 JS/compat/conformance PR 不受此限，可并行）。同理 `cases.json` 在途未合并 PR 最多 1 个。
- **#206 DOM 图片读回修复合入主线**（PR #234 → squash `origin/main = b579ec284d98f50ae9cb16d8db614696286ab0ff`）：`UINode('img')` 补 `complete/naturalWidth/naturalHeight/currentSrc` 与异步 `load/error` 分发（同 tick 后赋 `onload` 必达、URL Promise 去重、`loadSeq` 防竞态、WeakMap O(1) 状态）。QA 在与 `ec6b4ee` 的合并树上实测 `npm test` 736/736、`runtime-layout`/`conformance` **195/195**，独立 `#206` 复现三格全绿且与原版像素差 0。`cases.json` 仍为 195/next=211，其用例补登转正单独走单飞用例 PR。
- **Grid #212 行向 Auto 水填充收缩合入主线**（PR #237 → squash `origin/main = 7e87b1598a6a31702c7b9f3126cae236caa58a54`）：先用 Chrome 夹具实测出真实规则（base 下限向 max-content 上限等增量水填充、小上限饱和重分，非按比例）后改 `flex.rs` 同目录 `grid.rs` 并重建入库 wasm（726,406 B，sha256 `cf18f87353a29954fe727591c3c484e9b840c49bfb0ec3c6776f39e86d974668`）。QA 亲跑 `cargo build` 验产物与入库 wasm **逐字节一致**，合并树 `npm test` 738/738、runtime/conformance 195/195，原 `#212` pending 页在合并树三格由红转绿（`218/218`、mapsY `402` 与原生逐值一致）。
- **#206 `img-readback-surface` 用例正式补登转正合入主线**（PR #238 → squash `origin/main = f155dc49392097b77b8016faad42e2b41eaa8c2b`）：`number=206` 升序插于 205 与 207 之间，`next` 保持 211 不回退，判定集 **196 例 / next=211**（官方原版 Chrome golden 经 QA 重采语义一致、合并树双门 196/196）。
- **#212 `grid-row-auto-shrink` 用例正式转正合入主线**（PR #239 → squash `origin/main = 9a84f802ccd19b8618d1c35b6a5aa7b71e7c4992`）：case.js/index/style R100 零改迁入，`cases.json` 末尾升序追加 `number=212`，`next` 升至 **213**（预留 `#211` 号未登记），判定集升至 **197 例 / next=213**；官方 Chrome golden 重采语义一致，QA 合并树全量 runtime/conformance **197/197**（`npm test` 738/738）。
- **PM-HUD-1（#211）flex 非 stretch 交叉宽 `fit-content` 修复合入主线**（PR #240 → squash `origin/main = 15bdd94653a4e759a428f25bf4ca45f11edd8b85`）：`flex.rs` 列向窄条件非 stretch 分支取 `min(max-content, max(min-content, avail))`（守 min/max-width、显式 width 不侵吞），入库 wasm 更新至 727,697 B / sha256 `c635840896a7c45d75e306b537ba82ba32dc871d6d9738a7d9a59f1cea15f0ad`（QA 亲跑 `cargo build` 验逐字节一致、`cargo test` 全过、合并树 `npm` 740/740 与 runtime/conformance **197/197**）。真打砖块 390 无尽 HUD 与原版坐标差 ≤0.01px，PM-HUD-1 复现页三格由红转绿且 Grid `#212` 交叉回归无回退。其 `#211` 用例转正 PR 已合并（PR #241 squash），最终 `T_rel = 5c144803f71d40d9324267fdca10956d28f18a6d`（合并 tree `54988517…` 与 QA 全量 198/198 实测树恒等），判定集终态 **198 例 / next=213**。

- **微信工程列表防污染规则（2026-12-23 清理后立规）**：微信开发者工具 `project_import` / `open_project_window` 会把临时构建目录自动登记进「项目列表」。以后微信线验证禁止为每次临时版本新建目录并导入列表而不清理：优先复用一个固定的仓外验证工程目录覆盖构建后刷新；若临时新开目录，任务收尾必须在关闭窗口后用官方 `project_remove` 移除对应列表项（需用户在 IDE 确认时明确提示用户）。`C:\Users\ScottMeyers\WeChatProjects\minigame-1` 为正式工程永不清理。2026-12-23 已将列表从 9 项清回仅剩 `minigame-1` 1 项并清除 50 个临时构建目录。

## 2026-12-23 19:11 用户点名正式发布完成（Pages、gitlink、switch-lab、minigame-1 全链路）
- **switch-lab 数据同步**：Fzcpp/switch-lab PR #10（`refresh/198-5c14480`，官方原版 Chrome reference 198/198 + runtime 198/198 + 默认 conformance 198/198 产出收集），由 Chief squash 合并至 switch-lab `main` = `e76f68dee31849b86ff9f0815a9639a3186d6c13`（`data/report.json` 198 例全 `pass`）。
- **根仓 gitlink bump 与 Pages 上线**：Fzcpp/lowpoly-game 根 PR #32（`release/typora-20261223`）只把 `typora` gitlink `57d5baf → 5c14480`、`games/switch-lab` gitlink `9f29caf → e76f68d`（其余 9 个游戏子模块零改动；根目录原本地主工作树始终未动）。CI `build` check success 后由 Chief squash 合并，根仓 `main = 9baa96a649e40b20bfb756f9808fd6693a92d12e`（远端临时分支删除）。
- **Pages 部署与线上冒烟全通过**：`Deploy game hub` run `51317860508`（<https://github.com/Fzcpp/lowpoly-game/actions/runs/51317860508>）`success`。线上首页 200；switch-lab 页 <https://fzcpp.github.io/lowpoly-game/games/switch-lab/>（含 `/index.html`）200；线上 `games/switch-lab/data/report.json` 实测 **198 例 / 198 pass**。线上 `typora-runtime.js`（`44c6c613…`）与 `typora-compat.js`（`7d8f74ed…`）SHA-256 与本地发布构建逐字节一致，确认线上跑的就是本次新引擎。
- **`minigame-1` 本地工程同步（用户点名）**：已同步至 `T_rel`（9/9 款新鲜构建 0 跳过、修复合集误读滞后 site 旧 wasm 问题改用 dist 内核 Brotli11 重压并核解压哈希；186 生成文件换 7 个、4 个自定义配置文件哈希不变；**RSCALE-1 固定默认 2x / 220 万像素预算不变**）。备份在 `typo-wt-wx/out/minigame-1-backup-rel20261223`（190 文件）。模拟器（非真机）跑通大厅→皇战标题→卡组→对战且错误过滤全空；**未做微信平台 upload/提审/发布**，真机验证待用户亲自在微信里预览执行。


- **2026-12-23 SCROLL-PAINT-1（纯滚动偏移 paint 标脏，PR #246 squash 合入 `84a212b`）**：`scrollTop`/`scrollLeft` 纯偏移 setter 默认改 `markDirty('paint')`（保留运行时 `globalThis.__typoraScrollDirtyLayoutLegacy=true` 可切回旧 layout 标脏供回退/A-B，另保留 setter 前置 `flushLayout()` 钳位）。独立 QA 正确性 PASS（同帧改内容+滚动两顺序不掩盖、settled 像素一致）。干净持锁 A/B（两臂对称 40 步各 40 paint，layout 40→0）：plain frameMed 1.50→1.05ms（配对比 0.714）、sticky 1.60→1.10ms（配对比 0.706），胜率均 100%，idle 不回退、像素 diffPixels=0，故合并默认开。

- **2026-12-23 启动期 prewarm 路线止损与 Live Self-Warm 否决记录**：Live Self-Warm（加载幕内用真实 DOM 自采样预热）正式 `windowValid=true` A/B（n=16）负收益：揭幕多耗中位 +54.65ms，撤幕后滚动 dtP95 慢 3.5%、长步 14 vs 0，且与关预热臂存在 16/16 对恒定 26,160 像素确定性像素差。PR #248 关闭未合并。连同旧 manifest 预热（跨机字体/视口不匹配与真机请求报错）一起列入止损防回潮：**不再做启动期加载预热水层（manifest prewarm 与 Live Self-Warm 均不采用），只保留运行期按需测量/字形缓存与经 A/B 正收益验证的默认开优化（B5c + FSM-1 + SCROLL-PAINT-1）**。纯删 prewarm 层与残留默认 off 死实验的清理走独立清理 PR。

- **2026-12-24 PR #249 合入后主线清理定型（`c335c73`）**：加载期 prewarm 层（`src/page/prewarm.js` 及全部 `warm-manifest` 静态清单/生成器/打包参数）从主线**彻底删除**，web 与微信启动均零 `warm-manifest` 网络请求（真机 `invalid url` 根因代码根除）；6 组已证伪默认 off 实验（CCC、CASC-1、B5a、CSM-1、R-IMG-1、HFLUSH-1）残留分支代码在主仓清零（PR #247/#249）。当前默认开性能底座严格为 **B5c + FSM-1 + SCROLL-PAINT-1**（RSCALE-1 仍固定默认 2x/220 万像素预算），其余未用旧实验门控已删或按原状默认关保留安全开关。本轮改动尚未同步 Pages / 根 gitlink / `minigame-1`。

- **2026-12-24 用户点名发布上线（T_rel = `03776d2`）**：switch-lab 同步至 199/199（`3dbab47`），根仓 `main = 690dfce9a0873f122454304f1eec191d8d5d3e8a`（PR #33 只 bump `typora`→`03776d2` 与 `games/switch-lab`→`3dbab47` 两条 gitlink）与 Pages 已上线，线上引擎 JS sha256 与本地构建一致、`report.json` 199/199。本地 `minigame-1` 已同步至同一 `T_rel`（`.br` 由 `dist` 728,030B 新内核重压、4 自定义文件哈希不变、RSCALE-1 固定 2x、项目列表 count=1，模拟器零 `warm-manifest` 报错；未做微信上传）。真机由用户自行安排预览验证。

- **2026-12-24 01:26 子仓收尾与基线定版（origin/main = abaec55caf0475eea5c27f81e36a884a06b8f11b，判定集 200 例 / next=215，npm 631/631）**：继 T_rel=03776d2 发布上线后，两笔纯内部收尾经独立 QA PASS 由 Chief squash 合入子仓 main（**不自动同步线上 Pages / 根 gitlink / minigame-1**）：① PR #252 squash ec200e9 彻底删除 PREBAKE-1 B1 预烘样式键表/加载器/工具死代码（13 文件 +13/-2372，--prebake CLI 参数保留为兼容 no-op，package.json 零 diff），连同此前 PR #249 删除的启动 prewarm 层/manifest 路线与 6 组证伪默认 off 实验，至此 prewarm、warm-manifest、prebake B1 与废弃实验代码在子仓主线全部清零；② PR #253 squash abaec55 将 Flippy #mode-bar 用例 flippy-mode-bar-width 正式转正（number=214 末尾追加，next=215，cases.json 达 200 例，官方 Chrome golden，实测 paint=0/blob=0/box 0/11）。Fzcpp/typora 开放 PR=0、远端仅 main。当前线上 Pages 与本地 minigame-1 仍停在发布版 T_rel=03776d2，与子仓 main 的运行时行为差异仅为默认 off 死代码已删，后续再同步须用户点名。工具纪律补充：跑 runtime-layout 必须使用绝对 --emit-dir（或 cwd 设为被测工作树根），防止相对路径写到调用方目录而旧表掩盖新例缺表。

- **2026-12-24 PR #254 backdrop-filter 边缘采样修复合入子仓主线（squash `0425afe`，`baae1cc`）**：Chrome/Skia backdrop blur 输入裁剪到元素世界边框盒并按 kClamp-to-edge 处理边界；旧实现模糊全屏快照只在画布边缘 clamp，导致框外颜色渗入玻璃右缘（#153/#155 同族残差，右缘内侧 7px 带）。修复在原有半分辨率三档盒式乒乓 blur 的采样端把 UV 逐次 clamp 到元素世界边框盒对应半分辨率 texel 中心区间（`u_uvClamp`），box-shadow 共享 `shadowBlurPass` 显式传 `(0,0,1,1)` 不变；默认开启，回退开关 **`globalThis.__typoraDisableBackdropEdgeClamp = true`**（或旧开关 `__typoraDisableBackdropRectUv=true`）切回旧全屏模糊路径。QA 独立验收合并树 `npm test` 635/635、conformance 200/200，`#153 backdrop-filter-combo` 与 `#155 nested-layer-composite` 均达 `paint=0/blob=0` 像素级一致，回退臂实证恢复失败。注意取舍：该模式按元素各自模糊链计算（绕过共享整屏 blur 缓存），同帧大量 backdrop 元素的绘制成本列为后续性能观察项；未做计时声明。当前仅合入子仓 `main`，线上 Pages / `minigame-1` 仍停 `T_rel=03776d2`（未自动同步）。

- **2026-12-24 子仓主线连续合入两笔 DOM 兼容/视觉正确性修复（仅子仓 `main`，未同步线上）**：① PR #256（squash `070906f`）compat 鼠标/点击/wheel/`elementFromPoint` 命中统一到变换后视觉客户区坐标系（`hitTestVisual`）：修前 `containsPoint` 对无自身 transform 节点兜底匹配未变换 `node.layout` 产生“幽灵命中盒”（祖先 `translateX(-50%)` 时后代预变换坐标偏移），叠加定位相位抢走核心按钮点击；现布局兜底仅限自身有 transform（保留 hover 防自激），`node.layout` 保持规范预变换坐标不变。② PR #258（squash `10f21be`）`src/page/svg-markup.js` 根 `<svg>` 开标签改按引号安全完整属性记号解析（杜绝 `\bwidth` 误伤 `stroke-width`、防引号内 `>` 截断），表现属性按「自身属性 > 内联 style > computed 非空 > 父级继承回退」处理（`opacity` 组透明度与根像素宽高不下传），Boxhead 全部 SVG 图标恢复正确描边颜色。两 PR 均独立 QA PASS 后由 Chief squash 合并。

- **2026-12-24 #217 text-indent 固有宽修复合入子仓主线（PR #259，squash `ff4ee42`）**：`layout-kernel/src/layout/intrinsic.rs` 的 min-content 与 max-content/fit-content 固有宽补计首行 `text-indent`（正 px/em/rem 计入一次，百分比与 `hanging` 固有宽贡献为 0、`each-line` 计入、负值结果钳制 ≥0，显式 `width` 固定盒不受影响、`indent=0` 走原式），消除 flex 列收缩宽标题因首行内缩装不下字而多折一行。入库 `layout_kernel.wasm` 更新为 732,201 B / sha256 `65d5e0b0a5ba17f4558af001181926c09868dc1f34d90f7771204a07914709aa`（QA 亲跑 cargo release 验逐字节一致）。QA 合并树 `npm test` 650/650、conformance 200/200，Boxhead `#res-title` 与原版宽差 0.003px 恢复单行。仅合子仓 `main`，未自动同步线上/`minigame-1`。

- **2026-12-24 判定集扩容至 202 例（PR #260，squash `6065212`）**：`#153 backdrop-filter-combo` 与 `#155 nested-layer-composite`（玻璃 backdrop 右缘残差修复验证夹具）正式由 `conformance/pending/` R100 转正，`cases.json` 按 number 升序插入 153/155、`next` 保持 **215**（`cases.length=202`）。独立 QA 在包含新 wasm（`ff4ee42`）的合并树上实测 `npm test` 650/650、全量 `runtime` 与 `conformance` **202/202 PASS**（#153/#155 均 `paint=0/blob=0/盒 0`），两份官方 Chrome golden 重采语义一致。当前 `cases.json` 单飞槽已释放，留待 `#215–#218` 修复与夹具全部合入后统一单飞转正。仅合子仓 `main`，未同步线上/`minigame-1`。

- **2026-12-24 flex 主轴 row-reverse 与溢出居中规则修复（PR #263，squash `7ca18be`）**：`flex.rs` 引入 `main_axis_reverse = direction_reverse ^ (row_axis && rtl)`，在镜像位置按物理尾边距（`row` 取 margin-right、`column` 取 margin-bottom）落位，子游标仍按逻辑流单调累加，修复 `flex-direction:row-reverse`（及 `column-reverse`/`direction:rtl` 交互）不反向问题；`justify-content: center`（及显式 `unsafe center`）在主轴溢出时不再把剩余空间 `rest` 钳为非负，允许对称负偏移溢出（`safe center` 仍回退起点），对齐 CSS Box Alignment 与 Chrome 行为。入库 `layout_kernel.wasm` 更新为 **732,544 B / sha256 `4383a7f16d0bad3a337ffe1dfbea3df3be3bcc056914db0c0b9e3ef2d8a7d786`**。QA 合并树 `npm test` 655/655、conformance 202/202，双引擎 10 格矩阵 20/20 子盒 maxDiff=0.0px。当前子仓 `origin/main` 判定集 **202 例 / next=215**，仅合子仓 `main` 未同步线上。

- **2026-12-24 #215 原生 `<input>` 行为、固有尺寸与原生外观修复合入子仓主线（PR #261，squash `bf01239`）**：① compat 补 `UINode` `value`/`min`/`max`/`step`/`defaultChecked` IDL 与 `.click()`，原生 checkbox click 在监听器前翻转 `checked`、`preventDefault` 回滚且不发 `change`、未取消按序发 `input`/`change`，range 支持轨道比例设值与 Arrow 键默认步进（WeakSet 去重保证真实物理按键只步进一次）；② `uaStyleFor` 补 UA 默认尺寸（checkbox 13×13、range 129×16），`src/layout/rust-backend.js` 的 `nativeInputIntrinsicSizing` 在宽高双 `auto` 时提供内容盒固有尺寸（单轴显式时不挂 `intrinsicSize` 防比例反推），使生产与 `runtime-layout` 采样判定两路几何一致；③ `src/page/range.js` 新增原生外观纯函数为唯一事实源，生产 `scene.js` 与采样 emit 共用同一 `nativeControl` 投影（经 `src/render-golden.js` 用现有 `renderer.draw` 原语绘制，不改 `renderer.js`），画出原生 range 轨道/进度/圆钮与 checkbox 方框/蓝底白勾并支持 `accentColor` 参数，勾选状态随 `checked` 变化即时重绘。QA 终审合并树 `npm test` 666/666、全量 202/202，`#215` 临时登记门 `paint=0/blob=0/rects=0` 且真页点击勾选像素可翻转可还原。已知 P2 待办：compat 编译器 `IGNORED` 集仍丢弃 `appearance`/`accent-color` 字符串导致外部 CSS 自定义 `accent-color` 暂未进级联（后续小单评估放行）。仅合子仓 `main`，未自动同步线上/`minigame-1`。


- **2026-12-24 06:34 本阶段收口定版（子仓 origin/main = e01c99eeaa8e0c87b991f6692f4dfc07610c78c4，判定集 206 例 / next=219，npm test 673/673）**：PR #264（F8/F7，squash 55fb674）与 PR #265（#215–#218 四组转正，squash e01c99e）均经独立 QA PASS 合入。PR #264：contentExtent 在内层 overflow 为 auto/scroll/overlay/hidden 处止步只计容器自身 border-box 底（起点自身不剪、visible 路径不变，回退开关 __typoraDisableContentExtentPrune）；getComputedStyle 门面层把 6 个盒尺寸属性的 vh/vw/vmin/vmax/em/rem 与纯长度 calc 折成 px 字符串（% 与关键字保持原串、不改写内部 _computed，回退开关 __typoraDisableComputedLengthPx）。PR #265：input-native-default-behavior（#215）、abs-left50-margin-auto-coord（#216）、fit-content-text-indent（#217）、svg-stroke-width-attr（#218）R100 转正末尾升序追加，cases.json 202→206、next 215→219。当前 Fzcpp/typora 开放 PR=0、远端仅 main。
  线上发布边界不变：线上 Pages 与本地 minigame-1 仍为上次用户点名的 T_rel = 03776d2（cases.json 199/next=214）。子仓 main 领先线上的运行时正确性修复为 PR #254（backdrop 右缘）、PR #256（变换子树命中）、PR #258（SVG 描边）、PR #259（text-indent 固有宽）、PR #263（flex row-reverse/溢出居中）、PR #261（原生 input 行为/外观/固有尺寸）与 PR #264（scrollHeight 剪枝/读回 px），另加 B1 默认 off 死代码删除与判定集扩容；是否再次同步上线/同步 minigame-1 等用户点名后执行。

- **2026-12-24 08:25 第二轮四项正确性修复收口（子仓 origin/main = 4e6b026b6bac3ce1374120da966b141ae9d39d97，判定集 206/next=219，npm 701/701，wasm 733,837B / sha256 e48bd5195ca1a31b146794ff200b391d8853357b78d31ad5290b9d7598a6b29e）**：① PR #266 flex 交叉轴在 stretch/fit-content/自然三分支后统一按 min/max cross-size 钳制（stretch 截断贴 cross-start、margin:auto 先不拉伸再钳制分剩余空间）；② PR #267 原生 range 未填充轨道色跟随 accent 相对亮度（Chrome 阈值标定）或显式 color-scheme/深底色回退；③ PR #268 纯滚动帧对偏移变化的最外层滚动容器做局部子树原位替换重收（只收 viewport+CULL_MARGIN，界外仍裁剪，回退开关 __typoraDisableScrollViewportRecollect=true），解决裁出缓存的新入视口项漏画且纯滚动 layout 次数仍为 0（SCROLL-PAINT-1 保留）；④ PR #269 accent-color 从 IGNORED 放行并在 var() 解析后规范成 rgb 串写 style.accentColor（range.js 精确 accent 分支随之生效），margin/padding/inset 简写在运行时级联对样式表与内联统一展开四长手（含 auto 与级联顺序/important，回退不涉及 UA 默认路径）。四单均独立 QA PASS 后 squash 合并；当前开放 PR=0、远端仅 main。**线上 Pages 与 minigame-1 仍为 T_rel=03776d2 未自动同步**，子仓 main 累计领先线上 11 个运行时修复 PR（#254/#256/#258/#259/#261/#263/#264/#266/#267/#268/#269），后续再同步须用户点名。


- **2026-12-24 09:36 第三轮 DOM 读回与控件边距收口（子仓 origin/main = fff015e1b0d743278fe228bfd11cc56357f46bbf，判定集 206/next=219，npm 713/713）**：PR #270（squash b721dcf）根元素 clientWidth/clientHeight 返回实时 mediaViewportOf 视口（回退开关 __typoraDisableRootClientViewportFix=true），min/max 未声明 computed 初值门面补 Chrome 值（不写 _computed）；PR #271（squash fff015e）UA checkbox/radio 补 margin 四长手送入内核使 grid 行高含 UA 边距（开关 __typoraDisableUaInputMarginLonghand=true 回退，作者 CSS margin 简写正常覆盖），shim.js getComputedStyle 门面优先返回 _animatedStyle 动画值（开关 __typoraDisableAnimatedComputedOverlay=true 回退，不写 _computed）。当前子仓开放 PR=0、远端仅 main、npm 713、全量 206/206。**线上 Pages 与 minigame-1 仍为 T_rel=03776d2（199/next=214）未自动同步**，子仓 main 累计领先线上 13 个运行时修复 PR，再同步须用户点名。
