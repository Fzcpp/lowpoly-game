# AGENTS.md

## 硬约束

- 这是非官方、非商业的 3D 复刻；原作 SWF、`decompiled/`、`assets/reference/` 留在本地作研究参考但**不进 GitHub**（体积 + 版权），也**不用于运行时**；`ruffle/`、JRE/FFDec 是可选工具，不提交。
- 例外（本次需求指定）：`assets/sounds/` 里的 26 个 MP3 是原作音效的运行时拷贝，音源和触发规则照原作；公开发布前需确认授权。其余原作资源仍不用于运行时、不进 GitHub。
- 运行时 UI/文案保持全中文。可选玩家角色只有 `swat/gijoe/bond/bambo`；僵尸和恶魔是敌人，不要加回角色选择。单人模式不显示 P2。

## 运行与构建

- 启动：`python -m http.server 8765 --bind 127.0.0.1`，打开 `http://127.0.0.1:8765/game.html`；也可双击 `启动游戏.bat`。不要用 `file://` 打开。
- `package.json` 固定 esbuild 0.28.2 与 three 0.160.0，先 `npm install`。没有 tsconfig.json、Vite、lint、typecheck 或测试脚本。
- three.js 已打包进 `demo/game-demo.js`，`game.html` 不再需要 import map，运行时完全离线。
- 打包：`npm run build`（或双击 `build-game.bat`）。`demo/*.js` 是**已提交的生成产物**，不要手改。改完 JS 要 bump `game.html` 里的 `demo/game-demo.js?v=NN`；改 `ui/game.css` 或 `ui/*.js` 要 bump 对应的 `?v=`；改关卡 JSON / 角色 GLB 要 bump `Game.ts` 的 `CACHE_BUST`，并同步 `src/demo/*.ts` 里的 `BUST`。
- 关卡几何、血迹、缩略图和立绘都在运行时程序生成；关卡 JSON 只保留运行时字段，用 `python tools/compact_levels.py` 精简。
- esbuild **不做类型检查**，未定义标识符或死代码可能保留到运行时才炸，不要假设构建通过等于正确。

## 部署 / CI

- 本目录是 `lowpoly-game` 的子项目，由总站根目录的 `.github/workflows/deploy.yml` 统一构建：进入 `games/boxhead` 执行 `npm ci` → `npm run build` → `npm run stage`，再把 `site/` 复制到总站 `site/games/boxhead/`。
- `npm run stage` 把运行时文件复制到 `site/` 并校验完整性；本地也能跑，产物和线上一致，约 1.6 MB（three.js 已打进 bundle）。
- 线上入口是总站 `https://<用户>.github.io/lowpoly-game/`；游戏本身在 `/lowpoly-game/games/boxhead/game.html`。独立部署时可参考总站规范，但不要覆盖总站 Pages。
- `site/` 和研发资料都在 `.gitignore` 里，不进仓库。

## 入口与接线

- `src/demo/gameDemo.ts` 是应用外壳：创建 renderer / composer 和两个场景（菜单背景、对局），固定 1/60 累加循环，暴露 `window.__bh.start(launch)` / `stop()` / `renderer` 和 `window.__game`。开局**不刷新页面**，由 `start()` 换场景；带 `mode` 参数打开时直接开局。
- `src/demo/menuStage.ts`：菜单背景里的 3D 角色台（加载失败时界面回退到静态立绘）。
- `Game.create` 需要传入 renderer，因为血迹要渲染进房间级 RenderTarget；改签名必须同步 `gameDemo.ts`。
- `src/game/Game.ts` 承载几乎全部玩法，但**不碰 DOM**：界面通过 `game.on(fn)` 事件和 `game.getHud()` 快照取数，用 `setPaused()` / `dispose()` 控制对局。`src/game/CharacterRig.ts` 是程序化骨骼。
- UI 是原生 DOM/CSS，不是前端框架：`game.html`（结构）、`ui/game.css`、`ui/core.js`（设置、排行榜、弹层、键盘导航）、`ui/menu.js`（标题页、大厅）、`ui/hud.js`（HUD、暂停、结算）。
- URL 验证参数：`mode,difficulty,level,p1,p2,speed,friendly,collisions,devils,games`；`p1/p2` 只接受上述 4 个角色 id。
- 固定步长更新里 `dt *= gameSpeed`；原作计时基于 `LOGIC_FPS = 25`，不是 60。

## 机制坑点

- 升级按**连杀倍率** `mMultiplier` 的阈值 3/5/8… 解锁，**不是总击杀数**；倍率随时间衰减，已解锁升级不回退。
- 击杀还会增加 `multipleKill`（约 0.5s 窗口）；每第 5 次快速连杀掉补给，恶魔击杀必掉。分数 = 基础分 × 击杀后倍率，因此首杀僵尸是 200 分/x2。
- 击退位移按伤害推导后乘 `KNOCKBACK_SCALE = 0.5`；受击姿势用 `HIT_AMP = 0.4`。不要随意调回原作幅度，除非用户明确要求。
- 僵尸步态是 `RigStyle = 'zombie'`：双手固定前伸、不摆臂；玩家/恶魔保持 `humanoid` 摆臂。
- 血迹是单个房间级 RenderTarget + 地面 overlay + `InstancedMesh` 批量 stamp；`flushBlood()` 在 `Game.update` 每帧最多执行一次。不要改回每血斑一个 Mesh 或 450 个上限。
- Bloom 是选择性的：只有 layer 1 的曳光/枪口火焰/爆炸发光；墙、地面、角色保持 layer 0。
- 移动只用 A* + 圆/AABB 碰撞 + 质量分离；不要重新引入 RVO。

## 资产生成

- 模型：`python assets/scripts/build_manifest.py`，然后 `python assets/scripts/build_models.py`（需要全局 `forma` 命令，Windows 用 `forma.cmd`）。生成的预览 PNG 被 `assets/.gitignore` 忽略。
- UI 图：`python tools/build_ui_assets.py`（立绘、地图缩略图）；血迹：`python tools/build_blood_textures.py`。
- 关卡 JSON 驱动 `tools/gen_level_models.py`；原始设计图/精灵在已提交的 `decompiled/` 和 `assets/reference/`。

## 验证方式

- 没有自动化测试。用浏览器 smoke test：启动服务器 → 打开 `game.html`（或带 URL 参数直接开局）→ 看控制台与画面。
- `window.__game` 可直接检查 `players/zombies/devils/multiplier/bloodRT/bloodQueue/kills`，用于聚焦验证；`window.__bh` 可手动 `start()` / `stop()` / 读 `renderer.info`。
- 必查项：single/coop/dm、18 关加载、鼠标瞄准命中、放油桶后玩家不消失、血迹持久、连杀倍率/升级/掉落、HUD 无报错。
- 界面必查：标题页 → 大厅（单人无 P2）→ 开局 → 暂停 → 结算 → 排行榜 → 返回菜单，全程可用方向键 / Enter / Esc 操作，控制台无报错。

## 进一步文档

`README.md`、`docs/ARCHITECTURE.md`、`docs/ASSETS.md`、`docs/DEVELOPMENT.md`、`MECHANICS_AUDIT.md`（机制规则与缺口的当前事实来源）。
