#!/usr/bin/env node
/**
 * 一键组装临时 hub site + 构建 audit 适配版 + 运行 M494 主界面自动门。
 *
 * 用法：
 *   node scripts/verify-audit-adapters.mjs --games boxhead,fruit-ninja --viewports 1280x800
 *
 * 退出码：0 = 视觉门全过；1 = 视觉门未通过（或被信号终止）；2 = 参数/环境/适配构建阶段失败。
 * stdout 最后固定输出两行：GATE_REPORT=<绝对路径> 与 GATE_COMPARE_SHEETS=<逗号分隔绝对路径>。
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_GAMES = [
  'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker', 'crossy-road',
  'clash-royale', 'flippy-knife', 'sheep-sheep', 'random-dice',
];
const DEFAULT_VIEWPORTS = '1280x800,390x844';
const GATE_SCHEMA = 'audit-main-screen-visual-gate/1';
const ID_RE = /^[A-Za-z0-9_-]+$/;

const USAGE = [
  '用法: node scripts/verify-audit-adapters.mjs [选项]',
  '',
  '  --games <逗号分隔 id>        默认 9 款：' + DEFAULT_GAMES.join(','),
  '  --viewports <WxH,...>        默认 1280x800,390x844，透传给 M494 门',
  '  --games-root <dir>           游戏仓库根（含 <id>/lowpoly.json），默认 <root>/games',
  '  --source-sites-root <dir>    预构建原站根（含 <id>/site），默认取 --games-root',
  '  --audit-engine <dir>         audit 引擎目录，默认 AUDIT_ENGINE_DIR 环境变量或 <root>/audit',
  '  --gate-script <path>         M494 门禁脚本路径，默认 <auditEngine>/tools/visual-regression/main-screen-gate.mjs',
  '                               （不存在时回退 AUDIT_GATE_SCRIPT 环境变量）',
  '  --chrome <path>              原样透传给门',
  '  --playwright-from <path>     原样透传给门',
  '  --ci                         透传 --ci 给门（CI 无槽模式；默认走本机 .team/slots 槽位纪律）',
  '  --out <dir>                  门禁输出目录，默认 os.tmpdir() 下新建 audit-verify-out-*（保留不删）',
  '  --keep-site                  保留临时组装的 site 目录用于调试（默认 finally 清理）',
  '  --help, -h                   打印本帮助',
  '',
  '退出码：0 = 视觉门通过；1 = 视觉门未通过（或被信号终止）；2 = 参数/环境/适配构建失败。',
].join('\n');

const VALUE_FLAGS = new Map([
  ['--games', 'games'],
  ['--viewports', 'viewports'],
  ['--games-root', 'gamesRoot'],
  ['--source-sites-root', 'sourceSitesRoot'],
  ['--audit-engine', 'auditEngine'],
  ['--gate-script', 'gateScript'],
  ['--chrome', 'chrome'],
  ['--playwright-from', 'playwrightFrom'],
  ['--out', 'out'],
]);

function fail(message) {
  const err = new Error(message);
  err.exitCode = 2;
  throw err;
}

function parseArgs(argv) {
  const opts = {
    games: DEFAULT_GAMES.join(','),
    viewports: DEFAULT_VIEWPORTS,
    gamesRoot: null,
    sourceSitesRoot: null,
    auditEngine: null,
    gateScript: null,
    chrome: null,
    playwrightFrom: null,
    ci: false,
    out: null,
    keepSite: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--ci') { opts.ci = true; continue; }
    if (arg === '--keep-site') { opts.keepSite = true; continue; }
    const eq = arg.indexOf('=');
    const key = arg.startsWith('--') && eq > 0 ? arg.slice(0, eq) : arg;
    if (VALUE_FLAGS.has(key)) {
      let value;
      if (eq > 0) {
        value = arg.slice(eq + 1);
      } else {
        i += 1;
        value = argv[i];
        if (value === undefined || value.startsWith('--')) {
          fail(`参数 ${key} 缺少取值`);
        }
      }
      if (!value.trim()) fail(`参数 ${key} 取值不能为空`);
      opts[VALUE_FLAGS.get(key)] = value;
      continue;
    }
    fail(`未知参数：${arg}（用 --help 查看用法）`);
  }
  return opts;
}

function parseGamesCsv(raw) {
  const list = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) fail('--games 不能为空');
  for (const id of list) {
    if (!ID_RE.test(id)) fail(`非法游戏 id：${JSON.stringify(id)}`);
  }
  return [...new Set(list)];
}

function parseViewportsCsv(raw) {
  const parts = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) fail('--viewports 不能为空');
  for (const part of parts) {
    const m = /^(\d+)x(\d+)$/.exec(part);
    if (!m || Number(m[1]) <= 0 || Number(m[2]) <= 0) {
      fail(`非法视口：${JSON.stringify(part)}（须为 WxH，如 1280x800）`);
    }
  }
  return parts.join(',');
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function readJson(file, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail(`${label} 不是合法 JSON：${file}（${err.message}）`);
  }
}

function resolveGateScript(opts, auditEngine) {
  const candidates = [
    opts.gateScript ? path.resolve(opts.gateScript) : path.join(auditEngine, 'tools', 'visual-regression', 'main-screen-gate.mjs'),
  ];
  if (process.env.AUDIT_GATE_SCRIPT) candidates.push(path.resolve(process.env.AUDIT_GATE_SCRIPT));
  const hit = candidates.find((p) => isFile(p));
  if (!hit) {
    fail(`找不到 M494 门禁脚本，已尝试：${candidates.join('、')}（请传 --gate-script 或设置 AUDIT_GATE_SCRIPT）`);
  }
  return hit;
}

function stageHubAndGames({ root, tmpSite, gameIds, gamesRoot, sourceSitesRoot }) {
  for (const name of ['index.html', 'hub.css', 'hub.js']) {
    const src = path.join(root, 'hub', name);
    if (!isFile(src)) fail(`缺少 hub 静态文件：${src}`);
    fs.copyFileSync(src, path.join(tmpSite, name));
  }
  const hubAssets = path.join(root, 'hub', 'assets');
  if (isDir(hubAssets)) {
    fs.cpSync(hubAssets, path.join(tmpSite, 'assets'), { recursive: true });
  }
  const schemaFile = path.join(root, 'docs', 'lowpoly.schema.json');
  if (isFile(schemaFile)) {
    fs.copyFileSync(schemaFile, path.join(tmpSite, 'lowpoly.schema.json'));
  }

  const games = gameIds.map((id, index) => {
    const manifestSrc = path.join(gamesRoot, id, 'lowpoly.json');
    if (!isFile(manifestSrc)) {
      fail(`游戏 ${id} 缺少接入清单：${manifestSrc}（可用 --games-root 指定已初始化的 games 目录）`);
    }
    const raw = readJson(manifestSrc, `游戏 ${id} 的 lowpoly.json`);
    const entry = typeof raw.entry === 'string' && raw.entry.trim() ? raw.entry.trim() : 'index.html';
    const sourceSite = path.join(sourceSitesRoot, id, 'site');
    if (!isDir(sourceSite)) {
      fail(`游戏 ${id} 的预构建原站目录不存在：${sourceSite}；请先在 games/${id} 执行构建生成 site/，或用 --source-sites-root 指定已构建的 games 根目录`);
    }

    const targetGameDir = path.join(tmpSite, 'games', id);
    fs.mkdirSync(targetGameDir, { recursive: true });
    fs.cpSync(sourceSite, targetGameDir, { recursive: true });
    fs.copyFileSync(manifestSrc, path.join(targetGameDir, 'lowpoly.json'));

    let cover = null;
    if (typeof raw.cover === 'string' && raw.cover.trim()) {
      const coverSrc = path.join(gamesRoot, id, raw.cover.trim());
      if (isFile(coverSrc)) {
        const ext = path.extname(coverSrc).toLowerCase();
        const extName = ext === '.jpeg' ? '.jpg' : ext;
        const coverRel = `covers/${id}${extName}`;
        fs.mkdirSync(path.join(tmpSite, 'covers'), { recursive: true });
        fs.copyFileSync(coverSrc, path.join(tmpSite, coverRel));
        cover = coverRel;
      }
    }

    return {
      id,
      title: raw.title || id,
      subtitle: raw.subtitle || '',
      description: raw.description || '',
      tags: Array.isArray(raw.tags) ? raw.tags : [],
      status: 'playable',
      entry,
      url: `games/${id}/${entry}`,
      auditUrl: `audit/${id}/index.html`,
      cover,
      accent: raw.accent || '#65e6ff',
      featured: Boolean(raw.featured),
      order: Number.isFinite(raw.order) ? raw.order : 100 + index,
      players: raw.players || '',
      genre: raw.genre || '',
      repo: raw.repo || '',
    };
  }).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'zh-CN'));

  fs.writeFileSync(path.join(tmpSite, 'games.json'), `${JSON.stringify({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    games,
  }, null, 2)}\n`, 'utf8');
}

function vaIsFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }
function vaFirstFont(list) { return list.find((p) => p && vaIsFile(p)) || null; }
function vaFontFallbackArgs() {
  const out = [];
  const seen = new Set();
  for (const f of [process.env.AUDIT_FONT_FALLBACK_PATH, '/usr/share/fonts/truetype/ancient-scripts/Symbola_hint.ttf', '/usr/share/fonts/truetype/ancient-scripts/Symbola.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 'C:/Windows/Fonts/arial.ttf', 'C:/Windows/Fonts/seguisym.ttf']) {
    if (!f || !vaIsFile(f)) continue;
    const k = f.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push('--font-fallback', f);
  }
  return out;
}
function runBuilder({ gameId, builderPath, gamesRoot, auditEngine, outRoot }) {
  console.log(`\n[verify-audit] ▶ audit 适配构建 · ${gameId}`);
  const result = spawnSync(process.execPath, [
    builderPath,
    '--game', gameId,
    '--games-root', gamesRoot,
    '--engine-root', auditEngine,
    '--out-root', outRoot,
    '--font', vaFirstFont([process.env.AUDIT_FONT_PATH, '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', 'C:/Windows/Fonts/msyh.ttc']),
    ...vaFontFallbackArgs(),
  ], { cwd: auditEngine, stdio: 'inherit', env: process.env });
  if (result.error) {
    fail(`audit 适配构建启动失败（${gameId}）：${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = result.signal ? `被信号 ${result.signal} 终止` : `退出码 ${result.status}`;
    fail(`audit 适配构建失败（${gameId}）：${detail}（构建阶段失败，不进入视觉门）`);
  }
  if (!isFile(path.join(outRoot, gameId, 'index.html'))) {
    fail(`audit 适配构建未产出入口页：${path.join(outRoot, gameId, 'index.html')}`);
  }
}

function runGate({ gateScript, tmpSite, gamesCsv, vpCsv, outDir, opts }) {
  const gateArgs = [
    gateScript,
    '--site-root', tmpSite,
    '--games', gamesCsv,
    '--viewports', vpCsv,
    '--out', outDir,
  ];
  if (opts.ci) gateArgs.push('--ci');
  if (opts.chrome) gateArgs.push('--chrome', opts.chrome);
  if (opts.playwrightFrom) gateArgs.push('--playwright-from', opts.playwrightFrom);

  console.log(`\n[verify-audit] ▶ 运行 M494 主界面自动门\n  ${process.execPath} ${gateArgs.join(' ')}\n  cwd: ${process.cwd()}`);
  const result = spawnSync(process.execPath, gateArgs, {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) {
    console.error(`[verify-audit] 启动门禁进程失败：${result.error.message}`);
    return 2;
  }
  if (result.signal) {
    console.error(`[verify-audit] 门禁进程被信号 ${result.signal} 终止，退出码映射为 1`);
    return 1;
  }
  return typeof result.status === 'number' ? result.status : 1;
}

function printReportOutputs(outDir) {
  const reportPath = path.join(outDir, 'report.json');
  if (isFile(reportPath)) {
    try {
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      if (report.schema !== GATE_SCHEMA) {
        console.warn(`[verify-audit] report.json schema 非预期：${report.schema}（预期 ${GATE_SCHEMA}）`);
      }
      const s = report.summary || {};
      console.log(`[verify-audit] report schema=${report.schema} summary.pass=${s.pass} passedCases=${s.passedCases}/${s.totalCases}`);
    } catch (err) {
      console.warn(`[verify-audit] report.json 解析失败：${err.message}`);
    }
  } else {
    console.warn(`[verify-audit] 未找到门禁报告：${reportPath}`);
  }

  const sheets = isDir(outDir)
    ? fs.readdirSync(outDir)
      .filter((name) => /^compare-sheet.*\.png$/.test(name))
      .sort()
      .map((name) => path.join(outDir, name))
    : [];
  console.log(`GATE_REPORT=${reportPath}`);
  console.log(`GATE_COMPARE_SHEETS=${sheets.join(',')}`);
}

function run(argv) {
  let tmpSite = null;
  let outDir = null;
  let keepSite = false;
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      console.log(USAGE);
      return 0;
    }
    keepSite = opts.keepSite;

    const gameIds = parseGamesCsv(opts.games);
    const gamesCsv = gameIds.join(',');
    const vpCsv = parseViewportsCsv(opts.viewports);
    const gamesRoot = path.resolve(opts.gamesRoot || path.join(ROOT, 'games'));
    const sourceSitesRoot = path.resolve(opts.sourceSitesRoot || gamesRoot);
    const auditEngine = path.resolve(opts.auditEngine || process.env.AUDIT_ENGINE_DIR || path.join(ROOT, 'audit'));
    outDir = path.resolve(opts.out || fs.mkdtempSync(path.join(os.tmpdir(), 'audit-verify-out-')));
    fs.mkdirSync(outDir, { recursive: true });

    if (!isDir(gamesRoot)) fail(`games 根目录不存在：${gamesRoot}`);
    if (!isDir(auditEngine)) fail(`audit 引擎目录不存在：${auditEngine}`);
    const builderPath = path.join(auditEngine, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
    if (!isFile(builderPath)) fail(`找不到 audit 适配构建器：${builderPath}`);
    const gateScript = resolveGateScript(opts, auditEngine);

    tmpSite = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-verify-site-'));
    console.log(`[verify-audit] 游戏：${gamesCsv} · 视口：${vpCsv}`);
    console.log(`[verify-audit] gamesRoot=${gamesRoot}`);
    console.log(`[verify-audit] sourceSitesRoot=${sourceSitesRoot}`);
    console.log(`[verify-audit] auditEngine=${auditEngine}`);
    console.log(`[verify-audit] gateScript=${gateScript}`);
    console.log(`[verify-audit] 临时 site=${tmpSite}`);
    console.log(`[verify-audit] 门禁输出 outDir=${outDir}`);

    stageHubAndGames({ root: ROOT, tmpSite, gameIds, gamesRoot, sourceSitesRoot });

    const outAuditRoot = path.join(tmpSite, 'audit');
    for (const gameId of gameIds) {
      runBuilder({ gameId, builderPath, gamesRoot, auditEngine, outRoot: outAuditRoot });
    }

    return runGate({ gateScript, tmpSite, gamesCsv, vpCsv, outDir, opts });
  } catch (err) {
    console.error(`[verify-audit] 错误：${err && err.message ? err.message : err}`);
    return err && Number.isInteger(err.exitCode) ? err.exitCode : 2;
  } finally {
    if (tmpSite) {
      if (keepSite) {
        console.log(`[verify-audit] 已按 --keep-site 保留临时 site 目录：${tmpSite}`);
      } else {
        try {
          fs.rmSync(tmpSite, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
          console.log(`[verify-audit] 已清理临时 site 目录：${tmpSite}`);
        } catch (err) {
          console.warn(`[verify-audit] 清理临时 site 目录失败：${tmpSite}（${err.message}）`);
        }
      }
    }
    if (outDir) printReportOutputs(outDir);
  }
}

process.exitCode = run(process.argv.slice(2));
