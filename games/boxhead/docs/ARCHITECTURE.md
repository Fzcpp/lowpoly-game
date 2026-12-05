# 架构说明

## 1. 运行入口

```text
game.html
  ├─ 菜单层（标题页 / 大厅）           ui/menu.js + ui/core.js
  ├─ 对局层（HUD / 暂停 / 结算）       ui/hud.js
  ├─ 弹层（设置 / 排行榜 / 操作说明）  ui/core.js
  ├─ ui/game.css
  └─ <script type="module" src="demo/game-demo.js">

src/demo/gameDemo.ts                  应用外壳
  ├─ 创建 WebGLRenderer、两个 Scene（菜单背景 / 对局）、Bloom 合成链
  ├─ window.__bh.start(launch) / stop()：不刷新页面，换场景开局 / 收场
  ├─ 带 mode 参数打开时直接开局，否则进入标题页
  ├─ 固定步长循环：accumulator + 1/60；相机平滑跟随存活玩家（双人取中点并自动缩放）
  └─ 转发 bh:loading / bh:ready / bh:stop / bh:error / bh:settings 事件

src/demo/menuStage.ts                 菜单背景的 3D 角色台

src/game/Game.ts
  ├─ 读取关卡 JSON / 关节表 / 升级表
  ├─ 加载角色与关卡 GLB
  ├─ 生成敌人、油桶、拾取物
  ├─ 输入、移动、射击、爆炸、AI、碰撞、连杀、血迹
  └─ UI 桥：game.on(fn) 事件 + game.getHud() / getResult() 快照（不碰 DOM）
```

`Game` 不直接操作 DOM。界面层每帧调用 `getHud()` 取快照（只在值变化时写 DOM），并通过 `on()` 接收一次性事件：

| 事件 | 触发 |
|---|---|
| `toast` | 提示文字，kind：`info` / `warn` / `pickup` / `upgrade` / `unlock` |
| `weapon` | 玩家切换武器 |
| `score` | 击杀得分，带屏幕坐标（飘字） |
| `hit` | 命中敌人，`kill` 表示击杀（命中标记） |
| `wave` | 等级提升 |
| `pause` | 暂停状态变化 |
| `gameover` | 对局结束 |
| `sound` | 原作 `CSound` 的音效触发；`ui/hud.js` 转给 `BH.audio.play()` |

## 2. 坐标与单位

- 原作 1 格 = 32 px；复刻中 1 格 = **0.32 m**
- 场景位置换算：`SCALE = 100`（100 px = 1 m）
- 关卡 JSON 的像素坐标通过 `px / SCALE - 房间宽/2` 变成以房间中心为原点的米坐标
- **Z 轴约定**：碰撞盒、出生点、血迹都用 `level.y / 100 - roomH / 2`；forma 导出会把 authoring +Y 变成 glTF **-Z**，所以 `Game.build()` 加载关卡 GLB 后设 `scene.scale.z = -1` 把渲染墙体翻回同一坐标系（生成脚本里不要再翻转 `cy`）
- 假墙是用旋转的薄板渲染的（1.0 × 0.18），碰撞 AABB 按 `halfX = |cosθ|·0.5 + |sinθ|·0.09`、`halfZ = |sinθ|·0.5 + |cosθ|·0.09` 包住这块旋转矩形
- 角色视觉缩放：`CHARACTER_SCALE = 0.28`
- 碰撞半径使用原作格数：
  - 玩家 / 僵尸：0.45 格 = 0.144 m
  - 恶魔 / 油桶：0.42 格 = 0.1344 m

## 3. 时间与逻辑

- 原作逻辑帧率：`25 × 游戏速度`
- 复刻使用固定 60 Hz 更新；`Game.update(dt)` 内部先执行：

```ts
dt *= options.gameSpeed;
```

因此所有计时、冷却、移动都随游戏速度加快。

- 需要按原作“逻辑帧”计算的系统，会显式换算：
  - 击退：`cells per 25 Hz frame`
  - 连杀倍率：`GetTicks(index) / 25` 秒
  - 快速连杀：`GetTicks(index) / 6 / 25` 秒
  - 武器冷却：`mFireRate / 25` 秒

## 4. 主循环顺序

每帧大致按以下顺序执行：

1. 受伤闪红、连杀计时衰减
2. 瞄准平面求交（准星 → 胸口高度的世界点）
3. 玩家输入、射击、换弹/冷却
4. 僵尸 AI（A* 路径、攻击、击退）
5. 恶魔 AI（追击、火球、击退）
6. 圆形实体分离与墙体碰撞
7. 曳光、抛射物、火球、地雷、爆炸、拾取物
8. 生成敌人
9. 角色骨骼动画更新
10. 血迹批量写入

暂停时 `update()` 直接返回；结束后只继续跑僵尸 / 恶魔 / 骨骼，让倒地动画播完。

## 5. 渲染

### 5.1 主场景

- three.js `WebGLRenderer`，`PCFSoftShadowMap`，**每关只在首帧烘焙一次**墙影（2048），之后不再更新；角色/补给/油桶用圆形贴地阴影
- 主光方向光、冷色补光、半球天光，外加 `RoomEnvironment` 生成的 IBL 环境反射
- 雾从 30 m 才开始，不再把整个房间闷住
- 关卡 GLB 没有 UV；地面 / 墙面材质用 `onBeforeCompile` 按世界坐标注入颗粒与砖缝细节
- 关卡 GLB 的节点按材质烘焙 + 合并成 `floor` / `wall_merged` / `cap_merged` 三个网格（烘焙 Z 镜像后要反转三角形绕序），每帧只占 3 次绘制而不是 70+
- 地面细分成 0.5m 网格，按到墙的距离烘焙顶点色做 AO；角色脚下用径向渐变 plane 做接触阴影，取代每帧的屏幕空间 AO
- 对局画布固定为原作 4:3 逻辑画幅，窗口只做等比缩放并留黑边；相机 aspect 不随窗口变化，鼠标瞄准与 HUD 坐标都按画布矩形换算
- 相机为固定角度的透视跟随相机，按指数平滑跟随存活玩家；双人时瞄准两人中点并按间距自动拉远（有缩放上限），关卡、角色、油桶、拾取物、特效都在主场景

### 5.2 后处理链

- `finalComposer` 用 `HalfFloatType` + 4× MSAA 的 HDR RenderTarget；链路上只有 `RenderPass` → 暗角 → `OutputPass`（ACES 色调映射 + sRGB）
- 发光不用后期泛光：枪口、曳光、爆炸、命中火花挂加色 Sprite（`src/game/textures.ts` 程序化生成渐变贴图），`Game.setGlow()` 可整体开关
- 没有屏幕空间 AO：AO 已烘焙进地面顶点色，角色接触阴影是贴地 plane
- 阴影图在首帧烘焙后复用（`autoUpdate = false`）；角色不参与静态烘焙，改用贴地圆影
- `gameDemo.ts` 每 1.2 s 检查一次帧耗时与每帧工作耗时，达不到目标帧率时按档位降低分辨率 / 关闭发光；若降档后帧时间没有改善，判定为显示器锁帧并恢复满画质，避免误降

### 5.3 地面血迹 RenderTarget

血迹是“持久贴花”，没有使用几百个血斑 Mesh：

- 每个关卡创建一张房间级 `WebGLRenderTarget`
  - 小房间：1024 × 1024
  - 大房间：2048 × 2048
- `OrthographicCamera` 覆盖整个房间地面，坐标映射为 `(worldX, worldZ)`
- 新血斑先进入队列，每帧最多批量写入一次
- 写入时按血迹材质分组，用 `InstancedMesh` 合并提交
- 地面只放一张透明 overlay plane，用自定义 Shader 采样 RT
- Shader 会做 straight-alpha 反预乘，避免多次叠加后发黑
- 血斑不会增加场景对象数量；每帧主场景只剩地面 overlay 的一次采样

这是原作“把血画进 floor bitmap”的 3D 等价实现，差别只是原作是 2D BitmapData，这里是 GPU RenderTarget。

## 6. 角色动画

`CharacterRig` 不使用骨骼蒙皮，而是把模型按部位拆到 `THREE.Group` 关节：

- `root / body / torso / head / shoulder_l/r / hip_l/r / foot_l/r`
- 每个状态生成目标 Pose，再用指数平滑混合
- 状态：`idle / move / fire / hit / attack / die`
- 通过 `RigStyle` 区分：
  - `humanoid`：玩家和恶魔，摆臂跑步
  - `zombie`：躯干前倾、头歪、拖步、双手固定前伸
- 受击姿势有 `HIT_AMP` 缩放；击退位移由 `Game` 单独计算

## 7. 移动、碰撞与 AI

- 僵尸/恶魔使用 32 px 网格 A* 寻路，输出路径点
- 移动时使用圆 vs AABB 墙体碰撞，并带贴墙滑动
- 实体之间使用圆形质量分离（玩家 2、僵尸 1、恶魔 5、油桶固定 10）
- 移动只用 A* + 硬碰撞 + 分离；不要重新引入 RVO
- 子弹使用 hitscan 射线：
  - 墙、僵尸、恶魔、玩家（死斗/友伤）、油桶都参与最近命中
  - 轨道枪可穿透生物，但不能穿墙
  - 命中点、曳光和枪口位置一致

## 8. 连杀与升级

- `multiplier`：慢速连杀倍率，击杀 +1，按原作 `GetTicks` 衰减
- `multipleKill`：快速连杀计数，约 0.5 秒不击杀就归零
- 分数 = 基础分 × `multiplier`
- 升级按 `multiplier` 阈值 3/5/8… 解锁，衰减不回退
- 每 5 个快速连杀、恶魔击杀、死斗玩家死亡会掉落补给
- HUD 由 `ui/hud.js` 渲染：倍率 `xN` 与剩余时间条、下一解锁预告；击杀位置的 `+分数` 飘字来自 `score` 事件

## 9. 界面

- 原生 DOM/CSS，无框架、无构建：`game.html` + `ui/game.css` + `ui/core.js` / `ui/menu.js` / `ui/hud.js`
- 尺寸全部用 `rem`，根字号随窗口高度缩放（1080p ≈ 17px），再乘以设置里的「界面缩放」
- 菜单打开时 `core.js` 在捕获阶段接管全部按键（游戏收不到），方向键按屏幕位置移动焦点，鼠标悬停即选中
- 开局不刷新页面：`__bh.start()` 换场景、`stop()` 释放对局（`Game.dispose()` + 遍历场景 dispose 几何 / 材质 / 贴图 + 阴影贴图），所以全屏状态和设置不会丢
- 菜单背景是 `menuStage.ts` 的实时 3D 场景；模型加载失败时界面回退到静态立绘

## 10. 关键文件

| 文件 | 职责 |
|---|---|
| `src/game/Game.ts` | 绝大多数玩法系统 + UI 事件 / 快照 |
| `src/game/CharacterRig.ts` | 程序化动画、僵尸步态 |
| `src/demo/gameDemo.ts` | 应用外壳：渲染器、Bloom、主循环、场景切换 |
| `src/demo/menuStage.ts` | 菜单背景 3D 角色台 |
| `game.html` | 页面结构与脚本接线 |
| `ui/game.css` | 全部界面样式 |
| `ui/core.js` | 设置、排行榜、弹层栈、键盘导航 |
| `ui/menu.js` | 标题页、大厅、排行榜弹层 |
| `ui/hud.js` | HUD、暂停、结算 |
| `assets/levels/*.json` | 房间尺寸、墙、出生点、油桶、拾取物 |
| `assets/models/generated/*.glb` | 运行时模型 |
| `assets/data/original/upgrades.json` | 58 条升级及倍率阈值 |
| `MECHANICS_AUDIT.md` | 机制逐项对照与缺口 |
