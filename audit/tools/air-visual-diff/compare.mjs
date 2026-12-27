/**
 * AIR visual-diff CLI orchestrator (M562).
 *
 * Compares the original game page (`games/<id>/site`) against the AIR1
 * rendered sample page, repeatably, in pure Node built-ins:
 *
 *   node tools/air-visual-diff/compare.mjs --game brick-breaker
 *     [--width W --height H --dpr N] [--tolerance N] [--tile-size N]
 *     [--top-regions N] [--mask x,y,w,h]... [--no-air]
 *     [--original <png>] [--air <png>] [--out-dir <out/...>]
 *     [--timeout-ms N] [--chrome <path>] [--ignore-browser-locks]
 *
 * Modes:
 *   - `--original/--air <png>` (both): offline diff of existing screenshots.
 *   - `--no-air`: capture the original page only via headless Chrome CDP,
 *     diff against itself (identical baseline) — useful as a capture smoke.
 *   - default: capture the original page screenshot, run the AIR sample
 *     runner (`tools/air-sample-runner/run-sample.mjs`) for the AIR
 *     screenshot, then diff.
 *
 * Outputs (always under an `out/` directory; `reports/`, non-out paths and
 * protected inputs are refused fail-closed before any capture starts):
 *   `<outDir>/original.png`, `<outDir>/air.png`, `<outDir>/diff.png`,
 *   `<outDir>/report.json` (schema `air-visual-diff/1`), `<outDir>/report.html`.
 * The sample runner writes under `out/air-sample-runner/<game>/` by default;
 * `--air-out` redirects that. Capture slot/lock discipline matches air-demo
 * (one `.team/slots/` slot, rename release, never touches `chrome.lock`).
 *
 * Exit codes: 0 = comparison completed (diff computed; `identical` in the
 * report states whether pixels matched), 1 = capture/diff FAIL (fail-closed,
 * report still written when possible), 2 = usage/config refusal (unknown
 * args, refused output path, missing input files; nothing written).
 *
 * In-process API: `runVisualDiffCompare(options, deps)` is injectable —
 * `deps.captureOriginalFn`, `deps.captureAirFn`, `deps.runSampleFn` — so
 * tests run hermetically with fake CDP/PNG fixtures and never launch Chrome.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureOriginalScreenshot,
  captureAirSampleScreenshot,
  assertVisualDiffPathAllowed,
  protectedVisualDiffInputDirs,
  DEFAULT_VIEWPORT,
} from './capture.mjs';
import {
  normalizeImageInput,
  computeVisualDiff,
  buildDiffOverlayImage,
  encodeImagePng,
  parseMaskRegions,
  DEFAULT_TILE_SIZE,
  DEFAULT_TOP_REGIONS,
} from './diff.mjs';
import {
  buildVisualDiffReport,
  buildVisualDiffHtmlReport,
  stableStringify,
} from './report.mjs';
import { validateGameId, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const COMPARE_SCHEMA = 'air-visual-diff/1';

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Default output directory: `<audit>/out/air-visual-diff/<game>`.
 */
export function defaultCompareOutDir(options = {}) {
  const root = options && options.outRoot
    ? path.resolve(String(options.outRoot))
    : path.resolve(AUDIT_ROOT, 'out', 'air-visual-diff');
  const gameId = options && options.gameId ? validateGameId(String(options.gameId)) : 'brick-breaker';
  return path.join(root, gameId);
}

/**
 * Resolve all compare output paths. Defaults live under `outDir`
 * (default `<audit>/out/air-visual-diff/<game>/`). Aliases: `options.outDir`,
 * `--out-dir`, positional first argument, plus explicit per-file overrides
 * (`--report`, `--html`, `--original-out`, `--air-out`, `--diff-out`).
 * The sample-runner `--air-out` variant (`options.airRunnerOut`) is a report
 * path for the sample runner itself and stays distinct from `--air <png>`.
 */
export function resolveCompareOutputPaths(options = {}) {
  const opts = isObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const aliasOutDir = Array.isArray(opts.positional) && opts.positional.length > 0 && !opts.outDir
    ? opts.positional[0]
    : null;
  const outDir = path.resolve(opts.outDir || aliasOutDir || defaultCompareOutDir({ ...opts, gameId }));
  const reportPath = path.resolve(opts.reportPath || path.join(outDir, 'report.json'));
  const htmlPath = path.resolve(opts.htmlPath || path.join(outDir, 'report.html'));
  const originalOutPath = path.resolve(opts.originalOutPath || path.join(outDir, 'original.png'));
  const airOutPath = path.resolve(opts.airOutPath || path.join(outDir, 'air.png'));
  const diffOutPath = path.resolve(opts.diffOutPath || path.join(outDir, 'diff.png'));
  const airRunnerReportPath = opts.airRunnerReportPath
    ? path.resolve(opts.airRunnerReportPath)
    : null;
  return {
    outDir,
    reportPath,
    htmlPath,
    originalOutPath,
    airOutPath,
    diffOutPath,
    airRunnerReportPath,
  };
}

/**
 * Guard every compare output path before any capture starts. Throws on
 * `reports/` (any case), non-`out/` paths, or protected inputs — the
 * exit-2 refusal class. Also refuses input/output aliasing: an output path
 * that resolves to an existing input screenshot (`--original`/`--air`) is
 * refused so inputs are never overwritten.
 */
export function assertComparePathsAllowed(options = {}, outPaths = null) {
  const opts = isObjectLike(options) ? options : {};
  const paths = outPaths || resolveCompareOutputPaths(opts);
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const guardOptions = { gameId, gameDir: opts.gameDir, gamesRoot: opts.gamesRoot };
  const protectedDirs = protectedVisualDiffInputDirs(guardOptions, gameId);
  const targets = [
    paths.reportPath,
    paths.htmlPath,
    paths.originalOutPath,
    paths.airOutPath,
    paths.diffOutPath,
  ];
  if (paths.airRunnerReportPath) targets.push(paths.airRunnerReportPath);
  for (const target of targets) {
    assertVisualDiffPathAllowed(target, guardOptions);
  }
  const inputPaths = [opts.originalPath, opts.airPath]
    .filter((p) => typeof p === 'string' && p.trim() !== '')
    .map((p) => path.resolve(p).toLowerCase());
  for (const target of targets) {
    if (inputPaths.includes(path.resolve(target).toLowerCase())) {
      throw new Error(`refusing to overwrite input-protected path: ${target} (matches an input screenshot)`);
    }
  }
  return paths;
}

/**
 * Parse compare CLI args. Supports `--flag value` and `--flag=value`;
 * `--mask` is repeatable. Unknown `--*` flags throw (exit-2 class).
 */
export function parseCompareArgs(argv = process.argv.slice(2)) {
  const options = { maskRegions: [] };
  const positional = [];
  const takeValue = (arg, inline) => {
    if (inline !== undefined && inline !== '') return inline;
    const value = argv[parseCompareArgs._i + 1];
    if (value === undefined) throw new Error(`missing value for ${arg}`);
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    parseCompareArgs._i = i;
    const rawArg = String(argv[i]);
    const eqIndex = rawArg.indexOf('=');
    const arg = eqIndex === -1 ? rawArg : rawArg.slice(0, eqIndex);
    const inline = eqIndex === -1 ? undefined : rawArg.slice(eqIndex + 1);
    const consume = () => {
      if (inline !== undefined && inline !== '') return inline;
      i += 1;
      parseCompareArgs._i = i;
      const v = argv[i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    const consumeNumber = () => Number(consume());
    switch (arg) {
      case '--game': options.gameId = consume(); break;
      case '--game-dir': options.gameDir = consume(); break;
      case '--games-root': options.gamesRoot = consume(); break;
      case '--url': options.url = consume(); break;
      case '--chrome': options.chromePath = consume(); break;
      case '--original': options.originalPath = consume(); break;
      case '--air': options.airPath = consume(); break;
      case '--out-dir': options.outDir = consume(); break;
      case '--out': options.reportPath = consume(); break;
      case '--report': options.reportPath = consume(); break;
      case '--html': options.htmlPath = consume(); break;
      case '--original-out': options.originalOutPath = consume(); break;
      case '--air-out': options.airOutPath = consume(); break;
      case '--diff-out': options.diffOutPath = consume(); break;
      case '--width': options.width = consumeNumber(); break;
      case '--height': options.height = consumeNumber(); break;
      case '--dpr': options.dpr = consumeNumber(); break;
      case '--tolerance': options.tolerance = consumeNumber(); break;
      case '--tile-size': options.tileSize = consumeNumber(); break;
      case '--top-regions': options.topRegions = consumeNumber(); break;
      case '--timeout-ms': options.timeoutMs = consumeNumber(); break;
      case '--settle-ms': options.settleMs = consumeNumber(); break;
      case '--min-frames': options.minFrames = consumeNumber(); break;
      case '--mask': options.maskRegions.push(consume()); break;
      case '--no-air': options.noAir = true; break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--system-fonts': options.systemFonts = true; break;
      case '--fonts-dir': options.fontsDir = consume(); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(rawArg);
        break;
    }
  }
  delete parseCompareArgs._i;
  if (positional.length > 0) options.positional = positional;
  if (options.maskRegions.length === 0) delete options.maskRegions;
  return options;
}

export function formatCompareHelp() {
  return [
    'Usage: node tools/air-visual-diff/compare.mjs [options]',
    '  --game <id>              Game id (default: brick-breaker)',
    '  --game-dir <dir>         Explicit original game site directory',
    '  --games-root <dir>       Games root for --game resolution (default: <audit>/../games)',
    '  --url <url>              Explicit original page URL (overrides --game serving)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --original <png>         Existing original screenshot (offline mode; pair with --air)',
    '  --air <png>              Existing AIR screenshot (offline mode; pair with --original)',
    '  --no-air                 Capture original only and diff against itself (capture smoke)',
    '  --out-dir <dir>          Output directory inside an out/ directory (default: out/air-visual-diff/<game>; reports/ and non-out paths refused)',
    '  --report/--out <file>    Report JSON path (default: <out-dir>/report.json)',
    '  --html <file>            HTML report path (default: <out-dir>/report.html)',
    '  --original-out <file>    Original screenshot output (default: <out-dir>/original.png)',
    '  --air-out <file>         AIR screenshot output (default: <out-dir>/air.png)',
    '  --diff-out <file>        Diff overlay output (default: <out-dir>/diff.png)',
    '  --width <px>             Viewport width (default: 1000)',
    '  --height <px>            Viewport height (default: 900)',
    '  --dpr <n>                Device pixel ratio (default: 1)',
    '  --tolerance <n>          Per-channel tolerance in [0, 255] (default: 0)',
    '  --tile-size <px>         Hotspot tile size (default: 128)',
    '  --top-regions <n>        Number of top diff regions kept (default: 8)',
    '  --mask <x,y,w,h>         Masked region (repeatable; masked pixels excluded from diff counts)',
    '  --timeout-ms <ms>        Capture budget (default: 30000)',
    '  --settle-ms <ms>         Post-load settle wait for the original capture (default: 1500)',
    '  --min-frames <n>         AIR sample minimum frames (default: 3)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team lock/slot guard (testing only)',
    '  --system-fonts           Serve local system fonts for the AIR sample (font-metric parity)',
    '  --fonts-dir <dir>        System fonts directory for --system-fonts',
    'Exit codes: 0 = comparison completed, 1 = FAIL (fail-closed), 2 = usage/config refusal (nothing written).',
  ].join('\n');
}

function readInputPng(filePath, label) {
  let bytes;
  try {
    bytes = fs.readFileSync(filePath);
  } catch (err) {
    throw new Error(`${label} input unreadable: ${err && err.message ? err.message : String(err)}`);
  }
  return new Uint8Array(bytes);
}

function writeFileGuarded(filePath, data) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  fs.writeFileSync(filePath, data);
}

/**
 * Full compare orchestration. Returns
 * `{ report, html, exitCode, outPaths, originalBytes, airBytes, overlayBytes }`.
 * Throws only on usage/config refusal (exit-2 class: unknown args aside —
 * refused output paths, missing/unreadable offline inputs, invalid gameId,
 * invalid mask/tolerance), before anything is written. Capture or diff
 * failures fail closed into the report (`pass=false`, `reasons`) with
 * exitCode 1 and the report/HTML still written whenever paths are allowed.
 *
 * `deps.captureOriginalFn` / `deps.captureAirFn` / `deps.runSampleFn` are
 * injectable for hermetic tests (fake CDP/PNG fixtures; no Chrome launched).
 */
export async function runVisualDiffCompare(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const width = positiveInt(opts.width, DEFAULT_VIEWPORT.width);
  const height = positiveInt(opts.height, DEFAULT_VIEWPORT.height);
  const dpr = positiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr);
  const tolerance = opts.tolerance === undefined || opts.tolerance === null ? 0 : Number(opts.tolerance);
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255) {
    throw new RangeError(`tolerance must be a finite number in [0, 255], got ${opts.tolerance}`);
  }
  const tileSize = positiveInt(opts.tileSize, DEFAULT_TILE_SIZE);
  const topRegions = Number.isInteger(opts.topRegions) && opts.topRegions >= 0 ? opts.topRegions : DEFAULT_TOP_REGIONS;
  const maskRegions = parseMaskRegions(opts.maskRegions);

  const outPaths = resolveCompareOutputPaths({ ...opts, gameId });
  assertComparePathsAllowed({ ...opts, gameId }, outPaths);

  const offline = Boolean(opts.originalPath && opts.airPath);
  if ((opts.originalPath && !opts.airPath) || (!opts.originalPath && opts.airPath)) {
    throw new Error('--original and --air must be given together (offline mode) or both omitted (capture mode)');
  }

  const reasons = [];
  let originalBytes = null;
  let airBytes = null;
  let originalImage = null;
  let airImage = null;
  let captureMeta = null;
  let airMeta = null;

  const readOffline = (label) => {
    // Offline inputs are read (never written) — existence checked here, before
    // any output write, so a bad input stays in the exit-2 refusal class.
    const filePath = label === 'original' ? opts.originalPath : opts.airPath;
    return readInputPng(filePath, label);
  };

  if (offline) {
    originalBytes = readOffline('original');
    airBytes = readOffline('air');
    captureMeta = { mode: 'offline', originalPath: path.resolve(opts.originalPath), airPath: path.resolve(opts.airPath) };
  } else if (opts.noAir === true) {
    const captureOriginalFn = deps.captureOriginalFn || captureOriginalScreenshot;
    const captured = await captureOriginalFn({
      gameId,
      gameDir: opts.gameDir,
      gamesRoot: opts.gamesRoot,
      url: opts.url,
      chromePath: opts.chromePath,
      width,
      height,
      dpr,
      timeoutMs: opts.timeoutMs,
      settleMs: opts.settleMs,
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      env: opts.env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
    }, deps);
    if (captured && captured.screenshotBytes && captured.screenshotBytes.byteLength > 0) {
      originalBytes = captured.screenshotBytes;
    } else {
      reasons.push(`original capture failed: ${captured && captured.error ? captured.error : 'no screenshot (fail-closed)'}`);
    }
    airBytes = originalBytes;
    captureMeta = {
      mode: 'capture-original-only',
      url: captured ? captured.url : null,
      entryFile: captured ? captured.entryFile : null,
      chromeVersion: captured ? captured.chromeVersion : null,
    };
  } else {
    const captureOriginalFn = deps.captureOriginalFn || captureOriginalScreenshot;
    const captured = await captureOriginalFn({
      gameId,
      gameDir: opts.gameDir,
      gamesRoot: opts.gamesRoot,
      url: opts.url,
      chromePath: opts.chromePath,
      width,
      height,
      dpr,
      timeoutMs: opts.timeoutMs,
      settleMs: opts.settleMs,
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      env: opts.env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
    }, deps);
    if (captured && captured.screenshotBytes && captured.screenshotBytes.byteLength > 0) {
      originalBytes = captured.screenshotBytes;
    } else {
      reasons.push(`original capture failed: ${captured && captured.error ? captured.error : 'no screenshot (fail-closed)'}`);
    }
    captureMeta = {
      mode: 'capture',
      url: captured ? captured.url : null,
      entryFile: captured ? captured.entryFile : null,
      chromeVersion: captured ? captured.chromeVersion : null,
    };

    const captureAirFn = deps.captureAirFn || captureAirSampleScreenshot;
    const airCaptured = await captureAirFn({
      gameId,
      gameDir: opts.gameDir,
      gamesRoot: opts.gamesRoot,
      chromePath: opts.chromePath,
      width,
      height,
      dpr,
      timeoutMs: opts.timeoutMs,
      minFrames: opts.minFrames,
      scriptErrors: opts.scriptErrors,
      systemFonts: opts.systemFonts === true,
      fontsDir: opts.fontsDir,
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      env: opts.env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
      reportPath: outPaths.airRunnerReportPath || undefined,
      screenshotPath: outPaths.airOutPath,
    }, deps);
    if (airCaptured && airCaptured.screenshotBytes && airCaptured.screenshotBytes.byteLength > 0) {
      airBytes = airCaptured.screenshotBytes;
    } else {
      reasons.push(`air sample failed: ${airCaptured && airCaptured.error ? airCaptured.error : 'no screenshot (fail-closed)'}`);
    }
    airMeta = {
      mode: 'air-sample-runner',
      exitCode: airCaptured ? airCaptured.exitCode : 1,
      reportPath: airCaptured ? airCaptured.reportPath : null,
      screenshotPath: airCaptured ? airCaptured.screenshotPath : null,
      samplePass: airCaptured && airCaptured.report ? airCaptured.report.pass === true : null,
    };
  }

  let diff = null;
  let overlayBytes = null;
  if (originalBytes && airBytes) {
    try {
      originalImage = normalizeImageInput(originalBytes, 'original');
      airImage = normalizeImageInput(airBytes, 'air');
      diff = computeVisualDiff(originalImage, airImage, { tolerance, tileSize, topRegions, maskRegions });
    } catch (err) {
      reasons.push(`visual diff failed: ${err && err.message ? err.message : String(err)}`);
      diff = null;
    }
  } else {
    reasons.push('missing screenshot(s) for diff (fail-closed)');
  }

  if (diff && originalImage && airImage) {
    try {
      const overlay = buildDiffOverlayImage(originalImage, airImage, { tolerance, maskRegions });
      overlayBytes = encodeImagePng(overlay);
    } catch (err) {
      reasons.push(`diff overlay build failed: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const report = buildVisualDiffReport({
    original: originalImage,
    air: airImage,
    originalBytes,
    airBytes,
    diff,
    meta: {
      gameId,
      label: opts.label || null,
      notes: opts.notes || null,
      viewport: { width, height, dpr },
      capture: { original: captureMeta, air: airMeta },
    },
  });
  // Fold compare-level failure reasons into the report (fail-closed).
  for (const reason of reasons) {
    if (!report.reasons.includes(reason)) report.reasons.push(reason);
  }
  report.pass = report.reasons.length === 0;
  report.ok = report.pass;

  const html = buildVisualDiffHtmlReport({
    original: originalImage,
    air: airImage,
    originalBytes,
    airBytes,
    overlayBytes,
    diff,
    meta: {
      gameId,
      viewport: { width, height, dpr },
      capture: { original: captureMeta, air: airMeta },
    },
  });

  // Write outputs only after every path was guard-checked above. Screenshots
  // are written when present; report JSON/HTML are always written so a
  // fail-closed run still leaves evidence behind (never under reports/).
  if (originalBytes && originalBytes.byteLength > 0) writeFileGuarded(outPaths.originalOutPath, originalBytes);
  if (airBytes && airBytes.byteLength > 0 && !offline) writeFileGuarded(outPaths.airOutPath, airBytes);
  if (overlayBytes && overlayBytes.byteLength > 0) writeFileGuarded(outPaths.diffOutPath, overlayBytes);
  writeFileGuarded(outPaths.reportPath, stableStringify(report) + '\n');
  writeFileGuarded(outPaths.htmlPath, html);

  return {
    report,
    html,
    exitCode: report.pass ? 0 : 1,
    outPaths,
    originalBytes,
    airBytes,
    overlayBytes,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseCompareArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatCompareHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatCompareHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runVisualDiffCompare(options);
      console.log(stableStringify({
        pass: result.report.pass,
        ok: result.report.ok,
        exitCode: result.exitCode,
        schema: result.report.schema,
        gameId: result.report.gameId,
        viewport: result.report.viewport,
        summary: result.report.summary,
        topRegions: result.report.topRegions.slice(0, 3),
        reasons: result.report.reasons.slice(0, 10),
        reportPath: result.outPaths.reportPath,
        htmlPath: result.outPaths.htmlPath,
        originalPath: result.outPaths.originalOutPath,
        airPath: result.outPaths.airOutPath,
        diffPath: result.outPaths.diffOutPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (/refusing to write|refusing to overwrite|gameId must|unknown argument|missing value|must be given together|input unreadable|tolerance must|mask region/.test(message)) {
        console.error(message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : message);
      process.exit(1);
    }
  })();
}
