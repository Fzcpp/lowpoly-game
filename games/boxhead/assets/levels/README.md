# 关卡数据

## 第一关：BOXY (`single_01_boxy.json`)

数据来源：SWF 中导出的 `ROOM_Single_0001`（字符 ID 99）。从 `decompiled/swf.xml`
的 `PlaceObject` 标签里直接读出了全部 **45 个放置实例**的世界坐标（twips ÷ 20），
再按字符 ID 映射到游戏对象类型：

| SWF ID | 名称 | 复刻类型 | 数量 |
|---|---|---|---|
| 82 | `World_Init_Player1` | 玩家1出生点 | 1 |
| 96 | `World_Init_Player2` | 玩家2出生点 | 7 |
| 85 | `World_Init_Zombie` | 僵尸生成点 | 4 |
| 88 | `World_Init_Devil` | 恶魔生成点 | 4 |
| 91 | `World_Init_Barrel` | 油桶摆放点 | 12 |
| 94 | `World_Init_Pickup` | 拾取物摆放点 | 2 |
| 75 | `Piece.WallPost` | 墙柱 | 8 |
| 79 | `Piece.Wall1` | 墙段 | 4 |
| 67 / 69 | 未命名 | 背景图形 | 2 |
| 98 | `_Size` | 尺寸标记 | 1 |

- 逻辑尺寸：**704 × 576**，网格 **32 px**
- 墙体矩形由 `Wall1` / `WallPost` 的位置 + 设计图推算：
  上下各两段横向长墙（左 0–288，右 416–704），中间留通道
- `scaleX = -1` 的玩家2出生点表示朝向相反；`scaleX = 0` 的两个点在设计图里是未启用的标记

## 预览

打开 `http://127.0.0.1:8765/level1-preview.html`（本地服务器运行时）
或直接用浏览器打开项目根目录的 `level1-preview.html`。
画面中颜色对应：绿=玩家1、蓝=玩家2、红=僵尸、紫=恶魔、橙=油桶、黄=拾取物。

## 提取工具

```bash
python decompiled/export_assets.py      # 导出 SWF 具名资源映射
python decompiled/parse_level.py 99     # 提取 ROOM_Single_0001 的放置坐标
python decompiled/make_level1.py        # 生成 assets/levels/single_01_boxy.json
```

## 注意事项

- 墙体矩形是**近似值**，需要在实机里进一步校准厚度与碰撞范围
- 其余 17 关可以用同样的 `parse_level.py <spriteId>` 流程提取
- 原始数据仅供研究，关卡 JSON 是我们自己整理的数据结构，可安全用于复刻项目
