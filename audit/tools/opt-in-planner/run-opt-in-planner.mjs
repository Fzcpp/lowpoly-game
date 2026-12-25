import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { KNOWN_GAME_IDS } from '../../src/opt-in/config.mjs';
import { validateOptInConfig } from '../../src/opt-in/config.mjs';
import { openTemplateDescriptors } from '../../src/ir-loader/load-template.mjs';
import { planOptInConfig } from './planner-core.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

export const USAGE = `用法:
  node tools/opt-in-planner/run-opt-in-planner.mjs [选项]

选项:
  --manifest <path>          编译 IR manifest（如 reports/compiled-ir/manifest.json）或含 descriptors 的模板清单 JSON
  --air1-manifest <path>     AIR1 二进制目录的 manifest JSON（与 --manifest 同义，可叠加读取 .air1 描述符）
  --m0a-report <path>        M0a 静态扫描报告 JSON（如 reports/m0a/m0a-results.json）
  --m0b-report <path>        M0b 运行时采样报告 JSON（可重复传入；辅助挑选候选模板）
  --lk2-manifest <path>      lk2-prebake manifest.json（读取其中 binaries[].file 指向的 AIR1 包）
  --candidates <path|json>   候选组件 JSON 文件路径或直接 JSON 字符串（数组或 { gameId, candidates: [...] }）
  --game <id>                目标 gameId（默认 clash-royale，须属于 KNOWN_GAME_IDS）
  --mode <mode>              给候选统一指定默认 mode（auto|ir|reconcile|off，默认 auto）
  --builtin-example <game>   基于仓库内真实 reports/compiled-ir 与 reports/m0a 生成指定游戏的内置示例候选
  --out <path>               输出文件路径（仅写 JSON；拒绝指向 reports/、src/、docs/、games/、.git 等受保护目录）
  --no-m0b                   内置示例不读取默认 M0b 报告
  --help, -h                 显示帮助

说明:
  未传 --out 时仅向 stdout 输出格式化 JSON，不往仓库写任何文件。
  输出结构: { config, report }，其中 config 已通过 src/opt-in/config.mjs 的 validateOptInConfig 权威校验。`;

const VALUE_FLAGS = new Map([
  ['--manifest', 'manifest'],
  ['--air1-manifest', 'air1Manifest'],
  ['--m0a-report', 'm0aReport'],
  ['--m0b-report', 'm0bReports'],
  ['--lk2-manifest', 'lk2Manifest'],
  ['--candidates', 'candidates'],
  ['--game', 'gameId'],
  ['--mode', 'defaultMode'],
  ['--builtin-example', 'builtinExample'],
  ['--out', 'out'],
]);

function readJsonFile(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`读取${label}失败 (${filePath}): ${err && err.message ? err.message : String(err)}`);
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`解析${label} JSON 失败 (${filePath}): ${err && err.message ? err.message : String(err)}`);
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function collectPackageBinaryFiles(manifest, manifestPath, kindLabel) {
  const manifestDir = path.dirname(path.resolve(manifestPath));
  const results = [];
  const gameEntries = Array.isArray(manifest && manifest.games) ? manifest.games : [];
  for (const game of gameEntries) {
    if (!isPlainObject(game) || typeof game.file !== 'string' || !game.file.endsWith('.air1')) continue;
    results.push({
      gameId: typeof game.gameId === 'string' ? game.gameId : undefined,
      absPath: path.resolve(manifestDir, game.file),
      sourceLabel: `${kindLabel}:${game.file}`,
    });
  }
  const binaries = Array.isArray(manifest && manifest.binaries) ? manifest.binaries : [];
  for (const item of binaries) {
    if (!isPlainObject(item) || typeof item.file !== 'string' || !item.file.endsWith('.air1')) continue;
    const base = path.basename(item.file, '.air1');
    results.push({
      gameId: KNOWN_GAME_IDS.includes(base) ? base : undefined,
      absPath: path.resolve(manifestDir, item.file),
      sourceLabel: `${kindLabel}:${item.file}`,
    });
  }
  return results;
}

function loadBinaryDescriptors(binaryRefs) {
  const byGame = {};
  const flat = [];
  const seenPath = new Set();
  for (const ref of binaryRefs) {
    const key = `${ref.gameId || ''}::${ref.absPath}`;
    if (seenPath.has(key)) continue;
    seenPath.add(key);
    if (!fs.existsSync(ref.absPath)) continue;
    const bytes = fs.readFileSync(ref.absPath);
    const descriptors = openTemplateDescriptors(bytes);
    if (ref.gameId) {
      if (!byGame[ref.gameId]) byGame[ref.gameId] = [];
      byGame[ref.gameId].push(...descriptors);
    }
    flat.push(...descriptors.map((d) => ({ ...d, gameId: ref.gameId || d.gameId, templateId: typeof d.templateId === 'string' ? d.templateId : undefined, templateIndex: d.templateIndex })));
  }
  return { byGame, flat };
}

export function loadInputsForCli(parsed, options = {}) {
  const auditRoot = options.auditRoot ? path.resolve(options.auditRoot) : AUDIT_ROOT;
  const defaultManifestPath = path.join(auditRoot, 'reports', 'compiled-ir', 'manifest.json');
  const defaultM0aPath = path.join(auditRoot, 'reports', 'm0a', 'm0a-results.json');

  const manifestPath = parsed.manifest || parsed.air1Manifest || (fs.existsSync(defaultManifestPath) ? defaultManifestPath : null);
  let manifest = null;
  const binaryRefs = [];
  if (manifestPath) {
    manifest = readJsonFile(path.resolve(manifestPath), '编译 IR manifest');
    binaryRefs.push(...collectPackageBinaryFiles(manifest, manifestPath, 'manifest'));
  }

  if (parsed.lk2Manifest) {
    const lk2Manifest = readJsonFile(path.resolve(parsed.lk2Manifest), 'lk2-prebake manifest');
    binaryRefs.push(...collectPackageBinaryFiles(lk2Manifest, parsed.lk2Manifest, 'lk2-manifest'));
  }

  const m0aPath = parsed.m0aReport || (parsed.builtinExample || fs.existsSync(defaultM0aPath) ? defaultM0aPath : null);
  const m0aReport = m0aPath && fs.existsSync(path.resolve(m0aPath))
    ? readJsonFile(path.resolve(m0aPath), 'M0a 报告')
    : undefined;

  const m0bReports = [];
  if (!parsed.noM0b) {
    const paths = parsed.m0bReports && parsed.m0bReports.length > 0
      ? parsed.m0bReports
      : (parsed.builtinExample ? [
        path.join(auditRoot, 'reports', 'm0b', `runtime-${parsed.builtinExample}.json`),
        path.join(auditRoot, 'reports', 'm0b', 'runtime-clash-royale.json'),
        path.join(auditRoot, 'reports', 'm0b', 'runtime-boxhead.json'),
      ] : []);
    const seen = new Set();
    for (const p of paths) {
      const abs = path.resolve(p);
      if (seen.has(abs) || !fs.existsSync(abs)) continue;
      seen.add(abs);
      m0bReports.push(readJsonFile(abs, 'M0b 报告'));
    }
  }

  const decoded = loadBinaryDescriptors(binaryRefs);
  const templateDescriptors = {};
  for (const [gid, list] of Object.entries(decoded.byGame)) {
    templateDescriptors[gid] = list;
  }

  return {
    manifest: manifest || undefined,
    m0aReport,
    m0bReports: m0bReports.length > 0 ? m0bReports : undefined,
    templateDescriptors: Object.keys(templateDescriptors).length > 0 ? templateDescriptors : undefined,
    decodedDescriptors: decoded.flat,
  };
}

function extractDescriptorsFromJsonManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  if (Array.isArray(manifest.descriptors)) return manifest.descriptors;
  if (Array.isArray(manifest.templates) && manifest.templates.some((t) => isPlainObject(t) && (Array.isArray(t.slots) || typeof t.templateId === 'string'))) {
    return manifest.templates;
  }
  return null;
}

function parseCandidatesValue(raw, defaultMode) {
  if (raw === undefined || raw === null) return undefined;
  let data;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        data = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`--candidates 内联 JSON 解析失败: ${err && err.message ? err.message : String(err)}`);
      }
    } else {
      data = readJsonFile(path.resolve(raw), '候选组件文件');
    }
  } else {
    data = raw;
  }

  let candidates;
  let gameId;
  if (Array.isArray(data)) {
    candidates = data;
  } else if (isPlainObject(data)) {
    gameId = data.gameId;
    if (Array.isArray(data.candidates)) candidates = data.candidates;
    else if (isPlainObject(data.components) || isPlainObject(data.candidates)) {
      const map = data.components || data.candidates;
      candidates = Object.keys(map).sort().map((key) => {
        const entry = map[key];
        if (entry === false || entry === 'off') return { componentKey: key, mode: 'off' };
        return { componentKey: key, ...entry };
      });
    } else {
      candidates = Object.keys(data).filter((k) => k !== 'gameId').sort().map((key) => ({ componentKey: key, ...data[key] }));
    }
  } else {
    throw new Error('--candidates 必须是 JSON 数组或对象');
  }

  if (defaultMode && defaultMode !== 'auto') {
    candidates = candidates.map((c) => ({ ...c, mode: c.mode !== undefined ? c.mode : defaultMode }));
  }
  return { candidates, gameId };
}

function isInsideOrSame(parent, target) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function validateOutputFilePath(outPath, options = {}) {
  if (!outPath || typeof outPath !== 'string' || outPath.trim() === '') {
    throw new Error('--out 输出路径不能为空');
  }
  const auditRoot = options.auditRoot ? path.resolve(options.auditRoot) : AUDIT_ROOT;
  const workspaceRoot = path.resolve(auditRoot, '..');
  const resolved = path.resolve(outPath);
  const protectedDirs = [
    path.join(auditRoot, 'reports'),
    path.join(auditRoot, 'src'),
    path.join(auditRoot, 'docs'),
    path.join(auditRoot, 'tools'),
    path.join(auditRoot, 'test'),
    path.join(auditRoot, 'crates'),
    path.join(workspaceRoot, 'games'),
    path.join(workspaceRoot, '.git'),
    path.join(workspaceRoot, '.tower'),
    path.join(workspaceRoot, '.team'),
  ];
  for (const protectedDir of protectedDirs) {
    if (isInsideOrSame(protectedDir, resolved) || isInsideOrSame(resolved, protectedDir)) {
      throw new Error(`拒绝把 --out 写入受保护目录或其父级: ${resolved}（受保护: ${protectedDir}）；请写到系统临时目录或 audit/out/`);
    }
  }
  if (!resolved.endsWith('.json')) {
    throw new Error(`--out 必须指向 .json 文件: ${resolved}`);
  }
  return resolved;
}

export function parseCliArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv 必须是数组');
  const out = { m0bReports: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
      continue;
    }
    if (arg === '--no-m0b') {
      out.noM0b = true;
      continue;
    }
    let flag = arg;
    let inlineValue;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      flag = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    const field = VALUE_FLAGS.get(flag);
    if (!field) {
      throw new Error(`未知参数 '${arg}'\n\n${USAGE}`);
    }
    const value = inlineValue !== undefined ? inlineValue : argv[++i];
    if (value === undefined || (inlineValue === undefined && value.startsWith('--'))) {
      throw new Error(`参数 ${flag} 缺少取值\n\n${USAGE}`);
    }
    if (field === 'm0bReports') out.m0bReports.push(value);
    else out[field] = value;
  }
  return out;
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || ((text) => process.stdout.write(text));
  const stderr = io.stderr || ((text) => process.stderr.write(text));
  const auditRoot = io.auditRoot || AUDIT_ROOT;

  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    stdout(`${USAGE}\n`);
    return { exitCode: 0, help: true };
  }

  const loaded = loadInputsForCli(parsed, { auditRoot });
  const targetGame = parsed.gameId || parsed.builtinExample;
  if (targetGame !== undefined && !KNOWN_GAME_IDS.includes(targetGame)) {
    throw new Error(`未知 gameId '${targetGame}'，必须属于 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）`);
  }
  if (parsed.builtinExample !== undefined && !KNOWN_GAME_IDS.includes(parsed.builtinExample)) {
    throw new Error(`--builtin-example 的游戏 '${parsed.builtinExample}' 不在 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）中`);
  }

  let input;
  const directDescriptors = manifestHasInlineDescriptors(loaded.manifest);

  if (parsed.candidates !== undefined) {
    const parsedCandidates = parseCandidatesValue(parsed.candidates, parsed.defaultMode || 'auto');
    const gameId = targetGame || parsedCandidates.gameId || 'clash-royale';
    if (parsedCandidates.gameId !== undefined && targetGame !== undefined && parsedCandidates.gameId !== targetGame) {
      throw new Error(`--candidates 的 gameId '${parsedCandidates.gameId}' 与 --game '${targetGame}' 冲突`);
    }
    input = {
      gameId,
      candidates: parsedCandidates.candidates,
      manifest: loaded.manifest && !directDescriptors ? loaded.manifest : undefined,
      templateDescriptors: loaded.templateDescriptors || (directDescriptors ? loaded.manifest : undefined),
      m0aReport: loaded.m0aReport,
      m0bReports: loaded.m0bReports,
    };
  } else if (parsed.builtinExample) {
    input = {
      gameId: parsed.builtinExample,
      builtinExample: parsed.builtinExample,
      manifest: directDescriptors ? undefined : loaded.manifest,
      templateDescriptors: directDescriptors
        ? (loaded.templateDescriptors ? loaded.templateDescriptors : loaded.manifest)
        : loaded.templateDescriptors,
      m0aReport: loaded.m0aReport,
      m0bReports: loaded.m0bReports,
    };
  } else {
    throw new Error(`未提供 --candidates 或 --builtin-example，拒绝生成空猜测配置。\n\n${USAGE}`);
  }

  const planOptions = {
    gameId: targetGame || input.gameId,
  };
  if (parsed.builtinExample && parsed.candidates === undefined) {
    planOptions.builtinExample = parsed.builtinExample;
  }
  if (parsed.defaultMode && parsed.defaultMode !== 'auto' && input.candidates) {
    input.candidates = input.candidates.map((c) => ({ ...c, mode: c.mode !== undefined ? c.mode : parsed.defaultMode }));
  }

  const result = planOptInConfig(input, planOptions);
  validateOptInConfig(result.config);

  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (parsed.out) {
    const safeOut = validateOutputFilePath(parsed.out, { auditRoot });
    fs.mkdirSync(path.dirname(safeOut), { recursive: true });
    fs.writeFileSync(safeOut, serialized, 'utf8');
    const summaryLine = `[opt-in-planner] 已写出 ${result.report.summary.plannedComponentCount} 个组件（unmapped=${result.report.summary.unmappedSlotCount}）\n`;
    stderr(summaryLine);
    return { exitCode: 0, result, outPath: safeOut, serialized };
  }

  stdout(serialized);
  return { exitCode: 0, result, serialized };
}

function manifestHasInlineDescriptors(manifest) {
  return Boolean(extractDescriptorsFromJsonManifest(manifest));
}

const invokedAsMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (invokedAsMain) {
  try {
    const outcome = runCli(process.argv.slice(2));
    process.exitCode = outcome.exitCode || 0;
  } catch (err) {
    process.stderr.write(`[opt-in-planner] 错误: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
