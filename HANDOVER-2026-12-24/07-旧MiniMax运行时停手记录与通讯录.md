# 07 · 旧 MiniMax 运行时停手记录、定时备份与通讯录（备查）

新 harness 若与 MiniMax 无关，本文可略过；若要恢复原 10 Bot 团队或查运行日志，这里保留了完整索引。

## 1. 本次为「任务全停」实际执行的动作与结果

| 项目 | 执行动作 | 实测结果 |
|---|---|---|
| Chief `self_reminder` | `self_reminder({action:'cancel'})` | 返回 `{"ok":true,"response":{"cancelled":true,"reminder_ids":["self-3bba2d338af71d05a3cdc0e5b927dacd"]}}`（后续未再创建新自提醒） |
| MiniMax Bot 常驻定时 1 | `delete_schedule({schedule_id:'sch_ec62faf34868'})` | 返回 `{"deleted":"7x24 持续巡逻看门狗","schedule_id":"sch_ec62faf34868"}` |
| MiniMax Bot 常驻定时 2 | `delete_schedule({schedule_id:'sch_bd3581f0e7bd'})` | 返回 `{"deleted":"每日收口汇总","schedule_id":"sch_bd3581f0e7bd"}` |
| 定时复核 | `list_schedules({})`（Chief 是主 Bot 可见全部） | 13:49 二次复查返回 `[]` |
| 桌面 cron 复核 | `cron_read({view:'list', limit:100})` | `count:0, tasks:[]` |
| 活跃 Bot 会话 | 先 `session_send` 发安全停手与保留现场指令给性能官/探针/布局三会话（90s 内部分卡在长工具回合未及时读完），随后对这 3 个会话调用 `session_interrupt` | 探针在中断前已自行写停手文件并回复确认；`session_interrupt` 返回中 2 个成功、1 个返回「stop signalled but turn still closing」，随后二次读 sqlite 确认全部回合锁释放 |
| 运行时 sqlite（只读）复核 | 打开 `C:\Users\ScottMeyers\.minimax\v2\sqlite\runtime-state.sqlite`（readOnly） | 13:49 复查 `local_runtime_session_locks` 只剩 Chief 会话 `mvs_9fc4c8c8fd8c4c4b8e298296d3f17ebb`（本会话最终回复后该锁也会自然释放），`local_runtime_queue_items` 计数为 0 |
| 机器与槽锁复核 | Node + PowerShell 检查 | `.team/chrome.lock` 不存在；活跃非计时槽=0；`chrome.exe` 进程数=0；`task_query` 无 running 后台任务 |
| 未触碰项 | 微信开发者工具、`minigame-1`、各 git 工作树代码 | 未刷新/点击模拟器，未做任何丢弃代码的 checkout/reset/clean |

**注意（关于被中断会话的残留上下文）**：旧 MiniMax 会话里仍保留着被中断回合的对话历史（`session_interrupt` 只终止回合不清历史）。如果新 harness 复用旧 MiniMax 运行时并给旧 Bot 发新消息，这些 Bot 只会响应新消息；但为防旧上下文干扰，**建议新 harness 新开自己的会话/子任务，不要依赖旧 Bot 会话记忆**——所有事实都已写进本交接目录。

另外桌面上有一张从未被用户回答的异步问题卡片（`ask_6291ce42b90e9a317319094e`，询问是否授权改皇室背景 Three 循环）：它属于本会话的旧问询，若新 harness 看不到可忽略；它的内容就是「默认不改 `games/`，须用户明确授权」。

## 2. 被删的两个 MiniMax Bot 定时原始配置（若要恢复可原样重建）

**定时 1**（原 `schedule_id: sch_ec62faf34868`）：
- `name`: `7x24 持续巡逻看门狗`
- `kind`: `interval`, `every_minutes`: `60`, `bot_id`: `bot_1fe168d411b2`（总组长）
- `prompt` 原文：
  ```text
  你是 Chief，做一次 7x24 持续巡逻：读取 D:\Projects2027\lowpoly-game\.team\sprint.md 与 board.md，查各 Bot 任务状态（get_tasks/list_helpers）、.team/chrome.lock 与 .team/slots 占用、typora 各工作树分支状态。若有空闲官且 Backlog 有可领条目（探针续探、巡检复巡、性能切口、微信模拟器主路径、接入 readiness、缺陷分诊、S1/S2/U4 收口），按闭环立即派单（巡检差异→探针用例→渲染/布局修复→质检验收→巡检复巡）；若发现已完成待合并项，质检 PASS 后由你合并。若各官都在跑或无新信息，只短报「无变化，X 在跑、Y 待结果」并结束本轮，不要重复派同一活、不要跑计时门。失败重试最多 2 次后升级记录到 sprint.md。
  ```

**定时 2**（原 `schedule_id: sch_bd3581f0e7bd`）：
- `name`: `每日收口汇总`
- `kind`: `daily`, `time`: `09:00`, `bot_id`: `bot_1fe168d411b2`
- `prompt` 原文：
  ```text
  你是 Chief，做每日收口：汇总过去 24 小时 typora 与根仓的合并（PR/提交短哈希）、switch-lab 判定集变化、巡检覆盖矩阵变化（.team/work/patrol/）、Sprint 条目状态、当前阻塞与明日队列，更新 D:\Projects2027\lowpoly-game\.team\sprint.md 后给用户发一条简洁中文汇总（已完成/进行中/阻塞/下一步）。只报已核实的事实，不确定的写「待确认」。同时检查空闲官并按 Backlog 派下一批活，保持 7x24 闭环不断。
  ```

## 3. 旧 10 Bot 编制与 bot_id（来自 `list_team`）

- 群：`typora 工坊`（`group_id: grp_c0fe3a4c6643`）
- `bot_1fe168d411b2` 总组长（Chief，主 Bot，角色总管/唯一合并发布门）
- `bot_8816758ab358` 渲染组长（渲染/文本线执行组长，工作树 `typora-wt-render`）
- `bot_a61768b4a24b` 布局组长（布局线执行组长，工作树 `typora-wt-layout`）
- `bot_5b50f91a8b97` 独立质检官（只验不修，工作树 `typora-wt-qa` / `typora-wt-verify`）
- `bot_c4c399fa7152` 性能分析官（性能分析 + 正式计时唯一执行人，`typora-perf`）
- `bot_aa8c678f05b8` 微信组长（微信构建与模拟器，工作树 `typora-wt-wx`）
- `bot_7787131c37a5` 探针分析官（测试复现分析员）
- `bot_12351820d6e6` 接入执行官（限 `lowpoly.json` 标记）
- `bot_46c6f50da14d` 发版准备官（账本/发布准备，不合并）
- `bot_697239294881` 巡检分析官（全站巡检分析员，工作树 `typora-wt-patrol`）

## 4. 常用会话 session_id 与被中断回合（本次停手实测）

| 会话 | session_id | 停手时关联内容 |
|---|---|---|
| Chief 本会话 | `mvs_9fc4c8c8fd8c4c4b8e298296d3f17ebb` | 本会话 |
| 探针 Phase 0 | `mvs_045b01640d92470eb56147613b3e6b50` | 原回合 `turn_a562b639-1c1f-4ca8-a0c7-fc92acfa78fd`（已停；探针主动回复已停手） |
| 布局 Phase 1a | `mvs_1ccc21220263461e9d630f2e1273b8c6` | 原回合 `turn_d159a293-87eb-49c6-abfc-094a1d6cdae8`（已中断） |
| 性能官 A/B | `mvs_5799981aa6e94358b8bc4a8439c57d23` | 原回合 `turn_86eec961-0673-4ded-8026-7248cb5e5da0`（已中断；其停手指令曾被它读到并回复准备清理） |
| 独立 QA | `mvs_b0fe7ee2136044d6bbf6fa6328fef47b` | 空闲（最后一单 PR #279 已交 PASS） |
| 渲染组长 | `mvs_a84f9d325de14f1ba9267f6a7c01af55` | 空闲（PR #279 已交付） |

`.team/work/bot-sessions.json` 存有上述通讯录的 JSON 副本。旧运行时跨 Bot `message_bot` 今天多次出现目标空闲也卡 `queued` 十几分钟的现象；若新 harness 继续用 MiniMax Bot 体系，**优先用 `session_send({session_id, content, source:'local'})` 直达会话**（秒级 `activated`/`steered`），若不得已用 `message_bot` 后卡住，先 `cancel_tasks({task_id})` 取消滞留 task 再 `session_send`，防止同一指令执行两次。
