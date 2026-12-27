import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  captureOriginalScreenshot,
  capturePageInChrome,
  captureAirSampleScreenshot,
  parseCaptureArgs,
  formatCaptureHelp,
  assertVisualDiffPathAllowed,
  startOriginalSiteServer,
  resolveOriginalEntryFile,
  applyCaptureDprToChromeArgs,
} from '../../tools/air-visual-diff/capture.mjs';
import { encodePng, decodePng } from '../../tools/air-gate/png-diff.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  createFakeSlot,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
  makeOriginalTiny,
  makePassingSample,
} from './fixtures.mjs';

function fakeDeps(overrides = {}) {
  return {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory: createFakeCdpFactory(),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
    ...overrides,
  };
}

test('capture: parseCaptureArgs covers flags and rejects unknowns', () => {
  const opts = parseCaptureArgs([
    '--game', 'fruit-ninja',
    '--out', 'out/x/original.png',
    '--width', '800',
    '--height', '600',
    '--dpr', '2',
    '--timeout-ms', '1234',
    '--settle-ms', '10',
  ]);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.equal(opts.screenshotPath, 'out/x/original.png');
  assert.equal(opts.width, 800);
  assert.equal(opts.dpr, 2);
  assert.equal(opts.settleMs, 10);
  assert.throws(() => parseCaptureArgs(['--bogus']), /unknown argument/);
  assert.ok(formatCaptureHelp().includes('--game'));
});

test('capture: applyCaptureDprToChromeArgs swaps the scale factor exactly once', () => {
  const out = applyCaptureDprToChromeArgs(['--force-device-scale-factor=1', '--headless=new'], 2);
  assert.deepEqual(out.filter((a) => a.startsWith('--force-device-scale-factor=')), ['--force-device-scale-factor=2']);
});

test('capture: assertVisualDiffPathAllowed refuses reports/ (any case) and non-out paths', () => {
  assert.throws(() => assertVisualDiffPathAllowed('C:/x/reports/shot.png'), /reports/);
  assert.throws(() => assertVisualDiffPathAllowed('C:/x/REPORTS/shot.png'), /reports/);
  assert.throws(() => assertVisualDiffPathAllowed('C:/x/a/Reports/b.png'), /reports/);
  assert.throws(() => assertVisualDiffPathAllowed('C:/any-dir/shot.png'), /outside an out\/ directory/);
  assert.equal(assertVisualDiffPathAllowed('C:/x/out/shot.png').endsWith('shot.png'), true);
});

test('capture: assertVisualDiffPathAllowed refuses protected inputs (game site, audit tools/src)', () => {
  const gamesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-games-'));
  try {
    const siteDir = path.join(gamesRoot, 'brick-breaker', 'site');
    fs.mkdirSync(siteDir, { recursive: true });
    assert.throws(
      () => assertVisualDiffPathAllowed(path.join(siteDir, 'out', 'shot.png'), { gameId: 'brick-breaker', gamesRoot }),
      /overwrite|protected/,
    );
    assert.throws(
      () => assertVisualDiffPathAllowed(path.join(gamesRoot, 'other', 'out', 'shot.png'), { gameId: 'brick-breaker', gamesRoot }),
      /overwrite|protected/,
    );
  } finally {
    fs.rmSync(gamesRoot, { recursive: true, force: true });
  }
});

test('capture: capturePageInChrome drives fake CDP end-to-end (navigate → screenshot)', async () => {
  const child = createFakeChromeChild();
  const cdpFactory = createFakeCdpFactory({
    onSend: (client, method) => {
      if (method === 'Page.navigate') client.emit('Page.loadEventFired', {});
    },
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 0,
    width: 800,
    height: 600,
    dpr: 2,
  }, {
    spawn: () => child,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
  });

  assert.ok(result.screenshotBytes && result.screenshotBytes.byteLength > 0);
  assert.equal(result.chromeVersion, 'Chrome/159.0');
  assert.equal(result.url, 'http://127.0.0.1:0/');
  const client = cdpFactory.created[0];
  assert.equal(client.closed, true);
  const methods = client.calls.map((c) => c.method);
  assert.ok(methods.includes('Target.getTargets'));
  assert.ok(methods.includes('Page.navigate'));
  assert.ok(methods.includes('Page.captureScreenshot'));
  const emulation = client.calls.find((c) => c.method === 'Emulation.setDeviceMetricsOverride');
  assert.deepEqual(emulation.params, { width: 800, height: 600, deviceScaleFactor: 2, mobile: false });
});

test('capture: capturePageInChrome collects console/page errors through CDP events', async () => {
  const cdpFactory = createFakeCdpFactory({
    onSend: (client, method) => {
      if (method === 'Page.navigate') {
        client.emit('Page.loadEventFired', {});
        client.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'synthetic console error' }] });
        client.emit('Runtime.exceptionThrown', {
          exceptionDetails: { text: 'Uncaught synthetic', exception: { description: 'TypeError: synthetic boom' } },
        });
      }
    },
  });
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 0,
  }, {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
  });
  assert.deepEqual(result.consoleMessages.map((m) => m.text), ['synthetic console error']);
  assert.equal(result.pageErrors.length, 1);
  assert.equal(result.pageErrors[0].text, 'TypeError: synthetic boom');
});

test('capture: capturePageInChrome preserves partial evidence when a CDP step fails', async () => {
  const failingFactory = () => {
    const client = createFakeCdpFactory()('ws://fake', {});
    const originalSend = client.send.bind(client);
    client.send = async (method, params, sessionId) => {
      if (method === 'Page.navigate') throw new Error('navigate exploded');
      return originalSend(method, params, sessionId);
    };
    return client;
  };
  await assert.rejects(
    () => capturePageInChrome({
      chromePath: 'C:/fake/chrome.exe',
      url: 'http://127.0.0.1:0/',
      timeoutMs: 5000,
      settleMs: 0,
    }, {
      spawn: () => createFakeChromeChild(),
      fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
      cdpFactory: failingFactory,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      WebSocket: class FakeWebSocket {},
    }),
    (err) => {
      assert.match(err.message, /navigate exploded/);
      assert.ok(err.partial && typeof err.partial === 'object');
      assert.ok(Array.isArray(err.partial.consoleMessages));
      return true;
    },
  );
});

test('capture: captureOriginalScreenshot succeeds via injected capture + slot + server fakes', async () => {
  const slot = createFakeSlot();
  let serverClosed = 0;
  const result = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    gameDir: '/fake/games/brick-breaker/site',
    width: 8,
    height: 8,
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => slot,
    startOriginalSiteServer: async () => ({
      url: 'http://127.0.0.1:0',
      close: async () => { serverClosed += 1; },
    }),
    captureFn: async (opts) => {
      assert.equal(opts.url, 'http://127.0.0.1:0/');
      assert.equal(opts.width, 8);
      return makeFakeCaptureResult();
    },
  });
  assert.equal(result.ok, true);
  assert.ok(result.screenshotBytes.byteLength > 0);
  assert.equal(slot.state.released, 1);
  assert.equal(serverClosed, 1);
});

test('capture: captureOriginalScreenshot fails closed on slot refusal and missing screenshot', async () => {
  const refused = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => createFakeSlot({ ok: false, reason: 'chrome.lock exists' }),
    captureFn: async () => { throw new Error('must not be called'); },
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /browser-slot-guard-refused/);

  const empty = await captureOriginalScreenshot({
    gameId: 'brick-breaker',
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    acquireBrowserSlot: async () => createFakeSlot(),
    captureFn: async () => ({ ...makeFakeCaptureResult(), screenshotBytes: new Uint8Array(0) }),
  });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /screenshot missing/);
});

test('capture: captureAirSampleScreenshot reads runner screenshot bytes from disk', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-air-'));
  try {
    const shotPath = path.join(tmpDir, 'out', 'air-sample-runner', 'screenshot.png');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    const bytes = encodePng(makeOriginalTiny());
    fs.writeFileSync(shotPath, bytes);
    const result = await captureAirSampleScreenshot({
      gameId: 'brick-breaker',
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      env: {},
    }, {
      runSampleFn: async (opts) => {
        assert.equal(opts.gameId, 'brick-breaker');
        return {
          exitCode: 0,
          screenshotPath: shotPath,
          reportPath: path.join(tmpDir, 'out', 'report.json'),
          report: { pass: true, ok: true, screenshot: { present: true, byteLength: bytes.byteLength } },
        };
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.screenshotBytes, bytes);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('capture: captureAirSampleScreenshot fails closed when the runner screenshot is missing', async () => {
  const result = await captureAirSampleScreenshot({
    gameId: 'brick-breaker',
  }, {
    runSampleFn: async () => ({
      exitCode: 0,
      screenshotPath: '/definitely/missing/screenshot.png',
      reportPath: '/fake/report.json',
      report: { pass: true, screenshot: { present: false } },
    }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /missing/);
});

test('capture: startOriginalSiteServer serves the entry and blocks traversal', async () => {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-site-'));
  const server = await startOriginalSiteServer({ gameDir: siteDir });
  try {
    fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><title>x</title>', 'utf8');
    fs.writeFileSync(path.join(siteDir, 'game.js'), 'globalThis.__x = 1;', 'utf8');
    const home = await fetch(`${server.url}/`);
    assert.equal(home.status, 200);
    assert.match(await home.text(), /title/);
    const script = await fetch(`${server.url}/game.js`);
    assert.equal(script.status, 200);
    assert.match(await script.text(), /__x/);
    const traversal = await fetch(`${server.url}/%2e%2e/secret.txt`);
    assert.equal(traversal.status, 404);
    const post = await fetch(`${server.url}/`, { method: 'POST' });
    assert.equal(post.status, 405);
  } finally {
    await server.close();
    fs.rmSync(siteDir, { recursive: true, force: true });
  }
});

test('capture: resolveOriginalEntryFile prefers index.html, then lowpoly entry, then game.html', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-visual-diff-entry-'));
  try {
    const gameDir = path.join(root, 'brick-breaker', 'site');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'brick-breaker', 'lowpoly.json'), JSON.stringify({ entry: 'game.html' }), 'utf8');
    fs.writeFileSync(path.join(gameDir, 'game.html'), '<html></html>', 'utf8');
    assert.equal(resolveOriginalEntryFile(gameDir), path.join(gameDir, 'game.html'));
    fs.writeFileSync(path.join(gameDir, 'index.html'), '<html></html>', 'utf8');
    assert.equal(resolveOriginalEntryFile(gameDir), path.join(gameDir, 'index.html'));
    fs.rmSync(path.join(gameDir, 'index.html'));
    fs.rmSync(path.join(gameDir, 'game.html'));
    assert.equal(resolveOriginalEntryFile(gameDir), path.join(gameDir, 'index.html'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('capture: fake CDP screenshot fixture round-trips to the tiny image', () => {
  const bytes = encodePng(makeOriginalTiny());
  const decoded = decodePng(bytes);
  assert.equal(decoded.width, 8);
  assert.equal(decoded.height, 8);
  // Pixel (1,1) is white in the tiny fixture.
  const at = (1 * 8 + 1) * 4;
  assert.equal(decoded.data[at], 255);
  assert.equal(decoded.data[at + 1], 255);
  void makePassingSample;
  void fakeDeps;
});
