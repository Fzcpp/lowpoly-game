/**
 * AIR1 static demo headless Chrome smoke gate runner (Node built-ins only).
 *
 * Launches local Chrome headless with an isolated temporary `--user-data-dir` under OS Temp,
 * attaches over Chrome DevTools Protocol using Node's built-in `WebSocket` + `fetch` (no Playwright,
 * no third-party dependencies), loads the demo from `serve.mjs` over HTTP, waits for real rAF frames
 * and `window.__airDemoReady === true`, then captures:
 *   - `Page.captureScreenshot` PNG bytes (and optional `--screenshot <path>` copy, OS Temp default)
 *   - `collectAirBrowserEvidenceInPage` probe (`window.__audit`, canvas count, visible non-canvas, ...)
 *   - hidden evidence JSON from `<html data-air-demo-evidence="...">` (cross-checked with probe)
 *   - CDP `Runtime.consoleAPICalled` / `Runtime.exceptionThrown` / `Log.entryAdded` errors
 *
 * Evaluates air-gate (`assertNoDomUiEvidence`, `checkDiagnosticsSnapshot`,
 * `validateDiagnosticsSnapshot`, `evaluateRenderRunGate`, `runBrowserGate`, PNG decode pixel probes)
 * plus `buildDemoReport`, writes deterministic report JSON (no timestamps), and exits 0 on pass / 1
 * on any failure (fail-closed on missing Chrome, WebSocket/CDP failure, timeout, missing diagnostics).
 *
 * Browser channel discipline:
 *   - Functional deterministic gate (not a perf window; report sets `windowValid=false`, `perfClaim=false`).
 *   - Refuses to start when main-root `.team/air-perf-active` or `.team/chrome.lock` exists (unless
 *     `--ignore-browser-locks` is explicitly passed for hermetic unit tests with a mocked launcher).
 *   - Acquires one `.team/slots/` slot via atomic `wx` create when `.team/slots` exists; releases via
 *     `renameSync` to `released-<name>-<ts>` (never `rm` on `.team`), per audit AGENTS.md §5.
 *
 * Usage / CLI flags:
 *   node audit/tools/air-demo/run-headless.mjs
 *     [--chrome <path>]            (env CHROME; default C:/Program Files/Google/Chrome/Application/chrome.exe)
 *     [--url <demoUrl>]            (default starts local static server on 127.0.0.1:0)
 *     [--out <report.json>]        (default <os.tmpdir()>/air1-static-demo/report.json)
 *     [--screenshot <shot.png>]    (default <os.tmpdir()>/air1-static-demo/screenshot.png)
 *     [--timeout-ms <ms>]          (default 20000 overall boot/frame wait; per-CDP-call timeout 10000)
 *     [--keep-profile]             (keep temp Chrome profile for debugging; cleaned by default)
 *     [--no-font]                  (disable optional font loading -> boxes-only sample)
 *     [--dump-dom]                 (also run a second --dump-dom Chrome pass to cross-check hidden evidence)
 *     [--ignore-browser-locks]     (skip .team lock/slot guard; for tests only)
 *
 * Environment:
 *   CHROME   path to Chrome executable (fallback when --chrome omitted)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startStaticServer } from './serve.mjs';
import { buildDemoReport, stableStringify, extractHiddenEvidenceFromDom } from './eval.mjs';
import { buildBrowserProbeScript } from '../air-gate/browser-gate.mjs';
import { buildExpectedPixelProbes } from '../../demo/air1-static/boot.mjs';

const MODULE_PATH = fileURLToPath(import.meta.url);

export const DEFAULT_CHROME_PATH = process.platform === 'win32'
  ? 'C:/Program Files/Google/Chrome/Application/chrome.exe'
  : (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');

export const DEFAULT_TIMEOUT_MS = 20000;
export const DEFAULT_CDP_CALL_TIMEOUT_MS = 10000;

/**
 * Locate main checkout root from `git rev-parse --path-format=absolute --git-common-dir` so
 * `.team/` lives in the main root, not the Tower worktree. Pure fs/git fallback safe.
 */
export function findMainRepoRoot(startDir = process.cwd()) {
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: startDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (commonDir) return path.dirname(path.resolve(commonDir));
  } catch {
    // Fallback: walk up looking for .git or .team.
  }
  let cur = path.resolve(startDir);
  for (let i = 0; i < 10; i += 1) {
    if (fs.existsSync(path.join(cur, '.team')) || fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir);
}

/**
 * Resolve Chrome executable path. Returns `{ ok, path, source, reason }`.
 * `existsSyncFn` / `statSyncFn` injectable for pure tests.
 */
export function resolveChromePath(options = {}) {
  const env = options.env || process.env;
  const explicit = options.chromePath !== undefined && options.chromePath !== null && options.chromePath !== ''
    ? options.chromePath
    : null;
  const candidate = explicit || (typeof env.CHROME === 'string' && env.CHROME.trim() ? env.CHROME.trim() : DEFAULT_CHROME_PATH);
  const source = explicit ? 'option' : (env.CHROME ? 'env.CHROME' : 'default');
  if (!candidate || typeof candidate !== 'string') {
    return { ok: false, path: null, source, reason: 'Chrome path empty' };
  }
  const exists = options.existsSync || fs.existsSync;
  const stat = options.statSync || fs.statSync;
  try {
    if (!exists(candidate)) {
      return { ok: false, path: candidate, source, reason: `Chrome executable not found at ${candidate}` };
    }
    if (!stat(candidate).isFile()) {
      return { ok: false, path: candidate, source, reason: `Chrome path is not a file: ${candidate}` };
    }
  } catch (err) {
    return { ok: false, path: candidate, source, reason: `Chrome path check failed: ${err && err.message ? err.message : String(err)}` };
  }
  return { ok: true, path: path.resolve(candidate), source, reason: null };
}

/**
 * Build headless Chrome CLI arguments (pure, deterministic given inputs).
 */
export function buildChromeArgs(options = {}) {
  const userDataDir = options.userDataDir || '/tmp/air-demo-profile';
  const width = Number.isInteger(options.width) && options.width > 0 ? options.width : 800;
  const height = Number.isInteger(options.height) && options.height > 0 ? options.height : 600;
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];

  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-webgl',
    '--ignore-gpu-blocklist',
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    '--high-dpi-support=1',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--hide-scrollbars',
    ...extraArgs,
    options.url || 'about:blank',
  ];
  return args;
}

export function parseRunnerArgs(argv = process.argv.slice(2)) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--chrome': options.chromePath = next(); break;
      case '--url': options.url = next(); break;
      case '--out': options.reportPath = next(); break;
      case '--screenshot': options.screenshotPath = next(); break;
      case '--timeout-ms': options.timeoutMs = Number(next()); break;
      case '--keep-profile': options.keepProfile = true; break;
      case '--no-font': options.disableFont = true; break;
      case '--dump-dom': options.dumpDom = true; break;
      case '--ignore-browser-locks': options.ignoreBrowserLocks = true; break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

export function formatRunnerHelp() {
  return [
    'Usage: node audit/tools/air-demo/run-headless.mjs [options]',
    '  --chrome <path>          Chrome executable (default: $CHROME or ' + DEFAULT_CHROME_PATH + ')',
    '  --url <url>              Existing demo URL (default: start embedded static server)',
    '  --out <file.json>        Report JSON output path (default: OS Temp/air1-static-demo/report.json)',
    '  --screenshot <file.png>  Screenshot PNG output path (default: OS Temp/air1-static-demo/screenshot.png)',
    '  --timeout-ms <ms>        Wait budget for frames/readiness (default: 20000)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --no-font                Disable optional text label rendering',
    '  --dump-dom               Also run --dump-dom pass to verify hidden data-air-demo-evidence',
    '  --ignore-browser-locks   Skip .team lock/slot guard (testing only)',
    'Exit codes: 0 = smoke gate PASS, 1 = FAIL (fail-closed).',
  ].join('\n');
}

/**
 * Atomic slot acquisition + rename-release guard (audit AGENTS.md §5.3/§5.4).
 * Never touches `chrome.lock`; refuses if `chrome.lock` or `air-perf-active` exists.
 */
export async function acquireBrowserSlot(options = {}) {
  if (options.ignoreBrowserLocks) {
    return { ok: true, slotPath: null, release: async () => ({ released: false, skipped: true }) };
  }
  const mainRoot = options.mainRoot || findMainRepoRoot(options.cwd || process.cwd());
  const teamDir = path.join(mainRoot, '.team');
  const lockPath = path.join(teamDir, 'chrome.lock');
  const perfFlagPath = path.join(teamDir, 'air-perf-active');
  const slotsDir = path.join(teamDir, 'slots');
  const io = options.io || fs;
  const exists = options.existsSync || (options.io && typeof options.io.existsSync === 'function' ? options.io.existsSync.bind(options.io) : fs.existsSync);

  const checkLocks = () => {
    if (exists(lockPath)) return { ok: false, reason: `chrome.lock exists at ${lockPath}; refusing browser run` };
    if (exists(perfFlagPath)) return { ok: false, reason: `air-perf-active exists at ${perfFlagPath}; refusing browser run` };
    return { ok: true };
  };

  const initialCheck = checkLocks();
  if (!initialCheck.ok) return { ok: false, reason: initialCheck.reason, release: async () => {} };

  if (!exists(slotsDir)) {
    // No .team/slots in standalone checkouts: still enforce chrome.lock/air-perf-active absence.
    return { ok: true, slotPath: null, release: async () => ({ released: false, reason: 'no-slots-dir' }) };
  }

  const maxSlots = Number.isInteger(options.maxSlots) ? options.maxSlots : 2;
  const deadline = Date.now() + (options.slotWaitMs ?? 0);
  const owner = options.owner || 'air-demo-m535';
  const slotName = `slot-${owner}-${process.pid}-${Date.now()}.lock`;
  const slotPath = path.join(slotsDir, slotName);

  const countActiveSlots = () => {
    const names = io.readdirSync(slotsDir);
    return names.filter((n) => {
      if (!n.endsWith('.lock') || n.includes('released')) return false;
      try {
        return io.statSync(path.join(slotsDir, n)).isFile();
      } catch {
        return false;
      }
    }).length;
  };

  for (;;) {
    const lc = checkLocks();
    if (!lc.ok) return { ok: false, reason: lc.reason, release: async () => {} };
    if (countActiveSlots() < maxSlots) {
      try {
        io.writeFileSync(slotPath, `owner=${owner}; task=M535-air1-static-demo; start=${new Date().toISOString()}\n`, { flag: 'wx' });
        break;
      } catch (err) {
        if (err && err.code !== 'EEXIST') return { ok: false, reason: `slot create failed: ${err.message}`, release: async () => {} };
      }
    }
    if (Date.now() >= deadline) {
      return { ok: false, reason: `active browser slots full (max ${maxSlots}) at ${slotsDir}`, release: async () => {} };
    }
    await new Promise((r) => setTimeout(r, 500));
  }

  let released = false;
  return {
    ok: true,
    slotPath,
    release: async () => {
      if (released) return { released: false, alreadyReleased: true };
      released = true;
      try {
        const target = path.join(slotsDir, `released-${path.basename(slotPath)}-${Date.now()}`);
        io.renameSync(slotPath, target);
        return { released: true, target };
      } catch (err) {
        return { released: false, error: err && err.message ? err.message : String(err) };
      }
    },
  };
}

/**
 * Minimal Chrome DevTools Protocol client over Node built-in WebSocket.
 */
export function createCdpClient(webSocketUrl, options = {}) {
  const WebSocketCtor = options.WebSocket || globalThis.WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    throw new Error('createCdpClient requires global WebSocket (Node >= 22) or options.WebSocket injection');
  }
  const callTimeoutMs = options.callTimeoutMs || DEFAULT_CDP_CALL_TIMEOUT_MS;
  let seq = 0;
  let ws = null;
  const pending = new Map();
  const listeners = new Map();

  function on(event, fn) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);
    return () => listeners.get(event).delete(fn);
  }

  function emit(event, params, sessionId) {
    const set = listeners.get(event);
    if (set) for (const fn of set) {
      try { fn(params, sessionId); } catch { /* listener isolation */ }
    }
  }

  function connect() {
    return new Promise((resolve, reject) => {
      try {
        ws = new WebSocketCtor(webSocketUrl);
      } catch (err) {
        reject(err);
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error(`CDP WebSocket connect timed out after ${callTimeoutMs}ms`));
        try { ws.close(); } catch { /* ignore */ }
      }, callTimeoutMs);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(client);
      });
      ws.addEventListener('error', (ev) => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${ev && ev.message ? ev.message : 'connection failed'}`));
      });
      ws.addEventListener('close', () => {
        for (const [, p] of pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP WebSocket closed while request in flight'));
        }
        pending.clear();
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        } catch {
          return;
        }
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.reject(new Error(`CDP ${p.method} error: ${msg.error.message || JSON.stringify(msg.error)}`));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method) emit(msg.method, msg.params || {}, msg.sessionId);
      });
    });
  }

  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) {
        reject(new Error(`CDP WebSocket not open for ${method}`));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${callTimeoutMs}ms`));
      }, callTimeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  function close() {
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
      ws = null;
    }
  }

  const client = { connect, send, on, close };
  return client;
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
 * Read browser-level DevTools WebSocket URL from stderr banner or DevToolsActivePort file.
 */
export function extractDevToolsWsUrl(stderrText) {
  if (typeof stderrText !== 'string') return null;
  const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrText);
  return m ? m[1] : null;
}

/**
 * Spawn Chrome and capture CDP evidence. All child handles cleaned up in `finally`.
 * `deps` supports injected `spawnFn`, `fetchFn`, `cdpFactory`, `sleepFn` for mocked tests.
 */
export async function captureInChrome(options, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const fetchFn = deps.fetch || fetch;
  const cdpFactory = deps.cdpFactory || createCdpClient;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const tmpRoot = options.tempRoot || os.tmpdir();
  const userDataDir = options.userDataDir || fs.mkdtempSync(path.join(tmpRoot, 'air1-demo-profile-'));
  const ownsUserDataDir = !options.userDataDir;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;

  const chromeArgs = buildChromeArgs({
    userDataDir,
    width: 800,
    height: 600,
    url: 'about:blank',
    extraArgs: options.extraChromeArgs,
  });

  const child = spawnFn(options.chromePath, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderrText = '';
  let stdoutText = '';
  let exited = false;
  let exitCode = null;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      resolve({ code, signal });
    });
  });
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (d) => { stderrText = (stderrText + d.toString()).slice(-131072); });
  }
  if (child.stdout && typeof child.stdout.on === 'function') {
    child.stdout.on('data', (d) => { stdoutText = (stdoutText + d.toString()).slice(-32768); });
  }

  let cdp = null;
  try {
    // Wait for DevTools WebSocket URL banner.
    const wsDeadline = Date.now() + Math.min(timeoutMs, 15000);
    let wsUrl = null;
    while (!wsUrl && Date.now() < wsDeadline) {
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
        throw new Error(`Chrome exited prematurely with code ${exitCode}; stderr: ${stderrText.slice(-600)}`);
      }
      await sleep(50);
    }
    if (!wsUrl) throw new Error(`Timed out waiting for Chrome DevTools endpoint; stderr: ${stderrText.slice(-600)}`);

    const versionUrl = new URL('/json/version', wsUrl.replace(/^ws:/, 'http:')).href;
    let chromeVersion = null;
    try {
      const verInfo = await fetchJson(fetchFn, versionUrl, 5000);
      chromeVersion = verInfo && verInfo.Browser ? String(verInfo.Browser) : null;
    } catch {
      // Version metadata optional; WS URL is enough.
    }

    cdp = cdpFactory(wsUrl, { callTimeoutMs: DEFAULT_CDP_CALL_TIMEOUT_MS, WebSocket: deps.WebSocket });
    await cdp.connect();

    const targets = await cdp.send('Target.getTargets');
    const pageTarget = (targets.targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found in Chrome');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    const consoleMessages = [];
    const pageErrors = [];
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        const text = (p.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ');
        consoleMessages.push({ type: 'error', text });
      }
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      pageErrors.push(d.exception && d.exception.description ? d.exception.description : (d.text || 'uncaught exception'));
    });
    cdp.on('Log.entryAdded', (p) => {
      const entry = p.entry || {};
      if (entry.level === 'error') {
        consoleMessages.push({ type: 'error', text: entry.text || 'log error' });
      }
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 600, deviceScaleFactor: 1, mobile: false }, sessionId);

    const pageUrl = options.url + (options.disableFont ? (options.url.includes('?') ? '&' : '?') + 'disableFont=1' : '');
    await cdp.send('Page.navigate', { url: pageUrl }, sessionId);

    const bootDeadline = Date.now() + timeoutMs;
    let demoState = null;
    let timedOut = false;

    while (Date.now() < bootDeadline) {
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ readyFlag: window.__airDemoReady === true, state: window.__airDemoState || null })',
        returnByValue: true,
      }, sessionId);
      const rawVal = evalRes && evalRes.result && evalRes.result.value;
      if (typeof rawVal === 'string') {
        try {
          const parsed = JSON.parse(rawVal);
          if (parsed.state) demoState = parsed.state;
          if (parsed.readyFlag && parsed.state && parsed.state.status === 'ready') break;
          if (parsed.state && parsed.state.status === 'error') break;
        } catch {
          // Retry next poll.
        }
      }
      await sleep(100);
    }

    if (!demoState || demoState.status !== 'ready' || demoState.ready !== true) {
      timedOut = demoState === null || demoState.status !== 'error';
    }

    // Capture probe via official browser-gate in-page collector script.
    const probeExpr = buildBrowserProbeScript({ canvasId: 'air-canvas' });
    const probeRes = await cdp.send('Runtime.evaluate', { expression: probeExpr, returnByValue: true }, sessionId);
    const probe = probeRes && probeRes.result ? probeRes.result.value : null;

    // Ensure screenshot is taken after a compositor-presented frame.
    await cdp.send('Runtime.evaluate', {
      expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);

    const shotRes = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
    const screenshotBytes = shotRes && shotRes.data ? new Uint8Array(Buffer.from(shotRes.data, 'base64')) : null;

    // Also read DOM attribute directly through CDP (non-query DOM channel: documentElement attribute get).
    let hiddenEvidence = null;
    try {
      const attrRes = await cdp.send('Runtime.evaluate', {
        expression: 'document.documentElement.getAttribute("data-air-demo-evidence") || ""',
        returnByValue: true,
      }, sessionId);
      const b64 = attrRes && attrRes.result ? attrRes.result.value : '';
      if (b64) {
        hiddenEvidence = JSON.parse(new TextDecoder().decode(Uint8Array.from(Buffer.from(b64, 'base64'))));
      }
    } catch {
      hiddenEvidence = null;
    }

    if (options.dumpDom) {
      const domRes = await cdp.send('Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true }, sessionId);
      const html = domRes && domRes.result ? domRes.result.value : '';
      const extracted = extractHiddenEvidenceFromDom(typeof html === 'string' ? html : '');
      if (!extracted.ok) {
        pageErrors.push(`dump-dom hidden evidence extraction failed: ${extracted.reason}`);
      } else if (hiddenEvidence && extracted.evidence && extracted.evidence.status !== hiddenEvidence.status) {
        pageErrors.push('dump-dom hidden evidence status disagrees with direct attribute readback');
      }
    }

    return {
      chromePath: options.chromePath,
      chromeVersion,
      chromeArgs,
      demoState,
      probe,
      screenshotBytes,
      consoleMessages,
      pageErrors,
      timedOut,
      hiddenEvidence,
      stderrTail: stderrText.slice(-400),
    };
  } finally {
    if (cdp) cdp.close();
    await terminateChromeChild(child, exitPromise, options.killTimeoutMs ?? 3000);
    if (ownsUserDataDir && !options.keepProfile) {
      removeDirWithRetry(userDataDir);
    }
  }
}

export async function terminateChromeChild(child, exitPromise, timeoutMs = 3000) {
  if (!child) return { terminated: false, reason: 'no-child' };
  let done = false;
  if (exitPromise) {
    exitPromise.then(() => { done = true; });
  }
  if (child.exitCode !== null && child.exitCode !== undefined) done = true;
  if (!done) {
    try { child.kill('SIGTERM'); } catch { /* already dead */ }
    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, timeoutMs))]);
  }
  if (child.exitCode === null || child.exitCode === undefined) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    if (exitPromise) await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 1500))]);
  }
  return { terminated: true, exitCode: child.exitCode };
}

export function removeDirWithRetry(dirPath) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return { removed: !fs.existsSync(dirPath), path: dirPath };
    } catch {
      // Windows may briefly hold file handles after process exit; retry synchronously via short sleep.
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150); } catch { /* ignore */ }
    }
  }
  return { removed: !fs.existsSync(dirPath), path: dirPath };
}

/**
 * Optional native `--dump-dom` subprocess helper.
 *
 * Empirical finding (Chrome 159 headless on Windows, 2026-12-27): neither `--virtual-time-budget=8000`
 * nor `--timeout=5000` with `--dump-dom` waits for async `fetch` + rAF work — Chrome dumps on `load`
 * (`status: "booting"`, `framesRendered: 0`) and exits 0 within ~0.9s. Therefore `--dump-dom` mode:
 *   1. Cross-checks the post-ready DOM (`document.documentElement.outerHTML`) inside the live CDP
 *      session after `window.__airDemoReady === true` — this verifies hidden evidence reaches `ready`.
 *   2. Optionally runs a native `--dump-dom` subprocess to confirm the native dumped DOM also carries
 *      a well-formed `data-air-demo-evidence` attribute (status `booting` or `ready` accepted here;
 *      `ready` is strictly required in the primary CDP session).
 */
export async function runDumpDomPass(options = {}, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const tmpRoot = options.tempRoot || os.tmpdir();
  const profileDir = fs.mkdtempSync(path.join(tmpRoot, 'air1-demo-dumpdom-'));
  const budget = Number.isInteger(options.virtualTimeBudget) ? options.virtualTimeBudget : 8000;
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--window-size=${options.width || 800},${options.height || 600}`,
    `--virtual-time-budget=${budget}`,
    '--dump-dom',
    options.url,
  ];
  try {
    return await new Promise((resolve) => {
      let stdout = '';
      let settled = false;
      const child = spawnFn(options.chromePath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve({ ok: false, stdout, reason: `dump-dom timed out after ${budget + 10000}ms` });
      }, budget + 10000);
      if (child.stdout && child.stdout.on) child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, stdout, reason: `dump-dom spawn error: ${err.message}` });
      });
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0 && stdout.length > 0, stdout, exitCode: code, reason: code === 0 ? null : `dump-dom exited ${code}` });
      });
    });
  } finally {
    removeDirWithRetry(profileDir);
  }
}

/**
 * Full runner orchestration. Returns `{ report, exitCode, reportPath, screenshotPath, slot }`.
 */
export async function runHeadlessDemo(options = {}, deps = {}) {
  const resolvedOpts = { ...options };
  const env = options.env || process.env;
  const chromeResolution = resolveChromePath({
    chromePath: options.chromePath,
    env,
    existsSync: options.existsSync,
    statSync: options.statSync,
  });

  const tempRoot = options.tempRoot || os.tmpdir();
  const defaultOutDir = path.join(tempRoot, 'air1-static-demo');
  const reportPath = options.reportPath || path.join(defaultOutDir, 'report.json');
  const screenshotPath = options.screenshotPath || path.join(defaultOutDir, 'screenshot.png');

  let screenshotBytesOut = null;
  const writeOutputs = (report) => {
    fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
    fs.writeFileSync(reportPath, stableStringify(report) + '\n', 'utf8');
    if (screenshotBytesOut) {
      fs.mkdirSync(path.dirname(path.resolve(screenshotPath)), { recursive: true });
      fs.writeFileSync(screenshotPath, screenshotBytesOut);
    }
  };

  if (!chromeResolution.ok) {
    const report = await buildDemoReport({
      chromePath: null,
      demoState: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [`chrome-path-fail-closed: ${chromeResolution.reason}`],
      timedOut: false,
    }, { probes: buildExpectedPixelProbes() });
    report.chromePathError = chromeResolution.reason;
    report.chromePathCandidate = chromeResolution.path;
    writeOutputs(report);
    return { report, exitCode: 1, reportPath, screenshotPath };
  }

  const acquireSlotFn = deps.acquireBrowserSlot || acquireBrowserSlot;
  const slot = await acquireSlotFn({
    mainRoot: options.mainRoot,
    cwd: options.cwd || process.cwd(),
    ignoreBrowserLocks: options.ignoreBrowserLocks === true,
    maxSlots: options.maxSlots ?? 2,
    slotWaitMs: options.slotWaitMs ?? 0,
    owner: 'air-demo-m535',
  });
  if (!slot.ok) {
    const report = await buildDemoReport({
      chromePath: chromeResolution.path,
      demoState: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [`browser-slot-guard-refused: ${slot.reason}`],
      timedOut: false,
    }, { probes: buildExpectedPixelProbes() });
    report.browserSlotError = slot.reason;
    writeOutputs(report);
    return { report, exitCode: 1, reportPath, screenshotPath, slot };
  }

  let server = null;
  let captured = null;
  let report;
  try {
    let url = options.url;
    if (!url) {
      server = await startStaticServer({ port: 0, host: '127.0.0.1' });
      url = server.url + '/';
    }

    // If `--no-font` requested, run a static server that does not expose font candidates so
    // `resolveOptionalFont` naturally skips text.
    if (options.disableFont && server) {
      await server.close();
      server = await startStaticServer({ port: 0, host: '127.0.0.1', fontDirs: [] });
      url = server.url + '/';
    }

    if (deps.captureFn) {
      captured = await deps.captureFn({ ...resolvedOpts, chromePath: chromeResolution.path, url });
    } else {
      captured = await captureInChrome({ ...resolvedOpts, chromePath: chromeResolution.path, url }, deps);
    }

    if (captured && captured.screenshotBytes) screenshotBytesOut = captured.screenshotBytes;

    // Cross-check hidden evidence from --dump-dom if requested.
    if (options.dumpDom && !deps.captureFn) {
      const dump = await runDumpDomPass({ chromePath: chromeResolution.path, url }, deps);
      if (!dump.ok) {
        captured.pageErrors = [...(captured.pageErrors || []), `dump-dom pass failed: ${dump.reason}`];
      } else {
        const extracted = extractHiddenEvidenceFromDom(dump.stdout);
        if (!extracted.ok || !extracted.evidence || (extracted.evidence.status !== 'booting' && extracted.evidence.status !== 'ready')) {
          captured.pageErrors = [...(captured.pageErrors || []), `dump-dom hidden evidence invalid: ${extracted.reason || extracted.evidence?.status}`];
        }
      }
    }

    report = await buildDemoReport(captured, { probes: buildExpectedPixelProbes() });
  } catch (err) {
    report = await buildDemoReport({
      chromePath: chromeResolution.path,
      demoState: null,
      probe: null,
      screenshotBytes: null,
      consoleMessages: [],
      pageErrors: [`runner exception: ${err && err.message ? err.message : String(err)}`],
      timedOut: false,
    }, { probes: buildExpectedPixelProbes() });
    report.exception = err && err.stack ? String(err.stack).split('\n').slice(0, 5).join(' | ') : String(err);
  } finally {
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  }

  writeOutputs(report);
  return { report, exitCode: report.pass ? 0 : 1, reportPath, screenshotPath, slot };
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseRunnerArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatRunnerHelp());
      process.exit(1);
      return;
    }
    if (options.help) {
      console.log(formatRunnerHelp());
      process.exit(0);
      return;
    }
    try {
      const result = await runHeadlessDemo(options);
      console.log(stableStringify({
        pass: result.report.pass,
        exitCode: result.exitCode,
        chromePath: result.report.chromePath,
        chromeVersion: result.report.chromeVersion,
        glInfo: result.report.glInfo,
        diagnostics: result.report.diagnostics,
        zeroDom: result.report.zeroDom,
        screenshot: result.report.screenshot,
        browserGate: result.report.browserGate,
        failedChecks: result.report.failedChecks,
        reasons: result.report.reasons.slice(0, 10),
        reportPath: result.reportPath,
        screenshotPath: result.screenshotPath,
      }));
      process.exit(result.exitCode);
    } catch (err) {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
