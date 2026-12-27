import test from 'node:test';
import assert from 'node:assert/strict';

import { focusSequenceEvents, isFocusableElement, moveFocus } from '../../src/air-input/focus.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

const TYPES = ['blur', 'focusout', 'focus', 'focusin'];

function fixture(html = '<button id="a">a</button><button id="b">b</button><button id="c">c</button>') {
  const doc = createVirtualDocument();
  doc.body.innerHTML = html;
  return doc;
}

function idOf(node) {
  if (!node) return null;
  return node.id || node.tagName || null;
}

// 在指定节点上登记四种焦点事件监听（目标阶段），记录 [targetId, type, bubbles, relatedTargetId]
// 以及派发时 doc.activeElement 的 id（哨兵 body 记为其 tagName/自身引用判定）。
function observe(doc, el, log) {
  for (const type of TYPES) {
    el.addEventListener(type, (e) => {
      const active = doc.activeElement;
      log.push({
        tuple: [idOf(e.target), e.type, e.bubbles, idOf(e.relatedTarget)],
        activeId: active === doc.body ? '(body)' : idOf(active),
        activeIsTarget: active === e.target,
      });
    });
  }
}

function tuples(log) {
  return log.map((entry) => entry.tuple);
}

test('M977 focusSequenceEvents: A->B ordered blur/focusout/focus/focusin with relatedTarget', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const seq = focusSequenceEvents(a, b, doc);
  assert.deepEqual(seq.map((s) => [s.target.id, s.type, s.bubbles, s.relatedTarget && s.relatedTarget.id]), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
  ]);
  // 同元素与双向哨兵：空列表 / 只有一侧。
  assert.deepEqual(focusSequenceEvents(a, a, doc), []);
  assert.deepEqual(focusSequenceEvents(null, b, doc).map((s) => s.type), ['focus', 'focusin']);
  assert.deepEqual(focusSequenceEvents(null, b, doc).map((s) => s.relatedTarget), [null, null]);
  assert.deepEqual(focusSequenceEvents(a, null, doc).map((s) => s.type), ['blur', 'focusout']);
  assert.deepEqual(focusSequenceEvents(a, null, doc).map((s) => s.relatedTarget), [null, null]);
  assert.deepEqual(focusSequenceEvents(doc.body, b, doc).map((s) => s.type), ['focus', 'focusin']);
  assert.deepEqual(focusSequenceEvents(null, null, doc), []);
});

test('M977 moveFocus: initial focus emits focus/focusin with relatedTarget null, activeElement already target in handlers', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  assert.equal(doc.activeElement, doc.body);
  const log = [];
  observe(doc, a, log);
  assert.equal(moveFocus(doc, a), true);
  assert.deepEqual(tuples(log), [
    ['a', 'focus', false, null],
    ['a', 'focusin', true, null],
  ]);
  assert.equal(doc.activeElement, a);
  assert.equal(log.every((entry) => entry.activeIsTarget), true);
});

test('M977 moveFocus: A->B exact ordered log, activeElement is body during blur/focusout and B during focus/focusin', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
  ]);
  assert.deepEqual(log.map((entry) => entry.activeId), ['(body)', '(body)', 'b', 'b']);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: repeated focus on current element emits no events (idempotent)', () => {
  const doc = fixture();
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, b, log);
  assert.equal(moveFocus(doc, b), true);
  log.length = 0;
  assert.equal(moveFocus(doc, b), false);
  assert.deepEqual(log, []);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: A->B->A round trip and blur to null resets activeElement to body', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  assert.equal(moveFocus(doc, b), true);
  assert.equal(moveFocus(doc, a), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
    ['b', 'blur', false, 'a'],
    ['b', 'focusout', true, 'a'],
    ['a', 'focus', false, 'b'],
    ['a', 'focusin', true, 'b'],
  ]);
  log.length = 0;
  assert.equal(moveFocus(doc, null), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, null],
    ['a', 'focusout', true, null],
  ]);
  assert.equal(doc.activeElement, doc.body);
  assert.deepEqual(log.map((entry) => entry.activeId), ['(body)', '(body)']);
  // 再次失焦（已无焦点）无事件。
  log.length = 0;
  assert.equal(moveFocus(doc, null), false);
  assert.deepEqual(log, []);
});

test('M977 moveFocus: focusout/focusin bubble to ancestors while blur/focus do not', () => {
  const doc = fixture('<div id="wrap"><button id="a">a</button><button id="b">b</button></div>');
  const wrap = doc.getElementById('wrap');
  const seen = [];
  for (const type of TYPES) {
    wrap.addEventListener(type, (e) => {
      seen.push([type, idOf(e.target), e.currentTarget === wrap]);
    });
  }
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  assert.equal(moveFocus(doc, a), true);
  seen.length = 0;
  assert.equal(moveFocus(doc, b), true);
  // 祖先只收到冒泡的 focusout/focusin，blur/focus 不冒泡到 wrap。
  assert.deepEqual(seen, [
    ['focusout', 'a', true],
    ['focusin', 'b', true],
  ]);
});

test('M977 moveFocus: capture listeners on ancestors run before target listeners for bubbling pair', () => {
  const doc = fixture('<div id="wrap"><button id="a">a</button><button id="b">b</button></div>');
  const wrap = doc.getElementById('wrap');
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const order = [];
  wrap.addEventListener('focusin', () => order.push('wrap-capture-focusin'), true);
  wrap.addEventListener('focusin', () => order.push('wrap-bubble-focusin'));
  b.addEventListener('focusin', () => order.push('b-target-focusin'));
  assert.equal(moveFocus(doc, a), true);
  order.length = 0;
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(order, ['wrap-capture-focusin', 'b-target-focusin', 'wrap-bubble-focusin']);
});

test('M977 moveFocus: non-focusable, detached and hostile targets never throw and emit nothing', () => {
  const doc = fixture('<button id="a">a</button><div id="plain">p</div><button id="dis" disabled>d</button>');
  const a = doc.getElementById('a');
  const plain = doc.getElementById('plain');
  const dis = doc.getElementById('dis');
  const detached = doc.createElement('button');
  const log = [];
  observe(doc, a, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  assert.equal(isFocusableElement(plain), false);
  assert.equal(moveFocus(doc, plain), false);
  assert.equal(moveFocus(doc, dis), false);
  assert.equal(moveFocus(doc, detached), false);
  assert.equal(moveFocus(doc, null), true); // 失焦 a 本身合法
  log.length = 0;
  const hostile = new Proxy({}, {
    get() { throw new Error('hostile getter'); },
  });
  assert.equal(moveFocus(doc, hostile), false);
  assert.equal(moveFocus(doc, undefined), false);
  assert.equal(moveFocus(doc, 42), false);
  assert.equal(moveFocus(null, a), false);
  assert.equal(moveFocus(doc, plain), false);
  assert.deepEqual(log, []);
});

test('M977 moveFocus: throwing focus listener does not abort the sequence (host dispatcher convention)', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  a.addEventListener('blur', () => { throw new Error('listener boom'); });
  observe(doc, a, log);
  observe(doc, b, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  // blur 监听器抛错后，同事件其余监听器与后续 focus/focusin 照常到达（不穿透）。
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
  ]);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: hostile activeElement getter/setter and throwing dispatchEvent stay contained', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const original = Object.getOwnPropertyDescriptor(doc, 'activeElement');
  let stored = doc.body;
  let setCount = 0;
  Object.defineProperty(doc, 'activeElement', {
    configurable: true,
    get() {
      if (setCount > 1000) throw new Error('getter boom');
      return stored;
    },
    set(v) {
      setCount += 1;
      if (setCount === 2) throw new Error('setter boom');
      stored = v;
    },
  });
  try {
    const log = [];
    observe(doc, a, log);
    observe(doc, b, log);
    assert.equal(moveFocus(doc, a), true);
    assert.equal(moveFocus(doc, b), true);
    assert.deepEqual(tuples(log), [
      ['a', 'focus', false, null],
      ['a', 'focusin', true, null],
      ['a', 'blur', false, 'b'],
      ['a', 'focusout', true, 'b'],
      ['b', 'focus', false, 'a'],
      ['b', 'focusin', true, 'a'],
    ]);
  } finally {
    if (original) Object.defineProperty(doc, 'activeElement', original);
    else delete doc.activeElement;
  }
  // dispatchEvent 自身抛错（宿主分发异常）的元素：序列收敛且不穿透。
  const doc2 = fixture();
  const x = doc2.getElementById('a');
  const y = doc2.getElementById('b');
  const yLog = [];
  y.addEventListener('focus', (e) => yLog.push(e.type));
  y.addEventListener('focusin', (e) => yLog.push(e.type));
  const origDispatch = y.dispatchEvent;
  y.dispatchEvent = () => { throw new Error('dispatch boom'); };
  try {
    assert.equal(moveFocus(doc2, x), true);
    assert.equal(moveFocus(doc2, y), true);
    assert.equal(doc2.activeElement, y);
  } finally {
    y.dispatchEvent = origDispatch;
  }
  assert.deepEqual(yLog, []);
});
