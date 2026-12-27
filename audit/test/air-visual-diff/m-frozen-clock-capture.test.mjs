// M939: frozen-clock (virtual time) parity flag for original capture.
// Pure-Node fake-CDP + `vm` tests — no real Chrome is launched. The emitted
// init-script source is executed inside a Node `vm` sandbox with mock
// performance/Date/requestAnimationFrame to verify the exact virtual-time
// math deterministically.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  capturePageInChrome,
  parseCaptureArgs,
  formatCaptureHelp,
  buildFrozenClockInitScript,
  resolveFrozenClockOptions,
  parseFrozenClockSeed,
  FROZEN_CLOCK_DEFAULT_SEED_MS,
  FROZEN_CLOCK_MAX_MS,
} from '../../tools/air-visual-diff/capture.mjs';
import {
  parseCompareArgs,
  formatCompareHelp,
  runVisualDiffCompare,
} from '../../tools/air-visual-diff/compare.mjs';
import {
  createFakeChromeChild,
  createFakeCdpFactory,
  makeSpecLoadEvents,
  makeFakeCaptureResult,
  makeFakeAirCaptureResult,
} from './fixtures.mjs';

function fakeDeps(cdpFactory, overrides = {}) {
  return {
    spawn: () => createFakeChromeChild(),
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ Browser: 'Chrome/159.0' }) }),
    cdpFactory,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    WebSocket: class FakeWebSocket {},
    ...overrides,
  };
}

function frozenCdpFactory(overrides = {}) {
  return createFakeCdpFactory({
    navigateResult: { frameId: 'frame-main', loaderId: 'L1' },
    navigateEvents: makeSpecLoadEvents('frame-main', 'L1'),
    ...overrides,
  });
}

/**
 * Execute the production init script in a `vm` sandbox whose host rAF is a
 * recorded queue (callbacks fire only when the test flushes them, exactly
 * like the compositor deferring presentation). Returns the sandbox global.
 */
function runInitScriptInVm(seedMs) {
  const hostQueue = [];
  const sandbox = {
    performance: { now: () => 99999 },
    requestAnimationFrame: (cb) => { hostQueue.push(cb); return hostQueue.length; },
    cancelAnimationFrame: () => {},
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.Date = Date;
  vm.createContext(sandbox);
  vm.runInContext(buildFrozenClockInitScript(seedMs), sandbox);
  return { sandbox, hostQueue };
}

// ---------------------------------------------------------------- CLI parse

test('m939 capture: --frozen-clock bare pins at the documented default seed 0', () => {
  assert.deepEqual(parseCaptureArgs(['--frozen-clock']), { frozenClockMs: FROZEN_CLOCK_DEFAULT_SEED_MS });
  assert.equal(FROZEN_CLOCK_DEFAULT_SEED_MS, 0);
});

test('m939 capture: --frozen-clock <seed>, =<seed> and --freeze-clock parse', () => {
  assert.equal(parseCaptureArgs(['--frozen-clock', '1000']).frozenClockMs, 1000);
  assert.equal(parseCaptureArgs(['--frozen-clock=250']).frozenClockMs, 250);
  assert.equal(parseCaptureArgs(['--freeze-clock']).frozenClockMs, 0);
});

test('m939 capture: --frozen-clock followed by another flag stays bare (no value theft)', () => {
  const opts = parseCaptureArgs(['--frozen-clock', '--width', '800']);
  assert.equal(opts.frozenClockMs, 0);
  assert.equal(opts.width, 800);
});

test('m939 capture: --frozen-clock refuses junk and out-of-range seeds', () => {
  assert.throws(() => parseCaptureArgs(['--frozen-clock=abc']), /--frozen-clock must be a finite number >= 0/);
  assert.throws(() => parseCaptureArgs(['--frozen-clock', '-5']), /--frozen-clock must be a finite number >= 0/);
  assert.throws(() => parseCaptureArgs(['--frozen-clock', '99999999']), /<= 3600000/);
  assert.throws(() => parseFrozenClockSeed(''), /finite number >= 0/);
  assert.throws(() => parseFrozenClockSeed(Number.NaN), /finite number >= 0/);
  assert.equal(parseFrozenClockSeed(FROZEN_CLOCK_MAX_MS), FROZEN_CLOCK_MAX_MS);
});

test('m939 capture: --advance-ms / --virtual-step-ms parse finite numbers, junk throws', () => {
  const opts = parseCaptureArgs(['--advance-ms', '4000', '--virtual-step-ms', '16']);
  assert.equal(opts.advanceMs, 4000);
  assert.equal(opts.virtualStepMs, 16);
  assert.throws(() => parseCaptureArgs(['--advance-ms', 'abc']), /--advance-ms must be a finite number/);
  assert.throws(() => parseCaptureArgs(['--virtual-step-ms', 'abc']), /--virtual-step-ms must be a finite number/);
});

test('m939 capture: resolveFrozenClockOptions is null without the flag and validates when present', () => {
  assert.equal(resolveFrozenClockOptions({}, 1500), null);
  assert.equal(resolveFrozenClockOptions({ settleMs: 10 }, 1500), null);
  assert.deepEqual(
    resolveFrozenClockOptions({ frozenClockMs: 1000 }, 1500),
    { seedMs: 1000, advanceMs: 1500, stepMs: 16 },
  );
  assert.deepEqual(
    resolveFrozenClockOptions({ frozenClockMs: 1000, advanceMs: 4000, virtualStepMs: 16 }, 1500),
    { seedMs: 1000, advanceMs: 4000, stepMs: 16 },
  );
  assert.deepEqual(
    resolveFrozenClockOptions({ advanceMs: 500 }, 1500),
    { seedMs: 0, advanceMs: 500, stepMs: 16 },
  );
  assert.throws(() => resolveFrozenClockOptions({ frozenClockMs: -1 }), /frozenClockMs must be a finite number >= 0/);
  assert.throws(() => resolveFrozenClockOptions({ frozenClockMs: 1000, advanceMs: -1 }), /advanceMs must be a finite number >= 0/);
  assert.throws(() => resolveFrozenClockOptions({ frozenClockMs: 1000, virtualStepMs: 0 }), /virtualStepMs must be a finite number > 0/);
});

test('m939 capture help documents the frozen-clock flags', () => {
  const help = formatCaptureHelp();
  assert.ok(help.includes('--frozen-clock'));
  assert.ok(help.includes('--advance-ms'));
  assert.ok(help.includes('--virtual-step-ms'));
});

// ------------------------------------------------------------ init script vm

test('m939 vm: init script pins performance.now/Date.now/new Date() at the seed', () => {
  const { sandbox } = runInitScriptInVm(1000);
  assert.equal(sandbox.performance.now(), 1000);
  assert.equal(sandbox.Date.now(), 1000);
  assert.equal(new sandbox.Date().getTime(), 1000);
  assert.equal(sandbox.window.__virtualNow(), 1000);
});

test('m939 vm: rAF callbacks receive the virtual timestamp and re-queue per step', () => {
  const { sandbox } = runInitScriptInVm(1000);
  const seen = [];
  sandbox.requestAnimationFrame((t) => {
    seen.push(t);
    sandbox.requestAnimationFrame((t2) => seen.push(t2));
  });
  assert.equal(sandbox.window.__pendingRaf(), 1);
  assert.equal(sandbox.window.__advanceVirtual(16), 1);
  assert.deepEqual(seen, [1016]);
  assert.equal(sandbox.window.__pendingRaf(), 1);
  assert.equal(sandbox.window.__advanceVirtual(84), 1);
  assert.deepEqual(seen, [1016, 1100]);
  assert.equal(sandbox.window.__virtualNow(), 1100);
  assert.equal(sandbox.performance.now(), 1100);
  assert.equal(sandbox.Date.now(), 1100);
});

test('m939 vm: cancelAnimationFrame drops the queued callback', () => {
  const { sandbox } = runInitScriptInVm(0);
  const seen = [];
  const id = sandbox.requestAnimationFrame(() => seen.push('fired'));
  assert.equal(sandbox.window.__pendingRaf(), 1);
  sandbox.cancelAnimationFrame(id);
  assert.equal(sandbox.window.__pendingRaf(), 0);
  assert.equal(sandbox.window.__advanceVirtual(16), 0);
  assert.deepEqual(seen, []);
});

test('m939 vm: __advanceVirtual refuses negative/junk deltas without moving the clock', () => {
  const { sandbox } = runInitScriptInVm(1000);
  assert.throws(() => sandbox.window.__advanceVirtual(-1), /finite >= 0/);
  assert.throws(() => sandbox.window.__advanceVirtual('abc'), /finite >= 0/);
  assert.equal(sandbox.window.__virtualNow(), 1000);
});

test('m939 vm: callback errors are recorded, never thrown into the page loop', () => {
  const { sandbox } = runInitScriptInVm(0);
  sandbox.requestAnimationFrame(() => { throw new Error('boom'); });
  let fired = -1;
  assert.doesNotThrow(() => { fired = sandbox.window.__advanceVirtual(16); });
  assert.equal(fired, 1);
  assert.deepEqual([...sandbox.window.__virtualClockErrors], ['boom']);
});

// ------------------------------------------------------------- fake-CDP flow

test('m939 capture: without the flag NO init script is emitted and the legacy settle sleep runs', async () => {
  const cdpFactory = frozenCdpFactory();
  const sleeps = [];
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 1500,
  }, fakeDeps(cdpFactory, {
    sleep: (ms) => { sleeps.push(ms); return new Promise((r) => setTimeout(r, Math.min(ms, 5))); },
  }));
  assert.equal(result.ok, true);
  assert.equal(result.frozenClock, undefined);
  const client = cdpFactory.created[0];
  const methods = client.calls.map((c) => c.method);
  assert.equal(methods.includes('Page.addScriptToEvaluateOnNewDocument'), false);
  assert.equal(client.calls.some((c) => String(c.params.expression || '').includes('__advanceVirtual')), false);
  assert.ok(sleeps.includes(1500), 'legacy settle sleep must run unchanged');
});

test('m939 capture: with the flag the init script lands BEFORE Page.navigate', async () => {
  const cdpFactory = frozenCdpFactory();
  const sleeps = [];
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 1500,
    frozenClockMs: 1000,
    advanceMs: 160,
    virtualStepMs: 16,
  }, fakeDeps(cdpFactory, {
    sleep: (ms) => { sleeps.push(ms); return new Promise((r) => setTimeout(r, Math.min(ms, 5))); },
  }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.frozenClock, { seedMs: 1000, advanceMs: 160, stepMs: 16 });
  const client = cdpFactory.created[0];
  const methods = client.calls.map((c) => c.method);
  const initIdx = methods.indexOf('Page.addScriptToEvaluateOnNewDocument');
  const navIdx = methods.indexOf('Page.navigate');
  assert.ok(initIdx !== -1, 'init script must be emitted');
  assert.ok(navIdx !== -1 && initIdx < navIdx, 'init script must precede navigation');
  const initCall = client.calls[initIdx];
  assert.equal(initCall.sessionId, 'fake-session-1');
  assert.ok(String(initCall.params.source).includes('var vnow = 1000;'));
  assert.ok(String(initCall.params.source).includes('__advanceVirtual'));
  // The legacy real settle sleep is replaced by the virtual pump.
  assert.equal(sleeps.includes(1500), false);
});

test('m939 capture: virtual advance pumps advanceMs in stepMs steps totalling exactly advanceMs', async () => {
  const cdpFactory = frozenCdpFactory();
  await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 1500,
    frozenClockMs: 1000,
    advanceMs: 100,
    virtualStepMs: 16,
  }, fakeDeps(cdpFactory));
  const client = cdpFactory.created[0];
  const advances = client.calls
    .filter((c) => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('__advanceVirtual'))
    .map((c) => Number(String(c.params.expression).match(/__advanceVirtual\(([^)]+)\)/)?.[1]));
  // 100 = 16*6 + 4: six full steps plus an exact remainder.
  assert.deepEqual(advances, [16, 16, 16, 16, 16, 16, 4]);
  assert.equal(advances.reduce((a, b) => a + b, 0), 100);
});

test('m939 capture: advanceMs defaults to the settleMs value when only the seed is given', async () => {
  const cdpFactory = frozenCdpFactory();
  const result = await capturePageInChrome({
    chromePath: 'C:/fake/chrome.exe',
    url: 'http://127.0.0.1:0/',
    timeoutMs: 5000,
    settleMs: 32,
    frozenClockMs: 7,
  }, fakeDeps(cdpFactory));
  assert.deepEqual(result.frozenClock, { seedMs: 7, advanceMs: 32, stepMs: 16 });
  const client = cdpFactory.created[0];
  const initCall = client.calls.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument');
  assert.ok(String(initCall.params.source).includes('var vnow = 7;'));
  const advances = client.calls
    .filter((c) => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('__advanceVirtual'));
  assert.equal(advances.length, 2);
});

// ------------------------------------------------------------------- compare

test('m939 compare: CLI parses --frozen-clock/--advance-ms/--virtual-step-ms and refuses junk', () => {
  assert.deepEqual(parseCompareArgs(['--frozen-clock']), { frozenClockMs: 0 });
  const opts = parseCompareArgs(['--frozen-clock', '1000', '--advance-ms', '4000', '--virtual-step-ms', '16']);
  assert.equal(opts.frozenClockMs, 1000);
  assert.equal(opts.advanceMs, 4000);
  assert.equal(opts.virtualStepMs, 16);
  assert.equal(parseCompareArgs(['--frozen-clock=250']).frozenClockMs, 250);
  assert.equal(parseCompareArgs(['--freeze-clock']).frozenClockMs, 0);
  assert.throws(() => parseCompareArgs(['--frozen-clock=abc']), /--frozen-clock must be a finite number >= 0/);
  assert.throws(() => parseCompareArgs(['--advance-ms', 'abc']), /--advance-ms must be a finite number/);
  assert.throws(() => parseCompareArgs(['--virtual-step-ms', 'abc']), /--virtual-step-ms must be a finite number/);
  const help = formatCompareHelp();
  assert.ok(help.includes('--frozen-clock'));
  assert.ok(help.includes('--advance-ms'));
});

test('m939 compare: forwards the frozen clock to BOTH arms on the same seed', async () => {
  const seen = { original: null, air: null };
  const result = await runVisualDiffCompare({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 4000,
    virtualStepMs: 16,
    outDir: 'out/m939-forward-check',
  }, {
    captureOriginalFn: async (opts) => { seen.original = opts; return makeFakeCaptureResult(); },
    captureAirFn: async (opts) => { seen.air = opts; return makeFakeAirCaptureResult(); },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(seen.original.frozenClockMs, 1000);
  assert.equal(seen.original.advanceMs, 4000);
  assert.equal(seen.original.virtualStepMs, 16);
  assert.equal(seen.air.frozenClockMs, 1000);
  assert.equal(result.report.capture.air.frozenClockMs, 1000);
});

test('m939 compare: without the flag neither arm receives frozen options (legacy path)', async () => {
  const seen = { original: null, air: null };
  const result = await runVisualDiffCompare({
    gameId: 'brick-breaker',
    outDir: 'out/m939-forward-check-legacy',
  }, {
    captureOriginalFn: async (opts) => { seen.original = opts; return makeFakeCaptureResult(); },
    captureAirFn: async (opts) => { seen.air = opts; return makeFakeAirCaptureResult(); },
  });
  assert.equal(result.exitCode, 0);
  assert.equal('frozenClockMs' in seen.original, false);
  assert.equal('advanceMs' in seen.original, false);
  assert.equal('virtualStepMs' in seen.original, false);
  assert.equal('frozenClockMs' in seen.air, false);
  assert.equal(result.report.capture.air.frozenClockMs, undefined);
});

test('m939 compare: invalid programmatic frozen options fail as usage refusal before capture', async () => {
  let captureCalled = false;
  await assert.rejects(
    () => runVisualDiffCompare({
      gameId: 'brick-breaker',
      frozenClockMs: -1,
      outDir: 'out/m939-forward-check-junk',
    }, {
      captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      captureAirFn: async () => makeFakeAirCaptureResult(),
    }),
    /frozenClockMs must be a finite number >= 0/,
  );
  assert.equal(captureCalled, false);
  await assert.rejects(
    () => runVisualDiffCompare({
      gameId: 'brick-breaker',
      advanceMs: -1,
      outDir: 'out/m939-forward-check-junk2',
    }, {
      captureOriginalFn: async () => { captureCalled = true; return makeFakeCaptureResult(); },
      captureAirFn: async () => makeFakeAirCaptureResult(),
    }),
    /advanceMs must be a finite number >= 0/,
  );
  assert.equal(captureCalled, false);
});
