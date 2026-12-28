import { FALLBACK_REASON_CODES, FALLBACK_REASON_COUNT } from './metrics.mjs';

export { FALLBACK_REASON_CODES };

export const L3_WINDOW_MS = 1000;
export const L3_PIN_THRESHOLD = 5;
export const L3_RING_SIZE = 6;

function defaultClock() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function createTierState() {
  return {
    currentTier: 1,
    pinned: false,
    pinnedAt: 0,
    ringPtr: 0,
    timestamps: new Float64Array(L3_RING_SIZE).fill(NaN),
    l3FallbackCount: 0,
    l3ReasonCounts: new Uint32Array(FALLBACK_REASON_COUNT),
    blockedAttempts: 0,
  };
}

function countInWindow(state, now) {
  let count = 0;
  const timestamps = state.timestamps;
  for (let i = 0; i < timestamps.length; i += 1) {
    const ts = timestamps[i];
    if (Number.isNaN(ts)) continue;
    const delta = now - ts;
    if (delta >= 0 && delta < L3_WINDOW_MS) count += 1;
  }
  return count;
}

function describeValue(value) {
  try {
    const type = typeof value;
    if (type === 'number') return Number.isFinite(value) ? String(value) : String(value);
    if (type === 'bigint') return `${value}n`;
    if (type === 'symbol') return value.toString();
    if (value === null) return 'null';
    if (type === 'string') return JSON.stringify(value);
    if (type === 'boolean' || type === 'undefined') return String(value);
    if (Array.isArray(value)) return 'array';
    return type;
  } catch {
    return 'unknown';
  }
}

function describeError(err) {
  try {
    if (err && typeof err.message === 'string') return err.message;
    return String(err);
  } catch {
    return 'unknown error';
  }
}

const REQUIRED_TIER_COUNTERS = ['l1', 'l2', 'l3', 'pinnedComponents', 'circuitOpened'];

function readOptionsField(options, field) {
  try {
    return options[field];
  } catch (err) {
    throw new TypeError(`TierController: options.${field} could not be read: ${describeError(err)}`);
  }
}

function validateMetrics(metrics) {
  if (!metrics || (typeof metrics !== 'object' && typeof metrics !== 'function')) {
    throw new TypeError('TierController: metrics from createMetrics() is required');
  }
  let recordFallback;
  try {
    recordFallback = metrics.recordFallback;
  } catch (err) {
    throw new TypeError(`TierController: metrics.recordFallback could not be read: ${describeError(err)}`);
  }
  if (typeof recordFallback !== 'function') {
    throw new TypeError('TierController: metrics from createMetrics() is required');
  }
  let tierCounts;
  try {
    tierCounts = metrics.tierCounts;
  } catch (err) {
    throw new TypeError(`TierController: metrics.tierCounts could not be read: ${describeError(err)}`);
  }
  if (!tierCounts || typeof tierCounts !== 'object') {
    throw new TypeError('TierController: metrics from createMetrics() is required');
  }
  for (const key of REQUIRED_TIER_COUNTERS) {
    let value;
    try {
      value = tierCounts[key];
    } catch (err) {
      throw new TypeError(`TierController: metrics.tierCounts.${key} could not be read: ${describeError(err)}`);
    }
    if (!Number.isInteger(value) || value < 0) {
      throw new TypeError(
        `TierController: metrics.tierCounts.${key} must be a non-negative integer, got ${describeValue(value)}`,
      );
    }
    // Frozen / accessor-only counters cannot be incremented later; reject
    // them now instead of failing obscurely on the first recordTier call.
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(tierCounts, key);
    } catch (err) {
      throw new TypeError(`TierController: metrics.tierCounts.${key} could not be inspected: ${describeError(err)}`);
    }
    if (!descriptor || descriptor.writable !== true) {
      throw new TypeError(`TierController: metrics.tierCounts.${key} must be writable`);
    }
  }
}

function assertTier(tier) {
  if (tier !== 1 && tier !== 2 && tier !== 3) {
    throw new RangeError(`TierController: tier must be 1, 2 or 3, got ${describeValue(tier)}`);
  }
}

function assertReasonCode(code) {
  if (!Number.isInteger(code) || code < 0 || code >= FALLBACK_REASON_COUNT) {
    throw new RangeError(`TierController: reasonCode must be an integer in [0, ${FALLBACK_REASON_COUNT - 1}], got ${describeValue(code)}`);
  }
}

function readStateNow(clock) {
  try {
    const now = clock();
    if (typeof now !== 'number' || !Number.isFinite(now)) return NaN;
    return now;
  } catch {
    return NaN;
  }
}

function metricsError(err) {
  return new TypeError(`TierController: metrics recording failed: ${describeError(err)}`);
}

export class TierController {
  constructor(options = {}) {
    if (options === null || (typeof options !== 'object' && typeof options !== 'function')) {
      throw new TypeError('TierController: options must be an object');
    }
    const clock = readOptionsField(options, 'clock') === undefined
      ? defaultClock
      : readOptionsField(options, 'clock');
    const metrics = readOptionsField(options, 'metrics');
    if (typeof clock !== 'function') throw new TypeError('TierController: clock must be a function');
    validateMetrics(metrics);
    this.clock = clock;
    this.metrics = metrics;
    this._states = new Map();
  }

  _key(handleOrId) {
    let slotId;
    let readOk = true;
    try {
      slotId = (handleOrId && typeof handleOrId === 'object') ? handleOrId.slotId : handleOrId;
    } catch {
      readOk = false;
    }
    if (!readOk || !Number.isInteger(slotId) || slotId <= 0) {
      throw new TypeError('TierController: expected an instance handle with a positive slotId');
    }
    return slotId;
  }

  attach(handle) {
    const key = this._key(handle);
    let state = this._states.get(key);
    if (!state) {
      state = createTierState();
      this._states.set(key, state);
    }
    return state;
  }

  _ensure(handle) {
    const key = this._key(handle);
    let state = this._states.get(key);
    if (!state) {
      state = createTierState();
      this._states.set(key, state);
    }
    return state;
  }

  isPinned(handle) {
    const state = this._states.get(this._key(handle));
    return Boolean(state && state.pinned);
  }

  getState(handle) {
    const state = this._states.get(this._key(handle));
    if (!state) return null;
    const now = readStateNow(this.clock);
    return {
      currentTier: state.currentTier,
      pinned: state.pinned,
      pinnedL3: state.pinned,
      pinnedAt: state.pinnedAt,
      l3FallbackCount: state.l3FallbackCount,
      l3ReasonCounts: Array.from(state.l3ReasonCounts),
      l3EventsInWindow: Number.isFinite(now) ? countInWindow(state, now) : 0,
      blockedAttempts: state.blockedAttempts,
    };
  }

  recordTier(handle, tier, reasonCode = 0) {
    assertTier(tier);
    assertReasonCode(reasonCode);
    const key = this._key(handle);
    let now;
    try {
      now = this.clock();
    } catch (err) {
      throw new TypeError(`TierController: clock must return a finite number, got ${describeValue(now)} (${describeError(err)})`);
    }
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError(`TierController: clock must return a finite number, got ${describeValue(now)}`);
    }
    let state = this._states.get(key);
    const created = !state;
    if (created) {
      state = createTierState();
    }
    const previous = state.currentTier;
    const tierCounts = this.metrics.tierCounts;
    const tierKey = tier === 1 ? 'l1' : tier === 2 ? 'l2' : 'l3';
    const transitionKey = previous !== tier ? `l${previous}ToL${tier}` : null;
    let tierCountBefore;
    let transitionBefore;
    let hasTransitionBefore = false;
    try {
      if (tierCounts === null || typeof tierCounts !== 'object') throw new Error('metrics.tierCounts is missing');
      tierCountBefore = tierCounts[tierKey];
      if (transitionKey !== null) {
        const existing = tierCounts[transitionKey];
        if (existing !== undefined) {
          hasTransitionBefore = true;
          transitionBefore = existing;
          tierCounts[transitionKey] = existing + 1;
        }
      }
      tierCounts[tierKey] = tierCountBefore + 1;
    } catch (err) {
      try {
        if (tierCounts && typeof tierCounts === 'object') {
          if (tierCountBefore !== undefined) tierCounts[tierKey] = tierCountBefore;
          if (hasTransitionBefore && transitionKey !== null) tierCounts[transitionKey] = transitionBefore;
        }
      } catch { /* best-effort rollback */ }
      if (created) {
        // State was never stored, so nothing to roll back.
      }
      throw metricsError(err);
    }
    if (created) this._states.set(key, state);
    if (previous !== tier) {
      // Transition counter was already applied above only when it existed;
      // mirror the original no-op for unknown transition keys. The counter
      // increment itself is not repeated here.
      state.currentTier = tier;
    }
    if (tier === 2) {
      if (reasonCode > 0) {
        try {
          this.metrics.recordFallback(reasonCode);
        } catch (err) {
          this._rollbackTierWrite(state, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previous, created, key);
          throw metricsError(err);
        }
      }
      return { tier: 2, reasonCode, pinnedL3: state.pinned, circuitOpened: false };
    }
    if (tier === 3) {
      const effectiveReason = reasonCode === 0 ? FALLBACK_REASON_CODES.OTHER : reasonCode;
      try {
        this.metrics.recordFallback(effectiveReason);
      } catch (err) {
        this._rollbackTierWrite(state, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previous, created, key);
        throw metricsError(err);
      }
      state.l3FallbackCount += 1;
      state.l3ReasonCounts[effectiveReason] += 1;
      state.timestamps[state.ringPtr] = now;
      state.ringPtr = (state.ringPtr + 1) % L3_RING_SIZE;
      const eventsInWindow = countInWindow(state, now);
      let circuitOpened = false;
      if (eventsInWindow > L3_PIN_THRESHOLD && !state.pinned) {
        state.pinned = true;
        state.pinnedAt = now;
        try {
          this.metrics.tierCounts.circuitOpened += 1;
          this.metrics.tierCounts.pinnedComponents += 1;
        } catch (err) {
          this._rollbackTierWrite(state, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previous, created, key, true);
          throw metricsError(err);
        }
        circuitOpened = true;
      }
      return {
        tier: 3,
        reasonCode: effectiveReason,
        pinnedL3: state.pinned,
        circuitOpened,
        l3EventsInWindow: eventsInWindow,
      };
    }
    return { tier: 1, reasonCode, pinnedL3: state.pinned, circuitOpened: false };
  }

  _rollbackTierWrite(state, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previousTier, created, key, pinApplied = false) {
    try {
      const tierCounts = this.metrics && this.metrics.tierCounts;
      if (tierCounts && typeof tierCounts === 'object') {
        if (tierCountBefore !== undefined) tierCounts[tierKey] = tierCountBefore;
        if (hasTransitionBefore && transitionKey !== null) tierCounts[transitionKey] = transitionBefore;
        if (pinApplied) {
          tierCounts.circuitOpened = Math.max(0, (tierCounts.circuitOpened || 0) - 1);
          tierCounts.pinnedComponents = Math.max(0, (tierCounts.pinnedComponents || 0) - 1);
        }
      }
    } catch { /* best-effort rollback */ }
    try {
      if (created) {
        this._states.delete(key);
      } else if (state) {
        state.currentTier = previousTier;
        if (pinApplied) {
          state.pinned = false;
          state.pinnedAt = 0;
        }
      }
    } catch { /* best-effort rollback */ }
  }

  recordBlocked(handle) {
    const key = this._key(handle);
    let state = this._states.get(key);
    const created = !state;
    if (created) {
      state = createTierState();
    }
    const tierCounts = this.metrics.tierCounts;
    let l3Before;
    try {
      if (tierCounts === null || typeof tierCounts !== 'object') throw new Error('metrics.tierCounts is missing');
      l3Before = tierCounts.l3;
      tierCounts.l3 = l3Before + 1;
      this.metrics.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
    } catch (err) {
      try {
        if (tierCounts && typeof tierCounts === 'object' && l3Before !== undefined) {
          tierCounts.l3 = l3Before;
        }
      } catch { /* best-effort rollback */ }
      throw metricsError(err);
    }
    if (created) this._states.set(key, state);
    state.blockedAttempts += 1;
    return {
      tier: 3,
      reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
      pinnedL3: state.pinned,
      circuitOpened: false,
      blocked: true,
    };
  }

  detach(handle) {
    const key = this._key(handle);
    const state = this._states.get(key);
    if (!state) return false;
    if (state.pinned) {
      const tierCounts = this.metrics.tierCounts;
      try {
        const current = tierCounts && typeof tierCounts === 'object' ? tierCounts.pinnedComponents : undefined;
        const safeCurrent = Number.isInteger(current) && current >= 0 ? current : 0;
        tierCounts.pinnedComponents = Math.max(0, safeCurrent - 1);
        tierCounts.circuitResets += 1;
      } catch { /* pinned counter rollback is best-effort; state removal still proceeds */ }
    }
    this._states.delete(key);
    return true;
  }

  get pinnedCount() {
    let count = 0;
    for (const state of this._states.values()) {
      if (state.pinned) count += 1;
    }
    return count;
  }
}

export { defaultClock };
