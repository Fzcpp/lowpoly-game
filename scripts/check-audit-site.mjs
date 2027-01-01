#!/usr/bin/env node
/**
 * Audit 适配版静态（可选浏览器）校验 —— fail-closed。
 *
 * 默认静态校验（零第三方依赖，Node 20+）：
 *   node scripts/check-audit-site.mjs --site-root site
 *   校验 9 款 audit/<id>/index.html、scene.json schema（audit-air1-project/2）、
 *   共享 site/audit/__engine（统一核心 audit_core.wasm 与 .wasm.br + 运行时入口）、每款 game/<scene.entry>，
 *   并拒绝任何旧 overlay 标记（scene.schema 不是 AIR1、页面含 __audit/overlay.mjs、
 *   或 __audit/overlay.mjs 作为运行时被引用）。
 *
 * 可选浏览器校验（仍零依赖：本地静态服务器 + headless Chrome --dump-dom）：
 *   node scripts/check-audit-site.mjs --site-root site --browser
 *   逐款打开 audit/<id>/index.html，等待 document.documentElement.dataset
 *   .auditAdapterState === 'ready'（超时默认 30000ms），error 或超时即 FAIL。
 *   依赖本机/CI 的 Chrome（env CHROME，或自动探测常见路径）；探测不到时浏览器
 *   模式以退出码 2 报错（参数/环境错），不会静默放行。深度像素/点击流程仍由
 *   audit 仓 visual-regression 门（main-screen-gate）负责，本脚本只做契约级
 *   ready/error 冒烟。
 *
 * 退出码：0 全过，1 校验失败，2 参数/环境错。
 * 每款输出一行 PASS/FAIL 摘要，失败原因逐条列出。
 */

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EXPECTED_SCHEMA = 'audit-air1-project/2';
const TARGET_GAMES = [
  'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker', 'crossy-road',
  'clash-royale', 'flippy-knife', 'sheep-sheep', 'random-dice',
];
const OLD_OVERLAY_REF = '__audit/overlay.mjs';

function parseArgs(argv) {
  const opts = { siteRoot: 'site', browser: false, timeoutMs: 30000, games: null, help: false };
  const args = argv.slice(2);
  const readValue = (i, flag, inline) => {
    if (inline !== undefined && inline !== '') return { value: inline, next: i };
    if (i + 1 >= args.length) return { error: `${flag} 缺少取值` };
    return { value: args[i + 1], next: i + 1 };
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = args[i];
    if (raw === '--help' || raw === '-h') { opts.help = true; continue; }
    if (!raw.startsWith('--')) return { error: `未知参数：${raw}` };
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    const inline = eq === -1 ? undefined : raw.slice(eq + 1);
    if (flag === '--browser') {
      if (inline !== undefined && inline !== '') return { error: '--browser 不接受取值' };
      opts.browser = true;
    } else if (flag === '--site-root') {
      const r = readValue(i, flag, inline);
      if (r.error) return { error: r.error };
      opts.siteRoot = r.value;
      i = r.next;
    } else if (flag === '--timeout-ms') {
      const r = readValue(i, flag, inline);
      if (r.error) return { error: r.error };
      const ms = Number(r.value);
      if (!Number.isFinite(ms) || ms <= 0) return { error: `--timeout-ms 必须是正数，实际：${r.value}` };
      opts.timeoutMs = Math.floor(ms);
      i = r.next;
    } else if (flag === '--games') {
      const r = readValue(i, flag, inline);
      if (r.error) return { error: r.error };
      const list = String(r.value).split(',').map((s) => s.trim()).filter(Boolean);
      if (!list.length) return { error: '--games 至少需要一个游戏 id' };
      opts.games = list;
      i = r.next;
    } else {
      return { error: `不支持的参数：${flag}` };
    }
  }
  return { opts };
}

function toPosix(p) {
  return String(p).replaceAll('\\', '/');
}

function isInside(parent, child) {
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const parentNorm = norm(parent);
  const childNorm = norm(child);
  if (childNorm === parentNorm) return true;
  const prefix = parentNorm.endsWith(sep) || parentNorm.endsWith('/') ? parentNorm : parentNorm + sep;
  return childNorm.startsWith(prefix);
}

function isFile(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDir(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function listFilesRecursive(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

function findEngineFiles(engineDir) {
  const files = listFilesRecursive(engineDir);
  const rels = new Map(files.map((f) => [toPosix(relative(engineDir, f)).toLowerCase(), f]));
  const coreWasm = [...rels.entries()].find(([rel]) => rel.endsWith('crates/audit-core/dist/audit_core.wasm'))
    || [...rels.entries()].find(([rel]) => rel.endsWith('audit_core.wasm'));
  const coreWasmBr = [...rels.entries()].find(([rel]) => rel.endsWith('audit_core.wasm.br'));
  const boot = [...rels.entries()].find(([rel]) => rel.endsWith('tools/browser-adapter/runtime/air-adapter.mjs'))
    || [...rels.entries()].find(([rel]) => /(?:^|\/)boot[^/]*\.(?:mjs|js)$/.test(rel));
  return {
    coreWasm: coreWasm ? coreWasm[1] : null,
    coreWasmBr: coreWasmBr ? coreWasmBr[1] : null,
    boot: boot ? boot[1] : null,
  };
}

function collectSceneRefs(scene, keys) {
  const found = [];
  const holders = [scene, scene?.assets, scene?.paths, scene?.directories];
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object' || Array.isArray(holder)) continue;
    for (const key of keys) {
      const value = holder[key];
      if (typeof value === 'string' && value.trim()) found.push(value.trim());
      else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item === 'string' && item.trim()) found.push(item.trim());
        }
      }
    }
  }
  return found;
}

function resolveSceneRef(bases, ref, auditRoot) {
  const cleanRef = String(ref).replaceAll('\\', '/');
  for (const base of bases) {
    const abs = isAbsolute(cleanRef) ? resolve(cleanRef) : resolve(base, cleanRef);
    if (!isInside(base, abs) && !isInside(auditRoot, abs)) continue;
    if (existsSync(abs)) return abs;
  }
  return null;
}

function checkGamesJson(siteRoot, games, problemsByGame) {
  const gamesJsonPath = join(siteRoot, 'games.json');
  if (!isFile(gamesJsonPath)) {
    for (const id of games) {
      problemsByGame.get(id).push(`site/games.json 不存在`);
    }
    return;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(gamesJsonPath, 'utf8'));
  } catch (err) {
    for (const id of games) {
      problemsByGame.get(id).push(`site/games.json 不是合法 JSON：${err.message}`);
    }
    return;
  }
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.games) ? data.games : null);
  if (!Array.isArray(list)) {
    for (const id of games) {
      problemsByGame.get(id).push('site/games.json 缺少 games 数组');
    }
    return;
  }
  const byId = new Map(list.filter((g) => g && typeof g.id === 'string').map((g) => [g.id, g]));
  for (const id of games) {
    const entry = byId.get(id);
    if (!entry) {
      problemsByGame.get(id).push('不在 site/games.json 中');
      continue;
    }
    const auditUrl = entry.auditUrl;
    if (typeof auditUrl !== 'string' || !auditUrl.trim()) {
      problemsByGame.get(id).push(`games.json auditUrl 为空（${JSON.stringify(auditUrl === undefined ? null : auditUrl)}）`);
      continue;
    }
    const cleanRel = auditUrl.split(/[?#]/)[0].replaceAll('\\', '/').replace(/^\/+/, '');
    const abs = resolve(siteRoot, cleanRel);
    if (!isInside(siteRoot, abs)) {
      problemsByGame.get(id).push(`games.json auditUrl 越出 site 目录（${auditUrl}）`);
      continue;
    }
    if (!isFile(abs)) {
      problemsByGame.get(id).push(`games.json auditUrl 对应文件不存在（${toPosix(relative(siteRoot, abs))}）`);
    }
  }
}

function checkStatic(siteRoot, games) {
  const problemsByGame = new Map(games.map((id) => [id, []]));
  const auditRoot = join(siteRoot, 'audit');

  if (!isDir(siteRoot)) {
    for (const id of games) problemsByGame.get(id).push(`site 根目录不存在：${siteRoot}`);
    return { problemsByGame, auditRoot };
  }

  const engineDir = join(auditRoot, '__engine');
  let engineOk = false;
  if (!isDir(engineDir)) {
    for (const id of games) problemsByGame.get(id).push('缺共享引擎目录 site/audit/__engine/');
  } else {
    const { coreWasm, coreWasmBr, boot } = findEngineFiles(engineDir);
    if (!coreWasm) for (const id of games) problemsByGame.get(id).push('__engine 缺统一核心 wasm（audit_core.wasm）');
    if (!coreWasmBr) for (const id of games) problemsByGame.get(id).push('__engine 缺统一核心压缩孪生（audit_core.wasm.br）');
    if (!boot) for (const id of games) problemsByGame.get(id).push('__engine 缺运行时入口（air-adapter.mjs 或 boot*.mjs）');
    engineOk = Boolean(coreWasm && coreWasmBr && boot);
  }

  checkGamesJson(siteRoot, games, problemsByGame);

  for (const id of games) {
    const problems = problemsByGame.get(id);
    const root = join(auditRoot, id);
    const relRoot = `site/audit/${id}`;
    if (!isDir(root)) {
      problems.push(`${relRoot}/ 不存在`);
      continue;
    }

    const indexPath = join(root, 'index.html');
    if (!isFile(indexPath)) {
      problems.push(`${relRoot}/index.html 不存在`);
    } else {
      let html = '';
      try {
        html = readFileSync(indexPath, 'utf8');
      } catch (err) {
        problems.push(`${relRoot}/index.html 读取失败：${err.message}`);
      }
      if (html && html.includes(OLD_OVERLAY_REF)) {
        problems.push(`${relRoot}/index.html 仍引用旧 overlay 运行时（${OLD_OVERLAY_REF}）`);
      }
    }

    const scenePath = join(root, 'scene.json');
    if (!isFile(scenePath)) {
      problems.push(`${relRoot}/scene.json 不存在`);
    } else {
      let scene = null;
      try {
        scene = JSON.parse(readFileSync(scenePath, 'utf8'));
      } catch (err) {
        problems.push(`${relRoot}/scene.json 不是合法 JSON：${err.message}`);
      }
      if (scene) {
        if (!scene || typeof scene !== 'object' || Array.isArray(scene)) {
          problems.push(`${relRoot}/scene.json 顶层必须是对象`);
        } else {
          if (scene.schema !== EXPECTED_SCHEMA) {
            problems.push(`${relRoot}/scene.json schema 必须是 ${EXPECTED_SCHEMA}，实际 ${JSON.stringify(scene.schema)}`);
          }
          if (typeof scene.gameId === 'string' && scene.gameId !== id) {
            problems.push(`scene.gameId 必须是 "${id}"，实际 ${JSON.stringify(scene.gameId)}`);
          }
          const gameRefs = collectSceneRefs(scene, ['game', 'gameRoot', 'gameDir']);
          const gameCandidates = gameRefs.length ? gameRefs : ['game'];
          const gameDirAbs = resolveSceneRef([root, auditRoot], gameCandidates[0], auditRoot)
            ?? (gameRefs.length ? null : (isDir(join(root, 'game')) ? join(root, 'game') : null));
          if (!gameDirAbs || !isDir(gameDirAbs)) {
            problems.push(`scene.game 指向的目录不存在（${gameCandidates.join('、')}）`);
          } else {
            const entryRaw = typeof scene.entry === 'string'
              ? scene.entry.trim().replace(/\\/g, '/').replace(/^\.\//, '')
              : '';
            if (!entryRaw || entryRaw.startsWith('/') || entryRaw.split('/').includes('..')) {
              problems.push(`scene.entry 非法或缺失：${JSON.stringify(scene.entry)}`);
            } else {
              const gameEntry = resolve(gameDirAbs, entryRaw);
              if (!isInside(gameDirAbs, gameEntry)) {
                problems.push(`scene.entry 越出 game 目录：${entryRaw}`);
              } else if (!isFile(gameEntry)) {
                problems.push(`scene.game 缺少入口文件：${toPosix(relative(siteRoot, gameEntry))}`);
              }
            }
          }
          const engineRefs = collectSceneRefs(scene, ['engineRoot', 'engine', 'engineDir']);
          const engineCandidates = engineRefs.length ? engineRefs : ['__engine'];
          let engineRefsOk = false;
          for (const ref of engineCandidates) {
            const abs = resolveSceneRef([root, auditRoot], ref, auditRoot);
            if (abs && isDir(abs)) {
              engineRefsOk = true;
              break;
            }
          }
          if (!engineOk && !engineRefs.length && !isDir(engineDir)) {
            // 已在 __engine 全局检查里记为问题，这里不重复，仅保证 engineRefs 存在性可判定。
          } else if (!engineRefsOk && engineRefs.length) {
            problems.push(`scene.engineRoot 指向的目录不存在（${engineCandidates.join('、')}）`);
          } else if (!engineRefsOk && !engineRefs.length && !isDir(engineDir)) {
            problems.push('scene 未指向 __engine 且共享 __engine/ 不存在');
          }
        }
      }
    }
  }

  return { problemsByGame, auditRoot };
}

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.svg', 'image/svg+xml'],
  ['.webp', 'image/webp'],
  ['.avif', 'image/avif'],
  ['.ico', 'image/x-icon'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
]);

function startStaticServer(siteRoot) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        let pathname = decodeURIComponent(url.pathname);
        if (pathname.endsWith('/')) pathname += 'index.html';
        const abs = resolve(siteRoot, '.' + (pathname.startsWith('/') ? pathname : '/' + pathname));
        if (!isInside(siteRoot, abs)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('forbidden');
          return;
        }
        if (!isFile(abs)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('not found');
          return;
        }
        const type = MIME.get(extname(abs).toLowerCase()) || 'application/octet-stream';
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
        res.end(readFileSync(abs));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(String(err && err.message ? err.message : err));
      }
    });
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        rejectPromise(new Error('静态服务器未取得端口'));
        return;
      }
      resolvePromise({ server, port: address.port });
    });
  });
}

function findChrome() {
  const envChrome = process.env.CHROME || process.env.CHROME_BIN;
  if (envChrome && existsSync(envChrome)) return envChrome;
  const candidates = process.platform === 'win32'
    ? [
        join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
        join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
        join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      ]
    : [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/chrome',
      ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return envChrome || null;
}

function runChromeDumpDom(chromeBin, url, timeoutMs, userDataDir) {
  return new Promise((resolvePromise) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--hide-scrollbars',
      '--mute-audio',
      `--user-data-dir=${userDataDir.replaceAll('\\', '/')}`,
      `--virtual-time-budget=${timeoutMs}`,
      '--timeout=30000',
      '--dump-dom',
      url,
    ];
    // Windows 下 Git Bash 风格路径（如 /c/Program Files/...）交给原生 spawn 时
    // 需放行，且 --user-data-dir 不接受 MSYS 风格；统一为正斜杠 Windows 路径。
    const bin = process.platform === 'win32' && chromeBin.startsWith('/') && !chromeBin.startsWith('//')
      ? chromeBin.replace(/^\/([a-zA-Z])\//, '$1:/')
      : chromeBin;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      const state = extractAdapterState(stdout);
      if (state === 'ready') {
        finish({ ok: true, stdout, stderr });
      } else {
        finish({ ok: false, stdout, stderr: `${stderr}\n浏览器模式超时 ${timeoutMs + 5000}ms` });
      }
    }, timeoutMs + 5000);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => finish({ ok: false, stdout, stderr: `${stderr}\n${err.message}` }));
    child.on('close', () => finish({ ok: true, stdout, stderr }));
  });
}

function extractAdapterState(dom) {
  // 定义在 runChromeDumpDom 之前，供其超时分支复用（函数声明会提升）。
  if (!dom) return null;
  const attr = dom.match(/auditAdapterState\s*=\s*"([^"]*)"|auditAdapterState\s*=\s*'([^']*)'/);
  if (attr) return attr[1] ?? attr[2] ?? null;
  if (dom.includes('data-audit-adapter-state="ready"') || dom.includes("data-audit-adapter-state='ready'")) return 'ready';
  if (dom.includes('data-audit-adapter-state="error"') || dom.includes("data-audit-adapter-state='error'")) return 'error';
  return null;
}

async function checkBrowser(siteRoot, games, timeoutMs, problemsByGame) {
  const chromeBin = findChrome();
  if (!chromeBin) {
    return { envError: '未找到 Chrome/Chromium（设置 env CHROME 指向可执行文件，或安装 google-chrome/chromium）；浏览器模式不静默跳过' };
  }
  let serverInfo;
  try {
    serverInfo = await startStaticServer(siteRoot);
  } catch (err) {
    return { envError: `本地静态服务器启动失败：${err.message}` };
  }
  const { server, port } = serverInfo;
  const userDataDir = join(tmpdir(), `lowpoly-audit-site-check-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(userDataDir, { recursive: true });
    for (const id of games) {
      const url = `http://127.0.0.1:${port}/audit/${id}/index.html`;
      const result = await runChromeDumpDom(chromeBin, url, timeoutMs, join(userDataDir, id));
      if (!result.ok) {
        problemsByGame.get(id).push(`浏览器检查失败：${result.stderr.trim() || 'headless Chrome 未正常退出'}`);
        continue;
      }
      const state = extractAdapterState(result.stdout);
      if (state === 'error') {
        problemsByGame.get(id).push('页面 dataset.auditAdapterState === "error"');
      } else if (state !== 'ready') {
        problemsByGame.get(id).push(`未在超时内观察到 dataset.auditAdapterState === "ready"（实际 ${JSON.stringify(state)}，超时 ${timeoutMs}ms）`);
      }
    }
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  return { envError: null };
}

function main() {
  const parsed = parseArgs(process.argv);
  if (parsed.error) {
    console.error(`✖ 参数错误：${parsed.error}`);
    process.exit(2);
  }
  const opts = parsed.opts;
  if (opts.help) {
    console.log('用法：node scripts/check-audit-site.mjs [--site-root site] [--browser] [--timeout-ms 30000] [--games id1,id2]');
    console.log('退出码：0 全过，1 校验失败，2 参数/环境错。');
    process.exit(0);
  }

  const siteRoot = resolve(ROOT, opts.siteRoot);
  const games = opts.games && opts.games.length ? opts.games : [...TARGET_GAMES];
  const { problemsByGame } = checkStatic(siteRoot, games);

  const finish = (envError) => {
    let failed = false;
    for (const id of games) {
      const problems = problemsByGame.get(id) || [];
      if (problems.length) {
        failed = true;
        console.log(`FAIL ${id}: ${problems.join('；')}`);
      } else {
        console.log(`PASS ${id}`);
      }
    }
    if (envError) {
      console.error(`✖ 环境错误：${envError}`);
      process.exit(2);
    }
    if (failed) {
      console.error('✖ Audit 适配校验未通过（fail-closed）');
      process.exit(1);
    }
    console.log(`✓ 9 款目标游戏 audit 适配校验通过（${games.length} 款${opts.browser ? '，含浏览器 ready 检查' : ''}）`);
    process.exit(0);
  };

  if (!opts.browser) {
    finish(null);
    return;
  }

  checkBrowser(siteRoot, games, opts.timeoutMs, problemsByGame)
    .then(({ envError }) => finish(envError))
    .catch((err) => {
      console.error(`✖ 环境错误：${err && err.message ? err.message : String(err)}`);
      process.exit(2);
    });
}

main();
