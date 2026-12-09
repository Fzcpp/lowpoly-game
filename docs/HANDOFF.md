# 交接文档 · typora 引擎（2026-12-09）

> 给下一个会话看。读完这一份就能接着干，不需要重新测量。
> 位置：`docs/HANDOFF.md`（总站仓库）。判定集与待办机制的细节在 `switch/conformance/pending/README.md`。

## 0. 一句话现状

三款游戏已接入 typora（羊了个羊 / 打砖块 / 水果忍者），总站工具栏的 **Typora** 按钮可切换；
页面级像素差在 1440×900 下是 **0.36% / 1.89% / 11.86%**，判定集 **97/97**，四道门全绿，线上 CI success。

| 仓库 | HEAD | 同步 | 工作区 |
| --- | --- | --- | --- |
| 总站 | `689a5c6` | 与远端一致 | 只有其它会话的 `games/*`（不要提交） |
| switch | `a68d461` | 与远端一致 | 干净 |
| typora | `de759e0` | 与远端一致 | 干净 |

## 1. 立刻要做的三件事（按优先级）

### 1.1 羊了个羊：`br` 之后那行低 1px（最确定，最小）

现状（连测两次一致，页面完全静态，所以一次测量就能判定）：

- `.game-boxes` 0.2px 阈值下只剩两个节点：`p[3]/br[1]` 的 y 差 **1.00px**、`p[1]/span[1].dot` 的 y 差 **0.28px**
- `p[3]` 自身的盒子是**对的**，所以不是容器高度问题，而是**首行 ascent/descent 的拆分**比 Chrome 大了 1px
- 段落是 `font-size: 12px` + `line-height: normal`

**已排除**：给 `br` 补 `line_metrics`（按容器 strut）——实测零效果，已回退。
**下一步**：在 `inline_fill` 的行循环里临时打印该段每行的 `line_height` / `line_top` / 基线，与 Chrome 首行基线对比；
若首行就低 1px，问题在 `strut_of` 对 12px + `normal` 的上下沿拆分（平台给的 `normal_line_height` 或半行距公式）。

验收：`node typora/out/game-boxes.mjs --game sheep-sheep --top 3` 在 0.2px 阈值下**归零**，且 `page-diff` 从 0.50% 下降。

### 1.2 打砖块：`.title-slash` 的变换与阴影绘制

- 差异图显示页面几乎全黑，残留集中在标题的斜杠与「块」
- `.title-solid`（「块」）的**盒子与 Chrome 完全一致**（x=295.9），所以它是文字外观（描边/辉光抗锯齿）差异
- `.title-slash` 是**位移**：Chrome 的变换盒 x=237.2 宽 40.8，我们报 x=249.1 宽 20（布局盒）

**方向**：`skewX(-18deg)` 与 `box-shadow: 0 0 32px` 是否真的作用在背景盒上（变换矩阵 + 阴影跟随变换），
按**绘制**问题修，不要动布局、也不要改对照口径。

### 1.3 水果忍者：`.eyebrow` 内容宽

- `.eyebrow` 宽 **212.9**，Chrome **205.2**（差 7.65 ≈ 一个 `gap`）
- 属于 `intrinsic_width` 对 `inline-flex` 的 max-content 计算多算一段
- 它是纯盒差（无背景/边框），不影响像素，但影响父级对齐判断

## 2. 当前指标（可信基线）

| 游戏 | 1440×900 | 800×997 | 说明 |
| --- | --- | --- | --- |
| 羊了个羊 | **0.36%** | 0.50% | 完全静态，读数确定性 |
| 打砖块 | 1.89% | 1.92% | 抖动 0.06pp |
| 水果忍者 | **11.86%** | 13.38% | 其动画画布自身噪声 1.94% |

门的当前状态（最近一次全量）：

- 判定集 `conformance-typora`：**97/97**
- 运行时表 `runtime-layout --all`：**96/97**（只差 `grid-row-span` 已知 2px）
- 帧预算 `frame-budget`：PASS（空闲重排 0/s、空闲帧中位 ~7.9ms、点击中位 ~18.7ms，原版约 17ms）
- 视口自适应 `viewport-adapt`：PASS（800×997 / 1440×900 / 1100×700 + 真实 resize）
- v1 `switch/tools/conformance.mjs`：**86/97**（其余为历史已知缺口，见 `switch/conformance/known-failures.json`）

## 3. 已经做完的事（本阶段，按机制）

| 机制 | 落点 | 效果 |
| --- | --- | --- |
| 视口自适应：实时 `window.innerWidth/Height` + resize 重排重绘 | `typora/src/page/boot.js` | 总站里不再固定 800×997（原来右侧整片黑、3D 画布错位） |
| 视口守卫（多尺寸 + 真实 resize，`--break` 可复现失败） | `typora/tools/viewport-adapt.mjs` | 新门，实测 `--break` FAIL 8 项 |
| `page-diff` 等首帧再截图 | `typora/tools/page-diff.mjs` | 消除 0.00% ↔ 13.90% 的假读数 |
| 网格跨行项：第一趟跳过 + 均摊 + 落位后跳过 | `typora/layout-kernel/src/layout.rs` | `.mode-card` 89 → **80.3**（与 Chrome 一致） |
| 块容器里的行内级子盒按匿名块建 IFC | 同上（`block_fill`） | `.brand` 的 6.5px 归零，打砖块 8.81% → 1.64% |
| `min/max-height` 按 box-sizing 折算（边框盒） | 同上 | 模式卡 118 → 84 |
| flex 主轴 `margin:auto` 吸收剩余空间（§9.5）；块级 auto 居中只作用于非 flex/grid 项 | 同上 | `.progress-note` 807.6 → **685** |
| 纯空白行内段的行盒贡献用容器 strut | 同上 | 标题行盒 108.32 → 80.64 |
| 表单控件 fit-content 只对行内级或非 flex/grid 项 | 同上 | 块流里的 `<button>` 恢复 56px |
| 判定用例 #94–#97 | `switch/conformance/cases/` | 97 例（`next: 98`，编号只追加） |
| 待入册机制两条 | `switch/conformance/pending/README.md` | 匿名行内块（typora 已实现）、跨行行高 |
| 文档全面更新 | `typora/README.md`、`switch/README.md`、`AGENTS.md`、根 `README.md`、`docs/GAME_SPEC.md`、`docs/lowpoly.schema.json` | schema 原先缺 `typora` 键，已补；`npm run check` 10/10 有效 |

## 4. 方法论与纪律（血泪教训，按这个来）

1. **先验证量具，再相信读数。** 本阶段最大的坑是诊断脚本的参数解析把 `--game` 前缀加了两次，
   `indexOf` 永远 -1 → 一直按默认值测水果忍者，把「打砖块 63px 越界」追了好几轮。
2. **`page-diff` 必须至少两个尺寸 + 连测两次**，并确认适配页真的渲染了（`__typora.lastFrame` 存在、`texts > 0`、截图非空白）。
   曾经一直只跑 800×997，恰好等于构建时烘焙的 `compiled.viewport`，视口不自适应的问题完全不可见。
3. **布局正确性以盒子为主证据**：`typora/out/game-boxes.mjs`（可把阈值调到 0.2px）。像素数受动画与栅格化影响。
4. **`out/dump-request.mjs` 的导出与运行时请求不一致**（同一页面 h1 都能差出三行）。要查请求内容，
   用 `runtime-layout` 的 emit 路径或直接在运行时树里读。
5. **`out/`、`site/`、`dist/` 被 .gitignore 忽略**，`tools.grep` 看不到它们；搜这些目录要用 `Select-String`。
6. **内核改动必须走完**：改 → 重建 wasm（wasm32 + 拷 dist）→ 判定集 + 运行时表 + 页面差（两个尺寸）+ 帧预算 → 提交。
   未验证或让指标变差的改动**整体回退**（本阶段回退过：`br` 行盒、1/64 量化、只分可长行、匿名块前的多次尝试）。
7. **判定用例编号只追加**（`cases.json` 的 `next`），未登记用例会让 runner 退出码 2；v1 会失败的机制放 `pending/`。

## 5. 命令速查

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"

# 构建站点（改 switch / typora 源码后必须跑）
node D:/Projects2027/lowpoly-game/scripts/build-site.mjs --only=sheep-sheep,brick-breaker,fruit-ninja

# 四道门（在 typora/ 下）
node tools/runtime-layout.mjs --all --emit-dir out/runtime
node tools/conformance-typora.mjs
node tools/frame-budget.mjs
node tools/viewport-adapt.mjs

# 页面差（两个尺寸都要）与盒子对照
node tools/page-diff.mjs --game sheep-sheep --width 1440 --height 900
node tools/page-diff.mjs --game sheep-sheep
node out/game-boxes.mjs --game sheep-sheep --top 20

# v1 判定集（只在改 switch 时需要）
node D:/Projects2027/lowpoly-game/switch/tools/conformance.mjs

# 改内核后重建 wasm
cargo build --release --target wasm32-unknown-unknown --manifest-path D:/Projects2027/lowpoly-game/typora/layout-kernel/Cargo.toml
Copy-Item D:/Projects2027/lowpoly-game/typora/layout-kernel/target/wasm32-unknown-unknown/release/layout_kernel.wasm -Destination D:/Projects2027/lowpoly-game/typora/layout-kernel/dist/layout_kernel.wasm -Force
```

发布顺序：子仓库 commit + push → 总站 `git add switch typora` bump → push `main` → 等 `Deploy game hub` 成功。
注意：总站把子仓库产物复制到 `site/typora/<id>/`，bump 前必须确认子仓库已推送，否则 CI 会取不到 gitlink 指向的提交。

## 6. 关键文件

- `typora/layout-kernel/src/layout.rs` —— 布局内核（盒模型 / 块流 / flex / grid / IFC / 行盒 / 网格轨道）
- `typora/src/page/boot.js` —— 页面运行时（视口、GL 画布、帧循环、resize）
- `typora/src/layout/rust-backend.js` —— `buildRequest` / `applyBoxes`（请求与结果的桥）
- `typora/src/text/measure.js` —— 文字度量与字形图集（`normalLineHeight` 在这里产生）
- `typora/src/gl/renderer.js`、`typora/src/page/scene.js` —— WebGL2 绘制
- `switch/conformance/cases.json` —— 用例编号表（`next: 98`）
- `switch/conformance/pending/README.md` —— 待办机制与「为什么暂时不入册」
- `typora/tools/` —— golden / page-diff / frame-budget / viewport-adapt / conformance-typora / runtime-layout

## 6.5 本地诊断脚本（未提交，`typora/out/`）

`typora/out/` 被 .gitignore 忽略，里面是调试用的脚本，**同一台机器上换会话仍然可用**，但换机器就没有：

- `game-boxes.mjs --game <id> [--top N]` —— 按路径逐节点对照 DOM `getBoundingClientRect` 与适配树 `node.layout`；
  源码里把 `d > 1` 改成 `d > 0.2` 就能看到亚像素差异（当前默认已被改成 0.2）。
- `probe-game.mjs --game <id>` —— 截图 + 收集页面报错 + `lastFrame`（排除「没渲染出来」的第一手段）。
- `shot-size.mjs --game <id> --width W --height H` —— 指定尺寸截原版/适配版两张图。
- `dump-request.mjs --game <id>` —— 导出内核请求；**注意它与运行时请求不一致**，别拿它下结论。

如果在别的机器上开工，`probe-game` / `game-boxes` 这两个脚本要重新写（各约 60 行：起静态服务 → playwright 打开
`/typora/<id>/index.html` 等 `__typora.lastFrame` → 遍历 `__typora.root` 读 `node.layout`）。
## 7. 挂起事项（不属于本轮代码）

- **GitHub PAT 需要轮换**：曾在会话中泄露过（明文出现在输出里），一直没换。
  在总站根目录运行 `.\scripts\set-github-token.ps1` 按提示粘贴新 PAT（建议 fine-grained，只授权 `Fzcpp` 的 Contents / Workflows）。
- **还有 7 款没接 typora**：boxhead、metro-dash、crossy-road、clash-royale、flippy-knife、random-dice、switch-lab。
  其中 3D 类要先解决 WebGL 宿主与游戏渲染循环的协作（现只在 2D/静态首页上验证过）。
