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
 * Audit 适配在 audit opt-in 存在时 fail-closed：缺构建器/统一核心 wasm、构建失败、
 * 缺 <id>/index.html 或 scene.json（schema 必须 audit-air1-project/2）、缺
 * site/audit/__engine 都直接退出 1；成功才写 games.json 的 auditUrl。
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
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const GAMES_DIR = join(ROOT, 'games');
const HUB_DIR = join(ROOT, 'hub');
// audit 适配引擎：own-rust 布局内核 + WebGL2 mountIR 渲染；wasm 已在 audit 仓提交，无需 Rust 构建。
// 支持 AUDIT_ENGINE_DIR / AUDIT_ROOT 环境变量覆盖，便于测试和本地指定 audit 检出。
const AUDIT_ENGINE_DIR = resolve(process.env.AUDIT_ENGINE_DIR || process.env.AUDIT_ROOT || join(ROOT, 'audit'));
const SITE_DIR = join(ROOT, 'site');
const AUDIT_SCENE_SCHEMA = 'audit-air1-project/2';
const AUDIT_TARGET_GAMES = [
  'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker', 'crossy-road',
  'clash-royale', 'flippy-knife', 'sheep-sheep', 'random-dice',
];
const AUDIT_CORE_WASM_REL = join('crates', 'audit-core', 'dist', 'audit_core.wasm');

function firstExistingPath(candidates) {
  return candidates.find((p) => p && existsSync(p)) || null;
}

function resolveAuditFontOptions() {
  const primaryRaw = firstExistingPath([
    process.env.AUDIT_FONT_PATH || '',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
    '/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc',
    'C:/Windows/Fonts/msyh.ttc',
    'C:/Windows/Fonts/simhei.ttf',
    'C:/Windows/Fonts/simsun.ttc',
    '/System/Library/Fonts/PingFang.ttc',
  ]);
  if (!primaryRaw) {
    return { error: '未找到可用中文字体（Linux CI 需安装 fonts-noto-cjk，Windows 需 msyh.ttc）' };
  }
  const fallbacks = [];
  const seen = new Set([resolve(primaryRaw)]);
  const candidates = [
    process.env.AUDIT_FONT_FALLBACK_PATH || '',
    '/usr/share/fonts/truetype/ancient-scripts/Symbola_hint.ttf',
    '/usr/share/fonts/truetype/ancient-scripts/Symbola.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/seguisym.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  ];
  for (const cand of candidates) {
    if (!cand || !existsSync(cand)) continue;
    const abs = resolve(cand);
    if (seen.has(abs)) continue;
    seen.add(abs);
    fallbacks.push(abs);
  }
  return { primary: resolve(primaryRaw), fallbacks };
}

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

const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STATUSES = new Set(['playable', 'wip', 'coming-soon']);
const COVER_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.svg', '.avif']);
// 32MB 是建站初期（c1d1101）的自设门禁，并非 GitHub Pages 硬限制；Sprint A 新增 metro-dash（3.19MB）
// 与 clash-royale（5.10MB）两款适配版后 site/ 达 34.55MB，上调到 64MB 放宽（仍作体积回归提醒）。
// audit-lab 渲染比对栏目新增 switch-lab 199 例三图（~6MB）与像素比对 PNG（~2MB）后，自设建站预算上调到 80 MiB（仍作体积回归提醒）。
// 去掉 typora 适配版、只保留原版与 audit 适配版后总体积会大幅缩小。
const MAX_SITE_BYTES = 80 * 1024 * 1024;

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
    // audit 适配版（own-rust 布局内核 + WebGL2 mountIR），由子仓库的 lowpoly.json 决定。
    // 优先读新字段 "audit": true，兼容旧清单里已有的 "typora": true 作为 opt-in；
    // 总站不再生成 typora 适配版。
    audit: raw.audit === true || raw.typora === true,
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
 * 给勾选了 "audit": true（或兼容旧 "typora": true）的游戏生成 audit 适配版，
 * 输出到 site/audit/<id>/；只产原版与 audit 适配版（site/ 每轮 rmSync 重建，
 * 不残留任何 typora 目录）。
 *
 * 适配构建器在 audit 引擎仓 tools/browser-adapter/build-game-adapter.mjs；
 * 统一核心 audit_core.wasm（ABI 5）已在 audit 仓提交，CI 不需要 Rust 工具链。
 * fail-closed：缺适配构建器/统一核心 wasm/中文字体、任一 opt-in 游戏构建失败、缺产物或
 * scene.json schema 不是 audit-air1-project/2、缺共享 __engine、或 scene
 * 指向的 game/、__engine/ 不存在，一律直接 fail()，绝不 warn 后静默关掉
 * 播放器 Audit 开关。构建成功才写 game.auditUrl。
 */
function stageAuditBuilds(games) {
  const wanted = games.filter((game) => game.audit === true);
  if (!wanted.length) return;

  const builderPath = join(AUDIT_ENGINE_DIR, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
  if (!existsSync(builderPath)) {
    fail(`缺少 audit 适配构建器：${relative(ROOT, builderPath)}（audit 子模块未初始化或 checkout 不完整，请运行 git submodule update --init audit）`);
  }

  const missingWasm = [AUDIT_CORE_WASM_REL]
    .map((rel) => join(AUDIT_ENGINE_DIR, rel))
    .filter((wasm) => !existsSync(wasm));
  if (missingWasm.length) {
    fail(`缺少 audit 统一核心 wasm（fail-closed）：${missingWasm.map((wasm) => relative(AUDIT_ENGINE_DIR, wasm)).join('、')}`);
  }

  const fontOpts = resolveAuditFontOptions();
  if (fontOpts.error) {
    fail(`${fontOpts.error}（FontAsset 预烘焙 fail-closed）`);
  }

  const outAuditDir = join(SITE_DIR, 'audit');
  for (const game of wanted) {
    log(`\n${cyan('▶')} audit 适配 · ${game.id}`);
    const result = spawnSync(process.execPath, [
      builderPath,
      '--game', game.id,
      '--games-root', GAMES_DIR,
      '--engine-root', AUDIT_ENGINE_DIR,
      '--out-root', outAuditDir,
      '--font', fontOpts.primary,
      ...fontOpts.fallbacks.flatMap((f) => ['--font-fallback', f]),
    ], { cwd: AUDIT_ENGINE_DIR, stdio: 'inherit', env: process.env });
    if (result.error) {
      fail(`audit 适配构建器启动失败：${game.id}（${result.error.message}）`);
    }
    if (result.status !== 0) {
      fail(`audit 适配构建失败：${game.id}（退出码 ${result.status}）`);
    }
    validateAuditOutput(outAuditDir, game.id);
    game.auditUrl = `audit/${game.id}/index.html`;
  }

  const engineDir = join(outAuditDir, '__engine');
  if (!existsSync(engineDir) || !statSync(engineDir).isDirectory()) {
    fail(`audit 适配产物缺共享引擎目录：site/audit/__engine/（fail-closed）`);
  }
}

function validateAuditOutput(outAuditDir, id) {
  const root = resolve(outAuditDir, id);
  const label = `audit/${id}`;
  const problems = [];
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    fail(`${label} 不存在：适配构建器未产出该游戏目录（fail-closed）`);
  }
  const indexPath = join(root, 'index.html');
  if (!existsSync(indexPath) || !statSync(indexPath).isFile()) {
    fail(`${label}/index.html 不存在`);
  }
  const scenePath = join(root, 'scene.json');
  if (!existsSync(scenePath) || !statSync(scenePath).isFile()) {
    fail(`${label}/scene.json 不存在`);
  }
  let scene;
  try {
    scene = JSON.parse(readFileSync(scenePath, 'utf8'));
  } catch (error) {
    fail(`${label}/scene.json 不是合法 JSON：${error.message}`);
  }
  if (!scene || typeof scene !== 'object' || Array.isArray(scene)) {
    fail(`${label}/scene.json 顶层必须是对象`);
  }
  if (scene.schema !== AUDIT_SCENE_SCHEMA) {
    fail(`${label}/scene.json schema 必须是 ${AUDIT_SCENE_SCHEMA}，实际 ${JSON.stringify(scene.schema)}`);
  }
  if (typeof scene.gameId === 'string' && scene.gameId !== id) {
    problems.push(`scene.gameId 必须是 "${id}"，实际 ${JSON.stringify(scene.gameId)}`);
  }
  assertSceneRef(outAuditDir, root, label, problems, scene, 'game', ['game', 'gameRoot', 'gameDir'], 'game');
  assertSceneRef(outAuditDir, root, label, problems, scene, 'engineRoot', ['engineRoot', 'engine', 'engineDir'], '__engine');
  if (problems.length) {
    fail(`${label} 的 scene.json 引用不完整：\n${problems.join('\n')}`);
  }
}

function isInsideDirCaseInsensitive(parent, child) {
  const parentAbs = resolve(parent);
  const childAbs = resolve(child);
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const parentNorm = norm(parentAbs);
  const childNorm = norm(childAbs);
  if (childNorm === parentNorm) return true;
  const prefix = parentNorm.endsWith(sep) ? parentNorm : parentNorm + sep;
  return childNorm.startsWith(prefix);
}

function collectSceneRefs(scene, keys) {
  const found = [];
  const holders = [scene, scene.assets, scene.paths, scene.directories];
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object' || Array.isArray(holder)) continue;
    for (const key of keys) {
      const value = holder[key];
      if (typeof value === 'string' && value.trim()) found.push(value.trim());
    }
  }
  return found;
}

function assertSceneRef(outAuditDir, root, label, problems, scene, kind, keys, fallbackRel) {
  const refs = collectSceneRefs(scene, keys);
  const candidates = refs.length ? refs : [fallbackRel];
  const bases = [root, outAuditDir];
  let resolved = null;
  for (const ref of candidates) {
    const cleanRef = ref.replaceAll('\\', '/');
    for (const base of bases) {
      const abs = isAbsolute(cleanRef) ? resolve(cleanRef) : resolve(base, cleanRef);
      if (!isInsideDirCaseInsensitive(base, abs) && !isInsideDirCaseInsensitive(outAuditDir, abs)) continue;
      if (existsSync(abs)) {
        resolved = abs;
        break;
      }
      if (!resolved) resolved = abs;
    }
    if (resolved && existsSync(resolved)) break;
  }
  if (!resolved || !existsSync(resolved)) {
    problems.push(`scene.${kind} 指向的目录不存在（${candidates.join('、')}）`);
    return;
  }
  if (!statSync(resolved).isDirectory()) {
    problems.push(`scene.${kind} 指向的不是目录：${relative(ROOT, resolved)}`);
    return;
  }
  if (kind === 'game') {
    const entryRaw = typeof scene.entry === 'string'
      ? scene.entry.trim().replace(/\\/g, '/').replace(/^\.\//, '')
      : '';
    if (!entryRaw || entryRaw.startsWith('/') || entryRaw.split('/').includes('..')) {
      problems.push(`scene.entry 非法或缺失：${JSON.stringify(scene.entry)}`);
    } else {
      const gameEntry = resolve(resolved, entryRaw);
      if (!isInsideDirCaseInsensitive(resolved, gameEntry)) {
        problems.push(`scene.entry 越出 game 目录：${entryRaw}`);
      } else if (!existsSync(gameEntry) || !statSync(gameEntry).isFile()) {
        problems.push(`scene.game 缺少入口文件：${relative(ROOT, gameEntry)}`);
      }
    }
  }
}

function assertAuditIntegrity(gamesList) {
  const byId = new Map(gamesList.filter((g) => g && typeof g.id === 'string').map((g) => [g.id, g]));
  const problems = [];
  for (const id of AUDIT_TARGET_GAMES) {
    const entry = byId.get(id);
    if (!entry) {
      problems.push(`${id}: 不在 site/games.json 中`);
      continue;
    }
    const auditUrl = entry.auditUrl;
    if (typeof auditUrl !== 'string' || !auditUrl.trim()) {
      problems.push(`${id}: auditUrl 为空（${JSON.stringify(auditUrl === undefined ? null : auditUrl)}）`);
      continue;
    }
    const cleanRel = auditUrl.split(/[?#]/)[0].replace(/\\/g, '/').replace(/^\/+/, '');
    const abs = resolve(SITE_DIR, cleanRel);
    const root = resolve(SITE_DIR);
    const rel = relative(root, abs).replaceAll('\\', '/').toLowerCase();
    if (rel.startsWith('../') || rel === '..' || /^[a-z]:/.test(rel)) {
      problems.push(`${id}: auditUrl 越出 site 目录（${auditUrl}）`);
      continue;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      problems.push(`${id}: auditUrl 对应文件不存在（${relative(ROOT, abs)}）`);
    }
  }
  if (problems.length) {
    fail(`Audit 适配完整性断言失败（fail-closed）：\n${problems.join('\n')}`);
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
    stageAuditBuilds(staged.map((entry) => entry.game));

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
        // Audit 适配版地址；没有适配版时为 null，播放器据此禁用 Audit 开关。
        auditUrl: game.auditUrl || null,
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

    assertAuditIntegrity(games);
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
