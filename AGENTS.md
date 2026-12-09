# AGENTS.md — lowpoly-game 总站

## 项目定位

`lowpoly-game` 是游戏厅总站：根目录负责「游戏列表 + 内嵌运行器 + 统一构建部署」，每个具体游戏都是一个**独立 git 仓库**，通过 submodule 挂在 `games/<id>`。

当前游戏：

- `games/boxhead` → [Fzcpp/boxhead](https://github.com/Fzcpp/boxhead)（盒子头 3D）
- `games/metro-dash` → [Fzcpp/metro-dash](https://github.com/Fzcpp/metro-dash)（地铁疾跑 3D）
- `games/fruit-ninja` → [Fzcpp/fruit-ninja](https://github.com/Fzcpp/fruit-ninja)（水果忍者 · 三模式切水果）
- `games/brick-breaker` → [Fzcpp/brick-breaker](https://github.com/Fzcpp/brick-breaker)（打砖块 · 霓虹弹球）
- `games/crossy-road` → [Fzcpp/crossy-road](https://github.com/Fzcpp/crossy-road)（天天过马路 3D · Crossy Road 复刻）
- `games/clash-royale` → [Fzcpp/clash-royale](https://github.com/Fzcpp/clash-royale)（皇室战争 3D · 八卡圣水卡牌对战）
- `games/flippy-knife` → [Fzcpp/flippy-knife](https://github.com/Fzcpp/flippy-knife)（飞刀翻转 · 四模式时机挑战）
- `games/switch-lab` → [Fzcpp/switch-lab](https://github.com/Fzcpp/switch-lab)（机制判定实验室 · 判定集看板，工具页而非游戏）
- `switch/` → [Fzcpp/switch](https://github.com/Fzcpp/switch)（适配框架 v1：同一份原版 HTML/CSS/JS 生成浏览器无 DOM 版与微信小游戏版）
- `typora/` → [Fzcpp/typora](https://github.com/Fzcpp/typora)（适配框架 v2：Rust 布局内核 + WebGL2；已接入羊了个羊、打砖块、水果忍者）
- 每个游戏自身的规则、构建和开发约束以该游戏目录的 `AGENTS.md` 为准；改某个游戏前先读那一份。

## 硬约束

- 总站 UI 和文案保持全中文。视觉风格是深色低多边形 / 街机，不引入前端框架和外部字体。
- 总站只通过 `games.json` 和子仓库里的 `lowpoly.json` 发现游戏，不在 `hub.js` 里硬编码游戏列表。
- 游戏源码只放在游戏自己的仓库里；总站只保留 `.gitmodules` 和 `games/<id>` 的 gitlink，不要把游戏源码重新提交进总站。
- 新游戏必须遵守 [`docs/GAME_SPEC.md`](docs/GAME_SPEC.md)：独立仓库、静态产物、相对路径、可 iframe 嵌入、构建输出到游戏仓库的 `site/`。
- 总站的 CI、本地构建都依赖 submodule 已初始化；提交前确认 `git submodule status` 正常。
- 不提交 `node_modules/`、`site/`、构建缓存；各游戏子仓库的 `.gitignore` 继续生效。
- `switch/` 只放适配框架：不复制游戏源码，不提交它的 `build/`、`verify-output/`、`node_modules/`。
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
switch/                 适配框架 v1 的 git submodule（源码、工具、测试、判定语料）
typora/                 适配框架 v2 的 git submodule（Rust 内核 layout-kernel/、WebGL2 渲染、门）
site/                   生成产物，不提交（site/switch/<id>/、site/typora/<id>/ 都是适配版）
.gitmodules             子仓库地址
```

## switch 适配框架

- 位置：`switch/`（submodule）。语料是同级的 `games/<id>/site`，由 `switch/tools/paths.mjs` 解析成 `../games`，代码里不要写死绝对路径；独立检出时用 `SWITCH_GAMES_ROOT` 覆盖。
- 只跑它自己的检查：`cd switch; npm ci; node --test test/*.test.js`，对拍用 `node tools/verify-game.mjs <id>`（需要静态服务：参考页取 `/games/<id>/site/`，适配产物取 `/switch/build/<id>/`；可用 `SWITCH_REF_BASE` / `SWITCH_ADAPTED_BASE` 指向同一个服务器）。对拍输出两个像素比：`paint`（盖掉字形盒后的盒模型/绘制差，判定用它）和 `glyph`（含字形的整帧差，仅作参考——canvas 与 DOM 的栅格器不同）。
- 总站构建调它时用 `--runtime-prefix ../src`：产物落在 `site/switch/<id>/`，运行时从同级的 `site/switch/src/` 导入。
- 机制判定集：`cd switch; node tools/conformance.mjs`。一页一机制（`switch/conformance/cases/<id>/`），逐例输出 `paint`/`glyph` 两个像素比、矩形偏差、文本与结构差异；`--only=<id>` 只跑单个。新机制先加用例（跑到 FAIL 证明用例有牙齿），再改实现。
- 判定集看板：`games/switch-lab`（总站里的「机制判定实验室」）。它只呈现结论：在 `switch/` 跑完判定集后，到该仓库 `npm run refresh`（或 `--collect-only` 只收集）把结论、截图与用例源码收进 `data/`，再 `npm run build` 出 `site/`。刷新过的 `data/` 要一起提交，否则总站构建会因缺少 `data/report.json` 失败。
- `switch/verify-output/`、`switch/build/`、`switch/build-conformance/` 是本地对拍产物，已在 switch 仓库里忽略；不要提交。
- 不改游戏源码：兼容能力放共享层；确实要在游戏侧改的，先记一条阻断项。
- 改 switch 只动 `switch/` 和登记它所需的总站文件，不碰其他游戏。
- 发布顺序（仅发布节点）：switch 子仓库 commit + push → 总站 `git add switch` bump gitlink → 提交 `main` → 等 CI。
- **迭代期不部署**：日常改 switch / typora 只提交子仓库，不 bump 总站、不推总站、不等 CI；线上看板允许滞后，本地用 `npm run build` + 本地静态服务看效果。发布节点由用户点名或里程碑达门（T0/T1…）决定，一次发布可以攒多个子仓库提交。需要备份时可单独 push switch——它不触发总站部署；但总站 gitlink 在迭代期会显示 `M switch`，这是预期，不要提交，提交前必须确认 switch 已推送。
- 总站 CI 不构建 switch 的测试；但会为声明了 `"switch": true` 的游戏生成适配版（`site/switch/<id>/` + `site/switch/src/`），并写进 `games.json` 的 `switchUrl`。
- 播放器工具栏的 **Typora** 按钮读 `typoraUrl`（没有时才退回 `switchUrl`）：有适配版才能点，切换后重新载入页面，按原版 / 适配版渲染；选择记在 `localStorage` 的 `lowpoly:switch`。
- 适配版只在游戏子仓库的 `lowpoly.json` 里声明 `"typora": true`（或旧的 `"switch": true`）时才生成；目前三款：羊了个羊、打砖块、水果忍者。

## typora 引擎

- 位置：`typora/`（submodule）。**Rust 布局内核 + WebGL2 渲染**，兼容层（DOM shim / 级联 / 事件 / 构建期编译）仍复用 `switch/src`。
- 布局内核在 `typora/layout-kernel/`（Rust → `wasm32-unknown-unknown`）。**改内核必须重建 wasm**：`cargo build --release --target wasm32-unknown-unknown --manifest-path typora/layout-kernel/Cargo.toml`，再把 `target/wasm32-unknown-unknown/release/layout_kernel.wasm` 拷到 `typora/layout-kernel/dist/layout_kernel.wasm`；两者要一起提交。
- 接入：游戏仓库 `lowpoly.json` 加 `"typora": true`。总站构建为它生成 `site/typora/<id>/` + `site/typora/src/` + `site/typora/layout_kernel.wasm`，并写进 `games.json` 的 `typoraUrl`；播放器工具栏的 **Typora** 按钮据此切换。
- 视口取实时 `window.innerWidth/Height`，窗口变化会重排重绘；不要再用构建时烘焙的 `compiled.viewport` 当默认值（那会让内嵌页面永远按构建尺寸排）。
- 只跑它自己的门（在 `typora/` 下，`$env:CHROME` 指向本机 Chrome）：
  - `node tools/conformance-typora.mjs` —— 判定集结论（当前 **97/97**）
  - `node tools/runtime-layout.mjs --all --emit-dir out/runtime` —— 运行时请求回路（真字体真度量，当前 96/97）
  - `node tools/page-diff.mjs [--game <id>] [--width W --height H]` —— 页面级像素差；**必须至少跑两个尺寸**（曾经只跑 800×997，恰好等于构建时烘焙的尺寸，视口不自适应的问题完全不可见）
  - `node tools/frame-budget.mjs` —— 帧预算门：空闲不得重排、点击延迟要对得上原版
  - `node tools/viewport-adapt.mjs` —— 视口自适应门：多尺寸 + 真实 resize；`--break` 可复现旧行为的失败
- 判定语料与 `switch` 共用；`switch/conformance/pending/` 放「机制已确诊但 v1 还没实现」的用例（登记会让 v1 变红），补齐后移进 `cases/` 并按 `next` 取号。
- `typora/golden/` 是原版 Chrome 生成的黄金样本，任何实现都不能自己产出期望值；`typora/out/`、`typora/verify-output/` 是本地产物，不要提交。
- 发布顺序与 switch 相同：typora 子仓库 commit + push → 总站 `git add typora` bump gitlink → 提交 `main` → 等 CI。
## 运行与构建

- 新克隆：`git clone --recurse-submodules ...`。
- 已有克隆：`git submodule update --init --recursive`（或 `npm run submodules`）。
- 本地：`npm run build` → `npm run serve`，打开 `http://127.0.0.1:8765`。
- 只重组总站：`npm run build:fast`（要求各游戏已有 `site/`）。
- 校验目录：`npm run check`。
- 建模工具：`npm i -g sculta-3d`（命令 `sculta`，仓库 https://github.com/wrong-nebula/sculta）；旧包 `forma-3d` / 命令 `forma` 已弃用。只有改 `.forma` 源文件时才需要它，CI 和普通构建不依赖。
- CI：push `main` 触发 `.github/workflows/deploy.yml`；checkout 使用 `submodules: recursive`，然后 `node scripts/build-site.mjs` 执行各游戏的 `npm ci` / `npm run build` / `npm run stage`。
- Node 20+；没有 lint、typecheck 或自动化测试。改完必须做浏览器 smoke test；只测自己负责的游戏，全站 smoke test 只在改总站或做接入验收时执行。

## 添加 / 更新游戏

- 添加：先在 GitHub 建独立仓库 `Fzcpp/<id>`，再在总站执行 `git submodule add https://github.com/Fzcpp/<id>.git games/<id>`，提交 `.gitmodules` 和 gitlink。
- 更新：进入 `games/<id>` 拉取子仓库的新提交，回到总站 `git add games/<id>` 并提交；或者 `git submodule update --remote games/<id>` 后提交。
- 总站部署的是 gitlink 指向的提交；子仓库推送后必须回来 bump，否则线上不会更新。

## GitHub 凭证与发布

- 所有会话统一通过用户级环境变量 `GH_TOKEN` / `GITHUB_TOKEN` 读取 GitHub 凭据（两者同值）。**禁止**把令牌明文写进仓库、`.env`、`lowpoly.json`、脚本、README/AGENTS、提交信息、日志、截图或对话输出；需要验证时只输出账号名或布尔值。
- 设置或更换令牌：在总站根目录运行 `.\scripts\set-github-token.ps1`，按提示粘贴新的 PAT；脚本会先调用 `/user` 验证，再写入 Windows 用户环境变量，不落盘。移除用 `.\scripts\set-github-token.ps1 -Remove`。
- OpenCode 的服务进程不会自动刷新用户环境变量：对已经运行的会话，在命令开头 dot-source `. .\scripts\use-github-token.ps1`；重启 OpenCode 后新会话自动继承。不要在仓库里寻找令牌。
- 推荐使用 fine-grained PAT，只授权 `Fzcpp` 下的 Contents / Workflows 读写；需要临时建仓库时再开 Administration。当前令牌由用户维护，agent 只通过环境变量/脚本使用，不读取、复制或转存明文。
- GitHub API 使用 `Authorization: Bearer $env:GH_TOKEN` 并带 `User-Agent`；git push 使用临时 Authorization header 或 credential helper，不要把 token 拼进 remote URL。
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
- **typora 会话**（只改 `typora/`）：跑它自己的四道门（判定集 / 运行时表 / 帧预算 / 视口自适应），页面差至少两个尺寸；改内核必须重建 wasm 并一起提交；判定语料要动时改 `switch/conformance/`（编号只追加）。
- **总站会话**（改 `hub/`、`scripts/`、`.gitmodules` 或做接入验收）：才执行全站 `npm run build`，并检查 `site/index.html`、`site/games.json`、`site/games/<id>/game.html`、`site/lowpoly.schema.json` 都存在。
- **全站 smoke test**：打开总站，卡片出现；点击进入 iframe 游戏可玩；顶栏「返回游戏列表」、浏览器后退、`Esc` 都能返回且 iframe 停止；全屏、重载、新标签页、深链 `#/game/<id>` 可用；控制台无报错；窄屏不溢出。
- **浏览器标签管理**：测试时不要一直开新网页/新标签堆叠。尽量复用当前标签页；确需打开新页面时，先把已经用完、不再需要的旧标签关掉（用 browser 的关闭标签能力），同一时间只保留必要的少数几个标签，避免标签越积越多、相互干扰。
- 子仓库自己的 CI 必须成功。

修改 boxhead 时，进入 `games/boxhead`，按它的 AGENTS.md 执行：single/coop/dm、18 关、血迹、连杀倍率、HUD、完整菜单流程。

## 进一步文档

`README.md`、`docs/GAME_SPEC.md`、[Fzcpp/boxhead](https://github.com/Fzcpp/boxhead) 的 README 和 MECHANICS_AUDIT.md。
