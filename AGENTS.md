# AGENTS.md — lowpoly-game 总站

## 项目定位

`lowpoly-game` 是游戏厅总站：根目录负责「游戏列表 + 内嵌运行器 + 统一构建部署」，每个具体游戏都是一个**独立 git 仓库**，通过 submodule 挂在 `games/<id>`。

愿景与引擎架构以 [`docs/ARCHITECTURE-AND-VISION.md`](docs/ARCHITECTURE-AND-VISION.md) 为单一事实源（渲染性能卓越、消除渲染 bug、DOM 游戏无缝移植 no-DOM；运行时样式快照复用、开发期 Editor 烘焙、绘制侧治理与分片/预构建协同推进）；开发期 Editor 烘焙专项见 [`docs/EDITOR-PREBAKE-ROADMAP.md`](docs/EDITOR-PREBAKE-ROADMAP.md)。本文其余约束与权威文档冲突时以权威文档为准。

当前游戏：

- `games/boxhead` → [Fzcpp/boxhead](https://github.com/Fzcpp/boxhead)（盒子头 3D）
- `games/metro-dash` → [Fzcpp/metro-dash](https://github.com/Fzcpp/metro-dash)（地铁疾跑 3D）
- `games/fruit-ninja` → [Fzcpp/fruit-ninja](https://github.com/Fzcpp/fruit-ninja)（水果忍者 · 三模式切水果）
- `games/brick-breaker` → [Fzcpp/brick-breaker](https://github.com/Fzcpp/brick-breaker)（打砖块 · 霓虹弹球）
- `games/crossy-road` → [Fzcpp/crossy-road](https://github.com/Fzcpp/crossy-road)（天天过马路 3D · Crossy Road 复刻）
- `games/clash-royale` → [Fzcpp/clash-royale](https://github.com/Fzcpp/clash-royale)（皇室战争 3D · 八卡圣水卡牌对战）
- `games/flippy-knife` → [Fzcpp/flippy-knife](https://github.com/Fzcpp/flippy-knife)（飞刀翻转 · 四模式时机挑战）
- `games/sheep-sheep` → [Fzcpp/sheep-sheep](https://github.com/Fzcpp/sheep-sheep)（羊了个羊 3D · 叠层三消、七格卡槽、飞牌/消除/道具）
- `games/random-dice` → [Fzcpp/random-dice](https://github.com/Fzcpp/random-dice)（随机骰子 3D · 回合制骰子对战）
- `games/switch-lab` → [Fzcpp/switch-lab](https://github.com/Fzcpp/switch-lab)（机制判定实验室 · 判定集看板，工具页而非游戏）。它仍作为 game 子模块挂在总站；仅微信小游戏合集默认排除（`typora/tools/build-collection.mjs` 的 `COLLECTION_EXCLUDE`），不要为此从总站摘除它。
- `typora/` → [Fzcpp/typora](https://github.com/Fzcpp/typora)（适配引擎：自带兼容层 + Rust 布局内核 + WebGL2；9 款游戏已全部接入 Typora，`switch-lab` 为判定集看板工具页）
- 每个游戏自身的规则、构建和开发约束以该游戏目录的 `AGENTS.md` 为准；改某个游戏前先读那一份。

## 硬约束

- 总站 UI 和文案保持全中文。视觉风格是深色低多边形 / 街机，不引入前端框架和外部字体。
- 总站只通过 `games.json` 和子仓库里的 `lowpoly.json` 发现游戏，不在 `hub.js` 里硬编码游戏列表。
- 游戏源码只放在游戏自己的仓库里；总站只保留 `.gitmodules` 和 `games/<id>` 的 gitlink，不要把游戏源码重新提交进总站。
- 新游戏必须遵守 [`docs/GAME_SPEC.md`](docs/GAME_SPEC.md)：独立仓库、静态产物、相对路径、可 iframe 嵌入、构建输出到游戏仓库的 `site/`。
- 总站的 CI、本地构建都依赖 submodule 已初始化；提交前确认 `git submodule status` 正常。
- 不提交 `node_modules/`、`site/`、构建缓存；各游戏子仓库的 `.gitignore` 继续生效。
- `typora/` 只放适配引擎与兼容层：不复制游戏源码，不提交它的 `out/`、`verify-output/`、`node_modules/`、`layout-kernel/target/`。
- 版权边界：总站和每个游戏分别说明素材来源；原作 SWF、反编译输出、参考图等研究资料不进 GitHub。
- 游戏在 iframe 内通过 `postMessage({ type: 'lowpoly:exit' })` 请求返回列表；总站监听并负责关闭。不要让游戏直接改 `window.top.location`。
- 建模优先用 sculta（原 forma 改名，npm 包 `sculta-3d`）：3D 角色、场景、道具尽量在游戏仓库的 `assets/models/src/*.forma`（Sculta-Pipe 源文件，扩展名沿用 `.forma`）里维护，再用全局 `sculta` 命令导出 GLB；少在 TypeScript 里手写几何或临时用程序化网格代替正式模型。具体流程见各游戏 AGENTS.md 的「资产生成」。

## 并行开发边界

- 多个会话可能同时开发不同游戏。每个会话只负责自己当前的游戏：只改 `games/<id>`、该游戏的子仓库和登记它所需的总站文件，不修改、不构建、不提交其他游戏。
- 测试只针对自己负责的游戏：在 `games/<id>` 内按该游戏的 `AGENTS.md` 跑构建和浏览器 smoke test，并确认它自己的 CI 成功。只有改总站 `hub/`、`scripts/`、`.gitmodules` 或做接入验收时，才执行全站构建和总站 smoke test。
- 推送前必须确认：子仓库的提交已经推到远端（`git log origin/main..HEAD` 为空）；总站 gitlink 指向的正是这个已推送的提交；自己的游戏能独立构建通过。总站 CI 会构建所有已登记的游戏，任何一个 gitlink 指向远端不存在的提交都会让整个部署失败。
- 提交时使用明确的 pathspec，例如 `git add AGENTS.md games/<id>`；不要用 `git add -A` 或 `git commit -a`，避免把其他会话未完成的改动、未跟踪的游戏目录或别的游戏 gitlink 一起提交。
- 发布顺序：子仓库 commit + push → 总站 `git add games/<id>` bump gitlink → push `main` → 等 `Deploy game hub` 成功。自己的游戏构建失败时先修好再推，不要绕过 CI。

## 目录

```text
hub/                    总站静态页面（index.html / hub.css / hub.js）
scripts/build-site.mjs  发现 games/*、执行构建、组装 site/
docs/GAME_SPEC.md       子游戏接入规范
docs/lowpoly.schema.json
games/<id>/             独立游戏仓库的 git submodule
typora/                 适配引擎的 git submodule（compat/ 兼容层、conformance/ 判定集、Rust 内核、WebGL2 渲染、门）
site/                   生成产物，不提交（site/typora/<id>/ 是适配版）
.gitmodules             子仓库地址
```

## typora 兼容层与判定集

- 位置：兼容层源码在 `typora/compat/src`，编译器在 `typora/compat/tools`，判定语料在 `typora/conformance`。语料所指的原版站点是同级的 `games/<id>/site`，路径由 `typora/compat/tools/paths.mjs` 解析，代码里不要写死绝对路径；独立检出时用 `TYPORA_GAMES_ROOT` 覆盖。
- 只跑它自己的检查：`cd typora; npm ci; npm test`，门见下节。本站构建会为声明了 `"typora": true` 的游戏生成适配版（`site/typora/<id>/` + `site/typora/src/` + `site/typora/compat/src/`），并写进 `games.json` 的 `typoraUrl`。
- 播放器工具栏的 **Typora** 按钮读 `typoraUrl`：有适配版才能点，切换后重新载入页面，按原版 / 适配版渲染；选择记在 `localStorage` 的 `lowpoly:switch`（键名沿用旧值，改名会丢玩家偏好）。
- 判定集看板：`games/switch-lab`（总站里的「机制判定实验室」，仓库名保留）。它只呈现结论：在 `typora/` 跑完判定集后，到该仓库 `npm run refresh`（或 `--collect-only` 只收集）把结论、截图与用例源码收进 `data/`，再 `npm run build` 出 `site/`。刷新过的 `data/` 要一起提交，否则总站构建会因缺少 `data/report.json` 失败。
- `typora/out/`、`typora/verify-output/`、`typora/node_modules/`、`typora/layout-kernel/target/` 是本地产物/依赖，不要提交。
- 不改游戏源码：兼容能力放共享层；确实要在游戏侧改的，先记一条阻断项。
- 改 typora 只动 `typora/` 和登记它所需的总站文件，不碰其他游戏。
- 发布顺序（仅发布节点）：typora 子仓库 commit + push → 总站 `git add typora` bump gitlink → 提交 `main` → 等 CI。
- **迭代期不部署**：日常改 typora 只提交子仓库，不 bump 总站、不推总站、不等 CI；线上看板允许滞后，本地用 `npm run build` + 本地静态服务看效果。发布节点由用户点名或里程碑达门（T0/T1…）决定，一次发布可以攒多个子仓库提交。需要备份时可单独 push typora——它不触发总站部署；但总站 gitlink 在迭代期会显示 `M typora`，这是预期，不要提交，提交前必须确认 typora 已推送。
- 适配版只在游戏子仓库的 `lowpoly.json` 里声明 `"typora": true` 时才生成；目前三款：羊了个羊、打砖块、水果忍者。

## typora 引擎

- 位置：`typora/`（submodule）。**Rust 布局内核 + WebGL2 渲染**，兼容层（DOM shim / 级联 / 事件 / 构建期编译）在 `typora/compat/`，不依赖任何旧仓库。
- 布局内核在 `typora/layout-kernel/`（Rust → `wasm32-unknown-unknown`）。**改内核必须重建 wasm**：`cargo build --release --target wasm32-unknown-unknown --manifest-path typora/layout-kernel/Cargo.toml`，再把 `target/wasm32-unknown-unknown/release/layout_kernel.wasm` 拷到 `typora/layout-kernel/dist/layout_kernel.wasm`；两者要一起提交。
- 接入：游戏仓库 `lowpoly.json` 加 `"typora": true`。总站构建为它生成 `site/typora/<id>/` + `site/typora/src/` + `site/typora/compat/src/` + `site/typora/layout_kernel.wasm`，并写进 `games.json` 的 `typoraUrl`；播放器工具栏的 **Typora** 按钮据此切换。
- 视口取实时 `window.innerWidth/Height`，窗口变化会重排重绘；不要再用构建时烘焙的 `compiled.viewport` 当默认值（那会让内嵌页面永远按构建尺寸排）。
- 只跑它自己的门（在 `typora/` 下，`$env:CHROME` 指向本机 Chrome）：
  - `node tools/conformance-typora.mjs` —— 判定集结论（当前 **136/136**，新增用例从 `next = 141` 取号；`flex-column-text-ink` 作为 LCD 次像素 AA 的观察留在 `conformance/pending/`）
  - `node tools/runtime-layout.mjs --all --emit-dir out/runtime` —— 运行时请求回路（真字体真度量，当前 136/136）
  - `node tools/pixel-probes.mjs` —— 定点像素探针（当前 **69/69**）
  - `node tools/page-diff.mjs [--game <id>] [--width W --height H]` —— 页面级像素差；**必须至少跑两个尺寸**（曾经只跑 800×997，恰好等于构建时烘焙的尺寸，视口不自适应的问题完全不可见）
  - `node tools/frame-budget.mjs` —— 帧预算门：空闲不得重排、点击延迟要对得上原版
  - `node tools/viewport-adapt.mjs` —— 视口自适应门：多尺寸 + 真实 resize；`--break` 可复现旧行为的失败
  - `node tools/hover-check.mjs` —— 真实鼠标悬浮逐像素门
  - `node tools/fly-animation.mjs` —— 飞牌动画门；同时跑 `no-preference` 和 `prefers-reduced-motion: reduce`，并把卡槽矩形与原版 Chrome 对拍（≤1px）、检查落点误差（≤6px）和落点像素（首槽亮、其余槽暗）
  - `node tools/screen-cycle.mjs` —— 页面路径门：菜单 → 玩法说明 → 返回，逐像素确认隐藏/再显示后文字没有丢
  - `node tools/scroll-check.mjs` —— 滚动容器 + `position: sticky` 门：原版对拍滚动后的 sticky/内容位置、真实滚轮和像素
  - `node tools/font-variant-check.mjs` —— 字体 variant 门：`font-variant-numeric` / `font-feature-settings` / `font-kerning` 的宽度与像素对拍
  - `node tools/svg-check.mjs` —— 内联 SVG 门：静态/运行时五种形态的盒子与像素对拍
  - `node tools/mask-check.mjs` —— CSS mask 门：渐变/径向/url 遮罩与 opacity 组合对拍
  - `node tools/container-check.mjs` —— 容器查询门：@container 尺寸/具名/运行期翻转对拍
  - `node tools/multicol-check.mjs` —— 多列布局门：文本/块子盒双侧平衡分发对拍
  - `node tools/layer-check.mjs` —— 静态段纹理与直接绘制逐像素门
  - `node tools/stress-check.mjs --count 400 --backdrop --anim --text --rounds 2` —— 压力/降频门
  - `node tools/wx-smoke.mjs <game>` —— 微信小游戏包冒烟（浏览器 mock wx；三款适配游戏都要 PASS）
  - `npm test` —— 兼容层/动画/滚动/字体/SVG/网格/mask 单测（当前 132/132）
- 当前性能基线（1000×900，真实鼠标连点）：p99 20ms、max 21ms（原版 20/21ms）；首点 5–8ms（空闲；负载下 11–15ms）、首帧 10–11ms、稳定点牌 3.4–6.3ms；空闲 CPU 1.2–1.6ms、GPU 1.7–2.9ms；首屏热启动 381–389ms。`lastFrame` 里有 `frameMs/layoutMs/paintMs/gpuMs/syncLayoutMs/collectMs/drawMs` 可直接定位。
- 已知残差：水果忍者页面对拍 3–4% 基线漂移（其画布动画自身噪声约 2%）；高 DPR、120Hz 真机矩阵、持久 Rust 布局树、画布脏子矩形上传尚未落地。
- 判定语料在 `typora/conformance/`；`conformance/pending/` 放「机制已确诊但还没实现」的用例（登记会让判定集变红），补齐后移进 `cases/` 并按 `next` 取号。
- `typora/golden/` 是原版 Chrome 生成的黄金样本，任何实现都不能自己产出期望值；`typora/out/`、`typora/verify-output/` 是本地产物，不要提交。
- 微信小游戏：入口 `src/page/wx-entry.js`，打包 `node tools/build-wx.mjs <game>`；`compat/src/platform/wx.js` 与 `src/page/wx-globals.js` 提供平台/全局 shim。小游戏 `fetch` 不是标准 Response，wasm 加载必须保留 `arrayBuffer + instantiate` 兜底。
- 发布顺序：typora 子仓库 commit + push → 总站 `git add typora` bump gitlink → 提交 `main` → 等 CI。性能基线、测量入口与优化清单见 `typora/docs/PERFORMANCE.md`。
## audit 项目（GitLab Flow · release-branch 模型，GitHub 托管）

- `audit/` 是独立开源仓 `Fzcpp/audit`（GitHub public，许可证 PolyForm Noncommercial 1.0.0），单一事实源为 `audit/AGENTS.md` §1A 与 `audit/docs/12-WORKFLOW-PR-FLOW.md`；本地 `tower-base-20261224` 是过渡期 Tower 集成基线，最终以 `main` 为唯一长期主干。
- 分支模型（2026-12-25 用户拍板 GitLab Flow）：`main` 唯一长期开发/集成主干（受保护），短命分支从 `main` 切出：`feat/<mission>-<slug>`、`fix/<mission>-<slug>`、`docs/<slug>`、`test/<slug>`、`chore/<slug>`、`ci/<slug>`；合并后自动删除。**不设 `dev`/`develop` 等长期集成分支**（曾建远端 `dev` 已删除）。里程碑发布从 `main` 切受保护 `release/vX.Y`（只接受 backport PR）并打 annotated tag `vX.Y.Z`；**upstream first**——bugfix/hotfix 先合入 `main` 再 cherry-pick 到 release，禁止 release 反向 merge 回 main。
- 提交与合并：Conventional Commits（`type(scope): subject`，带 mission 编号）；`main` 用 merge commit 合入（docs/chore 单提交可 squash）；PR 软上限 ≤400 行。
- 合入流程：短命分支 → PR 到 `main` → 必需状态检查 `scope-guard` 与 `directed-tests`（`.github/workflows/pr-gate.yml`、`audit/tools/pr-gate/`）→ 独立评审结论同步 PR 评论并打 `review-clean`（同账号无法原生 approve，标签门为第一阶段，独立 bot 双人评审为后续升级）→ 串行合并队列 → 合并后自动删分支。
- 状态标签：`coding`、`review-needed`、`changes-requested`、`review-clean`、`ready-to-merge`、`ci-failing`、`blocked`；PR 模板必填 mission、scope、基线 commit、定向测试真实退出码、硬门未改声明与证据分层标签（【代码实证】【估算/推断】【未证实待验】）。硬门阈值零放宽，局部/纯 Node 证据不得写成里程碑硬门全过。
- Tower 映射：worker 完工=PR Ready；reviewer=PR 评论+标签；`tower.merge`=合并队列；过渡期 worker 仍不 push/不开 PR，由 Chief 按 `audit/docs/12-WORKFLOW-PR-FLOW.md` 同步公开仓；推送/评论/标签自动化桥 `tools/pr-gate/pr-bridge.mjs`（M198）完成并评审通过后再切换。token 只从环境变量 `GITHUB_TOKEN`/`GH_TOKEN` 读取，严禁打印、回显或落盘。

## 运行与构建

- 新克隆：`git clone --recurse-submodules ...`。
- 已有克隆：`git submodule update --init --recursive`（或 `npm run submodules`）。
- 本地：`npm run build` → `npm run serve`，打开 `http://127.0.0.1:8765`。
- 只重组总站：`npm run build:fast`（要求各游戏已有 `site/`）。
- 校验目录：`npm run check`。
- 建模工具：`npm i -g sculta-3d`（命令 `sculta`，仓库 https://github.com/wrong-nebula/sculta）；旧包 `forma-3d` / 命令 `forma` 已弃用。只有改 `.forma` 源文件时才需要它，CI 和普通构建不依赖。
- CI：push `main` 触发 `.github/workflows/deploy.yml`；checkout 使用 `submodules: recursive`，然后 `node scripts/build-site.mjs` 执行各游戏的 `npm ci` / `npm run build` / `npm run stage`。
- Node 20+；总站没有 lint/typecheck；typora 有自己的 `npm test`（132/132）和浏览器门。改完必须做浏览器 smoke test；只测自己负责的游戏，全站 smoke test 只在改总站或做接入验收时执行。

## 添加 / 更新游戏

- 添加：先在 GitHub 建独立仓库 `Fzcpp/<id>`，再在总站执行 `git submodule add https://github.com/Fzcpp/<id>.git games/<id>`，提交 `.gitmodules` 和 gitlink。
- 更新：进入 `games/<id>` 拉取子仓库的新提交，回到总站 `git add games/<id>` 并提交；或者 `git submodule update --remote games/<id>` 后提交。
- 总站部署的是 gitlink 指向的提交；子仓库推送后必须回来 bump，否则线上不会更新。

## GitHub 凭证与发布

- 所有会话统一通过环境变量 `GITHUB_TOKEN`（同值别名 `GH_TOKEN`）读取 GitHub 凭据，可直接用它操作 `Fzcpp` 下的 GitHub 仓库：REST API（读仓库/PR/issue、开 PR、查 `mergeable`/`head.sha`、squash 合并、删分支、建仓库）、`git fetch/push` 等。使用前先确认 `process.env.GITHUB_TOKEN || process.env.GH_TOKEN` 存在；身份验证只调用 `GET /user` 并只输出 `login` 或布尔值，**禁止**打印、回显或以任何形式写入仓库/`.env`/`lowpoly.json`/脚本/README/AGENTS/提交信息/日志/截图/对话输出。
- 用法示例（Git Bash，命令里用环境变量引用，不落地明文）：
  - REST：`curl -sS -H "Authorization: Bearer $GITHUB_TOKEN" -H "User-Agent: agent" -H "Accept: application/vnd.github+json" https://api.github.com/user`；Node 用 `fetch(..., { headers: { Authorization: 'Bearer ' + process.env.GITHUB_TOKEN, 'User-Agent': 'agent' } })`。
  - `git push`（Basic extraheader 仅经子进程临时环境变量注入，不改 global config）：`GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 -w0)" git push origin HEAD:<branch>`。不要把 token 拼进 remote URL。
- 设置或更换令牌：在总站根目录运行 `.\scripts\set-github-token.ps1`，按提示粘贴新的 PAT；脚本会先调用 `/user` 验证，再写入 Windows 用户环境变量，不落盘。移除用 `.\scripts\set-github-token.ps1 -Remove`。
- OpenCode 的服务进程不会自动刷新用户环境变量：对已经运行的会话，在命令开头 dot-source `. .\scripts\use-github-token.ps1`；重启 OpenCode 后新会话自动继承。不要在仓库里寻找令牌。
- 推荐使用 fine-grained PAT，只授权 `Fzcpp` 下的 Contents / Workflows 读写；需要临时建仓库时再开 Administration。当前令牌由用户维护，agent 只通过环境变量/脚本使用，不读取、复制或转存明文。
- GitHub API 使用 `Authorization: Bearer $GITHUB_TOKEN`（或同值 `GH_TOKEN`）并带 `User-Agent`；git push 使用临时 Authorization header 或 credential helper，不要把 token 拼进 remote URL。
- 建新仓库：`POST /user/repos`，`auto_init=false`，再 push 本地仓库，最后登记 `.gitmodules` 和 gitlink。发布流程：子仓库 commit/push → 总站 `git add games/<id>` bump gitlink → push main → `Deploy game hub`。
- 安全事件：如果令牌出现在任何输出、日志或截图中，立即在 GitHub `Settings → Developer settings → Personal access tokens` 吊销，生成新的最小权限令牌，运行 `set-github-token.ps1` 更新，并清理泄露载体。

## 入口与接线

- `hub/index.html` 是总站结构；`hub/hub.css` 是视觉；`hub/hub.js` 负责读取 `games.json`、渲染卡片、hash 路由、iframe 生命周期、返回按钮、全屏和键盘 Esc。
- `scripts/build-site.mjs` 读取 `games/*/lowpoly.json`，按 `build` 配置或 `package.json` 默认脚本构建，复制到 `site/games/<id>/`，再生成 `site/games.json`、复制 hub 资源和公开的 `lowpoly.schema.json`。
- 总站部署在 `/lowpoly-game/` 子路径下，所有资源必须用相对路径；不要写死 `/games/...`。
- 修改 `hub/hub.css` 或 `hub/hub.js` 后，记得 bump `hub/index.html` 里对应的 `?v=`。

## 验证方式

按会话负责的范围验证，不要每次都跑全站：

- **游戏会话**（只改 `games/<id>`）：进入该子仓库，按它的 `AGENTS.md` 执行构建和浏览器 smoke test；确认 `git submodule status games/<id>` 正常、该游戏自己的 CI 成功、gitlink 指向的提交已推送。
- **typora 会话**（只改 `typora/`）：至少跑判定集、像素探针、页面差两个尺寸、帧预算、视口自适应、悬浮、飞牌、页面路径（`check:screens`）、图层门和三款 wx-smoke；改内核必须重建 wasm 并一起提交；判定语料要动时改 `typora/conformance/`（编号只追加）。压力门在改布局/绘制/事件路径时也要跑。
- **总站会话**（改 `hub/`、`scripts/`、`.gitmodules` 或做接入验收）：才执行全站 `npm run build`，并检查 `site/index.html`、`site/games.json`、`site/games/<id>/game.html`、`site/lowpoly.schema.json` 都存在。
- **全站 smoke test**：打开总站，卡片出现；点击进入 iframe 游戏可玩；顶栏「返回游戏列表」、浏览器后退、`Esc` 都能返回且 iframe 停止；全屏、重载、新标签页、深链 `#/game/<id>` 可用；控制台无报错；窄屏不溢出。
- **浏览器标签管理**：测试时不要一直开新网页/新标签堆叠。尽量复用当前标签页；确需打开新页面时，先把已经用完、不再需要的旧标签关掉（用 browser 的关闭标签能力），同一时间只保留必要的少数几个标签，避免标签越积越多、相互干扰。
- 子仓库自己的 CI 必须成功。

修改 boxhead 时，进入 `games/boxhead`，按它的 AGENTS.md 执行：single/coop/dm、18 关、血迹、连杀倍率、HUD、完整菜单流程。

## 进一步文档

`README.md`、`docs/GAME_SPEC.md`、[Fzcpp/boxhead](https://github.com/Fzcpp/boxhead) 的 README 和 MECHANICS_AUDIT.md。
