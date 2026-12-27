/**
 * Deterministic virtual-clock frame advance for `--steps-file` steps (M998).
 *
 * Motivation (M937 §3.3): games clamp `dt` at 50ms, while an AIR headless
 * SwiftShader page only presents ~5-6 rAF ticks per wall second — a 4.5s
 * wall `wait` advances only ~1.0s of game time, so target hops/scores/
 * countdown phases never line up with the Chrome reference. This module is
 * the pure-Node half of the fix: it resolves one sanitised `{ type:
 * 'advance' }` step into an exact simulation plan and renders the page-side
 * pump expression the runner sends over CDP. The page pump advances the
 * game's virtual clock (`boot.setVirtualTime`, which pins
 * `performance.now()` / `Date.now()` / timer deadlines / rAF timestamps on
 * one shared timeline — see `src/air-web-boot/platform.mjs`) by a fixed
 * `frameMs` per simulated frame, then drains the game's pending rAF queue
 * (`boot.frameQueue.drain(t)`) at that exact instant, flushes microtasks,
 * and only then evaluates the optional `until` predicate against the game
 * virtual document/window. Game loop `update(dt)` therefore sees exactly
 * `frameMs` per frame, independent of SwiftShader wall render speed. No
 * wall-clock sleep participates in simulation advancement (one bounded 0ms
 * macrotask yield per frame keeps CDP/GC responsive and lets the host
 * compositor make progress, mirroring the M938 age-pump batch yield).
 *
 * All helpers here are pure string/number logic so they are unit-testable
 * in Node with mock page clocks — no Chrome needed.
 */

export const STEP_ADVANCE_DEFAULT_FRAME_MS = 16.6666667;
export const STEP_ADVANCE_DEFAULT_MAX_FRAMES = 600;
export const STEP_ADVANCE_MAX_FRAMES_CAP = 216000; // 1 hour of simulated ms at 60fps
export const STEP_ADVANCE_MAX_MS_CAP = 3600000; // one hour, mirrors FROZEN_CLOCK_MAX_MS
export const STEP_ADVANCE_MIN_FRAME_MS = 1;
export const STEP_ADVANCE_MAX_FRAME_MS = 1000;

/**
 * Sanitise one numeric field for an `advance` step: finite numbers only;
 * anything else (junk, strings, throwing coercions) yields `null`.
 */
export function sanitizeAdvanceNumber(value) {
  let n;
  try {
    n = typeof value === 'number' ? value : Number(value);
  } catch {
    return null;
  }
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve a raw `advance` step request into an exact, bounded plan:
 * `{ frames, frameMs, ms, maxFrames, until }`.
 *
 * - `frameMs`: explicit `frameMs` (or aliases `stepMs`/`simTime`-as-frame? no —
 *   `simTime` is a ms-duration alias, `stepMs` is the frame-step alias, matching
 *   the frozen driver's `stepMs` name), clamped to [1, 1000]; junk/absent
 *   falls back to `STEP_ADVANCE_DEFAULT_FRAME_MS` (16.6666667 ≈ 60fps).
 * - `frames`: explicit `frames` wins (truncated, >= 0); otherwise derived
 *   from `ms` (or its `simTime` alias) as `ceil(ms / frameMs)`; otherwise 0.
 * - `maxFrames`: explicit cap (truncated, >= 1); defaults to 600 when an
 *   `until` predicate is present (the predicate, not the nominal frame
 *   count, bounds the run) and to `frames` itself otherwise; always also
 *   capped at `STEP_ADVANCE_MAX_FRAMES_CAP` and at least `frames` when there
 *   is no predicate... actually the plan's effective budget is
 *   `min(frames, maxFrames)` when a predicate is set, else `frames`.
 * - `until`: string predicate expression (bounded by the caller to
 *   `STEP_EVAL_MAX_CHARS`); non-strings/empty sanitise to `null`.
 *
 * Never throws on hostile input.
 */
export function resolveAdvancePlan(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const read = (key) => {
    try { return src[key]; } catch { return undefined; }
  };

  let frameMs = sanitizeAdvanceNumber(read('frameMs') ?? read('stepMs'));
  if (frameMs === null || frameMs < STEP_ADVANCE_MIN_FRAME_MS) {
    frameMs = STEP_ADVANCE_DEFAULT_FRAME_MS;
  } else if (frameMs > STEP_ADVANCE_MAX_FRAME_MS) {
    frameMs = STEP_ADVANCE_MAX_FRAME_MS;
  }

  const rawMs = sanitizeAdvanceNumber(read('ms') ?? read('simTime'));
  const ms = rawMs !== null && rawMs >= 0 ? Math.min(rawMs, STEP_ADVANCE_MAX_MS_CAP) : null;

  const framesNum = sanitizeAdvanceNumber(read('frames'));
  let frames;
  if (framesNum !== null && framesNum >= 0) {
    frames = Math.trunc(framesNum);
  } else if (ms !== null && ms > 0) {
    frames = Math.ceil(ms / frameMs);
  } else {
    frames = 0;
  }
  frames = Math.min(frames, STEP_ADVANCE_MAX_FRAMES_CAP);

  const hasUntil = typeof read('until') === 'string' && read('until').length > 0;
  const maxNum = sanitizeAdvanceNumber(read('maxFrames'));
  let maxFrames;
  if (maxNum !== null && maxNum >= 1) {
    maxFrames = Math.trunc(maxNum);
  } else if (hasUntil) {
    maxFrames = STEP_ADVANCE_DEFAULT_MAX_FRAMES;
  } else {
    maxFrames = frames;
  }
  maxFrames = Math.min(Math.max(maxFrames, 1), STEP_ADVANCE_MAX_FRAMES_CAP);

  const untilRaw = read('until');
  const until = typeof untilRaw === 'string' && untilRaw.length > 0 ? untilRaw : null;

  return { frames, frameMs, ms, maxFrames, until };
}

/**
 * Page-side expression for one `advance` step (M998). Staged inputs live on
 * `window.__airSampleStepAdvance` (plan object) and
 * `window.__airSampleStepAdvanceUntil` (predicate source string, may be
 * null) so arbitrary user expressions never need quoting into generated
 * code — same staging doctrine as the M978 eval wrapper.
 *
 * The pump, per simulated frame:
 *   1. read the game-visible start instant (`boot.now()`, falling back to
 *      the virtual clock's current instant),
 *   2. `target = start + (i+1) * frameMs` (absolute, so float drift never
 *      compounds across frames),
 *   3. `boot.setVirtualTime(target)` — scrubs the pinned boot clock, hence
 *      `performance.now()`, virtual `Date.now()` and timer deadlines all
 *      read `target` immediately,
 *   4. `boot.frameQueue.drain(target)` — invokes the game's pending rAF
 *      callbacks with the exact sim timestamp (each game loop re-registers
 *      for the next frame, exactly like a host tick; the drain snapshot
 *      semantics guarantee one game tick per simulated frame),
 *   5. `await Promise.resolve()` — flush microtasks queued by the drain,
 *   6. evaluate `until` (when set) in the game-document binding and stop
 *      early when truthy,
 *   7. `await` one bounded 0ms macrotask yield (CDP/GC responsiveness only;
 *      never advances game time).
 * When the boot clock is live (no `setVirtualTime` — `boot.now()` follows
 * wall time), the expression records `scrubbed:false` and still drains the
 * frame queue at the target instant so the frame count stays exact; game
 * `performance.now()` reads then follow the host clock (the step merely
 * pumps frames). Fake/minimal boots without `frameQueue`/`setVirtualTime`
 * degrade the same way instead of throwing.
 *
 * Returns (via CDP `returnByValue`, no JSON.stringify — the IIFE is async):
 * `{ ok, framesRun, simNowMs, startNowMs, frameMs, untilMet, scrubbed,
 *    drainedFrames, untilError }`. Page exceptions degrade to
 * `ok:false` records, never a throw across the CDP boundary.
 */
export const STEP_ADVANCE_EXPRESSION = [
  '(async () => {',
  '  const plan = window.__airSampleStepAdvance || {};',
  '  const untilSrc = window.__airSampleStepAdvanceUntil || null;',
  '  const frameMs = Number(plan.frameMs) > 0 ? Number(plan.frameMs) : 16.6666667;',
  '  const budget = Number(plan.budget) >= 0 ? Math.trunc(Number(plan.budget)) : 0;',
  '  const boot = window.__airSampleBoot || null;',
  '  const gameWindow = boot && boot.window && typeof boot.window === "object" ? boot.window : null;',
  '  let doc = null;',
  '  if (gameWindow && gameWindow.document) doc = gameWindow.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.document) doc = boot.webhost.document;',
  '  if (!doc && boot && boot.webhost && boot.webhost.window && boot.webhost.window.document) doc = boot.webhost.window.document;',
  '  if (!doc) doc = window.document;',
  '  const win = gameWindow;',
  '  function readNow() {',
  '    try {',
  '      if (boot && typeof boot.now === "function") {',
  '        const v = boot.now();',
  '        if (typeof v === "number" && Number.isFinite(v)) return v;',
  '      }',
  '    } catch (e) { /* fall through */ }',
  '    try {',
  '      if (win && win.performance && typeof win.performance.now === "function") return win.performance.now();',
  '    } catch (e) { /* fall through */ }',
  '    return 0;',
  '  }',
  '  const startNowMs = readNow();',
  '  let untilFn = null;',
  '  if (typeof untilSrc === "string" && untilSrc.length > 0) {',
  '    try {',
  '      untilFn = new Function("boot", "document", "gameWindow", "win", "return (" + untilSrc + "\\n);");',
  '    } catch (e) {',
  '      return { ok: false, framesRun: 0, simNowMs: startNowMs, startNowMs, frameMs, untilMet: false, scrubbed: false, drainedFrames: 0, untilError: String(e && e.message ? e.message : e) };',
  '    }',
  '  }',
  '  let framesRun = 0;',
  '  let untilMet = false;',
  '  let untilError = null;',
  '  let scrubbed = false;',
  '  let drainedFrames = 0;',
  '  try {',
  '    for (let i = 0; i < budget; i += 1) {',
  '      const target = startNowMs + (i + 1) * frameMs;',
  '      if (boot && typeof boot.setVirtualTime === "function") {',
  '        try { boot.setVirtualTime(target); scrubbed = true; } catch (e) { scrubbed = false; }',
  '      }',
  '      if (boot && boot.frameQueue && typeof boot.frameQueue.drain === "function") {',
  '        try {',
  '          const res = boot.frameQueue.drain(target);',
  '          const n = res && typeof res.invoked === "number" ? res.invoked : (res && typeof res.drained === "number" ? res.drained : 0);',
  '          drainedFrames += Math.max(0, n);',
  '        } catch (e) { /* queue implementations absorb callback errors */ }',
  '      }',
  '      framesRun = i + 1;',
  '      await Promise.resolve();',
  '      if (untilFn) {',
  '        let verdict;',
  '        try { verdict = untilFn(boot, doc, gameWindow, win); }',
  '        catch (e) {',
  '          untilError = String(e && e.message ? e.message : e);',
  '          break;',
  '        }',
  '        if (verdict && typeof verdict.then === "function") {',
  '          try { verdict = await verdict; }',
  '          catch (e) {',
  '            untilError = String(e && e.message ? e.message : e);',
  '            break;',
  '          }',
  '        }',
  '        if (verdict) { untilMet = true; break; }',
  '      }',
  '      // Bounded 0ms macrotask yield: lets CDP/GC and the host compositor',
  '      // make progress between simulated frames. It never advances game',
  '      // time (the virtual clock only moves via scrub + drain above).',
  '      await new Promise((resolve) => { setTimeout(resolve, 0); });',
  '    }',
  '  } catch (e) {',
  '    return { ok: false, error: String(e && e.message ? e.message : e), framesRun, simNowMs: readNow(), startNowMs, frameMs, untilMet, scrubbed, drainedFrames, untilError };',
  '  }',
  '  return { ok: untilError === null, framesRun, simNowMs: readNow(), startNowMs, frameMs, untilMet, scrubbed, drainedFrames, untilError };',
  '})()',
].join('\n');
