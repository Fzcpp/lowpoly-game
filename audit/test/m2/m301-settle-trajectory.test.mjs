import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  settleWaitInPage,
  pauseInfiniteInPage,
  resumeInfiniteInPage,
  seekInfiniteInPage,
  SETTLE_WAIT_MS,
} from '../../tools/m2/settle-wait.mjs';
import {
  GAME_STEPS,
  GLOBAL_LIVE_FIELDS_FOR_ZERO_TOLERANCE,
  getGameSteps,
  getGameLiveFields,
  assertValidSteps,
} from '../../tools/m2/trajectories.mjs';
import { normalizeSnapshot, compareTraces } from '../../tools/m2/trace-normalize.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

// ---------------------------------------------------------------------------
// M301 teeth: A1 settle wait (finite awaited, infinite untouched by the
// wait itself), A2 metro menu-only trajectory, clash exit parity,
// zero-tolerance guard. All pure-Node: a fake document drives the
// in-page functions through vm so no browser is needed.
// ---------------------------------------------------------------------------

function fakeAnimation({ iterations = 1, playState = 'running', finishSynchronously = true } = {}) {
  const a = {
    playState,
    effect: { getTiming: () => ({ iterations }) },
    pauseCalls: 0,
    playCalls: 0,
    finished: null,
    pause() { this.pauseCalls += 1; this.playState = 'paused'; },
    play() { this.playCalls += 1; this.playState = 'running'; },
  };
  a.finished = new Promise((resolve) => {
    if (finishSynchronously) queueMicrotask(() => { a.playState = 'finished'; resolve(a); });
    else a._resolve = resolve;
  });
  a.finish = () => { a.playState = 'finished'; a._resolve && a._resolve(a); };
  return a;
}

function fakePage(animations) {
  const rafQueue = [];
  const ctx = {
    document: { getAnimations: () => animations.slice() },
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    Promise,
    console,
  };
  ctx.globalThis = ctx;
  ctx.Date = Date;
  vm.createContext(ctx);
  const flushRaf = () => { while (rafQueue.length) { const cb = rafQueue.shift(); cb(); } };
  return { ctx, flushRaf };
}

test('M301 teeth: settle helpers are standalone serializable page functions', () => {
  for (const fn of [settleWaitInPage, pauseInfiniteInPage, resumeInfiniteInPage, seekInfiniteInPage]) {
    const src = String(fn);
    assert.ok(!src.includes('require('), 'helper must be self-contained: ' + fn.name);
    // Playwright serializes the function source; it must parse alone.
    new vm.Script('(' + src.replace(/^function \w+/, 'function') + ')');
  }
  assert.equal(typeof SETTLE_WAIT_MS, 'number');
  assert.ok(SETTLE_WAIT_MS >= 1000, 'settle budget must cover the .62s fade-up tail, not the old 320ms');
});

test('M301 teeth: finite animations are awaited, infinite ones left running by the wait', async () => {
  // The fake finite animation finishes on a microtask; the vm realm's
  // Promise is the host Promise (ctx.Promise), so awaiting the returned
  // promise from the host is the same job queue.
  const finite = fakeAnimation({ iterations: 1 });
  const infinite = fakeAnimation({ iterations: Infinity, finishSynchronously: false });
  const { ctx, flushRaf } = fakePage([finite, infinite]);
  vm.runInContext(`globalThis.__settle = (${String(settleWaitInPage)});`, ctx);
  const p = ctx.__settle(2000);
  for (let i = 0; i < 12; i += 1) { await Promise.resolve(); flushRaf(); }
  await p;
  assert.equal(finite.playState, 'finished', 'finite animation must be awaited to finished');
  assert.equal(infinite.playState, 'running', 'infinite animation must NOT be paused by the settle wait');
  assert.equal(infinite.pauseCalls, 0);
});

test('M301 teeth: an already-finished finite set resolves immediately (with double rAF)', async () => {
  const done = fakeAnimation({ iterations: 2, playState: 'finished', finishSynchronously: false });
  const { ctx, flushRaf } = fakePage([done]);
  vm.runInContext(`globalThis.__settle = (${String(settleWaitInPage)});`, ctx);
  const raced = await Promise.race([
    (async () => { const p = ctx.__settle(2000); for (let i = 0; i < 6; i += 1) { await Promise.resolve(); flushRaf(); } return p; })(),
    new Promise((_, reject) => setTimeout(() => reject(new Error('settle hung')), 3000)),
  ]);
  assert.ok(raced && typeof raced.settledAt === 'number', 'must resolve with a settle stamp');
});

test('M301 teeth: never-finishing finite animation is bounded by the timeout, not a hang', async () => {
  const stuck = fakeAnimation({ iterations: 1, finishSynchronously: false });
  const { ctx, flushRaf } = fakePage([stuck]);
  vm.runInContext(`globalThis.__settle = (${String(settleWaitInPage)});`, ctx);
  const started = Date.now();
  const p = ctx.__settle(80);
  for (let i = 0; i < 20 && stuck.playState !== 'finished'; i += 1) { await new Promise((r) => setTimeout(r, 10)); flushRaf(); }
  await p;
  assert.ok(Date.now() - started < 2000, 'settle must give up near its budget instead of hanging');
  assert.equal(stuck.playState, 'running', 'stuck animation stays as-is (honest snapshot follows)');
});

test('M301 teeth: pause/resume touch only infinite running animations and round-trip via the stash', () => {
  const infA = fakeAnimation({ iterations: Infinity });
  const infPaused = fakeAnimation({ iterations: Infinity, playState: 'paused' });
  const fin = fakeAnimation({ iterations: 1 });
  const { ctx } = fakePage([infA, infPaused, fin]);
  vm.runInContext(`globalThis.__pause = (${String(pauseInfiniteInPage)}); globalThis.__resume = (${String(resumeInfiniteInPage)});`, ctx);
  assert.equal(ctx.__pause(), 1, 'only the RUNNING infinite animation is paused');
  assert.equal(infA.playState, 'paused');
  assert.equal(fin.pauseCalls, 0, 'finite animations are never paused');
  assert.equal(infPaused.pauseCalls, 0, 'already-paused infinite animations are left alone');
  assert.equal(ctx.__resume(), 1);
  assert.equal(infA.playState, 'running', 'resume restores only what pause took');
  assert.equal(ctx.__resume(), 0, 'second resume is a no-op (stash cleared)');
});

test('M301 teeth: seek anchors infinite phase (pause-in-place froze each arm at its own phase)', () => {
  const infA = fakeAnimation({ iterations: Infinity, finishSynchronously: false });
  infA.currentTime = 1234;
  const fin = fakeAnimation({ iterations: 1, finishSynchronously: false });
  fin.currentTime = 50;
  const { ctx } = fakePage([infA, fin]);
  vm.runInContext(`globalThis.__seek = (${String(seekInfiniteInPage)}); globalThis.__resume = (${String(resumeInfiniteInPage)});`, ctx);
  assert.equal(ctx.__seek(), 1, 'only the running infinite animation is seeked+paused');
  assert.equal(infA.currentTime, 0, 'phase anchor: every arm reads the same float keyframe');
  assert.equal(infA.playState, 'paused');
  assert.equal(fin.currentTime, 50, 'finite animations keep their own clock (settle awaits them)');
  assert.equal(fin.playState, 'running');
  assert.equal(ctx.__resume(), 1);
  assert.equal(infA.playState, 'running');
});

test('M301 teeth: worker settles before every snapshot and pauses infinite only for the read', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'remote-worker.mjs'), 'utf8');
  assert.ok(!src.includes('waitForTimeout(320)'), 'fixed 320ms wait must be gone');
  assert.ok(src.includes('settleWaitInPage'), 'worker must run the settle wait');
  assert.ok(src.includes('seekInfiniteInPage') && src.includes('resumeInfiniteInPage'), 'worker must seek/resume infinite animations around the read');
  const settleAt = src.indexOf('page.evaluate(settleWaitInPage');
  // The snapshot evaluate also carries a spec object; locate it after settle.
  const snapshotAt = src.indexOf('globalThis.__m2SnapshotFn(spec)', settleAt);
  const pauseAt = src.indexOf('page.evaluate(seekInfiniteInPage', settleAt);
  const resumeAt = src.indexOf('page.evaluate(resumeInfiniteInPage', settleAt);
  assert.ok(settleAt > 0 && pauseAt > settleAt && snapshotAt > pauseAt && resumeAt > snapshotAt,
    'order must be: settle -> seek infinite -> snapshot -> resume');
});

test('M301 teeth: orchestrator stages settle-wait.mjs next to the worker (ESM not-found guard)', () => {
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'run-m2-dual.mjs'), 'utf8');
  assert.ok(src.includes("'settle-wait.mjs'"), 'settle-wait.mjs must be copied and scp-staged');
  assert.ok(src.includes("path.join(HERE, 'settle-wait.mjs')"), 'staging must copy from tools/m2/');
});

test('M301 teeth: metro trajectory is menu-only (no run start, no wall-clock HUD surface)', () => {
  const steps = GAME_STEPS['metro-dash'];
  assert.equal(assertValidSteps('metro-dash', steps), true);
  assert.ok(steps.length >= 5, 'must keep the >=5 step guard');
  const selectors = steps.map((s) => s.selector).filter(Boolean);
  assert.ok(!selectors.includes('#start-btn'), 'A2: must not start a run (score/distance are wall-clock integrals)');
  assert.ok(!selectors.includes('#pause-btn') && !selectors.includes('#resume-btn') && !selectors.includes('#again-btn'),
    'A2: no running-state transitions either (their snapshots carry the same wall-clock texts)');
  assert.ok(steps.some((s) => s.selector === '#sound-btn'), 'deterministic sound toggle stays');
  assert.ok(steps.filter((s) => s.action === 'pressKey').length >= 2, 'keyboard surface (Escape no-op + M toggle pair) included');
  // The generic probe must not pull the wall-clock HUD texts in
  // (trajectories.mjs GAME_GENERIC_SELECTORS documents this caliber).
  assert.deepEqual(getGameLiveFields('metro-dash'), {}, 'metro declares no live fields: menu texts are deterministic');
});

test('M301 teeth: clash exit parity (pause -> resume -> pause-again -> quit-visible -> title)', () => {
  const steps = GAME_STEPS['clash-royale'];
  assert.equal(assertValidSteps('clash-royale', steps), true);
  const names = steps.map((s) => s.name);
  assert.ok(!names.includes('clear-selection'),
    'the extra Escape is gone: during countdown selectCard is gated off, so it opened the modal and shifted every later toggle');
  const idx = (n) => names.indexOf(n);
  assert.ok(idx('pause-battle') > idx('select-card'), 'pause follows card selection');
  assert.ok(idx('resume-battle') === idx('pause-battle') + 1, 'resume is the immediate next Escape');
  assert.ok(idx('pause-again') === idx('resume-battle') + 1, 'pause-again reopens the modal');
  assert.ok(idx('quit-to-title') === idx('pause-again') + 1, 'quit immediately follows the reopened modal (button visible)');
  const quit = steps[idx('quit-to-title')];
  assert.equal(quit.action, 'click');
  assert.equal(quit.selector, '#quit-battle-btn');
  assert.equal(quit.force, true, 'modal buttons stay force-clicked (covered during opening)');
  assert.equal(names[idx('title-again')].valueOf(), 'title-again');
  assert.ok(steps[idx('title-again')].expect === '#screen-title', 'trajectory still proves the return to title');
  // No stale references to the removed step anywhere in the file.
  assert.ok(steps.every((s) => s.name !== 'clear-selection'));
});

test('M301 teeth: zero-tolerance guard exists; no global rect tolerance is smuggled in', () => {
  assert.deepEqual({ ...GLOBAL_LIVE_FIELDS_FOR_ZERO_TOLERANCE }, { rectTolerancePx: 0 });
  const traj = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'trajectories.mjs'), 'utf8');
  assert.ok(!/rectTolerancePx\s*[:=]\s*[^0\n]/.test(traj.replace('rectTolerancePx: 0', '')), 'only 0 may be declared');
  const cmp = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm2', 'compare.mjs'), 'utf8');
  assert.ok(!cmp.includes('rectTolerance'), 'compare accepts no tolerance knob (B1 needs a ruling)');
});

test('M301 teeth: sweep2 clash/fruit geometry divergence is what A1 targets (rect-only, no text)', () => {
  // Re-derive from first principles with the normalizer: a 0.05px rect.y
  // wobble alone must fail the strict compare, and must pass ignoreRects
  // — proving the divergence class A1 removes is purely geometric,
  // while any text change still fails under both calibers.
  const snap = (y, text) => ({
    root: { node: 'element', tag: 'div', id: '', attrs: {}, rect: { x: 0, y, width: 10, height: 10 }, children: [{ node: 'text', text }] },
    screens: {},
  });
  const a = normalizeSnapshot(snap(242.31, '你'));
  const rectWobble = normalizeSnapshot(snap(242.36, '你'));
  const textChanged = normalizeSnapshot(snap(242.31, '敌方'));
  assert.notDeepEqual(a, rectWobble, 'strict compare keeps rects (zero tolerance)');
  assert.equal(compareTraces({ gameId: 'x', arm: 'native', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.31, '你') }], pageErrors: [] },
    { gameId: 'x', arm: 'native-again', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.36, '你') }], pageErrors: [] },
    { ignoreRects: true }).matched, true, 'rect-only wobble passes ONLY under ignoreRects');
  assert.equal(compareTraces({ gameId: 'x', arm: 'native', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.31, '你') }], pageErrors: [] },
    { gameId: 'x', arm: 'bridge-guard', steps: [{ name: 's', action: 'waitMs', ok: true, snapshot: snap(242.31, '敌方') }], pageErrors: [] },
    { ignoreRects: true }).matched, false, 'a text change still fails under ignoreRects (A1 does not widen the gate)');
  assert.deepEqual(textChanged.root.children[0].text, '敌方');
});
