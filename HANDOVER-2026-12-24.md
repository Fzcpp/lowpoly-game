# 新 Harness 接手指南（00 先读我）

> 封档时间：2026-12-24 13:50（北京时间 UTC+8）
> 封档原因：用户指令「任务全停，写足够多足够详细的交接文档，我换个 harness 继续做」，随后补充「继续，并写一段交接的话发给新 harness 直接接手全部任务开始做」。
> 本文件适用对象：**任何新 harness / 新 Agent（不必与旧 MiniMax Bot 体系相同）**。所有续跑步骤都优先给出跨 harness 通用的 Node / PowerShell / git / GitHub REST 命令；旧 MiniMax Bot 的会话与机器人信息单列在第 7 份文档，仅作参考。

---

## 0. 一句话现状与最优先要接的三件事

「电子那个风」的 typora 引擎优化项目。子仓 `Fzcpp/typora` 远端 `main` 已推进到 **`1df773dadb4f291191964adcd5716c05b45618d4`**（判定集 **208 例 / next=221**，入库 wasm sha256 `28cc01e7387ea27a22fe581b456ca1b26e40621e09df467405ce40ef5841c526`）。线上 GitHub Pages 仍停在用户点名发布的 `T_rel=03776d2`（线上 `report.json` 刚核 HTTP 200、`199/199`）；本地 `minigame-1` 停在 `fff015e`（用户上午点名玩过）。12 个工坊/游戏仓已按用户裁决全部换成 PolyForm Noncommercial 1.0.0 非商业协议。

用户叫停时有三件活儿刚做到半路（代码与脚本全部完整保留），**接手后的推荐优先顺序**：

1. **【最高优先，用户原始痛点：皇室卡组滚动掉帧】跑已就绪的干净窗正式 A/B，裁决新滚动缓存能否切默认开**：
   - 根因 B（纯滚动时静态段纹理 `buildRun` 每帧重烘）修复 **PR #279** 已 QA PASS 并以「默认关闭开关 `__typoraEnableScrollLayerOffsetCache`」合入 `1df773d`。
   - 性能官在叫停前**已经写好了测试脚本并通过语法检查、且已把含该开关的测试页构建到指定目录**，只是还没跑出 smoke / formal 结果 JSON。
   - **接手动作**：直接在 PowerShell 跑 `D:\Projects2027\lowpoly-game\.team\work\perf\run-pr279-smoke.ps1`（冒烟约 50s）确认 engaged 后跑 `run-pr279-formal.ps1`（自带严格「排空所有活跃槽与 Chrome 再建锁」的外层包装）。详细判据与切默认后续步骤见 **`03-未完成任务现场与续跑指南.md` 第 A 节**。
2. **【动态测试流程 Phase 0】收好 `perf-cases` v2 未提交代码并补齐自检合入主线**：
   - 代码已写完大部分，**全部未提交地躺在工作树 `D:\Projects2027\lowpoly-game\typora-wt-perfv2` 里**（8 个修改文件 + 新增 `perf-cases/lib/` 4 个模块；另有 patch 与未跟踪文件备份）。探针自己的停手说明在 `D:\Projects2027\lowpoly-game\.team\work\handover-stop-phase0.md`。
   - 已验证：假开关负例能判 `valid:false`、合成页人为位移负例能抓 `renderRegressionSuspect`、引擎分段指标已能读到非 NaN 数值。
   - **接手动作**：在**同一个工作树**继续（不要 checkout/reset！），完成 4 项剩余自检（详见 `03` 第 B 节）→ 提交白名单仅 `perf-cases/**` → push 开 PR 合入。它是后续「多子代理并行写用例」的前置（场景接口须先冻结）。
3. **【动态测试流程 Phase 1a】收好 `boot.js` 官方帧遥测接口 `__typoraMetrics` 未提交代码并验完合入**：
   - 代码也已写好（`src/page/boot.js` +160 行、`test/p0-boot-dpr-sync.test.mjs` +157 行纯新增），**未提交地躺在工作树 `D:\Projects2027\lowpoly-game\typora-wt-layout`**（分支 `feat/boot-frame-metrics-api-20261224`）。
   - **接手动作**：在该工作树直接跑 `npm test`、fresh 表全量 208 conformance 与真浏览器 `__typoraMetrics` 探针 → 提交白名单仅这 2 个文件（`package.json` 保持 0 diff）→ push 开 PR 做独立 QA 后合入。详见 **`03` 第 C 节**。

**后续链式事项（1–3 落地后或穿插推进）**：首批「2 路子代理并行写 4–6 个用例、统一回放」试点（规则已获用户批准并写入团队记忆，全文见 `04`）→ `perf-cases` 正式基线标定写 `confirmed:true` 预算（`04` 与 `05`）→ 剩余 P2/OBS 缺陷 backlog（`05`）。

---

## 1. 已核实「全停」证据（截至 13:49 二次复查仍成立）

| 检查项 | 实测状态 |
|---|---|
| MiniMax Bot 常驻定时 | `list_schedules` 返回 `[]`（原 `sch_ec62faf34868` 每小时巡逻与 `sch_bd3581f0e7bd` 每日 09:00 收口已 `delete_schedule` 删除；原始 prompt 备份见 `07`） |
| 桌面 cron 定时任务 | `cron_read view=list` 返回 `count:0` |
| Chief `self_reminder` | 已 `cancel` 返回 `cancelled:true`（ID `self-3bba2d338af71d05a3cdc0e5b927dacd`） |
| Bot 会话回合锁（只读查 `C:\Users\ScottMeyers\.minimax\v2\sqlite\runtime-state.sqlite` 的 `local_runtime_session_locks`） | **只剩本会话 `mvs_9fc4c8c8fd8c4c4b8e298296d3f17ebb`**；探针/性能/布局三个会话的锁均已释放；`local_runtime_queue_items` 计数为 0 |
| 本机后台任务 | `task_query` 返回 12 条全部 `succeeded`/`failed` 终态，无 running |
| `.team/chrome.lock` | 不存在 |
| `.team/slots` 活跃槽 | **0 个**（排除 `released*`、`README*`、`V5-CLEANUP*` 后） |
| 全系统 `chrome.exe` 进程数 | **0** |
| 微信开发者工具模拟器 / `minigame-1` | 全程未在停手阶段触碰；工程仍 190 文件、4 个自定义文件哈希未变 |
| GitHub `Fzcpp/typora` 开放 PR / 远端分支 | 开放 PR=0，远端仅 `main`（本地各工作树 `lane/*` 分支存在不影响远端） |

**结论：当前没有任何自动循环会在后台继续跑测试、派单或合并 PR。** 本文件写入过程只做文件写入、账本追加和只读核查，不会启动任何任务。

---

## 2. 交接目录文件索引（全部位于 `D:\Projects2027\lowpoly-game\`）

- 快速入口副本：`D:\Projects2027\lowpoly-game\HANDOVER-2026-12-24.md`（内容与本文相同，方便一眼看到）。
- 主目录：`D:\Projects2027\lowpoly-game\HANDOVER-2026-12-24\`
  - `README-00-START-HERE-新Harness接手指南.md` — 本文。
  - `01-仓库发布与线上本地版本全景.md` — 12 个 GitHub 仓最新 SHA、线上 Pages 真实 URL 与版本、根仓 gitlink、`minigame-1` 现状与备份、全部本地工作树清单。
  - `02-性能与质量历史定论防回潮档案.md` — 性能底座定论、Live Self-Warm 为什么负收益（完整数据）、预热/PREBAKE/CCC 止损史、RSCALE 与判定容差铁律、皇室卡组掉帧根因 A/B 定论数据。
  - **`03-未完成任务现场与续跑指南.md` — 最核心执行手册**：A 干净窗 A/B、B Phase 0 v2、C Phase 1a、D 后续链式任务，每项含现成文件路径、可直接复制的命令、验收判据与坑点。
  - `04-动态测试架构定案与并行写用例规则.md` — 用户拍板的整套动态测试设计 + 多子代理「并行写用例、统一回放」完整规则与首批试点建议。
  - `05-缺陷Backlog与未修事项清单.md` — 已知 P2 / OBS 缺陷与巡检勘误、每一项的证据报告路径与处理优先级建议。
  - `06-主机工具链操作与防踩坑手册.md` — Windows 权限红线（严禁 `Remove-Item`）、`run_code`/PowerShell 脚本写法、conformance 表同步与超时口径、GitHub PR/push 认证、微信 `wechatide` CLI 精确用法与红线。
  - `07-旧MiniMax运行时停手记录与通讯录.md` — 旧 10 Bot 编制 bot_id / session_id、被中断的 turn ID、被删定时的原始 prompt 全文、停手时间线（供追溯或恢复原 Bot 环境）。
  - `snapshots/` — **无损代码快照备份（永不删）**：`git-state-snapshot.json`（所有仓库与 worktree 状态）、`patches/*.patch`（未提交 diff 与未推送邮件补丁）、`untracked/`（未跟踪非忽略新源码文件副本）、`README-如何恢复未提交现场.md`（逐字恢复命令）。

**给用户直接复制发给新 harness 的接管话术**另存于同目录 **`HANDOVER-PROMPT-给新Harness的接管指令.txt`**（同时在对话最后回复中以代码块给出）。

---

## 3. 十条不可逾越的红线（新 harness 务必遵守，用户高度看重）

1. **严禁 `Remove-Item`**（宿主安全策略会报 `PTC_PERMISSION_DENIED`，不要试图绕过）：释放锁/槽一律 `Rename-Item` 改为 `released-*` 或 `chrome.lock.released-*`；临时目录/临时用例清理优先 `git checkout` 还原 tracked 后用 Node `fs.rmSync` 精确删本次新建的未跟踪路径；清理临时 git worktree 用 `git worktree remove --force`、本地分支用 `git branch -D`。
2. **永不删除任何备份目录**（`.team/work/wx/backups/`、`typora-wt-wx/out/minigame-1-backup-*`、`HANDOVER-2026-12-24/snapshots/` 以及未来新建备份一律只增不删）。
3. **发布边界铁律**：新修复只合 `Fzcpp/typora` 子仓 `main`（走短分支 PR + 独立 QA PASS 后 squash，合前核 PR `head.sha` 与 QA 签名 sha 一致且 `mergeable=true`，合后删远端/本地分支并 `fetch --prune`、`worktree prune`）。**未经用户点名，绝不自动上线 GitHub Pages、不 bump 根仓 gitlink、不同步线上 `switch-lab` 看板、不动 `minigame-1`。** 用户点名「更新 minigame-1」时也只同步本地工程，不自动上线上。微信平台 `upload`/提审/发布永远不做。
4. **不改 `games/` 游戏源码**（红线；唯一曾被讨论过的例外是「皇室菜单背景 Three 循环」，授权卡片一直未获用户明确点选——**默认未授权**）。判定用例 golden 只能由官方 Chrome 生成（`tools/golden.mjs`/`tools/reference.mjs`），绝不手改 golden、绝不放宽 `inkMassMax=0.15` / `blobMax=16` 容差。`package.json` 默认 0 diff。
5. **画质铁律**：RSCALE-1 固定默认 **2x**（`maxRenderScale=2` / `maxRenderPixels=2200000`）。
6. **性能路线铁律**：默认开启的新性能候选，必须过独立 QA PASS + 干净 `chrome.lock` 独占、`windowValid=true` 正式单变量 A/B 有正收益且像素无回退，才能切默认开；纯正确性修复、纯删已证负收益/死代码 QA PASS 即可合（如本次 #279 默认 off 的合入）。预热、PREBAKE、样式键 CCC 已证伪，无新数量级证据不重启（见 `02`）。
7. **代码所有权与在途约束**：同文件面同一时刻只一名写者；改 `layout_kernel.wasm` 的在途 PR 最多 1 个（cargo release 重建且 QA 独立重建核 byte_equal）；改 `conformance/cases.json` 的在途 PR 最多 1 个（编号只追加不回退，`next_new = max(当前 next, 新登记最大 number+1)`，数组 number 严格升序）。
8. **资源调度**：计时敏感 A/B 用 `.team/chrome.lock` 独占，且建锁前必须等到活跃非计时槽=0 且 `chrome.exe` 进程数=0（防 `preChromeCount=16` 污染窗口）；非计时重命令（模拟器、conformance、runtime-layout 等）最多用 `.team/slots` **2 个活跃槽**（统计时排除 `released*`/`README`/`V5-CLEANUP`），单任务同时只占 1 槽，Chrome 前检查 `chrome.lock` 不存在。
9. **微信工程红线**：`project_list --scope all` 必须始终 `count=1` 仅 `C:\Users\ScottMeyers\WeChatProjects\minigame-1`（`typora_smokeTest`，appId `wx034c7b3ce2e065b1`）；严禁 `project_import`/`project_remove`，严禁对临时目录开窗；4 个自定义文件哈希永不变；工程总文件数恒为 190；截图写工程外（详见 `06`）。
10. **诚实标注证据层级**：`mock < 插件 H5 预览 < 开发者工具模拟器 < 真机`；非独占计时数据一律标「非独占参考」，只有满足严格锁条件的才标 `windowValid=true`；QA 正确性 PASS 与性能正收益是两回事（Live Warm 就是 QA PASS 但计时负收益的典型）。

---

## 4. 环境关键路径速查

- 本地总站仓（根仓 git 仓）：`D:\Projects2027\lowpoly-game`（含 `games/` 9 款游戏子仓与 `switch-lab` 子仓，含 `.team/` 团队账本与报告、含根 `site/`）。
- 引擎子仓主目录：`D:\Projects2027\lowpoly-game\typora`（**detached `5c14480`，不要动它**，新任务请 `git worktree add` 新建干净工作树或复用干净 `lane/*` 工作树）。
- 官方 Chrome：`C:\Program Files\Google\Chrome\Application\chrome.exe`（跑脚本前设环境变量 `CHROME` 为该路径）。
- 微信开发者工具 CLI：`wechatide` 在 PATH（已登录，client 固定 `dsh`）。
- GitHub 认证：环境变量 `GITHUB_TOKEN` 或 `GH_TOKEN` 在进程环境中可用（12 个仓库均归属用户 GitHub 账号 `Fzcpp`）。
- 团队账本：`.team/board.md`（实时事件流）、`.team/sprint.md`（Sprint 账本，09:00 收口历史及我们追加的 #219/#220 记账）。
- 已有架构契约文档（已在远端 `origin/main`）：`docs/DYNAMIC-PERF-TESTING-ARCHITECTURE.md`（PR #280 合入）。注意本地一些未同步到 `1df773d` 的旧工作树里还没有它，可用 `git fetch origin` 后 `git show origin/main:docs/DYNAMIC-PERF-TESTING-ARCHITECTURE.md` 查看。
