# 05 · 缺陷 Backlog、已知残差与未修事项清单

主线 `Fzcpp/typora` `main` 判定集 **208/208 PASS**、npm **733** 基线（#279 分支实测，合并后可在干净树复核一次）。以下项均不阻塞主线路径，适合接手完 `03` 的 A/B/C 后按闭环逐条消化。

## 1. 全站巡检最新一轮结论与诚实勘误

权威报告：`D:/Projects2027/lowpoly-game/.team/work/patrol/patrol-4e6b026-20261224.md`（102 视口实例四臂 `origA/origB/typA/typB`；证据目录 `.team/work/patrol/20261224-4e6b026/`）。
- 基于子仓 `4e6b026`（略早于其后 #270/#271/#274/#276/#279）：F1–F8（#215–#218、#263/#264/#266/#268 对应项）与 backdrop 全部归零确认；P0=0、Typora pageerror=0、非 favicon 404=0、warm/prebake 请求=0、跨臂到达分叉=0；盒 maxDelta 中位 **3.205→0.935px**（0 例盒变差），跨臂像素中位 **1.485%→1.31%**。
- **诚实勘误**：上轮 `e01c99e` 报告写的「主菜单 6 图标 18×18 像素内差全 0」是**脚本假零**（`inner-icons.mjs` 把 `{svgRect:[...]}` 对象当数组传参导致 `NaN` 比较恒 false）。修正后的真结论是：#218 **方块化与形状/颜色/水平位置已归零**（质心差 <0.25px），但像素级非 0，残余为 **SVG 描边 AA 过渡锐度差 + 菜单行高 22.72 vs 23.56 亚像素相位差与半透明光带**（列轻微 P2 `OBS-8`）。

## 2. 建议优先排的 P2 项（有最小夹具/证据）

1. **UA 简写残余子项**：#274 已修通用 UA margin/padding 补缺与 radio 3/3/0/5、range 2px、#219 已转正。剩余：① UA `padding` 在 `button`/`ul`/`p` 上作者覆盖优先级与所有边再抽查单测；② 非覆盖式经典滚动条下根 `clientWidth` 含滚动条宽口径（#270 留 P2，canvas 全屏/覆盖式滚动条差 0，低优先）。
2. **`appearance: none` 放行前守卫核查**：`appearance` 仍在 IGNORED/受限。放行前先用 pending 探针验证自定义 `appearance:none` checkbox/button 外观与 `isNativeControlAppearance`/`nativeControl`（appearance:none 返回 null 走自定义路径）完全自洽，禁止未核查直接放行。
3. **P2-OBS 读回/接口项**（巡检报告 §5，动手前先复测最新主线是否仍存在）：SVG `stroke`/`fill` computed 读回空串（绘制已修、读回未修）、`gridTemplateRows` computed 未折 px（`maxHeight` 已销项）、动画中 `opacity` 读回（#271 已让门面优先读 `_animatedStyle`，需确认哪些动画态已销项）、`innerHTML` getter 返回 textContent（`tree.js` 一带）、document 级 `mousedown` target 为 `activeElement`（`shim.js` 一带）、`#270` 内部 `b.layout.x` 存储值口径。普通元素 `clientWidth/clientHeight` 读回已实测正常可销项。
4. **轻微像素/小盒残差（均 P2）**：Boxhead `.title-foot`/`#build-tag` flex 行盒高 0 vs 15.8（文字仍画出）、`#h-mult` 字宽 +8.36px、Crossy `logo-cn` 3.7/12.52px、Clash 标题品牌基线 9.19/11.4px 与 `#hand` 2.34/2.79px、`deck-layout` 高差约 13.31px、Clash 结算 `<b>` y 3.17px、Flippy `<b>` y 4px、Fruit `kbd` 约 1.93–2.01px、Sheep `#tools` 8/10px、桌面 `kbd` 宽差约 6.53px、随机碎片 `.chips` 文案宽差 28px 等。注意巡检报告也列出一些跨语义脚本配对离群（如 Clash `b::7`、Brick `li::`）**已核实是配对序号差异不是真 bug**，不要当缺陷派修。
5. **性能方向可选后续探索（不默认开，须先结构/原型验证再干净窗 A/B）**：
   - 引擎 `bitmapForCanvas` 对被高不透明面板遮挡背景 canvas 的纹理重传/合成节流（性能官建议默认 off 开关 `__typoraEnableOccludedCanvasThrottle`；只能省贴图上传与叠画，省不掉游戏 Three 自身 render CPU）。
   - `scene.js` 静态段 `dropReason` 分类计数补进 `__typoraMetrics`（Phase 1b 方向，排在 `scene.js` 无写者时）。
   - `scene.js` 前缘瞬态极窄带差 P2（QA 测 `maxDelta` 1–2 灰阶、`delta>4=0`，默认关；若根因 B 切默认开可顺手评估烘焙时向上多烘 `CULL_MARGIN` 若干像素消除未停稳前缘差，非必须）。

## 3. `switch-lab` 线上看板与判定集差值说明

- `Fzcpp/typora` 主线判定集已 **208**（#153/#155/#214/#215–#218 7 例加 #219/#220 两例共比线上 199 多 9 例：199→206 是转正 7 例，206→207 是 #219，207→208 是 #220）。
- 线上 `switch-lab` 页面与 `Fzcpp/switch-lab` 子仓仍停在 **199** 判定集（外加刚合的 LICENSE 文件），这是**有意未自动同步线上**（遵守用户「线上未点名不动」边界）。原团队记忆 `team.switchlab` 写的是「判定集变化后同步小 PR」，但近期用户明确要求线上未点名不动，所以当前以「发布节点或用户点名同步 switch-lab 时一起对齐」为准——若用户点名「同步 switch-lab 看板」，在 `typora` 最新主线全量跑 `conformance` 确认 208/208 后 collect 到 `games/switch-lab/data` 并走根仓 `games/switch-lab` gitlink 小 PR 流程（只同步 `switch-lab`，不提前上线其它游戏运行时）。
