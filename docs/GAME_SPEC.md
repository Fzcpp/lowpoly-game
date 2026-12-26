# 子游戏接入规范

总站不关心游戏用什么技术栈，只依赖一套很小的目录契约。每个游戏是一个**独立 git 仓库**，通过 submodule 挂在总站 `games/<id>`；满足下面的约定，它就会被 CI 自动发现、构建并挂到列表里。

## 1. 仓库与目录

### 1.1 游戏仓库

游戏仓库的根目录就是游戏根目录，例如 [Fzcpp/boxhead](https://github.com/Fzcpp/boxhead)：

```text
<game-repo>/
├─ lowpoly.json       必需：游戏元数据 + 构建方式
├─ cover.(jpg|png|webp|svg)  推荐：列表封面，16:9 或 16:10
├─ package.json       可选：Node 项目
├─ package-lock.json  可选：有锁文件时 CI 用 npm ci
├─ site/              生成产物，不提交
├─ README.md          推荐：玩法、操作、素材来源
├─ AGENTS.md          可选：该子仓库的开发约束
└─ .github/workflows/ 可选：该子仓库自己的构建检查
```

仓库名建议用 `<id>`，例如 `Fzcpp/boxhead`。`<id>` 必须是小写字母、数字和连字符，例如 `boxhead`、`tank-arena`；挂到总站后，目录名也必须等于 `lowpoly.json` 里的 `id`。

### 1.2 总站里的挂载点

```text
lowpoly-game/
├─ .gitmodules
└─ games/
   ├─ boxhead/        git submodule → https://github.com/Fzcpp/boxhead.git
   └─ tank-arena/     git submodule → https://github.com/Fzcpp/tank-arena.git
```

总站不保存游戏源码，只保存 `.gitmodules` 和 gitlink。CI 在 checkout 时使用 `submodules: recursive`。

## 2. `lowpoly.json`

最小示例：

```json
{
  "$schema": "https://fzcpp.github.io/lowpoly-game/lowpoly.schema.json",
  "id": "my-game",
  "title": "我的游戏",
  "subtitle": "一行副标题",
  "description": "一两句话介绍玩法，会显示在游戏卡片上。",
  "tags": ["动作", "单人"],
  "status": "playable",
  "entry": "game.html",
  "cover": "cover.jpg",
  "accent": "#65e6ff",
  "order": 20,
  "players": "1 人",
  "genre": "动作",
  "repo": "https://github.com/Fzcpp/my-game"
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 必需，小写 kebab-case，必须等于挂载目录名 |
| `title` | string | 必需，卡片标题 |
| `subtitle` | string | 可选，标题下的一行说明 |
| `description` | string | 必需，卡片正文，建议 60–140 字 |
| `tags` | string[] | 可选，最多 6 个短标签 |
| `status` | `playable` / `wip` / `coming-soon` | 必需；`coming-soon` 只展示卡片，不构建 |
| `entry` | string | 可玩游戏必需；相对游戏 `site/` 的入口 HTML |
| `cover` | string | 封面路径，相对游戏根目录；建议 1600×900 |
| `accent` | `#rrggbb` | 卡片强调色，默认青绿色 |
| `featured` | boolean | 是否在总站用大卡片展示 |
| `order` | number | 排序，越小越靠前，默认 100 |
| `players` | string | 可选，如 `1–2 人` |
| `genre` | string | 可选，如 `俯视角射击` |
| `repo` | string | 可选，游戏仓库链接 |
| `output` | string | 可选，构建产物目录，默认 `site`，必须位于游戏仓库内 |
| `build` | object / false | 可选，覆盖默认构建命令；`false` 表示纯静态、无需构建 |
| `audit` | boolean | 可选，生成 audit 适配版（`site/audit/<id>/`，own-rust 布局内核 + WebGL2 mountIR），写进 `auditUrl`；总站工具栏的 **Audit** 按钮在 原版 / Audit 适配版 间切换并重新加载 iframe |
| `typora` | boolean | 已废弃兼容别名：构建期作为 `audit` opt-in 兼容读取，不再生成 typora 适配版，不写 `typoraUrl`；新清单请用 `audit` |

### 构建字段

不写 `build` 时，构建器按 `package.json` 自动推断：

- 有 `package-lock.json`：`npm ci`；否则 `npm install`
- 有 `scripts.build`：`npm run build`
- 有 `scripts.stage`：`npm run stage`
- 产物目录：`site/`

需要自定义时：

```json
{
  "build": {
    "install": "npm ci",
    "build": "npm run build",
    "stage": "npm run stage",
    "output": "site"
  }
}
```

纯静态、没有 Node 构建的游戏可以写：

```json
{
  "build": false,
  "output": "public"
}
```

`output` 目录里的内容会被原样复制到总站 `site/games/<id>/`。**不要**把源码、`node_modules` 或开发文件放进去。

## 3. 运行要求

- 必须是纯静态站点，不依赖运行时后端（可以调用公开 API，但要有失败提示）。
- 所有资源用**相对路径**，因为线上地址是 `.../lowpoly-game/games/<id>/`，不是域名根目录。
- 入口页面必须能在 iframe 里运行，允许 `fullscreen`、`autoplay`、`gamepad`。
- 不要用 `window.top.location`、`parent.document` 之类的方式操作总站。
- 建议监听 `window.parent !== window`，在游戏内点击「退出」时向父页面发消息：

```js
if (window.parent !== window) {
  window.parent.postMessage({ type: 'lowpoly:exit' }, '*');
}
```

总站收到后会关闭 iframe 并回到列表。游戏也可以发 `{ type: 'lowpoly:ready' }` 告诉总站界面已经可用。

- 游戏内返回菜单、暂停、重开等逻辑由游戏自己负责；总站的顶栏只负责「回到列表」。
- 建议支持 800×600 以上窗口；窄屏下至少保证能操作。
- 单个游戏构建产物建议小于 25 MB；总站构建会给出体积提示。

## 4. 缓存

GitHub Pages 会缓存静态资源。游戏自己负责给 JS/CSS/关卡 JSON 加版本号或内容哈希，例如：

```html
<script type="module" src="demo/game-demo.js?v=77"></script>
```

总站只在打开/切换游戏时加载 iframe；玩家在游戏内切换菜单不会刷新总站页面。

## 5. 挂载到总站

在总站根目录：

```powershell
git submodule add https://github.com/Fzcpp/<id>.git games/<id>
git add .gitmodules games/<id>
git commit -m "接入 <id>"
git push
```

更新到子仓库的新提交：

```powershell
cd games/<id>
git pull origin main
cd ../..
git add games/<id>
git commit -m "更新 <id> 到最新版本"
git push
```

也可以：

```powershell
git submodule update --remote games/<id>
git add games/<id>
git commit -m "更新 <id> 到最新版本"
git push
```

注意：submodule 默认处于 detached HEAD；在 `games/<id>` 里长期开发前先 `git switch main` 或直接去独立仓库的克隆里开发。

## 6. 构建与验证

首次克隆总站要把子仓库一起拉下来：

```powershell
git clone --recurse-submodules https://github.com/Fzcpp/lowpoly-game.git
# 或已有克隆：
git submodule update --init --recursive
```

在总站根目录：

```powershell
npm run check          # 只校验 lowpoly.json、封面、入口声明
npm run build          # 构建所有游戏 + 总站
npm run build:fast     # 跳过游戏构建，只重组总站
npm run serve          # http://127.0.0.1:8765
```

新增/更新游戏后至少验证：

1. `git submodule status` 正常，总站出现卡片，封面和文案正确；
2. 点击卡片能进入游戏，iframe 内菜单/第一关可玩；
3. 顶栏返回、浏览器后退能回到列表；顶栏聚焦时 `Esc` 也可返回；
4. 游戏内「退出」按钮（如果实现了）能回到列表；
5. 控制台无报错，窄屏不溢出；
6. `site/games/<id>/` 中没有源码、`node_modules` 或本地绝对路径；
7. 子仓库自己的 CI 成功。

## 7. 子仓库 CI

游戏仓库应至少有一个构建检查，确保它脱离总站也能构建：

```yaml
name: Build check
on: [push, pull_request, workflow_dispatch]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
      - run: npm ci
      - run: npm run build
      - run: npm run stage
```

总站部署的是 gitlink 指向的提交；子仓库推送后，记得回总站 bump 一次。
