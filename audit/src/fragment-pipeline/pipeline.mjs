// Unified innerHTML fragment pipeline connecting:
//   textOnly / emptyClear pre-short-circuit (M77 innerhtml-bridge)
//   -> same-skeleton IR slot patch (L1 fixed frame via M20 updateTextSlot, or L2 local text / attr patch)
//   -> keyed reconcile (M63 classifyFragmentUpdate + M24 planReconcile minimal DOM ops)
//   -> L3 native innerHTML fallback + circuit-breaker pin / offscreen release.
// Browser-safe pure JS: no Node builtins, no DOM globals, no codec globals, no code evaluation.

import {
  describeInnerHTMLInput,
  makeInnerHTMLInterceptor,
} from '../dom-bridge/innerhtml-bridge.mjs';
import {
  classifyFragmentUpdate,
} from '../reconcile-ir/slot-fragment-bridge.mjs';
import { createCommitQueue } from '../reconcile-ir/commit-coalescer.mjs';
import { planReconcile as defaultPlanReconcile } from '../reconcile/reconcile.mjs';
import { parseHtml, parseTemplate, parseInlineStyle } from '../reconcile/skeleton.mjs';
import { updateTextSlot as defaultUpdateTextSlot } from '../runtime/slots-update.mjs';
import {
  createFallbackPolicy,
  FALLBACK_REASON_CODES,
} from '../fallback-policy/index.mjs';
import {
  createDomAdapter,
  serializeDomChildren,
  snapshotDomNode,
  canonicalVNode,
  canonicalTreeFromParseRoot,
  treesDeepEqual,
  virtualTreeFromDom,
  applyPlanOps,
  isTextNode,
} from './dom-adapter.mjs';

const ROUTE_COUNTER = Object.freeze({
  noop: 'noopCount',
  'textOnly-l1': 'textOnlyL1Count',
  'textOnly-l2': 'textOnlyL2Count',
  emptyClear: 'emptyClearCount',
  'slot-l1': 'slotPatchL1Count',
  'slot-l2-text': 'slotPatchL2TextCount',
  'slot-attr': 'slotPatchAttrCount',
  'keyed-reconcile': 'keyedReconcileCount',
  l3: 'l3FallbackCount',
});

const STAT_KEYS = Object.freeze([
  'totalWrites',
  'noopCount',
  'textOnlyL1Count',
  'textOnlyL2Count',
  'emptyClearCount',
  'slotPatchL1Count',
  'slotPatchL2TextCount',
  'slotPatchAttrCount',
  'keyedReconcileCount',
  'l3FallbackCount',
  'pinnedFallbackCount',
  'planReconcileCalls',
  'htmlParseCalls',
  'innerHtmlFullWrites',
  'l1SlotWrites',
  'l2DeltaTriggers',
  'kernelStepCalls',
]);

const EXTRA_STAT_KEYS = Object.freeze([
  'slotTextL1Ops',
  'slotTextL2Ops',
  'slotAttrOps',
  'domWriteCount',
  'domCommitCount',
  'coalescedEnqueuedCount',
  'coalescedSupersededCount',
  'flushCalls',
  'circuitOpenCount',
  'unpinCount',
  'layoutDeltaCalls',
]);

function createStatsRecord() {
  const out = {};
  for (const k of STAT_KEYS) out[k] = 0;
  for (const k of EXTRA_STAT_KEYS) out[k] = 0;
  return out;
}

function codeUnitCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function normalizeHtmlInput(value) {
  if (value === undefined || value === null) return '';
  if (isObject(value) && typeof value.html === 'string') return value.html;
  return String(value);
}

function toCanonicalRootFromSnapshot(snapshot) {
  const children = snapshot && Array.isArray(snapshot.children) ? snapshot.children : [];
  return { type: 'root', tag: '#root', children: children.map(canonicalVNode) };
}

function toCanonicalRootFromParse(parsedRoot) {
  return { type: 'root', tag: '#root', children: canonicalTreeFromParseRoot(parsedRoot) };
}

function escapeTemplateText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeTemplateAttr(value) {
  return escapeTemplateText(value).replace(/"/g, '&quot;');
}

function partsToSource(parts, escapeFn) {
  return (parts || [])
    .map((p) => (p && p.type === 'static' ? escapeFn(p.value) : '${' + (p ? p.expr : '') + '}'))
    .join('');
}

function planNodeToSource(node) {
  if (!node) return '';
  if (node.type === 'text') return partsToSource(node.parts, escapeTemplateText);
  if (node.type !== 'element') return '';
  let attrs = '';
  for (const a of node.attrs || []) {
    attrs += ` ${a.name}="${partsToSource(a.parts, escapeTemplateAttr)}"`;
  }
  if (node.classParts) {
    const cls = partsToSource(node.classParts, escapeTemplateAttr);
    attrs += ` class="${cls}"`;
  }
  if (node.styleParts) {
    const st = partsToSource(node.styleParts, escapeTemplateAttr);
    attrs += ` style="${st}"`;
  }
  const kids = (node.children || [])
    .filter((c) => c && c.type !== 'fragment-slot')
    .map(planNodeToSource)
    .join('');
  return `<${node.tag}${attrs}>${kids}</${node.tag}>`;
}

function planNodeHasSlot(node) {
  if (!node) return false;
  if (node.type === 'text') return (node.parts || []).some((p) => p.type === 'slot');
  if (node.type !== 'element') return false;
  if ((node.attrs || []).some((a) => (a.parts || []).some((p) => p.type === 'slot'))) return true;
  if ((node.classParts || []).some((p) => p.type === 'slot')) return true;
  if ((node.styleParts || []).some((p) => p.type === 'slot')) return true;
  return (node.children || []).some(planNodeHasSlot);
}

function extractItemTemplateCandidates(parsed, limit = 8) {
  if (!parsed || !parsed.root || !Array.isArray(parsed.root.children)) return [];
  const out = [];
  const seen = new Set();
  const visit = (node, depth) => {
    if (out.length >= limit || !node) return;
    if (node.type === 'element') {
      if (depth >= 1 && planNodeHasSlot(node)) {
        const html = planNodeToSource(node);
        if (html && !seen.has(html)) {
          seen.add(html);
          out.push(html);
        }
      }
      for (const child of node.children || []) visit(child, depth + 1);
    }
  };
  for (const child of parsed.root.children) visit(child, 0);
  return out;
}

function buildExactSlotTemplate(parsedConcrete) {
  let textCounter = 0;
  let attrCounter = 0;
  const slotData = {};
  const renderNode = (node) => {
    if (node.type === 'text') {
      const expr = `__fp_t${textCounter++}`;
      slotData[expr] = node.text;
      return '${' + expr + '}';
    }
    let attrs = '';
    for (const k of Object.keys(node.attrs || {})) {
      if (k === '__proto__') continue;
      const expr = `__fp_a${attrCounter++}`;
      slotData[expr] = node.attrs[k];
      attrs += ` ${k}="${'${' + expr + '}'}"`;
    }
    const classes = Array.isArray(node.classes) ? node.classes : [];
    if (classes.length) {
      const expr = `__fp_c${attrCounter++}`;
      slotData[expr] = classes.join(' ');
      attrs += ` class="${'${' + expr + '}'}"`;
    }
    const style = node.style || {};
    if (Object.keys(style).length) {
      const expr = `__fp_s${attrCounter++}`;
      slotData[expr] = Object.keys(style).map((k) => `${k}:${style[k]}`).join(';');
      attrs += ` style="${'${' + expr + '}'}"`;
    }
    const kids = (node.children || []).map(renderNode).join('');
    return `<${node.tag}${attrs}>${kids}</${node.tag}>`;
  };
  const html = (parsedConcrete.children || []).map(renderNode).join('');
  const parsedTemplate = parseTemplate(html);
  return { parsedTemplate, slotData };
}

function styleMapToText(styleMap) {
  if (!styleMap || typeof styleMap !== 'object') return '';
  return Object.keys(styleMap)
    .filter((k) => styleMap[k] !== undefined && styleMap[k] !== null && styleMap[k] !== '')
    .map((k) => `${k}: ${styleMap[k]}`)
    .join('; ');
}

function styleMapsEqual(a, b) {
  const ao = a || {};
  const bo = b || {};
  const ak = Object.keys(ao).filter((k) => ao[k] !== undefined && ao[k] !== '');
  const bk = Object.keys(bo).filter((k) => bo[k] !== undefined && bo[k] !== '');
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (String(ao[k]) !== String(bo[k])) return false;
  }
  return true;
}

// Pure live-DOM slot walk in the exact order of M63 extractFragmentSkeleton().slots.
// Zero HTML parsing: slot presence is read from live element attribute/class/style state.
export function collectLiveDomSlots(rootNode, domAdapter) {
  const slots = [];
  const getKids = (node) => {
    if (domAdapter && typeof domAdapter.childrenOf === 'function') return domAdapter.childrenOf(node) || [];
    if (node && Array.isArray(node._children)) return node._children;
    return [];
  };
  const nodeIsText = (node) => {
    if (domAdapter && typeof domAdapter.isTextNode === 'function') return domAdapter.isTextNode(node);
    return isTextNode(node);
  };
  const hasStyleAttr = (node) => {
    if (!node) return false;
    if (node._styleAttrPresent !== undefined) return Boolean(node._styleAttrPresent || (node.style && node.style._values && Object.keys(node.style._values).length > 0));
    if (node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'style')) return true;
    return Boolean(node.style && node.style._values && Object.keys(node.style._values).length > 0);
  };
  const hasClassAttr = (node) => {
    if (!node) return false;
    if (node._classAttrPresent !== undefined) return Boolean(node._classAttrPresent || (node._classes && node._classes.size > 0));
    if (node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'class')) return true;
    return Boolean(node._classes && node._classes.size > 0) || (typeof node.className === 'string' && node.className !== '');
  };
  const styleValueOf = (node) => {
    if (domAdapter && typeof domAdapter.getAttribute === 'function') {
      const v = domAdapter.getAttribute(node, 'style');
      if (typeof v === 'string') return v;
    }
    if (node && node.style && node.style._values) return styleMapToText(node.style._values);
    return '';
  };
  const classValueOf = (node) => {
    if (node && node._classes instanceof Set) return Array.from(node._classes).join(' ');
    if (domAdapter && typeof domAdapter.getAttribute === 'function') {
      const v = domAdapter.getAttribute(node, 'class');
      if (typeof v === 'string') return v;
    }
    if (node && node.attrs && typeof node.attrs.class === 'string') return node.attrs.class;
    if (node && typeof node.className === 'string') return node.className;
    return '';
  };

  const visit = (children, parentTag, parentPath) => {
    for (let i = 0; i < children.length; i += 1) {
      const node = children[i];
      if (!node) continue;
      if (nodeIsText(node)) {
        const textVal = domAdapter && typeof domAdapter.getText === 'function' ? domAdapter.getText(node) : String(node._text || '');
        slots.push({
          slotIndex: slots.length,
          slotIndexOrName: slots.length,
          kind: 'text',
          attrName: null,
          name: `text:${slots.length}`,
          slotName: `text:${slots.length}`,
          value: textVal,
          path: `${parentPath}/#text[${i}]`,
          parentTag,
          node,
        });
        continue;
      }
      const tag = String(node.tagName || node.tag || 'div').toLowerCase();
      const path = `${parentPath}/${tag}[${i}]`;
      const attrs = {};
      if (node.attrs && typeof node.attrs === 'object') {
        for (const k of Object.keys(node.attrs)) {
          if (k === 'class' || k === 'style') continue;
          if (node.attrs[k] !== undefined && node.attrs[k] !== null) attrs[k] = String(node.attrs[k]);
        }
      }
      const attrNames = Object.keys(attrs).sort(codeUnitCompare);
      for (const name of attrNames) {
        const slotIndex = slots.length;
        slots.push({
          slotIndex,
          slotIndexOrName: slotIndex,
          kind: 'attr',
          attrName: name,
          name: `attr:${name}:${slotIndex}`,
          slotName: `attr:${name}:${slotIndex}`,
          value: attrs[name],
          path,
          parentTag,
          node,
        });
      }
      if (hasStyleAttr(node)) {
        const slotIndex = slots.length;
        slots.push({
          slotIndex,
          slotIndexOrName: slotIndex,
          kind: 'style',
          attrName: 'style',
          name: `style:${slotIndex}`,
          slotName: `style:${slotIndex}`,
          value: styleValueOf(node),
          path,
          parentTag,
          node,
        });
      }
      if (hasClassAttr(node)) {
        const slotIndex = slots.length;
        slots.push({
          slotIndex,
          slotIndexOrName: slotIndex,
          kind: 'class',
          attrName: 'class',
          name: `class:${slotIndex}`,
          slotName: `class:${slotIndex}`,
          value: classValueOf(node),
          path,
          parentTag,
          node,
        });
      }
      visit(getKids(node), tag, path);
    }
  };

  visit(getKids(rootNode), '#root', '');
  return slots;
}

function resolveHostIrSlots(hostSpec, templateSpecNormalized) {
  const rawSlots = hostSpec.slots;
  const out = {};
  if (rawSlots && typeof rawSlots === 'object' && !Array.isArray(rawSlots)) {
    for (const key of Object.keys(rawSlots)) {
      const entry = rawSlots[key];
      if (!entry || typeof entry !== 'object') continue;
      const slotName = typeof entry.slotName === 'string' && entry.slotName.length > 0 ? entry.slotName : key;
      out[key] = {
        key,
        slotName,
        irSlotName: slotName,
        handle: entry.handle,
        isFixedFrame: entry.isFixedFrame === true,
        fixedFrameWidth: entry.fixedFrameWidth,
        frameWidthFieldName: entry.frameWidthFieldName,
        widthTolerancePx: entry.widthTolerancePx,
        fixedLineCount: entry.fixedLineCount,
        intrinsicWidthIsolation: entry.intrinsicWidthIsolation,
        advanceProvider: entry.advanceProvider,
        runtime: entry.runtime,
        canUseL1Text: entry.canUseL1Text,
        onTextSlotPatch: entry.onTextSlotPatch,
        updateTextSlotFn: entry.updateTextSlot,
        path: entry.path,
        templateId: entry.templateId,
        raw: entry,
      };
    }
  }

  const specSlots = templateSpecNormalized && templateSpecNormalized.slotSpecs;
  if (specSlots && Array.isArray(specSlots)) {
    for (const s of specSlots) {
      if (!s || s.kind !== 'text' || typeof s.expr !== 'string') continue;
      const name = s.expr;
      if (!out[name]) {
        out[name] = {
          key: name,
          slotName: name,
          irSlotName: name,
          handle: undefined,
          isFixedFrame: false,
          intrinsicWidthIsolation: undefined,
          raw: { name, type: 'text' },
        };
      }
    }
  }
  return out;
}

function normalizeTemplateSpec(templateSpec, templateId, parseTemplateTracked) {
  const result = {
    knownTemplates: [],
    parsed: null,
    slotSpecs: null,
    templateSource: null,
    fragments: undefined,
  };
  if (!templateSpec) return result;

  if (Array.isArray(templateSpec)) {
    result.knownTemplates = templateSpec.slice();
    return result;
  }

  if (typeof templateSpec === 'string') {
    result.templateSource = templateSpec;
    result.knownTemplates.push({ templateId: templateId || null, html: templateSpec });
  } else if (isObject(templateSpec)) {
    if (templateSpec.isParsedTemplate === true) {
      result.parsed = templateSpec;
      result.templateSource = templateSpec.source;
      result.knownTemplates.push({
        templateId: templateId || templateSpec.templateSourceId || null,
        html: templateSpec.source,
        key: templateSpec.explicitKey,
      });
    } else if (templateSpec.html !== undefined || templateSpec.template !== undefined) {
      const html = templateSpec.html !== undefined ? templateSpec.html : templateSpec.template;
      result.templateSource = typeof html === 'string' ? html : null;
      result.fragments = templateSpec.fragments;
      const entry = {
        templateId: templateId || templateSpec.templateId || null,
        html: result.templateSource,
        key: templateSpec.key,
      };
      if (templateSpec.fragments !== undefined) entry.fragments = templateSpec.fragments;
      result.knownTemplates.push(entry);
      if (templateSpec.itemTemplate !== undefined) {
        result.knownTemplates.push({
          templateId: `${templateId || 'host'}:item`,
          itemTemplate: templateSpec.itemTemplate,
          key: templateSpec.key,
        });
      }
    } else if (templateSpec.itemTemplate !== undefined) {
      result.knownTemplates.push(templateSpec);
    }

    if (!result.parsed && result.templateSource) {
      try {
        result.parsed = result.fragments !== undefined
          ? parseTemplateTracked(result.templateSource, result.fragments)
          : parseTemplateTracked(result.templateSource);
      } catch {
        result.parsed = null;
      }
    }
  }

  if (result.parsed) {
    if (Array.isArray(result.parsed.slots)) result.slotSpecs = result.parsed.slots;
    const itemHtmls = extractItemTemplateCandidates(result.parsed);
    for (let i = 0; i < itemHtmls.length; i += 1) {
      result.knownTemplates.push({
        templateId: `${templateId || 'host'}:derived-item-${i}`,
        html: itemHtmls[i],
      });
    }
  }

  return result;
}

function slotSpecIsolationFor(host, slotName) {
  const specs = host.templateNorm.slotSpecs;
  if (!Array.isArray(specs)) return undefined;
  const found = specs.find((s) => s && (s.expr === slotName || s.name === slotName) && s.kind === 'text');
  return found ? found.intrinsicWidthIsolation : undefined;
}

function decorateSlotSpec(host, slot) {
  if (!slot) return slot;
  if (slot.intrinsicWidthIsolation === undefined) {
    const fromSpec = slotSpecIsolationFor(host, slot.irSlotName);
    if (fromSpec !== undefined) slot.intrinsicWidthIsolation = fromSpec;
  }
  return slot;
}

function matchesIrSlotForUpdate(host, update, writeOptions) {
  const irSlots = host.irSlots;
  if (update.path && typeof writeOptions?.slotPathBindings === 'object' && writeOptions.slotPathBindings) {
    const pName = writeOptions.slotPathBindings[update.path];
    if (pName && irSlots[pName]) return decorateSlotSpec(host, irSlots[pName]);
  }
  const candidates = [];
  if (update.expr !== undefined && update.expr !== null && irSlots[update.expr]) candidates.push(irSlots[update.expr]);
  if (update.slotName !== undefined && update.slotName !== null && irSlots[update.slotName]) candidates.push(irSlots[update.slotName]);
  if (update.name !== undefined && update.name !== null && irSlots[update.name]) candidates.push(irSlots[update.name]);
  for (const c of candidates) if (c) return decorateSlotSpec(host, c);

  // Bind by explicit DOM path registered on the IR slot descriptor.
  if (host.domSlotTable && Array.isArray(host.domSlotTable)) {
    for (const key of Object.keys(irSlots)) {
      const s = irSlots[key];
      if (!s.path) continue;
      const entry = findTableEntryByPath(host.domSlotTable, s.path);
      if (entry && entry.slotIndex === update.slotIndex) return decorateSlotSpec(host, s);
    }
  }

  // Positional fallback when host registers explicit text IR slots without expr names:
  // nth changed text slot maps to nth registered text IR slot in registration order.
  if (update.kind === 'text') {
    const textEntries = host.domSlotTable ? host.domSlotTable.filter((e) => e.kind === 'text') : [];
    const ordinal = textEntries.findIndex((e) => e.slotIndex === update.slotIndex);
    const irKeys = Object.keys(irSlots);
    if (ordinal >= 0 && ordinal < irKeys.length) {
      return decorateSlotSpec(host, irSlots[irKeys[ordinal]]);
    }
  }
  return null;
}

function findTableEntryByPath(table, path) {
  for (const entry of table) {
    if (entry.path === path) return entry;
  }
  return null;
}

function isFixedFrameCandidate(slot, host, writeOptions) {
  if (writeOptions && writeOptions.canUseL1Text === false) return false;
  if (slot && slot.canUseL1Text === false) return false;
  if (slot && slot.isFixedFrame === true) return true;
  if (slot && slot.intrinsicWidthIsolation === true) return true;
  if (slot && (slot.fixedFrameWidth !== undefined || slot.frameWidthFieldName !== undefined)) return true;
  if (host.isFixedFrame === true) return true;
  return false;
}

function buildFrameOptions(slot, writeOptions, host) {
  const out = {};
  const sources = [host.textSlotFrame, writeOptions && writeOptions.textSlotFrame, slot, writeOptions];
  const keys = ['fixedFrameWidth', 'frameWidthFieldName', 'widthTolerancePx', 'fixedLineCount'];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      if (src[k] !== undefined) out[k] = src[k];
    }
  }
  if (slot.fixedFrameWidth !== undefined) out.fixedFrameWidth = slot.fixedFrameWidth;
  if (slot.frameWidthFieldName !== undefined) out.frameWidthFieldName = slot.frameWidthFieldName;
  const ap = (writeOptions && writeOptions.advanceProvider) || slot.advanceProvider || host.advanceProvider || optionsAdvanceFallback(host);
  if (ap !== undefined) out.advanceProvider = ap;
  return out;
}

function optionsAdvanceFallback(host) {
  return host.pipelineAdvanceProvider;
}

export function createFragmentPipeline(options = {}) {
  if (!isObject(options)) throw new TypeError('createFragmentPipeline: options must be an object');

  const baseAdapter = options.domAdapter || createDomAdapter(options.domAdapterOptions || {});
  const plannerFn = typeof options.planReconcile === 'function' ? options.planReconcile : defaultPlanReconcile;
  const clock = typeof options.clock === 'function'
    ? options.clock
    : () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

  const globalStats = createStatsRecord();
  const hosts = new Map();
  const layoutBridge = options.layoutBridge || options.layoutScheduler || null;

  function bumpGlobalOnly(key, amount = 1) {
    globalStats[key] = (globalStats[key] || 0) + amount;
  }

  function bump(host, key, amount = 1) {
    host.stats[key] = (host.stats[key] || 0) + amount;
    globalStats[key] = (globalStats[key] || 0) + amount;
  }

  function recordParseCall(host, kind) {
    bump(host, 'htmlParseCalls', 1);
    void kind;
  }

  function parseHtmlTracked(html, host) {
    if (host) recordParseCall(host, 'parseHtml');
    else bumpGlobalOnly('htmlParseCalls', 1);
    return parseHtml(html);
  }

  function parseTemplateTracked(source, fragments) {
    if (fragments !== undefined && isObject(source)) return parseTemplate({ ...source, fragments });
    if (fragments !== undefined) return parseTemplate({ html: source, fragments });
    return parseTemplate(source);
  }

  const sharedPolicy = options.fallbackPolicy
    || createFallbackPolicy({
      clock,
      windowMs: options.windowMs,
      maxL3PerWindow: options.maxL3PerWindow,
      pinDurationMs: options.pinDurationMs,
    });

  function markNodeDirtyLayout(node) {
    if (!node) return;
    if (typeof node.markDirtyAggregate === 'function') {
      node.markDirtyAggregate('layout');
      return;
    }
    if (!node.dirty) node.dirty = {};
    node.dirty.layout = true;
    node.dirty.paint = true;
  }

  function markNodeDirtyPaintOnly(node) {
    if (!node) return;
    if (typeof node.markDirty === 'function') node.markDirty('paint');
    else {
      if (!node.dirty) node.dirty = {};
      node.dirty.paint = true;
    }
    node._paintTextSource = true;
  }

  const interceptorAdapter = {
    createTextNode: (text) => baseAdapter.createTextNode(text),
    createElement: (tag) => baseAdapter.createElement(tag),
    recordTextOnly: (el) => { markNodeDirtyLayout(el); },
    recordStructure: (el) => { markNodeDirtyLayout(el); },
    markParentDirty: (el) => { markNodeDirtyLayout(el); },
  };

  const innerHTMLInterceptor = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [], fullReplace: false }),
    adapter: interceptorAdapter,
    canUseL1Text: () => false,
  });

  function getChildren(node) {
    if (baseAdapter && typeof baseAdapter.childrenOf === 'function') return baseAdapter.childrenOf(node) || [];
    return Array.isArray(node && node._children) ? node._children : [];
  }

  function recordL2Delta(host, writeOptions, info) {
    bump(host, 'l2DeltaTriggers', 1);
    const deltaFn = (writeOptions && writeOptions.onLayoutDelta)
      || (layoutBridge && typeof layoutBridge.layoutDelta === 'function' ? layoutBridge.layoutDelta.bind(layoutBridge) : null)
      || (layoutBridge && typeof layoutBridge.markDirty === 'function' ? layoutBridge.markDirty.bind(layoutBridge) : null);
    if (typeof deltaFn === 'function') {
      try {
        deltaFn(host.hostId, { rootNode: host.rootNode, ...info });
        bump(host, 'layoutDeltaCalls', 1);
      } catch { /* layout bridge errors never break DOM consistency */ }
    }
    const shouldKernel = (writeOptions && writeOptions.runKernelStep === true)
      || (host.kernelStepOnL2 === true)
      || (options.kernelStepOnL2 === true);
    const kernelFn = layoutBridge && typeof layoutBridge.kernelStep === 'function'
      ? layoutBridge.kernelStep.bind(layoutBridge)
      : (layoutBridge && typeof layoutBridge.step === 'function' ? layoutBridge.step.bind(layoutBridge) : null);
    if (shouldKernel && typeof kernelFn === 'function') {
      try {
        kernelFn({ hostId: host.hostId, rootNode: host.rootNode, reason: info.reason || 'l2-delta' });
        bump(host, 'kernelStepCalls', 1);
      } catch { /* ignore kernel hook failures */ }
    }
  }

  function circuitIsPinned(host) {
    if (host.pinned) return true;
    const policy = host.policy;
    if (policy && typeof policy.isPinned === 'function') {
      try {
        if (policy.isPinned(host.circuitKey) === true) {
          host.pinned = true;
          return true;
        }
      } catch { /* ignore custom policy errors */ }
    }
    return false;
  }

  function circuitRecordL3(host, reason, reasonCode, writeOptions) {
    const policy = host.policy;
    let pinnedNow = false;
    if (policy && typeof policy.recordL3 === 'function') {
      const out = policy.recordL3(host.circuitKey, { hostId: host.hostId, reason, reasonCode, writeOptions });
      pinnedNow = Boolean(out && (out.pinned || out.pinnedL3 || out.circuitOpened));
    } else if (policy && typeof policy.classifyResult === 'function') {
      const out = policy.classifyResult(host.circuitKey, {
        tier: 3,
        reason: reason || 'l3-fallback',
        reasonCode: Number.isInteger(reasonCode) && reasonCode > 0 ? reasonCode : FALLBACK_REASON_CODES.BRIDGE_REJECT,
        changed: true,
      });
      pinnedNow = Boolean(out && (out.pinned || out.pinnedL3 || out.circuitOpened));
    } else if (policy && typeof policy.recordFallback === 'function') {
      const out = policy.recordFallback(host.circuitKey, { tier: 3, reason });
      pinnedNow = Boolean(out && (out.pinned || out.pinnedL3));
    }
    if (host.tierController && host.tierHandle && typeof host.tierController.recordTier === 'function') {
      try {
        const out = host.tierController.recordTier(host.tierHandle, 3, FALLBACK_REASON_CODES.BRIDGE_REJECT);
        if (out && (out.pinnedL3 || out.circuitOpened)) pinnedNow = true;
      } catch { /* optional tier controller */ }
    }
    if (pinnedNow && !host.pinned) {
      host.pinned = true;
      host.pinnedAt = clock();
      bump(host, 'circuitOpenCount', 1);
      const onPin = (writeOptions && writeOptions.onCircuitOpen) || host.onCircuitOpen || options.onCircuitOpen;
      if (typeof onPin === 'function') callSafe(onPin, [host.hostId, { circuitKey: host.circuitKey, pinned: true, reason }]);
    }
    return host.pinned;
  }

  function circuitUnpin(host) {
    const wasPinned = host.pinned || (host.policy && typeof host.policy.isPinned === 'function' && host.policy.isPinned(host.circuitKey));
    host.pinned = false;
    host.pinnedAt = null;
    const policy = host.policy;
    if (policy) {
      try {
        if (typeof policy.resetInstance === 'function') policy.resetInstance(host.circuitKey);
        else if (typeof policy.unpinInstance === 'function') policy.unpinInstance(host.circuitKey);
        else if (typeof policy.reset === 'function') policy.reset(host.circuitKey);
        else if (typeof policy.clear === 'function') policy.clear(host.circuitKey);
      } catch { /* ignore */ }
    }
    if (wasPinned) bump(host, 'unpinCount', 1);
    return Boolean(wasPinned);
  }

  function callSafe(fn, args) {
    try {
      return fn(...args);
    } catch {
      return undefined;
    }
  }

  function makeHostPolicy(hostSpec) {
    if (hostSpec.l3Policy) return hostSpec.l3Policy;
    if (options.l3Policy && typeof options.l3Policy.forHost === 'function') {
      return options.l3Policy.forHost(hostSpec.hostId, hostSpec);
    }
    if (options.l3Policy && (typeof options.l3Policy.classifyResult === 'function' || typeof options.l3Policy.recordL3 === 'function')) {
      return options.l3Policy;
    }
    if (hostSpec.sharedCircuit === true) return sharedPolicy;
    return createFallbackPolicy({
      clock,
      windowMs: hostSpec.windowMs !== undefined ? hostSpec.windowMs : options.windowMs,
      maxL3PerWindow: hostSpec.maxL3PerWindow !== undefined ? hostSpec.maxL3PerWindow : options.maxL3PerWindow,
      pinDurationMs: hostSpec.pinDurationMs !== undefined ? hostSpec.pinDurationMs : options.pinDurationMs,
    });
  }

  function syncCommittedFromDom(host, requestedHtml) {
    host.lastCommittedHtml = serializeDomChildren(host.rootNode, baseAdapter);
    host.committedAst = toCanonicalRootFromSnapshot({
      children: getChildren(host.rootNode).map((n) => snapshotDomNode(n, baseAdapter)),
    });
    if (requestedHtml !== undefined) host.lastRequestedHtml = requestedHtml;
    else if (host.lastRequestedHtml === undefined || host.lastRequestedHtml === null) host.lastRequestedHtml = host.lastCommittedHtml;
    return host.lastCommittedHtml;
  }

  // L1 attempt for an IR text slot (shared by textOnly L1 and patch-slots L1).
  function attemptL1TextSlot(host, slot, text, ctx) {
    const slotRuntime = slot.runtime || host.runtime || options.runtime;
    const handle = slot.handle !== undefined ? slot.handle : (host.defaultHandle !== undefined ? host.defaultHandle : undefined);
    const irSlotName = slot.irSlotName || slot.slotName;
    const frameOpts = buildFrameOptions(slot, ctx.writeOptions || {}, host);
    let result = null;
    let invoked = false;

    const customFn = (ctx.writeOptions && typeof ctx.writeOptions.updateTextSlot === 'function' && ctx.writeOptions.updateTextSlot)
      || slot.updateTextSlotFn
      || host.updateTextSlotFn
      || (typeof options.updateTextSlot === 'function' ? options.updateTextSlot : null);

    try {
      if (customFn) {
        invoked = true;
        result = customFn(slotRuntime, handle, irSlotName, text, frameOpts, {
          hostId: host.hostId,
          slot: slot.raw || slot,
          slotName: irSlotName,
          previousText: ctx.previousText,
        });
      } else if (slotRuntime && handle !== undefined && handle !== null && irSlotName) {
        invoked = true;
        if (typeof slotRuntime.updateTextSlot === 'function') {
          result = slotRuntime.updateTextSlot(handle, irSlotName, text, frameOpts);
        } else {
          result = defaultUpdateTextSlot(slotRuntime, handle, irSlotName, text, frameOpts);
        }
      } else if (handle && typeof handle.updateTextSlot === 'function') {
        invoked = true;
        result = handle.updateTextSlot(text, frameOpts);
      }
    } catch (err) {
      return {
        accepted: false,
        tier: 2,
        result: null,
        reason: 'l1-update-error:' + (err && err.message ? String(err.message) : String(err)),
      };
    }

    if (invoked && result && typeof result === 'object') {
      if (result.tier === 1) {
        return { accepted: true, tier: 1, result, reason: result.reason || 'l1-ok' };
      }
      return {
        accepted: false,
        tier: result.tier === 3 ? 3 : 2,
        result,
        reason: result.reason || (result.tier === 3 ? 'l1-blocked-tier3' : 'l1-declined-tier2'),
      };
    }
    if (invoked && result === false) {
      return { accepted: false, tier: 2, result, reason: 'l1-hook-returned-false' };
    }

    const patchHook = (ctx.writeOptions && ctx.writeOptions.onTextSlotPatch)
      || slot.onTextSlotPatch
      || host.onTextSlotPatch
      || options.onTextSlotPatch;
    if (typeof patchHook === 'function') {
      try {
        const hookOut = patchHook(slot.raw || slot, {
          kind: ctx.kind || 'text',
          tier: 1,
          tierName: 'L1',
          op: 'TextSlotPatch',
          hostId: host.hostId,
          slotName: irSlotName,
          slotInfo: slot,
          text,
          nextText: text,
          previousText: ctx.previousText,
          element: ctx.element || host.rootNode,
          textNode: ctx.textNode || null,
          handle,
          kernelStep: false,
          kernelStepCalls: 0,
          layoutDelta: false,
        });
        const declined = hookOut === false
          || (isObject(hookOut) && (hookOut.tier === 2 || hookOut.tier === 3 || hookOut.handled === false));
        if (!declined) {
          return { accepted: true, tier: 1, result: hookOut || { tier: 1, reason: 'hook-ok' }, reason: 'hook-accepted' };
        }
        return {
          accepted: false,
          tier: isObject(hookOut) && hookOut.tier === 3 ? 3 : 2,
          result: hookOut,
          reason: (isObject(hookOut) && hookOut.reason) || 'l1-hook-declined',
        };
      } catch (err) {
        return { accepted: false, tier: 2, result: null, reason: 'l1-hook-error:' + (err && err.message ? String(err.message) : String(err)) };
      }
    }

    // When the host explicitly registered this IR text slot (handle/slotName binding) and fixed-frame
    // admission passed, record the pipeline's IR slot value mirror update as the L1 slot write.
    if (slot && (slot.handle !== undefined || (slot.slotName && (slot.raw || slot.isFixedFrame || slot.intrinsicWidthIsolation)))) {
      return { accepted: true, tier: 1, result: { tier: 1, reason: 'ir-slot-value-written' }, reason: 'ir-slot-value-written' };
    }
    return { accepted: false, tier: 2, result: null, reason: 'l1-no-slot-binding' };
  }

  function notifyL2Text(host, writeOptions, slotInfo, newText, extra = {}) {
    const cb = (writeOptions && writeOptions.onL2TextUpdate)
      || host.onL2TextUpdate
      || options.onL2TextUpdate;
    if (typeof cb === 'function') callSafe(cb, [host.hostId, slotInfo, newText, extra]);
  }

  function finishDecision(host, detail, planStart) {
    const start = planStart !== undefined ? planStart : (host._decisionPlanStart || 0);
    const full = {
      hostId: host.hostId,
      route: detail.route,
      reasons: Array.isArray(detail.reasons) ? detail.reasons.slice() : [],
      slotDetails: Array.isArray(detail.slotDetails) ? detail.slotDetails.slice() : [],
      timestamp: clock(),
      ...detail,
      planReconcileCalls: detail.planReconcileCalls !== undefined
        ? detail.planReconcileCalls
        : Math.max(0, host.stats.planReconcileCalls - start),
      lastCommittedHtml: host.lastCommittedHtml,
    };
    host.lastDecision = full;
    host.lastDecisionHistory.push(full);
    if (host.lastDecisionHistory.length > 64) host.lastDecisionHistory.shift();
    return full;
  }

  function executeTextFastPath(host, desc, htmlStr, writeOptions) {
    const { rootNode } = host;
    const kind = desc.kind; // 'textOnly' | 'emptyClear'
    const text = desc.text;
    const slotNameOpt = writeOptions.slotName !== undefined ? writeOptions.slotName : host.defaultTextSlotName;

    let candidateSlot = null;
    if (slotNameOpt !== undefined && host.irSlots[slotNameOpt]) {
      candidateSlot = decorateSlotSpec(host, host.irSlots[slotNameOpt]);
    } else {
      const keys = Object.keys(host.irSlots);
      if (keys.length >= 1) candidateSlot = decorateSlotSpec(host, host.irSlots[keys[0]]);
    }

    let l1Accepted = false;
    let l1Slot = null;
    let l1Result = null;
    let l1DeclineReason = null;

    const explicitL1Evaluator = writeOptions.canUseL1Text !== undefined
      ? writeOptions.canUseL1Text
      : (candidateSlot && candidateSlot.canUseL1Text !== undefined
        ? candidateSlot.canUseL1Text
        : (host.canUseL1Text !== undefined ? host.canUseL1Text : options.canUseL1Text));

    const callOptions = {
      adapter: interceptorAdapter,
      createTextNode: (t) => baseAdapter.createTextNode(t),
      mode: writeOptions.mode !== undefined ? writeOptions.mode : 0,
      trustedPlainText: writeOptions.trustedPlainText === true,
      slotName: slotNameOpt,
      canUseL1Text: (l1Ctx) => {
        if (kind !== 'textOnly' || text === '') return false;
        if (explicitL1Evaluator !== undefined) {
          if (typeof explicitL1Evaluator === 'function') {
            const verdict = explicitL1Evaluator({ ...l1Ctx, hostId: host.hostId, slot: candidateSlot });
            if (verdict !== true) return false;
          } else if (explicitL1Evaluator !== true) {
            return false;
          }
          return Boolean(candidateSlot || host.onTextSlotPatch || options.onTextSlotPatch || (writeOptions && writeOptions.onTextSlotPatch));
        }
        if (!candidateSlot) return false;
        return isFixedFrameCandidate(candidateSlot, host, writeOptions);
      },
      onTextSlotPatch: (el, patch) => {
        const targetSlot = candidateSlot || {
          key: slotNameOpt || '__hostText',
          slotName: slotNameOpt || '__hostText',
          irSlotName: slotNameOpt || '__hostText',
          raw: { name: slotNameOpt || '__hostText', type: 'text' },
        };
        const res = attemptL1TextSlot(host, targetSlot, patch.text, {
          kind: 'textOnly',
          previousText: patch.previousText,
          element: el,
          textNode: patch.textNode,
          slotName: targetSlot.irSlotName,
          writeOptions,
        });
        if (res.accepted) {
          l1Accepted = true;
          l1Slot = targetSlot;
          l1Result = res.result;
          targetSlot.lastText = patch.text;
          targetSlot.lastTier = 1;
          return { tier: 1, domUpdated: false };
        }
        l1DeclineReason = res.reason;
        return { tier: 2, handled: false, reason: res.reason };
      },
    };

    const domBefore = baseAdapter.stats ? baseAdapter.stats.totalDomMutations : 0;
    const fastRes = innerHTMLInterceptor(rootNode, htmlStr, undefined, callOptions);
    const domAfter = baseAdapter.stats ? baseAdapter.stats.totalDomMutations : 0;
    const domWrites = Math.max(fastRes.domWriteCount || 0, Math.max(0, domAfter - domBefore));

    if (fastRes.noop) {
      bump(host, 'noopCount');
      syncCommittedFromDom(host);
      return finishDecision(host, {
        route: 'noop',
        reasons: [kind === 'emptyClear' ? 'empty-already-clear' : 'same-text-value'],
        slotDetails: [],
        noop: true,
        fastPath: true,
        kind,
        domWriteCount: 0,
        kernelStepCalls: 0,
        layoutDeltaSkipped: true,
      }, host._decisionPlanStart);
    }

    host.stats.domWriteCount += domWrites;
    globalStats.domWriteCount += domWrites;
    bump(host, 'domCommitCount', 1);
    syncCommittedFromDom(host);

    if (kind === 'emptyClear') {
      bump(host, 'emptyClearCount');
      recordL2Delta(host, writeOptions, { reason: 'emptyClear', route: 'emptyClear' });
      return finishDecision(host, {
        route: 'emptyClear',
        reasons: ['m77-emptyClear-short-circuit'],
        slotDetails: [],
        noop: false,
        fastPath: true,
        kind: 'emptyClear',
        domWriteCount: domWrites,
        kernelStepCalls: 0,
      }, host._decisionPlanStart);
    }

    if (l1Accepted || fastRes.path === 'L1TextSlot') {
      bump(host, 'textOnlyL1Count');
      bump(host, 'l1SlotWrites');
      bump(host, 'slotTextL1Ops');
      if (l1Slot) host.slotStates[l1Slot.slotName || l1Slot.key] = { text, lastTier: 1, lastResult: l1Result };
      markNodeDirtyPaintOnly(rootNode);
      return finishDecision(host, {
        route: 'textOnly-l1',
        reasons: ['textOnly-l1-admitted'],
        slotDetails: l1Slot ? [{ slotName: l1Slot.slotName || l1Slot.key, irSlotName: l1Slot.irSlotName, tier: 1, text, value: text, result: l1Result }] : [],
        noop: false,
        fastPath: true,
        kind: 'textOnly',
        tier: 1,
        domWriteCount: domWrites,
        kernelStepCalls: 0,
        layoutDeltaSkipped: true,
      }, host._decisionPlanStart);
    }

    bump(host, 'textOnlyL2Count');
    bump(host, 'slotTextL2Ops');
    recordL2Delta(host, writeOptions, { reason: 'textOnly-l2', route: 'textOnly-l2', slotName: slotNameOpt });
    const slotInfo = {
      hostId: host.hostId,
      slotName: slotNameOpt || (candidateSlot ? candidateSlot.slotName : null),
      irSlotName: candidateSlot ? candidateSlot.irSlotName : (slotNameOpt || null),
      kind: 'text',
      tier: 2,
      previousText: fastRes.previousText,
      element: rootNode,
      textNode: fastRes.textNode,
      handle: candidateSlot ? candidateSlot.handle : undefined,
      source: 'textOnly',
    };
    notifyL2Text(host, writeOptions, slotInfo, text, { l1DeclineReason, reason: l1DeclineReason || 'non-isolated-or-canUseL1Text-false' });
    if (candidateSlot) host.slotStates[candidateSlot.slotName || candidateSlot.key] = { text, lastTier: 2, lastResult: { tier: 2, reason: l1DeclineReason } };

    return finishDecision(host, {
      route: 'textOnly-l2',
      reasons: [l1DeclineReason || (candidateSlot ? 'text-slot-not-fixed-frame' : 'no-fixed-frame-text-slot')],
      slotDetails: [{
        slotName: slotInfo.slotName,
        irSlotName: slotInfo.irSlotName,
        tier: 2,
        text,
        value: text,
        reason: l1DeclineReason || 'l2-local-text',
      }],
      noop: false,
      fastPath: true,
      kind: 'textOnly',
      tier: 2,
      domWriteCount: domWrites,
      kernelStepCalls: 0,
    }, host._decisionPlanStart);
  }

  function findTableEntryForUpdate(table, u) {
    if (!Array.isArray(table) || table.length === 0) return null;
    if (Number.isInteger(u.slotIndex) && table[u.slotIndex] && table[u.slotIndex].kind === u.kind) {
      return table[u.slotIndex];
    }
    for (const entry of table) {
      if (entry.kind !== u.kind) continue;
      if (u.attrName != null && entry.attrName !== u.attrName) continue;
      if (entry.slotIndex === u.slotIndex) return entry;
    }
    return null;
  }

  function applyClassifiedPatchSlots(host, cls, writeOptions) {
    host.domSlotTable = collectLiveDomSlots(host.rootNode, baseAdapter);
    const updates = Array.isArray(cls.slotUpdates) ? cls.slotUpdates : [];
    const slotDetails = [];
    const reasons = [];
    let l1Ops = 0;
    let l2TextOps = 0;
    let attrOps = 0;
    let totalDomWrites = 0;

    for (const u of updates) {
      const tableEntry = findTableEntryForUpdate(host.domSlotTable, u);
      const irSlot = matchesIrSlotForUpdate(host, u, writeOptions);

      if (u.kind === 'text') {
        const newText = String(u.value == null ? '' : u.value);
        const previousText = tableEntry
          ? (typeof baseAdapter.getText === 'function' ? baseAdapter.getText(tableEntry.node) : String(u.oldValue || ''))
          : String(u.oldValue || '');
        if (previousText === newText && tableEntry) {
          slotDetails.push({
            slotIndex: u.slotIndex,
            name: u.name,
            slotName: u.slotName,
            irSlotName: irSlot ? irSlot.irSlotName : null,
            kind: 'text',
            value: newText,
            tier: 0,
            skipped: 'same-value',
          });
          continue;
        }

        let l1Done = false;
        let l1Res = null;
        let l1FailReason = null;
        const fixedOk = irSlot ? isFixedFrameCandidate(irSlot, host, writeOptions) : false;
        if (irSlot && fixedOk) {
          l1Res = attemptL1TextSlot(host, irSlot, newText, {
            kind: 'patch-slots',
            previousText,
            element: tableEntry ? (tableEntry.node.parentNode || host.rootNode) : host.rootNode,
            textNode: tableEntry ? tableEntry.node : null,
            slotName: irSlot.irSlotName,
            update: u,
            writeOptions,
          });
          if (l1Res.accepted) l1Done = true;
          else l1FailReason = l1Res.reason;
        } else if (irSlot) {
          l1FailReason = 'not-fixed-frame-isolated';
        } else {
          l1FailReason = 'no-matching-ir-text-slot';
        }

        if (l1Done) {
          l1Ops += 1;
          bump(host, 'l1SlotWrites');
          bump(host, 'slotTextL1Ops');
          if (tableEntry && baseAdapter.setText) {
            const w = baseAdapter.setText(tableEntry.node, newText, { paintOnly: true });
            if (w && w.changed) totalDomWrites += w.domWrites || 1;
            const parent = tableEntry.node.parentNode || tableEntry.node.parentElement;
            markNodeDirtyPaintOnly(parent || host.rootNode);
          }
          irSlot.lastText = newText;
          irSlot.lastTier = 1;
          host.slotStates[irSlot.slotName || irSlot.key] = { text: newText, lastTier: 1, lastResult: l1Res.result };
          slotDetails.push({
            slotIndex: u.slotIndex,
            name: u.name,
            slotName: u.slotName,
            irSlotName: irSlot.irSlotName,
            kind: 'text',
            value: newText,
            tier: 1,
            handle: irSlot.handle,
            result: l1Res.result,
          });
          continue;
        }

        // L2 local text path: in-place text node update, no HTML skeleton change, no planReconcile.
        l2TextOps += 1;
        bump(host, 'slotTextL2Ops');
        recordL2Delta(host, writeOptions, { reason: 'slot-l2-text', slotIndex: u.slotIndex });
        if (tableEntry && baseAdapter.setText) {
          const w = baseAdapter.setText(tableEntry.node, newText);
          if (w && w.changed) totalDomWrites += w.domWrites || 1;
        }
        const parentEl = tableEntry && (tableEntry.node.parentNode || tableEntry.node.parentElement);
        const slotInfo = {
          hostId: host.hostId,
          slotIndex: u.slotIndex,
          name: u.name,
          slotName: u.slotName,
          irSlotName: irSlot ? irSlot.irSlotName : null,
          kind: 'text',
          tier: 2,
          handle: irSlot ? irSlot.handle : undefined,
          element: parentEl || host.rootNode,
          textNode: tableEntry ? tableEntry.node : null,
          source: 'patch-slots',
        };
        notifyL2Text(host, writeOptions, slotInfo, newText, { l1FailReason, previousText, attrName: null });
        if (irSlot) host.slotStates[irSlot.slotName || irSlot.key] = { text: newText, lastTier: 2, lastResult: { tier: 2, reason: l1FailReason } };
        slotDetails.push({
          slotIndex: u.slotIndex,
          name: u.name,
          slotName: u.slotName,
          irSlotName: slotInfo.irSlotName,
          kind: 'text',
          value: newText,
          tier: 2,
          reason: l1FailReason || 'l2-local-text',
        });
        continue;
      }

      // Non-text slots (attr / class / style): precise attribute patch on committed DOM node.
      if (tableEntry && tableEntry.node) {
        const node = tableEntry.node;
        const attrName = u.kind === 'class' ? 'class' : (u.kind === 'style' ? 'style' : (u.attrName || tableEntry.attrName));
        const curVal = typeof baseAdapter.getAttribute === 'function' ? baseAdapter.getAttribute(node, attrName) : null;
        const nextVal = u.value == null ? '' : String(u.value);
        let equivalent = curVal === nextVal;
        if (attrName === 'style' && !equivalent) {
          equivalent = styleMapsEqual(parseInlineStyle(curVal || ''), parseInlineStyle(nextVal));
        } else if (attrName === 'class' && !equivalent) {
          equivalent = String(curVal || '').split(/\s+/).filter(Boolean).sort().join(' ') === nextVal.split(/\s+/).filter(Boolean).sort().join(' ');
        }
        if (!equivalent) {
          if (baseAdapter.setAttribute) {
            baseAdapter.setAttribute(node, attrName, nextVal);
            totalDomWrites += 1;
          }
          attrOps += 1;
          bump(host, 'slotAttrOps');
          recordL2Delta(host, writeOptions, { reason: 'slot-attr', attrName });
        }
        const attrSlotInfo = {
          hostId: host.hostId,
          slotIndex: u.slotIndex,
          name: u.name,
          slotName: u.slotName,
          kind: u.kind,
          attrName,
          element: node,
          oldValue: u.oldValue,
          value: nextVal,
        };
        const attrCb = (writeOptions && writeOptions.onL2AttrUpdate) || host.onL2AttrUpdate || options.onL2AttrUpdate;
        if (typeof attrCb === 'function' && !equivalent) callSafe(attrCb, [host.hostId, attrSlotInfo, nextVal]);
        slotDetails.push({
          slotIndex: u.slotIndex,
          name: u.name,
          slotName: u.slotName,
          kind: u.kind,
          attrName,
          value: nextVal,
          tier: 2,
          attrPatch: true,
          changed: !equivalent,
        });
      } else {
        reasons.push('slot-index-missing-in-dom:' + u.slotIndex);
      }
    }

    host.stats.domWriteCount += totalDomWrites;
    globalStats.domWriteCount += totalDomWrites;
    bump(host, 'domCommitCount', 1);
    syncCommittedFromDom(host);

    let route;
    if (slotDetails.length === 0) {
      route = 'noop';
      bump(host, 'noopCount');
      reasons.push('slot-updates-empty');
    } else if (l2TextOps > 0) {
      route = 'slot-l2-text';
      bump(host, 'slotPatchL2TextCount');
    } else if (l1Ops > 0) {
      route = 'slot-l1';
      bump(host, 'slotPatchL1Count');
    } else {
      route = 'slot-attr';
      bump(host, 'slotPatchAttrCount');
    }

    reasons.unshift(cls.skeletonKey ? 'same-skeleton:' + cls.skeletonKey : 'same-skeleton');
    return finishDecision(host, {
      route,
      reasons,
      slotDetails,
      noop: route === 'noop',
      action: cls.action,
      skeletonKey: cls.skeletonKey,
      domWriteCount: totalDomWrites,
      kernelStepCalls: 0,
      counts: { l1Ops, l2TextOps, attrOps },
    }, host._decisionPlanStart);
  }

  function runTrackedPlanReconcile(host, oldTree, template, slotData, planOptions) {
    bump(host, 'planReconcileCalls', 1);
    return plannerFn(oldTree, template, slotData, planOptions || {});
  }

  function executeKeyedReconcile(host, cls, writeOptions, oldHtml) {
    const { rootNode } = host;
    const planMeta = cls.plan || (cls.childrenPlan && cls.childrenPlan.plan) || {};
    const planTree = cls.tree || (cls.childrenPlan && cls.childrenPlan.tree) || planMeta.tree || null;
    const oldTree = (cls.childrenPlan && cls.childrenPlan.oldTree) || virtualTreeFromDom(rootNode, baseAdapter);

    let applyRes;
    try {
      if (typeof writeOptions.applyOps === 'function') {
        applyRes = writeOptions.applyOps(rootNode, cls.ops || [], { ...planMeta, oldTree }, baseAdapter);
      } else if (typeof baseAdapter.applyOps === 'function' && !baseAdapter.isDefaultFragmentAdapter) {
        applyRes = baseAdapter.applyOps(rootNode, cls.ops || [], { ...planMeta, oldTree });
      } else {
        applyRes = applyPlanOps(baseAdapter, rootNode, cls.ops || [], { ...planMeta, oldTree, tree: planTree });
      }
    } catch (err) {
      applyRes = { applied: false, needsFallback: true, reason: 'keyed-apply-error:' + (err && err.message ? err.message : String(err)) };
    }

    if (!applyRes || applyRes.needsFallback || applyRes.applied === false) {
      return runL3Path(host, cls.newHtml, writeOptions, {
        reason: (applyRes && applyRes.reason) || cls.reason || 'keyed-apply-fallback',
        reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
        extraReasons: ['keyed-reconcile-fallback-to-l3'],
      });
    }

    // Verify terminal DOM equivalence with parseHtml(newHtml); close whitespace gaps via a second
    // incremental planReconcile pass (still never full innerHTML replace).
    const targetParsed = parseHtmlTracked(cls.newHtml, host);
    const targetCanonical = toCanonicalRootFromParse(targetParsed);
    let currentCanonical = toCanonicalRootFromSnapshot(baseAdapter.snapshot(rootNode));
    let phase2OpsApplied = [];
    if (!treesDeepEqual(currentCanonical, targetCanonical)) {
      const exact = buildExactSlotTemplate(targetParsed);
      if (exact.parsedTemplate && exact.parsedTemplate.fastEligible) {
        const liveVirtual = virtualTreeFromDom(rootNode, baseAdapter);
        const oldTree2 = {
          type: 'root',
          id: 'root',
          tag: '#root',
          shapeKey: exact.parsedTemplate.componentShapeKey,
          componentShapeKey: exact.parsedTemplate.componentShapeKey,
          tagShapeKey: exact.parsedTemplate.tagShapeKey,
          templateKey: exact.parsedTemplate.templateKey,
          children: liveVirtual.children,
        };
        let plan2 = null;
        try {
          plan2 = runTrackedPlanReconcile(host, oldTree2, exact.parsedTemplate, exact.slotData, writeOptions.planReconcileOptions);
        } catch {
          plan2 = null;
        }
        if (plan2 && plan2.fullReplace === false && Array.isArray(plan2.ops)) {
          const r2 = applyPlanOps(baseAdapter, rootNode, plan2.ops, { oldTree: oldTree2, tree: plan2.tree });
          if (r2.applied) phase2OpsApplied = r2.appliedOps || [];
        }
      }
      currentCanonical = toCanonicalRootFromSnapshot(baseAdapter.snapshot(rootNode));
      if (!treesDeepEqual(currentCanonical, targetCanonical)) {
        convergeDomToCanonical(baseAdapter, rootNode, targetCanonical.children);
      }
    }

    const l2Fn = (writeOptions && writeOptions.onL2StructuralChange) || host.onL2StructuralChange || options.onL2StructuralChange;
    if (typeof l2Fn === 'function') {
      let hookResult;
      let hookThrew = false;
      try {
        hookResult = l2Fn(host.hostId, {
          hostId: host.hostId,
          route: 'keyed-reconcile',
          rootNode,
          oldHtml,
          newHtml: cls.newHtml,
          ops: cls.ops || [],
          appliedOps: (applyRes.appliedOps || []).concat(phase2OpsApplied),
          slotMappingNeedsRefresh: true,
        });
      } catch (err) {
        hookThrew = true;
        hookResult = { ok: false, error: err && err.message ? err.message : String(err) };
      }
      const hookFailed = hookThrew || hookResult === false || (isObject(hookResult) && (hookResult.ok === false || hookResult.failed === true || hookResult.fallbackL3 === true));
      if (hookFailed) {
        return runL3Path(host, cls.newHtml, writeOptions, {
          reason: 'l2-structural-change-failed',
          reasonCode: FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED,
          extraReasons: ['onL2StructuralChange-rejected-keyed-reconcile'],
        });
      }
    }

    bump(host, 'keyedReconcileCount');
    recordL2Delta(host, writeOptions, { reason: 'keyed-reconcile', route: 'keyed-reconcile' });
    bump(host, 'domCommitCount');
    const nonReuseCount = (cls.ops || []).filter((o) => o && o.op !== 'reuse' && o.op !== 'noop').length + phase2OpsApplied.length;
    host.stats.domWriteCount += nonReuseCount;
    globalStats.domWriteCount += nonReuseCount;
    host.slotMappingNeedsRefresh = true;
    syncCommittedFromDom(host);
    host.committedAst = targetCanonical;

    const remapFn = (writeOptions && writeOptions.onSlotsRemap) || host.onSlotsRemap || options.onSlotsRemap;
    if (typeof remapFn === 'function') {
      callSafe(remapFn, [host.hostId, {
        reason: 'keyed-reconcile',
        oldHtml,
        newHtml: cls.newHtml,
        slotMappingNeedsRefresh: true,
        rootNode,
      }]);
    }

    const opKinds = {};
    for (const o of cls.ops || []) {
      if (!o || !o.op) continue;
      opKinds[o.op] = (opKinds[o.op] || 0) + 1;
    }

    return finishDecision(host, {
      route: 'keyed-reconcile',
      reasons: ['skeleton-changed-keyed-reconcile', cls.bridgeAdapted ? 'bridge-adapted-slot-template' : 'm63-keyed-plan'],
      slotDetails: Object.keys(opKinds).map((k) => ({ op: k, count: opKinds[k] })),
      noop: false,
      action: 'keyed-reconcile',
      ops: cls.ops || [],
      opKinds,
      slotMappingNeedsRefresh: true,
      domWriteCount: nonReuseCount,
      kernelStepCalls: 0,
    }, host._decisionPlanStart);
  }

  function convergeDomToCanonical(adapter, parentNode, targetChildren) {
    for (let i = 0; i < targetChildren.length; i += 1) {
      const t = targetChildren[i];
      const current = getChildren(parentNode)[i] || null;
      const currentIsText = current && (isTextNode(current) || (adapter.isTextNode && adapter.isTextNode(current)));
      const targetIsText = t.type === 'text';
      if (!current || currentIsText !== targetIsText || (!targetIsText && String(current.tagName || '').toLowerCase() !== t.tag)) {
        const fresh = materializeCanonicalNode(adapter, t);
        adapter.insertBefore(parentNode, fresh, current || null);
        if (current) adapter.removeChild(parentNode, current);
        continue;
      }
      if (targetIsText) {
        if (adapter.getText(current) !== t.text) adapter.setText(current, t.text);
      } else {
        syncElementAttrsToCanonical(adapter, current, t);
        convergeDomToCanonical(adapter, current, t.children || []);
      }
    }
    const after = getChildren(parentNode);
    for (let i = after.length - 1; i >= targetChildren.length; i -= 1) {
      adapter.removeChild(parentNode, after[i]);
    }
  }

  function materializeCanonicalNode(adapter, t) {
    if (t.type === 'text') return adapter.createTextNode(t.text);
    const el = adapter.createElement(t.tag);
    syncElementAttrsToCanonical(adapter, el, t);
    for (const c of t.children || []) adapter.insertBefore(el, materializeCanonicalNode(adapter, c), null);
    return el;
  }

  function syncElementAttrsToCanonical(adapter, el, t) {
    const curAttrs = el.attrs || {};
    for (const k of Object.keys(curAttrs)) {
      if (k === 'class' || k === 'style') continue;
      if (!t.attrs || !Object.prototype.hasOwnProperty.call(t.attrs, k)) adapter.removeAttribute(el, k);
    }
    for (const k of Object.keys(t.attrs || {})) {
      if (adapter.getAttribute(el, k) !== t.attrs[k]) adapter.setAttribute(el, k, t.attrs[k]);
    }
    const targetCls = (t.classes || []).join(' ');
    const curClsArr = el._classes instanceof Set
      ? Array.from(el._classes)
      : String(adapter.getAttribute(el, 'class') || '').split(/\s+/).filter(Boolean);
    const curCls = curClsArr.join(' ');
    if (targetCls !== curCls) {
      if (targetCls === '') adapter.removeAttribute(el, 'class');
      else adapter.setAttribute(el, 'class', targetCls);
    }
    const targetStyleText = styleMapToText(t.style || {});
    if (targetStyleText !== '') adapter.setAttribute(el, 'style', targetStyleText);
    else if (el._styleAttrPresent || (el.style && el.style._values && Object.keys(el.style._values).length > 0)) adapter.removeAttribute(el, 'style');
  }

  function runL3Path(host, newHtml, writeOptions, meta) {
    const { rootNode } = host;
    const wasPinned = Boolean(meta.pinned);
    if (typeof baseAdapter.setInnerHTML !== 'function') {
      throw new Error('fragment-pipeline: domAdapter must provide setInnerHTML for L3 fallback');
    }
    baseAdapter.setInnerHTML(rootNode, newHtml);
    bump(host, 'l3FallbackCount');
    bump(host, 'innerHtmlFullWrites');
    bump(host, 'domCommitCount');
    bump(host, 'domWriteCount');
    if (wasPinned) {
      bump(host, 'pinnedFallbackCount');
    } else {
      circuitRecordL3(host, meta.reason || 'fallback-l3', meta.reasonCode, writeOptions);
    }
    recordL2Delta(host, writeOptions, { reason: 'l3-fallback', route: 'l3' });

    const targetParsed = parseHtmlTracked(newHtml, host);
    host.committedAst = toCanonicalRootFromParse(targetParsed);
    syncCommittedFromDom(host);
    host.committedAst = toCanonicalRootFromParse(targetParsed);
    host.slotMappingNeedsRefresh = true;

    const onL3 = (writeOptions && writeOptions.onL3Fallback) || host.onL3Fallback || options.onL3Fallback;
    if (typeof onL3 === 'function') {
      callSafe(onL3, [host.hostId, { reason: meta.reason || 'fallback-l3', pinned: host.pinned, html: newHtml }]);
    }

    const reasons = Array.isArray(meta.extraReasons) ? meta.extraReasons.slice() : [];
    if (meta.reason) reasons.push(String(meta.reason));
    return finishDecision(host, {
      route: 'l3',
      reasons,
      slotDetails: [],
      noop: false,
      action: 'fallback-l3',
      pinned: host.pinned,
      pinnedWrite: wasPinned,
      reasonCode: meta.reasonCode || FALLBACK_REASON_CODES.BRIDGE_REJECT,
      domWriteCount: 1,
      innerHtmlFullWrite: true,
      kernelStepCalls: 0,
    }, host._decisionPlanStart);
  }

  function classifyMarkupForHost(host, oldHtml, newHtml, writeOptions) {
    const args = {
      templateId: host.templateId || null,
      fragmentSlotName: (writeOptions && writeOptions.fragmentSlotName !== undefined) ? writeOptions.fragmentSlotName : (host.fragmentSlotName || null),
      oldHtml,
      newHtml,
      knownTemplates: host.knownTemplates,
      planReconcile: (t, tpl, data, opts) => runTrackedPlanReconcile(host, t, tpl, data, opts),
    };
    if (writeOptions && isObject(writeOptions.classifyArgs)) {
      Object.assign(args, writeOptions.classifyArgs);
      args.planReconcile = (t, tpl, data, opts) => runTrackedPlanReconcile(host, t, tpl, data, opts);
    }

    let cls;
    try {
      cls = classifyFragmentUpdate(args, { planReconcile: args.planReconcile });
    } catch (err) {
      return {
        action: 'fallback-l3',
        reason: 'classify-error:' + (err && err.message ? String(err.message) : String(err)),
        reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
        newHtml,
        requiresReconcile: false,
      };
    }

    if (cls && typeof cls.newHtml !== 'string') cls.newHtml = newHtml;

    if (cls.action === 'fallback-l3' && cls.reason === 'unknown-skeleton'
      && (writeOptions.allowBridgeKeyedAdaptation === true || host.allowBridgeKeyedAdaptation === true || (writeOptions.allowBridgeKeyedAdaptation === undefined && options.allowBridgeKeyedAdaptation === true))) {
      const adapted = tryBridgeKeyedAdaptation(host, oldHtml, newHtml, writeOptions);
      if (adapted) return adapted;
    }
    return cls;
  }

  function tryBridgeKeyedAdaptation(host, oldHtml, newHtml, writeOptions) {
    let targetParsed;
    try {
      targetParsed = parseHtmlTracked(newHtml, host);
    } catch {
      return null;
    }
    if (!targetParsed.children || targetParsed.children.length === 0) return null;
    let exact;
    try {
      exact = buildExactSlotTemplate(targetParsed);
    } catch {
      return null;
    }
    const tpl = exact.parsedTemplate;
    if (!tpl || tpl.fastEligible !== true || !tpl.root || !Array.isArray(tpl.root.children)) return null;

    const liveVirtual = virtualTreeFromDom(host.rootNode, baseAdapter);
    const oldTree = {
      type: 'root',
      id: 'root',
      tag: '#root',
      shapeKey: tpl.componentShapeKey,
      componentShapeKey: tpl.componentShapeKey,
      tagShapeKey: tpl.tagShapeKey,
      templateKey: tpl.templateKey,
      children: liveVirtual.children,
    };

    let planResult;
    try {
      planResult = runTrackedPlanReconcile(host, oldTree, tpl, exact.slotData, writeOptions && writeOptions.planReconcileOptions);
    } catch {
      return null;
    }
    if (!planResult || planResult.fullReplace !== false || !Array.isArray(planResult.ops) || !planResult.tree) return null;

    const plannedCanonical = toCanonicalRootFromSnapshot({ children: planResult.tree.children.map(canonicalVNode) });
    const targetCanonical = toCanonicalRootFromParse(targetParsed);
    if (!treesDeepEqual(plannedCanonical, targetCanonical)) return null;

    const nonReuse = planResult.ops.filter((o) => o && o.op !== 'reuse' && o.op !== 'noop');
    if (nonReuse.length === 0) {
      return { action: 'noop', reason: 'adapted-plan-noop', requiresReconcile: false, newHtml };
    }
    const hasStructural = nonReuse.some((o) => o.op === 'insertBefore' || o.op === 'remove' || o.op === 'moveBefore' || o.op === 'replaceNode');
    if (!hasStructural) return null;

    return {
      action: 'keyed-reconcile',
      templateId: host.templateId || null,
      newHtml,
      baseHtml: oldHtml,
      requiresReconcile: true,
      ops: planResult.ops,
      tree: planResult.tree,
      plan: planResult,
      fullReplace: false,
      slotData: exact.slotData,
      childrenPlan: { template: tpl, oldTree, slotData: exact.slotData, tree: planResult.tree, plan: planResult },
      bridgeAdapted: true,
    };
  }

  function executeMarkupImmediate(host, cls, writeOptions, oldHtml) {
    if (cls.action === 'noop') {
      bump(host, 'noopCount');
      syncCommittedFromDom(host);
      return finishDecision(host, {
        route: 'noop',
        reasons: [cls.reason || 'same-html'],
        slotDetails: [],
        noop: true,
        action: 'noop',
        domWriteCount: 0,
        kernelStepCalls: 0,
      }, host._decisionPlanStart);
    }
    if (cls.action === 'patch-slots') {
      const d = applyClassifiedPatchSlots(host, cls, writeOptions);
      if (typeof writeOptions.onClassified === 'function') callSafe(writeOptions.onClassified, [cls, d]);
      return d;
    }
    if (cls.action === 'keyed-reconcile') {
      return executeKeyedReconcile(host, cls, writeOptions, oldHtml);
    }
    return runL3Path(host, cls.newHtml, writeOptions, {
      reason: cls.reason || 'fallback-l3',
      reasonCode: cls.reasonCode || FALLBACK_REASON_CODES.BRIDGE_REJECT,
      extraReasons: [],
    });
  }

  function commitCoalescedHtmlToDom(host, targetHtml, lastWriteOptions) {
    host._decisionPlanStart = host.stats.planReconcileCalls;
    const wOpts = lastWriteOptions || {};
    // Preserve semantic equivalence check against DOM state:
    const currentDomHtml = serializeDomChildren(host.rootNode, baseAdapter);
    if (currentDomHtml === targetHtml || host.lastCommittedHtml === targetHtml) {
      bump(host, 'noopCount');
      syncCommittedFromDom(host);
      return finishDecision(host, {
        route: 'noop',
        reasons: ['coalesced-same-html'],
        slotDetails: [],
        noop: true,
        action: 'noop',
        domWriteCount: 0,
        kernelStepCalls: 0,
        coalescedCommit: true,
      }, host._decisionPlanStart);
    }
    const oldHtml = host.lastCommittedHtml;
    const cls = classifyMarkupForHost(host, oldHtml, targetHtml, wOpts);
    const d = executeMarkupImmediate(host, cls, wOpts, oldHtml);
    d.coalescedCommit = true;
    d.lastCommittedHtml = host.lastCommittedHtml;
    return d;
  }

  const commitQueue = createCommitQueue({
    flushFn: (hid, descriptor) => {
      const host = hosts.get(hid);
      if (!host || !descriptor) return;
      const targetHtml = typeof descriptor.html === 'string' ? descriptor.html : descriptor.finalHtml;
      if (typeof targetHtml === 'string') {
        commitCoalescedHtmlToDom(host, targetHtml, host._pendingWriteOptions || {});
      }
    },
  });

  function requireHost(hostId) {
    const host = hosts.get(hostId);
    if (!host) throw new Error(`createFragmentPipeline: unknown hostId '${String(hostId)}'`);
    return host;
  }

  function registerFragmentHost(hostId, hostSpec = {}) {
    if (hostId === undefined || hostId === null) throw new TypeError('registerFragmentHost: hostId is required');
    if (!isObject(hostSpec)) throw new TypeError('registerFragmentHost: host spec must be an object');
    const rootNode = hostSpec.rootNode;
    if (!rootNode || typeof rootNode !== 'object') {
      throw new TypeError('registerFragmentHost: hostSpec.rootNode must be a DOM node object');
    }

    if (hosts.has(hostId)) unregisterFragmentHost(hostId);

    const templateId = hostSpec.templateId || (isObject(hostSpec.templateSpec) && hostSpec.templateSpec.templateId) || null;
    const templateNorm = normalizeTemplateSpec(hostSpec.templateSpec || hostSpec.template || null, templateId, parseTemplateTracked);
    const irSlots = resolveHostIrSlots(hostSpec, templateNorm);

    const knownTemplates = [];
    if (Array.isArray(hostSpec.knownTemplates)) knownTemplates.push(...hostSpec.knownTemplates);
    if (Array.isArray(options.knownTemplates)) knownTemplates.push(...options.knownTemplates);
    for (const t of templateNorm.knownTemplates) knownTemplates.push(t);

    const host = {
      hostId,
      rootNode,
      templateId,
      allowBridgeKeyedAdaptation: hostSpec.allowBridgeKeyedAdaptation,
      templateSpec: hostSpec.templateSpec,
      templateNorm,
      irSlots,
      slotStates: {},
      fragmentSlotName: hostSpec.fragmentSlotName || null,
      defaultTextSlotName: hostSpec.defaultTextSlotName || (hostSpec.slots ? Object.keys(hostSpec.slots)[0] : undefined),
      defaultHandle: hostSpec.handle,
      isFixedFrame: hostSpec.isFixedFrame === true,
      textSlotFrame: hostSpec.textSlotFrame,
      advanceProvider: hostSpec.advanceProvider,
      pipelineAdvanceProvider: options.advanceProvider,
      runtime: hostSpec.runtime || options.runtime || null,
      tierController: hostSpec.tierController || options.tierController || null,
      tierHandle: hostSpec.tierHandle || hostSpec.runtimeHandle || null,
      kernelStepOnL2: hostSpec.kernelStepOnL2,
      updateTextSlotFn: hostSpec.updateTextSlot,
      canUseL1Text: hostSpec.canUseL1Text,
      onTextSlotPatch: hostSpec.onTextSlotPatch,
      onL2TextUpdate: hostSpec.onL2TextUpdate,
      onL2AttrUpdate: hostSpec.onL2AttrUpdate,
      onL2StructuralChange: hostSpec.onL2StructuralChange,
      onSlotsRemap: hostSpec.onSlotsRemap,
      onL3Fallback: hostSpec.onL3Fallback,
      onCircuitOpen: hostSpec.onCircuitOpen,
      knownTemplates,
      circuitKey: hostSpec.circuitKey !== undefined ? hostSpec.circuitKey : hostId,
      policy: makeHostPolicy({ ...hostSpec, hostId }),
      pinned: Boolean(hostSpec.pinned),
      pinnedAt: null,
      visible: true,
      stats: createStatsRecord(),
      lastCommittedHtml: '',
      lastRequestedHtml: '',
      committedAst: { type: 'root', tag: '#root', children: [] },
      slotMappingNeedsRefresh: false,
      lastDecision: null,
      lastDecisionHistory: [],
      _decisionPlanStart: 0,
      _pendingWriteOptions: null,
    };

    for (const key of Object.keys(irSlots)) {
      const s = irSlots[key];
      host.slotStates[s.slotName || key] = { text: undefined, lastTier: null, lastResult: null };
    }

    if (hostSpec.htmlInitial !== undefined && hostSpec.htmlInitial !== null) {
      const beforeL3 = globalStats.innerHtmlFullWrites;
      const beforeHostL3 = host.stats.innerHtmlFullWrites;
      const beforeDomCommits = host.stats.domCommitCount;
      const beforeGlobalDomCommits = globalStats.domCommitCount;
      baseAdapter.setInnerHTML(rootNode, String(hostSpec.htmlInitial));
      host.stats.innerHtmlFullWrites = beforeHostL3;
      globalStats.innerHtmlFullWrites = beforeL3;
      host.stats.domCommitCount = beforeDomCommits;
      globalStats.domCommitCount = beforeGlobalDomCommits;
    }
    syncCommittedFromDom(host);

    hosts.set(hostId, host);
    return {
      hostId,
      rootNode,
      lastCommittedHtml: host.lastCommittedHtml,
      slotCount: Object.keys(irSlots).length,
    };
  }

  function isSemanticallySameAsDom(host, htmlStr) {
    if (host.lastRequestedHtml !== undefined && htmlStr === host.lastRequestedHtml) return true;
    if (htmlStr === host.lastCommittedHtml) return true;
    return false;
  }

  function writeHtml(hostId, html, writeOptions = {}) {
    const host = requireHost(hostId);
    const wOpts = isObject(writeOptions) ? writeOptions : {};
    bump(host, 'totalWrites');
    host._decisionPlanStart = host.stats.planReconcileCalls;

    const pinned = circuitIsPinned(host);
    const strHtml = normalizeHtmlInput(html);
    const desc = describeInnerHTMLInput(html, wOpts.slotData, wOpts);

    if (pinned) {
      if (commitQueue.hasPending(hostId)) commitQueue.flush(hostId);
      syncCommittedFromDom(host);
      const d = runL3Path(host, strHtml, wOpts, {
        reason: 'circuit-open-pinned',
        reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        pinned: true,
        extraReasons: ['host-pinned-in-l3'],
      });
      host.lastRequestedHtml = strHtml;
      return d;
    }

    if (desc.handled === true && (desc.kind === 'textOnly' || desc.kind === 'emptyClear')) {
      if (commitQueue.hasPending(hostId)) commitQueue.flush(hostId);
      const d = executeTextFastPath(host, desc, strHtml, wOpts);
      host.lastRequestedHtml = strHtml;
      d.lastCommittedHtml = host.lastCommittedHtml;
      return d;
    }

    const isCoalesced = wOpts.coalesce !== undefined
      ? wOpts.coalesce === true
      : (wOpts.immediate === true ? false : (options.coalesce === true || options.deferCommit === true));

    if (isCoalesced) {
      // Classify immediately for observability, defer DOM mutation to commitQueue flush.
      const classifyBase = commitQueue.hasPending(hostId) ? host.lastRequestedHtml : host.lastCommittedHtml;
      const cls = classifyMarkupForHost(host, classifyBase, strHtml, wOpts);
      host.lastRequestedHtml = strHtml;
      host._pendingWriteOptions = wOpts;
      commitQueue.enqueue(hostId, { html: strHtml });
      bump(host, 'coalescedEnqueuedCount');

      const route = cls.action === 'patch-slots'
        ? (cls.slotUpdates && cls.slotUpdates.some((u) => u.kind === 'text') ? 'slot-l2-text' : 'slot-attr')
        : (cls.action === 'keyed-reconcile' ? 'keyed-reconcile' : (cls.action === 'noop' ? 'noop' : 'l3'));
      return finishDecision(host, {
        route,
        reasons: [cls.reason || cls.action || 'coalesced-markup', 'classified-immediately-dom-deferred-to-flush'],
        slotDetails: cls.slotUpdates ? cls.slotUpdates.map((u) => ({ slotIndex: u.slotIndex, name: u.name, kind: u.kind, value: u.value })) : [],
        noop: cls.action === 'noop',
        action: cls.action,
        pending: true,
        committed: false,
        kernelStepCalls: 0,
      }, host._decisionPlanStart);
    }

    // Immediate markup write.
    if (isSemanticallySameAsDom(host, strHtml)) {
      bump(host, 'noopCount');
      syncCommittedFromDom(host, strHtml);
      return finishDecision(host, {
        route: 'noop',
        reasons: ['same-html'],
        slotDetails: [],
        noop: true,
        action: 'noop',
        domWriteCount: 0,
        kernelStepCalls: 0,
      }, host._decisionPlanStart);
    }

    const oldHtml = host.lastCommittedHtml;
    const cls = classifyMarkupForHost(host, oldHtml, strHtml, wOpts);
    const decision = executeMarkupImmediate(host, cls, wOpts, oldHtml);
    host.lastRequestedHtml = strHtml;
    decision.lastCommittedHtml = host.lastCommittedHtml;
    decision.lastRequestedHtml = strHtml;
    decision.pending = false;
    decision.committed = true;
    return decision;
  }

  function flush(hostId) {
    if (hostId !== undefined) {
      const host = requireHost(hostId);
      const pendingCount = commitQueue.getPendingCount(hostId);
      bump(host, 'flushCalls', 1);
      bumpGlobalOnly('flushCalls', 1);
      if (pendingCount > 0) {
        bump(host, 'coalescedSupersededCount', Math.max(0, pendingCount - 1));
        host._decisionPlanStart = host.stats.planReconcileCalls;
        commitQueue.flush(hostId);
        host.lastCommittedHtml = serializeDomChildren(host.rootNode, baseAdapter);
        host.lastRequestedHtml = host.lastCommittedHtml;
      }
      return {
        flushedHosts: pendingCount > 0 ? 1 : 0,
        hostId,
        pendingBefore: pendingCount,
        domCommitCount: host.stats.domCommitCount,
        lastCommittedHtml: host.lastCommittedHtml,
      };
    }

    bumpGlobalOnly('flushCalls', 1);
    const pendingHosts = [];
    for (const [hid, h] of hosts) {
      const count = commitQueue.getPendingCount(hid);
      if (count > 0) pendingHosts.push({ hid, h, count });
    }
    commitQueue.flush();
    for (const item of pendingHosts) {
      bump(item.h, 'flushCalls', 1);
      bump(item.h, 'coalescedSupersededCount', Math.max(0, item.count - 1));
      syncCommittedFromDom(item.h);
    }
    return {
      flushedHosts: pendingHosts.length,
      flushed: pendingHosts.map((p) => p.hid),
      totalCoalesced: commitQueue.snapshotStats().totalCoalesced,
    };
  }

  function setHostVisible(hostId, visible) {
    const host = requireHost(hostId);
    const vis = visible !== false;
    if (commitQueue.hasPending(hostId)) flush(hostId);
    const unpinned = circuitUnpin(host);
    host.visible = vis;
    return { hostId, visible: vis, unpinned, pinned: host.pinned };
  }

  function unregisterFragmentHost(hostId) {
    const host = hosts.get(hostId);
    if (!host) return false;
    commitQueue.clear(hostId);
    try {
      if (host.policy && typeof host.policy.detach === 'function') host.policy.detach(host.circuitKey);
    } catch { /* ignore */ }
    hosts.delete(hostId);
    return true;
  }

  function getHostStats(hostId) {
    const host = requireHost(hostId);
    return {
      ...host.stats,
      pinned: host.pinned,
      visible: host.visible,
      lastCommittedHtml: host.lastCommittedHtml,
      slotMappingNeedsRefresh: host.slotMappingNeedsRefresh,
    };
  }

  function getGlobalStats() {
    return {
      ...globalStats,
      hosts: hosts.size,
      pinnedHosts: Array.from(hosts.values()).filter((h) => h.pinned).length,
      commitQueue: commitQueue.snapshotStats(),
    };
  }

  function lastDecision(hostId) {
    const host = requireHost(hostId);
    return host.lastDecision;
  }

  function getHostState(hostId) {
    const host = requireHost(hostId);
    return {
      hostId: host.hostId,
      lastCommittedHtml: host.lastCommittedHtml,
      lastRequestedHtml: host.lastRequestedHtml,
      committedAst: host.committedAst,
      pinned: host.pinned,
      visible: host.visible,
      circuitKey: host.circuitKey,
      slotMappingNeedsRefresh: host.slotMappingNeedsRefresh,
    };
  }

  function getSlotState(hostId, slotName) {
    const host = requireHost(hostId);
    const s = host.slotStates[slotName];
    return s ? { ...s } : null;
  }

  function barrier(hostId) {
    return flush(hostId);
  }

  void sharedPolicy;
  void ROUTE_COUNTER;

  return {
    registerFragmentHost,
    unregisterFragmentHost,
    writeHtml,
    flush,
    barrier,
    setHostVisible,
    getHostStats,
    getGlobalStats,
    lastDecision,
    getHostState,
    getSlotState,
    commitQueue,
    domAdapter: baseAdapter,
    innerHTMLInterceptor,
  };
}

export default createFragmentPipeline;
