#!/usr/bin/env node
/**
 * 新鲜 bundle 核验（docs/06 §3 陷阱 1、§6.1、M0b 交付 ②）。
 *
 * 计算 typora-runtime.js / typora-compat.js / layout_kernel.wasm 等 sha256，
 * 校验 game site 内：
 * - runtime / compat bundle 存在且非空；
 * - boot 确实引用 ./typora-runtime.js 与 ./typora-compat.js（防 template-gate 式陈旧 bundle 假绿）；
 * - 站点 wasm 副本与 typora 源码 wasm / 锁定基线 sha256 一致；
 * - 构建期标记字符串（默认 startTypora / createBrowserPlatform / TREE_MUTATION_SUSPEND 等）存在。
 *
 * 只读 typora 与 game site；仅 CLI 的 --out 会写报告文件（且拒绝写进被检目录内部）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const FRESH_BUNDLES_VERSION = 1;
export const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEFAULT_MARKERS = Object.freeze([
  { file: 'typora-runtime.js', text: 'startTypora', kind: 'contains' },
  { file: 'typora-compat.js', text: 'createBrowserPlatform', kind: 'contains' },
  { file: 'typora-compat.js', text: 'TREE_MUTATION_SUSPEND', kind: 'contains' },
  { file: 'typora-boot.js', text: './typora-runtime.js', kind: 'contains' },
  { file: 'typora-boot.js', text: './typora-compat.js', kind: 'contains' },
  { file: 'typora-boot.js', text: 'compatBundle', kind: 'contains' },
  { file: 'index.html', text: 'typora-boot.js', kind: 'contains' },
]);

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function digestFile(filePath) {
  const abs = path.resolve(filePath);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return { path: abs, exists: false, isFile: false, bytes: null, sha256: null };
  }
  if (!stat.isFile()) {
    return { path: abs, exists: true, isFile: false, bytes: null, sha256: null };
  }
  const buf = fs.readFileSync(abs);
  return {
    path: abs,
    exists: true,
    isFile: true,
    bytes: buf.length,
    sha256: sha256Buffer(buf),
  };
}

function readBaseline(options, failures) {
  if (options.baseline && typeof options.baseline === 'object') {
    return { baseline: options.baseline, path: options.baselinePath || null };
  }
  if (!options.baselinePath) return { baseline: null, path: null };
  const abs = path.resolve(options.baselinePath);
  try {
    const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
    return { baseline: parsed, path: abs };
  } catch (err) {
    failures.push({
      code: 'BASELINE_UNREADABLE',
      message: `cannot read/parse baseline ${abs}: ${err && err.message ? err.message : String(err)}`,
    });
    return { baseline: null, path: abs };
  }
}

function resolveSiteWasm(gameSiteDir, typoraDir, explicitWasm) {
  const candidates = [];
  if (explicitWasm) candidates.push({ path: path.resolve(explicitWasm), source: 'explicit' });
  candidates.push({ path: path.join(gameSiteDir, 'layout_kernel.wasm'), source: 'game-site' });
  candidates.push({ path: path.resolve(gameSiteDir, '..', 'layout_kernel.wasm'), source: 'sibling' });
  candidates.push({ path: path.resolve(gameSiteDir, '..', '..', 'layout_kernel.wasm'), source: 'grandparent' });
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate.path).isFile()) return candidate;
    } catch { /* try next */ }
  }
  return { path: candidates.length ? candidates[0].path : null, source: 'missing' };
}

function normalizeMarkers(markersOption) {
  if (markersOption === undefined) return DEFAULT_MARKERS.map((m) => ({ ...m }));
  if (markersOption === null) return [];
  if (Array.isArray(markersOption)) {
    return markersOption.map((m) => {
      if (typeof m === 'string') return { file: null, text: m, kind: 'contains' };
      return {
        file: m.file ?? m.fileName ?? null,
        text: m.text ?? m.marker ?? m.string ?? '',
        kind: m.kind ?? (m.not ? 'notContains' : 'contains'),
        required: m.required !== false,
      };
    });
  }
  if (typeof markersOption === 'object') {
    const out = [];
    for (const file of Object.keys(markersOption)) {
      const spec = markersOption[file];
      const list = Array.isArray(spec) ? spec : [spec];
      for (const item of list) {
        if (typeof item === 'string') out.push({ file, text: item, kind: 'contains' });
        else if (item && typeof item === 'object') {
          out.push({
            file,
            text: item.text ?? item.marker ?? item.string ?? '',
            kind: item.kind ?? (item.not ? 'notContains' : 'contains'),
            required: item.required !== false,
          });
        }
      }
    }
    return out;
  }
  return [];
}

/**
 * 校验唯一目录的 bundle 新鲜度。纯函数（文件系统只读）。
 * @param {{
 *   typoraDir?: string,
 *   gameSiteDir: string,
 *   baselinePath?: string,
 *   baseline?: object,
 *   expectedWasmSha256?: string,
 *   expectedWasmBytes?: number,
 *   expectedHashes?: Record<string,string>,
 *   markers?: object|array|null,
 *   explicitSiteWasm?: string,
 *   requireBoot?: boolean,
 *   requireIndex?: boolean,
 * }} options
 */
export function verifyFreshBundles(options = {}) {
  const failures = [];
  const warnings = [];
  const checks = [];
  const addCheck = (id, ok, detail) => {
    checks.push({ id, ok: Boolean(ok), detail: detail ?? null });
    if (!ok) failures.push({ code: id, message: detail || id });
    return ok;
  };

  const gameSiteDir = options.gameSiteDir ? path.resolve(options.gameSiteDir) : null;
  const typoraDir = options.typoraDir ? path.resolve(options.typoraDir) : null;
  if (!gameSiteDir) {
    failures.push({ code: 'GAME_SITE_MISSING', message: 'options.gameSiteDir is required' });
  } else {
    let dirOk = false;
    try { dirOk = fs.statSync(gameSiteDir).isDirectory(); } catch { dirOk = false; }
    if (!dirOk) failures.push({ code: 'GAME_SITE_NOT_DIR', message: `game site directory not found: ${gameSiteDir}` });
  }
  if (typoraDir) {
    let dirOk = false;
    try { dirOk = fs.statSync(typoraDir).isDirectory(); } catch { dirOk = false; }
    if (!dirOk) failures.push({ code: 'TYPORA_DIR_NOT_DIR', message: `typora directory not found: ${typoraDir}` });
  }

  const { baseline, path: baselineFile } = readBaseline(options, failures);
  const baselineWasm = baseline && baseline.wasm && typeof baseline.wasm === 'object' ? baseline.wasm : null;
  const expectedWasmSha256 = options.expectedWasmSha256
    ?? (baselineWasm && typeof baselineWasm.sha256 === 'string' ? baselineWasm.sha256 : null);
  const expectedWasmBytes = options.expectedWasmBytes
    ?? (baselineWasm && typeof baselineWasm.bytes === 'number' ? baselineWasm.bytes : null);
  if (!expectedWasmSha256) {
    failures.push({ code: 'WASM_BASELINE_UNSPECIFIED', message: 'no expected wasm sha256 (pass baselinePath/baseline or expectedWasmSha256)' });
  }

  const digests = {};
  const siteFiles = ['typora-runtime.js', 'typora-compat.js', 'typora-boot.js', 'index.html'];
  const requireBoot = options.requireBoot !== false;
  const requireIndex = options.requireIndex !== false;

  if (gameSiteDir) {
    for (const file of siteFiles) {
      const info = digestFile(path.join(gameSiteDir, file));
      digests[file] = { ...info, file, role: file === 'typora-runtime.js' ? 'runtime-bundle' : file === 'typora-compat.js' ? 'compat-bundle' : 'site-file' };
      const required = file === 'typora-runtime.js' || file === 'typora-compat.js'
        || (file === 'typora-boot.js' && requireBoot)
        || (file === 'index.html' && requireIndex);
      if (!required) {
        if (!info.exists) {
          addCheck(`SITE_FILE_MISSING:${file}`, false, `required site file missing: ${path.join(gameSiteDir, file)}`);
        }
        continue;
      }
      if (!info.exists || !info.isFile) {
        addCheck(`SITE_FILE_MISSING:${file}`, false, `required site file missing: ${path.join(gameSiteDir, file)}`);
      } else if (info.bytes === 0) {
        addCheck(`SITE_FILE_EMPTY:${file}`, false, `site file is empty: ${path.join(gameSiteDir, file)}`);
      } else {
        addCheck(`SITE_FILE_PRESENT:${file}`, true, `${info.bytes} bytes sha256=${info.sha256}`);
      }
    }
  }

  // 源码 wasm（锁定基线工作树的 layout-kernel/dist/layout_kernel.wasm）
  let sourceWasm = null;
  if (typoraDir) {
    const sourcePath = path.join(typoraDir, 'layout-kernel', 'dist', 'layout_kernel.wasm');
    sourceWasm = digestFile(sourcePath);
    digests['typora/layout-kernel/dist/layout_kernel.wasm'] = { ...sourceWasm, file: 'layout-kernel/dist/layout_kernel.wasm', role: 'source-wasm' };
    if (!sourceWasm.exists || !sourceWasm.isFile) {
      addCheck('WASM_SOURCE_MISSING', false, `typora source wasm missing: ${sourcePath}`);
    } else {
      addCheck('WASM_SOURCE_PRESENT', true, `${sourceWasm.bytes} bytes sha256=${sourceWasm.sha256}`);
      if (expectedWasmSha256 && sourceWasm.sha256 !== expectedWasmSha256) {
        addCheck('WASM_SOURCE_HASH_MISMATCH', false, `source wasm sha256 ${sourceWasm.sha256} != expected ${expectedWasmSha256}`);
      } else if (expectedWasmSha256) {
        addCheck('WASM_SOURCE_HASH_MATCH', true, expectedWasmSha256);
      }
      if (expectedWasmBytes !== null && sourceWasm.bytes !== expectedWasmBytes) {
        addCheck('WASM_SOURCE_BYTES_MISMATCH', false, `source wasm bytes ${sourceWasm.bytes} != expected ${expectedWasmBytes}`);
      }
    }
  }

  // 站点 wasm 副本
  let siteWasmInfo = null;
  if (gameSiteDir) {
    const located = resolveSiteWasm(gameSiteDir, typoraDir, options.explicitSiteWasm);
    if (!located.path || located.source === 'missing') {
      addCheck('WASM_SITE_MISSING', false, `no layout_kernel.wasm found near game site ${gameSiteDir}`);
    } else {
      const info = digestFile(located.path);
      siteWasmInfo = { ...info, source: located.source, resolvedPath: located.path };
      digests['site/layout_kernel.wasm'] = { ...info, file: 'layout_kernel.wasm', role: 'site-wasm', source: located.source };
      if (!info.exists || !info.isFile) {
        addCheck('WASM_SITE_MISSING', false, `site wasm not readable: ${located.path}`);
      } else {
        addCheck('WASM_SITE_PRESENT', true, `${located.path} (${located.source}) ${info.bytes} bytes sha256=${info.sha256}`);
        if (sourceWasm && sourceWasm.exists && info.sha256 !== sourceWasm.sha256) {
          addCheck('WASM_SITE_SOURCE_MISMATCH', false, `site wasm sha256 ${info.sha256} != source wasm ${sourceWasm.sha256}`);
        } else if (sourceWasm && sourceWasm.exists) {
          addCheck('WASM_SITE_SOURCE_MATCH', true, info.sha256);
        }
        if (expectedWasmSha256 && info.sha256 !== expectedWasmSha256) {
          addCheck('WASM_SITE_HASH_MISMATCH', false, `site wasm sha256 ${info.sha256} != expected ${expectedWasmSha256}`);
        } else if (expectedWasmSha256) {
          addCheck('WASM_SITE_HASH_MATCH', true, expectedWasmSha256);
        }
        if (expectedWasmBytes !== null && info.bytes !== expectedWasmBytes) {
          addCheck('WASM_SITE_BYTES_MISMATCH', false, `site wasm bytes ${info.bytes} != expected ${expectedWasmBytes}`);
        }
      }
    }
  }

  // 可选：期望 hash 清单（runtime/compat/wasm 等）
  const expectedHashes = options.expectedHashes;
  if (expectedHashes && typeof expectedHashes === 'object') {
    for (const [name, expectedSha] of Object.entries(expectedHashes)) {
      const lookupKey = name;
      let actual = null;
      if (digests[lookupKey] && digests[lookupKey].sha256) actual = digests[lookupKey];
      else if (lookupKey === 'layout_kernel.wasm' && siteWasmInfo) actual = siteWasmInfo;
      else if (path.isAbsolute(name)) actual = digestFile(name);
      else if (gameSiteDir) {
        const candidate = digestFile(path.join(gameSiteDir, name));
        if (candidate.exists) actual = candidate;
      }
      if (!actual) {
        addCheck(`EXPECTED_HASH_FILE_MISSING:${name}`, false, `expected-hash target ${name} not found/readable`);
      } else if (actual.sha256 !== expectedSha) {
        addCheck(`EXPECTED_HASH_MISMATCH:${name}`, false, `${name} sha256 ${actual.sha256} != expected ${expectedSha}`);
      } else {
        addCheck(`EXPECTED_HASH_MATCH:${name}`, true, expectedSha);
      }
    }
  }

  // 标记字符串核验
  const markerSpecs = normalizeMarkers(options.markers);
  const markerResults = [];
  const fileTextCache = new Map();
  const readTextCached = (file) => {
    if (!gameSiteDir || !file) return null;
    if (fileTextCache.has(file)) return fileTextCache.get(file);
    const abs = path.join(gameSiteDir, file);
    let text = null;
    try {
      const stat = fs.statSync(abs);
      if (stat.isFile()) text = fs.readFileSync(abs, 'utf8');
    } catch {
      text = null;
    }
    fileTextCache.set(file, text);
    return text;
  };
  for (const spec of markerSpecs) {
    const kind = spec.kind === 'notContains' ? 'notContains' : 'contains';
    const text = typeof spec.text === 'string' ? spec.text : '';
    if (!spec.file) {
      markerResults.push({ ...spec, ok: false, message: 'marker spec missing file' });
      addCheck('MARKER_INVALID', false, `marker spec missing file for text ${JSON.stringify(text)}`);
      continue;
    }
    if (!text) {
      markerResults.push({ ...spec, ok: false, message: 'marker text is empty' });
      addCheck('MARKER_INVALID', false, `empty marker text for file ${spec.file}`);
      continue;
    }
    const content = readTextCached(spec.file);
    if (content === null) {
      markerResults.push({ ...spec, kind, ok: false, message: `file not found or not readable: ${spec.file}` });
      if (spec.required !== false) {
        addCheck(`MARKER_FILE_MISSING:${spec.file}`, false, `marker ${JSON.stringify(text)} cannot be checked: ${spec.file} missing`);
      }
      continue;
    }
    const present = content.includes(text);
    const ok = kind === 'contains' ? present : !present;
    markerResults.push({ ...spec, kind, ok, present, message: ok ? 'ok' : `expected ${kind} ${JSON.stringify(text)} in ${spec.file}` });
    if (spec.required !== false) {
      addCheck(`MARKER_${kind.toUpperCase()}:${spec.file}:${text}`, ok, ok ? 'present as expected' : `marker ${JSON.stringify(text)} ${kind === 'contains' ? 'missing' : 'unexpectedly present'} in ${spec.file}`);
    }
  }

  // 至少要有 runtime/compat 证据
  if (markerSpecs.length === 0) {
    warnings.push('no marker specs configured; bundle content markers were not verified');
  }

  return {
    version: FRESH_BUNDLES_VERSION,
    ok: failures.length === 0,
    typoraDir,
    gameSiteDir,
    baselinePath: baselineFile,
    baselineCommit: baseline && typeof baseline.commit === 'string' ? baseline.commit : null,
    expectedWasmSha256,
    expectedWasmBytes,
    sourceWasm,
    siteWasm: siteWasmInfo,
    digests,
    markers: markerResults,
    checks,
    failures,
    warnings,
  };
}

function parseCliArgs(argv) {
  const args = { typora: null, gameSite: null, out: null, baseline: null, expectedHashes: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--typora') args.typora = argv[++i];
    else if (arg === '--game-site' || arg === '--gameSite') args.gameSite = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--baseline') args.baseline = argv[++i];
    else if (arg === '--expected-hashes') args.expectedHashes = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function runCli(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    console.error(`[fresh-bundles] ${err.message}`);
    return 2;
  }
  if (args.help) {
    console.log('usage: node tools/harness/fresh-bundles.mjs --typora <dir> --game-site <dir> [--out <file>] [--baseline <typora-baseline.json>] [--expected-hashes <file>]');
    return 0;
  }
  if (!args.typora || !args.gameSite) {
    console.error('[fresh-bundles] --typora <dir> and --game-site <dir> are required');
    return 2;
  }
  let expectedHashes = null;
  if (args.expectedHashes) {
    try {
      expectedHashes = JSON.parse(fs.readFileSync(path.resolve(args.expectedHashes), 'utf8'));
    } catch (err) {
      console.error(`[fresh-bundles] cannot read expected hashes ${args.expectedHashes}: ${err.message}`);
      return 2;
    }
  }
  const baselinePath = args.baseline ? path.resolve(args.baseline) : path.join(AUDIT_ROOT, 'typora-baseline.json');
  if (args.out) {
    const outAbs = path.resolve(args.out);
    if (isInside(args.typora, outAbs) || isInside(args.gameSite, outAbs)) {
      console.error('[fresh-bundles] refusing to write --out inside a read-only typora/game-site directory');
      return 2;
    }
  }
  const result = verifyFreshBundles({
    typoraDir: args.typora,
    gameSiteDir: args.gameSite,
    baselinePath,
    expectedHashes,
  });
  const payload = JSON.stringify(result, null, 2) + '\n';
  if (args.out) {
    const outAbs = path.resolve(args.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, payload, 'utf8');
    console.log(`[fresh-bundles] ${result.ok ? 'PASS' : 'FAIL'} → ${outAbs} (failures=${result.failures.length})`);
  } else {
    process.stdout.write(payload);
  }
  return result.ok ? 0 : 1;
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : null;
if (invokedPath && import.meta.url === invokedPath) {
  process.exitCode = runCli();
}
