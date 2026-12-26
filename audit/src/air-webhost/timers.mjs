/**
 * Timer and animation-frame services for the virtual window.
 *
 * - Injected scheduler: delegates setTimeout/clearTimeout to the scheduler
 *   (plus requestFrame/cancelFrame when present) so tests and hosts control
 *   time deterministically; setInterval re-arms a fresh timeout after each tick.
 * - Default: a queue driven by platform.now() / platform.requestFrame()
 *   (timers become due on frame ticks, intervals reschedule with their delay);
 *   when the platform offers no frame hook a 16ms frame timer in the same queue
 *   is used for requestAnimationFrame.
 *
 * Callbacks are wrapped so throws are routed to onCallbackError instead of
 * escaping into the scheduler. dispose() cancels every pending task.
 */

function normalizeDelay(delay) {
  const n = Number(delay);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Platform-driven timer queue: setTimeout / setInterval / requestFrame over
 * injected platform.now and platform.requestFrame.
 */
export function createPlatformTimerQueue(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform && typeof opts.platform === 'object' ? opts.platform : null;
  const now = typeof opts.now === 'function' ? opts.now : () => 0;
  const onError = typeof opts.onError === 'function' ? opts.onError : null;
  const hasPlatformFrame = !!(platform && typeof platform.requestFrame === 'function');
  const platformCancel = platform && typeof platform.cancelFrame === 'function'
    ? (handle) => platform.cancelFrame(handle)
    : null;

  const records = new Map();
  let nextId = 1;
  let sequence = 0;
  let framePending = false;
  let frameHandle = null;
  let requestingFrame = false;
  let disposed = false;

  function addRecord(kind, cb, delay, args) {
    if (disposed) throw new Error('AirWebHost timer queue is disposed');
    const id = nextId;
    nextId += 1;
    const d = normalizeDelay(delay);
    const rec = {
      id,
      kind,
      cb,
      args,
      delay: d,
      due: now() + d,
      seq: sequence,
    };
    sequence += 1;
    records.set(id, rec);
    if (hasPlatformFrame) scheduleFrame();
    return id;
  }

  function invokeRecord(rec, timestamp) {
    try {
      if (rec.kind === 'frame') rec.cb(timestamp);
      else rec.cb(...rec.args);
    } catch (err) {
      if (onError) {
        try { onError(err, rec.kind); } catch { /* ignore */ }
      }
    }
  }

  function runDue(nowMs) {
    const due = [];
    for (const rec of records.values()) {
      if (rec.due <= nowMs) due.push(rec);
    }
    due.sort((a, b) => (a.due - b.due) || (a.seq - b.seq));
    for (const rec of due) {
      if (!records.has(rec.id)) continue;
      if (rec.kind === 'interval') {
        invokeRecord(rec, nowMs);
        if (records.has(rec.id)) rec.due = rec.due + rec.delay;
      } else {
        records.delete(rec.id);
        invokeRecord(rec, nowMs);
      }
    }
  }

  function onFrame(timestamp) {
    framePending = false;
    frameHandle = null;
    const time = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now();
    runDue(time);
    if (!disposed && records.size > 0 && !requestingFrame) scheduleFrame();
  }

  function scheduleFrame() {
    if (disposed || framePending || records.size === 0 || !hasPlatformFrame) return;
    framePending = true;
    requestingFrame = true;
    let handle;
    try {
      handle = platform.requestFrame(onFrame);
    } catch (err) {
      framePending = false;
      requestingFrame = false;
      frameHandle = null;
      throw err;
    }
    requestingFrame = false;
    if (framePending) frameHandle = handle === undefined ? null : handle;
    else frameHandle = null;
  }

  function scheduleTimeout(cb, delay, args) {
    if (typeof cb !== 'function') throw new TypeError('setTimeout callback must be a function');
    return addRecord('timeout', cb, delay, args || []);
  }

  function scheduleInterval(cb, delay, args) {
    if (typeof cb !== 'function') throw new TypeError('setInterval callback must be a function');
    return addRecord('interval', cb, delay, args || []);
  }

  function clearTimer(id) {
    records.delete(id);
  }

  function requestFrame(cb) {
    if (typeof cb !== 'function') throw new TypeError('requestFrame callback must be a function');
    if (hasPlatformFrame) {
      return platform.requestFrame((timestamp) => {
        cb(typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now());
      });
    }
    return addRecord('frame', cb, 16, []);
  }

  function cancelFrame(id) {
    if (hasPlatformFrame) {
      if (platformCancel) {
        try { platformCancel(id); } catch { /* ignore platform cancel failures */ }
      }
      return;
    }
    clearTimer(id);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    records.clear();
    if (framePending && frameHandle !== null && platformCancel) {
      try { platformCancel(frameHandle); } catch { /* ignore */ }
    }
    framePending = false;
    frameHandle = null;
  }

  return {
    setTimeout: (cb, delay, ...args) => scheduleTimeout(cb, delay, args),
    clearTimeout: clearTimer,
    setInterval: (cb, delay, ...args) => scheduleInterval(cb, delay, args),
    clearInterval: clearTimer,
    requestFrame,
    cancelFrame,
    dispose,
    pendingCount() { return records.size; },
  };
}

/**
 * Unified timer service exposed on the virtual window.
 * Uses the injected scheduler when provided (falling back to a platform queue
 * for missing primitives), tracks every task, and cancels them on dispose().
 */
export function createTimerService(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const platform = opts.platform && typeof opts.platform === 'object' ? opts.platform : null;
  const scheduler = opts.scheduler && typeof opts.scheduler === 'object' ? opts.scheduler : null;
  const now = typeof opts.now === 'function' ? opts.now : () => 0;
  const onCallbackError = typeof opts.onCallbackError === 'function' ? opts.onCallbackError : null;

  const schedulerHasTimeout = !!(scheduler && typeof scheduler.setTimeout === 'function');
  const ownedQueue = schedulerHasTimeout
    ? null
    : createPlatformTimerQueue({ platform, now, onError: onCallbackError });

  const rawSetTimeout = schedulerHasTimeout
    ? (cb, delay, args) => scheduler.setTimeout(cb, delay, ...args)
    : (cb, delay, args) => ownedQueue.setTimeout(cb, delay, ...args);
  const rawClearTimeout = schedulerHasTimeout
    ? (typeof scheduler.clearTimeout === 'function' ? (handle) => scheduler.clearTimeout(handle) : null)
    : (handle) => ownedQueue.clearTimeout(handle);

  let rawRequestFrame = null;
  let rawCancelFrame = null;
  if (scheduler && typeof scheduler.requestFrame === 'function') {
    rawRequestFrame = (cb) => scheduler.requestFrame(cb);
    rawCancelFrame = typeof scheduler.cancelFrame === 'function' ? (handle) => scheduler.cancelFrame(handle) : null;
  } else if (scheduler && typeof scheduler.requestAnimationFrame === 'function') {
    rawRequestFrame = (cb) => scheduler.requestAnimationFrame(cb);
    rawCancelFrame = typeof scheduler.cancelAnimationFrame === 'function'
      ? (handle) => scheduler.cancelAnimationFrame(handle)
      : null;
  }
  if (!rawRequestFrame && platform && typeof platform.requestFrame === 'function') {
    rawRequestFrame = (cb) => platform.requestFrame(cb);
    rawCancelFrame = typeof platform.cancelFrame === 'function' ? (handle) => platform.cancelFrame(handle) : null;
  }
  if (!rawRequestFrame && ownedQueue) {
    rawRequestFrame = (cb) => ownedQueue.requestFrame(cb);
    rawCancelFrame = (handle) => ownedQueue.cancelFrame(handle);
  }
  if (!rawRequestFrame) {
    rawRequestFrame = (cb) => rawSetTimeout(() => cb(now()), 16, []);
    rawCancelFrame = rawClearTimeout;
  }

  const tasks = new Map();
  let nextId = 1;
  let disposed = false;

  function assertAlive() {
    if (disposed) throw new Error('AirWebHost is disposed');
  }

  function reportCallbackError(err, kind) {
    if (!onCallbackError) return;
    try { onCallbackError(err, kind); } catch { /* ignore error reporter failures */ }
  }

  function unregister(id) {
    const task = tasks.get(id);
    if (!task) return null;
    tasks.delete(id);
    return task;
  }

  function cancelTask(id) {
    const task = unregister(id);
    if (task && task.cancel) {
      try { task.cancel(); } catch { /* ignore injected cancel failures */ }
    }
  }

  function scheduleTimeout(cb, delay, ...args) {
    assertAlive();
    if (typeof cb !== 'function') throw new TypeError('setTimeout callback must be a function');
    const id = nextId;
    nextId += 1;
    const task = { kind: 'timeout', cancel: null };
    tasks.set(id, task);
    let ran = false;
    const wrapped = () => {
      ran = true;
      if (!tasks.has(id)) return;
      tasks.delete(id);
      try { cb(...args); } catch (err) { reportCallbackError(err, 'timeout'); }
    };
    let primitive;
    try {
      primitive = rawSetTimeout(wrapped, normalizeDelay(delay), []);
    } catch (err) {
      tasks.delete(id);
      throw err;
    }
    if (!ran && tasks.has(id)) {
      task.cancel = rawClearTimeout ? () => rawClearTimeout(primitive) : null;
    }
    return id;
  }

  function scheduleInterval(cb, delay, ...args) {
    assertAlive();
    if (typeof cb !== 'function') throw new TypeError('setInterval callback must be a function');
    const id = nextId;
    nextId += 1;
    const d = normalizeDelay(delay);
    const task = { kind: 'interval', cancel: null };
    tasks.set(id, task);
    function arm() {
      if (disposed || !tasks.has(id)) return;
      let fired = false;
      const tick = () => {
        fired = true;
        if (disposed || !tasks.has(id)) return;
        task.cancel = null;
        try { cb(...args); } catch (err) { reportCallbackError(err, 'interval'); }
        if (!disposed && tasks.has(id)) arm();
      };
      let primitive;
      try {
        primitive = rawSetTimeout(tick, d, []);
      } catch (err) {
        tasks.delete(id);
        throw err;
      }
      if (!fired && tasks.has(id)) {
        task.cancel = rawClearTimeout ? () => rawClearTimeout(primitive) : null;
      }
    }
    arm();
    return id;
  }

  function clearTimer(id) {
    cancelTask(id);
  }

  function armFrame(task, id, cb) {
    let fired = false;
    const wrapped = (timestamp) => {
      fired = true;
      if (!tasks.has(id)) return;
      tasks.delete(id);
      const time = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : now();
      try { cb(time); } catch (err) { reportCallbackError(err, 'animation-frame'); }
    };
    let primitive;
    try {
      primitive = rawRequestFrame(wrapped);
    } catch (err) {
      tasks.delete(id);
      throw err;
    }
    if (!fired && tasks.has(id)) {
      task.cancel = rawCancelFrame ? () => rawCancelFrame(primitive) : null;
    }
  }

  function scheduleAnimationFrame(cb) {
    assertAlive();
    if (typeof cb !== 'function') throw new TypeError('requestAnimationFrame callback must be a function');
    const id = nextId;
    nextId += 1;
    const task = { kind: 'raf', cancel: null };
    tasks.set(id, task);
    armFrame(task, id, cb);
    return id;
  }

  function cancelFrameTask(id) {
    cancelTask(id);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const id of [...tasks.keys()]) cancelTask(id);
    tasks.clear();
    if (ownedQueue) ownedQueue.dispose();
  }

  return {
    setTimeout: scheduleTimeout,
    clearTimeout: clearTimer,
    setInterval: scheduleInterval,
    clearInterval: clearTimer,
    requestAnimationFrame: scheduleAnimationFrame,
    cancelAnimationFrame: cancelFrameTask,
    dispose,
    pendingCount() { return tasks.size; },
  };
}
