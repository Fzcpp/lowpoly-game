# Boxhead 2Play · 3D 复刻

用 **three.js + TypeScript** 复刻 Boxhead 2Play 的玩法，并用原创 3D 模型替换原作的 2D 部件。目标是把原作 SWF 里的规则、数值和反馈尽量搬到 3D 场景中，而不是做成一个只有相似外观的射击游戏。

> 本目录是 [LOWPOLY 游戏厅](https://fzcpp.github.io/lowpoly-game/) 的子项目，也可以独立运行。

> 非官方、非商业的学习项目。Boxhead 2Play 原作版权归原作者所有；原作 SWF、反编译输出与提取素材仅作为研究参考随仓库保存，不用于游戏运行时。Ruffle/JRE/FFDec 不包含。

当前打包版本：`demo/game-demo.js?v=77`。

## 快速开始

### 环境

- Node.js 18+（只用于 esbuild 打包）
- Python 3（本地静态服务器）
- 现代浏览器（Chrome / Edge / Firefox）
- 运行时完全离线；首次构建前 `npm install` 下载 esbuild 与 three.js 0.160

### 启动

最简单的方式：

```text
双击 启动游戏.bat
```

它会启动 `python -m http.server 8765 --bind 127.0.0.1`，然后打开：

```text
http://127.0.0.1:8765/game.html
```

手动启动：

```powershell
python -m http.server 8765 --bind 127.0.0.1
```

不要直接双击 `game.html` 用 `file://` 打开，浏览器的模块和 `fetch` 会被拦截。

### 修改源码后重新打包

```powershell
npm install   # 首次
npm run build
```

或双击 `build-game.bat`。改完 JS 后请同步修改 `game.html` 里的 `demo/game-demo.js?v=NN`，否则浏览器可能继续用缓存。改了 `ui/` 下的文件，同样要 bump `game.html` 里对应的 `?v=`。

## 操作

| 玩家 | 移动 | 瞄准/射击 | 切枪 |
|---|---|---|---|
| P1 | 方向键或 WASD（单人） | 鼠标瞄准，`/` 或鼠标左键射击 | `,` / `.` 循环，`1`-`0` 直选 |
| P2（合作/死斗） | WASD | 空格射击，自动朝向移动方向 | Q / E |

- `P` / `Esc`：暂停、继续
- `R`：结算界面再来一局；`N`：结算界面换下一张地图
- `F11`：全屏（也可以在设置里切换）
- 菜单：标题页 → 开始游戏（模式 → 角色 → 地图 → 难度）→ 开始；全程可用方向键 / Enter / Esc 操作，鼠标悬停即选中
- 合作 / 死斗中两名玩家不能选同一个角色：点到对方的角色会直接互换；切回双人模式时也会自动避开重复
- 可玩角色只有 **特警、军人、邦德、班博**；僵尸和恶魔是敌人，不可选

## 已实现内容

- 3 种模式：单人、双人合作、死斗（先到 5/10/20/50 分）
- 18 张原作布局关卡：BOXY、MAZEY、GLADIATOR … SERIES
- 4 个可玩角色 + 僵尸/恶魔敌人，程序化骨骼动画
- 12 类武器：手枪、霰弹枪、UZI、轨道枪、手雷、火箭、地雷、油桶、假墙、充能包、毁灭者、智能炸弹
- 58 条原作升级，按**连杀倍率**阈值解锁
- 原作的连杀倍率、快速连杀补给、命中击退、受击硬直
- 手雷完整机制：按住蓄力/松手投掷、抛物线弹跳、2.4s 引信、范围伤害衰减、集束/连环爆炸、焦痕与镜头震动
- 地面血迹：单个房间级 RenderTarget，持久保留，批量写入；爆炸焦痕画进同一张地面贴花，无数量上限
- 墙面弹痕：子弹与爆炸会在墙面留下持久弹痕/焦痕（单个 InstancedMesh，96 个环形复用）
- 选择性 Bloom：只让曳光、枪口火焰、爆炸发光
- 画质：ACES 色调映射、HDR + MSAA 合成、加色发光精灵、烘焙顶点 AO、一次性静态墙影 + 圆形贴地阴影（无逐帧阴影）、渐变背景、IBL 环境反射、程序化地面/墙面细节
- 性能：关卡静态网格按材质合并（整间房 3 个网格），没有多 pass 后期泛光和屏幕空间 AO，阴影只在开局烘焙一次；实测每帧 GPU 耗时约 1.5ms（测试环境）
- 自动性能调节：可设目标 60 / 90 / 120 / 144 FPS，达不到时按档位降低分辨率、发光特效；能识别显示器锁帧，不会因此误降画质
- 全中文界面：标题页、3D 角色预览大厅、HUD（连杀倍率 / 下一解锁 / 武器栏 / 命中反馈 / 队友方位）、暂停菜单、结算、排行榜、设置（画面 / 游戏 / 音效）、操作说明
- 开局不刷新页面：再来一局、换图、返回菜单都在同一页面内完成

## 目录

```text
src/
  game/Game.ts          主玩法、关卡、武器、敌人、连杀、血迹、UI 事件与快照
  game/CharacterRig.ts  程序化角色骨骼与僵尸步态
  demo/gameDemo.ts      应用外壳：渲染器、Bloom、固定步长循环、对局与菜单场景切换
  demo/menuStage.ts     菜单背景的 3D 角色台

ui/
  game.css              全部界面样式（rem 随窗口高度缩放）
  core.js               设置、排行榜、弹层栈、键盘导航、Logo / 图标
  menu.js               标题页、大厅、排行榜弹层
  hud.js                HUD、暂停、结算

assets/
  levels/               18 关 JSON
  models/generated/     角色、关卡 GLB 与预览图
  models/src/           forma 模型源文件
  portraits/            角色立绘（HUD 头像、大厅兜底）
  level-thumbs/         地图缩略图
  blood/                原创血迹贴图
  data/original/        从原作整理的数值/升级表
  scripts/              资产清单与批量建模脚本

tools/                  关卡、资产、反编译辅助脚本
game.html               页面结构与脚本接线
启动游戏.bat            本地服务器 + 打开游戏
MECHANICS_AUDIT.md      机制对照审计表（当前最重要的规则文档）
```

## 文档

- [机制审计表](MECHANICS_AUDIT.md)：逐项对照原作，标出 ✅ / 🟡 / ❌
- [架构说明](docs/ARCHITECTURE.md)：运行流程、坐标系、渲染、血迹 RT、AI
- [资产说明](docs/ASSETS.md)：原创资产、生成脚本、哪些目录不进运行时构建
- [开发说明](docs/DEVELOPMENT.md)：构建、缓存、调试、测试清单、已知缺口

## 资源与版权

- 运行中的 3D 角色、关卡模型、角色立绘、地图缩略图和血迹贴图均为本项目另行生成，不使用原作美术资源。
- 音效例外：`assets/sounds/` 里的 26 个 MP3 是从原作 SWF 提取的采样，播放规则照原作 `CSound` / `CWorld.ProcessAmbience` 实现。公开分发前必须确认原作音频授权。
- 原作 SWF、反编译输出、贴图等其他提取素材仅供研究参考，**不进入运行时构建**；Ruffle/JRE/FFDec 不包含，可自行下载。
- 如果要做公开分发，请先确认 Boxhead 原作的授权条件，并替换所有可能涉及原作名称/商标的素材。游戏名、角色名（特警 / 军人 / 邦德 / 班博）和关卡名都来自原作，上架 Steam 前需要逐项确认或改名；界面里的名称集中在 `ui/core.js` 的 `BH.CHARS` / `BH.LEVELS` / `BH.MODES` 和 `Game.ts` 的 `LEVEL_ZH`。

## 已知缺口

详见 [MECHANICS_AUDIT.md](MECHANICS_AUDIT.md) 的待修复清单。主要包括：

- UZI 伤害、轨道枪部分数值仍待从原作进一步确认
- 恶魔攻击间隔仍是近似值
- 充能包参与火球碰撞、Object collision / Friendly Fire 的精确范围
- 爆炸焦痕 `Draw_ScorchMark` 未实现
- 原作未注册任何 music 类型样本，设置里的“音乐”滑块只控制预留总线
- 手柄未支持；Steamworks（成就、云存档、Overlay 适配）未接入
