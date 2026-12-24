import assert from 'node:assert/strict';
import { parseHtml } from '../../src/reconcile/skeleton.mjs';
import { createDomAdapter } from '../../src/fragment-pipeline/dom-adapter.mjs';

export function createTestDom() {
  return createDomAdapter();
}

export function normalizeVNode(n) {
  if (n.type === 'text') return { type: 'text', text: n.text };
  return {
    type: 'element',
    tag: n.tag,
    attrs: n.attrs || {},
    classes: n.classes || [],
    style: n.style || {},
    children: (n.children || []).map(normalizeVNode),
  };
}

export function referenceTreeOf(html) {
  return {
    type: 'root',
    tag: '#root',
    children: parseHtml(html).children.map(normalizeVNode),
  };
}

export function assertDomMatchesHtml(adapter, rootNode, html, message) {
  assert.deepEqual(adapter.snapshot(rootNode), referenceTreeOf(html), message || `DOM mismatch for ${html.slice(0, 80)}`);
}

// Locate a node by extractFragmentSkeleton `path` syntax (`${parentPath}/${tag}[${childIndex}]`,
// where childIndex is the 0-based index in parent.children). Root of path is host rootNode.
export function nodeByPath(rootNode, path) {
  if (!rootNode || typeof path !== 'string') return null;
  const segs = path.split('/').filter(Boolean);
  let cur = rootNode;
  for (const seg of segs) {
    const m = seg.match(/^(.+)\[(\d+)\]$/);
    if (!m) return null;
    const idx = Number(m[2]);
    const kids = cur._children || [];
    cur = kids[idx] || null;
    if (!cur) return null;
  }
  return cur;
}
