// Deterministic draw-plan builder: two-bucket / DFS order, pass-island and barrier
// segmentation, adjacent same-batchKey instanced batching. Pure JS; input is never mutated.

import {
  normalizeBatchKey,
  packBatchKey,
  unpackBatchKey,
  normalizePassIsland,
} from './batch-key.mjs';

export const Z_CLASS = Object.freeze({
  NEGATIVE: 'negative',
  ZERO: 'zero',
  TEXT_PASS: 'textPass',
  POSITIVE: 'positive',
});

const Z_CLASS_RANK = Object.freeze({
  negative: 0,
  zero: 1,
  textPass: 2,
  positive: 3,
});

function requireBoolean(value, label) {
  if (typeof value !== 'boolean') throw new TypeError(`${label}: expected boolean, got ${typeof value}`);
  return value;
}

function requireU32(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label}: expected u32 integer, got ${String(value)}`);
  }
  return value;
}

function normalizeOrderPath(value, label) {
  if (value === undefined || value === null) return Object.freeze([]);
  const list = typeof value === 'number' ? [value] : value;
  if (!Array.isArray(list)) throw new TypeError(`${label}: orderPath must be an index or array of indices`);
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const part = list[i];
    if (typeof part !== 'number' || !Number.isInteger(part) || part < 0) {
      throw new RangeError(`${label}[${i}]: orderPath index must be a non-negative integer, got ${String(part)}`);
    }
    out.push(part);
  }
  return Object.freeze(out);
}

function normalizeZClass(rawZClass, textPassFlag, label) {
  if (textPassFlag === true && (rawZClass === undefined || rawZClass === null)) return Z_CLASS.TEXT_PASS;
  if (rawZClass === undefined || rawZClass === null) return Z_CLASS.ZERO;
  if (typeof rawZClass === 'number') {
    if (!Number.isFinite(rawZClass)) throw new RangeError(`${label}: non-finite zClass`);
    if (rawZClass < 0) return Z_CLASS.NEGATIVE;
    if (rawZClass > 0) return Z_CLASS.POSITIVE;
    return Z_CLASS.ZERO;
  }
  if (typeof rawZClass !== 'string') throw new TypeError(`${label}: unsupported zClass ${String(rawZClass)}`);
  const key = rawZClass.trim().toLowerCase();
  if (key === 'negative' || key === 'neg' || key === 'negative-z' || key === '-1') return Z_CLASS.NEGATIVE;
  if (key === 'zero' || key === 'normal' || key === 'flow' || key === '0') return Z_CLASS.ZERO;
  if (key === 'positive' || key === 'pos' || key === 'positive-z' || key === '1') return Z_CLASS.POSITIVE;
  if (key === 'textpass' || key === 'text-pass' || key === 'text_pass' || key === 'text-pass-only' || key === 'textpassonly') {
    return Z_CLASS.TEXT_PASS;
  }
  throw new RangeError(`${label}: unsupported zClass ${JSON.stringify(rawZClass)}`);
}

function normalizeGroupChain(value, label) {
  if (value === undefined || value === null) return Object.freeze([]);
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const part = list[i];
    if (typeof part === 'string') {
      out.push(part);
    } else if (typeof part === 'number' && Number.isFinite(part)) {
      out.push(part === 0 ? 0 : part);
    } else {
      throw new TypeError(`${label}[${i}]: group id must be string or finite number, got ${typeof part}`);
    }
  }
  return Object.freeze(out);
}

function groupChainKey(chain) {
  return chain.length === 0 ? '' : JSON.stringify(chain);
}

function normalizeId(value, label) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new TypeError(`${label}: item id must be string or finite number, got ${typeof value}`);
}

function compareIds(a, b) {
  const ta = typeof a;
  const tb = typeof b;
  if (ta === tb) {
    if (ta === 'number') return a - b;
    return a < b ? -1 : (a > b ? 1 : 0);
  }
  return ta === 'number' ? -1 : 1;
}

function comparePaths(a, b) {
  const count = Math.min(a.length, b.length);
  for (let i = 0; i < count; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function compareEntries(a, b) {
  if (a.positioned !== b.positioned) return a.positioned ? 1 : -1;
  const pathCmp = comparePaths(a.orderPath, b.orderPath);
  if (pathCmp !== 0) return pathCmp;
  if (a.zRank !== b.zRank) return a.zRank - b.zRank;
  if (a.subOrder !== b.subOrder) return a.subOrder - b.subOrder;
  return compareIds(a.id, b.id);
}

function samePackedWords(a, b) {
  return a.word0 === b.word0 && a.word1 === b.word1 && a.word2 === b.word2;
}

function sameIsland(a, b) {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.passIslandId === b.passIslandId;
}

function normalizeEntry(raw, index, ctx) {
  if (!raw || typeof raw !== 'object') throw new TypeError(`buildDrawPlan: items[${index}] must be an object`);
  const id = normalizeId(raw.id, `items[${index}].id`);

  let explicitBarrier = null;
  if (raw.barrier !== undefined && raw.barrier !== null && raw.barrier !== false) {
    if (raw.barrier === true) {
      explicitBarrier = typeof raw.barrierKind === 'string' && raw.barrierKind.length > 0 ? raw.barrierKind : 'barrier';
    } else if (typeof raw.barrier === 'string' && raw.barrier.length > 0) {
      explicitBarrier = typeof raw.barrierKind === 'string' && raw.barrierKind.length > 0 ? raw.barrierKind : raw.barrier;
    } else if (typeof raw.barrier === 'object' && typeof raw.barrier.kind === 'string' && raw.barrier.kind.length > 0) {
      explicitBarrier = raw.barrier.kind;
    } else {
      throw new TypeError(`items[${index}].barrier: expected boolean or non-empty string`);
    }
  }

  const positioned = raw.positioned === undefined ? false : requireBoolean(raw.positioned, `items[${index}].positioned`);
  const orderPath = normalizeOrderPath(raw.orderPath, `items[${index}].orderPath`);
  const zClass = normalizeZClass(raw.zClass, raw.textPass === true, `items[${index}].zClass`);
  let subOrder = 0;
  if (raw.subOrder !== undefined) {
    if (typeof raw.subOrder !== 'number' || !Number.isFinite(raw.subOrder)) {
      throw new RangeError(`items[${index}].subOrder: expected finite number`);
    }
    subOrder = raw.subOrder;
  }
  const groupChain = normalizeGroupChain(raw.renderGroupChain, `items[${index}].renderGroupChain`);
  const passIsland = normalizePassIsland(raw.passIsland);

  let slotId;
  if (raw.slotId !== undefined && raw.slotId !== null) {
    slotId = requireU32(raw.slotId, `items[${index}].slotId`);
  } else if (!explicitBarrier) {
    throw new TypeError(`items[${index}].slotId: required for drawable items`);
  }

  const liveBarrier = raw.liveBarrier === undefined ? false : requireBoolean(raw.liveBarrier, `items[${index}].liveBarrier`);
  const canvasBarrier = raw.canvasBarrier === undefined ? false : requireBoolean(raw.canvasBarrier, `items[${index}].canvasBarrier`);
  if (liveBarrier && canvasBarrier) throw new RangeError(`items[${index}]: liveBarrier and canvasBarrier are mutually exclusive`);

  const base = {
    raw,
    id,
    slotId,
    positioned,
    orderPath,
    zClass,
    zRank: Z_CLASS_RANK[zClass],
    subOrder,
    groupChain,
    groupKey: groupChainKey(groupChain),
    passIsland,
    passIslandId: passIsland ? passIsland.passIslandId : 0,
    explicitBarrier,
    liveBarrier,
    canvasBarrier,
  };

  if (explicitBarrier) return base;

  let single = false;
  if (raw.single !== undefined) single = requireBoolean(raw.single, `items[${index}].single`);
  if (raw.instanced === false) single = true;
  if (raw.unbatchable === true) single = true;
  if (raw.drawKind === 'single') single = true;
  if (liveBarrier || canvasBarrier) single = true;

  let clipSetId = raw.clipSetId;
  if (clipSetId === undefined || clipSetId === null) {
    const chain = raw.clipChain !== undefined ? raw.clipChain
      : (raw.clips !== undefined ? raw.clips : raw.clipSet);
    if (chain !== undefined && chain !== null) {
      if (!ctx.clipInterner) {
        throw new TypeError('buildDrawPlan: clipChain/clips/clipSet requires opts.clipInterner or a precomputed clipSetId');
      }
      clipSetId = ctx.clipInterner.internClipSet(chain);
    } else {
      clipSetId = 0;
    }
  }

  const key = normalizeBatchKey({
    programFamily: raw.programFamily,
    programKind: raw.programKind,
    samplerMode: raw.samplerMode,
    blendMode: raw.blendMode,
    blendState: raw.blendState,
    textureSet: raw.textureSet,
    texBinding: raw.texBinding,
    auxTexId: raw.auxTexId,
    passIsland: passIsland !== null ? passIsland : raw.passIsland,
    targetId: raw.targetId,
    clipSetId,
    scissorId: raw.scissorId,
    fragVariant: raw.fragVariant,
    flags: raw.flags,
    reserved: raw.reserved,
    reserved0: raw.reserved0,
    reserved2: raw.reserved2,
  });
  const packed = packBatchKey(key);

  let primitiveKind = 'unknown';
  if (raw.primitiveKind !== undefined && raw.primitiveKind !== null) {
    if (typeof raw.primitiveKind !== 'string') throw new TypeError(`items[${index}].primitiveKind: expected string`);
    primitiveKind = raw.primitiveKind;
  }
  let primMode = 0;
  if (raw.primMode !== undefined && raw.primMode !== null) {
    primMode = requireU32(raw.primMode, `items[${index}].primMode`);
    if (primMode > 255) throw new RangeError(`items[${index}].primMode: must be <= 255`);
  }

  return {
    ...base,
    single,
    key,
    packed,
    primitiveKind,
    primMode,
  };
}

function barrierCommand(barrierKind, island, extra) {
  const cmd = {
    kind: 'barrier',
    barrierKind,
    passIslandId: island ? island.passIslandId : 0,
    targetId: island ? island.targetId : 0,
    count: 0,
    instanceIndices: new Uint32Array(0),
  };
  if (island) cmd.passIslandKind = island.kind;
  if (extra) {
    if (extra.itemId !== undefined) cmd.itemId = extra.itemId;
    if (extra.slotId !== undefined) cmd.slotId = extra.slotId;
    if (extra.fromGroup !== undefined) cmd.fromGroup = extra.fromGroup;
    if (extra.toGroup !== undefined) cmd.toGroup = extra.toGroup;
  }
  return cmd;
}

function buildDrawCommand(kind, entries, packed, island, arrayMode) {
  const keyInfo = unpackBatchKey(packed);
  const slots = new Array(entries.length);
  let firstPrimMode = entries[0].primMode;
  let mixedPrimMode = false;
  for (let i = 0; i < entries.length; i += 1) {
    slots[i] = entries[i].slotId;
    if (entries[i].primMode !== firstPrimMode) mixedPrimMode = true;
  }
  const instanceIndices = arrayMode ? slots : new Uint32Array(slots);
  return {
    kind,
    batchKey: keyInfo,
    batchKeyWords: [packed.word0, packed.word1, packed.word2],
    programFamily: keyInfo.programFamily,
    primMode: mixedPrimMode ? null : firstPrimMode,
    blendMode: keyInfo.blendMode,
    textureSet: [keyInfo.texBinding, keyInfo.auxTexId],
    clipSetId: keyInfo.clipSetId,
    scissorId: keyInfo.scissorId,
    passIslandId: island ? island.passIslandId : 0,
    count: entries.length,
    instanceIndices,
    items: entries.map((entry) => entry.raw),
  };
}

export function compareDrawItems(a, b) {
  const na = {
    positioned: Boolean(a.positioned),
    orderPath: normalizeOrderPath(a.orderPath, 'orderPath'),
    zRank: Z_CLASS_RANK[normalizeZClass(a.zClass, a.textPass === true, 'zClass')],
    subOrder: a.subOrder === undefined ? 0 : a.subOrder,
    id: a.id,
  };
  const nb = {
    positioned: Boolean(b.positioned),
    orderPath: normalizeOrderPath(b.orderPath, 'orderPath'),
    zRank: Z_CLASS_RANK[normalizeZClass(b.zClass, b.textPass === true, 'zClass')],
    subOrder: b.subOrder === undefined ? 0 : b.subOrder,
    id: b.id,
  };
  return compareEntries(na, nb);
}

export function buildDrawPlan(items, opts = {}) {
  if (!Array.isArray(items)) throw new TypeError('buildDrawPlan: items must be an array');
  if (!opts || typeof opts !== 'object') throw new TypeError('buildDrawPlan: opts must be an object');
  const arrayMode = opts.instanceIndices === 'array' || opts.typedArrays === false;
  const clipInterner = opts.clipInterner;
  if (clipInterner !== undefined && (!clipInterner || typeof clipInterner.internClipSet !== 'function')) {
    throw new TypeError('buildDrawPlan: opts.clipInterner must provide internClipSet(clips)');
  }

  const entries = [];
  let hiddenCount = 0;
  const seenIds = new Map();
  const seenSlots = new Map();
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!raw || typeof raw !== 'object') throw new TypeError(`buildDrawPlan: items[${i}] must be an object`);
    if (raw.visible !== undefined) requireBoolean(raw.visible, `items[${i}].visible`);
    if (raw.visible === false) {
      hiddenCount += 1;
      continue;
    }
    const entry = normalizeEntry(raw, i, { clipInterner });
    const idKey = `${typeof entry.id}:${String(entry.id)}`;
    if (seenIds.has(idKey)) throw new RangeError(`buildDrawPlan: duplicate item id ${JSON.stringify(entry.id)}`);
    seenIds.set(idKey, entry.id);
    if (!entry.explicitBarrier && entry.slotId !== undefined) {
      if (seenSlots.has(entry.slotId)) {
        throw new RangeError(`buildDrawPlan: duplicate slotId ${entry.slotId} (items ${JSON.stringify(seenSlots.get(entry.slotId))} and ${JSON.stringify(entry.id)})`);
      }
      seenSlots.set(entry.slotId, entry.id);
    }
    entries.push(entry);
  }

  entries.sort(compareEntries);

  const commands = [];
  let openRun = null;
  let currentIsland = null;

  const flushRun = () => {
    if (!openRun) return;
    commands.push(buildDrawCommand('instanced', openRun.entries, openRun.packed, openRun.island, arrayMode));
    openRun = null;
  };

  let prevSeen = false;
  let prevIsland = null;
  let prevGroupKey = '';
  let prevGroupChain = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const nextIsland = entry.passIsland;
    const islandChanged = prevSeen ? !sameIsland(prevIsland, nextIsland) : nextIsland !== null;

    if (!prevSeen) {
      if (nextIsland !== null) {
        flushRun();
        commands.push(barrierCommand('pass-island-open', nextIsland));
      }
    } else if (islandChanged) {
      flushRun();
      if (prevIsland !== null) commands.push(barrierCommand('pass-island-close', prevIsland));
      if (nextIsland !== null) commands.push(barrierCommand('pass-island-open', nextIsland));
    } else if (entry.groupKey !== prevGroupKey) {
      flushRun();
      commands.push(barrierCommand('group-chain', nextIsland, {
        fromGroup: prevGroupChain.slice(),
        toGroup: entry.groupChain.slice(),
      }));
    }
    prevSeen = true;
    prevIsland = nextIsland;
    prevGroupKey = entry.groupKey;
    prevGroupChain = entry.groupChain;
    currentIsland = nextIsland;

    if (entry.explicitBarrier !== null) {
      flushRun();
      const extra = { itemId: entry.id };
      if (entry.slotId !== undefined) extra.slotId = entry.slotId;
      commands.push(barrierCommand(entry.explicitBarrier, nextIsland, extra));
      continue;
    }
    if (entry.liveBarrier) {
      flushRun();
      commands.push(buildDrawCommand('live', [entry], entry.packed, nextIsland, arrayMode));
      continue;
    }
    if (entry.canvasBarrier) {
      flushRun();
      commands.push(buildDrawCommand('canvas', [entry], entry.packed, nextIsland, arrayMode));
      continue;
    }
    if (entry.single) {
      flushRun();
      commands.push(buildDrawCommand('single', [entry], entry.packed, nextIsland, arrayMode));
      continue;
    }

    if (
      openRun
      && openRun.islandId === entry.passIslandId
      && openRun.groupKey === entry.groupKey
      && samePackedWords(openRun.packed, entry.packed)
    ) {
      openRun.entries.push(entry);
    } else {
      flushRun();
      openRun = {
        entries: [entry],
        packed: entry.packed,
        island: nextIsland,
        islandId: entry.passIslandId,
        groupKey: entry.groupKey,
      };
    }
  }
  flushRun();
  if (currentIsland !== null) {
    commands.push(barrierCommand('pass-island-close', currentIsland));
  }

  // drawCalls counts every draw command (instanced/single/canvas/live);
  // batches counts batch segments (instanced + single); barrierCount counts
  // explicit barrier commands plus isolating canvas/live commands.
  const stats = {
    drawCalls: 0,
    instancedDrawCalls: 0,
    instanceCount: 0,
    batches: 0,
    barrierCount: 0,
    singleDrawCalls: 0,
    canvasDrawCalls: 0,
    liveDrawCalls: 0,
    hiddenCount,
  };
  for (const cmd of commands) {
    if (cmd.kind === 'barrier') {
      stats.barrierCount += 1;
    } else if (cmd.kind === 'canvas') {
      stats.drawCalls += 1;
      stats.canvasDrawCalls += 1;
      stats.instanceCount += cmd.count;
      stats.barrierCount += 1;
    } else if (cmd.kind === 'live') {
      stats.drawCalls += 1;
      stats.liveDrawCalls += 1;
      stats.instanceCount += cmd.count;
      stats.barrierCount += 1;
    } else if (cmd.kind === 'single') {
      stats.drawCalls += 1;
      stats.singleDrawCalls += 1;
      stats.instanceCount += cmd.count;
      stats.batches += 1;
    } else {
      stats.drawCalls += 1;
      stats.instancedDrawCalls += 1;
      stats.instanceCount += cmd.count;
      stats.batches += 1;
    }
  }

  return {
    commands,
    barrierCount: stats.barrierCount,
    stats,
  };
}

export function planItemIds(plan) {
  const out = [];
  for (const cmd of plan.commands) {
    if (!cmd.items) continue;
    for (const item of cmd.items) out.push(item.id);
  }
  return out;
}

