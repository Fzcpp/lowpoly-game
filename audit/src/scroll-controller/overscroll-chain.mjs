// Overscroll-behavior containment/chaining math (M902), kept free of ScrollModel imports so
// the model and coordinator can share it without a cycle. Duck-typed over any object exposing
// scrollLeft/scrollTop, maxScrollLeft/maxScrollTop, overscrollBehaviorX/overscrollBehaviorY,
// containerId, and setScroll(left, top) — ScrollModel instances and coordinators
// both qualify.
//
// Per-axis values (CSS Overscroll Behavior 1, MDN `overscroll-behavior`):
// - auto:    chain remaining delta to the parent scroller and show the overscroll affordance.
// - chain:   chain remaining delta, but suppress the overscroll affordance (no bounce).
// - contain: swallow the remaining delta (no chaining); the affordance may still show.
// - none:    swallow the remaining delta and suppress the affordance.
// A container already at (or with no room from) its boundary — including maxScroll === 0 from
// overflow:visible or content smaller than the viewport — applies zero locally, so an `auto`/
// `chain` container propagates the whole delta and a `contain`/`none` one swallows it whole.

export const OVERSCROLL_BEHAVIORS = Object.freeze(['auto', 'chain', 'contain', 'none']);

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function assertFiniteNumber(value, label) {
  if (!isFiniteNumber(value)) {
    throw new TypeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

function normZero(value) {
  return value === 0 ? 0 : value;
}

export function normalizeOverscrollBehavior(value, label = 'overscrollBehavior') {
  if (value === undefined) return 'auto';
  if (!OVERSCROLL_BEHAVIORS.includes(value)) {
    throw new RangeError(
      `${label}: expected one of ${OVERSCROLL_BEHAVIORS.join('/')}, got ${String(value)}`,
    );
  }
  return value;
}

// Shorthand semantics: one keyword sets both axes, two keywords set x then y. `undefined`
// (absent property) yields the initial value on both axes.
export function parseOverscrollBehavior(value, label = 'overscrollBehavior') {
  if (value === undefined) return { x: 'auto', y: 'auto' };
  if (typeof value !== 'string') {
    throw new TypeError(`${label}: expected string, got ${typeof value}`);
  }
  const parts = value.trim().split(/\s+/).filter((part) => part.length > 0);
  if (parts.length < 1 || parts.length > 2) {
    throw new RangeError(`${label}: expected one or two of ${OVERSCROLL_BEHAVIORS.join('/')}, got ${String(value)}`);
  }
  for (const part of parts) normalizeOverscrollBehavior(part, label);
  if (parts.length === 1) return { x: parts[0], y: parts[0] };
  return { x: parts[0], y: parts[1] };
}

export function overscrollAllowsChain(mode) {
  return mode === 'auto' || mode === 'chain';
}

export function overscrollShowsBounce(mode) {
  return mode === 'auto' || mode === 'contain';
}

function clamp(value, lo, hi) {
  return Math.min(Math.max(value, lo), hi);
}

// One axis of one container: apply `delta` against [0, max], split the unconsumed remainder
// into the part propagated to the parent chain vs swallowed per the container's mode.
export function computeAxisOverscroll(current, maxScroll, delta, mode, label = 'delta') {
  assertFiniteNumber(current, 'currentScroll');
  assertFiniteNumber(maxScroll, 'maxScroll');
  assertFiniteNumber(delta, label);
  const normalizedMode = normalizeOverscrollBehavior(mode, label);
  const max = Math.max(0, maxScroll);
  const target = clamp(current + delta, 0, max);
  const applied = normZero(target - current);
  const remaining = normZero(delta - applied);
  const allowsChain = overscrollAllowsChain(normalizedMode);
  const bounce = remaining !== 0 && overscrollShowsBounce(normalizedMode);
  return {
    applied,
    remaining,
    propagated: allowsChain ? remaining : 0,
    swallowed: allowsChain ? 0 : remaining,
    bounce,
    allowsChain,
    target: normZero(target),
  };
}

function readModelScroll(model, index) {
  if (!model || typeof model.setScroll !== 'function') {
    throw new TypeError(`distributeScrollDelta: models[${index}] must expose setScroll(left, top)`);
  }
  const scrollLeft = assertFiniteNumber(model.scrollLeft, `models[${index}].scrollLeft`);
  const scrollTop = assertFiniteNumber(model.scrollTop, `models[${index}].scrollTop`);
  const maxScrollLeft = assertFiniteNumber(model.maxScrollLeft, `models[${index}].maxScrollLeft`);
  const maxScrollTop = assertFiniteNumber(model.maxScrollTop, `models[${index}].maxScrollTop`);
  const modeX = normalizeOverscrollBehavior(model.overscrollBehaviorX, `models[${index}].overscrollBehaviorX`);
  const modeY = normalizeOverscrollBehavior(model.overscrollBehaviorY, `models[${index}].overscrollBehaviorY`);
  return { scrollLeft, scrollTop, maxScrollLeft, maxScrollTop, modeX, modeY };
}

// Walk a scroll chain innermost-first applying (dx, dy): each container consumes what its
// bounds allow; the leftover propagates per-axis unless that container's overscroll mode is
// contain/none, in which case it is swallowed and the walk stops on that axis only. Returns
// the per-container trail plus whatever delta no container consumed.
export function distributeScrollDelta(models, dx, dy) {
  if (!Array.isArray(models)) {
    throw new TypeError('distributeScrollDelta: models must be an array');
  }
  assertFiniteNumber(dx, 'distributeScrollDelta.dx');
  assertFiniteNumber(dy, 'distributeScrollDelta.dy');
  let remainingX = normZero(dx);
  let remainingY = normZero(dy);
  const trail = [];
  for (let i = 0; i < models.length; i += 1) {
    if (remainingX === 0 && remainingY === 0) break;
    const model = models[i];
    const state = readModelScroll(model, i);
    const axisX = computeAxisOverscroll(state.scrollLeft, state.maxScrollLeft, remainingX, state.modeX, 'dx');
    const axisY = computeAxisOverscroll(state.scrollTop, state.maxScrollTop, remainingY, state.modeY, 'dy');
    const nextLeft = normZero(state.scrollLeft + axisX.applied);
    const nextTop = normZero(state.scrollTop + axisY.applied);
    if (axisX.applied !== 0 || axisY.applied !== 0) {
      model.setScroll(nextLeft, nextTop);
    }
    trail.push({
      model,
      containerId: model.containerId !== undefined ? model.containerId : null,
      deltaX: axisX.applied,
      deltaY: axisY.applied,
      remainingDeltaX: axisX.propagated,
      remainingDeltaY: axisY.propagated,
      swallowedDeltaX: axisX.swallowed,
      swallowedDeltaY: axisY.swallowed,
      bounceX: axisX.bounce,
      bounceY: axisY.bounce,
      scrollLeft: nextLeft,
      scrollTop: nextTop,
    });
    remainingX = axisX.propagated;
    remainingY = axisY.propagated;
  }
  return {
    trail,
    remainingDeltaX: normZero(remainingX),
    remainingDeltaY: normZero(remainingY),
    exhausted: remainingX === 0 && remainingY === 0,
  };
}
