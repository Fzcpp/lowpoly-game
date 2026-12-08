#!/usr/bin/env node
/**
 * lowpoly-game 总站构建器
 *
 * 发现 games/<id>/lowpoly.json → 按约定安装/构建/暂存 → 复制到 site/games/<id>/
 * → 生成 site/games.json → 复制 hub/ 静态页面 → 输出可部署的 site/。
 *
 * 常用参数：
 *   --skip-game-build, --skip-build   跳过游戏安装/打包，只重组总站
 *   --check-only                      只校验 lowpoly.json 和封面
 *   --install                         即使本地已有 node_modules 也执行安装
 *   --only=boxhead[,other]            只处理指定游戏
 *   --quiet                           少输出
 *   --skip-switch                     不生成 switch 适配版（site/switch/<id>/）
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GAMES_DIR = join(ROOT, 'games');
const HUB_DIR = join(ROOT, 'hub');
// switch 适配框架（子仓库）：只读取它的构建工具，产物写到 site/switch/。
const SWITCH_DIR = join(ROOT, 'switch');
// typora 引擎：布局走 Rust 内核、绘制走 WebGL2；产物写到 site/typora/。
const TYPORA_DIR = join(ROOT, 'typora');
const SITE_DIR = join(ROOT, 'site');

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((arg) => arg.startsWith('--') && !arg.includes('=')));
const onlyArg = argv.find((arg) => arg.startsWith('--only='));
const only = onlyArg
  ? onlyArg.slice('--only='.length).split(',').map((id) => id.trim()).filter(Boolean)
  : null;
const skipGameBuild = flags.has('--skip-game-build') || flags.has('--skip-build');
const checkOnly = flags.has('--check-only');
const forceInstall = flags.has('--install');
const quiet = flags.has('--quiet');
const skipSwitch = flags.has('--skip-switch');

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STATUSES = new Set(['playable', 'wip', 'coming-soon']);
const COVER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.svg', '.avif']);
const MAX_SITE_BYTES = 32 * 1024 * 1024;

// GitHub Pages 的 CDN 只对文本资源做 gzip；图片/字体/模型等二进制资源按原始字节计。
const GZIP_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.xml', '.txt', '.map',
]);

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
const cyan = (text) => paint('36', text);
const green = (text) => paint('32', text);
const yellow = (text) => paint('33', text);
const red = (text) => paint('31', text);

function log(...args) {
  if (!quiet) console.log(...args);
}

function fail(message) {
  console.error(`\n${red('✖')} ${message}\n`);
  process.exit(1);
}

function warn(message) {
  console.warn(`${yellow('!')} ${message}`);
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`${label} 不是合法 JSON：${error.message}`);
  }
}

function requireString(value, label, { min = 1, max = 1000 } = {}) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) {
    fail(`${label} 必须是 ${min}–${max} 个字符的字符串`);
  }
  return value.trim();
}

function safeRelative(value, label) {
  if (typeof value !== 'string' || !value.trim()) fail(`${label} 必须是非空字符串`);
  const normalized = value.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    fail(`${label} 必须是相对路径，不能是绝对路径：${value}`);
  }
  if (normalized.split('/').includes('..')) {
    fail(`${label} 不能跳出游戏目录：${value}`);
  }
  return normalized;
}

function assertInside(parent, child, label) {
  const rel = relative(parent, child);
  if (rel === '' || rel.startsWith('..') || rel.split(sep).includes('..')) {
    fail(`${label} 必须位于 ${relative(ROOT, parent) || '.'}/ 内`);
  }
}

function loadManifest(dirName) {
  const gameDir = join(GAMES_DIR, dirName);
  const manifestPath = join(gameDir, 'lowpoly.json');
  if (!existsSync(manifestPath)) {
    fail(`games/${dirName}/ 缺少 lowpoly.json；每个游戏目录都必须有接入清单。如果这是未初始化的 git submodule，请先运行 git submodule update --init --recursive`);
  }

  const raw = readJson(manifestPath, `games/${dirName}/lowpoly.json`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`games/${dirName}/lowpoly.json 顶层必须是对象`);
  }

  if (!ID_RE.test(raw.id || '')) {
    fail(`games/${dirName}/lowpoly.json 的 id 必须是小写 kebab-case`);
  }
  if (raw.id !== dirName) {
    fail(`games/${dirName}/lowpoly.json 的 id 是 "${raw.id}"，必须和目录名 "${dirName}" 一致`);
  }
  if (!STATUSES.has(raw.status)) {
    fail(`games/${dirName}: status 必须是 ${[...STATUSES].join(' / ')}`);
  }

  const game = {
    id: raw.id,
    title: requireString(raw.title, `games/${dirName}: title`, { max: 40 }),
    subtitle: raw.subtitle == null ? '' : requireString(raw.subtitle, `games/${dirName}: subtitle`, { max: 80 }),
    description: requireString(raw.description, `games/${dirName}: description`, { max: 240 }),
    tags: Array.isArray(raw.tags)
      ? raw.tags.map((tag, i) => requireString(tag, `games/${dirName}: tags[${i}]`, { max: 12 })).slice(0, 6)
      : [],
    status: raw.status,
    entry: raw.entry == null ? null : safeRelative(raw.entry, `games/${dirName}: entry`),
    cover: raw.cover == null ? null : safeRelative(raw.cover, `games/${dirName}: cover`),
    accent: typeof raw.accent === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.accent) ? raw.accent : '#65e6ff',
    featured: Boolean(raw.featured),
    order: Number.isFinite(raw.order) ? raw.order : 100,
    players: raw.players == null ? '' : requireString(raw.players, `games/${dirName}: players`, { max: 20 }),
    genre: raw.genre == null ? '' : requireString(raw.genre, `games/${dirName}: genre`, { max: 20 }),
    repo: raw.repo == null ? '' : requireString(raw.repo, `games/${dirName}: repo`, { max: 300 }),
    output: raw.output == null ? null : safeRelative(raw.output, `games/${dirName}: output`),
    build: raw.build,
    // 是否生成 switch 适配版（site/switch/<id>/），由子仓库的 lowpoly.json 决定。
    switch: raw.switch === true,
    // typora 适配版（Rust 内核 + WebGL2）。独立于 switch：同一款游戏可以两者都开。
    typora: raw.typora === true,
    gameDir,
  };

  if ((game.status === 'playable' || game.status === 'wip') && !game.entry) {
    fail(`games/${dirName}: status 为 ${game.status} 时必须提供 entry`);
  }

  const output = resolve(game.gameDir, game.output || buildConfig(game).output || 'site');
  assertInside(game.gameDir, output, `games/${dirName}: output`);
  game.outputDir = output;

  if (game.cover) {
    const coverPath = resolve(game.gameDir, game.cover);
    assertInside(game.gameDir, coverPath, `games/${dirName}: cover`);
    if (!existsSync(coverPath)) fail(`games/${dirName}: cover 不存在：${game.cover}`);
    const ext = extname(coverPath).toLowerCase();
    if (!COVER_EXTENSIONS.has(ext)) {
      fail(`games/${dirName}: cover 只支持 ${[...COVER_EXTENSIONS].join(' / ')}`);
    }
    game.coverPath = coverPath;
    game.coverExt = ext;
  }

  return game;
}

function buildConfig(game) {
  if (game.build === false) {
    return { install: null, build: null, stage: null, output: 'site', static: true };
  }

  const explicit = game.build && typeof game.build === 'object' ? game.build : {};
  const pkgPath = join(game.gameDir, 'package.json');
  const pkg = existsSync(pkgPath) ? readJson(pkgPath, `${relative(ROOT, pkgPath)}`) : null;
  const scripts = pkg && typeof pkg.scripts === 'object' ? pkg.scripts : {};

  const hasLock = existsSync(join(game.gameDir, 'package-lock.json'));
  const defaultInstall = pkg ? (hasLock ? 'npm ci' : 'npm install') : null;
  const install = explicit.install === undefined ? defaultInstall : explicit.install;
  const build = explicit.build === undefined
    ? (typeof scripts.build === 'string' ? 'npm run build' : null)
    : explicit.build;
  const stage = explicit.stage === undefined
    ? (typeof scripts.stage === 'string' ? 'npm run stage' : null)
    : explicit.stage;

  return {
    install: install || null,
    build: build || null,
    stage: stage || null,
    output: explicit.output || game.output || 'site',
    static: false,
  };
}

function run(command, cwd, label) {
  log(`\n${cyan('▶')} ${label}\n  ${command}\n  cwd: ${relative(ROOT, cwd) || '.'}`);
  const result = spawnSync(command, {
    cwd,
    shell: true,
    stdio: 'inherit',
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR || '1' },
  });
  if (result.error) fail(`${label} 启动失败：${result.error.message}`);
  if (result.status !== 0) fail(`${label} 失败（退出码 ${result.status}）`);
}

// bytes 是磁盘上的原始体积（用于总量上限），gzipBytes 是 CDN 传输时的估算体积（用于卡片展示）。
function dirStats(dir) {
  let bytes = 0;
  let gzipBytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = dirStats(full);
      bytes += sub.bytes;
      gzipBytes += sub.gzipBytes;
    } else if (entry.isFile()) {
      const data = readFileSync(full);
      bytes += data.length;
      gzipBytes += GZIP_EXTENSIONS.has(extname(full).toLowerCase())
        ? gzipSync(data).length
        : data.length;
    }
  }
  return { bytes, gzipBytes };
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

// Cache-busting versions are derived from file contents so a deploy can never
// serve a stale game.js/styles.css just because someone forgot to bump ?v=.
function contentVersion(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 10);
}

function stampHtml(html, resources) {
  let result = html;
  for (const [name, file] of Object.entries(resources)) {
    if (!existsSync(file)) continue;
    const escaped = name.replaceAll('.', '\\.');
    const pattern = new RegExp(`(${escaped})\\?v=[^"'\\s<>]*`, 'g');
    result = result.replace(pattern, `$1?v=${contentVersion(file)}`);
  }
  return result;
}

function stampFile(file, resources) {
  writeFileSync(file, stampHtml(readFileSync(file, 'utf8'), resources));
}

function stageCover(game) {
  if (!game.coverPath) return null;
  const ext = game.coverExt === '.jpeg' ? '.jpg' : game.coverExt;
  const name = `${game.id}${ext}`;
  mkdirSync(join(SITE_DIR, 'covers'), { recursive: true });
  copyFileSync(game.coverPath, join(SITE_DIR, 'covers', name));
  return `covers/${name}`;
}

function copyHub() {
  const required = ['index.html', 'hub.css', 'hub.js'];
  for (const file of required) {
    if (!existsSync(join(HUB_DIR, file))) fail(`hub/${file} 不存在`);
  }

  const hubHtml = readFileSync(join(HUB_DIR, 'index.html'), 'utf8');
  writeFileSync(join(SITE_DIR, 'index.html'), stampHtml(hubHtml, {
    'hub.css': join(HUB_DIR, 'hub.css'),
    'hub.js': join(HUB_DIR, 'hub.js'),
  }));
  copyFileSync(join(HUB_DIR, 'hub.css'), join(SITE_DIR, 'hub.css'));
  copyFileSync(join(HUB_DIR, 'hub.js'), join(SITE_DIR, 'hub.js'));

  const hubAssets = join(HUB_DIR, 'assets');
  if (existsSync(hubAssets)) {
    cpSync(hubAssets, join(SITE_DIR, 'assets'), { recursive: true });
  }

  // 子游戏仓库里的 lowpoly.json 用公开 URL 引用这份 schema。
  copyFileSync(join(ROOT, 'docs', 'lowpoly.schema.json'), join(SITE_DIR, 'lowpoly.schema.json'));

  writeFileSync(join(SITE_DIR, '.nojekyll'), '');
  writeFileSync(join(SITE_DIR, 'robots.txt'), 'User-agent: *\nAllow: /\n');
}

/**
 * 给勾选了 "switch": true 的游戏生成适配版，输出到 site/switch/<id>/。
 *
 * 只有 switch/ 里装好依赖（npm ci）才会执行；缺依赖时降级为「没有适配版」，
 * 播放器里的 Switch 开关会保持禁用，不影响总站其它部分。
 */
function stageSwitchBuilds(games) {
  if (skipSwitch) return;
  const wanted = games.filter((game) => game.switch === true);
  if (!wanted.length) return;
  if (!existsSync(join(SWITCH_DIR, 'tools', 'build-game.mjs'))) {
    warn('switch/ 子模块没有初始化：跳过适配版（git submodule update --init）');
    return;
  }
  if (!existsSync(join(SWITCH_DIR, 'node_modules'))) {
    warn('switch/ 依赖未安装：跳过适配版（cd switch && npm ci）');
    return;
  }

  let runtimeCopied = false;
  for (const game of wanted) {
    log(`\n${cyan('▶')} switch 适配 · ${game.id}`);
    const target = join(SITE_DIR, 'switch', game.id);
    const result = spawnSync(process.execPath, [
      join(SWITCH_DIR, 'tools', 'build-game.mjs'),
      game.id,
      '--out', target,
      // 适配产物与 site/switch/src/ 同级，运行时就从这个前缀导入。
      '--runtime-prefix', '../src',
    ], { cwd: SWITCH_DIR, stdio: 'inherit', env: process.env });
    if (result.status !== 0) {
      warn(`switch 适配构建失败：${game.id}（该游戏不显示 Switch 开关）`);
      continue;
    }
    if (!runtimeCopied) {
      cpSync(join(SWITCH_DIR, 'src'), join(SITE_DIR, 'switch', 'src'), { recursive: true });
      runtimeCopied = true;
    }
    game.switchUrl = `switch/${game.id}/index.html`;
  }
}

/**
 * 给勾选了 "typora": true 的游戏生成 typora 适配版，输出到 site/typora/<id>/。
 *
 * 与 switch 适配版同构：编译产物仍由 switch 的编译器产出（HTML/CSS → compiled.json），
 * 差别是引导脚本换成 typora 的——布局用 Rust 内核、绘制用 WebGL2。
 * 内核是预先编译好的 wasm（typora/layout-kernel/dist/），CI 不需要 Rust 工具链。
 */
function stageTyporaBuilds(games) {
  if (skipSwitch) return;
  const wanted = games.filter((game) => game.typora === true);
  if (!wanted.length) return;
  if (!existsSync(join(TYPORA_DIR, 'tools', 'build-game.mjs'))) {
    warn('typora/ 子模块没有初始化：跳过 typora 适配版（git submodule update --init）');
    return;
  }
  if (!existsSync(join(SWITCH_DIR, 'node_modules'))) {
    warn('switch/ 依赖未安装：跳过 typora 适配版（cd switch && npm ci）');
    return;
  }
  const wasm = join(TYPORA_DIR, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  if (!existsSync(wasm)) {
    warn('typora 内核 wasm 缺失：跳过 typora 适配版（layout-kernel/dist/layout_kernel.wasm）');
    return;
  }

  // 运行时：typora 的 src + switch 的兼容层（DOM shim / 级联 / 事件）。
  cpSync(join(TYPORA_DIR, 'src'), join(SITE_DIR, 'typora', 'src'), { recursive: true });
  // 运行时长度的解析表（请求侧要用它把 vh/vw 解成 px）。
  cpSync(join(TYPORA_DIR, 'runtime'), join(SITE_DIR, 'typora', 'runtime'), { recursive: true });
  copyFileSync(wasm, join(SITE_DIR, 'typora', 'layout_kernel.wasm'));
  // switch 适配版可能没开，但兼容层仍要在这里落一份。
  if (!existsSync(join(SITE_DIR, 'switch', 'src'))) {
    cpSync(join(SWITCH_DIR, 'src'), join(SITE_DIR, 'switch', 'src'), { recursive: true });
  }

  for (const game of wanted) {
    log(`\n${cyan('▶')} typora 适配 · ${game.id}`);
    const target = join(SITE_DIR, 'typora', game.id);
    const result = spawnSync(process.execPath, [
      join(TYPORA_DIR, 'tools', 'build-game.mjs'),
      game.id,
      '--src', join(GAMES_DIR, game.id, 'site'),
      '--out', target,
      // 页面与 site/typora/src、site/switch/src 平级。
      '--runtime-prefix', '../src',
      '--compat-prefix', '../../switch/src',
      '--wasm', '../layout_kernel.wasm'
    ], { cwd: TYPORA_DIR, stdio: 'inherit', env: process.env });
    if (result.status !== 0) {
      warn(`typora 适配构建失败：${game.id}（该游戏不显示 Typora 开关）`);
      continue;
    }
    game.typoraUrl = `typora/${game.id}/index.html`;
  }
}

function main() {
  if (!existsSync(GAMES_DIR)) fail('games/ 目录不存在');
  if (!checkOnly) {
    rmSync(SITE_DIR, { recursive: true, force: true });
    mkdirSync(SITE_DIR, { recursive: true });
  }

  const dirs = readdirSync(GAMES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith('_') && !name.startsWith('.'));

  if (dirs.length === 0) fail('games/ 下没有任何游戏目录。如果仓库使用子模块，请先运行 git submodule update --init --recursive');

  let selected = dirs;
  if (only) {
    const missing = only.filter((id) => !dirs.includes(id));
    if (missing.length) fail(`--only 指定的游戏不存在：${missing.join(', ')}`);
    selected = only;
  }

  log(`${cyan('LOWPOLY')} 构建 ${selected.length} 个游戏 · ${checkOnly ? '仅校验' : '输出 site/'}`);

  const staged = [];
  for (const dirName of selected) {
    const game = loadManifest(dirName);
    const config = buildConfig(game);

    if (game.status === 'coming-soon') {
      log(`${yellow('○')} ${game.title}（${game.id}）· 即将上线，跳过构建`);
      staged.push({ game, config, bytes: 0, gzipBytes: 0, cover: checkOnly ? null : stageCover(game) });
      continue;
    }

    if (!checkOnly) {
      if (game.status === 'wip') log(`${yellow('△')} ${game.title}（${game.id}）· 开发中`);
      else log(`${green('●')} ${game.title}（${game.id}）`);

      if (!skipGameBuild) {
        const hasNodeModules = existsSync(join(game.gameDir, 'node_modules'));
        const shouldInstall = Boolean(config.install) && (forceInstall || process.env.CI === 'true' || !hasNodeModules);
        if (shouldInstall) run(config.install, game.gameDir, `安装依赖 · ${game.id}`);
        if (config.build) run(config.build, game.gameDir, `打包 · ${game.id}`);
        if (config.stage) run(config.stage, game.gameDir, `暂存 · ${game.id}`);
      } else {
        log(`  ${yellow('·')} 跳过构建，使用已有的 ${relative(ROOT, game.outputDir)}/`);
      }

      if (!existsSync(game.outputDir)) {
        fail(`games/${dirName}: 构建产物不存在：${relative(ROOT, game.outputDir)}/`);
      }

      const entryPath = resolve(game.outputDir, game.entry);
      assertInside(game.outputDir, entryPath, `games/${dirName}: entry`);
      if (!existsSync(entryPath)) {
        fail(`games/${dirName}: 入口不存在：${relative(ROOT, entryPath)}`);
      }

      const target = join(SITE_DIR, 'games', game.id);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(game.outputDir, target, { recursive: true });

      const entryFile = resolve(target, game.entry);
      const entryDir = dirname(entryFile);
      stampFile(entryFile, {
        'game.js': join(entryDir, 'game.js'),
        'styles.css': join(entryDir, 'styles.css'),
      });

      const { bytes, gzipBytes } = dirStats(target);
      staged.push({ game, config, bytes, gzipBytes, cover: stageCover(game) });
    } else {
      if (game.entry) {
        const entryPath = resolve(game.outputDir, game.entry);
        assertInside(game.outputDir, entryPath, `games/${dirName}: entry`);
      }
      log(`${green('✓')} ${game.title}（${game.id}）· 清单有效`);
      staged.push({ game, config, bytes: 0, gzipBytes: 0, cover: null });
    }
  }

  if (!checkOnly) {
    stageSwitchBuilds(staged.map((entry) => entry.game));
  stageTyporaBuilds(staged.map((entry) => entry.game));

    const games = staged
      .map(({ game, bytes, gzipBytes, cover }) => ({
        id: game.id,
        title: game.title,
        subtitle: game.subtitle,
        description: game.description,
        tags: game.tags,
        status: game.status,
        entry: game.entry,
        url: game.status === 'coming-soon' ? null : `games/${game.id}/${game.entry}`,
        // switch 适配版地址；没有适配版时为 null，播放器据此禁用开关。
        switchUrl: game.switchUrl || null,
        // typora 适配版地址；没有适配版时为 null，播放器据此禁用 Typora 开关。
        typoraUrl: game.typoraUrl || null,
        cover,
        accent: game.accent,
        featured: game.featured,
        order: game.order,
        players: game.players,
        genre: game.genre,
        repo: game.repo,
        // 卡片显示 gzip 后体积；rawSize 保留磁盘原始体积便于核对。
        size: gzipBytes,
        rawSize: bytes,
        sizeLabel: gzipBytes ? formatBytes(gzipBytes) : '',
      }))
      .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'zh-CN'));

    copyHub();
    writeFileSync(join(SITE_DIR, 'games.json'), `${JSON.stringify({
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      games,
    }, null, 2)}\n`);

    const total = dirStats(SITE_DIR).bytes;
    if (total > MAX_SITE_BYTES) {
      fail(`site/ 体积 ${formatBytes(total)} 超过上限 ${formatBytes(MAX_SITE_BYTES)}`);
    }

    log(`\n${green('✓')} 总站已生成：site/ · ${formatBytes(total)}`);
    log('  启动预览：npm run serve  →  http://127.0.0.1:8765');
  } else {
    log(`\n${green('✓')} 校验通过：${selected.length} 个游戏清单`);
  }
}

main();
