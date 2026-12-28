/**
 * M1302: DOM event dispatch semantics on a root > parent > child tree —
 * exact capture/target/bubble order, event.target vs event.currentTarget,
 * stopPropagation vs stopImmediatePropagation, non-bubbling events still
 * running the capture phase, cancelable-gated preventDefault, and stop-flag
 * reset so the same event object can be dispatched again.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createVirtualDocument, VEvent,
  EVENT_PHASE_CAPTURING, EVENT_PHASE_AT_TARGET, EVENT_PHASE_BUBBLING, EVENT_PHASE_NONE,
} from '../../src/air-vnode/index.mjs';

function makeTree() {
  const d = createVirtualDocument();
  const root = d.createElement('div');
  const parent = d.createElement('div');
  const child = d.createElement('button');
  root.appendChild(parent);
  parent.appendChild(child);
  d.body.appendChild(root);
  return { d, root, parent, child };
}

test('M1302 bubbling cancelable event: exact capture/target/bubble order and target vs currentTarget', () => {
  const { root, parent, child } = makeTree();
  const log = [];
  const attach = (node, label, options) => {
    node.addEventListener('click', function record(e) {
      log.push({
        label,
        targetOk: e.target === child,
        currentTargetOk: e.currentTarget === node,
        thisOk: this === node,
        phase: e.eventPhase,
      });
    }, options);
  };
  attach(root, 'root-capture', true);
  attach(parent, 'parent-capture', { capture: true });
  attach(child, 'target-1');
  attach(child, 'target-2');
  attach(parent, 'parent-bubble');
  attach(root, 'root-bubble');

  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(child.dispatchEvent(ev), true);
  assert.deepEqual(log.map((r) => r.label), [
    'root-capture', 'parent-capture', 'target-1', 'target-2', 'parent-bubble', 'root-bubble',
  ]);
  assert.ok(log.every((r) => r.targetOk), 'event.target stays the original child for every listener');
  assert.ok(log.every((r) => r.currentTargetOk), 'event.currentTarget is the node owning the listener');
  assert.ok(log.every((r) => r.thisOk), 'function listener this === currentTarget');
  assert.deepEqual(log.map((r) => r.phase), [
    EVENT_PHASE_CAPTURING, EVENT_PHASE_CAPTURING,
    EVENT_PHASE_AT_TARGET, EVENT_PHASE_AT_TARGET,
    EVENT_PHASE_BUBBLING, EVENT_PHASE_BUBBLING,
  ]);
  assert.equal(ev.target, child);
  assert.equal(ev.currentTarget, null);
  assert.equal(ev.eventPhase, EVENT_PHASE_NONE);
});

test('M1302 stopPropagation in target-1 still runs target-2 but blocks parent/root bubble listeners', () => {
  const { root, parent, child } = makeTree();
  const log = [];
  root.addEventListener('click', () => log.push('root-capture'), true);
  parent.addEventListener('click', () => log.push('parent-capture'), true);
  child.addEventListener('click', (e) => { log.push('target-1'); e.stopPropagation(); });
  child.addEventListener('click', (e) => {
    log.push('target-2');
    assert.equal(e.eventPhase, EVENT_PHASE_AT_TARGET);
    assert.equal(e.currentTarget, child);
    assert.equal(e.target, child);
  });
  parent.addEventListener('click', () => log.push('parent-bubble'));
  root.addEventListener('click', () => log.push('root-bubble'));

  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(child.dispatchEvent(ev), true);
  assert.deepEqual(log, ['root-capture', 'parent-capture', 'target-1', 'target-2']);
});

test('M1302 stopImmediatePropagation in target-1 skips target-2 and all bubble ancestors', () => {
  const { root, parent, child } = makeTree();
  const log = [];
  root.addEventListener('click', () => log.push('root-capture'), true);
  parent.addEventListener('click', () => log.push('parent-capture'), true);
  child.addEventListener('click', (e) => { log.push('target-1'); e.stopImmediatePropagation(); });
  child.addEventListener('click', () => log.push('target-2'));
  parent.addEventListener('click', () => log.push('parent-bubble'));
  root.addEventListener('click', () => log.push('root-bubble'));

  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(child.dispatchEvent(ev), true);
  assert.deepEqual(log, ['root-capture', 'parent-capture', 'target-1']);
});

test('M1302 non-bubbling event still runs capture ancestors and target, skips bubble listeners', () => {
  const { root, parent, child } = makeTree();
  const log = [];
  root.addEventListener('focus', () => log.push('root-capture'), true);
  parent.addEventListener('focus', () => log.push('parent-capture'), true);
  child.addEventListener('focus', (e) => {
    log.push('target-1');
    assert.equal(e.bubbles, false);
    assert.equal(e.eventPhase, EVENT_PHASE_AT_TARGET);
  });
  child.addEventListener('focus', () => log.push('target-2'));
  parent.addEventListener('focus', () => log.push('parent-bubble'));
  child.addEventListener('focus', () => log.push('target-bubble-channel'));
  root.addEventListener('focus', () => log.push('root-bubble'));

  const ev = new VEvent('focus', { bubbles: false, cancelable: true });
  assert.equal(child.dispatchEvent(ev), true);
  assert.deepEqual(log, ['root-capture', 'parent-capture', 'target-1', 'target-2', 'target-bubble-channel']);
  assert.ok(!log.includes('parent-bubble'), 'non-bubbling event never reaches ancestor bubble listeners');
  assert.ok(!log.includes('root-bubble'), 'non-bubbling event never reaches root bubble listeners');
  assert.equal(ev.target, child);
});

test('M1302 preventDefault sets defaultPrevented only when the event is cancelable', () => {
  const { parent, child } = makeTree();
  const observed = [];
  child.addEventListener('click', (e) => {
    e.preventDefault();
    observed.push(['target', e.cancelable, e.defaultPrevented]);
  });
  parent.addEventListener('click', (e) => observed.push(['parent-bubble', e.cancelable, e.defaultPrevented]));

  const cancelable = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(child.dispatchEvent(cancelable), false);
  assert.equal(cancelable.defaultPrevented, true);
  assert.deepEqual(observed, [
    ['target', true, true],
    ['parent-bubble', true, true],
  ]);

  observed.length = 0;
  const notCancelable = new VEvent('click', { bubbles: true, cancelable: false });
  assert.equal(child.dispatchEvent(notCancelable), true);
  assert.equal(notCancelable.defaultPrevented, false);
  assert.deepEqual(observed, [
    ['target', false, false],
    ['parent-bubble', false, false],
  ]);

  const untouched = new VEvent('click', { bubbles: true, cancelable: true });
  untouched.preventDefault();
  assert.equal(untouched.defaultPrevented, true);
  const uncancelable = new VEvent('click', { bubbles: true, cancelable: false });
  uncancelable.preventDefault();
  assert.equal(uncancelable.defaultPrevented, false);
});

test('M1302 stopPropagation in parent capture keeps remaining parent capture listeners then stops before target', () => {
  const { root, parent, child } = makeTree();
  const log = [];
  root.addEventListener('click', () => log.push('root-capture'), true);
  parent.addEventListener('click', (e) => { log.push('parent-cap-1'); e.stopPropagation(); }, true);
  parent.addEventListener('click', () => log.push('parent-cap-2'), true);
  child.addEventListener('click', () => log.push('target'));
  parent.addEventListener('click', () => log.push('parent-bubble'));
  root.addEventListener('click', () => log.push('root-bubble'));

  child.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(log, ['root-capture', 'parent-cap-1', 'parent-cap-2']);
});

test('M1302 stopPropagation in parent bubble keeps later parent bubble listeners but blocks root', () => {
  const { root, parent, child } = makeTree();
  const log = [];
  child.addEventListener('click', () => log.push('target-1'));
  parent.addEventListener('click', (e) => { log.push('parent-bubble-1'); e.stopPropagation(); });
  parent.addEventListener('click', () => log.push('parent-bubble-2'));
  root.addEventListener('click', () => log.push('root-bubble'));
  root.addEventListener('click', () => log.push('root-capture'), true);

  child.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(log, ['root-capture', 'target-1', 'parent-bubble-1', 'parent-bubble-2']);
});

test('M1302 stop flags reset after dispatch: same event object dispatched again propagates normally', () => {
  const { root, parent, child } = makeTree();
  const log = [];
  let stopOnTarget = true;
  root.addEventListener('click', () => log.push('root-capture'), true);
  parent.addEventListener('click', () => log.push('parent-capture'), true);
  child.addEventListener('click', (e) => {
    log.push('target-1');
    if (stopOnTarget) e.stopPropagation();
  });
  child.addEventListener('click', () => log.push('target-2'));
  parent.addEventListener('click', () => log.push('parent-bubble'));
  root.addEventListener('click', () => log.push('root-bubble'));

  const ev = new VEvent('click', { bubbles: true });
  child.dispatchEvent(ev);
  assert.deepEqual(log, ['root-capture', 'parent-capture', 'target-1', 'target-2']);

  log.length = 0;
  stopOnTarget = false;
  assert.equal(child.dispatchEvent(ev), true);
  assert.deepEqual(
    log,
    ['root-capture', 'parent-capture', 'target-1', 'target-2', 'parent-bubble', 'root-bubble'],
    'stopPropagation from the first dispatch must not leak into a later dispatch',
  );
});

test('M1302 stopImmediatePropagation flag resets after dispatch: same event object reaches target-2 next time', () => {
  const { root, child } = makeTree();
  const log = [];
  let stopImmediate = true;
  root.addEventListener('click', () => log.push('root-capture'), true);
  child.addEventListener('click', (e) => {
    log.push('target-1');
    if (stopImmediate) e.stopImmediatePropagation();
  });
  child.addEventListener('click', () => log.push('target-2'));
  root.addEventListener('click', () => log.push('root-bubble'));

  const ev = new VEvent('click', { bubbles: true });
  child.dispatchEvent(ev);
  assert.deepEqual(log, ['root-capture', 'target-1']);

  log.length = 0;
  stopImmediate = false;
  assert.equal(child.dispatchEvent(ev), true);
  assert.deepEqual(log, ['root-capture', 'target-1', 'target-2', 'root-bubble']);
});
