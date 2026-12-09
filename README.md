# LOWPOLY 游戏厅

一个用 GitHub Pages 托管的低多边形 / 独立小游戏合集。总站只做三件事：

- 展示游戏列表；
- 在总站里内嵌运行每个子仓库的游戏；
- 提供统一的「返回游戏列表」、重载、全屏和新标签页打开。

- 线上地址：<https://fzcpp.github.io/lowpoly-game/>
- 仓库地址：<https://github.com/Fzcpp/lowpoly-game>
- 适配框架 v1：<https://github.com/Fzcpp/switch>（挂在 `switch/`，把同一份原版站点编译成无 DOM 运行时）
- 适配框架 v2：<https://github.com/Fzcpp/typora>（挂在 `typora/`，Rust 布局内核 + WebGL2；总站工具栏的 **Typora** 按钮切它）

## 现有游戏

每个游戏都是一个独立 git 仓库，通过 submodule 挂在 `games/<id>`。

| 游戏 | 子仓库 | 状态 | 说明 |
| --- | --- | --- | --- |
| 盒子头 3D | [Fzcpp/boxhead](https://github.com/Fzcpp/boxhead) | 可玩 | Boxhead 2Play 的 3D 复刻，单人 / 合作 / 死斗 |
| 地铁疾跑 3D | [Fzcpp/metro-dash](https://github.com/Fzcpp/metro-dash) | 可玩 | 原创低多边形三车道无尽跑酷，键盘 / 触摸操作 |
| 水果忍者 | [Fzcpp/fruit-ninja](https://github.com/Fzcpp/fruit-ninja) | 可玩 | 低多边形切水果复刻，经典 / 街机 / 禅意三种模式，连斩与特殊香蕉 |
| 打砖块 | [Fzcpp/brick-breaker](https://github.com/Fzcpp/brick-breaker) | 可玩 | 低多边形霓虹打砖块，两关制：热身关 + 破阵/过载/核心三阶段综合挑战 |
| 天天过马路 3D | [Fzcpp/crossy-road](https://github.com/Fzcpp/crossy-road) | 可玩 | Crossy Road 低多边形复刻，无尽跳跃、车流河流、8 名角色收集 |
| 皇室战争 3D | [Fzcpp/clash-royale](https://github.com/Fzcpp/clash-royale) | 可玩 | 非官方低模卡牌塔防复刻，八卡圣水循环、双塔与国王塔、三档 AI、完整加时赛 |

## 适配框架 switch / typora

`switch/` 是本仓库的子模块，目标是把 `games/<id>/site` 里的原版 HTML/CSS/JS 直接跑在没有 DOM 的宿主上（先浏览器 canvas，再微信小游戏），而不是改写游戏源码。

```powershell
cd switch
npm ci
node --test test/*.test.js
node tools/verify-game.mjs brick-breaker   # 构建 + 与参考页对拍
```

对拍需要一个静态服务器：参考页用 `/games/<id>/site/`，适配产物用 `/switch/build/<id>/`，默认地址可用 `SWITCH_REF_BASE`、`SWITCH_ADAPTED_BASE` 覆盖。switch 有自己的 CI，总站构建不会碰它。

`typora/` 是 v2：布局换成 Rust 内核（`layout-kernel/`，编译成 wasm）、绘制换成 WebGL2，兼容层仍复用 `switch/src`。已在羊了个羊、打砖块、水果忍者三款上线，页面级像素差（1440×900）分别是 0.36% / 1.89% / 11.86%。

```powershell
cd typora
node tools/conformance-typora.mjs     # 判定集结论（97/97）
node tools/frame-budget.mjs           # 帧预算门
node tools/viewport-adapt.mjs         # 视口自适应门（多尺寸 + 真实 resize）
```

改 `typora/layout-kernel/` 后必须重建 wasm 并一起提交；判定语料在 `switch/conformance/`（编号只追加，未登记用例会被 runner 拒绝）。详见 `typora/README.md` 与根目录 `AGENTS.md` 的「typora 引擎」一节。

## 本地运行

需要 Node.js 20+。Python 只用于起一个静态服务器。

首次克隆时把子仓库一起拉下来：

```powershell
git clone --recurse-submodules https://github.com/Fzcpp/lowpoly-game.git
cd lowpoly-game
npm run build
npm run serve
```

已经克隆过、但 `games/` 下没有内容时：

```powershell
git submodule update --init --recursive
# 或
npm run submodules
```

然后：

```powershell
npm run build     # 构建所有游戏 + 总站，输出到 site/
npm run serve     # http://127.0.0.1:8765
```

第一次构建会在每个游戏子仓库里执行安装和打包；之后想跳过游戏构建、只重新生成总站时：

```powershell
npm run build:fast
```

只想检查 `lowpoly.json` 和封面是否合法：

```powershell
npm run check
```

## 目录

```text
lowpoly-game/
├─ hub/                        总站页面（原生 HTML/CSS/JS）
│  ├─ index.html
│  ├─ hub.css
│  ├─ hub.js
│  └─ assets/
├─ games/
│  ├─ boxhead/                 git submodule → Fzcpp/boxhead
│  └─ metro-dash/              git submodule → Fzcpp/metro-dash
├─ scripts/
│  └─ build-site.mjs           发现游戏、构建、组装 site/
├─ docs/
│  ├─ GAME_SPEC.md             子游戏接入规范
│  └─ lowpoly.schema.json      公开 schema：/lowpoly-game/lowpoly.schema.json
├─ .github/workflows/
│  ├─ deploy.yml               push main 自动部署 Pages（含 submodules）
│  └─ ci.yml                   PR 构建检查
├─ .gitmodules
└─ package.json
```

## 添加一个游戏

1. 新建独立仓库 `Fzcpp/<id>`，游戏源码放在仓库根目录，遵守 [docs/GAME_SPEC.md](docs/GAME_SPEC.md)。
2. 在该仓库里提供 `lowpoly.json`、封面，并让 `npm run stage` 输出到 `site/`。
3. 在总站把子仓库挂进来：

```powershell
git submodule add https://github.com/Fzcpp/<id>.git games/<id>
```

4. 回到总站根目录跑 `npm run build`，游戏会自动出现在列表里。
5. 提交 `.gitmodules` 和 `games/<id>` 这个 gitlink。

完整字段、构建契约和 iframe 约定见 [docs/GAME_SPEC.md](docs/GAME_SPEC.md)。

## 更新子游戏

子游戏在它自己的仓库里开发、提交、推送。总站更新到子仓库的新提交：

```powershell
cd games/boxhead
git pull origin main
cd ../..
git add games/boxhead
git commit -m "更新盒子头到最新版本"
git push
```

也可以从总站直接拉取子仓库默认分支：

```powershell
git submodule update --remote games/boxhead
git add games/boxhead
git commit -m "更新盒子头到最新版本"
git push
```

总站部署的是**子仓库指针指向的那个提交**，所以子仓库推送后，记得回来 bump 一次 gitlink。

## 部署

推送到 `main` 后，[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) 会：

1. checkout 总站，并递归拉取所有 submodule；
2. 逐个构建 `games/*`；
3. 生成总站 `site/index.html`、`site/games.json` 和 `site/lowpoly.schema.json`；
4. 上传并部署到 GitHub Pages。

仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions** 即可。

## 约定

- 总站界面保持中文。
- 游戏源码只放在游戏自己的仓库里；总站只保留 `games/<id>` 的 gitlink。
- 游戏必须是纯静态产物，用相对路径引用资源，能放在 `/lowpoly-game/games/<id>/` 下运行。
- 游戏应支持被 iframe 嵌入，并允许全屏和音频。
- 不把 `node_modules/`、`site/`、构建缓存或原作研究资料提交进仓库。
- 每个游戏仓库保留自己的 `AGENTS.md`、`README.md`、CI 和版权说明。

## 版权

总站代码为学习用途。每个游戏的版权、素材来源和授权状态以对应游戏仓库的说明为准。盒子头 3D 是非官方、非商业的复刻项目，详见 [Fzcpp/boxhead](https://github.com/Fzcpp/boxhead)。
