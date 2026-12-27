/**
 * Canvas2D present ordering helper for air-web-boot (M558).
 *
 * The AIR1 render plan paints the page in DOM paint order: root (`html` / `body`) background
 * layers first, then descendant content. In a real page the game `<canvas>` child paints
 * after the root element backgrounds and before the remaining DOM UI. The canvas2d presenter
 * draws the game canvas texture as a separate full-viewport quad, so presenting it before the
 * whole UI plan paints the opaque `body` background over the game texture (hiding the game).
 *
 * This module splits a runtime draw view at the root-element prefix so the boot layer can
 * draw: (1) root `html`/`body` items -> (2) present the game texture -> (3) remaining UI
 * items. It is pure data slicing over the renderer draw input contract (`plan.items`,
 * `plan.instances` Float32Array of `INSTANCE_STRIDE_FLOATS` per item, `plan.count`).
 */

import { INSTANCE_STRIDE_FLOATS } from '../air-contracts/instance-layout.mjs';

export { INSTANCE_STRIDE_FLOATS };

function nodeIdOf(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

/**
 * Collect the assembly document's root element node ids (`documentElement` and `body`) that
 * render-plan items reference through `nodeId`.
 */
export function collectRootNodeIds(doc) {
  const ids = new Set();
  if (!doc || typeof doc !== 'object') return ids;
  for (const node of [doc.documentElement, doc.body]) {
    const id = nodeIdOf(node);
    if (id >= 0) ids.add(id);
  }
  return ids;
}

/**
 * Count the leading render-plan items emitted for root elements (`html` / `body`). Root
 * backgrounds always paint first in `buildRenderPlan`; the first item belonging to another
 * node (or a text node child) ends the prefix.
 */
export function rootBackgroundPrefixCount(items, rootIds) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  if (!rootIds || typeof rootIds.has !== 'function' || rootIds.size === 0) return 0;
  let count = 0;
  while (count < items.length) {
    const item = items[count];
    if (!item || typeof item !== 'object' || !rootIds.has(item.nodeId)) break;
    count += 1;
  }
  return count;
}

/**
 * Inspect a renderer drawPlan input and report how it can be split around the present step.
 * Returns null when no split applies (no root prefix items, full-prefix plan, or a draw input
 * that does not carry parallel `items` + packed `instances` arrays).
 */
export function planPresentSplit(planArg, rootIds) {
  if (!planArg || typeof planArg !== 'object') return null;
  const items = Array.isArray(planArg.items) ? planArg.items : null;
  if (!items || items.length === 0) return null;
  const total = items.length;
  const prefix = rootBackgroundPrefixCount(items, rootIds);
  if (prefix <= 0 || prefix >= total) return null;
  const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
  if (!instances || instances.length < total * INSTANCE_STRIDE_FLOATS) return null;
  const declaredCount = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
  if (declaredCount !== undefined && declaredCount !== total) return null;
  return { prefix, total };
}

/**
 * Build a sliced renderer draw view for `items[start..end)` reusing the same packed buffer,
 * texture bindings and gradient table. Returns `{ plan, packed }` for the original
 * `renderer.drawPlan(plan, packed, ctx)` call shape.
 */
export function sliceDrawPlanView(planArg, packedArg, start, end) {
  const items = planArg.items.slice(start, end);
  const count = items.length;
  const stride = INSTANCE_STRIDE_FLOATS;
  const instances = planArg.instances.subarray(start * stride, end * stride);
  const packedSource = packedArg && typeof packedArg === 'object' ? packedArg : null;
  const packedBuffer = packedSource && ArrayBuffer.isView(packedSource.buffer)
    && packedSource.buffer.length >= end * stride
    ? (start === 0 && end * stride === packedSource.buffer.length
      ? packedSource.buffer
      : packedSource.buffer.subarray(start * stride, end * stride))
    : instances;
  const packed = packedSource
    ? {
      ...packedSource,
      buffer: packedBuffer,
      instanceCount: count,
      strideFloats: stride,
      floatLength: count * stride,
      byteLength: count * stride * 4,
    }
    : packedSource;
  const plan = {
    ...planArg,
    items,
    itemCount: count,
    instances,
    count,
    instanceCount: count,
    packed: packedSource ? packed : planArg.packed,
  };
  return { plan, packed };
}
