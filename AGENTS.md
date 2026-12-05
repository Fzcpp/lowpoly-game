# AGENTS.md — lowpoly-game 总站

## 项目定位

`lowpoly-game` 是游戏厅总站：根目录负责「游戏列表 + 内嵌运行器 + 统一构建部署」，每个具体游戏都是一个**独立 git 仓库**，通过 submodule 挂在 `games/<id>`。

当前游戏：

- `games/boxhead` → [Fzcpp/boxhead](https://github.com/Fzcpp/boxhead)（盒子头 3D）
- 游戏自身的规则、构建和开发约束以 [`games/boxhead/AGENTS.md`](games/boxhead/AGENTS.md) 为准；改 boxhead 前先读那一份。

## 硬约束

- 总站 UI 和文案保持全中文。视觉风格是深色低多边形 / 街机，不引入前端框架和外部字体。
- 总站只通过 `games.json` 和子仓库里的 `lowpoly.json` 发现游戏，不在 `hub.js` 里硬编码游戏列表。
- 游戏源码只放在游戏自己的仓库里；总站只保留 `.gitmodules` 和 `games/<id>` 的 gitlink，不要把游戏源码重新提交进总站。
- 新游戏必须遵守 [`docs/GAME_SPEC.md`](docs/GAME_SPEC.md)：独立仓库、静态产物、相对路径、可 iframe 嵌入、构建输出到游戏仓库的 `site/`。
- 总站的 CI、本地构建都依赖 submodule 已初始化；提交前确认 `git submodule status` 正常。
- 不提交 `node_modules/`、`site/`、构建缓存；各游戏子仓库的 `.gitignore` 继续生效。
- 版权边界：总站和每个游戏分别说明素材来源；原作 SWF、反编译输出、参考图等研究资料不进 GitHub。
- 游戏在 iframe 内通过 `postMessage({ type: 'lowpoly:exit' })` 请求返回列表；总站监听并负责关闭。不要让游戏直接改 `window.top.location`。

## 目录

```text
hub/                    总站静态页面（index.html / hub.css / hub.js）
scripts/build-site.mjs  发现 games/*、执行构建、组装 site/
docs/GAME_SPEC.md       子游戏接入规范
docs/lowpoly.schema.json
games/<id>/             独立游戏仓库的 git submodule
site/                   生成产物，不提交
.gitmodules             子仓库地址
```

## 运行与构建

- 新克隆：`git clone --recurse-submodules ...`。
- 已有克隆：`git submodule update --init --recursive`（或 `npm run submodules`）。
- 本地：`npm run build` → `npm run serve`，打开 `http://127.0.0.1:8765`。
- 只重组总站：`npm run build:fast`（要求各游戏已有 `site/`）。
- 校验目录：`npm run check`。
- CI：push `main` 触发 `.github/workflows/deploy.yml`；checkout 使用 `submodules: recursive`，然后 `node scripts/build-site.mjs` 执行各游戏的 `npm ci` / `npm run build` / `npm run stage`。
- Node 20+；没有 lint、typecheck 或自动化测试。改完必须做浏览器 smoke test。

## 添加 / 更新游戏

- 添加：先在 GitHub 建独立仓库 `Fzcpp/<id>`，再在总站执行 `git submodule add https://github.com/Fzcpp/<id>.git games/<id>`，提交 `.gitmodules` 和 gitlink。
- 更新：进入 `games/<id>` 拉取子仓库的新提交，回到总站 `git add games/<id>` 并提交；或者 `git submodule update --remote games/<id>` 后提交。
- 总站部署的是 gitlink 指向的提交；子仓库推送后必须回来 bump，否则线上不会更新。

## 入口与接线

- `hub/index.html` 是总站结构；`hub/hub.css` 是视觉；`hub/hub.js` 负责读取 `games.json`、渲染卡片、hash 路由、iframe 生命周期、返回按钮、全屏和键盘 Esc。
- `scripts/build-site.mjs` 读取 `games/*/lowpoly.json`，按 `build` 配置或 `package.json` 默认脚本构建，复制到 `site/games/<id>/`，再生成 `site/games.json`、复制 hub 资源和公开的 `lowpoly.schema.json`。
- 总站部署在 `/lowpoly-game/` 子路径下，所有资源必须用相对路径；不要写死 `/games/...`。
- 修改 `hub/hub.css` 或 `hub/hub.js` 后，记得 bump `hub/index.html` 里对应的 `?v=`。

## 验证方式

浏览器 smoke test：

1. `git submodule status` 有 `games/boxhead`，`npm run build` 成功，`site/index.html`、`site/games.json`、`site/games/boxhead/game.html`、`site/lowpoly.schema.json` 都存在。
2. 打开总站，卡片出现；点击进入 iframe，游戏菜单可见。
3. 顶栏「返回游戏列表」、浏览器后退都能回到列表；顶栏聚焦时 `Esc` 也可返回，且 iframe 停止运行。
4. 全屏、重载、新标签页打开可用。
5. 直接访问带 `#/game/boxhead` 的深链能自动打开游戏。
6. 控制台无报错；窄屏下卡片和播放器顶栏不溢出。
7. 子仓库自己的 CI（`Fzcpp/boxhead` 的 Build check）成功。

修改 boxhead 时，进入 `games/boxhead`，按它的 AGENTS.md 执行：single/coop/dm、18 关、血迹、连杀倍率、HUD、完整菜单流程。

## 进一步文档

`README.md`、`docs/GAME_SPEC.md`、[Fzcpp/boxhead](https://github.com/Fzcpp/boxhead) 的 README 和 MECHANICS_AUDIT.md。
