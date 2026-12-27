/**
 * Headless-Chrome capture for the AIR visual-diff tool (Node 20 built-ins only).
 *
 * Captures screenshots of:
 *   - the original game page served from `games/<id>/site` (static server in
 *     this module, loopback only), at a given viewport / devicePixelRatio, and
 *   - optionally the AIR1 rendered sample page produced by
 *     `tools/air-sample-runner/run-sample.mjs` (imported `runSample`; that tool
 *     plus `tools/air-demo/run-headless.mjs` are never edited here).
 *
 * Chrome is launched headless with an isolated temporary `--user-data-dir`
 * under OS Temp and driven over CDP (Node built-in `fetch` + the air-demo
 * `createCdpClient`, with the air-sample-runner's built-in RFC 6455 WebSocket
 * client injected so Node 20 works without `--experimental-websocket`).
 * Pure helpers (`resolveChromePath`, `buildChromeArgs`, `createCdpClient`,
 * `extractDevToolsWsUrl`, `acquireBrowserSlot`, `terminateChromeChild`,
 * `removeDirWithRetry`) are reused by import from `tools/air-demo/run-headless.mjs`.
 *
 * Browser-channel discipline matches air-demo: one `.team/slots/` slot via
 * atomic `wx` create, rename release, and refusal while `.team/chrome.lock`
 * or `.team/air-perf-active` exists. Capture is the functional gate only —
 * reports set `windowValid=false`, `perfClaim=false`. No bytes ever touch
 * `reports/`; callers pass output paths guarded by `assertVisualDiffPathAllowed`
 * (defined here, shared with `compare.mjs`).
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  resolveChromePath,
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
  acquireBrowserSlot,
  terminateChromeChild,
  removeDirWithRetry,
} from '../air-demo/run-headless.mjs';
import { resolveCdpWebSocketCtor } from '../air-sample-runner/ws-client.mjs';
import { runSample, assertReportPathAllowed } from '../air-sample-runner/run-sample.mjs';
import { validateGameId, resolveGameSiteDir, AUDIT_ROOT } from '../air-sample-runner/serve-sample.mjs';

export const MODULE_PATH = fileURLToPath(import.meta.url);
export const CAPTURE_SCHEMA = 'air-visual-diff-capture/1';
export const DEFAULT_CAPTURE_TIMEOUT_MS = 30000;
export const DEFAULT_PAGE_SETTLE_MS = 1500;
export const DEFAULT_VIEWPORT = Object.freeze({ width: 1000, height: 900, dpr: 1 });
/**
 * Console-error policy: console errors fail closed like uncaught page errors,
 * except entries whose text matches one of these explicit allowlist patterns
 * (default: favicon fetch noise only). Override per call with
 * `options.consoleErrorAllowlist`.
 */
export const DEFAULT_CONSOLE_ERROR_ALLOWLIST = Object.freeze([/favicon\.ico/i]);

const CAPTURE_TEMP_PREFIX = 'air-visual-diff-';

/**
 * Return the console error entries that are NOT explicitly allowlisted.
 * Entries without a `type` are treated as error-level (CDP capture only
 * records error-level console/log entries).
 */
export function filterDisallowedConsoleErrors(consoleMessages, allowlist = DEFAULT_CONSOLE_ERROR_ALLOWLIST) {
  const list = Array.isArray(consoleMessages) ? consoleMessages : [];
  const patterns = Array.isArray(allowlist) ? allowlist : DEFAULT_CONSOLE_ERROR_ALLOWLIST;
  return list.filter((entry) => {
    if (entry && typeof entry === 'object' && typeof entry.type === 'string' && entry.type !== 'error') return false;
    const text = entry && typeof entry === 'object'
      ? String(entry.text !== undefined ? entry.text : (entry.message !== undefined ? entry.message : JSON.stringify(entry)))
      : String(entry);
    return !patterns.some((pattern) => (
      pattern instanceof RegExp ? pattern.test(text) : (typeof pattern === 'string' && pattern.length > 0 && text.includes(pattern))
    ));
  });
}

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
 * Canonicalize a path for guards: resolve the deepest existing ancestor with
 * native `realpath` (which expands Windows 8.3 short names via
 * `GetFinalPathNameByHandleW`, plus junctions/symlinks) and re-append the
 * not-yet-existing tail. Falls back to JS `realpathSync` when the native
 * variant is unavailable/unusable.
 */
export function canonicalizePathForGuardNative(targetPath) {
  const resolved = path.resolve(String(targetPath));
  let current = resolved;
  const tail = [];
  for (;;) {
    try {
      const real = typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(current)
        : fs.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      try {
        const real = fs.realpathSync(current);
        return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return resolved;
        tail.push(path.basename(current));
        current = parent;
      }
    }
  }
}

/**
 * Output-path guard for visual-diff artifacts. Delegates to the sample
 * runner's `assertReportPathAllowed` (reports/ refusal case-insensitive,
 * `out/` requirement, protected-input refusal) after native-realpath
 * canonicalization (symlinks, junctions and Windows 8.3 short names), with
 * this tool's protected input dirs layered on top.
 */
export function assertVisualDiffPathAllowed(targetPath, options = {}) {
  const canonical = canonicalizePathForGuardNative(targetPath);
  return assertReportPathAllowed(canonical, {
    protectedDirs: protectedVisualDiffInputDirs(options),
  });
}

/**
 * Directories the visual-diff tool must never write into: the resolved game
 * site (default `<gamesRoot>/<id>/site` or explicit `gameDir`), the games
 * root only when it would be the sample-runner's `--out` input? No — the
 * reported/protected set mirrors `protectedSampleInputDirs` (game site +
 * audit `src`/`crates`/`tools`/`test`/`reports`/`docs`), keyed by the
 * tool's own module so `tools/` here (air-visual-diff) is protected too.
 */
export function protectedVisualDiffInputDirs(options = {}, gameId = options.gameId || 'brick-breaker') {
  const dirs = [];
  const resolvedGameDir = options.gameDir
    ? path.resolve(String(options.gameDir))
    : resolveGameSiteDir(gameId, options);
  dirs.push(resolvedGameDir);
  const gamesRoot = options.gamesRoot
    ? path.resolve(String(options.gamesRoot))
    : path.resolve(AUDIT_ROOT, '..', 'games');
  dirs.push(gamesRoot);
  for (const sub of ['src', 'crates', 'tools', 'test', 'reports', 'docs']) {
    dirs.push(path.resolve(AUDIT_ROOT, sub));
  }
  return [...new Set(dirs.map((d) => canonicalizePathForGuardNative(d)))];
}

/**
 * Determine the URL the original capture should navigate to. Explicit
 * `options.url` wins; otherwise the game site under `options.gameDir` (or
 * `<gamesRoot>/<gameId>/site`) is served by the embedded static server
 * rooted at that directory and addressed as `<server>/` (entry resolution:
 * `index.html` -> `lowpoly.json` `entry` -> `game.html`).
 */
export function resolveOriginalEntryFile(gameDir) {
  const dir = path.resolve(String(gameDir));
  const candidates = [];
  candidates.push('index.html');
  try {
    const lowpolyPath = path.resolve(dir, '..', 'lowpoly.json');
    if (fs.existsSync(lowpolyPath)) {
      const parsed = JSON.parse(fs.readFileSync(lowpolyPath, 'utf8'));
      if (parsed && typeof parsed.entry === 'string') candidates.push(parsed.entry);
    }
  } catch {
    // Fall through to game.html.
  }
  candidates.push('game.html');
  for (const name of candidates) {
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') continue;
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // Try next candidate.
    }
  }
  return path.join(dir, 'index.html');
}

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.map': 'application/json; charset=utf-8',
  '.glb': 'model/gltf-binary',
});

function mimeTypeFor(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_TYPES, ext) ? MIME_TYPES[ext] : 'application/octet-stream';
}

function isPathInsideDir(baseDir, candidatePath) {
  const base = path.resolve(baseDir).toLowerCase();
  const candidate = path.resolve(candidatePath).toLowerCase();
  if (candidate === base) return true;
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return candidate.startsWith(prefix);
}

/**
 * Minimal loopback static server for the original game site. Serves only
 * files inside `rootDir` (realpath-verified, no traversal), GET/HEAD only,
 * `cache-control: no-store`. Directory requests (`/` and paths ending in a
 * slash) resolve the entry file chosen by `resolveOriginalEntryFile`;
 * `/index.html` is served as the literal file inside the site.
 */
export async function startOriginalSiteServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number.isInteger(options.port) && options.port >= 0 ? options.port : 0;
  const rootDir = path.resolve(String(options.gameDir || options.rootDir || '.'));
  const entryFile = options.entryFile ? path.resolve(options.entryFile) : resolveOriginalEntryFile(rootDir);

  const server = http.createServer((req, res) => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('method not allowed\n');
        return;
      }
      const rawUrl = String(req.url || '/');
      const qIndex = rawUrl.indexOf('?');
      const rawPathname = qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
      let pathname;
      try {
        pathname = decodeURIComponent(rawPathname);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('malformed path\n');
        return;
      }
      if (pathname.includes('\0') || pathname.includes('\\')) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('invalid path\n');
        return;
      }
      if (pathname === '/favicon.ico') {
        res.writeHead(204, { 'cache-control': 'no-store' });
        res.end();
        return;
      }
      let filePath;
      if (pathname === '/' || pathname.endsWith('/')) {
        // Directory requests resolve the entry file; `/index.html` is a literal file.
        const rel = pathname === '/' ? '' : pathname.replace(/^\/+/, '');
        filePath = rel ? path.join(rootDir, rel, path.basename(entryFile)) : entryFile;
      } else {
        filePath = path.join(rootDir, pathname.replace(/^\/+/, ''));
      }
      if (!isPathInsideDir(rootDir, filePath)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('forbidden\n');
        return;
      }
      let realFile;
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('not found\n');
          return;
        }
        realFile = fs.realpathSync(filePath);
        const realRoot = fs.realpathSync(rootDir);
        if (!isPathInsideDir(realRoot, realFile)) {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('forbidden: symlink escapes root\n');
          return;
        }
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found\n');
        return;
      }
      const body = fs.readFileSync(realFile);
      res.writeHead(200, {
        'content-type': mimeTypeFor(realFile),
        'content-length': String(body.byteLength),
        'cache-control': 'no-store',
        'access-control-allow-origin': '*',
      });
      if (method === 'HEAD') res.end();
      else res.end(body);
    } catch (err) {
      if (!res.writableEnded) {
        try {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`request failed: ${err && err.message ? err.message : String(err)}\n`);
        } catch {
          try { res.destroy(); } catch { /* ignore */ }
        }
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  const url = `http://${host}:${boundPort}`;

  let closed = false;
  const close = () => new Promise((resolve, reject) => {
    if (closed) {
      resolve();
      return;
    }
    closed = true;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close((err) => (err ? reject(err) : resolve()));
  });

  return { url, host, port: boundPort, server, close, rootDir, entryFile };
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
 * Replace any `--force-device-scale-factor=` in the default Chrome args with
 * the requested DPR (mirrors the sample runner's `applyDprToChromeArgs`).
 */
export function applyCaptureDprToChromeArgs(args, dpr) {
  const factor = positiveNumber(dpr, 1);
  const out = [];
  for (const arg of Array.isArray(args) ? args : []) {
    if (typeof arg === 'string' && arg.startsWith('--force-device-scale-factor=')) continue;
    out.push(arg);
  }
  const flag = `--force-device-scale-factor=${factor}`;
  const windowIdx = out.findIndex((a) => typeof a === 'string' && a.startsWith('--window-size='));
  if (windowIdx !== -1) out.splice(windowIdx + 1, 0, flag);
  else {
    const positionalIdx = out.findIndex((a) => typeof a === 'string' && !a.startsWith('--'));
    if (positionalIdx !== -1) out.splice(positionalIdx, 0, flag);
    else out.push(flag);
  }
  return out;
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
 * Capture one page screenshot in headless Chrome via CDP. Navigates, waits
 * for the main-frame load signal (`Page.loadEventFired`, which carries no
 * frameId, or a main-frame `Page.lifecycleEvent` name=load; or a short settle
 * budget when the load signal was missed), waits an extra settle window plus
 * two rAFs so composited frames
 * are presented, then `Page.captureScreenshot`. Console errors and page
 * errors are collected live. Failures throw with `err.partial` attached
 * (same contract as the sample runner). `deps` supports injected `spawn`,
 * `fetch`, `cdpFactory`, `WebSocket`, `sleep` for hermetic tests.
 */
export async function capturePageInChrome(options, deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const fetchFn = deps.fetch || fetch;
  const cdpFactory = deps.cdpFactory || createCdpClient;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const tmpRoot = options.tempRoot || os.tmpdir();
  const ownsUserDataDir = !options.userDataDir;
  const userDataDir = options.userDataDir || fs.mkdtempSync(path.join(tmpRoot, CAPTURE_TEMP_PREFIX));
  const timeoutMs = positiveInt(options.timeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS);
  const settleMs = Number.isInteger(options.settleMs) && options.settleMs >= 0
    ? options.settleMs
    : DEFAULT_PAGE_SETTLE_MS;
  const width = positiveInt(options.width, DEFAULT_VIEWPORT.width);
  const height = positiveInt(options.height, DEFAULT_VIEWPORT.height);
  const dpr = positiveNumber(options.dpr, DEFAULT_VIEWPORT.dpr);
  const targetUrl = String(options.url || 'about:blank');

  const chromeArgs = applyCaptureDprToChromeArgs(buildChromeArgs({
    userDataDir,
    width,
    height,
    url: 'about:blank',
    extraArgs: options.extraChromeArgs,
  }), dpr);

  let child = null;
  let stderrText = '';
  let exited = false;
  let spawnError = null;
  let exitPromise = new Promise(() => {});
  let cdp = null;
  const partial = {
    url: targetUrl,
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

    const WebSocketCtor = resolveCdpWebSocketCtor(deps);
    cdp = cdpFactory(wsUrl, { callTimeoutMs: 10000, WebSocket: WebSocketCtor });
    await cdp.connect();

    const targets = await cdp.send('Target.getTargets');
    const pageTarget = (targets.targetInfos || []).find((t) => t.type === 'page');
    if (!pageTarget) throw new Error('No page target found in Chrome');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    const consoleMessages = partial.consoleMessages;
    const pageErrors = partial.pageErrors;
    // Flattened CDP events carry the target sessionId; browser-target events
    // (no sessionId) and events from other sessions must not leak into this page.
    const isPageSession = (eventSessionId) => !(
      typeof eventSessionId === 'string' && eventSessionId.length > 0 && eventSessionId !== sessionId
    );
    let loadFired = false;
    let navigationStarted = false;
    let mainFrameId = null;
    const pendingLoadIds = [];
    let resolveLoad;
    const loadPromise = new Promise((resolve) => { resolveLoad = resolve; });
    const tryResolveLoad = () => {
      if (loadFired) return;
      // `Page.loadEventFired` is main-target scoped and carries no frameId
      // (its only field is `timestamp`), so an untagged load event on the
      // attached page session after navigation started is the main-frame load.
      if (pendingLoadIds.some((id) => !id)) {
        loadFired = true;
        resolveLoad();
        return;
      }
      // Frame-tagged signals (`Page.lifecycleEvent` name=load) resolve only for
      // the main frame once its id is known; sub-frame loads are ignored.
      if (mainFrameId !== null && pendingLoadIds.some((id) => id === mainFrameId)) {
        loadFired = true;
        resolveLoad();
      }
    };
    cdp.on('Runtime.consoleAPICalled', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      const msg = normalizeConsoleMessage(p);
      if (msg.type === 'error') consoleMessages.push(msg);
    });
    cdp.on('Runtime.exceptionThrown', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      pageErrors.push(normalizePageError(p));
    });
    cdp.on('Log.entryAdded', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      const entry = (p && p.entry) || {};
      if (entry.level === 'error') {
        consoleMessages.push({ type: 'error', text: entry.text || 'log error' });
      }
    });
    cdp.on('Page.frameNavigated', (p, eventSessionId) => {
      if (!isPageSession(eventSessionId)) return;
      const frame = p && p.frame;
      if (frame && typeof frame.id === 'string' && !frame.parentId) {
        mainFrameId = frame.id;
        tryResolveLoad();
      }
    });
    cdp.on('Page.loadEventFired', (p, eventSessionId) => {
      if (!navigationStarted) return;
      if (!isPageSession(eventSessionId)) return;
      // CDP's Page.loadEventFired payload is `{ timestamp }` only; any
      // non-spec `frameId` is treated as a frame tag and must match the main frame.
      const eventFrameId = p && typeof p.frameId === 'string' && p.frameId.length > 0 ? p.frameId : null;
      pendingLoadIds.push(eventFrameId);
      tryResolveLoad();
    });
    cdp.on('Page.lifecycleEvent', (p, eventSessionId) => {
      if (!navigationStarted) return;
      if (!isPageSession(eventSessionId)) return;
      if (!p || p.name !== 'load') return;
      const frameId = typeof p.frameId === 'string' && p.frameId.length > 0 ? p.frameId : null;
      if (!frameId) return;
      pendingLoadIds.push(frameId);
      tryResolveLoad();
    });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Page.setLifecycleEventsEnabled', { enabled: true }, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Log.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: false }, sessionId);

    navigationStarted = true;
    const navResult = await cdp.send('Page.navigate', { url: targetUrl }, sessionId);
    if (navResult && typeof navResult.frameId === 'string' && navResult.frameId) mainFrameId = navResult.frameId;
    if (navResult && typeof navResult.errorText === 'string' && navResult.errorText.length > 0) {
      const navErr = new Error(`navigation failed: ${navResult.errorText} (${targetUrl})`);
      navErr.code = 'NAVIGATION_ERROR';
      navErr.partial = {
        ...partial,
        consoleMessages: [...consoleMessages],
        pageErrors: [...pageErrors],
        stderrTail: stderrText.slice(-400),
      };
      throw navErr;
    }
    tryResolveLoad();

    // Wait for the main-frame load event (best-effort: some pages stream
    // forever), then settle.
    const loadWaitMs = Math.min(timeoutMs, 10000);
    let timedOut = false;
    if (!loadFired) {
      const winner = await Promise.race([
        loadPromise.then(() => 'loaded'),
        sleep(loadWaitMs).then(() => 'timeout'),
      ]);
      if (winner === 'timeout') timedOut = true;
    }
    partial.timedOut = timedOut;
    if (settleMs > 0) await sleep(settleMs);

    let screenshotBytes = null;
    try {
      await cdp.send('Runtime.evaluate', {
        expression: 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))',
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      const shotRes = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true }, sessionId);
      screenshotBytes = shotRes && shotRes.data ? new Uint8Array(Buffer.from(shotRes.data, 'base64')) : null;
    } catch (err) {
      // Screenshot failure surfaces through the partial snapshot.
      const wrapped = err instanceof Error ? err : new Error(String(err));
      wrapped.partial = { ...partial, screenshotBytes: null, stderrTail: stderrText.slice(-400) };
      throw wrapped;
    }
    partial.screenshotBytes = screenshotBytes;

    return {
      ok: true,
      chromePath: options.chromePath,
      chromeVersion,
      chromeArgs,
      url: targetUrl,
      mainFrameId,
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
          url: partial.url ?? err.partial.url ?? targetUrl,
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

/**
 * Capture the original game page screenshot. Resolves
 * `{ ok, screenshotBytes, url, entryFile, chromeVersion, consoleMessages,
 * pageErrors, timedOut, error }` — never throws for capture failures
 * (fail-closed `ok: false` instead); argument errors (bad gameId) throw.
 * `deps.captureFn` / `deps.acquireSlotFn` / `deps.startServerFn` /
 * `deps.runSampleFn` allow pure tests to run without Chrome.
 */
export async function captureOriginalScreenshot(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : null;
  if (!opts.url && !gameId && !opts.gameDir) {
    throw new TypeError('captureOriginalScreenshot needs --game <id>, --game-dir <dir>, or --url');
  }
  const width = positiveInt(opts.width, DEFAULT_VIEWPORT.width);
  const height = positiveInt(opts.height, DEFAULT_VIEWPORT.height);
  const dpr = positiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr);
  const timeoutMs = positiveInt(opts.timeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS);

  let server = null;
  let slot = null;
  const fail = (error, partial = {}) => ({
    ok: false,
    // Fail-closed: a failed capture never hands back screenshot bytes for diffing.
    screenshotBytes: null,
    url: partial.url || null,
    entryFile: partial.entryFile || null,
    chromeVersion: partial.chromeVersion || null,
    consoleMessages: Array.isArray(partial.consoleMessages) ? partial.consoleMessages : [],
    pageErrors: Array.isArray(partial.pageErrors) ? partial.pageErrors : [],
    timedOut: partial.timedOut === true,
    error: error && error.message ? error.message : String(error),
  });

  try {
    const env = opts.env || process.env;
    const chromeResolution = resolveChromePath({
      chromePath: opts.chromePath,
      env,
      existsSync: opts.existsSync,
      statSync: opts.statSync,
    });
    if (!chromeResolution.ok && !deps.captureFn) {
      return fail(new Error(`chrome-path-fail-closed: ${chromeResolution.reason}`));
    }
    const chromePath = chromeResolution.ok ? chromeResolution.path : (opts.chromePath || null);

    const acquireSlotFn = deps.acquireBrowserSlot || acquireBrowserSlot;
    slot = await acquireSlotFn({
      mainRoot: opts.mainRoot,
      cwd: opts.cwd || process.cwd(),
      ignoreBrowserLocks: opts.ignoreBrowserLocks === true,
      maxSlots: opts.maxSlots ?? 2,
      slotWaitMs: opts.slotWaitMs ?? 0,
      owner: 'air-visual-diff-m562',
    });
    if (!slot.ok) {
      return fail(new Error(`browser-slot-guard-refused: ${slot.reason}`));
    }

    let entryFile = null;
    let url = opts.url || null;
    if (!url) {
      const gameDir = opts.gameDir
        ? path.resolve(String(opts.gameDir))
        : resolveGameSiteDir(gameId, opts);
      entryFile = resolveOriginalEntryFile(gameDir);
      const startServerFn = deps.startOriginalSiteServer || startOriginalSiteServer;
      server = await startServerFn({ gameDir, entryFile });
      url = `${server.url}/`;
    }

    const captureFn = deps.captureFn || capturePageInChrome;
    const captured = await captureFn({
      ...opts,
      chromePath,
      url,
      width,
      height,
      dpr,
      timeoutMs,
    }, deps);

    const partialEvidence = {
      url,
      entryFile,
      chromeVersion: captured ? captured.chromeVersion : null,
      consoleMessages: captured && Array.isArray(captured.consoleMessages) ? captured.consoleMessages : [],
      pageErrors: captured && Array.isArray(captured.pageErrors) ? captured.pageErrors : [],
      timedOut: captured ? captured.timedOut === true : false,
    };
    const failClosedReasons = [];
    if (!isObjectLike(captured)) {
      failClosedReasons.push('capture returned no result');
    } else {
      if (captured.ok !== true) failClosedReasons.push(`capture not ok: ${captured.error || 'ok !== true'}`);
      if (partialEvidence.timedOut) failClosedReasons.push('page load timed out');
      if (partialEvidence.pageErrors.length > 0) {
        const first = partialEvidence.pageErrors[0];
        const text = first && typeof first === 'object'
          ? String(first.text !== undefined ? first.text : (first.message !== undefined ? first.message : JSON.stringify(first)))
          : String(first);
        failClosedReasons.push(`page errors (${partialEvidence.pageErrors.length}): ${text.slice(0, 240)}`);
      }
      const disallowedConsoleErrors = filterDisallowedConsoleErrors(
        partialEvidence.consoleMessages,
        opts.consoleErrorAllowlist,
      );
      if (disallowedConsoleErrors.length > 0) {
        const first = disallowedConsoleErrors[0];
        const text = first && typeof first === 'object' ? String(first.text !== undefined ? first.text : first.message || '') : String(first);
        failClosedReasons.push(`console errors (${disallowedConsoleErrors.length}): ${text.slice(0, 240)}`);
      }
    }
    const screenshotBytes = captured && captured.ok !== false
      && captured.screenshotBytes instanceof Uint8Array
      && captured.screenshotBytes.byteLength > 0
      ? captured.screenshotBytes
      : null;
    if (!screenshotBytes) failClosedReasons.push('screenshot missing or empty (fail-closed)');
    if (failClosedReasons.length > 0) {
      return fail(new Error(failClosedReasons.join('; ')), partialEvidence);
    }

    return {
      ok: true,
      screenshotBytes,
      url,
      entryFile,
      chromeVersion: captured.chromeVersion || null,
      consoleMessages: partialEvidence.consoleMessages,
      pageErrors: partialEvidence.pageErrors,
      timedOut: false,
      consoleErrors: [],
      error: null,
    };
  } catch (err) {
    const partial = err && typeof err === 'object' && err.partial && typeof err.partial === 'object' ? err.partial : {};
    return fail(err, partial);
  } finally {
    if (server) {
      try { await server.close(); } catch { /* ignore */ }
    }
    if (slot && typeof slot.release === 'function') {
      try { await slot.release(); } catch { /* ignore */ }
    }
  }
}

/**
 * Run the AIR sample runner for the given game and return its screenshot
 * bytes plus report summary. Delegates to `runSample` from
 * `tools/air-sample-runner/run-sample.mjs` (never edited here); the runner
 * enforces its own `out/`-only + `reports/`-refusal guard on its outputs.
 * `deps.runSampleFn` allows pure tests to inject a fake runner.
 *
 * Stale-screenshot protection: any pre-existing file at the requested
 * `options.screenshotPath` is deleted (after the visual-diff path guard
 * accepts it) before the runner starts, and bytes are accepted only when the
 * runner exits 0 with `report.pass === true`, `report.screenshot.present ===
 * true`, the returned path matches the requested screenshot path, and the
 * on-disk byteLength matches the report — so a failed run can never be diffed
 * against an earlier run's `air.png`.
 */
export async function captureAirSampleScreenshot(options = {}, deps = {}) {
  const opts = isObjectLike(options) ? options : {};
  const gameId = opts.gameId ? validateGameId(String(opts.gameId)) : 'brick-breaker';
  const runSampleFn = deps.runSampleFn || runSample;
  const requestedScreenshotPath = typeof opts.screenshotPath === 'string' && opts.screenshotPath.trim() !== ''
    ? path.resolve(opts.screenshotPath)
    : null;
  if (requestedScreenshotPath) {
    let guardOk = false;
    try {
      assertVisualDiffPathAllowed(requestedScreenshotPath, {
        gameId,
        gameDir: opts.gameDir,
        gamesRoot: opts.gamesRoot,
      });
      guardOk = true;
    } catch {
      guardOk = false;
    }
    if (guardOk) {
      try { fs.rmSync(requestedScreenshotPath, { force: true }); } catch { /* best-effort stale cleanup */ }
    }
  }
  const result = await runSampleFn({
    ...opts,
    gameId,
    width: positiveInt(opts.width, DEFAULT_VIEWPORT.width),
    height: positiveInt(opts.height, DEFAULT_VIEWPORT.height),
    dpr: positiveNumber(opts.dpr, DEFAULT_VIEWPORT.dpr),
  }, deps);
  const exitCode = result && typeof result.exitCode === 'number' ? result.exitCode : 1;
  const report = result && isObjectLike(result.report) ? result.report : null;
  const reportPass = report ? report.pass === true : false;
  const reportScreenshot = report && isObjectLike(report.screenshot) ? report.screenshot : null;
  const reportedScreenshotPath = result && typeof result.screenshotPath === 'string' && result.screenshotPath.trim() !== ''
    ? path.resolve(result.screenshotPath)
    : null;
  const pathMatches = requestedScreenshotPath === null
    ? true
    : (reportedScreenshotPath !== null
      && reportedScreenshotPath.toLowerCase() === requestedScreenshotPath.toLowerCase());

  let screenshotBytes = null;
  let error = null;
  if (exitCode !== 0) {
    error = `air sample runner failed (exit ${exitCode})`;
  } else if (!report) {
    error = 'air sample report missing (fail-closed)';
  } else if (!reportPass) {
    error = 'air sample report pass !== true (fail-closed)';
  } else if (!reportScreenshot || reportScreenshot.present !== true) {
    error = 'air sample report screenshot missing (present !== true, fail-closed)';
  } else if (!pathMatches) {
    error = `air sample screenshot path mismatch: expected ${requestedScreenshotPath}, got ${reportedScreenshotPath}`;
  } else if (!reportedScreenshotPath || !fs.existsSync(reportedScreenshotPath)) {
    error = 'air sample screenshot missing (fail-closed)';
  } else {
    try {
      const buf = fs.readFileSync(reportedScreenshotPath);
      if (buf.byteLength <= 0) {
        error = 'air sample screenshot empty (fail-closed)';
      } else if (typeof reportScreenshot.byteLength === 'number' && reportScreenshot.byteLength !== buf.byteLength) {
        error = `air sample screenshot byteLength mismatch: report ${reportScreenshot.byteLength}, file ${buf.byteLength} (stale or truncated, fail-closed)`;
      } else {
        screenshotBytes = new Uint8Array(buf);
      }
    } catch (err) {
      error = `air sample screenshot unreadable: ${err && err.message ? err.message : String(err)}`;
    }
  }

  return {
    ok: exitCode === 0 && reportPass && Boolean(screenshotBytes),
    exitCode,
    screenshotBytes,
    screenshotPath: result ? result.screenshotPath : null,
    reportPath: result ? result.reportPath : null,
    report,
    error,
  };
}

/**
 * Parse capture CLI args (shared shape with compare.mjs).
 * Supports both `--flag value` and `--flag=value` forms in tests via
 * `parseCompareArgs`; here `parseCaptureArgs` mirrors air-demo's runner
 * parsing (space-separated) used by standalone capture invocations.
 */
export function parseCaptureArgs(argv = process.argv.slice(2)) {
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
      case '--url': options.url = next(); break;
      case '--chrome': options.chromePath = next(); break;
      case '--out': options.screenshotPath = next(); break;
      case '--width': options.width = Number(next()); break;
      case '--height': options.height = Number(next()); break;
      case '--dpr': options.dpr = Number(next()); break;
      case '--timeout-ms': options.timeoutMs = Number(next()); break;
      case '--settle-ms': options.settleMs = Number(next()); break;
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

export function formatCaptureHelp() {
  return [
    'Usage: node tools/air-visual-diff/capture.mjs [options]',
    '  --game <id>              Original game id served from games/<id>/site (default: brick-breaker)',
    '  --game-dir <dir>         Explicit original game site directory',
    '  --games-root <dir>       Games root for --game resolution (default: <audit>/../games)',
    '  --url <url>              Explicit page URL to capture (overrides --game serving)',
    '  --chrome <path>          Chrome executable (default: $CHROME or platform default)',
    '  --out <file.png>         Screenshot PNG path inside an out/ directory (default: out/air-visual-diff/<game>/original.png; reports/ and non-out paths refused)',
    '  --width <px>             Viewport width (default: 1000)',
    '  --height <px>            Viewport height (default: 900)',
    '  --dpr <n>              Device pixel ratio (default: 1)',
    '  --timeout-ms <ms>        Overall capture budget (default: 30000)',
    '  --settle-ms <ms>         Post-load settle wait (default: 1500)',
    '  --keep-profile           Keep temporary Chrome user-data-dir',
    '  --ignore-browser-locks   Skip .team lock/slot guard (testing only)',
    'Exit codes: 0 = captured, 1 = FAIL (fail-closed), 2 = usage/config refusal.',
  ].join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === MODULE_PATH) {
  (async () => {
    let options;
    try {
      options = parseCaptureArgs(process.argv.slice(2));
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      console.error(formatCaptureHelp());
      process.exit(2);
      return;
    }
    if (options.help) {
      console.log(formatCaptureHelp());
      process.exit(0);
      return;
    }
    if (!options.gameId && !options.gameDir && !options.url) options.gameId = 'brick-breaker';
    const gameId = options.gameId || 'brick-breaker';
    const outPath = options.screenshotPath
      || (Array.isArray(options.positional) && options.positional[0])
      || path.join(AUDIT_ROOT, 'out', 'air-visual-diff', gameId, 'original.png');
    try {
      assertVisualDiffPathAllowed(outPath, {
        gameId,
        gameDir: options.gameDir,
        gamesRoot: options.gamesRoot,
      });
    } catch (err) {
      console.error(err && err.message ? err.message : String(err));
      process.exit(2);
      return;
    }
    try {
      const result = await captureOriginalScreenshot({ ...options, gameId });
      if (!result.ok) {
        console.error(`capture failed: ${result.error}`);
        process.exit(1);
        return;
      }
      fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
      fs.writeFileSync(outPath, result.screenshotBytes);
      console.log(JSON.stringify({
        ok: true,
        gameId,
        url: result.url,
        entryFile: result.entryFile,
        chromeVersion: result.chromeVersion,
        screenshotBytes: result.screenshotBytes.byteLength,
        outPath: path.resolve(outPath),
      }, null, 2));
      process.exit(0);
    } catch (err) {
      if (err && typeof err.message === 'string' && /refusing to write|refusing to overwrite|gameId must/.test(err.message)) {
        console.error(err.message);
        process.exit(2);
        return;
      }
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    }
  })();
}
