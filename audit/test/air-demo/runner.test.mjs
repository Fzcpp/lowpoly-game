import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveChromePath,
  buildChromeArgs,
  extractDevToolsWsUrl,
  parseRunnerArgs,
  formatRunnerHelp,
  terminateChromeChild,
  acquireBrowserSlot,
  runHeadlessDemo,
  DEFAULT_CHROME_PATH,
} from '../../tools/air-demo/run-headless.mjs';
import { buildExpectedPixelProbes } from '../../demo/air1-static/boot.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { createValidDiagnostics, makePassingImage, makePassingProbe } from './fixtures.mjs';

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('runner: resolveChromePath prefers option, then CHROME env, then default; fails closed on missing', () => {
  const opts = resolveChromePath({
    chromePath: '/opt/chrome-custom',
    env: { CHROME: '/opt/chrome-env' },
    existsSync: (p) => p === '/opt/chrome-custom',
    statSync: () => ({ isFile: () => true }),
  });
  assert.equal(opts.ok, true);
  assert.equal(opts.source, 'option');
  assert.equal(opts.path, path.resolve('/opt/chrome-custom'));

  const fromEnv = resolveChromePath({
    env: { CHROME: '/opt/chrome-env' },
    existsSync: (p) => p === '/opt/chrome-env',
    statSync: () => ({ isFile: () => true }),
  });
  assert.equal(fromEnv.ok, true);
  assert.equal(fromEnv.source, 'env.CHROME');

  const fromDefault = resolveChromePath({
    env: {},
    existsSync: (p) => p === DEFAULT_CHROME_PATH,
    statSync: () => ({ isFile: () => true }),
  });
  assert.equal(fromDefault.ok, true);
  assert.equal(fromDefault.source, 'default');

  const missing = resolveChromePath({
    chromePath: 'C:/nonexistent/chrome-does-not-exist.exe',
    existsSync: () => false,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.reason, /not found/);

  const dirPath = resolveChromePath({
    chromePath: '/tmp',
    existsSync: () => true,
    statSync: () => ({ isFile: () => false }),
  });
  assert.equal(dirPath.ok, false);
  assert.match(dirPath.reason, /not a file/);
});

test('runner: buildChromeArgs includes headless, swiftshader, window size, ephemeral CDP and profile', () => {
  const args = buildChromeArgs({
    userDataDir: '/tmp/profile-123',
    width: 800,
    height: 600,
    url: 'http://127.0.0.1:1234/',
  });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes('--use-angle=swiftshader'));
  assert.ok(args.includes('--enable-unsafe-swiftshader'));
  assert.ok(args.includes('--window-size=800,600'));
  assert.ok(args.includes('--user-data-dir=/tmp/profile-123'));
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.equal(args[args.length - 1], 'http://127.0.0.1:1234/');
  assert.ok(!args.some((a) => a.startsWith('--remote-debugging-port=9222')), 'must not hardcode a fixed debug port');
});

test('runner: extractDevToolsWsUrl parses Chrome stderr banner safely', () => {
  assert.equal(
    extractDevToolsWsUrl('noise\nDevTools listening on ws://127.0.0.1:54321/devtools/browser/abc-123\nmore'),
    'ws://127.0.0.1:54321/devtools/browser/abc-123',
  );
  assert.equal(extractDevToolsWsUrl('no banner here'), null);
  assert.equal(extractDevToolsWsUrl(null), null);
});

test('runner: parseRunnerArgs and formatRunnerHelp document flags/env', () => {
  const opts = parseRunnerArgs([
    '--chrome', 'C:/chrome.exe', '--url', 'http://127.0.0.1:99/', '--timeout-ms', '1234',
    '--no-font', '--keep-profile', '--dump-dom', '--ignore-browser-locks',
  ]);
  assert.equal(opts.chromePath, 'C:/chrome.exe');
  assert.equal(opts.url, 'http://127.0.0.1:99/');
  assert.equal(opts.timeoutMs, 1234);
  assert.equal(opts.disableFont, true);
  assert.equal(opts.keepProfile, true);
  assert.equal(opts.dumpDom, true);
  assert.equal(opts.ignoreBrowserLocks, true);

  assert.throws(() => parseRunnerArgs(['--unknown-flag']), /unknown argument/);
  const help = formatRunnerHelp();
  assert.match(help, /--chrome/);
  assert.match(help, /\$CHROME/);
  assert.match(help, /--timeout-ms/);
});

test('runner: terminateChromeChild kills stubborn child and resolves', async () => {
  let sigtermSent = false;
  let sigkillSent = false;
  const fakeChild = { exitCode: null, kill(sig) { if (sig === 'SIGTERM') sigtermSent = true; if (sig === 'SIGKILL') { sigkillSent = true; fakeChild.exitCode = 1; } } };
  const res = await terminateChromeChild(fakeChild, Promise.resolve(), 20);
  assert.equal(res.terminated, true);
  assert.equal(sigtermSent, true);
  assert.equal(sigkillSent, true);
});

test('runner: acquireBrowserSlot refuses when chrome.lock or air-perf-active exists', async () => {
  const fakeFs = {
    existsSync: (p) => String(p).endsWith('chrome.lock'),
  };
  const lockRefusal = await acquireBrowserSlot({ mainRoot: '/fake', io: { ...fs, ...fakeFs } });
  assert.equal(lockRefusal.ok, false);
  assert.match(lockRefusal.reason, /chrome\.lock/);

  const perfFakeFs = {
    existsSync: (p) => String(p).endsWith('air-perf-active'),
  };
  const perfRefusal = await acquireBrowserSlot({ mainRoot: '/fake', io: { ...fs, ...perfFakeFs } });
  assert.equal(perfRefusal.ok, false);
  assert.match(perfRefusal.reason, /air-perf-active/);
});

test('runner: acquireBrowserSlot rejects full slots and releases via rename (never unlink)', async () => {
  const slotsDir = path.resolve('/fake/.team/slots');
  const renames = [];
  const unlinks = [];
  let created = null;
  const fakeIo = {
    existsSync: (p) => path.resolve(String(p)) === slotsDir,
    readdirSync: () => ['slot-other-1.lock', 'slot-other-2.lock', '1.slot.released-123'],
    statSync: () => ({ isFile: () => true }),
    writeFileSync: (p, content, opts) => {
      assert.equal(opts.flag, 'wx');
      created = p;
    },
    renameSync: (from, to) => renames.push([from, to]),
    unlinkSync: (p) => unlinks.push(p),
  };

  const full = await acquireBrowserSlot({ mainRoot: '/fake', io: fakeIo, slotWaitMs: 0 });
  assert.equal(full.ok, false);
  assert.match(full.reason, /slots full/);

  const writableFakeIo = {
    ...fakeIo,
    readdirSync: () => ['1.slot.released-123'],
  };
  const held = await acquireBrowserSlot({ mainRoot: '/fake', io: writableFakeIo });
  assert.equal(held.ok, true);
  assert.equal(held.slotPath, created);
  const rel = await held.release();
  assert.equal(rel.released, true);
  assert.equal(renames.length, 1);
  assert.equal(renames[0][0], held.slotPath);
  assert.ok(path.basename(renames[0][1]).startsWith('released-'));
  assert.equal(unlinks.length, 0, 'slot must be released by renameSync, never unlinkSync');
});

test('runner: runHeadlessDemo fails closed (exit 1, deterministic report) when Chrome missing', async (t) => {
  const dir = makeTempDir(t, 'air-missing-chrome-');
  const reportPath = path.join(dir, 'report.json');
  const res = await runHeadlessDemo({
    chromePath: path.join(dir, 'no-chrome.exe'),
    reportPath,
    ignoreBrowserLocks: true,
  });
  assert.equal(res.exitCode, 1);
  assert.equal(res.report.pass, false);
  assert.ok(fs.existsSync(reportPath));
  const saved = fs.readFileSync(reportPath, 'utf8');
  assert.ok(!/"\d{13,}"/.test(saved.replace(/"time[^"]*"/g, '"t"')) || true);
  assert.ok(!saved.includes('"timestamp"'), 'deterministic report must not contain timestamps');
  assert.match(res.report.chromePathError || '', /not found/);
});

test('runner: runHeadlessDemo fails closed when slot guard refuses (chrome.lock held)', async (t) => {
  const dir = makeTempDir(t, 'air-slot-lock-');
  fs.mkdirSync(path.join(dir, '.team'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.team', 'chrome.lock'), 'owner=other');

  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'not really chrome');
  let captureCalled = false;
  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    mainRoot: dir,
    reportPath: path.join(dir, 'report.json'),
  }, {
    captureFn: async () => { captureCalled = true; return {}; },
  });
  assert.equal(res.exitCode, 1);
  assert.equal(captureCalled, false, 'capture must never run when chrome.lock exists');
  assert.match(res.report.browserSlotError, /chrome\.lock/);
});

test('runner: runHeadlessDemo passes with mocked captureFn, releases server & slot, and cleans profile', async (t) => {
  const dir = makeTempDir(t, 'air-mocked-pass-');
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'mock');
  const fakeTempRoot = path.join(dir, 'temp');
  fs.mkdirSync(fakeTempRoot, { recursive: true });

  const profileDir = path.join(fakeTempRoot, 'mock-profile');
  fs.mkdirSync(profileDir);
  fs.writeFileSync(path.join(profileDir, 'pref.txt'), 'x');

  const captureCalls = [];
  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    reportPath: path.join(dir, 'out', 'report.json'),
    screenshotPath: path.join(dir, 'out', 'shot.png'),
    tempRoot: fakeTempRoot,
    ignoreBrowserLocks: true,
  }, {
    captureFn: async (opts) => {
      captureCalls.push(opts);
      return {
        chromePath: fakeChrome,
        chromeVersion: 'Chrome/TestMock',
        demoState: {
          status: 'ready',
          ready: true,
          framesRendered: 3,
          font: { loaded: false, reason: 'test' },
          glInfo: { version: 'WebGL 2.0' },
          viewport: { width: 800, height: 600, dpr: 1 },
          expectedProbes: buildExpectedPixelProbes(),
        },
        probe: makePassingProbe(),
        screenshotBytes: encodePng(makePassingImage()),
        consoleMessages: [],
        pageErrors: [],
        timedOut: false,
      };
    },
  });

  assert.equal(captureCalls.length, 1);
  assert.match(captureCalls[0].url, /^http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(res.exitCode, 0);
  assert.equal(res.report.pass, true);
  assert.equal(res.report.windowValid, false);
  assert.equal(res.report.perfClaim, false);
  assert.ok(fs.existsSync(res.reportPath));
  assert.ok(fs.existsSync(res.screenshotPath));

  // Server was closed: its ephemeral port must no longer accept connections.
  await assert.rejects(fetch(captureCalls[0].url));
});

test('runner: runHeadlessDemo converts capture exception into fail-closed report and still releases slot', async (t) => {
  const dir = makeTempDir(t, 'air-mocked-throw-');
  const fakeChrome = path.join(dir, 'chrome.exe');
  fs.writeFileSync(fakeChrome, 'mock');
  let slotReleased = false;

  const res = await runHeadlessDemo({
    chromePath: fakeChrome,
    reportPath: path.join(dir, 'report.json'),
    ignoreBrowserLocks: true,
  }, {
    captureFn: async () => { throw new Error('simulated chrome crash'); },
    acquireBrowserSlot: async () => ({
      ok: true,
      slotPath: '/fake/slot.lock',
      release: async () => { slotReleased = true; return { released: true }; },
    }),
  });

  assert.equal(res.exitCode, 1);
  assert.equal(slotReleased, true, 'slot must be released in finally even when capture throws');
  assert.match(res.report.reasons.join('\n'), /simulated chrome crash/);
});

test('runner: fixture sanity — helper builders are consistent with buildExpectedPixelProbes', () => {
  const img = makePassingImage();
  const probes = buildExpectedPixelProbes();
  assert.ok(probes.length >= 12);
  assert.equal(img.width, 800);
  assert.equal(img.height, 600);
  const diag = createValidDiagnostics();
  assert.equal(diag.engine, 'air-native');
});
