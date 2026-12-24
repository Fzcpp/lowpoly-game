import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { extractFragmentSkeleton } from '../../src/reconcile-ir/slot-fragment-bridge.mjs';
import {
  createOptInManager,
  validateOptInConfig,
  createP0Recorder,
  compareP0Traces,
  runDualSimulation,
  snapshotP0Tree,
  collectVisibleTexts,
} from '../../src/opt-in/index.mjs';
import {
  createElement,
  appendChild,
  parseFragmentHtml,
  applyNativeWriteToDom,
  setInnerHtml,
  findById,
  dispatchClick,
  interactionSummary,
} from './helpers/virtual-dom.mjs';

const CARD_TEMPLATE_HTML = '<div class="card rarity-${rarity}"><span class="cost">${cost}</span><span class="name">${name}</span></div>';

function hudIrTemplate() {
  return {
    templateId: 'game.hud',
    componentShapeKey: 'shape:game-hud',
    skeletonElementCount: 5,
    fields: [
      { name: 'titleWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'valueWidth', type: 'f32', default: 0, byteOffset: 4 },
      { name: 'barWidth', type: 'f32', default: 0, byteOffset: 8 },
      { name: 'titleContent', type: 'u32', default: 0, byteOffset: 0 },
      { name: 'valueContent', type: 'u32', default: 0, byteOffset: 4 },
      { name: 'barContent', type: 'u32', default: 0, byteOffset: 8 },
    ],
    slots: [
      { name: 'title', type: 'text', fieldName: 'titleWidth', contentFieldName: 'titleContent', intrinsicWidthIsolation: true },
      { name: 'valueText', type: 'text', fieldName: 'valueWidth', contentFieldName: 'valueContent', intrinsicWidthIsolation: true },
      { name: 'hpBar', type: 'progress', fieldName: 'barWidth' },
      { name: 'hpTextContent', type: 'text', fieldName: 'barWidth', contentFieldName: 'barContent', intrinsicWidthIsolation: false },
    ],
  };
}

function buildHostComponent(docRoot, id, gameId, initialHtml) {
  const host = createElement('section', { id, 'data-game': gameId });
  parseFragmentHtml(initialHtml, host);
  appendChild(docRoot, host);
  return host;
}

function makeIrTextTemplate(htmlForLength = 10) {
  return hudIrTemplate();
}

function advanceProviderForText(text) {
  // 8-px per char -> fixed length strings have fixed width (L1-eligible), different length changes width (L2)
  return String(text).length * 8;
}

function createSeededRng(seed) {
  let state = seed >>> 0;
  return {
    nextUint() {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state;
    },
    nextFloat() {
      return this.nextUint() / 0x100000000;
    },
    int(min, max) {
      return min + (this.nextUint() % (max - min + 1));
    },
    pick(arr) {
      return arr[this.int(0, arr.length - 1)];
    },
  };
}

function nodeAtPath(root, path) {
  if (!path || path === '/') return root;
  const parts = path.split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    const m = /^([^[\]]+)(?:\[(\d+)\])?$/.exec(part);
    if (!m) return null;
    const tag = m[1].toLowerCase();
    const index = m[2] !== undefined ? Number(m[2]) : 0;
    let seen = 0;
    let next = null;
    for (const child of cur.children || []) {
      const ctag = child.type === 'text' ? '#text' : child.tag;
      if (ctag === tag) {
        if (seen === index) { next = child; break; }
        seen += 1;
      }
    }
    if (!next) return null;
    cur = next;
  }
  return cur;
}

function createFixtureIrRuntime(clock) {
  const runtime = createRuntime({
    templates: [hudIrTemplate()],
    clock,
    advanceProvider: advanceProviderForText,
  });
  return runtime;
}

const COMPONENT_SPECS = [
  { componentKey: 'clashHud', gameId: 'clash-royale', mode: 'ir', domId: 'hud-main' },
  { componentKey: 'boxHud', gameId: 'boxhead', mode: 'ir', domId: 'hud-score' },
  { componentKey: 'deckReconcile', gameId: 'clash-royale', mode: 'reconcile', domId: 'deck-list' },
];

const INITIAL_HTML = {
  clashHud: '<div class="panel"><span class="title">Elixir</span><span class="value">10</span><div id="bar-elixir" class="bar" style="width:100%"></div></div>',
  boxHud: '<div class="panel"><span class="title">Score</span><span class="value">0000</span><div id="bar-hp" class="bar" style="width:100%"></div></div>',
  deckReconcile: '<div class="card rarity-common"><span class="cost">3</span><span class="name">Knight</span></div>',
};

function componentOptInConfig(globalEnabled, enabledGames, modes) {
  const components = {};
  for (const spec of COMPONENT_SPECS) {
    if (spec.mode === 'ir') {
      components[spec.componentKey] = {
        templateId: 'game.hud',
        mode: modes[spec.componentKey] || 'ir',
        l1Allowed: true,
        fallbackEnabled: true,
        slots: [
          { name: 'title', type: 'text', domKind: 'text', selector: '.title' },
          { name: 'valueText', type: 'text', domKind: 'text', selector: '.value' },
          { name: 'hpBar', type: 'progress', domKind: 'progress', selector: '.bar' },
        ],
      };
    } else {
      components[spec.componentKey] = {
        templateId: 'card-deck',
        mode: modes[spec.componentKey] || 'reconcile',
        knownTemplates: [CARD_TEMPLATE_HTML],
        fragmentSlotName: spec.componentKey,
        slots: ['cost', 'name'],
      };
    }
  }
  return {
    enabled: globalEnabled,
    enabledGames,
    components,
  };
}

function generateOperationPlan(seed, totalSteps) {
  const rng = createSeededRng(seed);
  const ops = [];
  for (let i = 0; i < totalSteps; i += 1) {
    const comp = rng.pick(COMPONENT_SPECS);
    const roll = rng.nextFloat();
    if (roll < 0.16) {
      // Same-length text write (eligible for L1 when isolated slot & enabled)
      const slotName = rng.pick(['title', 'valueText']);
      let text = slotName === 'title'
        ? rng.pick(['Elixir', 'Knight', 'Archer', 'Crown!', 'Score!'])
        : rng.pick(['Value1', 'Value2', 'Value3', '008800', '004200']);
      if (rng.nextFloat() < 0.1) text = text.slice(0, 3);
      ops.push({ kind: 'slot-write', componentKey: comp.componentKey, target: comp.domId, selector: slotName === 'title' ? '.title' : '.value', slotName, write: { kind: 'text', slotName, selector: slotName === 'title' ? '.title' : '.value', text } });
    } else if (roll < 0.24) {
      // Progress bar update (L1 via progress slot or native)
      const val = rng.int(0, 100) / 100;
      ops.push({ kind: 'slot-write', componentKey: comp.componentKey, target: comp.domId, selector: '.bar', slotName: 'hpBar', write: { kind: 'progress', slotName: 'hpBar', value: val } });
    } else if (roll < 0.38) {
      // class / attr / style / scroll native-ish DOM writes
      const kind = rng.pick(['class', 'attr', 'style', 'scroll']);
      let write;
      if (kind === 'class') {
        write = { kind: 'class', className: rng.pick(['panel active', 'panel selected', 'panel', 'panel rarity-epic']) };
      } else if (kind === 'attr') {
        write = { kind: 'attr', attrName: 'data-turn', value: String(rng.int(1, 20)) };
      } else if (kind === 'style') {
        write = { kind: 'style', prop: 'opacity', value: (rng.int(2, 10) / 10).toFixed(1) };
      } else {
        write = { kind: 'scroll', value: rng.int(0, 300) };
      }
      ops.push({ kind: 'dom-write', componentKey: comp.componentKey, target: comp.domId, write });
    } else if (roll < 0.50) {
      // innerHTML write: either same-skeleton card (reconcile patch-slots), changed skeleton, or SVG (L3 trigger)
      const form = rng.nextFloat();
      let html;
      if (form < 0.5) {
        const rarity = rng.pick(['common', 'rare', 'epic', 'legendary']);
        const cost = rng.int(1, 9);
        const name = rng.pick(['Knight', 'Archer', 'Golem', 'Wizard']);
        html = `<div class="card rarity-${rarity}"><span class="cost">${cost}</span><span class="name">${name}</span></div>`;
      } else if (form < 0.8) {
        const msg = rng.pick(['Victory!', 'Defeat!', 'Sudden Death', 'Overtime!', 'x3 Elixir!']);
        html = `<div class="banner"><b>${msg}</b><em>${rng.int(1, 99)}</em></div>`;
      } else {
        html = `<div class="icons"><svg viewBox="0 0 10 10"><path d="M0 0L10 10"/></svg><span>${rng.int(1, 3)}</span></div>`;
      }
      ops.push({ kind: 'dom-write', componentKey: comp.componentKey, target: comp.domId, write: { kind: 'innerHTML', html } });
    } else if (roll < 0.60) {
      // L3 fault injection write on an IR component (only faults when write has faultToken)
      ops.push({
        kind: 'slot-write',
        componentKey: comp.componentKey,
        target: comp.domId,
        selector: '.value',
        slotName: 'valueText',
        fault: rng.nextFloat() < 0.65,
        write: { kind: 'text', slotName: 'valueText', selector: '.value', text: rng.pick(['0400', '0500', '0600', '0700']) },
      });
    } else if (roll < 0.70) {
      // Visibility offscreen/onscreen toggle
      const visible = rng.nextFloat() < 0.65;
      ops.push({ kind: 'visibility', componentKey: comp.componentKey, target: comp.domId, visible });
    } else if (roll < 0.82) {
      // Click interaction on a target element (button inside component or root)
      const targetSel = rng.pick(['.title', '.value', '.cost', '.name', '#btn-menu', '.bar']);
      ops.push({ kind: 'click', componentKey: comp.componentKey, target: comp.domId, selector: targetSel });
    } else if (roll < 0.90) {
      // Config dynamic toggle: flip master switch, game whitelist, or single component mode
      const modeChoice = rng.pick(['all-on', 'master-off', 'drop-clash-game', 'comp-off', 'comp-restore']);
      ops.push({ kind: 'config-toggle', modeChoice, componentKey: comp.componentKey });
    } else {
      // Time advance + assertion snapshot
      ops.push({ kind: 'tick', advanceMs: rng.int(5, 450) });
    }
  }
  return ops;
}

function queryFirstBySelector(root, selector) {
  if (!root) return null;
  if (selector.startsWith('#')) {
    return findById(root, selector.slice(1));
  }
  if (selector.startsWith('.')) {
    const cls = selector.slice(1);
    if (root.type === 'element' && String(root.attrs.class || root.className || '').split(/\s+/).includes(cls)) return root;
  } else if (root.tag === selector) {
    return root;
  }
  for (const child of root.children || []) {
    const found = queryFirstBySelector(child, selector);
    if (found) return found;
  }
  return null;
}

function defaultTestSlotMapper(write, ctx) {
  const kind = write.kind;
  if (kind === 'text') {
    const slotName = write.slotName || (write.selector === '.title' ? 'title' : 'valueText');
    const value = write.text !== undefined ? write.text : String(write.value == null ? '' : write.value);
    return { slotName, slotType: 'text', value, text: value, selector: slotName === 'title' ? '.title' : '.value' };
  }
  if (kind === 'progress') {
    if (ctx && ctx.mode && ctx.mode !== 'ir') return null;
    return { slotName: 'hpBar', slotType: 'progress', value: write.value };
  }
  return null;
}

function runSimulationArm(ops, arm, faultHooks = {}) {
  let now = 1000;
  const clock = () => now;
  const recorder = createP0Recorder();
  const root = createElement('div', { id: 'app-root' });
  const hosts = {};
  const interactionState = { totalClicks: 0, clickLog: [], lastClick: null };

  for (const spec of COMPONENT_SPECS) {
    hosts[spec.componentKey] = buildHostComponent(root, spec.domId, spec.gameId, INITIAL_HTML[spec.componentKey]);
  }
  const menuBtn = createElement('button', { id: 'btn-menu', class: 'btn' });
  applyNativeWriteToDom(menuBtn, { kind: 'text', text: 'Menu' });
  applyNativeWriteToDom(menuBtn, { kind: 'attr', attrName: 'data-toggle', value: 'true' });
  appendChild(root, menuBtn);

  const currentModes = {};
  for (const spec of COMPONENT_SPECS) currentModes[spec.componentKey] = spec.mode;
  let globalEnabled = true;
  let enabledGames = ['clash-royale', 'boxhead'];
  const referenceConfigFor = () => componentOptInConfig(globalEnabled, enabledGames, currentModes);

  let manager = null;
  let idToText = new Map();

  const applyToTarget = (host, write, selectorHint) => {
    const sel = selectorHint || write.selector;
    const target = sel ? (queryFirstBySelector(host, sel) || host) : host;
    applyNativeWriteToDom(target, write);
  };

  const adapter = {
    writeNative: (host, write) => {
      if (faultHooks.dropNativeWrite && faultHooks.dropNativeWrite(host, write)) {
        return undefined; // intentional negative control: lose L3 native write
      }
      applyToTarget(host, write);
    },
    onIrSlotUpdate: (host, payload) => {
      if (payload.tier === 2) {
        applyToTarget(host, payload.write, payload.mapping && payload.mapping.selector);
        return;
      }
      const state = manager.getComponentState(payload.componentKey);
      const rt = manager.runtime;
      const view = rt.getInstanceView(state.handle);
      const tpl = rt.registry.get('game.hud');
      const slot = tpl.slotMap.get(payload.slotName);
      if (!slot) {
        applyToTarget(host, payload.write);
        return;
      }
      // Each IR slot is bound to a fixed DOM node in the component template.
      const writeTargetSelector = { title: '.title', valueText: '.value', hpBar: '.bar', hpTextContent: '.value' }[slot.name];
      if (slot.type === 'text') {
        idToText = new Map();
        for (const [str, id] of rt.contentIntern) idToText.set(id, str);
        const contentId = view.u32[slot.contentFieldIndex];
        const text = idToText.get(contentId);
        const targetEl = queryFirstBySelector(host, writeTargetSelector);
        if (targetEl) {
          applyNativeWriteToDom(targetEl, { kind: 'text', text: text !== undefined ? text : '' });
        } else {
          applyNativeWriteToDom(host, { kind: 'text', text: text !== undefined ? text : '' });
        }
      } else if (slot.type === 'progress') {
        const v = view.f32[slot.fieldIndex];
        applyNativeWriteToDom(host, { kind: 'progress', value: v });
      }
    },
    onReconcileUpdate: (host, decision, write) => {
      applyReconcileDecisionToDom(host, decision, write);
    },
  };

  if (arm === 'candidate') {
    const rt = createFixtureIrRuntime(clock);
    manager = createOptInManager({
      runtime: rt,
      clock,
      adapter,
      slotMapper: (write, ctx) => {
        if (faultHooks.slotMapper) {
          const custom = faultHooks.slotMapper(write, ctx, defaultTestSlotMapper);
          if (custom !== undefined) return custom;
        }
        return defaultTestSlotMapper(write, ctx);
      },
      onL2SetText: () => ({ tier: 2, status: 0, reason: 'l2-set-text' }),
      onL2Delta: () => ({ tier: 2, status: 0, reason: 'l2-delta' }),
      irApplyFn: (ctx, defaultExec) => {
        if (ctx.write && ctx.write.faultToken) {
          return { tier: 3, fallbackL3: true, reason: 'injected-l3-fault', reasonCode: 11 };
        }
        return defaultExec();
      },
    });

    for (const spec of COMPONENT_SPECS) {
      manager.registerComponent({
        gameId: spec.gameId,
        componentKey: spec.componentKey,
        host: hosts[spec.componentKey],
        config: referenceConfigFor(),
        templateDescriptor: spec.mode === 'ir' ? hudIrTemplate() : CARD_TEMPLATE_HTML,
        initialSlotValues: spec.mode === 'ir' ? { title: 'Elixir', valueText: 'Value1' } : undefined,
        initialHtml: INITIAL_HTML[spec.componentKey],
      });
    }
  }

  function recordObservable(stepIndex, label, op, extra = {}) {
    const compSnapshots = {};
    for (const spec of COMPONENT_SPECS) {
      compSnapshots[spec.componentKey] = snapshotP0Tree(hosts[spec.componentKey]);
    }
    recorder.record('p0-step', {
      step: stepIndex,
      label,
      componentKey: op.componentKey || null,
      components: compSnapshots,
      visibleTexts: collectVisibleTexts(root).slice().sort(),
      interaction: interactionSummary(interactionState),
      menuClass: menuBtn.attrs.class || '',
      ...extra,
    });
  }

  for (let stepIndex = 0; stepIndex < ops.length; stepIndex += 1) {
    const op = ops[stepIndex];
    if (op.kind === 'tick') {
      now += op.advanceMs;
      recordObservable(stepIndex, 'tick', op, { tickAdvanced: op.advanceMs });
      continue;
    }
    const spec = COMPONENT_SPECS.find((s) => s.componentKey === op.componentKey);
    const host = hosts[op.componentKey];

    if (op.kind === 'visibility') {
      if (op.visible) delete host.style.display;
      else host.style.display = 'none';
      if (arm === 'candidate') manager.setComponentVisible(op.componentKey, op.visible);
      recordObservable(stepIndex, 'visibility', op, { visible: op.visible });
      continue;
    }

    if (op.kind === 'config-toggle') {
      const mc = op.modeChoice;
      if (mc === 'all-on') {
        globalEnabled = true;
        enabledGames = ['clash-royale', 'boxhead'];
        for (const s of COMPONENT_SPECS) currentModes[s.componentKey] = s.mode;
      } else if (mc === 'master-off') {
        globalEnabled = false;
      } else if (mc === 'drop-clash-game') {
        enabledGames = enabledGames.includes('clash-royale') ? ['boxhead'] : ['clash-royale', 'boxhead'];
      } else if (mc === 'comp-off') {
        currentModes[op.componentKey] = 'off';
      } else if (mc === 'comp-restore') {
        currentModes[op.componentKey] = spec.mode;
      }
      const nextCfg = referenceConfigFor();
      if (arm === 'candidate') manager.setConfig(nextCfg);
      recordObservable(stepIndex, 'config', op, {
        optInActiveForGame: globalEnabled && enabledGames.includes(spec.gameId),
      });
      continue;
    }

    if (op.kind === 'click') {
      let targetEl = queryFirstBySelector(host, op.selector);
      if (!targetEl && op.selector === '#btn-menu') targetEl = menuBtn;
      if (!targetEl) targetEl = queryFirstBySelector(root, op.selector);
      if (!targetEl) targetEl = host;
      if (targetEl.attrs['data-toggle'] === 'true') {
        dispatchClick(targetEl, targetEl, interactionState);
      } else {
        const hasActive = targetEl.attrs['data-active'] === 'true';
        applyNativeWriteToDom(targetEl, { kind: 'attr', attrName: 'data-active', value: hasActive ? 'false' : 'true' });
        const baseCls = (targetEl.attrs.class || '').replace(/\s*\bactive\b/g, '').trim();
        applyNativeWriteToDom(targetEl, { kind: 'class', className: hasActive ? baseCls : `${baseCls} active`.trim() });
        interactionState.totalClicks += 1;
        const rec = {
          type: 'click',
          targetId: targetEl.attrs.id || targetEl.tag,
          currentTargetId: targetEl.attrs.id || targetEl.tag,
          defaultPrevented: false,
          detail: 1,
          clickSeq: interactionState.totalClicks,
        };
        interactionState.clickLog.push(rec);
        interactionState.lastClick = rec;
      }
      recordObservable(stepIndex, 'click', op, { selector: op.selector });
      continue;
    }

    if (op.kind === 'dom-write') {
      if (arm === 'candidate') {
        manager.applyDomWrite(op.componentKey, { ...op.write });
      } else {
        applyToTarget(host, op.write);
      }
      recordObservable(stepIndex, 'dom-write', op, { kind: op.write.kind });
      continue;
    }

    if (op.kind === 'slot-write') {
      const write = { ...op.write, faultToken: Boolean(op.fault) };
      if (arm === 'candidate') {
        manager.applyDomWrite(op.componentKey, write);
      } else {
        // Reference native DOM write for text/progress
        if (op.slotName === 'hpBar' || write.kind === 'progress') {
          applyNativeWriteToDom(host, { kind: 'progress', value: write.value });
        } else {
          applyToTarget(host, { kind: 'text', text: write.text }, op.selector || (op.slotName === 'title' ? '.title' : '.value'));
        }
      }
      recordObservable(stepIndex, 'slot-write', op, { slotName: op.slotName });
      continue;
    }
  }

  return { recorder, root, hosts, manager, interactionState };
}

test('P0 dual simulation: 1500 deterministic seeded steps across L1/L2/L3, circuit pin, offscreen remount and dynamic config switches -> 100% trace & DOM match', () => {
  const ops = generateOperationPlan(1592594996, 1500);
  assert.equal(ops.length, 1500);
  assert.ok(ops.some((o) => o.kind === 'config-toggle'));
  assert.ok(ops.some((o) => o.kind === 'visibility'));
  assert.ok(ops.some((o) => o.kind === 'click'));

  const ref = runSimulationArm(ops, 'reference');
  const cand = runSimulationArm(ops, 'candidate');

  const cmp = compareP0Traces(ref.recorder.events, cand.recorder.events);
  assert.equal(cmp.totalReference, ops.length);
  assert.equal(cmp.matchedCount, ops.length);
  assert.equal(cmp.passRate, 1);
  assert.equal(cmp.mismatches.length, 0, JSON.stringify(cmp.mismatches.slice(0, 2).map((m) => ({ index: m.index, reason: m.reason })), null, 2));
  assert.equal(cmp.pass, true);

  // Final DOM mirror tree & visible text comparison as well
  assert.deepEqual(snapshotP0Tree(cand.root), snapshotP0Tree(ref.root));
  assert.deepEqual(collectVisibleTexts(cand.root).slice().sort(), collectVisibleTexts(ref.root).slice().sort());

  // Manager engagement & tier telemetry prove IR paths actually executed (not silently all-native).
  const stats = cand.manager.getStats();
  assert.ok(stats.irApplyCalls > 100, `IR apply calls should be substantial, got ${stats.irApplyCalls}`);
  assert.ok(stats.l1Writes > 20, `L1 writes should be non-zero, got ${stats.l1Writes}`);
  assert.ok(stats.nativeWrites > 100, `native/L3/bypass writes should also occur in this mixed trace, got ${stats.nativeWrites}`);
  assert.ok(stats.circuitOpened > 0, `injected L3 faults must have tripped the circuit breaker at least once, got ${stats.circuitOpened}`);
  assert.ok(stats.l3Fallbacks > 0, `L3 fallback events must be non-zero, got ${stats.l3Fallbacks}`);
});

test('Negative control A: wrong IR slot mapping (title text mapped into valueText slot) is caught immediately by compareP0Traces', () => {
  // Focused deterministic trace where title L1 text updates must succeed and alter .title only.
  const ops = [];
  for (let i = 0; i < 40; i += 1) {
    ops.push({
      kind: 'slot-write',
      componentKey: 'clashHud',
      target: 'hud-main',
      selector: '.title',
      slotName: 'title',
      write: { kind: 'text', slotName: 'title', selector: '.title', text: i % 2 === 0 ? 'Knight' : 'Elixir' },
    });
  }
  const ref = runSimulationArm(ops, 'reference');
  const good = runSimulationArm(ops, 'candidate');
  assert.equal(compareP0Traces(ref.recorder.events, good.recorder.events).pass, true);

  const bad = runSimulationArm(ops, 'candidate', {
    slotMapper: (write, ctx, defaultMapper) => {
      if (write.kind === 'text' && write.slotName === 'title') {
        // Wrong slot mapping: text destined for title is routed to valueText slot.
        return { slotName: 'valueText', slotType: 'text', value: write.text, text: write.text };
      }
      return defaultMapper(write, ctx);
    },
  });
  const cmp = compareP0Traces(ref.recorder.events, bad.recorder.events);
  assert.equal(cmp.pass, false);
  assert.ok(cmp.mismatches.length > 0);
  assert.equal(cmp.mismatches[0].index, 0, 'first wrong text write must be caught at index 0');
  assert.ok(cmp.passRate < 1);
  const first = cmp.mismatches[0];
  assert.ok(Number.isInteger(first.index) && first.index >= 0);
  assert.ok(typeof first.reason === 'string' && first.reason.length > 0);
});

test('Negative control B: dropping L3 native fallback write is caught immediately by compareP0Traces', () => {
  // Craft a focused deterministic sequence with innerHTML writes that force L3 native writes.
  const ops = [
    { kind: 'dom-write', componentKey: 'clashHud', target: 'hud-main', write: { kind: 'innerHTML', html: '<p>native-one</p>' } },
    { kind: 'dom-write', componentKey: 'clashHud', target: 'hud-main', write: { kind: 'class', className: 'panel focus' } },
    { kind: 'dom-write', componentKey: 'clashHud', target: 'hud-main', write: { kind: 'innerHTML', html: '<p>native-two</p>' } },
    { kind: 'dom-write', componentKey: 'boxHud', target: 'hud-score', write: { kind: 'innerHTML', html: '<p>native-three</p>' } },
  ];
  const ref = runSimulationArm(ops, 'reference');
  const good = runSimulationArm(ops, 'candidate');
  assert.equal(compareP0Traces(ref.recorder.events, good.recorder.events).pass, true);

  const dropped = runSimulationArm(ops, 'candidate', {
    dropNativeWrite: (host, write) => write.kind === 'innerHTML' && write.html === '<p>native-two</p>',
  });
  const cmp = compareP0Traces(ref.recorder.events, dropped.recorder.events);
  assert.equal(cmp.pass, false);
  assert.equal(cmp.mismatches[0].index, 2);
  assert.equal(cmp.mismatches.length >= 2, true);
});

test('compareP0Traces exact edge cases: empty traces, unequal lengths, field diffs, strictOrder true vs false, tolerant fields, ignored perf fields', () => {
  const empty = compareP0Traces([], []);
  assert.equal(empty.pass, true);
  assert.equal(empty.matchedCount, 0);
  assert.equal(empty.totalReference, 0);
  assert.equal(empty.passRate, 1);
  assert.deepEqual(empty.mismatches, []);

  const onlyMissing = compareP0Traces([{ event: 'click', id: 'a' }], []);
  assert.equal(onlyMissing.pass, false);
  assert.equal(onlyMissing.matchedCount, 0);
  assert.equal(onlyMissing.passRate, 0);
  assert.equal(onlyMissing.mismatches.length, 1);
  assert.equal(onlyMissing.mismatches[0].index, 0);
  assert.equal(onlyMissing.mismatches[0].actual, undefined);
  assert.match(onlyMissing.mismatches[0].reason, /missing-candidate-event/);

  const onlyExtra = compareP0Traces([], [{ event: 'click', id: 'a' }]);
  assert.equal(onlyExtra.pass, false);
  assert.equal(onlyExtra.mismatches.length, 1);
  assert.equal(onlyExtra.mismatches[0].index, 0);
  assert.equal(onlyExtra.mismatches[0].expected, null);
  assert.match(onlyExtra.mismatches[0].reason, /extra-candidate-event/);

  const fieldDiff = compareP0Traces(
    [{ event: 'text', text: 'hello' }, { event: 'click', target: 'btn' }],
    [{ event: 'text', text: 'world' }, { event: 'click', target: 'btn' }],
  );
  assert.equal(fieldDiff.pass, false);
  assert.equal(fieldDiff.matchedCount, 1);
  assert.equal(fieldDiff.totalReference, 2);
  assert.equal(fieldDiff.passRate, 0.5);
  assert.equal(fieldDiff.mismatches.length, 1);
  assert.equal(fieldDiff.mismatches[0].index, 0);
  assert.match(fieldDiff.mismatches[0].reason, /world|hello|value-mismatch/);
  assert.match(fieldDiff.mismatches[0].reason, /text/);

  // Order sensitivity: strictOrder defaults to true
  const refOrder = [{ event: 'click', id: 'a' }, { event: 'click', id: 'b' }];
  const candOrder = [{ event: 'click', id: 'b' }, { event: 'click', id: 'a' }];
  const strictCmp = compareP0Traces(refOrder, candOrder);
  assert.equal(strictCmp.pass, false);
  assert.equal(strictCmp.mismatches.length, 2);
  assert.equal(strictCmp.mismatches[0].index, 0);

  const looseCmp = compareP0Traces(refOrder, candOrder, { strictOrder: false });
  assert.equal(looseCmp.pass, true);
  assert.equal(looseCmp.passRate, 1);

  // Tolerant fields: non-behavioral metadata can be marked tolerant
  const refTol = [{ event: 'input', value: '7', autocompleteSource: 'native', timestamp: 120 }];
  const candTol = [{ event: 'input', value: '7', autocompleteSource: 'ir-bridge', timestamp: 999 }];
  assert.equal(compareP0Traces(refTol, candTol).pass, false, 'non-ignored behavioral/field differences are still caught');
  assert.equal(compareP0Traces(refTol, candTol, { tolerantFields: ['autocompleteSource'] }).pass, true, 'timestamps ignored by default and tolerant field respected');
  assert.equal(compareP0Traces(refTol, candTol, { tolerantFields: ['value'] }).pass, false, 'marking only value tolerant does not hide autocompleteSource diff');
  assert.equal(compareP0Traces(refTol, candTol, { ignoredFields: ['autocompleteSource'] }).pass, true, 'ignoredFields drops the field at normalization');

  // Recorder drops timing fields so cross-engine traces are deterministic
  const recA = createP0Recorder();
  recA.record('click', { target: 'btn', timestamp: 10, frameMs: 5.3 });
  recA.recordMount('card-1', { mode: 'ir', timestamp: 11 });
  recA.recordAssertion('hud-visible', true);
  recA.recordDomSnapshot('card-1', parseFragmentHtml('<div><span>HP 80</span></div>').children[0]);

  const recB = createP0Recorder();
  recB.record({ event: 'click', target: 'btn', frameMs: 99.1 });
  recB.recordMount('card-1', { mode: 'ir' });
  recB.recordAssertion('hud-visible', true);
  recB.recordDomSnapshot('card-1', parseFragmentHtml('<div><span>HP 80</span></div>').children[0]);

  assert.equal(recA.length, 4);
  const recCmp = compareP0Traces(recA.events, recB.events);
  assert.equal(recCmp.pass, true);
  assert.deepEqual(recA.componentStates(), { 'card-1': { mounted: true, visible: true, mode: 'ir' } });
  recA.clear();
  assert.equal(recA.length, 0);
});

test('runDualSimulation harness produces pass=true for matching arms and pass=false with exact diff for diverging arms', () => {
  const ops = generateOperationPlan(424242, 500);
  const sim = runDualSimulation({
    operations: ops,
    compareState: true,
    runReference: ({ operations }) => {
      const r = runSimulationArm(operations, 'reference');
      return {
        events: r.recorder.events,
        state: { dom: snapshotP0Tree(r.root), clicks: r.interactionState.totalClicks },
      };
    },
    runCandidate: ({ operations }) => {
      const r = runSimulationArm(operations, 'candidate');
      return {
        events: r.recorder.events,
        state: { dom: snapshotP0Tree(r.root), clicks: r.interactionState.totalClicks },
      };
    },
  });
  assert.equal(sim.pass, true, JSON.stringify(sim.traceComparison.mismatches.slice(0, 1)));
  assert.equal(sim.passRate, 1);
  assert.equal(sim.traceComparison.mismatches.length, 0);
  assert.equal(sim.stateComparison.pass, true);

  const recRef = createP0Recorder();
  const recCand = createP0Recorder();
  const dual = runDualSimulation({
    operations: [
      { type: 'set', value: 1 },
      { type: 'set', value: 2 },
      { type: 'click', id: 'ok' },
    ],
    referenceRecorder: recRef,
    candidateRecorder: recCand,
    runReference: ({ operations, emit }) => {
      let x = 0;
      for (const op of operations) {
        if (op.type === 'set') x = op.value;
        if (op.type === 'click') x += 100;
        emit('state', { x });
      }
      return { finalX: x };
    },
    runCandidate: ({ operations, emit }) => {
      let x = 0;
      for (const op of operations) {
        if (op.type === 'set') x = op.value;
        if (op.type === 'click') x += 100;
        emit('state', { x, timestamp: Math.random() * 1000 });
      }
      return { finalX: x };
    },
    compareState: true,
  });
  assert.equal(dual.pass, true);
  assert.equal(dual.passRate, 1);
  assert.equal(dual.traceComparison.mismatches.length, 0);

  const recRef2 = createP0Recorder();
  const recCand2 = createP0Recorder();
  const dualFail = runDualSimulation({
    operations: [1, 2, 3],
    referenceRecorder: recRef2,
    candidateRecorder: recCand2,
    runReference: ({ operations, emit }) => { for (const n of operations) emit('step', { n }); return { n: 6 }; },
    runCandidate: ({ operations, emit }) => {
      for (const n of operations) emit('step', { n: n === 3 ? 99 : n });
      return { n: 105 };
    },
    compareState: true,
  });
  assert.equal(dualFail.pass, false);
  assert.equal(dualFail.stateComparison.pass, false);
  assert.equal(dualFail.traceComparison.pass, false);
  assert.equal(dualFail.traceComparison.mismatches[0].index, 2);
});
