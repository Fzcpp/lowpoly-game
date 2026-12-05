# 开发说明

## 本地运行

```powershell
python -m http.server 8765 --bind 127.0.0.1
```

打开 `http://127.0.0.1:8765/game.html`。

也可以双击 `启动游戏.bat`，它会启动服务器并打开浏览器。

> 浏览器需要通过 HTTP 访问，不能直接用 `file://` 打开，否则 `fetch` 和 ES module 都会被拦截。

`game.html` 的 three.js 来自 unpkg 的 import map，首次加载需要联网。若要完全离线，可把 `three` 和 `three/addons` 下载到本地，并修改 `game.html` 里的 import map。

## 重新打包

```powershell
npx -y esbuild src/demo/gameDemo.ts --bundle --format=esm --external:three --external:three/addons/* --outfile=demo/game-demo.js
```

或运行 `build-game.bat`。修改完成后：

1. 打包 `demo/game-demo.js`
2. 更新 `game.html` 中 `demo/game-demo.js?v=NN`
3. 改了 `ui/game.css` 或 `ui/*.js` 时，更新 `game.html` 中对应的 `?v=`（浏览器会按 URL 缓存这些文件）
4. 如果改动关卡/模型，更新 `Game.ts` 的 `CACHE_BUST`（`menuStage.ts` 里的 `BUST` 同步）
5. 如果改动血迹贴图，更新 `Game.ts` 里的血迹 `?v=`

## URL 参数

`gameDemo.ts` 读取的参数。带上 `mode` 打开会跳过菜单直接开局（刷新页面也会按当前参数重开）；不带参数则进入标题页，大厅开局时用 `history.replaceState` 把参数写回地址栏。

| 参数 | 含义 |
|---|---|
| `mode` | `single` / `coop` / `dm` |
| `difficulty` | `0`-`3` |
| `level` | `1`-`18` |
| `p1` | `swat` / `gijoe` / `bond` / `bambo` |
| `p2` | 同上；单人模式不使用 |
| `speed` | `0.5` / `1` / `2` |
| `friendly` | `0` / `1` |
| `collisions` | `0` / `1` |
| `devils` | `0` / `1` |
| `games` | 死斗目标分档：`1`-`4` |

示例：

```text
http://127.0.0.1:8765/game.html?mode=coop&difficulty=1&level=3&p1=swat&p2=bond
```

## 界面层

界面是原生 DOM/CSS，没有构建步骤：

| 文件 | 职责 |
|---|---|
| `game.html` | 所有界面的结构（标题页、大厅、HUD、暂停、结算、弹层、加载页） |
| `ui/game.css` | 样式；尺寸全部用 `rem`，根字号 = `clamp(12px, 1.6vh, 36px) × 界面缩放` |
| `ui/core.js` | 设置、排行榜、弹层栈、键盘导航、Logo / 图标，暴露 `window.BH` |
| `ui/menu.js` | 标题页、大厅、排行榜弹层 |
| `ui/hud.js` | HUD、暂停、结算；每帧读 `game.getHud()`，并订阅 `game.on()` 事件 |

界面与对局之间只有两条通道：`window.__bh.start(launch)` / `stop()`（`gameDemo.ts` 暴露），以及 `bh:loading` / `bh:ready` / `bh:stop` / `bh:error` 事件。菜单打开时 `core.js` 在捕获阶段接管全部按键，游戏不会收到；方向键按屏幕位置在控件间移动。

localStorage 键：`bh_settings_v1`（设置）、`bh_lobby_v1`（大厅配置）、`bh_scores_v2`（排行榜，旧键 `bh_highscores` 会自动迁移）。

## 开发检查清单

每次改动后建议至少验证：

- [ ] 单人模式：菜单不出现 P2
- [ ] 合作/死斗：P1/P2 都出现
- [ ] 18 关都能加载，无控制台报错
- [ ] 墙体渲染与碰撞对齐：合并后的 `wall_merged` 顶点与关卡 JSON 的墙体包围盒一致（早期逐墙核对误差 ≤ 0.003 m）
- [ ] 帧率：开启「显示帧率」，主流 GPU 上 1080p 应稳定 60 FPS；若吃紧先降阴影精度或关 AO
- [ ] 鼠标准星与命中点一致；僵尸、恶魔都能命中
- [ ] 油桶放置后玩家不消失
- [ ] 僵尸走路是前伸双手的僵尸步态，玩家是正常摆臂
- [ ] 命中后血迹持续留在地面，数量增加不掉帧
- [ ] 连杀倍率、计时条、升级解锁、掉落补给正常
- [ ] 手枪/霰弹/UZI/轨道枪的击退与硬直合理
- [ ] 选择性 Bloom 不把墙和地面吹白
- [ ] `P` / `Esc` 暂停、死亡结算、返回菜单正常
- [ ] 标题页 → 大厅 → 开局 → 暂停 → 结算 → 排行榜 → 返回菜单，全程键盘可操作
- [ ] 反复「再来一局 / 返回菜单」后 `__bh.renderer.info.memory` 不持续增长

## 调试入口

- `window.__game` 暴露当前 `Game` 实例，可在 DevTools 中直接检查：
  - `__game.players[0]`
  - `__game.zombies` / `__game.devils`
  - `__game.multiplier` / `__game.multipleKill`
  - `__game.bloodRT` / `__game.bloodQueue`
  - `__game.kills`
  - `__game.getHud()` / `__game.getResult()` / `__game.on(fn)`
- `window.__bh`：`start(launch)`、`stop()`、`renderer`（读 `renderer.info` 查泄漏）
- `window.BH`：界面层命名空间，例如 `BH.screen.show('play')`、`BH.openSettings()`、`BH.scores.list()`
- 运行中的 `CharacterRig` 可通过 `player.rig` 访问关节
- 立绘/缩略图/血迹可以直接查看 `assets/` 下的 PNG

## 已知缺口

来自 `MECHANICS_AUDIT.md`：

- UZI 伤害、轨道枪部分数值仍需确认
- 恶魔攻击间隔是近似值
- 充能包参与火球碰撞、Object collision / Friendly Fire 的精确范围
- 原作没有注册任何 music 类型样本，音效页的“音乐”滑块目前只控制预留总线

## 资源与 Git

- 提交：`src/`、`assets/` 下的运行资产、`game.html`、构建脚本、文档、工具脚本
- 提交：`decompiled/`、`assets/reference/`、原作 SWF（研究参考，不参与构建）
- 不提交：`ruffle/`、`tools/jre/`、`tools/ffdec/`、`*.zip`、`patch_*.py` 等一次性脚本
- 详细原因见 `docs/ASSETS.md`

新克隆的仓库包含 `decompiled/` 等参考数据；游戏运行不依赖它们，需要核对原作时直接使用即可。

## 常见问题

**页面空白 / 404**
- 确认是从 `http://127.0.0.1:8765` 访问，而不是双击 HTML
- 检查 `demo/game-demo.js` 是否存在
- 检查 `game.html` 里的版本号和实际文件是否一致

**改了代码没生效**
- 重新运行 esbuild
- bump `game.html` 的 `?v=`
- 强制刷新（Ctrl+F5）

**模型加载失败**
- 检查 `assets/models/generated/*.glb` 是否存在
- 检查关卡 JSON 的 `id` 与 `level_XX_scene.glb` 是否对应
- 控制台会输出具体 404 路径

**血迹不出现**
- 确认 `assets/blood/` 下有 7 张 PNG
- 检查 `Game.ts` 里血迹纹理的版本号
- 检查 RenderTarget 是否创建（`__game.bloodRT`）
