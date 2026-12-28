// M1485: frozen-clock post-steps pump alignment (pure Node, NO Chrome).
//
// M1457 dual-arm gameplay gates proved the AIR frozen arm clicked at
// seed + minGameAgeMs (after pumping the full horizon BEFORE steps) and then
// wall-slept `wait` steps without advancing the frozen game clock, while the
// original Chrome arm clicks at seed, pumps virtual ms during wait/click-
// settle steps and pumps advanceMs after the steps. This file pins the fix
// with pure-Node fakes (real browser-boot + fake page globals/host, fake CDP):
//   1. planFrozenStepsTimeline matches the original capture sequence exactly
//      (brick-breaker 1000 -> click@1000 -> wait 900 -> 1900 -> +2000 = 3900;
//      random-dice 1000 -> wait 2000 -> click@3000 -> wait 1200 -> 4200 ->
//      +2000 = 6200; zero-step cells preSteps == postSteps == seed + advance);
//   2. the readiness horizon (minGameAgeMs) lands exactly on the target in
//      16ms chunks plus shortened final remainder (900 -> 56 x 16 + 4,
//      1234 -> 77 x 16 + 2) with 0ms overshoot and no post-target host tick;
//   3. wait / click-settle steps pump the frozen virtual clock in exact
//      16ms+remainder chunks instead of wall-sleeping; a game world that
//      transitions at click time runs the full post-click callback count at
//      exact relative virtual timestamps (crossy-road repro);
//   4. after steps the exact remaining delta to postStepsVirtualTarget is
//      pumped (final horizon error 0ms for non-multiples of 16 and 0/16),
//      one presenting render runs at the reached instant, and the host loop
//      stays paused for the screenshot;
//   5. explicit `advance` steps inside the sequence are accounted for (no
//      double-pump) and zero-step cells keep the pre-M1485 single-pump shape;
//   6. capture.mjs buildAirArmOptions / captureAirSampleScreenshot and
//      run-sample option resolution/CLI forward preStepsMinGameAgeMs +
//      postStepsVirtualTarget + virtualTimeline consistently.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
} from '../air-web-boot/helpers.mjs';
import {
  bootSampleInPage,
  createControllableClock,
  createFrozenFrameDriver,
  pumpFrozenVirtualClock,
  planFrozenStepsTimeline as planFromBrowserBoot,
  frozenVirtualPumpDeltas as deltasFromBrowserBoot,
  GAME_AGE_PUMP_BATCH,
  FROZEN_CLOCK_FRAME_STEP_MS,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  planFrozenStepsTimeline,
  frozenStepPumpMs,
  frozenVirtualPumpDeltas,
  STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS,
  STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS,
} from '../../tools/air-sample-runner/step-clock.mjs';
import {
  executeRunnerSteps,
  sanitizeSteps,
  parseSampleArgs,
  buildRunnerUrl,
  buildSampleReport,
  resolveFrozenTimelineOptions,
  parseAdvanceMsArg,
  parseVirtualStepMsArg,
  parsePostStepsVirtualTargetArg,
  STEP_SELECTOR_EXPRESSION,
  STEP_DISPATCH_EXPRESSION,
  STEP_METRICS_EXPRESSION,
  planFrozenStepsTimeline as planFromRunner,
  frozenVirtualPumpDeltas as deltasFromRunner,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  buildAirArmOptions,
  captureAirSampleScreenshot,
} from '../../tools/air-visual-diff/capture.mjs';
import { createFakePageGlobals, makePassingSample } from './fixtures.mjs';

const HARNESS_HTML = '<html><body><button id="play">play</button><script>window.__m1485Script = true;</script></body></html>';

// ---------------------------------------------------------------------------
// Real-boot harness (fake page globals + fake host + stub assembly, NO Chrome)
// ---------------------------------------------------------------------------

async function bootFrozenHarness({ seed = 1000, minFrames = 1, minGameAgeMs } = {}) {
  const fakeHost = createFakeHost({ startTime: 9000 });
  const fakeEnv = createFakeEnv();
  let hookedWin = null;
  const game = { ticks: [], world: 'menu', clicks: [], timers: [] };
  const recording = createRecordingEvaluator({
    before(record) {
      if (!record.win || hookedWin) return;
      hookedWin = record.win;
      const w = record.win;
      const loop = (ts) => {
        game.ticks.push({ ts, perfNow: w.performance.now(), world: game.world });
        w.requestAnimationFrame(loop);
      };
      w.requestAnimationFrame(loop);
    },
  });
  const createBoot = (input) => createAirGameBoot({ ...input, host: fakeHost.host, env: fakeEnv.env });
  const { globals, drainRaf } = createFakePageGlobals();
  const bootPromise = bootSampleInPage({
    globals,
    baseUrl: 'https://games.test/game/',
    createBoot,
    evaluator: recording.evaluate,
    shaperWasmBytes: new Uint8Array([1]),
    mode: 'dom-ui',
    minFrames,
    timeoutMs: 15000,
    frozenClockMs: seed,
    ...(minGameAgeMs !== undefined ? { minGameAgeMs } : {}),
    bootOptions: { html: HARNESS_HTML, deps: { createAssembly: createStubAssemblyFactory() } },
  });
  let settled = false;
  let failure = null;
  bootPromise.then(() => { settled = true; }, (err) => { settled = true; failure = err; });
  for (let i = 0; i < 400 && !settled; i += 1) {
    drainRaf(2000 + i * 16);
    fakeHost.drainFrames(6000 + i * 16);
    await new Promise((resolve) => { setTimeout(resolve, 0); });
  }
  if (failure) throw failure;
  assert.ok(settled, 'frozen sample boot settled within the drain budget');
  const { sample, boot } = await bootPromise;
  return { sample, boot, globals, win: globals.window, game, fakeHost, drainRaf };
}

/**
 * Fake CDP client emulating a real Runtime.evaluate page: expressions are
 * evaluated with `window` bound to the page globals window; selector-probe /
 * dispatch / metrics steps resolve through the same hooks the real runner
 * calls, and pointerup triggers the test's click transition hook.
 */
function createPageCdp({ win, onClick }) {
  const calls = [];
  const client = {
    calls,
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (method !== 'Runtime.evaluate') return {};
      const expr = String(params.expression || '');
      if (expr === STEP_SELECTOR_EXPRESSION) {
        return { result: { value: JSON.stringify({ ok: true, x: 14, y: 22 }) } };
      }
      if (expr === STEP_DISPATCH_EXPRESSION) {
        const ev = win.__airSampleStepEvent;
        if (ev && ev.type === 'pointerup' && typeof onClick === 'function') onClick(ev);
        return { result: { value: JSON.stringify({ ok: true, handled: true }) } };
      }
      if (expr === STEP_METRICS_EXPRESSION) {
        return { result: { value: JSON.stringify({ present: true }) } };
      }
      let fn = null;
      try {
        fn = new Function('window', `return (${expr});`);
      } catch {
        fn = null;
      }
      let value;
      try {
        value = fn ? fn(win) : new Function('window', expr)(win);
      } catch (err) {
        return { result: { value: null } };
      }
      if (value && typeof value.then === 'function') value = await value;
      return { result: { value } };
    },
  };
  return client;
}

async function runFrozenSteps(harness, rawSteps, frozenPumpOptions, onClick) {
  const cdp = createPageCdp({ win: harness.win, onClick });
  const sleeps = [];
  const out = await executeRunnerSteps({
    cdp,
    sessionId: 'session-m1485',
    width: 1000,
    height: 900,
    outDir: null,
    sleep: async (ms) => { sleeps.push(ms); },
    frozenPump: frozenPumpOptions,
  }, sanitizeSteps(rawSteps), Date.now());
  return { out, sleeps, cdp };
}

function pageNow(win) {
  const state = win.__airSampleFrozenState();
  assert.equal(state.ok, true, 'frozen state hook available');
  return state.nowMs;
}

// ---------------------------------------------------------------------------
// 1. Planner: exact original capture sequence
// ---------------------------------------------------------------------------

test('m1485 planner: exported from step-clock, browser-boot and run-sample identically', () => {
  assert.equal(planFromBrowserBoot, planFrozenStepsTimeline);
  assert.equal(planFromRunner, planFrozenStepsTimeline);
  assert.equal(deltasFromBrowserBoot, frozenVirtualPumpDeltas);
  assert.equal(deltasFromRunner, frozenVirtualPumpDeltas);
  assert.equal(STEP_TIMELINE_DEFAULT_VIRTUAL_STEP_MS, FROZEN_CLOCK_FRAME_STEP_MS);
  assert.equal(GAME_AGE_PUMP_BATCH, 12);
});

test('m1485 planner: brick-breaker level-select sequence matches original (click@seed, wait 900, post advance 2000 -> 3900)', () => {
  const steps = sanitizeSteps([
    { type: 'click', selector: '#btn-campaign' },
    { type: 'wait', ms: 900 },
  ]);
  const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps, virtualStepMs: 16 });
  assert.deepEqual(plan, {
    preStepsTargetVirtualMs: 1000,
    postStepsTargetVirtualMs: 3900,
    expectedTotalVirtualMs: 3900,
    perStepPumpsMs: [0, 900],
  });
});

test('m1485 planner: random-dice difficulty sequence (wait 2000 -> click@3000 -> wait 1200 -> post 2000 -> 6200)', () => {
  const steps = sanitizeSteps([
    { type: 'wait', ms: 2000 },
    { type: 'click', selector: '.screen.menu button.primary.big' },
    { type: 'wait', ms: 1200 },
  ]);
  const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps, virtualStepMs: 16 });
  assert.deepEqual(plan.perStepPumpsMs, [2000, 0, 1200]);
  assert.equal(plan.preStepsTargetVirtualMs, 1000, 'steps begin at the seed virtual instant');
  assert.equal(plan.postStepsTargetVirtualMs, 6200);
  assert.equal(plan.expectedTotalVirtualMs, 1000 + 2000 + 0 + 1200 + 2000);
  // Virtual instants along the sequence: wait end 3000, click at 3000,
  // wait end 4200, post advance 2000 -> final 6200.
  let cursor = plan.preStepsTargetVirtualMs;
  for (const pump of plan.perStepPumpsMs) cursor += pump;
  assert.equal(cursor, 4200);
  assert.equal(cursor + 2000, plan.expectedTotalVirtualMs);
});

test('m1485 planner: zero-step cells keep preSteps === postSteps === seed + advanceMs (Phase 0 menu cells)', () => {
  const menu = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: [], virtualStepMs: 16 });
  assert.deepEqual(menu, {
    preStepsTargetVirtualMs: 3000,
    postStepsTargetVirtualMs: 3000,
    expectedTotalVirtualMs: 3000,
    perStepPumpsMs: [],
  });
  const boxhead = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 6000, steps: [], virtualStepMs: 16 });
  assert.equal(boxhead.preStepsTargetVirtualMs, 7000);
  assert.equal(boxhead.postStepsTargetVirtualMs, 7000);
  assert.equal(boxhead.expectedTotalVirtualMs, 7000);
  assert.equal(boxhead.preStepsTargetVirtualMs, boxhead.postStepsTargetVirtualMs, 'preSteps == final for zero-step cells');
});

test('m1485 planner: click settleMs, screenshot settle, advance step and virtualStepMs handling', () => {
  const steps = sanitizeSteps([
    { type: 'click', selector: '#a', settleMs: 250 },
    { type: 'screenshot', name: 'hud' },
    { type: 'screenshot', name: 'hud2', settleMs: 120 },
    { type: 'screenshot', name: 'hud3', settleMs: 500 },
    { type: 'advance', frames: 10, frameMs: 16 },
    { type: 'advance', ms: 900, frameMs: 16 },
    { type: 'eval', expr: '1+1' },
    { type: 'preset', localStorage: { a: 'b' } },
  ]);
  const plan = planFrozenStepsTimeline({ seedMs: 100, advanceMs: 0, steps, virtualStepMs: 16 });
  // click 250; screenshot default 50, per-step 120, clamped <=200 (500 -> 200);
  // advance 10*16=160; advance ms 900 exact (clamped final frame) = 900; eval/preset 0.
  assert.deepEqual(plan.perStepPumpsMs, [250, 50, 120, 200, 160, 900, 0, 0]);
  assert.equal(plan.expectedTotalVirtualMs, 100 + 250 + 50 + 120 + 200 + 160 + 900);
  // Planner totals do not depend on the chunk size (AIR stays on the 16ms lattice).
  const plan100 = planFrozenStepsTimeline({ seedMs: 100, advanceMs: 0, steps, virtualStepMs: 100 });
  assert.equal(plan100.expectedTotalVirtualMs, plan.expectedTotalVirtualMs);
  assert.deepEqual(plan100.perStepPumpsMs, plan.perStepPumpsMs);
  // Screenshot context settle override mirrors --step-screenshot-settle-ms.
  assert.equal(frozenStepPumpMs(sanitizeSteps([{ type: 'screenshot', name: 'x' }])[0], { screenshotSettleMs: 80 }), 80);
  assert.equal(frozenStepPumpMs(sanitizeSteps([{ type: 'screenshot', name: 'x' }])[0], { screenshotSettleMs: 999 }), STEP_TIMELINE_SCREENSHOT_SETTLE_MAX_MS);
  // Junk / hostile inputs never throw and stay bounded.
  for (const raw of [null, undefined, 42, 'x', [], {}, { seedMs: -1, advanceMs: -5, steps: 'nope' }]) {
    const p = planFrozenStepsTimeline(raw);
    assert.equal(typeof p.expectedTotalVirtualMs, 'number');
    assert.ok(p.expectedTotalVirtualMs >= 0);
    assert.ok(Array.isArray(p.perStepPumpsMs));
  }
  const hostile = { get steps() { throw new Error('boom'); }, get seedMs() { throw new Error('boom'); } };
  assert.deepEqual(planFrozenStepsTimeline(hostile), {
    preStepsTargetVirtualMs: 0,
    postStepsTargetVirtualMs: 0,
    expectedTotalVirtualMs: 0,
    perStepPumpsMs: [],
  });
});

// ---------------------------------------------------------------------------
// 2. Exact chunking + pump helper precision (advanceMs non-multiples of 16)
// ---------------------------------------------------------------------------

test('m1485 chunks: 16ms chunks plus exact final remainder (900 -> 56x16+4, 1234 -> 77x16+2)', () => {
  const d900 = frozenVirtualPumpDeltas(900, 16);
  assert.equal(d900.length, 57);
  assert.ok(d900.slice(0, 56).every((d) => d === 16));
  assert.equal(d900[56], 4);
  assert.equal(d900.reduce((a, b) => a + b, 0), 900);

  const d1234 = frozenVirtualPumpDeltas(1234, 16);
  assert.equal(d1234.length, 78);
  assert.equal(d1234[77], 2);
  assert.equal(d1234.reduce((a, b) => a + b, 0), 1234);

  for (const [ms, expected] of [[1000, [1000, 63, 8]], [1234, [1234, 78, 2]], [900, [900, 57, 4]], [16, [16, 1, 16]], [0, [0, 0, 0]]]) {
    const deltas = frozenVirtualPumpDeltas(ms, 16);
    assert.equal(deltas.length, expected[1], `chunk count for ${ms}`);
    assert.equal(deltas.reduce((a, b) => a + b, 0), expected[0], `chunk sum for ${ms}`);
    assert.equal(deltas.length > 0 ? deltas[deltas.length - 1] : 0, expected[2], `final remainder for ${ms}`);
  }
  assert.deepEqual(frozenVirtualPumpDeltas(0, 16), []);
  assert.deepEqual(frozenVirtualPumpDeltas(-5, 16), []);
});

test('m1485 pump helper: pumpFrozenVirtualClock advances exactly ms on the frozen driver with 0ms error', () => {
  for (const ms of [1000, 1234, 900, 16, 0]) {
    const clock = createControllableClock({ seed: 1000 });
    const hostCallbacks = [];
    const driver = createFrozenFrameDriver({
      seed: 1000,
      clock,
      schedule: (cb) => { hostCallbacks.push(cb); return hostCallbacks.length; },
      cancelHostFrame: () => {},
    });
    const drained = [];
    const fakeBoot = {
      now: () => clock.now(),
      setVirtualTime: (t) => { clock.set(t); return { timestamp: t }; },
      frameQueue: { drain: (t) => { drained.push(t); return { invoked: 1, errors: 0 }; } },
    };
    const res = pumpFrozenVirtualClock(driver, fakeBoot, ms, { stepMs: 16 });
    const expectedDeltas = frozenVirtualPumpDeltas(ms, 16);
    assert.equal(res.ok, true, String(ms));
    assert.equal(res.pumpedMs, ms);
    assert.equal(res.pumpedFrames, expectedDeltas.length, `frame count for ${ms}`);
    assert.equal(res.virtualNowMs, 1000 + ms, `exact virtual horizon for ${ms}`);
    assert.equal(clock.now(), 1000 + ms);
    assert.equal(drained.length, expectedDeltas.length);
    if (expectedDeltas.length > 0) {
      assert.equal(drained[drained.length - 1], 1000 + ms, `final drained instant exact for ${ms}`);
      let expectedInstant = 1000;
      for (let i = 0; i < expectedDeltas.length; i += 1) {
        expectedInstant += expectedDeltas[i];
        assert.equal(drained[i], expectedInstant, `chunk instant ${i} for ${ms}`);
      }
    }
    // Error vs requested target is exactly 0 (never rounds up to the lattice).
    assert.equal(Math.abs(res.virtualNowMs - (1000 + ms)), 0, `0ms error for ${ms}`);
    assert.ok(res.virtualNowMs - (1000 + ms) <= 16);
    assert.equal(hostCallbacks.length, 0, 'no host rAF callback fired (schedule stubbed)');
    driver.dispose();
  }
  // Invalid / unavailable cases fail closed without throwing.
  assert.equal(pumpFrozenVirtualClock(null, null, 10).ok, false);
  assert.equal(pumpFrozenVirtualClock(createFrozenFrameDriver({ seed: 0 }), null, -1).ok, false);
  assert.equal(pumpFrozenVirtualClock(createFrozenFrameDriver({ seed: 0 }), null, 3600001).ok, false);
});

test('m1485 readiness horizon: exact target with 0ms overshoot for 1000 / 1234 / 900 (non-multiple of 16)', async () => {
  for (const target of [1000, 1234, 900]) {
    const harness = await bootFrozenHarness({ seed: 0, minFrames: 3, minGameAgeMs: target });
    try {
      assert.equal(harness.sample.gameAgeMs, target, `gameAgeMs exact for target ${target}`);
      assert.equal(harness.boot.now(), target, `boot clock exact for target ${target}`);
      assert.equal(harness.boot.window.performance.now(), target);
      assert.equal(harness.sample.gameAgePumpedFrames > 0, true);
      assert.ok(harness.sample.gameAgeMs - target <= 16, 'zero overshoot beyond the target');
      assert.equal(Math.abs(harness.sample.gameAgeMs - target), 0, '0ms horizon error');
    } finally {
      harness.boot.dispose();
    }
  }
});

test('m1485 readiness horizon: tiny targets 16 and 0 stay within one 16ms frame (no lattice overshoot beyond 16ms)', async () => {
  const at16 = await bootFrozenHarness({ seed: 0, minFrames: 1, minGameAgeMs: 16 });
  try {
    assert.equal(at16.sample.gameAgeMs, 16);
    assert.equal(at16.boot.now(), 16);
    assert.equal(at16.sample.gameAgeMs - 16, 0);
  } finally {
    at16.boot.dispose();
  }
  const at0 = await bootFrozenHarness({ seed: 0, minFrames: 1, minGameAgeMs: 0 });
  try {
    // Legacy frame-count readiness: one rendered frame + syncBootClock scrubs
    // to the next tick instant (seed + 16) — at most one frame step.
    assert.ok(at0.sample.gameAgeMs <= 16, `gameAge ${at0.sample.gameAgeMs} <= 16`);
    assert.ok(at0.boot.now() <= 16);
    assert.equal(at0.sample.gameAgePumpedFrames, 0, 'minGameAgeMs 0 never pumps extra ticks');
  } finally {
    at0.boot.dispose();
  }
});

test('m1485 page pump hook: exact chunking, batched yields, host loop pause/resume, present flush', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    assert.equal(startNow, 1016, 'minFrames 1 readiness leaves boot.now at seed + 16');
    assert.equal(pageNow(win), startNow);
    assert.equal(typeof win.__airSamplePumpFrozen, 'function');
    assert.equal(typeof win.__airSamplePauseFrozen, 'function');
    assert.equal(typeof win.__airSampleResumeFrozen, 'function');
    assert.equal(typeof win.__airSamplePresentFrozen, 'function');

    const pause = win.__airSamplePauseFrozen();
    assert.equal(pause.ok, true);
    assert.equal(pause.paused, true);
    const pausedState = win.__airSampleFrozenState();
    assert.equal(pausedState.paused, true);
    assert.equal(pausedState.driver.pending, 0, 'host rAF registration cancelled while paused');

    const ticksBefore = game.ticks.length;
    const pump = await win.__airSamplePumpFrozen(900, {});
    assert.equal(pump.ok, true);
    assert.equal(pump.pumpedMs, 900);
    assert.equal(pump.pumpedFrames, 57, '900ms = 56 x 16 + 4 -> 57 chunks');
    assert.equal(pump.yields, 4, 'GAME_AGE_PUMP_BATCH=12 yields at frames 12/24/36/48');
    assert.equal(pump.virtualNowMs, startNow + 900, 'exact 900ms virtual advance');
    assert.equal(pageNow(win), startNow + 900);
    assert.equal(boot.now(), startNow + 900);

    const pumpedTicks = game.ticks.slice(ticksBefore);
    assert.equal(pumpedTicks.length, 57, 'one game rAF callback per 16ms/remainder chunk');
    assert.equal(pumpedTicks[0].ts, startNow + 16);
    assert.equal(pumpedTicks[0].perfNow, startNow + 16);
    assert.equal(pumpedTicks[56].ts, startNow + 900);
    assert.equal(pumpedTicks[56].ts - pumpedTicks[55].ts, 4, 'final 4ms remainder chunk');
    for (let i = 1; i < 56; i += 1) {
      assert.equal(pumpedTicks[i].ts - pumpedTicks[i - 1].ts, 16, `16ms chunk at ${i}`);
    }

    // Zero-length pump is a no-op returning the current instant.
    const zero = await win.__airSamplePumpFrozen(0, {});
    assert.equal(zero.ok, true);
    assert.equal(zero.pumpedFrames, 0);
    assert.equal(zero.virtualNowMs, startNow + 900);

    // Present renders at the reached instant, draining the pending game rAF
    // registration once at the unchanged timestamp (original final
    // __advanceVirtual(0) flush equivalent).
    const beforePresent = game.ticks.length;
    const present = win.__airSamplePresentFrozen();
    assert.equal(present.ok, true);
    assert.equal(present.virtualNowMs, startNow + 900);
    assert.equal(present.rendered, true);
    const afterPresent = game.ticks.slice(beforePresent);
    assert.equal(afterPresent.length, 1);
    assert.equal(afterPresent[0].ts, startNow + 900, 'zero-delta present tick at the target instant');
    assert.equal(pageNow(win), startNow + 900, 'present does not move the clock');

    // Pump while paused never drifts with wall sleep (macrotask yields are safe).
    await new Promise((resolve) => { setTimeout(resolve, 30); });
    assert.equal(pageNow(win), startNow + 900, 'paused loop did not host-tick during wall time');

    const resume = win.__airSampleResumeFrozen();
    assert.equal(resume.ok, true);
    assert.equal(resume.paused, false);
    assert.equal(win.__airSampleFrozenState().paused, false);
    boot.dispose();
  } catch (err) {
    harness.boot.dispose();
    throw err;
  }
});

// ---------------------------------------------------------------------------
// 3. Scenario 1: world transitions at click, post-click virtual pump (crossy)
// ---------------------------------------------------------------------------

test('m1485 scenario: click then wait 900 pumps post-click virtual frames (crossy-like world change)', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    const clickEvents = [];
    let hookedWindow = null;
    // Click transition: world flips to playing and a 500ms virtual timer is
    // armed at the click instant (via the virtual window's timer service).
    const onClick = (ev) => {
      const at = pageNow(win);
      clickEvents.push({ type: ev.type, now: at });
      game.world = 'playing';
      if (!hookedWindow) {
        // boot.window is the virtual window whose setTimeout lives on the
        // frozen virtual timeline (pumped by frameQueue drains).
        hookedWindow = boot.window;
      }
      hookedWindow.setTimeout(() => {
        game.timers.push({ kind: 'click+500', firedAt: hookedWindow.performance.now(), world: game.world });
      }, 500);
    };
    const steps = sanitizeSteps([
      { type: 'click', selector: '#play' },
      { type: 'wait', ms: 900 },
    ]);
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps, virtualStepMs: 16 });
    assert.deepEqual(plan, {
      preStepsTargetVirtualMs: 1000,
      postStepsTargetVirtualMs: 3900,
      expectedTotalVirtualMs: 3900,
      perStepPumpsMs: [0, 900],
    });
    const t0 = game.ticks.length;
    const preClickTicks = game.ticks.slice();
    const { out, sleeps } = await runFrozenSteps(harness, [
      { type: 'click', selector: '#play' },
      { type: 'wait', ms: 900 },
    ], {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    }, onClick);

    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, [], 'wait step must pump the frozen clock, never wall-sleep');
    assert.equal(clickEvents.length, 1);
    assert.equal(clickEvents[0].type, 'pointerup');
    assert.equal(clickEvents[0].now, startNow, 'click occurs at the pre-steps seed readiness instant');

    // Before the click only the readiness idle frame ran (world = menu).
    assert.ok(preClickTicks.length >= 1);
    assert.ok(preClickTicks.every((t) => t.world === 'menu'));
    assert.equal(preClickTicks.every((t) => t.ts <= startNow), true);

    // After the click the full post-click virtual budget ran:
    // wait 900 = 57 chunks -> 1916; post target 3900 - 1916 = 1984 = 124 x 16
    // chunks -> 3900; plus presenting renders at 1916 and 3900 (zero-dt).
    const postClickTicks = game.ticks.slice(t0);
    assert.ok(postClickTicks.length > 0, 'post-click rAF callbacks actually ran');
    assert.ok(postClickTicks.every((t) => t.world === 'playing'), 'every post-click frame sees the transitioned world');
    assert.ok(postClickTicks.every((t) => t.ts >= startNow && t.ts <= 3900));
    assert.equal(postClickTicks[0].ts, startNow + 16, 'first post-click frame at click + 16ms');
    assert.equal(postClickTicks[0].perfNow, startNow + 16);
    assert.equal(postClickTicks[postClickTicks.length - 1].ts, 3900, 'last post-click frame at the exact final horizon');
    // 57 wait chunks + 124 post chunks + 2 zero-delta presents (after wait, final).
    assert.equal(postClickTicks.length, 57 + 124 + 2);
    const uniqueTs = [...new Set(postClickTicks.map((t) => t.ts))];
    // Unique pump instants: every 16ms from click+16 to 3900 inclusive, plus
    // the shortened 4ms remainder is still on the 16ms sequence? 1016+900=1916
    // which is 56*16+? 1916-1016=900 -> 1916 is NOT on the 1016+16k grid
    // (1016+56*16=1912). The 4ms remainder lands at 1916, then post-pump
    // chunks resume 16ms from 1916 (1932..3900, 124 chunks).
    const expectedUnique = [
      ...Array.from({ length: 56 }, (_, i) => startNow + 16 * (i + 1)), // 1032..1912
      1916,
      ...Array.from({ length: 124 }, (_, i) => 1916 + 16 * (i + 1)), // 1932..3900
    ];
    assert.deepEqual(uniqueTs, expectedUnique, 'virtual rAF timestamps match the exact original chunk timeline relative to click');
    assert.equal(uniqueTs.length, 56 + 1 + 124);
    // Virtual timer armed at click for +500ms: fires at the first pump step
    // boundary >= deadline (click 1016 + 500 = 1516 -> next chunk 1528,
    // i.e. click + 512 = click + 500 rounded up to the 16ms pump step).
    assert.equal(game.timers.length, 1);
    assert.equal(game.timers[0].world, 'playing');
    assert.equal(game.timers[0].firedAt, startNow + 512);
    assert.ok(game.timers[0].firedAt >= startNow + 500 && game.timers[0].firedAt < startNow + 500 + 16);

    // Resume timeline evidence: loop paused through the run, exact final.
    const vt = out.virtualTimeline;
    assert.equal(vt.enabled, true);
    assert.equal(vt.loopPaused, true);
    assert.equal(vt.startVirtualMs, startNow);
    assert.equal(vt.afterStepsVirtualMs, startNow + 900);
    assert.equal(vt.postStepsPumpedMs, 3900 - (startNow + 900));
    assert.equal(vt.finalVirtualMs, 3900);
    assert.equal(vt.overshootMs, 0);
    assert.equal(vt.withinOneFrame, true);
    assert.deepEqual(vt.appliedStepPumpsMs, [0, 900]);
    assert.equal(vt.present.ok, true);
    assert.equal(vt.present.virtualNowMs, 3900);
    assert.equal(win.__airSampleFrozenState().paused, true, 'loop stays paused for the final screenshot');
    assert.equal(pageNow(win), 3900);
  } finally {
    harness.boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Scenario 2/3: wait 900 remainder + post-target 1234 horizon exactness
// ---------------------------------------------------------------------------

test('m1485 scenario: wait 900 + post target 3134 (advance 1234) lands exactly on target with 0ms error', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    const steps = sanitizeSteps([{ type: 'wait', ms: 900 }]);
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 1234, steps, virtualStepMs: 16 });
    assert.equal(plan.preStepsTargetVirtualMs, 1000);
    assert.equal(plan.postStepsTargetVirtualMs, 1000 + 900 + 1234);
    assert.equal(plan.expectedTotalVirtualMs, 3134);
    const t0 = game.ticks.length;
    const { out, sleeps } = await runFrozenSteps(harness, [{ type: 'wait', ms: 900 }], {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    });
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, []);
    const vt = out.virtualTimeline;
    assert.equal(vt.afterStepsVirtualMs, startNow + 900);
    // Post delta: 3134 - 1916 = 1218 = 76 x 16 + 2 (exact final remainder).
    assert.equal(vt.postStepsPumpedMs, 1218);
    assert.equal(frozenVirtualPumpDeltas(1218, 16).length, 77);
    assert.equal(frozenVirtualPumpDeltas(1218, 16)[76], 2);
    assert.equal(vt.finalVirtualMs, 3134, 'final virtual horizon exact');
    assert.equal(vt.overshootMs, 0, '0ms overshoot beyond the target');
    assert.equal(vt.withinOneFrame, true);
    assert.equal(pageNow(win), 3134);
    // Tick timeline: 57 wait chunks -> zero-dt wait present at 1916 -> 77 post
    // chunks (76 x 16 + final 2ms remainder at 3134) -> zero-dt final present.
    const ticks = game.ticks.slice(t0);
    assert.equal(ticks.length, 57 + 1 + 77 + 1);
    assert.equal(ticks[56].ts, startNow + 900);
    assert.equal(ticks[57].ts, startNow + 900, 'wait-step present tick is zero-delta at 1916');
    assert.equal(ticks[58].ts, startNow + 900 + 16);
    assert.equal(ticks[ticks.length - 2].ts, 3134, 'last pumped tick sits on the exact target');
    assert.equal(ticks[ticks.length - 1].ts, 3134, 'final present tick is zero-delta at target');
    assert.equal(ticks[ticks.length - 2].ts - ticks[ticks.length - 3].ts, 2, 'post-pump final remainder 2ms');
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 scenario: wait 2000 then click then wait 1200 (random-dice order) pumps wait before click and lands 6200', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    const clickAt = [];
    const onClick = () => {
      clickAt.push(pageNow(win));
      game.world = 'difficulty';
      game.clicks.push({ now: pageNow(win) });
    };
    const rawSteps = [
      { type: 'wait', ms: 2000 },
      { type: 'click', selector: '.screen.menu button.primary.big' },
      { type: 'wait', ms: 1200 },
    ];
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: sanitizeSteps(rawSteps), virtualStepMs: 16 });
    const { out, sleeps } = await runFrozenSteps(harness, rawSteps, {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    }, onClick);
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, []);
    assert.equal(clickAt.length, 1);
    assert.equal(clickAt[0], startNow + 2000, 'click happens after the first wait pump, at the exact virtual instant');
    const vt = out.virtualTimeline;
    assert.equal(vt.afterStepsVirtualMs, startNow + 2000 + 1200);
    assert.equal(vt.postStepsPumpedMs, 6200 - (startNow + 3200));
    assert.equal(vt.finalVirtualMs, 6200);
    assert.equal(vt.overshootMs, 0);
    assert.deepEqual(vt.appliedStepPumpsMs, [2000, 0, 1200]);
    // Frames before click: wait 2000 chunks + present; after click: wait 1200
    // chunks + post chunks + presents, all seeing world 'difficulty'.
    const postClickTicks = game.ticks.filter((t) => t.ts > clickAt[0]);
    assert.ok(postClickTicks.length > 0);
    assert.ok(postClickTicks.every((t) => t.world === 'difficulty'));
    const preClickTicks = game.ticks.filter((t) => t.ts <= clickAt[0]);
    assert.ok(preClickTicks.some((t) => t.world === 'menu'));
  } finally {
    harness.boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Scenario 4/5: zero-step identity, advance step no double-pump
// ---------------------------------------------------------------------------

test('m1485 scenario: zero-step cells keep preSteps == final identity; no frozen pause/post pump occurs', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot } = harness;
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: [], virtualStepMs: 16 });
    assert.equal(plan.preStepsTargetVirtualMs, plan.postStepsTargetVirtualMs);
    assert.equal(plan.preStepsTargetVirtualMs, 3000);
    const nowBefore = pageNow(win);
    const out = await executeRunnerSteps({
      cdp: createPageCdp({ win }),
      sessionId: 's-zero',
      width: 1000,
      height: 900,
      outDir: null,
      sleep: async () => {},
      frozenPump: {
        enabled: true,
        seedMs: 1000,
        postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
        expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
        preStepsMinGameAgeMs: 2000,
        perStepPumpsMs: plan.perStepPumpsMs,
      },
    }, sanitizeSteps([]), Date.now());
    assert.equal(out.stepsPass, true);
    assert.equal(out.steps.length, 0);
    assert.equal(out.virtualTimeline, undefined, 'no frozen pause/pump machinery for zero-step runs');
    assert.equal(win.__airSampleFrozenState().paused, false, 'host loop untouched for zero-step runs');
    assert.equal(pageNow(win), nowBefore, 'zero-step run never advances past readiness');
    assert.equal(boot.now(), nowBefore);
  } finally {
    harness.boot.dispose();
  }
});

test('m1485 scenario: advance step inside steps pumps itself and is not double-added by the post-steps pump', async () => {
  const harness = await bootFrozenHarness({ seed: 1000, minFrames: 1, minGameAgeMs: 0 });
  try {
    const { win, boot, game } = harness;
    const startNow = boot.now();
    const rawSteps = [
      { type: 'advance', ms: 900, frameMs: 16 },
      { type: 'wait', ms: 900 },
    ];
    const plan = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 2000, steps: sanitizeSteps(rawSteps), virtualStepMs: 16 });
    assert.deepEqual(plan.perStepPumpsMs, [900, 900]);
    assert.equal(plan.expectedTotalVirtualMs, 1000 + 1800 + 2000);
    assert.equal(plan.expectedTotalVirtualMs, 4800);
    const t0 = game.ticks.length;
    const { out, sleeps } = await runFrozenSteps(harness, rawSteps, {
      enabled: true,
      seedMs: 1000,
      postStepsVirtualTarget: plan.postStepsTargetVirtualMs,
      expectedTotalVirtualMs: plan.expectedTotalVirtualMs,
      preStepsMinGameAgeMs: 0,
      perStepPumpsMs: plan.perStepPumpsMs,
    });
    assert.equal(out.stepsPass, true, JSON.stringify(out.steps));
    assert.deepEqual(sleeps, []);
    assert.equal(out.steps[0].type, 'advance');
    assert.equal(out.steps[0].framesRun, 57, 'advance ms 900 at 16ms/frame = 57 frames (last shortened to 4ms)');
    assert.equal(out.steps[0].simNowMs, startNow + 900, 'advance step exact virtual total (no 912 overshoot)');
    assert.equal(out.steps[0].untilMet, false);
    const vt = out.virtualTimeline;
    // Advance took startNow (1016) -> 1916; wait 900 -> 2816; post target 4800
    // -> delta 1984 = 124 x 16 (NOT 4800 - advance again: no double-pump).
    assert.equal(vt.afterStepsVirtualMs, startNow + 1800);
    assert.equal(vt.afterStepsVirtualMs, 2816);
    assert.equal(vt.postStepsPumpedMs, 1984);
    assert.equal(vt.finalVirtualMs, 4800, 'final virtual horizon exact, advance pump counted once');
    assert.equal(vt.overshootMs, 0);
    assert.notEqual(vt.finalVirtualMs, 4800 + 900, 'advance step was not double-pumped');
    assert.deepEqual(vt.appliedStepPumpsMs, [900, 900]);
    const ticks = game.ticks.slice(t0);
    assert.equal(ticks[ticks.length - 1].ts, 4800);
    assert.equal(pageNow(win), 4800);
    assert.equal(win.__airSampleFrozenState().paused, true);
  } finally {
    harness.boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. capture.mjs AIR arm option builder + run-sample option resolver/CLI
// ---------------------------------------------------------------------------

test('m1485 capture builder: buildAirArmOptions maps frozen advanceMs + steps to preStepsMinGameAgeMs + postStepsVirtualTarget', () => {
  const brickSteps = [
    { type: 'click', selector: '#btn-campaign' },
    { type: 'wait', ms: 900 },
  ];
  const multi = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
  });
  assert.equal(multi.minGameAgeMs, 0, 'boot readiness pumps only to the pre-steps seed target');
  assert.equal(multi.preStepsMinGameAgeMs, 0);
  assert.equal(multi.postStepsVirtualTarget, 3900);
  assert.deepEqual(multi.virtualTimeline, {
    preStepsTargetVirtualMs: 1000,
    postStepsTargetVirtualMs: 3900,
    expectedTotalVirtualMs: 3900,
    perStepPumpsMs: [0, 900],
  });

  const zeroStep = buildAirArmOptions({
    gameId: 'flippy-knife',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: [],
  });
  assert.equal(zeroStep.minGameAgeMs, 2000, 'zero-step cells keep the single readiness pump identical to pre-M1485');
  assert.equal(zeroStep.preStepsMinGameAgeMs, 2000);
  assert.equal(zeroStep.postStepsVirtualTarget, 3000);
  assert.equal(zeroStep.virtualTimeline.preStepsTargetVirtualMs, 3000);
  assert.equal(zeroStep.virtualTimeline.postStepsTargetVirtualMs, 3000);
  assert.equal(zeroStep.virtualTimeline.preStepsTargetVirtualMs, zeroStep.virtualTimeline.postStepsTargetVirtualMs);

  const boxhead = buildAirArmOptions({ gameId: 'boxhead', frozenClockMs: 1000, advanceMs: 6000, virtualStepMs: 16, steps: [] });
  assert.equal(boxhead.minGameAgeMs, 6000);
  assert.equal(boxhead.postStepsVirtualTarget, 7000);

  const randomDice = buildAirArmOptions({
    gameId: 'random-dice',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: [
      { type: 'wait', ms: 2000 },
      { type: 'click', selector: '.screen.menu button.primary.big' },
      { type: 'wait', ms: 1200 },
    ],
  });
  assert.equal(randomDice.minGameAgeMs, 0);
  assert.equal(randomDice.postStepsVirtualTarget, 6200);
  assert.deepEqual(randomDice.virtualTimeline.perStepPumpsMs, [2000, 0, 1200]);

  // Bare frozenClockMs (no advanceMs / post target / timeline) passes
  // through untouched — legacy compare.mjs forwarding (seed only) keeps its
  // minFrames readiness behavior.
  const legacy = { gameId: 'brick-breaker', frozenClockMs: 1000 };
  const built = buildAirArmOptions(legacy);
  assert.equal(built.frozenClockMs, 1000);
  assert.equal('minGameAgeMs' in built, false);
  assert.equal('preStepsMinGameAgeMs' in built, false);
  assert.equal('postStepsVirtualTarget' in built, false);
  // Legacy min-game-age-ms-only caller (README pre-M1485 CLI shape) untouched.
  const legacyAge = buildAirArmOptions({ gameId: 'brick-breaker', frozenClockMs: 1000, minGameAgeMs: 2900, steps: brickSteps });
  assert.equal(legacyAge.minGameAgeMs, 2900);
  assert.equal('postStepsVirtualTarget' in legacyAge, false);
  // Explicit preStepsMinGameAgeMs override wins for the boot gate while the
  // post-steps target stays derived from advanceMs + steps.
  const overridden = buildAirArmOptions({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: brickSteps,
    preStepsMinGameAgeMs: 500,
  });
  assert.equal(overridden.minGameAgeMs, 500);
  assert.equal(overridden.postStepsVirtualTarget, 3900);
});

test('m1485 capture builder: captureAirSampleScreenshot forwards the computed timeline fields to runSample', async () => {
  let seen = null;
  const result = await captureAirSampleScreenshot({
    gameId: 'brick-breaker',
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    steps: [{ type: 'click', selector: '#btn-campaign' }, { type: 'wait', ms: 900 }],
    existsSync: () => true,
    statSync: () => ({ isFile: () => true }),
    env: {},
  }, {
    runSampleFn: async (opts) => {
      seen = opts;
      return { exitCode: 1, screenshotPath: null, reportPath: null, report: { pass: false, screenshot: { present: false } } };
    },
  });
  assert.equal(result.ok, false, 'failure is fail-closed from the injected runner result');
  assert.ok(seen, 'runner called');
  assert.equal(seen.frozenClockMs, 1000);
  assert.equal(seen.minGameAgeMs, 0);
  assert.equal(seen.preStepsMinGameAgeMs, 0);
  assert.equal(seen.postStepsVirtualTarget, 3900);
  assert.equal(seen.virtualTimeline.expectedTotalVirtualMs, 3900);
  assert.deepEqual(seen.virtualTimeline.perStepPumpsMs, [0, 900]);
  assert.equal(seen.advanceMs, 2000, 'original option keys preserved');
  assert.equal(seen.virtualStepMs, 16);
});

test('m1485 run-sample resolver: advanceMs / postStepsVirtualTarget / legacy minGameAgeMs precedence', () => {
  const steps = sanitizeSteps([{ type: 'click', selector: '#play' }, { type: 'wait', ms: 900 }]);
  const multi = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000, virtualStepMs: 16 }, steps);
  assert.deepEqual(multi, {
    seedMs: 1000,
    virtualStepMs: 16,
    preStepsMinGameAgeMs: 0,
    preStepsTargetVirtualMs: 1000,
    postStepsTargetVirtualMs: 3900,
    postStepsVirtualTarget: 3900,
    expectedTotalVirtualMs: 3900,
    perStepPumpsMs: [0, 900],
  });
  const zero = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000 }, []);
  assert.equal(zero.preStepsMinGameAgeMs, 2000);
  assert.equal(zero.postStepsVirtualTarget, 3000);
  assert.equal(zero.preStepsTargetVirtualMs, 3000);
  assert.equal(zero.expectedTotalVirtualMs, 3000);
  // Explicit post target derives advanceMs = target - seed - step pumps.
  const explicitPost = resolveFrozenTimelineOptions({ frozenClockMs: 1000, postStepsVirtualTarget: 4500 }, sanitizeSteps([{ type: 'wait', ms: 900 }]));
  assert.equal(explicitPost.postStepsVirtualTarget, 4500);
  assert.equal(explicitPost.expectedTotalVirtualMs, 4500);
  assert.equal(explicitPost.preStepsMinGameAgeMs, 0);
  assert.deepEqual(explicitPost.perStepPumpsMs, [900]);
  // Explicit pre-steps gate wins over legacy minGameAgeMs and computed pre.
  const explicitPre = resolveFrozenTimelineOptions({ frozenClockMs: 1000, advanceMs: 2000, preStepsMinGameAgeMs: 400 }, steps);
  assert.equal(explicitPre.preStepsMinGameAgeMs, 400);
  assert.equal(explicitPre.preStepsTargetVirtualMs, 1400);
  assert.equal(explicitPre.postStepsVirtualTarget, 3900);
  // Legacy --min-game-age-ms without advanceMs / post target: null timeline
  // (documented boot-readiness meaning preserved; URL still carries it).
  assert.equal(resolveFrozenTimelineOptions({ frozenClockMs: 1000, minGameAgeMs: 2900 }, steps), null);
  assert.equal(resolveFrozenTimelineOptions({ frozenClockMs: 1000 }, steps), null);
  assert.equal(resolveFrozenTimelineOptions({ advanceMs: 2000 }, steps), null, 'live clock never builds a frozen timeline');
  const legacyUrl = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 1000, minGameAgeMs: 2900 });
  assert.ok(legacyUrl.includes('min-game-age-ms=2900'), legacyUrl);
  // preStepsMinGameAgeMs wins over minGameAgeMs for the boot URL; 0 omits it.
  const preZero = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 1000, preStepsMinGameAgeMs: 0, minGameAgeMs: 2900 });
  assert.equal(preZero.includes('min-game-age-ms'), false, preZero);
  const preZeroStep = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'flippy-knife', frozenClockMs: 1000, preStepsMinGameAgeMs: 2000 });
  assert.ok(preZeroStep.includes('min-game-age-ms=2000'), preZeroStep);
});

test('m1485 run-sample CLI: --advance-ms / --virtual-step-ms / --pre-steps-min-game-age-ms / --post-steps-virtual-target parse and refuse junk', () => {
  const parsed = parseSampleArgs([
    '--frozen-clock', '1000',
    '--advance-ms', '2000',
    '--virtual-step-ms', '16',
    '--pre-steps-min-game-age-ms', '0',
    '--post-steps-virtual-target', '3900',
  ]);
  assert.equal(parsed.frozenClockMs, 1000);
  assert.equal(parsed.advanceMs, 2000);
  assert.equal(parsed.virtualStepMs, 16);
  assert.equal(parsed.preStepsMinGameAgeMs, 0);
  assert.equal(parsed.postStepsVirtualTarget, 3900);
  for (const junk of ['abc', '-5', '-0.5', '3600001', '', 'NaN', 'Infinity']) {
    assert.throws(() => parseAdvanceMsArg(junk), /--advance-ms must be a finite number >= 0/, junk);
  }
  for (const junk of ['abc', '0', '-16', '3600001', '', 'NaN']) {
    assert.throws(() => parseVirtualStepMsArg(junk), /--virtual-step-ms must be a finite number > 0/, junk);
  }
  for (const junk of ['abc', '-1', '7200001', '', 'NaN']) {
    assert.throws(() => parsePostStepsVirtualTargetArg(junk), /--post-steps-virtual-target must be a finite number >= 0/, junk);
  }
  assert.throws(() => parseSampleArgs(['--advance-ms']), /missing value/);
  assert.throws(() => parseSampleArgs(['--advance-ms', 'abc']), /--advance-ms/);
  assert.throws(() => parseSampleArgs(['--virtual-step-ms', '0']), /--virtual-step-ms/);
  assert.throws(() => parseSampleArgs(['--post-steps-virtual-target', '-1']), /--post-steps-virtual-target/);
  assert.throws(() => parseSampleArgs(['--pre-steps-min-game-age-ms', 'abc']), /--pre-steps-min-game-age-ms/);
});

test('m1485 report evidence: buildSampleReport carries frozenTimeline additively (absent when not provided)', () => {
  const base = {
    gameId: 'brick-breaker',
    sample: makePassingSample(),
    probe: null,
    screenshotBytes: new Uint8Array([1]),
    screenshot: { via: 'cdp', attempts: 1, errors: [] },
    consoleMessages: [],
    pageErrors: [],
  };
  const plain = buildSampleReport(base, {});
  assert.equal('frozenTimeline' in plain, false);
  assert.equal('preStepsMinGameAgeMs' in plain.runnerConfig, false);
  const withTimeline = buildSampleReport({
    ...base,
    frozenTimeline: {
      enabled: true,
      seedMs: 1000,
      preStepsMinGameAgeMs: 0,
      postStepsVirtualTarget: 3900,
      expectedTotalVirtualMs: 3900,
      appliedStepPumpsMs: [0, 900],
      loopPaused: true,
      startVirtualMs: 1016,
      afterStepsVirtualMs: 1916,
      postStepsPumpedMs: 1984,
      finalVirtualMs: 3900,
      overshootMs: 0,
      withinOneFrame: true,
      present: { ok: true, virtualNowMs: 3900, rendered: true },
      error: null,
    },
  }, {
    frozenClockMs: 1000,
    advanceMs: 2000,
    virtualStepMs: 16,
    preStepsMinGameAgeMs: 0,
    postStepsVirtualTarget: 3900,
  });
  assert.equal(withTimeline.frozenTimeline.enabled, true);
  assert.equal(withTimeline.frozenTimeline.finalVirtualMs, 3900);
  assert.equal(withTimeline.frozenTimeline.postStepsPumpedMs, 1984);
  assert.equal(withTimeline.frozenTimeline.overshootMs, 0);
  assert.equal(withTimeline.frozenTimeline.withinOneFrame, true);
  assert.deepEqual(withTimeline.frozenTimeline.appliedStepPumpsMs, [0, 900]);
  assert.equal(withTimeline.runnerConfig.preStepsMinGameAgeMs, 0);
  assert.equal(withTimeline.runnerConfig.postStepsVirtualTarget, 3900);
});

test('m1485 purity: planner returns fresh arrays and buildAirArmOptions does not mutate its input', () => {
  const input = { frozenClockMs: 1000, advanceMs: 2000, steps: [{ type: 'wait', ms: 900 }] };
  const snapshot = JSON.stringify(input);
  buildAirArmOptions(input);
  assert.equal(JSON.stringify(input), snapshot, 'input options untouched');
  const a = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 100, steps: [{ type: 'wait', ms: 16 }] });
  a.perStepPumpsMs.push(999);
  const b = planFrozenStepsTimeline({ seedMs: 1000, advanceMs: 100, steps: [{ type: 'wait', ms: 16 }] });
  assert.deepEqual(b.perStepPumpsMs, [16], 'planner returns a fresh perStepPumpsMs array each call');
});
