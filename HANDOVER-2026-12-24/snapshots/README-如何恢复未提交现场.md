# 未提交现场无损快照恢复说明（永不删除）

## 首选方式：直接沿用原工作树（代码原样在磁盘上，最快最完整）

中断时只停了进程与回合，没有执行任何 git checkout/reset/clean。以下两个工作树的代码就是停手瞬间的完整现场，直接在原目录继续即可，无需打补丁：

1. Phase 0（perf-cases v2）：D:\Projects2027\lowpoly-game\typora-wt-perfv2
   - 分支 test/perf-cases-v2-ai-pipeline-20261224（HEAD c8d1260，未提交 8 个修改文件 + 未跟踪目录 perf-cases/lib/ 4 个新模块）。
   - 内有 node_modules junction 指向 D:/Projects2027/lowpoly-game/typora-wt-layout/node_modules（gitignored）。以后若用 git worktree remove --force 清理临时工作树，先用 Node fs.unlinkSync(junctionPath) 摘除 junction，确认主目标 node_modules 完好。
2. Phase 1a（boot.js __typoraMetrics）：D:\Projects2027\lowpoly-game\typora-wt-layout
   - 分支 feat/boot-frame-metrics-api-20261224（HEAD c8d1260，未提交 src/page/boot.js 与 test/p0-boot-dpr-sync.test.mjs）。
   - 这是常用布局工作树，里面挂着未提交文件。新任务请另建临时工作树，不要在这个工作树里 checkout/reset 冲掉未提交代码；等 Phase 1a 提交推送后自然干净。

## 保险方式：用备份 patch / 未跟踪副本恢复到别处

补丁位于 snapshots/patches/，未跟踪非忽略源码副本位于 snapshots/untracked/。全部工作树与仓库状态清单见 snapshots/git-state-snapshot.json。

### 恢复 Phase 0 到干净工作树（建议先 checkout 到原基点 c8d1260；在新 origin/main 上试 git apply 一般也能成）

```powershell
git checkout --detach c8d126002cf783564fe9dd0313bf50c14dd035f2
git apply "D:/Projects2027/lowpoly-game/HANDOVER-2026-12-24/snapshots/patches/typora__D_Projects2027_lowpoly-game_typora-wt-perfv2.unstaged.patch"
Copy-Item -Recurse -Force "D:/Projects2027/lowpoly-game/HANDOVER-2026-12-24/snapshots/untracked/typora__D_Projects2027_lowpoly-game_typora-wt-perfv2/perf-cases/lib" "./perf-cases/"
```

### 恢复 Phase 1a 到干净工作树

```powershell
git checkout --detach c8d126002cf783564fe9dd0313bf50c14dd035f2
git apply "D:/Projects2027/lowpoly-game/HANDOVER-2026-12-24/snapshots/patches/typora__D_Projects2027_lowpoly-game_typora-wt-layout.unstaged.patch"
```

### 其它快照说明

- snapshots/ 里其它文件（如根仓 hub-lowpoly-game 的 patch/untracked，或 typora-wt-wx 的未跟踪 site/ 副本）对应停手前就存在的历史本地现场（根仓原有的 9 项本地改动、早先 rel2 同步遗留的暂存 site/ 等），不是本次在途任务产物；保留只为不丢东西，一般无需恢复。
- Phase 0 与 Phase 1a 均 0 本地 commit、未 push；远端已有 PR 均已合并或处理完毕，远端任务分支已删净。
