# audit-lab · Audit 实验看板

audit 项目的实验 / 数据看板：把 `audit/reports/**` 的静态审计与后续阶段实测数据收进 `data/`，再组装成可静态托管的 `site/`。

看板形态参照 `games/switch-lab`（机制判定实验室）——零依赖 vanilla 静态站点 + Node 刷新 / 构建脚本 + 内容哈希 `?v=` 重写——但 audit-lab **不跑判定、不启动浏览器、不访问网络**，只读 `audit/` 的既有报告；实验执行与浏览器门在 `audit/` 与本机 Chrome 完成。

## 当前数据（M0a + 可选 M0b / M1 多报告源）

- 基础数据源：`../audit/reports/m0a/m0a-results.json`（schema `m0a-static-1`）与 `../audit/reports/m0a/M0A-REPORT.md`；`typoraBaselineCommit` 读自 `../audit/typora-baseline.json`。
- 4 款游戏：`clash-royale`、`boxhead`、`brick-breaker`、`sheep-sheep`。
- 47 处 `innerHTML` 赋值点（26 非空 / 25 可静态还原 / 1 非字面量），45 个源码模板组（14 个 childTemplate）。
- 统一门（最保守权重口径 Top-50 `templateSourceId` 覆盖率 ≥60%）：4/4 游戏与合并池均判 `continue-component-ir`，即「静态支持继续组件 IR（待 M0b 运行时验证）」；Top-50 在组数 ≤50 时已饱和，需结合 Top-10 / Top-20 与 M0b 运行时采样解读。
- 当 `../audit` 只有 M0a 报告（没有 M0b / M1 / mountIR / divergences / baseline 额外报告）时：`report.json` 与 M0a-only 版本**逐字节一致**（无 `m0b` 键、`experiments: []`、M0b–M3 `phases[].status` 均为 `pending`）。
- 当 `../audit` 存在下表任一额外报告源时，自动把已有报告收进 `data/raw/` 并做自适应摘要提取；同一批实验清单中尚未产出的实验项 `status` 记为 `'pending'`，`summary` 写明「未运行/待实测」：

| 报告源（相对 `audit/`） | 产出字段 / `experiments[].id` | `status` / `evidenceStatus` 规则 |
| --- | --- | --- |
| `reports/m0b/runtime-clash-royale.json`、`runtime-boxhead.json`、`M0B-RUNTIME-REPORT.md` | 顶层 `m0b` 节点（`source`/`raw`/`games`/`aggregate`/`caveats`）+ 实验 `m0b-runtime-sampling`（`phase: "M0b"`） | 两款 JSON 齐：`prototype-measured` / `evidenceStatus: "measured"`；部分到位或无 M0b 源文件：`pending`，summary 写明「未运行/待实测」 |
| `reports/m1/BATCH-PROTOTYPE-REPORT.md`、`batch-prototype.json` 及 `reports/m1/**` 的 PNG/JPG | 实验 `m1-batch-prototype`（`phase: "M1"`），含 `images` 映射与 `metrics`（draw calls、`bufferSubData`、updateLoop JS 耗时、pixelDiff 等） | `batch-prototype.json` 在：`prototype-measured`；仅 MD 或缺失：`pending`（「未运行/待实测」） |
| `reports/mountir/mountir-results.json` 及 `reports/mountir/` 下报告/图片 | 实验 `m1-mountir-prototype`（`phase: "M1"`） | JSON 在：`prototype-measured`；否则：`pending`（「未运行/待实测」） |
| `reports/divergences/results.json` | 实验 `divergences-live-results` | 存在才追加（`prototype-measured`）；缺失跳过、不生成 pending 项 |
| `reports/baseline/c8b2f04-four-blocks.json` | 实验 `m0b-four-blocks-baseline`（`phase: "M0b"`） | 存在才追加（`prototype-measured`）；缺失跳过、不误判 |

- `phases[].status` 的取值集合保持 `done` / `pending` 不变：实验原型或采样报告到位**不等于**统一硬门验收通过，因此 M0b / M1 在硬门全过前 `status` 仍为 `pending`，另外用可选字段 `evidenceStatus`（`"measured"` / `"partial"`）、`evidenceSummary` 与 `experimentIds` 表达证据进度。
- 每项实验结构为 `{ id, phase?, name, status, summary, metrics, artifacts, caveats, artifactSources, images? }`；完整字段定义见 [`DATA-CONTRACT.md`](DATA-CONTRACT.md) §6。
- **当前 `tower-base` 内已提交的 `data/report.json`（M38 已合入，merge `9d5137b`）实际内容**：
  - `phases`：`M0a` `status: "done"`；`M0b` `status: "pending"` + `evidenceStatus: "measured"`（`experimentIds: ["m0b-runtime-sampling"]`）；`M1` `status: "pending"` + `evidenceStatus: "partial"`（`experimentIds: ["m1-batch-prototype", "m1-mountir-prototype"]`）；`M2`、`M3` `status: "pending"`。
  - `experiments`（3 条）：`m0b-runtime-sampling`（`prototype-measured`，步骤通过 **33/33**、DOM 写调用 **19154** 次 / 实际变更 **2699** 次，注明 L1/L2/L3 为【估算】、未测计时硬门）；`m1-batch-prototype`（`prototype-measured`，draw 6/6、K=200 均摊 0.1060/0.1150ms、`paintDiffRatio` 0.0185%，明确非完整 M1 验收并附 PNG）；`m1-mountir-prototype`（`pending`，缺少 `reports/mountir/mountir-results.json`，未运行/待实测）。顶层 `m0b` 节点含 `source`/`raw`/`games`/`aggregate`/`caveats`。

## 命令

纯 Node 内置模块，零 npm install、零网络、零浏览器。

```bash
cd audit-lab

# 收集 audit 数据 → data/report.json + data/raw/
npm run refresh

# 指定 audit 根（优先级：--audit-root > 环境变量 AUDIT_ROOT > ../audit）
node tools/refresh.mjs --audit-root ../audit
AUDIT_ROOT=/path/to/audit npm run refresh

# 组装静态产物 → site/
npm run build

# 纯 Node 测试（node --test）
npm test
```

### refresh 做了什么

1. 解析 audit 根：`--audit-root` > `AUDIT_ROOT` > `path.resolve(<audit-lab>, "..", "audit")`。
2. 校验 `reports/m0a/m0a-results.json` 存在、合法且 `schemaVersion === "m0a-static-1"`、`games` 为 4 款并检查关键字段；读取 `reports/m0a/M0A-REPORT.md` 与 `typora-baseline.json`。缺文件 / 损坏 JSON / 字段不符都会给出明确中文报错并非零退出。
3. 在内存中扫描上述白名单额外报告源（M0b / M1 / mountIR / divergences / baseline），用自适应提取函数生成 `m0b` 节点与 `experiments` 条目；缺失的受管实验项标 `status: "pending"` 并在 `summary` 写明「未运行/待实测」；写入 `report.json` 的摘要文本会脱敏机器绝对路径与本地端口。
4. 清空重建 `data/`：将 M0a 两份源报告按 LF 规范化写入 `data/raw/`，额外文本源按 LF 规范化、图片按原始字节写入 `data/raw/m0b/` 与 `data/raw/experiments/`，并生成规范化 `data/report.json`（`schemaVersion: "audit-lab-1"`，字段契约见 [`DATA-CONTRACT.md`](DATA-CONTRACT.md)）。文本 `sha256` 与 `?v=` 均基于 LF 规范字节，PNG/JPG 基于原始字节；`.gitattributes` 统一 `eol=lf` 且 `*.png binary`。
5. 输出字节确定性：不写入运行期时间、随机数或机器绝对路径；连续两次运行逐字节一致，Windows 与 Linux（LF 检出）结果相同。没有任何额外报告源时，输出与旧版 M0a-only 逐字节相同。

### build 做了什么

- 要求 `data/report.json` 存在，否则失败并提示先运行 `npm run refresh`。
- 清空重建 `site/`；复制 `index.html`、`app.css`、`app.js`、`cover.js`、`cover.svg`（UI 三件套已由 M30 落地入库，正常全部复制；仅缺失时按规则跳过并 warn）。
- 递归复制 `data/` 到 `site/data/`（含 `data/raw/` 下任意深度子目录的 MD/JSON 与 PNG/JPG，保留相对路径），并校验 `report.json` 中所有 raw 指针（`m0a.raw`、`m0b.raw`/`source`/`games`、`experiments[].artifacts`/`artifactSources`/`images` 等 `data/raw/...?v=<sha10>`）在 `site/` 下真实存在。
- 若 `site/index.html` 存在，按内容 sha256 前 10 位重写其中 `app.css` / `app.js` / `cover.js` 的 `?v=` 查询串（与 switch-lab 相同）。
- 打印摘要：游戏数、模板组、赋值点、report 大小。

## 数据来源与后续扩展

- 当前只读数据源为 `../audit/reports/**` 与 `../audit/typora-baseline.json`，只扫描固定白名单路径（M0a 三件套 + 上表 M0b / M1 / mountIR / divergences / baseline 报告）。扩展 JSON 存在但不是合法 JSON 时会明确中文报错并非零退出；文件不存在则按 `pending`（未运行/待实测）或跳过规则处理。
- M2 / M3 等后续阶段仍按 [`DATA-CONTRACT.md`](DATA-CONTRACT.md) 的追加约定扩展：不删改既有字段语义、不破坏「无额外报告时与 M0a-only 逐字节一致」的兼容基线，修改 `report.json` 结构时同步更新 `DATA-CONTRACT.md`、`tools/lib/report.mjs` 与 `test/`。
- `data/` 与 `tools/` 必须入库；`site/` 是构建产物，不入库。
- 若当前审计报告在别的分支/worktree 尚未合并进 `../audit`，可先用临时合并目录运行 `node tools/refresh.mjs --audit-root <含 m0b/m1 报告的 audit 根>` 预览效果，不必改动 `../audit`。

## 私有仓状态

audit-lab 是 GitHub 私有实验仓 **`Fzcpp/audit-lab`**（private，`main`），远端已确认推送至 `81ea63d`（M30 UI；M38 及后续镜像同步由 Chief 按双 `.git` 轨执行，worker 不直接 push），但**暂未登记进 `lowpoly-game` 总站**：不写根仓 `.gitmodules`、不创建 `games/audit-lab` gitlink（外层 Tower `tower-base-20261224` 只把 `audit-lab/**` 当 mode `100644` 普通文件跟踪，严禁 `160000` gitlink）、不登记 hub 页面、不 push 根仓 `main`、不触发 Pages CI。`lowpoly.json` 已按 `docs/lowpoly.schema.json` 备好元数据（`id: audit-lab`、`order: 91`、`status: wip`），只有用户以后明确点名发布时才另行评估接入总站。

## 目录结构

```text
audit-lab/
├─ package.json          零依赖脚本入口（refresh / build / test）
├─ lowpoly.json          看板元数据（入口 index.html，封面 cover.svg，accent #35e0ff）
├─ cover.svg / cover.js  128×128 深色封面图标与占位脚本
├─ tools/
│  ├─ refresh.mjs        CLI：audit 报告 → data/report.json + data/raw/
│  ├─ build.mjs          CLI：data/ + 静态页面 → site/
│  └─ lib/               可导入核心：report.mjs（校验、规范化与扩展组装）、extra-reports.mjs（多报告源自适应提取）、refresh.mjs、build.mjs、util.mjs
├─ test/                 node --test 测试（真实 ../audit 数据 + 临时夹具 + 多报告源测试 + 源码扫描）
├─ data/
│  ├─ report.json        规范化看板数据（schemaVersion: audit-lab-1）
│  └─ raw/               M0a 原样副本，及存在时的 m0b/、experiments/（含深目录 PNG）原样副本
├─ DATA-CONTRACT.md      data/report.json 字段契约与 M0b/M1 扩展约定
├─ README.md / AGENTS.md
└─ site/                 构建产物（.gitignore 忽略，不提交）
```

## 看板 UI（M30 已上线说明与数据展示边界）

> 注：早期文档里的「UI 由 M19 实现、本阶段刻意不创建」是 M18 骨架期旧计划；实际 UI 由 **M30** 完成并已合并进本地 `tower-base-20261224`、推送至 `Fzcpp/audit-lab`（`81ea63d`）。`index.html` / `app.css` / `app.js` 均已真实落盘。

视觉沿用 switch-lab 的深色街机主题色（`--bg:#0b0f14`、`--panel:#111a24`、`--line:#22303d`、`--accent:#35e0ff`、`--accent-2:#b18cff`），全中文、不引外部字体与框架；数据入口固定为同目录 `data/report.json`，raw 链接取自 `m0a.raw` 等 `data/raw/...?v=<sha10>` 相对指针。

### 页面、hash 路由与功能（实读 `app.js` / `index.html` / `app.css` 核对）

| 分区 | Hash 深链 | 已上线功能 |
|---|---|---|
| ① 阶段总览 | `#/overview`（空 hash、`#`、`#/` 时以 `history.replaceState` 归一到 `#/overview`） | **总览 KPI 卡片**（覆盖游戏数、源码模板组数、循环子模板数、innerHTML 非空静态还原数、最保守 Top-10 / Top-20、最保守 Top-50 与统一门判定）+ **Top-50 组数 ≤50 饱和警示横幅**（`#saturation-warning`）+ **M0a→M3 路线图阶段卡片**（读 `phases[].status`、`summary`、`gateTarget`、`metrics`、`gateSource`）+ **4 游戏矩阵表**（点击行进入对应游戏详情） |
| ② M0a 模板审计 · 游戏详情 | `#/m0a`（默认首游戏）、`#/m0a/<game>`（`clash-royale` / `boxhead` / `brick-breaker` / `sheep-sheep`；未知游戏 ID 给出提示并回退展示首游戏） | **三口径 × 三权重覆盖率矩阵**（`templateSourceId` / `componentShapeKey` / `tagShapeKey` × `estimated` / `occurrence` / `lowerBound`，含 Top-50 饱和标记与非饱和集中度说明）；**Top 源码模板表筛选**（关键词包含过滤 `templateSourceId` / 文件路径、「仅伪元素非空」「仅槽位非空（slotTotal>0）」复选框、显示 x/y 条计数）；点击行或按 Enter/Space 打开**模板详情抽屉**（`#template-drawer`：槽位 T/A/C/S/F、外部依赖、伪元素、loopBound 依据、形态签名等完整字段）；**组件形态对照** `componentShapes` 表。宽表放在 `.table-wrap` 内局部横向滚动，不撑破页面 |
| 模板详情深链 | `#/template/<gameId>/<encodedId>`（`<encodedId>` 为 `encodeURIComponent(templateSourceId)`，如 `src%2Fmain.ts%3A363%3A10`） | 直达对应游戏详情并展开该模板详情卡片、滚动到抽屉位置；若该 ID 不在 `topTemplates`（受 `topListLimit=30` 截断）内，明确提示未找到并指引看原始 `m0a-results.json` |
| ③ 原始报告与门禁口径 | `#/raw` | 展示 `source` 来源哈希与 `m0aSchema`、`methodology` 折叠详情与 `limitations`、统一门规则说明；原始 JSON/MD 文件链接（带 `?v=` 内容哈希）+ **`M0A-REPORT.md` 内嵌纯文本预览**（按需 fetch、可展开/收起）；底部显示 `experiments` 条目数 |

### 交互、嵌入与移动端行为

- **hash 深链与前进/后退**：路由由 `location.hash` + `hashchange` 驱动，点击导航、打开模板详情与浏览器前进/后退一致恢复视图；同游戏内切换模板详情保持筛选状态（筛选条件存于内存 `state.filters`，不写入 hash）。
- **`#exit-btn` 退出契约**：顶栏「返回游戏厅」按钮（`id="exit-btn"`）发送 `window.parent.postMessage({ type: 'lowpoly:exit' }, '*')`，由外层 iframe 宿主关闭游戏页；不直接改 `window.top.location`。
- **加载失败与重试**：`fetch('data/report.json', { cache: 'no-cache' })` 失败时展示中文错误框与 **`#retry-btn`（「重试读取 data/report.json」）**按钮，点击重新请求；`#/raw` 的内嵌 Markdown 拉取失败也有明确错误提示。
- **移动端自适应（<760px）**：`app.css` 在 `@media (max-width: 1080px)` 与 **`@media (max-width: 760px)`** 下把布局切为窄屏单栏、缩小内边距并限制 `max-width:100%` 与 `.table-wrap` 内部横滚。reviewer 在腾讯云 Linux Chromium 实测 **22/22 项检查全过**（含 hash 深链、前进后退、筛选与详情抽屉、`#exit-btn` postMessage、**375px 窄屏无横向溢出**、加载失败与重试），6 张桌面/移动截图人工看图确认排版无重叠；纯 Node `npm test` 在 M30 基线为 **28/28 绿**。

### 当前 UI 展示范围与 M38 数据的边界（防误读）

1. **当前 `app.js` 页面只把 M0a 明细渲染成专门视图**：总览 KPI、饱和警示、4 游戏矩阵、覆盖率矩阵、Top 模板与详情抽屉全部读自 `report.m0a`；M0b–M3 在总览仅以 `phases` 阶段卡片展示 `status`（`done`/`pending`）、`summary`、`gateTarget` 等文本——**M38 后卡片会显示 `pending` 状态（硬门未过）**，不会因为 `m0b` 或 `experiments` 有实测数据就自动变成 `done` 或渲染 M0b/M1 图表。
2. **M38 收进 `m0b` / `experiments` / `data/raw/` 的数据不会自动出现新的 UI 页面**：当前 `#/raw` 只显示 `experiments` 条目数，不渲染 M0b 步骤表、L1/L2/L3 图或 M1 PNG 画廊，也不展示顶层 `report.m0b` 明细。并且总览的「当前未做 M0b 运行时实测」提示句是写死在 `app.js` 中的 M0a 静态口径说明——在 M38 数据合入后，阅读者应以 `experiments`/`m0b` 原始 JSON（以及 [11-EVIDENCE-LEDGER.md](../audit/docs/11-EVIDENCE-LEDGER.md) 证据账本）为准，多报告专属 UI 视图属于后续未实现的增强任务。
3. 因此请区分三件事：**上游报告已产出**（`../audit/reports/m0b/` 与 `../audit/reports/m1/` 已存在）≠ **M38 收集器/预置 `data/` 已合入本地基线**（M38 已合入本地 `tower-base`，远端 `Fzcpp/audit-lab` 同步由 Chief 决定）≠ **看板前端已上线 M0b/M1 专属视图**（尚未实现）。M0b/M1 在统一硬门验收前一律不得宣称「M1 达标」。

## 本地构建与 HTTP 预览 SOP（禁止 `file://` 双击）

`app.js` 用 `fetch('data/report.json')` 拉数据，`#/raw` 内嵌预览也用 `fetch()` 拉 `data/raw/M0A-REPORT.md`；`file://` 协议下浏览器 CORS 限制会使 `fetch` 失败，双击 `site/index.html` 只会看到加载失败与重试按钮（点重试仍会失败）。

正确流程（纯 Node + Python 内置静态服务器，无 npm install）：

```bash
cd audit-lab
npm run refresh
npm run build
python -m http.server 8766 --bind 127.0.0.1 --directory site
# 浏览器访问 http://127.0.0.1:8766/ （默认 #/overview）
# 验证完在该终端按 Ctrl+C 停止服务
```

本机没有 `python` 命令时，可用 Node 内置 `http` 模块起一个只伺服 `site/` 的本地服务（仅绑 `127.0.0.1`）：

```bash
node -e '
const http = require("http"), fs = require("fs"), path = require("path");
const root = path.resolve("site");
const mime = { ".html":"text/html; charset=utf-8", ".css":"text/css; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".json":"application/json; charset=utf-8", ".svg":"image/svg+xml", ".png":"image/png", ".md":"text/markdown; charset=utf-8" };
http.createServer((req, res) => {
  const u = decodeURIComponent((req.url || "/").split("?")[0]);
  const p = path.resolve(root, "." + (u === "/" ? "/index.html" : u));
  if (!p.startsWith(root)) { res.writeHead(403); return res.end(); }
  fs.readFile(p, (err, data) => {
    if (err) { res.writeHead(404); return res.end("404"); }
    res.writeHead(200, { "Content-Type": mime[path.extname(p)] || "application/octet-stream" });
    res.end(data);
  });
}).listen(8766, "127.0.0.1", () => console.log("http://127.0.0.1:8766/"));
'
```

自检重试交互时只改 `site/` 产物（例如临时把 `site/data/report.json` 改名再改回），**不要动入库的 `data/report.json`**；改完务必 `git status --short` 确认 `data/` 无意外改动。
