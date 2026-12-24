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
import { parseHtml, parseTemplate, parseInlineStyle, tokenizeHtml } from '../reconcile/skeleton.mjs';
import { updateTextSlot as defaultUpdateTextSlot } from '../runtime/slots-update.mjs';
import {
  createFallbackPolicy,
  FALLBACK_REASON_CODES,
  DEFAULT_PIN_DURATION_MS,
} from '../fallback-policy/index.mjs';
import {
  createDomAdapter,
  serializeDomChildren,
  snapshotDomNode,
  canonicalRootSnapshot,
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

// Ledger contract:
// - `totalWrites` counts requested writeHtml() calls.
// - Execution route buckets (noopCount + textOnlyL1Count + textOnlyL2Count + emptyClearCount +
//   slotPatchL1Count + slotPatchL2TextCount + slotPatchAttrCount + keyedReconcileCount + l3FallbackCount)
//   count actually executed commit outcomes. `pinnedFallbackCount` is a subset info counter of L3 writes
//   executed while pinned and must not be added a second time in the sum.
// - In coalesce mode, queued requests whose DOM commits are merged (or superseded by a later immediate
//   write) increment `coalescedSuppressedCount`, so the identity
//     sum(executionBuckets) + coalescedSuppressedCount === totalWrites
//   holds unconditionally.
// - `htmlParseCalls` (alias `pipelineExplicitParseCalls`) counts ONLY explicit parseHtml() calls made by
//   pipeline code itself; it does NOT count the multiple internal HTML parses/tokenizations that
//   M63 classifyFragmentUpdate performs on every classification call.
// - With `coalesce: true`, markup writeHtml() classifies immediately via classifyFragmentUpdate (which
//   pre-runs planReconcile for keyed candidates, reflected in planReconcileCalls) and then flush()
//   plans again for the final merged HTML commit.
const EXECUTION_BUCKET_KEYS = Object.freeze([
  'noopCount',
  'textOnlyL1Count',
  'textOnlyL2Count',
  'emptyClearCount',
  'slotPatchL1Count',
  'slotPatchL2TextCount',
  'slotPatchAttrCount',
  'keyedReconcileCount',
  'l3FallbackCount',
]);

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
  'coalescedSuppressedCount',
  'committedBatchCount',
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

const FALLBACK_CANDIDATE_ATTRS = [
  'id', 'data-key', 'title', 'value', 'src', 'href', 'type', 'disabled', 'checked', 'name',
  'alt', 'role', 'hidden', 'placeholder', 'data-id', 'data-v', 'draggable', 'aria-label',
];

// Extract candidate attribute names from HTML strings using the pure tokenizer (never parseHtml).
function candidateAttrNamesFromHtml(htmlList) {
  const out = new Set(FALLBACK_CANDIDATE_ATTRS);
  for (const html of htmlList || []) {
    if (typeof html !== 'string' || html.indexOf('<') === -1) continue;
    try {
      for (const tok of tokenizeHtml(html, { interpolate: false, flags: {} })) {
        if (tok.type !== 'open' || !Array.isArray(tok.attrs)) continue;
        for (const a of tok.attrs) {
          if (a && a.nameLower && a.nameLower !== 'class' && a.nameLower !== 'style') out.add(a.nameLower);
        }
      }
    } catch { /* ignore malformed snippet hints */ }
  }
  return Array.from(out).sort(codeUnitCompare);
}

// Pure live-DOM slot walk in the exact order of M63 extractFragmentSkeleton().slots.
// Zero HTML parsing: slot presence is read from live element attribute/class/style state.
export function collectLiveDomSlots(rootNode, domAdapter, candidateAttrNames = null) {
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
      if (node.attrs && typeof node.attrs === 'object' && Object.keys(node.attrs).length > 0) {
        for (const k of Object.keys(node.attrs)) {
          if (k === 'class' || k === 'style') continue;
          if (node.attrs[k] !== undefined && node.attrs[k] !== null) attrs[k] = String(node.attrs[k]);
        }
      } else if (domAdapter && typeof domAdapter.getAttribute === 'function') {
        // Pure-interface adapter storing attributes in a WeakMap: probe candidate names via getAttribute.
        const candidates = new Set(FALLBACK_CANDIDATE_ATTRS);
        if (Array.isArray(candidateAttrNames)) for (const n of candidateAttrNames) candidates.add(String(n).toLowerCase());
        if (typeof domAdapter.attributesOf === 'function') {
          try {
            const list = domAdapter.attributesOf(node);
            if (Array.isArray(list)) for (const n of list) candidates.add(String(n).toLowerCase());
            else if (list && typeof list === 'object') for (const n of Object.keys(list)) candidates.add(n);
          } catch { /* ignore */ }
        }
        for (const name of candidates) {
          if (name === 'class' || name === 'style') continue;
          const v = domAdapter.getAttribute(node, name);
          if (v !== undefined && v !== null) attrs[name] = String(v);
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

function isTextIrSlotDescriptor(slot) {
  if (!slot) return false;
  const kind = slot.kind || (slot.raw && (slot.raw.kind || slot.raw.type));
  if (kind !== undefined && kind !== null) return kind === 'text';
  return true;
}

function normalizeSlotIndexValue(v) {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return null;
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
        expr: entry.expr !== undefined ? entry.expr : undefined,
        slotIndex: entry.slotIndex !== undefined ? entry.slotIndex : (entry.m0Index !== undefined ? entry.m0Index : undefined),
        kind: entry.kind || entry.type,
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

function normalizePathString(p) {
  if (typeof p === 'string') return p;
  if (Array.isArray(p)) return '/' + p.map(String).join('/');
  return null;
}

// Strict identity-based binding between a DOM text slot update and a registered IR text slot.
// NEVER guesses across positions (no "N-th changed slot -> N-th registered key" ordinal mapping).
function matchesIrSlotForUpdate(host, update, tableEntry, writeOptions, usedIrSlots) {
  const irSlots = host.irSlots;
  const isUsed = (s) => Boolean(usedIrSlots && s && usedIrSlots.has(s.key));
  const pathOfEntry = tableEntry && tableEntry.path
    ? tableEntry.path
    : findPathForSlotIndex(host.domSlotTable, update.slotIndex);

  const claim = (s) => {
    if (!s || isUsed(s) || !isTextIrSlotDescriptor(s)) return null;
    return decorateSlotSpec(host, s);
  };

  // Explicit slotPathBindings map (DOM path or slotIndex -> IR slot key) takes precedence when exact.
  if (writeOptions && isObject(writeOptions.slotPathBindings)) {
    const bindings = writeOptions.slotPathBindings;
    const mapped = (pathOfEntry && bindings[pathOfEntry]) || bindings[update.slotIndex] || bindings[update.name];
    if (mapped && irSlots[mapped]) {
      const got = claim(irSlots[mapped]);
      if (got) return got;
    }
  }

  // a) Explicit slotIndex (or m0Index) on IR slot config matches update.slotIndex.
  for (const key of Object.keys(irSlots)) {
    const s = irSlots[key];
    if (!s || !isTextIrSlotDescriptor(s)) continue;
    const explicitIdx = normalizeSlotIndexValue(s.slotIndex !== undefined ? s.slotIndex : (s.raw && s.raw.slotIndex));
    if (explicitIdx !== null && explicitIdx === update.slotIndex) {
      const got = claim(s);
      if (got) return got;
    }
  }

  // b) Explicit path on IR slot config matches DOM slot's structural path exactly.
  if (pathOfEntry) {
    for (const key of Object.keys(irSlots)) {
      const s = irSlots[key];
      if (!s || !s.path || !isTextIrSlotDescriptor(s)) continue;
      if (normalizePathString(s.path) === pathOfEntry) {
        const got = claim(s);
        if (got) return got;
      }
    }
  }

  // c) Semantic binding by expr / name — only when it uniquely identifies ONE DOM slot
  //    and maps to an IR slot explicitly carrying that expr/name (never positional).
  const updateExpr = update.expr !== undefined && update.expr !== null && update.expr !== ''
    ? String(update.expr)
    : null;
  const semanticKeys = [];
  if (updateExpr) semanticKeys.push(updateExpr);
  else if (update.name && !/^(text|attr|class|style):\d+$/.test(String(update.name))) semanticKeys.push(String(update.name));

  for (const sem of semanticKeys) {
    if (irSlots[sem]) {
      const got = claim(irSlots[sem]);
      if (got) return got;
    }
    const named = [];
    for (const key of Object.keys(irSlots)) {
      const s = irSlots[key];
      if (!s || !isTextIrSlotDescriptor(s)) continue;
      const sExpr = s.expr !== undefined && s.expr !== null ? String(s.expr) : null;
      if (sExpr === sem) named.push(s);
    }
    if (named.length === 1) {
      const got = claim(named[0]);
      if (got) return got;
    }
  }

  // d) Degenerate case allowed ONLY when BOTH the IR slot registry has exactly 1 text IR slot AND
  //    the fragment contains exactly 1 DOM text slot, and THIS update IS that single DOM text slot.
  const allIrKeys = Object.keys(irSlots);
  const irTextSlots = allIrKeys.map((k) => irSlots[k]).filter((s) => s && isTextIrSlotDescriptor(s));
  const domTextEntries = (host.domSlotTable || []).filter((e) => e.kind === 'text');
  if (allIrKeys.length === 1 && irTextSlots.length === 1 && domTextEntries.length === 1
    && Number.isInteger(update.slotIndex) && domTextEntries[0].slotIndex === update.slotIndex) {
    const got = claim(irTextSlots[0]);
    if (got) return got;
  }

  return null;
}

function findPathForSlotIndex(table, slotIndex) {
  if (!Array.isArray(table) || !Number.isInteger(slotIndex)) return null;
  for (const entry of table) if (entry.slotIndex === slotIndex) return entry.path || null;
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
    childrenOf: (node) => getChildren(node),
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

  function queryUnderlyingPins(host) {
    const policy = host.policy;
    let pKnown = false;
    let pPinned = false;
    if (policy && typeof policy.isPinned === 'function') {
      try {
        pPinned = policy.isPinned(host.circuitKey) === true;
        pKnown = true;
      } catch { /* policy check unavailable */ }
    }
    let tcKnown = false;
    let tcPinned = false;
    if (host.tierController && host.tierHandle && typeof host.tierController.isPinned === 'function') {
      try {
        tcPinned = host.tierController.isPinned(host.tierHandle) === true;
        tcKnown = true;
      } catch { /* tier controller check unavailable */ }
    }
    return { pKnown, pPinned, tcKnown, tcPinned };
  }

  function circuitIsPinned(host) {
    const { pKnown, pPinned, tcKnown, tcPinned } = queryUnderlyingPins(host);
    const anyUnderlyingPinned = pPinned || tcPinned;
    if (anyUnderlyingPinned) {
      host.pinned = true;
      if (host.pinnedAt === null) host.pinnedAt = clock();
      return true;
    }

    if (host.pinned) {
      // Both underlying controllers report unpinned (or cooled down).
      if (pKnown || tcKnown) {
        host.pinned = false;
        host.pinnedAt = null;
        bump(host, 'unpinCount', 1);
        return false;
      }
      // No queryable controller: time-based cooldown fallback.
      const duration = host.pinDurationMs || options.pinDurationMs || DEFAULT_PIN_DURATION_MS;
      if (host.pinnedAt !== null && clock() - host.pinnedAt >= duration) {
        host.pinned = false;
        host.pinnedAt = null;
        bump(host, 'unpinCount', 1);
        return false;
      }
      return true;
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
    const wasPinned = circuitIsPinned(host) || host.pinned;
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
    // Also release any M20 TierController pin on the host's runtime handle using its public API.
    const tc = host.tierController || (host.runtime && host.runtime.tierController) || null;
    const th = host.tierHandle;
    if (tc && th) {
      try {
        if (typeof tc.unpinInstance === 'function') tc.unpinInstance(th);
        else if (typeof tc.detach === 'function') {
          tc.detach(th);
          if (typeof tc.attach === 'function') tc.attach(th);
        }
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

  function buildAttrHintsForDom(host) {
    // Collect candidate attribute names from host templates and last committed HTML (tokenize only, no parseHtml).
    const htmls = [host.lastCommittedHtml || '', host.lastRequestedHtml || ''];
    if (typeof host.templateNorm.templateSource === 'string') htmls.push(host.templateNorm.templateSource);
    for (const kt of host.knownTemplates || []) {
      if (typeof kt === 'string') htmls.push(kt);
      else if (kt && typeof kt.html === 'string') htmls.push(kt.html);
    }
    const names = candidateAttrNamesFromHtml(htmls);
    return { get: () => names };
  }

  function serializeLiveDom(host) {
    return serializeDomChildren(host.rootNode, baseAdapter, buildAttrHintsForDom(host));
  }

  function liveRootCanonical(host) {
    return canonicalRootSnapshot(host.rootNode, baseAdapter, buildAttrHintsForDom(host));
  }

  function syncCommittedFromDom(host, requestedHtml) {
    host.lastCommittedHtml = serializeLiveDom(host);
    host.committedAst = liveRootCanonical(host);
    if (requestedHtml !== undefined) host.lastRequestedHtml = requestedHtml;
    else if (host.lastRequestedHtml === undefined || host.lastRequestedHtml === null) host.lastRequestedHtml = host.lastCommittedHtml;
    return host.lastCommittedHtml;
  }

  // L1 contract (strict, honest):
  // An L1 IR slot write is accepted ONLY when an actual executor ran and returned tier === 1:
  //   1) updateTextSlot fn (injected options.updateTextSlot / slot.updateTextSlot / host.updateTextSlot)
  //      or M20 updateTextSlot(runtime, handle, slotName, text, options) returning { tier: 1 }.
  //   2) onTextSlotPatch(slot, patch) hook returning { tier: 1 } (or handled === true with no tier:2/3),
  //      or literal `true`. Hook contract: returning { tier: 2 } / { tier: 3 } / false declines L1;
  //      returning nothing/undefined WITHOUT recording an IR write is not treated as an L1 success
  //      unless explicit `hookL1Contract: 'm77'` is opted into (M77 innerhtml-bridge treats non-declined
  //      return as accepted; here we require explicit { tier: 1 } / handled:true / true by default).
  // Before invoking any executor, a cheap deterministic pre-check verifies fixed-frame width when
  // advanceProvider is available: if measured width exceeds fixedFrameWidth (+ widthTolerancePx) or
  // line count exceeds fixedLineCount, L1 is declined without calling the hook and falls to L2.
  function attemptL1TextSlot(host, slot, text, ctx) {
    const slotRuntime = slot.runtime || host.runtime || options.runtime;
    const handle = slot.handle !== undefined ? slot.handle : (host.defaultHandle !== undefined ? host.defaultHandle : undefined);
    const irSlotName = slot.irSlotName || slot.slotName;
    const frameOpts = buildFrameOptions(slot, ctx.writeOptions || {}, host);

    const customFn = (ctx.writeOptions && typeof ctx.writeOptions.updateTextSlot === 'function' && ctx.writeOptions.updateTextSlot)
      || slot.updateTextSlotFn
      || host.updateTextSlotFn
      || (typeof options.updateTextSlot === 'function' ? options.updateTextSlot : null);

    const hasRuntimeExecutor = Boolean(slotRuntime && handle !== undefined && handle !== null && irSlotName
      && (typeof slotRuntime.updateTextSlot === 'function' || typeof defaultUpdateTextSlot === 'function'));
    const hasHandleExecutor = Boolean(handle && typeof handle.updateTextSlot === 'function');
    const patchHook = (ctx.writeOptions && ctx.writeOptions.onTextSlotPatch)
      || slot.onTextSlotPatch
      || host.onTextSlotPatch
      || options.onTextSlotPatch;
    const hasPatchHook = typeof patchHook === 'function';

    if (!customFn && !hasRuntimeExecutor && !hasHandleExecutor && !hasPatchHook) {
      return { accepted: false, tier: 2, result: null, reason: 'no-l1-executor-available' };
    }

    // Deterministic pre-admission width check when advanceProvider and numeric fixedFrameWidth exist.
    const provider = frameOpts.advanceProvider
      || (slotRuntime && slotRuntime.advanceProvider)
      || null;
    if (typeof provider === 'function' && typeof frameOpts.fixedFrameWidth === 'number' && Number.isFinite(frameOpts.fixedFrameWidth)) {
      try {
        const measured = provider(text, { hostId: host.hostId, slotName: irSlotName, handle });
        const width = typeof measured === 'number' ? measured : (measured && typeof measured.width === 'number' ? measured.width : NaN);
        const tol = Number.isFinite(frameOpts.widthTolerancePx) ? frameOpts.widthTolerancePx : 0;
        if (Number.isFinite(width) && width > frameOpts.fixedFrameWidth + tol) {
          return { accepted: false, tier: 2, result: { tier: 2, reason: 'pre-admission-width-exceeds-frame' }, reason: 'pre-admission-width-exceeds-frame' };
        }
      } catch { /* defer to real executor */ }
    }

    let result = null;
    let invoked = false;
    try {
      if (customFn) {
        invoked = true;
        result = customFn(slotRuntime, handle, irSlotName, text, frameOpts, {
          hostId: host.hostId,
          slot: slot.raw || slot,
          slotName: irSlotName,
          previousText: ctx.previousText,
        });
      } else if (hasRuntimeExecutor) {
        invoked = true;
        if (typeof slotRuntime.updateTextSlot === 'function') {
          result = slotRuntime.updateTextSlot(handle, irSlotName, text, frameOpts);
        } else {
          result = defaultUpdateTextSlot(slotRuntime, handle, irSlotName, text, frameOpts);
        }
      } else if (hasHandleExecutor) {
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

    if (invoked) {
      if (result && typeof result === 'object') {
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
      if (result === true) {
        return { accepted: true, tier: 1, result: { tier: 1, reason: 'update-fn-returned-true' }, reason: 'update-fn-returned-true' };
      }
      // updateTextSlot fn ran but returned non-L1 -> do NOT fall through to patchHook and double-write.
      return { accepted: false, tier: 2, result, reason: 'l1-update-fn-non-l1-return' };
    }

    if (hasPatchHook) {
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
        const m77Mode = writeOptionsL1Mode(host, ctx);
        const declined = hookOut === false
          || (isObject(hookOut) && (hookOut.tier === 2 || hookOut.tier === 3 || hookOut.handled === false));
        const explicitlyAccepted = hookOut === true
          || (isObject(hookOut) && (hookOut.tier === 1 || hookOut.handled === true || hookOut.irSlotWritten === true))
          || (m77Mode && !declined && hookOut === undefined);
        if (explicitlyAccepted && !declined) {
          return { accepted: true, tier: 1, result: hookOut || { tier: 1, reason: 'hook-ok' }, reason: 'hook-accepted-tier1' };
        }
        return {
          accepted: false,
          tier: isObject(hookOut) && hookOut.tier === 3 ? 3 : 2,
          result: hookOut,
          reason: (isObject(hookOut) && hookOut.reason) || (declined ? 'l1-hook-declined' : 'l1-hook-returned-no-tier1-proof'),
        };
      } catch (err) {
        return { accepted: false, tier: 2, result: null, reason: 'l1-hook-error:' + (err && err.message ? String(err.message) : String(err)) };
      }
    }

    return { accepted: false, tier: 2, result: null, reason: 'no-l1-executor-available' };
  }

  function writeOptionsL1Mode(host, ctx) {
    if (ctx && ctx.writeOptions && ctx.writeOptions.m77HookReturnSemantics === true) return true;
    if (host && host.m77HookReturnSemantics === true) return true;
    if (options.m77HookReturnSemantics === true) return true;
    return false;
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

  function isNodeDefaultLike(node) {
    return Boolean(node && (Array.isArray(node._children) || Array.isArray(node.childNodes)));
  }

  function adapterIsNode(node) {
    if (baseAdapter && baseAdapter.isTextNode) return baseAdapter.isTextNode(node);
    return isTextNode(node);
  }

  function executeCustomAdapterTextFastPath(host, kind, text, writeOptions, candidateSlot, l1Decide) {
    const { rootNode } = host;
    const kidsBefore = getChildren(rootNode).filter((c) => c && c._pseudo !== true && c._pseudo !== '::before' && c._pseudo !== '::after');
    const isTextNodeFn = baseAdapter.isTextNode ? baseAdapter.isTextNode.bind(baseAdapter) : isTextNode;
    let domWrites = 0;
    let l1Accepted = false;
    let l1Result = null;
    let l1DeclineReason = null;
    let noop = false;
    let textNodeOut = null;

    if (kind === 'emptyClear') {
      if (kidsBefore.length === 0) {
        noop = true;
      } else {
        for (const c of kidsBefore) {
          baseAdapter.removeChild(rootNode, c);
          domWrites += 1;
        }
      }
    } else {
      const singleText = kidsBefore.length === 1 && isTextNodeFn(kidsBefore[0]) ? kidsBefore[0] : null;
      const prevText = singleText ? baseAdapter.getText(singleText) : kidsBefore.map((c) => baseAdapter.getText(c) || '').join('');
      if (singleText && prevText === text) {
        noop = true;
        textNodeOut = singleText;
      } else if (singleText) {
        const l1 = l1Decide(singleText);
        if (l1.accepted) {
          l1Accepted = true;
          l1Result = l1.result;
        }
        l1DeclineReason = l1.reason || null;
        if (!l1.alreadyApplied) {
          baseAdapter.setText(singleText, text);
          domWrites += 1;
        }
        textNodeOut = singleText;
      } else {
        for (const c of kidsBefore) {
          baseAdapter.removeChild(rootNode, c);
          domWrites += 1;
        }
        if (text !== '') {
          const tn = baseAdapter.createTextNode(text);
          baseAdapter.insertBefore(rootNode, tn, null);
          domWrites += 1;
          textNodeOut = tn;
        }
      }
    }

    return {
      noop,
      path: l1Accepted ? 'L1TextSlot' : (kind === 'emptyClear' ? 'emptyClear' : (domWrites === 0 ? 'noop' : 'L2SetText')),
      l1Accepted,
      l1Result,
      l1DeclineReason,
      domWriteCount: domWrites,
      textNode: textNodeOut,
      previousText: kidsBefore.map((c) => baseAdapter.getText(c) || '').join(''),
    };
  }

  function executeTextFastPath(host, desc, htmlStr, writeOptions) {
    const { rootNode } = host;
    const kind = desc.kind; // 'textOnly' | 'emptyClear'
    const text = desc.text;
    const slotNameOpt = writeOptions.slotName !== undefined ? writeOptions.slotName : host.defaultTextSlotName;

    let candidateSlot = null;
    if (slotNameOpt !== undefined && host.irSlots[slotNameOpt] && isTextIrSlotDescriptor(host.irSlots[slotNameOpt])) {
      candidateSlot = decorateSlotSpec(host, host.irSlots[slotNameOpt]);
    } else {
      const keys = Object.keys(host.irSlots).filter((k) => isTextIrSlotDescriptor(host.irSlots[k]));
      if (keys.length === 1) candidateSlot = decorateSlotSpec(host, host.irSlots[keys[0]]);
    }

    let l1DeclineReason = null;
    const explicitL1Evaluator = writeOptions.canUseL1Text !== undefined
      ? writeOptions.canUseL1Text
      : (candidateSlot && candidateSlot.canUseL1Text !== undefined
        ? candidateSlot.canUseL1Text
        : (host.canUseL1Text !== undefined ? host.canUseL1Text : options.canUseL1Text));

    const canAttemptL1 = (prevRenderedText, el, textNode) => {
      l1DeclineReason = null;
      if (kind !== 'textOnly' || text === '') return { accepted: false, reason: null, alreadyApplied: false };
      if (explicitL1Evaluator !== undefined && explicitL1Evaluator !== null) {
        if (typeof explicitL1Evaluator === 'function') {
          const verdict = explicitL1Evaluator({
            element: el, target: el, textNode: textNode || el, node: textNode || el,
            text, nextText: text, value: text, previousText: prevRenderedText, currentText: prevRenderedText,
            hostId: host.hostId, slot: candidateSlot,
          });
          if (verdict !== true) return { accepted: false, reason: 'canUseL1Text-false', alreadyApplied: false };
        } else if (explicitL1Evaluator !== true) {
          return { accepted: false, reason: 'canUseL1Text-false', alreadyApplied: false };
        }
      } else if (!candidateSlot || !isFixedFrameCandidate(candidateSlot, host, writeOptions)) {
        return { accepted: false, reason: candidateSlot ? 'text-slot-not-fixed-frame' : 'no-fixed-frame-text-slot', alreadyApplied: false };
      }

      const targetSlot = candidateSlot || {
        key: slotNameOpt || '__hostText',
        slotName: slotNameOpt || '__hostText',
        irSlotName: slotNameOpt || '__hostText',
        raw: { name: slotNameOpt || '__hostText', type: 'text' },
      };
      const res = attemptL1TextSlot(host, targetSlot, text, {
        kind: 'textOnly',
        previousText: prevRenderedText,
        element: el,
        textNode,
        slotName: targetSlot.irSlotName,
        writeOptions,
      });
      if (res.accepted) {
        candidateSlot && (candidateSlot.lastText = text);
        targetSlot.lastText = text;
        targetSlot.lastTier = 1;
        host._lastL1Hit = { slot: targetSlot, result: res.result };
        return { accepted: true, result: res.result, alreadyApplied: false };
      }
      host._lastL1Hit = null;
      l1DeclineReason = res.reason || 'l1-declined';
      return { accepted: false, reason: l1DeclineReason, alreadyApplied: false };
    };

    const prevDomWrite = baseAdapter.stats ? baseAdapter.stats.totalDomMutations : 0;
    let fastRes;
    let l1Hit = null;

    // Use M77 interceptor only on default-style DOM nodes (with real _children array storage);
    // for custom adapters with non-standard node storage (e.g. { kids, textVal }), execute the
    // exact equivalent fast path strictly through baseAdapter public interface methods to avoid
    // M77's internal _children manipulation and childNodes getter recursion.
    if (isNodeDefaultLike(rootNode)) {
      host._lastL1Hit = null;
      const callOptions = {
        adapter: interceptorAdapter,
        createTextNode: (t) => baseAdapter.createTextNode(t),
        mode: writeOptions.mode !== undefined ? writeOptions.mode : 0,
        trustedPlainText: writeOptions.trustedPlainText === true,
        slotName: slotNameOpt,
        canUseL1Text: () => true,
        onTextSlotPatch: (el, patch) => {
          const r = canAttemptL1(patch.previousText, el, patch.textNode);
          if (r.accepted) return { tier: 1, domUpdated: false };
          return { tier: 2, handled: false, reason: r.reason || 'l1-declined' };
        },
      };
      const m77Res = innerHTMLInterceptor(rootNode, htmlStr, undefined, callOptions);
      l1Hit = host._lastL1Hit || null;
      fastRes = {
        noop: m77Res.noop,
        path: m77Res.path,
        domWriteCount: m77Res.domWriteCount || 0,
        textNode: m77Res.textNode,
        previousText: m77Res.previousText,
      };
    } else {
      const prevTextGuess = getChildren(rootNode).map((c) => baseAdapter.getText(c) || '').join('');
      const custom = executeCustomAdapterTextFastPath(host, kind, text, writeOptions, candidateSlot, (textNode) => {
        const r = canAttemptL1(prevTextGuess, rootNode, textNode);
        if (r.accepted) l1Hit = host._lastL1Hit || { slot: candidateSlot, result: r.result };
        return r;
      });
      fastRes = custom;
      if (custom.l1Accepted && !l1Hit && candidateSlot) l1Hit = { slot: candidateSlot, result: custom.l1Result };
    }

    const nextDomWrite = baseAdapter.stats ? baseAdapter.stats.totalDomMutations : 0;
    const domWrites = Math.max(fastRes.domWriteCount || 0, Math.max(0, nextDomWrite - prevDomWrite));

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
    bump(host, 'committedBatchCount', 1);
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

    if (l1Hit || fastRes.path === 'L1TextSlot') {
      bump(host, 'textOnlyL1Count');
      bump(host, 'l1SlotWrites');
      bump(host, 'slotTextL1Ops');
      const l1Slot = l1Hit ? l1Hit.slot : candidateSlot;
      if (l1Slot) host.slotStates[l1Slot.slotName || l1Slot.key] = { text, lastTier: 1, lastResult: l1Hit ? l1Hit.result : fastRes.l1Result };
      markNodeDirtyPaintOnly(rootNode);
      return finishDecision(host, {
        route: 'textOnly-l1',
        reasons: ['textOnly-l1-admitted'],
        slotDetails: l1Slot ? [{ slotName: l1Slot.slotName || l1Slot.key, irSlotName: l1Slot.irSlotName, tier: 1, text, value: text, result: l1Hit ? l1Hit.result : fastRes.l1Result }] : [],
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
    notifyL2Text(host, writeOptions, slotInfo, text, { l1DeclineReason, reason: l1DeclineReason || 'non-isolated-or-l1-unproven' });
    if (candidateSlot) host.slotStates[candidateSlot.slotName || candidateSlot.key] = { text, lastTier: 2, lastResult: { tier: 2, reason: l1DeclineReason } };

    return finishDecision(host, {
      route: 'textOnly-l2',
      reasons: [l1DeclineReason || (candidateSlot ? 'text-slot-l1-not-admitted' : 'no-fixed-frame-text-slot')],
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

  function bumpCommittedBatch(host) {
    bump(host, 'domCommitCount', 1);
    bump(host, 'committedBatchCount', 1);
  }

  function applyClassifiedPatchSlots(host, cls, writeOptions) {
    host.domSlotTable = collectLiveDomSlots(host.rootNode, baseAdapter, buildAttrHintsForDom(host).get());
    const updates = Array.isArray(cls.slotUpdates) ? cls.slotUpdates : [];
    const slotDetails = [];
    const reasons = [];
    const usedIrSlots = new Set();
    let l1Ops = 0;
    let l2TextOps = 0;
    let attrOps = 0;
    let totalDomWrites = 0;

    for (const u of updates) {
      const tableEntry = findTableEntryForUpdate(host.domSlotTable, u);
      const irSlot = matchesIrSlotForUpdate(host, u, tableEntry, writeOptions, usedIrSlots);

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
          if (irSlot) usedIrSlots.add(irSlot.key);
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
        if (irSlot) usedIrSlots.add(irSlot.key);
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
          // Compare ordered class token sequences so `class="a b"` -> `class="b a"` is applied.
          const curTokens = String(curVal || '').split(/[\t\n\f\r ]+/).filter(Boolean).join(' ');
          const nextTokens = String(nextVal || '').split(/[\t\n\f\r ]+/).filter(Boolean).join(' ');
          equivalent = curTokens === nextTokens && (nextTokens !== '' || !node._classAttrPresent);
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

    // If M63 emitted empty/no-op slot updates (e.g. class="a b" -> class="b a" unordered class set),
    // verify canonical DOM equality against target parseHtml(newHtml) and apply precise attribute
    // corrections (never silently report noop while DOM differs from target).
    if (l1Ops === 0 && l2TextOps === 0 && attrOps === 0) {
      const targetParsed = parseHtmlTracked(cls.newHtml, host);
      const targetCanonical = toCanonicalRootFromParse(targetParsed);
      const curCanonical = liveRootCanonical(host);
      if (!treesDeepEqual(curCanonical, targetCanonical)) {
        applyNonStructuralCanonicalFixes(host, targetCanonical.children, (fn) => {
          fn();
          attrOps += 1;
        });
        reasons.push('canonical-attribute-order-or-serialization-alignment');
      }
    }

    host.stats.domWriteCount += totalDomWrites + attrOps;
    globalStats.domWriteCount += totalDomWrites + attrOps;
    syncCommittedFromDom(host);

    let route;
    if (slotDetails.length === 0 && attrOps === 0 && l1Ops === 0 && l2TextOps === 0) {
      route = 'noop';
      reasons.push('slot-updates-empty');
    } else if (l2TextOps > 0) {
      route = 'slot-l2-text';
    } else if (l1Ops > 0) {
      route = 'slot-l1';
    } else {
      route = 'slot-attr';
    }

    reasons.unshift(cls.skeletonKey ? 'same-skeleton:' + cls.skeletonKey : 'same-skeleton');
    return finishDecision(host, {
      route,
      reasons,
      slotDetails,
      noop: route === 'noop',
      action: cls.action,
      skeletonKey: cls.skeletonKey,
      domWriteCount: totalDomWrites + attrOps,
      kernelStepCalls: 0,
      counts: { l1Ops, l2TextOps, attrOps },
    }, host._decisionPlanStart);
  }

  // Precisely align non-structural attributes (class token order, inline style, attributes) on
  // existing elements with identical tree structure. Never changes element identities.
  function applyNonStructuralCanonicalFixes(host, targetChildren, countFn) {
    const dom = baseAdapter;
    const getKids = (n) => getChildren(n);
    const visit = (parentNode, tKids) => {
      const kids = getKids(parentNode);
      const n = Math.min(kids.length, tKids.length);
      for (let i = 0; i < n; i += 1) {
        const node = kids[i];
        const t = tKids[i];
        if (!node || !t || t.type === 'text') continue;
        const tag = String(node.tagName || '').toLowerCase();
        if (tag !== t.tag) continue;
        const targetCls = (t.classes || []).join(' ');
        const curCls = node._classes instanceof Set
          ? Array.from(node._classes).join(' ')
          : String(dom.getAttribute(node, 'class') || '');
        if (curCls !== targetCls) {
          countFn(() => {
            if (targetCls === '' && !(t.attrs && t.attrs.class !== undefined)) dom.removeAttribute(node, 'class');
            else dom.setAttribute(node, 'class', targetCls);
          });
        }
        for (const k of Object.keys(t.attrs || {})) {
          if (dom.getAttribute(node, k) !== t.attrs[k]) {
            countFn(() => dom.setAttribute(node, k, t.attrs[k]));
          }
        }
        const targetStyle = styleMapToText(t.style || {});
        const curStyle = styleMapToText(parseInlineStyle(String(dom.getAttribute(node, 'style') || '')));
        if (targetStyle !== '' && curStyle !== targetStyle) {
          countFn(() => dom.setAttribute(node, 'style', targetStyle));
        }
        visit(node, t.children || []);
      }
    };
    visit(host.rootNode, targetChildren);
  }

  function isKeyAttrName(name) {
    const n = String(name || '').toLowerCase();
    return n === 'data-key' || n === 'id';
  }

  // Hard rule: NEVER use positional patch-slots to rewrite `data-key` or `id` on existing
  // list item elements to impersonate a different key. Detects both explicit key attribute
  // updates in slotUpdates AND key sequence/position changes across children.
  // Recursively collect document-order (pre-order) sequence of `tag:dk:key` / `tag:id:key` for
  // every element carrying a non-empty `data-key` or `id` attribute at ANY nesting level.
  function collectKeySequence(children) {
    const seq = [];
    const visit = (node) => {
      if (!node || node.type === 'text') return;
      if (node.type === 'element') {
        const attrs = node.attrs || {};
        if (attrs['data-key'] !== undefined && attrs['data-key'] !== '') {
          seq.push(`${node.tag}:dk:${attrs['data-key']}`);
        } else if (attrs.id !== undefined && attrs.id !== '') {
          seq.push(`${node.tag}:id:${attrs.id}`);
        }
      }
      for (const c of node.children || []) visit(c);
    };
    for (const c of children || []) visit(c);
    return seq;
  }

  function detectItemKeyChange(host, cls, oldHtml, newHtml) {
    const updates = Array.isArray(cls.slotUpdates) ? cls.slotUpdates : [];
    if (updates.some((u) => u && u.kind === 'attr' && isKeyAttrName(u.attrName))) return true;

    try {
      const targetParsed = parseHtmlTracked(newHtml, host);
      const liveChildren = getChildren(host.rootNode);
      const liveSeq = collectKeySequence(childrenToVNodeListForKeyScan(liveChildren));
      const targetSeq = collectKeySequence(targetParsed.children || []);
      return liveSeq.join('\u0000') !== targetSeq.join('\u0000');
    } catch {
      return false;
    }
  }

  function childrenToVNodeListForKeyScan(children) {
    return (children || []).map((node) => {
      if (!node) return null;
      const isTxt = baseAdapter.isTextNode ? baseAdapter.isTextNode(node) : isTextNode(node);
      if (isTxt) return { type: 'text', text: '' };
      const attrs = {};
      if (node.attrs) {
        if (node.attrs['data-key'] !== undefined) attrs['data-key'] = String(node.attrs['data-key']);
        if (node.attrs.id !== undefined) attrs.id = String(node.attrs.id);
      } else if (baseAdapter.getAttribute) {
        const dk = baseAdapter.getAttribute(node, 'data-key');
        const id = baseAdapter.getAttribute(node, 'id');
        if (dk !== null && dk !== undefined) attrs['data-key'] = String(dk);
        if (id !== null && id !== undefined) attrs.id = String(id);
      }
      return {
        type: 'element',
        tag: String(node.tagName || '').toLowerCase(),
        attrs,
        children: childrenToVNodeListForKeyScan(getChildren(node)),
      };
    }).filter(Boolean);
  }

  function escapeAttrText(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function extractPartsFromConcrete(parts, s, out) {
    let cursor = 0;
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i];
      if (p.type === 'static') {
        const v = String(p.value);
        if (s.slice(cursor, cursor + v.length) !== v) return false;
        cursor += v.length;
      } else if (p.type === 'slot') {
        let nextStatic = '';
        for (let j = i + 1; j < parts.length; j += 1) {
          if (parts[j].type === 'static' && parts[j].value) { nextStatic = parts[j].value; break; }
        }
        let end = s.length;
        if (nextStatic) {
          const idx = s.indexOf(nextStatic, cursor);
          if (idx === -1) return false;
          end = idx;
        }
        out[p.expr] = s.slice(cursor, end);
        cursor = end;
      }
    }
    return cursor === s.length;
  }

  function extractItemDataFromPlan(planNode, concreteNode, out) {
    if (!planNode || !concreteNode || planNode.type !== concreteNode.type) return false;
    if (planNode.type === 'text') return extractPartsFromConcrete(planNode.parts || [], String(concreteNode.text || ''), out);
    if (planNode.tag !== concreteNode.tag) return false;
    const planAttrs = planNode.attrs || [];
    const concAttrs = concreteNode.attrs || {};
    if (planAttrs.length !== Object.keys(concAttrs).length) return false;
    for (const a of planAttrs) {
      if (!Object.prototype.hasOwnProperty.call(concAttrs, a.name)) return false;
      if (!extractPartsFromConcrete(a.parts || [], String(concAttrs[a.name]), out)) return false;
    }
    if (planNode.classParts) {
      if (!extractPartsFromConcrete(planNode.classParts, (concreteNode.classes || []).join(' '), out)) return false;
    } else if ((concreteNode.classes || []).length > 0) {
      return false;
    }
    if (planNode.styleParts) {
      const stKeys = Object.keys(concreteNode.style || {});
      const s1 = stKeys.map((k) => `${k}:${concreteNode.style[k]}`).join(';');
      const s2 = stKeys.map((k) => `${k}: ${concreteNode.style[k]}`).join('; ');
      if (!extractPartsFromConcrete(planNode.styleParts, s1, out) && !extractPartsFromConcrete(planNode.styleParts, s2, out)) return false;
    } else if (Object.keys(concreteNode.style || {}).length > 0) {
      return false;
    }
    const pk = planNode.children || [];
    const ck = concreteNode.children || [];
    if (pk.length !== ck.length) return false;
    for (let i = 0; i < pk.length; i += 1) {
      if (!extractItemDataFromPlan(pk[i], ck[i], out)) return false;
    }
    return true;
  }

  // Synthesize a clean fragment item template from a sample item VNode (generalizing text/attrs/class/style
  // leaves into slots) so M24 planReconcile performs genuine keyed insert/remove/move ops keyed by
  // data-key / id, without requiring host-provided `fragments` specs or style-free templates.
  function synthesizeItemPlanFromVNode(sampleEl) {
    let counter = 0;
    const render = (node) => {
      if (node.type === 'text') return '${__ik' + (counter++) + '}';
      if (node.type !== 'element') return '';
      let attrs = '';
      for (const k of Object.keys(node.attrs || {})) {
        if (k === '__proto__') continue;
        attrs += ` ${k}="${'${__ik' + (counter++) + '}'}"`;
      }
      if ((node.classes || []).length) attrs += ` class="${'${__ik' + (counter++) + '}'}"`;
      if (node.style && Object.keys(node.style).length) attrs += ` style="${'${__ik' + (counter++) + '}'}"`;
      const kids = (node.children || []).map(render).join('');
      return `<${node.tag}${attrs}>${kids}</${node.tag}>`;
    };
    const html = render(sampleEl);
    const parsed = parseTemplate(html);
    if (!parsed.fastEligible) return null;
    const itemRoot = (parsed.root.children || []).find((c) => c.type === 'element');
    if (!itemRoot) return null;
    return { html, parsed, itemRoot };
  }

  function escapeHtmlTemplateText(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderFixedNodeTemplateHtml(node) {
    if (node.type === 'text') return escapeHtmlTemplateText(String(node.text || ''));
    if (node.type !== 'element') return '';
    let attrs = '';
    for (const k of Object.keys(node.attrs || {})) {
      if (k === '__proto__') continue;
      attrs += ` ${k}="${escapeAttrText(node.attrs[k])}"`;
    }
    if ((node.classes || []).length) attrs += ` class="${escapeAttrText(node.classes.join(' '))}"`;
    if (Object.keys(node.style || {}).length) {
      attrs += ` style="${escapeAttrText(Object.keys(node.style).map((k) => `${k}:${node.style[k]}`).join(';'))}"`;
    }
    const inner = (node.children || []).map(renderFixedNodeTemplateHtml).join('');
    return `<${node.tag}${attrs}>${inner}</${node.tag}>`;
  }

  function buildSynthesizedKeyedPlan(host, newHtml, targetParsedOpt, writeOptions) {
    let targetParsed = targetParsedOpt;
    if (!targetParsed) {
      try { targetParsed = parseHtmlTracked(newHtml, host); } catch { return null; }
    }

    // Locate a homogeneous sibling group of keyed elements at any nesting level.
    const findKeyItems = (nodes) => {
      const elements = (nodes || []).filter((n) => n && n.type === 'element');
      if (elements.length > 0) {
        const keyed = elements.filter((n) => {
          const a = n.attrs || {};
          return a['data-key'] !== undefined && a['data-key'] !== '' || (a.id !== undefined && a.id !== '');
        });
        if (keyed.length === elements.length) {
          // All element siblings carry keys and share the same tag:
          if (elements.every((n) => n.tag === elements[0].tag)) {
            return { items: elements, parentNodes: nodes };
          }
        }
      }
      for (const el of elements) {
        const found = findKeyItems(el.children || []);
        if (found) return found;
      }
      return null;
    };

    const found = findKeyItems(targetParsed.children || []);
    if (!found) return null;
    const { items: itemEls, parentNodes } = found;

    const sample = synthesizeItemPlanFromVNode(itemEls[0]);
    if (!sample) return null;
    const itemsData = [];
    for (const el of itemEls) {
      const data = {};
      if (!extractItemDataFromPlan(sample.itemRoot, el, data)) return null;
      itemsData.push(data);
    }

    // Build template HTML preserving fixed non-item siblings inside the same parent container:
    const buildChildrenTplHtml = (siblingNodes) => {
      let out = '';
      let inserted = false;
      for (const n of siblingNodes) {
        if (itemEls.includes(n)) {
          if (!inserted) {
            out += '${__ikItems}';
            inserted = true;
          }
        } else {
          out += renderFixedNodeTemplateHtml(n);
        }
      }
      return out;
    };

    const childrenTplInner = buildChildrenTplHtml(parentNodes);
    // Determine container chain from target root to the parent of itemEls:
    const containerChain = [];
    const walkChain = (nodes) => {
      if (nodes === parentNodes) return true;
      for (const el of nodes) {
        if (el.type === 'element' && el.children && walkChain(el.children)) {
          containerChain.unshift(el);
          return true;
        }
      }
      return false;
    };
    walkChain(targetParsed.children || []);

    // Only construct single-chain container templates (parallel sibling lists stay honest L3, never cross-container fake plans):
    if (containerChain.length > 1) return null;

    let tplHtml = '';
    if (containerChain.length === 1) {
      const c = containerChain[0];
      tplHtml = renderFixedNodeOpenTag(c) + childrenTplInner + `</${c.tag}>`;
    } else {
      // parentNodes is root-level: keep root-level non-item siblings as fixed template nodes around ${__ikItems}
      tplHtml = childrenTplInner;
    }

    const fragTpl = parseTemplate({
      html: tplHtml,
      fragments: { __ikItems: { itemTemplate: sample.parsed, key: null } },
    });
    if (!fragTpl.fastEligible || !fragTpl.root) return null;

    const realIsText = (n) => (baseAdapter.isTextNode ? baseAdapter.isTextNode(n) : isTextNode(n));
    const realAttr = (n, k) => {
      if (baseAdapter.getAttribute) {
        const v = baseAdapter.getAttribute(n, k);
        return v === undefined || v === null ? null : String(v);
      }
      return n.attrs && n.attrs[k] !== undefined ? String(n.attrs[k]) : null;
    };
    const realKeyVal = (n) => {
      const dk = realAttr(n, 'data-key');
      if (dk !== null && dk !== '') return dk;
      const idv = realAttr(n, 'id');
      return idv !== null && idv !== '' ? idv : null;
    };

    const idToReal = new Map();
    let seq = 0;

    // Build oldTree children for a given real parent + template plan child list.
    const buildOldChildren = (realContainer, tplChildList) => {
      const realChildren = getChildren(realContainer);
      const consumed = new Array(realChildren.length).fill(false);
      const findRealMatching = (pred, fromIdx) => {
        for (let k = Math.max(0, fromIdx); k < realChildren.length; k += 1) {
          if (!consumed[k] && pred(realChildren[k])) {
            consumed[k] = true;
            return k;
          }
        }
        return -1;
      };

      let cursor = 0;
      const out = [];
      for (const tn of tplChildList) {
        if (tn.type === 'fragment-slot') {
          const regionRealIndices = [];
          // Consume real children up to the next fixed anchor in tplChildList (or end of container):
          // Use simple sequential element collection of matching item tag:
          const itemTag = itemEls[0].tag;
          for (let k = cursor; k < realChildren.length; k += 1) {
            if (!consumed[k] && !realIsText(realChildren[k]) && String(realChildren[k].tagName || '').toLowerCase() === itemTag) {
              regionRealIndices.push(k);
            }
          }

          // Emit ONLY surviving real items into oldTree (items that exist in targetItems).
          // Items removed from target are emitted ONLY in `fragItems`? No: M24 needs old items in oldTree to emit `remove` ops!
          // So emit ALL region real elements (old items) as virtual nodes with their current real key + text!
          // We get old item data for each old real item from its real DOM attrs/texts by matching sample.itemRoot shape:
          for (const rk of regionRealIndices) {
            consumed[rk] = true;
            const realNode = realChildren[rk];
            const vid = 'vo' + (seq++);
            idToReal.set(vid, realNode);
            const kv = realKeyVal(realNode);
            out.push({
              type: 'element',
              id: vid,
              tag: String(realNode.tagName || itemTag).toLowerCase(),
              attrs: {
                ...(kv !== null && realAttr(realNode, 'data-key') !== null ? { 'data-key': kv } : {}),
                ...(kv !== null && realAttr(realNode, 'id') !== null && realAttr(realNode, 'data-key') === null ? { id: kv } : {}),
              },
              classes: [],
              style: {},
              children: buildItemChildOldVirtuals(realNode, vid),
              key: kv !== null ? 'k:' + kv : null,
            });
          }
          cursor = realChildren.length;
        } else if (tn.type === 'text') {
          // Fixed text anchor (including whitespace): find next unconsumed real text node:
          const foundIdx = findRealMatching((n) => realIsText(n), cursor);
          const vid = 'vt' + (seq++);
          if (foundIdx !== -1) {
            idToReal.set(vid, realChildren[foundIdx]);
            const txt = baseAdapter.getText ? baseAdapter.getText(realChildren[foundIdx]) : String(realChildren[foundIdx]._text || '');
            out.push({ type: 'text', id: vid, text: txt, key: null });
            cursor = foundIdx + 1;
          } else {
            const expectedTxt = (tn.parts || []).map((p) => (p.type === 'static' ? p.value : '')).join('');
            out.push({ type: 'text', id: vid, text: expectedTxt, key: null });
          }
        } else if (tn.type === 'element') {
          // Fixed non-item element (e.g. <header>): find next unconsumed real element of same tag:
          const foundIdx = findRealMatching((n) => !realIsText(n) && String(n.tagName || '').toLowerCase() === tn.tag, cursor);
          const vid = 've' + (seq++);
          if (foundIdx !== -1) {
            idToReal.set(vid, realChildren[foundIdx]);
            out.push({
              type: 'element', id: vid, tag: tn.tag,
              attrs: {}, classes: tn.staticClasses || [], style: {},
              children: [], key: null,
            });
            cursor = foundIdx + 1;
          }
        }
      }
      return out;
    };

    const buildRealNodeOldVNode = (realNode, vidPrefix) => {
      if (realIsText(realNode)) {
        const vid = vidPrefix;
        idToReal.set(vid, realNode);
        const t = baseAdapter.getText ? baseAdapter.getText(realNode) : String(realNode._text || '');
        return { type: 'text', id: vid, text: t, key: null };
      }
      const vid = vidPrefix;
      idToReal.set(vid, realNode);
      const kv = realKeyVal(realNode);
      const attrs = {};
      if (baseAdapter.getAttribute && !realNode.attrs) {
        // Probe attrs for item template matching:
        for (const k of ['data-key', 'id', 'src', 'href', 'title', 'alt', 'type']) {
          const v = realAttr(realNode, k);
          if (v !== null) attrs[k] = v;
        }
      } else if (realNode.attrs) {
        for (const k of Object.keys(realNode.attrs)) attrs[k] = String(realNode.attrs[k]);
      }
      const classes = realNode._classes instanceof Set ? Array.from(realNode._classes) : [];
      return {
        type: 'element',
        id: vid,
        tag: String(realNode.tagName || 'div').toLowerCase(),
        attrs,
        classes,
        style: {},
        children: (getChildren(realNode) || []).map((c, idx) => buildRealNodeOldVNode(c, `${vidPrefix}_${idx}`)),
        key: kv !== null ? 'k:' + kv : null,
      };
    };

    const buildItemChildOldVirtuals = (realItemNode, parentVId) => {
      return (getChildren(realItemNode) || []).map((c, idx) => buildRealNodeOldVNode(c, `${parentVId}_c${idx}`));
    };

    function renderFixedNodeOpenTag(c) {
      let attrs = '';
      for (const k of Object.keys(c.attrs || {})) {
        if (k === '__proto__') continue;
        attrs += ` ${k}="${escapeAttrText(c.attrs[k])}"`;
      }
      if ((c.classes || []).length) attrs += ` class="${escapeAttrText(c.classes.join(' '))}"`;
      if (Object.keys(c.style || {}).length) {
        attrs += ` style="${escapeAttrText(Object.keys(c.style).map((k) => `${k}:${c.style[k]}`).join(';'))}"`;
      }
      return `<${c.tag}${attrs}>`;
    }

    // Match template root structure with real container:
    // When containerChain has length 1, the real container holding the items is that same single outer element in root.
    let realOuterRootChild = null;
    if (containerChain.length === 1) {
      const realTopEls = getChildren(host.rootNode).filter((n) => !realIsText(n));
      if (realTopEls.length === 1) realOuterRootChild = realTopEls[0];
      else return null; // multiple top-level wrappers (parallel <ul>s) -> honest L3 path
    }

    let oldTreeChildren;
    if (realOuterRootChild) {
      // topPlan is [outerElementPlan] whose plan.children is the container's plan children:
      const outerPlan = (fragTpl.root.children || []).find((n) => n.type === 'element');
      if (!outerPlan) return null;
      const innerOld = buildOldChildren(realOuterRootChild, outerPlan.children || []);
      // Also pair the outer element's id in idToReal so parent ops (remove/insert on items inside outer) resolve via idToReal:
      const rootWrapper = {
        type: 'element', id: 'vroot_outer', tag: outerPlan.tag,
        attrs: {}, classes: outerPlan.staticClasses || [], style: {},
        children: innerOld, key: null,
      };
      idToReal.set('vroot_outer', realOuterRootChild);
      oldTreeChildren = [rootWrapper];
    } else {
      oldTreeChildren = buildOldChildren(host.rootNode, fragTpl.root.children || []);
    }

    const oldTree = {
      type: 'root', id: 'root', tag: '#root',
      shapeKey: fragTpl.componentShapeKey, componentShapeKey: fragTpl.componentShapeKey,
      tagShapeKey: fragTpl.tagShapeKey, templateKey: fragTpl.templateKey,
      children: oldTreeChildren,
    };

    let plan;
    try {
      plan = runTrackedPlanReconcile(host, oldTree, fragTpl, { __ikItems: itemsData }, writeOptions && writeOptions.planReconcileOptions);
    } catch { return null; }
    if (!plan || plan.fullReplace !== false || !Array.isArray(plan.ops) || !plan.tree) return null;

    for (const op of plan.ops) {
      if (op && (op.op === 'updateAttr' || op.type === 'updateAttr')) {
        const attrName = op.name || op.attr || op.attrName;
        if (isKeyAttrName(attrName)) return null;
      }
    }

    return {
      action: 'keyed-reconcile',
      newHtml,
      ops: plan.ops,
      tree: plan.tree,
      plan,
      childrenPlan: { template: fragTpl, oldTree, slotData: { __ikItems: itemsData }, tree: plan.tree, plan },
      idToReal,
      bridgeAdapted: true,
      dataKeyIdentity: true,
    };
  }

  function tryPlanFragmentItemKeyed(host, newHtml, writeOptions, oldHtml, targetParsed) {
    return buildSynthesizedKeyedPlan(host, newHtml, targetParsed || null, writeOptions);
  }

  function runTrackedPlanReconcile(host, oldTree, template, slotData, planOptions) {
    bump(host, 'planReconcileCalls', 1);
    return plannerFn(oldTree, template, slotData, planOptions || {});
  }

  function snapshotNodeKeys(rootNode) {
    const map = new Map();
    const isTxt = (n) => (baseAdapter.isTextNode ? baseAdapter.isTextNode(n) : isTextNode(n));
    const readKey = (n) => {
      if (baseAdapter.getAttribute) {
        const dk = baseAdapter.getAttribute(n, 'data-key');
        if (dk !== null && dk !== undefined && dk !== '') return 'dk:' + dk;
        const id = baseAdapter.getAttribute(n, 'id');
        if (id !== null && id !== undefined && id !== '') return 'id:' + id;
        return null;
      }
      if (n.attrs) {
        if (n.attrs['data-key'] !== undefined && n.attrs['data-key'] !== '') return 'dk:' + n.attrs['data-key'];
        if (n.attrs.id !== undefined && n.attrs.id !== '') return 'id:' + n.attrs.id;
      }
      return null;
    };
    const visit = (parent) => {
      for (const child of getChildren(parent) || []) {
        if (!child || isTxt(child)) continue;
        const k = readKey(child);
        if (k !== null) map.set(child, k);
        visit(child);
      }
    };
    visit(rootNode);
    return { map, readKey };
  }

  function isNodeStillAttached(node, rootNode) {
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 1000) {
      if (cur === rootNode) return true;
      const kids = getChildren(cur);
      const parent = cur.parentNode || cur.parentElement || (nodeParentViaScan(rootNode, cur));
      if (!parent) return false;
      if (!(getChildren(parent) || []).includes(cur)) return false;
      cur = parent;
    }
    return cur === rootNode;
  }

  function nodeParentViaScan(rootNode, target) {
    for (const child of getChildren(rootNode) || []) {
      if (child === target) return rootNode;
      const found = nodeParentViaScan(child, target);
      if (found) return found;
    }
    return null;
  }

  // Whitespace-only text alignment after keyed element reconcile: never touches element nodes,
  // attributes or keys. Only adjusts whitespace-only Text nodes under containers whose child
  // element tag sequence already matches the target template's child element sequence.
  function alignPureWhitespaceTextNodes(parentNode, targetChildren, rootNode) {
    const isTxt = (n) => (baseAdapter.isTextNode ? baseAdapter.isTextNode(n) : isTextNode(n));
    const realKids = getChildren(parentNode) || [];
    const tKids = targetChildren || [];

    const realEls = realKids.filter((n) => !isTxt(n));
    const tEls = tKids.filter((n) => n.type === 'element');
    const onlyWhitespaceText = realKids.filter(isTxt).every((n) => String(baseAdapter.getText(n) || '').trim() === '')
      && tKids.filter((n) => n.type === 'text').every((n) => String(n.text || '').trim() === '');

    if (realEls.length === tEls.length && onlyWhitespaceText && realEls.length >= 1) {
      // Verify tag sequence matches target element sequence:
      const tagsMatch = realEls.every((el, idx) => String(el.tagName || '').toLowerCase() === tEls[idx].tag);
      if (tagsMatch) {
        for (const t of realKids.filter(isTxt)) baseAdapter.removeChild(parentNode, t);
        let elIdx = 0;
        for (const t of tKids) {
          if (t.type === 'text') {
            baseAdapter.insertBefore(parentNode, baseAdapter.createTextNode(t.text), realEls[elIdx] || null);
          } else {
            elIdx += 1;
          }
        }
      }
    }

    // Recurse into matching non-removed children:
    const afterKids = getChildren(parentNode) || [];
    const afterEls = afterKids.filter((n) => !isTxt(n));
    const n = Math.min(afterEls.length, tEls.length);
    for (let i = 0; i < n; i += 1) {
      if (String(afterEls[i].tagName || '').toLowerCase() === tEls[i].tag) {
        alignPureWhitespaceTextNodes(afterEls[i], tEls[i].children || [], rootNode);
      }
    }
  }

  function planContainsKeyMutation(planResult) {
    if (!planResult || typeof planResult !== 'object') return true;
    if (planResult.fullReplace === true) return true;
    const ops = Array.isArray(planResult.ops) ? planResult.ops : [];
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      const type = op.op || op.type || op.kind;
      if (type === 'fullReplace') return true;
      if (type === 'updateAttr') {
        const attrName = op.name || op.attrName || op.attr;
        if (isKeyAttrName(attrName)) return true;
      }
      if (type === 'updateClass' || type === 'updateStyle') {
        // Non-key styles/classes allowed; only key attributes are gated.
      }
    }
    return false;
  }

  function executeKeyedReconcile(host, cls, writeOptions, oldHtml) {
    const { rootNode } = host;
    const planMeta = cls.plan || (cls.childrenPlan && cls.childrenPlan.plan) || {};
    const planTree = cls.tree || (cls.childrenPlan && cls.childrenPlan.tree) || planMeta.tree || null;
    const oldTree = (cls.childrenPlan && cls.childrenPlan.oldTree) || virtualTreeFromDom(rootNode, baseAdapter);

    // Hard gate A (before touching DOM): reject positional `updateAttr` rewrites of data-key / id
    // (non-fragment templates must NEVER rewrite key attributes on existing nodes).
    if (cls.isFragmentKeyedPlan !== true) {
      for (const op of cls.ops || []) {
        if (!op || typeof op !== 'object') continue;
        const type = op.op || op.type || op.kind;
        if (type === 'fullReplace') {
          return runL3Path(host, cls.newHtml, writeOptions, {
            reason: 'keyed-plan-full-replace-not-allowed', reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
            extraReasons: ['rejected-fullreplace-in-keyed-path'],
          });
        }
        if (type === 'updateAttr' && isKeyAttrName(op.name || op.attr || op.attrName)) {
          return runL3Path(host, cls.newHtml, writeOptions, {
            reason: 'rejected-positional-key-attr-rewrite', reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
            extraReasons: ['plan-attempted-updateAttr-on-key-attribute-fell-back-l3'],
          });
        }
      }
    }

    // Hard gate B: snapshot pre-existing node -> key bindings so NO surviving attached node can
    // ever be renamed from key X to key Y (by ANY plan or custom adapter applyOps).
    const keySnapshot = snapshotNodeKeys(rootNode);
    const prevKeysMap = keySnapshot.map;

    const idToReal = cls.idToReal || null;

    let applyRes;
    try {
      if (typeof writeOptions.applyOps === 'function') {
        applyRes = writeOptions.applyOps(rootNode, cls.ops || [], { ...planMeta, oldTree, idToReal }, baseAdapter);
      } else if (typeof baseAdapter.applyOps === 'function' && !baseAdapter.isDefaultFragmentAdapter) {
        applyRes = baseAdapter.applyOps(rootNode, cls.ops || [], { ...planMeta, oldTree, idToReal });
      } else {
        applyRes = applyPlanOps(baseAdapter, rootNode, cls.ops || [], { ...planMeta, oldTree, tree: planTree, idToReal });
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

    // Hard gate B verification: any pre-existing element still attached to the live tree must still
    // carry its exact original key (never renamed to impersonate another key).
    const currentKeyOf = (n) => keySnapshot.readKey(n);
    for (const [node, originalKey] of prevKeysMap.entries()) {
      if (isNodeStillAttached(node, rootNode)) {
        if (currentKeyOf(node) !== originalKey) {
          return runL3Path(host, cls.newHtml, writeOptions, {
            reason: 'surviving-node-key-identity-mutated', reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
            extraReasons: ['surviving-node-key-was-rewritten-rebuilding-via-honest-l3'],
          });
        }
      }
    }

    // Strictly verify the actual DOM tree produced by planner ops equals parseHtml(newHtml).
    // First try aligning pure-whitespace text nodes (only whitespace Text nodes, never elements/attrs/keys).
    const targetParsed = parseHtmlTracked(cls.newHtml, host);
    const targetCanonical = toCanonicalRootFromParse(targetParsed);
    let currentCanonical = liveRootCanonical(host);
    if (!treesDeepEqual(currentCanonical, targetCanonical)) {
      alignPureWhitespaceTextNodes(rootNode, targetCanonical.children, rootNode);
      currentCanonical = liveRootCanonical(host);
    }
    if (!treesDeepEqual(currentCanonical, targetCanonical)) {
      return runL3Path(host, cls.newHtml, writeOptions, {
        reason: 'keyed-terminal-tree-mismatch',
        reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
        extraReasons: ['planner-ops-did-not-reach-target-dom-fell-back-l3'],
      });
    }
    const phase2OpsApplied = [];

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
    bumpCommittedBatch(host);
    const nonReuseCount = (cls.ops || []).filter((o) => o && o.op !== 'reuse' && o.op !== 'noop').length;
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

  function runL3Path(host, newHtml, writeOptions, meta) {
    const { rootNode } = host;
    const wasPinned = Boolean(meta.pinned);
    if (typeof baseAdapter.setInnerHTML !== 'function') {
      throw new Error('fragment-pipeline: domAdapter must provide setInnerHTML for L3 fallback');
    }
    baseAdapter.setInnerHTML(rootNode, newHtml);
    bump(host, 'l3FallbackCount');
    bump(host, 'innerHtmlFullWrites');
    bumpCommittedBatch(host);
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

    // Prefer genuine fragment keyed plan when keys changed (never positional updateAttr on keys).
    const synthesized = buildSynthesizedKeyedPlan(host, newHtml, targetParsed, writeOptions);
    if (synthesized) return synthesized;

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
    // Hard rule: a plan from a non-fragment positional template that rewrites data-key/id must
    // NEVER be reported as keyed-reconcile; let caller handle honestly (L3 or real fragment keyed).
    if (planContainsKeyMutation(planResult)) return null;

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
      const curCanonical = liveRootCanonical(host);
      let targetCanonical = curCanonical;
      if (cls.newHtml !== host.lastCommittedHtml) {
        const targetParsed = parseHtmlTracked(cls.newHtml, host);
        targetCanonical = toCanonicalRootFromParse(targetParsed);
      }
      if (!treesDeepEqual(curCanonical, targetCanonical)) {
        return executeReconcileOrL3ForMarkup(host, cls.newHtml, writeOptions, 'classifier-noop-but-dom-differs');
      }
      bump(host, 'noopCount');
      bumpCommittedBatch(host);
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
      if (detectItemKeyChange(host, cls, oldHtml, cls.newHtml)) {
        const keyed = tryPlanFragmentItemKeyed(host, cls.newHtml, writeOptions, oldHtml);
        if (keyed) {
          const kd = executeKeyedReconcile(host, keyed, writeOptions, oldHtml);
          // Only accept keyed result; if executeKeyedReconcile fell back internally it already reports 'l3'.
          return kd;
        }
        // NEVER fall through to positional applyClassifiedPatchSlots when key identity changed:
        // use live-DOM reconcile or honest L3 full rebuild.
        return executeReconcileOrL3ForMarkup(host, cls.newHtml, writeOptions, 'key-identity-change-fell-back-from-patch-slots');
      }
      const d = applyClassifiedPatchSlots(host, cls, writeOptions);
      if (typeof writeOptions.onClassified === 'function') callSafe(writeOptions.onClassified, [cls, d]);
      // Verify the applied slot patch actually converged DOM to target; if not, reconcile honestly.
      const targetParsed = parseHtmlTracked(cls.newHtml, host);
      const targetCanonical = toCanonicalRootFromParse(targetParsed);
      const curCanonical = liveRootCanonical(host);
      if (!treesDeepEqual(curCanonical, targetCanonical)) {
        return executeReconcileOrL3ForMarkup(host, cls.newHtml, writeOptions, 'patch-slots-did-not-reach-target');
      }
      bumpCommittedBatch(host);
      const counterKey = d.route === 'noop' ? 'noopCount' : (ROUTE_COUNTER[d.route] || 'slotPatchAttrCount');
      bump(host, counterKey, 1);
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

  // Fallback when cached oldHtml / classifier patch-slots is stale relative to live DOM:
  // plan from the LIVE DOM's virtual tree via planReconcile, or L3 if planner cannot reconcile.
  function executeReconcileOrL3ForMarkup(host, targetHtml, writeOptions, reasonHint) {
    let targetParsed = null;
    try {
      targetParsed = parseHtmlTracked(targetHtml, host);
    } catch {
      targetParsed = null;
    }
    if (targetParsed) {
      // 1) Prefer genuine fragment keyed plan (preserves surviving key node references):
      const fragKeyed = buildSynthesizedKeyedPlan(host, targetHtml, targetParsed, writeOptions);
      if (fragKeyed) {
        return executeKeyedReconcile(host, fragKeyed, writeOptions || {}, host.lastCommittedHtml);
      }
      // 2) Non-fragment positional plan: only allowed when it contains ZERO key-attribute rewrites.
      // Any `updateAttr` on `data-key` / `id` means positional key substitution -> straight to honest L3.
      try {
        const exact = buildExactSlotTemplate(targetParsed);
        if (exact.parsedTemplate && exact.parsedTemplate.fastEligible) {
          const liveVirtual = virtualTreeFromDom(host.rootNode, baseAdapter);
          const oldTreeLive = {
            type: 'root',
            id: 'root',
            tag: '#root',
            shapeKey: exact.parsedTemplate.componentShapeKey,
            componentShapeKey: exact.parsedTemplate.componentShapeKey,
            tagShapeKey: exact.parsedTemplate.tagShapeKey,
            templateKey: exact.parsedTemplate.templateKey,
            children: liveVirtual.children,
          };
          const plan = runTrackedPlanReconcile(host, oldTreeLive, exact.parsedTemplate, exact.slotData, writeOptions && writeOptions.planReconcileOptions);
          if (plan && plan.fullReplace === false && Array.isArray(plan.ops) && plan.tree && !planContainsKeyMutation(plan)) {
            const adapted = {
              action: 'keyed-reconcile',
              newHtml: targetHtml,
              ops: plan.ops,
              tree: plan.tree,
              plan,
              childrenPlan: { oldTree: oldTreeLive, tree: plan.tree, plan },
              bridgeAdapted: true,
            };
            return executeKeyedReconcile(host, adapted, writeOptions || {}, host.lastCommittedHtml);
          }
        }
      } catch { /* fall through to honest L3 */ }
    }
    return runL3Path(host, targetHtml, writeOptions || {}, {
      reason: reasonHint || 'stale-dom-reconcile-fallback',
      reasonCode: FALLBACK_REASON_CODES.BRIDGE_REJECT,
      extraReasons: ['live-dom-snapshot-diverged-from-cached-baseline'],
    });
  }

  function commitCoalescedHtmlToDom(host, targetHtml, lastWriteOptions) {
    host._decisionPlanStart = host.stats.planReconcileCalls;
    const wOpts = lastWriteOptions || {};
    const currentDomHtml = serializeLiveDom(host);
    if (currentDomHtml === targetHtml) {
      bump(host, 'noopCount');
      bumpCommittedBatch(host);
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
    const oldHtml = currentDomHtml;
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
      m77HookReturnSemantics: hostSpec.m77HookReturnSemantics,
      _decisionPlanStart: 0,
      _pendingWriteOptions: null,
      _pendingQueueWriteCount: 0,
      _lastL1Hit: null,
      pinDurationMs: hostSpec.pinDurationMs !== undefined ? hostSpec.pinDurationMs : options.pinDurationMs,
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

  function isLiveDomAtLastCommit(host) {
    // Cheap serialized DOM comparison against last pipeline-committed snapshot (no parseHtml).
    return serializeLiveDom(host) === host.lastCommittedHtml;
  }

  function supersedePendingQueueForHost(host, reason) {
    // Discards uncommitted queued requests that a newer immediate write supersedes.
    // Keeps accounting exact: every discarded request adds 1 to coalescedSuppressedCount
    // (and legacy alias coalescedSupersededCount) so sum(executionBuckets) + coalescedSuppressedCount === totalWrites.
    const hadPending = commitQueue.hasPending(host.hostId);
    const pendingRequests = hadPending ? Math.max(1, host._pendingQueueWriteCount || 1) : 0;
    if (hadPending) {
      commitQueue.clear(host.hostId);
      host._pendingWriteOptions = null;
      host._pendingQueueWriteCount = 0;
      bump(host, 'coalescedSuppressedCount', pendingRequests);
      bump(host, 'coalescedSupersededCount', pendingRequests);
      void reason;
    }
    return pendingRequests;
  }

  function writeHtml(hostId, html, writeOptions = {}) {
    const host = requireHost(hostId);
    const wOpts = isObject(writeOptions) ? writeOptions : {};
    bump(host, 'totalWrites');
    host._decisionPlanStart = host.stats.planReconcileCalls;

    const pinned = circuitIsPinned(host);
    const strHtml = normalizeHtmlInput(html);
    const desc = describeInnerHTMLInput(html, wOpts.slotData, wOpts);

    const isCoalesced = wOpts.coalesce !== undefined
      ? wOpts.coalesce === true
      : (wOpts.immediate === true ? false : (options.coalesce === true || options.deferCommit === true));

    if (pinned) {
      if (commitQueue.hasPending(hostId)) supersedePendingQueueForHost(host, 'pinned-immediate');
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
      if (commitQueue.hasPending(hostId)) supersedePendingQueueForHost(host, 'fast-path-supersedes-pending');
      const d = executeTextFastPath(host, desc, strHtml, wOpts);
      host.lastRequestedHtml = strHtml;
      d.lastCommittedHtml = host.lastCommittedHtml;
      return d;
    }

    if (isCoalesced) {
      // Classify immediately for observability, defer DOM mutation to commitQueue flush.
      const liveClean = isLiveDomAtLastCommit(host);
      const classifyBase = commitQueue.hasPending(hostId)
        ? host.lastRequestedHtml
        : (liveClean ? host.lastCommittedHtml : serializeLiveDom(host));
      const cls = classifyMarkupForHost(host, classifyBase, strHtml, wOpts);
      // Account requests superseded in queue BEFORE enqueueing new one:
      // commitQueue.enqueue internally merges same-host pending entries into 1 descriptor; each
      // previously pending request that will not get its own commit execution is superseded.
      const pendingBefore = commitQueue.hasPending(hostId) ? (host._pendingQueueWriteCount || 0) : 0;
      host.lastRequestedHtml = strHtml;
      host._pendingWriteOptions = wOpts;
      commitQueue.enqueue(hostId, { html: strHtml });
      host._pendingQueueWriteCount = pendingBefore + 1;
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

    // Immediate markup write: supersede any queued coalesced pending requests FIRST so a stale
    // pending write can never overwrite this newer immediate write on a later barrier()/flush().
    if (commitQueue.hasPending(hostId)) supersedePendingQueueForHost(host, 'immediate-supersedes-pending');

    const liveHtml = serializeLiveDom(host);
    const liveClean = liveHtml === host.lastCommittedHtml;
    if (liveClean && ((host.lastRequestedHtml !== undefined && strHtml === host.lastRequestedHtml) || strHtml === host.lastCommittedHtml)) {
      bump(host, 'noopCount');
      bumpCommittedBatch(host);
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

    const baselineHtml = liveClean ? host.lastCommittedHtml : liveHtml;
    let cls = classifyMarkupForHost(host, baselineHtml, strHtml, wOpts);
    if (!liveClean && cls.action === 'patch-slots') {
      // Live DOM was externally mutated relative to last committed baseline; do not blind-patch slots
      // using a cached oldHtml diff — reconcile from the live DOM instead.
      return (() => {
        const d = executeReconcileOrL3ForMarkup(host, strHtml, wOpts, 'external-dom-mutation-bypassed-patch-slots');
        host.lastRequestedHtml = strHtml;
        d.lastCommittedHtml = host.lastCommittedHtml;
        d.lastRequestedHtml = strHtml;
        return d;
      })();
    }

    const decision = executeMarkupImmediate(host, cls, wOpts, baselineHtml);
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
        host._decisionPlanStart = host.stats.planReconcileCalls;
        const queuedRequests = Math.max(1, host._pendingQueueWriteCount || 1);
        // Superseded coalesced requests = queuedRequests - 1 (the remaining 1 is executed by flushFn).
        if (queuedRequests > 1) {
          bump(host, 'coalescedSuppressedCount', queuedRequests - 1);
          bump(host, 'coalescedSupersededCount', queuedRequests - 1);
        }
        commitQueue.flush(hostId);
        host._pendingWriteOptions = null;
        host._pendingQueueWriteCount = 0;
        syncCommittedFromDom(host);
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
      const queuedRequests = Math.max(1, item.h._pendingQueueWriteCount || 1);
      if (queuedRequests > 1) {
        bump(item.h, 'coalescedSuppressedCount', queuedRequests - 1);
        bump(item.h, 'coalescedSupersededCount', queuedRequests - 1);
      }
      item.h._pendingWriteOptions = null;
      item.h._pendingQueueWriteCount = 0;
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
    // Only going offscreen (visible === false) releases the L3 circuit pin.
    const unpinned = vis === false ? circuitUnpin(host) : false;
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

  function decorateStatsObject(raw) {
    const out = { ...raw };
    out.pipelineExplicitParseCalls = raw.htmlParseCalls;
    let sumBuckets = 0;
    for (const k of EXECUTION_BUCKET_KEYS) sumBuckets += raw[k] || 0;
    out.executionBucketSum = sumBuckets;
    out.coalescedQueuedWrites = raw.coalescedEnqueuedCount;
    out.ledgerBalanced = (sumBuckets + (raw.coalescedSuppressedCount || 0)) === raw.totalWrites;
    return out;
  }

  function getHostStats(hostId) {
    const host = requireHost(hostId);
    return {
      ...decorateStatsObject(host.stats),
      pinned: circuitIsPinned(host),
      visible: host.visible,
      lastCommittedHtml: host.lastCommittedHtml,
      slotMappingNeedsRefresh: host.slotMappingNeedsRefresh,
    };
  }

  function getGlobalStats() {
    return {
      ...decorateStatsObject(globalStats),
      hosts: hosts.size,
      pinnedHosts: Array.from(hosts.values()).filter((h) => circuitIsPinned(h)).length,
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
      pinned: circuitIsPinned(host),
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
