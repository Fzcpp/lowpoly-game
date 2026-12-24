# M101 GL 计数包装器无损自检与 GL 硬门裁决器验证报告

- 生成时间：2026-12-24T21:25:39.055Z
- 验证脚本：`audit/tools/gl-gate/run-gl-gate-verify.mjs`（生成器 `gl-counter-init.mjs`、裁决器 `gl-gate-evaluator.mjs`）
- 总体工程自检结果：**PASS（自检项全部通过）**
- 正式 M1 GL 硬门是否在真游戏上跑过并达标：**否（未在真游戏窗跑正式 GL 门）**
- 本报告计时窗口口径：**`windowValid=false`、`chromeLockHeld=false`、`formalWindow=false`**（非正式窗；远端共享 Chromium 串行锁 `audit-with-browser-lock` 已持有，`remoteBrowserFlockHeld=true`）

## 1. 远端实测环境与口径边界（诚实声明）

| 项目 | 值 |
|---|---|
| 执行位置 | 腾讯云 `audit-tencent`（本机仅经 SSH 编排，未在本机启动任何浏览器） |
| Node 版本 | v22.14.0 |
| 远端 OS | linux 6.8.0-138-generic x64 |
| Chromium 版本 | 140.0.7339.16（executable: `/opt/audit-runner-tools/ms-playwright/chromium-1187/chrome-linux/chrome`） |
| Chromium 启动参数 | `["--no-sandbox","--use-gl=angle","--use-angle=swiftshader"]` |
| WebGL2 renderer | ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver) |
| WebGL 版本 | WebGL 2.0 (OpenGL ES 3.0 Chromium) |
| Playwright / pixelmatch / pngjs | 1.55.0 / 5.3.0 / 7.0.0 |
| 浏览器串行锁 | audit-with-browser-lock (flock /tmp/audit-remote-browser.lock, AUDIT_BROWSER_LOCK_TIMEOUT_SEC=900) |
| 远端临时目录 | `mktemp -d` 创建于 `/tmp/m101-gl-gate-FGNjgN`，跑完已 `rm -rf` 并验证不存在：`true` |

**口径红线说明**：
1. 本报告的 Chromium 实测全部在腾讯云 `audit-with-browser-lock` 串行浏览器锁内、使用 ANGLE/Vulkan SwiftShader（纯 CPU 软件光栅器）headless 模式完成。
2. 本报告 **不是** M1 正式 GL 门报告：未挂载真游戏 `mountIR` 场景、未持本机 `.team/chrome.lock` 正式独占计时锁（`chromeLockHeld=false`），因此计时/开销数据一律标记 `windowValid=false` 的参考值，**不冒称** M1 GL 四档硬门或低开销门已在正式窗达标。
3. 四档阈值严格锁死为 `battleNoBackdrop ≤ 40`、`battleTwoLiveBackdrop ≤ 120`、`deckScrollPrebaked ≤ 45`、`deckScrollLive ≤ 100`；`options.thresholds` 只允许传更严值，传更宽值会被判 `invalid` 并钳回官方上限。
4. 本任务纯 Node `--local-mock` 与默认 `npm test` 不启动任何本机浏览器；远端浏览器测试仅在显式运行远端脚本或设置 `AUDIT_RUN_REMOTE_GL_TESTS=1` 时执行。

## 2. 场景 A：真实 WebGL2 计数归属、FBO/program/uniform 精确性、嵌套守恒与 unwrap 恢复

- 结果：**PASS**，场景结束后 `uiPassDepth=0`、`uiPassDepthBalanced=true`
- `wrapSelfCheck`（只读、不改 GL 状态与计数）：**PASS**
- `unwrap()` 恢复原型原方法引用与 `instanceof WebGL2RenderingContext`、`getContext`、实例包装往返及解包后真实绘制功能：**PASS**

### 2.1 FBO / useProgram / uniform 精确计数窗口

操作序列：`bindFramebuffer(FRAMEBUFFER, fbo1)` + 12 次同句柄冗余 `bindFramebuffer(FRAMEBUFFER, fbo1)` + `fbo2` + `DRAW_FRAMEBUFFER fbo1/fbo2` + `READ_FRAMEBUFFER fbo1` + 恢复 `null`；`useProgram` 按 `progBatch, progBatch, progPlain, progPlain, progBatch, progPlain`（6 次调用、4 次句柄切换）执行；9 次浮点/矩阵 uniform（4×`uniform1f` + 3×`uniform2f` + 2×`uniformMatrix4fv`）+ 1 次 `uniform4f`，合计 10 次 `uniform*` 调用（全程 `gl.getError()=0`）。

| 字段 | 实测值 | 期望值 | 匹配 |
|---|---:|---:|---|
| `fboBindCalls（总数）` | 18 | 18 | ✅ |
| `fboSwitches（绑定对象变化）` | 6 | 6 | ✅ |
| `redundantFboBinds（同句柄冗余）` | 12 | 12 | ✅ |
| `useProgramCalls（调用次数）` | 6 | 6 | ✅ |
| `programSwitches（句柄切换次数）` | 4 | 4 | ✅ |
| `uniformCalls（uniform* 总数）` | 10 | 10 | ✅ |

### 2.2 Three 外部 draw 剔除与 IR 各 pass 归属窗口

操作序列：先在 `uiPassDepth=0` 画 7 次 `drawArrays`（模拟 Three 外部 draw），随后 IR `batch`（3 次 `drawArraysInstanced`，实例数 16/8/4）、`text`（2 次 `drawArrays`）、`backdrop`（1 次 `drawArrays`）。

| 字段 | 实测值 | 期望/约束 | 匹配 |
|---|---:|---:|---|
| `otherDrawCalls（uiPassDepth==0，含模拟 Three）` | 7 | 7 | ✅ |
| `glDrawCallsUi（总 UI draw）` | 6 | 6 | ✅ |
| `allGlDrawCalls（= Ui + other）` | 13 | 13 | ✅ |
| `irGlDrawCallsBatch` | 3 | 3 | ✅ |
| `irGlDrawCallsText` | 2 | 2 | ✅ |
| `irGlDrawCallsBackdrop` | 1 | 1 | ✅ |
| `irGlDrawCallsSlot` | 0 | 0 | ✅ |
| `irGlDrawCallsUi（IR 分项总和）` | 6 | 6 | ✅ |
| `instancesDrawnTotal（16+8+4）` | 28 | 28 | ✅ |
| `otherUiBucket（Ui = Direct + BuildRun + OtherUiBucket 中 IR 等非 legacy Direct/BuildRun 归属项）` | 6 | 6 | ✅ |

- 恒等式：`allGlDrawCalls = glDrawCallsUi + otherDrawCalls`、`glDrawCallsUi = glDrawCallsDirect + glDrawCallsBuildRun + otherUiBucket`、`irGlDrawCallsUi = batch + slot + backdrop + text + otherIrPass` 在实测中逐帧成立。
- 分桶语义：`batch/slot/backdrop/text` 属于 IR pass，在 `Ui = Direct + BuildRun + OtherUiBucket` 这个旧管线 Direct/BuildRun 二元拆分中归入 `otherUiBucket`（不与 `Direct`/`BuildRun` 重复相加），同时完整计入 `irGlDrawCalls*` 互斥子桶；`buildRun` 作用域内的 draw（包括嵌套在 `buildRun` 内的 `batch` draw）一律计入互斥子桶 `glDrawCallsBuildRun`。

## 3. 场景 B：包装器无损自检（wrapper OFF vs wrapper ON）

- 结果：**PASS**
- 停稳截图 PNG 像素比对（`pixelmatch` + 原始 RGB 通道差）：
  - `delta>4` 像素数：**0**（要求 = 0 → PASS）
  - 最大通道差 `maxDelta`：**0**（要求 ≤ 2 → PASS）
  - pixelmatch（threshold=0.1）变化像素数：**0** / 102400
- 场景盒对拍最大偏差 `maxBoxDelta`：**0 px**（要求 ≤ 0.5px → PASS）
- 顶点输出一致（真实 GPU Transform Feedback 读回 20 实例 × 6 顶点 × vec2 共 240 个 float，非零输出且 TF `glError=0`）：**完全一致**
- 画布 `readPixels` FNV-1a 哈希一致：**一致**（OFF=`5bdef036` / ON=`5bdef036`）
- `pageErrors`：OFF=0，ON=0（要求均为 0）
- 证据截图：`png/wrapper-off.png`、`png/wrapper-on.png`、`png/lossless-diff.png`

## 4. 场景 C：包装器低开销粗测（非正式计时窗参考，`windowValid=false`）

- **口径声明**：腾讯云 headless Chromium + ANGLE/SwiftShader 非正式计时窗粗测（JS 侧 performance.now() 包围固定状态调用大循环；仅作包装器自身 JS 开销量级参考，不冒称正式窗低开销达标）
- 配置：每轮 60 帧 × 每帧 2000 次 GL 状态调用（bindFramebuffer(FRAMEBUFFER, fboA/B) + useProgram(progBatch/progPlain) + uniform2f(对应当前 program 的 vec2 location) + uniformMatrix4fv(progPlain u_mat4 或 progBatch 下 null 合法 no-op, m4)），每臂 5 轮、每轮换全新 context，预热轮不计入。
- OFF 各轮帧耗时中位（ms）：`[0.30000000447034836,0.29999999701976776,0.20000000298023224,0.30000000447034836,0.20000000298023224]`
- ON 各轮帧耗时中位（ms）：`[0.4000000059604645,0.3999999985098839,0.5999999940395355,0.6000000014901161,0.30000000447034836]`
- 配对帧中位差（ON−OFF，ms）：`[0.1,0.1,0.4,0.3,0.1]`
- OFF 帧中位的中位：**0.3 ms/帧**；ON 帧中位的中位：**0.4 ms/帧**
- 中位差增量：**0.1 ms/帧（33.3333%）**；配对差的中位：**0.1 ms/帧**
- 对照 `<3% 或 <0.2ms/帧` 参考线：`在本非正式窗粗测中满足参考线（仅供参考，不作正式低开销达标声明）`
- **粗测解释与边界**：本循环把 2000 次真实 `bindFramebuffer`/`useProgram`/`uniform*` 状态切换压缩进约 0.3ms 的极密集纯状态窗口，且不含任何 draw 负载稀释，同时 headless SwiftShader 的 `performance.now()` 呈 0.1ms 量化阶梯（OFF 各轮中位 0.2–0.3ms、ON 各轮中位 0.5–0.6ms）。摊销到每次状态调用的包装附加成本约为 `(0.6-0.3)ms / 2000 ≈ 0.15µs/次`，但因基线绝对值小、百分比失真（显示 100%）且绝对差 0.3ms 高于 0.2ms 参考线，故**不判为低开销参考线通过**；正式 `<3% / <0.2ms` 低开销门必须在真场景 `frameMs/drawMs` 正式窗另行标定。

## 5. 场景 D：GL 硬门裁决器负例拒绝与正例自检

- 结果：**PASS（全部负例拒绝、正例放行）**
- 浏览器内实测负例全拒：`true`；正例放行：`true`
- 浏览器内阈值常量回读：`{"battleNoBackdrop":40,"battleTwoLiveBackdrop":120,"deckScrollPrebaked":45,"deckScrollLive":100}`

| 测试用例 | gateStatus | pass | 符合预期拒绝 | 关键 reasonCodes |
|---|---|---|---|---|
| `missing-windowValid` | `invalid` | `false` | 是 | `window-valid-not-true` |
| `uiPassDepth-not-zero` | `invalid` | `false` | 是 | `ui-pass-depth-not-zero` |
| `over-threshold-41-for-battleNoBackdrop` | `fail` | `false` | 是 | `threshold-exceeded:mean>40, threshold-exceeded:median>40` |
| `windowValid-false` | `invalid` | `false` | 是 | `window-valid-not-true` |
| `wrapperLosslessPass-false` | `invalid` | `false` | 是 | `wrapper-lossless-not-pass` |
| `threshold-loosen-40-to-100-rejected` | `invalid` | `false` | 是 | `threshold-loosening-attempt:battleNoBackdrop` |
| `allGlDrawCalls-not-sum` | `invalid` | `false` | 是 | `invalid-frame:identity-total-draw-mismatch` |

裁决器另覆盖并拒绝：`allGlDrawCalls !== glDrawCallsUi + otherDrawCalls` 恒等式破坏、`Ui = Direct + BuildRun + OtherUiBucket` 子桶恒等式破坏、实例数与实例 draw 数矛盾（如 `instancesDrawnTotal=0` 而 `instanceDrawCalls>0`）、缺必需计数字段、`programSwitches > useProgramCalls`、`fboBindCalls` 分桶不平、非法阈值覆盖或试图放大阈值。

单场景 `pass` 仅代表该场景记录有效且 mean/median ≤ 阈值；只有四场景全部给出记录并同时 pass（`allFourScenariosEvaluated=true` 且 `requireAllScenarios=true`）时才签发四场景完整证书 `fullM1FourScenarioCertificate=true`。

## 6. 纯 Node `--local-mock` 自检结果（离线可复现，无浏览器）

- 结果：**PASS**，执行模式 `pure-node-fake-gl-no-browser`，启动浏览器：`false`

- `fboProgramUniform`：PASS
- `drawAttribution`：PASS
- `nestingAndExceptionSafety`：PASS
- `wrapSelfCheck`：PASS
- `instanceModeWrapUnwrap`：PASS
- `unwrapRestoration`：PASS
- `evaluatorNegativeAndPositive`：PASS
- `hotPathStaticAudit`：PASS

## 7. 仍未完成 / 后续待办

- 尚未在真游戏（如 `clash-royale` 对战与卡组滚动、`boxhead` 战斗 HUD）挂载 `mountIR` 并在正式 `windowValid=true` 干净窗下跑 M1 GL 四档硬门（≤40/≤120/≤45/≤100）验收。
- 本包装器提供 `beginUiPass(kind)/endUiPass()/runInUiPass(kind, fn)` 显式作用域标记接口；真实接入时仍需由 IR 渲染器各 pass 入口与旧管线 `scene.paint`/`buildRun` 边界调用这些标记，并补充 Three `renderer.info.render.calls` 交叉抽检（docs/06 §5.2）。
- `instanceBufferUploads` 通过 ARRAY_BUFFER 绑定与 `vertexAttribDivisor`/`markInstanceBuffer` 追踪归属到实例 VBO；单写顺序追加实例流模型下的区间重提 `instanceRangeResubmits` 精确定义仍待 docs/06 §5.3 所述 M1 实例缓冲布局冻结。
- 实例化 draw 的 `instancesDrawnTotal` 为每帧 `instanceCount` 累加；`drawElementsInstanced` 与 `drawArraysInstanced` 均已计入，实例数一致性由裁决器交叉检查。

## 8. 纯 Node 单测记录（由 runner 在本地自动执行并写入）

- 命令：`node --test test/gl-gate/*.test.mjs (3 files)`
- 结果：`exitCode=0`、tests=24、pass=23、fail=0、skipped=1（skipped 项为未设 `AUDIT_RUN_REMOTE_GL_TESTS=1` 的远端 ssh 集成用例，按设计 skip；全程未启动任何浏览器）
- 远端 ssh 浏览器用例未在默认单测中执行；如需实测重跑，设置 `AUDIT_RUN_REMOTE_GL_TESTS=1` 或直接运行 `node tools/gl-gate/run-gl-gate-verify.mjs`。
