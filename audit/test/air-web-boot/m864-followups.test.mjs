// M864: follow-ups after the M840 veil sweep + drain honesty counters.
//
// 1. Clip-aware veil sweep (present-split.mjs): M840's fullViewportVeilCount
//    compared only the item rect against the viewport. The air-runtime
//    packer stamps every item with an aClipRect (packed offset 32..35,
//    [0,0,-1,0] = unclipped, air-render batch.mjs). A full-viewport rect
//    whose packed clip is strictly smaller is scissored to that sub-rect by
//    the renderer (_applyBatchScissor), so sweeping it below the present/
//    drain insert would paint only the clipped part under the game pass and
//    let the stage show through the remainder. The sweep now requires the
//    effective clip (packed first, then the item.clipRect hint) to cover the
//    viewport too; unclipped hints ([0,0,-1,0] / w<0) and viewport-covering
//    clips keep sweeping.
//
// 2. Renderer clip-stat bookmark reset across the insert (boot.mjs
//    resetRendererFrameCaches): air-render's _trackInstanceClips threads the
//    last drawn instance's aClipRect into _lastClip/_hasLastClip for the
//    clipChanges stat, reset only at _startFrame. The boot's split present
//    runs the game pass (canvas2d texture present / webgl2-3d drain) between
//    the prefix and suffix drawPlans and resets the renderer's frame caches
//    there; without also clearing the clip bookmark, the suffix's first
//    instance compares against the prefix tail and inflates clipChanges
//    relative to the unsplit plan. The reset now re-baselines the bookmark
//    exactly as _resetFrameState does ([0,0,-1,0] + _hasLastClip=false), so
//    split and unsplit frames report identical clipChanges. The sibling
//    _scissorOn reset already existed (M558 isolation); this closes the
//    remaining clip lane.
//    Mutation note: deleting the _hasLastClip/_lastClip reset lines turns
//    the clipChanges equality test below red (split reports the extra
//    prefix->suffix transition the unsplit plan never sees).
//
// The M810/M840 split point itself (root prefix -> insert -> suffix), the
// M840 veil rule (opaque/zero-alpha sweeps, translucent veil stops), and
// the drain honesty counters are unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  collectRootNodeIds,
  fullViewportVeilCount,
  planPresentSplit,
} from '../../src/air-web-boot/present-split.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
} from './helpers.mjs';

const VP = [0, 0, 1000, 900];
const NO_CLIP = [0, 0, -1, 0];

// spec entries: {nodeId, role, label, rect, _a (instance alpha), _clip (packed
// aClipRect override), clipRect (item hint), color}. Default packed clip is
// the unclipped sentinel, mirroring the air-runtime packer.
function planWith(spec) {
  const instances = new Float32Array(spec.length * INSTANCE_STRIDE_FLOATS);
  spec.forEach((item, i) => {
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = typeof item._a === 'number' ? item._a : 1;
    const clip = item._clip || NO_CLIP;
    for (let k = 0; k < 4; k += 1) instances[i * INSTANCE_STRIDE_FLOATS + 32 + k] = clip[k];
  });
  const items = spec.map(({ _a, _clip, ...rest }) => rest);
  return { items, instances };
}

test('m864 veil sweep: a sub-viewport packed clip stops the sweep even at alpha 0/1', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const rootIds = collectRootNodeIds(doc);
  const bodyId = [...rootIds][1];

  // Opaque propagated background, full-viewport rect, but the packed clip
  // scissors it to the left half: it is NOT a full-viewport paint and must
  // stay above the insert (the drain lands before it, legacy M840 rule for
  // non-fullscreen items).
  const clipped = planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, _a: 1 },
    { nodeId: 2816, kind: 1, role: 'background', label: 'propagated', rect: VP, _a: 1, _clip: [0, 0, 500, 900] },
    { nodeId: 3032, kind: 3, role: 'gradient', label: 'grad0', rect: VP, _a: 0 },
    { nodeId: 3801, kind: 2, role: 'gradient', label: 'veil', rect: VP, _a: 0.85 },
  ]);
  assert.equal(fullViewportVeilCount(clipped.items, rootIds, clipped.instances), 0, 'clipped opaque paint is never swept below the insert');
  assert.deepEqual(
    planPresentSplit({ ...clipped, count: clipped.items.length, itemCount: clipped.items.length }, rootIds),
    { prefix: 1, total: 4 },
    'split falls back to the legacy root prefix',
  );

  // Same shape with an item-level clipRect hint: the packed clip defaults to
  // unclipped, so the hint alone must stop the sweep.
  const hinted = planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, _a: 1 },
    { nodeId: 2816, kind: 1, role: 'background', label: 'propagated', rect: VP, _a: 1, clipRect: [0, 0, 500, 900] },
    { nodeId: 3801, kind: 2, role: 'gradient', label: 'veil', rect: VP, _a: 0.85 },
  ]);
  assert.equal(fullViewportVeilCount(hinted.items, rootIds, hinted.instances), 0, 'item.clipRect sub-rect stops the sweep');
});

test('m864 veil sweep: unclipped and viewport-covering clips keep the M840 sweep', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const rootIds = collectRootNodeIds(doc);
  const bodyId = [...rootIds][1];

  // The live M840 shape with explicit packed clips: unclipped paints sweep,
  // a viewport-covering clip sweeps, the translucent veil still stops it.
  const live = planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, _a: 1, _clip: NO_CLIP },
    { nodeId: 2816, kind: 1, role: 'background', label: 'propagated', rect: VP, _a: 1, _clip: [0, 0, 1000, 900] },
    { nodeId: 3032, kind: 3, role: 'gradient', label: 'grad0', rect: VP, _a: 0, _clip: NO_CLIP },
    { nodeId: 3080, kind: 3, role: 'gradient', label: 'grad1', rect: VP, _a: 0, clipRect: NO_CLIP },
    { nodeId: 3801, kind: 2, role: 'gradient', label: 'veil', rect: VP, _a: 0.85 },
  ]);
  assert.equal(fullViewportVeilCount(live.items, rootIds, live.instances), 3, 'unclipped + viewport-covering clips sweep exactly as M840');
  assert.deepEqual(
    planPresentSplit({ ...live, count: live.items.length, itemCount: live.items.length }, rootIds),
    { prefix: 4, total: 5 },
  );

  // A clip offset from the viewport origin (even viewport-sized) is not a
  // full-viewport paint: it covers a shifted window, so it stays above.
  const shifted = planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, _a: 1 },
    { nodeId: 2816, kind: 1, role: 'background', label: 'propagated', rect: VP, _a: 1, _clip: [10, 0, 1000, 900] },
    { nodeId: 3801, kind: 2, role: 'gradient', label: 'veil', rect: VP, _a: 0.85 },
  ]);
  assert.equal(fullViewportVeilCount(shifted.items, rootIds, shifted.instances), 0, 'origin-shifted clip is not a full-viewport paint');
});

// --- renderer clip bookmark across the boot split insert -------------------

const CLIP_A = [0, 0, 100, 100];

test('m864 boot split drain resets the renderer clip bookmark between prefix and suffix', async () => {
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  let bootRenderer = null;
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.document.getElementById('gl').getContext('webgl2');
    },
  });

  // Minimal assembly whose renderer IS the real air-render renderer, so the
  // boot's resetRendererFrameCaches acts on the genuine _trackInstanceClips
  // bookmark. drawPlan carries [root, ui, tail]; the webgl2-3d split insert
  // (game drain) lands after the root prefix.
  async function createAssembly(assemblyOptions) {
    const doc = buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : '');
    const renderer = createWebGL2Renderer({ gl, width: 640, height: 360, dpr: 1 });
    bootRenderer = renderer;
    const rootIds = [...collectRootNodeIds(doc)];
    const handle = {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 800, h: 600 }],
              [doc.body, { x: 0, y: 0, w: 800, h: 600 }],
            ]),
            source: 'm864',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        const clips = [NO_CLIP, CLIP_A, NO_CLIP];
        const items = [
          { nodeId: rootIds[1], label: 'root-bg', role: 'background', clipRect: NO_CLIP },
          { nodeId: 900, label: 'ui', clipRect: CLIP_A },
          { nodeId: 901, label: 'tail', clipRect: NO_CLIP },
        ];
        const entries = new Float32Array(items.length * INSTANCE_STRIDE_FLOATS);
        items.forEach((item, i) => {
          entries[i * INSTANCE_STRIDE_FLOATS + 0] = 0;   // aPosSize.x
          entries[i * INSTANCE_STRIDE_FLOATS + 1] = 0;   // aPosSize.y
          entries[i * INSTANCE_STRIDE_FLOATS + 2] = 640; // aPosSize.w
          entries[i * INSTANCE_STRIDE_FLOATS + 3] = 360; // aPosSize.h
          entries[i * INSTANCE_STRIDE_FLOATS + 16] = 0;  // aColor.r
          entries[i * INSTANCE_STRIDE_FLOATS + 17] = 0;  // aColor.g
          entries[i * INSTANCE_STRIDE_FLOATS + 18] = 0;  // aColor.b
          entries[i * INSTANCE_STRIDE_FLOATS + 19] = 1;  // aColor.a
          entries[i * INSTANCE_STRIDE_FLOATS + 20] = 1;  // aParams.x = RENDER_KIND.BOX
          for (let k = 0; k < 4; k += 1) entries[i * INSTANCE_STRIDE_FLOATS + 32 + k] = clips[i][k];
        });
        const plan = { items, instances: entries, count: 3, itemCount: 3 };
        const packed = { buffer: entries, instanceCount: 3, strideFloats: INSTANCE_STRIDE_FLOATS };
        renderer.beginFrame({ timestamp: ts });
        renderer.drawPlan(plan, packed, { timestamp: ts, viewport: { width: 640, height: 360, dpr: 1 } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 3, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    return handle;
  }

  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>',
      mode: 'webgl2-3d',
      notifyResizeOnInit: false,
      evaluator: evaluator.evaluate,
      deps: { createAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2-3d');
    assert.ok(bootRenderer, 'real renderer captured');

    const result = boot.render(16);
    assert.equal(result.rendered, true);
    // Unsplit transitions: unclipped -> clipA -> unclipped == 2. The boot's
    // split insert re-baselines the clip bookmark, so the suffix's first
    // instance re-seeds instead of comparing against the prefix tail; the
    // split frame therefore reports the same 2 (a stale bookmark would add
    // a spurious prefix->suffix-inferred transition and report 3).
    assert.equal(
      bootRenderer.lastFrame.clipChanges, 2,
      'split clipChanges match the unsplit plan (bookmark re-baselined at the insert)',
    );
  } finally {
    boot.dispose();
  }
});
