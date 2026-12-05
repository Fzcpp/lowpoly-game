# 资产说明

## 原则

- 运行时不使用原作 SWF 里的美术或反编译代码；音效是唯一例外
- 3D 角色、关卡、立绘、缩略图、血迹贴图都是本项目另行生成的原创资产
- 音效直接复用原作 SWF 中提取的 26 个采样，存在 `assets/sounds/`，文件名保留原 ID 以便溯源
- 原作 SWF、反编译结果、贴图等提取素材仍只作研究参考，不进入运行时构建

## 运行时会用到的资产

```text
assets/
  levels/
    index.json                 18 关索引
    single_01_boxy.json ...    房间尺寸、墙、出生点、油桶、拾取物
  models/
    generated/
      char_*.glb               4 个玩家角色 + 僵尸 + 恶魔
      level_*_scene.glb        18 个关卡场景
      *.png                    模型/关卡预览
    src/
      *.forma                  forma 模型源文件
    joints.json                关节位置与部件映射
  portraits/                   开始界面角色立绘（PNG）
  level-thumbs/                开始界面地图缩略图（PNG）
  blood/                       6 张血溅 + 1 张血泊（PNG）
  data/original/
    stats.json                 从原作整理的数值
    upgrades.json              58 条升级、倍率阈值、中文名
  sounds/
    *.mp3                      26 个原作音效采样（文件名保留原 SWF 资源 ID）
  scripts/
    build_manifest.py          扫描资产并生成清单
    build_models.py            批量调用 forma 生成 GLB
```

## 资产是怎么生成的

### 角色与关卡模型

模型不是从 SWF 导出的，而是用本机 `forma-3d` 生成的方块人/场景：

- 角色：`zombie / swat / gijoe / devil / bond / bambo`
- 关节定义：`assets/models/joints.json`
- 批量构建：

```powershell
python assets/scripts/build_manifest.py
python assets/scripts/build_models.py
```

关卡场景由 `tools/gen_level_models.py` 根据 `assets/levels/*.json` 生成 `.forma` 脚本，再经 forma 转成 `level_*_scene.glb`。

### 开始界面 UI 图

```powershell
python tools/build_ui_assets.py
```

- `assets/portraits/`：角色透明立绘
- `assets/level-thumbs/`：地图缩略图

### 血迹贴图

```powershell
python tools/build_blood_textures.py
```

- 6 个不规则血溅变体 + 1 个死亡血泊
- 颜色、边缘和飞溅点参考原作血斑的观感，但为重新绘制
- 运行时由 `Game.ts` 批量 stamp 到房间级 RenderTarget

## 原作参考目录（已提交，仅供研究）

以下目录/文件随仓库保存，用于换电脑后继续核对原作；不参与游戏运行时：

```text
Boxhead_2Play.swf
decompiled/
assets/reference/
```

其中：

- `decompiled/`：SWF 反编译、pcode、反汇编、提取图/音效
- `assets/reference/`：原作截图、设计图、参考素材
- `ruffle/`、`tools/jre/`、`tools/ffdec/`：可选本地工具，不包含在仓库中；需要时重新下载

这些目录只用于核对原作，不会被复制进运行时构建。换电脑后从仓库拉取即可恢复；Ruffle/JRE/FFDec 需另行下载。

## 缓存与版本

本地服务器会缓存 JS/JSON/GLB。当前有三处版本号：

- `game.html`：`demo/game-demo.js?v=NN`
- `src/game/Game.ts`：`CACHE_BUST = '?v=9'`（关卡 JSON / 模型）
- `src/game/Game.ts`：血迹纹理 `?v=3`

修改对应内容后请同步 bump，否则浏览器可能继续用旧文件。

## 提高分辨率的取舍

血迹 RT 按房间大小自动选 1024 或 2048：

| 分辨率 | 显存（RGBA8） | 适用 |
|---|---:|---|
| 1024² | 约 4 MB | 小/中型房间 |
| 2048² | 约 16 MB | 大型房间 |

如果以后要支持移动端，可以统一降到 1024，或者把大房间切成两块 RT。代价是血斑边缘会变软。
