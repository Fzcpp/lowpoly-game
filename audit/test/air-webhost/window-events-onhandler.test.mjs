import test from 'node:test';
import assert from 'node:assert/strict';

import { bindWindowEventTarget } from '../../src/air-webhost/events.mjs';
import { VEvent } from '../../src/air-vnode/events.mjs';
import { createAirWebHost } from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';

function makeWindow() {
  const win = {};
  bindWindowEventTarget(win);
  return win;
}

function clickEvent() {
  return new VEvent('click', { bubbles: true, cancelable: true });
}

test('window on* assignment replaces the previous on* handler instead of stacking', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('first');
  win.onclick = () => log.push('second');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['second']);
});

test('window on* reassigning the same function twice still calls it once per event', () => {
  const win = makeWindow();
  let calls = 0;
  const handler = () => { calls += 1; };
  win.onclick = handler;
  win.onclick = handler;
  win.dispatchEvent(clickEvent());
  assert.equal(calls, 1);
  assert.equal(win.onclick, handler);
});

test('window on* replacement is in place: interleaved registration order is preserved', () => {
  // Same contract as element IDL handlers (air-vnode): the on* record keeps
  // its original position in the listener list when reassigned.
  const win = makeWindow();
  const log = [];
  win.addEventListener('click', () => log.push('add1'));
  win.onclick = () => log.push('on-old');
  win.addEventListener('click', () => log.push('add2'));
  win.onclick = () => log.push('on-new');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add1', 'on-new', 'add2']);
});

test('window on* handler set after addEventListener runs after it', () => {
  const win = makeWindow();
  const log = [];
  win.addEventListener('click', () => log.push('add'));
  win.onclick = () => log.push('onhandler');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add', 'onhandler']);
});

test('window on* handler set before addEventListener runs before it', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('onhandler');
  win.addEventListener('click', () => log.push('add'));
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['onhandler', 'add']);
});

test('window on* = null clears only the on* slot, addEventListener listeners still fire', () => {
  const win = makeWindow();
  const log = [];
  win.addEventListener('click', () => log.push('add'));
  win.onclick = () => log.push('onhandler');
  win.onclick = null;
  assert.equal(win.onclick, null);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add']);
  // After a reset to null, a fresh assignment fills the single slot again.
  win.onclick = () => log.push('on-new');
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['add', 'add', 'on-new']);
});

test('window on* non-callable assignment never throws, clears the slot and does not fire', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('onhandler');
  for (const value of ['"code"', 42, true, {}, undefined]) {
    assert.doesNotThrow(() => { win.onclick = value; }, `assign ${String(value)}`);
    assert.equal(win.onclick, null, `slot cleared for ${String(value)}`);
    win.dispatchEvent(clickEvent());
    assert.deepEqual(log, [], `no handler fires after assigning ${String(value)}`);
  }
});

test('window removeEventListener removes only the matching addEventListener callback', () => {
  const win = makeWindow();
  const log = [];
  const added = () => log.push('added');
  const other = () => log.push('other');
  win.addEventListener('click', added);
  win.addEventListener('click', other);
  win.onclick = () => log.push('onhandler');
  win.removeEventListener('click', added);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['other', 'onhandler']);
});

test('window removeEventListener with the on* function does not clear the on* slot', () => {
  const win = makeWindow();
  const log = [];
  const handler = () => log.push('onhandler');
  win.onclick = handler;
  win.removeEventListener('click', handler);
  assert.equal(win.onclick, handler);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['onhandler']);
});

test('window removeEventListener with a different capture flag does not remove the listener', () => {
  const win = makeWindow();
  const log = [];
  const added = () => log.push('added');
  win.addEventListener('click', added);
  win.removeEventListener('click', added, true);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['added']);
  win.removeEventListener('click', added, false);
  win.dispatchEvent(clickEvent());
  assert.deepEqual(log, ['added']);
});

test('window on* handler receives the event object with this bound to the window', () => {
  const win = makeWindow();
  const seen = [];
  const event = clickEvent();
  win.onclick = function handler(received) {
    seen.push({
      thisIsWindow: this === win,
      sameEvent: received === event,
      type: received.type,
      currentIsWindow: received.currentTarget === win,
      targetIsWindow: received.target === win,
    });
  };
  win.dispatchEvent(event);
  assert.deepEqual(seen, [{
    thisIsWindow: true,
    sameEvent: true,
    type: 'click',
    currentIsWindow: true,
    targetIsWindow: true,
  }]);
  // currentTarget is restored after dispatch.
  assert.equal(event.currentTarget, null);
});

test('window on* handler returning false prevents default like an element handler', () => {
  const win = makeWindow();
  win.onclick = () => false;
  const event = clickEvent();
  assert.equal(win.dispatchEvent(event), false);
  assert.equal(event.defaultPrevented, true);
});

test('window on* handler that merely reads this does not crash in strict mode dispatch', () => {
  const win = makeWindow();
  let thisValue = null;
  win.onkeydown = function handler() { thisValue = this; };
  win.dispatchEvent(new VEvent('keydown'));
  assert.equal(thisValue, win);
});

test('window exposes IDL on* properties for game-level event types', () => {
  const win = makeWindow();
  const props = [
    'onresize', 'onload', 'onkeydown', 'onkeyup', 'onclick', 'onblur',
    'onfocus', 'onvisibilitychange', 'onmousedown', 'onmousemove',
    'onmouseup', 'onpointermove', 'onerror', 'onmessage', 'onpopstate',
    'onhashchange',
  ];
  for (const prop of props) {
    assert.equal(prop in win, true, `${prop} exists`);
    assert.equal(win[prop], null, `${prop} defaults to null`);
  }
});

test('window onresize: AT_TARGET dispatch skips the record, direct host call delivers it once', () => {
  // Documented lifecycle contract: host.mjs resize() and boot.mjs
  // notifyInitialResize() dispatch 'resize' to listeners and then call
  // win.onresize.call(win, event) themselves. AT_TARGET dispatch therefore
  // skips the handler record for lifecycle types so the slot fires exactly
  // once, from the direct call; the getter returns the raw handler.
  const win = makeWindow();
  const log = [];
  win.addEventListener('resize', () => log.push('listener'));
  win.onresize = function handler(event) {
    log.push(['onresize', this === win, event.type]);
  };
  win.dispatchEvent(new VEvent('resize'));
  assert.deepEqual(log, ['listener']);
  const event = new VEvent('resize');
  win.onresize.call(win, event);
  assert.deepEqual(log, ['listener', ['onresize', true, 'resize']]);
});

test('window onkeydown/onkeyup receive KeyboardEvent-shaped events passed to dispatchEvent', () => {
  const win = makeWindow();
  const log = [];
  win.onkeydown = function handler(event) { log.push(['down', this === win, event.key]); };
  win.onkeyup = function handler(event) { log.push(['up', this === win, event.key]); };
  const down = new VEvent('keydown');
  down.key = 'a';
  const up = new VEvent('keyup');
  up.key = 'a';
  win.dispatchEvent(down);
  win.dispatchEvent(up);
  assert.deepEqual(log, [['down', true, 'a'], ['up', true, 'a']]);
});

test('window on* slots for different types are independent', () => {
  const win = makeWindow();
  const log = [];
  win.onclick = () => log.push('click');
  win.onkeydown = () => log.push('keydown');
  win.onkeydown = null;
  win.dispatchEvent(clickEvent());
  win.dispatchEvent(new VEvent('keydown'));
  assert.deepEqual(log, ['click']);
  assert.equal(typeof win.onclick, 'function');
  assert.equal(win.onkeydown, null);
});

test('host window: on* replacement, null and listener coexistence hold end to end', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  try {
    const log = [];
    win.addEventListener('click', () => log.push('add'));
    win.onclick = () => log.push('on-old');
    win.onclick = function handler() { log.push(['on-new', this === win]); };
    win.dispatchEvent(clickEvent());
    assert.deepEqual(log, ['add', ['on-new', true]]);
    win.onclick = null;
    win.dispatchEvent(clickEvent());
    assert.deepEqual(log, ['add', ['on-new', true], 'add']);
    win.onclick = 'not-a-function';
    assert.equal(win.onclick, null);
  } finally {
    host.dispose();
  }
});

test('host window: resize notifies both the listener and the onresize slot exactly once each', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 } });
  const win = host.window;
  try {
    const log = [];
    win.addEventListener('resize', () => log.push('listener'));
    win.onresize = function handler(event) { log.push(['onresize', this === win, event.type]); };
    host.resize({ width: 1024, height: 768, dpr: 1 });
    assert.deepEqual(log, ['listener', ['onresize', true, 'resize']]);
  } finally {
    host.dispose();
  }
});
