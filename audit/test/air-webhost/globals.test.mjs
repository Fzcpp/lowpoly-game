import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAirWebHost,
  VCustomEvent,
  VErrorEvent,
  createMemoryStorage,
} from '../../src/air-webhost/index.mjs';
import {
  createVirtualDocument,
  buildDocumentFromHtml,
  VEvent,
  EVENT_PHASE,
} from '../../src/air-vnode/index.mjs';
import { createFakePlatform } from './helpers.mjs';

function blankDoc(html = '<html><head></head><body></body></html>') {
  return buildDocumentFromHtml(html);
}

const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

test('createAirWebHost validates options and requires a VirtualDocument', () => {
  assert.throws(() => createAirWebHost(), TypeError);
  assert.throws(() => createAirWebHost(null), TypeError);
  assert.throws(() => createAirWebHost({}), TypeError);
  assert.throws(() => createAirWebHost({ doc: { nodeType: 1 } }), TypeError);
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  assert.equal(host.document, doc);
  assert.equal(host.innerWidth, 800);
  assert.equal(host.innerHeight, 600);
  assert.equal(host.devicePixelRatio, 1);
  host.dispose();
});

test('window/self/top/parent cycle and document wiring', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(win.window, win);
  assert.equal(win.self, win);
  assert.equal(win.top, win);
  assert.equal(win.parent, win);
  assert.equal(win.globalThis, win);
  assert.equal(win.document, doc);
  assert.equal(host.document, doc);
  assert.equal(doc.defaultView, win);
  assert.equal(win.innerWidth, 800);
  assert.equal(win.innerHeight, 600);
  assert.equal(win.devicePixelRatio, 1);
  host.dispose();
});

test('window events support add/remove/dispatch and bubbling from VNodes', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="host"><button id="go">Go</button></div></body></html>');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  const button = doc.getElementById('go');
  const seen = [];
  const onClick = (event) => {
    seen.push({
      type: event.type,
      target: event.target,
      currentTarget: event.currentTarget,
      phase: event.eventPhase,
    });
  };
  win.addEventListener('click', onClick);
  button.click();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].target, button);
  assert.equal(seen[0].currentTarget, win);
  assert.equal(seen[0].phase, EVENT_PHASE.BUBBLING_PHASE);

  win.removeEventListener('click', onClick);
  button.click();
  assert.equal(seen.length, 1);

  let onceCount = 0;
  win.addEventListener('ping', () => { onceCount += 1; }, { once: true });
  win.dispatchEvent(new VEvent('ping'));
  win.dispatchEvent(new VEvent('ping'));
  assert.equal(onceCount, 1);

  const direct = [];
  win.addEventListener('direct', (event) => {
    direct.push(event.target === win && event.currentTarget === win && event.eventPhase === EVENT_PHASE.AT_TARGET);
  });
  win.dispatchEvent(new VEvent('direct'));
  assert.deepEqual(direct, [true]);
  assert.throws(() => win.dispatchEvent({}), TypeError);
  host.dispose();
});

test('window event listener exceptions are captured in the console proxy and do not stop dispatch', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  let after = 0;
  win.addEventListener('boom', () => { throw new Error('listener exploded'); });
  win.addEventListener('boom', () => { after += 1; });
  const result = win.dispatchEvent(new VEvent('boom'));
  assert.equal(result, true);
  assert.equal(after, 1);
  assert.equal(host.console.errors(), 1);
  assert.equal(host.console.entries[0].level, 'error');
  assert.match(String(host.console.entries[0].args[0]), /window event listener threw/);
  host.dispose();
});

test('location parses baseUrl components and resolves relative assign/replace/href', () => {
  const doc = blankDoc();
  const host = createAirWebHost({
    doc,
    viewport: DEFAULT_VIEWPORT,
    baseUrl: 'https://example.com/app/index.html?x=1#top',
  });
  const loc = host.location;
  assert.equal(host.window.location, loc);
  assert.equal(loc.href, 'https://example.com/app/index.html?x=1#top');
  assert.equal(loc.protocol, 'https:');
  assert.equal(loc.host, 'example.com');
  assert.equal(loc.pathname, '/app/index.html');
  assert.equal(loc.search, '?x=1');
  assert.equal(loc.hash, '#top');
  assert.equal(loc.origin, 'https://example.com');

  loc.assign('../other/page.js?q=2#h');
  assert.equal(loc.href, 'https://example.com/other/page.js?q=2#h');
  assert.equal(loc.pathname, '/other/page.js');
  assert.equal(loc.search, '?q=2');
  assert.equal(loc.hash, '#h');

  loc.replace('#only-hash');
  assert.equal(loc.href, 'https://example.com/other/page.js?q=2#only-hash');
  assert.equal(loc.search, '?q=2');

  loc.href = 'rel/child.html';
  assert.equal(loc.href, 'https://example.com/other/rel/child.html');
  assert.equal(loc.hash, '');
  assert.equal(loc.search, '');

  host.window.location = '/assigned/from/window.html?k=1';
  assert.equal(loc.href, 'https://example.com/assigned/from/window.html?k=1');
  assert.equal(host.window.location, loc);
  host.dispose();
});

test('history pushState/replaceState/back/forward/go update location and dispatch popstate', () => {
  const doc = blankDoc();
  const host = createAirWebHost({
    doc,
    viewport: DEFAULT_VIEWPORT,
    baseUrl: 'https://example.com/app/start.html',
  });
  const win = host.window;
  const hist = host.history;
  assert.equal(win.history, hist);
  assert.equal(hist.length, 1);
  assert.equal(hist.state, null);

  const events = [];
  win.addEventListener('popstate', (event) => {
    events.push({ kind: 'listener', state: event.state });
  });
  win.onpopstate = (event) => {
    events.push({ kind: 'onpopstate', state: event.state });
  };

  hist.pushState({ step: 1 }, '', 'one.html');
  assert.equal(hist.length, 2);
  assert.deepEqual(hist.state, { step: 1 });
  assert.equal(host.location.href, 'https://example.com/app/one.html');

  hist.pushState({ step: 2 }, '', 'two.html?x=1#h');
  assert.equal(hist.length, 3);
  assert.equal(host.location.href, 'https://example.com/app/two.html?x=1#h');

  hist.replaceState({ step: 3 }, '', 'two-replaced.html');
  assert.equal(hist.length, 3);
  assert.deepEqual(hist.state, { step: 3 });
  assert.equal(host.location.href, 'https://example.com/app/two-replaced.html');

  hist.back();
  assert.deepEqual(hist.state, { step: 1 });
  assert.equal(host.location.href, 'https://example.com/app/one.html');
  hist.forward();
  assert.deepEqual(hist.state, { step: 3 });
  assert.equal(host.location.href, 'https://example.com/app/two-replaced.html');
  hist.go(-2);
  assert.equal(hist.state, null);
  assert.equal(host.location.href, 'https://example.com/app/start.html');
  hist.go(10);
  assert.equal(hist.state, null);
  assert.equal(events.length, 6);
  assert.deepEqual(events[0], { kind: 'listener', state: { step: 1 } });
  assert.deepEqual(events[1], { kind: 'onpopstate', state: { step: 1 } });
  assert.deepEqual(events[4], { kind: 'listener', state: null });

  hist.pushState('state-without-url');
  assert.equal(hist.length, 2);
  assert.equal(hist.state, 'state-without-url');
  assert.equal(host.location.href, 'https://example.com/app/start.html');
  hist.back();
  assert.equal(hist.state, null);
  hist.pushState('branch');
  assert.equal(hist.length, 2);
  host.dispose();
});

test('localStorage uses an in-memory Map implementation by default', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  const storage = host.localStorage;
  assert.equal(host.window.localStorage, storage);
  assert.equal(storage.length, 0);
  storage.setItem('score', 42);
  storage.setItem('name', 'audit');
  assert.equal(storage.getItem('score'), '42');
  assert.equal(storage.getItem('missing'), null);
  assert.equal(storage.length, 2);
  assert.equal(storage.key(0), 'score');
  assert.equal(storage.key(1), 'name');
  storage.removeItem('score');
  assert.equal(storage.getItem('score'), null);
  assert.equal(storage.length, 1);
  storage.clear();
  assert.equal(storage.length, 0);

  const other = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(other.localStorage.length, 0);
  host.dispose();
  other.dispose();
});

test('localStorage honors injected env implementation and plain seed objects', () => {
  const calls = [];
  const injected = {
    getItem(key) { calls.push(['get', key]); return 'v:' + key; },
    setItem(key, value) { calls.push(['set', key, value]); },
    removeItem(key) { calls.push(['remove', key]); },
  };
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT, env: { localStorage: injected } });
  assert.equal(host.localStorage, injected);
  assert.equal(host.window.localStorage, injected);
  assert.equal(host.localStorage.getItem('k'), 'v:k');
  host.localStorage.setItem('k', '1');
  host.localStorage.removeItem('k');
  assert.deepEqual(calls, [['get', 'k'], ['set', 'k', '1'], ['remove', 'k']]);
  host.dispose();

  const seeded = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { localStorage: { prefill: 'yes' } },
  });
  assert.equal(seeded.localStorage.getItem('prefill'), 'yes');
  assert.equal(seeded.localStorage.length, 1);
  seeded.dispose();

  const mem = createMemoryStorage([['a', '1']]);
  const withOption = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT, localStorage: mem });
  assert.equal(withOption.localStorage, mem);
  withOption.dispose();
});

test('matchMedia evaluates air-style media queries and resize notifies changes', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: { width: 800, height: 600, dpr: 1 } });
  const wide = host.matchMedia('(min-width: 700px)');
  const tall = host.matchMedia('(min-height: 650px)');
  const combined = host.matchMedia('(max-width: 500px), screen and (min-width: 750px)');
  const unknown = host.matchMedia('(color: 8)');
  assert.equal(wide.media, '(min-width: 700px)');
  assert.equal(wide.matches, true);
  assert.equal(tall.matches, false);
  assert.equal(combined.matches, true);
  assert.equal(unknown.matches, false);

  const wideEvents = [];
  const onWideListener = (event) => wideEvents.push({ via: 'listener', matches: event.matches, media: event.media });
  wide.addEventListener('change', onWideListener);
  wide.onchange = (event) => wideEvents.push({ via: 'onchange', matches: event.matches, media: event.media });
  let tallEvents = 0;
  const onTall = () => { tallEvents += 1; };
  tall.addListener(onTall);

  host.resize({ width: 600, height: 600, dpr: 1 });
  assert.equal(wide.matches, false);
  assert.equal(tall.matches, false);
  assert.equal(combined.matches, false);
  assert.equal(wideEvents.length, 2);
  assert.deepEqual(wideEvents[0], { via: 'listener', matches: false, media: '(min-width: 700px)' });
  assert.deepEqual(wideEvents[1], { via: 'onchange', matches: false, media: '(min-width: 700px)' });
  assert.equal(tallEvents, 0);

  host.resize({ width: 600, height: 700, dpr: 1 });
  assert.equal(wideEvents.length, 2);
  assert.equal(tall.matches, true);
  assert.equal(tallEvents, 1);

  host.resize({ width: 600, height: 700, dpr: 1 });
  assert.equal(tallEvents, 1);

  tall.removeListener(onTall);
  tall.onchange = () => { tallEvents += 100; };
  wide.removeEventListener('change', onWideListener);
  wide.onchange = null;
  host.resize({ width: 900, height: 700, dpr: 1 });
  assert.equal(wide.matches, true);
  assert.equal(tall.matches, true);
  assert.equal(wideEvents.length, 2);
  assert.equal(tallEvents, 1);
  host.dispose();
});

test('performance.now follows injected clock, platform.now, scheduler.now or env clock', () => {
  const clockHost = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    clock: { now: () => 42.5 },
  });
  assert.equal(clockHost.window.performance.now(), 42.5);
  assert.equal(clockHost.performance.now(), 42.5);
  clockHost.dispose();

  const platformHost = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    platform: { now: () => 123, getViewport: () => ({ width: 640, height: 480, dpr: 2 }) },
    clock: () => 7,
  });
  assert.equal(platformHost.performance.now(), 7);
  platformHost.dispose();

  const platformOnly = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    platform: { now: () => 123 },
  });
  assert.equal(platformOnly.performance.now(), 123);
  platformOnly.dispose();

  const schedulerOnly = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    scheduler: { now: () => 77 },
  });
  assert.equal(schedulerOnly.performance.now(), 77);
  schedulerOnly.dispose();

  const envHost = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { performance: { now: () => 9.5 } },
  });
  assert.equal(envHost.performance.now(), 9.5);
  envHost.dispose();

  const fallback = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(fallback.performance.now(), 0);
  fallback.dispose();
});

test('navigator provides minimal defaults and accepts env overrides', () => {
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT });
  assert.equal(host.window.navigator, host.navigator);
  assert.deepEqual({ ...host.navigator }, {
    userAgent: 'AirWebHost/1.0',
    platform: 'air',
    language: 'zh-CN',
  });
  host.dispose();

  const custom = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { navigator: { userAgent: 'GameShell/2', platform: '' } },
  });
  assert.equal(custom.navigator.userAgent, 'GameShell/2');
  assert.equal(custom.navigator.platform, 'air');
  assert.equal(custom.navigator.language, 'zh-CN');
  custom.dispose();
});

test('Event, CustomEvent and ErrorEvent constructors default to air-vnode events and accept injections', () => {
  const doc = blankDoc();
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  const win = host.window;
  assert.equal(win.Event, VEvent);
  assert.equal(win.CustomEvent, VCustomEvent);
  assert.equal(win.ErrorEvent, VErrorEvent);

  const event = new win.Event('tick', { bubbles: true, cancelable: true });
  assert.equal(event.type, 'tick');
  assert.equal(event.bubbles, true);
  assert.equal(event.cancelable, true);

  const custom = new win.CustomEvent('game', { detail: { score: 3 }, bubbles: true });
  assert.equal(custom.type, 'game');
  assert.deepEqual(custom.detail, { score: 3 });
  const seen = [];
  win.addEventListener('game', (ev) => seen.push(ev.detail));
  win.dispatchEvent(custom);
  assert.deepEqual(seen, [{ score: 3 }]);

  const button = doc.createElement('button');
  doc.body.appendChild(button);
  win.addEventListener('bubbled', (ev) => seen.push(['bubbled', ev.detail, ev.target === button]));
  button.dispatchEvent(new win.CustomEvent('bubbled', { detail: 9, bubbles: true }));
  assert.deepEqual(seen[1], ['bubbled', 9, true]);

  const emptyDetail = new win.CustomEvent('plain');
  assert.equal(emptyDetail.detail, null);

  const errorEvent = new win.ErrorEvent('error', { message: 'x', filename: 'f.js', lineno: 3, colno: 4, error: new Error('x') });
  assert.equal(errorEvent.message, 'x');
  assert.equal(errorEvent.filename, 'f.js');
  assert.equal(errorEvent.lineno, 3);
  assert.equal(errorEvent.colno, 4);
  host.dispose();

  class FakeEvent {}
  class FakeCustomEvent {}
  const injected = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { Event: FakeEvent, CustomEvent: FakeCustomEvent },
  });
  assert.equal(injected.window.Event, FakeEvent);
  assert.equal(injected.window.CustomEvent, FakeCustomEvent);
  injected.dispose();

  class OptionEvent {}
  const overridden = createAirWebHost({
    doc: blankDoc(),
    viewport: DEFAULT_VIEWPORT,
    env: { Event: FakeEvent },
    Event: OptionEvent,
  });
  assert.equal(overridden.window.Event, OptionEvent);
  overridden.dispose();
});

test('console proxy records messages, counts errors/warnings and forwards to env console', () => {
  const forwarded = [];
  const envConsole = {
    log(...args) { forwarded.push(['log', ...args]); },
    info(...args) { forwarded.push(['info', ...args]); },
    warn(...args) { forwarded.push(['warn', ...args]); },
    error(...args) { forwarded.push(['error', ...args]); throw new Error('forward failure'); },
  };
  const host = createAirWebHost({ doc: blankDoc(), viewport: DEFAULT_VIEWPORT, env: { console: envConsole } });
  const c = host.window.console;
  assert.equal(c, host.console);
  c.log('hello', 1);
  c.info('info');
  c.warn('careful');
  c.error('bad', 'news');
  c.debug('detail');
  c.table('dynamic');
  assert.equal(c.entries.length, 6);
  assert.equal(c.messages, c.entries);
  assert.equal(c.errors(), 1);
  assert.equal(c.warnings(), 1);
  assert.deepEqual(c.entries[0].args, ['hello', 1]);
  assert.equal(c.entries[5].level, 'table');
  assert.equal(forwarded.length, 6);
  assert.deepEqual(forwarded[0], ['log', 'hello', 1]);
  assert.deepEqual(forwarded[3], ['error', 'bad', 'news']);
  assert.deepEqual(forwarded[4], ['log', 'detail']);
  assert.deepEqual(forwarded[5], ['log', 'dynamic']);
  c.clear();
  assert.equal(c.entries.length, 0);
  assert.equal(c.errors(), 0);
  host.dispose();
});

test('resize updates viewport properties, dispatches resize events and honors platform viewport', () => {
  const doc = blankDoc();
  const platform = createFakePlatform({ start: 0 });
  platform.getViewport = () => ({ width: 900, height: 500, dpr: 2 });
  const host = createAirWebHost({ doc, platform, scheduler: { now: () => 0 } });
  const win = host.window;
  assert.equal(win.innerWidth, 900);
  assert.equal(win.innerHeight, 500);
  assert.equal(win.devicePixelRatio, 2);
  assert.deepEqual(host.getViewport(), { width: 900, height: 500, dpr: 2 });

  const resizeEvents = [];
  win.addEventListener('resize', (event) => resizeEvents.push(['listener', event.target === win]));
  win.onresize = (event) => resizeEvents.push(['onresize', event.type]);
  const returned = host.resize({ width: 1000, height: 700, devicePixelRatio: 1.5 });
  assert.deepEqual(returned, { width: 1000, height: 700, dpr: 1.5 });
  assert.equal(win.innerWidth, 1000);
  assert.equal(win.innerHeight, 700);
  assert.equal(win.devicePixelRatio, 1.5);
  assert.equal(host.innerWidth, 1000);
  assert.equal(host.innerHeight, 700);
  assert.equal(host.devicePixelRatio, 1.5);
  assert.deepEqual(resizeEvents, [['listener', true], ['onresize', 'resize']]);

  host.resize({ width: 1000, height: 700, dpr: 1.5 });
  assert.equal(resizeEvents.length, 2);

  const unchanged = host.resize({ width: -1, height: Number.NaN });
  assert.deepEqual(unchanged, { width: 1000, height: 700, dpr: 1.5 });
  assert.equal(resizeEvents.length, 2);
  host.dispose();
});

test('dispose restores defaultView, cancels cleanly and rejects new work', () => {
  const doc = createVirtualDocument('previous-view');
  const host = createAirWebHost({ doc, viewport: DEFAULT_VIEWPORT });
  assert.equal(doc.defaultView, host.window);
  assert.equal(host.disposed, false);
  host.dispose();
  assert.equal(host.disposed, true);
  assert.equal(doc.defaultView, 'previous-view');
  host.dispose();
  assert.equal(host.disposed, true);
  assert.throws(() => host.setTimeout(() => {}, 1), /disposed/);
  assert.throws(() => host.runScripts(), /disposed/);
});
