import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M2_GAMES,
  GAME_STEPS,
  GAME_PROBES,
  GAME_ENTRY,
  LIVE_PROBE_FIELDS,
  getGameSteps,
  getGameProbes,
  assertValidSteps,
} from '../../tools/m2/trajectories.mjs';
import {
  compareTraces,
  compareStepSnapshots,
  normalizeSnapshot,
} from '../../tools/m2/trace-normalize.mjs';
import {
  buildDualRunReport,
  compareGameTraces,
  summarizePageErrors,
  liveFieldNames,
} from '../../tools/m2/compare.mjs';

// ---------------------------------------------------------------------------
// M281 teeth: trajectories for all 9 games, live-field caliber,
// pageerror sweep summary. No browser, no fixtures on disk.
// ---------------------------------------------------------------------------

test('M281 teeth: all 9 games declare valid trajectories, entries and probes', () => {
  assert.deepEqual(M2_GAMES, [
    'clash-royale', 'boxhead', 'metro-dash', 'fruit-ninja', 'brick-breaker',
    'crossy-road', 'flippy-knife', 'sheep-sheep', 'random-dice',
  ]);
  for (const id of M2_GAMES) {
    assert.equal(assertValidSteps(id, getGameSteps(id)), true, `${id} trajectory must validate`);
    assert.ok(GAME_ENTRY[id], `${id} must declare an entry html`);
    assert.ok(getGameProbes(id).length >= 1, `${id} must declare probes`);
    assert.ok(GAME_STEPS[id].length >= 4, `${id} must have a minimal trajectory`);
  }
});

test('M281 teeth: clash pause uses Escape + force clicks, never a bare #pause-btn click', () => {
  const steps = GAME_STEPS['clash-royale'];
  const byName = new Map(steps.map((s) => [s.name, s]));
  assert.equal(byName.get('pause-battle').action, 'pressKey');
  assert.equal(byName.get('pause-battle').key, 'Escape');
  assert.equal(byName.get('pause-again').action, 'pressKey');
  assert.equal(byName.get('resume-battle').action, 'pressKey', 'resume via Escape: the modal button is not visible to Playwright force clicks either (run1)');
  assert.equal(byName.get('quit-to-title').force, true);
  assert.equal(
    steps.some((s) => s.action === 'click' && s.selector === '#pause-btn'),
    false,
    'the covered pause button must not be clicked bare (run5 timeout)',
  );
});

test('M281 teeth: minimal trajectories avoid exit/lethal controls', () => {
  // Hub-exit (posts lowpoly:exit / navigates away) and destructive
  // controls must never be trajectory targets; in-page pause-menu
  // buttons (#pause-menu-btn, #pause-exit in brick-breaker is a
  // return-to-title) are fine and intentionally not matched here.
  const forbidden = /over-exit|menu-exit|#exit-btn|pause-exit-btn|reload|reset|surrender/;
  for (const id of M2_GAMES) {
    for (const s of GAME_STEPS[id]) {
      if (s.selector) {
        assert.equal(forbidden.test(s.selector), false, `${id}/${s.name} must not target an exit/reset control: ${s.selector}`);
      }
    }
  }
  // Deterministic entries must exist for the swept games.
  assert.ok(GAME_STEPS['metro-dash'].some((s) => s.selector === '#start-btn'));
  assert.ok(GAME_STEPS['fruit-ninja'].some((s) => s.selector === '#start-btn'));
  assert.ok(GAME_STEPS['brick-breaker'].some((s) => s.selector === '#btn-endless'));
  assert.ok(GAME_STEPS['flippy-knife'].some((s) => s.selector === '#start-btn'));
  assert.ok(GAME_STEPS['sheep-sheep'].some((s) => s.selector === '#start-btn'));
  assert.ok(GAME_STEPS['crossy-road'].some((s) => s.selector === '#play-btn'));
});

function hudTrace(arm, timeText, zombiesText, scoreText = '0') {
  return {
    gameId: 'boxhead',
    arm,
    steps: [{
      index: 13, name: 'aim-move', action: 'mouseMove', ok: true,
      snapshot: {
        root: { node: 'element', tag: 'div', id: '', attrs: {}, children: [] },
        screens: {},
        probes: {
          hudState: {
            inGame: true, hudVisible: true,
            scoreText, timeText, waveText: '1', zombiesText,
            weaponText: '手枪', ammoText: '∞', hpText: '100',
            slots: 0, pauseHidden: true,
          },
        },
      },
    }],
    pageErrors: [],
    bridgeStats: arm === 'bridge-guard' ? { setAttribute: { calls: 1 } } : null,
  };
}

test('M281 teeth: boxhead wall-clock fields are live (native passes match), deterministic fields still compared', () => {
  const a = hudTrace('native', '0:07', '3');
  const b = hudTrace('native-again', '0:08', '4');
  // The dual-run report's caliber declares live fields: the
  // 1s-boundary tick must not break determinism under it.
  assert.equal(compareTraces(a, b, { liveProbeFields: LIVE_PROBE_FIELDS }).matched, true);
  // With the live caliber disabled the tick is a real mismatch again
  // (proves the exclusion is exactly the declared fields).
  assert.equal(compareTraces(a, b, { liveProbeFields: {} }).matched, false);
  // A deterministic HUD difference (score) still mismatches.
  const c = hudTrace('native-again', '0:08', '4', '500');
  assert.equal(compareTraces(a, c).matched, false);
  const cmp = compareStepSnapshots(
    hudTrace('native', '0:07', '3').steps[0].snapshot,
    hudTrace('bridge-guard', '0:09', '9').steps[0].snapshot,
    { liveProbeFields: LIVE_PROBE_FIELDS },
  );
  assert.equal(cmp.matched, true);
});

test('M281 teeth: live values stay in the trace under snapshot.live', () => {
  const snap = normalizeSnapshot(hudTrace('native', '0:07', '3').steps[0].snapshot, { liveProbeFields: LIVE_PROBE_FIELDS });
  assert.equal(snap.live.hudState.timeText, '0:07');
  assert.equal(snap.live.hudState.zombiesText, '3');
  assert.equal('timeText' in snap.probes.hudState, false);
  assert.equal(snap.probes.hudState.scoreText, '0');
  assert.ok(liveFieldNames().includes('hudState.timeText'));
  assert.ok(liveFieldNames().includes('battleState.timerText'));
});

test('M281 teeth: pageerror sweep summary rolls up honestly', () => {
  const mk = (gameId, arm, pageErrors) => ({
    gameId, arm,
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true, snapshot: { root: { node: 'element', tag: 'div', id: '', attrs: {}, children: [] }, screens: {} } }],
    pageErrors,
    bridgeStats: arm === 'bridge-guard' ? { setAttribute: { calls: 1 } } : null,
  });
  const clean = buildDualRunReport({
    rawTraces: [
      mk('boxhead', 'native', []), mk('boxhead', 'native-again', []), mk('boxhead', 'bridge-guard', []),
      mk('clash-royale', 'native', []), mk('clash-royale', 'native-again', []), mk('clash-royale', 'bridge-guard', []),
    ],
    games: ['boxhead', 'clash-royale'],
    environment: { fake: true },
  });
  assert.equal(clean.pageErrorSummary.allZero, true);
  assert.equal(clean.pageErrorSummary.totalPageErrors, 0);
  assert.equal(clean.stats.allPageErrorsZero, true);
  assert.equal(clean.ignoreLiveFields, true);

  const dirty = buildDualRunReport({
    rawTraces: [
      mk('boxhead', 'native', [{ message: 'boom' }]), mk('boxhead', 'native-again', []), mk('boxhead', 'bridge-guard', []),
      mk('clash-royale', 'native', []), mk('clash-royale', 'native-again', []), mk('clash-royale', 'bridge-guard', [{ message: 'x' }, { message: 'y' }]),
    ],
    games: ['boxhead', 'clash-royale'],
    environment: { fake: true },
  });
  const summary = summarizePageErrors(dirty.gameResults);
  assert.equal(summary.allZero, false);
  assert.equal(summary.totalPageErrors, 3);
  assert.deepEqual(summary.gamesWithPageErrors.sort(), ['boxhead', 'clash-royale']);
  assert.equal(dirty.stats.totalPageErrors, 3);
  assert.equal(dirty.stats.bridgePageErrorsTotal, 2);
});

test('M281 teeth: missing traces never sweep clean', () => {
  const report = buildDualRunReport({
    rawTraces: [],
    games: ['boxhead', 'metro-dash'],
    environment: { fake: true },
  });
  assert.equal(report.pageErrorSummary.allZero, false);
  assert.equal(report.pageErrorSummary.perGame.every((g) => g.missing), true);
  const r = compareGameTraces({ gameId: 'boxhead', native: null, nativeAgain: null, bridge: null });
  assert.equal(r.bridgeMatchesNative, false);
  assert.equal(r.nativeDeterministic, false);
});
