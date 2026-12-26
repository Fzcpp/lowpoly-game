/**
 * Deterministic virtual frame clock for driving rAF-based runtimes
 * without real timers. Frame timestamps are monotonic; callbacks run in
 * request order; a callback that re-requests a frame is scheduled for
 * the next tick, never re-entered synchronously.
 */
export function createVirtualClock(options = {}) {
  const startTimeMs = options.startTimeMs !== undefined ? options.startTimeMs : 0;
  if (typeof startTimeMs !== 'number' || !Number.isFinite(startTimeMs) || startTimeMs < 0) {
    throw new RangeError(`startTimeMs must be a finite number >= 0, got ${startTimeMs}`);
  }
  let nowMs = startTimeMs;
  let nextId = 1;
  const pending = new Map();

  function now() {
    return nowMs;
  }

  function requestFrame(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('requestFrame callback must be a function');
    }
    const id = nextId++;
    pending.set(id, callback);
    return id;
  }

  function cancelFrame(id) {
    return pending.delete(id);
  }

  function pendingCount() {
    return pending.size;
  }

  function tick(deltaMs = 16.666666666666668) {
    if (typeof deltaMs !== 'number' || !Number.isFinite(deltaMs) || deltaMs < 0) {
      throw new RangeError(`tick deltaMs must be a finite number >= 0, got ${deltaMs}`);
    }
    nowMs += deltaMs;
    const batch = [...pending.entries()];
    for (const [id] of batch) pending.delete(id);
    const timestamp = nowMs;
    const results = [];
    for (const [, callback] of batch) {
      results.push(callback(timestamp));
    }
    return { timestamp, executed: batch.length, results };
  }

  function runFrames(count, deltaMs = 16.666666666666668) {
    if (!Number.isInteger(count) || count < 0) {
      throw new RangeError(`runFrames count must be an integer >= 0, got ${count}`);
    }
    const timestamps = [];
    for (let i = 0; i < count; i++) {
      const step = tick(deltaMs);
      timestamps.push(step.timestamp);
      if (pending.size === 0 && i < count - 1) {
        // Advance empty frames silently; still monotonic. No callbacks needed.
      }
    }
    return timestamps;
  }

  function reset(nextStartMs = startTimeMs) {
    if (typeof nextStartMs !== 'number' || !Number.isFinite(nextStartMs) || nextStartMs < 0) {
      throw new RangeError(`reset startTimeMs must be a finite number >= 0, got ${nextStartMs}`);
    }
    nowMs = nextStartMs;
    pending.clear();
    // Keep ids monotonic across resets so stale ids never alias new frames.
  }

  return {
    now,
    requestFrame,
    cancelFrame,
    tick,
    runFrames,
    pendingCount,
    reset,
    // rAF-shaped aliases for drop-in runtime driving.
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: cancelFrame,
  };
}

export function createFrameDriver(clock) {
  if (!clock || typeof clock.requestFrame !== 'function') {
    throw new TypeError('createFrameDriver expects a virtual clock (see createVirtualClock)');
  }
  return function driveFrames(frameCount, deltaMs, onFrame) {
    const timestamps = [];
    let remaining = frameCount;
    if (!Number.isInteger(frameCount) || frameCount < 0) {
      throw new RangeError(`frameCount must be an integer >= 0, got ${frameCount}`);
    }
    const step = () => {
      if (remaining <= 0) return;
      remaining -= 1;
      clock.requestFrame((ts) => {
        timestamps.push(ts);
        if (typeof onFrame === 'function') onFrame(ts);
        if (remaining > 0) clock.requestFrame(step);
      });
    };
    if (frameCount > 0) {
      clock.requestFrame(step);
      let guard = 0;
      while (clock.pendingCount() > 0 && guard < frameCount + 5) {
        clock.tick(deltaMs);
        guard += 1;
      }
    }
    return timestamps;
  };
}
