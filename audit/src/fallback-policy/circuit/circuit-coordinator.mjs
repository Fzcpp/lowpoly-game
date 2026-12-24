import {
  FALLBACK_REASON_CODES,
  L3_PIN_THRESHOLD,
  L3_WINDOW_MS,
  defaultClock,
} from '../../runtime/fallback.mjs';
import {
  FALLBACK_REASON_COUNT,
  FALLBACK_REASON_KEYS,
  createMetrics,
} from '../../runtime/metrics.mjs';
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

const BRIDGE_MARKER = Symbol('UnifiedCircuitCoordinatorBridge');

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function isSlotHandle(value) {
  return isObject(value) && Number.isInteger(value.slotId) && value.slotId > 0;
}

function isM20HandleRef(value) {
  return isSlotHandle(value) || (Number.isInteger(value) && value > 0);
}

function isValidReasonCodeNumber(value) {
  return Number.isInteger(value) && value >= 0 && value < FALLBACK_REASON_COUNT;
}

function normalizeReasonCode(value) {
  if (isValidReasonCodeNumber(value)) return value;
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
      if (isValidReasonCodeNumber(num)) return num;
    }
  }
  return FALLBACK_REASON_CODES.OTHER;
}

function toNonCircuitReasonCode(code) {
  return code === FALLBACK_REASON_CODES.CIRCUIT_OPEN || code === FALLBACK_REASON_CODES.OK
    ? FALLBACK_REASON_CODES.OTHER
    : code;
}

function safeSchedulerGetInstance(scheduler, instanceId) {
  if (!scheduler || instanceId === undefined || instanceId === null || typeof instanceId === 'object') {
    return null;
  }
  try {
    return scheduler.getInstance(instanceId);
  } catch (err) {
    if (err instanceof Error && err.message && /unknown instanceId/i.test(err.message)) return null;
    throw err;
  }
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
    this.fallbackEventsByReason = Object.create(null);
    for (const key of FALLBACK_REASON_KEYS) this.fallbackEventsByReason[key] = 0;

    this._bridges = new WeakSet();
    this._bridgeToRaw = new WeakMap();
    this._rawToBridge = new WeakMap();
    this.tierController = options.tierController ? this._unwrapTierController(options.tierController) : null;
    this.scheduler = options.scheduler || null;
    this.policy = options.policy || options.fallbackPolicy || null;
    this.l3Handler = typeof options.onL3 === 'function'
      ? options.onL3
      : (typeof options.l3Handler === 'function' ? options.l3Handler : null);
    this.onTransition = typeof options.onTransition === 'function' ? options.onTransition : null;
    this.forwardToTierController = options.forwardToTierController !== false;
    this.autoRecordSchedulerL3 = options.autoRecordSchedulerL3 !== false;
    this.reconcileDetachedTierControllers = options.reconcileDetachedTierControllers !== false;
    this.hookSchedulerMethods = options.hookSchedulerMethods !== false;
    this.hookErrors = [];


    this._components = new Map();
    this._aliases = new Map();
    this._schedulerHooks = new WeakMap();
    this._hookStates = new WeakMap();
    this._schedulerRecordSeen = new WeakMap();

    if (this.scheduler) this.attachToScheduler(this.scheduler);
  }

  getLastHookErrors() {
    return this.hookErrors.slice();
  }

  _recordHookError(err, context) {
    this.hookErrors.push({ error: err, message: err && err.message ? String(err.message) : String(err), context });
    if (this.onTransition) {
      try {
        this.onTransition({ type: 'hook-error', context, message: err && err.message ? String(err.message) : String(err) });
      } catch {}
    }
  }

  _unwrapTierController(tc) {
    let current = tc;
    let hops = 0;
    while (current && isObject(current)) {
      if (this._bridgeToRaw.has(current)) {
        current = this._bridgeToRaw.get(current);
        hops += 1;
        if (hops > 16) break;
        continue;
      }
      if (current[BRIDGE_MARKER] === true && current.raw) {
        current = current.raw;
        hops += 1;
        if (hops > 16) break;
        continue;
      }
      break;
    }
    return current;
  }

  _unwrapAllTierControllers(list) {
    const out = [];
    for (const tc of list) {
      const raw = this._unwrapTierController(tc);
      if (raw && !out.includes(raw)) out.push(raw);
    }
    return out;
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
      if (isSlotHandle(idOrHandle)) {
        if (this._aliases.has(idOrHandle)) return this._aliases.get(idOrHandle);
        if (this._aliases.has(idOrHandle.slotId)) return this._aliases.get(idOrHandle.slotId);
        if (this._aliases.has(`slot:${idOrHandle.slotId}`)) return this._aliases.get(`slot:${idOrHandle.slotId}`);
      }
      if (idOrHandle.componentId !== undefined && idOrHandle.componentId !== null) {
        return this._resolveKey(idOrHandle.componentId);
      }
      if (idOrHandle.instanceId !== undefined && idOrHandle.instanceId !== null) {
        return this._resolveKey(idOrHandle.instanceId);
      }
      for (const candidate of this._components.values()) {
        if (candidate.handles.has(idOrHandle)) return candidate.key;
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

  _newComponentState(key, displayId, tracker, options) {
    return {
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
      syncInProgress: false,
      tcSeenHandles: new WeakMap(),
      lastKnownTcHandleKeys: new Map(),
      _metricsDedup: new Map(),
    };
  }

  registerComponent(componentId, options = {}) {
    if (!isObject(options)) throw new TypeError('registerComponent: options must be an object');
    const explicitHandle = options.handle || (isSlotHandle(componentId) ? componentId : null);
    const primaryAlias = options.componentId !== undefined && options.componentId !== null
      ? options.componentId
      : (explicitHandle || componentId);

    let state = explicitHandle ? (this._components.get(explicitHandle) || null) : null;
    if (!state && explicitHandle) {
      for (const candidate of this._components.values()) {
        if (candidate.handles.has(explicitHandle)) { state = candidate; break; }
      }
    }
    if (!state) {
      state = this._components.get(this._resolveKey(primaryAlias)) || null;
    }

    const becomingVisible = options.preserveInvisible !== true && options.visible !== false;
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
      const key = explicitHandle || primaryAlias;
      const displayId = options.componentId !== undefined
        ? options.componentId
        : (typeof primaryAlias === 'string' || typeof primaryAlias === 'number' ? primaryAlias : (explicitHandle ? explicitHandle.slotId : key));
      state = this._newComponentState(key, displayId, tracker, { visible: options.visible !== false });
      this._components.set(key, state);
    } else if (options.visible !== undefined || becomingVisible) {
      // Re-registering or passing visible:true restores visibility and clears stale offscreen flags.
      if (options.visible === true || (options.visible === undefined && becomingVisible)) {
        if (!state.visible) {
          state.visible = true;
          state.tracker.setVisible(true);
          state.tracker.clearPin();
          state.pinned = false;
          state.l3FallbackCount = 0;
        } else {
          state.visible = true;
          state.tracker.setVisible(true);
        }
      } else if (options.visible === false && state.visible) {
        this._applyOffscreenState(state);
      }
    }

    this._bindAlias(primaryAlias, state.key);
    this._bindAlias(state.key, state.key);
    this._bindAlias(componentId, state.key);
    if (options.id !== undefined) this._bindAlias(options.id, state.key);
    if (options.componentId !== undefined) this._bindAlias(options.componentId, state.key);

    const tcRaw = options.tierController ? this._unwrapTierController(options.tierController) : (this.tierController || null);
    if (tcRaw) state.tierControllers.add(tcRaw);
    if (explicitHandle) {
      state.handles.add(explicitHandle);
      this._bindAlias(explicitHandle, state.key);
      this._rememberHandleKey(state, explicitHandle);
    }

    const scheduler = options.scheduler || this.scheduler;
    const instanceId = options.instanceId !== undefined
      ? options.instanceId
      : (explicitHandle ? null : (typeof componentId === 'string' ? componentId : null));
    if (scheduler) {
      this.attachToScheduler(scheduler);
      this._bindSchedulerInstance(state, scheduler, instanceId);
    }

    const policy = options.policy || options.fallbackPolicy || this.policy;
    if (policy) state.policies.add(policy);

    if (state.pinned && state.visible) {
      this._syncStateTargets(state, { allowTcCatchUp: true, allowUnpinTc: false });
    }

    if (this.onTransition) {
      this.onTransition({ type: 'register', componentId: state.componentId, pinned: state.pinned, visible: state.visible });
    }
    return this.getComponentState(primaryAlias);
  }

  _rememberHandleKey(state, handle) {
    let map = state.tcSeenHandles;
    const k = isSlotHandle(handle) ? `h:${handle.slotId}` : `id:${handle}`;
    map.set(handle, k);
    state.lastKnownTcHandleKeys.set(k, handle);
  }

  _ensureState(idOrHandle, options = {}) {
    if (idOrHandle === undefined || idOrHandle === null) {
      throw new TypeError('UnifiedCircuitCoordinator: componentId must not be null or undefined');
    }
    const key = this._resolveKey(idOrHandle);
    let state = this._components.get(key);
    if (!state && isSlotHandle(idOrHandle)) {
      state = this._components.get(idOrHandle) || null;
      if (!state) {
        for (const candidate of this._components.values()) {
          if (candidate.handles.has(idOrHandle)) { state = candidate; break; }
        }
      }
    }

    if (!state) {
      this.registerComponent(idOrHandle, {
        handle: isSlotHandle(idOrHandle) ? idOrHandle : options.handle,
        instanceId: options.instanceId,
        componentId: options.componentId,
        tierController: options.tierController,
        scheduler: options.scheduler,
        layout: options.layout,
        template: options.template,
        slots: options.slots,
        visible: options.visible !== undefined ? options.visible : true,
        preserveInvisible: options.preserveInvisible,
      });
      state = this._components.get(this._resolveKey(idOrHandle));
      if (!state) {
        for (const candidate of this._components.values()) {
          if (candidate.componentId === idOrHandle || (isSlotHandle(idOrHandle) && candidate.handles.has(idOrHandle))) {
            state = candidate;
            break;
          }
        }
      }
    } else {
      if (options.visible !== undefined) {
        if (options.visible === true && !state.visible) this._markStateVisible(state);
        else if (options.visible === false && state.visible) this._applyOffscreenState(state);
      }
      const handle = options.handle || (isSlotHandle(idOrHandle) ? idOrHandle : null);
      if (handle) {
        state.handles.add(handle);
        this._bindAlias(handle, state.key);
        this._rememberHandleKey(state, handle);
      }
      this._bindAlias(idOrHandle, state.key);
      if (options.tierController) state.tierControllers.add(this._unwrapTierController(options.tierController));
      if (options.scheduler) {
        this.attachToScheduler(options.scheduler);
        this._bindSchedulerInstance(state, options.scheduler, options.instanceId);
      }
      if (options.instanceId !== undefined && options.instanceId !== null) this._bindAlias(options.instanceId, state.key);
    }
    return state;
  }

  _markStateVisible(state) {
    state.visible = true;
    state.tracker.setVisible(true);
    if (state.tracker.l3FallbackCount === 0) {
      state.pinned = false;
    }
  }

  _bindSchedulerInstance(state, scheduler, instanceId) {
    state.schedulers.add(scheduler);
    if (instanceId !== undefined && instanceId !== null && typeof instanceId !== 'object') {
      state.schedulerIds.set(scheduler, instanceId);
      this._bindAlias(instanceId, state.key);
    } else if (!state.schedulerIds.has(scheduler)) {
      state.schedulerIds.set(scheduler, null);
    }
    const instId = state.schedulerIds.get(scheduler);
    if (instId !== null && instId !== undefined) {
      const rec = safeSchedulerGetInstance(scheduler, instId);
      if (rec && state.pinned && state.visible) {
        this._applyPinToSchedulerRecord(state, scheduler, instId, rec);
      }
    }
  }

  attachToScheduler(scheduler) {
    if (!scheduler || typeof scheduler.getInstance !== 'function') {
      throw new TypeError('attachToScheduler: a LayoutScheduler instance is required');
    }
    if (this._schedulerHooks.has(scheduler)) {
      this.scheduler = this.scheduler || scheduler;
      return scheduler;
    }
    this.scheduler = this.scheduler || scheduler;

    const coordinator = this;
    const original = {
      onL3Fallback: scheduler.onL3Fallback,
      registerInstance: typeof scheduler.registerInstance === 'function' ? scheduler.registerInstance : null,
      registerInstances: typeof scheduler.registerInstances === 'function' ? scheduler.registerInstances : null,
      unregisterInstance: typeof scheduler.unregisterInstance === 'function' ? scheduler.unregisterInstance : null,
      markLayout: typeof scheduler.markLayout === 'function' ? scheduler.markLayout : null,
      markStyleChange: typeof scheduler.markStyleChange === 'function' ? scheduler.markStyleChange : null,
      markDirty: typeof scheduler.markDirty === 'function' ? scheduler.markDirty : null,
      flush: typeof scheduler.flush === 'function' ? scheduler.flush : null,
      unpinInstance: typeof scheduler.unpinInstance === 'function' ? scheduler.unpinInstance : null,
      tripCircuit: typeof scheduler.tripCircuit === 'function' ? scheduler.tripCircuit : null,
    };

    const hookState = { scheduler, coordinator, inHook: false, original, disposed: false };

    if (original.registerInstance) {
      scheduler.registerInstance = function unifiedRegisterInstance(spec) {
        const rec = original.registerInstance.call(this, spec);
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._onSchedulerInstanceRegistered(this, rec, spec); } catch (err) { coordinator._recordHookError(err, 'registerInstance'); } finally { hookState.inHook = false; }
        }
        return rec;
      };
    }

    if (original.registerInstances) {
      scheduler.registerInstances = function unifiedRegisterInstances(list) {
        let out;
        if (original.registerInstance) {
          out = list.map((spec) => this.registerInstance(spec));
        } else {
          out = original.registerInstances.call(this, list);
        }
        return out;
      };
    }

    if (original.unregisterInstance) {
      scheduler.unregisterInstance = function unifiedUnregisterInstance(instanceId) {
        const result = original.unregisterInstance.call(this, instanceId);
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._onSchedulerInstanceUnregistered(this, instanceId); } catch (err) { coordinator._recordHookError(err, 'unregisterInstance'); } finally { hookState.inHook = false; }
        }
        return result;
      };
    }

    const guardMark = (methodName, origFn) => function unifiedGuardedMark(instanceId, ...rest) {
      if (!hookState.inHook && typeof instanceId !== 'object') {
        const state = coordinator._findSchedulerState(this, instanceId);
        if (state && (coordinator.isPinned(state.key) || !state.visible)) {
          state.deniedDeltaCount += 1;
          if (state.pinned) {
            coordinator._enforcePinOnScheduler(state, this, instanceId);
          }
          return false;
        }
      }
      return origFn.apply(this, [instanceId, ...rest]);
    };
    if (original.markLayout) scheduler.markLayout = guardMark('markLayout', original.markLayout);
    if (original.markStyleChange) scheduler.markStyleChange = guardMark('markStyleChange', original.markStyleChange);
    if (original.markDirty) scheduler.markDirty = guardMark('markDirty', original.markDirty);

    if (original.flush) {
      scheduler.flush = function unifiedGuardedFlush(reason, internalOptions) {
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._reconcileSchedulerPinsBeforeFlush(this); } catch (err) { coordinator._recordHookError(err, 'flush-reconcile'); } finally { hookState.inHook = false; }
        }
        const summary = internalOptions !== undefined ? original.flush.call(this, reason, internalOptions) : original.flush.call(this, reason);
        if (!hookState.inHook) {
          hookState.inHook = true;
          try { coordinator._postFlushReconcile(this); } catch (err) { coordinator._recordHookError(err, 'post-flush-reconcile'); } finally { hookState.inHook = false; }
        }
        return summary;
      };
    }

    if (original.unpinInstance) {
      scheduler.unpinInstance = function unifiedUnpinGuard(instanceId) {
        const state = !hookState.inHook ? coordinator._findSchedulerState(this, instanceId) : null;
        if (state && state.pinned && state.visible) {
          coordinator._enforcePinOnScheduler(state, this, instanceId);
          return false;
        }
        return original.unpinInstance.call(this, instanceId);
      };
    }

    scheduler.onL3Fallback = function unifiedOnL3Fallback(record, cause, reason) {
      if (original.onL3Fallback) {
        try { original.onL3Fallback.call(this, record, cause, reason); } catch (err) { coordinator._recordHookError(err, 'user-onL3Fallback'); }
      }
      if (hookState.inHook || hookState.disposed || cause === 'pinned-l3' || !coordinator.autoRecordSchedulerL3) return;
      if (!record || typeof record !== 'object') return;
      const state = coordinator._findSchedulerStateForRecord(this, record);
      if (!state) return;
      try {
        if (state.pinned && state.visible) {
          coordinator._enforcePinOnScheduler(state, this, record.instanceId);
          return;
        }
        if (!state.visible) return;
        coordinator._recordL3FallbackInternal(state.componentId, {
          reasonCode: coordinator._mapSchedulerCauseToReasonCode(cause),
          reason: cause || 'scheduler-l3',
        }, undefined, {
          forwardToTc: true,
          tierControllers: coordinator._resolveTargetTCs(state),
          schedulers: [this],
        });
      } catch (err) {
        coordinator._recordHookError(err, 'onL3Fallback');
      }
    };

    this._schedulerHooks.set(scheduler, original);
    this._hookStates.set(scheduler, hookState);
    return scheduler;
  }

  detachFromScheduler(scheduler) {
    const orig = this._schedulerHooks.get(scheduler);
    const hookState = this._hookStates.get(scheduler);
    if (!orig) return false;
    if (hookState) hookState.disposed = true;
    scheduler.onL3Fallback = orig.onL3Fallback;
    if (orig.registerInstance) scheduler.registerInstance = orig.registerInstance;
    if (orig.registerInstances) scheduler.registerInstances = orig.registerInstances;
    if (orig.unregisterInstance) scheduler.unregisterInstance = orig.unregisterInstance;
    if (orig.markLayout) scheduler.markLayout = orig.markLayout;
    if (orig.markStyleChange) scheduler.markStyleChange = orig.markStyleChange;
    if (orig.markDirty) scheduler.markDirty = orig.markDirty;
    if (orig.flush) scheduler.flush = orig.flush;
    if (orig.unpinInstance) scheduler.unpinInstance = orig.unpinInstance;
    this._schedulerHooks.delete(scheduler);
    this._hookStates.delete(scheduler);
    return true;
  }

  disposeSchedulerHooks() {
    const schedulers = [];
    // Iterate known components' schedulers and default scheduler.
    const seen = new Set();
    if (this.scheduler) seen.add(this.scheduler);
    for (const state of this._components.values()) {
      for (const s of state.schedulers) seen.add(s);
    }
    for (const s of seen) {
      if (this.detachFromScheduler(s)) schedulers.push(s);
    }
    return schedulers.length;
  }

  _findSchedulerState(scheduler, instanceId) {
    const directKey = this._resolveKey(instanceId);
    let state = this._components.get(directKey);
    if (state && state.schedulers.has(scheduler)) return state;
    if (state && !state.schedulers.has(scheduler) && this._components.size === 0) return state;
    for (const candidate of this._components.values()) {
      if (candidate.schedulers.has(scheduler)) {
        const mapped = candidate.schedulerIds.get(scheduler);
        if (mapped !== null && mapped !== undefined && (mapped === instanceId || this._aliases.get(mapped) === candidate.key)) {
          return candidate;
        }
        if (candidate.componentId === instanceId && candidate.schedulerIds.get(scheduler) !== null) return candidate;
      }
    }
    if (state) return state;
    return null;
  }

  _findSchedulerStateForRecord(scheduler, record) {
    if (!record) return null;
    const instId = record.instanceId;
    let state = this._findSchedulerState(scheduler, instId);
    if (state) {
      const recNow = safeSchedulerGetInstance(scheduler, instId);
      if (recNow !== record && recNow !== null) return null;
    }
    if (!state) {
      // Bind lazily when scheduler was attached to coordinator directly and caller drives it with raw ids.
      state = this._ensureState(instId, { scheduler, instanceId: instId });
      this._bindAlias(instId, state.key);
    }
    return state;
  }

  _onSchedulerInstanceRegistered(scheduler, rec, spec) {
    if (!rec) return;
    const instanceId = rec.instanceId;
    const mappedKey = this._aliases.get(instanceId);
    let state = mappedKey !== undefined ? this._components.get(mappedKey) : null;
    if (!state) {
      state = this._components.get(instanceId) || null;
    }
    if (!state) {
      if (scheduler !== this.scheduler) return;
      // If scheduler is attached and a new instance appears, register it as a component bound to this scheduler.
      state = this._ensureState(instanceId, { scheduler, instanceId });
    }
    state.schedulers.add(scheduler);
    state.schedulerIds.set(scheduler, instanceId);
    this._bindAlias(instanceId, state.key);
    this._bindAlias(state.componentId, state.key);

    if (state.visible && state.pinned) {
      this._applyPinToSchedulerRecord(state, scheduler, instanceId, rec);
    } else if (!state.visible) {
      // Instance was previously offscreen/unregistered: re-registering in scheduler re-attaches it on the IR side.
      state.visible = true;
      state.tracker.setVisible(true);
      state.pinned = false;
      state.tracker.clearPin();
    }
  }

  _onSchedulerInstanceUnregistered(scheduler, instanceId) {
    const state = this._findSchedulerState(scheduler, instanceId);
    if (!state) return;
    this._forgetSchedulerIdentityForInstance(instanceId);
    for (const other of this._components.values()) {
      if (other !== state && other.schedulerIds.get(scheduler) === instanceId) {
        other.schedulerIds.set(scheduler, null);
      }
    }
  }

  _forgetSchedulerIdentityForInstance(instanceId) {
    void instanceId;
    // Record-identity deduplication lives in WeakMaps keyed by record objects; no cross-life integer cache exists.
  }

  _applyPinToSchedulerRecord(state, scheduler, instanceId, record) {
    const rec = record || safeSchedulerGetInstance(scheduler, instanceId);
    if (!rec) return false;
    if (!rec.pinnedL3) {
      if (typeof scheduler.tripCircuit === 'function') {
        scheduler.tripCircuit(instanceId, 'unified-circuit');
      } else {
        rec.pinnedL3 = true;
      }
    }
    rec.pinnedL3 = true;
    rec.tier = 'L3';
    // Clear pending deltas on both canonical array and any queued references so flush never emits them.
    if (Array.isArray(rec.pendingDeltaOps)) rec.pendingDeltaOps.length = 0;
    rec.pendingInvalidation = null;
    rec.needsLayoutRetry = false;
    rec.l3FallbackPending = true;
    if (scheduler.layoutQueue && typeof scheduler.layoutQueue.set === 'function') {
      // Let scheduler's own pinned path process & clean layout flags in _processPinnedL3Record, which sends 0 deltas.
      scheduler.layoutQueue.set(instanceId, true);
    }
    if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
    return true;
  }

  _enforcePinOnScheduler(state, scheduler, instanceId) {
    return this._applyPinToSchedulerRecord(state, scheduler, instanceId);
  }

  _reconcileSchedulerPinsBeforeFlush(scheduler) {
    for (const state of this._components.values()) {
      if (!state.schedulers.has(scheduler)) continue;
      const instId = state.schedulerIds.get(scheduler);
      if (instId === null || instId === undefined) continue;
      const rec = safeSchedulerGetInstance(scheduler, instId);
      if (!rec) continue;
      if (state.pinned && state.visible) {
        if (!rec.pinnedL3) this._applyPinToSchedulerRecord(state, scheduler, instId, rec);
        else if (Array.isArray(rec.pendingDeltaOps) && rec.pendingDeltaOps.length > 0) rec.pendingDeltaOps.length = 0;
      }
    }
  }

  _postFlushReconcile(scheduler) {
    for (const state of this._components.values()) {
      if (!state.schedulers.has(scheduler)) continue;
      const instId = state.schedulerIds.get(scheduler);
      if (instId === null || instId === undefined) continue;
      const rec = safeSchedulerGetInstance(scheduler, instId);
      if (!rec) continue;
      if (state.pinned && state.visible && !rec.pinnedL3) {
        this._applyPinToSchedulerRecord(state, scheduler, instId, rec);
      }
    }
  }

  adoptSchedulerRecord(instanceIdOrHandle, schedulerArg) {
    const scheduler = schedulerArg || this.scheduler;
    if (!scheduler) throw new TypeError('adoptSchedulerRecord: scheduler is required');
    this.attachToScheduler(scheduler);
    const state = this._ensureState(instanceIdOrHandle, { scheduler });
    const instId = resolveSchedulerInstanceId(scheduler, null, instanceIdOrHandle, state.componentId, state);
    if (instId !== null && instId !== undefined) {
      state.schedulerIds.set(scheduler, instId);
      this._bindAlias(instId, state.key);
      if (state.pinned && state.visible) this._enforcePinOnScheduler(state, scheduler, instId);
      else if (state.visible) this._clearSchedulerWindowForInstance(scheduler, instId);
    }
    return this.getComponentState(instanceIdOrHandle);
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
    if (isM20HandleRef(fallbackHandle)) handles.push(fallbackHandle);
    for (const h of state.handles) {
      if (!handles.includes(h)) handles.push(h);
    }
    if (handles.length === 0 && typeof state.componentId === 'number' && state.componentId > 0) {
      handles.push(state.componentId);
    }
    return handles;
  }

  _resolveTargetTCs(state) {
    const list = [];
    for (const tc of state.tierControllers) {
      const raw = this._unwrapTierController(tc);
      if (raw && !list.includes(raw)) list.push(raw);
    }
    if (this.tierController) {
      const raw = this._unwrapTierController(this.tierController);
      if (raw && !list.includes(raw)) list.push(raw);
    }
    return list;
  }

  _resolveTargetSchedulers(state) {
    const list = [];
    for (const s of state.schedulers) if (!list.includes(s)) list.push(s);
    if (this.scheduler && !list.includes(this.scheduler)) list.push(this.scheduler);
    return list;
  }

  _resolveM28InstanceIds(state, scheduler, explicitId) {
    const ids = [];
    if (explicitId !== undefined && explicitId !== null && !isSlotHandle(explicitId) && typeof explicitId !== 'object') ids.push(explicitId);
    const mapped = state.schedulerIds.get(scheduler);
    if (mapped !== undefined && mapped !== null) ids.push(mapped);
    if (ids.length === 0 && (typeof state.componentId === 'string' || typeof state.componentId === 'number')) {
      ids.push(state.componentId);
    }
    const out = [];
    for (const id of ids) {
      if (out.includes(id)) continue;
      if (safeSchedulerGetInstance(scheduler, id)) out.push(id);
    }
    return out;
  }

  _clearSchedulerWindowForInstance(scheduler, instanceId) {
    const rec = safeSchedulerGetInstance(scheduler, instanceId);
    if (!rec) return;
    if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
  }

  _detachRawTcSafe(rawTc, handle, errors) {
    if (!rawTc || typeof rawTc.detach !== 'function') return;
    if (!isM20HandleRef(handle)) return;
    // Real detach on raw TierController FIRST, then verify by reading state back.
    rawTc.detach(handle);
    const after = typeof rawTc.getState === 'function' ? rawTc.getState(handle) : null;
    if (after !== null && rawTc.isPinned(handle)) {
      errors.push(new Error(`raw TierController still pinned after detach(handle) for slotId ${handle.slotId || handle}`));
    }
  }

  _reconcileDetachedTcForHandle(state, rawTc, handle) {
    if (!this.reconcileDetachedTierControllers) return false;
    if (!state.pinned || !state.visible) return false;
    if (!rawTc || typeof rawTc.getState !== 'function' || typeof rawTc.isPinned !== 'function') return false;
    if (!isM20HandleRef(handle)) return false;

    let tcState;
    try { tcState = rawTc.getState(handle); } catch { tcState = null; }
    if (tcState !== null && !rawTc.isPinned(handle) && tcState.l3FallbackCount > 0) {
      // If rawTc state exists with recorded fallbacks, it is still attached; don't prematurely unpin while attached.
      return false;
    }
    if (tcState === null || !rawTc.isPinned(handle)) {
      // Only self-heal to offscreen/unpin if this handle was previously known to be attached in base TC
      // or we have evidence it was explicitly detached (state.getState === null after having state, or explicit external detach).
      const prevKey = isSlotHandle(handle) ? `h:${handle.slotId}` : `id:${handle}`;
      const wasKnownAttached = state.lastKnownTcHandleKeys.has(prevKey);
      if (tcState === null && wasKnownAttached) {
        // Detached behind coordinator's back (e.g. post-hoc runtime.tierController assignment so runtime.unmountInstance called rawTc.detach).
        this._reconcileOffscreenFromExternalDetach(state, handle, rawTc);
        return true;
      }
    }
    return false;
  }

  _reconcileOffscreenFromExternalDetach(state, handle, rawTc) {
    state.pinned = false;
    state.tracker.clearPin();
    state.tracker.setVisible(false);
    state.visible = false;
    state.l3FallbackCount = 0;
    state.unpins += 1;
    // Also unpin schedulers bound to the same state so nothing stays split while M20 unmounted it.
    for (const scheduler of this._resolveTargetSchedulers(state)) {
      for (const instanceId of this._resolveM28InstanceIds(state, scheduler, null)) {
        const rec = safeSchedulerGetInstance(scheduler, instanceId);
        if (rec && rec.pinnedL3 && typeof scheduler.unpinInstance === 'function') {
          scheduler.unpinInstance(instanceId);
        }
        if (rec) {
          rec.l3FallbackPending = false;
          if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
        }
      }
    }
    void rawTc;
    void handle;
  }

  _syncStateTargets(state, opts = {}) {
    if (state.syncInProgress) {
      return {
        componentId: state.componentId,
        pinned: state.pinned && state.visible,
        reentered: true,
      };
    }
    state.syncInProgress = true;
    const errors = [];
    try {
      const pinned = Boolean(state.pinned && state.visible);
      const tcs = opts.tierControllers
        ? this._unwrapAllTierControllers(opts.tierControllers)
        : (opts.tierController
          ? [this._unwrapTierController(opts.tierController)]
          : this._resolveTargetTCs(state));
      const schedulers = opts.schedulers || (opts.scheduler ? [opts.scheduler] : this._resolveTargetSchedulers(state));

      const handles = this._resolveM20Handles(state, opts.handle || null);
      const summary = {
        componentId: state.componentId,
        pinned,
        tierControllerPinned: null,
        schedulerPinned: null,
        errors,
      };

      for (const tc of tcs) {
        if (!tc) continue;
        let firstPinned = null;
        for (const handle of handles) {
          if (!isM20HandleRef(handle)) continue;
          if (opts.skipTc) {
            continue;
          }
          try {
            if (!pinned) {
              if (opts.unpinTierController || opts.allowUnpinTc || !state.visible) {
                if (tc.isPinned(handle)) {
                  // Perform real detach FIRST on raw TierController, then read back.
                  this._detachRawTcSafe(tc, handle, errors);
                }
                firstPinned = firstPinned === null ? Boolean(tc.isPinned(handle)) : firstPinned;
                continue;
              }
              // Unpinned while visible: align raw TC if caller explicitly asks for soft sync
              if (opts.alignVisibleTc && tc.isPinned(handle)) {
                this._detachRawTcSafe(tc, handle, errors);
              }
              firstPinned = firstPinned === null ? Boolean(tc.isPinned(handle)) : firstPinned;
              continue;
            }

            // pinned === true and state.visible === true:
            if (opts.allowTcCatchUp !== false && !tc.isPinned(handle) && typeof tc.recordTier === 'function') {
              const alreadySeen = state.tcSeenHandles.get(handle) === tc;
              void alreadySeen;
              // Only record deficit into TC that has not yet recorded these L3 events.
              let deficit = L3_PIN_THRESHOLD + 1;
              if (typeof tc.getState === 'function') {
                const st = tc.getState(handle);
                if (st && Number.isFinite(st.l3EventsInWindow)) {
                  deficit = Math.max(0, (L3_PIN_THRESHOLD + 1) - st.l3EventsInWindow);
                }
              }
              const reason = toNonCircuitReasonCode(state.lastReasonCode);
              for (let i = 0; i < deficit && !tc.isPinned(handle); i += 1) {
                tc.recordTier(handle, 3, reason);
              }
            }
            if (tc.isPinned(handle)) {
              this._rememberHandleKey(state, handle);
            }
            if (firstPinned === null) firstPinned = Boolean(tc.isPinned(handle));
          } catch (err) {
            errors.push(err);
          }
        }
        if (firstPinned !== null) summary.tierControllerPinned = firstPinned;
      }

      for (const scheduler of schedulers) {
        if (!scheduler) continue;
        this.attachToScheduler(scheduler);
        const instIds = this._resolveM28InstanceIds(
          state,
          scheduler,
          opts.instanceId !== undefined && opts.instanceId !== null
            ? opts.instanceId
            : (opts.handleOrInstanceId !== undefined && !isSlotHandle(opts.handleOrInstanceId) ? opts.handleOrInstanceId : undefined),
        );
        let firstPinned = null;
        for (const instanceId of instIds) {
          try {
            const rec = safeSchedulerGetInstance(scheduler, instanceId);
            if (!rec) continue;
            if (pinned) {
              this._applyPinToSchedulerRecord(state, scheduler, instanceId, rec);
            } else if (rec.pinnedL3 && typeof scheduler.unpinInstance === 'function') {
              const origUnpin = scheduler.unpinInstance;
              // Use raw prototype method when guarded so state-unpin during coordinator sync is allowed.
              const origMap = this._schedulerHooks.get(scheduler);
              if (origMap && origMap.unpinInstance && scheduler.unpinInstance !== origMap.unpinInstance) {
                origMap.unpinInstance.call(scheduler, instanceId);
              } else {
                origUnpin.call(scheduler, instanceId);
              }
              rec.l3FallbackPending = false;
            }
            if (rec && Array.isArray(rec.l3Timestamps) && !pinned) {
              rec.l3Timestamps.length = 0;
            }
            if (firstPinned === null) firstPinned = Boolean(safeSchedulerGetInstance(scheduler, instanceId)?.pinnedL3);
          } catch (err) {
            errors.push(err);
          }
        }
        if (firstPinned !== null) summary.schedulerPinned = firstPinned;
      }

      if (errors.length > 0 && !opts.swallowErrors) {
        if (errors.some((e) => !(e instanceof Error))) {
          throw new AggregateError(errors, 'synchronizeTarget errors');
        }
        // Surface non-benign errors (programmer errors, recursion) while keeping summary accessible.
        const critical = errors.find((e) => e && (e.name === 'RangeError' || e instanceof TypeError));
        if (critical) throw critical;
      }
      summary.errors = errors;
      return summary;
    } finally {
      state.syncInProgress = false;
    }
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

    const tcGiven = opts.tierController !== undefined;
    const rawTc = tcGiven ? this._unwrapTierController(opts.tierController) : null;
    const handle = opts.handle || (isSlotHandle(opts.handleOrInstanceId) ? opts.handleOrInstanceId : null);
    let componentId = opts.componentId !== undefined && opts.componentId !== null
      ? opts.componentId
      : (handle || (opts.handleOrInstanceId !== undefined ? opts.handleOrInstanceId : opts.instanceId));

    let state = this._components.get(this._resolveKey(componentId)) || null;
    if (!state && opts.instanceId !== undefined && opts.instanceId !== null) {
      state = this._components.get(this._resolveKey(opts.instanceId)) || null;
    }
    if (!state && handle) {
      for (const candidate of this._components.values()) {
        if (candidate.handles.has(handle)) { state = candidate; break; }
      }
    }

    if (!state) {
      state = this._ensureState(componentId, {
        handle,
        instanceId: opts.instanceId,
        tierController: rawTc,
        scheduler: opts.scheduler || this.scheduler,
        layout: opts.layout,
        template: opts.template,
        slots: opts.slots,
      });
    } else {
      // When state exists and synchronizeTarget is called on an unpinned coordinator with a pinned target TC:
      // coordinator is authoritative for circuit state, so unpinned coordinator unpins stale target TC.
      // When coordinator IS pinned, keep state.visible = true unless explicitly offscreen.
      if (opts.visible !== undefined && opts.visible !== state.visible) {
        if (opts.visible === true) this._markStateVisible(state);
        else this._applyOffscreenState(state);
      }
      if (!state.pinned && state.visible === false && handle) {
        // Explicit synchronizeTarget is an attach/re-attach action for this handle.
        this._markStateVisible(state);
      }
      if (handle) {
        state.handles.add(handle);
        this._bindAlias(handle, state.key);
        this._rememberHandleKey(state, handle);
      }
      this._bindAlias(componentId, state.key);
      if (opts.instanceId !== undefined && opts.instanceId !== null) this._bindAlias(opts.instanceId, state.key);
    }

    if (rawTc) state.tierControllers.add(rawTc);
    const scheduler = opts.scheduler || this.scheduler;
    if (scheduler) {
      this.attachToScheduler(scheduler);
      state.schedulers.add(scheduler);
      const instanceId = resolveSchedulerInstanceId(
        scheduler,
        opts.instanceId,
        opts.handleOrInstanceId,
        handle ? opts.instanceId : state.componentId,
        state,
      );
      if (instanceId !== null && instanceId !== undefined) {
        state.schedulerIds.set(scheduler, instanceId);
        this._bindAlias(instanceId, state.key);
      }
    }

    const policy = opts.policy || opts.fallbackPolicy;
    if (policy) state.policies.add(policy);

    // Reconcile TC state against coordinator state (unpinned coordinator + pinned TC -> detach raw TC).
    if (rawTc && handle && !state.pinned && tcGiven && opts.adoptTargetPin === true && rawTc.isPinned(handle)) {
      state.pinned = true;
      state.tracker.pinnedToL3 = true;
    }

    return this._syncStateTargets(state, {
      tierControllers: rawTc ? [rawTc] : this._resolveTargetTCs(state),
      schedulers: scheduler ? [scheduler] : this._resolveTargetSchedulers(state),
      handleOrInstanceId: opts.handleOrInstanceId,
      handle,
      instanceId: state.schedulerIds.get(scheduler || this.scheduler || {}),
      unpinTierController: true,
      allowTcCatchUp: true,
      skipTc: opts.skipTc === true,
    });
  }

  isPinned(componentId) {
    const key = this._resolveKey(componentId);
    const state = this._components.get(key);
    if (!state) return false;

    if (state.pinned && state.visible) {
      // Lifecycle safety net: detect external detach on underlying TC (e.g. post-hoc runtime.tierController reassignment).
      const tcs = this._resolveTargetTCs(state);
      const handles = this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null);
      if (tcs.length > 0 && handles.length > 0) {
        let anyStillAttached = false;
        for (const tc of tcs) {
          for (const h of handles) {
            if (!isM20HandleRef(h)) continue;
            const knownKey = isSlotHandle(h) ? `h:${h.slotId}` : `id:${h}`;
            const st = typeof tc.getState === 'function' ? tc.getState(h) : null;
            if (st !== null) {
              // If raw TC has a state entry and it is not pinned AND has zero l3FallbackCount,
              // that means TC was detached and re-attached fresh (remounted behind coordinator's back).
              if (!st.pinned && st.l3FallbackCount === 0 && state.lastKnownTcHandleKeys.has(knownKey)) {
                // Fresh state after re-attach: treat as remount (visible, unpinned).
                state.pinned = false;
                state.tracker.clearPin();
                return false;
              }
              anyStillAttached = true;
            }
          }
        }
        const allKnownDetached = handles.every((h) => {
          if (!isM20HandleRef(h)) return false;
          for (const tc of tcs) {
            if (typeof tc.getState === 'function' && tc.getState(h) !== null) return false;
          }
          return true;
        });
        if (!anyStillAttached && allKnownDetached) {
          this._reconcileOffscreenFromExternalDetach(state, handles[0], tcs[0]);
          return false;
        }
      }
    }

    if (!state.visible) return false;
    return Boolean(state.pinned || state.tracker.pinnedToL3);
  }

  isPinnedToL3(componentId) {
    return this.isPinned(componentId);
  }

  get l3PinnedComponentsCount() {
    let count = 0;
    for (const state of this._components.values()) {
      if (this.isPinned(state.componentId)) count += 1;
    }
    return count;
  }

  get pinnedComponentsCount() {
    return this.l3PinnedComponentsCount;
  }

  shouldAllowDelta(componentId) {
    const key = this._resolveKey(componentId);
    const state = this._components.get(key);
    if (!state) return true;
    if (state.pinned && state.visible) {
      // Check for external detach or M28 record replacement.
      this.isPinned(componentId);
      const stAfter = this._components.get(key);
      if (!stAfter || stAfter.pinned) {
        const schedulers = this._resolveTargetSchedulers(stAfter);
        for (const scheduler of schedulers) {
          const instIds = this._resolveM28InstanceIds(stAfter, scheduler, null);
          for (const instanceId of instIds) {
            const rec = safeSchedulerGetInstance(scheduler, instanceId);
            if (rec && !rec.pinnedL3 && stAfter.pinned && stAfter.visible) {
              this._applyPinToSchedulerRecord(stAfter, scheduler, instanceId, rec);
            }
          }
        }
      }
    }
    const s2 = this._components.get(key);
    if (!s2 || !s2.visible) return false;
    return !(s2.pinned || s2.tracker.pinnedToL3);
  }

  _parseReasonAndTimestamp(reasonOrEvent, nowMs) {
    let reasonCode = FALLBACK_REASON_CODES.OTHER;
    let reason = null;
    let explicitTimestamp = nowMs !== undefined;
    let timestamp = undefined;

    if (nowMs !== undefined && nowMs !== null) {
      timestamp = this._now(nowMs);
    }

    if (isObject(reasonOrEvent)) {
      if (reasonOrEvent.reasonCode !== undefined) reasonCode = normalizeReasonCode(reasonOrEvent.reasonCode);
      else if (reasonOrEvent.reason !== undefined) reasonCode = normalizeReasonCode(reasonOrEvent.reason);
      if (typeof reasonOrEvent.reason === 'string') reason = reasonOrEvent.reason;
      if (!explicitTimestamp) {
        const t = reasonOrEvent.nowMs !== undefined
          ? reasonOrEvent.nowMs
          : (reasonOrEvent.timestamp !== undefined ? reasonOrEvent.timestamp : reasonOrEvent.t);
        if (t !== undefined && t !== null) {
          timestamp = this._now(t);
          explicitTimestamp = true;
        }
      }
    } else if (typeof reasonOrEvent === 'string') {
      reasonCode = normalizeReasonCode(reasonOrEvent);
      reason = reasonOrEvent;
    } else if (typeof reasonOrEvent === 'number' && reasonOrEvent !== undefined) {
      if (nowMs !== undefined) {
        // 3-arg form (componentId, reasonCode, nowMs): arg2 is ALWAYS reasonCode when numeric.
        reasonCode = normalizeReasonCode(reasonOrEvent);
      } else if (isValidReasonCodeNumber(reasonOrEvent)) {
        // 2-arg form with valid reasonCode integer in [0, 11]: treat as reasonCode (unambiguous enum).
        reasonCode = reasonOrEvent;
      } else {
        // 2-arg numeric outside reason enum range: treat as timestamp.
        timestamp = this._now(reasonOrEvent);
        explicitTimestamp = true;
      }
    }

    const finalNow = explicitTimestamp && timestamp !== undefined ? timestamp : this._now(undefined);
    return { reasonCode, reason, eventNow: finalNow };
  }

  recordL3Fallback(componentId, reasonOrEvent, nowMs) {
    return this._recordL3FallbackInternal(componentId, reasonOrEvent, nowMs, {
      forwardToTc: this.forwardToTierController,
    });
  }

  _recordL3FallbackInternal(componentId, reasonOrEvent, nowMs, opts = {}) {
    const state = this._ensureState(componentId, {
      tierController: opts.tierController,
      scheduler: opts.scheduler || this.scheduler,
      preserveInvisible: true,
    });
    const { reasonCode, reason, eventNow } = this._parseReasonAndTimestamp(reasonOrEvent, nowMs);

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
      this.fallbackEventsByReason.CIRCUIT_OPEN += 1;
      // Pinned L3 bypass increments tierCounts.l3 and fallbackCounts[CIRCUIT_OPEN] once per bypass on own metrics.

      if (opts.recordBlockedOnTc !== false) {
        const tcs = opts.tierControllers || this._resolveTargetTCs(state);
        const handles = this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null);
        let tcRecorded = false;
        for (const tc of tcs) {
          for (const handle of handles) {
            if (tc.isPinned(handle) && typeof tc.recordBlocked === 'function') {
              tc.recordBlocked(handle);
              tcRecorded = true;
            }
          }
        }
        // Mirror M20 recordBlocked into coordinator's own metrics (tierCounts.l3 + CIRCUIT_OPEN) if TC metrics did not already update it.
        if (!tcRecorded || !this._sharesTcMetrics(state, this.metrics)) {
          if (this.metrics && this.metrics.tierCounts && this.metrics.tierCounts.l3 !== undefined) {
            this.metrics.tierCounts.l3 += 1;
          }
          if (this.metrics && typeof this.metrics.recordFallback === 'function') {
            this.metrics.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
          }
        }
      } else {
        this._recordOwnL3Metrics(state, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 3, false, false, true);
      }
      this._syncStateTargets(state, { allowTcCatchUp: false });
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
        l3FallbackCount: state.l3FallbackCount,
      };
    }

    state.irAttemptCount += 1;
    state.l3EventsTotal += 1;
    state.l3FallbackCount += 1;
    state.lastReasonCode = reasonCode === FALLBACK_REASON_CODES.CIRCUIT_OPEN ? FALLBACK_REASON_CODES.OTHER : reasonCode;
    state.lastReason = reason || String(state.lastReasonCode);
    const prevTier = state.lastTier || 1;
    state.lastTier = 3;

    const reasonKey = FALLBACK_REASON_KEYS[state.lastReasonCode] || 'OTHER';
    this.fallbackEventsByReason[reasonKey] = (this.fallbackEventsByReason[reasonKey] || 0) + 1;

    const trackerResult = state.tracker.recordL3Fallback(eventNow);
    if (trackerResult.pinnedToL3 || state.tracker.pinnedToL3) {
      state.pinned = true;
    }

    const tcs = opts.tierControllers ? this._unwrapAllTierControllers(opts.tierControllers) : this._resolveTargetTCs(state);
    const handles = this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null);
    let tcDidWrite = false;
    if (opts.forwardToTc !== false) {
      const reasonForTc = toNonCircuitReasonCode(state.lastReasonCode);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle) && typeof tc.recordTier === 'function') {
            tc.recordTier(handle, 3, reasonForTc);
            tcDidWrite = true;
            this._rememberHandleKey(state, handle);
          }
        }
      }
      // If coordinator pinned first and TC didn't cross >5 due to custom windowMs mismatch, push deficit only if needed.
      for (const tc of tcs) {
        for (const handle of handles) {
          if (state.pinned && !tc.isPinned(handle) && !opts.skipTcCatchUp) {
            let deficit = L3_PIN_THRESHOLD + 1;
            if (typeof tc.getState === 'function') {
              const st = tc.getState(handle);
              if (st && Number.isFinite(st.l3EventsInWindow)) deficit = Math.max(0, (L3_PIN_THRESHOLD + 1) - st.l3EventsInWindow);
            }
            for (let i = 0; i < deficit && !tc.isPinned(handle); i += 1) {
              tc.recordTier(handle, 3, toNonCircuitReasonCode(state.lastReasonCode));
              tcDidWrite = true;
            }
            this._rememberHandleKey(state, handle);
          }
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
    if (state.pinned && circuitOpened) state.trips += 1;

    // Update coordinator's own metrics once per logical L3 event if not shared with TC metrics that just recorded it.
    const tcTouched = opts.forwardToTc !== false && tcDidWrite;
    this._recordOwnL3Metrics(state, state.lastReasonCode, prevTier, circuitOpened, tcTouched, false);

    // Sync scheduler targets (and TC targets ONLY for skip/pin consistency without re-recording duplicate events).
    this._syncStateTargets(state, {
      tierControllers: [],
      schedulers: opts.schedulers,
      allowTcCatchUp: false,
    });

    if (this.l3Handler) {
      try { this.l3Handler(state.componentId, reason || 'l3-fallback', state.pinned); } catch (err) { this._recordHookError(err, 'l3Handler'); }
    }
    if (this.onTransition) {
      this.onTransition({
        type: state.pinned && circuitOpened ? 'circuit-open' : (state.pinned ? 'l3-pinned' : 'l3-fallback'),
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

  _sharesTcMetrics(state, metricsObj) {
    if (!metricsObj) return false;
    for (const tc of this._resolveTargetTCs(state)) {
      if (tc && tc.metrics === metricsObj) return true;
    }
    return false;
  }

  _recordOwnL3Metrics(state, reasonCode, prevTier, circuitOpened, tcAlreadyRecorded, bypassed) {
    const own = this.metrics;
    if (!own) return;
    if (tcAlreadyRecorded && this._sharesTcMetrics(state, own)) return;
    const code = bypassed
      ? FALLBACK_REASON_CODES.CIRCUIT_OPEN
      : (reasonCode === FALLBACK_REASON_CODES.OK ? FALLBACK_REASON_CODES.OTHER : reasonCode);
    if (own.tierCounts) {
      if (bypassed) {
        // base.recordBlocked already increments tierCounts.l3 when TC metrics is own.
      } else {
        if (own.tierCounts.l3 !== undefined) own.tierCounts.l3 += 1;
        if (prevTier !== 3) {
          const key = `l${prevTier}ToL3`;
          if (own.tierCounts[key] !== undefined) own.tierCounts[key] += 1;
        }
      }
      if (!bypassed && circuitOpened && own.tierCounts.circuitOpened !== undefined) {
        own.tierCounts.circuitOpened += 1;
        if (own.tierCounts.pinnedComponents !== undefined) own.tierCounts.pinnedComponents += 1;
      }
    }
    if (typeof own.recordFallback === 'function') own.recordFallback(code);
  }

  recordFallback(componentId, reasonCode, nowMs) {
    if (isObject(reasonCode)) return this.recordL3Fallback(componentId, reasonCode, nowMs);
    if (reasonCode === undefined) return this.recordL3Fallback(componentId, { reasonCode: FALLBACK_REASON_CODES.OTHER, nowMs }, undefined);
    if (nowMs === undefined) return this.recordL3Fallback(componentId, { reasonCode, nowMs: undefined }, undefined);
    return this.recordL3Fallback(componentId, reasonCode, nowMs);
  }

  recordChange(componentId, event) {
    if (isObject(event) && event.tier !== undefined && Number(event.tier) !== 3 && event.tier !== 'L3' && event.tier !== 'l3' && event.l3 !== true) {
      const state = this._ensureState(componentId, { tierController: this.tierController });
      state.irAttemptCount += 1;
      const tierNum = Number(event.tier) === 2 || event.tier === 'L2' || event.tier === 'l2' ? 2 : 1;
      state.lastTier = tierNum;
      const tcs = this._resolveTargetTCs(state);
      const handles = this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle) && tc.getState(handle) !== null) {
            tc.recordTier(handle, tierNum, event.reasonCode || 0);
          } else if (!tc.isPinned(handle) && state.handles.has(handle)) {
            tc.recordTier(handle, tierNum, event.reasonCode || 0);
          }
        }
      }
      return { tier: tierNum, pinnedToL3: state.pinned, pinned: state.pinned, circuitOpened: false };
    }
    return this.recordL3Fallback(componentId, event);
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
    const fallbackCounts = Array.isArray(this.metrics?.fallbackCounts) || ArrayBuffer.isView(this.metrics?.fallbackCounts)
      ? Array.from(this.metrics.fallbackCounts)
      : new Array(FALLBACK_REASON_COUNT).fill(0).map((_, i) => this.fallbackEventsByReason[FALLBACK_REASON_KEYS[i]] || 0);
    return {
      windowMs: this.windowMs,
      maxL3PerWindow: this.maxL3PerWindow,
      l3PinnedComponentsCount: this.l3PinnedComponentsCount,
      pinnedComponentsCount: this.l3PinnedComponentsCount,
      pinnedCount: this.l3PinnedComponentsCount,
      trackedComponents: instances.length,
      pinnedInstances: instances.filter((i) => i.pinned).map((i) => i.componentId),
      instances,
      fallbackEventsByReason: Object.assign({}, this.fallbackEventsByReason),
      fallbackCounts,
      metrics: this.metrics && typeof this.metrics.snapshot === 'function' ? this.metrics.snapshot() : null,
    };
  }

  _clearAllTcSeenForState(state) {
    state.tcSeenHandles = new WeakMap();
    state.lastKnownTcHandleKeys = new Map();
  }

  _applyOffscreenState(state) {
    const wasPinned = state.pinned || state.tracker.pinnedToL3;
    state.tracker.setVisible(false);
    state.visible = false;
    state.pinned = false;
    state.tracker.clearPin();
    state.lastTier = 3;
    state.l3FallbackCount = 0;
    if (wasPinned) state.unpins += 1;
    this._clearAllTcSeenForState(state);

    const errors = [];
    for (const policy of (state.policies.size > 0 ? state.policies : (this.policy ? [this.policy] : []))) {
      try { policy.detach(state.componentId); } catch (err) { errors.push(err); }
    }

    for (const tc of this._resolveTargetTCs(state)) {
      for (const handle of this._resolveM20Handles(state, null)) {
        try {
          this._detachRawTcSafe(tc, handle, errors);
        } catch (err) {
          errors.push(err);
        }
      }
    }

    for (const scheduler of this._resolveTargetSchedulers(state)) {
      this.attachToScheduler(scheduler);
      for (const instanceId of this._resolveM28InstanceIds(state, scheduler, state.schedulerIds.get(scheduler))) {
        try {
          const rec = safeSchedulerGetInstance(scheduler, instanceId);
          if (!rec) continue;
          const orig = this._schedulerHooks.get(scheduler);
          if (rec.pinnedL3) {
            if (orig && orig.unpinInstance) orig.unpinInstance.call(scheduler, instanceId);
            else if (typeof scheduler.unpinInstance === 'function') scheduler.unpinInstance(instanceId);
          }
          rec.l3FallbackPending = false;
          if (Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
        } catch (err) {
          errors.push(err);
        }
      }
    }

    const critical = errors.find((e) => e && (e instanceof TypeError || (e.name === 'RangeError' && /call stack/i.test(String(e.message)))));
    if (critical) throw critical;

    return {
      componentId: state.componentId,
      visible: false,
      pinnedToL3: false,
      pinned: false,
      unpinned: wasPinned,
      l3EventsInWindow: 0,
      errors,
    };
  }

  onVisibilityChange(componentId, visibleOrEvent, nowMs) {
    const visible = isObject(visibleOrEvent)
      ? Boolean(visibleOrEvent.visible !== undefined ? visibleOrEvent.visible : visibleOrEvent.isVisible)
      : Boolean(visibleOrEvent);
    const state = this._ensureState(componentId, {
      tierController: this.tierController,
      scheduler: this.scheduler,
      preserveInvisible: true,
      visible: true,
    });
    if (!visible) {
      return this._applyOffscreenState(state);
    }
    const now = this._now(isObject(visibleOrEvent) && visibleOrEvent.nowMs !== undefined ? visibleOrEvent.nowMs : nowMs);

    if (!visible) {
      const result = this._applyOffscreenState(state);
      if (this.onTransition) {
        this.onTransition({
          type: result.unpinned ? 'circuit-reset-offscreen' : 'offscreen',
          componentId: state.componentId,
          pinned: false,
          pinnedToL3: false,
          unpinned: result.unpinned,
          timestamp: now,
        });
      }
      return result;
    }

    if (!state.visible) this._markStateVisible(state);
    else {
      state.visible = true;
      state.tracker.setVisible(true);
    }
    if (state.pinned) state.tracker.pinnedToL3 = true;
    this._syncStateTargets(state, { allowTcCatchUp: state.pinned, unpinTierController: !state.pinned });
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
      for (const scheduler of this._resolveTargetSchedulers(state)) {
        for (const instanceId of this._resolveM28InstanceIds(state, scheduler, state.schedulerIds.get(scheduler))) {
          const orig = this._schedulerHooks.get(scheduler);
          try {
            if (orig && orig.unregisterInstance) orig.unregisterInstance.call(scheduler, instanceId);
            else scheduler.unregisterInstance(instanceId);
          } catch {}
        }
      }
    }
    if (state && options.forget === true) this._forgetState(state);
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
    state.l3FallbackCount = 0;
    state.lastTier = 1;
    this._clearAllTcSeenForState(state);
    for (const p of state.policies) {
      try { p.resetInstance(state.componentId); } catch {}
    }
    for (const tc of this._resolveTargetTCs(state)) {
      for (const handle of this._resolveM20Handles(state, null)) {
        try {
          if (tc.isPinned(handle) || (typeof tc.getState === 'function' && tc.getState(handle) !== null)) tc.detach(handle);
        } catch {}
      }
    }
    for (const scheduler of this._resolveTargetSchedulers(state)) {
      for (const instanceId of this._resolveM28InstanceIds(state, scheduler, state.schedulerIds.get(scheduler))) {
        try {
          const orig = this._schedulerHooks.get(scheduler);
          const rec = safeSchedulerGetInstance(scheduler, instanceId);
          if (rec && rec.pinnedL3) {
            if (orig && orig.unpinInstance) orig.unpinInstance.call(scheduler, instanceId);
            else scheduler.unpinInstance(instanceId);
          }
          if (rec && Array.isArray(rec.l3Timestamps)) rec.l3Timestamps.length = 0;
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
      preserveInvisible: true,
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
      if (out && typeof out.then === 'function') return out.then(decorate);
      return decorate(out);
    };

    if (!state.visible || this.isPinned(componentId) || (options.checkShouldAllowDelta !== false && !this.shouldAllowDelta(componentId))) {
      state.bypassedL3Count += 1;
      state.deniedDeltaCount += 1;
      for (const tc of this._resolveTargetTCs(state)) {
        for (const handle of this._resolveM20Handles(state, isSlotHandle(componentId) ? componentId : null)) {
          if (tc.isPinned(handle) && typeof tc.recordBlocked === 'function') tc.recordBlocked(handle);
        }
      }
      if (state.visible && state.pinned) {
        this.fallbackEventsByReason.CIRCUIT_OPEN += 1;
        this._recordOwnL3Metrics(state, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 3, false, false, true);
      }
      return runL3Callback(state.visible ? 'bypass-l3' : 'offscreen');
    }

    let out;
    try {
      out = attemptFn({ componentId: state.componentId, pinned: false, action: 'attempt', halfOpen: false });
    } catch (err) {
      const code = err && err.reasonCode !== undefined ? err.reasonCode : FALLBACK_REASON_CODES.OTHER;
      this._recordL3FallbackInternal(componentId, { reasonCode: code, reason: 'attempt-error' });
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
          });
          if (r.blocked) return Object.assign({}, value, { action: 'bypass-l3', pinned: true, pinnedL3: true });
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
    if (this.isPinned(componentId) || !this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      const info = {
        componentId: state.componentId,
        tier: 3,
        pinnedL3: this.isPinned(componentId),
        pinned: this.isPinned(componentId),
        action: this.isPinned(componentId) ? 'bypass-l3' : 'offscreen-l3',
        deltaSent: false,
        reason: change,
      };
      if (typeof handlers.onL3 === 'function') return handlers.onL3(info);
      if (this.l3Handler) return this.l3Handler(state.componentId, info.action, info.pinned);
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
    if (!this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      if (extra && typeof extra.onL3 === 'function') {
        extra.onL3({ componentId: state.componentId, ops, pinned: state.pinned, action: 'bypass-l3' });
      } else if (this.l3Handler) {
        this.l3Handler(state.componentId, 'pinned-l3', state.pinned);
      }
      if (scheduler) {
        const instanceId = resolveSchedulerInstanceId(scheduler, extra && extra.instanceId, componentId, state.componentId, state);
        if (state.pinned && instanceId !== null && instanceId !== undefined) {
          this._enforcePinOnScheduler(state, scheduler, instanceId);
        }
      }
      return false;
    }
    if (!scheduler || typeof scheduler.markLayout !== 'function') {
      throw new TypeError('markLayout: a LayoutScheduler instance is required');
    }
    this.attachToScheduler(scheduler);
    const instanceId = resolveSchedulerInstanceId(scheduler, extra && extra.instanceId, componentId, state.componentId, state) || componentId;
    return scheduler.markLayout(instanceId, ops, extra);
  }

  markStyleChange(componentId, change = {}, schedulerArg) {
    const scheduler = schedulerArg || this.scheduler;
    const state = this._ensureState(componentId, { scheduler });
    if (!this.shouldAllowDelta(componentId)) {
      state.deniedDeltaCount += 1;
      if (change && typeof change.onL3 === 'function') {
        change.onL3({ componentId: state.componentId, pinned: state.pinned, action: 'bypass-l3' });
      } else if (this.l3Handler) {
        this.l3Handler(state.componentId, 'pinned-l3', state.pinned);
      }
      if (scheduler) {
        const instanceId = resolveSchedulerInstanceId(scheduler, change && change.instanceId, componentId, state.componentId, state);
        if (state.pinned && instanceId !== null && instanceId !== undefined) {
          this._enforcePinOnScheduler(state, scheduler, instanceId);
        }
      }
      return false;
    }
    if (!scheduler || typeof scheduler.markStyleChange !== 'function') {
      throw new TypeError('markStyleChange: a LayoutScheduler instance is required');
    }
    this.attachToScheduler(scheduler);
    const instanceId = resolveSchedulerInstanceId(scheduler, change && change.instanceId, componentId, state.componentId, state) || componentId;
    return scheduler.markStyleChange(instanceId, change);
  }

  createSchedulerBridge(schedulerArg) {
    this.attachToScheduler(schedulerArg || this.scheduler);
    return this.wrapScheduler(schedulerArg);
  }

  wrapScheduler(schedulerArg) {
    const coordinator = this;
    const baseScheduler = schedulerArg || this.scheduler;
    if (!baseScheduler) throw new TypeError('createSchedulerBridge: scheduler is required');
    this.attachToScheduler(baseScheduler);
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
        if (prop === 'registerInstance') {
          return (spec) => target.registerInstance(spec);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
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
        classifyResult: typeof policy.classifyResult === 'function' ? policy.classifyResult.bind(policy) : null,
        routeUpdate: typeof policy.routeUpdate === 'function' ? policy.routeUpdate.bind(policy) : null,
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
            });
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

  createTierControllerBridge(tierControllerArg, options = {}) {
    const base = this._unwrapTierController(tierControllerArg || this.tierController);
    if (!base) throw new TypeError('createTierControllerBridge: a TierController instance is required');
    const key = options.key || base;
    const existing = this._rawToBridge.get(base);
    if (existing && !options.forceNew) return existing;

    const coordinator = this;

    const bridge = {
      get isBridge() { return true; },
      [BRIDGE_MARKER]: true,
      get raw() { return base; },
      get metrics() { return base.metrics || coordinator.metrics; },
      get clock() { return base.clock || coordinator.clock; },
      attach(handle) {
        // Mounting/attaching makes component visible again.
        const st = coordinator._ensureState(handle, { visible: true, tierController: base });
        st.handles.add(handle);
        coordinator._bindAlias(handle, st.key);
        coordinator._rememberHandleKey(st, handle);
        if (!st.visible) coordinator._markStateVisible(st);
        st.visible = true;
        st.tracker.setVisible(true);
        // Reset window after previous detach/offscreen so a fresh 6 failures can pin cleanly.
        if (st.tracker.l3FallbackCount === 0 || !st.pinned) {
          st.tracker.clearPin();
          st.pinned = false;
          st.l3FallbackCount = 0;
          st.lastTier = 1;
        }
        const res = base.attach(handle);
        coordinator._rememberHandleKey(st, handle);
        return res;
      },
      isPinned(handle) {
        const state = coordinator._components.get(coordinator._resolveKey(handle));
        if (state) {
          if (state.pinned && state.visible) {
            // Self-heal if raw TC was detached behind coordinator's back (e.g. post-hoc runtime.tierController assignment).
            if (!base.isPinned(handle) && typeof base.getState === 'function' && base.getState(handle) === null && state.lastKnownTcHandleKeys.size > 0) {
              if (coordinator.isPinned(handle) && state.pinned && state.visible) {
                // Check if handle belongs to an unmounted runtime or was genuinely detached.
                const stillMounted = coordinator._isHandleLikelyMounted(state, handle, base);
                if (!stillMounted) {
                  coordinator._reconcileOffscreenFromExternalDetach(state, handle, base);
                  return false;
                }
              }
              return false;
            }
            return true;
          }
          if (!state.visible) return false;
        }
        return base.isPinned(handle);
      },
      recordTier(handle, tier, reasonCode = 0) {
        const state = coordinator._ensureState(handle, { tierController: base, preserveInvisible: !coordinator._components.has(coordinator._resolveKey(handle)) ? false : true });
        if (!state.visible) {
          // Bridge recordTier implies active component write attempt -> mark visible (M20 already checked isPinned).
          coordinator._markStateVisible(state);
        }
        state.handles.add(handle);
        coordinator._bindAlias(handle, state.key);
        coordinator._rememberHandleKey(state, handle);

        if (tier === 3) {
          if (coordinator.isPinned(handle)) {
            state.bypassedL3Count += 1;
            state.deniedDeltaCount += 1;
            coordinator.fallbackEventsByReason.CIRCUIT_OPEN += 1;
            const b = base.recordBlocked(handle);
            if (coordinator.metrics !== base.metrics) {
              coordinator._recordOwnL3Metrics(state, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 3, false, true, true);
            }
            return b;
          }

          // EXACTLY ONE logical write to base.recordTier per non-pinned L3 event.
          const effectiveReason = reasonCode || FALLBACK_REASON_CODES.OTHER;
          const prevTier = state.lastTier || 1;
          const now = typeof base.clock === 'function' ? base.clock() : coordinator.clock();

          state.irAttemptCount += 1;
          state.l3EventsTotal += 1;
          state.lastReasonCode = toNonCircuitReasonCode(effectiveReason);
          state.lastReason = 'l3-fallback';
          const reasonKey = FALLBACK_REASON_KEYS[state.lastReasonCode] || 'OTHER';
          coordinator.fallbackEventsByReason[reasonKey] = (coordinator.fallbackEventsByReason[reasonKey] || 0) + 1;

          const trackerResult = state.tracker.recordL3Fallback(now);
          const baseResult = base.recordTier(handle, 3, effectiveReason);
          state.l3FallbackCount = state.tracker.l3FallbackCount;
          state.lastTier = 3;

          let nextPinned = Boolean(trackerResult.pinnedToL3 || baseResult.pinnedL3);
          if (nextPinned && !state.pinned) state.trips += 1;
          state.pinned = nextPinned;
          state.tracker.pinnedToL3 = nextPinned;

          // Sync scheduler pin ONLY; never re-write TC L3 events for this event.
          coordinator._syncStateTargets(state, {
            tierControllers: [],
            schedulers: coordinator._resolveTargetSchedulers(state),
            allowTcCatchUp: false,
          });

          if (coordinator.metrics !== base.metrics) {
            coordinator._recordOwnL3Metrics(state, state.lastReasonCode, prevTier, trackerResult.circuitOpened || nextPinned, true, false);
          }

          return {
            tier: 3,
            reasonCode: effectiveReason,
            pinnedL3: nextPinned,
            circuitOpened: Boolean(trackerResult.circuitOpened || baseResult.circuitOpened),
            l3EventsInWindow: trackerResult.l3EventsInWindow,
          };
        }

        if (coordinator.isPinned(handle)) {
          state.bypassedL3Count += 1;
          state.deniedDeltaCount += 1;
          return base.recordBlocked(handle);
        }
        state.lastTier = tier;
        state.irAttemptCount += 1;
        if (coordinator.metrics !== base.metrics && coordinator.metrics && coordinator.metrics.tierCounts) {
          const ownTc = coordinator.metrics.tierCounts;
          if (tier === 1 && ownTc.l1 !== undefined) ownTc.l1 += 1;
          else if (tier === 2 && ownTc.l2 !== undefined) ownTc.l2 += 1;
          if (tier === 2 && reasonCode > 0) {
            if (typeof coordinator.metrics.recordFallback === 'function') coordinator.metrics.recordFallback(reasonCode);
            const key = FALLBACK_REASON_KEYS[reasonCode];
            if (key) coordinator.fallbackEventsByReason[key] = (coordinator.fallbackEventsByReason[key] || 0) + 1;
          }
        }
        return base.recordTier(handle, tier, reasonCode);
      },
      recordBlocked(handle) {
        const state = coordinator._ensureState(handle, { tierController: base });
        state.bypassedL3Count += 1;
        state.deniedDeltaCount += 1;
        if (state.pinned) coordinator.fallbackEventsByReason.CIRCUIT_OPEN += 1;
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
          l3ReasonCounts: s ? s.l3ReasonCounts : new Array(FALLBACK_REASON_COUNT).fill(0),
          l3EventsInWindow: s ? s.l3EventsInWindow : 0,
          blockedAttempts: s ? s.blockedAttempts : 0,
        };
      },
      get pinnedCount() {
        return coordinator.l3PinnedComponentsCount;
      },
    };

    // isBridge method in comment earlier: attach helper via closure method on coordinator prototype below.
    this._bridges.add(bridge);
    this._bridgeToRaw.set(bridge, base);
    this._rawToBridge.set(base, bridge);
    void key;
    return bridge;
  }

  _isHandleLikelyMounted(state, handle, base) {
    // Check if handle belongs to an InstanceStore where the slotIndex record is still alive with matching slotId.
    if (isSlotHandle(handle) && handle.store && Array.isArray(handle.store._records)) {
      const rec = handle.store._records[handle.slotIndex];
      return Boolean(rec && rec.alive && rec.slotId === handle.slotId);
    }
    // Non-store handle or numeric handle: check TC state presence; if null and it was previously pinned with recorded events, treat detach as real.
    void base;
    void state;
    return false;
  }

  bind(options = {}) {
    if (options.policy || options.fallbackPolicy) {
      this.attachPolicy(options.policy || options.fallbackPolicy);
    }
    if (options.tierController) this.tierController = this._unwrapTierController(options.tierController);
    if (options.scheduler) this.attachToScheduler(options.scheduler);
    if (options.handle || options.instanceId || options.componentId || options.handleOrInstanceId !== undefined) {
      this.synchronizeTarget(Object.assign({}, options, {
        tierController: options.tierController || this.tierController,
        scheduler: options.scheduler || this.scheduler,
      }));
    }
    return this;
  }

  wrapTierController(tierControllerArg, options = {}) {
    return this.createTierControllerBridge(tierControllerArg, options);
  }
}

function resolveSchedulerInstanceId(scheduler, explicitId, handleOrInstanceId, componentId, state) {
  const candidates = [];
  if (explicitId !== undefined && explicitId !== null) candidates.push(explicitId);
  if (state && scheduler && state.schedulerIds instanceof Map && state.schedulerIds.get(scheduler) != null) {
    candidates.push(state.schedulerIds.get(scheduler));
  }
  if (handleOrInstanceId !== undefined && handleOrInstanceId !== null && !isSlotHandle(handleOrInstanceId) && typeof handleOrInstanceId !== 'object') {
    candidates.push(handleOrInstanceId);
  }
  if (componentId !== undefined && componentId !== null && typeof componentId !== 'object') candidates.push(componentId);

  for (const candidate of candidates) {
    if (typeof candidate !== 'string' && typeof candidate !== 'number') continue;
    if (!scheduler) return candidate;
    if (safeSchedulerGetInstance(scheduler, candidate)) return candidate;
  }
  return null;
}

export function createUnifiedCircuitCoordinator(options = {}) {
  return new UnifiedCircuitCoordinator(options);
}

export { ComponentProbeTracker, DirtyProbeLayout, createComponentProbeTracker, createDirtyProbeLayout };

export default createUnifiedCircuitCoordinator;
