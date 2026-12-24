// Draw-plan builder: two-bucket / DFS-compatible ordering, pass-island stack (LIFO),
// barrier segmentation, and adjacent same-batchKey instanced batching. Pure JS; input is never mutated.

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

function requireFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${String(value)}`);
  }
  return value;
}

function normalizeOrderPath(value, label, fallbackIndex = 0) {
  if (value === undefined || value === null) return Object.freeze([fallbackIndex]);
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

function normalizeZInfo(raw, label) {
  const textPassFlag = raw.textPass === true || raw.textPassOnly === true || raw._textPassOnly === true;
  let zValue;
  let zClass;
  if (raw.zIndex !== undefined && raw.zIndex !== null) {
    zValue = requireFiniteNumber(raw.zIndex, `${label}.zIndex`);
    zClass = zValue < 0 ? Z_CLASS.NEGATIVE : (zValue > 0 ? Z_CLASS.POSITIVE : Z_CLASS.ZERO);
  } else if (typeof raw.zClass === 'number') {
    zValue = requireFiniteNumber(raw.zClass, `${label}.zClass`);
    zClass = zValue < 0 ? Z_CLASS.NEGATIVE : (zValue > 0 ? Z_CLASS.POSITIVE : Z_CLASS.ZERO);
  } else if (typeof raw.zClass === 'string') {
    const key = raw.zClass.trim().toLowerCase();
    if (key === 'negative' || key === 'neg' || key === 'negative-z' || key === '-1') {
      zValue = -1;
      zClass = Z_CLASS.NEGATIVE;
    } else if (key === 'zero' || key === 'normal' || key === 'flow' || key === '0') {
      zValue = 0;
      zClass = Z_CLASS.ZERO;
    } else if (key === 'positive' || key === 'pos' || key === 'positive-z' || key === '1') {
      zValue = 1;
      zClass = Z_CLASS.POSITIVE;
    } else if (key === 'textpass' || key === 'text-pass' || key === 'text_pass' || key === 'text-pass-only' || key === 'textpassonly') {
      zValue = 0;
      zClass = Z_CLASS.TEXT_PASS;
    } else {
      throw new RangeError(`${label}: unsupported zClass ${JSON.stringify(raw.zClass)}`);
    }
  } else if (raw.zClass === undefined || raw.zClass === null) {
    zValue = 0;
    zClass = Z_CLASS.ZERO;
  } else {
    throw new TypeError(`${label}: unsupported zClass ${String(raw.zClass)}`);
  }
  const isTextPass = textPassFlag || zClass === Z_CLASS.TEXT_PASS;
  return { zValue, zClass, isTextPass };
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

function samePath(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function pathKey(path) {
  return JSON.stringify(path);
}

function samePackedWords(a, b) {
  return a.word0 === b.word0 && a.word1 === b.word1 && a.word2 === b.word2;
}

function groupTokenPrefix(tokens, count) {
  return pathKey(tokens.slice(0, count));
}

function islandKey(island) {
  return island ? `i${island.kindCode}:${island.slot}` : 'g';
}

function makeFrame(island, groupToken, groupChain) {
  return Object.freeze({
    key: `${groupToken !== null ? `t${groupToken}` : 'n'}@${islandKey(island)}`,
    island: island || null,
    groupToken: groupToken || null,
    groupChain: groupChain ? Object.freeze(groupChain.slice()) : null,
  });
}

function buildTargetFrames(entry, stack) {
  const tokens = entry.groupChain;
  if (entry.islandChain && entry.islandChain.length > 0) {
    return entry.islandChain.map((island, idx) => {
      const token = idx < tokens.length ? groupTokenPrefix(tokens, idx + 1) : null;
      const chain = idx < tokens.length ? tokens.slice(0, idx + 1) : null;
      return makeFrame(island, token, chain);
    });
  }
  if (entry.passIsland) {
    if (tokens.length > 1) {
      const frames = [];
      for (let i = 0; i < tokens.length - 1; i += 1) {
        const prefixKey = groupTokenPrefix(tokens, i + 1);
        const existing = stack && stack[i] && stack[i].groupToken === prefixKey ? stack[i] : null;
        if (existing) {
          frames.push(existing);
        } else {
          const chain = tokens.slice(0, i + 1);
          frames.push(makeFrame(null, prefixKey, chain));
        }
      }
      const lastPrefix = groupTokenPrefix(tokens, tokens.length);
      frames.push(makeFrame(entry.passIsland, lastPrefix, tokens.slice()));
      return frames;
    }
    if (tokens.length === 1) {
      const prefixKey = groupTokenPrefix(tokens, 1);
      return [makeFrame(entry.passIsland, prefixKey, tokens.slice())];
    }
    return [makeFrame(entry.passIsland, null, null)];
  }
  if (tokens.length > 0) {
    const frames = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const prefixKey = groupTokenPrefix(tokens, i + 1);
      frames.push(makeFrame(null, prefixKey, tokens.slice(0, i + 1)));
    }
    return frames;
  }
  return [];
}

function isHardBarrierEntry(entry) {
  if (entry.explicitBarrier !== null || entry.liveBarrier || entry.canvasBarrier) return true;
  if (entry.passIsland && entry.passIsland.kind === 'backdrop') return true;
  if (entry.islandChain && entry.islandChain.some((island) => island.kind === 'backdrop')) return true;
  return false;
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
  const orderPath = normalizeOrderPath(raw.orderPath, `items[${index}].orderPath`, index);
  const zInfo = normalizeZInfo(raw, `items[${index}]`);
  const subOrder = raw.subOrder === undefined ? 0 : requireFiniteNumber(raw.subOrder, `items[${index}].subOrder`);
  const groupChain = normalizeGroupChain(raw.renderGroupChain, `items[${index}].renderGroupChain`);
  const passIsland = normalizePassIsland(raw.passIsland);

  let islandChain = null;
  if (raw.islandChain !== undefined && raw.islandChain !== null) {
    if (!Array.isArray(raw.islandChain)) throw new TypeError(`items[${index}].islandChain: expected array`);
    islandChain = raw.islandChain.map((isl, k) => {
      const normalized = normalizePassIsland(isl);
      if (!normalized) throw new TypeError(`items[${index}].islandChain[${k}]: island must not be null`);
      return normalized;
    });
  }
  const effectiveIsland = passIsland
    || (islandChain && islandChain.length > 0 ? islandChain[islandChain.length - 1] : null);

  let hostId = null;
  if (raw.hostId !== undefined && raw.hostId !== null) hostId = normalizeId(raw.hostId, `items[${index}].hostId`);
  let hostPath = null;
  if (raw.hostPath !== undefined && raw.hostPath !== null) {
    hostPath = normalizeOrderPath(raw.hostPath, `items[${index}].hostPath`, index);
  }

  let explicitSeq = null;
  if (raw.dfsIndex !== undefined && raw.dfsIndex !== null) {
    explicitSeq = requireFiniteNumber(raw.dfsIndex, `items[${index}].dfsIndex`);
  } else if (raw.localOrder !== undefined && raw.localOrder !== null) {
    explicitSeq = requireFiniteNumber(raw.localOrder, `items[${index}].localOrder`);
  }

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
    inputIndex: index,
    id,
    slotId,
    positioned,
    orderPath,
    effectivePath: orderPath,
    zValue: zInfo.zValue,
    zClass: zInfo.zClass,
    isTextPass: zInfo.isTextPass,
    subOrder,
    groupChain,
    groupToken: groupChain.length > 0 ? pathKey(groupChain) : null,
    passIsland: effectiveIsland,
    explicitPassIsland: passIsland,
    islandChain,
    hostId,
    hostPath,
    explicitSeq,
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
    passIsland: effectiveIsland !== null ? effectiveIsland : raw.passIsland,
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

function compareNodeDescriptor(a, b) {
  const ta = a.isTextPass ? 1 : 0;
  const tb = b.isTextPass ? 1 : 0;
  if (ta !== tb) return ta - tb;
  const za = a.zValue === 0 ? 0 : 1;
  const zb = b.zValue === 0 ? 0 : 1;
  if (za !== zb) return za - zb;
  if (a.zValue !== b.zValue) return a.zValue - b.zValue;
  if (a.subOrder !== b.subOrder) return a.subOrder - b.subOrder;
  return compareIds(a.id, b.id);
}

function chooseNodeDescriptor(entries) {
  let best = null;
  for (const candidate of entries) {
    if (!best || compareNodeDescriptor(candidate, best) < 0) best = candidate;
  }
  return best;
}

function prepareSortMetadata(entries) {
  const nodeBuckets = new Map();
  const byId = new Map();
  for (const entry of entries) {
    byId.set(`${typeof entry.id}:${String(entry.id)}`, entry);
    entry.effectivePath = entry.orderPath;
  }

  // Resolve textPass effective path: textPass belongs to its host node even when
  // its orderPath is the host path or collides with a negative-z child path.
  for (const entry of entries) {
    if (!entry.isTextPass) continue;
    if (entry.hostPath) {
      entry.effectivePath = entry.hostPath;
      continue;
    }
    if (entry.hostId !== null) {
      const host = byId.get(`${typeof entry.hostId}:${String(entry.hostId)}`);
      if (host) {
        entry.effectivePath = host.effectivePath || host.orderPath;
        continue;
      }
    }
    let candidatePath = entry.orderPath;
    let resolved = null;
    while (true) {
      const bucket = entries.filter((e) => e !== entry && e.explicitBarrier === null
        && !e.isTextPass && samePath(e.orderPath, candidatePath));
      if (bucket.some((e) => e.zValue === 0)) {
        resolved = candidatePath;
        break;
      }
      if (candidatePath.length === 0) break;
      candidatePath = candidatePath.slice(0, -1);
    }
    entry.effectivePath = resolved || entry.orderPath;
  }

  for (const entry of entries) {
    if (entry.explicitBarrier !== null) continue;
    const key = pathKey(entry.effectivePath);
    let list = nodeBuckets.get(key);
    if (!list) {
      list = [];
      nodeBuckets.set(key, list);
    }
    list.push(entry);
  }
  const nodeDescriptors = new Map();
  for (const [key, list] of nodeBuckets) nodeDescriptors.set(key, chooseNodeDescriptor(list));

  for (const entry of entries) {
    const path = entry.effectivePath;
    const sortKey = [];
    for (let depth = 0; depth < path.length; depth += 1) {
      const prefix = path.slice(0, depth + 1);
      const desc = nodeDescriptors.get(pathKey(prefix)) || null;
      const phase = entryBranchPhase(desc);
      const zKey = (phase === 1 || phase === 4) ? (desc ? desc.zValue : 0) : 0;
      sortKey.push(phase, zKey, prefix[depth]);
    }
    sortKey.push(entry.isTextPass ? 2 : 0);
    sortKey.push(roleRankAtSamePath(entry));
    sortKey.push(entry.subOrder);
    entry.sortKey = sortKey;
  }
  return { nodeDescriptors, byId };
}

function entryBranchPhase(desc) {
  if (!desc) return 3;
  if (desc.zValue < 0) return 1;
  if (desc.zValue > 0) return 4;
  return desc.positioned ? 4 : 3;
}

function roleRankAtSamePath(entry) {
  if (entry.isTextPass) return 2;
  if (entry.zValue < 0) return 1;
  return 0;
}

function compareSortKeys(a, b) {
  const count = Math.min(a.length, b.length);
  for (let i = 0; i < count; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function makeComparator(useExplicitSeq) {
  return (a, b) => {
    if (a.positioned !== b.positioned) return a.positioned ? 1 : -1;
    if (useExplicitSeq) {
      if (a.explicitSeq !== b.explicitSeq) return a.explicitSeq - b.explicitSeq;
    } else {
      const keyCmp = compareSortKeys(a.sortKey, b.sortKey);
      if (keyCmp !== 0) return keyCmp;
    }
    if (a.subOrder !== b.subOrder) return a.subOrder - b.subOrder;
    return compareIds(a.id, b.id);
  };
}

export function compareDrawItems(a, b) {
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') {
    throw new TypeError('compareDrawItems: expected two item objects');
  }
  const make = (raw, index) => {
    const id = raw.id !== undefined ? normalizeId(raw.id, `compareDrawItems[${index}].id`) : index;
    const positioned = raw.positioned === undefined ? false : requireBoolean(raw.positioned, `compareDrawItems[${index}].positioned`);
    const orderPath = normalizeOrderPath(raw.orderPath, `compareDrawItems[${index}].orderPath`, index);
    const zInfo = normalizeZInfo(raw, `compareDrawItems[${index}]`);
    const subOrder = raw.subOrder === undefined ? 0 : requireFiniteNumber(raw.subOrder, `compareDrawItems[${index}].subOrder`);
    const explicitSeq = raw.dfsIndex !== undefined ? requireFiniteNumber(raw.dfsIndex, 'dfsIndex')
      : (raw.localOrder !== undefined ? requireFiniteNumber(raw.localOrder, 'localOrder') : null);
    return {
      raw,
      inputIndex: index,
      id,
      positioned,
      orderPath,
      effectivePath: orderPath,
      zValue: zInfo.zValue,
      zClass: zInfo.zClass,
      isTextPass: zInfo.isTextPass,
      subOrder,
      explicitBarrier: null,
      explicitSeq,
      hostPath: null,
      hostId: null,
    };
  };
  const ea = make(a, 0);
  const eb = make(b, 1);
  const entries = [ea, eb];
  prepareSortMetadata(entries);
  const useExplicitSeq = ea.explicitSeq !== null && eb.explicitSeq !== null;
  return makeComparator(useExplicitSeq)(ea, eb);
}

function frameBarrier(kind, frame) {
  const cmd = {
    kind: 'barrier',
    barrierKind: kind,
    passIslandId: frame.island ? frame.island.passIslandId : 0,
    targetId: frame.island ? frame.island.targetId : 0,
    count: 0,
    instanceIndices: new Uint32Array(0),
  };
  if (frame.island) cmd.passIslandKind = frame.island.kind;
  else if (frame.groupChain) cmd.passIslandKind = 'group';
  if (frame.groupChain) cmd.groupChain = frame.groupChain.slice();
  if (frame.groupToken) cmd.groupToken = frame.groupToken;
  return cmd;
}

function explicitBarrierCommand(barrierKind, island, extra) {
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

  prepareSortMetadata(entries);
  const useExplicitSeq = entries.length > 0 && entries.every((entry) => entry.explicitSeq !== null);
  entries.sort(makeComparator(useExplicitSeq));

  const commands = [];
  let openRun = null;
  let islandStack = [];

  const flushRun = () => {
    if (!openRun) return;
    commands.push(buildDrawCommand('instanced', openRun.entries, openRun.packed, openRun.island, arrayMode));
    openRun = null;
  };

  const closeFrame = (frame) => {
    flushRun();
    commands.push(frameBarrier('pass-island-close', frame));
  };

  const closeAllFrames = () => {
    while (islandStack.length > 0) closeFrame(islandStack.pop());
  };

  const openFramesTo = (frames) => {
    let common = 0;
    while (common < islandStack.length && common < frames.length && islandStack[common].key === frames[common].key) {
      common += 1;
    }
    while (islandStack.length > common) closeFrame(islandStack.pop());
    for (let i = common; i < frames.length; i += 1) {
      flushRun();
      commands.push(frameBarrier('pass-island-open', frames[i]));
      islandStack.push(frames[i]);
    }
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    const hard = isHardBarrierEntry(entry);

    if (hard) {
      flushRun();
      closeAllFrames();
      if (entry.explicitBarrier !== null) {
        const extra = { itemId: entry.id };
        if (entry.slotId !== undefined) extra.slotId = entry.slotId;
        commands.push(explicitBarrierCommand(entry.explicitBarrier, entry.passIsland, extra));
        continue;
      }
      if (entry.liveBarrier || entry.canvasBarrier) {
        const kind = entry.liveBarrier ? 'live' : 'canvas';
        commands.push(buildDrawCommand(kind, [entry], entry.packed, entry.passIsland, arrayMode));
        continue;
      }
      const frames = buildTargetFrames(entry, islandStack);
      openFramesTo(frames);
    } else {
      const frames = buildTargetFrames(entry, islandStack);
      openFramesTo(frames);
    }

    if (entry.single) {
      flushRun();
      commands.push(buildDrawCommand('single', [entry], entry.packed, entry.passIsland, arrayMode));
      continue;
    }
    const topFrameKey = islandStack.length > 0 ? islandStack[islandStack.length - 1].key : '';
    if (
      openRun
      && openRun.topFrameKey === topFrameKey
      && openRun.isTextPass === entry.isTextPass
      && samePackedWords(openRun.packed, entry.packed)
    ) {
      openRun.entries.push(entry);
    } else {
      flushRun();
      openRun = {
        entries: [entry],
        packed: entry.packed,
        island: entry.passIsland,
        topFrameKey,
        isTextPass: entry.isTextPass,
      };
    }
  }
  flushRun();
  closeAllFrames();
  flushRun();

  // drawCalls counts every draw command (instanced/single/canvas/live);
  // batches counts batch segments (instanced + single); barrierCount strictly
  // counts barrier commands (kind === 'barrier'); canvas/live are reported separately.
  const stats = {
    drawCalls: 0,
    instancedDrawCalls: 0,
    instanceCount: 0,
    batches: 0,
    barrierCount: 0,
    singleDrawCalls: 0,
    canvasDrawCalls: 0,
    liveDrawCalls: 0,
    canvasBarrierCount: 0,
    liveBarrierCount: 0,
    hiddenCount,
  };
  for (const cmd of commands) {
    if (cmd.kind === 'barrier') {
      stats.barrierCount += 1;
    } else if (cmd.kind === 'canvas') {
      stats.drawCalls += 1;
      stats.canvasDrawCalls += 1;
      stats.canvasBarrierCount += 1;
      stats.instanceCount += cmd.count;
    } else if (cmd.kind === 'live') {
      stats.drawCalls += 1;
      stats.liveDrawCalls += 1;
      stats.liveBarrierCount += 1;
      stats.instanceCount += cmd.count;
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
