// M816 (M796 gaps #4/#5): runner determinism plumbing.
//   - Gap #4: AIR shows an extra「返回游戏厅」footer item absent in the Chrome
//     original. Root cause confirmed in code: the air-webhost always installs
//     an embedded parent/top proxy (`win.parent !== window`), and iframe-
//     detecting games render hub-exit affordances only in that branch
//     (boxhead `ui/menu.js:245,331-334` swaps the quit label to
//    「返回游戏厅」; fruit-ninja `src/main.ts:67,556` unhides its footer exit
//     button). A standalone Chrome original never takes that branch. The
//     runner now resolves `embedded` (default true) end to end and can
//     present the virtual window as standalone (`--standalone` /
//     `?embedded=0`) by patching parent/top to the window itself before boot.
//   - Gap #5: an optional frozen-clock/virtual-time capture mode. The boot
//     already pins `performance.now()`/frame ticks via `options.virtualTime`
//     (M640); the runner had no plumbing for it. `--frozen-clock <ms>`
//     (alias `--freeze-clock` = 0) now forwards the seed through the runner
//     URL and runner page into `bootSampleInPage`, defaulting to live.
// These tests pin the plumbing end to end (CLI -> runner URL -> runner page
// config -> browser-boot forwarding/stamping -> poll/report shaping). No
// Chrome is launched; the boot factory is faked.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyStandalonePresentationToVirtualWindow,
  bootSampleInPage,
  sanitizeFrozenClockMs as sanitizeBootFrozenClockMs,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  renderRunnerPage,
  resolveRunnerConfig,
} from '../../tools/air-sample-runner/runner-page.mjs';
import {
  buildRunnerUrl,
  buildSampleReport,
  formatSampleHelp,
  parseFrozenClockArg,
  parseSampleArgs,
  parseSamplePollValue,
  sanitizeFrozenClockMs,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  createFakeBootFactory,
  createFakePageGlobals,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

async function bootWith(createBoot, extraOptions = {}) {
  const { globals, drainRaf } = createFakePageGlobals();
  const promise = bootSampleInPage({
    globals,
    baseUrl: 'http://127.0.0.1:9/game/brick-breaker/',
    createBoot,
    shaperWasmBytes: new Uint8Array([1]),
    minFrames: 3,
    timeoutMs: 5000,
    ...extraOptions,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  const { sample } = await promise;
  return { sample, globals };
}

test('m816 cli: --standalone/--embedded and --frozen-clock family parse as documented', () => {
  assert.deepEqual(
    (() => { const o = parseSampleArgs(['--standalone']); return [o.standalone, o.embedded]; })(),
    [true, false],
  );
  assert.deepEqual(
    (() => { const o = parseSampleArgs(['--embedded']); return [o.standalone, o.embedded]; })(),
    [true, false].map((v, i) => (i === 0 ? false : true)).reverse().reverse(), // [false, true] written plainly below
  );
  assert.equal(parseSampleArgs(['--embedded']).embedded, true);
  assert.equal(parseSampleArgs(['--embedded']).standalone, false);
  assert.equal(parseSampleArgs(['--no-embedded']).embedded, false);
  assert.equal(parseSampleArgs(['--no-embedded']).standalone, true);
  assert.equal(parseSampleArgs(['--no-standalone']).standalone, false);
  assert.equal(parseSampleArgs(['--no-standalone']).embedded, true);
  // Last flag wins.
  assert.equal(parseSampleArgs(['--standalone', '--embedded']).embedded, true);
  assert.equal(parseSampleArgs(['--embedded', '--standalone']).embedded, false);
  // Bare flags consume nothing.
  const opts = parseSampleArgs(['--standalone', '--game', 'fruit-ninja']);
  assert.equal(opts.gameId, 'fruit-ninja');
  assert.deepEqual(parseSampleArgs(['--standalone', 'true']).positional, ['true']);
  // Unset stays unset (defaults resolve downstream, not at parse time).
  const bare = parseSampleArgs([]);
  assert.equal(bare.standalone, undefined);
  assert.equal(bare.embedded, undefined);
  assert.equal(bare.frozenClockMs, undefined);

  assert.equal(parseSampleArgs(['--frozen-clock', '250']).frozenClockMs, 250);
  assert.equal(parseSampleArgs(['--frozen-clock', '0']).frozenClockMs, 0);
  assert.equal(parseSampleArgs(['--frozen-clock', '3600000']).frozenClockMs, 3600000);
  assert.equal(parseSampleArgs(['--freeze-clock']).frozenClockMs, 0);
  assert.equal(parseSampleArgs(['--no-frozen-clock']).frozenClockMs, null);
  assert.throws(() => parseSampleArgs(['--frozen-clock', 'abc']), /--frozen-clock/);
  assert.throws(() => parseSampleArgs(['--frozen-clock', '-5']), /--frozen-clock/);
  assert.throws(() => parseSampleArgs(['--frozen-clock', '3600001']), /--frozen-clock/);
  assert.throws(() => parseSampleArgs(['--frozen-clock']), /missing value/);
  // --freeze-clock consumes nothing: the next token parses on its own.
  assert.equal(parseSampleArgs(['--freeze-clock', '--game', 'fruit-ninja']).gameId, 'fruit-ninja');
  assert.equal(parseFrozenClockArg('12.5'), 12.5);
  assert.match(formatSampleHelp(), /--standalone/);
  assert.match(formatSampleHelp(), /--frozen-clock/);
  assert.match(formatSampleHelp(), /--freeze-clock/);
});

test('m816 runner url: embedded=0 / frozen-clock only when requested', () => {
  const base = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker' });
  assert.ok(!base.includes('embedded'), base);
  assert.ok(!base.includes('frozen-clock'), base);

  const standalone = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', standalone: true });
  assert.ok(standalone.includes('embedded=0'), standalone);

  const standalone2 = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', embedded: false });
  assert.ok(standalone2.includes('embedded=0'), standalone2);

  const embeddedDefault = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', embedded: true });
  assert.ok(!embeddedDefault.includes('embedded='), embeddedDefault);

  const frozen = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 250 });
  assert.ok(frozen.includes('frozen-clock=250'), frozen);

  const frozenZero = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: 0 });
  assert.ok(frozenZero.includes('frozen-clock=0'), frozenZero);

  // Junk seeds never reach the URL (sanitised out at the URL layer).
  for (const junk of [-1, '250', Number.NaN, 3600001]) {
    const url = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'brick-breaker', frozenClockMs: junk });
    assert.ok(!url.includes('frozen-clock'), `${String(junk)}: ${url}`);
  }
});

test('m816 runner page: embedded/frozen-clock query resolve with safe defaults', () => {
  const baseCfg = resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.equal(baseCfg.embedded, true);
  assert.equal(baseCfg.frozenClockMs, null);

  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: '0' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: 'false' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: 'off' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { standalone: '1' } }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: '1' } }).embedded, true);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { standalone: '0' } }).embedded, true);
  // Junk never disables (explicit-value opt-out only).
  for (const junk of ['maybe', '', 0, true]) {
    assert.equal(
      resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { embedded: junk } }).embedded,
      true,
      `embedded=${JSON.stringify(junk)}`,
    );
  }
  // Programmatic options resolve the same way.
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', standalone: true, query: {} }).embedded, false);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', embedded: false, query: {} }).embedded, false);

  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '250' } }).frozenClockMs, 250);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '0' } }).frozenClockMs, 0);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '1' } }).frozenClockMs, 0);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': 'true' } }).frozenClockMs, 0);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': '12.5' } }).frozenClockMs, 12.5);
  // Junk / bare-flag values never pin, and a malformed number never snaps to 0.
  for (const junk of ['abc', '-5', '3600001', '', true, 250]) {
    assert.equal(
      resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', query: { 'frozen-clock': junk } }).frozenClockMs,
      null,
      `frozen-clock=${JSON.stringify(junk)}`,
    );
  }
  // Programmatic numeric seed is sanitised.
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', frozenClockMs: 500, query: {} }).frozenClockMs, 500);
  assert.equal(resolveRunnerConfig({ baseUrl: 'http://127.0.0.1:1', frozenClockMs: -1, query: {} }).frozenClockMs, null);

  const standaloneHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: { embedded: '0', 'frozen-clock': '250' } });
  assert.ok(standaloneHtml.includes('"embedded":false'), standaloneHtml);
  assert.ok(standaloneHtml.includes('"frozenClockMs":250'), standaloneHtml);

  const defaultHtml = renderRunnerPage({ gameId: 'brick-breaker', baseUrl: 'http://127.0.0.1:1', query: {} });
  assert.ok(defaultHtml.includes('"embedded":true'), defaultHtml);
  assert.ok(!defaultHtml.includes('frozenClockMs'), defaultHtml);
});

test('m816 browser-boot: standalone patches parent/top before game scripts; embedded default leaves them', async () => {
  const html = '<!doctype html><html><body><canvas id="c"></canvas><script>'
    + 'window.__embeddedAtBoot = (window.parent !== window);'
    + 'window.__topIsSelf = (window.top === window);'
    + 'if (window.__embeddedAtBoot) { window.__exitLabel = "返回游戏厅"; } else { window.__exitLabel = "退出游戏"; }'
    + '</script></body></html>';

  function factoryCapturingWindow() {
    return (input) => {
      const boot = createFakeBootFactory({ frames: 5 })(input);
      const init = boot.init.bind(boot);
      boot.init = async () => {
        await init();
        // Simulate the first game script evaluating through the runner evaluator.
        await input.options.evaluator(html.replace(/^[\s\S]*?<script>/, '').replace(/<\/script>[\s\S]*$/, ''), winRef, {});
      };
      return boot;
    };
  }
  const winRef = { window: null, self: null, globalThis: null };
  winRef.window = winRef;
  winRef.self = winRef;
  winRef.globalThis = winRef;
  const hostParent = { postMessage() {} };
  hostParent.window = hostParent;
  hostParent.self = hostParent;
  hostParent.parent = hostParent;
  hostParent.top = hostParent;
  winRef.parent = hostParent;
  winRef.top = hostParent;

  // Standalone: the game script observes a top-level window (Chrome parity).
  const standalone = factoryCapturingWindow();
  await bootWith(standalone, { standalone: true });
  assert.equal(winRef.__embeddedAtBoot, false);
  assert.equal(winRef.__topIsSelf, true);
  assert.equal(winRef.__exitLabel, '退出游戏');
  assert.equal(winRef.parent, winRef);
  assert.equal(winRef.top, winRef);

  // Reset to the embedded shape and boot embedded (default): unchanged.
  winRef.parent = hostParent;
  winRef.top = hostParent;
  delete winRef.__embeddedAtBoot;
  const embeddedBoot = factoryCapturingWindow();
  await bootWith(embeddedBoot, {});
  assert.equal(winRef.__embeddedAtBoot, true);
  assert.equal(winRef.__exitLabel, '返回游戏厅');
  assert.equal(winRef.parent, hostParent);

  // The direct helper is best-effort on frozen/junk windows.
  assert.equal(applyStandalonePresentationToVirtualWindow(null), false);
  const frozen = Object.freeze({});
  assert.equal(applyStandalonePresentationToVirtualWindow(frozen), false);
});

test('m816 browser-boot: embedded resolves on the sample; frozen clock forwards as virtualTime', async () => {
  // Default: embedded true, live clock (no virtualTime forwarded).
  const bare = createFakeBootFactory({ frames: 5 });
  const r1 = await bootWith(bare);
  assert.equal(r1.sample.embedded, true);
  assert.equal(r1.sample.frozenClockMs, null);
  assert.equal(bare.calls[0].options.virtualTime, undefined);

  // Standalone via embedded:false.
  const sa = createFakeBootFactory({ frames: 5 });
  const r2 = await bootWith(sa, { embedded: false });
  assert.equal(r2.sample.embedded, false);
  // Runner-owned boot keys are never clobbered.
  assert.equal(sa.calls[0].options.scriptErrors, 'throw');

  // Frozen-clock seed forwards as virtualTime.
  const frozen = createFakeBootFactory({ frames: 5 });
  const r3 = await bootWith(frozen, { frozenClockMs: 250 });
  assert.equal(frozen.calls[0].options.virtualTime, 250);
  assert.equal(r3.sample.frozenClockMs, 250);

  // Boolean shorthand pins at 0.
  const zero = createFakeBootFactory({ frames: 5 });
  const r4 = await bootWith(zero, { frozenClock: true });
  assert.equal(zero.calls[0].options.virtualTime, 0);
  assert.equal(r4.sample.frozenClockMs, 0);

  // Junk seeds never forward (live clock kept).
  for (const junk of [-1, '250', 3600001, Number.NaN]) {
    const f = createFakeBootFactory({ frames: 5 });
    const r = await bootWith(f, { frozenClockMs: junk });
    assert.equal(f.calls[0].options.virtualTime, undefined, String(junk));
    assert.equal(r.sample.frozenClockMs, null, String(junk));
  }

  // An explicit bootOptions.virtualTime wins over the top-level request.
  const nested = createFakeBootFactory({ frames: 5 });
  const r5 = await bootWith(nested, { frozenClockMs: 250, bootOptions: { virtualTime: 100 } });
  assert.equal(nested.calls[0].options.virtualTime, 100);
  assert.equal(r5.sample.frozenClockMs, 100);

  // The shared sanitiser contract (true -> 0, junk -> null).
  assert.equal(sanitizeBootFrozenClockMs(true), 0);
  assert.equal(sanitizeBootFrozenClockMs(0), 0);
  assert.equal(sanitizeBootFrozenClockMs(3600000), 3600000);
  assert.equal(sanitizeBootFrozenClockMs(3600001), null);
  assert.equal(sanitizeBootFrozenClockMs('250'), null);
  assert.equal(sanitizeFrozenClockMs(250), 250);
  assert.equal(sanitizeFrozenClockMs(true), null);
});

test('m816 poll: parseSamplePollValue carries embedded/frozenClockMs with junk normalised', () => {
  const good = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    embedded: false,
    frozenClockMs: 250,
  }));
  assert.equal(good.embedded, false);
  assert.equal(good.frozenClockMs, 250);

  const junk = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    embedded: 'no',
    frozenClockMs: 'later',
  }));
  assert.equal(junk.embedded, null);
  assert.equal(junk.frozenClockMs, null);

  const oob = parseSamplePollValue(JSON.stringify({
    present: true,
    ready: true,
    frozenClockMs: -5,
  }));
  assert.equal(oob.frozenClockMs, null);

  const absent = parseSamplePollValue(JSON.stringify({ present: true, ready: true }));
  assert.equal(absent.embedded, null);
  assert.equal(absent.frozenClockMs, null);
});

function reportFor(sample, options = {}) {
  return buildSampleReport({
    gameId: 'brick-breaker',
    baseUrl: sample.baseUrl,
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, options);
}

test('m816 report: runnerConfig records the effective embedded/frozen-clock config', () => {
  // Defaults: embedded true, live clock, page-reported fields null.
  const bare = reportFor(makePassingSample());
  assert.equal(bare.runnerConfig.embedded, true);
  assert.equal(bare.runnerConfig.frozenClockMs, null);
  assert.equal(bare.embedded, null);
  assert.equal(bare.frozenClockMs, null);
  assert.equal(bare.pass, true);

  // Page-reported standalone + frozen seed win over empty CLI options.
  const page = makePassingSample();
  page.embedded = false;
  page.frozenClockMs = 250;
  const pageReport = reportFor(page);
  assert.equal(pageReport.runnerConfig.embedded, false);
  assert.equal(pageReport.runnerConfig.frozenClockMs, 250);
  assert.equal(pageReport.embedded, false);
  assert.equal(pageReport.frozenClockMs, 250);

  // A page-side embedded opt-in wins over a CLI --standalone.
  const embeddedPage = makePassingSample();
  embeddedPage.embedded = true;
  assert.equal(reportFor(embeddedPage, { standalone: true }).runnerConfig.embedded, true);

  // CLI options apply when the page published nothing.
  const cliReport = reportFor(makePassingSample(), { standalone: true, frozenClockMs: 500 });
  assert.equal(cliReport.runnerConfig.embedded, false);
  assert.equal(cliReport.runnerConfig.frozenClockMs, 500);

  // Junk seeds never land verbatim in the report.
  const junkPage = makePassingSample();
  junkPage.frozenClockMs = 'soon';
  const junkReport = reportFor(junkPage, {});
  assert.equal(junkReport.frozenClockMs, null);
  assert.equal(junkReport.runnerConfig.frozenClockMs, null);
  assert.equal(reportFor(makePassingSample(), { frozenClockMs: -1 }).runnerConfig.frozenClockMs, null);
  assert.equal(reportFor(makePassingSample(), { frozenClockMs: 3600001 }).runnerConfig.frozenClockMs, null);
});
