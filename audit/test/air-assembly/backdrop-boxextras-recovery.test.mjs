// M1002: `backdrop-filter` chains lost by the resolver side-table read must
// surface through the assembly `deps.boxExtrasOf` bridge (mirroring the M915
// clip-path recovery), while `none` / invalid values stay `[]`.
//
// Mutation teeth: dropping the recovery adapter in `deps.boxExtrasOf` turns
// the missing-entry, stale-inherit, and dirty-inline tests red (the resolver
// alone returns null/`[]` there); widening recovery to invalid values turns
// the invalid-stays-empty tests red.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import {
  createBackdropCapableGL2,
  createFakePlatform,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function build(options = {}) {
  const gl = options.gl || createBackdropCapableGL2();
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 800, height: 600, dpr: 1 },
  });
  const pass = createBackdropBlurPass({ gl });
  const compositeCtxs = [];
  const originalComposite = pass.composite;
  pass.composite = function spyComposite(ctx) {
    compositeCtxs.push(ctx);
    return originalComposite.call(pass, ctx);
  };
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    viewport: options.pinnedViewport,
    composite: pass,
  });
  return { gl, handle, compositeCtxs };
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function patchedDrawPlan(input, packed, ctx) {
    plans.push(input);
    return original.call(handle.renderer, input, packed, ctx);
  };
  return plans;
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function backdropCounts(plans, compositeCtxs) {
  const plan = plans[0];
  return {
    planBlurs: plan && Array.isArray(plan.backdropBlurs) ? plan.backdropBlurs.length : -1,
    compositeBlurs: (compositeCtxs[0] && compositeCtxs[0].plan
      ? compositeCtxs[0].plan.items.filter((item) => item.kind === RENDER_KIND.BACKDROP_BLUR)
      : []).length,
    background: plan ? plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background') : null,
  };
}

test('M1002 stylesheet backdrop-filter blur(5px) surfaces one BACKDROP_BLUR item', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px"></section>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); background: #102030; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const { planBlurs, compositeBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1);
    assert.equal(compositeBlurs, 1);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 5 }]);
    const el = handle.doc.querySelector('.screen');
    assert.deepEqual(handle.styleResolver.getBoxExtras(el).backdropFilter, [{ type: 'blur', value: 5 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 multiple filter functions keep order and blur sums for the composite item', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div class="glass" style="width:60px;height:40px"></div>',
    cssTexts: ['.glass { backdrop-filter: blur(2px) brightness(1.2) blur(3px); background: #223344; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const { background } = backdropCounts(plans, compositeCtxs);
    assert.deepEqual(background.backdropFilter, [
      { type: 'blur', value: 2 },
      { type: 'brightness', value: 1.2 },
      { type: 'blur', value: 3 },
    ]);
    const blurItem = compositeCtxs[0].plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'BACKDROP_BLUR item emitted');
    // backdropBlurFromFilterChain combines radii quadrature-style (sqrt of
    // summed squares), matching the existing assembly-box-extras contract.
    assert.ok(Math.abs(blurItem.blur - Math.sqrt(2 * 2 + 3 * 3)) < 1e-9, `blur radii combine, got ${blurItem.blur}`);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 none and invalid backdrop-filter values stay empty with no BACKDROP_BLUR item', async () => {
  for (const [label, css] of [
    ['none', '.s { backdrop-filter: none; }'],
    ['negative blur', '.s { backdrop-filter: blur(-5px); }'],
    ['unknown function', '.s { backdrop-filter: blur(2px) bogus(1); }'],
    ['unitless nonzero', '.s { backdrop-filter: blur(5); }'],
    ['percent length', '.s { backdrop-filter: blur(5%); }'],
  ]) {
    const { handle, compositeCtxs } = build({
      html: '<div class="s" style="width:60px;height:40px;background:#223344"></div>',
      cssTexts: [css],
    });
    try {
      assert.equal((await handle.ready).ok, true, label);
      const plans = capturePlans(handle);
      assert.equal(handle.renderFrame(10).rendered, true, label);
      const { planBlurs, compositeBlurs } = backdropCounts(plans, compositeCtxs);
      assert.equal(planBlurs, 0, `${label}: no backdropBlurs`);
      assert.equal(compositeBlurs, 0, `${label}: no BACKDROP_BLUR items`);
      const el = handle.doc.querySelector('.s');
      const extras = handle.styleResolver.getBoxExtras(el);
      assert.ok(extras === null || (Array.isArray(extras.backdropFilter) && extras.backdropFilter.length === 0),
        `${label}: resolver extras stay empty`);
    } finally {
      closeHandle(handle);
    }
  }
});

test('M1002 pruned side entry recovers stylesheet blur via current-viewport refresh', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div id="host"><section class="screen" style="width:60px;height:40px;background:#102030"></section><div class="sib" style="width:10px;height:10px;background:#00ff00"></div></div>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);

    // Simulate an upstream subtree-only resolve pruning the .screen entry
    // (and dropping the resolver extras record with it), then a frame whose
    // style pass only touches the sibling: the plan must still surface the
    // stylesheet chain instead of reading a missing side entry as none.
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    const sib = handle.doc.querySelector('.sib');
    resolver.resolveTree(sib, { viewport: { width: 800, height: 600 } });
    assert.equal(resolver._lookupSideEntry(el), null, 'screen entry pruned');
    assert.equal(resolver.getBoxExtras(el), null, 'direct resolver read loses the chain');
    handle.runtime.handleDirty([{ node: sib, mask: DIRTY.STYLE }]);
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    const { planBlurs, compositeBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'recovered blur reaches the plan');
    assert.equal(compositeBlurs, 1);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 5 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 deleted cache entry recovers stylesheet blur on a sibling-only dirty frame', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div id="host"><section class="screen" style="width:60px;height:40px;background:#102030"></section><div class="sib" style="width:10px;height:10px;background:#00ff00"></div></div>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    assert.ok(resolver._cache && typeof resolver._cache.delete === 'function');
    resolver._cache.delete(el);
    assert.equal(resolver._lookupSideEntry(el), null);
    handle.runtime.handleDirty([{ node: handle.doc.querySelector('.sib'), mask: DIRTY.STYLE }]);
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 backdrop-filter inherit follows a parent inline change', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div class="wrap"><section class="screen" style="width:60px;height:40px;background:#102030"></section></div>',
    cssTexts: ['.wrap { backdrop-filter: none; } .screen { backdrop-filter: inherit; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 0, 'inherited none emits no blur');

    const wrap = handle.doc.querySelector('.wrap');
    wrap.style.backdropFilter = 'blur(9px)';
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    const { planBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'inherit picks up the parent inline blur');
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 9 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 inline backdrop-filter change on the element itself wins after STYLE dirty', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px;background:#102030"></section>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.deepEqual(backdropCounts(plans, compositeCtxs).background.backdropFilter, [{ type: 'blur', value: 5 }]);

    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(9px)';
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    assert.deepEqual(backdropCounts(plans, compositeCtxs).background.backdropFilter, [{ type: 'blur', value: 9 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 clip-path recovery and backdrop recovery compose on one element', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div class="glass" style="width:60px;height:40px;background:#102030;clip-path:polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)"></div>',
    cssTexts: ['.glass { backdrop-filter: blur(4px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const { background } = backdropCounts(plans, compositeCtxs);
    assert.ok(background, 'background item emitted');
    assert.equal(background.clipPath.type, 'polygon');
    assert.equal(background.clipPath.points.length, 4);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 4 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 plain element without backdrop-filter keeps legacy item shape', async () => {
  const { handle } = build({
    html: '<div class="plain" style="width:40px;height:20px;background:#ff0000"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const item = plans[0].items.find((entry) => entry.kind === RENDER_KIND.BOX);
    assert.ok(item);
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'backdropFilter'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'backdropBlur'), false);
    assert.equal(plans[0].items.some((entry) => entry.kind === RENDER_KIND.BACKDROP_BLUR), false);
  } finally {
    closeHandle(handle);
  }
});
