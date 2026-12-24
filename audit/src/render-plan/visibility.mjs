// Conservative viewport culling. Items whose bounds cannot be proven outside the
// viewport (missing/invalid rect) stay visible; culled items keep their logical slot ids.

export const CULL_MARGIN = 96;
export const DEFAULT_CULL_MARGIN = CULL_MARGIN;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function readRectParts(input, label) {
  if (Array.isArray(input) || ArrayBuffer.isView(input)) {
    if (input.length !== 4) throw new RangeError(`${label}: rect array must have length 4`);
    const [x, y, w, h] = input;
    if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${label}: rect values must be finite numbers`);
    return [x, y, x + w, y + h];
  }
  if (input && typeof input === 'object') {
    if (input.x0 !== undefined || input.x1 !== undefined) {
      const { x0, y0, x1, y1 } = input;
      if (![x0, y0, x1, y1].every(isFiniteNumber)) throw new RangeError(`${label}: rect x0/y0/x1/y1 must be finite numbers`);
      return [x0, y0, x1, y1];
    }
    const x = input.x !== undefined ? input.x : (input.left !== undefined ? input.left : 0);
    const y = input.y !== undefined ? input.y : (input.top !== undefined ? input.top : 0);
    const w = input.width !== undefined ? input.width : input.w;
    const h = input.height !== undefined ? input.height : input.h;
    if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${label}: rect x/y/width/height must be finite numbers`);
    return [x, y, x + w, y + h];
  }
  throw new TypeError(`${label}: unsupported rect shape`);
}

export function normalizeRect(rect, label = 'rect') {
  const [ax, ay, bx, by] = readRectParts(rect, label);
  const x0 = Math.min(ax, bx);
  const y0 = Math.min(ay, by);
  const x1 = Math.max(ax, bx);
  const y1 = Math.max(ay, by);
  return Object.freeze({
    x0,
    y0,
    x1,
    y1,
    width: x1 - x0,
    height: y1 - y0,
  });
}

export function normalizeViewport(viewport, label = 'viewport') {
  if (viewport === null || viewport === undefined) throw new TypeError(`${label}: viewport is required`);
  if (Array.isArray(viewport) || ArrayBuffer.isView(viewport)) {
    return normalizeRect(viewport, label);
  }
  if (typeof viewport !== 'object') throw new TypeError(`${label}: unsupported viewport shape`);
  if (viewport.x0 !== undefined || viewport.x1 !== undefined) {
    return normalizeRect(viewport, label);
  }
  if (viewport.width === undefined && viewport.w === undefined && viewport.height === undefined && viewport.h === undefined) {
    throw new TypeError(`${label}: viewport requires x0/y0/x1/y1 or width/height`);
  }
  const x = viewport.x !== undefined ? viewport.x : (viewport.left !== undefined ? viewport.left : 0);
  const y = viewport.y !== undefined ? viewport.y : (viewport.top !== undefined ? viewport.top : 0);
  const w = viewport.width !== undefined ? viewport.width : viewport.w;
  const h = viewport.height !== undefined ? viewport.height : viewport.h;
  if (![x, y, w, h].every(isFiniteNumber)) throw new RangeError(`${label}: viewport x/y/width/height must be finite numbers`);
  if (w < 0 || h < 0) throw new RangeError(`${label}: viewport width/height must be non-negative`);
  return normalizeRect({ x0: x, y0: y, x1: x + w, y1: y + h }, label);
}

export function validateCullMargin(cullMargin) {
  if (cullMargin === undefined || cullMargin === null) return DEFAULT_CULL_MARGIN;
  if (!isFiniteNumber(cullMargin) || cullMargin < 0) {
    throw new RangeError(`cullMargin: expected finite number >= 0, got ${String(cullMargin)}`);
  }
  return cullMargin;
}

export function isRectVisible(rect, viewport, cullMargin = DEFAULT_CULL_MARGIN) {
  const r = normalizeRect(rect, 'rect');
  const v = normalizeViewport(viewport);
  const margin = validateCullMargin(cullMargin);
  const x0 = r.x0 - margin;
  const y0 = r.y0 - margin;
  const x1 = r.x1 + margin;
  const y1 = r.y1 + margin;
  return x0 <= v.x1 && x1 >= v.x0 && y0 <= v.y1 && y1 >= v.y0;
}

function tryReadItemRect(item) {
  if (!item || typeof item !== 'object') return null;
  const raw = item.rect !== undefined ? item.rect : item.geometry;
  if (raw === undefined || raw === null) return null;
  try {
    return normalizeRect(raw, 'item.rect');
  } catch {
    return null;
  }
}

export function cullItemsByViewport(items, viewport, opts = {}) {
  if (!Array.isArray(items)) throw new TypeError('cullItemsByViewport: items must be an array');
  const normalizedViewport = normalizeViewport(viewport);
  const optsObj = opts && typeof opts === 'object' ? opts : {};
  const cullMargin = validateCullMargin(optsObj.cullMargin !== undefined ? optsObj.cullMargin : optsObj.margin);

  const visible = [];
  const culled = [];
  let unboundedCount = 0;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || typeof item !== 'object') {
      throw new TypeError(`cullItemsByViewport: items[${index}] must be an object`);
    }
    if (item.visible === false) {
      culled.push({
        item,
        id: item.id !== undefined ? item.id : null,
        slotId: item.slotId !== undefined ? item.slotId : null,
        reason: 'hidden',
      });
      continue;
    }
    const r = tryReadItemRect(item);
    if (r === null) {
      unboundedCount += 1;
      visible.push(item);
      continue;
    }
    const x0 = r.x0 - cullMargin;
    const y0 = r.y0 - cullMargin;
    const x1 = r.x1 + cullMargin;
    const y1 = r.y1 + cullMargin;
    const intersects = x0 <= normalizedViewport.x1 && x1 >= normalizedViewport.x0
      && y0 <= normalizedViewport.y1 && y1 >= normalizedViewport.y0;
    if (intersects) visible.push(item);
    else {
      culled.push({
        item,
        id: item.id !== undefined ? item.id : null,
        slotId: item.slotId !== undefined ? item.slotId : null,
        reason: 'outside-viewport',
      });
    }
  }

  const culledSlotIds = [];
  for (const entry of culled) {
    if (entry.slotId !== null) culledSlotIds.push(entry.slotId);
  }

  return {
    visible,
    culled,
    visibleCount: visible.length,
    culledCount: culled.length,
    culledSlotIds,
    unboundedCount,
    cullMargin,
    viewport: normalizedViewport,
  };
}

export const filterVisibleItems = cullItemsByViewport;
export const cullByViewport = cullItemsByViewport;
