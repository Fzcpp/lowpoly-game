// mountIR own-kernel layout session (pure ESM, browser + Node, zero DOM / node:* dependencies).
// Connects a mountIR bundle + component instances to the real own Rust layout kernel via
// own-kernel-bridge.mjs:
//   - mountIR components are expanded into a positioned component root tree:
//       root (relative viewport)
//         └── <componentKey> (absolute at item.x/item.y, fixed item layout box or template intrinsic box)
//               ├── vector node (absolute left/top/width/height from node.box, or explicit node.style / layoutStyle)
//               └── text node:
//                    * L1-eligible (slot.intrinsicWidthIsolation !== false AND width constrained by fixed px)
//                      -> fixed px width + height + whiteSpace: 'nowrap' (+ overflow hidden). Text updates
//                         recompute glyph advances/packing locally and write M20 slot content WITHOUT calling kernel.updateDelta.
//                    * non-fixed / natural width (textWidthMode: 'auto' or slot.intrinsicWidthIsolation === false
//                      or explicit style width auto / percentage / intrinsicWidthIsolation:false)
//                      -> intrinsic text box (no fixed px width; flex parent / wrap parent solves real geometry).
//                         Text/width/structure changes go through real kernel updateDelta (L2).
//   - Kernel rects (boxesSoA x/y/w/h and contentX/Y/W/H) drive draw-plan VecInstance local rects via
//     drawPlan.applyKernelDrawList(...). Kernel coordinates are absolute viewport coordinates (or relative
//     to component root if componentStyle.position !== 'absolute'); conversion to local component box
//     subtracts the component root box position.

import { MountIRKernelBridge } from './own-kernel-bridge.mjs';
import { createAuditKernelSessionSync } from '../../kernel/session.mjs';
import { createTextMeasurementProvider } from './font-metrics-provider.mjs';
import { computeTextSlotGeometry, computeTextQuadsLocal, computeProgressBox } from './draw-plan.mjs';
import { computeExpectedVecBoxes } from './expected-boxes.mjs';
import { glyphSlotIndex } from './text-atlas.mjs';
import { normalizeBundle } from './template-compiler.mjs';
import { compareLogicalBoxes } from './expected-boxes.mjs';

export const KERNEL_MODE_OWN_RUST = 'own-rust';

function finite(v, fb = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fb;
}

function styleHasExplicitFixedWidth(style) {
  if (!style || typeof style !== 'object') return false;
  const w = style.width;
  if (w === undefined || w === null || w === '' || w === 'auto') return false;
  if (typeof w === 'number' && Number.isFinite(w)) return true;
  return typeof w === 'string' && w.trim().endsWith('px') && Number.isFinite(Number.parseFloat(w));
}

export function isTextNodeL1Eligible(compiledNode, textSlotDef, options = {}) {
  if (!textSlotDef || textSlotDef.type !== 'text') return false;
  if (compiledNode && compiledNode.prototypeTextBlock) return true;
  const layoutStyle = options.nodeLayoutStyle || {};
  const slotStyle = layoutStyle.textStyle || {};
  const isolatedFlag = layoutStyle.intrinsicWidthIsolation !== undefined
    ? layoutStyle.intrinsicWidthIsolation
    : (textSlotDef.intrinsicWidthIsolation !== false && (textSlotDef.fixedWidth > 0 || styleHasExplicitFixedWidth(slotStyle)));
  if (!isolatedFlag || isolatedFlag === false) return false;
  if (layoutStyle.textWidthMode === 'auto' || layoutStyle.textWidthMode === 'intrinsic') return false;
  if (textSlotDef.layoutIsolation === false) return false;
  const fixedW = layoutStyle.fixedWidth !== undefined
    ? layoutStyle.fixedWidth
    : (styleHasExplicitFixedWidth(slotStyle) ? Number.parseFloat(slotStyle.width) : (textSlotDef.fixedWidth || (compiledNode ? compiledNode.box[2] : 0)));
  if (!(Number.isFinite(fixedW) && fixedW > 0)) return false;
  return true;
}

/**
 * Expands mountIR instancesData + compiled templates into a layout node tree for M71 kernel,
 * plus bookkeeping metadata per component and per logical node.
 */
export function expandComponentsToLayoutTree(componentsOrInstances, templatesByName, options = {}) {
  const viewport = options.viewport || { width: 390, height: 844, dpr: 1 };
  const textProvider = options.textProvider || null;
  const rootKey = options.rootKey || '__mountir_root__';
  const l1ByDefault = options.l1ByDefault !== false;
  const layoutOverrides = options.layoutOverrides || {};

  const nodes = [];
  const compMeta = new Map();
  const nodeMeta = new Map();

  const pushNode = (entry) => {
    nodes.push(entry);
    return entry;
  };

  const rootChildrenKeys = [];
  for (let ci = 0; ci < componentsOrInstances.length; ci += 1) {
    const item = componentsOrInstances[ci];
    const templateName = item.template || item.templateName || item.name;
    const compiled = item.compiled || (templatesByName && templatesByName[templateName]);
    if (!compiled) throw new Error(`expandComponentsToLayoutTree: unknown template '${templateName}'`);
    const compKey = String(item.key !== undefined ? item.key : `${templateName}#${ci}`);
    const ox = finite(item.x, 0);
    const oy = finite(item.y, 0);
    const compOverride = layoutOverrides[compKey] || {};
    const compStyle = {
      position: 'absolute',
      left: `${ox}px`,
      top: `${oy}px`,
      boxSizing: 'border-box',
      ...(compOverride.style || item.layoutStyle || {}),
    };
    if (compStyle.width === undefined) {
      const maxRight = Math.max(0, ...compiled.nodes.map((n) => n.box[0] + n.box[2]));
      compStyle.width = `${maxRight}px`;
    }
    if (compStyle.height === undefined) {
      const maxBottom = Math.max(0, ...compiled.nodes.map((n) => n.box[1] + n.box[3]));
      compStyle.height = `${maxBottom}px`;
    }
    pushNode({ key: compKey, parentKey: rootKey, order: ci, tag: 'section', style: compStyle, kindHint: 'component' });
    rootChildrenKeys.push(compKey);

    const cm = {
      key: compKey,
      templateName,
      compiled,
      originX: ox,
      originY: oy,
      kernelRootKey: compKey,
      childNodeKeys: [],
      slots: {},
    };

    for (let ni = 0; ni < compiled.nodes.length; ni += 1) {
      const node = compiled.nodes[ni];
      const nodeKey = `${compKey}::${node.id}`;
      const nOverride = (compOverride.nodes && compOverride.nodes[node.id]) || (layoutOverrides[nodeKey] || {});
      const textSlotDef = (node.slots || []).find((s) => s.type === 'text');
      const isText = node.kind === 'text';
      const nStyle = {};
      // Absolute positioning against the component root preserves negative local offsets (e.g. badge -5,-5).
      const positionOverride = nOverride.style && nOverride.style.position !== undefined ? nOverride.style.position : 'absolute';
      nStyle.position = positionOverride;
      if (positionOverride === 'absolute') {
        nStyle.left = `${node.box[0]}px`;
        nStyle.top = `${node.box[1]}px`;
      }

      let l1Eligible = false;
      if (isText) {
        const slotStyle = (nOverride.style || {});
        const mergedForCheck = { ...slotStyle };
        const slotDefForCheck = textSlotDef ? { ...textSlotDef, ...nOverride.slotOverrides } : null;
        l1Eligible = l1ByDefault && isTextNodeL1Eligible(node, slotDefForCheck, { nodeLayoutStyle: { ...nOverride, style: slotStyle } });
        void mergedForCheck;

        nStyle.fontSize = `${node.fontSize || 16}px`;
        const lh = nOverride.lineHeight !== undefined ? nOverride.lineHeight : node.box[3];
        nStyle.lineHeight = `${lh}px`;
        nStyle.textAlign = node.align || 'center';
        if (l1Eligible) {
          nStyle.width = `${node.box[2]}px`;
          nStyle.height = `${node.box[3]}px`;
          nStyle.whiteSpace = 'nowrap';
          nStyle.overflow = 'hidden';
        } else {
          // Non-isolated natural-width text participates in real intrinsic sizing / wrapping.
          if (nOverride.style && nOverride.style.width !== undefined) nStyle.width = nOverride.style.width;
          else if (nOverride.textWidthMode === 'fixed' || (nOverride.style && styleHasExplicitFixedWidth(nOverride.style))) {
            nStyle.width = nOverride.style.width || `${node.box[2]}px`;
          }
          if (nOverride.style && nOverride.style.height !== undefined) nStyle.height = nOverride.style.height;
          if (nOverride.style && nOverride.style.whiteSpace) nStyle.whiteSpace = nOverride.style.whiteSpace;
          nStyle.flexShrink = nOverride.flexShrink !== undefined ? String(nOverride.flexShrink) : '0';
          nStyle.display = 'block';
        }
      } else {
        nStyle.width = `${node.box[2]}px`;
        nStyle.height = `${node.box[3]}px`;
        nStyle.flexShrink = '0';
      }

      const extraStyle = nOverride.style || {};
      for (const [k, v] of Object.entries(extraStyle)) {
        if (v !== undefined) nStyle[k] = v;
      }

      const initText = textSlotDef
        ? (item.slots && item.slots[textSlotDef.name] !== undefined ? String(item.slots[textSlotDef.name]) : String(textSlotDef.initialValue !== undefined ? textSlotDef.initialValue : node.text || ''))
        : String(node.text || '');

      const entry = {
        key: nodeKey,
        parentKey: compKey,
        order: ni,
        tag: isText ? 'span' : 'div',
        style: nStyle,
        kindHint: isText ? 'text' : node.kind,
      };
      if (isText && initText.length > 0) entry.text = initText;
      pushNode(entry);
      cm.childNodeKeys.push(nodeKey);

      nodeMeta.set(nodeKey, {
        nodeKey,
        compKey,
        nodeId: node.id,
        nodeIndex: ni,
        compiledNode: node,
        isText,
        l1Eligible,
        slotName: textSlotDef ? textSlotDef.name : null,
        fixedWidthPx: l1Eligible ? node.box[2] : (styleHasExplicitFixedWidth(extraStyle) ? Number.parseFloat(extraStyle.width) : null),
      });
      if (textSlotDef) cm.slots[textSlotDef.name] = { slotName: textSlotDef.name, nodeKey, l1Eligible };
    }
    compMeta.set(compKey, cm);
  }

  const rootNode = {
    key: rootKey,
    parentKey: null,
    order: 0,
    tag: 'div',
    style: { position: 'relative', width: `${viewport.width}px`, height: `${viewport.height}px`, boxSizing: 'border-box', ...((options.rootStyle || {})) },
  };
  const allNodes = [rootNode, ...nodes];
  // Parent-before-child order for LK2 payload builder convenience.
  return { viewport: { ...viewport }, nodes: allNodes, rootKey, rootChildrenKeys, compMeta, nodeMeta };
}

function rectFromXywh(x, y, w, h) {
  return [x, y, x + w, y + h];
}

export class OwnRustKernelMountController {
  constructor({ bridge, bundle, runtime, drawPlan, glyphMetrics, viewport, options = {} }) {
    this.bridge = bridge;
    this.bundle = bundle;
    this.runtime = runtime;
    this.drawPlan = drawPlan;
    this.glyphMetrics = glyphMetrics;
    this.viewport = viewport || { width: 390, height: 844, dpr: 1 };
    this.options = options;
    this.l1Enabled = options.l1Enabled !== false;
    this.l1AdmissionMode = options.l1AdmissionMode || 'slot-isolation'; // 'slot-isolation' (default) or 'm20-strict-field-equality'
    this.textProvider = bridge.textProvider || options.textProvider || null;
    this.treeKey = options.treeKey || `mountir-page-${Date.now() % 1000000}`;
    this.tree = null;
    this.compInstanceByKey = new Map();
    this.lastKernelResult = null;
    this.logicalBoxOracleMode = false;
    this.state = {
      mountedOnce: false,
      l1AcceptedCount: 0,
      l1SkippedKernelCount: 0,
      l2TriggeredCount: 0,
      structureDeltaCount: 0,
      lastL1Reason: null,
      lastL2Reason: null,
    };
  }

  static async create({ kernelWasmBytes, exports: kernelExports, session, bundle, runtime, drawPlan, glyphMetrics, viewport, textProvider, textProviderOptions, fontBytes, fontShaperWasmBytes, baselineWasmBytes, options = {} }) {
    let tp = textProvider || null;
    if (!tp) {
      const tpOpts = textProviderOptions || (fontBytes && fontShaperWasmBytes ? { fontBytes, fontShaperWasmBytes } : null);
      if (tpOpts) tp = await createTextMeasurementProvider(tpOpts);
      else tp = createTextMeasurementProvider({ mode: 'synthetic' });
    }

    // Pre-normalize bundle if needed so expandComponents can resolve templates.
    const normalized = (bundle && bundle.templates && Array.isArray(bundle.order))
      ? bundle
      : normalizeBundle(bundle);

    const controllerBox = {
      current: null,
    };

    const componentExpander = (list, expOpts) => {
      if (controllerBox.current && controllerBox.current._ownedComponentKeys) {
        const fromMounted = controllerBox.current.buildCurrentLayoutTree();
        return { viewport: fromMounted.viewport, nodes: fromMounted.nodes };
      }
      const expanded = expandComponentsToLayoutTree(list, normalized.templates, {
        viewport: (expOpts && expOpts.viewport) || viewport || { width: 390, height: 844, dpr: 1 },
        textProvider: tp,
        layoutOverrides: options.layoutOverrides,
        l1ByDefault: options.l1ByDefault !== false,
      });
      return { viewport: expanded.viewport, nodes: expanded.nodes };
    };

    const bridge = await MountIRKernelBridge.create({
      wasmBytes: kernelWasmBytes,
      exports: kernelExports,
      session,
      sessionOptions: options.sessionOptions,
      textProvider: tp,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
      baselineWasmBytes,
      componentExpander,
    });

    const ctrl = new OwnRustKernelMountController({
      bridge,
      bundle: normalized,
      runtime,
      drawPlan: drawPlan || null,
      glyphMetrics,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
      options: { ...options, textProvider: tp },
    });
    controllerBox.current = ctrl;
    if (drawPlan) drawPlan.kernelController = ctrl;
    bridge.componentExpander = (list, expOpts) => ctrl._expandComponentList(list, (expOpts && expOpts.viewport) || ctrl.viewport);
    return ctrl;
  }

  /** Synchronous creation when kernel session/exports and textProvider are already available. */
  static createSync({ kernelSession, kernelExports, textProvider, bundle, runtime, drawPlan, glyphMetrics, viewport, options = {} }) {
    const tp = textProvider || createTextMeasurementProvider({ mode: 'synthetic' });
    const normalized = (bundle && bundle.templates && Array.isArray(bundle.order)) ? bundle : normalizeBundle(bundle);
    const session = kernelSession || createAuditKernelSessionSync(kernelExports);
    const bridge = new MountIRKernelBridge({
      session,
      textProvider: tp,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
    });
    const ctrl = new OwnRustKernelMountController({
      bridge,
      bundle: normalized,
      runtime,
      drawPlan: drawPlan || null,
      glyphMetrics,
      viewport: viewport || { width: 390, height: 844, dpr: 1 },
      options: { ...options, textProvider: tp },
    });
    if (drawPlan) drawPlan.kernelController = ctrl;
    bridge.componentExpander = (list, expOpts) => ctrl._expandComponentList(list, (expOpts && expOpts.viewport) || ctrl.viewport);
    return ctrl;
  }

  _expandComponentList(list, vp) {
    const expanded = expandComponentsToLayoutTree(list, this.bundle.templates, {
      viewport: vp,
      textProvider: this.textProvider,
      layoutOverrides: this.options.layoutOverrides,
      l1ByDefault: this.options.l1ByDefault !== false,
    });
    this.tree = expanded;
    return { viewport: expanded.viewport, nodes: expanded.nodes };
  }

  buildCurrentLayoutTree() {
    if (!this.tree) {
      const items = [];
      for (const comp of this.drawPlan.components) {
        items.push({
          template: comp.templateName,
          key: comp.key,
          x: comp.placement.x,
          y: comp.placement.y,
          slots: Object.fromEntries(comp.textValues),
        });
      }
      this._expandComponentList(items, this.viewport);
    } else {
      // Refresh text values on non-L1 text nodes from current runtime state before rebuilding Full model.
      for (const [nodeKey, meta] of this.tree.nodeMeta) {
        if (!meta.isText) continue;
        const comp = this.drawPlan.handlesByKey.get(meta.compKey);
        if (!comp) continue;
        const curText = comp.textValues.get(meta.slotName);
        if (typeof curText === 'string') {
          const entry = this.tree.nodes.find((n) => n.key === nodeKey);
          if (entry) {
            if (curText.length > 0) entry.text = curText;
            else delete entry.text;
          }
        }
      }
      for (const comp of this.drawPlan.components) {
        const entry = this.tree.nodes.find((n) => n.key === comp.key);
        if (entry) {
          const style = entry.style || {};
          style.left = `${finite(comp.placement.x, 0)}px`;
          style.top = `${finite(comp.placement.y, 0)}px`;
        }
      }
    }
    return { viewport: this.tree.viewport, nodes: this.tree.nodes };
  }

  attachTo({ bundle, runtime, drawPlan, glyphMetrics, viewport }) {
    if (bundle) this.bundle = bundle;
    if (runtime) this.runtime = runtime;
    if (glyphMetrics) this.glyphMetrics = glyphMetrics;
    if (viewport) this.viewport = viewport;
    if (drawPlan) {
      this.drawPlan = drawPlan;
      drawPlan.kernelController = this;
    }
    this.compInstanceByKey.clear();
    this.lastKernelResult = null;
    return this;
  }

  mount(instancesData, mountOptions = {}) {
    // Runs drawPlan.mount first (which mounts M20 slots with our advanceProvider if provided).
    // During drawPlan.mount, initial text slot values go through updateTextSlot in drawPlan directly;
    // then we run the kernel layoutFull and overwrite pool rects with kernel-solved geometry.
    const vp = mountOptions.width && mountOptions.height
      ? { width: mountOptions.width, height: mountOptions.height, dpr: mountOptions.dpr || 1 }
      : this.viewport;
    this.viewport = vp;
    const mounted = this.drawPlan.mount(instancesData);
    for (const item of instancesData) {
      const key = String(item.key !== undefined ? item.key : `${item.template || item.templateName || item.name}#0`);
      const comp = this.drawPlan.handlesByKey.get(key);
      if (comp) {
        this.compInstanceByKey.set(key, item);
        // Ensure comp.textValues holds the effective initial values (even when no slot override given).
        for (const sd of comp.compiled.slots) {
          if (sd.type === 'text' && !comp.textValues.has(sd.name)) comp.textValues.set(sd.name, String(sd.initialValue || ''));
        }
      }
    }
    this._expandComponentList(instancesData.map((it, i) => ({
      ...it,
      key: String(it.key !== undefined ? it.key : `${it.template || it.templateName || it.name}#${i}`),
    })), vp);

    const res = this.bridge.layoutFull(this.treeKey, { __mountIRComponents: true, __mountIRList: instancesData }, { viewport: vp });
    this.lastKernelResult = res;
    this.state.mountedOnce = true;
    this._syncPoolFromKernel(res, { fullUpload: true });
    return mounted;
  }

  _nodeEntryInTree(nodeKey) {
    return this.tree ? this.tree.nodes.find((n) => n.key === nodeKey) : null;
  }

  _syncPoolFromKernel(kernelResult, options = {}) {
    if (!this.drawPlan) return null;
    const rects = kernelResult.rects;
    const drawItems = [];

    for (const comp of this.drawPlan.components) {
      const cm = this.tree.compMeta.get(comp.key);
      if (!cm) continue;
      const rootBoxEntry = rects.get(comp.key);
      if (!rootBoxEntry) continue;
      const compScreenX = rootBoxEntry.x;
      const compScreenY = rootBoxEntry.y;
      // Keep draw-plan G0 base placement aligned with kernel component root box.
      comp.placement.x = compScreenX;
      comp.placement.y = compScreenY;
      this.runtime.store.writeField(comp.handle, 'rect.x0', compScreenX);
      this.runtime.store.writeField(comp.handle, 'rect.y0', compScreenY);
      this.runtime.store.writeField(comp.handle, 'rect.x1', compScreenX + rootBoxEntry.w);
      this.runtime.store.writeField(comp.handle, 'rect.y1', compScreenY + rootBoxEntry.h);

      for (const n of comp.compiled.nodes) {
        const nodeKey = `${comp.key}::${n.id}`;
        const meta = this.tree.nodeMeta.get(nodeKey);
        const b = rects.get(nodeKey);
        if (!b) continue;
        const localX = b.x - compScreenX;
        const localY = b.y - compScreenY;
        const localBox = [localX, localY, b.w, b.h];

        if (n.kind === 'progress') {
          const slotDef = n.slots.find((s) => s.type === 'progress');
          const prog = comp.progressValues && slotDef && comp.progressValues.has(slotDef.name) ? comp.progressValues.get(slotDef.name) : n.initialProgress;
          const trackR = rectFromXywh(localBox[0], localBox[1], localBox[2], localBox[3]);
          const fillLocal = computeProgressBox({ ...n, box: localBox }, prog);
          drawItems.push({ compKey: comp.key, nodeId: n.id, node: n, kindLabel: 'track', kind: 'track', localRect: trackR, rect: [trackR[0] + comp.placement.offsetX, trackR[1] + comp.placement.offsetY, trackR[2] + comp.placement.offsetX, trackR[3] + comp.placement.offsetY], opacity: n.opacity, baseOpacity: n.opacity, kernelBox: localBox });
          drawItems.push({ compKey: comp.key, nodeId: n.id, node: n, kindLabel: 'fill', kind: 'fill', localRect: fillLocal, rect: [fillLocal[0] + comp.placement.offsetX, fillLocal[1] + comp.placement.offsetY, fillLocal[2] + comp.placement.offsetX, fillLocal[3] + comp.placement.offsetY], opacity: n.opacity, baseOpacity: n.opacity, kernelBox: localBox });
        } else if (n.kind === 'text') {
          const binding = n.slots.find((s) => s.type === 'text') ? comp.bindings.get(n.slots.find((s) => s.type === 'text').name) : null;
          if (binding) binding.kernelBox = localBox.slice();
          if (n.prototypeTextBlock) {
            const r = rectFromXywh(localBox[0], localBox[1], localBox[2], localBox[3]);
            drawItems.push({ compKey: comp.key, nodeId: n.id, node: n, kindLabel: 'prototypeTextBlock', localRect: r, opacity: n.opacity * 0.55, baseOpacity: n.opacity * 0.55, kernelBox: localBox });
          } else {
            const geo = computeTextSlotGeometry({ ...n, box: localBox }, this.glyphMetrics);
            const curText = (meta && meta.slotName && comp.textValues.get(meta.slotName)) !== undefined
              ? comp.textValues.get(meta.slotName)
              : n.text;
            const { quads } = computeTextQuadsLocal(curText || '', geo);
            for (let q = 0; q < quads.length; q += 1) {
              drawItems.push({
                compKey: comp.key,
                nodeId: n.id,
                node: n,
                kindLabel: 'glyph',
                kind: 'glyph',
                quadIndex: q,
                glyphIndex: quads[q].active ? quads[q].glyphIndex : -1,
                active: quads[q].active,
                localRect: quads[q].rect.slice(),
                rect: quads[q].rect.slice(),
                opacity: n.opacity,
                baseOpacity: n.opacity,
                kernelBox: localBox,
              });
            }
          }
        } else {
          const r = rectFromXywh(localBox[0], localBox[1], localBox[2], localBox[3]);
          const label = n.kind === 'ring' ? 'ring' : (n.kind === 'gradient' ? 'gradient' : 'rect');
          drawItems.push({ compKey: comp.key, nodeId: n.id, node: n, kindLabel: label, kind: n.kind, localRect: r, opacity: n.opacity, baseOpacity: n.opacity, kernelBox: localBox });
        }
      }
    }

    const stats = this.drawPlan.applyKernelDrawList(drawItems, options);
    return { stats, drawItemCount: drawItems.length };
  }

  _resolveComp(handleOrKey) {
    return this.drawPlan._resolveComponent(handleOrKey);
  }

  _admissionForTextUpdate(comp, binding, value) {
    const nodeKey = `${comp.key}::${binding.node.id}`;
    const meta = this.tree ? this.tree.nodeMeta.get(nodeKey) : null;
    const fixedW = binding.node.box[2];
    const fontSize = binding.node.fontSize || 20;

    if (!this.l1Enabled) {
      return { allowed: false, tier: 2, reason: 'l1-disabled', fixedW, naturalWidth: NaN };
    }
    const rtTpl = this.runtime.registry.get(comp.templateId);
    const rtSlot = rtTpl.slotMap.get(binding.name);
    if (!rtSlot || rtSlot.intrinsicWidthIsolation !== true) {
      return { allowed: false, tier: 2, reason: 'intrinsic-width-not-isolated', fixedW, naturalWidth: NaN };
    }

    // Kernel-level intrinsic isolation: the node in the kernel tree must be fixed-width (not intrinsic width driven).
    if (!meta || !meta.l1Eligible) {
      return { allowed: false, tier: 2, reason: 'kernel-node-not-fixed-width', fixedW, naturalWidth: NaN };
    }

    if (this.textProvider && typeof this.textProvider.measureForSlot === 'function') {
      const m = this.textProvider.measureForSlot(value, {
        fontSize,
        lineHeight: binding.node.box[3],
        fixedWidth: fixedW,
        intrinsicWidthIsolation: true,
        whiteSpace: 'nowrap',
        textAlign: binding.node.align || 'left',
      });
      // Slot width in kernel is fixed (l1Eligible=true): layout isolation holds as long as penRun
      // stays single-line / doesn't demand layout. Natural ink advance width may vary freely inside
      // the fixed box (this is the point of intrinsicWidthIsolation!).
      const layoutSafe = m.tier === 1 && m.lineCount <= 1;
      return {
        allowed: layoutSafe,
        tier: layoutSafe ? 1 : 2,
        reason: layoutSafe ? 'ok' : (m.lineCount > 1 ? 'text-wraps-lines' : m.reason),
        naturalWidth: m.naturalWidth,
        penWidth: m.penWidth,
        advances: m.advances,
        fontMetrics: m.fontMetrics,
        textMetrics: m.textMetrics,
        fixedW,
        measured: m,
      };
    }

    // Fallback: character advance estimate from glyph metrics when no FontShaper provider attached.
    let sum = 0;
    for (const ch of value) sum += this.textProvider ? this.textProvider.advanceFor(ch.codePointAt(0)) : (glyphSlotIndex(ch.charCodeAt(0)) >= 0 ? fontSize * 0.6 : fontSize);
    return { allowed: true, tier: 1, reason: 'ok', naturalWidth: sum, fixedW };
  }

  _updateL1VisualOnly(comp, binding, value, admission) {
    const handle = comp.handle;
    const rtSlot = this.runtime.registry.get(comp.templateId).slotMap.get(binding.name);
    const record = this.runtime.store._requireRecord(handle);
    const views = record.views;

    // Runtime store slot write: in M20 `slot.fieldIndex` stores the text intrinsic width (default = fixedWidth).
    // Under `slot-isolation` admission (kernel already proved fixed-width box isolation), we update both
    // content and measured ink width field so `width` stays an accurate metric, while kernel box is untouched.
    // Under `m20-strict-field-equality` admission, only writes when provider returned fixedWidth.
    let contentId = this.runtime.contentIntern.get(value);
    if (contentId === undefined) {
      contentId = this.runtime.nextContentId;
      this.runtime.nextContentId += 1;
      this.runtime.contentIntern.set(value, contentId);
    }
    const prevText = record.slotText[rtSlot.index];
    const isSame = prevText === value;
    views.u32[rtSlot.contentFieldIndex] = contentId;
    if (this.l1AdmissionMode === 'm20-strict-field-equality') {
      // Leave fieldIndex untouched — already equals width by admission.
    } else if (admission.naturalWidth !== undefined && Number.isFinite(admission.naturalWidth)) {
      // Do NOT change slot.fieldIndex: kernel box width is fixed and slot.fieldIndex was seeded with
      // slot.fixedWidth by template-compiler. Keeping it equal to fixedW preserves box-size invariant
      // AND matches M20 width equality on subsequent updates. Ink advance is recorded separately.
      binding.lastInkAdvanceWidth = Math.fround(admission.naturalWidth);
    }
    record.slotText[rtSlot.index] = value;
    comp.textValues.set(binding.name, value);

    if (!isSame) {
      const rtTpl = this.runtime.registry.get(comp.templateId);
      const f32Base = rtTpl.regions.f32.base + rtSlot.fieldOffset;
      const u32Base = rtTpl.regions.u32.base + rtSlot.contentFieldOffset;
      record.dirty.addFieldRange(f32Base, f32Base + 4);
      record.dirty.addFieldRange(u32Base, u32Base + 4);
      this.runtime.metrics.recordSlotWrite(2);
    }
    this.runtime.tierController.recordTier(handle, 1, 0);

    // Update glyph quads locally WITHOUT touching the kernel or box geometry.
    const glyphChanged = binding.prototypeTextBlock ? false : this.drawPlan._writeTextBinding(handle, comp, binding, value, true);
    if (binding.prototypeTextBlock) {
      // Prototype text block updates color/hash or leaves geometry untouched; refresh via kernel visual rect only if needed.
      this.drawPlan.stats.prototypeTextBlockUpdates += 1;
    }
    void glyphChanged;
    return {
      tier: 1,
      reason: isSame ? 'same-value' : 'ok',
      reasonCode: 0,
      changed: !isSame,
      runtimeChanged: !isSame,
      kernelRoute: 'L1-local-only',
      kernelCalled: false,
      width: views.f32[rtSlot.fieldIndex],
      naturalWidth: admission.naturalWidth !== undefined ? Math.fround(admission.naturalWidth) : null,
      contentId,
      writes: isSame ? 0 : 2,
      kernelSteps: 0,
      measureTextCalls: 0,
      pinnedL3: this.runtime.tierController.isPinned(handle),
    };
  }

  updateSlot(handleOrKey, slotName, value, options = {}) {
    const comp = this._resolveComp(handleOrKey);
    const binding = comp.bindings.get(slotName);
    if (!binding) throw new Error(`updateSlot: unknown slot '${slotName}' on component '${comp.key}'`);

    if (binding.type !== 'text') {
      const r = this.drawPlan.updateSlot(comp.handle, slotName, value, { ...options, __directSlotWrite: true });
      if (binding.type === 'progress' && r.tier === 1) comp.progressValues.set(slotName, value);
      return { ...r, kernelCalled: false, kernelRoute: 'L1-non-text-slot' };
    }

    if (typeof value !== 'string') throw new TypeError(`updateSlot: text slot '${slotName}' expects string, got ${typeof value}`);
    if (this.runtime.tierController.isPinned(comp.handle)) {
      this.runtime.tierController.recordBlocked(comp.handle);
      return { tier: 3, reason: 'circuit-open', reasonCode: 10, changed: false, kernelCalled: false, kernelSteps: 0, pinnedL3: true };
    }

    const admission = this._admissionForTextUpdate(comp, binding, value);
    if (admission.allowed) {
      this.state.l1AcceptedCount += 1;
      this.state.l1SkippedKernelCount += 1;
      this.state.lastL1Reason = admission.reason;
      return this._updateL1VisualOnly(comp, binding, value, admission);
    }

    // L2 path: real kernel updateDelta for this text node (and reflow of siblings/parent).
    this.state.l2TriggeredCount += 1;
    this.state.lastL2Reason = admission.reason;

    // Also update M20 slotText/content via generic runtime write if admission failed only due to box width,
    // so slot values stay consistent with rendered glyphs (matching existing prototype tier-2 projection).
    const nodeKey = `${comp.key}::${binding.node.id}`;
    const treeEntry = this._nodeEntryInTree(nodeKey);
    const patchNodes = [];
    const patchStyles = [];
    if (treeEntry) {
      patchNodes.push({ key: nodeKey, text: value });
      if (admission.reason === 'intrinsic-width-not-isolated') {
        // Transition node to intrinsic-width participation so width change really reflows kernel layout.
        const curStyle = { ...treeEntry.style };
        delete curStyle.width;
        curStyle.height = treeEntry.style.height || `${binding.node.box[3]}px`;
        curStyle.whiteSpace = 'normal';
        treeEntry.style = curStyle;
        if (this.tree && this.tree.nodeMeta.get(nodeKey)) this.tree.nodeMeta.get(nodeKey).l1Eligible = false;
        patchStyles.push({ key: nodeKey, style: curStyle, replaceStyle: true });
      }
    }

    const countersBefore = this.bridge.snapshotCounters();
    let kRes = null;
    if (patchNodes.length > 0) {
      const deltaPayload = { nodes: patchNodes.map((n, i) => {
        const merged = { ...n };
        if (patchStyles[i]) {
          // Replace node style wholesale in local model by passing explicit width/height overrides:
          merged.style = patchStyles[i].replaceStyle ? { ...patchStyles[i].style, width: 'auto' } : patchStyles[i].style;
          if (patchStyles[i].replaceStyle && patchStyles[i].style.width === undefined) merged.style.width = undefined;
        }
        return merged;
      }) };
      if (patchStyles.length > 0 && treeEntry && patchStyles[0].replaceStyle && patchStyles[0].style.width === undefined) {
        // Kernel merge keeps omitted keys, so explicitly set width to 'auto' to clear fixed px width.
        deltaPayload.nodes[0].style = { ...deltaPayload.nodes[0].style, width: 'auto' };
      }
      kRes = this.bridge.layoutDelta(this.treeKey, deltaPayload);
    }
    const countersDelta = this.bridge.counterDelta(countersBefore);
    this.lastKernelResult = kRes || this.lastKernelResult;

    // Update runtime slot content to match new text (L2 applies after layout).
    const rtSlot = this.runtime.registry.get(comp.templateId).slotMap.get(slotName);
    const record = this.runtime.store._requireRecord(comp.handle);
    let contentId = this.runtime.contentIntern.get(value);
    if (contentId === undefined) { contentId = this.runtime.nextContentId++; this.runtime.contentIntern.set(value, contentId); }
    record.slotText[rtSlot.index] = value;
    record.views.u32[rtSlot.contentFieldIndex] = contentId;
    comp.textValues.set(slotName, value);
    this.runtime.tierController.recordTier(comp.handle, 2, 1);

    if (kRes) this._syncPoolFromKernel(kRes);

    return {
      tier: 2,
      reason: admission.reason,
      reasonCode: 1,
      changed: true,
      kernelRoute: 'L2-kernel-updateDelta',
      kernelCalled: Boolean(kRes),
      kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls,
      kernelAuditStepDelta: countersDelta.auditStepCalls,
      kernelResultKind: kRes ? kRes.kind : null,
      kernelResyncRecovered: kRes ? kRes.resyncRecovered : false,
      kernelSteps: countersDelta.auditStepCalls,
      measureTextCalls: 0,
      contentId,
      pinnedL3: this.runtime.tierController.isPinned(comp.handle),
    };
  }

  /**
   * Structural patch on the component tree (add/remove/move components or arbitrary layout nodes,
   * or set layout style on nodes). Goes through real kernel updateDelta and syncs pool geometry.
   */
  applyLayoutPatch(patch, options = {}) {
    if (!this.tree) throw new Error('applyLayoutPatch called before mount');
    let kernelPatch = patch;
    let structuralKind = 'l2';

    // High-level component structural operations:
    if (patch && Array.isArray(patch.addComponents) && patch.addComponents.length > 0) {
      const newNodes = [];
      const newInstances = [];
      for (const item of patch.addComponents) {
        const key = String(item.key);
        if (this.tree.byKey && this.tree.byKey.has(key)) throw new Error(`addComponent: duplicate key '${key}'`);
        if (this.tree.nodes.some((n) => n.key === key)) throw new Error(`addComponent: duplicate component key '${key}'`);
        const single = expandComponentsToLayoutTree([item], this.bundle.templates, {
          viewport: this.viewport,
          textProvider: this.textProvider,
          layoutOverrides: this.options.layoutOverrides,
          l1ByDefault: this.options.l1ByDefault !== false,
        });
        for (const n of single.nodes) {
          if (n.key === single.rootKey) continue;
          if (n.key === key) newNodes.push({ ...n, parentKey: this.tree.rootKey });
          else newNodes.push(n);
        }
        newInstances.push({ key, item, expanded: single });
      }

      const countersBefore = this.bridge.snapshotCounters();
      const res = this.bridge.layoutDelta(this.treeKey, { nodes: newNodes });
      const countersDelta = this.bridge.counterDelta(countersBefore);

      // Rebuild local component instances via drawPlan mount for the added items only.
      for (const { key, item } of newInstances) {
        const mounted = this.drawPlan.mount([item]);
        const comp = mounted[0].component;
        comp.index = this.drawPlan.components.length - 1;
        for (const sd of comp.compiled.slots) {
          if (sd.type === 'text' && !comp.textValues.has(sd.name)) comp.textValues.set(sd.name, String(sd.initialValue || ''));
        }
        this.compInstanceByKey.set(key, item);
      }
      this._appendExpandedToLocalTree();
      this.lastKernelResult = res;
      this._syncPoolFromKernel(res);
      this.state.structureDeltaCount += 1;
      return { ok: res.ok, tier: 2, structural: true, kernelCalled: true, kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls, kernelAuditStepDelta: countersDelta.auditStepCalls, kernelKind: res.kind, result: res };
    }

    if (patch && Array.isArray(patch.removeComponents) && patch.removeComponents.length > 0) {
      const keysToRemove = patch.removeComponents.map(String);
      const removeNodeKeys = [];
      for (const key of keysToRemove) {
        for (const n of this.tree.nodes) {
          if (n.key === key || String(n.parentKey) === key || String(n.key).startsWith(`${key}::`)) removeNodeKeys.push(n.key);
        }
      }
      const countersBefore = this.bridge.snapshotCounters();
      const res = this.bridge.layoutDelta(this.treeKey, { remove: removeNodeKeys });
      const countersDelta = this.bridge.counterDelta(countersBefore);

      const removeSet = new Set(keysToRemove);
      // Unmount runtime handles for removed components.
      for (const comp of this.drawPlan.components.filter((c) => removeSet.has(c.key))) {
        try { this.runtime.unmountInstance(comp.handle); } catch { /* already unmounted */ }
        this.drawPlan.handlesByKey.delete(comp.key);
        this.drawPlan.handlesBySlotId.delete(comp.handle.slotId);
        this.compInstanceByKey.delete(comp.key);
      }
      this.drawPlan.components = this.drawPlan.components.filter((c) => !removeSet.has(c.key));
      this.drawPlan.components.forEach((c, i) => { c.index = i; });
      const removedNodeSet = new Set(removeNodeKeys);
      this.tree.nodes = this.tree.nodes.filter((n) => !removedNodeSet.has(n.key));
      for (const k of keysToRemove) {
        this.tree.compMeta.delete(k);
        for (const nk of Array.from(this.tree.nodeMeta.keys())) if (nk.startsWith(`${k}::`)) this.tree.nodeMeta.delete(nk);
      }

      this.lastKernelResult = res;
      this._syncPoolFromKernel(res);
      this.state.structureDeltaCount += 1;
      return { ok: res.ok, tier: 2, structural: true, kernelCalled: true, kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls, kernelAuditStepDelta: countersDelta.auditStepCalls, kernelKind: res.kind, result: res };
    }

    if (patch && Array.isArray(patch.setNodeStyles)) {
      const knodes = patch.setNodeStyles.map((s) => {
        const key = s.nodeKey || (s.componentKey && s.nodeId ? `${s.componentKey}::${s.nodeId}` : s.componentKey);
        return { key, style: s.style || {} };
      });
      kernelPatch = { nodes: knodes };
      // Update local tree styles too (bridge updates its own model).
      for (const kn of knodes) {
        const entry = this._nodeEntryInTree(kn.key);
        if (entry) entry.style = { ...entry.style, ...kn.style };
      }
    }

    if (patch && Array.isArray(patch.setTextByNodeKey)) {
      kernelPatch = {
        nodes: patch.setTextByNodeKey.map((t) => ({
          key: t.nodeKey || `${t.componentKey}::${t.nodeId}`,
          text: String(t.text),
        })),
      };
    }

    const countersBefore = this.bridge.snapshotCounters();
    const res = this.bridge.layoutDelta(this.treeKey, kernelPatch, options);
    const countersDelta = this.bridge.counterDelta(countersBefore);
    this.lastKernelResult = res;
    if (options.syncPool !== false) this._syncPoolFromKernel(res);
    this.state.l2TriggeredCount += 1;
    if (res.kind !== 'delta' || countersDelta.updateDeltaCalls === 0) structuralKind = 'full-fallback';
    return {
      ok: res.ok,
      tier: 2,
      structural: true,
      kernelCalled: true,
      kernelUpdateDeltaDelta: countersDelta.updateDeltaCalls,
      kernelMountTreeDelta: countersDelta.mountTreeCalls,
      kernelAuditStepDelta: countersDelta.auditStepCalls,
      kernelKind: res.kind,
      kernelResyncRecovered: res.resyncRecovered,
      pathKind: structuralKind,
      result: res,
    };
  }

  _appendExpandedToLocalTree() {
    // Rebuild local meta maps from scratch using current component list for accuracy.
    const itemsForMeta = this.drawPlan.components.map((c) => ({
      template: c.templateName,
      key: c.key,
      x: c.placement.x,
      y: c.placement.y,
      slots: Object.fromEntries(c.textValues),
    }));
    const prevNodesByKey = new Map((this.tree ? this.tree.nodes : []).map((n) => [n.key, n]));
    const rebuilt = expandComponentsToLayoutTree(itemsForMeta, this.bundle.templates, {
      viewport: this.viewport,
      textProvider: this.textProvider,
      layoutOverrides: this.options.layoutOverrides,
      l1ByDefault: this.options.l1ByDefault !== false,
    });
    for (const n of rebuilt.nodes) {
      const prev = prevNodesByKey.get(n.key);
      if (prev) {
        if (prev.text !== undefined) n.text = prev.text;
        else delete n.text;
        if (prev.style && prev.style.width === 'auto') {
          n.style.width = 'auto';
          if (this.tree && this.tree.nodeMeta.has(n.key)) rebuilt.nodeMeta.get(n.key).l1Eligible = false;
        }
      }
    }
    this.tree = rebuilt;
  }

  translateComponent(handleOrKey, absoluteOffsetX, absoluteOffsetY, guard) {
    const res = this.drawPlan.translateComponent(handleOrKey, absoluteOffsetX, absoluteOffsetY, guard);
    return res;
  }

  setComponentOrigin(handleOrKey, originX, originY) {
    const comp = this._resolveComp(handleOrKey);
    const dx = originX - (comp.placement.x || 0);
    const dy = originY - (comp.placement.y || 0);
    if (dx === 0 && dy === 0) return { ok: true, kernelCalled: false };
    // Position change goes through kernel layoutDelta (style left/top on component root).
    return this.applyLayoutPatch({ setNodeStyles: [{ componentKey: comp.key, nodeId: null, style: { left: `${originX}px`, top: `${originY}px` } }] });
  }

  setL1Enabled(enabled) {
    this.l1Enabled = Boolean(enabled);
  }

  getKernelCounters() {
    return this.bridge.snapshotCounters();
  }

  kernelCounterDelta(before) {
    return this.bridge.counterDelta(before);
  }

  /** Returns kernel-driven VecInstance logical boxes (same format as drawPlan.getLogicalBoxes()). */
  getKernelBoxes() {
    return this.drawPlan.getLogicalBoxes();
  }

  /**
   * Builds expected boxes from the CURRENT kernel component boxes:
   * - container/visual boxes come from kernel rects directly
   * - glyph content quads inside fixed text boxes follow template slot geometry within the kernel rect.
   */
  computeKernelBoxReport() {
    const actual = this.drawPlan.getLogicalBoxes();
    const clean = this.bridge.cleanFull(this.treeKey, this.buildCurrentLayoutTree(), { viewport: this.viewport });
    const currentRects = this.lastKernelResult ? this.lastKernelResult.rects : new Map();
    let maxErr = 0;
    let compared = 0;
    let missingInClean = 0;
    let extraInClean = 0;
    for (const [k, v] of currentRects) {
      const c = clean.rects.get(k);
      if (!c) { missingInClean += 1; maxErr = Infinity; continue; }
      compared += 1;
      for (let i = 0; i < 4; i += 1) maxErr = Math.max(maxErr, Math.abs(v.rect[i] - c.rect[i]));
    }
    for (const k of clean.rects.keys()) if (!currentRects.has(k)) extraInClean += 1;
    const missing = missingInClean + extraInClean;

    let drawPlanKernelMaxErr = 0;
    let comparedDrawItems = 0;
    const actualByPoolSlot = new Map();
    for (const b of actual) {
      const comp = this.drawPlan.components[b.componentIndex];
      if (comp) actualByPoolSlot.set(`${comp.key}#${b.poolSlot}`, b);
    }
    for (const comp of this.drawPlan.components) {
      const rootB = currentRects.get(comp.key);
      if (!rootB) continue;
      const tx = comp.placement.x + comp.placement.offsetX;
      const ty = comp.placement.y + comp.placement.offsetY;
      const kernelNodesById = new Map();
      for (const n of comp.compiled.nodes) {
        const b = currentRects.get(`${comp.key}::${n.id}`);
        if (b) kernelNodesById.set(n.id, [b.x - rootB.x + tx, b.y - rootB.y + ty, b.w, b.h]);
      }
      for (const s of comp.poolSlots) {
        const part = findPartByPoolSlot(comp, s);
        if (!part || part.kindLabel === 'glyph') continue;
        const kb = kernelNodesById.get(part.node.id);
        if (!kb) continue;
        const logical = actualByPoolSlot.get(`${comp.key}#${s}`);
        if (!logical) continue;
        let targetRect = kb;
        if (part.kindLabel === 'fill' && part.node.kind === 'progress') {
          const slotDef = part.node.slots.find((sl) => sl.type === 'progress');
          const p = slotDef && comp.progressValues && comp.progressValues.has(slotDef.name) ? comp.progressValues.get(slotDef.name) : part.node.initialProgress;
          targetRect = [kb[0], kb[1], kb[2] * Math.fround(p), kb[3]];
        }
        comparedDrawItems += 1;
        drawPlanKernelMaxErr = Math.max(
          drawPlanKernelMaxErr,
          Math.abs(logical.rect[0] - targetRect[0]),
          Math.abs(logical.rect[1] - targetRect[1]),
          Math.abs((logical.rect[2] - logical.rect[0]) - targetRect[2]),
          Math.abs((logical.rect[3] - logical.rect[1]) - targetRect[3]),
        );
      }
    }
    const okClean = missing === 0 && maxErr <= 0.05;
    const okDraw = drawPlanKernelMaxErr <= 0.05;
    return {
      ok: okClean && okDraw,
      kernelVsCleanFull: { ok: okClean, maxAbsDiffPx: maxErr, comparedBoxes: compared, missingBoxes: missing },
      drawPlanVsKernel: { ok: okDraw, maxAbsDiffPx: drawPlanKernelMaxErr, comparedVectorBoxes: comparedDrawItems },
    };
  }

  analyzeLogicalVsKernelBoxes(instancesData, tolerancePx = 0.01) {
    const expected = [];
    for (const comp of this.drawPlan.components) {
      const logicalValues = {};
      for (const sd of comp.compiled.slots) {
        if (comp.textValues.has(sd.name)) logicalValues[sd.name] = comp.textValues.get(sd.name);
        else if (sd.type === 'progress' && comp.progressValues && comp.progressValues.has(sd.name)) logicalValues[sd.name] = comp.progressValues.get(sd.name);
        else if (sd.initialValue !== undefined) logicalValues[sd.name] = sd.initialValue;
      }
      expected.push(...computeExpectedVecBoxes(comp.compiled, {
        key: comp.key,
        x: comp.placement.x,
        y: comp.placement.y,
        offsetX: comp.placement.offsetX || 0,
        offsetY: comp.placement.offsetY || 0,
      }, logicalValues, this.glyphMetrics));
    }
    const logicalCmp = compareLogicalBoxes(this.drawPlan.getLogicalBoxes(), expected, tolerancePx);
    const kernelNodes = [];
    for (const [k, v] of this.lastKernelResult ? this.lastKernelResult.rects : []) {
      kernelNodes.push({ key: k, rect: v.rect.slice(), contentRect: v.contentRect.slice(), lineCount: v.lineCount });
    }
    return {
      logicalVsExpected: { ok: logicalCmp.ok, maxAbsDiffPx: logicalCmp.maxAbsDiffPx, mismatchCount: logicalCmp.mismatchCount },
      kernelNodeCount: kernelNodes.length,
      kernelNodes,
    };
  }

  dispose() {
    if (this.bridge && !this.bridge._disposed) this.bridge.disposeAll();
    this.compInstanceByKey.clear();
  }
}

function findPartByPoolSlot(comp, poolSlot) {
  for (const parts of comp.nodeParts.values()) {
    for (const p of parts) if (p.poolSlot === poolSlot) return p;
  }
  return null;
}

function rtIntrinsicIsolation(binding, drawPlan, comp) {
  const rtTpl = drawPlan.runtime.registry.get(comp.templateId);
  const rtSlot = rtTpl ? rtTpl.slotMap.get(binding.name) : null;
  return Boolean(rtSlot && rtSlot.intrinsicWidthIsolation === true);
}

export { compareLogicalBoxes };
