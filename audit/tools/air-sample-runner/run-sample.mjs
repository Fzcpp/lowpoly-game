/**
 * Air sample runner — real original-game page boot in headless Chrome (M553).
 *
 * Serves a sample game site (default `games/brick-breaker/site` via `--game` /
 * `--game-dir`) plus the audit `src/` + `crates/` ESM trees with `serve-sample.mjs`, launches
 * local Chrome headless with an isolated temporary `--user-data-dir` under OS Temp, attaches
 * over Chrome DevTools Protocol using Node built-ins only (global `WebSocket` + `fetch`, no
 * Playwright, no third-party dependencies), navigates to the generated runner page, evaluates
 * until `window.__airSample.ready` is set, then collects:
 *   - `window.__airSample` (ready / error / diagnostics / zeroDom / frameCount / mode)
 *   - live page DOM probe (`window.__airSampleProbe()`)
 *   - CDP `Runtime.consoleAPICalled` errors + `Runtime.exceptionThrown` page errors
 *   - `Page.captureScreenshot` PNG bytes
 * Pure helpers (Chrome resolution, CDP client, slot guard, child termination, profile cleanup)
 * are reused by import from `tools/air-demo/run-headless.mjs`; that module is never edited.
 *
 * The report is written only under `out/` (default `<repo>/out/air-sample-runner/<game>/report.json`,
 * or `--out <path>`); `reports/` is refused fail-closed (case-insensitive, including alias
 * parameters). Exit codes: 0 = sample ready with zero-DOM evidence clean, 1 = any failure.
 * Exit code 2 = usage/config refusal (unknown arguments, refused output path).
 *
 * This task ships pure-Node tests with fake CDP/server/page doubles only; launching Chrome is
 * exercised by later M-R1 runs, not here.
 *
 * Usage:
 *   node tools/air-sample-runner/run-sample.mjs [--game <id>] [--game-dir <dir>]
 *     [--chrome <path>] [--out <report.json>] [--screenshot <shot.png>]
 *     [--timeout-ms <ms>] [--width W --height H] [--dpr N] [--min-frames N]
 *     [--keep-profile] [--ignore-browser-locks]
 *
 * Environment:
 *   CHROME   path to Chrome executable (fallback when --chrome omitted)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSampleServer, validateGameId, AUDIT_ROOT } from './serve-sample.mjs';
import {
  resolveChromePath,
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
  acquireBrowserSlot,
  terminateChromeChild,
  removeDirWithRetry,
} from '../air-demo/run-headless.mjs';
import { spawn } from 'node:child_process';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const SAMPLE_REPORT_SCHEMA = 'air-sample-runner/1';
export const DEFAULT_RUNNER_TIMEOUT_MS = 30000;
export const DEFAULT_CDP_CALL_TIMEOUT_MS = 10000;
export const DEFAULT_RUNNER_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
export const DEFAULT_MIN_FRAMES = 3;

const RUNNER_TEMP_PREFIX = 'air-sample-runner-';

function isObjectLike(v) {
  return v !== null && typeof v === 'object';
}

function stableSortObject(value) {
  if (Array.isArray(value)) return value.map(stableSortObject);
  if (isObjectLike(value) && !Array.isArray(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = stableSortObject(value[key]);
    return out;
  }
  return value;
}

export function stableStringify(value) {
  return JSON.stringify(stableSortObject(value), null, 2);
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
 * Default `out/` root for sample reports: `<audit>/out/air-sample-runner`. Anchored at this
 * module's audit root (not cwd) so relative `--game brick-breaker` invocations from any
 * directory still write beside the audit tree and never under `reports/`.
 */
export function defaultOutDirForGame(gameDir, options = {}) {
  const root = options.outRoot
    ? path.resolve(String(options.outRoot))
    : path.resolve(AUDIT_ROOT, 'out', 'air-sample-runner');
  return root;
}

/**
 * Guard: reports must never be written under any `reports/` tree, and must never overwrite the
 * game site / audit source inputs. Windows case-insensitive comparison; `reports` is matched
 * as a whole path segment (also `report`, `report.json` basenames are refused). All alias
 * parameters (`--out`, `--screenshot`, positional) flow through this single check.
 */
export function assertReportPathAllowed(reportPath, options = {}) {
  if (typeof reportPath !== 'string' || reportPath.trim() === '') {
    throw new TypeError('report path is required');
  }
  const resolved = path.resolve(reportPath);
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  const lowered = segments.map((s) => s.toLowerCase());
  // Only directory segments count: a file literally named report.json under out/ is the
  // default output shape and must not trip the reports/ guard.
  const dirSegments = lowered.slice(0, -1);
  for (const segment of dirSegments) {
    if (segment === 'reports') {
      throw new Error(`refusing to write sample report under reports/: ${resolved}`);
    }
  }
  const basename = lowered[lowered.length - 1] || '';
  if (basename === 'reports') {
    throw new Error(`refusing to write sample report under reports/: ${resolved}`);
  }
  const protectedDirs = Array.isArray(options.protectedDirs) ? options.protectedDirs : [];
  for (const dir of protectedDirs) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const protectedResolved = path.resolve(dir);
    if (isPathInsideCaseInsensitive(protectedResolved, resolved)) {
      throw new Error(`refusing to overwrite input-protected path: ${resolved} (under ${protectedResolved})`);
    }
    if (path.resolve(resolved) === protectedResolved) {
      throw new Error(`refusing to overwrite input-protected path: ${resolved}`);
    }
  }
  return resolved;
}

function isPathInsideCaseInsensitive(baseDir, candidatePath) {
  const base = path.resolve(baseDir).toLowerCase();
  const candidate = path.resolve(candidatePath).toLowerCase();
  if (candidate === base) return false;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return candidate.startsWith(prefix);
}

export function parseSampleArgs(argv = process.argv.slice(2)) {
  const options = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`missing value for ${arg}`);
      return v;
    };
    switch (arg) {
      case '--game': options.gameId = next(); break;
      case '--game-dir': options.gameDir = next(); break;
      case '--games-root': options.gamesRoot = next(); break;
      case '--chrome': options.chromePath = next(); break;
      case '--out': options.reportPath = next(); break;
      case '--screenshot': options.screenshotPath = next(); break;
      case '--timeout-ms': options.timeoutMs = Number(next()); break;
      case '--width': options.width = Number(next()); break;
      case '--height': options.height = Number(next()); break;
      case '--dpr': options.dpr = Number(next()); break;
      case '--min-frames': options.minFrames = Number(next()); break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (typeof arg === 'string' && arg.startsWith('--')) throw new Error(`unknown argument: ${arg}`);
        positional.push(arg);
        break;
    }
  }
  if (positional.length > 0) options.positional = positional;
  return options;
}

export function formatSampleHelp() {
  return [
    'Usage: node tools/air-sample-runner/run-sample.mjs [options]',
    '  --game <id>              Sample game id served from games/<id>/site (default: brick-breaker)',
    '  --game-dir <dir>         Explicit sample game site directory (overrides --game resolution)',
    '  --games-root <dir>       Games root for --game resolution (default: <audit>/../games)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --out <file.json>        Report JSON path (default: out/air-sample-runner/<game>/report.json; reports/ refused)',
    '  --screenshot <file.png>  Screenshot PNG path (default: alongside report as screenshot.png)',
    '  --timeout-ms <ms>        Overall boot/ready wait budget (default: 30000)',
    '  --width <px>             Runner viewport width (default: 1000)',
    '  --height <px>            Runner viewport height (default: 900)',
    '  --dpr <n>                Runner device pixel ratio (default: 1)',
    '  --min-frames <n>         Rendered frames required for ready (default: 3)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team lock/slot guard (testing only)',
    'Exit codes: 0 = sample ready, 1 = FAIL (fail-closed), 2 = usage/config refusal.',
  ].join('\n');
}

/**
 * Resolve output paths for a run. Defaults live under `<audit>/out/air-sample-runner/<game>/`
 * (never `reports/`). Positional first argument is accepted as an `--out` alias.
 */
export function resolveSampleOutputPaths(options = {}, deps = {}) {
  const gameId = options.gameId || 'brick-breaker';
  validateGameId(gameId);
  const defaultOutDir = options.outDir || path.join(defaultOutDirForGame(options.gameDir || gameId, options), gameId);
  const aliasOut = Array.isArray(options.positional) && options.positional.length > 0 && !options.reportPath
    ? options.positional[0]
    : null;
  const reportPath = options.reportPath || aliasOut || path.join(defaultOutDir, 'report.json');
  const screenshotPath = options.screenshotPath || path.join(path.dirname(path.resolve(reportPath)), 'screenshot.png');
  return {
    reportPath: path.resolve(reportPath),
    screenshotPath: path.resolve(screenshotPath),
    outDir: path.dirname(path.resolve(reportPath)),
  };
}

function normalizeConsoleMessage(params) {
  const p = isObjectLike(params) ? params : {};
  const args = Array.isArray(p.args) ? p.args : [];
  const text = args
    .map((a) => (a && a.value !== undefined ? String(a.value) : (a && a.description ? String(a.description) : '')))
    .join(' ');
  return { type: typeof p.type === 'string' ? p.type : 'log', text };
}

function normalizePageError(params) {
  const p = isObjectLike(params) ? params : {};
  const details = isObjectLike(p.exceptionDetails) ? p.exceptionDetails : {};
  const description = details.exception && typeof details.exception.description === 'string'
    ? details.exception.description
    : (typeof details.text === 'string' ? details.text : 'uncaught exception');
  return {
    text: description,
    url: typeof details.url === 'string' ? details.url : null,
    lineNumber: typeof details.lineNumber === 'number' ? details.lineNumber : null,
    columnNumber: typeof details.columnNumber === 'number' ? details.columnNumber : null,
  };
}

/**
 * Reduce raw CDP console/pageerror events into the report's console evidence block.
 * Only `error`-typed console messages count as failures; page errors always count.
 */
export function shapeConsoleEvidence({ consoleMessages = [], pageErrors = [] } = {}) {
  const messages = Array.isArray(consoleMessages) ? consoleMessages : [];
  const errors = messages
    .filter((m) => m && (m.type === 'error' || m.level === 'error'))
    .map((m) => (typeof m.text === 'string' ? m.text : String(m.text ?? '')));
  const pageList = (Array.isArray(pageErrors) ? pageErrors : []).map((e) => (
    typeof e === 'string' ? { text: e } : { text: e && e.text ? String(e.text) : String(e) }
  ));
  return {
    consoleErrorCount: errors.length,
    pageErrorCount: pageList.length,
    consoleErrors: errors,
    pageErrors: pageList,
    pass: errors.length === 0 && pageList.length === 0,
  };
}

/**
 * Shape the zero-DOM evidence from the in-page probe. Pass requires: exactly one visible
 * canvas (the AIR screen canvas), zero visible non-canvas elements, and the boot's own
 * `zeroDom` summary (when present) agreeing.
 */
export function shapeZeroDomEvidence(probe, sampleZeroDom) {
  const reasons = [];
  if (!isObjectLike(probe)) {
    return { pass: false, reasons: ['page DOM probe missing (fail-closed)'], probe: null };
  }
  if (probe.canvasCount !== 1) reasons.push(`canvasCount must be 1, got ${probe.canvasCount}`);
  if (probe.visibleCanvasCount !== 1) reasons.push(`visibleCanvasCount must be 1, got ${probe.visibleCanvasCount}`);
  if (probe.canvasId !== 'air-canvas') reasons.push(`canvasId must be "air-canvas", got ${JSON.stringify(probe.canvasId)}`);
  if (probe.canvasVisible !== true) reasons.push('screen canvas must be visible');
  if (probe.visibleNonCanvasCount !== 0) reasons.push(`visibleNonCanvasCount must be 0, got ${probe.visibleNonCanvasCount}`);
  if (Array.isArray(probe.visibleNonCanvas) && probe.visibleNonCanvas.length > 0) {
    reasons.push(`visible non-canvas elements present: ${probe.visibleNonCanvas.slice(0, 8).join(', ')}`);
  }
  if (isObjectLike(sampleZeroDom) && typeof sampleZeroDom.pass === 'boolean' && sampleZeroDom.pass !== true) {
    reasons.push('boot zeroDom summary reported pass=false');
  }
  return {
    pass: reasons.length === 0,
    reasons,
    probe: {
      canvasCount: probe.canvasCount ?? null,
      visibleCanvasCount: probe.visibleCanvasCount ?? null,
      canvasId: probe.canvasId ?? null,
      canvasVisible: probe.canvasVisible ?? null,
      visibleNonCanvasCount: probe.visibleNonCanvasCount ?? null,
      visibleNonCanvas: Array.isArray(probe.visibleNonCanvas) ? probe.visibleNonCanvas.slice() : [],
    },
  };
}

/**
 * Shape the boot diagnostics summary (frames / mode / scripts / errors) for the report.
 * Never fabricates numbers: missing fields stay `null` and unready fails closed upstream.
 */
export function shapeDiagnosticsSummary(sample) {
  const s = isObjectLike(sample) ? sample : {};
  const diag = isObjectLike(s.diagnostics) ? s.diagnostics : null;
  const frames = diag && isObjectLike(diag.frames) ? diag.frames : null;
  const scripts = diag && isObjectLike(diag.scripts) ? diag.scripts : null;
  const frameCount = typeof s.frameCount === 'number' && Number.isFinite(s.frameCount)
    ? s.frameCount
    : (frames && typeof frames.renderedFrames === 'number' ? frames.renderedFrames : null);
  return {
    present: diag !== null,
    version: diag && typeof diag.version === 'string' ? diag.version : null,
    state: diag && typeof diag.state === 'string' ? diag.state : null,
    mode: typeof s.mode === 'string' ? s.mode : (diag && typeof diag.mode === 'string' ? diag.mode : null),
    frameCount,
    renderedFrames: frames && typeof frames.renderedFrames === 'number' ? frames.renderedFrames : null,
    renderCalls: frames && typeof frames.renderCalls === 'number' ? frames.renderCalls : null,
    uploadedFrames: frames && typeof frames.uploadedFrames === 'number' ? frames.uploadedFrames : null,
    presentedFrames: frames && typeof frames.presentedFrames === 'number' ? frames.presentedFrames : null,
    scripts: scripts
      ? {
        executed: typeof scripts.executed === 'number' ? scripts.executed : null,
        failed: typeof scripts.failed === 'number' ? scripts.failed : null,
        skipped: typeof scripts.skipped === 'number' ? scripts.skipped : null,
      }
      : null,
    errorCount: diag && Array.isArray(diag.errors) ? diag.errors.length : null,
    baseUrl: diag && typeof diag.baseUrl === 'string' ? diag.baseUrl : (typeof s.baseUrl === 'string' ? s.baseUrl : null),
    viewport: diag && isObjectLike(diag.viewport) ? diag.viewport : null,
  };
}

/**
 * Build the deterministic sample report from captured evidence. Pure: no timestamps, no random
 * values. `captured`: `{ gameId, baseUrl, sample, probe, consoleMessages, pageErrors,
 * screenshotBytes, chromePath, chromeVersion, timedOut, runnerError }`.
 */
export function buildSampleReport(captured = {}, options = {}) {
  const cap = isObjectLike(captured) ? captured : {};
  const reasons = [];
  const failures = [];

  const gameId = typeof cap.gameId === 'string' && cap.gameId ? cap.gameId : null;
  if (!gameId) {
    reasons.push('gameId missing (fail-closed)');
    failures.push('game-id');
  }

  const sample = isObjectLike(cap.sample) ? cap.sample : null;
  if (!sample) {
    reasons.push('window.__airSample missing (fail-closed)');
    failures.push('sample');
  } else if (sample.ready !== true) {
    const errText = sample.error && sample.error.message ? sample.error.message : 'not ready';
    reasons.push(`sample not ready: ${errText}`);
    failures.push('sample-ready');
  }
  if (cap.timedOut === true) {
    reasons.push('runner timed out waiting for window.__airSample.ready (fail-closed)');
    failures.push('timeout');
  }
  if (typeof cap.runnerError === 'string' && cap.runnerError.length > 0) {
    reasons.push(`runner exception: ${cap.runnerError.slice(0, 300)}`);
    failures.push('runner-exception');
  }

  const diagnostics = shapeDiagnosticsSummary(sample);
  const frameCount = diagnostics.frameCount;
  const minFrames = positiveInt(options.minFrames, DEFAULT_MIN_FRAMES);
  if (sample && sample.ready === true) {
    if (typeof frameCount !== 'number' || !Number.isFinite(frameCount)) {
      reasons.push('diagnostics.frameCount missing (fail-closed)');
      failures.push('frame-count');
    } else if (frameCount < minFrames) {
      reasons.push(`frameCount ${frameCount} below minimum ${minFrames}`);
      failures.push('frame-count');
    }
  }

  const zeroDom = shapeZeroDomEvidence(cap.probe, sample ? sample.zeroDom : null);
  if (!zeroDom.pass) {
    reasons.push(...zeroDom.reasons.map((r) => `zero-dom: ${r}`));
    failures.push('zero-dom');
  }

  const consoleEvidence = shapeConsoleEvidence({
    consoleMessages: cap.consoleMessages,
    pageErrors: cap.pageErrors,
  });
  if (!consoleEvidence.pass) {
    if (consoleEvidence.consoleErrorCount > 0) reasons.push(`console errors reported: ${consoleEvidence.consoleErrorCount}`);
    if (consoleEvidence.pageErrorCount > 0) reasons.push(`uncaught page errors reported: ${consoleEvidence.pageErrorCount}`);
    for (const e of consoleEvidence.pageErrors.slice(0, 5)) reasons.push(`page-error: ${e.text.slice(0, 240)}`);
    failures.push('console');
  }

  const screenshotBytes = cap.screenshotBytes instanceof Uint8Array ? cap.screenshotBytes : null;
  const screenshot = screenshotBytes && screenshotBytes.byteLength > 0
    ? { present: true, byteLength: screenshotBytes.byteLength }
    : { present: false, byteLength: 0 };
  if (!screenshot.present) {
    reasons.push('screenshot missing or empty (fail-closed)');
    failures.push('screenshot');
  }

  const pass = reasons.length === 0 && failures.length === 0;
  return {
    schema: SAMPLE_REPORT_SCHEMA,
    pass,
    ok: pass,
    gameId,
    baseUrl: typeof cap.baseUrl === 'string' ? cap.baseUrl : null,
    windowValid: false,
    perfClaim: false,
    evidenceLayers: ['L1-local-headless-chrome-functional', 'non-perf-window', 'windowValid=false'],
    chromePath: typeof cap.chromePath === 'string' ? cap.chromePath : null,
    chromeVersion: typeof cap.chromeVersion === 'string' ? cap.chromeVersion : null,
    diagnostics,
    sampleError: sample && isObjectLike(sample.error)
      ? { name: sample.error.name ?? null, code: sample.error.code ?? null, message: sample.error.message ?? null }
      : null,
    zeroDom: {
      pass: zeroDom.pass,
      probe: zeroDom.probe,
      reasons: zeroDom.reasons,
    },
    console: consoleEvidence,
    screenshot,
    timedOut: cap.timedOut === true,
    failedChecks: [...new Set(failures)],
    reasons,
  };
}

async function fetchJson(fetchFn, url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Capture evidence from a real Chrome via CDP. All child handles (CDP socket, Chrome process,
 * temp profile) are cleaned up in `finally`; failures throw with an attached `partial` snapshot
 * so the caller still writes a fail-closed report from whatever evidence exists.
 * `deps` supports injected `spawn`, `fetch`, `cdpFactory`, `sleep` for pure tests.
 */
export async function captureSampleInChrome(options, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const fetchFn = deps.fetch || fetch;
  const cdpFactory = deps.cdpFactory || createCdpClient;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const tmpRoot = options.tempRoot || os.tmpdir();
  const ownsUserDataDir = !options.userDataDir;
  const userDataDir = options.userDataDir || fs.mkdtempSync(path.join(tmpRoot, RUNNER_TEMP_PREFIX));
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_RUNNER_TIMEOUT_MS);
  const width = positiveInt(options.width, DEFAULT_RUNNER_VIEWPORT.width);
  const height = positiveInt(options.height, DEFAULT_RUNNER_VIEWPORT.height);

  const chromeArgs = buildChromeArgs({
    userDataDir,
    width,
    height,
    url: 'about:blank',
    extraArgs: options.extraChromeArgs,
  });

  let child = null;
  let stderrText = '';
  let exited = false;
  let spawnError = null;
  let exitPromise = new Promise(() => {});
  let cdp = null;
  const partial = {
    sample: null,
    probe: null,
    screenshotBytes: null,
    consoleMessages: [],
    pageErrors: [],
    chromeVersion: null,
    timedOut: false,
  };

  try {
    child = spawnFn(options.chromePath, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    exitPromise = new Promise((resolve) => {
      const settle = (code, signal) => {
        if (exited) return;
        exited = true;
        resolve({ code: code !== undefined && code !== null ? code : (spawnError ? -1 : null), signal: signal || null });
      };
      child.once('error', (err) => {
        if (!spawnError) spawnError = err;
        settle(typeof child.exitCode === 'number' ? child.exitCode : null, null);
      });
      child.once('exit', (code, signal) => settle(code, signal));
      child.once('close', (code, signal) => settle(code, signal));
    });
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (d) => { stderrText = (stderrText + d.toString()).slice(-131072); });
    }
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', () => {});
    }

    const wsDeadline = Date.now() + Math.min(timeoutMs, 15000);
    let wsUrl = null;
    while (!wsUrl && Date.now() < wsDeadline) {
      if (spawnError) {
        const spawnErr = new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
        spawnErr.code = spawnError.code || 'CHROME_SPAWN_ERROR';
        spawnErr.partial = { ...partial, stderrTail: stderrText.slice(-400) };
        throw spawnErr;
      }
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (wsUrl) break;
      const portFile = path.join(userDataDir, 'DevToolsActivePort');
      try {
        const content = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
        if (content.length >= 2 && content[0] && content[1]) {
          wsUrl = `ws://127.0.0.1:${content[0]}${content[1]}`;
          break;
        }
      } catch {
        // File not written yet.
      }
      if (exited) {
        throw new Error(`Chrome exited prematurely; stderr: ${stderrText.slice(-600)}`);
      }
      await sleep(50);
    }
    if (spawnError) {
      const spawnErr = new Error(`Chrome spawn failed: ${spawnError.message || String(spawnError)}`);
      spawnErr.code = spawnError.code || 'CHROME_SPAWN_ERROR';
      spawnErr.partial = { ...partial, stderrTail: stderrText.slice(-400) };
      throw spawnErr;
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome DevTools endpoint; stderr: ${stderrText.slice(-600)}`);

    let chromeVersion = null;
    try {
      const versionUrl = new URL('/json/version', wsUrl.replace(/^ws:/, 'http:')).href;
      const verInfo = await fetchJson(fetchFn, versionUrl, 5000);
      chromeVersion = verInfo && verInfo.Browser ? String(verInfo.Browser) : null;
      partial.chromeVersion = chromeVersion;
    } catch {
      // Version metadata optional; the WebSocket URL is enough.
    }

    cdp = cdpFactory(wsUrl, { callTimeoutMs: DEFAULT_CDP_CALL_TIMEOUT_MS, WebSocket: deps.WebSocket });
    await cdp.connect();

    const targets = await cdp.send('Target.getTargets');
    const pageTarget = (targets.targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found in Chrome');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    const consoleMessages = partial.consoleMessages;
    const pageErrors = partial.pageErrors;
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const msg = normalizeConsoleMessage(p);
      if (msg.type === 'error') consoleMessages.push(msg);
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      pageErrors.push(normalizePageError(p));
    });
    cdp.on('Log.entryAdded', (p) => {
      const entry = (p && p.entry) || {};
      if (entry.level === 'error') {
        consoleMessages.push({ type: 'error', text: entry.text || 'log error' });
      }
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);

    await cdp.send('Page.navigate', { url: options.url }, sessionId);

    // Poll window.__airSample until ready, error, or deadline.
    const bootDeadline = Date.now() + timeoutMs;
    let sample = null;
    let timedOut = false;
    const pollExpression = [
      'JSON.stringify((() => {',
      '  const s = window.__airSample || null;',
      '  if (!s) return { present: false };',
      '  return {',
      '    present: true,',
      '    ready: s.ready === true,',
      '    error: s.error || null,',
      '    diagnostics: s.diagnostics || null,',
      '    zeroDom: s.zeroDom || null,',
      '    frameCount: typeof s.frameCount === "number" ? s.frameCount : null,',
      '    mode: typeof s.mode === "string" ? s.mode : null,',
      '    baseUrl: typeof s.baseUrl === "string" ? s.baseUrl : null',
      '  };',
      '})())',
    ].join('\n');
    while (Date.now() < bootDeadline) {
      const evalRes = await cdp.send('Runtime.evaluate', { expression: pollExpression, returnByValue: true }, sessionId);
      const rawVal = evalRes && evalRes.result ? evalRes.result.value : null;
      if (typeof rawVal === 'string' && rawVal.length > 0) {
        try {
          const parsed = JSON.parse(rawVal);
          if (parsed && parsed.present === true) {
            sample = {
              ready: parsed.ready === true,
              error: parsed.error || null,
              diagnostics: parsed.diagnostics || null,
              zeroDom: parsed.zeroDom || null,
              frameCount: typeof parsed.frameCount === 'number' ? parsed.frameCount : null,
              mode: typeof parsed.mode === 'string' ? parsed.mode : null,
              baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : null,
            };
            partial.sample = sample;
            if (sample.ready) break;
            if (sample.error) break;
          }
        } catch {
          // Retry next poll.
        }
      }
      await sleep(100);
    }
    if (!sample || sample.ready !== true) {
      timedOut = !(sample && sample.error);
      partial.timedOut = timedOut;
    }

    // Live page DOM probe (real document) for zero-DOM evidence.
    let probe = null;
    try {
      const probeRes = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify(window.__airSampleProbe ? window.__airSampleProbe() : null)',
        returnByValue: true,
      }, sessionId);
      const rawProbe = probeRes && probeRes.result ? probeRes.result.value : null;
      if (typeof rawProbe === 'string' && rawProbe.length > 0) {
        probe = JSON.parse(rawProbe);
      }
    } catch {
      probe = null;
    }
    partial.probe = probe;

    // Screenshot after a compositor-presented frame.
    let screenshotBytes = null;
    try {
      await cdp.send('Runtime.evaluate', {
        expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      const shotRes = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
      screenshotBytes = shotRes && shotRes.data ? new Uint8Array(Buffer.from(shotRes.data, 'base64')) : null;
    } catch {
      screenshotBytes = null;
    }
    partial.screenshotBytes = screenshotBytes;

    return {
      chromePath: options.chromePath,
      chromeVersion,
      sample,
      probe,
      screenshotBytes,
      consoleMessages,
      pageErrors,
      timedOut,
      stderrTail: stderrText.slice(-400),
    };
  } catch (err) {
    if (err && typeof err === 'object') {
      if (!err.partial) {
        err.partial = { ...partial, stderrTail: stderrText.slice(-400) };
      } else {
        err.partial = {
          sample: partial.sample ?? err.partial.sample ?? null,
          probe: partial.probe ?? err.partial.probe ?? null,
          screenshotBytes: partial.screenshotBytes ?? err.partial.screenshotBytes ?? null,
          consoleMessages: partial.consoleMessages.length ? [...partial.consoleMessages] : (err.partial.consoleMessages || []),
          pageErrors: partial.pageErrors.length ? [...partial.pageErrors] : (err.partial.pageErrors || []),
          chromeVersion: partial.chromeVersion ?? err.partial.chromeVersion ?? null,
          timedOut: partial.timedOut === true || err.partial.timedOut === true,
          stderrTail: err.partial.stderrTail || stderrText.slice(-400),
        };
      }
    }
    throw err;
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    try {
      await terminateChromeChild(child, exitPromise, options.killTimeoutMs ?? 3000, { spawnError, exited });
    } catch { /* ignore */ }
    if (ownsUserDataDir && !options.keepProfile) {
      removeDirWithRetry(userDataDir);
    }
  }
}

function buildRunnerUrl(serverUrl, options) {
  const params = new URLSearchParams();
  if (options.gameId) params.set('game', options.gameId);
  params.set('width', String(positiveInt(options.width, DEFAULT_RUNNER_VIEWPORT.width)));
  params.set('height', String(positiveInt(options.height, DEFAULT_RUNNER_VIEWPORT.height)));
  params.set('dpr', String(positiveNumber(options.dpr, DEFAULT_RUNNER_VIEWPORT.dpr)));
  params.set('min-frames', String(positiveInt(options.minFrames, DEFAULT_MIN_FRAMES)));
  params.set('timeout-ms', String(positiveInt(options.timeoutMs, DEFAULT_RUNNER_TIMEOUT_MS)));
  return `${serverUrl.replace(/\/+$/, '')}/runner?${params.toString()}`;
}

/**
 * Full sample-run orchestration. Returns `{ report, exitCode, reportPath, screenshotPath }`.
 * Always writes the report (fail-closed) except for usage refusals (exit code 2, no write).
 * `deps.captureFn` / `deps.acquireSlotFn` / `deps.startServerFn` allow pure tests to run the
 * whole flow with fakes and no Chrome.
 */
export async function runSample(options = {}, deps = {}) {
  const gameId = validateGameId(options.gameId || 'brick-breaker');
  const outPaths = resolveSampleOutputPaths({ ...options, gameId });
  const protectedDirs = [options.gameDir, options.gamesRoot].filter((d) => typeof d === 'string' && d.length > 0);
  assertReportPathAllowed(outPaths.reportPath, { protectedDirs });
  assertReportPathAllowed(outPaths.screenshotPath, { protectedDirs });

  const writeOutputs = (report, screenshotBytes) => {
    fs.mkdirSync(path.dirname(outPaths.reportPath), { recursive: true });
    fs.writeFileSync(outPaths.reportPath, stableStringify(report) + '\n', 'utf8');
    if (screenshotBytes && screenshotBytes.byteLength > 0) {
      fs.mkdirSync(path.dirname(outPaths.screenshotPath), { recursive: true });
      fs.writeFileSync(outPaths.screenshotPath, screenshotBytes);
    }
  };

  const env = options.env || process.env;
  const chromeResolution = resolveChromePath({
    chromePath: options.chromePath,
    env,
    existsSync: options.existsSync,
    statSync: options.statSync,
  });
  if (!chromeResolution.ok && !deps.captureFn) {
    const report = buildSampleReport({
      gameId,
      chromePath: null,
      sample: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [],
      runnerError: `chrome-path-fail-closed: ${chromeResolution.reason}`,
    }, options);
    report.chromePathCandidate = chromeResolution.path;
    writeOutputs(report, null);
    return { report, exitCode: 1, reportPath: outPaths.reportPath, screenshotPath: outPaths.screenshotPath };
  }

  const acquireSlotFn = deps.acquireBrowserSlot || acquireBrowserSlot;
  const slot = await acquireSlotFn({
    mainRoot: options.mainRoot,
    cwd: options.cwd || process.cwd(),
    ignoreBrowserLocks: options.ignoreBrowserLocks === true,
    maxSlots: options.maxSlots ?? 2,
    slotWaitMs: options.slotWaitMs ?? 0,
    owner: 'air-sample-runner-m553',
  });
  if (!slot.ok) {
    const report = buildSampleReport({
      gameId,
      chromePath: chromeResolution.ok ? chromeResolution.path : (options.chromePath || null),
      sample: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [],
      runnerError: `browser-slot-guard-refused: ${slot.reason}`,
    }, options);
    writeOutputs(report, null);
    return { report, exitCode: 1, reportPath: outPaths.reportPath, screenshotPath: outPaths.screenshotPath, slot };
  }

  let server = null;
  let captured = null;
  let report;
  let screenshotBytesOut = null;
  try {
    const startServerFn = deps.startServerFn || startSampleServer;
    server = await startServerFn({
      gameId,
      gameDir: options.gameDir,
      gamesRoot: options.gamesRoot,
      port: 0,
      host: '127.0.0.1',
    });
    const url = buildRunnerUrl(server.url, { ...options, gameId });

    if (deps.captureFn) {
      captured = await deps.captureFn({ ...options, gameId, chromePath: chromeResolution.ok ? chromeResolution.path : (options.chromePath || null), url, serverUrl: server.url });
    } else {
      captured = await captureSampleInChrome({ ...options, gameId, chromePath: chromeResolution.path, url }, deps);
    }
    if (captured && captured.screenshotBytes) screenshotBytesOut = captured.screenshotBytes;

    report = buildSampleReport({
      gameId,
      baseUrl: server.url,
      chromePath: (captured && captured.chromePath) || chromeResolution.path || null,
      chromeVersion: (captured && captured.chromeVersion) || null,
      sample: (captured && captured.sample) || null,
      probe: (captured && captured.probe) || null,
      screenshotBytes: screenshotBytesOut,
      consoleMessages: (captured && captured.consoleMessages) || [],
      pageErrors: (captured && captured.pageErrors) || [],
      timedOut: captured && captured.timedOut === true,
    }, options);
  } catch (err) {
    const partial = err && typeof err === 'object' && err.partial && typeof err.partial === 'object' ? err.partial : {};
    if (partial.screenshotBytes) screenshotBytesOut = partial.screenshotBytes;
    report = buildSampleReport({
      gameId,
      baseUrl: server ? server.url : null,
      chromePath: chromeResolution.ok ? chromeResolution.path : (options.chromePath || null),
      chromeVersion: typeof partial.chromeVersion === 'string' ? partial.chromeVersion : null,
      sample: partial.sample || null,
      probe: partial.probe || null,
      screenshotBytes: partial.screenshotBytes || null,
      consoleMessages: Array.isArray(partial.consoleMessages) ? partial.consoleMessages : [],
      pageErrors: Array.isArray(partial.pageErrors) ? partial.pageErrors : [],
      timedOut: partial.timedOut === true,
      runnerError: err && err.message ? err.message : String(err),
    }, options);
    if (err && err.code) report.captureErrorCode = String(err.code);
  } finally {
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  }

  writeOutputs(report, screenshotBytesOut);
  return { report, exitCode: report.pass ? 0 : 1, reportPath: outPaths.reportPath, screenshotPath: outPaths.screenshotPath, slot };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseSampleArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatSampleHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatSampleHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runSample(options);
      console.log(stableStringify({
        pass: result.report.pass,
        ok: result.report.ok,
        exitCode: result.exitCode,
        gameId: result.report.gameId,
        diagnostics: result.report.diagnostics,
        zeroDom: { pass: result.report.zeroDom.pass, probe: result.report.zeroDom.probe },
        console: { consoleErrorCount: result.report.console.consoleErrorCount, pageErrorCount: result.report.console.pageErrorCount },
        screenshot: result.report.screenshot,
        failedChecks: result.report.failedChecks,
        reasons: result.report.reasons.slice(0, 10),
        reportPath: result.reportPath,
        screenshotPath: result.screenshotPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      if (err && typeof err.message === 'string' && /refusing to write|refusing to overwrite|gameId must|must match/.test(err.message)) {
        console.error(err.message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
