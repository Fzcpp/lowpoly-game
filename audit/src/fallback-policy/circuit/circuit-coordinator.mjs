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

function isM20HandleObject(value) {
  return isSlotHandle(value);
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

function isExplicitTcHandleRef(value) {
  return isSlotHandle(value) || isPositiveInt(value);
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

function schedulerInstanceFromOpts(options) {
  if (options && options.instanceId !== undefined && options.instanceId !== null) return options.instanceId;
  return undefined;
}

function tcRawOrNull(optTc, coordinator) {
  if (optTc) return coordinator._unwrapTierController(optTc);
  if (coordinator.tierController) return coordinator._unwrapTierController(coordinator.tierController);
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
    this._aliasToKey = new Map();
    this._aliases = this._aliasToKey;
    this._keySeq = 0;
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
    const state = this._resolveState(idOrHandle);
    if (state) return state.key;
    if (idOrHandle === undefined || idOrHandle === null) return '__none__';
    if (isObject(idOrHandle)) return idOrHandle;
    return 'cid:' + typeof idOrHandle + ':' + String(idOrHandle);
  }

  _resolveState(idOrHandle) {
    if (idOrHandle === undefined || idOrHandle === null) return null;
    // 1) Direct alias map lookup (object handle ref or string/number logical ID):
    if (this._components.has(idOrHandle) && isObject(idOrHandle) === false && typeof idOrHandle === 'string' && idOrHandle.startsWith('ck:')) {
      const directSt = this._components.get(idOrHandle);
      if (directSt) return directSt.mergedInto || directSt;
    }
    let key = this._aliasToKey.get(idOrHandle);
    if (key !== undefined && this._components.has(key)) {
      const st = this._components.get(key);
      if (st.mergedInto) return st.mergedInto;
      return st;
    }
    // 2) Handle objects: look up namespaced M20 slot key (never bare numeric business IDs):
    if (isObject(idOrHandle)) {
      const st2 = idOrHandle.mergedInto;
      if (st2 && st2.aliases) return st2;
      if (isSlotHandle(idOrHandle)) {
        const slotKey = this._aliasToKey.get('m20slot:' + idOrHandle.slotId);
        if (slotKey !== undefined && this._components.has(slotKey)) {
          const st = this._components.get(slotKey);
          if (!st.mergedInto) return st;
          return st.mergedInto;
        }
        for (const candidate of this._components.values()) {
          if (candidate.handles.has(idOrHandle)) return candidate;
        }
      }
      if (idOrHandle.componentId !== undefined && idOrHandle.componentId !== null && idOrHandle.componentId !== idOrHandle) {
        const viaComp = this._resolveState(idOrHandle.componentId);
        if (viaComp) return viaComp;
      }
      if (idOrHandle.instanceId !== undefined && idOrHandle.instanceId !== null && idOrHandle.instanceId !== idOrHandle) {
        const viaInst = this._resolveState(idOrHandle.instanceId);
        if (viaInst) return viaInst;
      }
      return null;
    }
    return null;
  }

  _bindAlias(alias, key) {
    // Legacy-compatible helper: binds alias to canonical state key (resolves state by key or alias).
    if (alias === undefined || alias === null) return;
    let targetKey = typeof key === 'string' && this._components.has(key) ? key : undefined;
    if (!targetKey) {
      const st = this._resolveState(key);
      if (st) targetKey = st.key;
    }
    if (!targetKey) targetKey = typeof key === 'string' ? key : this._newCanonicalKey();
    this._aliasToKey.set(alias, targetKey);
    if (isSlotHandle(alias)) this._aliasToKey.set('m20slot:' + alias.slotId, targetKey);
    const st = this._components.get(targetKey);
    if (st) st.aliases.add(alias);
  }

  _newCanonicalKey() {
    this._keySeq += 1;
    return 'ck:' + this._keySeq;
  }

  _bindStateAlias(state, alias) {
    if (alias === undefined || alias === null) return;
    this._aliasToKey.set(alias, state.key);
    state.aliases.add(alias);
    if (isSlotHandle(alias)) {
      this._aliasToKey.set('m20slot:' + alias.slotId, state.key);
    }
  }

  _addExplicitM20Handle(state, handle) {
    if (handle === undefined || handle === null) return;
    if (isSlotHandle(handle)) {
      state.handles.add(handle);
      this._bindStateAlias(state, handle);
      this._aliasToKey.set('m20slot:' + handle.slotId, state.key);
      state.tcSlotIds.add(handle.slotId);
    } else if (isPositiveInt(handle)) {
      // Explicit numeric M20 slotId passed via bridge or opts.slotId (never business componentId).
      state.tcSlotIds.add(handle);
      this._aliasToKey.set('m20slot:' + handle, state.key);
      state.aliases.add('m20slot:' + handle);
    }
    try { this._rememberHandleKey(state, handle); } catch {}
  }

  _bindLogicalId(state, id, bindSchedulerInstance) {
    if (id === undefined || id === null || typeof id === 'object') return;
    state.explicitLogicalIds.add(id);
    const cur = state.canonicalLabel;
    const curIsAutoSlot = typeof cur === 'string' && cur.startsWith('slot:');
    if (cur === undefined || cur === null || isSlotHandle(cur) || curIsAutoSlot || (typeof cur === 'number' && state.handles.has(id) === false && state.explicitLogicalIds.size === 1)) {
      state.canonicalLabel = id;
      state.componentId = id;
    }
    this._bindStateAlias(state, id);
    if (bindSchedulerInstance !== undefined && bindSchedulerInstance !== null) {
      state.schedulerIds.set(bindSchedulerInstance.scheduler, bindSchedulerInstance.instanceId);
    }
  }

  _newComponentState(key, displayId, tracker, options) {
    return {
      key,
      componentId: displayId,
      canonicalLabel: displayId,
      aliases: new Set(),
      explicitLogicalIds: new Set(),
      explicitSlotIds: new Set(),
      tcSlotIds: new Set(),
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
      tcSeenHandles: new Map(),
      lastKnownTcHandleKeys: new Map(),
      _metricsDedup: new Map(),
      mergedInto: null,
    };
  }

  _createFreshState(options = {}, initialLabel) {
    const key = this._newCanonicalKey();
    let tracker = options.probeTracker || options.tracker || null;
    if (!tracker) {
      let layout = options.layout || null;
      if (!layout && (options.descriptor || options.template || options.slots)) {
        layout = createDirtyProbeLayout(options.template && !options.slots && !options.descriptor
          ? { template: options.template }
          : (options.descriptor || options));
      }
      tracker = createComponentProbeTracker({
        layout,
        ringSize: options.ringSize || this.ringSize,
        windowMs: this.windowMs,
        maxL3PerWindow: this.maxL3PerWindow,
      });
    }
    const label = initialLabel !== undefined ? initialLabel : (options.componentId !== undefined ? options.componentId : null);
    const state = this._newComponentState(key, label !== null ? label : key, tracker, { visible: options.visible !== false });
    state.canonicalLabel = label !== null && typeof label !== 'object' ? label : undefined;
    this._components.set(key, state);
    this._aliasToKey.set(key, key);
    state.aliases.add(key);
    return state;
  }

  _mergeStates(targetState, sourceState) {
    if (!targetState || !sourceState || targetState === sourceState) return targetState || sourceState;
    if (sourceState.mergedInto && sourceState.mergedInto !== targetState) {
      return this._mergeStates(targetState, sourceState.mergedInto);
    }

    const now = this.clock();
    // Merge ring timestamps (keep only valid events inside window) into target's fixed ring buffer:
    const mergedTimes = [];
    for (const arr of [targetState.tracker.timestamps, sourceState.tracker.timestamps]) {
      for (let i = 0; i < arr.length; i += 1) {
        const t = arr[i];
        if (typeof t === 'number' && Number.isFinite(t)) {
          const delta = now - t;
          if (delta >= 0 && delta < targetState.tracker.windowMs) mergedTimes.push(t);
        }
      }
    }
    // Deduplicate exact same timestamp+source entries conservatively only if identical and same millisecond burst?
    // Keep all occurrences (each L3 event is distinct even at identical ms), sort by timestamp ascending, keep most recent ringSize.
    mergedTimes.sort((a, b) => a - b);
    const ringSize = targetState.tracker.ringSize;
    const keep = mergedTimes.length > ringSize ? mergedTimes.slice(mergedTimes.length - ringSize) : mergedTimes;
    targetState.tracker.timestamps.fill(NaN);
    for (let i = 0; i < keep.length; i += 1) targetState.tracker.timestamps[i] = keep[i];
    targetState.tracker.ringPtr = keep.length % ringSize;
    targetState.tracker.l3FallbackCount = Math.max(targetState.tracker.l3FallbackCount, sourceState.tracker.l3FallbackCount);

    const inWindow = targetState.tracker.countInWindow(now);
    const shouldPin = Boolean(targetState.pinned || sourceState.pinned || targetState.tracker.pinnedToL3 || sourceState.tracker.pinnedToL3 || inWindow > targetState.tracker.maxL3PerWindow);
    targetState.pinned = shouldPin;
    targetState.tracker.pinnedToL3 = shouldPin;

    // Visibility: merge keeps visible if either is visible and was actively attached.
    if (sourceState.visible && !targetState.visible) {
      targetState.visible = true;
      targetState.tracker.setVisible(true);
    }

    // Merge handles and explicit slotIds:
    for (const h of sourceState.handles) this._addExplicitM20Handle(targetState, h);
    for (const sid of sourceState.tcSlotIds) {
      targetState.tcSlotIds.add(sid);
      this._aliasToKey.set('m20slot:' + sid, targetState.key);
    }

    // Merge logical IDs & choose best canonical label (prefer non-handle primitive ID):
    for (const lid of sourceState.explicitLogicalIds) {
      targetState.explicitLogicalIds.add(lid);
      targetState.aliases.add(lid);
      this._aliasToKey.set(lid, targetState.key);
    }
    const srcLabel = sourceState.canonicalLabel !== undefined ? sourceState.canonicalLabel : sourceState.componentId;
    const isAutoLabel = (v) => (typeof v === 'string' && (v.startsWith('slot:') || v.startsWith('ck:'))) || v === undefined || v === null || isSlotHandle(v);
    if (isAutoLabel(targetState.canonicalLabel) && (typeof srcLabel === 'string' || typeof srcLabel === 'number')) {
      targetState.canonicalLabel = srcLabel;
      targetState.componentId = srcLabel;
    }
    // Prefer explicit business logical IDs from either side over auto labels or pure slot numbers:
    for (const lid of targetState.explicitLogicalIds) {
      if (typeof lid === 'string' && !lid.startsWith('ck:') && !lid.startsWith('m20slot:')) {
        targetState.canonicalLabel = lid;
        targetState.componentId = lid;
        break;
      }
    }
    if (typeof targetState.canonicalLabel !== 'string') {
      for (const lid of targetState.explicitLogicalIds) {
        if (typeof lid === 'number') { targetState.canonicalLabel = lid; targetState.componentId = lid; break; }
      }
    }

    if (targetState.canonicalLabel !== undefined && targetState.canonicalLabel !== null && typeof targetState.canonicalLabel !== 'object') {
      this._aliasToKey.set(targetState.canonicalLabel, targetState.key);
      targetState.explicitLogicalIds.add(targetState.canonicalLabel);
    }
    if (typeof targetState.canonicalLabel === 'string' || typeof targetState.canonicalLabel === 'number') {
      this._aliasToKey.set(targetState.canonicalLabel, targetState.key);
    }
    for (const a of sourceState.aliases) {
      this._bindStateAlias(targetState, a);
    }
    if (sourceState.key !== undefined) {
      this._aliasToKey.set(sourceState.key, targetState.key);
      targetState.aliases.add(sourceState.key);
    }

    // Merge scheduler bindings (fill missing mappings, don't overwrite explicit target mappings unless target null):
    for (const [sched, instId] of sourceState.schedulerIds.entries()) {
      targetState.schedulers.add(sched);
      const cur = targetState.schedulerIds.get(sched);
      if ((cur === null || cur === undefined) && instId !== null && instId !== undefined) {
        targetState.schedulerIds.set(sched, instId);
        this._bindStateAlias(targetState, instId);
      } else if (instId !== null && instId !== undefined) {
        // Bind source instanceId alias to merged state as well.
        this._bindStateAlias(targetState, instId);
      }
    }

    for (const tc of sourceState.tierControllers) targetState.tierControllers.add(tc);
    for (const pol of sourceState.policies) targetState.policies.add(pol);

    targetState.l3EventsTotal += sourceState.l3EventsTotal;
    targetState.bypassedL3Count += sourceState.bypassedL3Count;
    targetState.irAttemptCount += sourceState.irAttemptCount;
    targetState.deniedDeltaCount += sourceState.deniedDeltaCount;
    targetState.unpins += sourceState.unpins;
    targetState.trips += sourceState.trips;
    targetState.l3FallbackCount = targetState.tracker.l3FallbackCount;
    if (sourceState.lastUpdateAt !== undefined) targetState.lastReasonCode = sourceState.lastReasonCode || targetState.lastReasonCode;

    for (const tc of this._resolveTargetTCs(targetState)) {
      for (const h of targetState.handles) {
        this._rememberHandleKey(targetState, h);
      }
      void tc;
    }

    // Remove orphan entry from _components so canonical _components has strictly 1 entry per physical state.
    sourceState.mergedInto = targetState;
    this._components.delete(sourceState.key);

    if (targetState.pinned && targetState.visible) {
      this._syncStateTargets(targetState, { allowTcCatchUp: true });
    }
    return targetState;
  }

  registerComponent(componentId, options = {}) {
    if (!isObject(options)) throw new TypeError('registerComponent: options must be an object');
    const explicitHandle = options.handle || (isSlotHandle(componentId) ? componentId : null);
    const explicitSlotId = options.slotId !== undefined ? options.slotId : null;

    const foundStates = [];
    const addFound = (st) => { if (st && !foundStates.includes(st)) foundStates.push(st); };
    addFound(this._resolveState(explicitHandle));
    addFound(this._resolveState(componentId));
    addFound(this._resolveState(options.componentId));
    addFound(this._resolveState(options.instanceId));
    addFound(this._resolveState(options.id));
    if (explicitSlotId !== null) addFound(this._resolveState('m20slot:' + explicitSlotId));

    // Implicit scheduler instance binding on existing states:
    const scheduler = options.scheduler || this.scheduler;
    const instIdForLookup = options.instanceId !== undefined
      ? options.instanceId
      : (!explicitHandle && componentId !== null && componentId !== undefined && typeof componentId !== 'object' ? componentId : null);
    if (scheduler && instIdForLookup !== null) {
      for (const cand of Array.from(this._components.values())) {
        if (cand.mergedInto) continue;
        if (cand.schedulerIds.get(scheduler) === instIdForLookup) addFound(cand);
      }
    }

    const explicitLogicalList = [];
    if (componentId !== undefined && componentId !== null && !isObject(componentId)) explicitLogicalList.push(componentId);
    for (const k of ['componentId', 'instanceId']) {
      const v = options[k];
      if (v !== undefined && v !== null && !isObject(v)) explicitLogicalList.push(v);
    }
    const primaryLogical = options.componentId !== undefined && options.componentId !== null
      ? options.componentId
      : (options.instanceId !== undefined && options.instanceId !== null ? options.instanceId : (typeof componentId !== 'object' ? componentId : undefined));

    // Explicit (logicalId, handle) binding must SPLIT handle out of a state belonging to conflicting explicit logical IDs.
    if (explicitHandle && primaryLogical !== undefined && primaryLogical !== null) {
      const handleOwner = this._resolveState(explicitHandle);
      if (handleOwner && handleOwner.handles.has(explicitHandle)) {
        const conflictIds = Array.from(handleOwner.explicitLogicalIds).filter((lid) => !explicitLogicalList.includes(lid) && lid !== schedulerInstanceFromOpts(options));
        if (handleOwner.explicitLogicalIds.size > 0 && conflictIds.length > 0) {
          this._detachHandleFromState(handleOwner, explicitHandle);
          // Remove handleOwner from foundStates if it was only there via explicitHandle and still belongs to other component(s):
          const idx = foundStates.indexOf(handleOwner);
          if (idx !== -1 && !handleOwner.explicitLogicalIds.some((lid) => explicitLogicalList.includes(lid))) {
            // If handleOwner also had no logical IDs it is now empty (if no handles left, drop it);
            // foundStates resolution below re-resolves by logical id cleanly.
          }
        }
      }
      // Re-collect candidates cleanly from logical IDs (handle now points to its rightful owner or is detached):
      foundStates.length = 0;
      addFound(this._resolveState(primaryLogical));
      addFound(this._resolveState(componentId));
      addFound(this._resolveState(options.instanceId));
      addFound(this._resolveState(explicitHandle)); // after detach above this is undefined unless it belonged to a matching state
      if (explicitSlotId !== null) addFound(this._resolveState('m20slot:' + explicitSlotId));
      if (scheduler && instIdForLookup !== null) {
        for (const cand of Array.from(this._components.values())) {
          if (cand.mergedInto) continue;
          if (cand.schedulerIds.get(scheduler) === instIdForLookup && !foundStates.includes(cand)) foundStates.push(cand);
        }
      }
    }

    let state = null;
    for (const cand of foundStates) {
      if (!state) state = cand;
      else {
        // Never merge two states that hold different non-empty explicit business logical IDs unless they are explicitly identical:
        if (state !== cand && this._statesHaveConflictingLogicalIds(state, cand, explicitLogicalList)) {
          continue;
        }
        state = this._mergeStates(state, cand);
      }
    }


    const becomingVisible = options.preserveInvisible !== true && options.visible !== false;
    if (!state) {
      const initialLabel = (typeof componentId === 'string' || typeof componentId === 'number') && !(isSlotHandle(componentId))
        ? componentId
        : (options.componentId !== undefined && options.componentId !== null && typeof options.componentId !== 'object' ? options.componentId : (options.instanceId !== undefined && typeof options.instanceId !== 'object' ? options.instanceId : undefined));
      state = this._createFreshState(options, initialLabel);
    } else {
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

    // Bind all identifiers to this single canonical state:
    if (componentId !== undefined && componentId !== null) {
      if (!isObject(componentId)) this._bindLogicalId(state, componentId, null);
      else this._bindStateAlias(state, componentId);
    }
    for (const key of ['componentId', 'instanceId', 'id']) {
      const val = options[key];
      if (val !== undefined && val !== null && typeof val !== 'object') this._bindLogicalId(state, val, null);
      else if (val !== undefined && val !== null) this._bindStateAlias(state, val);
    }
    if (explicitHandle) this._addExplicitM20Handle(state, explicitHandle);
    if (explicitSlotId !== null && explicitSlotId !== undefined) this._addExplicitM20Handle(state, explicitSlotId);

    const tcRaw = options.tierController ? this._unwrapTierController(options.tierController) : (this.tierController || null);
    if (tcRaw) state.tierControllers.add(tcRaw);

    if (scheduler) {
      this.attachToScheduler(scheduler);
      const sid = options.instanceId !== undefined
        ? options.instanceId
        : (instIdForLookup !== null ? instIdForLookup : (state.schedulerIds.get(scheduler) !== undefined ? state.schedulerIds.get(scheduler) : null));
      this._bindSchedulerInstance(state, scheduler, sid);
    }

    const policy = options.policy || options.fallbackPolicy || this.policy;
    if (policy) state.policies.add(policy);

    if (state.pinned && state.visible) {
      this._syncStateTargets(state, { allowTcCatchUp: true, allowUnpinTc: false });
    }

    if (this.onTransition) {
      this.onTransition({ type: 'register', componentId: state.componentId, pinned: state.pinned, visible: state.visible });
    }
    return this.getComponentState(state.key);
  }

  _statesHaveConflictingLogicalIds(a, b, allowedIds = []) {
    const idsA = Array.from(a.explicitLogicalIds);
    const idsB = Array.from(b.explicitLogicalIds);
    if (idsA.length === 0 || idsB.length === 0) return false;
    const shared = idsA.some((id) => idsB.includes(id) || allowedIds.includes(id)) ||
      idsB.some((id) => allowedIds.includes(id));
    return !shared;
  }

  _detachHandleFromState(sourceState, handle) {
    if (!sourceState || handle === undefined || handle === null) return;
    sourceState.handles.delete(handle);
    // Remove slotId only if no remaining handle has the same slotId:
    const remainingSlotIds = new Set();
    for (const h of sourceState.handles) if (isSlotHandle(h)) remainingSlotIds.add(h.slotId);
    const removedSlotId = isSlotHandle(handle) ? handle.slotId : (isPositiveInt(handle) ? handle : null);
    if (removedSlotId !== null && !remainingSlotIds.has(removedSlotId)) {
      sourceState.tcSlotIds.delete(removedSlotId);
      // Remove TC key mapping for that slot from this sourceState (rebind to remaining state if tracked elsewhere below):
      if (this._aliasToKey.get('m20slot:' + removedSlotId) === sourceState.key) {
        this._aliasToKey.delete('m20slot:' + removedSlotId);
      }
    }
    if (this._aliasToKey.get(handle) === sourceState.key) {
      this._aliasToKey.delete(handle);
      // Also delete object-keyed alias that maps to source:
      for (const [k, v] of this._aliasToKey.entries()) {
        if (v === sourceState.key && isObject(k) && k === handle) this._aliasToKey.delete(k);
      }
    }
    sourceState.aliases.delete(handle);
    sourceState.tcSeenHandles.delete(handle);
  }

  _statesWithRecentL3InWindow(tcRaw, windowMs, excludeStates = []) {
    const out = [];
    const now = this.clock();
    for (const cand of Array.from(this._components.values())) {
      if (cand.mergedInto || excludeStates.includes(cand)) continue;
      if (!cand.visible) continue;
      const candTcs = Array.from(cand.tierControllers).map((t) => this._unwrapTierController(t));
      if (tcRaw && candTcs.length > 0 && !candTcs.includes(tcRaw)) continue;
      let winCount = 0;
      try { winCount = cand.tracker.countInWindow(now); } catch { winCount = 0; }
      if (winCount > 0) out.push({ state: cand, winCount });
    }
    return out;
  }

  // Activity-correlated pairing: merge a handle-only state with a unique handleless logical state ONLY when BOTH
  // have recorded real L3 fallbacks inside the same sliding 1s window on the same TierController. An idle mounted
  // component with 0 L3 events NEVER merges into an unrelated handleless state (fixes cross-component over-adoption).
  _convergeActiveCounterpartOnL3(handleState, explicitHandle, tcRaw) {
    if (!handleState || handleState.mergedInto) return handleState;
    if (!isSlotHandle(explicitHandle)) return handleState;
    // Handle must not already be bound to explicit logical IDs via synchronizeTarget/registerComponent:
    if (handleState.explicitLogicalIds.size > 0) return handleState;
    if (handleState.handles.size > 1) return handleState;

    const activeHandleless = this._statesWithRecentL3InWindow(tcRaw, this.windowMs, [handleState])
      .map((x) => x.state)
      .filter((st) => st.handles.size === 0 && st.tcSlotIds.size === 0 && st.explicitLogicalIds.size > 0);
    if (activeHandleless.length !== 1) return handleState;

    const target = activeHandleless[0];
    return this._mergeStates(target, handleState);
  }

  _ensureTcWindowAlignedWithTracker(state) {
    // Align TC L3 window count up to coordinator tracker window count for each bound handle (never above pin point):
    const tcs = this._resolveTargetTCs(state);
    if (tcs.length === 0) return;
    const handles = this._resolveM20Handles(state, null);
    if (handles.length === 0) return;
    const now = this.clock();
    const targetCount = Math.max(0, state.tracker.countInWindow(now) - 1);
    if (targetCount === 0) return;
    const reason = toNonCircuitReasonCode(state.lastReasonCode);
    for (const tc of tcs) {
      for (const h of handles) {
        if (tc.isPinned(h)) continue;
        let tcCount = 0;
        try {
          const st = typeof tc.getState === 'function' ? tc.getState(h) : null;
          if (st && Number.isFinite(st.l3EventsInWindow)) tcCount = st.l3EventsInWindow;
        } catch {}
        let guard = 0;
        while (tcCount < targetCount && !tc.isPinned(h) && guard < 6) {
          tc.recordTier(h, 3, reason);
          guard += 1;
          try {
            const st2 = typeof tc.getState === 'function' ? tc.getState(h) : null;
            tcCount = st2 ? st2.l3EventsInWindow : (tcCount + 1);
          } catch { tcCount += 1; }
        }
      }
    }
  }

  _findUniqueHandlelessForHandle() { return null; }

  _rememberHandleKey(state, handle) {
    // Uses plain Map (never WeakMap) so both handle objects and primitive slotIds are safe; bookkeeping never throws.
    if (handle === undefined || handle === null) return;
    if (!isSlotHandle(handle) && !isPositiveInt(handle)) return;
    const k = isSlotHandle(handle) ? `h:${handle.slotId}` : `id:${handle}`;
    if (!(state.tcSeenHandles instanceof Map)) state.tcSeenHandles = new Map();
    state.tcSeenHandles.set(handle, k);
    state.lastKnownTcHandleKeys.set(k, handle);
  }

  _ensureState(idOrHandle, options = {}) {
    if (typeof idOrHandle === 'string' && idOrHandle.startsWith('ck:') && this._components.has(idOrHandle)) {
      const direct = this._components.get(idOrHandle);
      if (direct) return direct.mergedInto || direct;
    }
    if (idOrHandle === undefined || idOrHandle === null) {
      throw new TypeError('UnifiedCircuitCoordinator: componentId must not be null or undefined');
    }
    let state = this._resolveState(idOrHandle);
    const explicitHandleOpt = options.handle || (options.explicitSlotId !== undefined && options.explicitSlotId !== null ? options.explicitSlotId : null);
    const handleObj = isSlotHandle(idOrHandle) ? idOrHandle : (isSlotHandle(options.handle) ? options.handle : null);
    const explicitSlotNum = isPositiveInt(options.explicitSlotId) ? options.explicitSlotId : null;

    if (!state) {
      this.registerComponent(idOrHandle, {
        handle: handleObj || options.handle,
        slotId: explicitSlotNum !== null ? explicitSlotNum : (options.slotId !== undefined ? options.slotId : undefined),
        instanceId: options.instanceId,
        componentId: options.componentId,
        id: options.id,
        tierController: options.tierController,
        scheduler: options.scheduler,
        layout: options.layout,
        template: options.template,
        slots: options.slots,
        visible: options.visible !== undefined ? options.visible : true,
        preserveInvisible: options.preserveInvisible,
        autoAdoptHandleless: options.autoAdoptHandleless,
      });
      state = this._resolveState(idOrHandle) || this._resolveState(handleObj) || (explicitSlotNum !== null ? this._resolveState('m20slot:' + explicitSlotNum) : null);
      if (!state && options.instanceId !== undefined) state = this._resolveState(options.instanceId);
      if (!state && options.componentId !== undefined) state = this._resolveState(options.componentId);
    } else {
      if (options.visible !== undefined) {
        if (options.visible === true && !state.visible) this._markStateVisible(state);
        else if (options.visible === false && state.visible) this._applyOffscreenState(state);
      }
      if (handleObj) this._addExplicitM20Handle(state, handleObj);
      if (explicitSlotNum !== null) this._addExplicitM20Handle(state, explicitSlotNum);
      if (isPositiveInt(explicitHandleOpt) && !isSlotHandle(explicitHandleOpt)) {
        // Explicit numeric handle passed via bridge path:
        this._addExplicitM20Handle(state, explicitHandleOpt);
      }
      // Only bind primitive alias when options allow (avoid binding business numeric componentId to a numeric TC slotId namespace):
      if (isObject(idOrHandle) || options.bindPrimitiveAlias !== false) {
        this._bindStateAlias(state, idOrHandle);
      }
      if (options.tierController) state.tierControllers.add(this._unwrapTierController(options.tierController));
      if (options.scheduler) {
        this.attachToScheduler(options.scheduler);
        this._bindSchedulerInstance(state, options.scheduler, options.instanceId);
      }
      if (options.instanceId !== undefined && options.instanceId !== null && typeof options.instanceId !== 'object') {
        this._bindLogicalId(state, options.instanceId, null);
      }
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
      this._bindStateAlias(state, instanceId);
      if (!state.explicitLogicalIds.has(instanceId)) state.explicitLogicalIds.add(instanceId);
      // Prefer a primitive logical label over auto-generated key/slotId labels:
      if (state.canonicalLabel === undefined || state.canonicalLabel === null || isSlotHandle(state.canonicalLabel)) {
        state.canonicalLabel = instanceId;
        state.componentId = instanceId;
      }
    } else if (!state.schedulerIds.has(scheduler)) {
      state.schedulerIds.set(scheduler, null);
    }
    const instId = state.schedulerIds.get(scheduler);
    if (instId !== null && instId !== undefined) {
      const rec = safeSchedulerGetInstance(scheduler, instId);
      if (rec) {
        // Auto-bind M20 handle or slotId if scheduler record exposes it (future-proof / custom descriptors):
        const recHandle = rec.handle || rec.m20Handle || (isSlotHandle(rec.instance) ? rec.instance : null);
        if (recHandle) this._addExplicitM20Handle(state, recHandle);
        else if (isPositiveInt(rec.slotId) && rec.m20SlotId === true) this._addExplicitM20Handle(state, rec.slotId);

        if (state.pinned && state.visible) {
          this._applyPinToSchedulerRecord(state, scheduler, instId, rec);
        }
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
        coordinator._recordL3FallbackInternal(state.key, {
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
    if (!scheduler || instanceId === undefined || instanceId === null) return null;
    for (const candidate of this._components.values()) {
      if (candidate.mergedInto || !candidate.schedulers.has(scheduler)) continue;
      if (candidate.schedulerIds.get(scheduler) === instanceId) return candidate;
    }
    const byAlias = this._resolveState(instanceId);
    if (byAlias && byAlias.schedulers.has(scheduler)) {
      const mapped = byAlias.schedulerIds.get(scheduler);
      if (mapped === undefined || mapped === null || mapped === instanceId) return byAlias;
    }
    return null;
  }

  _findSchedulerStateForRecord(scheduler, record) {
    if (!record) return null;
    const instId = record.instanceId;
    const state = this._findSchedulerState(scheduler, instId);
    if (state) {
      const recNow = safeSchedulerGetInstance(scheduler, instId);
      if (recNow !== record && recNow !== null) return null;
      return state;
    }
    // Bind lazily when scheduler was attached to coordinator directly and caller drives it with raw ids.
    return this._ensureState(instId, { scheduler, instanceId: instId });
  }

  _onSchedulerInstanceRegistered(scheduler, rec, spec) {
    if (!rec) return;
    const instanceId = rec.instanceId;
    let state = this._findSchedulerState(scheduler, instanceId) || this._resolveState(instanceId);

    if (!state) {
      if (scheduler !== this.scheduler) return;
      state = this._ensureState(instanceId, { scheduler, instanceId });
    }
    state.schedulers.add(scheduler);
    state.schedulerIds.set(scheduler, instanceId);
    this._bindStateAlias(state, instanceId);
    state.explicitLogicalIds.add(instanceId);
    if (state.canonicalLabel === undefined || isSlotHandle(state.canonicalLabel)) {
      state.canonicalLabel = instanceId;
      state.componentId = instanceId;
    }

    const recHandle = rec.handle || rec.m20Handle || null;
    if (recHandle) this._addExplicitM20Handle(state, recHandle);

    if (state.visible && state.pinned) {
      this._applyPinToSchedulerRecord(state, scheduler, instanceId, rec);
    } else if (!state.visible) {
      state.visible = true;
      state.tracker.setVisible(true);
      state.pinned = false;
      state.tracker.clearPin();
    }
    void spec;
  }

  _onSchedulerInstanceUnregistered(scheduler, instanceId) {
    const state = this._findSchedulerState(scheduler, instanceId);
    if (state && state.schedulerIds.get(scheduler) === instanceId) {
      state.schedulerIds.set(scheduler, null);
    }
    // Do not mark state invisible automatically on scheduler unregister alone — reviewer sequence does
    // coord.onVisibilityChange(false) + unregisterInstance, or allowReplace (which never calls unregister).
    // Keeping state binding lets a subsequent scheduler.registerInstance(sameId) restore cleanly.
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
      this._bindStateAlias(state, instId);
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

  _resolveM20Handles(state, explicitTcHandle) {
    // Namespace isolation + slot identity dedup:
    // Only explicit handle objects, explicit bridge TC slotIds (state.tcSlotIds), or bridge-explicit handle arg are returned.
    // Two representations of the same slotId (e.g. handle {slotId:1} and numeric slotId 1) map to ONE entry.
    const bySlot = new Map();
    const pushRef = (ref) => {
      if (isSlotHandle(ref)) {
        if (!bySlot.has(ref.slotId)) bySlot.set(ref.slotId, ref);
      } else if (isPositiveInt(ref)) {
        if (!bySlot.has(ref)) bySlot.set(ref, ref);
      }
    };
    // Prefer handle objects first so TC calls receive canonical handle objects when known:
    for (const h of state.handles) if (isSlotHandle(h)) pushRef(h);
    for (const sid of state.tcSlotIds) pushRef(sid);
    if (isSlotHandle(explicitTcHandle) || isPositiveInt(explicitTcHandle)) {
      const k = isSlotHandle(explicitTcHandle) ? explicitTcHandle.slotId : explicitTcHandle;
      if (!bySlot.has(k)) pushRef(explicitTcHandle);
    }
    return Array.from(bySlot.values());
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
    if (handle === undefined || handle === null) return;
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
    if (!isSlotHandle(handle) && !isPositiveInt(handle)) return false;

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

      const handles = this._resolveM20Handles(state, opts.handle || (opts.explicitSlotId !== undefined ? opts.explicitSlotId : null));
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
          if (!(isSlotHandle(handle) || isPositiveInt(handle))) continue;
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

  _unclaimedSchedulerInstanceIds(scheduler) {
    const out = [];
    if (!scheduler || !scheduler.records || typeof scheduler.records.forEach !== 'function') return out;
    const claimed = new Set();
    for (const st of this._components.values()) {
      if (st.mergedInto || !st.schedulers.has(scheduler)) continue;
      // A state that explicitly has a handle claims its scheduler instance; handleless states don't claim it away from a handle binding:
      if (st.handles.size > 0 || st.tcSlotIds.size > 0) {
        const sid = st.schedulerIds.get(scheduler);
        if (sid !== undefined && sid !== null) claimed.add(sid);
      } else if (st.explicitLogicalIds.size > 0) {
        const sid = st.schedulerIds.get(scheduler);
        if (sid !== undefined && sid !== null) claimed.add(sid);
      }
    }
    scheduler.records.forEach((_rec, id) => {
      if (!claimed.has(id)) out.push(id);
    });
    return out;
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
    const rawTc = tcGiven ? this._unwrapTierController(opts.tierController) : (this.tierController || null);
    const scheduler = opts.scheduler || this.scheduler || null;

    // Extract explicit identifiers (business logical IDs vs M20 handles kept distinct):
    const m20Handle = opts.handle || (isSlotHandle(opts.handleOrInstanceId) ? opts.handleOrInstanceId : null);
    const explicitSlotId = isPositiveInt(opts.slotId) ? opts.slotId : null;

    // Logical id resolution per mission contract:
    let logicalId = opts.componentId !== undefined && opts.componentId !== null ? opts.componentId : undefined;
    if (logicalId === undefined && opts.instanceId !== undefined && opts.instanceId !== null) logicalId = opts.instanceId;
    if (logicalId === undefined && opts.handleOrInstanceId !== undefined && opts.handleOrInstanceId !== null && !isObject(opts.handleOrInstanceId)) {
      logicalId = opts.handleOrInstanceId; // handleOrInstanceId as string/number IS a logical instanceId/componentId!
    }
    if (logicalId !== undefined && isObject(logicalId)) logicalId = undefined;


    const explicitLogicalIdGiven = logicalId !== undefined && logicalId !== null;
    const allowedLogicalIds = [];
    if (logicalId !== undefined && logicalId !== null) allowedLogicalIds.push(logicalId);
    if (opts.instanceId !== undefined && opts.instanceId !== null && !isObject(opts.instanceId)) allowedLogicalIds.push(opts.instanceId);
    if (opts.handleOrInstanceId !== undefined && opts.handleOrInstanceId !== null && !isObject(opts.handleOrInstanceId)) allowedLogicalIds.push(opts.handleOrInstanceId);

    // Scheduler instance id:
    let schedulerInstanceId = opts.instanceId !== undefined && opts.instanceId !== null
      ? opts.instanceId
      : (opts.componentId !== undefined && opts.componentId !== null ? opts.componentId : undefined);
    if (schedulerInstanceId !== undefined && typeof schedulerInstanceId === 'object') schedulerInstanceId = undefined;
    if (schedulerInstanceId === undefined && opts.handleOrInstanceId !== undefined && !isObject(opts.handleOrInstanceId) && opts.handleOrInstanceId !== null) {
      schedulerInstanceId = opts.handleOrInstanceId;
    }
    if (!m20Handle && schedulerInstanceId !== undefined && scheduler) {
      const recForId = safeSchedulerGetInstance(scheduler, schedulerInstanceId);
      if (recForId && isSlotHandle(recForId.handle)) {
        // Explicit record.handle link present on scheduler record -> treat as explicit m20Handle binding:
        opts.handle = recForId.handle;
        return this.synchronizeTarget(opts);
      }
    }
    const explicitSchedulerInCall = opts.scheduler !== undefined && opts.scheduler !== null;
    if (schedulerInstanceId === undefined && scheduler && m20Handle && !explicitLogicalIdGiven) {
      // 1) Direct record.handle / explicit M20 slotId annotation on scheduler record if present:
      if (scheduler.records && typeof scheduler.records.forEach === 'function') {
        scheduler.records.forEach((rec, id) => {
          if (schedulerInstanceId === undefined && rec && (rec.handle === m20Handle || (isPositiveInt(rec.slotId) && rec.slotId === m20Handle.slotId && rec.slotIdFromM20 === true))) {
            schedulerInstanceId = id;
          }
        });
      }
      // 2) Unique unclaimed scheduler instanceId fallback (M28 record has no M20 handle field per scheduler.mjs:811-887):
      //    When scheduler has exactly one instance not yet bound to another handle's state, link this handle to it.
      if (schedulerInstanceId === undefined && explicitSchedulerInCall) {
        const unclaimed = this._unclaimedSchedulerInstanceIds(scheduler);
        if (unclaimed.length === 1) schedulerInstanceId = unclaimed[0];
      }
    }

    // Collect all candidate states already known for any of these identifiers:
    const candidates = [];
    const pushCand = (st) => {
      if (st && st.mergedInto) st = st.mergedInto;
      if (st && !candidates.includes(st)) candidates.push(st);
    };
    if (m20Handle) pushCand(this._resolveState(m20Handle));
    if (logicalId !== undefined) pushCand(this._resolveState(logicalId));
    if (schedulerInstanceId !== undefined) pushCand(this._resolveState(schedulerInstanceId));
    if (explicitSlotId !== null) pushCand(this._resolveState('m20slot:' + explicitSlotId));
    if (scheduler && schedulerInstanceId !== undefined) {
      for (const cand of Array.from(this._components.values())) {
        if (cand.mergedInto || !cand.schedulers.has(scheduler)) continue;
        if (cand.schedulerIds.get(scheduler) === schedulerInstanceId) pushCand(cand);
      }
    }

    // Symmetric association when caller gave M20 handle (or state) without explicit scheduler instanceId and scheduler is provided:
    // If handle's current candidate has no scheduler instance mapping yet and scheduler has EXACTLY ONE eligible handleless
    // state bound to it (registered on scheduler, not tied to another handle), merge them into one canonical state.
    if ((m20Handle || (candidates[0] && candidates[0].handles.size > 0 && !candidates.some((c) => c.explicitLogicalIds.size > 0))) && scheduler && schedulerInstanceId === undefined) {
      const currentHasSchedInst = candidates.some((c) => c.schedulers.has(scheduler) && c.schedulerIds.get(scheduler) !== null && c.schedulerIds.get(scheduler) !== undefined)
        || (m20Handle && (() => { const st = this._resolveState(m20Handle); return st && st.schedulerIds.get(scheduler) != null; })());
      if (!currentHasSchedInst) {
        const handlelessOnSched = [];
        for (const cand of Array.from(this._components.values())) {
          if (cand.mergedInto || candidates.includes(cand)) continue;
          if (cand.handles.size > 0 || cand.tcSlotIds.size > 0) continue;
          if (!cand.schedulers.has(scheduler)) continue;
          const sid = cand.schedulerIds.get(scheduler);
          if (sid === null || sid === undefined || !safeSchedulerGetInstance(scheduler, sid)) continue;
          // Must not have explicit M20 handle binding on another TC object (candidate handleless check covers this).
          // If state is tied to rawTc and cand is tied to a different non-overlapping TC, don't cross-bind:
          if (rawTc && cand.tierControllers.size > 0) {
            const candTcs = Array.from(cand.tierControllers).map((t) => this._unwrapTierController(t));
            if (!candTcs.includes(rawTc)) continue;
          }
          handlelessOnSched.push(cand);
        }
        if (handlelessOnSched.length === 1) pushCand(handlelessOnSched[0]);
      }
    }

    // Note: literal synchronizeTarget('id') without handle does NOT passively grab mounted handles from other states.
    // M20 handle binding happens via explicit handle / handleOrInstanceId handle, or activity-correlated pairing on real L3 events.

    // Explicit handle + logicalId binding takes priority over prior passive association:
    // Detach m20Handle from any state that carries conflicting explicit business logical IDs.
    if (m20Handle && explicitLogicalIdGiven) {
      const handleOwner = this._resolveState(m20Handle);
      if (handleOwner && handleOwner.handles.has(m20Handle)) {
        const conflictIds = Array.from(handleOwner.explicitLogicalIds).filter((lid) => !allowedLogicalIds.includes(lid));
        if (handleOwner.explicitLogicalIds.size > 0 && conflictIds.length > 0) {
          this._detachHandleFromState(handleOwner, m20Handle);
          // Remove stale scheduler binding from handleOwner ONLY if it pointed to the allowed schedulerInstanceId? No:
          // handleOwner's schedulerIds belong to its own logical component ('compB'), keep them on handleOwner.
          // Rebuild candidates from logicalId side (and fresh handle-only state if none):
          candidates.length = 0;
          pushCand(this._resolveState(logicalId));
          if (opts.instanceId !== undefined) pushCand(this._resolveState(opts.instanceId));
          if (scheduler && schedulerInstanceId !== undefined) {
            for (const cand of Array.from(this._components.values())) {
              if (cand.mergedInto || !cand.schedulers.has(scheduler)) continue;
              if (cand.schedulerIds.get(scheduler) === schedulerInstanceId) pushCand(cand);
            }
          }
        }
      }
    }

    let state = null;
    for (const cand of candidates) {
      if (!state) state = cand;
      else {
        if (m20Handle && explicitLogicalIdGiven && this._statesHaveConflictingLogicalIds(state, cand, allowedLogicalIds)) {
          continue; // never merge two states that belong to different explicit business logical IDs
        }
        state = this._mergeStates(state, cand);
      }
    }



    if (!state) {
      const label = logicalId !== undefined ? logicalId : (schedulerInstanceId !== undefined ? schedulerInstanceId : (m20Handle ? m20Handle.slotId : (explicitSlotId || this._newCanonicalKey())));
      state = this._createFreshState({
        layout: opts.layout,
        template: opts.template,
        slots: opts.slots,
      }, typeof label !== 'object' ? label : undefined);
    }

    // Bind all explicit identifiers onto the single canonical state:
    if (logicalId !== undefined) {
      this._bindLogicalId(state, logicalId, null);
      state.canonicalLabel = logicalId;
      state.componentId = logicalId;
    }
    if (opts.instanceId !== undefined && opts.instanceId !== null && typeof opts.instanceId !== 'object') {
      this._bindLogicalId(state, opts.instanceId, null);
      if (opts.componentId === undefined || opts.componentId === null) {
        // keep logicalId as canonical label when provided, else instanceId
      }
    }
    if (schedulerInstanceId !== undefined && typeof schedulerInstanceId !== 'object') {
      state.explicitLogicalIds.add(schedulerInstanceId);
      this._bindStateAlias(state, schedulerInstanceId);
      const curL = state.canonicalLabel;
      if (curL === undefined || curL === null || isSlotHandle(curL) || (typeof curL === 'string' && (curL.startsWith('slot:') || curL.startsWith('ck:')))) {
        state.canonicalLabel = schedulerInstanceId;
        state.componentId = schedulerInstanceId;
      }
    }
    if (m20Handle) this._addExplicitM20Handle(state, m20Handle);
    if (explicitSlotId !== null) this._addExplicitM20Handle(state, explicitSlotId);

    if (opts.visible !== undefined && opts.visible !== state.visible) {
      if (opts.visible === true) this._markStateVisible(state);
      else this._applyOffscreenState(state);
    } else if (!state.visible && (m20Handle || opts.reactivate !== false)) {
      // Explicit synchronizeTarget is an attach action for the component unless caller opted out:
      if (opts.preserveInvisible !== true) this._markStateVisible(state);
    }

    if (rawTc) state.tierControllers.add(rawTc);
    if (scheduler) {
      this.attachToScheduler(scheduler);
      state.schedulers.add(scheduler);
      let resolvedInstId = schedulerInstanceId;
      if (resolvedInstId === undefined && explicitLogicalIdGiven) resolvedInstId = logicalId;
      if (resolvedInstId === undefined && state.schedulerIds.get(scheduler) !== undefined && state.schedulerIds.get(scheduler) !== null) {
        resolvedInstId = state.schedulerIds.get(scheduler);
      }
      if (resolvedInstId === undefined && logicalId !== undefined) resolvedInstId = logicalId;
      this._bindSchedulerInstance(state, scheduler, resolvedInstId !== undefined ? resolvedInstId : null);
    }

    const policy = opts.policy || opts.fallbackPolicy;
    if (policy) state.policies.add(policy);

    if (rawTc && (m20Handle || state.handles.size > 0 || state.tcSlotIds.size > 0) && !state.pinned && opts.adoptTargetPin === true && m20Handle && rawTc.isPinned(m20Handle)) {
      state.pinned = true;
      state.tracker.pinnedToL3 = true;
    }

    const syncSummary = this._syncStateTargets(state, {
      tierControllers: rawTc ? [rawTc] : this._resolveTargetTCs(state),
      schedulers: scheduler ? [scheduler] : this._resolveTargetSchedulers(state),
      handleOrInstanceId: opts.handleOrInstanceId,
      handle: m20Handle,
      explicitSlotId,
      instanceId: scheduler ? state.schedulerIds.get(scheduler) : undefined,
      unpinTierController: true,
      allowTcCatchUp: true,
      skipTc: opts.skipTc === true,
    });
    syncSummary.componentId = state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId;
    syncSummary.trackedComponents = this._components.size;
    return syncSummary;
  }

  _findHandleOnlyCandidates(rawTc, excludeState, scheduler, explicitIdHint) {
    const out = [];
    for (const cand of Array.from(this._components.values())) {
      if (cand.mergedInto || cand === excludeState) continue;
      if (cand.handles.size === 0 && cand.tcSlotIds.size === 0) continue;
      // Skip states that already have a logical business ID (those belong to named components, not anonymous handles):
      if (cand.explicitLogicalIds.size > 0) {
        if (explicitIdHint !== undefined && cand.explicitLogicalIds.has(explicitIdHint)) out.push(cand);
        continue;
      }
      if (cand.schedulerIds.size > 0) {
        let nonNullSched = false;
        for (const v of cand.schedulerIds.values()) if (v !== null && v !== undefined) nonNullSched = true;
        if (nonNullSched && !(explicitIdHint !== undefined && Array.from(cand.schedulerIds.values()).includes(explicitIdHint))) continue;
      }
      if (rawTc) {
        const candTcs = Array.from(cand.tierControllers).map((t) => this._unwrapTierController(t));
        if (candTcs.length > 0 && !candTcs.includes(rawTc)) continue;
      }
      out.push(cand);
    }
    return out;
  }

  isPinned(componentId) {
    const state = this._resolveState(componentId);
    if (!state) return false;

    if (state.pinned && state.visible) {
      const tcs = this._resolveTargetTCs(state);
      const handles = this._resolveM20Handles(state, null);
      if (tcs.length > 0 && handles.length > 0) {
        let anyHandlePinnedInTc = false;
        let anyStateInTc = false;
        for (const tc of tcs) {
          for (const h of handles) {
            if (!isSlotHandle(h) && !isPositiveInt(h)) continue;
            if (tc.isPinned(h)) {
              anyHandlePinnedInTc = true;
              anyStateInTc = true;
              break;
            }
            const st = typeof tc.getState === 'function' ? tc.getState(h) : null;
            if (st !== null) anyStateInTc = true;
          }
          if (anyHandlePinnedInTc) break;
        }
        // HARD RULE: if ANY associated handle is pinned in underlying TC, coordinator MUST report pinned and NEVER clear pin.
        if (anyHandlePinnedInTc) return true;

        // External detach reconciliation is only allowed when ALL tracked handles are genuinely detached in ALL TCs
        // (getState === null AND isPinned === false); NEVER clear pin just because one handle has l3FallbackCount === 0.
        if (!anyStateInTc) {
          const allDetached = handles.every((h) => {
            for (const tc of tcs) {
              if (typeof tc.getState === 'function' && tc.getState(h) !== null) return false;
            }
            return true;
          });
          if (allDetached) {
            this._reconcileOffscreenFromExternalDetach(state, handles[0], tcs[0]);
            return false;
          }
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
    // Count canonical state objects directly (1 entry per physical component in _components), never re-resolving by alias.
    let count = 0;
    for (const state of this._components.values()) {
      if (state.mergedInto) continue;
      if (state.pinned && state.visible) count += 1;
    }
    return count;
  }

  get pinnedComponentsCount() {
    return this.l3PinnedComponentsCount;
  }

  shouldAllowDelta(componentId) {
    const state = this._resolveState(componentId);
    if (!state) return true;
    if (state.pinned && state.visible) {
      // Check for external detach or M28 record replacement.
      this.isPinned(componentId);
      const stAfter = state.mergedInto || state;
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
    const s2 = state.mergedInto || state;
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
      if (opts.recordBlockedOnTc !== false) {
        const tcs = opts.tierControllers || this._resolveTargetTCs(state);
        const handles = this._resolveM20Handles(state, opts.explicitTcHandle !== undefined ? opts.explicitTcHandle : (isSlotHandle(componentId) ? componentId : null));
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

    // Activity-correlated pairing (handles sync('id') BEFORE mount when M28 L3s arrive after M20 L3s, and M20 after M28):
    let workState = state;
    if (!state.pinned && state.visible && state.handles.size === 0 && state.tcSlotIds.size === 0) {
      const tcs0 = this._resolveTargetTCs(state);
      const tcForMatch = opts.tierController ? this._unwrapTierController(opts.tierController) : (tcs0[0] || this.tierController || null);
      const candidatesH = [];
      const now0 = this.clock();
      for (const cand of Array.from(this._components.values())) {
        if (cand.mergedInto || cand === state || !cand.visible) continue;
        if (cand.handles.size !== 1 || cand.explicitLogicalIds.size > 0) continue;
        const hOnly = Array.from(cand.handles)[0];
        if (!isSlotHandle(hOnly)) continue;
        const candTcs = Array.from(cand.tierControllers).map((t) => this._unwrapTierController(t));
        if (tcForMatch && candTcs.length > 0 && !candTcs.includes(tcForMatch)) continue;
        let win = 0;
        try { win = cand.tracker.countInWindow(now0); } catch { win = 0; }
        if (win === 0 && tcForMatch && typeof tcForMatch.getState === 'function') {
          try {
            const stTc = tcForMatch.getState(hOnly);
            if (stTc && stTc.l3EventsInWindow > 0) win = stTc.l3EventsInWindow;
          } catch {}
        }
        if (win > 0) candidatesH.push(cand);
      }
      if (candidatesH.length === 1) {
        workState = this._mergeStates(state, candidatesH[0]);
        // Ensure merged state's trackers hold the L3 timestamps of the handle side (already merged in _mergeStates);
        // Sync TC window up to merged tracker so both count in lockstep as more M28/M20 L3s arrive.
      }
    }
    if (workState !== state) state = workState;

    state.irAttemptCount += 1;
    state.l3EventsTotal += 1;
    state.l3FallbackCount += 1;
    state.lastReasonCode = (reasonCode === FALLBACK_REASON_CODES.CIRCUIT_OPEN || reasonCode === FALLBACK_REASON_CODES.OK) ? FALLBACK_REASON_CODES.OTHER : reasonCode;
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
    const handles = this._resolveM20Handles(state, opts.explicitTcHandle !== undefined ? opts.explicitTcHandle : (isSlotHandle(componentId) ? componentId : null));
    // Align TC windows with any pre-existing handle-side L3s in merged ring before writing this event to TC:
    if (opts.forwardToTc !== false && state.visible) {
      this._ensureTcWindowAlignedWithTracker(state);
    }
    let tcDidWrite = false;
    if (opts.forwardToTc !== false) {
      const reasonForTc = toNonCircuitReasonCode(state.lastReasonCode);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle) && typeof tc.recordTier === 'function') {
            tc.recordTier(handle, 3, reasonForTc);
            tcDidWrite = true;
            try { this._rememberHandleKey(state, handle); } catch {}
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
            try { this._rememberHandleKey(state, handle); } catch {}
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
      try { this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, reason || 'l3-fallback', state.pinned); } catch (err) { this._recordHookError(err, 'l3Handler'); }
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
        // Record L3-level bypass route on own metrics (shared metrics return early above).
        if (own.tierCounts.l3 !== undefined) own.tierCounts.l3 += 1;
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
      const handles = this._resolveM20Handles(state, null);
      for (const tc of tcs) {
        for (const handle of handles) {
          if (!tc.isPinned(handle)) {
            tc.recordTier(handle, tierNum, event.reasonCode || 0);
            try { this._rememberHandleKey(state, handle); } catch {}
          }
        }
      }
      return { tier: tierNum, pinnedToL3: state.pinned, pinned: state.pinned, circuitOpened: false };
    }
    return this.recordL3Fallback(componentId, event);
  }

  getComponentState(componentId) {
    const state = this._resolveState(componentId);
    if (!state) return null;
    const now = this.clock();
    const pinned = Boolean(state.pinned && state.visible);
    for (const lid of state.explicitLogicalIds) {
      if (typeof lid === 'string' && !lid.startsWith('ck:') && !lid.startsWith('slot:') && !lid.startsWith('m20slot:')) {
        state.canonicalLabel = lid;
        break;
      }
    }
    const label = (typeof state.canonicalLabel === 'string' || typeof state.canonicalLabel === 'number')
      ? state.canonicalLabel
      : (typeof state.componentId !== 'object' && state.componentId !== null && state.componentId !== undefined ? state.componentId : state.key);
    return {
      componentId: label,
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
      if (state.mergedInto) continue;
      const snap = this.getComponentState(state.key);
      if (!snap) continue;
      instances.push(snap);
      if (state.pinned && state.visible) pinnedCount += 1;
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
      pinnedInstances: Array.from(new Set(instances.filter((i) => i.pinned).map((i) => i.componentId))),
      instances,
      fallbackEventsByReason: Object.assign({}, this.fallbackEventsByReason),
      fallbackCounts,
      metrics: this.metrics && typeof this.metrics.snapshot === 'function' ? this.metrics.snapshot() : null,
    };
  }

  _clearAllTcSeenForState(state) {
    state.tcSeenHandles = new Map();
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
    const now = this._now(isObject(visibleOrEvent) && visibleOrEvent.nowMs !== undefined ? visibleOrEvent.nowMs : nowMs);
    if (!visible) {
      const result = this._applyOffscreenState(state);
      if (this.onTransition) {
        this.onTransition({
          type: result.unpinned ? 'circuit-reset-offscreen' : 'offscreen',
          componentId: state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId,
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
    const state = this._resolveState(componentId);
    if (state && state.visible) return this.getComponentState(componentId);
    return this.onVisibilityChange(componentId, true, nowMs);
  }

  unmount(componentId, options = {}) {
    const state = this._resolveState(componentId);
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
    for (const alias of Array.from(this._aliasToKey.keys())) {
      if (this._aliasToKey.get(alias) === state.key) this._aliasToKey.delete(alias);
    }
    this._components.delete(state.key);
    state.aliases.clear();
  }

  resetInstance(componentId) {
    const state = this._resolveState(componentId);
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
      let tcBlocked = false;
      for (const tc of this._resolveTargetTCs(state)) {
        for (const handle of this._resolveM20Handles(state, null)) {
          if (tc.isPinned(handle) && typeof tc.recordBlocked === 'function') {
            tc.recordBlocked(handle);
            tcBlocked = true;
          }
        }
      }
      if (state.visible && state.pinned) {
        this.fallbackEventsByReason.CIRCUIT_OPEN += 1;
        this._recordOwnL3Metrics(state, FALLBACK_REASON_CODES.CIRCUIT_OPEN, 3, false, tcBlocked, true);
      }
      return runL3Callback(state.visible ? 'bypass-l3' : 'offscreen');
    }

    let out;
    try {
      out = attemptFn({ componentId: state.componentId, pinned: false, action: 'attempt', halfOpen: false });
    } catch (err) {
      const code = err && err.reasonCode !== undefined ? err.reasonCode : FALLBACK_REASON_CODES.OTHER;
      this._recordL3FallbackInternal(state.key, { reasonCode: code, reason: 'attempt-error' });
      return runL3Callback('fallback-l3');
    }

    const settle = (value) => {
      if (isObject(value)) {
        const isL3 = Number(value.tier) === 3 || value.tier === 'L3' || value.tier === 'l3' || value.l3 === true;
        const isL2 = Number(value.tier) === 2 || value.tier === 'L2' || value.tier === 'l2';
        const isL1 = Number(value.tier) === 1 || value.tier === 'L1' || value.tier === 'l1';
        if (isL3) {
          const r = this._recordL3FallbackInternal(state.key, {
            reasonCode: value.reasonCode !== undefined ? value.reasonCode : FALLBACK_REASON_CODES.OTHER,
            reason: value.reason,
          });
          if (r.blocked) return Object.assign({}, value, { action: 'bypass-l3', pinned: true, pinnedL3: true });
          return Object.assign({}, value, { tier: 3, pinned: state.pinned, pinnedL3: state.pinned });
        }
        if (isL1 || isL2) {
          this.recordChange(state.key, { tier: isL1 ? 1 : 2, reasonCode: value.reasonCode || 0 });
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
      if (this.l3Handler) return this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, info.action, info.pinned);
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
        this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, 'pinned-l3', state.pinned);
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
        this.l3Handler(state.canonicalLabel !== undefined && state.canonicalLabel !== null ? state.canonicalLabel : state.componentId, 'pinned-l3', state.pinned);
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
        const st = coordinator._resolveState(instanceId);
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
        // Mounting/attaching makes component visible again. handle is TC handle (object) or TC slotId (positive int).
        // Auto-adopt a single unique handleless pre-registered state sharing this tierController if handle has no state yet:
        const targetSt = coordinator._resolveState(handle) || (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : null);
        let st = targetSt || coordinator._createFreshState({ visible: true }, undefined);
        if (!targetSt && isPositiveInt(handle)) { st.canonicalLabel = 'slot:' + handle; st.componentId = st.canonicalLabel; }
        else if (!targetSt && isSlotHandle(handle)) { st.canonicalLabel = 'slot:' + handle.slotId; st.componentId = st.canonicalLabel; }
        if (isSlotHandle(handle)) {
          coordinator._addExplicitM20Handle(st, handle);
          coordinator._bindStateAlias(st, handle);
          coordinator._aliasToKey.set('m20slot:' + handle.slotId, st.key);
        } else if (isPositiveInt(handle)) {
          coordinator._addExplicitM20Handle(st, handle);
        } else {
          // Non-slotId object handles (custom TC _key): bind alias only (TC native isPinned will handle)
          coordinator._bindStateAlias(st, handle);
          if (!st.handles.has(handle) && isObject(handle)) st.handles.add(handle);
        }
        st.tierControllers.add(base);
        try { coordinator._rememberHandleKey(st, handle); } catch {}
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
        try { coordinator._rememberHandleKey(st, handle); } catch {}
        return res;
      },
      isPinned(handle) {
        if (base.isPinned(handle)) return true; // never disagree with underlying TC when TC is pinned
        const state = (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : coordinator._resolveState(handle));
        if (state) {
          if (state.pinned && state.visible) {
            if (base.isPinned(handle)) return true;
            // Only self-heal when underlying TC entry is genuinely absent (detached externally) and no other handle on this state is still pinned/tracked:
            const handles = coordinator._resolveM20Handles(state, handle);
            const allDetached = handles.every((h) => typeof base.getState !== 'function' || base.getState(h) === null);
            if (allDetached) {
              coordinator._reconcileOffscreenFromExternalDetach(state, handle, base);
              return false;
            }
            // Not detached on TC (still attached with unpinned state): sync pin authority of coordinator.
            return true;
          }
          if (!state.visible) return false;
        }
        return base.isPinned(handle);
      },
      recordTier(handle, tier, reasonCode = 0) {
        let st0 = coordinator._resolveState(handle) || (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : null);
        if (st0 && st0.explicitLogicalIds.size === 0 && isSlotHandle(handle) && tier === 3) {
          st0 = coordinator._convergeActiveCounterpartOnL3(st0, handle, base);
        }
        const state = st0 || coordinator._createFreshState({ visible: true }, undefined);
        if (!state.visible) coordinator._markStateVisible(state);
        if (isSlotHandle(handle)) {
          coordinator._addExplicitM20Handle(state, handle);
          coordinator._bindStateAlias(state, handle);
          coordinator._aliasToKey.set('m20slot:' + handle.slotId, state.key);
        } else if (isPositiveInt(handle)) {
          // Numeric TC slotId explicitly passed to bridge.recordTier -> bind to m20slot namespace so all bridge calls share it.
          coordinator._addExplicitM20Handle(state, handle);
          // Also allow resolving by slot number via bridge.isPinned(handle) (handled in isPinned via _resolveState('m20slot:'+handle)):
        } else if (isObject(handle)) {
          coordinator._bindStateAlias(state, handle);
          if (!state.handles.has(handle)) state.handles.add(handle);
        }
        state.tierControllers.add(base);
        try { coordinator._rememberHandleKey(state, handle); } catch {}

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
          // Align base TC window up to trackerResult.l3EventsInWindow (tracker already includes current event; base will add 1 more -> subtract 1 before base write):
          if (!base.isPinned(handle) && typeof base.getState === 'function') {
            const wantBeforeBase = trackerResult.l3EventsInWindow - 1;
            let tcCount = 0;
            try { const bst = base.getState(handle); tcCount = bst ? bst.l3EventsInWindow : 0; } catch {}
            let guard = 0;
            while (tcCount < wantBeforeBase && !base.isPinned(handle) && guard < 6) {
              base.recordTier(handle, 3, toNonCircuitReasonCode(state.lastReasonCode || effectiveReason));
              guard += 1;
              try { const bst2 = base.getState(handle); tcCount = bst2 ? bst2.l3EventsInWindow : (tcCount + 1); } catch { tcCount += 1; }
            }
          }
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
        const key = isSlotHandle(handle) ? handle : (isPositiveInt(handle) ? 'm20slot:' + handle : handle);
        let state = isSlotHandle(handle) ? coordinator._resolveState(handle) : (isPositiveInt(handle) ? coordinator._resolveState('m20slot:' + handle) : coordinator._resolveState(handle));
        if (!state) {
          state = coordinator._createFreshState({ visible: true }, undefined);
          state.canonicalLabel = isSlotHandle(handle) ? 'slot:' + handle.slotId : (isPositiveInt(handle) ? 'slot:' + handle : state.key);
          state.componentId = state.canonicalLabel;
        }
        if (isSlotHandle(handle)) coordinator._addExplicitM20Handle(state, handle);
        else if (isPositiveInt(handle)) coordinator._addExplicitM20Handle(state, handle);
        else coordinator._bindStateAlias(state, handle);
        state.tierControllers.add(base);
        if (!state.visible) coordinator._markStateVisible(state);
        state.bypassedL3Count += 1;
        state.deniedDeltaCount += 1;
        if (state.pinned) coordinator.fallbackEventsByReason.CIRCUIT_OPEN += 1;
        const res = base.recordBlocked(handle);
        if (coordinator.metrics !== base.metrics) {
          if (coordinator.metrics && coordinator.metrics.tierCounts && coordinator.metrics.tierCounts.l3 !== undefined) {
            coordinator.metrics.tierCounts.l3 += 1;
          }
          if (coordinator.metrics && typeof coordinator.metrics.recordFallback === 'function') {
            coordinator.metrics.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
          }
        }
        return res;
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
