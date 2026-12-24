import {
  FALLBACK_REASON_CODES,
  L3_PIN_THRESHOLD,
  L3_WINDOW_MS,
  defaultClock,
} from '../../runtime/fallback.mjs';
import { createMetrics } from '../../runtime/metrics.mjs';
import {
  ComponentProbeTracker,
  DirtyProbeLayout,
  DEFAULT_RING_SIZE,
  createComponentProbeTracker,
  createDirtyProbeLayout,
} from './delta-probe.mjs';

export { FALLBACK_REASON_CODES, L3_WINDOW_MS, L3_PIN_THRESHOLD };

export const CIRCUIT_DECISION = Object.freeze({
  ALLOW_DELTA: 'allow-delta',
  L1: 'L1',
  L2: 'L2',
  L3: 'L3',
  PIN_L3: 'pin-l3',
  OFFSCREEN: 'offscreen',
});

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isSlotHandle(value) {
  return isObject(value) && Number.isInteger(value.slotId) && value.slotId > 0;
}

function isM20HandleRef(value) {
  return isSlotHandle(value) || (Number.isInteger(value) && value > 0);
}

function normalizeReasonCode(value) {
  if (Number.isInteger(value) && value >= 0 && value < 12) return value;
  if (typeof value === 'string') {
    const key = value.trim();
    if (Object.prototype.hasOwnProperty.call(FALLBACK_REASON_CODES, key)) {
      return FALLBACK_REASON_CODES[key];
    }
    const upper = key.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(FALLBACK_REASON_CODES, upper)) {
      return FALLBACK_REASON_CODES[upper];
    }
    if (/^\d+$/.test(key)) {
      const num = Number(key);
      if (num >= 0 && num < 12) return num;
    }
  }
  return FALLBACK_REASON_CODES.OTHER;
}

function toNonCircuitReasonCode(code) {
  return code === FALLBACK_REASON_CODES.CIRCUIT_OPEN || code === FALLBACK_REASON_CODES.OK
    ? FALLBACK_REASON_CODES.OTHER
    : code;
}

function resolveSchedulerInstanceId(scheduler, explicitId, handleOrInstanceId, componentId, state) {
  const candidates = [];
  if (explicitId !== undefined && explicitId !== null) candidates.push(explicitId);
  if (state && scheduler && state.schedulerIds instanceof Map && state.schedulerIds.get(scheduler) != null) {
    candidates.push(state.schedulerIds.get(scheduler));
  }
  if (handleOrInstanceId !== undefined && handleOrInstanceId !== null && !isSlotHandle(handleOrInstanceId)) {
    candidates.push(handleOrInstanceId);
  }
  if (componentId !== undefined && componentId !== null) candidates.push(componentId);

  for (const candidate of candidates) {
    if (typeof candidate !== 'string' && typeof candidate !== 'number') continue;
    if (!scheduler) return candidate;
    try {
      scheduler.getInstance(candidate);
      return candidate;
    } catch {}
  }
  return null;
}

export class UnifiedCircuitCoordinator {
  constructor(options = {}) {
    if (!isObject(options)) {
      throw new TypeError('createUnifiedCircuitCoordinator: options must be an object');
    }
    const clock = options.clock === undefined ? defaultClock : options.clock;
    if (typeof clock !== 'function') {
      throw new TypeError('UnifiedCircuitCoordinator: clock must be a function');
    }
    this.clock = clock;

    const windowMs = options.windowMs === undefined ? L3_WINDOW_MS : options.windowMs;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(`UnifiedCircuitCoordinator: windowMs must be a positive finite number, got ${String(windowMs)}`);
    }
    this.windowMs = windowMs;

    const maxL3PerWindow = options.maxL3PerWindow === undefined
      ? (options.threshold === undefined ? L3_PIN_THRESHOLD : options.threshold)
      : options.maxL3PerWindow;
    if (!Number.isInteger(maxL3PerWindow) || maxL3PerWindow < 0 || maxL3PerWindow >= DEFAULT_RING_SIZE) {
      throw new RangeError(`UnifiedCircuitCoordinator: maxL3PerWindow must be an integer in [0, ${DEFAULT_RING_SIZE - 1}]`);
    }
    this.maxL3PerWindow = maxL3PerWindow;

    this.ringSize = options.ringSize === undefined ? DEFAULT_RING_SIZE : options.ringSize;
    if (!Number.isInteger(this.ringSize) || this.ringSize < 6 || this.maxL3PerWindow >= this.ringSize) {
      throw new RangeError('UnifiedCircuitCoordinator: ringSize must be >= 6 and > maxL3PerWindow');
    }

    this.metrics = options.metrics || createMetrics();
    this.tierController = options.tierController || null;
    this.scheduler = options.scheduler || null;
    this.policy = options.policy || options.fallbackPolicy || null;
    this.l3Handler = typeof options.onL3 === 'function'
      ? options.onL3
      : (typeof options.l3Handler === 'function' ? options.l3Handler : null);
    this.onTransition = typeof options.onTransition === 'function' ? options.onTransition : null;
    this.forwardToTierController = options.forwardToTierController !== false;
    this.autoRecordSchedulerL3 = options.autoRecordSchedulerL3 !== false;

    this._components = new Map();
    this._aliases = new Map();
    this._schedulerHooks = new WeakMap();
    this._tierBridges = new WeakMap();
  }

  _now(explicitNow) {
    if (explicitNow !== undefined && explicitNow !== null) {
      if (typeof explicitNow !== 'number' || !Number.isFinite(explicitNow)) {
        throw new TypeError(`UnifiedCircuitCoordinator: timestamp must be a finite number, got ${String(explicitNow)}`);
      }
      return explicitNow;
    }
    const now = this.clock();
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError(`UnifiedCircuitCoordinator: clock must return a finite number, got ${String(now)}`);
    }
    return now;
  }

  _resolveKey(idOrHandle) {
    if (idOrHandle === undefined || idOrHandle === null) {
      throw new TypeError('UnifiedCircuitCoordinator: componentId/instanceId/handle must not be null or undefined');
    }
    if (this._aliases.has(idOrHandle)) return this._aliases.get(idOrHandle);
    if (isObject(idOrHandle)) {
      if (isSlotHandle(idOrHandle) && this._aliases.has(idOrHandle.slotId)) {
        return this._aliases.get(idOrHandle.slotId);
      }
      if (idOrHandle.componentId !== undefined && idOrHandle.componentId !== null) {
        return this._resolveKey(idOrHandle.componentId);
      }
      if (idOrHandle.instanceId !== undefined && idOrHandle.instanceId !== null) {
        return this._resolveKey(idOrHandle.instanceId);
      }
      if (isSlotHandle(idOrHandle) && this._aliases.has(`slot:${idOrHandle.slotId}`)) {
        return this._aliases.get(`slot:${idOrHandle.slotId}`);
      }
    }
    return idOrHandle;
  }

  _bindAlias(alias, key) {
    if (alias !== undefined && alias !== null) {
      this._aliases.set(alias, key);
      if (isSlotHandle(alias)) {
        this._aliases.set(alias.slotId, key);
        this._aliases.set(`slot:${alias.slotId}`, key);
      }
    }
  }

  registerComponent(componentId, options = {}) {
    if (!isObject(options)) throw new TypeError('registerComponent: options must be an object');
    const explicitHandle = options.handle || (isSlotHandle(componentId) ? componentId : null);
    const primaryAlias = options.componentId !== undefined && options.componentId !== null
      ? options.componentId
      : (explicitHandle ? explicitHandle : componentId);
    const key = explicitHandle
      ? (this._aliases.get(explicitHandle) !== undefined ? this._resolveKey(explicitHandle) : explicitHandle)
      : this._resolveKey(primaryAlias);

    let state = this._components.get(key);
    if (!state && explicitHandle) {
      const existingKey = this._resolveKey(primaryAlias);
      if (this._components.has(existingKey)) {
        state = this._components.get(existingKey);
        this._bindAlias(explicitHandle, state.key);
      }
    }

    if (!state) {
      let layout = options.layout || null;
      if (!layout && (options.descriptor || options.template || options.slots)) {
        layout = createDirtyProbeLayout(options.template && !options.slots && !options.descriptor
          ? { template: options.template }
          : (options.descriptor || options));
      }
      const tracker = options.probeTracker || options.tracker || createComponentProbeTracker({
        layout,
        ringSize: options.ringSize || this.ringSize,
        windowMs: this.windowMs,
        maxL3PerWindow: this.maxL3PerWindow,
      });
      const displayId = options.componentId !== undefined
        ? options.componentId
        : (typeof primaryAlias === 'string' || typeof primaryAlias === 'number' ? primaryAlias : (explicitHandle ? explicitHandle.slotId : key));
      state = {
        key,
        componentId: displayId,
        tracker,
        pinned: tracker.pinnedToL3,
        visible: options.visible !== false,
        lastTier: 1,
        l3FallbackCount: 0,
        handles: new Set(),
        schedulerIds: new Map(),
        tierControllers: new Set(),
        schedulers: new Set(),
        policies: new Set(),
        lastReasonCode: FALLBACK_REASON_CODES.OTHER,
        lastReason: 'init',
        l3EventsTotal: 0,
        bypassedL3Count: 0,
        irAttemptCount: 0,
        deniedDeltaCount: 0,
        unpins: 0,
        trips: 0,
        schedulerSeenMaps: new WeakMap(),
      };
      this._components.set(key, state);
    }

    this._bindAlias(key, key);
    this._bindAlias(componentId, state.key);
    if (options.id !== undefined) this._bindAlias(options.id, state.key);
    if (options.componentId !== undefined) this._bindAlias(options.componentId, state.key);

    const tc = options.tierController || this.tierController;
    if (tc) {
      state.tierControllers.add(tc);
      if (explicitHandle) state.handles.add(explicitHandle);
      else if (isM20HandleRef(componentId) && !state.handles.size) state.handles.add(componentId);
    } else if (explicitHandle) {
      state.handles.add(explicitHandle);
    }

    if (explicitHandle) {
      state.handles.add(explicitHandle);
      this._bindAlias(explicitHandle, state.key);
    }

    const scheduler = options.scheduler || this.scheduler;
    const instanceId = options.instanceId !== undefined
      ? options.instanceId
      : (explicitHandle ? null : (typeof componentId === 'string' ? componentId : null));
    if (scheduler) {
      this._attachSchedulerToState(state, scheduler, instanceId);
    }
    if (instanceId !== undefined && instanceId !== null) {
      this._bindAlias(instanceId, state.key);
    }

    const policy = options.policy || options.fallbackPolicy || this.policy;
    if (policy) state.policies.add(policy);

    if (state.pinned && state.visible) {
      this._syncStateTargets(state, { tierController: tc, scheduler });
    }

    if (this.onTransition) {
      this.onTransition({ type: 'register', componentId: state.componentId, pinned: state.pinned, visible: state.visible });
    }
    return this.getComponentState(primaryAlias);
  }

  _ensureState(idOrHandle, options = {}) {
    if (idOrHandle === undefined || idOrHandle === null) {
      throw new TypeError('UnifiedCircuitCoordinator: componentId must not be null or undefined');
    }
    const key = this._resolveKey(idOrHandle);
    let state = this._components.get(key);
    if (!state) {
      this.registerComponent(idOrHandle, {
        handle: isSlotHandle(idOrHandle) ? idOrHandle : options.handle,
        instanceId: options.instanceId,
        tierController: options.tierController || this.tierController,
        scheduler: options.scheduler || this.scheduler,
        layout: options.layout,
        template: options.template,
        slots: options.slots,
        visible: options.visible,
      });
      state = this._components.get(this._resolveKey(idOrHandle));
    } else {
      if (options.handle && isSlotHandle(options.handle)) {
        state.handles.add(options.handle);
        this._bindAlias(options.handle, state.key);
      }
      if (options.tierController) state.tierControllers.add(options.tierController);
      if (options.scheduler) {
        this._attachSchedulerToState(state, options.scheduler, options.instanceId !== undefined ? options.instanceId : undefined);
      }
    }
    return state;
  }

  _attachSchedulerToState(state, scheduler, instanceId) {
    if (!scheduler || typeof scheduler.getInstance !== 'function') {
      throw new TypeError('scheduler must provide getInstance method');
    }
    if (instanceId !== undefined && instanceId !== null) {
      state.schedulerIds.set(scheduler, instanceId);
      this._bindAlias(instanceId, state.key);
    } else if (!state.schedulerIds.has(scheduler)) {
      state.schedulerIds.set(scheduler, null);
    }
    state.schedulers.add(scheduler);

    if (this.autoRecordSchedulerL3) {
      this._hookScheduler(scheduler);
    }
  }

  _hookScheduler(scheduler) {
    if (this._schedulerHooks.has(scheduler)) return;
    const coordinator = this;
    const previous = typeof scheduler.onL3Fallback === 'function' ? scheduler.onL3Fallback : null;
    const wrapped = function unifiedCircuitOnL3Fallback(record, cause, reason) {
      if (previous) {
        try { previous.call(this, record, cause, reason); } catch {}
      }
      if (!record || cause === 'pinned-l3' || !coordinator.autoRecordSchedulerL3) return;
      let state = coordinator._components.get(coordinator._resolveKey(record.instanceId));
      if (state && !state.schedulerIds.has(scheduler)) {
        state = null;
      }
      if (!state) {
        for (const candidate of coordinator._components.values()) {
          if (candidate.schedulerIds.has(scheduler) && candidate.schedulerIds.get(scheduler) === record.instanceId) {
            state = candidate;
            break;
          }
        }
      }
      if (!state) return;

      if (typeof record.fallbackCount === 'number') {
        let seenMap = state.schedulerSeenMaps.get(scheduler);
        if (!seenMap) {
          seenMap = new Map();
          state.schedulerSeenMaps.set(scheduler, seenMap);
        }
        const prev = seenMap.get(record.instanceId) || 0;
        if (record.fallbackCount <= prev) return;
        seenMap.set(record.instanceId, record.fallbackCount);
      }
      try {
        coordinator.recordL3Fallback(record.instanceId, {
          reasonCode: coordinator._mapSchedulerCauseToReasonCode(cause),
          reason: cause || 'scheduler-l3',
        });
      } catch {}
    };
    scheduler.onL3Fallback = wrapped;
    this._schedulerHooks.set(scheduler, { previous, wrapped });
  }

  _mapSchedulerCauseToReasonCode(cause) {
    if (typeof cause !== 'string') return FALLBACK_REASON_CODES.OTHER;
    if (cause.includes('tolerance') || cause.includes('geometry')) return FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED;
    if (cause.includes('self-heal') || cause.includes('full-throw') || cause.includes('full-status')) return FALLBACK_REASON_CODES.SELF_HEAL_FULL_FAILED;
    if (cause.includes('bridge')) return FALLBACK_REASON_CODES.BRIDGE_REJECT;
    if (cause.includes('unsupported')) return FALLBACK_REASON_CODES.UNSUPPORTED_CSS_OR_TREE;
    if (cause.includes('key') || cause.includes('extra')) return FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE;
    if (cause === 'pinned-l3' || cause.includes('circuit')) return FALLBACK_REASON_CODES.CIRCUIT_OPEN;
    return FALLBACK_REASON_CODES.OTHER;
  }

  _resolveM20Handles(state, fallbackHandle) {
    const handles = [];
    if (isM20HandleRef(fallbackHandle)) {
      handles.push(fallbackHandle);
    }
    for (const h of state.handles) {
      if (!handles.includes(h)) handles.push(h);
    }
    if (handles.length === 0 && typeof state.componentId === 'number' && state.componentId > 0) {
      handles.push(state.componentId);
    }
    return handles;
  }

  _resolveM28InstanceIds(state, scheduler, explicitId) {
    const ids = [];
    if (explicitId !== undefined && explicitId !== null && !isSlotHandle(explicitId)) ids.push(explicitId);
    const mapped = state.schedulerIds.get(scheduler);
    if (mapped !== undefined && mapped !== null) ids.push(mapped);
    if (ids.length === 0 && (typeof state.componentId === 'string' || typeof state.componentId === 'number')) {
      ids.push(state.componentId);
    }
    const out = [];
    for (const id of ids) {
      if (out.includes(id)) continue;
      try {
        scheduler.getInstance(id);
        out.push(id);
      } catch {}
    }
    return out;
  }

  _collectTierControllers(state) {
    const set = new Set(state.tierControllers);
    if (this.tierController) set.add(this.tierController);
    return Array.from(set);
  }

  _collectSchedulers(state) {
    const set = new Set(state.schedulers);
    if (this.scheduler) set.add(this.scheduler);
    return Array.from(set);
  }

  _syncStateTargets(state, syncOptions = {}) {
    const pinned = Boolean(state.pinned && state.visible);
    const tcs = syncOptions.tierControllers || (syncOptions.tierController ? [syncOptions.tierController] : this._collectTierControllers(state));
    const schedulers = syncOptions.schedulers || (syncOptions.scheduler ? [syncOptions.scheduler] : this._collectSchedulers(state));
    const summary = {
      componentId: state.componentId,
      pinned,
      tierControllerPinned: null,
      schedulerPinned: null,
      handle: syncOptions.handle || null,
      instanceId: syncOptions.instanceId || null,
    };

    const handles = this._resolveM20Handles(state, syncOptions.handle || null);
    for (const tc of tcs) {
      let firstPinned = null;
      for (const handle of handles) {
        let tcPinned = Boolean(tc.isPinned(handle));
        if (pinned && !tcPinned) {
          let deficit = L3_PIN_THRESHOLD + 1;
          if (typeof tc.getState === 'function') {
            try {
              const st = tc.getState(handle);
              if (st && Number.isFinite(st.l3EventsInWindow)) {
                deficit = Math.max(1, (L3_PIN_THRESHOLD + 1) - st.l3EventsInWindow);
              }
            } catch {}
          }
          const reason = toNonCircuitReasonCode(state.lastReasonCode);
          for (let i = 0; i < deficit && !tc.isPinned(handle); i += 1) {
            tc.recordTier(handle, 3, reason);
          }
          tcPinned = Boolean(tc.isPinned(handle));
        } else if (!pinned && tcPinned && (syncOptions.unpinTierController || !state.visible)) {
          if (typeof tc.detach === 'function') tc.detach(handle);
          tcPinned = Boolean(tc.isPinned(handle));
        }
        if (firstPinned === null) firstPinned = tcPinned;
      }
      if (firstPinned !== null) summary.tierControllerPinned = firstPinned;
    }

    for (const scheduler of schedulers) {
      const instIds = this._resolveM28InstanceIds(
        state,
        scheduler,
        syncOptions.instanceId !== undefined && syncOptions.instanceId !== null
          ? syncOptions.instanceId
          : (isSlotHandle(syncOptions.handleOrInstanceId) ? undefined : syncOptions.handleOrInstanceId),
      );
      let firstPinned = null;
      for (const instanceId of instIds) {
        const rec = scheduler.getInstance(instanceId);
        if (pinned) {
          if (!rec.pinnedL3 && typeof scheduler.tripCircuit === 'function') {
            scheduler.tripCircuit(instanceId, 'unified-circuit');
          } else if (!rec.pinnedL3) {
            rec.pinnedL3 = true;
            rec.tier = 'L3';
          }
          rec.tier = 'L3';
        } else if (rec.pinnedL3) {
          if (typeof scheduler.unpinInstance === 'function') scheduler.unpinInstance(instanceId);
          else rec.pinnedL3 = false;
        }
        if (Array.isArray(rec.l3Timestamps)) {
          rec.l3Timestamps.length = 0;
        }
        if (!pinned && rec.l3FallbackPending) rec.l3FallbackPending = false;
        if (firstPinned === null) firstPinned = Boolean(scheduler.getInstance(instanceId).pinnedL3);
      }
      if (firstPinned !== null) summary.schedulerPinned = firstPinned;
    }

    if (this.policy) {
      const policies = state.policies.size > 0 ? state.policies : [this.policy];
      for (const policy of policies) {
        if (policy && policy.__unifiedCircuitDecorated) continue;
        if (!pinned && typeof policy.resetInstance === 'function') {
          try { policy.resetInstance(state.componentId); } catch {}
        }
      }
    }

    return summary;
  }

  synchronizeTarget(targetOrOptions, schedulerArg, handleOrInstanceIdArg) {
    let opts;
    if (isObject(targetOrOptions) && (
      targetOrOptions.tierController
      || targetOrOptions.scheduler
      || targetOrOptions.policy
      || targetOrOptions.fallbackPolicy
      || targetOrOptions.handleOrInstanceId !== undefined
      || targetOrOptions.handle !== undefined
      || targetOrOptions.instanceId !== undefined
      || targetOrOptions.componentId !== undefined
    )) {
      opts = targetOrOptions;
    } else {
      opts = {
        tierController: targetOrOptions,
        scheduler: schedulerArg,
        handleOrInstanceId: handleOrInstanceIdArg,
      };
    }

    const handle = opts.handle || (isSlotHandle(opts.handleOrInstanceId) ? opts.handleOrInstanceId : null);
    let componentId = opts.componentId !== undefined && opts.componentId !== null
      ? opts.componentId
      : (handle || (opts.handleOrInstanceId !== undefined ? opts.handleOrInstanceId : opts.instanceId));

    const existingKey = this._resolveKey(componentId);
    if (!this._components.has(existingKey) && handle) {
      const byInstance = opts.instanceId !== undefined ? this._resolveKey(opts.instanceId) : undefined;
      if (byInstance !== undefined && this._components.has(byInstance)) componentId = opts.instanceId;
    }

    const state = this._ensureState(componentId, {
      handle,
      instanceId: opts.instanceId,
      tierController: opts.tierController || this.tierController,
      scheduler: opts.scheduler || this.scheduler,
      layout: opts.layout,
      template: opts.template,
      slots: opts.slots,
    });

    const tc = opts.tierController || this.tierController;
    const scheduler = opts.scheduler || this.scheduler;
    const instanceId = resolveSchedulerInstanceId(
      scheduler,
      opts.instanceId,
      opts.handleOrInstanceId,
      handle ? opts.instanceId : state.componentId,
    );

    if (tc) state.tierControllers.add(tc);
    if (handle) {
      state.handles.add(handle);
      this._bindAlias(handle, state.key);
      this._bindAlias(handle.slotId, state.key);
    }
    if (scheduler) this._attachSchedulerToState(state, scheduler, instanceId);
    if (opts.instanceId !== undefined && opts.instanceId !== null) this._bindAlias(opts.instanceId, state.key);
    const policy = opts.policy || opts.fallbackPolicy;
    if (policy) state.policies.add(policy);

    return this._syncStateTargets(state, {
      tierControllers: tc ? [tc] : [],
      schedulers: scheduler ? [scheduler] : [],
      handleOrInstanceId: opts.handleOrInstanceId,
      handle,
      instanceId,
      unpinTierController: true,
    });
  }

  isPinned(componentId) {
    const state = this._components.get(this._resolveKey(componentId));
    if (!state || !state.visible) return false;
    return Boolean(state.pinned || state.tracker.pinnedToL3);
  }

  isPinnedToL3(componentId) {
    return this.isPinned(componentId);
  }

  get l3PinnedComponentsCount() {
    let count = 0;
    for (const state of this._components.values()) {
      if (state.pinned && state.visible) count += 1;
    }
    return count;
  }

  get pinnedComponentsCount() {
    return this.l3PinnedComponentsCount;
  }

  shouldAllowDelta(componentId) {
    const state = this._components.get(this._resolveKey(componentId));
    if (!state) return true;
    return Boolean(state.visible && !state.pinned && !state.tracker.pinnedToL3);
  }

  recordL3Fallback(componentId, reasonOrEvent, nowMs) {
    return this._recordL3FallbackInternal(componentId, reasonOrEvent, nowMs, {
      forwardToTc: this.forwardToTierController,
      fromScheduler: false,
    });
  }

  _recordL3FallbackInternal(componentId, reasonOrEvent, nowMs, opts = {}) {
    const state = this._ensureState(componentId, {
      tierController: opts.tierController || this.tierController,
      scheduler: opts.scheduler || this.scheduler,
    });
    const explicitNow = nowMs !== undefined && nowMs !== null;
    let reasonCode = FALLBACK_REASON_CODES.OTHER;
    let reason = null;
    let eventNow = this._now(explicitNow ? nowMs : undefined);

    if (isObject(reasonOrEvent)) {
      if (reasonOrEvent.reasonCode !== undefined) reasonCode = normalizeReasonCode(reasonOrEvent.reasonCode);
      else if (reasonOrEvent.reason !== undefined) reasonCode = normalizeReasonCode(reasonOrEvent.reason);
      if (typeof reasonOrEvent.reason === 'string') reason = reasonOrEvent.reason;
      if (!explicitNow) {
        const t = reasonOrEvent.nowMs !== undefined
          ? reasonOrEvent.nowMs
          : (reasonOrEvent.timestamp !== undefined ? reasonOrEvent.timestamp : reasonOrEvent.t);
        if (t !== undefined && t !== null) eventNow = this._now(t);
      }
    } else if (reasonOrEvent !== undefined && reasonOrEvent !== null) {
      if (typeof reasonOrEvent === 'string') {
        reasonCode = normalizeReasonCode(reasonOrEvent);
        reason = reasonOrEvent;
      } else if (typeof reasonOrEvent === 'number') {
        if (!explicitNow) eventNow = this._now(reasonOrEvent);
        else reasonCode = normalizeReasonCode(reasonOrEvent);
      }
    }

    if (!state.visible) {
      return {
        componentId: state.componentId,
        pinnedToL3: false,
        pinnedL3: false,
        pinned: false,
        circuitOpened: false,
        l3EventsInWindow: 0,
        ignoredOffscreen: true,
        action: 'offscreen',
      };
    }

    if (state.pinned || state.tracker.pinnedToL3) {
      state.bypassedL3Count += 1;
      state.deniedDeltaCount += 1;
      if (!opts.fromScheduler) {
        for (const tc of this._collectTierControllers(state)) {
          for (const handle of this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null)) {
            if (tc.isPinned(handle) && typeof tc.recordBlocked === 'function') {
              tc.recordBlocked(handle);
            }
          }
        }
      }
      this._syncStateTargets(state);
      return {
        componentId: state.componentId,
        tier: 3,
        reason: 'circuit-open',
        reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        pinnedToL3: true,
        pinnedL3: true,
        pinned: true,
        circuitOpened: false,
        blocked: true,
        l3EventsInWindow: state.tracker.countInWindow(eventNow),
        l3FallbackCount: state.tracker.l3FallbackCount,
      };
    }

    state.irAttemptCount += 1;
    state.l3EventsTotal += 1;
    state.l3FallbackCount = state.tracker.l3FallbackCount;
    state.lastReasonCode = toNonCircuitReasonCode(reasonCode);
    state.lastReason = reason || String(state.lastReasonCode);
    state.lastTier = 3;

    const trackerResult = state.tracker.recordL3Fallback(eventNow);
    if (trackerResult.pinnedToL3 || state.tracker.pinnedToL3) {
      state.pinned = true;
    }

    const tcs = this._collectTierControllers(state);
    const handles = this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null);
    if (opts.forwardToTc !== false) {
      const reasonForTc = toNonCircuitReasonCode(state.lastReasonCode);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle)) tc.recordTier(handle, 3, reasonForTc);
        }
      }
      for (const tc of tcs) {
        for (const handle of handles) {
          if (tc.isPinned(handle) && !state.pinned) {
            state.pinned = true;
            state.tracker.pinnedToL3 = true;
          }
        }
      }
    }

    let circuitOpened = trackerResult.circuitOpened || (state.pinned && state.trips === 0);
    if (state.pinned) {
      if (circuitOpened) state.trips += 1;
      this._syncStateTargets(state);
      if (this.l3Handler) {
        try { this.l3Handler(state.componentId, reason || 'l3-fallback', true); } catch {}
      }
    } else {
      this._syncStateTargets(state);
      if (this.l3Handler) {
        try { this.l3Handler(state.componentId, reason || 'l3-fallback', false); } catch {}
      }
    }

    if (this.onTransition) {
      this.onTransition({
        type: state.pinned && trackerResult.circuitOpened ? 'circuit-open' : (state.pinned ? 'l3-pinned' : 'l3-fallback'),
        componentId: state.componentId,
        tier: 3,
        pinned: state.pinned,
        pinnedToL3: state.pinned,
        reasonCode: state.lastReasonCode,
        l3EventsInWindow: state.tracker.countInWindow(eventNow),
        timestamp: eventNow,
      });
    }

    return {
      componentId: state.componentId,
      tier: 3,
      reason: reason || 'l3-fallback',
      reasonCode: state.lastReasonCode,
      pinnedToL3: state.pinned,
      pinnedL3: state.pinned,
      pinned: state.pinned,
      circuitOpened: Boolean(circuitOpened),
      l3EventsInWindow: state.tracker.countInWindow(eventNow),
      l3FallbackCount: state.tracker.l3FallbackCount,
      action: state.pinned ? 'pin-l3' : 'l3',
    };
  }

  recordFallback(componentId, reasonCode, nowMs) {
    if (reasonCode === undefined) return this.recordL3Fallback(componentId, { reasonCode: FALLBACK_REASON_CODES.OTHER }, nowMs);
    return this.recordL3Fallback(componentId, reasonCode, nowMs);
  }

  recordChange(componentId, event, nowMs) {
    if (isObject(event) && event.tier !== undefined && Number(event.tier) !== 3 && event.tier !== 'L3' && event.tier !== 'l3' && event.l3 !== true) {
      const state = this._ensureState(componentId, { tierController: this.tierController });
      state.irAttemptCount += 1;
      const tierNum = Number(event.tier) === 2 || event.tier === 'L2' || event.tier === 'l2' ? 2 : 1;
      state.lastTier = tierNum;
      const tcs = this._collectTierControllers(state);
      const handles = this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle)) tc.recordTier(handle, tierNum, event.reasonCode || 0);
        }
      }
      return {
        tier: tierNum,
        pinnedToL3: state.pinned,
        pinned: state.pinned,
        circuitOpened: false,
      };
    }
    return this.recordL3Fallback(componentId, event, nowMs);
  }

  getComponentState(componentId) {
    const state = this._components.get(this._resolveKey(componentId));
    if (!state) return null;
    const now = this.clock();
    const pinned = Boolean(state.pinned && state.visible);
    return {
      componentId: state.componentId,
      key: state.key,
      visible: state.visible,
      pinned,
      pinnedToL3: pinned,
      pinnedL3: pinned,
      currentTier: pinned ? 3 : state.lastTier,
      l3EventsInWindow: state.tracker.countInWindow(now),
      l3FallbackCount: state.tracker.l3FallbackCount,
      l3EventsTotal: state.l3EventsTotal,
      bypassedL3Count: state.bypassedL3Count,
      irAttemptCount: state.irAttemptCount,
      deniedDeltaCount: state.deniedDeltaCount,
      unpins: state.unpins,
      trips: state.trips,
      lastReasonCode: state.lastReasonCode,
      lastReason: state.lastReason,
    };
  }

  getState(componentId) {
    return this.getComponentState(componentId);
  }

  snapshot() {
    const instances = [];
    let pinnedCount = 0;
    for (const state of this._components.values()) {
      const snap = this.getComponentState(state.componentId);
      instances.push(snap);
      if (snap.pinned) pinnedCount += 1;
    }
    return {
      windowMs: this.windowMs,
      maxL3PerWindow: this.maxL3PerWindow,
      l3PinnedComponentsCount: pinnedCount,
      pinnedComponentsCount: pinnedCount,
      pinnedCount,
      trackedComponents: instances.length,
      pinnedInstances: instances.filter((i) => i.pinned).map((i) => i.componentId),
      instances,
      metrics: this.metrics && typeof this.metrics.snapshot === 'function' ? this.metrics.snapshot() : null,
    };
  }

  onVisibilityChange(componentId, visibleOrEvent, nowMs) {
    const visible = isObject(visibleOrEvent)
      ? Boolean(visibleOrEvent.visible !== undefined ? visibleOrEvent.visible : visibleOrEvent.isVisible)
      : Boolean(visibleOrEvent);
    const state = this._ensureState(componentId, {
      tierController: this.tierController,
      scheduler: this.scheduler,
    });
    const now = this._now(isObject(visibleOrEvent) && visibleOrEvent.nowMs !== undefined ? visibleOrEvent.nowMs : nowMs);

    const wasPinned = state.pinned || state.tracker.pinnedToL3;
    state.tracker.setVisible(visible);
    state.visible = visible;

    if (!visible) {
      state.pinned = false;
      state.tracker.clearPin();
      state.lastTier = 3;
      if (wasPinned) state.unpins += 1;
      for (const policy of (state.policies.size > 0 ? state.policies : (this.policy ? [this.policy] : []))) {
        try { policy.detach(state.componentId); } catch {}
      }

      for (const tc of this._collectTierControllers(state)) {
        for (const handle of this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null)) {
          if (typeof tc.detach === 'function') {
            try { tc.detach(handle); } catch {}
          }
        }
      }
      for (const scheduler of this._collectSchedulers(state)) {
        for (const instanceId of this._resolveM28InstanceIds(state, scheduler, this._schedulerIdFor(state, scheduler))) {
          try {
            const rec = scheduler.getInstance(instanceId);
            if (rec.pinnedL3 && typeof scheduler.unpinInstance === 'function') {
              scheduler.unpinInstance(instanceId);
            }
            rec.l3FallbackPending = false;
            if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
          } catch {}
        }
      }
      if (this.onTransition) {
        this.onTransition({
          type: wasPinned ? 'circuit-reset-offscreen' : 'offscreen',
          componentId: state.componentId,
          pinned: false,
          pinnedToL3: false,
          unpinned: wasPinned,
          timestamp: now,
        });
      }
      return {
        componentId: state.componentId,
        visible: false,
        pinnedToL3: false,
        pinned: false,
        unpinned: wasPinned,
        l3EventsInWindow: 0,
      };
    }

    if (state.pinned) state.tracker.pinnedToL3 = true;
    this._syncStateTargets(state);
    if (this.onTransition) {
      this.onTransition({
        type: 'visible',
        componentId: state.componentId,
        pinned: state.pinned,
        pinnedToL3: state.pinned,
        timestamp: now,
      });
    }
    return {
      componentId: state.componentId,
      visible: true,
      pinnedToL3: state.pinned,
      pinned: state.pinned,
      l3EventsInWindow: state.tracker.countInWindow(now),
    };
  }

  _schedulerIdFor(state, scheduler) {
    const v = state.schedulerIds.get(scheduler);
    return v !== undefined ? v : null;
  }

  setVisible(componentId, visible, nowMs) {
    return this.onVisibilityChange(componentId, visible, nowMs);
  }

  mount(componentId, nowMs) {
    const state = this._components.get(this._resolveKey(componentId));
    if (state && state.visible) return this.getComponentState(componentId);
    return this.onVisibilityChange(componentId, true, nowMs);
  }

  unmount(componentId, options = {}) {
    const state = this._components.get(this._resolveKey(componentId));
    const res = this.onVisibilityChange(componentId, false);
    if (state && options.unregisterFromScheduler === true) {
      for (const scheduler of this._collectSchedulers(state)) {
        for (const instanceId of this._resolveM28InstanceIds(state, scheduler, this._schedulerIdFor(state, scheduler))) {
          try { scheduler.unregisterInstance(instanceId); } catch {}
        }
      }
    }
    if (state && options.forget === true) {
      this._forgetState(state);
    }
    return Object.assign({}, res, { unmounted: true });
  }

  disposeComponent(componentId) {
    return this.unmount(componentId, { forget: true });
  }

  _forgetState(state) {
    for (const alias of Array.from(this._aliases.keys())) {
      if (this._aliases.get(alias) === state.key) this._aliases.delete(alias);
    }
    this._components.delete(state.key);
  }

  resetInstance(componentId) {
    const state = this._components.get(this._resolveKey(componentId));
    if (!state) return false;
    state.pinned = false;
    state.tracker.clearPin();
    state.tracker.visible = state.visible;
    state.l3FallbackCount = 0;
    state.lastTier = 1;
    for (const p of state.policies) {
      try { p.resetInstance(state.componentId); } catch {}
    }
    for (const tc of this._collectTierControllers(state)) {
      for (const handle of this._resolveM20Handles(state, null)) {
        if (tc.isPinned(handle) && typeof tc.detach === 'function') tc.detach(handle);
      }
    }
    for (const scheduler of this._collectSchedulers(state)) {
      for (const instanceId of this._resolveM28InstanceIds(state, scheduler, this._schedulerIdFor(state, scheduler))) {
        try {
          if (scheduler.getInstance(instanceId).pinnedL3 && typeof scheduler.unpinInstance === 'function') {
            scheduler.unpinInstance(instanceId);
          }
          const rec = scheduler.getInstance(instanceId);
          if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
        } catch {}
      }
    }
    return true;
  }

  routeUpdate(componentId, attemptFn, l3Fn, options = {}) {
    if (typeof attemptFn !== 'function' || typeof l3Fn !== 'function') {
      throw new TypeError('routeUpdate: attemptFn and l3Fn must be functions');
    }
    const state = this._ensureState(componentId, {
      tierController: this.tierController,
      scheduler: this.scheduler,
    });

    const runL3Callback = (mode) => {
      const ctx = {
        componentId: state.componentId,
        action: mode,
        pinned: mode === 'bypass-l3',
        pinnedL3: true,
        tier: 3,
        reasonCode: mode === 'bypass-l3' ? FALLBACK_REASON_CODES.CIRCUIT_OPEN : FALLBACK_REASON_CODES.OTHER,
        reason: mode === 'bypass-l3' ? 'circuit-open' : 'attempt-error',
      };
      const decorate = (value) => {
        const base = isObject(value) ? Object.assign({}, value) : { value };
        base.tier = 3;
        base.pinnedL3 = Boolean(state.pinned || mode === 'bypass-l3');
        base.pinned = Boolean(state.pinned || mode === 'bypass-l3');
        base.action = mode === 'bypass-l3' ? 'bypass-l3' : (base.action || 'fallback-l3');
        if (mode === 'bypass-l3') base.reason = base.reason || 'circuit-open';
        return base;
      };
      const out = l3Fn(ctx);
      if (out && typeof out.then === 'function') {
        return out.then((v) => decorate(v), (err) => {
          throw err;
        });
      }
      return decorate(out);
    };

    if (!state.visible) {
      state.deniedDeltaCount += 1;
      return runL3Callback('offscreen');
    }
    if (this.isPinned(componentId) || (options.checkShouldAllowDelta !== false && !this.shouldAllowDelta(componentId))) {
      state.bypassedL3Count += 1;
      state.deniedDeltaCount += 1;
      if (this.tierController || state.tierControllers.size > 0) {
        for (const tc of this._collectTierControllers(state)) {
          for (const handle of this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null)) {
            if (tc.isPinned(handle) && typeof tc.recordBlocked === 'function') tc.recordBlocked(handle);
          }
        }
      }
      return runL3Callback('bypass-l3');
    }

    let out;
    try {
      out = attemptFn({ componentId: state.componentId, pinned: false, action: 'attempt', halfOpen: false });
    } catch (err) {
      const code = err && err.reasonCode !== undefined ? err.reasonCode : FALLBACK_REASON_CODES.OTHER;
      this._recordL3FallbackInternal(componentId, { reasonCode: code, reason: 'attempt-error' }, undefined, {
        forwardToTc: true,
      });
      return runL3Callback('fallback-l3');
    }

    const settle = (value) => {
      if (isObject(value)) {
        const isL3 = Number(value.tier) === 3 || value.tier === 'L3' || value.tier === 'l3' || value.l3 === true;
        const isL2 = Number(value.tier) === 2 || value.tier === 'L2' || value.tier === 'l2';
        const isL1 = Number(value.tier) === 1 || value.tier === 'L1' || value.tier === 'l1';
        if (isL3) {
          const r = this._recordL3FallbackInternal(componentId, {
            reasonCode: value.reasonCode !== undefined ? value.reasonCode : FALLBACK_REASON_CODES.OTHER,
            reason: value.reason,
          }, undefined, { forwardToTc: true });
          if (r.blocked) {
            return Object.assign({}, value, { action: 'bypass-l3', pinned: true, pinnedL3: true });
          }
          return Object.assign({}, value, { tier: 3, pinned: state.pinned, pinnedL3: state.pinned });
        }
        if (isL1 || isL2) {
          this.recordChange(componentId, { tier: isL1 ? 1 : 2, reasonCode: value.reasonCode || 0 });
        }
      }
      return value;
    };

    if (out && typeof out.then === 'function') return out.then(settle);
    return settle(out);
  }

  routeSlotChange(componentId, change = {}, handlers = {}) {
    const state = this._ensureState(componentId);
    const pinned = this.isPinned(componentId);
    if (pinned || !this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      if (!pinned) state.bypassedL3Count += 1;
      const info = {
        componentId: state.componentId,
        tier: 3,
        pinnedL3: pinned,
        pinned: pinned,
        action: pinned ? 'bypass-l3' : 'offscreen-l3',
        deltaSent: false,
        reason: change,
      };
      if (typeof handlers.onL3 === 'function') return handlers.onL3(info);
      if (this.l3Handler) return this.l3Handler(state.componentId, info.action, pinned);
      return info;
    }
    const kind = change.kind || change.type || 'layout';
    if (kind === 'field' || kind === 'field-only') {
      state.lastTier = 1;
      if (typeof handlers.onL1 === 'function') return handlers.onL1(change);
      return { tier: 1, pinnedL3: false, routed: 'L1', deltaSent: false };
    }
    if (typeof handlers.onL2 === 'function') return handlers.onL2(change);
    const sched = handlers.scheduler || this.scheduler || (state.schedulers.values().next().value || null);
    if (sched && typeof sched.markLayout === 'function') {
      const instanceId = resolveSchedulerInstanceId(sched, handlers.instanceId, componentId, state.componentId, state) || componentId;
      sched.markLayout(instanceId, change.ops || null, change.extra || {});
      if (typeof sched.flush === 'function') sched.flush(change.reason || 'route-slot-change');
      return { tier: 2, pinnedL3: false, routed: 'L2', deltaSent: true };
    }
    return { tier: 2, pinnedL3: false, routed: 'L2', deltaSent: false };
  }

  markLayout(componentId, ops = null, extra = {}, schedulerArg) {
    const scheduler = schedulerArg || this.scheduler;
    const state = this._ensureState(componentId, { scheduler });
    if (this.isPinned(componentId) || !this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      if (extra && typeof extra.onL3 === 'function') {
        extra.onL3({ componentId: state.componentId, ops, pinned: state.pinned, action: 'bypass-l3' });
      } else if (this.l3Handler) {
        this.l3Handler(state.componentId, 'pinned-l3', state.pinned);
      }
      return false;
    }
    if (!scheduler || typeof scheduler.markLayout !== 'function') {
      throw new TypeError('markLayout: a LayoutScheduler instance is required');
    }
    const instanceId = resolveSchedulerInstanceId(scheduler, extra && extra.instanceId, componentId, state.componentId, state) || componentId;
    return scheduler.markLayout(instanceId, ops, extra);
  }

  markStyleChange(componentId, change = {}, schedulerArg) {
    const scheduler = schedulerArg || this.scheduler;
    const state = this._ensureState(componentId, { scheduler });
    if (this.isPinned(componentId) || !this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      if (change && typeof change.onL3 === 'function') {
        change.onL3({ componentId: state.componentId, pinned: state.pinned, action: 'bypass-l3' });
      } else if (this.l3Handler) {
        this.l3Handler(state.componentId, 'pinned-l3', state.pinned);
      }
      return false;
    }
    if (!scheduler || typeof scheduler.markStyleChange !== 'function') {
      throw new TypeError('markStyleChange: a LayoutScheduler instance is required');
    }
    const instanceId = resolveSchedulerInstanceId(scheduler, change && change.instanceId, componentId, state.componentId, state) || componentId;
    return scheduler.markStyleChange(instanceId, change);
  }

  createSchedulerBridge(schedulerArg) {
    const coordinator = this;
    const baseScheduler = schedulerArg || this.scheduler;
    if (!baseScheduler) throw new TypeError('createSchedulerBridge: scheduler is required');
    return new Proxy(baseScheduler, {
      get(target, prop, receiver) {
        if (prop === 'markLayout') {
          return (instanceId, ops = null, extra = {}) => coordinator.markLayout(instanceId, ops, extra || {}, target);
        }
        if (prop === 'markStyleChange') {
          return (instanceId, change = {}) => coordinator.markStyleChange(instanceId, change || {}, target);
        }
        if (prop === 'markDirty') {
          return (instanceId, level, ops = null) => {
            if (!coordinator.shouldAllowDelta(instanceId)) {
              coordinator.markLayout(instanceId, ops, { instanceId }, target);
              return 0;
            }
            return target.markDirty(instanceId, level, ops);
          };
        }
        if (prop === 'isPinned') {
          return (instanceId) => coordinator.isPinned(instanceId);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  createTierControllerBridge(tierControllerArg, options = {}) {
    const base = tierControllerArg || this.tierController;
    if (!base) throw new TypeError('createTierControllerBridge: a TierController instance is required');
    const key = options.key || base;
    let entry = this._tierBridges.get(key);
    if (entry && entry.tierController === base) return entry.bridge;

    const coordinator = this;
    const lookupState = (handle) => coordinator._components.get(coordinator._resolveKey(handle));

    const bridge = {
      get isBridge() { return true; },
      get raw() { return base; },
      get metrics() { return base.metrics || coordinator.metrics; },
      get clock() { return base.clock || coordinator.clock; },
      attach(handle) {
        const st = coordinator._ensureState(handle, { tierController: base });
        st.handles.add(handle);
        return base.attach(handle);
      },
      isPinned(handle) {
        const state = lookupState(handle);
        if (state) {
          if (state.pinned && state.visible) return true;
          if (!state.visible) return false;
        }
        return base.isPinned(handle);
      },
      recordTier(handle, tier, reasonCode = 0) {
        const state = coordinator._ensureState(handle, { tierController: base });
        state.handles.add(handle);
        coordinator._bindAlias(handle, state.key);

        if (tier === 3) {
          if (coordinator.isPinned(handle)) {
            state.bypassedL3Count += 1;
            state.deniedDeltaCount += 1;
            const b = typeof base.recordBlocked === 'function'
              ? base.recordBlocked(handle)
              : { tier: 3, reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN, pinnedL3: true, circuitOpened: false, blocked: true };
            return Object.assign({}, b, { tier: 3, reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN, pinnedL3: true, circuitOpened: false, blocked: true });
          }

          const now = typeof base.clock === 'function' ? base.clock() : coordinator.clock();
          const res = coordinator._recordL3FallbackInternal(handle, {
            reasonCode: reasonCode || FALLBACK_REASON_CODES.OTHER,
            nowMs: now,
          }, now, { forwardToTc: false });
          const tr = base.recordTier(handle, 3, reasonCode || FALLBACK_REASON_CODES.OTHER);
          if (tr.pinnedL3 && !res.pinnedToL3) {
            state.pinned = true;
            state.tracker.pinnedToL3 = true;
            coordinator._syncStateTargets(state);
          }
          return {
            tier: 3,
            reasonCode: reasonCode || FALLBACK_REASON_CODES.OTHER,
            pinnedL3: Boolean(res.pinnedToL3 || tr.pinnedL3),
            circuitOpened: Boolean(res.circuitOpened || tr.circuitOpened),
            l3EventsInWindow: res.l3EventsInWindow,
          };
        }
        if (coordinator.isPinned(handle)) {
          state.bypassedL3Count += 1;
          return typeof base.recordBlocked === 'function'
            ? base.recordBlocked(handle)
            : { tier: 3, reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN, pinnedL3: true, circuitOpened: false, blocked: true };
        }
        state.lastTier = tier;
        state.irAttemptCount += 1;
        return base.recordTier(handle, tier, reasonCode);
      },
      recordBlocked(handle) {
        const state = coordinator._ensureState(handle, { tierController: base });
        state.bypassedL3Count += 1;
        state.deniedDeltaCount += 1;
        return base.recordBlocked(handle);
      },
      detach(handle) {
        coordinator.onVisibilityChange(handle, false);
        return true;
      },
      getState(handle) {
        const s = base.getState(handle);
        const pinned = bridge.isPinned(handle);
        if (!s && !pinned) return null;
        return {
          currentTier: pinned ? 3 : (s ? s.currentTier : 1),
          pinned,
          pinnedL3: pinned,
          pinnedAt: s ? s.pinnedAt : 0,
          l3FallbackCount: s ? s.l3FallbackCount : 0,
          l3ReasonCounts: s ? s.l3ReasonCounts : new Array(12).fill(0),
          l3EventsInWindow: s ? s.l3EventsInWindow : 0,
          blockedAttempts: s ? s.blockedAttempts : 0,
        };
      },
      get pinnedCount() {
        return coordinator.l3PinnedComponentsCount;
      },
    };

    entry = { tierController: base, bridge };
    this._tierBridges.set(key, entry);
    return bridge;
  }

  attachPolicy(policyArg) {
    const policy = policyArg || this.policy;
    if (!policy || typeof policy.isPinned !== 'function') {
      throw new TypeError('attachPolicy: a FallbackPolicy instance with isPinned is required');
    }
    const coordinator = this;
    if (!policy.__unifiedCircuitDecorated) {
      const raw = {
        isPinned: policy.isPinned.bind(policy),
        beforeUpdate: typeof policy.beforeUpdate === 'function' ? policy.beforeUpdate.bind(policy) : null,
        decide: typeof policy.decide === 'function' ? policy.decide.bind(policy) : null,
        classifyResult: typeof policy.classifyResult === 'function' ? policy.classifyResult.bind(policy) : null,
        routeUpdate: typeof policy.routeUpdate === 'function' ? policy.routeUpdate.bind(policy) : null,
        getState: typeof policy.getState === 'function' ? policy.getState.bind(policy) : null,
      };
      policy.isPinned = (instanceId) => {
        if (coordinator.isPinned(instanceId)) return true;
        const st = coordinator._components.get(coordinator._resolveKey(instanceId));
        if (st && !st.visible) return false;
        return raw.isPinned(instanceId);
      };
      policy.beforeUpdate = (instanceId) => {
        if (coordinator.isPinned(instanceId)) {
          return {
            instanceId,
            action: 'bypass-l3',
            pinned: true,
            pinnedL3: true,
            reason: 'unified-circuit-pinned',
            reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
            state: 'open',
            phase: 'open',
            halfOpen: false,
            untilOffscreen: true,
          };
        }
        return raw.beforeUpdate ? raw.beforeUpdate(instanceId) : { instanceId, action: 'allow', pinned: false, pinnedL3: false };
      };
      policy.decide = policy.beforeUpdate;
      if (raw.classifyResult) {
        policy.classifyResult = (instanceId, result) => {
          if (coordinator.isPinned(instanceId)) {
            return Object.assign({}, result, {
              tier: 3,
              action: 'bypass-l3',
              pinned: true,
              pinnedL3: true,
              state: 'open',
              phase: 'open',
              reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
              circuitOpened: false,
              circuitClosed: false,
            });
          }
          if (result && (Number(result.tier) === 3 || result.tier === 'L3' || result.l3 === true)) {
            const r = coordinator._recordL3FallbackInternal(instanceId, {
              reasonCode: result.reasonCode,
              reason: result.reason,
              timestamp: typeof policy.clock === 'function' ? policy.clock() : undefined,
            }, undefined, { forwardToTc: true });
            return Object.assign({}, raw.classifyResult(instanceId, result), {
              tier: 3,
              pinned: r.pinned,
              pinnedL3: r.pinned,
              action: r.pinned ? 'bypass-l3' : 'allow',
              state: r.pinned ? 'open' : 'closed',
              phase: r.pinned ? 'open' : 'closed',
            });
          }
          return raw.classifyResult(instanceId, result);
        };
      }
      if (raw.routeUpdate) {
        policy.routeUpdate = (instanceId, attemptFn, l3Fn) => coordinator.routeUpdate(instanceId, attemptFn, l3Fn);
      }
      try {
        Object.defineProperty(policy, '__unifiedCircuitDecorated', { value: true, enumerable: false, configurable: true });
        Object.defineProperty(policy, '__rawFallbackPolicyMethods', { value: raw, enumerable: false, configurable: true });
      } catch {}
    }
    this.policy = policy;
    for (const state of this._components.values()) state.policies.add(policy);
    return policy;
  }

  createPolicyBridge(policyArg) {
    const coordinator = this;
    const policy = this.attachPolicy(policyArg || this.policy);
    return {
      get raw() { return policy; },
      isPinned(instanceId) { return policy.isPinned(instanceId); },
      beforeUpdate(instanceId) { return policy.beforeUpdate(instanceId); },
      decide(instanceId) { return policy.beforeUpdate(instanceId); },
      classifyResult(instanceId, result) { return policy.classifyResult(instanceId, result); },
      routeUpdate(instanceId, attemptFn, l3Fn) { return policy.routeUpdate(instanceId, attemptFn, l3Fn); },
      getState(instanceId) {
        const s = policy.getState(instanceId);
        const pinned = coordinator.isPinned(instanceId);
        if (!s) {
          return pinned ? {
            instanceId,
            state: 'open',
            phase: 'open',
            pinned: true,
            pinnedL3: true,
            halfOpen: false,
            l3EventsInWindow: 0,
            retryAfterMs: 0,
            untilOffscreen: true,
          } : null;
        }
        return Object.assign({}, s, pinned ? {
          state: 'open',
          phase: 'open',
          pinned: true,
          pinnedL3: true,
          halfOpen: false,
          nextProbeAt: null,
          retryAfterMs: 0,
          untilOffscreen: true,
        } : {});
      },
      snapshot() {
        return policy.snapshot();
      },
      resetInstance(instanceId) {
        coordinator.resetInstance(instanceId);
        return policy.resetInstance(instanceId);
      },
      unpinInstance(instanceId) {
        return this.resetInstance(instanceId);
      },
      detach(instanceId) {
        coordinator.onVisibilityChange(instanceId, false);
        return policy.detach(instanceId);
      },
    };
  }

  bind(options = {}) {
    if (options.policy || options.fallbackPolicy) {
      this.attachPolicy(options.policy || options.fallbackPolicy);
    }
    if (options.tierController) this.tierController = options.tierController;
    if (options.scheduler) this.scheduler = options.scheduler;
    if (options.scheduler && options.autoAttachScheduler !== false) {
      this._hookScheduler(options.scheduler);
    }
    if (options.handle || options.instanceId || options.componentId || options.handleOrInstanceId !== undefined) {
      this.synchronizeTarget(Object.assign({}, options, {
        tierController: options.tierController || this.tierController,
        scheduler: options.scheduler || this.scheduler,
      }));
    }
    return this;
  }

  wrapScheduler(schedulerArg) {
    return this.createSchedulerBridge(schedulerArg);
  }

  wrapTierController(tierControllerArg, options = {}) {
    return this.createTierControllerBridge(tierControllerArg, options);
  }
}

export function createUnifiedCircuitCoordinator(options = {}) {
  return new UnifiedCircuitCoordinator(options);
}

export { ComponentProbeTracker, DirtyProbeLayout, createComponentProbeTracker, createDirtyProbeLayout };

export default createUnifiedCircuitCoordinator;
