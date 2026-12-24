# 开发期 Editor 烘焙（Prebake / Asset Cooking）路线权威文档

> 立项：2026-12-23，用户定方向并授权推进——「接入 Typora 后、打包之前，跑引擎自己的 Editor 烘焙方法产出数据进包，Editor 脚本不进包」。总组长（Chief）亲自挂帅负责推进与验收，目标做到可验证的完美。
> 关联：与 `docs/ARCHITECTURE-AND-VISION.md` 的 Phase 3（预构建前移）一体构成冷热态感知性能路线；与运行时样式快照复用互补，不替代正确性回退。

## 1. 目标与「做到完美」的可量化定义

开发期把「能在构建时静态确定的计算」做完并序列化成紧凑数据文件随包发布；运行时只做轻量读表/查表，未命中或环境不符时自动回退运行时正常计算。

做到「完美」必须同时满足以下硬门（任一不过不宣布成功）：

| 维度 | 完美验收硬门 |
|---|---|
| 正确性零退化 | 查表命中结果与运行时原函数逐字节一致（样式键/度量 meta/规则输出 deepStrictEqual 且字符串 `===`）；未命中/环境不符自动回退且结果与基线一致；判定集全绿（inkMassMax=0.15 不放宽）、runtime 192/192、golden 零 diff、硬计数 `213/201/361/421` 与预算口径不动 |
| 零错用旧表 | 表带 `schema` + 引擎构建哈希/`ACTIVE_RULES` 摘要 + 字体版本/关键环境维（视口/DPR/rootFont 相关条目按维隔离）校验；版本或环境不符自动整表/分区拒用，不跨代误命中 |
| Editor 零进包 | 打包产物静态扫描证明 0 字节包含烘焙器脚本、Playwright/CDP 驱动、Node 专用模块（`fs`/`child_process`/`os` 等开发期专用引用）或仅 Editor 使用的依赖；产物构建包只含「数据文件 + 轻量只读查表加载器」 |
| 不改游戏源码 | 烘焙器对打包后的游戏构建产物运行采集（或经打包器标准钩子注入），`games/*` 源码保持只读；游戏仓内只按规则改 `lowpoly.json` 标记（如需） |
| 包体积受控 | Web 单款烘焙数据压缩后预算先以 **≤2MB（gzip）/款** 为上限线（PREBAKE-0 实测后按数据分布冻结更精确上限）；微信小游戏包受主包 4MB/分包约束，烘焙数据优先放分包或远端资源/CDN（按微信构建方案确定），严禁撑爆主包硬限；超限构建期直接报错拒绝出包 |
| 运行内存受控 | 运行时烘焙表驻留内存设硬顶（建议首期限 ≤16MiB/款，LRU/只读共享结构），统计接口可观测条目数与字节估算 |
| 预热提速可测 | 持锁正式计时对比：原运行期预热耗时（当前实测约 3.2–4.7s/5000ms 预算）显著下降，目标核心静态预烘部分装载 **≤500ms 级**（具体阈值 PREBAKE-0 后冻结），763/763 覆盖或等效覆盖与 TemplateCache 命中率不降、`budgetExceeded=false` |
| 切屏收益可测 | 持锁 A/B 证明 `prepMs` 中规范化/拼键税显著下降，冷首切与稳态峰值均不回退（目标直接砍掉运行期 `styleCompactKeyOf`/`metaOf` 规范化大头 ~15–22ms 的可命中部分） |
| 跨平台兼容 | 同一份烘焙产物与加载器在 Web 与微信小游戏（无 DOM / JSVM）均可工作；加载器只用 `ArrayBuffer`/TypedArray/基础 JSON 解析与平台无关 API，禁浏览器专有 DOM 接口 |

## 2. 标准流水线（Editor → 进包 → 运行期）

```
打包前（开发机 / CI，Node + 无头浏览器）
  tools/prebake/run-prebake.mjs（Editor 脚本，不进包）
    1. 构建/加载游戏打包产物（不改 games 源码）
    2. 启动 Typora 采集器遍历 warm-manifest 页面状态/变体与样式规则
    3. 调用引擎同一版本原函数生成候选结果，并做双向等价自校验
    4. 序列化为紧凑二进制/字典编码数据文件 + manifest 元数据（含 schema/源码哈希/版本/尺寸统计）
    5. 体积门与一致性门校验（超预算/不等价即构建失败）
  -> 数据文件写入引擎打包资源目录（如 warm-manifest 同级产物）

进包（Web 包 / 微信小游戏包）
  只含：prebake 数据文件 + runtime/prebake-table.js（轻量只读加载器）
  不含：tools/prebake/**、浏览器驱动、Node API、离线统计脚本

运行期（Web / wx）
  启动时异步/同步轻量装载预烘表（惰性加载/空闲期装载可选）
  -> 命中且版本/环境匹配：直接返回预烘 key/meta/索引（零 JSON.stringify 拼键）
  -> 未命中/过期/环境变化：走原运行时计算路径并（可选）按现有小缓存补记
```

## 3. 进包与不进包边界（白名单）

进包（允许）：
- 烘焙数据文件（`.bin` 或紧凑编码 `.json`，带版本/哈希头）；
- 运行时只读查表模块（纯 JS、无 Node 依赖、无 DOM 依赖、可随 esbuild 打进 runtime 或 compat 包）。

不进包（严禁出现在最终运行产物中）：
- `tools/prebake/` 下所有脚本、采集页面脚本、CDP/Playwright 客户端代码；
- `esbuild`、Node 内置模块（`node:fs`、`node:path`、`node:child_process` 等）；
- 构建期中间文件（未压缩原始 profile、全量候选日志、离线 fuzz 语料）。

## 4. 烘焙对象优先级（由易到难、收益由直接到深远）

### B1（第一优先，MVP）：静态样式键与文本度量 meta 预烘表
- 目标痛点：profile 实测 `text-batch.request` 的 `metaOf` 规范化（`cssStyleOf` + `fontSignatureOf` + `styleCompactKeyOf`）占 prep 35–40%（约 22ms/峰值帧），而 TextBatch 度量本身 `preloadHits` 100%——钱花在「造查询键」而非「算度量」。
- 关键设计选择（PREBAKE-0 论证后冻结）：
  - 方式 A（键值表）：把预烘算好的 `styleKey`/`fontKey`/`fontStylePrefix` 按「未压缩 compact 样式的快速指纹或 styleRef/模板样式 id」索引；运行期避免先算出长 `styleKey` 才能查表（否则没省拼键钱）。须设计 **O(1) 轻量入口键**（如模板样式 id、`styleRef`、或原始紧凑字段数值哈希）→ 预烘 `styleKey`/`fontKey`/`meta` 记录。
  - 方式 B（模板条目映射）：借现有 `warm-manifest` entry / 模板样式 ref，运行期识别「该 compact 样式来自已知模板样式 id」后直接映射到预烘 meta。
- 字体晚到隔离：`fontSignatureOf` 与字体代次/`metricsRev` 相关，预烘表必须带字体代次维，字体 `loadingdone` 或 `metricsRev` 变化时相关分区自动失效并回退原计算（遵守 P0④ 字体代次契约）。

### B2：CSS 规则解析与选择器预编译产物
- 开发期完成 CSS 规则解析、选择器 tokenize/复杂选择器分段（与运行时 `tokenizeComplex`/`splitSelectorList` 同产物）和 tag/class/id 桶索引；运行时直接反序列化索引结构，减少启动解析与匹配准备成本，并供 `resolveComputedStyle` 快速路径消费。
- 动态 `<style>` 增删仍走运行时增量追加规则路径，预烘表只作基线静态样式表底座。

### B3：模板静态装载加速（缩短 3–5 秒运行期预热）
- 在 B1 稳定后评估：将 `warm-manifest` 中模板预热的静态准备步骤（如预分桶、样式/文本 intern 静态字典、预序列化模板条目缓冲）直接烘焙成内核可消费的紧凑缓冲，减少逐模板 JS 构造与对象分配时间。
- 红线：不 dump 含实例 NodeId 指针的 wasm 原始线性内存快照（防跨树/跨视口指针错位）；跨 NodeId 可序列化格式须以 `viewport_gen`/NodeId 解耦为前提，若需改 Rust/wasm 必须另立单重建核哈希。

### B4（【预研完成·裁决不立项实施】innerHTML 骨架模板克隆与动态槽位填充——2026-12-23 实测否决记录）

> **裁决结论（以实测为准）**：正确性机制成立，但作为性能优化不值得合入，B4 骨架模板缓存正式关闭、不进 PREBAKE-1。依据报告 `.team/work/prebake/innerhtml-skeleton-preflight.md`（经机器汇总并硬断言加总闭合（`breakdownSumEqualsTotal=true`）的 **142,400 次**针对原 `parseFragment` 的 `deepStrictEqual`（6 个互斥项精确加总：40,000 + 40,000 + 2,400 + 20,000 + 20,000 + 20,000 = 142,400；已作废早期把父集项与子项并列重复相加的笔误）与 **300,000 次**属性扫描 `deepStrictEqual` 全部 **0 失配**）：
> 1. 原 `parseFragment` 本身很快：306 元素整片 19.8KB 解析建树仅 **3.04ms**；游戏真实「每按钮单独 innerHTML」30 次调用合计解析仅 **~1.62ms**（占峰值帧 ~1.3%）。此前估「innerHTML 解析占 syncMs 大头 8–10ms」不成立。
> 2. 经独立 verifier 两轮 PASS 复核的最终数据（报告全部数字由 JSON 自动生成）：骨架缓存走真实 `UINode` setter 加速比仅 **0.99–1.04×**（基本持平）——瓶颈在 `UINode` 构造（Style 代理/ClassList/Set/Map）与属性写入的全局选择器缓存失效/脏标记副作用，不在字符串扫描。
> 3. 即便绕过 setter 直写内部字段，骨架+直写为 2.98–4.09×，而**无骨架无键单趟直写**在 5/5 样本为 **3.24–4.91×** 且比骨架直写快 8.27%–16.8%；真实「30 次每按钮 innerHTML」形态裸解析口径仅省 **~1.40ms**（单片段 311 节点约 3.00ms，对 135.6ms 峰值约 1.0%–2.2%，实际因 innerHTML 事务已有 suspend 收益会更小）——不值得为这 ~1% 收益维护骨架键/字典与解析风险。接入必修的 `dirty.style` 字段差异与 `noteInlineCssVarUsage`/选择器缓存一致性清单已留档于 preflight 报告（若未来仅做单趟直建可另行评估，B4 骨架路线关闭）。
> 4. 有价值副发现：切屏 `syncMs`（~10–13ms）的大头在 `createElement`/`classList`/`dataset`/`setAttribute`/`addEventListener` 等外层 DOM 组装与样式/选择器失效标记，不在 `parseFragment`；若未来治理 `syncMs`，应 profile 外层 DOM 写入失效开销而非 innerHTML 解析。

以下为原提案存档（已被上述实测结论取代）：
- 用户思路：目标是「无缝移植游戏」而非运行时复刻浏览器全部解析流程，中间层也可像预烘表一样烘焙简化——游戏 `innerHTML` 每次传的 HTML 文本里只有文本内容与部分属性值随实例变化，标签骨架高度重复。
- 解析器现状（已核实）：compat 自带 Tiny HTML fragment parser（`compat/src/ui/tree.js:1065` `parseFragment` + `parseHtmlAttributes`，自带 tag 栈、`VOID_TAGS`、`quote` 感知的标签尾扫描、注释/`<!`/`<?` 跳过、裸 `<` 保留为文本、闭合标签按 tag 名回栈；`innerHTML` setter 在 `tree.js:4747`）。规则确定、无 HTML5 浏览器跨上下文复杂树重建，适合模板化。
- 严格等价机制（同 tokenizer 双模式，严禁另写简化正则解析 HTML）：
  1. 骨架键必须来源于**原解析扫描流程的 token 结构序列**：开标签（tag 名 + `selfClosing` + 属性名有序列表）、闭标签（tag 名）、文本槽位占位符（非空文本即占位，值不进骨架键；注释/声明跳过与裸 `<` 回退文本均按原规则产生同种 token）。闭合弹栈只取决于 tag 序列与 void/selfClosing 语义，属性值与文本值不影响树拓扑。
  2. 骨架键命中预存「扁平骨架模板」时，按预存扁平数组一次性分配 UINode 结构（静态共享部分只读复用，可变字段独立实例），随后将本趟扫描出的**文本槽位值与属性值槽位按序填入**对应节点；属性名/属性个数已在骨架键保证一致。
  3. 骨架键未命中则走原 `parseFragment` 原路径保底，并（按二次见到准入策略）把本次真实解析树提炼为骨架模板入缓存。命中路径产出的节点树（tag、children 顺序、属性键值、textContent、void/闭合行为）必须与完整 `parseFragment` `deepStrictEqual`。
- 开发期与运行期两级协同：开发期 Editor 采集真实游戏各界面 innerHTML 骨架字典烘进包（冷首切第一次 innerHTML 即可命中骨架模板）；运行期仍保留小容量 LRU 骨架缓存处理开发期未见过的动态骨架。
- 文件面与红线：只改 `compat/src/ui/tree.js`（或同文件内嵌 helper）+ 测试；`innerHTML` setter 外部事务与 P0 后 observer 批量语义（暂停细粒度记录→批量替换→提交）完全不变；`games/*` 零改动对游戏完全透明。
- 预研验证（PREBAKE-0 同步跑）：原型 fuzz ≥10,000 组边界 HTML 与 `parseFragment` 逐字段 deepStrictEqual，并给出典型卡组 HTML 下原解析建树 vs 骨架克隆填槽的实测加速比与绝对 ms。

### B5（运行时绘制侧配套线，与 Editor 烘焙协同）：run 动静分离、FBO 池化与渲染样式复用
- 依据（d360c19 A/B）：批二让稳态 collectMs 15.55→4.45ms 已验证样式引用复用有效；scene runCache 命中率已 95–97.9%，但每次切换仍固定 60/90 次 runBuilds（钉子户段），冷首切 buildRun 约 23ms、rendererDraw 约 14ms。
- 方向：① 定位固定重建 run 并做静态背景与动态数值/文本拆 run（静态 run 近 100% 命中）；② 离屏 FBO/纹理尺寸池复用与裁剪冗余尺寸、排查 readPixels 同步阻塞；③ 渲染样式（sceneRenderStyleOf/buildSceneStyle/resolveColor）按共享快照引用缓存，颜色与纯 px 参数可纳入开发期预烘；④ rendererDraw 预分配 TypedArray 缓冲 + 按纹理批处理减少 draw call/bind 切换。
- 参数冻结前置：性能官专项 profile（.team/work/perf/draw-buildrun-collect-profile-d360c19.md）定量后冻结具体改法；文件面属 scene/renderer，与 tree.js/text-batch 分线串行不冲突。

### B6（候选评估项，待 draw profile 定量后裁决）：静态绘制指令与字形位图图集预烘
- 边界认知：预烘「静态 draw 指令列表」省的是①collect/样式准备（算怎么画），省不掉②设备 GPU 光栅执行画进离屏纹理的时间，也不含③运行时动态数值内容；④上屏贴图在纹理已备好后很轻。
- 若现场光栅也被压缩到预算内，B6 可与「界面级预构建（预建隐藏 DOM 与纹理驻留）」形成替代——优先选更省显存和复杂度的 B6 现场轻快执行路线。同时可评估常用字号档位字形位图图集开发期预烘（注意字号/DPR 档位组合与包体上限，维持删 SDF 只留位图裁决）。
- 验证顺序：先落 B1 与 A(v2)/B5 轻量手段 → 持锁 A/B 实测剩余现场执行耗时 → 缺口小则不重造完整分片与界面级预构建，缺口大再按轻量「后台预绘制指令入 runCache」或分片补。

### 冷首切理论分解账（B4 否决后上限 92 分的依据）
| 冷首切卡组段 | 当前 off 中位参考 | 对应路线 | 理论目标量级 |
|---|---:|---|---:|
| prepMs | ~58ms | A(v2) + B1 预烘样式键/meta + B2 规则索引 | ~15–20ms |
| kernelMs | ~11ms（wasm 6ms） | B3 模板快速装载 + 内核增量 | ~7ms |
| collectMs | ~21.6ms | 渲染样式复用 + 预烘颜色/参数 | ~6–8ms |
| draw / buildRun | ~25ms 量级 | B5 动静拆 run + FBO 池 | ~15ms 左右 |
修正说明（2026-12-23 B4 预研后）：B4 骨架克隆已实测否决（innerHTML 解析建树仅占 ~1.3ms，且外层 `createElement`/DOM API 组装仍须运行时执行，不能剔除），故删除上表原「B4 省至 4–6ms」行。计入 B1/B2 与绘制侧削减后，桌面理论下界修正为 **约 60–75ms（现场算）**；要进 ≤50ms 冷首切仍需叠加 Phase 3 界面级预构建/实例化或路线 D 分片改善体感，架构理论上限对应修正为 **92 分**（不吹 94）。剩余理论扣分来自平台底层 GPU/JSVM/合成不可控税、首次未命中与通用慢路径。

## 5. 安全、版本与回退契约

- 默认策略：MVP 阶段实验期开关 `__typoraEnablePrebake`（默认 off）或随表存在启用并配 `__typoraDisablePrebake` 回退开关；具体默认口径在 PREBAKE-1 合并前由 Chief 按持锁 A/B 裁决（基线等价且正向才切默认开）。
- 版本握手：表头记录 `schemaVersion`、`engineSourceSha256`、`rulesDigest`、字体代次标签；加载器逐项核对，不符即弃用整表回退，不报错阻断游戏启动。
- 字体/度量/规则/视口变化：任何使原键值失效的变化都必须使预烘条目同步失效（或键中本身含该维 ID/代次，使旧项自然不命中）。
- 观测：运行时暴露只读 `prebakeStats`（entriesLoaded/bytes/hits/misses/fallbacks/loadMs/versionMatch），供质检与性能官 A/B 验证「真命中而非空开」。

## 6. 里程碑与排期（Chief 亲自挂帅）

| 阶段 | 内容 | 负责/产出 | 前置/排期 |
|---|---|---|---|
| **PREBAKE-0** | 只读摸底：① 静态键/meta 表数据规格、体积与压缩后大小实测、入口索引方式与装载耗时测算；② 各打包管线（Web build-game/build-site、微信 build-wx/minigame）接入点与 Editor 不进包扫描方案、微信主包/分包容量规划 | 探针分析官（①）+ 发版准备官（②），报告落 `.team/work/prebake/` | 2026-12-23 立即并行启动（只读不占锁，不影响批二 v2） |
| **PREBAKE-1（MVP）** | B1 静态样式键/度量 meta 预烘表 + 工具 `prebake` 命令 + 运行时只读加载器与回退开关 + Editor 不进包扫描测试 | 布局组长单写（或按文件面协同），独立质检 PASS，Chief 合并 | 批二 v2 闭环后启动，基线取当时最新 main |
| **PREBAKE-2** | 持锁正式计时 A/B（预热耗时、冷/稳峰值、prep 分段、模板命中、内存/包体门）→ 达标后裁决默认开并纳入 Phase 3 | 性能分析官持锁，Chief 裁决 | PREBAKE-1 合并/候选验收 |
| **PREBAKE-3** | B2 规则预编译与 B3 模板快速装载（视 PREBAKE-2 收益与体积预算决定先后），并同步微信构建包与模拟器验证 | 各线按文件面分工 | 分批立项 |

## 6.1 PREBAKE-0①/② 实测结论回填（2026-12-23，已落盘核实）
- **B1 体积（实测无压力）**：clash-royale manifest `styles` 229 条全唯一 styleKey、90 条唯一 fontKey；按 64 位哈希去重后 204 条记录，预烘载荷原始 **325,142B**、**gzip 11,650B（预算 2MB 的 0.56%）**、brotli **7,994B**。瓶颈在覆盖范围而非字节（229 静态样式 vs 峰值帧 311 节点，动态样式走回退）。
- **B1 入口方案实测取舍**：推荐方案 1（64 位双哈希数值索引 + 命中后键数/首末键名/fontKey 前缀轻复核；单 FNV 有 25 条折叠弃用）含 compact 现算 **2.151ms/229 条 vs 原 metaOf 8.161ms（快 3.8×）**，折 311 节点约 2.9ms（在 ≤3ms 预算内）。方案 2（styleRef 整数 id 0.004ms）因游戏新建节点在 buildRequest 处无模板来源标识而不单独成立。注意预期校准：B1 预烘表在批二共享快照已命中 meta WeakMap 时不重复计功，其价值在批二未命中/冷路径把 meta 造键压到毫秒级；MVP **只烘 key/meta 串、不烘量测值**，因此对 metricsRev/字体 loading 变化天然免疫，分区键只按 (viewportBits, parentFontPx, rootFontPx) 与表头 (schema/引擎哈希/rulesDigest/baselineOff/fontSig 版本) 校验。
- **管线嵌入点与进包落点（发版官审计冻结建议）**：独立 CLI `typora/tools/prebake/run-prebake.mjs`（Node+无头 Chrome，不进包）+ `build-game.mjs` 内 esbuild 打包前钩子（`--prebake` / `TYPORA_PREBAKE` 开关，可选由 `lowpoly.json` 同级 `typoraPrebake` 标记驱动而不改游戏源码）；Web 产物放 `site/typora/<id>/prebake.bin(.json)` 与 `warm-manifest.json` 同级（boot 传 URL fetch，build-site 整目录输出天然带走）；微信产物放**每款分包根** `games/<id>/prebake.bin.gz`（集合打包 `build-collection` 须显式加进组包清单，不能靠全目录拷贝），复用现有 `wx.loadSubpackage` + `wx-globals.js` `wx.getFileSystemManager().readFileSync` 与 `.gz` 透明 inflateGzip 通道读取，**绝不进主包**。
- **Editor 零进包扫描硬规则（已用现有产物实测基线）**：`tools/prebake`、`run-prebake`、`playwright`、`puppeteer`、`chrome-remote-interface`、`node:(fs|path|child_process|os|net|http|https|worker_threads)`、`require('fs'|...)`、`__dirname/__filename`、`process.(env|exit|argv)` 在现有 Web runtime/compat 与 wx shared bundle 中均为 **0 命中**，直接作硬禁正则；**禁裸禁 `Buffer`/`fs` 子串**（合法 `.buffer` 属性存在 `Buffer.` 子串误报），必须带精确边界/引号。

## 7. 风险清单与应对

1. **入口索引没省拼键钱**（先算长 `styleKey` 再查预烘表 = 白忙）：PREBAKE-0 必须给出入口 O(1) 索引证据与本地微基准（查表总耗时显著低于原 `metaOf`）。
2. **字体后加载导致预烘 `fontKey` 过期**：键/分区带字体代次与 `metricsRev` 关联，字体代次变化立即停用旧分区并回退。
3. **包体膨胀或微信主包超限**：构建期 gzip/原始双上限硬校验；微信侧默认优先分包/远端资源策略，由 PREBAKE-0 给出官方容量方案。
4. **打包工具链分叉导致预烘值与运行时不一致**：烘焙器直接 import 运行时同一份源码模块计算候选值，并内嵌抽样/全量往返校验（用运行时原函数重算比对一致才写盘），杜绝烘焙器复制粘贴一份漂移的算法。
5. **与运行时快照缓存键冲突**：预烘表只提供原函数等价的 key/meta 值，不改变 `TextRegistry` 键格式，与 `_computed` 快照缓存叠加正交；各缓存仍受各自开关独立控制。


## 执行进展回填（2026-12-23 04:14，随发布节点提交）
- **PREBAKE-0①/② 已完成并作为 B1 契约输入**：`p0-data-format-volume-report.md`（推荐 64 位双哈希 + 轻复核，表头多版本绑定，只烘键/meta 串不烘量测值，gzip ~11.6KB）与 `p0-pipeline-packaging-audit.md`（独立 CLI `tools/prebake/run-prebake.mjs` 不进包、`tools/build-game.mjs` opt-in 钩子、Web `site/typora/<id>/prebake.json` 与 warm-manifest 同级、微信后续走分包 `prebake.bin.gz` 不进主包、8 类正则零进包门）。
- **批二运行期字符串键缓存的冷首切路线正式止损（保持默认 off）**：v3（`f4795a1`）干净窗 A/B 稳态 C1/C2 卡组 40.4/35.4ms、对战 26.1/20.0ms（极快），但冷首切回退 +11.22%/+11.36%（116.8→129.9 / 57.2→63.7ms）。根因（`.team/work/probe/ccc-cold-hit-rootcause.md`）：prewarm 纯数据树不进 live 缓存，冷键域首切才诞生；且即便拉满冷命中，运行期拼长键 + 长串 Map.get 哈希税（稳态 ~14µs/次）也使冷峰值停在 ~120ms 打不过 off 116.8ms。这正是 **B1 必须把键/meta 预拼好、运行期用流式 64 位双哈希整数查表（严禁长串 join + Map.get）** 的核心依据。
- **B1 MVP 已于 04:04 派单并在跑**：布局组长（分支 `feat/prebake-b1-meta-table-20261223`）实现 CLI + 运行期双哈希查表钩子（开关 `__typoraEnablePrebakeTable` 默认 off / `__typoraDisablePrebakeTable` 强制关回退）+ 表头多版本失效整表回退 + `tools/build-game.mjs` opt-in Web `prebake.json` 产出与逐字符对拍自校。微信分包 `prebake.bin.gz` 与 `lowpoly.json` 实际标记开启留 B1b 小 PR。
- **路线 C B5 第一棒 B5c 已开 PR #216 送质检**：`setClip` 同状态快路径（开关 `__typoraDisableSetClipFastpath`）+ `endLayer` MSAA resolve 去重（开关 `__typoraDisableEndLayerResolveDedup`）。B5b（仅改 `layoutStyleOf` 返回引用）经核实下游 WeakMap 键是 `_computed` 对象身份（`css.js:73`），跨节点基线引用本不同，降级不单独立项；后续 draw 收益看 B5a（段缓存抗 clearRuns/head 身份与 `deck-head` 离屏全屏纹理收敛）与 B1。

- **B1 MVP 已交付开 PR #217 送质检（2026-12-23 04:30）**：提交 `f54d8f7`（`feat/prebake-b1-meta-table-20261223`）。运行期钩子位于 `src/layout/text-batch.js` `metaOf` 内 WeakMap miss 之后：流式 64 位双哈希（`Map<int, entry[]>` 整数桶 + h2/keyCount/lenSum/fontKey 复核，零长串 join）查 `styleKey`/`fontStylePrefix` 并写回 `styleMetaCache`；表头 7 字段含动态 `metricsRev`/`baselineOff`/`viewportBits` 核对与整表拒绝回退；CLI `tools/prebake/run-prebake.mjs` 与纯同步 `tools/prebake/build-table.mjs` 分离；`tools/build-game.mjs` `--prebake` 开启时内建 8 类正则零进包扫描硬门。作者离线微基准（非计时门）相对批一内容 LRU 净省 ~2ms/229 键（省掉 `styleCompactKeyOf` 与 prefix 拼串，`cssStyleOf`/`fontSignatureOf` 为保 fontSigId 实时仍跑），说明**后续 B1 若收益不足，下一优化方向是把双哈希流式输入直接基于 rawStyle/紧凑键省掉前置 `computeSig` 字符串拼接，或扩烘规则级联结果（B2/共享 `_computed` 预烘引用）而非只烘末端 prefix**。B1b（微信分包 `prebake.bin.gz` + `wx-globals.js` `readPackaged`/inflateGzip + `tools/build-collection.mjs`/`build-wx.mjs` 钩子 + `partition.parentFontPx/rootFontPx` 动态上下文 + 字符串表外置去重降 raw 体积与网络失败可重试）接口点已在作者报告 §9 核对到行号，待 MVP 质检与 A/B 结论后推进。

- **B1 MVP 已合入主线 `35046cd`（PR #217，2026-12-23 04:41）**：独立质检 PASS（engineHash fail-closed、20 万对碰撞 0、parse+index 共 ~6.8ms、正向 229 与负向/篡改逐字节对拍全过）。当前保持**默认 off**（`__typoraEnablePrebakeTable` 且非 `__typoraDisablePrebakeTable`）。微基准显示当前版只省 `styleCompactKeyOf`+前缀拼串（~2ms/229 键），后续需正式持锁 A/B 验证对切屏峰值的实际净贡献。
- **B1b 已派单在跑（分支 `feat/prebake-b1b-wx-subpkg-20261223`）**：做 v2 外置字符串表紧凑格式（降 raw 体积 ≥45% 且运行期 lookup 零拼串不退化）、模块级共享加载 Promise、网络/分包未就绪失败可重试、动态 `rootFontPx` 分区核对，以及微信分包 `games/<id>/prebake.bin.gz` 构建产出与 `wx` FS+`inflateGzip` 读取（非分包强开报错拒绝，严守主包 4MB 红线；Editor 零进包 8 类扫描保留）。根仓 `lowpoly.json`/`build-site.mjs` 透传与 `MAX_SITE_BYTES` 64MiB 磁盘预算核算留待发布窗口。

- **B1b 已合入主线 `7606368`（PR #218，2026-12-23 05:18）**：QA PASS（P0/P1 无，wx 分包落位/哨兵豁免/哈希一致性与共享加载竞态对抗全过）。v2 紧凑表 raw 636,687B（较 v1 降 55.85%）、gzip 25.1KB、lookup 3242ns 无退化；多控制器共享一次 fetch、网络/分包未就绪失败 300ms 冷却可重试与永久版本拒绝分离、动态 `rootFontPx` 核对；`build-wx.mjs`/`build-collection.mjs` opt-in 产分包 `prebake.bin.gz`（非分包强开 exit 2，lobby 与主包硬禁）。B1（MVP+B1b）默认 off 保持，根仓 `lowpoly.json`/`build-site.mjs` 透传与 `MAX_SITE_BYTES` 64MiB 磁盘核算留发布窗口。**按里程碑下一站为 PREBAKE-2（待 B5a 合入后开干净 `chrome.lock` 窗口统一做正式持锁 A/B，验证 B5c、B1/B1b 与 B5a 的实际切屏峰值收益，再决定 B2 规则预编译或 B3 模板快速装载优先级）**。

- **PREBAKE-2 正式持锁 A/B 结果（`7b50d46`，`windowValid=true`，报告 `.team/work/perf/prebake2-combined-ab-report.md`）**：同 HEAD 组合开（B5c+B1+B5a）vs 组合关：冷卡组 100.7→98.7ms（−2.0%），稳卡组 75.25→73.2ms（−2.7%），但冷对战 48.4→50.0ms（慢 3.3%）、稳对战 33.15→35.4ms（慢 6.8%）。B1 表全程 ready 零拒表且冷/稳卡组 **100% 命中**（每窗 313 hits / 0 misses），证明运行期双哈希整数查表本身机制可靠、无长键税；但对战命中率仅 30%–34%，miss 查表成本叠加使战斗回退。微基准净省 ~2–3ms/窗源自只省 `styleCompactKeyOf`/prefix 而 `cssStyleOf`/`fontSignatureOf` 仍需实时算。**Chief 裁决 B1/B1b 保持默认 off 不切默认，B5a 亦保持默认 off（组合下稳态/战斗净负）**。PREBAKE-3（B2/B3）不盲目按原计划推进，待 B5c 单变量 A/B 定完默认开关后，转向不依赖运行期长键/末端 prefix 的新切口（如规则/选择器级联计算或 `fontSignatureOf` 规范化本身的基线等价缓存与预编译），重新立项先过小切口验证。


## 附：Auto-Prefab（Editor 离线原型表 + 运行时共享引用实例化）设计提案（2026-12-23 13:12，用户认可方向 · 设计阶段未开工）

- **定位**：借鉴 Unity Prefab「不可变原型 + 实例化引用 + Override 差异覆写」思想，但**不要求游戏改源码调 API**（游戏仍写 `innerHTML`/`createElement`）。采用用户提出的 **「打包前跑 Editor 脚本离线生成原型资产 → 打进游戏/分包 → 运行时预热期预注册 + 实例化按索引取共享引用」** 流程，解决纯运行时原型「冷首切第一次见仍要全价算」的问题。
- **与已有 Prebake (B1/B1b) 管线的复用关系**：复用 `tools/prebake/run-prebake.mjs`（Editor Chrome 场景采集）、`tools/prebake/engine-hash.mjs`（引擎哈希防陈表）、`tools/prebake/scan-package.mjs`（Editor 零进包硬门）、`tools/build-game.mjs` 的可选 prebake 开关与微信分包 gzip/br 加载路径（`wx-prebake-loader.js`）；**不复用 B1 只烘末端 meta 的数据语义**。B1 失败根因：卡组虽 100% 命中但上游 `cssStyleOf`/`computeSig` 已现场算完（仅省 ~3ms），且战斗样本覆盖仅 30%。
- **五阶段目标流程**：
  1. **Editor 离线采集与烘焙**：无头 Chrome 走各游戏可达场景脚本（多组动态文本样本），按「骨架签名（tag 路径 + class/id 结构，剥离文本）+ 上下文签名（主题/继承/视口档/规则哈希）」聚类原型；把节点计算样式做值规范化去重成唯一共享样式字典 `styles[]`（每项含预计算 `styleCompactKey` 与字体签名）；产出 `protos` 映射：`骨架签名 → 每个骨架位置的 styles 整数索引数组`（运行时 O(1) 下标取对象引用，**零样式拼串**）。
  2. **离线「不变性自检」筛 safeProto 槽位**：在 Editor 页内对候选原型位置做扰动测试（变动兄弟顺序、文本值、模拟无关祖先变化，比对计算样式是否恒定），把受 `:nth-child`、祖先选择器、伪类或动态状态影响的位置标为非安全槽，**打包前就把危险位置剔除**，运行时无需背复杂排除规则。
  3. **打包进资产（独立开关，默认先 off）**：`build-game.mjs` 独立 `--auto-prefab`（或 v2 参数）产出紧凑二进制 `auto-prefab.bin`（gzip/br，沿用纯 JS inflate 兼容微信），设体积硬顶预算；默认未开启时不产表不进包，boot/index 与基线逐字节一致。
  4. **运行时预热期预注册（严禁切屏时 IO）**：表在 `prewarm` 阶段完成拉取/解压/解码 → 实例化 `styles[]` 共享对象 → **直接注册进 CSM-1 的 WeakSet 白名单与 `styleCompactKeyOf` 引用 WeakMap（连同预存 key 串与 meta 派生物）**。暴露 `__typoraAutoPrefabStats`（`ready`/`protos`/`hits`/`overrides`）；未 ready 时静默走原基线不阻塞首屏。
  5. **实例化与 Override**：级联样式入口命中安全原型位置索引 `i` 时直接返回 `styles[i]` 共享引用（跳过展开与 `cssStyleOf`）；游戏改该节点 inline style/class 时该节点失效重算自然脱离原型引用（写时 Override），其余节点继续共享。
- **A/B 防伪与验收铁律**：默认 off → 独立 QA（默认 off 产物逐字节同基线；on 开启后布局/像素表逐字节等，Override 与失效正确）→ Chief 合并 → 干净窗 `chrome.lock` 正式 A/B **必须硬断言 `prefabStats.ready===true` 且切屏窗 `Δhits>0`（防 B1 早期表未就绪静默回退假 A/B）** → 四块 frameMs/prepMs 有可信正收益且无对战回退才小 PR 切默认。
- **前置依赖与落地顺序**：①等探针官 `prefab-static-feasibility-review.md`（innerHTML vs createElement、纯 class 占比、上下文选择器风险）与性能官 `next-cuts-after-csm1-roadmap.md` 报告；②先跑通 CSM-1 正式切屏 A/B 验证「共享引用复用在真实切屏能省时间」这一底层假设（Prefab 表预注册直接踩在 CSM-1 基建上）；③再由布局组长按冻结契约实现 Editor 原型表 MVP（白名单工具脚本 + 运行时加载/消费模块 + 清单内测试文件，不改 `games/*`、不改 `package.json` scripts.test 除非另批）。


> **2026-12-23 13:33 实测修正注记**：运行期「按骨架原型跳过级联」已被探针实测否决（combo 后代选择器排除 81% 节点，安全剩余 15.8% 且现实收益仅 1–2ms，报告 `.team/work/probe/prefab-coverage-empirical.md`）。上文 Auto-Prefab 提案若未来立项，运行时部分不得以「无上下文骨架下标直接跳过级联」形态实现；可行收窄方向仅限「预热期把离线共享样式引用注册进 CSM-1」或「含祖先上下文 token + 离线不变性自检」，且须排在 B5a/CSM-1 正式 A/B 裁决之后再评估。
