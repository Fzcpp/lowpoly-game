/**
 * M698 air-input focus-visible modality for programmatic focus (M687 G1):
 * document-level modality latch updated by any bridge input channel; external
 * node.focus() synthesizes :focus-visible per the latch (keyboard initial /
 * text-like controls true, pointer modality false for buttons), synced on
 * reconcile; drift off the active element clears the ring.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirInputBridge } from '../../src/air-input/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

function scene(html) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  return d;
}

function rect(x, y, w, h) { return { x, y, width: w, height: h }; }
function pseudos(el) { return el && el._pseudo ? [...el._pseudo].sort() : []; }
function key(b, k, t, extra = {}) { return b.handleInput({ type: 'keydown', key: k, timeStamp: t, ...extra }); }
function move(b, x, y, t) {
  return b.handleInput({ type: 'pointermove', x, y, pointerId: 1, pointerType: 'mouse', timeStamp: t });
}

// --- K1: external focus() under the initial keyboard latch shows the ring ---

test('M698 K1: programmatic focus() on a button shows :focus-visible under keyboard latch', () => {
  const d = scene('<button id="b">b</button>');
  const b = d.getElementById('b');
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => (n === b ? rect(0, 0, 100, 40) : null),
  });
  // Bridge Tab-focuses b first (observer attached), then external drift away+back.
  key(bridge, 'Tab', 1000);
  assert.equal(d.activeElement, b);
  assert.ok(pseudos(b).includes('focus-visible'), 'Tab ring');
  b.blur();
  assert.equal(d.activeElement, d.body);
  b.focus();
  assert.equal(d.activeElement, b);
  assert.ok(pseudos(b).includes('focus-visible'), 'programmatic focus synthesizes the ring (M698)');
  assert.ok(pseudos(b).includes('focus-within'));
  bridge.dispose();
});

// --- K2: pointer latch hides the ring for external focus on a button ---

test('M698 K2: after pointer activity, programmatic focus() on a button shows no ring; drift clears the old one', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  key(bridge, 'Tab', 1000);
  assert.ok(pseudos(b1).includes('focus-visible'), 'keyboard ring on b1');
  // Pointer move flips the latch to pointer modality.
  move(bridge, 10, 60, 2000);
  b2.focus();
  assert.equal(d.activeElement, b2);
  assert.ok(pseudos(b2).includes('focus-visible') === false, 'pointer latch: no ring for external focus');
  assert.equal(pseudos(b1).includes('focus-visible'), false, 'drift cleared the stale ring');
  bridge.dispose();
});

// --- K3: text-like controls keep the ring under pointer latch ---

test('M698 K3: programmatic focus() on a text input shows the ring even under pointer latch', () => {
  const d = scene('<button id="b">b</button><input id="t" type="text">');
  const b = d.getElementById('b');
  const t = d.getElementById('t');
  const layout = new Map([[b, rect(0, 0, 100, 40)], [t, rect(0, 50, 100, 30)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  key(bridge, 'Tab', 1000);
  move(bridge, 10, 60, 2000); // pointer latch
  t.focus();
  assert.equal(d.activeElement, t);
  assert.ok(pseudos(t).includes('focus-visible'), 'text input ring under pointer modality');
  assert.equal(pseudos(b).includes('focus-visible'), false);
  bridge.dispose();
});

// --- K4: keydown after pointer activity restores keyboard latch for external focus ---

test('M698 K4: keydown flips the latch back; external focus regains the ring', () => {
  const d = scene('<button id="b1">1</button><button id="b2">2</button>');
  const b1 = d.getElementById('b1');
  const b2 = d.getElementById('b2');
  const layout = new Map([[b1, rect(0, 0, 100, 40)], [b2, rect(0, 50, 100, 40)]]);
  const bridge = createAirInputBridge({ doc: d, getLayoutOf: (n) => layout.get(n) || null });
  key(bridge, 'Tab', 1000);
  move(bridge, 10, 60, 2000); // pointer latch
  b2.focus();
  assert.equal(pseudos(b2).includes('focus-visible'), false);
  key(bridge, 'a', 3000); // keyboard latch restored (keydown handler also promotes)
  assert.ok(pseudos(b2).includes('focus-visible'), 'keydown promoted the ring on the externally focused button');
  bridge.dispose();
});

// --- K5: external blur clears the synthesized ring; matches(:focus-visible) agrees ---

test('M698 K5: external blur clears synthesized ring and :focus-visible matching follows', () => {
  const d = scene('<button id="b">b</button>');
  const b = d.getElementById('b');
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => (n === b ? rect(0, 0, 100, 40) : null),
  });
  key(bridge, 'Tab', 1000);
  b.blur();
  b.focus();
  assert.ok(pseudos(b).includes('focus-visible'));
  assert.equal(b.matches(':focus-visible'), true);
  b.blur();
  // reconcile on next input drains the observer state
  move(bridge, 500, 500, 2000);
  assert.equal(pseudos(b).includes('focus-visible'), false, 'ring cleared after blur');
  assert.equal(b.matches(':focus-visible'), false);
  bridge.dispose();
});

// --- K6: dispose clears externally synthesized rings too ---

test('M698 K6: dispose clears rings synthesized for external focus', () => {
  const d = scene('<button id="b">b</button>');
  const b = d.getElementById('b');
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => (n === b ? rect(0, 0, 100, 40) : null),
  });
  key(bridge, 'Tab', 1000);
  b.blur();
  b.focus();
  assert.ok(pseudos(b).includes('focus-visible'));
  bridge.dispose();
  assert.equal(pseudos(b).includes('focus-visible'), false, 'dispose cleared the ring');
});
