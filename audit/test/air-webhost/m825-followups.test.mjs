import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  createAirWebHost,
  createResizeObserverService,
} from '../../src/air-webhost/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/index.mjs';

const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const BASE = 'https://example.com/app/index.html';

function setupHost(html, hostOptions = {}) {
  const doc = buildDocumentFromHtml(html);
  const host = createAirWebHost({ doc, viewport: VIEWPORT, baseUrl: BASE, ...hostOptions });
  const context = vm.createContext(host.window);
  const evaluator = (code, _ctx, meta) => vm.runInContext(code, context, {
    filename: meta && (meta.moduleUrl || meta.url) || undefined,
  });
  return { doc, host, win: host.window, evaluator };
}

async function flushMicrotasks(count = 4) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

// ---------- supportsModules:false legacy host ----------

test('m825: supportsModules:false skips type="module" (inline and external) and runs nomodule classics', async () => {
  const env = setupHost([
    '<script type="module">window.__inlineMod = true;</script>',
    '<script type="module" src="mod.js"></script>',
    '<script nomodule>window.__legacy = true;</script>',
    '<script nomodule src="legacy.js"></script>',
    '<script>window.__plain = true;</script>',
  ].join(''));
  const loaded = [];
  const summary = await env.host.runScripts({
    evaluator: env.evaluator,
    supportsModules: false,
    loadBytes: (url) => { loaded.push(url); return Promise.resolve('window.__externalLegacy = true;'); },
  });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__inlineMod, undefined);
  assert.equal(env.win.__legacy, true);
  assert.equal(env.win.__externalLegacy, true);
  assert.equal(env.win.__plain, true);
  assert.deepEqual(loaded, ['https://example.com/app/legacy.js'], 'module script is never fetched in a legacy host');
  assert.equal(summary.skipped, 2);
  const moduleEntries = summary.entries.filter((e) => e.type === 'unsupported');
  assert.equal(moduleEntries.length, 2);
  for (const entry of moduleEntries) {
    assert.equal(entry.status, 'skipped');
    assert.match(entry.reason, /supportsModules: false/);
  }
  env.host.dispose();
});

test('m825: default host still runs type="module" alongside nomodule skipping (M767 contract unchanged)', async () => {
  const env = setupHost([
    '<script type="module">window.__mod = true;</script>',
    '<script nomodule>window.__legacy = true;</script>',
  ].join(''));
  const summary = await env.host.runScripts({ evaluator: env.evaluator });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__mod, true);
  assert.equal(env.win.__legacy, undefined);
  assert.equal(summary.skipped, 1);
  env.host.dispose();
});

// ---------- ResizeObserver: devicePixelContentBoxSize ----------

test('m825: virtual ResizeObserver scales devicePixelContentBoxSize by the host DPR', async () => {
  const doc = buildDocumentFromHtml('<html><body><div id="app"></div></body></html>');
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 2 } });
  const app = doc.getElementById('app');
  app.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: 101, bottom: 51, width: 101, height: 51,
  });
  const seen = [];
  const ro = new host.window.ResizeObserver((entries) => seen.push(entries[0]));
  ro.observe(app);
  await flushMicrotasks();
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].contentBoxSize, [{ inlineSize: 101, blockSize: 51 }]);
  assert.deepEqual(seen[0].borderBoxSize, [{ inlineSize: 101, blockSize: 51 }]);
  assert.deepEqual(seen[0].devicePixelContentBoxSize, [{ inlineSize: 202, blockSize: 102 }]);

  // A host resize to a new DPR re-scales the device-pixel box on change reports.
  app.getBoundingClientRect = () => ({
    x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 50, width: 100, height: 50,
  });
  host.resize({ width: 800, height: 600, dpr: 1.5 });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1].contentBoxSize, [{ inlineSize: 100, blockSize: 50 }]);
  assert.deepEqual(seen[1].devicePixelContentBoxSize, [{ inlineSize: 150, blockSize: 75 }]);
  ro.disconnect();
  host.dispose();
});

test('m825: createResizeObserverService defaults devicePixelContentBoxSize to content size and tolerates a broken DPR getter', async () => {
  const element = {
    nodeType: 1,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 20 }),
  };
  const plain = createResizeObserverService({});
  const plainSeen = [];
  const ro1 = new plain.ResizeObserver((entries) => plainSeen.push(entries[0]));
  ro1.observe(element);
  await flushMicrotasks();
  assert.deepEqual(plainSeen[0].devicePixelContentBoxSize, [{ inlineSize: 10, blockSize: 20 }]);
  plain.dispose();

  const broken = createResizeObserverService({
    getDevicePixelRatio: () => { throw new Error('dpr boom'); },
  });
  const brokenSeen = [];
  const ro2 = new broken.ResizeObserver((entries) => brokenSeen.push(entries[0]));
  ro2.observe(element);
  await flushMicrotasks();
  assert.deepEqual(brokenSeen[0].devicePixelContentBoxSize, [{ inlineSize: 10, blockSize: 20 }]);
  broken.dispose();
});

// ---------- ResizeObserver: overflow re-observe ----------

test('m825: overflow ResizeObserver target subscribes after a slot frees and re-observe', async () => {
  const service = createResizeObserverService({});
  const calls = [];
  const ro = new service.ResizeObserver((entries) => {
    for (const entry of entries) calls.push(entry.target);
  });
  const targets = [];
  for (let i = 0; i < 65; i += 1) {
    const target = {
      id: `t${i}`,
      nodeType: 1,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    };
    targets.push(target);
    ro.observe(target);
  }
  await flushMicrotasks();
  assert.equal(ro._virtualTargets.size, 64);
  assert.equal(ro._virtualOverflow.has(targets[64]), true);
  assert.equal(calls.includes(targets[64]), false, 'overflow target stays silent while capped');

  // Repeated observe while still capped stays silent and never duplicates.
  ro.observe(targets[64]);
  await flushMicrotasks();
  assert.equal(ro._virtualOverflow.has(targets[64]), true);
  assert.equal(calls.includes(targets[64]), false);

  ro.unobserve(targets[0]);
  ro.observe(targets[64]);
  await flushMicrotasks();
  assert.equal(ro._virtualTargets.has(targets[64]), true, 'freed slot lets the overflow target subscribe');
  assert.equal(ro._virtualOverflow.has(targets[64]), false);
  assert.equal(calls.filter((t) => t === targets[64]).length, 1, 'exactly one initial entry after promotion');

  // Duplicate re-observe remains a no-op (single initial entry), as in M787.
  ro.observe(targets[64]);
  await flushMicrotasks();
  assert.equal(calls.filter((t) => t === targets[64]).length, 1);
  service.dispose();
});

// ---------- Plain-promise TLA: documents the bare-host boundary ----------

test('m825: plain-promise top-level await settles on microtasks; a timer awaited in a bare host stays pending until pump (M767 boundary)', async () => {
  // Microtask-only await: no timer source needed, runScripts resolves.
  const micro = setupHost('<script type="module">await Promise.resolve(); window.__microDone = true;</script>');
  const microSummary = await micro.host.runScripts({ evaluator: micro.evaluator });
  assert.equal(microSummary.failed, 0);
  assert.equal(micro.win.__microDone, true);
  micro.host.dispose();

  // Timer await in a bare host (no scheduler/platform/host timer): the
  // virtual timer has no pump, so runScripts stays pending and exactly one
  // timer is queued — disposing completes the boundary without hanging.
  const bare = setupHost('<script type="module">await new Promise((resolve) => setTimeout(resolve, 5)); window.__bareDone = true;</script>');
  let settled = false;
  const pending = bare.host.runScripts({ evaluator: bare.evaluator })
    .then(() => { settled = true; });
  await flushMicrotasks(10);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(settled, false, 'bare-host timer await has no pump and cannot settle');
  assert.equal(bare.win.__bareDone, undefined);
  assert.equal(bare.host.pendingTimers(), 1);
  bare.host.dispose();
  // The abandoned runScripts promise never rejects into an unhandled
  // rejection in this harness; guard against late settlement noise.
  pending.catch(() => {});
});

test('m825: plain-promise top-level await settles when a host timer source is injected', async () => {
  const env = setupHost(
    '<script type="module">await new Promise((resolve) => setTimeout(resolve, 5)); window.__timerDone = true;</script>',
    {
      hostSetTimeout: (cb, delay) => setTimeout(cb, delay),
      hostClearTimeout: (id) => clearTimeout(id),
    },
  );
  const summary = await env.host.runScripts({ evaluator: env.evaluator });
  assert.equal(summary.failed, 0);
  assert.equal(env.win.__timerDone, true);
  env.host.dispose();
});
