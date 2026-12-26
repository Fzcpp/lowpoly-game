import test from 'node:test';
import assert from 'node:assert/strict';

import {
  renderRunnerPage,
  resolveRunnerConfig,
  DEFAULT_RUNNER_GAME_ID,
  DEFAULT_RUNNER_VIEWPORT,
  RUNNER_BOOT_MODULE_PATH,
} from '../../tools/air-sample-runner/runner-page.mjs';
import {
  bootSampleInPage,
  collectPageDomEvidence,
  createBaseResolvingFetch,
  createBrowserEnvFromPage,
  evaluateGameScript,
  resolveShaperWasmUrl,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import { createFakeBootFactory, createFakePageGlobals, makePassingProbe } from './fixtures.mjs';

test('runner-page: renderRunnerPage emits boot module import, game base URL, and config JSON', () => {
  const html = renderRunnerPage({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:4321',
    query: {},
  });
  assert.match(html, /<!doctype html>/i);
  assert.ok(html.includes(RUNNER_BOOT_MODULE_PATH));
  assert.ok(html.includes('http://127.0.0.1:4321/game/brick-breaker/'));
  assert.ok(html.includes('bootSampleInPage'));
  assert.ok(html.includes('__airSampleConfig'));
  // The boot module itself imports the boot entry transitively; the page imports the boot module.
  assert.match(html, /import\s+\{ bootSampleInPage \}/);
  assert.doesNotMatch(html, /<canvas/i);
  assert.doesNotMatch(html, /<div/i);
});

test('runner-page: query overrides game, viewport, min-frames; invalid values fall back', () => {
  const cfg = resolveRunnerConfig({
    gameId: 'brick-breaker',
    baseUrl: 'http://127.0.0.1:1',
    query: { game: 'fruit-ninja', width: '1200', height: '800', dpr: '2', 'min-frames': '7', 'timeout-ms': '9000' },
  });
  assert.equal(cfg.gameId, 'fruit-ninja');
  assert.equal(cfg.gameBaseUrl, 'http://127.0.0.1:1/game/fruit-ninja/');
  assert.deepEqual(cfg.viewport, { width: 1200, height: 800, dpr: 2 });
  assert.equal(cfg.minFrames, 7);
  assert.equal(cfg.timeoutMs, 9000);

  const fallback = resolveRunnerConfig({
    gameId: 'brick-breaker',
    baseUrl: '',
    query: { width: 'nope', height: '-5', dpr: '0', 'min-frames': 'x' },
  });
  assert.equal(fallback.gameId, 'brick-breaker');
  assert.deepEqual(fallback.viewport, { ...DEFAULT_RUNNER_VIEWPORT });
  assert.equal(fallback.minFrames, 3);
  assert.equal(fallback.gameId, DEFAULT_RUNNER_GAME_ID);
});

test('runner-page: invalid game id is refused', () => {
  assert.throws(
    () => resolveRunnerConfig({ gameId: '../evil', baseUrl: 'http://x', query: {} }),
    /game id/,
  );
  assert.throws(
    () => renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://x', query: { game: 'a/b' } }),
    /game id/,
  );
});

test('browser-boot: resolveShaperWasmUrl derives the origin from absolute base URLs', () => {
  assert.equal(
    resolveShaperWasmUrl('http://127.0.0.1:8080/game/brick-breaker/'),
    'http://127.0.0.1:8080/crates/audit-font-shaper/dist/audit_font_shaper.wasm',
  );
  assert.equal(resolveShaperWasmUrl('/game/brick-breaker/'), '/crates/audit-font-shaper/dist/audit_font_shaper.wasm');
  assert.equal(resolveShaperWasmUrl(null), '/crates/audit-font-shaper/dist/audit_font_shaper.wasm');
});

test('browser-boot: base-resolving fetch anchors relative URLs at the game base', async () => {
  const seen = [];
  const fetchFn = (url) => {
    seen.push(url);
    return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
  };
  const wrapped = createBaseResolvingFetch(fetchFn, 'http://127.0.0.1:9/game/brick-breaker/');
  await wrapped('styles.css?v=30');
  await wrapped('http://127.0.0.1:9/src/air-web-boot/index.mjs');
  await wrapped('/crates/audit-font-shaper/dist/audit_font_shaper.wasm');
  assert.equal(seen[0], 'http://127.0.0.1:9/game/brick-breaker/styles.css?v=30');
  assert.equal(seen[1], 'http://127.0.0.1:9/src/air-web-boot/index.mjs');
  assert.equal(seen[2], 'http://127.0.0.1:9/crates/audit-font-shaper/dist/audit_font_shaper.wasm');
});

test('browser-boot: createBrowserEnvFromPage wires document/window/performance/rAF/FontFace/fetch/createImageBitmap', () => {
  const { globals } = createFakePageGlobals();
  const env = createBrowserEnvFromPage(globals, 'http://127.0.0.1:9/game/brick-breaker/');
  assert.equal(env.document, globals.document);
  assert.equal(env.realDocument, globals.document);
  assert.equal(env.window, globals.window);
  assert.equal(env.globalThis, globals);
  assert.equal(env.performance, globals.performance);
  assert.equal(typeof env.requestAnimationFrame, 'function');
  assert.equal(typeof env.cancelAnimationFrame, 'function');
  assert.equal(env.FontFace, globals.FontFace);
  assert.equal(typeof env.fetch, 'function');
  assert.equal(typeof env.createImageBitmap, 'function');
  assert.throws(() => createBrowserEnvFromPage({}, 'http://x/'), /document/);
});

test('browser-boot: evaluateGameScript shadows browser globals onto the virtual window', () => {
  const virtualWindow = {
    __marker: 'virtual',
    document: { __virtualDoc: true },
    location: { href: 'http://x/game/index.html' },
    fetch: () => 'virtual-fetch',
    requestAnimationFrame: () => 1,
  };
  virtualWindow.window = virtualWindow;
  virtualWindow.self = virtualWindow;
  virtualWindow.globalThis = virtualWindow;
  const result = evaluateGameScript(
    'this.__ranWith = [window.__marker, document.__virtualDoc, typeof fetch, location.href];',
    virtualWindow,
    {},
  );
  assert.equal(result, undefined);
  assert.deepEqual(virtualWindow.__ranWith, ['virtual', true, 'function', 'http://x/game/index.html']);
  assert.throws(() => evaluateGameScript('1', null, {}), /virtual window/);
});

test('browser-boot: collectPageDomEvidence counts the single visible screen canvas', () => {
  const { globals, screenCanvas, body } = createFakePageGlobals();
  body.appendChild(screenCanvas);
  const probe = collectPageDomEvidence(globals.document);
  assert.equal(probe.canvasCount, 1);
  assert.equal(probe.visibleCanvasCount, 1);
  assert.equal(probe.canvasId, 'air-canvas');
  assert.equal(probe.canvasVisible, true);
  assert.equal(probe.visibleNonCanvasCount, 0);
  assert.deepEqual(probe.visibleNonCanvas, []);

  const div = { tagName: 'DIV', clientWidth: 100, clientHeight: 50, style: {}, getBoundingClientRect: () => ({ width: 100, height: 50 }) };
  body.appendChild(div);
  const dirty = collectPageDomEvidence(globals.document);
  assert.equal(dirty.visibleNonCanvasCount, 1);
  assert.deepEqual(dirty.visibleNonCanvas, ['DIV']);

  const hidden = collectPageDomEvidence({ getElementsByTagName: () => [], body: { children: [] } });
  assert.equal(hidden.canvasCount, 0);
  assert.equal(hidden.canvasVisible, false);
});

test('browser-boot: bootSampleInPage boots via injected factory and publishes window.__airSample', async () => {
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = createFakeBootFactory({ frames: 5, mode: 'canvas2d' });
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot,
    shaperWasmBytes: new Uint8Array([1, 2, 3]),
    minFrames: 3,
    timeoutMs: 5000,
  });
  // Pump rAF until the boot settles (the fake boot reports 5 rendered frames immediately,
  // but the rAF wait in the frame loop still needs draining).
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  const { sample, boot } = await promise;
  assert.equal(createBoot.calls.length, 1);
  assert.equal(createBoot.calls[0].baseUrl, 'http://127.0.0.1:9/game/brick-breaker/');
  assert.deepEqual(createBoot.calls[0].shaperWasmBytes, new Uint8Array([1, 2, 3]));
  assert.equal(typeof createBoot.calls[0].options.evaluator, 'function');
  assert.equal(sample.ready, true);
  assert.equal(sample.frameCount, 5);
  assert.equal(sample.mode, 'canvas2d');
  assert.equal(boot.started, true);
  assert.equal(globals.window.__airSample, sample);
  assert.equal(typeof globals.window.__airSampleProbe, 'function');
  const probe = globals.window.__airSampleProbe();
  assert.equal(probe.canvasCount, 1);
  assert.ok(sample.diagnostics && sample.diagnostics.frames && sample.diagnostics.frames.renderedFrames === 5);
});

test('browser-boot: bootSampleInPage refuses missing baseUrl and records failures fail-closed', async () => {
  const { globals } = createFakePageGlobals();
  await assert.rejects(() => bootSampleInPage({ globals }), /baseUrl/);

  const failingBoot = createFakeBootFactory({ initError: new Error('synthetic init failure') });
  await assert.rejects(
    () => bootSampleInPage({
      globals,
      baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
      createBoot: failingBoot,
      shaperWasmBytes: new Uint8Array([1]),
    }),
    /synthetic init failure/,
  );
  const sample = globals.window.__airSample;
  assert.equal(sample.ready, false);
  assert.equal(sample.error.message, 'synthetic init failure');
});

test('browser-boot: bootSampleInPage fetches shaper wasm through env.fetch when bytes are not injected', async () => {
  const fetched = [];
  const { globals, drainRaf } = createFakePageGlobals({
    fetch: (url) => {
      fetched.push(String(url));
      return Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new Uint8Array([9, 9, 9]).buffer),
        text: () => Promise.resolve(''),
      });
    },
  });
  const createBoot = createFakeBootFactory({ frames: 3 });
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:77/game/brick-breaker/',
    createBoot,
    minFrames: 3,
    timeoutMs: 5000,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  await promise;
  assert.deepEqual(fetched, ['http://127.0.0.1:77/crates/audit-font-shaper/dist/audit_font_shaper.wasm']);
  assert.deepEqual(createBoot.calls[0].shaperWasmBytes, new Uint8Array([9, 9, 9]));
});

test('browser-boot: module source is browser-safe (no node: imports, no package imports)', async () => {
  const fs = await import('node:fs');
  const url = await import('node:url');
  const source = fs.readFileSync(url.fileURLToPath(new URL('../../tools/air-sample-runner/browser-boot.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]node:/);
  assert.doesNotMatch(source, /require\s*\(/);
  // Only relative imports of the audit src tree are allowed.
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
  for (const spec of imports) {
    assert.ok(spec.startsWith('.'), `expected relative import, got ${spec}`);
  }
  assert.ok(imports.some((s) => s.includes('src/air-web-boot/index.mjs')));
  // Fixture probe sanity: the shared passing probe matches the zero-DOM evaluator expectations.
  assert.equal(makePassingProbe().visibleNonCanvasCount, 0);
});
