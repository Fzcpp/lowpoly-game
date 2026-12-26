/**
 * Live VirtualDocument <-> AIR1 assembly document synchronization for air-web-boot.
 *
 * `createAir1RuntimeAssembly` always builds its own VirtualDocument from the serialized
 * HTML snapshot. Game scripts, however, keep mutating the webhost document after init.
 * This module keeps the rendered assembly document mirrored from the live document:
 *
 * - bidirectionally pairs live nodes with their assembly counterparts (skipping
 *   `<style>` elements, which are stripped from the assembly snapshot and travel through
 *   the compiled CSS rule set instead);
 * - consumes live document dirty batches (`{ node, mask }`) and mirrors attribute /
 *   class / inline-style / pseudo-state / text / child-list changes onto the paired
 *   assembly nodes, creating (cloned) assembly mirrors for nodes added after init;
 * - returns the assembly-node dirty records so the caller forwards them to
 *   `runtime.handleDirty(...)`, forcing style/layout/render-plan refreshes;
 * - wraps the assembly `StyleResolver.resolveTree` / `resolveDirty` methods to inject a
 *   live `pseudoStates` source (`:hover` / `:focus` / `:active`) and to copy resolved
 *   `StyleRecord`s back onto the paired live nodes (`node.styleRecord`), which
 *   `air-input` hit testing and layout pairing read.
 *
 * Pure JS: zero Node imports, zero bare host globals.
 */

import { DIRTY } from '../air-contracts/vnode-contract.mjs';
import { adoptInto } from '../air-vnode/nodes.mjs';

const REFLECTED_FIELDS = Object.freeze([
  '_value', '_checked', '_hidden', '_disabled', '_scrollLeft', '_scrollTop',
  '_imgComplete', '_naturalWidth', '_naturalHeight',
]);

function tagLowerOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

function shouldMirror(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return tagLowerOf(node) !== 'style';
  return node.nodeType === 3 || node.nodeType === 8;
}

function nodesCompatible(liveNode, asmNode) {
  if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return false;
  if (liveNode.nodeType !== asmNode.nodeType) return false;
  if (liveNode.nodeType === 1) return tagLowerOf(liveNode) === tagLowerOf(asmNode);
  return true;
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function styleEntriesEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const ea = a[i];
    const eb = b[i];
    if (!Array.isArray(ea) || !Array.isArray(eb)) return false;
    if (ea[0] !== eb[0] || ea[1] !== eb[1] || (ea[2] || '') !== (eb[2] || '')) return false;
  }
  return true;
}

function cloneNodeDeep(liveNode) {
  if (!liveNode || typeof liveNode.cloneNode !== 'function') return null;
  return liveNode.cloneNode(true);
}

function removeStyleDescendants(node) {
  if (!node || !Array.isArray(node.childNodes)) return;
  let changed = false;
  const kept = [];
  for (let i = 0; i < node.childNodes.length; i += 1) {
    const child = node.childNodes[i];
    if (!shouldMirror(child)) {
      changed = true;
      continue;
    }
    removeStyleDescendants(child);
    kept.push(child);
  }
  if (changed || kept.length !== node.childNodes.length) {
    node.childNodes = kept;
    for (let i = 0; i < kept.length; i += 1) kept[i].parentNode = node;
  }
}

function adoptDocument(node, doc) {
  adoptInto(node, doc);
}

function isConnectedTo(node, root) {
  if (!node || !root) return false;
  let cur = node;
  let guard = 0;
  while (cur && guard < 100000) {
    if (cur === root) return true;
    cur = cur.parentNode;
    guard += 1;
  }
  return false;
}

/**
 * Create the document synchronizer.
 * @param {{ liveDoc: object, assemblyDoc: object }} options
 */
export function createDocumentSync(options = {}) {
  const liveDoc = options.liveDoc || null;
  const assemblyDoc = options.assemblyDoc || null;
  if (!liveDoc || typeof liveDoc !== 'object' || !assemblyDoc || typeof assemblyDoc !== 'object') {
    throw new TypeError('createDocumentSync requires { liveDoc, assemblyDoc }');
  }

  let liveToAsm = new WeakMap();
  let asmToLive = new WeakMap();
  let paired = 0;
  const wrappedResolverMethods = [];
  const stats = { pairedNodes: 0, syncedRecords: 0, createdNodes: 0, syncBatches: 0, styleRecords: 0, resolverWrapped: false };

  function pairNodes(liveNode, asmNode) {
    if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return false;
    const existing = liveToAsm.get(liveNode);
    if (existing === asmNode) return false;
    if (existing && existing !== asmNode) {
      const oldLive = asmToLive.get(existing);
      if (oldLive === liveNode) asmToLive.delete(existing);
    } else {
      paired += 1;
    }
    const previousLive = asmToLive.get(asmNode);
    if (previousLive && previousLive !== liveNode) liveToAsm.delete(previousLive);
    liveToAsm.set(liveNode, asmNode);
    asmToLive.set(asmNode, liveNode);
    return true;
  }

  function pairSubtree(liveParent, asmParent) {
    const liveKids = Array.isArray(liveParent.childNodes) ? liveParent.childNodes : [];
    const asmKids = Array.isArray(asmParent.childNodes) ? asmParent.childNodes : [];
    let ai = 0;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      if (!shouldMirror(liveChild)) continue;
      let matchIndex = -1;
      for (let j = ai; j < asmKids.length; j += 1) {
        if (nodesCompatible(liveChild, asmKids[j])) {
          matchIndex = j;
          break;
        }
      }
      if (matchIndex < 0) continue;
      const asmChild = asmKids[matchIndex];
      ai = matchIndex + 1;
      pairNodes(liveChild, asmChild);
      if (liveChild.nodeType === 1) pairSubtree(liveChild, asmChild);
    }
  }

  function pairAll() {
    pairNodes(liveDoc, assemblyDoc);
    pairSubtree(liveDoc, assemblyDoc);
    stats.pairedNodes = paired;
    return paired;
  }

  function pairClonedSubtree(liveNode, asmNode) {
    pairNodes(liveNode, asmNode);
    if (liveNode.nodeType !== 1) return;
    const liveKids = (Array.isArray(liveNode.childNodes) ? liveNode.childNodes : []).filter(shouldMirror);
    const asmKids = Array.isArray(asmNode.childNodes) ? asmNode.childNodes : [];
    let j = 0;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      while (j < asmKids.length && !nodesCompatible(liveChild, asmKids[j])) j += 1;
      if (j >= asmKids.length) continue;
      const asmChild = asmKids[j];
      j += 1;
      pairClonedSubtree(liveChild, asmChild);
    }
  }

  function createMirrorSubtree(liveNode) {
    const clone = cloneNodeDeep(liveNode);
    if (!clone || typeof clone !== 'object') return null;
    removeStyleDescendants(clone);
    adoptDocument(clone, assemblyDoc);
    pairClonedSubtree(liveNode, clone);
    stats.createdNodes += 1;
    stats.pairedNodes = paired;
    return clone;
  }

  function syncNodeState(liveNode, asmNode) {
    if (!liveNode || !asmNode || typeof liveNode !== 'object' || typeof asmNode !== 'object') return false;
    let changed = false;
    if (liveNode.nodeType === 1 && asmNode.nodeType === 1) {
      if (liveNode._attrs instanceof Map && asmNode._attrs instanceof Map && !mapsEqual(liveNode._attrs, asmNode._attrs)) {
        asmNode._attrs.clear();
        for (const [key, value] of liveNode._attrs) asmNode._attrs.set(key, value);
        changed = true;
      }
      if (Array.isArray(liveNode._cls) && Array.isArray(asmNode._cls) && !arraysEqual(liveNode._cls, asmNode._cls)) {
        asmNode._cls = liveNode._cls.slice();
        changed = true;
      }
      if (liveNode._styleDecl && asmNode._styleDecl && typeof liveNode._styleDecl._entriesArray === 'function'
        && typeof asmNode._styleDecl._replaceEntries === 'function') {
        const liveEntries = liveNode._styleDecl._entriesArray();
        const asmEntries = typeof asmNode._styleDecl._entriesArray === 'function' ? asmNode._styleDecl._entriesArray() : null;
        if (!styleEntriesEqual(liveEntries, asmEntries)) {
          asmNode._styleDecl._replaceEntries(liveEntries);
          changed = true;
        }
      }
      if (liveNode._pseudo instanceof Set && (asmNode._pseudo instanceof Set ? !setsEqual(liveNode._pseudo, asmNode._pseudo) : true)) {
        asmNode._pseudo = new Set(liveNode._pseudo);
        changed = true;
      }
      for (let i = 0; i < REFLECTED_FIELDS.length; i += 1) {
        const field = REFLECTED_FIELDS[i];
        if ((field in liveNode) && asmNode[field] !== liveNode[field]) {
          asmNode[field] = liveNode[field];
          changed = true;
        }
      }
    } else if ((liveNode.nodeType === 3 || liveNode.nodeType === 8)
      && asmNode.nodeType === liveNode.nodeType
      && asmNode._data !== liveNode._data) {
      asmNode._data = liveNode._data;
      changed = true;
    }
    return changed;
  }

  function mirrorChildren(liveParent, asmParent) {
    const liveKids = Array.isArray(liveParent.childNodes) ? liveParent.childNodes : [];
    const desired = [];
    let changed = false;
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      if (!shouldMirror(liveChild)) continue;
      let asmChild = liveToAsm.get(liveChild);
      if (!asmChild || asmChild.nodeType !== liveChild.nodeType) {
        asmChild = createMirrorSubtree(liveChild);
        if (!asmChild) continue;
        changed = true;
      }
      desired.push(asmChild);
    }
    const current = Array.isArray(asmParent.childNodes) ? asmParent.childNodes : [];
    let same = current.length === desired.length;
    if (same) {
      for (let i = 0; i < desired.length; i += 1) {
        if (current[i] !== desired[i]) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      for (let i = 0; i < desired.length; i += 1) {
        const asmChild = desired[i];
        const previousParent = asmChild.parentNode;
        if (previousParent && previousParent !== asmParent && Array.isArray(previousParent.childNodes)) {
          const idx = previousParent.childNodes.indexOf(asmChild);
          if (idx >= 0) previousParent.childNodes.splice(idx, 1);
        }
        asmChild.parentNode = asmParent;
      }
      const keep = new Set(desired);
      for (let i = 0; i < current.length; i += 1) {
        if (!keep.has(current[i])) current[i].parentNode = null;
      }
      asmParent.childNodes = desired;
      changed = true;
    }
    return changed;
  }

  function syncSubtree(liveNode, asmNode) {
    if (!liveNode || !asmNode) return false;
    let changed = syncNodeState(liveNode, asmNode);
    if (liveNode.nodeType !== 1 && liveNode.nodeType !== 9 && liveNode.nodeType !== 11) return changed;
    if (mirrorChildren(liveNode, asmNode)) changed = true;
    const liveKids = Array.isArray(liveNode.childNodes) ? liveNode.childNodes : [];
    for (let i = 0; i < liveKids.length; i += 1) {
      const liveChild = liveKids[i];
      if (!shouldMirror(liveChild)) continue;
      const asmChild = liveToAsm.get(liveChild);
      if (asmChild && asmChild.parentNode === asmNode) {
        if (syncSubtree(liveChild, asmChild)) changed = true;
      }
    }
    return changed;
  }

  function syncWholeTree() {
    pairAll();
    const changed = syncSubtree(liveDoc, assemblyDoc);
    stats.pairedNodes = paired;
    return changed;
  }

  function resolveAssemblyNode(liveNode) {
    if (!liveNode || typeof liveNode !== 'object') return null;
    return liveToAsm.get(liveNode) || null;
  }

  function resolveLiveNode(asmNode) {
    if (!asmNode || typeof asmNode !== 'object') return null;
    return asmToLive.get(asmNode) || null;
  }

  function ensurePaired(liveNode) {
    const direct = liveToAsm.get(liveNode);
    if (direct) return direct;
    let ancestor = liveNode.parentNode || null;
    let guard = 0;
    while (ancestor && !liveToAsm.has(ancestor) && guard < 100000) {
      ancestor = ancestor.parentNode || null;
      guard += 1;
    }
    if (!ancestor) return null;
    const asmAncestor = liveToAsm.get(ancestor);
    if (!asmAncestor) return null;
    mirrorChildren(ancestor, asmAncestor);
    return liveToAsm.get(liveNode) || null;
  }

  function markDirty(map, asmNode, mask) {
    if (!asmNode || typeof asmNode !== 'object') return;
    let effective = mask;
    if (typeof effective !== 'number' || !Number.isFinite(effective)) effective = null;
    if (map.has(asmNode)) {
      const prev = map.get(asmNode);
      if (prev === null || effective === null) map.set(asmNode, null);
      else map.set(asmNode, prev | effective);
    } else {
      map.set(asmNode, effective);
    }
  }

  function syncBatch(batch) {
    const records = Array.isArray(batch) ? batch : (batch ? [batch] : []);
    const dirty = new Map();
    let synced = 0;
    let createdBefore = stats.createdNodes;
    for (let i = 0; i < records.length; i += 1) {
      const record = records[i];
      if (!record || typeof record !== 'object') continue;
      const liveNode = record.node !== undefined && record.node !== null ? record.node : record;
      if (!liveNode || typeof liveNode !== 'object' || typeof liveNode.nodeType !== 'number') continue;
      const mask = typeof record.mask === 'number' && Number.isFinite(record.mask) ? (record.mask | 0) : null;
      let asmNode = liveToAsm.get(liveNode) || null;
      if (!asmNode) {
        if (!isConnectedTo(liveNode, liveDoc)) continue;
        asmNode = ensurePaired(liveNode);
        if (!asmNode) continue;
      }
      syncNodeState(liveNode, asmNode);
      if (liveNode.nodeType === 1 || liveNode.nodeType === 9 || liveNode.nodeType === 11) {
        const childrenMayChange = mask === null || (mask & (DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE | DIRTY.TEXT)) !== 0;
        if (childrenMayChange) mirrorChildren(liveNode, asmNode);
        if (mask !== null && (mask & DIRTY.SUBTREE) !== 0) syncSubtree(liveNode, asmNode);
      }
      markDirty(dirty, asmNode, mask);
      synced += 1;
    }
    stats.syncBatches += 1;
    stats.syncedRecords += synced;
    stats.pairedNodes = paired;
    const out = [];
    for (const [node, mask] of dirty.entries()) out.push({ node, mask });
    return { records: out, count: out.length, synced, created: stats.createdNodes - createdBefore };
  }

  function flushLiveDirty() {
    let batch = [];
    if (typeof liveDoc.flushDirtyBatch === 'function') {
      try {
        batch = liveDoc.flushDirtyBatch({ notify: false });
      } catch {
        batch = [];
      }
    }
    if (!Array.isArray(batch) || batch.length === 0) {
      return { records: [], count: 0, synced: 0, created: 0 };
    }
    return syncBatch(batch);
  }

  function pseudoStatesOf(asmNode) {
    const liveNode = asmNode && typeof asmNode === 'object' ? asmToLive.get(asmNode) : null;
    if (liveNode && liveNode._pseudo instanceof Set) return liveNode._pseudo;
    return null;
  }

  function applyStyleResult(result) {
    if (!result || typeof result !== 'object') return 0;
    const styles = result.styles;
    if (!styles || typeof styles.forEach !== 'function') return 0;
    let count = 0;
    styles.forEach((record, asmNode) => {
      if (!record || !asmNode || typeof asmNode !== 'object' || asmNode.nodeType !== 1) return;
      const liveNode = asmToLive.get(asmNode);
      if (!liveNode || liveNode.nodeType !== 1) return;
      if (liveNode.styleRecord !== record) liveNode.styleRecord = record;
      count += 1;
    });
    stats.styleRecords += count;
    return count;
  }

  function attachResolver(resolver) {
    if (!resolver || typeof resolver !== 'object') return false;
    restoreResolver();
    let wrappedCount = 0;
    for (const methodName of ['resolveTree', 'resolveDirty']) {
      const original = resolver[methodName];
      if (typeof original !== 'function') continue;
      const wrapped = function syncAwareResolve(nodesOrRoot, resolveOptions) {
        const baseOptions = resolveOptions && typeof resolveOptions === 'object' ? resolveOptions : {};
        const nextOptions = { ...baseOptions };
        if (nextOptions.pseudoStates === undefined || nextOptions.pseudoStates === null) {
          nextOptions.pseudoStates = pseudoStatesOf;
        }
        const result = original.call(this, nodesOrRoot, nextOptions);
        applyStyleResult(result);
        return result;
      };
      try {
        resolver[methodName] = wrapped;
      } catch {
        continue;
      }
      wrappedResolverMethods.push({ resolver, methodName, original, wrapped });
      wrappedCount += 1;
    }
    stats.resolverWrapped = wrappedCount > 0;
    return wrappedCount > 0;
  }

  function restoreResolver() {
    for (let i = wrappedResolverMethods.length - 1; i >= 0; i -= 1) {
      const entry = wrappedResolverMethods[i];
      try {
        if (entry.resolver[entry.methodName] === entry.wrapped) {
          entry.resolver[entry.methodName] = entry.original;
        }
      } catch {
        // Best-effort restore.
      }
    }
    wrappedResolverMethods.length = 0;
    stats.resolverWrapped = false;
  }

  function dispose() {
    restoreResolver();
    liveToAsm = new WeakMap();
    asmToLive = new WeakMap();
    paired = 0;
    stats.pairedNodes = 0;
  }

  return {
    pairAll,
    syncWholeTree,
    syncBatch,
    flushLiveDirty,
    resolveAssemblyNode,
    resolveLiveNode,
    pseudoStatesOf,
    applyStyleResult,
    attachResolver,
    restoreResolver,
    dispose,
    pairedCount: () => paired,
    getStats: () => ({ ...stats, pairedNodes: paired }),
  };
}
