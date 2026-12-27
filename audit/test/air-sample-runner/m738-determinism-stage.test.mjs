// M738 (M715 harness determinism fix target #1): boxhead-style games read a
// persisted renderScale and adapt an auto-quality tier ladder to frame times,
// so unpinned captures land at different backing sizes run to run. The runner
// now (a) pins renderScale/autoQuality before game scripts run, (b) waits for
// the stage backing to settle before capture, and (c) records the live stage
// backing size + the applied pin in diagnostics/report. Recorded-only: the
// pin/settle never fail the report by themselves (M622/M713/M728 precedent).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  captureSampleScreenshot,
  parseStageSettleResult,
  DEFAULT_STAGE_SETTLE_EXPRESSION,
} from '../../tools/air-sample-runner/screenshot.mjs';
import {
  parseSampleArgs,
  parsePinRenderScaleArg,
  buildRunnerUrl,
  buildSampleReport,
  shapeDiagnosticsSummary,
  parseSamplePollValue,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  resolveRunnerConfig,
  renderRunnerPage,
} from '../../tools/air-sample-runner/runner-page.mjs';
import {
  bootSampleInPage,
  applyQualityPinToVirtualWindow,
  readStageBackingSize,
} from '../../tools/air-sample-runner/browser-boot.mjs';
import {
  createFakeBootFactory,
  createFakePageGlobals,
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9]);
const PNG_B64 = Buffer.from(PNG_BYTES).toString('base64');

// ---------------------------------------------------------------------------
// Pin parsing: runner page query + CLI args
// ---------------------------------------------------------------------------

test('m738 pin: runner-page query parses pin-render-scale / pin-auto-quality, junk falls back to unpinned', () => {
  const cfg = resolveRunnerConfig({
    gameId: 'boxhead',
    baseUrl: 'http://127.0.0.1:1',
    query: { 'pin-render-scale': '0.75', 'pin-auto-quality': '0' },
  });
  assert.equal(cfg.pinRenderScale, 0.75);
  assert.equal(cfg.pinAutoQuality, false);

  const html = renderRunnerPage({
    gameId: 'boxhead',
    baseUrl: 'http://127.0.0.1:1',
    query: { 'pin-render-scale': '0.75', 'pin-auto-quality': '0' },
  });
  assert.ok(html.includes('"pinRenderScale":0.75'));
  assert.ok(html.includes('"pinAutoQuality":false'));

  // Above the ladder top (upscale past native) and non-numeric: unpinned, never accepted.
  for (const bad of ['2', '1.5', '0', '-1', 'nope']) {
    const c = resolveRunnerConfig({
      gameId: 'boxhead', baseUrl: 'http://127.0.0.1:1',
      query: { 'pin-render-scale': bad },
    });
    assert.equal(c.pinRenderScale, null, `pin-render-scale=${bad} must stay unpinned`);
  }
  const onCfg = resolveRunnerConfig({
    gameId: 'boxhead', baseUrl: 'http://127.0.0.1:1',
    query: { 'pin-auto-quality': '1' },
  });
  assert.equal(onCfg.pinAutoQuality, null);
  const defaultHtml = renderRunnerPage({
    gameId: 'boxhead', baseUrl: 'http://127.0.0.1:1', query: {},
  });
  assert.equal(defaultHtml.includes('pinRenderScale'), false);
  assert.equal(defaultHtml.includes('pinAutoQuality'), false);
});

test('m738 pin: CLI --pin-render-scale accepts only the ladder, --pin-auto-quality off|on', () => {
  assert.equal(parsePinRenderScaleArg('1'), 1);
  assert.equal(parsePinRenderScaleArg('0.5'), 0.5);
  assert.throws(() => parsePinRenderScaleArg('2'), /--pin-render-scale/);
  assert.throws(() => parsePinRenderScaleArg('nope'), /--pin-render-scale/);

  const opts = parseSampleArgs(['--game', 'boxhead', '--pin-render-scale', '0.75', '--pin-auto-quality', 'off']);
  assert.equal(opts.pinRenderScale, 0.75);
  assert.equal(opts.pinAutoQuality, false);
  const on = parseSampleArgs(['--pin-auto-quality', 'on']);
  assert.equal(on.pinAutoQuality, true);
  assert.throws(() => parseSampleArgs(['--pin-render-scale', '2']), /--pin-render-scale/);
  assert.throws(() => parseSampleArgs(['--pin-auto-quality', 'maybe']), /--pin-auto-quality/);
});

test('m738 pin: buildRunnerUrl forwards the pin only when set', () => {
  const pinned = buildRunnerUrl('http://127.0.0.1:9', {
    gameId: 'boxhead', pinRenderScale: 1, pinAutoQuality: false,
  });
  assert.ok(pinned.includes('pin-render-scale=1'));
  assert.ok(pinned.includes('pin-auto-quality=0'));
  const plain = buildRunnerUrl('http://127.0.0.1:9', { gameId: 'boxhead' });
  assert.equal(plain.includes('pin-render-scale'), false);
  assert.equal(plain.includes('pin-auto-quality'), false);
});

// ---------------------------------------------------------------------------
// In-page pin application (browser-boot)
// ---------------------------------------------------------------------------

function fakeVirtualWindow({ settingsRecord = null, withSettingsApi = true } = {}) {
  const store = new Map();
  if (settingsRecord !== null) store.set('bh_settings_v1', JSON.stringify(settingsRecord));
  const calls = [];
  const win = {
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
  };
  if (withSettingsApi) {
    win.BH = {
      settings: {
        set(id, value) { calls.push([id, value]); },
      },
    };
  }
  return { win, store, calls };
}

test('m738 pin: applyQualityPinToVirtualWindow writes settings API + bh_settings_v1 seed before scripts', () => {
  const { win, store, calls } = fakeVirtualWindow({ settingsRecord: { bloom: true, renderScale: 0.5 } });
  const applied = applyQualityPinToVirtualWindow(win, { renderScale: 1, autoQuality: false });
  assert.deepEqual(applied, { renderScale: 1, autoQuality: false });
  assert.deepEqual(calls, [['renderScale', 1], ['autoQuality', false]]);
  const record = JSON.parse(store.get('bh_settings_v1'));
  assert.equal(record.renderScale, 1);
  assert.equal(record.autoQuality, false);
  // Existing unrelated keys survive the merge.
  assert.equal(record.bloom, true);

  // No pre-existing record: a fresh record is seeded with only the pinned keys.
  const fresh = fakeVirtualWindow();
  applyQualityPinToVirtualWindow(fresh.win, { renderScale: 0.75, autoQuality: false });
  assert.deepEqual(JSON.parse(fresh.store.get('bh_settings_v1')), { renderScale: 0.75, autoQuality: false });

  // No settings API and no storage: recorded-only, still reports the applied pin.
  const bare = applyQualityPinToVirtualWindow({}, { renderScale: 1, autoQuality: false });
  assert.deepEqual(bare, { renderScale: 1, autoQuality: false });

  // Out-of-ladder pin is refused (treated as unset) on both channels.
  const refused = fakeVirtualWindow();
  const refusedApplied = applyQualityPinToVirtualWindow(refused.win, { renderScale: 2, autoQuality: null });
  assert.deepEqual(refusedApplied, { renderScale: null, autoQuality: null });
  assert.deepEqual(refused.calls, []);
  assert.equal(refused.store.has('bh_settings_v1'), false);

  // Empty pin touches nothing.
  const untouched = fakeVirtualWindow({ settingsRecord: { bloom: true } });
  applyQualityPinToVirtualWindow(untouched.win, {});
  assert.deepEqual(untouched.calls, []);
  assert.equal(untouched.store.get('bh_settings_v1'), JSON.stringify({ bloom: true }));
});

test('m738 pin: bootSampleInPage applies the pin in the evaluator before game code and publishes sample.qualityPin', async () => {
  const { globals, drainRaf } = createFakePageGlobals();
  const createBoot = createFakeBootFactory({ frames: 3 });
  const promise = bootSampleInPage({
    baseUrl: 'http://127.0.0.1:0/game/boxhead/',
    globals,
    createBoot,
    shaperWasmBytes: new Uint8Array([1, 2, 3]),
    pinRenderScale: 1,
    pinAutoQuality: false,
  });
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 50 && !settled; i += 1) {
    drainRaf(1000 + i);
    await new Promise((r) => setTimeout(r, 0));
  }
  const { sample } = await promise;
  // The fake boot never evaluates a script, so the pin is not applied yet...
  assert.deepEqual(sample.qualityPin, { renderScale: null, autoQuality: null });
  // ...but the evaluator handed to the boot applies it up front, before the
  // caller's game code runs, and publishes it on the sample record.
  const evaluator = createBoot.calls[0].options.evaluator;
  assert.equal(typeof evaluator, 'function');
  const { win, store, calls } = fakeVirtualWindow({ settingsRecord: { bloom: true } });
  let pinSeenByGameCode = null;
  win.BH.settings.set = (id, value) => {
    calls.push([id, value]);
    if (id === 'renderScale') pinSeenByGameCode = value;
  };
  // A nested custom evaluator would run after the pin; here the default path is
  // exercised via a spy wrapping by calling the runner evaluator directly with a
  // code body that no-ops (the pin write happens before evaluation).
  evaluator('/* game script */', win, {});
  assert.equal(pinSeenByGameCode, 1);
  assert.deepEqual(calls, [['renderScale', 1], ['autoQuality', false]]);
  assert.equal(JSON.parse(store.get('bh_settings_v1')).renderScale, 1);
  assert.deepEqual(sample.qualityPin, { renderScale: 1, autoQuality: false });
});

// ---------------------------------------------------------------------------
// Stage settle + capture (screenshot.mjs)
// ---------------------------------------------------------------------------

function settleCdp({ settleValue, settleThrows = false } = {}) {
  const calls = [];
  return {
    calls,
    async send(method, params = {}) {
      calls.push({ method, params });
      const expr = String(params.expression || '');
      if (method === 'Runtime.evaluate' && expr === DEFAULT_STAGE_SETTLE_EXPRESSION) {
        if (settleThrows) throw new Error('settle boom');
        return { result: { value: settleValue } };
      }
      if (method === 'Runtime.evaluate') return { result: { value: true } };
      if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
      return {};
    },
  };
}

test('m738 settle: parseStageSettleResult shapes stable/backing, junk stays null-safe', () => {
  assert.deepEqual(
    parseStageSettleResult(JSON.stringify({ ok: true, stable: true, polls: 2, stageBacking: { width: 700, height: 525 } })),
    { stable: true, polls: 2, stageBacking: { width: 700, height: 525 } },
  );
  assert.deepEqual(
    parseStageSettleResult('not json'),
    null,
  );
  assert.deepEqual(
    parseStageSettleResult(JSON.stringify({ stable: false, polls: 30, stageBacking: { width: 0, height: -5 } })),
    { stable: false, polls: 30, stageBacking: { width: null, height: null } },
  );
  assert.match(DEFAULT_STAGE_SETTLE_EXPRESSION, /air-canvas/);
  assert.match(DEFAULT_STAGE_SETTLE_EXPRESSION, /requestAnimationFrame/);
});

test('m738 settle: capture runs the settle poll first and records stageBacking + settle verdict', async () => {
  const cdp = settleCdp({
    settleValue: JSON.stringify({ ok: true, stable: true, polls: 3, stageBacking: { width: 700, height: 525 } }),
  });
  const shot = await captureSampleScreenshot(cdp, 'sess');
  assert.ok(shot.bytes instanceof Uint8Array);
  assert.equal(shot.via, 'cdp');
  assert.deepEqual(shot.stageBacking, { width: 700, height: 525 });
  assert.deepEqual(shot.settle, { stable: true, polls: 3 });
  assert.equal(shot.errors.length, 0);
  // Settle ran before any screenshot attempt.
  const settleIdx = cdp.calls.findIndex(
    (c) => c.method === 'Runtime.evaluate' && c.params.expression === DEFAULT_STAGE_SETTLE_EXPRESSION,
  );
  const shotIdx = cdp.calls.findIndex((c) => c.method === 'Page.captureScreenshot');
  assert.ok(settleIdx !== -1 && shotIdx !== -1 && settleIdx < shotIdx);
});

test('m738 settle: unstable or failing settle is recorded but capture still succeeds (recorded-only)', async () => {
  const unstable = await captureSampleScreenshot(
    settleCdp({ settleValue: JSON.stringify({ ok: true, stable: false, polls: 30, stageBacking: { width: 800, height: 600 } }) }),
    'sess',
  );
  assert.ok(unstable.bytes instanceof Uint8Array);
  assert.deepEqual(unstable.settle, { stable: false, polls: 30 });
  assert.ok(unstable.errors.some((e) => e.includes('did not stabilize')));

  const failing = await captureSampleScreenshot(settleCdp({ settleThrows: true }), 'sess');
  assert.ok(failing.bytes instanceof Uint8Array);
  assert.deepEqual(failing.settle, { stable: null, polls: null });
  assert.ok(failing.errors.some((e) => e.includes('stage settle failed')));

  const skipped = await captureSampleScreenshot(settleCdp({}), 'sess', { settleExpression: false });
  assert.ok(skipped.bytes instanceof Uint8Array);
  assert.deepEqual(skipped.stageBacking, { width: null, height: null });
  assert.deepEqual(skipped.settle, { stable: null, polls: null });
});

// ---------------------------------------------------------------------------
// Live stage backing read (browser-boot) + diagnostics shaping (run-sample)
// ---------------------------------------------------------------------------

test('m738 stage: readStageBackingSize reads the live #air-canvas backing, not the boot snapshot', () => {
  const doc = {
    getElementsByTagName(tag) {
      return String(tag).toLowerCase() === 'canvas'
        ? [
          { id: 'other', width: 10, height: 10, clientWidth: 10, clientHeight: 10 },
          { id: 'air-canvas', width: 700, height: 525, clientWidth: 1000, clientHeight: 750 },
        ]
        : [];
    },
  };
  assert.deepEqual(readStageBackingSize(doc), {
    width: 700, height: 525, clientWidth: 1000, clientHeight: 750,
  });
  assert.equal(readStageBackingSize(null), null);
  assert.equal(readStageBackingSize({ getElementsByTagName: () => [] }), null);
});

function sampleWithStage({ bootWidth = 1000, bootHeight = 900, liveWidth = 700, liveHeight = 525 } = {}) {
  const base = makePassingSample();
  const diagnostics = {
    ...base.diagnostics,
    screenCanvas: { width: bootWidth, height: bootHeight, cssWidth: `${bootWidth}px`, cssHeight: `${bootHeight}px`, dpr: 1, cssApplied: true },
  };
  const zeroDom = {
    ...base.zeroDom,
    stageBacking: { width: liveWidth, height: liveHeight, clientWidth: 1000, clientHeight: 750 },
  };
  return { ...base, diagnostics, zeroDom };
}

test('m738 stage diagnostics: boot vs live backing + resizedAfterBoot are surfaced, junk stays null', () => {
  const resized = shapeDiagnosticsSummary(sampleWithStage());
  assert.deepEqual(resized.stage, {
    bootWidth: 1000,
    bootHeight: 900,
    bootDpr: 1,
    liveWidth: 700,
    liveHeight: 525,
    liveClientWidth: 1000,
    liveClientHeight: 750,
    settleWidth: null,
    settleHeight: null,
    resizedAfterBoot: true,
  });

  const same = shapeDiagnosticsSummary(sampleWithStage({ liveWidth: 1000, liveHeight: 900 }));
  assert.equal(same.stage.resizedAfterBoot, false);

  const base = makePassingSample();
  const missing = shapeDiagnosticsSummary({ ...base, zeroDom: null, diagnostics: { ...base.diagnostics, screenCanvas: undefined } });
  assert.equal(missing.stage.bootWidth, null);
  assert.equal(missing.stage.liveWidth, null);
  assert.equal(missing.stage.resizedAfterBoot, null);

  const junk = shapeDiagnosticsSummary({
    ...base,
    diagnostics: { ...base.diagnostics, screenCanvas: { width: 'wide', height: NaN, dpr: 'x' } },
    zeroDom: { ...base.zeroDom, stageBacking: { width: '700', height: -1 } },
  });
  assert.equal(junk.stage.bootWidth, null);
  assert.equal(junk.stage.liveWidth, null);
  assert.equal(junk.stage.liveHeight, null);
  assert.equal(junk.stage.resizedAfterBoot, null);
});

test('m738 report: stage evidence + screenshot stageBacking/settle + qualityPin recorded, pass unaffected', () => {
  const base = makePassingSample();
  const sample = {
    ...sampleWithStage(),
    qualityPin: { renderScale: 1, autoQuality: false },
    stageBacking: { width: 700, height: 525 },
  };
  const report = buildSampleReport({
    gameId: 'boxhead',
    baseUrl: 'http://127.0.0.1:0',
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    screenshot: {
      via: 'cdp',
      attempts: 1,
      errors: [],
      stageBacking: { width: 700, height: 525 },
      settle: { stable: true, polls: 3 },
    },
    consoleMessages: [],
    pageErrors: [],
  }, { pinRenderScale: 1, pinAutoQuality: false });
  assert.equal(report.pass, true);
  assert.deepEqual(report.qualityPin, { renderScale: 1, autoQuality: false });
  assert.equal(report.runnerConfig.pinRenderScale, 1);
  assert.equal(report.runnerConfig.pinAutoQuality, false);
  assert.equal(report.diagnostics.stage.resizedAfterBoot, true);
  assert.equal(report.diagnostics.stage.settleWidth, 700);
  assert.equal(report.diagnostics.stage.settleHeight, 525);
  assert.deepEqual(report.screenshot.stageBacking, { width: 700, height: 525 });
  assert.equal(report.screenshot.settleStable, true);
  assert.equal(report.screenshot.settlePolls, 3);

  // Unstable settle is recorded but never fails the report (recorded-only).
  const unstableReport = buildSampleReport({
    gameId: 'boxhead',
    baseUrl: 'http://127.0.0.1:0',
    sample: makePassingSample(),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    screenshot: {
      via: 'cdp', attempts: 1, errors: ['stage settle did not stabilize within poll budget'],
      stageBacking: { width: 800, height: 600 }, settle: { stable: false, polls: 30 },
    },
    consoleMessages: [],
    pageErrors: [],
  });
  assert.equal(unstableReport.pass, true);
  assert.equal(unstableReport.screenshot.settleStable, false);
  assert.deepEqual(unstableReport.qualityPin, { renderScale: null, autoQuality: null });
  assert.equal(unstableReport.runnerConfig.pinRenderScale, null);
});

test('m738 poll: parseSamplePollValue preserves qualityPin with present/null semantics', () => {
  const pinned = parseSamplePollValue(JSON.stringify({
    present: true, ready: true, qualityPin: { renderScale: 0.75, autoQuality: false },
  }));
  assert.deepEqual(pinned.qualityPin, { renderScale: 0.75, autoQuality: false });

  const legacy = parseSamplePollValue(JSON.stringify({ present: true, ready: true }));
  assert.deepEqual(legacy.qualityPin, { renderScale: null, autoQuality: null });

  const junk = parseSamplePollValue(JSON.stringify({
    present: true, ready: true, qualityPin: { renderScale: '1', autoQuality: 'off' },
  }));
  assert.deepEqual(junk.qualityPin, { renderScale: null, autoQuality: null });
});
