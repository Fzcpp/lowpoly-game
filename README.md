# LOWPOLY 游戏厅

一个用 GitHub Pages 托管的低多边形 / 独立小游戏合集。总站只做三件事：

- 展示游戏列表；
- 在总站里内嵌运行每个子仓库的游戏；
- 提供统一的「返回游戏列表」、重载、全屏和新标签页打开。

- 线上地址：<https://fzcpp.github.io/lowpoly-game/>
- 仓库地址：<https://github.com/Fzcpp/lowpoly-game>
- 新一代渲染引擎 audit（开源，PolyForm Noncommercial 1.0.0）：<https://github.com/Fzcpp/audit>（挂在根目录 submodule `audit/`，为总站游戏提供 **Audit** 适配预览；其实验看板见下方「Audit 实验看板」）
- 基线适配引擎 typora：<https://github.com/Fzcpp/typora>（挂在 `typora/`，仅保留作判定集/基线参考；总站不再生成 Typora 游戏适配版）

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
| 飞刀翻转 | [Fzcpp/flippy-knife](https://github.com/Fzcpp/flippy-knife) | 可玩 | 四模式时机挑战，飞刀翻转、连击与低多边形场景 |
| 羊了个羊 3D | [Fzcpp/sheep-sheep](https://github.com/Fzcpp/sheep-sheep) | 可玩 | 叠层三消复刻，16 种图案、七格卡槽、飞牌/消除/道具与 3D 浏览 |
| 随机骰子 3D | [Fzcpp/random-dice](https://github.com/Fzcpp/random-dice) | 可玩 | 5×3 骰子组合、强袭与 AI 对手的回合制骰子对战 |
| 机制判定实验室 | [Fzcpp/switch-lab](https://github.com/Fzcpp/switch-lab) | 工具页 | 判定集看板，展示 typora 与原版逐例像素/盒差异 |
| Audit 实验看板 | [Fzcpp/audit-lab](https://github.com/Fzcpp/audit-lab) | 工具页 | audit 引擎的模板覆盖、基线分歧与门禁实测数据看板 |

## 播放器 Audit 开关

播放器工具栏的开关已从 **Typora** 改为 **Audit**：只保留「原版」和「Audit 适配版」两份，不再构建或保留 `site/typora/`、`typoraUrl`。

- 打开游戏默认是原版（`game.url`）；点击 **Audit** 开关立即重新加载 iframe 到 Audit 适配版（`game.auditUrl`，即 `audit/<id>/index.html`），再点一次切回原版。偏好记在 `localStorage` 的 `lowpoly:audit-switch`。
- Audit 适配页由 `audit/tools/browser-adapter/build-game-adapter.mjs` 在构建期离线生成：从该游戏的真实组件模板提取 `mountir-bundle/1` 场景（水果忍者、随机骰子这类纯代码构建 UI 而没有 HTML 模板字符串的游戏会走基础场景，并在页面与数据里如实标注），浏览器里加载 `audit` 自有 Rust 布局内核（own-rust wasm，已随子模块提交，无需 CI 编 Rust）与 WebGL2 画布渲染，支持窗口 resize。
- **能力边界**：这是组件模板的渲染预览，不是完整游戏玩法的替代品；页面顶部信息条会明确写出「组件模板渲染预览（玩法交互未接入）」，并提供「切回原版」和「返回游戏厅」入口。
- 本地构建：`audit/` 是根目录 git submodule，拉取或构建前先 `git submodule update --init --recursive`（`node scripts/build-site.mjs` 会直接用它，无需 `npm ci --prefix typora`）。

## Audit 适配自动同步

只要总站 `audit` gitlink 被 bump（人工 `git add audit`，或 `.github/workflows/sync-audit.yml` 自动开 bump PR 并合入），CI 会自动用 audit 子模块构建 9 款 AIR1 适配页（boxhead、metro-dash、fruit-ninja、brick-breaker、crossy-road、clash-royale、flippy-knife、sheep-sheep、random-dice），经 `scripts/check-audit-site.mjs` 静态校验后，再由 `Deploy game hub` 部署；浏览器视觉/变异门在 `audit-tencent` 周期跑，不阻塞 Actions。任何一步失败 CI 直接红，不静默跳过、也不静默关掉某款游戏的 Audit 开关。

- `scripts/build-site.mjs`：`audit:true`（或兼容旧 `typora:true`）游戏适配构建 fail-closed——缺构建器/统一核心 audit_core.wasm 与 .wasm.br、构建失败、缺 `<id>/index.html` 或 `scene.json`（schema 必须为 `audit-air1-project/2`）、缺共享 `site/audit/__engine/` 都直接退出 1；成功才写 `games.json` 的 `auditUrl`，且 9 款都有 auditUrl 并文件存在才通过完整性断言。
- `scripts/check-audit-site.mjs`：对已构建的 `site/` 做静态严格校验（9 款 index/scene schema、统一核心 audit_core.wasm 与 .wasm.br 与 web boot、`game/<scene.entry>`，并拒绝旧 `__audit/overlay.mjs` 标记）；`--browser` 可选地再逐款用 headless Chrome 等待 `dataset.auditAdapterState === 'ready'`。
- `.github/workflows/sync-audit.yml`：手动 `workflow_dispatch` 与 `repository_dispatch`（`audit-main-updated`）触发（不设定时 schedule）；比较 `Fzcpp/audit` `main` 与当前 gitlink，不同则以 `chore/bump-audit-<short7>` 分支开 PR 到 `main`，相同则 no-op。
- 仍需 bump PR 合入（或人工 bump）后才触发部署：`sync-audit` 只负责开 PR，不自动合并。合入后 `ci.yml` 的 build 与 `deploy.yml` 的 build 都会先跑构建与 `check-audit-site`，失败即红。

## 适配引擎 typora（历史基线参考，不再接入播放器开关）

> 本节保留作基线数据与判定集工具参考：当前总站播放器开关与构建已切到上面的 **Audit** 适配预览，不再产出 `site/typora/` 适配版。

`typora/` 是本仓库的子模块：把 `games/<id>/site` 里的原版 HTML/CSS/JS 直接跑在兼容层上，不改游戏源码。布局换成 Rust 内核（`layout-kernel/`，编译成 wasm）、绘制换成 WebGL2；兼容层（DOM shim / 级联 / 事件 / 构建期编译）与判定集都在这个仓库里（`compat/`、`conformance/`），不依赖其它仓库。

已在羊了个羊、打砖块、水果忍者三款上线。当前羊了个羊页面级像素差 **0.38%（800×997）/ 0.30%（1440×900）**，打砖块 1.38%，水果忍者是 3–4% 的已知基线漂移（其动画画布自身噪声约 2%）。

性能上已经做到：真实鼠标连点 p99 **20ms**、max 21ms（原版 20/21ms）；点牌首次 5.1ms、首帧 5.3ms；空闲 CPU 0.7–0.9ms / GPU 2.4–2.8ms；首屏热启动 381–389ms。微信小游戏（WebGL2）也有独立入口与三门冒烟测试。

```powershell
cd typora
npm ci
npm test                              # 兼容层/动画/脏布局单测（55/55）
node tools/conformance-typora.mjs     # 判定集（116/116）
node tools/pixel-probes.mjs           # 定点像素探针（63/63）
node tools/frame-budget.mjs           # 帧预算门
node tools/viewport-adapt.mjs         # 视口自适应门（多尺寸 + 真实 resize）
node tools/hover-check.mjs            # 真实鼠标悬停逐像素门
node tools/fly-animation.mjs          # 飞牌动画（no-preference + reduced-motion）
node tools/layer-check.mjs            # 静态图层与直接绘制逐像素
node tools/stress-check.mjs --count 400 --backdrop --anim --text --rounds 2
node tools/wx-smoke.mjs sheep-sheep   # 微信小游戏包冒烟（另有打砖块/水果忍者）
```

改 `typora/layout-kernel/` 后必须重建 wasm 并一起提交；判定语料在 `typora/conformance/`（编号只追加，未登记用例会被 runner 拒绝）。详见 `typora/README.md`、`typora/docs/PERFORMANCE.md` 与根目录 `AGENTS.md` 的「typora 引擎」一节。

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
│  └─ hub.js
├─ games/                      每个游戏一个独立 git submodule
│  ├─ boxhead/                 → Fzcpp/boxhead
│  ├─ metro-dash/              → Fzcpp/metro-dash
│  ├─ fruit-ninja/             → Fzcpp/fruit-ninja
│  ├─ brick-breaker/           → Fzcpp/brick-breaker
│  ├─ crossy-road/             → Fzcpp/crossy-road
│  ├─ clash-royale/            → Fzcpp/clash-royale
│  ├─ flippy-knife/            → Fzcpp/flippy-knife
│  ├─ sheep-sheep/             → Fzcpp/sheep-sheep
│  ├─ random-dice/             → Fzcpp/random-dice
│  └─ switch-lab/              → Fzcpp/switch-lab（判定集看板）
├─ typora/                     → Fzcpp/typora（基线/判定集参考，不再用于生成游戏适配版）
├─ audit/                      → Fzcpp/audit（own-rust 内核 + WebGL2，提供 Audit 适配预览构建器）
├─ scripts/
│  ├─ build-site.mjs           发现游戏、构建、组装 site/（含 Audit AIR1 适配，fail-closed）
│  └─ check-audit-site.mjs      校验已构建 site/ 的 9 款 Audit 适配产物（静态/可选浏览器）
├─ docs/
│  ├─ GAME_SPEC.md             子游戏接入规范
│  ├─ HANDOFF.md               typora 交接与性能记录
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
