// M640 boot virtual clock / animation tick / present / dispose (pure Node):
// - createBootClock: live pass-through vs virtual pinning, monotonic clamp,
//   deliberate scrub via setTime, dispose semantics.
// - createFrameQueue: dispose fails registrations closed, drain is inert.
// - createBootPlatform: now() delegates to the supplied clock.
// - Boot integration (stub assembly): render timestamps reach rAF drains,
//   the assembly and present hooks as one instant; virtual mode pins the
//   webhost clock (performance.now) and re-marks style on advancing dom-ui
//   ticks; live mode keeps values and the clean shortcut; dispose tears
//   down clock + queue and fails setVirtualTime closed.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  createBootClock,
  createBootPlatform,
  createFrameQueue,
} from '../../src/air-web-boot/platform.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
} from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const DOM_HTML = '<html><body><div id="box">hi</div></body></html>';
const CANVAS_HTML = '<html><body><canvas id="game" width="64" height="32"></canvas></body></html>';

test('m640 clock live mode passes the source through and clamps rewinding ticks', () => {
  let source = 100;
  const clock = createBootClock({ now: () => source });
  assert.equal(clock.now(), 100, 'pre-tick reads are a pure pass-through');
  assert.deepEqual(clock.tick(), { timestamp: 100, advanced: true, deltaMs: 0 });
  source = 50;
  assert.equal(clock.now(), 50, 'live reads stay a pure pass-through even after a tick');
  assert.deepEqual(clock.tick(), { timestamp: 100, advanced: false, deltaMs: 0 }, 'source-driven ticks clamp to the last tick instant');
  assert.equal(clock.getStats().clampedTicks, 1);
  source = 160;
  assert.deepEqual(clock.tick(), { timestamp: 160, advanced: true, deltaMs: 60 });
  assert.equal(clock.now(), 160);
});

test('m640 clock virtual mode pins the instant and setTime scrubs backwards', () => {
  let source = 1000;
  const clock = createBootClock({ now: () => source, virtual: true, startTime: 500 });
  assert.equal(clock.isVirtual(), true);
  assert.equal(clock.now(), 500, 'seed wins over the source');
  source = 9999;
  assert.equal(clock.now(), 500, 'virtual reads never consult the source after seeding');
  assert.deepEqual(clock.tick(), { timestamp: 500, advanced: false, deltaMs: 0 });
  assert.deepEqual(clock.tick(640), { timestamp: 640, advanced: true, deltaMs: 140 });
  assert.deepEqual(clock.setTime(200), { timestamp: 200, advanced: false, deltaMs: -440 });
  assert.equal(clock.now(), 200);
  assert.deepEqual(clock.tick(100), { timestamp: 200, advanced: false, deltaMs: 0 }, 'rewinding ticks clamp after a scrub');
  assert.equal(clock.getStats().scrubs, 1);
  assert.throws(() => clock.setTime(-1), RangeError);
  assert.throws(() => clock.setTime(Number.NaN), RangeError);
});

test('m640 clock dispose is idempotent and reads stay available', () => {
  const clock = createBootClock({ now: () => 42 });
  clock.tick(42);
  assert.deepEqual(clock.dispose(), { disposed: true, alreadyDisposed: false });
  assert.deepEqual(clock.dispose(), { disposed: true, alreadyDisposed: true });
  assert.equal(clock.now(), 42, 'now() remains readable for diagnostics');
  assert.throws(() => clock.tick(43), /disposed/);
  assert.throws(() => clock.setTime(43), /disposed/);
  assert.equal(clock.getStats().disposed, true);
});

test('m640 frame queue dispose drops pending callbacks and rejects new ones', () => {
  const queue = createFrameQueue();
  let ran = 0;
  queue.add(() => { ran += 1; });
  assert.deepEqual(queue.dispose(), { disposed: true, alreadyDisposed: false });
  assert.equal(queue.size(), 0);
  assert.deepEqual(queue.drain(16), { drained: 0, invoked: 0, errors: 0 });
  assert.equal(ran, 0, 'pending callbacks never run after dispose');
  assert.throws(() => queue.add(() => {}), /disposed/);
  assert.equal(queue.getStats().disposed, true);
  assert.deepEqual(queue.dispose(), { disposed: true, alreadyDisposed: true });
});

test('m640 boot platform now delegates to the supplied clock', () => {
  const fake = createFakeHost({ startTime: 2000 });
  const clock = createBootClock({ now: () => fake.host.now(), virtual: true, startTime: 123 });
  const queue = createFrameQueue();
  const platform = createBootPlatform(() => fake.host, queue, clock);
  assert.equal(platform.now(), 123, 'clock instant wins over the raw host');
  clock.setTime(456);
  assert.equal(platform.now(), 456);
  const live = createBootPlatform(() => fake.host, createFrameQueue());
  assert.equal(typeof live.now(), 'number', 'without a clock the host value is consulted');
});

function stubBoot(extraOptions = {}, assemblyExtra = {}) {
  const createAssembly = createStubAssemblyFactory(assemblyExtra);
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly },
      ...extraOptions,
    },
  });
  return { boot, createAssembly };
}

test('m640 live boot shares one tick instant across rAF, assembly and diagnostics', async () => {
  const { boot, createAssembly } = stubBoot();
  try {
    await boot.init();
    const handle = createAssembly.instances[0];
    const seen = [];
    boot.window.requestAnimationFrame((ts) => seen.push(ts));
    const first = boot.render(16);
    assert.equal(first.timestamp, 16);
    assert.deepEqual(seen, [16], 'game rAF receives the tick instant');
    assert.equal(handle.record.renderFrameCalls.at(-1), 16, 'assembly receives the same instant');
    assert.equal(typeof boot.now(), 'number', 'live reads pass the source through (frame ts does not pin them)');
    assert.equal(boot.getDiagnostics().clock.lastTickTimestamp, 16, 'diagnostics record the tick instant');
    const second = boot.render(8);
    assert.equal(second.timestamp, 16, 'a rewinding caller timestamp is clamped');
    assert.equal(boot.getDiagnostics().clock.clampedTicks, 1);
    assert.equal(boot.getDiagnostics().clock.virtual, false);
  } finally {
    boot.dispose();
  }
});

test('m640 virtual boot pins webhost performance.now and marks style on advancing dom-ui ticks', async () => {
  const dirty = [];
  const { boot, createAssembly } = stubBoot(
    { virtualTime: 1000, mode: 'dom-ui' },
    {
      onRenderFrame(timestamp, handle) {
        dirty.push({ timestamp, records: handle.record.dirtyRecords });
      },
    },
  );
  try {
    await boot.init();
    const handle = createAssembly.instances[0];
    handle.styleResolver = {};
    boot.window.performance.now();
    assert.equal(boot.window.performance.now(), 1000, 'webhost performance.now reads the pinned clock');
    assert.equal(boot.now(), 1000);
    boot.setVirtualTime(1040);
    const advanced = boot.render();
    assert.equal(advanced.timestamp, 1040);
    assert.equal(handle.record.renderFrameCalls.at(-1), 1040);
    assert.equal(boot.window.performance.now(), 1040, 'performance.now follows the scrubbed tick');
    const stats = boot.getDiagnostics().clock;
    assert.equal(stats.virtual, true);
    assert.equal(stats.scrubs, 1);
    assert.equal(stats.timestamp, 1040);
  } finally {
    boot.dispose();
  }
});

test('m640 virtual canvas2d boot presents at the pinned tick instant', async () => {
  const presenterStub = createStubPresenterFactory();
  const presents = [];
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      virtualTime: 2000,
      present(ctx) { presents.push(ctx.timestamp); },
      deps: { createAssembly: createStubAssemblyFactory(), createPresenter: presenterStub },
    },
  });
  try {
    await boot.init();
    boot.render(2040);
    boot.render(2040);
    assert.deepEqual(presents, [2040, 2040], 'each present hook sees the tick instant');
    assert.equal(boot.getDiagnostics().frames.presentedFrames, 2);
    assert.equal(boot.lastFrame.timestamp, 2040);
  } finally {
    boot.dispose();
  }
});

test('m640 dispose tears down clock and queue and fails setVirtualTime closed', async () => {
  const { boot } = stubBoot({ virtualTime: 3000 });
  await boot.init();
  let ran = 0;
  boot.window.requestAnimationFrame(() => { ran += 1; });
  const queue = boot.frameQueue;
  boot.dispose();
  assert.equal(boot.getDiagnostics().clock.disposed, true, 'diagnostics keep the disposed clock snapshot');
  assert.equal(boot.getDiagnostics().frameQueue.disposed, true);
  assert.equal(boot.now(), 3000, 'now() stays readable after dispose');
  assert.throws(
    () => boot.setVirtualTime(4000),
    (err) => err.code === 'AIR_WEB_BOOT_DISPOSED',
  );
  assert.throws(() => boot.render(4000), (err) => err.code === 'AIR_WEB_BOOT_DISPOSED');
  assert.throws(() => queue.add(() => { ran += 1; }), /disposed/);
  assert.equal(ran, 0, 'queued rAF callbacks never run after dispose');
  assert.equal(boot.dispose().alreadyDisposed, true, 'dispose stays idempotent');
});

test('m640 invalid virtualTime and clock options fail closed at factory time', () => {
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, virtualTime: -5 } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, virtualTime: 'soon' } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, clock: 7 } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
  assert.throws(
    () => createAirGameBoot({ env: createFakeEnv().env, options: { html: DOM_HTML, now: 7 } }),
    (err) => err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
  );
});
