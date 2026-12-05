# LOWPOLY 游戏厅

一个用 GitHub Pages 托管的低多边形 / 独立小游戏合集。总站只做三件事：

- 展示游戏列表；
- 在总站里内嵌运行每个子项目；
- 提供统一的「返回游戏列表」、重载、全屏和新标签页打开。

- 线上地址：<https://fzcpp.github.io/lowpoly-game/>
- 仓库地址：<https://github.com/Fzcpp/lowpoly-game>

## 现有游戏

| 游戏 | 目录 | 状态 | 说明 |
| --- | --- | --- | --- |
| 盒子头 3D | [`games/boxhead`](games/boxhead) | 可玩 | Boxhead 2Play 的 3D 复刻，单人 / 合作 / 死斗 |

## 本地运行

需要 Node.js 20+。Python 只用于起一个静态服务器。

```powershell
npm run build     # 构建所有游戏 + 总站，输出到 site/
npm run serve     # http://127.0.0.1:8765
```

第一次构建会在每个游戏目录里执行安装和打包；之后想跳过游戏构建、只重新生成总站时：

```powershell
npm run build:fast
```

只想检查 `lowpoly.json` 和封面是否合法：

```powershell
npm run check
```

## 目录

```text
lowpoly-game/
├─ hub/                  总站页面（原生 HTML/CSS/JS）
│  ├─ index.html
│  ├─ hub.css
│  ├─ hub.js
│  └─ assets/
├─ games/
│  └─ boxhead/           盒子头 3D，自成一个可独立运行的项目
├─ scripts/
│  └─ build-site.mjs     发现游戏、构建、组装 site/
├─ docs/
│  ├─ GAME_SPEC.md       子游戏接入规范
│  └─ lowpoly.schema.json
├─ .github/workflows/
│  └─ deploy.yml         push main 自动部署 GitHub Pages
└─ package.json
```

## 添加一个游戏

1. 在 `games/<id>/` 放一个能独立运行的静态 Web 游戏。
2. 添加 `lowpoly.json`，描述标题、封面、入口和构建方式。
3. 确保 `npm run stage` 把可部署文件输出到该游戏的 `site/`。
4. 在根目录跑 `npm run build`，游戏会自动出现在总站列表里。

完整字段和构建契约见 [docs/GAME_SPEC.md](docs/GAME_SPEC.md)。

当前采用「单仓多游戏」：每个 `games/<id>` 都有自己的依赖、资源、构建和文档，随时可以整体抽成独立仓库或 git submodule；总站只依赖规范化后的构建产物。

## 部署

推送到 `main` 后，[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) 会：

1. checkout 仓库；
2. 逐个构建 `games/*`；
3. 生成总站 `site/index.html` 和 `site/games.json`；
4. 上传并部署到 GitHub Pages。

仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions** 即可。

## 约定

- 总站界面保持中文。
- 游戏必须是纯静态产物，用相对路径引用资源，能放在 `/lowpoly-game/games/<id>/` 下运行。
- 游戏应支持被 iframe 嵌入，并允许全屏和音频。
- 不把 `node_modules/`、`site/`、构建缓存或原作研究资料提交进仓库。
- 每个游戏可以在自己的目录里保留独立的 `AGENTS.md`、`README.md` 和版权说明。

## 版权

总站代码为学习用途。每个游戏的版权、素材来源和授权状态以对应游戏目录下的说明为准。盒子头 3D 是非官方、非商业的复刻项目，详见 [`games/boxhead/README.md`](games/boxhead/README.md)。
