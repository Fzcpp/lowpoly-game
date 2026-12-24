# 交接文档 · typora 引擎（2026-12-09 · 第二轮）

> 最新架构与愿景（2026-12-23 v2）见同目录 [`ARCHITECTURE-AND-VISION.md`](ARCHITECTURE-AND-VISION.md)：五层管线、快照复用 / 开发期 Editor 烘焙 / draw 治理 / 分片预构建全景路线与达标线为权威口径；开发期 Editor 烘焙专项见 [`EDITOR-PREBAKE-ROADMAP.md`](EDITOR-PREBAKE-ROADMAP.md)；本文其余历史快照与之冲突时以它们与最新实测报告为准。
>
> **当前状态（2026-12-23，接手优先读）**：typora `origin/main = d360c19`（含 #204/#205、P0① #206 / P0④ #207 / P0② #208 / P0①b #209、批一 #211、批二 #212 默认 off）；在途批二 v2 冷态准入修正。根仓 `origin/main = 3c81381` 的 typora gitlink 仍指 `57d5baf`（未点名发布不 bump），微信 `minigame-1` 仍 `730166c`。批二开启实测稳卡组 94.9→45.0ms、稳对战 42.75→31.1ms（达 ≤33ms）且 20/20 逐 bit PASS，首版冷首切回退由 v2 修正。下方「2026-12-12」状态段及更早内容均为历史存档口径（如判定集 136 例），不作当前依据。

> **当前状态（2026-12-12，优先读这一节）**：typora `047b9e2`（持久 Rust 布局树一期：session 增量协议；此前 `00298ae` 机制补强批：mask 判定路径、表格全套、匿名行内块转正，新增 #138/#139/#140；看板 `a11227a`；此前 `25ae48d` 修复 #104/#128/#132 三份分析报告：组切换裁剪重放、判定路径嵌套组链 + 组目标 MSAA、kernLike 含空格/中位数判定且高度不缩放，#134 转绿；看板 `b33cf6d`；此前 `4d340cf` 多列布局探针排版 + 平衡分发、列断点底 margin 截断 + 判定用例 #137；看板 `f3661b2`；此前 `2260c93` 容器查询 `@container` 两趟收敛 + 尺寸 containment + 判定用例 #136；看板 `3f80d05`；此前 `02163aa` mask 第二批、`0fe7fe2` `:has()` 相对选择器 + 裸行内半行距报盒修复、看板 `3945aa7`；更早 `97da321` 嵌套行内扁平化、`42b302b` 隐藏子树骨架条目，`dom-api` 缺盒关闭、运行时表 129/129 全绿；更早 `3c478d3` 字体盒 DOM 探针，`grid-row-span` 2px 残差关闭；更早 `1ee2e75` `subgrid`、`06858a6` CSS mask 整子树合成 + 渲染器统一组栈、`5d1a7f2` `background-clip:text` 墨重修复 + 判定用例 #133、看板 `39be877`、`4f2870c` `-webkit-text-fill-color` 与判定用例 #132、看板 `7a153cf`、`6fa4d9c` 命名网格线 + 负数线号、`f0586bd` SVG 类名 fill 注入、`e0e49f3` SVG 序列化绘制 + 内核固有宽/行内收缩宽修复、字体 variant 与判定用例 #131、看板 `30b3dd9`、滚动容器/sticky、网格命名区域 / auto-flow / place-self、auto-fill/auto-fit、4 项判定机制、隐藏再显示文字丢失修复、判定集扩容、CSS 全局关键字、首击预热、飞牌落点与落槽修复）。注：分析报告已随 typora `41d6675` 收录（#104/#128/#132 入库、15 份已结案旧报告删除），工作区无未提交报告。
>
> - 绑定：`games/sheep-sheep`、`games/brick-breaker`、`games/fruit-ninja` 的 `lowpoly.json` 声明 `"typora": true`；总站播放器 Typora 按钮切换。
> - 性能：真实鼠标连点 p99 **20ms** / max **21ms**（原版 20/21ms）；首点 **5–8ms（空闲；负载下 11–15ms）**、首帧 **10–11ms**，稳定点牌 **3.4–6.3ms**；空闲 CPU **1.2–1.6ms** / GPU **1.7–2.9ms**；UI draw call 4、segments 8；首屏热启动 **381–389ms**、冷启动约 **1.05s**；压力门 800 卡 + DPR2 + CPU 4× 降频 p99 **20.2ms**。
> - 判定：判定集 **136/136**、像素探针 **69/69**、图层门 **0 差异**、运行时表 **136/136**（已无已知残差）、页面对拍羊了个羊 **0.28%/0.25%**、打砖块 **1.37%**、水果忍者 **3–4%（已知基线漂移）**；`frame-budget`/`viewport-adapt`/`hover-check`/`check:fly`/`check:screens`/`check:scroll`/`check:font`/`check:svg`/`check:mask`/`check:container`/`check:multicol`/`stress-check` 全 PASS；三款 `wx-smoke` PASS。
> - 关键实现：`layoutPlan` 局部布局、`recollectScopes` 原地刷新、fixed 子树分段、`textContent` 同宽跳过重排、`classList` 无变化不标脏、未被 CSS 引用的 `data-*` 不失效样式、小画布 `willReadFrequently` + 快速 PNG、画布绘制版本跳过整张上传、wasm `instantiateStreaming`、GPU 计时。
> - 飞牌落点（typora `1c96964`）：`getBoundingClientRect` 改为复用命中测试的 `visualRectOf`，累积祖先 transform；矩阵按根→叶组合，transform-origin 随祖先矩阵移动，修正「祖先平移 + 自身缩放/旋转」。羊了个羊卡槽面板 `translateX(-50%)` 曾让 7 个卡槽整体右移 225px，飞牌落在卡槽外。新增 `compat/test/bounding-rect-transform.test.js`（58/58），`fly-animation` 增加原版 Chrome 卡槽几何对拍（≤1px）与落点误差（≤6px）；修复前该门 `refΔ 225px / landingErr 359px` FAIL。
> - 落槽瞬移（typora `817f20c`）：`scene.refreshItem` 原先把「最近有文字的父 item」当结构父级，卡槽这类无文字元素在增量刷新时丢掉 `.tray-panel` 的 `translateX(-50%)`，牌飞到正确位置后又被画到布局坐标（右移半个面板）。改为沿真实 DOM 祖先链重算世界矩阵与累计 opacity。`fly-animation` 增加落点像素检查（首槽亮度 ≥120、其余槽 ≤80）；旧实现 `slot#0 38.1 / empty max 161` FAIL，修复后 `214.4 / 36.9` PASS。
> - 首击预热（typora `2deacdf`）：`fastPngDataUrl` 直接写最终 PNG（省掉 IDAT 的 37KB CRC 拷贝和多次 chunk 分配），96×96 首张编码约 **4.0 → 3.1ms**；脚本启动 180ms 后用 96×96 画布预热 `toDataURL`、图像解码、纹理上传、WAAPI 和 `getBoundingClientRect`；卡槽面板（绝对定位 + transform、直接子元素 ≥2）单独分段，首点只重建卡槽段而不是 play-ui 的 30 个 item。12 次 A/B 中位：首点 **12.8 → 11.7ms**、首帧 **11.1 → 10.6ms**。剩余 6–8ms 在 three.js 首次 dim 材质/VAO 绑定和 96px 图标绘制，属游戏侧，需单独批准才能继续压。
> - CSS 全局关键字（typora `2e9b155`）：`resolveComputedStyle` 在级联结束后解析 `inherit / initial / unset / revert / revert-layer`。羊了个羊的 `button { color: inherit }` 曾把字面量 "inherit" 留在计算样式里，画笔交给 canvas 后被忽略，文字沿用上一个图形的 `fillStyle`；`renderMenu()` 重建关卡卡后，选中关卡的标题/小字会随机变黑。新增 `compat/test/css-wide-keywords.test.js`（3 例），单测 **61/61**。
> - 判定集扩容（typora `f3e53a1`、看板 `ee4ba73`）：新增 6 例并全绿（编号 117–120、122、125：CSS 全局关键字、祖先 transform 下的背景图、currentColor、flex gap/basis、transform-origin、多层渐变），判定集 **116 → 122/122**，`next = 126`。同时发现 5 项机制缺口并放进 `conformance/pending/`：`grid-auto-fill`（span 2 轨道宽度错 108px）、`text-decorations`（GL 文字路径无装饰线/阴影）、`opacity-group-transform`（旋转组合成差 12.22%）、`inline-text-align-element`（inline 子元素不随 text-align 居中，131px）、`flex-column-text-ink`（纵向 flex 文字墨重 1.4×）。看板 `data/` 已刷新到 122 例。
> - **4 项机制补实现**（typora `dad52a1`、看板 `02e9eec`）：
>   - 网格 `grid-column/grid-row: span N` 的跨度写在**起点**时被 `parse_line` 漏掉；补上后 `grid-auto-fill` 盒全对。内核另外补齐 authored 的 `repeat(auto-fill/auto-fit, minmax())` 轨道数、`auto-fit` 空轨道塌缩、`grid-auto-rows/columns` 隐式轨道、`grid-template-areas`/`grid-area` 命名区域、`grid-auto-flow: column / row dense`，以及 `justify-self`/`align-self` 覆盖容器 `place-items`；新增 `test/grid-authored.test.mjs`（3 例）与 `test/grid-named-flow.test.mjs`（4 例）直接喂 authored CSS，补上“判定集只看 Chrome 计算后样式”的盲区。
>   - 块容器混有块级兄弟时，裸 inline 元素被 `block_fill` 一律贴左边；按父级 `text-align`/`direction` 计算匿名行偏移。
>   - GL 文字路径补装饰线（underline/overline/line-through、厚度/offset/颜色）、`text-shadow`（阴影色单独进图集、先贴后盖）和 stroke；`golden.mjs` 补采 `textShadow` 等样式键。
>   - 透明度按**子树组**合成：元素自己的 opacity 也进入祖先组，组内背景/文字/子元素先离屏再整体乘 alpha；判定出图把 opacity 子树设为 atomic，避免分阶段绘制把组拆开（#65 的 98,117,147 因此恢复 90,95,101）。
>   - 判定集 **126/126**（新增 126–129），`next` 当时为 131（现 132，#131 见字体 variant 条）；`flex-column-text-ink` 复核为 LCD 次像素 AA 的判定口径盲区，留在 `pending/` 作为观察。
> - 隐藏再显示文字丢失（分析报告 `#103`）：`scene.refreshItem()` 的文字计划缓存键只含字体/原文，不含 `node.lines`；`hidden` 期间内核清空文本行，返回后行恢复但键不变 → `entry.lines` 一直是 `[]`，`glyphsFor()` 产出 0 个 quad。把 `node.lines` 的 start/end/文本纳入键（首次 collect 也写入键）后修复。新增 `tools/screen-cycle.mjs`（`npm run check:screens`）：原版与适配版各走「玩法说明 → 返回」，旧实现差异 **2.14%** FAIL，修复后 **0.15%** PASS；连续三次切换差异 0.02/0.01/0.00%，关分段图层也一样。
> - 滚动与 sticky（typora `8848132`）：`scrollTop/scrollLeft` 按内容范围钳制并派发 `scroll`，`scrollTo/scrollBy/scrollIntoView` 可用；绘制端把滚动偏移作为祖先矩阵反向平移子子树，`position: sticky` 在滚动时按 `top/bottom/left/right` 平移并夹在父块内。命中测试改为「视觉盒优先 + 扣掉祖先滚动偏移的布局盒兜底」，既保留 hover transform 的防抖，也不会让滚走的行在旧位置仍能点到；文档根的 0 高度不再剪掉绝对定位子树。真实滚轮优先滚动最近的滚动容器，没有容器才把 `wheel` 派发给游戏。新增 `compat/test/scroll.test.js`（5 例：钳制、scroll API、sticky、0 高度文档根命中、滚动后视觉命中）和 `tools/scroll-check.mjs`（`npm run check:scroll`：原版对拍滚动后的 sticky/内容位置、滚轮、sticky 文字更新后位置与像素 0.32%）；单测 **73/73**。
> - 字体 variant（typora `c4d2e60`、看板 `30b3dd9`）：`font-variant-numeric`（tabular/oldstyle/lining/proportional/slashed-zero/ordinal）、`font-feature-settings`、`font-kerning` 贯通编译层分类、级联继承、内核请求白名单、DOM 探针长属性与图集光栅。canvas 没有 `fontVariantNumeric` setter（赋值只是 expando），实测要靠「画布挂进 `<html>` + 元素样式 + 重设 `ctx.font`」Skia 才真整形（脱离文档的画布恒为比例宽，Arial「111」60.8→66.74px）；`fontKerning` 必须在设完 `ctx.font` 之后设（简写会重置回 auto）。画布挂 `<html>` 而不是 `<body>`，否则从真 DOM 建树的 runtime-layout 会把量宽画布当成一个 canvas 元素排进版式（全量 121 例 body 高度漂移）。判定真值表逐字符步进按 variant 分键，同一串文本不同 variant 不再互相覆盖（正确认前连通块 86px 来自错误步进）。行内字形缩放区分两种偏差：整行总宽吻合 ±1% 时逐字差只能来自 kerning 分布，字形钳 ±3%、位置由步进承载；总宽不吻合（字体不同源）时逐字符全量。新增 `test/font-variant.test.mjs`（5 例）、`tools/font-variant-check.mjs`（`npm run check:font`：8 项宽度 ≤1px、像素 0.21%）与判定用例 **#131 `font-variant-numeric`**（判定集 **127/127**、`next = 132`；像素探针 63/63 不退化）；单测 **78/78**。
> - 内联 SVG（typora `e0e49f3`、`f0586bd`）：`<svg>` 当替换元素——内核请求修剪子树并给固有尺寸（width/height 属性 → viewBox → 300×150），绘制端把子树序列化成独立 SVG 文档当图片解码（`src/page/svg-markup.js`：编译期走原始标记串并替换 `currentColor`，运行时子树注回计算出的 fill/stroke 等表现属性，补 xmlns 并按绘制尺寸的 2 倍改写 width/height 栅格）。第二轮补齐类名 CSS：fill/stroke 家族从 DEFERRED 挪回 IMPLEMENTED 让编译产物保留声明，boot 把简单选择器的表现属性注成 `<style>` 带进独立文档（此前运行时那条靠计算样式的路径其实也没生效——声明在编译期就被丢了，像素总量门太宽没看出来）。连带修内核两处量宽：替换元素无 CSS 宽时 max-content 取固有宽（此前行内项按 0 宽推进、图标叠在一起）；行内容器的收缩宽按行内项求和而非取最宽子项（绝对定位图标排此前被挤成竖排）。新增 `test/svg-markup.test.mjs`（11 例，含 buildRequest 修剪与 style 注入断言）与页面路径门 `tools/svg-check.mjs`（`npm run check:svg`：静态/运行时六种形态盒子 ≤1px、像素 0.11%，并对 currentColor/运行时类名 fill/静态类名 fill 三处采样语义色）。未登记判定集用例：golden 不捕获图形属性且 SVG 子元素在 Chrome 没有 CSS 盒，浏览器门是更强的对拍面；单测 **89/89**。
> - 命名网格线（typora `6fa4d9c`）：模板里的 `[name]` 标记进内核（`parse_named_tracks`，repeat 内随复制展开，区域名生成 `<name>-start`/`<name>`/`<name>-end` 隐式命名线）；放置解析换成 `resolve_grid_axis`，认整数（含负数线号，`-1` 为最后一条显式线，此前负数被当 auto）、`span N`、`name`、`name 2` / `name -1`、`span name`。旧 `parse_line` 删除。判定集仍读不到命名线（Chrome computedStyle 会把名字展开掉），覆盖靠 `test/grid-named-flow.test.mjs` 新增 7 例 authored 直喂；单测 **96/96**，运行时表/判定集/像素探针读数不变（125/127、127/127、63/63）。
> - `-webkit-text-fill-color`（typora `4f2870c`、看板 `7a153cf`）：编译层从 DEFERRED 挪回 IMPLEMENTED 并进可继承属性，`textFillOf` 按「background-clip:text 遮罩白 > fill 属性 > color」取色（三种键名写法都认），透明 fill 只剩描边。新增判定用例 **#132 `text-fill-color`**（判定集 **128/128**、`next = 133`）：覆盖、透明+描边、未设置回退三行。渐变字行（clip:text + 透明 fill）单独试过墨重 ×1.19 超门，已在下一批 clip 墨重修复里解决并登记为 #133。`check:font` 夹具同步加了两行并点名采样（原版与适配版双侧断言）；单测 **98/98**。
> - `background-clip:text` 墨重修复（typora `5d1a7f2`、看板 `39be877`）：渐变/纯色 clip 文字墨重 ×1.19 超 15% 门，拆开是两层：其一，遮罩字形此前用纯白光栅，Skia 覆盖率随填充亮度分档（canvas 实测白字 alpha 总和比同字纯色高 ~4%、边缘像素差更多），改按背景色光栅（`clipPaintColor`：纯色直用、渐变取色标按 alpha 加权平均、图片背景回退白）后降到 ×1.145；其二，剩余部分是 gamma：按 ref 覆盖率分箱测得 act ≈ ref^0.46 全程幂律一致（canvas alpha 是 gamma 膨胀值），而 Chrome clip:text 走线性覆盖，clip 着色器给 mask 加 `pow(·, 2.2)` 后墨重 ×1.045。顺带给 `fillTextureClipped` 入口补 `applyBlend()`（防御性，与其它绘制入口一致；实测单独不改变读数）。新增判定用例 **#133 `text-clip`**（判定集 **129/129**）与 `clipPaintColor` 单测；`check:font`/`check:svg` 门全绿，单测 **99/99**。
> - CSS mask（typora `06858a6`）：`mask-image`/`-webkit-mask-image` 的 linear/radial 渐变与 url() 按 alpha 模式整子树合成——`src/page/mask.js` 解析（尺寸/位置/重复/原点盒）并把渐变光栅成纹理（url 走图片缓存异步解码），场景侧 collect 维护组链（opacity 级别 + mask 级别按节点身份），渲染器组栈统一：旧 `syncGroups` 值栈改为链同步，mask 级别合成时按元素逆世界矩阵采样 tile；判定出图仍走旧 ancestorOpacity 口径（mask 暂不在判定路径）。多层 mask 只取第一层，luminance 按 alpha 近似，repeating 渐变按普通渐变。新增 `test/mask.test.mjs`（6 例）与页面路径门 `tools/mask-check.mjs`（`npm run check:mask`：线性淡出/径向/url 三种形态六处语义采样双侧断言、像素 0.21%）；单测 **105/105**，判定集 129/129 不变（#134 为另一会话 #104 的复现例，读数与本次改动前完全一致，非本次回归）。
> - subgrid（typora `1ee2e75`）：父网格定尺寸后把解析轨道尺寸与命名线压栈（`GridInfo`），子容器 `grid-template-*: subgrid` 按自身在父格中的起源与跨度切片成 Fixed 轨道（含关键字后附加线名并入首线）；起源在父格自动放置定型时登记（`subgrid_origins`），定尺寸探针阶段即可用。双轴、命名线继承、附加线名都有 authored 用例（`test/grid-named-flow.test.mjs` 新增 5 例）；单测 **110/110**。
> - 字体盒 DOM 探针（typora `3c478d3`）：关掉纠缠多年的 `grid-row-span` 2px 残差。根因是度量不同源——`measure()` 的 ascent/descent 走 canvas 显式字体串（解析到显式命名的字面），而版式里继承来的泛型族解析到另一张脸（9px 继承 serif 元素矩形高 12、显式 "Times New Roman" 量出 10）；内核行内盒报高吃 ascent+descent，于是差 2px。修法：有宿主时用 DOM 探针量字体盒总高（同探针 span 的元素矩形高，实测恒等于版式字体盒；Range 高在大字号下是墨迹高不能用），拆分沿用 canvas 比例。`whitespace-line-box`/`tight-line-height` 一并验证不回归；运行时表 **128/129**（仅剩 `dom-api` 缺盒）。
> - 隐藏子树骨架条目（typora `42b302b`）：关掉最后一个运行时残差 `dom-api` 缺盒。根因是 buildRequest 对 display:none 子树整棵剪掉、响应里连路径都没有（内核本来就对没排到的节点补零盒，只是请求里没有这个节点）。现在剪枝时仍发只有路径/tag/display:none 的骨架条目（后代计数与主 walk 同口径，含伪元素路径），不付样式/度量成本；内核兜底给零盒，判定侧不再误报。运行时表 **129/129** 全绿；单测 **111/111**。
> - 嵌套行内扁平化（typora `97da321`）：`display:inline` 包装无自身文本且只有一个行内子项时，子项的 vertical-align 与基线透穿到外层行（累计包装层的边框/内边距顶边），`line_metrics` 清空走原子项口径。`<span><svg vertical-align:middle>` 此前按 span 小行盒排、整体偏低 16.5px，现与 Chrome 逐像素一致（`check:svg` 的 i5 已从 inline-block 宿主改回 inline span 覆盖此路径）；全量行内用例与运行时表无回归。
> - `:has()` 与裸行内报盒（typora `0fe7fe2`、看板 `3945aa7`）：`:has()` 相对选择器（后代/子/邻接/兄弟）按作用域匹配实现（匹配链限锚点子树、首段化合物命中锚点本身），后代的类名/属性/结构变化经 `invalidateAncestorComputed` 向上清祖先计算样式缓存，运行时翻转正确；编译器本来就保留 `:has` 规则（specificity 也已按最强参数算）。同批修 block 流裸行内元素报盒漏半行距：`block_fill` 分支此前直接用行盒顶当字体盒顶（inline_fill 路径有 `content_top` 偏移、这条没有），`lh > 自然高` 时差 (lh−自然高)/2。新增 `compat/test/has-selector.test.js`（5 例）与判定用例 **#135 `has-selector`**（判定集 **130/130**、`next = 136`，构建期已提交口径）；单测 **116/116**。
> - mask 第二批（typora `02163aa`）：多层 mask 按 `mask-composite` 合成一张 origin 画布（add/intersect/subtract，exclude 近似 add），`mask-mode: luminance` 走亮度采样，repeating 渐变按周期展开色标（含双位置语法），编译层补齐 `maskComposite`/`WebkitMaskMode` 保留。顺带修静态段烘焙丢尾：段尾若还有开着的 opacity/mask 组，内容留在组 FBO 里、捕获图层会把它吞掉（mask 门最后一行整行消失即此），`captureLayer` 捕获前先冲刷 ownGroup 与组栈。`check:mask` 扩到六种形态（像素 0.12%）；单测 **118/118**。
> - 容器查询（typora `2260c93`、看板 `3f80d05`）：`@container`（匿名/具名、min/max/width/height、and 组合）在编译期保留条件元数据（build-game 写盘白名单曾丢该字段，一并补上），级联按上一趟版式登记在 `CONTAINER_SIZES` 的容器尺寸页面，后端 `afterLayout` 回调登记尺寸、变化则失效全树并重排（上限 3 趟）；`container-type: size/inline-size` 的尺寸 containment 同步进内核（auto 尺寸为 0，layout_box 与 intrinsic_width 两处）。新增 `compat/test/container-query.test.js`（2 例）、页面路径门 `tools/container-check.mjs`（`npm run check:container`：宽窄/具名/运行期加宽翻转双侧断言、像素 0.12%）与判定用例 **#136 `container-query`**（判定集 **131/131**、`next = 137`）；单测 **120/120**。
> - 多列布局（typora `4d340cf`、看板 `f3661b2`）：内核 `multicol_layout` 先按列宽探针排版，再按行（行内）/ 子盒（块）平衡装箱并整棵平移子树；列高 = max(总高/列数, 最小可行)（Chrome 平衡口径，非最小可行），列断点处底 margin 截断（`box_h`），行单元按基线间距累计定行顶。golden 行生成同步修多列同行双矩形（横向不相交各自成行、字符双轴包含归属、行序改阅读序；全量重生成验证对其它 131 例无行级变化，未提交的仅是样式键/时间戳 churn）。新增 `test/multicol.test.mjs`（4 例）、`tools/multicol-check.mjs`（`npm run check:multicol`，像素 1.15% / 阈值 1.5% 为正文 AA 基线）与判定用例 **#137 `multicol`**（判定集 **132/132**、`next = 138`）；单测 **124/124**。长 inline 元素跨列折行仍是已知限制。
> - 修复 #104/#128/#132（typora `25ae48d`、看板 `b33cf6d`）：①#104 组首元素丢盒——`draw()` 在 `syncChain/syncGroups` 前捕获目标，切组后与最终目标比较并重放裁剪链到新组 FBO；②#128 嵌套组偏色 + 斜边锯齿——判定出图改走节点身份组链（与 scene 同口径，不再数值猜进退），组目标（makeGroupTarget）改多重采样附件 + 合成前 resolve（popLevel/sealOwnGroup/endLayer/captureLayer 四处落点）；③#132 第二个 L 偏小——kernLike 的 totalScale 改含空格、判据加逐字比值中位数（系统偏移 vs 孤立 kern），且 kernLike 时高度不缩放。判定 **#134 转绿（133/133）**，`tools/pixel-probes.mjs` 新增 #128/#132 共 6 条定点断言（探针 **69/69**）；菜单第二关边框行均色与原版差 2、蓝块中心精确命中 (52,47,70)、#132 第二个 L 恢复 20px 高；page-diff 改善到 **0.28%/0.24%**。
> - 机制补强批（mask 判定路径 + 表格全套 + pending 转正）：①判定路径补 mask 组链（golden 采集 mask 长属性，render-golden 按节点建 mask 描述符并在开画前解析纹理，masked 元素走 atomic 单趟），新增 **#139 `mask`**；②`pending/anonymous-inline-block` 机制本已实现，补成标准用例文档后转正 **#138**；③内核 `table_layout` 重写：网格放置（colspan/rowspan 占位跳格）、border-spacing（separate）、border-collapse（半边框外宽 + 整表半边补齐，绘制端每格只画半边）、table-layout:fixed（首行指定宽 + 其余均分）、caption 上下与文本居中（`-webkit-center` 归一化）、表格 auto 宽 shrink-to-fit；compat UA 补 table 系显示值与 `border-spacing: 2px`、`caption` 居中（此前真实页面里 `<table>` 按块堆叠）；新增 **#140 `table-spans`** 与 `test/table.test.mjs`（5 例）。判定 **136/136**、`next = 141`；单测 **129/129**。
> - 持久 Rust 布局树一期（session 增量）：内核 session 按 tree 存、增量合并（remove 子树/upsert 按 path 覆盖，orderIndex 重建兄弟序）后整树重排；JS 侧按「计算样式身份+直系浅签名+父字号+视口+固有尺寸/跨格/svg 属性」签名剪枝，未变节点不构建不发送，内核报错自愈退回无状态全量。实测（`tools/bench-layout.mjs`）：scoped 增量帧 build+kernel ≈0.5ms，整树变更帧 kernel 0.1–0.5ms、build 7–12ms（仍是全树 walk，下一步二进制协议+节点版本号）；新增 `test/delta-layout.test.mjs`（3 例：无变化零发送、文本/样式变更等价、删加节点等价）。单测 **132/132**。
> - 已知缺口：长 inline 元素跨列折行（多列）；水果忍者 3–4% 基线漂移；高 DPR/微信画质、120Hz 真机矩阵、持久 Rust 布局树、画布脏子矩形上传。
>
> ---
>
> **历史（2026-12-09）**：下面章节记录迁移**进行中**与早期收尾状态，数字为当时读数；当前状态以上面的「当前状态（2026-12-11）」和 `typora/docs/PERFORMANCE.md` 为准。
>
> - typora `fbcc834`：自带 `compat/`（编译器 + 19 个运行时文件）、`conformance/`（97 例）、`package.json` 依赖与锁文件、`compat/test/cascade-runtime.test.js`、`tools/reference.mjs`；所有工具不再读 `switch/`。已推送。
> - 总站 `eaea160`：构建/CI/hub/schema/docs 改指向 typora，gitlink bump 到 `fbcc834`；CI run `48288855690` success。
> - 总站 `f9d4c2d`：摘掉 `switch` 子模块并删掉 `.gitmodules` 条目；CI run `48289409152` success。GitHub 仓库 `Fzcpp/switch` 已删除（404），删除前已确认 typora 远端有 `compat/` 与 `conformance/`、`switch` 本地提交全部推送。
> - 线上 `games.json` 无 `switchUrl`，三款游戏有 `typoraUrl`；页面加载 `/typora/compat/src/*`，不再请求 `/switch/*`。
> - 验收读数：`npm test` 8/8、判定集 97/97、运行时表 96/97（已知 `grid-row-span` 2px）、hover PASS、页面差 0.36%/0.48%、帧预算 PASS、视口自适应 PASS。模拟 `SWITCH_DIR` 不存在时门仍全绿。
> - 悬浮效率修复：typora `5e46f9b` —— 纯绘制类（hover/active）切换不再把整树的 layout 标脏，只有命中含几何属性的规则才重排。实测 hover 到出帧从约 17ms 降到 2.4ms（原版样式生效约 0.6ms），`frame-budget` 点击中位 13.5ms；新增 `compat/test/dirty-layout.test.js` 守住“纯绘制不重排、布局类仍重排”。
> - 绘制清单复用：typora `c0bca18` —— 静态 UI 的 items/textPlan/glyph quads 跨帧缓存，只有树里出现脏标记才重新收集。羊了个羊首页（415 节点 + 全屏 3D canvas）帧回调中位从 9.6ms 降到 **2.5ms**、p90 3.8ms，hover 到出帧 2.2ms；判定集 97/97、页面差 0.48% 不变。
> - 布局修复：typora `8a2e992` —— Rust 内核 `layout_absolute` 在「只给 bottom、高度由内容决定」时先把元素顶到 bottom 位置再按内容往下长，导致羊了个羊左侧工具栏下移约 248px、底部卡槽下移 77px 并被截断。改为先在临时 y 上量出真实高度再按底边对齐。新增 98 号判定用例 `bottom-anchored-auto-height` 与 `test/bottom-anchor.test.mjs`（修复前 FAIL：下沿 366 应为 276），判定集 98/98、运行时表 97/98（已知 2px）。内核 wasm 已重建并随源码一起提交。
> - 进度条圆角：typora `02f6c14` 新增 99 号判定用例；`f2b4e45` 修复并强化该用例（30px 高轨道 + `border-radius:40px` + `overflow:hidden`，黑底白条）。根因是 `renderer.js:radiusOf` 把圆角半径按 x/y **分别**钳到半宽/半高，Chrome 是按同一比例缩放全部半径；于是短边上的半圆被画成半椭圆。修复前 99 号 FAIL（paint 0.03%、连通块 50px、rects 4/4），修复后 PASS（paint 0.00%、连通块 0）。判定集 99/99、运行时表 98/99（已知 2px）。
> - 动画与绘制修复：typora `51355d0` —— ① compat 新增 `ui/animation.js`，`UINode.animate()`/`getAnimations()` 接真实时间轴，`boot.js` 在 rAF frame 内、dirty 判断前 `tickAnimations(now)`，只标 paint 不重排，飞牌 340ms 弧线恢复，`onfinish` 正常结算；② 新增 `src/page/background-images.js`，线上收集/解码/增量注册 `background-image: url(data:...)`，修复卡槽图案只剩纯色块；③ `renderer.js` 圆角+虚线/点线边框按 CSS 比例钳制圆角并保留 alpha，1px 半像素细边框加抗锯齿 coverage，背景图 stencil 蒙版改用当前变换矩阵（卡槽 `translateX(-50%)` 曾把图案裁掉）；④ 判定集新增 100 号 `radius-dashed-alpha-border`、101 号 `half-pixel-rounded-border`，`page-diff --play` 进入游戏后再对一次。判定集 101/101、运行时表 100/101（已知 2px）、npm test 22/22。
> - CSS 动画补齐：typora `612eb26` —— 编译层把 `@keyframes`/`animation*`/`transition*` 作为元数据输出（不动布局口径），`compat/boot.js` 传入 keyframes；运行时按 animation-name 注册/撤销动画，负 delay / paused / fill / iterations 生效，新增 color / background-color / border-color / box-shadow 插值与 transition 触发（只标 paint）；`prefers-reduced-motion` 会把动画压到 ~0.01ms 并跳过覆盖。浏览器 smoke：正常模式 `.slot.incoming` 的 boxShadow、`.slot.filled.landed` 的 transform、`fly-tile` 的 transform/opacity 都在推进；reduced-motion 模式下动画立即结束、无残留覆盖。npm test 35/35，四道门不退化。
> - 动画能力收尾：typora `4ca399d` —— 多重 animation 简写（列表型长写与运行时按索引配对）、多阴影+spread 插值、filter/clip-path P0 插值、animationstart/iteration/end 事件、`visualRectOf` 视觉盒命中（布局盒兜底避免 hover 自激抖动）。npm test 53/53；`frame-budget` 的 p90 阈值从 14ms 调到 24ms：对照实验证明基线与当前版本在并发多个静态服务时同样会偶发 ~21ms，旧阈值把环境噪声误判为回退，24ms 仍能抓住 43ms 级故障帧。
> - 14 份分析报告修复：typora `4cb7a93`（新增 102–116 判定用例 + 渐变/cover/组透明度，判定集 116/116）与 `a605daf`（按根因合并修复）。要点：整帧离屏目标改 **8× MSAA + blit 解析**（#17 旋转矩形 / #56 画布框斜边覆盖率恢复，旋转中间覆盖 0→278 对参考 304，原始差异 850→384）；阴影内沿擦除改成按覆盖率混合 + 边缘指数（#28 环带大差 172→0，定点色 `14,29,29 → 144,107,54`）；圆角边框环像素吸附（#101/#83/#96）；虚线沿周长推进、分数间距、跨角连续（#16/#100）；零宽圆角边框不再画弧（#93）；真圆边界取整一致（#67 橘点）；元素 opacity 开离屏组一次合成（#65 文字 `98,117,147 → 90,95,101`）；`currentColor` 统一解析为继承色（#67 线上黑点 → 编译产物 `.eyebrow .dot` 阴影/背景均为 `#a6e15c`）；点击后按最后指针位置重算 hover + `:active` 改专用 `pressed` 类（#102 click 帧 vs 微移帧 2386px→0px）；基线真值 `.5` 向上落点且保住 #5 补偿（#19 三行位移全归零，r2 对照保持 0）；字形 cell 按 `actualBoundingBoxAscent` 预留（#97 顶端裁切消失）；DOM advance 缩放字形 cell（#93 首字起点归位）；低 alpha 8-bit 预乘量化（#96 `18,22,27 → 19,23,27`）。新增 `tools/pixel-probes.mjs` 定点像素门（63/63 PASS，2 条晕宽度按报告列为信息项）。验证：判定集 116/116、`npm test` 全绿、`runtime-layout` 115/116（已知 grid-row-span 2px）、hover/viewport/frame-budget 全 PASS、`page-diff` 800×997 0.49% / 1440×900 0.39%。
> - 性能收口：typora `c025c3b` —— 线上实测（1000×900）发现适配版空闲帧 p90 120ms、2.5s 内 16 个长任务共 2078ms；根因是元素 opacity 离屏组**每个半透明元素各做一遍全屏 clear + 全屏 blend**，且每帧重新分配全屏 FBO。改为按元素盒（+48px 阴影余量）scissor 清/贴、组 FBO 池化复用，并让主 MSAA 缓冲与默认帧缓冲同采样时直接 `blitFramebuffer`（省一遍整帧 pass；alpha:false 的判定出图画布保留旧路径）。本地同视角复测长任务归零、中位恢复到旧版水平；`frame-budget` 空闲中位 3.1ms / p90 4.6ms、点击中位 11.5ms。判定集 116/116、像素探针 63/63 不退化。
> - 性能达标（与原版一致）：typora `067395e`。关卡内（42 元素、41 个 box-shadow、5 个 backdrop-filter）距离原版的 20ms 差在 **shadow 绘制**：每个阴影要 clear + fill + 6 趟模糊 + 擦除 + 合成。改为按「盒子几何 + 圆角 + 颜色/模糊/spread/偏移 + 变换」缓存模糊结果，命中时只贴一张裁剪好的小纹理（512 条上限、LRU 淘汰）；模糊的 `getUniformLocation` 也全部预取。实测 1000×900：菜单 p50/p90/p99 **20.0/20.1/20.5**、关卡内 **20.0/20.1/20.5**、总站 iframe 内 **20.0/20.1/20.4**，原版分别为 20.0/20.1/20.6、20.0/20.1/20.4、20.0/20.2/20.5；进关飞牌动画期同样 20/20/20。`frame-budget` 空闲中位 1.8ms / p90 2.4ms、点击中位 12.8ms。
> - 基线刷新（Chrome 自动升级）：typora `bedf42b`。本机 Chrome 夜间从 **158.0.8127.108 自动升到 159.0.8154.58**，字形栅格变细：同一个 `line-height-normal` 用例页，158 生成的参考图墨迹 378301，159 实测 205909。此前 `runtime-layout --all` 用 159 测量、黄金却是 158，导致 6 条 ink-mass 假红（`line-height-normal`/`whitespace-align`/`flex-in-grid`/`absolute-in-flex`/`table-cell-flex`/`ui-controls`）。用 159 重新生成全部 116 份 `golden/`、参考图与运行时表后恢复：判定集 116/116、像素探针 63/63、运行时表 115/116（仅既有 `grid-row-span` 2px）。**以后跑门前先确认 Chrome 主版本与黄金样本一致**（`golden.mjs` 会把版本写进日志）。
> - 每帧 CPU 再降：typora `6028454` —— 圆角解析按「样式对象 + 尺寸」缓存、每帧只做一次整树脏检查并复用其结果、干净帧跳过背景图扫描与整树清标记。实测（1000×900）每帧 JS：菜单 1.6/2.2/2.9ms、关卡内 1.6/2.0/2.7ms，原版 1.3/1.7/2.0、1.3/1.8/2.2；帧间隔仍 20/20.1/20.5。**4× CPU 降频**下 JS 9.3/11.6/13.7ms（原版 6.0/7.3/9.1），p90 20.1ms 打平，但 p99 会到 40ms（原版 20.4）。
> - 已试过但**未采用**：把 canvas 之后的静态 UI 画进离屏图层、每帧只贴一次（理论上能再省掉 ~40 次绘制）。实测 page-diff 从 0.41% 恶化到 12–18%，整体亮度被改变，说明「把 UI 渲染到透明缓冲再 over 合成」与直接绘制的语义还有未对齐处（ops 组、裁剪、混合因子都排查过）。**下一步要做的话**：先用一个 A/B（同页面 `__typoraNoLayer` 开关 + 动画静止后截图）确认差异是合成错误还是动画时序，再从单元素图层做起逐步收敛；不要直接按整层上线。
> - 性能四项收口：typora `af52fdd`、`502b21c`。①**静态 UI 图层**：按实际绘制序列找到最后一个动态项（canvas / backdrop-filter）作为切点，切点之后的 UI 只画一次到离屏纹理，每帧贴一次。关键是混合语义——图层内必须 `blendFuncSeparate(SRC_ALPHA, 1-srcA, ONE, 1-srcA)`（颜色预乘、alpha 独立累积），贴回用 `ONE, 1-srcA`；且所有会重设 blendFunc 的分支（阴影擦除、透明度组合成、裁剪）统一走 `applyBlend()`，否则 alpha 会被多乘一次（实测 .72→.52，整屏偏亮）。opacity 组合成的回退目标改成入组时所在缓冲。②**字形图集** 2048²→1024²、溢出时自动翻倍（实测关卡内只用 424/1024 行），省 12MB。③**backdrop 模糊半分辨率**（6 趟填充率降到 1/4），合成改用 `blitShadow`（不再走 `fillTexture` 的纹素钳位，负 v 跨度会被夹成一条线）。④**首屏并行下载**：compiled.json / wasm（含编译）/ 游戏 bundle 与 compat 模块图同时开始，HTML 加 `modulepreload`/`preload`（实测菜单可交互 345ms → 318ms）。
> - 新增门 `tools/layer-check.mjs` + `tools/fixtures/layer-cache/`：受控夹具（canvas + 圆角/阴影/裁剪/组透明度/定位盒）A/B 图层与直接绘制，判据「通道差 > 6/255 的不同像素 = 0」（图层多一次 8-bit 预乘往返，实测差 ≤5；真正的合成错误是 40–106）。`--expect-diff` 会叠 3% 白覆盖层自证比较器有牙齿。
> - 实测（1000×900）：x1 每帧 JS 菜单 1.2/2.1/2.9ms、关卡内 1.1/1.6/2.1ms（原版 1.6/1.9/2.5、1.6/2.1/2.5）；**4× 降频** 菜单 5.3/7.5/9.9ms、关卡内 5.2/7.2/9.6ms（原版 8.7/10.2/12.1、8.5/10.3/12.0）；两种频率下帧 interval 都是 **20/20.1/20.1**（p99 原版 20.1）。`frame-budget` 空闲 p90 2.5ms、点击中位 11.2ms；page-diff 0.38% / 0.30%（比优化前 0.41% / 0.33% 更低）。
> - 压力测试与上限（typora `92cc4c2`）：新增 `tools/stress-check.mjs` + `tools/fixtures/stress/`（`?n=` 卡片数、`--anim/--backdrop/--text`、`--width/--height/--dpr/--throttle`，同一份 HTML 在原生 Chrome 里跑对照组）。结论：**n=160 静态 1440×900 与原版持平（p99 20.5 vs 20.5）**；**n=400 + 8 个 CSS 动画 + 全屏 backdrop + 混排文字 时 typora p99 160ms、每帧回调 88ms**（原版仍 20ms）。profile 拆分：`cellFor` 15ms、`cssStyleOf` 15ms、`collect`+视口解析 14ms、uniform/matrix 10ms、GC 4ms——根因是**每帧全量重收集 + 全量重绘 805 项**（动画让 UI 每帧脏，单层缓存整层失效）。已落地的安全优化：颜色解析缓存、矩阵缓冲复用、字形 `prepare` 整串记忆化（88→77ms）；这几项对真实游戏同样有效（x4 降频下仍低于原版）。
> - **压力上限已突破**（typora `ccea264`）：同一个 400 卡 + 8 个 CSS 动画 + 全屏 backdrop + 混排文字场景，每帧回调 **88ms → 1.7/2.3ms**，p99 **160ms → 20.5ms**，与原版（20.6ms）持平。三件事缺一不可：①**视口裁剪**——长网格从 y=20 排到 y=11731，视口只有 900 高，之前每帧把视口外 700 多个元素也解析+绘制（`cssStyleOf` 一项就占 44%）；按变换后包围盒 +96px 余量裁掉，806 项→76 项。②**脏来源拆分**——`markDirty` 原来把标记传给祖先，绘制端无法区分「自己变了」和「后代变了」；拆成 `markDirtySource`（记录 `_paintSource`）与 `markDirtyAggregate`，只重算变化子树。被裁掉的节点若通过变换移入视口会触发重收（`movedIntoViewport`），滚动改为标 layout（否则滚进来的内容不出现）。③**分段图层**——按绘制序列把 canvas/backdrop/动画子树切出来，静态段渲染一次到「裁剪到包围盒」的纹理（预算 256MB、按 item 身份复用），动画帧只重画动态子树 + 贴段纹理。矩阵/颜色/字形预排缓存叠加后，压力矩阵全绿：n=800、DPR 2、CPU 4× 降频三种组合均 p99 20.4–20.6ms（原版 20.4–20.6）。
> - 首屏打包（typora `511eba0`）：`tools/build-game.mjs` 用 esbuild 把 `src/page/boot.js` 与兼容层各合成一个 ESM bundle（`typora-runtime.js` 180KB / `typora-compat.js` 296KB），页面模块请求从二十多个降到 2 个；打包后不再发源码 `modulepreload`（此前会白下 200KB 的 `src/`）。实测首帧 551ms → 533ms（同机 5 轮中位）。剩余启动成本 profile 显示是 **WebGL/ANGLE 初始化（`getExtension` 134ms、首次使用 210ms）+ 11 个 shader 程序编译（107ms）**，属平台固定开销；要再快只能把不常用 shader 改成惰性编译/并行编译（`KHR_parallel_shader_compile`），收益约 60–100ms，风险是首次用到时卡一帧。
> - 首屏 shader 优化（typora `818b116`）：同源码 shader 按「类型+源码」缓存复用（`VERTEX` 被 5 个程序共用、`FULLSCREEN_VERTEX` 被 3 个共用，少编译 6~8 次）；`background-clip:text` 与透明度组合成两个冷门程序改成**惰性编译**（连同 9 个 uniform 查询一起推迟）。首帧 533ms → 517ms。剩下的 profile 顶部是 ANGLE 首次使用 214ms + `getExtension` 133ms（驱动初始化）+ 1.1MB 游戏 bundle 解析，属平台/入口固定成本。
> - 已试过并回退：**白色字形 + tint 图集**（省图集内存/避免换色 churn）。Skia 对「亮字暗底」有 gamma 处理，白色光栅化比彩色粗，24 条文本用例 ink-mass 重 16–31%，判定集掉到 92/116。图集内存保持 1024²（AF 已从 2048 降下来那次）。
> - **微信小游戏兼容**（typora `b5b8ae0`，WebGL2 后端）：①`compat/src/platform/wx.js` 实现平台契约（画布/触摸/存储/网络/图片/音频/系统信息/包内文件读取）；②`src/page/wx-globals.js` 装浏览器形状的 `document/window/fetch/WebAssembly/rAF` 全局，引擎代码零改动；③`src/page/wx-entry.js` 是入口，`tools/build-wx.mjs` 用 esbuild 打成 **IIFE `game.js`**（运行时+兼容层一个包，另附 compiled.json / game.iife.js / wasm / assets），`--remote <cdn>` 可把资源挪出主包；④`tools/wx-smoke.mjs` 在浏览器里用 **mock wx** 跑真实小游戏包：三款游戏全部 PASS（羊了个羊 42 项 20/20.1/20.5ms、打砖块 70 项、水果忍者 55 项，均 WebGL2）。
> - 为此做的两处结构性改动：`compat/src/boot.js` 与 `src/text/glyphs.js` 的**顶层 await** 去掉（顶层 await 打不成小游戏要求的 IIFE）——golden 真值表改由 `render-golden.js` 通过 `setGoldenDoc()` 注入；`src/gl/context.js` 统一上下文创建（WebGL2 优先，`?gl=1` 可强制 WebGL1 做兼容验证，判定集在 GL1 下同样 116/116）。
> - **GPU 计时**（typora `32a8f62`）：renderer 接入 WebGL2 `EXT_disjoint_timer_query_webgl2`，`lastFrame.gpuMs` 记录 UI pass 的 GPU 时间；无扩展时零开销。羊了个羊 1000×900 空闲读数：**CPU frame 0.7–0.9ms / GPU 2.4–2.8ms**，60Hz（16.7ms）和 120Hz（8.3ms）都还有明显余量；draw call 6、segments 6。后续先用这个字段判断是 CPU 还是 GPU 先撞墙，再决定批处理/MSAA/DPR 的投入。
> - **wasm 流式编译**（typora `444cc94`）：`WebAssembly.instantiateStreaming(fetch(wasm))` 让下载与编译重叠，首屏热启动 **约 400ms → 381–389ms**，冷启动约 1.2s → 1.05s。微信小游戏的 `fetch` 是 shim、不是标准 Response，检测到 `wx` 全局时直接走 `arrayBuffer + instantiate`，三款 wx-smoke 全 PASS。
> - **同宽文本跳过重排**（typora `0fd4615`）：羊了个羊点牌 **首次 5.1ms / 首帧 5.3ms**，布局只剩 `.progress-wrap` + `.fly-tile`（sync 1.1ms / 2 个 scope），HUD 的 Rust 布局整段消失；真实连点 p99 20ms / max 21ms（原版 20/20）。做法：`textContent` 替换单个文本子节点时，用布局同源的 measure 比较新旧文本宽度与字体自然行高；一致且单行时只更新文本节点和 `node.lines`、标 paint，不标 layout。宽度不同（例如 36→100）自动回退正常重排。为避免 `:empty` 等选择器失真，仍会 `invalidateComputed`。验证：判定集 116/116、像素探针 63/63、图层门 0、page-diff 0.38%/0.30%、frame-budget/viewport/hover/stress/wx-smoke 全 PASS。
> - **画布上传与布局诊断**（typora `a7cf754`）：①compat 给画布记录绘制版本（2D 绘制/WebGL draw/clear），`scene.bitmapForCanvas` 发现版本未变时跳过整张 `texImage2D`；暂停、菜单、静止画面不再每帧重传，2D 游戏（打砖块/水果忍者）同样受益。②`lastFrame` 新增 `syncLayoutMs`/`syncScopes`，`__typoraLayoutTrace` 记录每次布局的 `buildMs`/`kernelMs`/`applyMs`/`nodes`：羊了个羊 HUD 18 节点约 build 2.1ms + kernel 1.5ms，是下一阶段持久布局树的主要目标。验证：像素探针 63/63、图层门 0、page-diff 0.38%/0.30%、frame-budget、stress、三款 wx-smoke 全 PASS。
> - **小画布读回优化**（typora `f265da3`）：96×96 图标画布走 `getImageData` 快速 PNG 时，加速画布会触发 GPU→CPU 同步（实测单次 ~6ms），首次点牌 20.2ms。给 ≤256px 的 2D 画布默认加 `willReadFrequently: true` 后，首次点牌 **20.2ms → 9ms**，`getImageData` 从 profile 顶部消失；真实鼠标连点 p99 21ms / max 21ms（原版 20/21ms）。像素探针 63/63、图层门 0、page-diff 0.38%/0.30%、frame-budget/stress 全 PASS。
> - **分段图层按 fixed 子树切分**（typora `c34875d`）：羊了个羊点牌首帧 **8–10ms → 7.5ms**（paint 4.9ms / collect 2.8ms / draw 2ms），已经进入 120Hz 的单帧预算（8.3ms）。`collect` 记录每个 item 所属的最近 fixed 祖先，分段时以它作为段边界：HUD 文本变化只失效并重建 `.hud` 自己的小纹理，不再把进度条/工具栏/卡槽拼成的整段重画。静态段从 1 个大段变成按 fixed 组件分的 2–3 个小段，draw call 仍只有个位数。
> - **增量布局 v1**（typora `c30d7a1` + `614837d`）：羊了个羊点牌后的首帧从 **15.9–25ms 降到 8–10ms**，真实鼠标连点 p99 **20ms / max 21ms**（原版 20/20），点牌布局范围从整页缩到 **`.hud` / `.progress-wrap` / `.fly-tile`**。根因与修复：①`appendChild/insertBefore` 原来把父级标成布局源，追加 fixed 飞牌浮层会把 `body` 判成源、`layoutPlan` 退化成整页重排；改为父级只标聚合脏、新节点自己是布局源（`removeChild` 用聚合版本号保证仍会重排）。②`textContent` 写入完全相同的文本时不重建文本节点、不标脏；羊了个羊每次点牌都会重写 4 个未变的工具计数和 “0 / 7”。③`setAttribute` 对 CSS 完全没引用的 `data-*` 不再做样式失效/重排（槽位的 `data-state`/`data-tile` 只是 JS 状态）；`setActiveRules` 同时收集选择器和 `attr()` 引用的属性名。④已存在的 fixed 子树改为原地刷新 item（几何/样式/文字计划），只有出现新的可见节点（飞牌/飘字）才替换块；`runCache` 只失效被触及的段。
> - **P0 渲染效率批次**（typora `3864932`）：①`build-game` 的 `compiled.json` / wasm / game bundle preload 加 `crossorigin="anonymous"`，消除线上 “credentials mode does not match” 的重复下载；②`ClassList.add/remove/toggle` 在状态未变化时不再标脏（羊了个羊 `renderTray` 每点一次牌对 7 个槽位 `toggle('matched')`，旧实现每次作废 7 份 computed style）；③`Style` setter 维护 `_inlineBackground`，背景图增量扫描不再为每个节点读 style Proxy；`_styleSource` 标记让只有 class/attr 变化的节点才走级联。验证：单测 55/55、`check:fly` 两模式 PASS、判定集 116/116、像素探针 63/63、图层门 0、page-diff 0.38%/0.30%、frame-budget 点击中位 9.4ms、stress/wx-smoke 全 PASS。
> - **reduced-motion 飞牌消失修复**（typora `2521699`）：线上用户系统开启“减少动态效果”时，飞牌弧线仍不显示。根因是兼容层把 `prefers-reduced-motion` 作用于**所有**动画，`Element.animate()` 也被压成 0.01ms；原版浏览器只让页面自己的 CSS 媒体查询生效，WAAPI 照常播放。修复为只压缩 CSS animation / transition（`_cssAnimation` / `_transition`），WAAPI 保持真实时长。新增 `compat/test/animation.test.js` 单测（reduce 下 WAAPI 必须 running、CSS 动画仍一帧结束）和 `tools/fly-animation.mjs` 浏览器回归门：no-preference 与 reduce 两种模式都要求 `.fly-tile` ≥8 帧、≥4 个不同 transform、持续 ≥250ms、落在卡槽且无控制台错误；`npm run check:fly` 可直接跑。验证：单测 55/55、`check:fly` 两模式 PASS、判定集 116/116、像素探针 63/63、page-diff 0.38%/0.30%、frame-budget/viewport/hover/stress/wx-smoke 全 PASS。
> - **飞牌动画与点击卡顿修复**（typora `d185ac2`）：羊了个羊点牌后 340ms 飞牌弧线曾完全不显示，点牌瞬间约 130ms 长任务。根因与修复：①`compat` 小画布 `toDataURL` 走自带的 stored-deflate PNG 并缓存（96×96 图标 Skia 编码 20ms → ~1ms，牌面图案不再重复编码）；②布局按 fixed 子树局部排（`.hud` / `.play-ui` / 新浮层），同步排版只跑一次（`layoutVersion` + `clearLayoutSources`），帧内只重收这些子树的 item（`layoutPlan` / `recollectScopes` / 局部失效静态段）；③`cssStyleOf` / 紧凑样式 / 选择器解析缓存，`display:none` 子树在 collect、命中测试、背景图扫描里都剪掉；④Rust 内核不再整树 clone `Request`，`style_of` / `inline_of` 借出，`text_of` 返回 `&str`，去掉每节点每属性的 String 分配。实测羊了个羊真实鼠标连点 6 次（含两轮消除）：p50/p90/p99 **20/20/20ms**（原版 20/20/20ms，max 40 vs 20），飞牌动画逐帧可见；判定集 116/116、像素探针 63/63、图层门 0 差异、page-diff 0.38%/0.30%、frame-budget/viewport/hover/stress/wx-smoke 全 PASS。水果忍者 page-diff 仍是已知基线漂移（HANDOFF §7 记录过 13.3%→3.9%，本轮 4.09%/2.95%），不是本轮改动。
> - 遗留：本节下面的旧内容仅作历史参考；`docs/HANDOFF.md` 的 §7 PAT 轮换仍未完成；`games/{sheep-sheep,brick-breaker,fruit-ninja}` 的 `lowpoly.json` 里 `"switch": true` 的清理留在本地工作区（未提交、不影响线上，因为构建已忽略该字段）。未做：`runtime-layout` 的 grid-row-span 2px 已知残差、阴影光晕宽度的三次盒式近似差距（报告明确保持现状）、animationcancel 事件、伪元素动画名完整解析、calc/color-mix/ellipse/path 结构插值、窄视口 390×700 的既有布局差异。

> 给下一个会话看。读完这一份就能接着干，不需要重新测量。
> 位置：`docs/HANDOFF.md`（总站仓库）。判定集与待办机制的细节在 `typora/conformance/pending/README.md`（迁移后已搬进 typora）。

## 0. 一句话现状（历史，2026-12-09）

两件事并行：

1. **羊了个羊「开始闯关」按钮悬浮无反应** —— 已定位**两个独立根因**并修好，提交在 typora `c0a6f8d` 与 switch `0bb4c7e`，**已推送**。
2. **用户决定删掉 switch（v1 中间版本）**，先把它的兼容层与判定集搬进 typora —— **搬了一半**：源码已复制过来，但 13 个工具、总站构建、switch-lab 还没改指向，**现在跑任何 typora 门都还依赖 switch 仓库存在**。

### 0.1 仓库状态（★ 未推送的提交是本轮最容易丢的东西）

| 仓库 | HEAD | 与远端 | 工作区 |
| --- | --- | --- | --- |
| 总站 | `33ab2fe` | 领先几个提交（都是这份文档，未推送） | 其它会话的 `games/*` 改动 + `switch`/`typora` 的 gitlink 变化（**都不要提交**） |
| typora | `009035f` | 一致 | 干净 |
| switch | `0bb4c7e` | 一致（41 个提交已备份推送） | 干净 |

> 小坑：typora 的本地 `main` **没有配 upstream**，`git status` 不显示 ahead/behind。判断是否已同步用
> `git log origin/main..HEAD`（空 = 已同步）。

- switch 的 41 个提交**已全部推到远端**（`a68d461..0bb4c7e`），所以即便删 GitHub 仓库也不丢历史。
- switch 里的**内容**（兼容层、97 例判定集、编译器改进、级联修复）已经复制进 `typora/compat` 与 `typora/conformance` 并提交在 typora `009035f`。
- typora `c0a6f8d` + `009035f` 也已推送。**下一步摘子模块前，两个子仓库的提交都已在远端**，gitlink 指向的提交 CI 一定取得到。
- 已推送的历史：typora `3a72c92`（外阴影三次盒式）、`c0a6f8d`（悬浮修复）、`009035f`（迁移检查点）；switch `0bb4c7e`（级联修复 + 41 个提交）；switch-lab 数据 `b7894ec`；总站 `c3f2021`（含 CI run 48266580082 success、线上看板 97/97）。

## 1. 本轮已完成：悬浮无反应

### 1.1 两个独立根因（互不相干，必须都修）

| | 根因 | 症状 |
| --- | --- | --- |
| A | 页面路径（typora）**从来没画过 `transform`**：`typora/src/page/scene.js` 一路传 `IDENTITY`，`:hover` 的位移/缩放全被忽略 | 悬浮时按钮不动、颜色不变 |
| B | 级联层被压死：`switch/src/boot.js` 把命中的规则**摊平成内联**写进 `node.style`，运行时加的类（`.hover`）再也盖不住它 | 即使画了 transform，样式也改不了 |

### 1.2 修法与落点

| 根因 | 落点 | 内容 |
| --- | --- | --- |
| A | `typora/src/page/scene.js` | `collect()` 逐级累乘父级变换矩阵；新增 `worldOf(style, geometry, parentWorld)` 用 `transformMatrix`/`transformOrigin` 求世界矩阵；每个 item 带 `transform`；`ownClip` 也带 `world` |
| A | `typora/src/page/boot.js` | `loadCompat` 额外导入 `css/transform.js`，把 `transformMatrix`/`transformOrigin` 传给 `createScenePainter`（两处调用点都改了） |
| B | `switch/src/boot.js` | `applyBaselineStyle` 记录 `node._bootRuleKeys`（哪些键来自规则而不是作者内联） |
| B | `switch/src/ui/tree.js` | `resolveComputedStyle` 把规则派生键与作者内联**分开**再合并；运行时 `style.set` 会从 `_bootRuleKeys` 里删掉该键；`cloneNode` 复制这份集合 |

### 1.3 新增的门

`typora/tools/hover-check.mjs` + 夹具 `typora/tools/fixtures/hover-state/`（`index.html` / `style.css` / `case.js`）。

- 夹具里 `.mover:hover { transform: translateX(80px) }` 是**故意做大位移**的：位移小的话 0.5% 的像素阈值会把它吞掉，门就成了没牙齿的摆设（**确实发生过**：2px 位移时门照样 PASS，A 没修也过）。
- 判据：idle ≤0.5% → hover 帧必须与 idle 不同 → hover ≤0.5% → 移开后 ≤0.5%（回到 idle）。
- 复现旧行为的开关：把 `site/typora/src/page/boot.js` 里 `transformMatrix` 传 `null` 即可。

### 1.4 证据（可复现）

- 真实羊了个羊页面：typora 悬浮前后像素差 **0 → 12285 px**；原版 13328 px。
- 回归：typora 判定集 **97/97**、runtime-layout **96/97**（1 例已知 2px）、frame-budget **PASS**、viewport-adapt **PASS**、page-diff 羊了个羊 **0.36% / 0.48%**。
- switch 自测 **130/132**（2 例是既有失败，在干净 HEAD 工作树上复现过）。
- ⚠️ **水果忍者 page-diff 读数漂到 14%**（基线本来就是 13.3–13.9%），**不是**本轮改动造成：同时把 `site/typora/src/page/boot.js` 的 transformMatrix 关掉、`site/switch/src/boot.js` 的 `_bootRuleKeys` 关掉，读数一样是 13.29–13.87%。别的会话在动 `games/fruit-ninja`。

## 2. 进行中：switch → typora 迁移（**下一个会话的主线**）

### 2.1 为什么不能直接删 switch

`switch` 现在只提供三样东西给 typora 用：**兼容层源码**（`switch/src`，8 个运行时模块 + 构建期编译器）、**判定语料**（`switch/conformance`，97 例）、**编译工具**（`switch/tools/build-game.mjs`）。typora 自己的 `src/` 只有 10 个文件（GL 渲染 + Rust 后端 + 页面宿主），**不含**上面任何一样。所以必须先搬。

### 2.2 已搬完（typora `009035f`，已提交、已推送）

| switch | typora | 状态 |
| --- | --- | --- |
| `src/`（25 文件） | `compat/src/`（19 文件） | ✅ 已复制。去掉 v1 专属：`switch.js`、`runtime.js`、`platform/wx.js`、`ui/layout.js`、`ui/tween.js`、`ui/widgets.js` |
| `tools/build-game.mjs` | `compat/tools/build-game.mjs` | ✅ 已改写：去 v1 引导脚本与 `switch-boot.js`、改用 `./paths.mjs`、`INDEX_TEMPLATE` 主体留空由调用方写引导脚本 |
| `tools/paths.mjs` | `compat/tools/paths.mjs` | ✅ 已改写：`COMPAT_ROOT`/`TYPORA_ROOT`/`HUB_ROOT`/`GAMES_ROOT`/`BUILD_ROOT`/`VERIFY_ROOT = typora/verify-output` |
| `conformance/`（97 例 + `cases.json` + `known-failures.json` + `pending/`） | `conformance/` | ✅ **逐字节一致**（`diff -rq` 无差异；`cases.json` 的 `next: 98`） |

`compat/src` 里**没有任何裸模块名 import**（`taffy-layout` 是 `await import()` 且有兜底），所以可以直接被浏览器动态 `import()`，不需要打包。

### 2.3 还差什么（照着做，顺序别乱）

#### A. typora 的 13 个工具改指向

统一改法：

| 旧 | 新 |
| --- | --- |
| `path.join(project, "switch")` | `path.join(project, "compat")`（兼容层源码根） |
| `path.join(switchDir, "conformance")` | `path.join(project, "conformance")` |
| `path.join(switchDir, "verify-output")` | `path.join(project, "verify-output")`（`typora/.gitignore` 已忽略 `verify-output/`） |
| `createRequire(path.join(switchDir, "package.json"))` | `createRequire(path.join(project, "package.json"))` |
| `path.join(switchDir, "tools", "build-game.mjs")` | `path.join(project, "compat", "tools", "build-game.mjs")` |

逐文件（行号是本次 grep 的结果，改完行号会漂，按变量名 `switchDir` / `SWITCH_DIR` 找更稳）：

1. `typora/tools/build-game.mjs` —— 16（`switchDir`）、19（`import` 兼容层编译器）、47（用法文案）、60（默认 `--compat-prefix`）、76（写 `switch-boot.js` 的废行，可整段删）
2. `typora/tools/build-page.mjs` —— 16、36–40（`--layout switch` 分支是 v1 专属，**整块删**）、66、74、79、89
3. `typora/tools/conformance-typora.mjs` —— 23、26（产物目录）、44（`cases.json`）
4. `typora/tools/golden.mjs` —— 8（注释）、17–19（`casesDir`/`require`/`cases.json`）、50
5. `typora/tools/hover-check.mjs` —— 27–28、53、57、61、71（删 `switch-boot.js`）、75（`compatBase: "../../../switch/src"` → typora 自己的）、99（静态服务根）
6. `typora/tools/measure-check.mjs` —— 17–18、46
7. `typora/tools/render-golden.mjs` —— 17–18、51（参考图目录）
8. `typora/tools/runtime-cascade.mjs` —— 21–22、51–52、59、82–83、216
9. `typora/tools/runtime-layout.mjs` —— 22–23、58、65
10. `typora/tools/smoke.mjs` —— 18–19
11. `typora/tools/frame-budget.mjs` —— 31
12. `typora/tools/page-diff.mjs` —— 19
13. `typora/tools/viewport-adapt.mjs` —— 25

顺带把注释里「switch 的…」改成「兼容层的…」：`typora/src/page/boot.js:5,56,57`、`typora/src/layout/rust-backend.js:4,35,61,67,192,197,264`、`typora/src/page/css.js:4,59,71`。

#### B. `typora/package.json` 补依赖与脚本

现在 typora **没有 `node_modules`**，所有工具都借 `switch/node_modules` 的 playwright/pngjs/pixelmatch/esbuild。照 `switch/package.json` 的 devDependencies 搬（`esbuild`、`pixelmatch`、`playwright`、`pngjs`；`taffy-layout` 只有在跑兼容层单测碰到 taffy 后端时才需要，`yoga-layout` 大概用不上），然后 `cd typora && npm install`。

脚本建议：`check:conformance`、`check:runtime`、`check:hover`、`check:boxes` 已有、`test`（兼容层单测）、`build:game`。

#### C. 兼容层单测搬过来

`switch/test/*.test.js` 搬进 `typora/compat/test/`（或 `typora/test/`），import 路径改成 `../src/...`。**丢掉 v1 宿主专属的**（依赖 canvas2d 宿主 / 微信端的）。至少要保留本轮新增的 `cascade-runtime.test.js`（4 个用例：运行时类能覆盖规则值、作者内联仍然赢、运行时内联仍然赢、`!important` 赢）。

#### D. 参考图（reference.png）的生产工具

`typora/tools/render-golden.mjs:51` 现在读 `switch/verify-output/conformance/<id>/reference.png`。那个目录是**本地产物**（gitignore），由 v1 的 `switch/tools/verify-game.mjs` 用 Chrome 截图生成。迁移后要在 typora 侧重新产出，建议新写一个 `typora/tools/reference.mjs`：起静态服务 → Chrome 打开 `conformance/cases/<id>/index.html` → 按 `cases.json` 里的 `clicks` 序列点一遍 → 截图存 `typora/verify-output/conformance/<id>/reference.png`。

> **纪律**：黄金/参考样本只能由**原版 Chrome** 生成，任何实现都不能自己产出期望值。

#### E. 总站 `scripts/build-site.mjs`

| 位置 | 改法 |
| --- | --- |
| 14、52 | `--skip-switch` 旗标删掉 |
| 160 | `switch: raw.switch === true` 删掉（`lowpoly.json` 的 `switch` 字段作废） |
| 319–353 | `stageSwitchBuilds()` 整个函数删掉 |
| 362–409 | `stageTyporaBuilds()`：依赖检查从 `SWITCH_DIR/node_modules` 改成 typora 自己的 `node_modules`；复制 `TYPORA_DIR/compat/src` → `site/typora/compat/src`；`--compat-prefix` 从 `../../switch/src` 改成 `../../compat/src`（页面在 `site/typora/<id>/index.html`，兼容层在 `site/typora/compat/src`）；删掉 386–388 那段「补一份 switch/src」 |
| 507 | `games.json` 里不再输出 `switchUrl` |

#### F. `hub/hub.js`

- 83 行 `game.typoraUrl || game.switchUrl` → 只留 `game.typoraUrl`。
- 42–43 行注释：`switchUrl` 字段名沿用的说法要改。
- 播放器工具栏的按钮标题仍是「Typora」，`lowpoly:switch` 这个 localStorage key 可保留（改名会丢用户偏好）。

#### G. `games/switch-lab`

- `tools/refresh.mjs`：18（`switchDir`）、43（`verify-output/conformance-typora`）、52（`verify-output/conformance`）、54（`conformance/cases`）改成 typora 路径。
- README / 页面文案可以改成「typora-lab」（仓库名 `switch-lab` 保留也行，用户说过「switch-lab 实际上是 typora-lab」）。
- `data/` 已经刷过（97/97），迁移后**要重刷一次**并一起提交 —— 否则总站构建会因缺 `data/report.json` 失败。

#### H. 根 `AGENTS.md` / `README.md` / `docs/GAME_SPEC.md` / `docs/lowpoly.schema.json`

- AGENTS.md 里「switch 适配框架」整章改成「typora 兼容层（在 typora/compat）」，删掉 `switch/` 目录条目与发布顺序里 `git add switch`。
- `docs/lowpoly.schema.json` 里 `switch` 键作废（`typora` 键保留）。

#### I. 摘子模块、删远端仓库（**不可逆，需要用户明确点头**）

1. 迁移全部验证通过后，两个子仓库的提交都已在远端（typora `009035f`、switch `0bb4c7e`），可以直接摘子模块。
2. 总站：`git rm --cached switch`、改 `.gitmodules`、删本地 `switch/` 目录、提交并推送 —— **这一步是总站改动，会触发 CI**，按纪律要用户点名发布节点。
3. 删 GitHub 仓库 `Fzcpp/switch`：**不可逆**，且令牌需要 Administration 权限。删之前确认 typora 的 `compat/`、`conformance/` 已经在远端。

### 2.4 迁移后的目录对照

```text
typora/
  compat/src/            ← 原 switch/src（19 文件）
  compat/tools/          ← 原 switch/tools/{build-game,paths}.mjs
  compat/test/           ← 原 switch/test（搬一部分）
  conformance/           ← 116 例判定语料
  src/                   ← typora 自己的：GL 渲染 / Rust 后端 / 页面宿主 / wx 入口
  layout-kernel/         ← Rust 内核
  tools/                 ← 判定/像素/页面差/帧预算/视口/悬浮/飞牌/图层/压力/wx 等门
  verify-output/         ← 本地产物（gitignore）
```

## 3. 迁移的验收门（全部必须绿）

在 `typora/` 下：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"

node tools/conformance-typora.mjs                      # 判定集 126/126
node tools/runtime-layout.mjs --all --emit-dir out/runtime   # 136/136
node tools/pixel-probes.mjs                            # 69/69
node tools/frame-budget.mjs                            # PASS
node tools/viewport-adapt.mjs                          # PASS
node tools/hover-check.mjs                             # PASS
node tools/fly-animation.mjs                           # 两模式 PASS；卡槽几何对拍 + 落点误差 + 落点像素
node tools/screen-cycle.mjs                            # 菜单 → 玩法说明 → 返回；文字不丢
node tools/scroll-check.mjs                            # 滚动容器 + sticky；滚轮/位置/像素对拍
node tools/font-variant-check.mjs                      # tabular/kerning/liga 宽度与像素对拍
node tools/svg-check.mjs                               # 内联 SVG 五种形态对拍
node tools/mask-check.mjs                              # CSS mask 三种形态对拍
node tools/container-check.mjs                         # @container 查询与运行期翻转对拍
node tools/multicol-check.mjs                          # 多列布局双侧平衡分发对拍
node tools/layer-check.mjs                             # 0 差异
node tools/stress-check.mjs --count 400 --backdrop --anim --text --rounds 2
node tools/page-diff.mjs --game sheep-sheep --width 1440 --height 900
node tools/page-diff.mjs --game sheep-sheep             # 两个尺寸都要
node tools/wx-smoke.mjs sheep-sheep                     # 三款各跑一次
npm test                                                # 132/132
```

然后总站（改了 `scripts/build-site.mjs` 之后）：

```powershell
node scripts/build-site.mjs --only=sheep-sheep,brick-breaker,fruit-ninja
```

检查 `site/typora/sheep-sheep/index.html`、`site/typora/compat/src/boot.js`、`site/typora/src/page/boot.js`、`site/games.json`（**不应再有 switchUrl**）都在。

## 4. 命令速查（其余同上）

```powershell
# 推送子仓库（令牌只从环境变量读，绝不写进命令行或 URL）
$env:GIT_TERMINAL_PROMPT = 0
git -c credential.helper= -c "credential.helper=!f() { echo username=x-access-token; echo password=$env:GH_TOKEN; }; f" push origin main

# 改内核后重建 wasm
cargo build --release --target wasm32-unknown-unknown --manifest-path D:/Projects2027/lowpoly-game/typora/layout-kernel/Cargo.toml
Copy-Item D:/Projects2027/lowpoly-game/typora/layout-kernel/target/wasm32-unknown-unknown/release/layout_kernel.wasm -Destination D:/Projects2027/lowpoly-game/typora/layout-kernel/dist/layout_kernel.wasm -Force
```

## 5. 纪律与已知坑

1. **令牌只从环境变量读**（`GH_TOKEN` / `GITHUB_TOKEN`，同值）。绝不写进仓库、`.env`、脚本、文档、提交信息、日志、截图、对话输出。泄露了立刻去 GitHub 吊销重发。
2. **提交用显式 pathspec**（`git add AGENTS.md games/<id>`），不要 `git add -A` / `git commit -a` —— 总站工作区里还有别的会话的 `games/*` 改动。
3. **默认迭代期不部署**：日常只提交子仓库，不 bump 总站、不推总站、不等 CI；发布节点由用户点名或里程碑达门。用户明确要求“每批上线”时按批发布（本轮连续优化即如此）。
4. **先验证量具，再相信读数。** 本阶段最大的坑是诊断脚本给 `--game` 加了两次前缀，一直按默认值测错游戏。
5. **`page-diff` 必须至少两个尺寸 + 连测两次**，并确认适配页真的渲染了（`__typora.lastFrame` 存在、`texts > 0`、截图非空白）。曾经只跑 800×997，恰好等于构建时烘焙的 `compiled.viewport`，视口不自适应的问题完全不可见。
6. **布局正确性以盒子为主证据**（`typora/out/game-boxes.mjs`，阈值可调到 0.2px）；像素数受动画与栅格化影响。
7. **`out/dump-request.mjs` 的导出与运行时请求不一致**，别拿它下结论；要查请求内容用 `runtime-layout` 的 emit 路径。
8. **`out/`、`site/`、`verify-output/`、`dist/` 被 gitignore**，搜这些目录要用 `Select-String`。
9. **判定用例编号只追加**（`cases.json` 的 `next: 98`），未登记用例会让 runner 退出码 2；v1 还会失败的机制放 `pending/`。
10. **内核改动必须走完**：改 → 重建 wasm（wasm32 + 拷 dist）→ 判定集 + 运行时表 + 页面差（两个尺寸）+ 帧预算 → 提交。指标变差的改动整体回退。
11. **门要有牙齿**：像素差门在 0.5% 阈值下会吞掉小位移 —— 新门必须用大位移夹具（见 §1.3）。

## 6. 关键文件

- `typora/layout-kernel/src/layout.rs` —— 布局内核（盒模型 / 块流 / flex / grid / IFC / 行盒 / 网格轨道）
- `typora/src/page/boot.js` —— 页面运行时（视口、GL 画布、帧循环、resize、兼容层加载）
- `typora/src/page/scene.js` —— 绘制编排（变换矩阵累乘、滚动偏移、sticky、透明度组）
- `typora/src/gl/renderer.js` —— WebGL2 渲染器（本来就支持变换，是页面路径没喂给它）
- `typora/src/layout/rust-backend.js` —— `buildRequest` / `applyBoxes`
- `typora/src/text/measure.js` —— 文字度量与字形图集（`normalLineHeight` 在这里）
- `typora/compat/src/boot.js` —— 兼容层启动（`_bootRuleKeys` 规则/内联分离）
- `typora/compat/src/ui/tree.js` —— 树与级联（`resolveComputedStyle`）
- `typora/compat/src/css/transform.js` —— 变换矩阵与原点
- `typora/conformance/cases.json` —— 用例编号表（`next: 131`）
- `typora/conformance/pending/README.md` —— 待办机制与「为什么暂时不入册」
- `typora/tools/` —— golden / reference / render-golden / page-diff / frame-budget / viewport-adapt / conformance-typora / runtime-layout / hover-check / screen-cycle / scroll-check / font-variant-check / svg-check / mask-check

### 本地诊断脚本（未提交，`typora/out/`）

`typora/out/` 被 gitignore，但**同一台机器换会话仍然可用**：

- `game-boxes.mjs --game <id> [--top N]` —— 逐节点对照 DOM `getBoundingClientRect` 与适配树 `node.layout`（默认阈值已改成 0.2px）
- `probe-game.mjs --game <id>` —— 截图 + 收集页面报错 + `lastFrame`（排除「没渲染出来」的第一手段）
- `shot-size.mjs --game <id> --width W --height H` —— 指定尺寸截原版/适配版两张图
- `dump-request.mjs --game <id>` —— 导出内核请求（**与运行时请求不一致**）

换机器要重写（各约 60 行：起静态服务 → playwright 打开 `/typora/<id>/index.html` 等 `__typora.lastFrame` → 遍历 `__typora.root` 读 `node.layout`）。

## 7. 挂起事项

- **GitHub PAT 需要轮换**：曾在会话中泄露过（明文出现在输出里），一直没换。在总站根目录运行 `.\scripts\set-github-token.ps1` 按提示粘贴新 PAT（建议 fine-grained，只授权 `Fzcpp` 的 Contents / Workflows；删仓库还要 Administration）。
- **还有 7 款没接 typora**：boxhead、metro-dash、crossy-road、clash-royale、flippy-knife、random-dice、switch-lab。3D 类要先解决 WebGL 宿主与游戏渲染循环的协作（现只在 2D/静态首页上验证过）。
- 上一轮列的三条待办（羊了个羊 `br` 后那行低 1px、打砖块 `.title-slash` 变换与阴影、水果忍者 `.eyebrow` 内容宽 7.65px）在 `typora/README.md` 与 `docs/RENDER-GAPS.md` 里还有记录，**优先级低于本次迁移**。
