import {
  COMPONENT_KEYS,
  KNOWN_GAME_IDS,
  OPT_IN_MODES,
  OPT_IN_SCHEMA_VERSION,
  deepFreeze,
  resolveComponentOptIn,
  validateOptInConfig,
} from '../../src/opt-in/config.mjs';
import { SLOT_TYPES } from '../../src/runtime/templates.mjs';

export const PLANNER_VERSION = 'opt-in-planner-v1';
export const BUILTIN_EXAMPLE_GAMES = Object.freeze(['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']);
export const DEFAULT_PLANNER_GAME_ID = 'clash-royale';

const IDENT_RE = /^[A-Za-z_$][\w$-]*$/;
const INTRINSIC_WIDTH_ISOLATION_FLAG = 0x01;

const KIND_CODE_TO_TYPE = Object.freeze({
  1: 'text',
  2: 'image',
  3: 'progress',
  4: 'state',
  5: 'visibility',
});

const WRITE_KINDS = Object.freeze([
  'text',
  'attr',
  'class',
  'style',
  'innerHTML',
  'scroll',
  'visibility',
  'progress',
  'state',
]);

const COMPATIBLE_DOM_KINDS = Object.freeze({
  text: Object.freeze(['text']),
  image: Object.freeze(['attr']),
  progress: Object.freeze(['progress', 'style', 'attr']),
  state: Object.freeze(['state', 'class', 'attr']),
  visibility: Object.freeze(['visibility', 'attr', 'class']),
});

const PREFERRED_DOM_KIND = Object.freeze({
  text: 'text',
  progress: 'progress',
  state: 'state',
  visibility: 'visibility',
});

const SLOT_SPEC_ALLOWED_KEYS = Object.freeze([
  'name',
  'type',
  'domKind',
  'attrName',
  'property',
  'prop',
  'selector',
  'target',
  'index',
  'fixedWidth',
  'width',
  'stateMap',
  'valueMap',
  'min',
  'max',
]);

const BUDGET_ALLOWED_KEYS = Object.freeze([
  'maxL3PerWindow',
  'l3WindowMs',
  'windowMs',
  'pinDurationMs',
  'maxFrameMs',
  'maxWallToSettledMs',
]);

function compareCodeUnit(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function compareByKey(keyFn) {
  return (a, b) => compareCodeUnit(keyFn(a), keyFn(b));
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyTrimmed(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function ownHas(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function sanitizeReasonText(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/[A-Za-z]:\\[^\s]+|\/[^\s]+/g, '<path>');
}

function toArrayOrNull(value) {
  return Array.isArray(value) ? value : null;
}

export function deriveRuntimeTemplateId(raw, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  if (typeof raw === 'string') return raw;
  if (!isPlainObject(raw)) return null;
  if (isNonEmptyTrimmed(raw.runtimeTemplateId)) return raw.runtimeTemplateId;
  if (isNonEmptyTrimmed(raw.runtimeId)) return raw.runtimeId;
  if (typeof raw.templateId === 'string' && isNonEmptyTrimmed(raw.templateId)) return raw.templateId;
  if (typeof raw.air1TemplateId === 'string' && isNonEmptyTrimmed(raw.air1TemplateId)) return raw.air1TemplateId;

  const namespace = typeof raw.namespace === 'string' && raw.namespace.trim() !== ''
    ? raw.namespace
    : (typeof opts.namespace === 'string' && opts.namespace.trim() !== '' ? opts.namespace : 'air1');
  const rawIndex = raw.templateIndex !== undefined ? raw.templateIndex : raw.localTemplateIndex;
  const templateIndex = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
  if (isNonEmptyTrimmed(raw.templateSourceId)) {
    if (isNonEmptyTrimmed(raw.variantKey)) {
      return `${namespace}:${raw.templateSourceId}#${raw.variantKey}`;
    }
    return `${namespace}:${raw.templateSourceId}#variantless-i${templateIndex}`;
  }
  if (typeof raw.templateId === 'number' && Number.isInteger(raw.templateId)) {
    return `${namespace}:tpl:${raw.templateId}#i${templateIndex}`;
  }
  if (Number.isInteger(raw.templateKeyU32)) {
    return `${namespace}:key:${raw.templateKeyU32 >>> 0}#i${templateIndex}`;
  }
  return null;
}

function normalizeSlotType(rawSlot) {
  const candidates = [
    rawSlot.slotType,
    rawSlot.type,
    rawSlot.kind,
    rawSlot.slotKind,
    rawSlot.m0aSlotType,
  ];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    if (typeof candidate === 'number' && Number.isInteger(candidate)) {
      if (KIND_CODE_TO_TYPE[candidate]) return KIND_CODE_TO_TYPE[candidate];
      return `unknown-kind-${candidate}`;
    }
    if (typeof candidate !== 'string') return 'unsupported-slot-type';
    const trimmed = candidate.trim();
    if (trimmed === '') continue;
    const lower = trimmed.toLowerCase();
    if (SLOT_TYPES.includes(lower)) return lower;
    if (lower === 'attr' || lower === 'class' || lower === 'style') return `dom:${lower}`;
    const m0aMap = {
      textslot: 'text',
      attrslot: 'state',
      classslot: 'state',
      styleslot: 'progress',
      fragmentslot: 'visibility',
      'list-slot': 'visibility',
    };
    if (m0aMap[lower]) return m0aMap[lower];
    return trimmed;
  }
  return null;
}

function readSlotFlags(rawSlot) {
  if (Number.isInteger(rawSlot.slotFlags)) return rawSlot.slotFlags;
  if (Number.isInteger(rawSlot.flags)) return rawSlot.flags;
  return null;
}

function readIntrinsicWidthIsolation(rawSlot, slotFlags) {
  const fromFlags = slotFlags !== null ? (slotFlags & INTRINSIC_WIDTH_ISOLATION_FLAG) !== 0 : false;
  if (typeof rawSlot.intrinsicWidthIsolation === 'boolean') {
    return { value: rawSlot.intrinsicWidthIsolation, fromFlags };
  }
  return { value: fromFlags, fromFlags };
}

function normalizeDescriptorSlot(rawSlot, position) {
  if (!isPlainObject(rawSlot)) {
    return { name: `__invalid_${position}`, validDescriptor: false, rawType: typeof rawSlot, reason: '槽位描述符不是普通对象' };
  }
  const name = rawSlot.name !== undefined ? rawSlot.name : rawSlot.slotName;
  if (!isNonEmptyTrimmed(name)) {
    return {
      name: typeof name === 'string' ? name : '',
      localIndex: Number.isInteger(rawSlot.localIndex) ? rawSlot.localIndex : (Number.isInteger(rawSlot.localSlotIndex) ? rawSlot.localSlotIndex : position),
      validDescriptor: false,
      rawType: rawSlot.type !== undefined ? rawSlot.type : rawSlot.kind,
      reason: '模板槽名缺失、为空或未 trim',
    };
  }
  const slotFlags = readSlotFlags(rawSlot);
  const iso = readIntrinsicWidthIsolation(rawSlot, slotFlags);
  const rawType = normalizeSlotType(rawSlot);
  const domKindHint = typeof rawType === 'string' && rawType.startsWith('dom:') ? rawType.slice(4) : null;
  const irTypeOverride = SLOT_TYPES.includes(rawSlot.irType) ? rawSlot.irType : (SLOT_TYPES.includes(rawSlot.valueTypeHint) ? rawSlot.valueTypeHint : null);
  const type = domKindHint ? irTypeOverride : rawType;
  const localIndex = Number.isInteger(rawSlot.localIndex)
    ? rawSlot.localIndex
    : (Number.isInteger(rawSlot.localSlotIndex)
      ? rawSlot.localSlotIndex
      : (Number.isInteger(rawSlot.slotLocalIndex) ? rawSlot.slotLocalIndex : position));
  const byteOffset = Number.isInteger(rawSlot.byteOffset)
    ? rawSlot.byteOffset
    : (Number.isInteger(rawSlot.fieldByteOffset) ? rawSlot.fieldByteOffset : null);
  return {
    name,
    localIndex,
    type: domKindHint ? null : type,
    domKindHint,
    targetType: typeof rawSlot.targetType === 'string' ? rawSlot.targetType : null,
    byteOffset,
    slotFlags,
    intrinsicWidthIsolation: iso.value,
    isoFlagBit: iso.fromFlags || iso.value,
    m0aSlotType: typeof rawSlot.m0aSlotType === 'string' ? rawSlot.m0aSlotType : null,
    stateIds: Array.isArray(rawSlot.stateIds) ? rawSlot.stateIds.slice() : undefined,
    ownerNodeLocalIndex: Number.isInteger(rawSlot.ownerNodeLocalIndex) ? rawSlot.ownerNodeLocalIndex : null,
    min: typeof rawSlot.min === 'number' && Number.isFinite(rawSlot.min) && rawSlot.min >= 0 ? rawSlot.min : undefined,
    max: typeof rawSlot.max === 'number' && Number.isFinite(rawSlot.max) && rawSlot.max >= 0 ? rawSlot.max : undefined,
    statePatch: rawSlot.statePatch !== undefined ? rawSlot.statePatch : null,
    fieldName: typeof rawSlot.fieldName === 'string' ? rawSlot.fieldName : null,
    rawDomKind: rawSlot.domKind !== undefined ? rawSlot.domKind : (rawSlot.writeKind !== undefined ? rawSlot.writeKind : null),
    attrName: typeof rawSlot.attrName === 'string' ? rawSlot.attrName : undefined,
    prop: typeof rawSlot.prop === 'string' ? rawSlot.prop : (typeof rawSlot.property === 'string' ? rawSlot.property : undefined),
    selector: typeof rawSlot.selector === 'string' ? rawSlot.selector : undefined,
    stateMap: isPlainObject(rawSlot.stateMap) ? rawSlot.stateMap : undefined,
    valueMap: isPlainObject(rawSlot.valueMap) ? rawSlot.valueMap : undefined,
    validDescriptor: true,
  };
}

function normalizeTemplateRecord(raw, contextLabel, sourceLabel) {
  const label = contextLabel || 'template';
  if (!isPlainObject(raw)) {
    throw new TypeError(`${label} 必须是普通对象（模板描述符）`);
  }
  let rawSlots = null;
  if (Array.isArray(raw.slots)) {
    rawSlots = raw.slots;
  } else if (Array.isArray(raw.descriptors)) {
    rawSlots = raw.descriptors;
  } else if (isPlainObject(raw.slots)) {
    rawSlots = Object.keys(raw.slots).sort(compareCodeUnit).map((key) => {
      const value = raw.slots[key];
      return isPlainObject(value) && value.name === undefined ? { ...value, name: key } : value;
    });
  }

  const runtimeTemplateId = deriveRuntimeTemplateId(raw);
  if (typeof runtimeTemplateId !== 'string' || runtimeTemplateId.trim() === '' || runtimeTemplateId !== runtimeTemplateId.trim()) {
    throw new Error(`${label}: 缺少合法 templateId（字符串或可派生 templateSourceId/templateIndex 的描述符）`);
  }

  const normalizedSlots = rawSlots ? rawSlots.map((s, i) => normalizeDescriptorSlot(s, i)) : [];
  const gameId = typeof raw.gameId === 'string' ? raw.gameId
    : (isPlainObject(raw.metadata) && typeof raw.metadata.gameId === 'string' ? raw.metadata.gameId : undefined);
  const flags = Number.isInteger(raw.flags) ? raw.flags : (Number.isInteger(raw.templateFlags) ? raw.templateFlags : 0);
  const syntheticSlotOffsets = raw.syntheticSlotOffsets === true
    || (isPlainObject(raw.air1) && raw.air1.syntheticSlotOffsets === true)
    || (flags & 0x01) !== 0;

  return {
    runtimeTemplateId,
    gameId,
    templateIndex: Number.isInteger(raw.templateIndex) ? raw.templateIndex : null,
    templateSourceId: typeof raw.templateSourceId === 'string' ? raw.templateSourceId : null,
    variantKey: typeof raw.variantKey === 'string' ? raw.variantKey : null,
    componentShapeKey: typeof raw.componentShapeKey === 'string' ? raw.componentShapeKey
      : (typeof raw.componentShapeKey === 'number' ? String(raw.componentShapeKey) : null),
    tagShapeKey: typeof raw.tagShapeKey === 'string' ? raw.tagShapeKey : null,
    skeletonKey: typeof raw.skeletonKey === 'string' ? raw.skeletonKey : null,
    nodeCount: Number.isInteger(raw.nodeCount) ? raw.nodeCount : (Number.isInteger(raw.skeletonElementCount) ? raw.skeletonElementCount : null),
    flags,
    syntheticSlotOffsets,
    slots: normalizedSlots,
    slotsProvided: rawSlots !== null,
    m0aSlotCounts: isPlainObject(raw.m0aSlotCounts) ? raw.m0aSlotCounts : (isPlainObject(raw.slotCounts) ? raw.slotCounts : null),
    externalDeps: isPlainObject(raw.externalDeps) ? raw.externalDeps : null,
    variationEvidence: Array.isArray(raw.variationEvidence) ? raw.variationEvidence : null,
    sourceLabel: sourceLabel || 'input.templates',
  };
}

function isTemplateLike(value) {
  if (!isPlainObject(value)) return false;
  if (Array.isArray(value.slots) || Array.isArray(value.descriptors) || isPlainObject(value.slots)) return true;
  if (value.templateSourceId !== undefined || value.templateKeyU32 !== undefined) return true;
  if (typeof value.templateId === 'number') return true;
  if (typeof value.templateId === 'string' && Array.isArray(value.fields) && Array.isArray(value.slots)) return true;
  return false;
}

function toTemplateList(value, label, inheritedGameId) {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => toTemplateList(item, `${label}[${i}]`, inheritedGameId));
  }
  if (isTemplateLike(value)) {
    const withGame = inheritedGameId !== undefined && value.gameId === undefined ? { ...value, gameId: inheritedGameId } : value;
    return [normalizeTemplateRecord(withGame, label, label)];
  }
  if (isPlainObject(value)) {
    if (Array.isArray(value.descriptors) && value.descriptors.length > 0 && isTemplateLike(value.descriptors[0])) {
      return toTemplateList(value.descriptors, `${label}.descriptors`, inheritedGameId);
    }
    if (value.templates !== undefined) {
      const nextGameId = typeof value.gameId === 'string' ? value.gameId : inheritedGameId;
      return toTemplateList(value.templates, `${label}.templates`, nextGameId);
    }
    const keys = Object.keys(value).sort(compareCodeUnit);
    const out = [];
    for (const key of keys) {
      const item = value[key];
      const keyGameId = KNOWN_GAME_IDS.includes(key) ? key : inheritedGameId;
      if (Array.isArray(item)) {
        out.push(...toTemplateList(item, `${label}.${key}`, keyGameId));
      } else if (isPlainObject(item)) {
        if (Array.isArray(item.slots) || Array.isArray(item.descriptors)) {
          out.push(...toTemplateList({ ...item, gameId: item.gameId || keyGameId }, `${label}.${key}`, keyGameId));
        } else if (item.templateId !== undefined || item.templateSourceId !== undefined || item.runtimeTemplateId !== undefined) {
          if (typeof item.templateId === 'string') {
            const t = normalizeTemplateRecord({ ...item, gameId: item.gameId || keyGameId }, `${label}.${key}`, label);
            out.push(t);
          } else {
            out.push(...toTemplateList({ ...item, gameId: item.gameId || keyGameId }, `${label}.${key}`, keyGameId));
          }
        } else if (item.templates !== undefined || item.descriptors !== undefined) {
          out.push(...toTemplateList(item, `${label}.${key}`, keyGameId));
        }
      }
    }
    return out;
  }
  throw new TypeError(`${label} 不是可识别的模板描述符集合`);
}

function extractM0aTemplates(m0a, label) {
  if (m0a === undefined || m0a === null) return { templates: [], games: [] };
  const out = [];
  const gameIds = new Set();
  const visitGame = (game, gameHint) => {
    if (!isPlainObject(game)) return;
    const gid = typeof game.id === 'string' ? game.id : (typeof game.gameId === 'string' ? game.gameId : gameHint);
    if (gid) gameIds.add(gid);
    const lists = [];
    if (Array.isArray(game.topTemplates)) lists.push(game.topTemplates);
    if (Array.isArray(game.childTemplates)) lists.push(game.childTemplates);
    for (const list of lists) {
      for (const t of list) {
        if (!isPlainObject(t) || !isNonEmptyTrimmed(t.templateSourceId)) continue;
        out.push(normalizeTemplateRecord({
          ...t,
          gameId: t.gameId || gid,
          templateId: deriveM0aTemplateId(t.templateSourceId, t.variantKey),
          slots: Array.isArray(t.slots) ? t.slots : [],
        }, `${label}.topTemplates`, 'm0a'));
      }
    }
  };

  if (isPlainObject(m0a) && Array.isArray(m0a.games)) {
    for (const game of m0a.games) visitGame(game);
  } else if (Array.isArray(m0a)) {
    for (const game of m0a) {
      if (isPlainObject(game) && (Array.isArray(game.topTemplates) || game.id || game.gameId)) visitGame(game);
      else if (isPlainObject(game) && isNonEmptyTrimmed(game.templateSourceId)) {
        const gid = game.gameId || game.game;
        if (gid) gameIds.add(gid);
        out.push(normalizeTemplateRecord({
          ...game,
          templateId: deriveM0aTemplateId(game.templateSourceId, game.variantKey),
          slots: Array.isArray(game.slots) ? game.slots : [],
        }, `${label}`, 'm0a'));
      }
    }
  } else if (isPlainObject(m0a)) {
    for (const key of Object.keys(m0a).sort(compareCodeUnit)) {
      visitGame(m0a[key], key);
    }
  }
  return { templates: out, games: Array.from(gameIds).sort(compareCodeUnit) };
}

function deriveM0aTemplateId(templateSourceId, variantKey) {
  return isNonEmptyTrimmed(variantKey) ? `m0a:${templateSourceId}#${variantKey}` : `m0a:${templateSourceId}`;
}

function extractM0bSignals(m0bReports) {
  const byShape = new Map();
  if (!Array.isArray(m0bReports)) return byShape;
  for (const report of m0bReports) {
    if (!isPlainObject(report) || !isPlainObject(report.attribution)) continue;
    const groups = report.attribution.templateGroups;
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group) || typeof group.componentShapeKey !== 'string') continue;
      const prev = byShape.get(group.componentShapeKey) || { runtimeNodes: 0, runtimeInstances: 0, gameIds: [] };
      prev.runtimeNodes += Number(group.runtimeNodes) || 0;
      prev.runtimeInstances += Number(group.runtimeInstances) || 0;
      if (typeof report.game === 'string' && !prev.gameIds.includes(report.game)) prev.gameIds.push(report.game);
      byShape.set(group.componentShapeKey, prev);
    }
  }
  return byShape;
}

function buildTemplateIndex(input) {
  const records = [];
  const addList = (value, label) => {
    for (const t of toTemplateList(value, label)) records.push(t);
  };
  addList(input.templates, 'input.templates');
  addList(input.templateDescriptors, 'input.templateDescriptors');
  addList(input.descriptors, 'input.descriptors');

  if (input.air1Manifest !== undefined && input.air1Manifest !== null) {
    addList(input.air1Manifest, 'input.air1Manifest');
  }
  if (input.air1Descriptors !== undefined && input.air1Descriptors !== null) {
    addList(input.air1Descriptors, 'input.air1Descriptors');
  }

  const m0aExtracted = extractM0aTemplates(input.m0aReport, 'input.m0aReport');
  if (input.manifest !== undefined && input.manifest !== null) {
    const manifest = input.manifest;
    if (isPlainObject(manifest) && Array.isArray(manifest.games) && manifest.games.some((g) => isPlainObject(g) && Array.isArray(g.templates) && g.templates.some((t) => isPlainObject(t) && (t.templateSourceId !== undefined || Array.isArray(t.slots))))) {
      const binaryDescriptors = input.templateDescriptors !== undefined ? toTemplateList(input.templateDescriptors, 'input.templateDescriptors') : [];
      for (const game of manifest.games) {
        if (!isPlainObject(game) || !Array.isArray(game.templates)) continue;
        const gameId = game.gameId || game.id;
        const m0aGame = isPlainObject(input.m0aReport) && Array.isArray(input.m0aReport.games)
          ? input.m0aReport.games.find((g) => isPlainObject(g) && (g.id === gameId || g.gameId === gameId))
          : null;
        const enriched = game.templates.map((t) => {
          const m0aTpl = m0aGame && Array.isArray(m0aGame.topTemplates)
            ? m0aGame.topTemplates.find((x) => isPlainObject(x) && x.templateSourceId === t.templateSourceId)
            : null;
          const mergedT = !Array.isArray(t.variationEvidence) && m0aTpl && Array.isArray(m0aTpl.variationEvidence)
            ? { ...t, variationEvidence: m0aTpl.variationEvidence }
            : t;
          return enrichManifestTemplate(mergedT, gameId, binaryDescriptors, manifest);
        });
        addList(enriched, 'input.manifest.templates');
      }
    } else {
      addList(manifest, 'input.manifest');
    }
  }

  const byRuntimeId = new Map();
  const allRecords = [...records];
  for (const record of allRecords) {
    const existing = byRuntimeId.get(record.runtimeTemplateId);
    if (!existing) {
      byRuntimeId.set(record.runtimeTemplateId, { ...record });
      continue;
    }
    const merged = { ...existing };
    const seenNames = new Set(existing.slots.map((s) => s.name));
    for (const s of record.slots) {
      if (!seenNames.has(s.name) || (seenNames.has(s.name) && !existing.slotsProvided && record.slotsProvided)) {
        if (!existing.slotsProvided && record.slotsProvided) {
          merged.slots = merged.slots.filter((x) => x.name !== s.name);
        }
        merged.slots.push(s);
        seenNames.add(s.name);
      }
    }
    if (!existing.slotsProvided && record.slotsProvided) merged.slotsProvided = true;
    for (const field of ['gameId', 'templateSourceId', 'variantKey', 'componentShapeKey', 'tagShapeKey', 'skeletonKey', 'm0aSlotCounts', 'externalDeps', 'variationEvidence']) {
      if (merged[field] === undefined || merged[field] === null) merged[field] = record[field];
    }
    if (record.syntheticSlotOffsets) merged.syntheticSlotOffsets = true;
    byRuntimeId.set(record.runtimeTemplateId, merged);
  }

  const byKey = new Map();
  for (const record of byRuntimeId.values()) {
    record.slots.sort((a, b) => compareCodeUnit(a.name, b.name) || (a.localIndex || 0) - (b.localIndex || 0));
    const keys = new Set([record.runtimeTemplateId]);
    if (record.templateSourceId) {
      keys.add(record.templateSourceId);
      if (record.variantKey) {
        keys.add(`${record.templateSourceId}#${record.variantKey}`);
        keys.add(deriveRuntimeTemplateId({ ...record, namespace: 'air1' }));
        keys.add(deriveRuntimeTemplateId({ ...record, namespace: 'air1' }).replace(/^air1:/, ''));
      }
    }
    if (Number.isInteger(record.templateIndex)) {
      keys.add(`#${record.templateIndex}`);
      keys.add(`index:${record.templateIndex}`);
      if (record.gameId) keys.add(`${record.gameId}#${record.templateIndex}`);
    }
    if (typeof record.componentShapeKey === 'string' && record.componentShapeKey) {
      keys.add(record.componentShapeKey);
      keys.add(`shape:${record.componentShapeKey}`);
    }
    for (const key of keys) {
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(record);
    }
  }

  const m0bByShape = extractM0bSignals(input.m0bReports);
  for (const record of byRuntimeId.values()) {
    if (record.componentShapeKey && m0bByShape.has(record.componentShapeKey)) {
      record.m0bRuntimeNodes = m0bByShape.get(record.componentShapeKey).runtimeNodes;
      record.m0bRuntimeInstances = m0bByShape.get(record.componentShapeKey).runtimeInstances;
    }
  }

  return { byRuntimeId, byKey, allRecords: Array.from(byRuntimeId.values()), m0aGames: m0aExtracted.games, m0bByShape };
}

function inferCompiledIrSlotsFromManifestTemplate(t, manifest) {
  const counts = isPlainObject(t.m0aSlotCounts) ? t.m0aSlotCounts : (isPlainObject(t.slotCounts) ? t.slotCounts : {});
  const order = isPlainObject(manifest) && isPlainObject(manifest.syntheticLayoutRule) && Array.isArray(manifest.syntheticLayoutRule.bucketOrder)
    ? manifest.syntheticLayoutRule.bucketOrder
    : ['TextSlot', 'AttrSlot', 'ClassSlot', 'StyleSlot', 'FragmentSlot'];
  const bucketProj = isPlainObject(manifest) && isPlainObject(manifest.syntheticLayoutRule) && isPlainObject(manifest.syntheticLayoutRule.m0aBucketProjection)
    ? manifest.syntheticLayoutRule.m0aBucketProjection
    : null;

  const items = [];
  for (const m0aType of order) {
    const count = Number.isInteger(counts[m0aType]) ? counts[m0aType] : 0;
    const evList = Array.isArray(t.variationEvidence) ? t.variationEvidence.filter((e) => e && e.slotType === m0aType) : [];
    for (let k = 0; k < count; k += 1) {
      const ev = evList[k] || null;
      const attrName = ev && typeof ev.attrName === 'string' && /^[A-Za-z_:][A-Za-z0-9_:.-]*$/.test(ev.attrName) ? ev.attrName : null;
      items.push({ m0aSlotType: m0aType, ordinal: k, attrName, originalOrdinal: items.length });
    }
  }
  const nodeTotal = Number.isInteger(t.nodeCount) ? t.nodeCount : (Number.isInteger(t.skeletonElementCount) ? t.skeletonElementCount : 1);
  for (const it of items) it.ownerNodeLocalIndex = nodeTotal > 0 ? it.originalOrdinal % nodeTotal : 0;
  items.sort((a, b) => (a.ownerNodeLocalIndex - b.ownerNodeLocalIndex) || (a.originalOrdinal - b.originalOrdinal));

  const nameCounters = new Map();
  return items.map((it, index) => {
    const baseName = it.attrName && it.m0aSlotType === 'AttrSlot'
      ? `AttrSlot_${it.attrName}_${it.ordinal}`
      : `${it.m0aSlotType}_${it.ordinal}`;
    const seenCount = nameCounters.get(baseName) || 0;
    nameCounters.set(baseName, seenCount + 1);
    const name = seenCount === 0 ? baseName : `${baseName}__${seenCount}`;
    const defaultProj = {
      TextSlot: { kind: 'text', targetType: 'u32' },
      AttrSlot: { kind: it.attrName === 'src' ? 'image' : 'state', targetType: 'u32' },
      ClassSlot: { kind: 'state', targetType: 'u32' },
      StyleSlot: { kind: 'progress', targetType: 'f32' },
      FragmentSlot: { kind: 'visibility', targetType: 'u16' },
    }[it.m0aSlotType] || { kind: 'text', targetType: 'u32' };
    const manifestProj = bucketProj && bucketProj[it.m0aSlotType] ? bucketProj[it.m0aSlotType] : null;
    const kind = defaultProj.kind;
    const targetType = (manifestProj && manifestProj.targetType) || defaultProj.targetType;
    return {
      name,
      type: kind,
      targetType,
      slotFlags: 0,
      m0aSlotType: it.m0aSlotType,
      ownerNodeLocalIndex: it.ownerNodeLocalIndex,
      localIndex: index,
      ...(kind === 'progress' || kind === 'visibility' ? { min: 0, max: 1 } : {}),
    };
  });
}

function enrichManifestTemplate(t, gameId, binaryDescriptors, manifest) {
  const base = { ...t, gameId };
  if (!base.templateId || typeof base.templateId === 'number') {
    base.templateId = deriveRuntimeTemplateId({ ...t, gameId });
  }
  const binary = binaryDescriptors.find((d) => d.runtimeTemplateId === base.templateId)
    || binaryDescriptors.find((d) => d.gameId === gameId && d.templateIndex === t.templateIndex);
  if (binary && binary.slotsProvided) {
    const synthetic = Array.isArray(t.syntheticSlotOffsets) ? t.syntheticSlotOffsets : [];
    base.slots = binary.slots.map((s) => {
      const syn = synthetic.find((item) => isPlainObject(item) && item.slotIndex === s.localIndex) || null;
      return {
        ...s,
        localIndex: s.localIndex,
        byteOffset: s.byteOffset !== null ? s.byteOffset : (syn ? syn.byteOffset : undefined),
        m0aSlotType: syn && typeof syn.m0aSlotType === 'string' ? syn.m0aSlotType : s.m0aSlotType,
        slotFlags: s.slotFlags !== null ? s.slotFlags : (syn ? syn.slotFlags : undefined),
      };
    });
    base.slotsProvided = true;
    base.syntheticSlotOffsets = Boolean((manifest && manifest.syntheticSlotOffsets) || t.slotOffsetsMode === 'synthetic-layout-v1' || binary.syntheticSlotOffsets);
  } else if (t.m0aSlotCounts || t.slotCounts) {
    const inferred = inferCompiledIrSlotsFromManifestTemplate(t, manifest);
    const syn = Array.isArray(t.syntheticSlotOffsets) ? t.syntheticSlotOffsets : [];
    base.slots = inferred.map((s, i) => {
      const matched = syn.find((item) => isPlainObject(item) && item.slotIndex === i) || null;
      return {
        ...s,
        byteOffset: matched && Number.isInteger(matched.byteOffset) ? matched.byteOffset : undefined,
      };
    });
    base.slotsProvided = true;
    base.syntheticSlotOffsets = Boolean((manifest && manifest.syntheticSlotOffsets) || t.slotOffsetsMode === 'synthetic-layout-v1' || syn.length > 0);
  }
  return base;
}

function resolveTemplateForCandidate(candidate, candidateIndex, index) {
  const explicitDescriptor = candidate.templateDescriptor || candidate.template || candidate.descriptor;
  if (isPlainObject(explicitDescriptor)) {
    const normalized = normalizeTemplateRecord(explicitDescriptor, `candidates[${candidateIndex}].templateDescriptor`, 'candidate');
    index.byRuntimeId.set(normalized.runtimeTemplateId, { ...index.byRuntimeId.get(normalized.runtimeTemplateId), ...normalized });
    return { record: normalized, resolvedBy: 'candidate.templateDescriptor' };
  }

  const explicitTemplateId = candidate.runtimeTemplateId || candidate.templateId || candidate.templateRef || candidate.air1TemplateId;
  const refs = [];
  if (typeof explicitTemplateId === 'string' && explicitTemplateId.trim() !== '') refs.push(explicitTemplateId);
  else if (typeof explicitTemplateId === 'number' && Number.isInteger(explicitTemplateId)) {
    refs.push(`#${explicitTemplateId}`, `index:${explicitTemplateId}`);
  }
  if (typeof candidate.templateSourceId === 'string' && candidate.templateSourceId.trim() !== '') {
    refs.push(candidate.templateSourceId);
    if (typeof candidate.variantKey === 'string' && candidate.variantKey.trim() !== '') {
      refs.unshift(`${candidate.templateSourceId}#${candidate.variantKey}`);
    }
  }
  if (isNonEmptyTrimmed(candidate.componentShapeKey)) refs.push(`shape:${candidate.componentShapeKey}`, candidate.componentShapeKey);
  if (Number.isInteger(candidate.templateIndex)) {
    refs.push(`index:${candidate.templateIndex}`);
    if (candidate.gameId) refs.push(`${candidate.gameId}#${candidate.templateIndex}`);
  }

  const matches = [];
  const seenMatches = new Set();
  for (const ref of refs) {
    const found = index.byKey.get(ref) || (index.byRuntimeId.has(ref) ? [index.byRuntimeId.get(ref)] : []);
    const candidateMatches = candidate.gameId
      ? found.filter((r) => !r.gameId || r.gameId === candidate.gameId)
      : found;
    for (const r of candidateMatches) {
      if (!seenMatches.has(r.runtimeTemplateId)) {
        seenMatches.add(r.runtimeTemplateId);
        matches.push(r);
      }
    }
    if (matches.length > 0) {
      if (matches.length > 1) {
        const gameMatches = candidate.gameId ? matches.filter((m) => m.gameId === candidate.gameId) : [];
        if (gameMatches.length === 1) return { record: gameMatches[0], resolvedBy: `ref:${ref}` };
        matches.sort(compareByKey((r) => r.runtimeTemplateId));
        return { record: matches[0], resolvedBy: `ref:${ref}`, ambiguous: matches.map((m) => m.runtimeTemplateId) };
      }
      return { record: matches[0], resolvedBy: `ref:${ref}` };
    }
  }

  if (typeof explicitTemplateId === 'string' && isNonEmptyTrimmed(explicitTemplateId)) {
    return {
      record: {
        runtimeTemplateId: explicitTemplateId,
        gameId: candidate.gameId,
        slots: [],
        slotsProvided: false,
        syntheticSlotOffsets: false,
        sourceLabel: 'candidate.templateId-only',
      },
      resolvedBy: 'unresolved-template-id',
    };
  }
  return { record: null, resolvedBy: 'none' };
}

function mergeDefined(base, override) {
  const out = { ...base };
  if (isPlainObject(override)) {
    for (const key of Object.keys(override)) {
      if (override[key] !== undefined) out[key] = override[key];
    }
  }
  return out;
}

function resolveDomKindForSlot(descSlot, requestInfo) {
  const effectiveType = descSlot.type;
  const requestObj = isPlainObject(requestInfo) ? requestInfo : {};
  const requested = requestObj.domKind !== undefined ? requestObj.domKind : requestObj.writeKind;
  const compatible = effectiveType === null || effectiveType === undefined
    ? WRITE_KINDS.filter((k) => k !== 'innerHTML' && k !== 'scroll')
    : (COMPATIBLE_DOM_KINDS[effectiveType] || []);
  if (effectiveType === 'image' && requested === undefined) {
    const fields = mergeDefined(descSlot, requestObj);
    if (!fields.attrName) {
      const attrMatch = /^AttrSlot_([A-Za-z_:][A-Za-z0-9_:.-]*)_[0-9]+(?:__[0-9]+)?$/.exec(descSlot.name);
      if (attrMatch) fields.attrName = attrMatch[1];
      else if (descSlot.m0aSlotType === 'AttrSlot') fields.attrName = 'src';
    }
    if (fields.attrName) return checkDomKindCompatibility(effectiveType, 'attr', fields);
    return { domKind: null, error: `image 槽未提供可映射的 attrName（如 src）或兼容 domKind，且 M20 运行时无默认 image 槽直写方法，保守跳过` };
  }

  if (requested !== undefined) {
    return checkDomKindCompatibility(effectiveType, requested, mergeDefined(descSlot, requestObj));
  }

  if (descSlot.domKindHint) {
    return checkDomKindCompatibility(effectiveType, descSlot.domKindHint, mergeDefined(descSlot, requestObj));
  }

  if (requestObj.attrName !== undefined) {
    return checkDomKindCompatibility(effectiveType, 'attr', mergeDefined(descSlot, requestObj));
  }
  if (requestObj.prop !== undefined) {
    return checkDomKindCompatibility(effectiveType, 'style', mergeDefined(descSlot, requestObj));
  }

  if (effectiveType === 'progress' && descSlot.m0aSlotType === 'StyleSlot' && (descSlot.prop || requestObj.prop || descSlot.property)) {
    return checkDomKindCompatibility(effectiveType, 'style', mergeDefined(descSlot, requestObj));
  }

  const preferred = PREFERRED_DOM_KIND[effectiveType];
  if (preferred && compatible.includes(preferred)) return { domKind: preferred };
  return { domKind: null, error: `slot 类型 '${String(descSlot.type || descSlot.domKindHint || 'unknown')}' 不被 validateSlotSpec / planner 支持` };
}

function checkDomKindCompatibility(type, domKind, fields) {
  if (!WRITE_KINDS.includes(domKind)) {
    return { domKind: null, error: `domKind '${String(domKind)}' 不在 validateSlotSpec 支持的 WRITE_KINDS 内` };
  }
  if (domKind === 'innerHTML' || domKind === 'scroll') {
    return { domKind: null, error: `domKind '${domKind}' 被 validateSlotSpec 明确拒绝（不是 slot kind）` };
  }
  if (type !== null && type !== undefined) {
    const compatible = COMPATIBLE_DOM_KINDS[type] || [];
    if (!compatible.includes(domKind)) {
      return { domKind: null, error: `type '${type}' 与 domKind '${domKind}' 不兼容（兼容列表: ${compatible.join('|') || '无'}）` };
    }
  }
  if (domKind === 'attr') {
    const attrName = fields.attrName || fields.attribute || (typeof fields.name === 'string' && fields.domKindHint === 'attr' ? fields.name : undefined) || fields.property;
    if (!isNonEmptyTrimmed(attrName)) {
      return { domKind: null, error: `domKind 'attr' 缺少合法 attrName 或 property` };
    }
  }
  if (domKind === 'style') {
    const prop = fields.prop || fields.property || (fields.domKindHint === 'style' ? fields.name : undefined);
    if (!isNonEmptyTrimmed(prop)) {
      return { domKind: null, error: `domKind 'style' 缺少合法 prop 或 property` };
    }
  }
  return {
    domKind,
    attrName: domKind === 'attr' ? (fields.attrName || fields.attribute || (fields.domKindHint === 'attr' ? fields.name : undefined) || fields.property) : undefined,
    prop: domKind === 'style' ? (fields.prop || fields.property || (fields.domKindHint === 'style' ? fields.name : undefined)) : undefined,
  };
}

function buildSlotSpecFromDescriptor(descSlot, requestInfo) {
  const dom = resolveDomKindForSlot(descSlot, requestInfo);
  if (!dom.domKind) {
    return { ok: false, code: 'unsupported-slot-kind', reason: dom.error || `槽类型 ${String(descSlot.type)} 不受支持` };
  }

  const spec = { name: descSlot.name };
  if (descSlot.type && SLOT_TYPES.includes(descSlot.type)) spec.type = descSlot.type;
  spec.domKind = dom.domKind;

  if (dom.domKind === 'attr') {
    spec.attrName = dom.attrName;
    if (isPlainObject(requestInfo) && isNonEmptyTrimmed(requestInfo.property)) spec.property = requestInfo.property;
  } else if (dom.domKind === 'style') {
    spec.prop = dom.prop;
    if (isPlainObject(requestInfo) && isNonEmptyTrimmed(requestInfo.property)) spec.property = requestInfo.property;
  }

  const selector = (isPlainObject(requestInfo) && requestInfo.selector !== undefined) ? requestInfo.selector : descSlot.selector;
  if (selector !== undefined) {
    if (!isNonEmptyTrimmed(selector)) return { ok: false, code: 'invalid-slot-field', reason: 'selector 必须是非空且已 trim 的字符串' };
    spec.selector = selector;
  }
  const target = isPlainObject(requestInfo) && requestInfo.target !== undefined ? requestInfo.target : undefined;
  if (target !== undefined) {
    if (!isNonEmptyTrimmed(target)) return { ok: false, code: 'invalid-slot-field', reason: 'target 必须是非空字符串' };
    spec.target = target;
  }

  const indexValue = isPlainObject(requestInfo) && requestInfo.index !== undefined ? requestInfo.index : undefined;
  if (indexValue !== undefined) {
    if (!Number.isInteger(indexValue) || indexValue < 0) return { ok: false, code: 'invalid-slot-field', reason: 'index 必须是非负整数' };
    spec.index = indexValue;
  }

  if (isPlainObject(requestInfo) && requestInfo.fixedWidth !== undefined) {
    if (typeof requestInfo.fixedWidth !== 'boolean') return { ok: false, code: 'invalid-slot-field', reason: 'fixedWidth 必须是 boolean' };
    spec.fixedWidth = requestInfo.fixedWidth;
  }

  const widthValue = isPlainObject(requestInfo) && requestInfo.width !== undefined ? requestInfo.width : undefined;
  if (widthValue !== undefined) {
    if (typeof widthValue !== 'number' || !Number.isFinite(widthValue) || widthValue <= 0) {
      return { ok: false, code: 'invalid-slot-field', reason: 'width 必须是 > 0 的有限数' };
    }
    spec.width = widthValue;
  }

  const minValue = isPlainObject(requestInfo) && requestInfo.min !== undefined
    ? requestInfo.min
    : (descSlot.type === 'progress' && descSlot.min !== undefined ? descSlot.min : undefined);
  const maxValue = isPlainObject(requestInfo) && requestInfo.max !== undefined
    ? requestInfo.max
    : (descSlot.type === 'progress' && descSlot.max !== undefined ? descSlot.max : undefined);
  if (minValue !== undefined) {
    if (typeof minValue !== 'number' || !Number.isFinite(minValue) || minValue < 0) return { ok: false, code: 'invalid-slot-field', reason: 'min 必须是 >= 0 的有限数' };
    spec.min = minValue;
  }
  if (maxValue !== undefined) {
    if (typeof maxValue !== 'number' || !Number.isFinite(maxValue) || maxValue < 0) return { ok: false, code: 'invalid-slot-field', reason: 'max 必须是 >= 0 的有限数' };
    spec.max = maxValue;
  }
  if (minValue !== undefined && maxValue !== undefined && maxValue < minValue) {
    return { ok: false, code: 'invalid-slot-field', reason: `min(${minValue}) > max(${maxValue})` };
  }

  const stateMap = (isPlainObject(requestInfo) && requestInfo.stateMap !== undefined) ? requestInfo.stateMap
    : ((isPlainObject(requestInfo) && requestInfo.valueMap !== undefined) ? requestInfo.valueMap
      : (descSlot.stateMap || descSlot.valueMap));
  if (stateMap !== undefined) {
    const normalizedMap = normalizeStateMap(stateMap);
    if (!normalizedMap.ok) return { ok: false, code: 'invalid-slot-field', reason: normalizedMap.reason };
    if (dom.domKind === 'state' || descSlot.type === 'state') spec.stateMap = normalizedMap.value;
    else spec.valueMap = normalizedMap.value;
  } else if (descSlot.type === 'state' && Array.isArray(descSlot.stateIds) && descSlot.stateIds.length > 0) {
    const map = {};
    for (let i = 0; i < descSlot.stateIds.length; i += 1) map[String(i)] = descSlot.stateIds[i];
    spec.stateMap = map;
  }

  for (const key of Object.keys(spec)) {
    if (!SLOT_SPEC_ALLOWED_KEYS.includes(key)) delete spec[key];
  }
  return { ok: true, spec };
}

function normalizeStateMap(map) {
  if (!isPlainObject(map)) return { ok: false, reason: 'stateMap/valueMap 必须是普通对象' };
  const out = {};
  for (const key of Object.keys(map).sort(compareCodeUnit)) {
    const val = map[key];
    const valid = (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 0xffffffff)
      || typeof val === 'string'
      || typeof val === 'boolean';
    if (!valid) {
      return { ok: false, reason: `stateMap['${key}'] 的值必须是非负 u32 整数、字符串或 boolean` };
    }
    out[key] = val;
  }
  return { ok: true, value: out };
}

function normalizeSlotRequests(candidate) {
  const raw = candidate.slots !== undefined ? candidate.slots
    : (candidate.allowedSlots !== undefined ? candidate.allowedSlots
      : (candidate.requestedSlots !== undefined ? candidate.requestedSlots
        : (candidate.writableSlots !== undefined ? candidate.writableSlots : undefined)));
  const auto = candidate.autoSlots !== undefined ? Boolean(candidate.autoSlots) : raw === undefined;
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new TypeError(`候选组件 '${candidate.componentKey}' 的 slots/allowedSlots 必须是数组`);
  }

  let autoExclude = [];
  if (candidate.excludeSlots !== undefined) {
    if (!Array.isArray(candidate.excludeSlots)) throw new TypeError(`候选组件 '${candidate.componentKey}' 的 excludeSlots 必须是数组`);
    autoExclude = candidate.excludeSlots.map((x) => (typeof x === 'string' ? x : (isPlainObject(x) ? x.name : ''))).filter((x) => typeof x === 'string' && x !== '');
  }

  if (raw === undefined) return { auto, requests: [], invalidRequests: [], excludeSet: new Set(autoExclude) };
  const requests = [];
  const invalidRequests = [];
  const seenRequestedNames = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    let name;
    let info = null;
    if (typeof item === 'string') {
      name = item;
    } else if (isPlainObject(item)) {
      info = item;
      name = item.name !== undefined ? item.name : (item.slotName !== undefined ? item.slotName : item.slot);
    } else {
      invalidRequests.push({ index: i, slotName: String(item), reason: 'slot 请求必须是非空字符串或包含 name 的普通对象', reasonCode: 'invalid-slot-request' });
      continue;
    }

    if (!isNonEmptyTrimmed(name)) {
      invalidRequests.push({
        index: i,
        slotName: typeof name === 'string' ? name : String(name),
        reason: 'slot 名为空、非字符串或首尾含空白（validateSlotSpec 要求 non-empty trimmed string）',
        reasonCode: 'invalid-slot-name',
      });
      continue;
    }

    const nameKey = name;
    if (seenRequestedNames.has(nameKey)) {
      invalidRequests.push({
        index: i,
        slotName: name,
        reason: `slot '${name}' 在候选请求中重复出现（validateSlotSpec 拒绝重复槽名）`,
        reasonCode: 'duplicate-requested-slot',
      });
      continue;
    }
    seenRequestedNames.add(nameKey);
    requests.push({ name, info, index: i });
  }
  requests.sort(compareByKey((r) => r.name));
  return { auto, requests, invalidRequests, excludeSet: new Set(autoExclude) };
}

function hasDynamicClassOrStructure(record, mappedDescSlots, candidate) {
  const reasons = [];
  const explicitDynamicClass = candidate.hasDynamicClass === true
    || candidate.hasComplexSubstructure === true
    || candidate.complexSubstructure === true
    || candidate.dynamicClass === true;
  if (explicitDynamicClass) reasons.push('候选组件显式声明存在动态 class 或复杂子结构');

  const m0aClassCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.ClassSlot || 0) : 0;
  const m0aFragmentCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.FragmentSlot || 0) : 0;
  const m0aStyleCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.StyleSlot || 0) : 0;
  const attrBucketCount = record && record.m0aSlotCounts ? Number(record.m0aSlotCounts.AttrSlot || 0) : 0;

  if (m0aClassCount > 0) reasons.push(`模板 M0a 统计含 ${m0aClassCount} 个 ClassSlot（动态 class 写入）`);
  if (m0aFragmentCount > 0) reasons.push(`模板 M0a 统计含 ${m0aFragmentCount} 个 FragmentSlot（复杂子结构/片段槽）`);
  if (candidate.includeAllM0aBuckets === true && (m0aStyleCount > 0 || attrBucketCount > 0)) {
    reasons.push(`模板含 StyleSlot=${m0aStyleCount}/AttrSlot=${attrBucketCount} 非纯文本桶`);
  }

  for (const slot of mappedDescSlots) {
    if (slot.domKind === 'class' || slot.domKind === 'attr' || slot.domKind === 'style') {
      reasons.push(`目标槽 '${slot.name}' 涉及 ${slot.domKind} 写入，非纯数值/隔离文本写入`);
    }
  }
  return Array.from(new Set(reasons));
}

function evaluateSlotL1(descSlot, spec, requestInfo, componentFixedOuterFrame = false) {
  const req = isPlainObject(requestInfo) ? requestInfo : {};
  if (descSlot.type === 'text') {
    if (!descSlot.isoFlagBit && descSlot.intrinsicWidthIsolation !== true) {
      return { l1Eligible: false, reason: '文本槽 intrinsicWidthIsolation 未证明（slotFlags bit0 === 0）' };
    }
    if (!descSlot.intrinsicWidthIsolation) {
      return { l1Eligible: false, reason: '文本槽 intrinsicWidthIsolation=false，M20 updateTextSlot 将回退 tier 2' };
    }
    const explicitFixedFrame = componentFixedOuterFrame === true
      || req.fixedOuterFrame === true
      || req.fixedFrame === true
      || descSlot.fixedOuterFrame === true
      || (typeof req.fixedFrameWidth === 'number' && Number.isFinite(req.fixedFrameWidth) && req.fixedFrameWidth > 0);
    if (!explicitFixedFrame) {
      return { l1Eligible: false, reason: '文本槽虽声明 intrinsicWidthIsolation，但组件/槽未显式声明固定外框（fixedOuterFrame/fixedFrameWidth），不直接放行 L1' };
    }
    return { l1Eligible: true, reason: `文本槽 slotFlags bit0=1 且组件显式声明固定外框（targetType=${descSlot.targetType || 'unknown'}）` };
  }

  if (descSlot.type === 'progress') {    if (descSlot.m0aSlotType && descSlot.m0aSlotType !== 'StyleSlot' && descSlot.m0aSlotType !== 'ProgressSlot') {
      return { l1Eligible: false, reason: `progress 槽来源于 ${descSlot.m0aSlotType} 桶，非明确数值进度槽` };
    }
    if (spec.domKind && spec.domKind !== 'progress') {
      return { l1Eligible: false, reason: `progress 槽 domKind='${spec.domKind}' 非纯 progress 数值写入` };
    }
    if (descSlot.targetType && descSlot.targetType !== 'f32') {
      return { l1Eligible: false, reason: `progress 槽 targetType=${descSlot.targetType} 不是 M20 要求的 f32` };
    }
    return { l1Eligible: true, reason: 'progress 数值槽目标字段固定（f32 [0,1]），无需改变固有宽度结构' };
  }

  if (descSlot.type === 'visibility') {
    if (spec.domKind !== 'visibility') {
      return { l1Eligible: false, reason: `visibility 槽 domKind='${spec.domKind}' 非直接 visibleFlag 写入` };
    }
    return { l1Eligible: true, reason: 'visibility 槽直接写 u16 visibleFlag（0/1），字段固定' };
  }

  if (spec.domKind === 'class') {
    return { l1Eligible: false, reason: `槽 '${descSlot.name}' 为 class 写入，存在动态样式影响布局风险` };
  }
  return { l1Eligible: false, reason: `槽类型 '${String(descSlot.type || spec.domKind)}' 不属于明确非侵入 L1 数值/隔离文本候选` };
}

function sanitizeComponentExtras(candidate) {
  const out = {};
  if (candidate.fallbackEnabled !== undefined) {
    if (typeof candidate.fallbackEnabled !== 'boolean') throw new TypeError(`候选 '${candidate.componentKey}' fallbackEnabled 必须是 boolean`);
    out.fallbackEnabled = candidate.fallbackEnabled;
  } else {
    out.fallbackEnabled = true;
  }
  if (candidate.knownTemplates !== undefined) {
    out.knownTemplates = sanitizeKnownTemplates(candidate.knownTemplates, candidate.componentKey);
  }
  if (candidate.fragmentSlotName !== undefined) {
    if (!isNonEmptyTrimmed(candidate.fragmentSlotName)) {
      throw new TypeError(`候选 '${candidate.componentKey}' fragmentSlotName 必须是非空且已 trim 的字符串`);
    }
    out.fragmentSlotName = candidate.fragmentSlotName;
  }
  return out;
}

function sanitizeKnownTemplates(knownTemplates, componentKey) {
  if (Array.isArray(knownTemplates)) {
    return knownTemplates
      .map((item, i) => sanitizeKnownTemplateItem(item, `${componentKey}.knownTemplates[${i}]`))
      .filter((x) => x !== null);
  }
  if (isPlainObject(knownTemplates)) {
    const out = {};
    for (const key of Object.keys(knownTemplates).sort(compareCodeUnit)) {
      const item = sanitizeKnownTemplateItem(knownTemplates[key], `${componentKey}.knownTemplates.${key}`);
      if (item !== null) out[key] = item;
    }
    return out;
  }
  throw new TypeError(`候选 '${componentKey}' knownTemplates 必须是数组或普通对象`);
}

function sanitizeKnownTemplateItem(item, label) {
  if (typeof item === 'string') {
    if (item.trim() === '') return null;
    if (item.includes('<')) {
      throw new TypeError(`${label} 为字符串 HTML 时包含不可静态证明安全的标记，planner 仅接受模板 ID 或对象描述（拒绝裸 HTML 字符串）`);
    }
    return item;
  }
  if (!isPlainObject(item)) return null;
  const out = {};
  for (const key of ['templateId', 'skeletonKey', 'componentShapeKey', 'tagShapeKey', 'shapeKey', 'key', 'keyField']) {
    if (typeof item[key] === 'string' && item[key].trim() !== '') out[key] = item[key];
  }
  return Object.keys(out).length > 0 ? out : null;
}

function defaultKnownTemplatesFor(record, runtimeTemplateId) {
  const list = [];
  const addItem = (item) => {
    if (!list.some((x) => JSON.stringify(x) === JSON.stringify(item))) list.push(item);
  };
  if (record && record.componentShapeKey) {
    addItem({
      templateId: runtimeTemplateId,
      componentShapeKey: record.componentShapeKey,
      ...(record.skeletonKey ? { skeletonKey: record.skeletonKey } : {}),
      ...(record.tagShapeKey ? { tagShapeKey: record.tagShapeKey } : {}),
    });
  }
  return list;
}

function sanitizeBudget(rawBudget) {
  if (rawBudget === undefined) return undefined;
  if (!isPlainObject(rawBudget)) throw new TypeError('options.budget / input.budget 必须是普通对象');
  for (const key of Object.keys(rawBudget)) {
    if (!BUDGET_ALLOWED_KEYS.includes(key)) {
      throw new Error(`budget 包含未知字段 '${key}'（validateBudget 仅允许 ${BUDGET_ALLOWED_KEYS.join(', ')}）`);
    }
  }
  const out = {};
  for (const key of BUDGET_ALLOWED_KEYS) {
    if (rawBudget[key] === undefined) continue;
    const value = rawBudget[key];
    if (key === 'maxL3PerWindow') {
      if (!Number.isInteger(value) || value < 0) throw new RangeError(`budget.${key} 必须是非负整数`);
    } else if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new RangeError(`budget.${key} 必须是 > 0 的有限数`);
    }
    out[key] = value;
  }
  return out;
}

function resolveAllowedGames(options, rootInput) {
  const custom = options.allowedGames !== undefined ? options.allowedGames : rootInput.allowedGames;
  if (custom !== undefined) {
    if (!Array.isArray(custom) || custom.length === 0) throw new TypeError('allowedGames 必须是非空数组');
    return Array.from(new Set(custom)).sort(compareCodeUnit);
  }
  return Array.from(KNOWN_GAME_IDS).sort(compareCodeUnit);
}

function extractCandidates(input) {
  const rawCandidates = Array.isArray(input) ? input
    : (isPlainObject(input) ? (input.candidates !== undefined ? input.candidates : (input.components !== undefined ? input.components : undefined)) : undefined);
  if (Array.isArray(rawCandidates)) {
    return rawCandidates.map((item, i) => {
      if (!isPlainObject(item)) throw new TypeError(`candidates[${i}] 必须是普通对象`);
      const key = item.componentKey !== undefined ? item.componentKey : item.key;
      return { ...item, componentKey: key };
    });
  }
  if (isPlainObject(rawCandidates)) {
    return Object.keys(rawCandidates).sort(compareCodeUnit).map((key) => {
      const item = rawCandidates[key];
      if (item === false || item === 'off') return { componentKey: key, mode: 'off' };
      if (!isPlainObject(item)) throw new TypeError(`candidates['${key}'] 必须是普通对象`);
      return { componentKey: key, ...item };
    });
  }
  throw new TypeError('planOptInConfig 需要 input.candidates 数组（或 candidates 对象映射 / 直接传候选数组）');
}

function buildCandidatePlan(candidate, candidateIndex, context) {
  const { options, rootInput, allowedGames, templateIndex, gameId, warnings } = context;
  const componentKey = candidate.componentKey;
  if (!isNonEmptyTrimmed(componentKey)) {
    throw new TypeError(`candidates[${candidateIndex}].componentKey 必须是非空且已 trim 的字符串`);
  }
  if (!IDENT_RE.test(componentKey)) {
    throw new Error(`组件 componentKey '${componentKey}' 不是合法标识符（需匹配 /^[A-Za-z_$][\\w$-]*$/）`);
  }
  if (componentKey === 'enabled') {
    throw new Error(`组件 componentKey 'enabled' 是 validateOptInConfig 保留键，不能用作组件名`);
  }

  const candidateGameId = candidate.gameId !== undefined ? candidate.gameId : gameId;
  if (candidateGameId !== undefined) {
    if (typeof candidateGameId !== 'string' || !allowedGames.includes(candidateGameId)) {
      throw new Error(`候选组件 '${componentKey}' 的 gameId '${String(candidateGameId)}' 不在已知游戏列表（${allowedGames.join(', ')}）内`);
    }
  }

  const desiredModeRaw = candidate.mode !== undefined ? candidate.mode
    : (candidate.desiredMode !== undefined ? candidate.desiredMode
      : (candidate.preferredMode !== undefined ? candidate.preferredMode : 'auto'));
  const desiredMode = desiredModeRaw === 'auto' ? 'auto' : desiredModeRaw;
  if (desiredMode !== 'auto' && !OPT_IN_MODES.includes(desiredMode)) {
    throw new Error(`候选组件 '${componentKey}' 的 mode '${String(desiredMode)}' 非法（支持 ir|reconcile|off|auto）`);
  }

  const resolved = resolveTemplateForCandidate(candidate, candidateIndex, templateIndex);
  const record = resolved.record;
  const runtimeTemplateId = record ? record.runtimeTemplateId : null;
  if (!record || typeof runtimeTemplateId !== 'string' || runtimeTemplateId.trim() === '') {
    throw new Error(`候选组件 '${componentKey}' 无法确定合法 templateId（请提供 templateId、templateSourceId+variantKey、templateIndex 或 templateDescriptor）`);
  }

  const templateIdCollision = context.seenTemplateIds.get(runtimeTemplateId);
  if (templateIdCollision !== undefined) {
    warnings.push(`组件 '${context.componentKeysByTemplate.get(runtimeTemplateId)}' 与 '${componentKey}' 共用 templateId '${runtimeTemplateId}'（配置合法；运行时注册请确保模板 ID 一致）`);
  } else {
    context.seenTemplateIds.set(runtimeTemplateId, componentKey);
    context.componentKeysByTemplate.set(runtimeTemplateId, componentKey);
  }

  const { auto, requests, invalidRequests, excludeSet } = normalizeSlotRequests(candidate);
  if (!auto && requests.length === 0 && invalidRequests.length === 0) {
    // Explicit empty slot whitelist: respected for off, downgraded from ir to reconcile.
  }
  for (const bad of invalidRequests) {
    context.unmappedSlots.push({
      componentKey,
      gameId: candidateGameId || null,
      slotName: bad.slotName,
      index: bad.index,
      reason: bad.reason,
      reasonCode: bad.reasonCode,
      source: 'candidate.slots',
    });
  }

  const templateSlotMap = new Map();
  const duplicateTemplateSlotNames = new Set();
  const descSlots = record.slots || [];
  for (const s of descSlots) {
    if (templateSlotMap.has(s.name)) duplicateTemplateSlotNames.add(s.name);
    else templateSlotMap.set(s.name, s);
  }

  let targetRequests;
  if (auto) {
    targetRequests = descSlots
      .filter((s) => s.validDescriptor && typeof s.name === 'string' && s.name.trim() !== '' && !excludeSet.has(s.name))
      .map((s) => ({ name: s.name, info: null, auto: true }));
    const uniqueByName = new Map();
    for (const req of targetRequests) {
      if (!uniqueByName.has(req.name)) uniqueByName.set(req.name, req);
    }
    targetRequests = Array.from(uniqueByName.values()).sort(compareByKey((r) => r.name));
  } else {
    targetRequests = requests;
  }

  const mappedSpecs = [];
  const mappedInfo = [];
  const mappedDescSlots = [];
  const seenMappedNames = new Set();
  const slotDecisions = [];

  for (const req of targetRequests) {
    const slotName = req.name;
    if (duplicateTemplateSlotNames.has(slotName)) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: `模板描述符中槽名 '${slotName}' 重复，无法无歧义映射`,
        reasonCode: 'ambiguous-template-slot',
        source: 'template.slots',
      });
      continue;
    }
    const descSlot = templateSlotMap.get(slotName);
    if (!descSlot || !descSlot.validDescriptor) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: descSlot ? descSlot.reason : `槽名 '${slotName}' 在模板 '${runtimeTemplateId}' 的描述符中不存在`,
        reasonCode: descSlot ? 'invalid-template-slot' : 'slot-not-found',
        source: 'candidate.slots',
        ...(req.info && req.info.type !== undefined ? { requestedType: req.info.type } : {}),
      });
      continue;
    }

    if (isPlainObject(req.info)) {
      const requestAllowedKeys = [
        'name', 'slotName', 'slot', 'type', 'irType', 'domKind', 'writeKind', 'attrName', 'attribute',
        'prop', 'property', 'selector', 'target', 'index', 'fixedWidth', 'width', 'stateMap', 'valueMap',
        'min', 'max', 'fixedOuterFrame', 'fixedFrame', 'fixedFrameWidth',
      ];
      for (const field of Object.keys(req.info)) {
        if (!requestAllowedKeys.includes(field)) {
          warnings.push(`组件 '${componentKey}' 槽 '${slotName}' 请求字段 '${field}' 不在 SLOT_SPEC_KEYS 内，已忽略以防 validateOptInConfig 拒绝`);
        }
      }
    }

    if (isPlainObject(req.info) && req.info.type !== undefined && req.info.type !== descSlot.type) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: `请求的 type '${String(req.info.type)}' 与模板槽 '${slotName}' 的实际类型 '${String(descSlot.type)}' 不一致`,
        reasonCode: 'slot-type-mismatch',
        source: 'candidate.slots',
        templateType: descSlot.type,
      });
      continue;
    }

    const built = buildSlotSpecFromDescriptor(descSlot, req.info);
    if (!built.ok) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        type: descSlot.type,
        domKind: req.info && req.info.domKind !== undefined ? req.info.domKind : (descSlot.rawDomKind || null),
        reason: built.reason,
        reasonCode: built.code,
        source: 'candidate.slots',
      });
      slotDecisions.push({ name: slotName, mapped: false, reasonCode: built.code });
      continue;
    }

    if (seenMappedNames.has(slotName)) {
      context.unmappedSlots.push({
        componentKey,
        gameId: candidateGameId || null,
        slotName,
        reason: `映射结果产生重复槽名 '${slotName}'，已跳过`,
        reasonCode: 'duplicate-mapped-slot',
        source: 'planner',
      });
      continue;
    }

    seenMappedNames.add(slotName);
    mappedSpecs.push(built.spec);
    mappedDescSlots.push(descSlot);
    const l1Eval = evaluateSlotL1(descSlot, built.spec, req.info, candidate.fixedOuterFrame === true || candidate.hasFixedOuterFrame === true);
    mappedInfo.push({ spec: built.spec, descSlot, requestInfo: req.info, l1Eval });
    slotDecisions.push({ name: slotName, mapped: true, type: descSlot.type, l1Eligible: l1Eval.l1Eligible });
  }

  mappedSpecs.sort(compareByKey((s) => s.name));
  mappedInfo.sort((a, b) => compareCodeUnit(a.spec.name, b.spec.name));

  const structureReasons = hasDynamicClassOrStructure(record, mappedSpecs, candidate);
  if (!record.slotsProvided && !isPlainObject(candidate.templateDescriptor)) {
    structureReasons.push('仅有 templateId 未提供模板槽位描述符（无法从模板包核实 intrinsicWidthIsolation/动态子结构）');
  }
  if (record.syntheticSlotOffsets) {
    structureReasons.push('模板为 synthetic-layout-v1 合成槽偏移（flags bit0 或 manifest.syntheticSlotOffsets），非真实烘焙布局偏移');
  }
  if (record.externalDeps) {
    const ancestorClasses = Array.isArray(record.externalDeps.externalAncestorClasses) ? record.externalDeps.externalAncestorClasses.length : 0;
    const cssVars = Array.isArray(record.externalDeps.cssVarsUsed) ? record.externalDeps.cssVarsUsed.length : 0;
    if (ancestorClasses > 0 || cssVars > 0) {
      structureReasons.push(`M0a 外部 CSS 依赖未隔离（externalAncestorClasses=${ancestorClasses}, cssVarsUsed=${cssVars}）`);
    }
  }
  if (candidate.intrinsicWidthIsolationProven === false) {
    structureReasons.push('候选显式声明 intrinsicWidthIsolationProven=false');
  }

  const uniqueStructureReasons = Array.from(new Set(structureReasons));
  const allMappedL1Eligible = mappedInfo.length > 0 && mappedInfo.every((item) => item.l1Eval.l1Eligible);
  const hasExplicitFixedOuterFrame = candidate.fixedOuterFrame === true || candidate.hasFixedOuterFrame === true;

  let l1Allowed;
  let recommendedMode;
  let l1Reason;
  const downgradeReasons = [];

  if (mappedSpecs.length === 0) {
    l1Allowed = false;
    recommendedMode = 'reconcile';
    l1Reason = '无成功映射的 IR 槽位，不具备 IR 直写条件，保守建议 reconcile';
    downgradeReasons.push(l1Reason);
  } else if (allMappedL1Eligible && uniqueStructureReasons.length === 0) {
    l1Allowed = true;
    recommendedMode = 'ir';
    const kinds = Array.from(new Set(mappedInfo.map((x) => x.spec.type))).sort(compareCodeUnit).join(',');
    l1Reason = `全部 ${mappedSpecs.length} 个目标槽均满足非侵入 L1 条件（${kinds}；文本槽均 bit0=1 且有固定外框），且无动态类/复杂子结构未决项`;
  } else {
    l1Allowed = false;
    recommendedMode = 'reconcile';
    const reasons = [];
    for (const item of mappedInfo) {
      if (!item.l1Eval.l1Eligible) reasons.push(`槽 '${item.spec.name}': ${item.l1Eval.reason}`);
    }
    reasons.push(...uniqueStructureReasons);
    if (hasExplicitFixedOuterFrame && uniqueStructureReasons.some((r) => r.includes('文本槽虽声明'))) {
      reasons.push('组件已声明固定外框，但部分目标文本槽仍缺 slotFlags bit0');
    }
    l1Reason = Array.from(new Set(reasons)).join('；') || '未满足全部 L1 准入条件，保守关闭 L1';
    downgradeReasons.push(l1Reason);
  }

  if (options.forceL1Allowed === false) {
    l1Allowed = false;
    if (recommendedMode === 'ir') recommendedMode = 'reconcile';
  }

  let finalMode;
  let effectiveL1Allowed = l1Allowed;
  const modeNotes = [];

  if (desiredMode === 'off') {
    finalMode = 'off';
    effectiveL1Allowed = false;
    modeNotes.push('用户显式指定 mode=off，组件保持关闭');
  } else if (desiredMode === 'auto') {
    finalMode = recommendedMode;
    if (finalMode === 'reconcile') {
      modeNotes.push(`auto 保守推荐 mode='reconcile'、l1Allowed=false：${l1Reason}`);
    } else {
      modeNotes.push(`auto 推荐 mode='ir'：${l1Reason}`);
    }
  } else if (desiredMode === 'reconcile') {
    finalMode = 'reconcile';
    if (candidate.l1Allowed !== undefined) {
      if (typeof candidate.l1Allowed !== 'boolean') throw new TypeError(`候选 '${componentKey}' l1Allowed 必须是 boolean`);
      effectiveL1Allowed = candidate.l1Allowed && l1Allowed;
      if (candidate.l1Allowed === true && effectiveL1Allowed !== true) {
        modeNotes.push(`用户请求 l1Allowed=true，但未通过 L1 准入（${l1Reason}），已强制 l1Allowed=false`);
      }
    } else if (!l1Allowed) {
      effectiveL1Allowed = false;
    }
    modeNotes.push('用户显式指定 mode=reconcile，予以保留');
  } else {
    finalMode = 'ir';
    if (!l1Allowed) {
      effectiveL1Allowed = false;
      if (candidate.preserveIrMode !== false || options.preserveExplicitIr !== false) {
        modeNotes.push(`用户显式指定 mode=ir，按请求保留 mode='ir'，但强制降级 l1Allowed=false（原因：${l1Reason}）`);
        warnings.push(`组件 '${componentKey}' 请求 mode='ir' 但未满足 L1 准入，已设 l1Allowed=false（${l1Reason}）`);
      } else {
        finalMode = 'reconcile';
        modeNotes.push(`用户请求 mode='ir' 但未满足 L1 准入，按 preserveExplicitIr=false 降级为 mode='reconcile'、l1Allowed=false`);
      }
    } else {
      effectiveL1Allowed = candidate.l1Allowed === undefined ? true : Boolean(candidate.l1Allowed);
      modeNotes.push(`用户显式指定 mode='ir' 且槽位满足 L1 候选条件，l1Allowed=${effectiveL1Allowed}`);
    }
  }

  if (mappedSpecs.length === 0 && finalMode === 'ir') {
    finalMode = 'reconcile';
    effectiveL1Allowed = false;
    modeNotes.push('mode=ir 要求 slots 非空（validateOptInConfig 约束），因 0 个槽可映射已自动降级为 mode=reconcile');
  }

  const slotsField = candidate.includeSlotsOnOff === true || finalMode !== 'off'
    ? mappedSpecs.map((spec) => ({ ...spec }))
    : [];

  const extras = sanitizeComponentExtras(candidate);
  const knownTemplates = extras.knownTemplates !== undefined
    ? extras.knownTemplates
    : (finalMode === 'off' ? undefined : defaultKnownTemplatesFor(record, runtimeTemplateId));

  const entry = {
    templateId: runtimeTemplateId,
    slots: slotsField,
    mode: finalMode,
    l1Allowed: effectiveL1Allowed,
    fallbackEnabled: extras.fallbackEnabled,
  };
  if (knownTemplates !== undefined && (Array.isArray(knownTemplates) ? knownTemplates.length > 0 : Object.keys(knownTemplates).length > 0 || finalMode === 'reconcile')) {
    entry.knownTemplates = knownTemplates;
  }
  if (extras.fragmentSlotName !== undefined) entry.fragmentSlotName = extras.fragmentSlotName;

  for (const key of Object.keys(entry)) {
    if (!COMPONENT_KEYS.includes(key)) delete entry[key];
  }

  const componentReport = {
    componentKey,
    gameId: candidateGameId || gameId || null,
    templateId: runtimeTemplateId,
    templateResolvedBy: resolved.resolvedBy,
    ...(resolved.ambiguous ? { ambiguousTemplates: resolved.ambiguous.slice().sort(compareCodeUnit) } : {}),
    desiredMode,
    mode: finalMode,
    recommendedMode,
    l1Allowed: effectiveL1Allowed,
    l1Recommended: l1Allowed,
    l1Reason,
    reasons: modeNotes,
    downgradeReasons,
    mappedSlotCount: mappedSpecs.length,
    requestedSlotCount: auto ? descSlots.length : requests.length + invalidRequests.length,
    autoSlots: auto,
    mappedSlots: mappedInfo.map((item) => ({
      name: item.spec.name,
      type: item.spec.type,
      domKind: item.spec.domKind,
      intrinsicWidthIsolation: Boolean(item.descSlot.intrinsicWidthIsolation),
      slotFlags: item.descSlot.slotFlags,
      l1Eligible: item.l1Eval.l1Eligible,
      l1Reason: item.l1Eval.reason,
      m0aSlotType: item.descSlot.m0aSlotType,
    })),
    templateFacts: record ? {
      slotOffsetsMode: record.syntheticSlotOffsets ? 'synthetic-layout-v1' : 'declared',
      slotCount: (record.slots || []).length,
      m0aSlotCounts: record.m0aSlotCounts || undefined,
      ...(record.m0bRuntimeNodes !== undefined ? { m0bRuntimeNodes: record.m0bRuntimeNodes, m0bRuntimeInstances: record.m0bRuntimeInstances } : {}),
      dynamicStructureSignals: uniqueStructureReasons,
      sourceLabel: record.sourceLabel,
    } : undefined,
  };

  if (componentReport.templateFacts && componentReport.templateFacts.m0aSlotCounts === undefined) {
    delete componentReport.templateFacts.m0aSlotCounts;
  }
  if (resolved.ambiguous) {
    warnings.push(`组件 '${componentKey}' 的模板引用存在多个候选（${resolved.ambiguous.join(', ')}），已按 code-unit 序确定性选择 '${runtimeTemplateId}'`);
  }

  return { entry, report: componentReport, candidateGameId: candidateGameId || gameId };
}

function buildBuiltinCandidates(input, gameId, templateIndex) {
  const resolvedGameId = gameId || (isPlainObject(input) ? input.gameId : undefined) || DEFAULT_PLANNER_GAME_ID;
  if (!KNOWN_GAME_IDS.includes(resolvedGameId)) {
    throw new Error(`--builtin-example 的 gameId '${String(resolvedGameId)}' 不在 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）中`);
  }
  const gameRecords = templateIndex.allRecords.filter((r) => !r.gameId || r.gameId === resolvedGameId);
  const withSlots = gameRecords.filter((r) => r.slotsProvided && r.slots.some((s) => s.validDescriptor));
  withSlots.sort((a, b) => {
    const hotA = a.m0bRuntimeNodes || 0;
    const hotB = b.m0bRuntimeNodes || 0;
    if (hotA !== hotB) return hotB - hotA;
    const diff = b.slots.length - a.slots.length;
    if (diff !== 0) return diff;
    return compareCodeUnit(a.runtimeTemplateId, b.runtimeTemplateId);
  });

  const candidates = [];
  const usedTemplates = new Set();
  const maxCandidates = 4;
  for (let i = 0; i < withSlots.length && candidates.length < maxCandidates; i += 1) {
    const record = withSlots[i];
    if (usedTemplates.has(record.runtimeTemplateId)) continue;
    usedTemplates.add(record.runtimeTemplateId);
    const key = `comp_${resolvedGameId.replace(/-/g, '_')}_${candidates.length}`;
    candidates.push({
      componentKey: key,
      gameId: resolvedGameId,
      templateId: record.runtimeTemplateId,
      mode: 'auto',
    });
  }

  if (candidates.length === 0 && templateIndex.allRecords.length > 0) {
    const fallback = templateIndex.allRecords.slice().sort(compareByKey((r) => r.runtimeTemplateId))[0];
    candidates.push({
      componentKey: `comp_${resolvedGameId.replace(/-/g, '_')}_0`,
      gameId: resolvedGameId,
      templateId: fallback.runtimeTemplateId,
      mode: 'auto',
    });
  }

  return { gameId: resolvedGameId, candidates };
}

export function buildBuiltinExample(input, options = {}) {
  const rootInput = isPlainObject(input) ? input : {};
  const index = buildTemplateIndex(rootInput);
  return buildBuiltinCandidates(rootInput, options.gameId || rootInput.gameId, index);
}

export function planOptInConfig(input, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const rootInput = isPlainObject(input) ? input : (Array.isArray(input) ? {} : null);
  if (!Array.isArray(input) && !rootInput) {
    throw new TypeError('planOptInConfig: input 必须是候选配置对象或候选数组');
  }

  const allowedGames = resolveAllowedGames(opts, rootInput || {});
  let gameId = opts.gameId !== undefined ? opts.gameId : (rootInput ? rootInput.gameId : undefined);

  const templateIndex = buildTemplateIndex(rootInput || {});

  if (opts.builtinExample !== undefined && opts.builtinExample !== false) {
    const builtinName = opts.builtinExample === true ? (gameId || DEFAULT_PLANNER_GAME_ID) : opts.builtinExample;
    const builtin = buildBuiltinCandidates(rootInput || {}, builtinName, templateIndex);
    gameId = builtin.gameId;
  }

  const resolvedGameId = gameId !== undefined ? gameId : DEFAULT_PLANNER_GAME_ID;
  if (typeof resolvedGameId !== 'string' || !allowedGames.includes(resolvedGameId)) {
    throw new Error(`未知 gameId '${String(resolvedGameId)}'，必须属于 KNOWN_GAME_IDS（${KNOWN_GAME_IDS.join(', ')}）`);
  }

  let candidates;
  if (Array.isArray(input)) {
    candidates = extractCandidates(input);
  } else if (rootInput.candidates !== undefined || rootInput.components !== undefined) {
    candidates = extractCandidates(rootInput);
  } else if (opts.builtinExample) {
    candidates = buildBuiltinCandidates(rootInput, resolvedGameId, templateIndex).candidates;
  } else {
    candidates = extractCandidates(rootInput);
  }

  const enabledGamesInput = opts.enabledGames !== undefined ? opts.enabledGames
    : (rootInput.enabledGames !== undefined ? rootInput.enabledGames : [resolvedGameId]);
  if (!Array.isArray(enabledGamesInput)) {
    throw new TypeError('enabledGames 必须是数组');
  }
  const enabledGames = Array.from(new Set(enabledGamesInput)).sort(compareCodeUnit);
  if (enabledGames.length === 0) throw new Error('enabledGames 不能为空数组（至少启用一个 KNOWN_GAME_IDS 中的游戏）');
  for (const gid of enabledGames) {
    if (typeof gid !== 'string' || !allowedGames.includes(gid)) {
      throw new Error(`enabledGames 包含未知 gameId '${String(gid)}'（不在 KNOWN_GAME_IDS / allowedGames 内）`);
    }
  }

  const enabled = opts.enabled !== undefined ? Boolean(opts.enabled) : (rootInput.enabled !== undefined ? Boolean(rootInput.enabled) : true);
  const budget = sanitizeBudget(opts.budget !== undefined ? opts.budget : rootInput.budget);

  const seenKeys = new Set();
  const duplicates = [];
  for (const candidate of candidates) {
    const key = candidate.componentKey;
    if (typeof key === 'string' && seenKeys.has(key)) duplicates.push(key);
    if (typeof key === 'string') seenKeys.add(key);
  }
  if (duplicates.length > 0) {
    const uniqueDuplicates = Array.from(new Set(duplicates)).sort(compareCodeUnit);
    throw new Error(`候选组件 componentKey 重复/冲突：${uniqueDuplicates.map((k) => `'${k}'`).join(', ')}`);
  }

  const unmappedSlots = [];
  const warnings = [];
  const componentReports = [];
  const rawComponents = {};
  const context = {
    options: opts,
    rootInput,
    allowedGames,
    templateIndex,
    gameId: resolvedGameId,
    unmappedSlots,
    warnings,
    seenTemplateIds: new Map(),
    componentKeysByTemplate: new Map(),
  };

  const orderedCandidates = candidates.slice().sort((a, b) => {
    const ka = typeof a.componentKey === 'string' ? a.componentKey : '';
    const kb = typeof b.componentKey === 'string' ? b.componentKey : '';
    return compareCodeUnit(ka, kb);
  });

  for (let i = 0; i < orderedCandidates.length; i += 1) {
    const planned = buildCandidatePlan(orderedCandidates[i], i, context);
    rawComponents[planned.entry.componentKey || orderedCandidates[i].componentKey] = planned.entry;
    componentReports.push(planned.report);
  }

  unmappedSlots.sort((a, b) => compareCodeUnit(a.componentKey || '', b.componentKey || '') || compareCodeUnit(String(a.slotName), String(b.slotName)) || (a.index || 0) - (b.index || 0));
  warnings.sort(compareCodeUnit);

  const sortedComponents = {};
  for (const key of Object.keys(rawComponents).sort(compareCodeUnit)) {
    sortedComponents[key] = rawComponents[key];
  }

  const config = {
    version: OPT_IN_SCHEMA_VERSION,
    enabled,
    enabledGames,
    components: sortedComponents,
  };
  if (enabledGames.length === 1 && enabledGames[0] === resolvedGameId) {
    config.gameId = resolvedGameId;
  }
  if (budget !== undefined) config.budget = budget;

  const validated = validateOptInConfig(config, { allowedGames });
  const resolvedChecks = [];
  const sortedGids = enabledGames.slice().sort(compareCodeUnit);
  for (const key of Object.keys(sortedComponents)) {
    const component = sortedComponents[key];
    const effectiveGame = component.mode === 'off' ? resolvedGameId : (sortedGids.includes(resolvedGameId) ? resolvedGameId : sortedGids[0] || resolvedGameId);
    const r = resolveComponentOptIn(validated, effectiveGame, key);
    resolvedChecks.push({
      componentKey: key,
      gameId: effectiveGame,
      engaged: r.engaged,
      mode: r.mode,
      l1Allowed: r.l1Allowed,
      reason: r.reason,
      status: r.status,
    });
  }

  const modeSummary = { ir: 0, reconcile: 0, off: 0 };
  for (const c of componentReports) modeSummary[c.mode] = (modeSummary[c.mode] || 0) + 1;

  const report = {
    plannerVersion: PLANNER_VERSION,
    gameId: resolvedGameId,
    enabledGames,
    validation: {
      validateOptInConfigPassed: true,
      schemaVersion: validated.version,
      enabled: validated.enabled,
    },
    summary: {
      candidateCount: candidates.length,
      plannedComponentCount: componentReports.length,
      mappedSlotCount: componentReports.reduce((acc, c) => acc + c.mappedSlotCount, 0),
      unmappedSlotCount: unmappedSlots.length,
      l1AllowedComponentCount: componentReports.filter((c) => c.l1Allowed === true).length,
      modeCounts: modeSummary,
    },
    components: componentReports,
    unmappedSlots,
    warnings: Array.from(new Set(warnings)).sort(compareCodeUnit),
    resolution: resolvedChecks,
  };

  const result = deepFreeze({ config, report });
  return JSON.parse(JSON.stringify(result));
}

export { KNOWN_GAME_IDS, OPT_IN_SCHEMA_VERSION };
